/**
 * 新闻系统（news.ts，P11）：池校验、配对表、抽取、五档作用域与效果。
 *
 * 验收读的是「世界变成了什么样」：谁的钱、哪块地、谁被按住 —— 而不是某条日志。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { Entity } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { Auction } from '../src/core/game/auction';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet } from '../src/core/game/cards';
import { CompanyLedgers } from '../src/core/game/company';
import { ItemSupply } from '../src/core/game/items';
import { areaOfLands, BuildingLevel, Mortgaged, Owner } from '../src/core/game/land';
import { haltIsOpen, marketHaltNow, stockStateOf } from '../src/core/game/market';
import { Msg } from '../src/core/game/msgs';
import {
  draw,
  familyOf,
  findId,
  fireNews,
  mismatch,
  NewsSet,
  onlyPublic,
  rollSpan,
  touched,
  verbArea,
  type NewsDef,
  type NewsScope,
} from '../src/core/game/news';
import {
  BankBalance,
  Detention,
  Heading,
  Mount,
  StaySentence,
  StockHoldings,
  TokenPosition,
  Wallet,
} from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import { Ledger } from '../src/core/game/settle';
import { StockSet } from '../src/core/game/stock';
import { ageLandStatuses, landStatusCell } from '../src/core/game/status';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const realPool = (): NewsSet => NewsSet.fromJson(readJson('news/news_items.json'));

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
}

function makeGame(seed = 21n, pool: NewsSet = realPool()): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    stocks: StockSet.fromJson(readJson('stocks/stocks.json')),
    fateCards: CardSet.fromJson(readJson('cards/fate_cards.json')),
    itemCards: CardSet.fromJson(readJson('cards/item_cards.json')),
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    news: pool,
    epoch: new GameDate(2048, 4, 1),
    setup: {
      players: [
        { name: '姬百年', color: [1.0, 0.3, 0.3] },
        { name: '范一文', color: [0.3, 0.5, 1.0] },
        { name: '钱多多', color: [0.3, 0.85, 0.4] },
        { name: '赵四', color: [0.95, 0.75, 0.2] },
      ],
    },
  });
  return { app, board, ...handles };
}

function ledgerOf(g: Game): Ledger {
  return g.app.world.res(Ledger);
}

function fire(g: Game, actor: Entity, id: string): void {
  const set = g.app.world.res(NewsSet);
  const at = findId(set, id);
  expect(at).not.toBeUndefined();
  fireNews(g.app.world, actor, at!);
}

function lastFired(g: Game) {
  return g.app.world.messages.read(Msg.NewsFired, 0)[0].at(-1)!;
}

/** 把某人放到某块地绑定的第一格上（新闻的地档锚点读脚下那一格）。 */
function standNear(g: Game, actor: Entity, land: number): void {
  const tile = g.board.tilesBoundToLand(land)[0]!;
  g.app.world.get(actor, TokenPosition)!.tile = tile;
  g.app.world.get(actor, Heading)!.value = 'Forward';
}

function own(g: Game, land: number, owner: number | null, level = 0): void {
  const e = g.app.world.res(ActiveBoard).lands.get(land)!;
  g.app.world.get(e, Owner)!.id = owner;
  g.app.world.get(e, BuildingLevel)!.level = level;
  g.app.world.get(e, Mortgaged)!.proceeds = 0;
}

function cash(g: Game, player: Entity): number {
  return ledgerOf(g).balance(player);
}

const def = (id: string, scope: NewsScope, effects: NewsDef['effects']): NewsDef => ({
  id,
  title: '标题',
  desc: '正文',
  scope,
  effects,
});

