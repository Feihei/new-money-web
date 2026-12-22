/**
 * 敌意值（P2-12）：组件的规矩、逐条记账点、AI 选目标的那把尺。
 *
 * 敌意值**不是钱**：它只回答「电脑最想坑谁」。所以用例读的都是
 * 「A 对 B 的敌意变成了多少」，不读账户。
 *
 * 依据：02 §3.7 / §12.4、04 §0.2–0.3 / §3、06 §5.1 / §6.2、07 §3.3(10)。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet } from '../src/core/game/cards';
import { attach } from '../src/core/game/gods';
import { gainCard } from '../src/core/game/hand';
import { Hostility, hostilityOf, mostHostile, updateHostility } from '../src/core/game/hostility';
import { BuildingLevel, Facility, Owner } from '../src/core/game/land';
import {
  MagicFilterOverride,
  MagicRitual,
  magicSpellSystem,
  settleMagicLandingSystem,
  type MagicFilter,
  type MagicSpell,
} from '../src/core/game/magic';
import { priceOf } from '../src/core/game/market';
import { Msg } from '../src/core/game/msgs';
import { TurnOrder } from '../src/core/game/order';
import { PendingDecision, Landing } from '../src/core/game/landing';
import { phase, setPhase } from '../src/core/game/phase';
import {
  Ally,
  Bankrupt,
  Detention,
  Heading,
  setAlly,
  TokenPosition,
  Wallet,
} from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { restoreSnapshot } from '../src/core/game/resume';
import { captureSnapshot } from '../src/core/game/snapshot';
import { Ledger } from '../src/core/game/settle';
import { StockSet } from '../src/core/game/stock';
import { beginTurnSystem } from '../src/core/game/turn';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const loadStocks = (): StockSet => StockSet.fromJson(readJson('stocks/stocks.json'));

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
}

function makeGame(): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    stocks: loadStocks(),
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    fateCards: CardSet.fromJson(readJson('cards/fate_cards.json')),
    itemCards: CardSet.fromJson(readJson('cards/item_cards.json')),
    epoch: new GameDate(2048, 1, 2),
    setup: {
      players: [
        { name: '甲', color: [1.0, 0.3, 0.3], gender: 'Male' },
        { name: '乙', color: [0.3, 0.5, 1.0], gender: 'Male' },
        { name: '丙', color: [0.3, 0.85, 0.4], gender: 'Female' },
        { name: '丁', color: [0.95, 0.75, 0.2], gender: 'Female' },
      ],
    },
  });
  return { app, board, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) g.app.update();
}

/** 只对一种消息作答的假读者（直接调系统时用）。 */
function reader(type: unknown, batch: unknown[]) {
  return { read: (t: unknown) => (t === type ? batch : []) } as never;
}

const noMessages = { read: () => [] } as never;

/** 起局并推到当前玩家的 `WaitRoll`（路上清空，免得随机刷出的神混进来）。 */
function pair(g: Game): { w: World; p0: Entity; p1: Entity } {
  for (let i = 0; i < 6 && phase(g.app.world) !== 'WaitRoll'; i++) step(g);
  expect(phase(g.app.world)).toBe('WaitRoll');
  const p0 = g.order.current()!;
  const p1 = g.players.find((p) => p !== p0)!;
  return { w: g.app.world, p0, p1 };
}

/** 把某人摆到某格并把状态机推进到 `Landed`（落格链整条跑一遍）。 */
function landHere(g: Game, player: Entity, tile: number): void {
  const w = g.app.world;
  w.get(player, TokenPosition)!.tile = tile;
  w.get(player, Heading)!.value = 'Forward';
  setPhase(w, 'Landed');
  step(g);
}

const tileOf = (g: Game, land: number): number => g.board.tilesBoundToLand(land)[0]!;

/** 把地块记到某人名下（`null` = 无主）并设层数。 */
function setLand(g: Game, land: number, owner: Entity | null, level = 0): void {
  const w = g.app.world;
  const e = w.res(ActiveBoard).lands.get(land)!;
  w.get(e, Owner)!.id = owner === null ? null : w.res(Ledger).idOf(owner)!;
  w.get(e, BuildingLevel)!.level = level;
}

const setCash = (g: Game, player: Entity, value: number): void => {
  g.app.world.get(player, Wallet)!.cash = value;
};

const cashOf = (g: Game, player: Entity): number => g.app.world.res(Ledger).balance(player);