describe('新闻池：加载期校验', () => {
  it('空池是数据错误', () => {
    expect(new NewsSet([]).validate()[0]).toContain('新闻池为空');
  });

  it('一条什么都不做的新闻被拒', () => {
    const errs = new NewsSet([def('news_x', { kind: 'Everyone' }, [])]).validate();
    expect(errs.some((e) => e.includes('没有任何效果'))).toBe(true);
  });

  it('重复 id 被拒', () => {
    const errs = new NewsSet([
      def('dup', { kind: 'Everyone' }, [{ action: 'add_cash', amount: 100 }]),
      def('dup', { kind: 'One', pick: 'Richest' }, [{ action: 'add_cash', amount: 100 }]),
    ]).validate();
    expect(errs.some((e) => e.includes('id 重复'))).toBe(true);
  });

  it('地档动词在人档下被拒、在地档下放行', () => {
    const damage = { action: 'damage', depth: { kind: 'Clear', seize: true }, area: 'street' } as const;
    const wrong = new NewsSet([def('n', { kind: 'Everyone' }, [damage])]).validate();
    expect(wrong.some((e) => e.includes('它打在一块地上，而这一条的作用域是人'))).toBe(true);
    const right = new NewsSet([def('n', { kind: 'Around' }, [damage])]).validate();
    expect(right).toEqual([]);
  });

  it('人物动词在地档下被拒', () => {
    const errs = new NewsSet([
      def('n', { kind: 'Around' }, [{ action: 'add_cash', amount: 100 }]),
    ]).validate();
    expect(errs.some((e) => e.includes('它打在一个人的身上，而这一条的作用域是一片地'))).toBe(true);
  });

  it('地块状态 0 天被拒', () => {
    const errs = new NewsSet([
      def('n', { kind: 'Around' }, [
        { action: 'land_status', status: 'price_hike', days: 0, area: 'street' },
      ]),
    ]).validate();
    expect(errs.some((e) => e.includes('地块状态天数是 0'))).toBe(true);
  });

  it('购地卡两档都拒（新闻不替人挑地）', () => {
    for (const scope of [{ kind: 'Everyone' } as const, { kind: 'Around' } as const]) {
      const errs = new NewsSet([def('n', scope, [{ action: 'buy_land' }])]).validate();
      expect(errs.some((e) => e.includes('玩家当场挑一块地'))).toBe(true);
    }
  });

  it('公有地拍卖：地档过，人档三种各拒', () => {
    const auction = { action: 'auction', area: 'street' } as const;
    expect(new NewsSet([def('n', { kind: 'Around' }, [auction])]).validate()).toEqual([]);
    for (const scope of [
      { kind: 'Everyone' } as const,
      { kind: 'One', pick: 'Richest' } as const,
      { kind: 'EveryoneIf', filter: { kind: 'OnFoot' } } as const,
    ]) {
      const errs = new NewsSet([def('n', scope, [auction])]).validate();
      expect(errs.some((e) => e.includes('作用域是人'))).toBe(true);
    }
  });

  it('机构档：同家过、串家拒、人档拒、机构档+打人拒', () => {
    const halt = { action: 'suspend', what: 'Bank', days: 3 } as const;
    expect(new NewsSet([def('n', { kind: 'Institution', what: 'Bank' }, [halt])]).validate()).toEqual(
      [],
    );
    const crossed = new NewsSet([
      def('n', { kind: 'Institution', what: 'StockMarket' }, [halt]),
    ]).validate();
    expect(crossed.some((e) => e.includes('不是同一家机构'))).toBe(true);
    for (const scope of [
      { kind: 'Everyone' } as const,
      { kind: 'One', pick: 'Richest' } as const,
      { kind: 'EveryoneIf', filter: { kind: 'OnFoot' } } as const,
      { kind: 'Around' } as const,
    ]) {
      const errs = new NewsSet([def('n', scope, [halt])]).validate();
      expect(errs.some((e) => e.includes('没点机构') || e.includes('不是同一家机构'))).toBe(true);
    }
    const wrong = new NewsSet([
      def('n', { kind: 'Institution', what: 'Bank' }, [{ action: 'add_cash', amount: 100 }]),
    ]).validate();
    expect(wrong.some((e) => e.includes('作用域是一家机构'))).toBe(true);
  });

  it('停摆 0 天被拒', () => {
    const errs = new NewsSet([
      def('n', { kind: 'Institution', what: 'Bank' }, [
        { action: 'suspend', what: 'Bank', days: 0 },
      ]),
    ]).validate();
    expect(errs.some((e) => e.includes('停摆天数是 0'))).toBe(true);
  });

  it('三张表互相一致：地档 ⟺ 带范围；挑客 ⟹ 地档', () => {
    const verbs = [
      { action: 'add_cash', amount: 100 },
      { action: 'deduct_cash', amount: 100 },
      { action: 'detain', place: 'Jail', turns: 3 },
      { action: 'release', place: 'Hospital' },
      { action: 'levy', basis: 'cash', percent: 5 },
      { action: 'land_status', status: 'price_hike', days: 5, area: 'street' },
      { action: 'damage', depth: { kind: 'Clear', seize: true }, area: { nearby: 1 } },
      { action: 'buy_land' },
      { action: 'reverse' },
      { action: 'stay', turns: 1 },
      { action: 'move_cap', turns: 3 },
      { action: 'summon_god' },
      { action: 'banish_god' },
      { action: 'auction', area: 'one' },
      { action: 'suspend', what: 'StockMarket', days: 3 },
    ] as const;
    for (const effect of verbs) {
      const ground = familyOf(effect) === 'Ground';
      expect(verbArea(effect) !== undefined).toBe(ground);
      expect(!onlyPublic(effect) || ground).toBe(true);
    }
  });

  it('release 只与筛同一处的 everyone_if 配', () => {
    const release = { action: 'release', place: 'Hospital' } as const;
    const hospital = { kind: 'EveryoneIf', filter: { kind: 'Detained', place: 'Hospital' } } as const;
    const jail = { kind: 'EveryoneIf', filter: { kind: 'Detained', place: 'Jail' } } as const;
    expect(mismatch(hospital, release)).toBeUndefined();
    expect(mismatch(jail, release)).toContain('不是同一个地方');
    expect(mismatch({ kind: 'Everyone' }, release)).toContain('没筛那一处');
  });

  it('税率必须是 1..100', () => {
    for (const percent of [0, 101, 250]) {
      const errs = new NewsSet([
        def('n', { kind: 'Everyone' }, [{ action: 'levy', basis: 'cash', percent }]),
      ]).validate();
      expect(errs.some((e) => e.includes('要写 1..=100'))).toBe(true);
    }
  });

  it('停走 0 回合被拒', () => {
    const errs = new NewsSet([
      def('n', { kind: 'Everyone' }, [{ action: 'stay', turns: 0 }]),
    ]).validate();
    expect(errs.some((e) => e.includes('停走回合数是 0'))).toBe(true);
  });

  it('真池子 36 条全部通过校验', () => {
    expect(realPool().validate()).toEqual([]);
    expect(realPool().list).toHaveLength(36);
  });
});