/** 打一张道具卡（走真入口：请求 → `playCardSystem` → 门）。 */
function playItem(g: Game, player: Entity, id: string, aim: unknown = null): void {
  const w = g.app.world;
  gainCard(w, player, id);
  w.send(Msg.PlayCardRequested, { player, card: id, aim });
  step(g, 3);
}

/** 答掉挂着的那一扇窗（收据 / 报价之类）。 */
function answerWindow(g: Game): void {
  const w = g.app.world;
  const active = w.res(PendingDecision).active();
  if (!active) return;
  w.send(Msg.DecisionChosen, { player: active[0], action: 'Acknowledge' });
  step(g, 2);
}

// ===== 魔法屋的夹具（照 magic.test.ts 的写法） =====

function magicTile(g: Game): number {
  const at = g.board.tiles.findIndex((t) => t.kind === 'magic');
  expect(at).toBeGreaterThanOrEqual(0);
  return at;
}

/** 踩魔法屋：名单收成给定的一批人。 */
function openMagic(g: Game, actor: Entity, targets: Entity[]): void {
  const w = g.app.world;
  const tile = magicTile(g);
  w.setRes(new TurnOrder([actor]));
  w.res(MagicFilterOverride).value = 'Walker';
  w.res(Landing).value = {
    player: actor,
    tile,
    kind: 'magic',
    domain: 'Magic',
    land: undefined,
  };
  settleMagicLandingSystem(w, noMessages);
  expect(w.res(MagicRitual).draft).not.toBeNull();
  w.res(MagicRitual).draft = ['Walker', targets] as [MagicFilter, Entity[]];
}

/** 点一道法术。 */
function pick(g: Game, actor: Entity, spell: MagicSpell): void {
  const w = g.app.world;
  magicSpellSystem(w, reader(Msg.MagicSpellPicked, [{ player: actor, spell }]));
}

// ===== 组件的规矩 =====

describe('敌意值：组件的规矩（04 §0.2）', () => {
  it('自己对自己无效；负增量减不动一个零；结果截 0', () => {
    const g = makeGame();
    const w = g.app.world;
    const [a, b] = g.players as [Entity, Entity];
    updateHostility(w, a, a, 100);
    expect(hostilityOf(w, a, a)).toBe(0);
    updateHostility(w, a, b, -5);
    expect(hostilityOf(w, a, b)).toBe(0);
    updateHostility(w, a, b, 30);
    expect(hostilityOf(w, a, b)).toBe(30);
    updateHostility(w, a, b, -100);
    expect(hostilityOf(w, a, b)).toBe(0);
  });

  it('对盟友加正敌意当场解盟（双向都摘掉）', () => {
    const g = makeGame();
    const w = g.app.world;
    const [a, b] = g.players as [Entity, Entity];
    setAlly(w, a, b, 7);
    updateHostility(w, a, b, 10);
    expect(w.get(a, Ally)).toBeUndefined();
    expect(w.get(b, Ally)).toBeUndefined();
  });

  it('mostHostile 只看正数，并列取座位号小的', () => {
    const g = makeGame();
    const w = g.app.world;
    const [a, b, c, d] = g.players as [Entity, Entity, Entity, Entity];
    updateHostility(w, a, c, 50);
    updateHostility(w, a, b, 50);
    expect(mostHostile(w, a)).toBe(b); // 并列取座位号小的
    updateHostility(w, a, c, 20);
    expect(mostHostile(w, a)).toBe(c); // 70 > 50
    expect(mostHostile(w, d)).toBeUndefined();
  });

  it('开局每人一张敌意表，全是 0', () => {
    const g = makeGame();
    const w = g.app.world;
    for (const p of g.players) {
      expect(w.get(p, Hostility)?.values.length).toBe(4);
      expect(w.get(p, Hostility)?.values.every((v) => v === 0)).toBe(true);
    }
  });
});

// ===== 付租与住店 =====