describe('新闻池：抽取', () => {
  it('findId 认 id 与序号，越界不回绕', () => {
    const set = realPool();
    expect(findId(set, 'news_001')).toBe(0);
    expect(findId(set, '0')).toBe(0);
    expect(findId(set, 'news_036')).toBe(35);
    expect(findId(set, '35')).toBe(35);
    expect(findId(set, 'news_999')).toBeUndefined();
    expect(findId(set, '36')).toBeUndefined();
    expect(findId(set, '')).toBeUndefined();
  });

  it('同场不连重：值域正好覆盖其余每一条', () => {
    const pool = 4;
    for (let last = 0; last < pool; last++) {
      const [lo, hi] = rollSpan(pool, last);
      const seen: number[] = [];
      for (let roll = lo; roll <= hi; roll++) seen.push(draw(pool, last, roll)!);
      expect(seen).not.toContain(last);
      expect(new Set(seen)).toEqual(new Set([0, 1, 2, 3].filter((i) => i !== last)));
    }
  });

  it('首播覆盖整副池（最后一条也抽得到）', () => {
    const [lo, hi] = rollSpan(4, null);
    const seen: number[] = [];
    for (let roll = lo; roll <= hi; roll++) seen.push(draw(4, null, roll)!);
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it('单条池与两条池', () => {
    expect(rollSpan(1, 0)).toEqual([0, 0]);
    expect(draw(1, 0, 0)).toBe(0);
    expect(rollSpan(2, 0)).toEqual([0, 0]);
    expect(draw(2, 0, 0)).toBe(1);
    expect(draw(2, 1, 0)).toBe(0);
  });

  it('空池不抽；越界回绕不 panic', () => {
    expect(draw(0, null, 0)).toBeNull();
    expect(draw(3, null, 99)).toBeLessThan(3);
    expect(draw(3, 0, 99)).toBeLessThan(3);
  });
});

describe('新闻：人档', () => {
  it('所得税：全场各扣现金 5%，播报者也不例外', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    fire(g, p0, 'news_012');
    expect(cash(g, p0)).toBe(9_500);
    expect(cash(g, p1)).toBe(9_500);
    // 「播」那一处写 lastNews：下一格抽签要躲开这一条
    expect(g.app.world.res(GameSession).lastNews).toBe(11);
    const fired = lastFired(g);
    expect(fired.news.audience.kind).toBe('People');
    if (fired.news.audience.kind === 'People') {
      expect(fired.news.audience.players).toHaveLength(4);
    }
  });

  it('richest 点的是钱不是座位：播报者最富时也挨刀', () => {
    const pool = new NewsSet([
      def('n_richest', { kind: 'One', pick: 'Richest' }, [{ action: 'deduct_cash', amount: 3000 }]),
    ]);
    const g = makeGame(21n, pool);
    const [p0, p1] = g.players as [Entity, Entity];
    g.app.world.get(p0, Wallet)!.cash = 30_000;
    g.app.world.get(p1, Wallet)!.cash = 10_000;
    fire(g, p0, 'n_richest');
    expect(cash(g, p0)).toBe(27_000);
    expect(cash(g, p1)).toBe(10_000);
  });

  it('random_other 永不含播报者：只剩他一人时抽不到人', () => {
    const pool = new NewsSet([
      def('n_other', { kind: 'One', pick: 'RandomOther' }, [{ action: 'deduct_cash', amount: 2000 }]),
    ]);
    const g = makeGame(21n, pool);
    // 另三位破产离场 → 场上只剩播报者
    const [p0, p1, p2, p3] = g.players as [Entity, Entity, Entity, Entity];
    for (const p of [p1, p2, p3]) ledgerOf(g).bankrupt(p, 0);
    fire(g, p0, 'n_other');
    expect(cash(g, p0)).toBe(10_000);
    const fired = lastFired(g);
    if (fired.news.audience.kind === 'People') expect(fired.news.audience.players).toEqual([]);
  });

  it('landlord 先数块再比现值；零地主不点名', () => {
    const g = makeGame();
    const [p0, p1, p2] = g.players as [Entity, Entity, Entity];
    own(g, 0, ledgerOf(g).idOf(p1)!);
    own(g, 1, ledgerOf(g).idOf(p1)!);
    own(g, 2, ledgerOf(g).idOf(p2)!);
    fire(g, p0, 'news_009');
    expect(cash(g, p1)).toBe(20_000);
    expect(cash(g, p2)).toBe(10_000);
    expect(cash(g, p0)).toBe(10_000);

    const empty = makeGame();
    const [q0] = empty.players as [Entity];
    fire(empty, q0, 'news_009');
    expect(cash(empty, q0)).toBe(10_000);
  });

  it('补助土地最少者；0 块并列时取回合序第一位', () => {
    const g = makeGame();
    const [p0, p1, p2] = g.players as [Entity, Entity, Entity];
    own(g, 0, ledgerOf(g).idOf(p1)!);
    own(g, 1, ledgerOf(g).idOf(p1)!);
    own(g, 2, ledgerOf(g).idOf(p2)!);
    fire(g, p0, 'news_010');
    expect(cash(g, p0)).toBe(15_000);
    expect(cash(g, p1)).toBe(10_000);
    expect(cash(g, p2)).toBe(10_000);
  });

  it('表扬股市大户：按持股总股数最多者领奖', () => {
    const g = makeGame();
    const [p0, p1, p2] = g.players as [Entity, Entity, Entity];
    g.app.world.get(p1, StockHoldings)!.set('stock_001', 100);
    g.app.world.get(p2, StockHoldings)!.set('stock_002', 50);
    fire(g, p0, 'news_011');
    expect(cash(g, p1)).toBe(20_000);
    expect(cash(g, p2)).toBe(10_000);
  });

  it('豪雨只按住步行的人；堵塞只按住开车的人', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    g.app.world.get(p1, Mount)!.value = 'Car';

    fire(g, p0, 'news_017');
    expect(g.app.world.get(p0, StaySentence)?.turnsLeft).toBe(1);
    expect(g.app.world.get(p1, StaySentence)).toBeUndefined();

    const g2 = makeGame();
    const [q0, q1] = g2.players as [Entity, Entity];
    g2.app.world.get(q1, Mount)!.value = 'Car';
    fire(g2, q0, 'news_018');
    expect(g2.app.world.get(q0, StaySentence)).toBeUndefined();
    expect(g2.app.world.get(q1, StaySentence)?.turnsLeft).toBe(1);
  });

  it('医院好消息只放医院里的人，监狱那位不动；延长住院只加医院里的人', () => {
    const g = makeGame();
    const [p0, p1, p2] = g.players as [Entity, Entity, Entity];
    g.app.world.set(p1, new Detention('Hospital', { kind: 'Turns', n: 2 }));
    g.app.world.set(p2, new Detention('Jail', { kind: 'Turns', n: 2 }));
    fire(g, p0, 'news_003');
    expect(g.app.world.get(p1, Detention)).toBeUndefined();
    expect(g.app.world.get(p2, Detention)?.place).toBe('Jail');
    const lifted = g.app.world.messages.read(Msg.DetentionLifted, 0)[0];
    expect(lifted.some((m) => m.player === p1)).toBe(true);

    const k = makeGame();
    const [k0, k1, k2] = k.players as [Entity, Entity, Entity];
    k.app.world.set(k1, new Detention('Hospital', { kind: 'Turns', n: 2 }));
    k.app.world.set(k2, new Detention('Jail', { kind: 'Turns', n: 2 }));
    fire(k, k0, 'news_004');
    expect(k.app.world.get(k1, Detention)?.term).toEqual({ kind: 'Turns', n: 5 });
    expect(k.app.world.get(k2, Detention)?.term).toEqual({ kind: 'Turns', n: 2 });
  });

  it('延长刑期把在狱者刑期加 3 天；无罪开释直接放人', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    g.app.world.set(p1, new Detention('Jail', { kind: 'Turns', n: 2 }));
    fire(g, p0, 'news_002');
    expect(g.app.world.get(p1, Detention)?.term).toEqual({ kind: 'Turns', n: 5 });
    fire(g, p0, 'news_001');
    expect(g.app.world.get(p1, Detention)).toBeUndefined();
  });

  it('储金红利：无贷款者按存款 10% 增加，有贷款者不动', () => {
    const g = makeGame();
    const [p0, p1, p2] = g.players as [Entity, Entity, Entity];
    const b1 = g.app.world.get(p1, BankBalance)!;
    const b2 = g.app.world.get(p2, BankBalance)!;
    b1.deposit = 1000;
    b2.deposit = 1000;
    b2.loan = 500;
    fire(g, p0, 'news_024');
    expect(b1.deposit).toBe(1100);
    expect(b2.deposit).toBe(1000);
  });
});

describe('新闻：地档', () => {
  it('锚点是播报者脚下最近那块地；强烈地震整街建筑降 1 级且不夺地', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    standNear(g, p0, 0);
    const pid = ledgerOf(g).idOf(p1)!;
    own(g, 0, pid, 2);
    own(g, 1, pid, 1);

    const street = areaOfLands(g.board, 0, 'street');
    fire(g, p0, 'news_019');

    const fired = lastFired(g);
    expect(fired.news.audience.kind).toBe('Ground');
    if (fired.news.audience.kind === 'Ground') {
      expect(fired.news.audience.center).toBe(0);
      for (const land of street) expect(fired.news.audience.lands).toContain(land);
    }
    expect(ledgerOf(g).view(0)!.level).toBe(1);
    expect(ledgerOf(g).view(1)!.level).toBe(0);
    expect(ledgerOf(g).view(0)!.owner).toBe(pid);
    expect(ledgerOf(g).view(1)!.owner).toBe(pid);
  });

  it('外星人攻打地球：范围清空夺地，范围内未拘留者丢车住院 3 天', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    standNear(g, p0, 0);
    const pid = ledgerOf(g).idOf(p1)!;
    own(g, 0, pid, 2);
    standNear(g, p1, 0);
    g.app.world.set(p1, new Mount('Car'));
    g.app.world.res(ItemSupply).take('Car', 1);
    const carBefore = g.app.world.res(ItemSupply).remaining('Car');
    fire(g, p0, 'news_005');
    expect(ledgerOf(g).view(0)!.owner).toBeNull();
    expect(ledgerOf(g).view(0)!.level).toBe(0);
    expect(g.app.world.get(p1, Mount)!.value).toBe('Foot');
    expect(g.app.world.get(p1, Detention)?.place).toBe('Hospital');
    expect(g.app.world.get(p1, Detention)?.term).toEqual({ kind: 'Turns', n: 3 });
    expect(g.app.world.res(ItemSupply).remaining('Car')).toBe(carBefore + 1);
  });

  it('清单含无主那块；征收只拆锚点那一块且不赔钱', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    standNear(g, p0, 0);
    const pid = ledgerOf(g).idOf(p1)!;
    own(g, 0, pid, 3); // 锚点自己
    own(g, 1, null, 1); // 隔壁无主
    const before = cash(g, p1);

    fire(g, p0, 'news_020');
    expect(ledgerOf(g).view(0)!.owner).toBeNull();
    expect(ledgerOf(g).view(0)!.level).toBe(0);
    expect(ledgerOf(g).view(1)!.level).toBe(1);
    expect(cash(g, p1)).toBe(before);
  });

  it('路段状态会自己到期', () => {
    const g = makeGame();
    const [p0] = g.players as [Entity];
    standNear(g, p0, 0);
    fire(g, p0, 'news_007');
    const street = areaOfLands(g.board, 0, 'street');
    for (const land of street) {
      const cell = landStatusCell(g.app.world, land);
      expect(cell?.status).toBe('PriceHike');
      expect(cell?.daysLeft).toBe(5);
    }
    for (let i = 0; i < 5; i++) ageLandStatuses(g.app.world);
    for (const land of street) expect(landStatusCell(g.app.world, land)).toBeUndefined();
  });

  it('地价税按现值现读 5%，物价翻倍不会二次缩放', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    own(g, 0, ledgerOf(g).idOf(p1)!);
    const base = ledgerOf(g).landValueOf(p1);
    const before = cash(g, p1);
    fire(g, p0, 'news_013');
    expect(before - cash(g, p1)).toBe(Math.floor((base * 5) / 100));

    const g2 = makeGame();
    const [q0, q1] = g2.players as [Entity, Entity];
    own(g2, 0, ledgerOf(g2).idOf(q1)!);
    g2.app.world.res(GameSession).priceIndex = 2;
    const base2 = ledgerOf(g2).landValueOf(q1);
    const before2 = cash(g2, q1);
    fire(g2, q0, 'news_013');
    expect(before2 - cash(g2, q1)).toBe(Math.floor((base2 * 5) / 100));
  });

  it('所得税按手上现金的 5% 收，存款不动', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    const beforeCash = cash(g, p1);
    const beforeDeposit = ledgerOf(g).bankOf(p1).deposit;
    fire(g, p0, 'news_012');
    expect(beforeCash - cash(g, p1)).toBe(Math.floor((beforeCash * 5) / 100));
    expect(ledgerOf(g).bankOf(p1).deposit).toBe(beforeDeposit);
  });

  it('公有地拍卖只挂无主的地，有主的不在名单上', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    standNear(g, p0, 0);
    const street = areaOfLands(g.board, 0, 'street');
    const pid = ledgerOf(g).idOf(p1)!;
    for (const land of street) if (land !== 0) own(g, land, pid, 1);
    own(g, 0, null);

    fire(g, p0, 'news_008');
    const fired = lastFired(g);
    if (fired.news.audience.kind === 'Ground') {
      expect(fired.news.audience.lands).toEqual([0]);
    }
    const auction = g.app.world.res(Auction);
    expect(auction.requested?.gavel.kind).toBe('Public');
    expect(auction.requested?.land).toBe(0);
    expect(auction.standby).toEqual([]);
    expect(
      touched(g.app.world, 0, [{ action: 'auction', area: 'street' }]),
    ).toEqual([0]);
  });
});