describe('敌意值：付租与住店（02 §12.4）', () => {
  it('付过路费：付款人记恨地主，账额 ÷ 100', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 2); // 南京路 2 级 → 过路费 450
    landHere(g, p0, tileOf(g, 0));
    expect(hostilityOf(w, p0, p1)).toBe(4); // trunc(450 / 100)
  });

  it('同盟：总额含伙伴那一份，地主与伙伴各记自己那一份', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    const p2 = g.players.find((p) => p !== p0 && p !== p1)!;
    setLand(g, 0, p1, 2); // 南京路 2 级 → 450
    setLand(g, 1, p2, 2); // 汉口路 2 级，同一条街 → 450
    setAlly(w, p1, p2, 7);
    landHere(g, p0, tileOf(g, 0));
    expect(hostilityOf(w, p0, p1)).toBe(9); // trunc(900 / 100)
    expect(hostilityOf(w, p0, p2)).toBe(4); // trunc(450 / 100)
  });

  it('免费卡把账免了，敌意照样记上（先记后问，04 §3.21）', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 3, p1, 5); // 徐家汇 5 级 → 过路费 8000（够大，免罪卡会被问）
    gainCard(w, p0, 'item_free');
    landHere(g, p0, tileOf(g, 3));
    const gate = w.res(PendingDecision).active();
    expect(gate?.[1].kind).toBe('Passive');
    // 敌意在问免罪卡**之前**就记上了：8000 ÷ 100 = 80
    expect(hostilityOf(w, p0, p1)).toBe(80);
  });

  it('住旅馆：住宿的人记恨店主 20 × 天数 × 物价指数', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 2, p1, 1); // 外滩商业区
    w.set(w.res(ActiveBoard).lands.get(2)!, new Facility('hotel'));
    const before = cashOf(g, p0);
    landHere(g, p0, tileOf(g, 2));
    const drop = before - cashOf(g, p0); // 500 × 天数
    expect(drop % 500).toBe(0);
    expect(hostilityOf(w, p0, p1)).toBe((drop / 500) * 20);
  });
});

// ===== 逐卡记账点 =====

describe('敌意值：逐卡记账点（04 §3）', () => {
  it('均富卡：现金高于平均的那些人记恨出牌人', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    for (const p of g.players) setCash(g, p, 0);
    setCash(g, p1, 3000);
    playItem(g, p0, 'item_share');
    // 平均 750：p1 多出 2250 → trunc(2250 / 100) = 22
    expect(hostilityOf(w, p1, p0)).toBe(22);
  });

  it('均贫卡：对方现金多出来的那一半记成敌意', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setCash(g, p0, 0);
    setCash(g, p1, 3000);
    playItem(g, p0, 'item_split', { kind: 'Player', player: p1 });
    // 平均 1500：p1 多出 1500 → 15
    expect(hostilityOf(w, p1, p0)).toBe(15);
  });

  it('购地卡：原地主记恨出牌人（地价 × PI × (等级+2)/5）', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 2);
    g.app.world.get(p0, TokenPosition)!.tile = tileOf(g, 0);
    playItem(g, p0, 'item_grab');
    expect(hostilityOf(w, p1, p0)).toBe(1200); // trunc(1500 × 1 × 4 / 5)
  });

  it('拍卖卡：原地主记恨出牌人（流拍也记）', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 2);
    g.app.world.get(p0, TokenPosition)!.tile = tileOf(g, 0);
    playItem(g, p0, 'item_auction');
    expect(hostilityOf(w, p1, p0)).toBe(1200);
  });

  it('恶魔卡：同路段每一块的地主各记 等级 × 30 × PI', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    const p2 = g.players.find((p) => p !== p0 && p !== p1)!;
    setLand(g, 0, p1, 2);
    setLand(g, 1, p2, 1);
    playItem(g, p0, 'item_demon', { kind: 'Land', land: 0 });
    expect(hostilityOf(w, p1, p0)).toBe(60);
    expect(hostilityOf(w, p2, p0)).toBe(30);
  });

  it('怪兽卡：原地主记 等级 × 30 × PI', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 3);
    playItem(g, p0, 'item_monster', { kind: 'Land', land: 0 });
    expect(hostilityOf(w, p1, p0)).toBe(90);
  });

  it('拆除卡：原地主记固定 30 × PI（与等级无关）', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 3);
    playItem(g, p0, 'item_demolish', { kind: 'Land', land: 0 });
    expect(hostilityOf(w, p1, p0)).toBe(30);
  });

  it('抢夺卡：被抢的人记恨出牌人，金额是被抢那件东西的价', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    gainCard(w, p1, 'item_frame'); // 陷害卡 20 点券
    playItem(g, p0, 'item_steal', { kind: 'Player', player: p1, steal: { card: 'item_frame' } });
    expect(hostilityOf(w, p1, p0)).toBe(20);
  });

  it('冬眠卡：每一位记恨出牌人 150 × PI', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    playItem(g, p0, 'item_hibernate');
    expect(hostilityOf(w, p1, p0)).toBe(150);
  });

  it('陷害卡：原目标对出牌人 +150 × PI（在免罪卡之前记）', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    playItem(g, p0, 'item_frame', { kind: 'Player', player: p1 });
    expect(hostilityOf(w, p1, p0)).toBe(150);
    expect(w.get(p1, Detention)).toBeDefined();
  });

  it('查税卡：被查的人记恨出牌人，税额 ÷ 100', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setCash(g, p1, 10000);
    playItem(g, p0, 'item_tax', { kind: 'Player', player: p1 });
    // 税 = trunc(10000 × 20%) = 2000 → 20
    expect(hostilityOf(w, p1, p0)).toBe(20);
  });

  it('黑卡：持股的人记恨出牌人 持股数 × 跌幅 ÷ 200', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    const ledger = w.res(Ledger);
    const stock = 'stock_001';
    const before = priceOf(w, stock)!;
    ledger.setHoldings(p1, stock, 100);
    playItem(g, p0, 'item_black', { kind: 'Stock', stock });
    const drop = before - priceOf(w, stock)!;
    expect(drop).toBeGreaterThan(0);
    expect(hostilityOf(w, p1, p0)).toBe(Math.trunc((100 * drop) / 200));
  });
});