describe('新闻：机构档', () => {
  it('股市暂停交易 10 天：不接单、到期恢复', () => {
    const g = makeGame();
    const [p0] = g.players as [Entity];
    const session = g.app.world.res(GameSession);
    const holiday = g.app.world.res(HolidaySet);
    let tick = 0;
    while (!haltIsOpen(marketHaltNow(holiday, session, tick))) tick += 1;
    fire(g, p0, 'news_027');
    expect(session.suspensions.stockDaysLeft()).toBe(10);
    expect(marketHaltNow(holiday, session, tick)).toEqual({ kind: 'News', days: 10 });
    for (let i = 0; i < 10; i++) session.suspensions.age();
    expect(session.suspensions.stockDaysLeft()).toBe(0);
    expect(haltIsOpen(marketHaltNow(holiday, session, tick))).toBe(true);
    const fired = lastFired(g);
    if (fired.news.audience.kind === 'Institution') {
      expect(fired.news.audience.what).toBe('StockMarket');
      expect(fired.news.audience.days).toBe(10);
    }
  });

  it('银行停贷 15 天：所有存活玩家各自记暂停放款，更久的那张赢', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    const ledger = ledgerOf(g);
    fire(g, p0, 'news_023');
    expect(ledger.lendingHalted(p0)).toBe(true);
    expect(ledger.lendingHalted(p1)).toBe(true);
    expect(ledger.bankOf(p0).bankHaltDays).toBe(15);
    expect(ledger.bankOf(p1).bankHaltDays).toBe(15);
    ledger.haltLending(p0, 2);
    expect(ledger.bankOf(p0).bankHaltDays).toBe(15);
    ledger.haltLending(p0, 20);
    expect(ledger.bankOf(p0).bankHaltDays).toBe(20);
  });

  it('股市崩盘：12 支股票全部强制跌停 1 天', () => {
    const g = makeGame();
    const [p0] = g.players as [Entity];
    fire(g, p0, 'news_025');
    for (let i = 1; i <= 12; i++) {
      const id = `stock_${String(i).padStart(3, '0')}`;
      expect(stockStateOf(g.app.world, id)?.forcedDownDays).toBe(1);
    }
  });

  it('个股停牌 15 天，再由恢复上市解除', () => {
    const g = makeGame();
    const [p0] = g.players as [Entity];
    fire(g, p0, 'news_028');
    const suspended = Array.from({ length: 12 }, (_, i) => `stock_${String(i + 1).padStart(3, '0')}`)
      .filter((id) => (stockStateOf(g.app.world, id)?.suspendDays ?? 0) > 0);
    expect(suspended).toHaveLength(1);
    expect(stockStateOf(g.app.world, suspended[0]!)?.suspendDays).toBe(15);
    fire(g, p0, 'news_029');
    expect(stockStateOf(g.app.world, suspended[0]!)?.suspendDays).toBe(0);
  });

  it('取得税按持仓市值的 5% 收，存款不动', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    g.app.world.get(p1, StockHoldings)!.set('stock_001', 100);
    const price = ledgerOf(g).stockPrice('stock_001');
    const beforeCash = cash(g, p1);
    const beforeDeposit = ledgerOf(g).bankOf(p1).deposit;
    fire(g, p0, 'news_014');
    expect(beforeCash - cash(g, p1)).toBe(Math.floor((100 * price * 5) / 100));
    expect(ledgerOf(g).bankOf(p1).deposit).toBe(beforeDeposit);
  });

  it('工厂排污罚款：随机一家企业账上 -10000 并强制跌停 3 天', () => {
    const g = makeGame();
    const [p0] = g.players as [Entity];
    fire(g, p0, 'news_031');
    let hit: string | undefined;
    for (let i = 1; i <= 12; i++) {
      const id = `stock_${String(i).padStart(3, '0')}`;
      if (stockStateOf(g.app.world, id)?.forcedDownDays === 3) hit = id;
    }
    expect(hit).toBeDefined();
    expect(g.app.world.res(CompanyLedgers).find(hit!)?.net()).toBe(-10000);
  });
});