// ===== 魔法屋与神明 =====

describe('敌意值：魔法屋与神明（06 §5.1 / §6.2）', () => {
  it('女巫的坐牢：目标对造访者 +90 × PI', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const victim = g.players[1]!;
    openMagic(g, caster, [victim]);
    pick(g, caster, 'Jail');
    expect(hostilityOf(w, victim, caster)).toBe(90);
    expect(w.get(victim, Detention)?.place).toBe('Jail');
  });

  it('女巫的住院：目标对造访者 +90 × PI', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const victim = g.players[1]!;
    openMagic(g, caster, [victim]);
    pick(g, caster, 'Hospital');
    expect(hostilityOf(w, victim, caster)).toBe(90);
  });

  it('恶魔附身：地主对附身者 +30 × PI', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 2);
    attach(w, p0, 'Devil', 0);
    const before = hostilityOf(w, p1, p0);
    landHere(g, p0, tileOf(g, 0));
    answerWindow(g);
    expect(hostilityOf(w, p1, p0) - before).toBe(30);
  });

  it('土地公夺地：原地主对附身者 + 地价 × PI × (等级+2)/5', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 2);
    attach(w, p0, 'LandDeity', 0);
    const before = hostilityOf(w, p1, p0);
    landHere(g, p0, tileOf(g, 0));
    answerWindow(g);
    expect(hostilityOf(w, p1, p0) - before).toBe(1200); // trunc(1500 × 4 / 5)
  });
});

// ===== 同盟每日与破产 =====

describe('敌意值：同盟每日与破产（02 §9.3 / 04 §3.29）', () => {
  it('同盟每天：双方各 −20 × 物价指数', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    updateHostility(w, p0, p1, 100);
    updateHostility(w, p1, p0, 100);
    setAlly(w, p0, p1, 7);
    beginTurnSystem(w, noMessages);
    expect(hostilityOf(w, p0, p1)).toBe(80);
    expect(hostilityOf(w, p1, p0)).toBe(80);
  });

  it('减不动的零还是零（负增量对 0 不动）', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setAlly(w, p0, p1, 7);
    beginTurnSystem(w, noMessages);
    expect(hostilityOf(w, p0, p1)).toBe(0);
  });

  it('破产：他人对这一位的敌意清零', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 2);
    setCash(g, p0, 0); // 付不起 → 当场破产
    updateHostility(w, p1, p0, 50);
    landHere(g, p0, tileOf(g, 0));
    expect(w.has(p0, Bankrupt)).toBe(true);
    expect(hostilityOf(w, p1, p0)).toBe(0);
  });
});

// ===== 存档 =====

describe('敌意值：存档', () => {
  it('快照带走敌意值，读档写回', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    updateHostility(w, p1, p0, 123);
    const snap = captureSnapshot(w);
    const seat = w.res(Ledger).idOf(p0)!;
    const seat1 = w.res(Ledger).idOf(p1)!;
    expect(snap.players.find((p) => p.id === seat1)?.hostility?.[seat]).toBe(123);

    const g2 = makeGame();
    const w2 = g2.app.world;
    restoreSnapshot(w2, snap);
    const p1b = g2.players.find((p) => w2.res(Ledger).idOf(p) === seat1)!;
    expect(w2.get(p1b, Hostility)?.values[seat]).toBe(123);
  });
});
