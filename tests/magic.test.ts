/**
 * 魔法屋（magic.ts，P13a + P13c）：摇条件、筛人、12 道法术、免疫矩阵。
 *
 * 验收读的是「世界变成了什么样」：谁被关起来、哪块地长了一层、谁的点券多了、
 * 回合有没有交出去 —— 不看日志。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { Rng } from '../src/core/rng';
import { ActiveBoard } from '../src/core/game/active';
import { Auction } from '../src/core/game/auction';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet, ItemCards } from '../src/core/game/cards';
import { Possession } from '../src/core/game/gods';
import { Hand } from '../src/core/game/hand';
import { Inventory, ITEM_PRICE } from '../src/core/game/items';
import { BuildingLevel, Mortgaged, Owner } from '../src/core/game/land';
import {
  castStep,
  drawFilter,
  FILTER_WEIGHTS,
  filterTargets,
  MAGIC_DAYS,
  MAGIC_FILTERS,
  MAGIC_FILTER_LABEL,
  MAGIC_SPELLS,
  MAGIC_SPELL_DESC,
  MAGIC_SPELL_LABEL,
  MagicFilterOverride,
  MagicRitual,
  magicSpellSystem,
  settleMagicLandingSystem,
  TOTAL_WEIGHT,
  topBy,
  wealthOf,
  weightedFilter,
  type MagicFilter,
  type MagicSpell,
} from '../src/core/game/magic';
import { Msg } from '../src/core/game/msgs';
import { TurnOrder } from '../src/core/game/order';
import { decisionSystem, Landing, type Landed } from '../src/core/game/landing';
import { passiveAnswerSystem } from '../src/core/game/passive';
import { PendingDecision } from '../src/core/game/pending';
import { TurnPhase, setPhase } from '../src/core/game/phase';
import {
  BankBalance,
  Bankrupt,
  Detention,
  Gender,
  Heading,
  Mount,
  Points,
  StaySentence,
  TokenPosition,
  Wallet,
} from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import type { PassiveMove } from '../src/core/game/msgs';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));
const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
}

/** 四人：P0/P1 男，P2/P3 女（与参考夹具同一副牌桌）。 */
function makeGame(seed = 21n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    fateCards: CardSet.fromJson(readJson('cards/fate_cards.json')),
    itemCards: CardSet.fromJson(readJson('cards/item_cards.json')),
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 4, 1),
    setup: {
      players: [
        { name: '姬百年', color: [1.0, 0.3, 0.3], gender: 'Male' },
        { name: '范一文', color: [0.3, 0.5, 1.0], gender: 'Male' },
        { name: '钱多多', color: [0.3, 0.85, 0.4], gender: 'Female' },
        { name: '赵四', color: [0.95, 0.75, 0.2], gender: 'Female' },
      ],
    },
  });
  return { app, board, ...handles };
}

function msgs<T>(w: World, type: MessageType<T>): T[] {
  return w.messages.read(type, 0)[0] as T[];
}

/** 只对一种消息作答的假读者（直接调系统时用）。 */
function reader(type: unknown, batch: unknown[]) {
  return { read: (t: unknown) => (t === type ? batch : []) } as never;
}

const noMessages = { read: () => [] } as never;

function ledgerOf(g: Game): Ledger {
  return g.app.world.res(Ledger);
}

function cash(g: Game, e: Entity): number {
  return ledgerOf(g).balance(e);
}

/** 直接调系统时不经过帧循环：读 `pending` 才是「它打算把回合交给谁」。 */
function pendingPhase(g: Game): string {
  return g.app.world.state(TurnPhase).pending;
}

function magicTile(g: Game): number {
  const at = g.board.tiles.findIndex((t) => t.kind === 'magic');
  expect(at).toBeGreaterThanOrEqual(0);
  return at;
}

/** 把某人放到某块地绑定的第一格上（地法术读脚下那一格）。 */
function standOnLand(g: Game, actor: Entity, land: number): void {
  g.app.world.get(actor, TokenPosition)!.tile = g.board.tilesBoundToLand(land)[0]!;
}

function own(g: Game, land: number, owner: number | null, level = 0, mortgaged = false): void {
  const e = g.app.world.res(ActiveBoard).lands.get(land)!;
  g.app.world.get(e, Owner)!.id = owner;
  g.app.world.get(e, BuildingLevel)!.level = level;
  g.app.world.get(e, Mortgaged)!.proceeds = mortgaged ? 1000 : 0;
}

function itemCard(
  g: Game,
  filter: (card: { id: string; passive?: string | null; costPoints: number }) => boolean,
): { id: string; costPoints: number } {
  const card = g.app.world.res(ItemCards).set.cards.find(filter);
  expect(card).not.toBeUndefined();
  return card!;
}

/** 把一张被动卡直接塞进手里（绕开抽卡；判据仍是手牌里有没有）。 */
function givePassive(g: Game, who: Entity, passive: 'forgive' | 'shift'): void {
  const card = itemCard(g, (c) => c.passive === passive);
  g.app.world.get(who, Hand)!.cards.push(card.id);
}

/** 踩魔法屋：条件钉住（默认「走路的人」），并把轮转收成一个人，名单因此可预期。 */
function openMagic(
  g: Game,
  actor: Entity,
  pinned: MagicFilter | null = 'Walker',
): { filter: MagicFilter; targets: Entity[] } {
  const w = g.app.world;
  const tile = magicTile(g);
  w.setRes(new TurnOrder([actor]));
  w.res(MagicFilterOverride).value = pinned;
  const landed: Landed = { player: actor, tile, kind: 'magic', domain: 'Magic', land: undefined };
  w.res(Landing).value = landed;
  settleMagicLandingSystem(w, noMessages);
  const draft = w.res(MagicRitual).draft;
  expect(draft).not.toBeNull();
  return { filter: draft![0], targets: draft![1] };
}

/** 点一道法术（窗口必须已经开着）；返回是否还挂着门的那一问。 */
function pick(g: Game, actor: Entity, spell: MagicSpell): boolean {
  const w = g.app.world;
  const batch = [{ player: actor, spell }];
  magicSpellSystem(w, reader(Msg.MagicSpellPicked, batch));
  const active = w.res(PendingDecision).active();
  return active !== undefined && active[1].kind === 'Passive';
}

function answerPassive(g: Game, actor: Entity, move: PassiveMove): void {
  const w = g.app.world;
  passiveAnswerSystem(w, reader(Msg.PassiveAnswered, [{ player: actor, move }]));
}

function leave(g: Game, actor: Entity): void {
  const w = g.app.world;
  decisionSystem(w, reader(Msg.DecisionChosen, [{ player: actor, action: 'Acknowledge' }]));
  // 窗口收掉后的下一帧：草稿与之同生同灭
  magicSpellSystem(w, noMessages);
}

// ===== 表形状 =====

describe('表形状', () => {
  it('11 条条件、12 道法术、文案齐全', () => {
    expect(MAGIC_FILTERS).toHaveLength(11);
    expect(new Set(MAGIC_FILTERS).size).toBe(11);
    expect(MAGIC_SPELLS).toHaveLength(12);
    expect(new Set(MAGIC_SPELLS).size).toBe(12);
    for (const f of MAGIC_FILTERS) expect(MAGIC_FILTER_LABEL[f].length).toBeGreaterThan(0);
    for (const s of MAGIC_SPELLS) {
      expect(MAGIC_SPELL_LABEL[s].length).toBeGreaterThan(0);
      expect(MAGIC_SPELL_DESC[s].length).toBeGreaterThan(0);
    }
  });

  it('权重表与条件表同宽同集，总和 21；走路的人权重 1', () => {
    expect(FILTER_WEIGHTS).toHaveLength(11);
    expect(new Set(FILTER_WEIGHTS.map(([f]) => f))).toEqual(new Set(MAGIC_FILTERS));
    expect(FILTER_WEIGHTS.reduce((s, [, w]) => s + w, 0)).toBe(TOTAL_WEIGHT);
    expect(TOTAL_WEIGHT).toBe(21);
    expect(FILTER_WEIGHTS.find(([f]) => f === 'Walker')![1]).toBe(1);
    for (const [f, w] of FILTER_WEIGHTS) if (f !== 'Walker') expect(w).toBe(2);
  });

  it('女巫判 3 天', () => {
    expect(MAGIC_DAYS).toBe(3);
  });
});

// ===== 摇条件 =====

describe('摇条件', () => {
  it('同种子同序列；抽数落在 1..=21', () => {
    const a = new Rng(99n);
    const b = new Rng(99n);
    const first = Array.from({ length: 40 }, () => weightedFilter(a));
    const second = Array.from({ length: 40 }, () => weightedFilter(b));
    expect(first).toEqual(second);
    for (const f of first) expect(MAGIC_FILTERS).toContain(f);
  });

  it('走路的人明显少于其他每一条（降权 1:2）', () => {
    const rng = new Rng(1234n);
    const counts = new Map<MagicFilter, number>();
    for (let i = 0; i < 4200; i++) {
      const f = weightedFilter(rng);
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
    const walker = counts.get('Walker') ?? 0;
    const girls = counts.get('AllGirls') ?? 0;
    expect(walker).toBeGreaterThan(80);
    expect(walker).toBeLessThan(450);
    expect(girls).toBeGreaterThan(walker * 1.5);
  });

  it('摇出来的条件一定筛得出人（筛空就重摇）', () => {
    for (let seed = 1n; seed <= 40n; seed++) {
      const g = makeGame(seed);
      const w = g.app.world;
      const actor = w.q1(Wallet).map(([e]) => e)[0]!;
      w.setRes(new TurnOrder([actor]));
      const [filter, found] = drawFilter(w, new Rng(seed), actor, null);
      expect(MAGIC_FILTERS).toContain(filter);
      expect(found.length).toBeGreaterThan(0);
    }
  });

  it('钉住条件时不重摇：空名单也照开窗口', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = w.q1(Wallet).map(([e]) => e)[0]!;
    const { filter, targets } = openMagic(g, actor, 'OnCar');
    expect(filter).toBe('OnCar');
    expect(targets).toEqual([]);
    expect(w.res(PendingDecision).active()?.[1]).toEqual({ kind: 'MagicSpell', filter: 'OnCar' });
  });
});

// ===== 11 条筛选 =====

describe('筛人', () => {
  it('走路的人 = 此刻行动的那一位', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1] = g.players;
    w.setRes(new TurnOrder([p1!]));
    expect(filterTargets(w, 'Walker', p1!)).toEqual([p1]);
    expect(filterTargets(w, 'Walker', p0!)).toEqual([p0]);
  });

  it('性别读组件，不读姓名', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1, p2, p3] = g.players;
    expect(filterTargets(w, 'AllGirls', p0!)).toEqual([p2, p3]);
    expect(filterTargets(w, 'AllBoys', p0!)).toEqual([p0, p1]);
    // 把 P0 改成女生：名单立刻跟着变
    w.set(p0!, new Gender('Female'));
    expect(filterTargets(w, 'AllGirls', p0!)).toEqual([p0, p2, p3]);
  });

  it('载具与神灵附身', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1, p2, p3] = g.players;
    w.get(p1!, Mount)!.value = 'Bike';
    w.get(p2!, Mount)!.value = 'Car';
    w.set(p3!, new Possession('BigRich'));
    expect(filterTargets(w, 'OnBike', p0!)).toEqual([p1]);
    expect(filterTargets(w, 'OnCar', p0!)).toEqual([p2]);
    expect(filterTargets(w, 'Possessed', p0!)).toEqual([p3]);
  });

  it('存款/现金/点券/地块最多；并列取回合序第一个；0 也合法', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0] = g.players;
    // 名单顺序 = `solvent()` 的顺序（生成序 = 回合序）
    const order = ledgerOf(g).solvent().map(([e]) => e);
    const [a, b, c] = order;
    for (const e of order) {
      w.get(e, Wallet)!.cash = 0;
      w.get(e, BankBalance)!.deposit = 0;
    }
    expect(filterTargets(w, 'TopCash', p0!)).toEqual([a]); // 全是 0：先出现的那位
    w.get(a!, Wallet)!.cash = 9000;
    w.get(b!, Wallet)!.cash = 9000;
    w.get(c!, Wallet)!.cash = 10;
    expect(filterTargets(w, 'TopCash', p0!)).toEqual([a]);
    w.get(b!, BankBalance)!.deposit = 5000;
    expect(filterTargets(w, 'TopDeposit', p0!)).toEqual([b]);
    w.get(c!, Points)!.points = 7;
    w.get(a!, Points)!.points = 7;
    expect(filterTargets(w, 'TopPoints', p0!)).toEqual([a]);
    expect(topBy([a!, b!], () => 3)).toEqual([a]);
  });

  it('土地最多与财产最多：地块数、现金+存款−贷款+地值', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1, p2, p3] = g.players;
    const land = g.board.lands[0]!.id;
    own(g, land, 1);
    expect(filterTargets(w, 'TopLands', p0!)).toEqual([p1]);
    // 财产：P2 没有地但现金多
    w.get(p2!, Wallet)!.cash = 999999;
    w.get(p1!, Wallet)!.cash = 0;
    w.get(p1!, BankBalance)!.deposit = 0;
    expect(filterTargets(w, 'TopWealth', p0!)).toEqual([p2]);
    expect(wealthOf(w, p2!)).toBeGreaterThan(wealthOf(w, p3!));
  });

  it('破产者不在名单；恶人也不在（无 PlayerTag）', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1, p2] = g.players;
    w.set(p1!, new Bankrupt());
    expect(filterTargets(w, 'AllBoys', p0!)).toEqual([p0]);
    expect(filterTargets(w, 'AllGirls', p0!)).toEqual([p2, g.players[3]]);
    expect(filterTargets(w, 'Walker', p1!)).toEqual([p1]); // 走路的人仍是他自己（不靠名单）
  });
});

// ===== 窗口 =====

describe('法术窗口', () => {
  it('接线：落格链自己摇条件、写草稿、把窗口摆成 MagicSpell', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.order.current()!;
    w.get(actor, TokenPosition)!.tile = magicTile(g);
    w.res(MagicFilterOverride).value = 'Walker';
    setPhase(w, 'Landed');
    g.app.update();
    expect(w.res(PendingDecision).active()?.[1]).toEqual({ kind: 'MagicSpell', filter: 'Walker' });
    expect(w.res(MagicRitual).draft).toEqual(['Walker', [actor]]);
  });

  it('窗口 = MagicSpell(filter)，草稿与之一致，名单不上屏', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    const { filter, targets } = openMagic(g, actor, 'AllGirls');
    expect(filter).toBe('AllGirls');
    expect(targets).toEqual([g.players[2], g.players[3]]);
    expect(w.res(PendingDecision).active()).toEqual([
      actor,
      { kind: 'MagicSpell', filter: 'AllGirls' },
    ]);
    expect(msgs(w, Msg.MagicOffered)).toEqual([{ player: actor }]);
  });

  it('不是窗口主语的点选不算回答', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    openMagic(g, actor, 'Walker');
    const picked = pick(g, g.players[1]!, 'Jail');
    expect(picked).toBe(false);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('MagicSpell');
    expect(w.res(MagicRitual).draft).not.toBeNull();
  });

  it('离开：清窗口、清草稿、交还回合', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    openMagic(g, actor, 'Walker');
    leave(g, actor);
    expect(w.res(PendingDecision).active()).toBeUndefined();
    expect(w.res(MagicRitual).draft).toBeNull();
    expect(pendingPhase(g)).toBe('TurnEnd');
  });

  it('空名单施法：发 MagicCast（空 targets）并交还回合', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    openMagic(g, actor, 'OnCar');
    pick(g, actor, 'SellCards');
    const cast = msgs(w, Msg.MagicCast).at(-1)!;
    expect(cast.spell).toBe('SellCards');
    expect(cast.targets).toEqual([]);
    expect(w.res(MagicRitual).draft).toBeNull();
    expect(pendingPhase(g)).toBe('TurnEnd');
  });
});

// ===== 12 道法术 =====

describe('法术', () => {
  it('得一张卡：手牌 +1，走同一条发牌（满了挤最前）', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    openMagic(g, actor, 'Walker');
    const before = w.get(actor, Hand)!.cards.length;
    pick(g, actor, 'GainCard');
    expect(w.get(actor, Hand)!.cards.length).toBe(before + 1);
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([actor]);
  });

  it('就地加盖：脚下那块地免费升一级，不看所有权、不花施法者的钱', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const owner = g.players[1]!;
    const land = g.board.lands[0]!.id;
    own(g, land, 1, 0);
    standOnLand(g, owner, land);
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([owner])); // 名单跟着走路的人走 → 归业主
    w.res(MagicRitual).draft = ['Walker', [owner]];
    const casterCash = cash(g, caster);
    pick(g, caster, 'BuildHere');
    expect(w.get(w.res(ActiveBoard).lands.get(land)!, BuildingLevel)!.level).toBe(1);
    expect(cash(g, caster)).toBe(casterCash);
  });

  it('加盖落空：押着的与满级的都不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    const land = g.board.lands[0]!.id;
    const max = w.res(GameRules).maxBuildingLevel;
    own(g, land, 0, max); // 满级
    standOnLand(g, actor, land);
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'BuildHere');
    expect(w.get(w.res(ActiveBoard).lands.get(land)!, BuildingLevel)!.level).toBe(max);
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([]);
    // 押着的地也不动
    own(g, land, 0, 0, true);
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'BuildHere');
    expect(w.get(w.res(ActiveBoard).lands.get(land)!, BuildingLevel)!.level).toBe(0);
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([]);
  });

  it('存现金：全部现金转进存款', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    w.get(actor, Wallet)!.cash = 5000;
    w.get(actor, BankBalance)!.deposit = 100;
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'BankCash');
    expect(cash(g, actor)).toBe(0);
    expect(w.get(actor, BankBalance)!.deposit).toBe(5100);
  });

  it('存现金落空：现金为 0 时不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    w.get(actor, Wallet)!.cash = 0;
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'BankCash');
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([]);
  });

  it('抽命运 3 张：三条 CardDrawn，法术仍算落到他头上', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'DrawFate');
    expect(msgs(w, Msg.CardDrawn).filter((m) => m.player === actor)).toHaveLength(3);
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([actor]);
  });

  it('变卖所有卡：一张不剩，按九折换成点券', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    const a = itemCard(g, () => true);
    const b = itemCard(g, (c) => c.id !== a.id);
    w.get(actor, Hand)!.cards.push(a.id, b.id);
    const before = w.get(actor, Points)!.points;
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'SellCards');
    expect(w.get(actor, Hand)!.cards).toEqual([]);
    expect(w.get(actor, Points)!.points - before).toBe(
      Math.floor((a.costPoints * 90) / 100) + Math.floor((b.costPoints * 90) / 100),
    );
  });

  it('变卖所有卡落空：空手不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    w.get(actor, Hand)!.cards.length = 0;
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'SellCards');
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([]);
  });

  it('变卖所有道具：清空道具栏，按标价换点券', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    const bag = w.get(actor, Inventory)!;
    bag.gain('Mine', 2);
    const before = w.get(actor, Points)!.points;
    const expected = bag.entries().reduce((s, [k, n]) => s + ITEM_PRICE[k] * n, 0);
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'SellItems');
    expect(bag.isEmpty()).toBe(true);
    expect(w.get(actor, Points)!.points - before).toBe(expected);
  });

  it('变卖道具落空：空栏不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    w.get(actor, Inventory)!.clearAll();
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'SellItems');
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([]);
  });

  it('坐牢 3 天；住院 3 天（女巫的天数自己定，不读神明）', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'Jail');
    expect(w.get(actor, Detention)!.place).toBe('Jail');
    expect(w.get(actor, Detention)!.term).toEqual({ kind: 'Turns', n: 3 });
  });

  it('住院：送进医院 3 天', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'Hospital');
    expect(w.get(actor, Detention)!.place).toBe('Hospital');
    expect(w.get(actor, Detention)!.term).toEqual({ kind: 'Turns', n: 3 });
  });

  it('原地停留：下一个行动回合走不了（1 回合）', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'Stay');
    expect(w.get(actor, StaySentence)!.turnsLeft).toBe(1);
  });

  it('向后转：方向翻过来', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    w.get(actor, Heading)!.value = 'Forward';
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'TurnBack');
    expect(w.get(actor, Heading)!.value).toBe('Backward');
  });

  it('就地拆除：降一级，地还是他的', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    const land = g.board.lands[0]!.id;
    own(g, land, 0, 2);
    standOnLand(g, actor, land);
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'Demolish');
    const e = w.res(ActiveBoard).lands.get(land)!;
    expect(w.get(e, BuildingLevel)!.level).toBe(1);
    expect(w.get(e, Owner)!.id).toBe(0);
  });

  it('拆除落空：空地不塌成负数', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    const land = g.board.lands[0]!.id;
    own(g, land, 0, 0);
    standOnLand(g, actor, land);
    openMagic(g, actor, 'Walker');
    pick(g, actor, 'Demolish');
    expect(w.get(w.res(ActiveBoard).lands.get(land)!, BuildingLevel)!.level).toBe(0);
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([]);
  });

  it('拍卖当格土地：挂上拍卖台，回合不在这里收（交给拍卖机）', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const owner = g.players[1]!;
    const land = g.board.lands[0]!.id;
    own(g, land, 1, 1);
    standOnLand(g, owner, land);
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([owner]));
    w.res(MagicRitual).draft = ['Walker', [owner]];
    pick(g, caster, 'AuctionHere');
    const requested = w.res(Auction).requested;
    expect(requested?.land).toBe(land);
    expect(requested?.gavel).toEqual({ kind: 'Card', founder: caster });
    expect(pendingPhase(g)).not.toBe('TurnEnd');
  });

  it('拍卖落空（押着的地）：发空名单凭据并交还回合', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const owner = g.players[1]!;
    const land = g.board.lands[0]!.id;
    own(g, land, 1, 1, true);
    standOnLand(g, owner, land);
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([owner]));
    w.res(MagicRitual).draft = ['Walker', [owner]];
    pick(g, caster, 'AuctionHere');
    expect(w.res(Auction).requested).toBeNull();
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([]);
    expect(pendingPhase(g)).toBe('TurnEnd');
  });

  it('castStep 直调：坐牢/住院/停留/转向不归它管（归门）', () => {
    const g = makeGame();
    const w = g.app.world;
    const actor = g.players[0]!;
    const gavel = { kind: 'Card', founder: actor } as const;
    for (const spell of ['Jail', 'Hospital', 'Stay', 'TurnBack'] as const) {
      expect(castStep(w, spell, actor, gavel)).toBe(false);
    }
  });
});

// ===== 免疫矩阵 =====

describe('免疫矩阵', () => {
  it('免罪卡挡坐牢：吃掉一张、发 MagicBlocked、不进 targets', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const victim = g.players[1]!;
    givePassive(g, victim, 'forgive');
    const held = w.get(victim, Hand)!.cards.length;
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([victim]));
    w.res(MagicRitual).draft = ['Walker', [victim]];
    const parked = pick(g, caster, 'Jail');
    expect(parked).toBe(true);
    answerPassive(g, victim, { kind: 'Use' });
    expect(w.get(victim, Detention)).toBeUndefined();
    expect(w.get(victim, Hand)!.cards.length).toBe(held - 1);
    expect(msgs(w, Msg.MagicBlocked)).toEqual([{ player: caster, spell: 'Jail', victim }]);
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([]);
    expect(pendingPhase(g)).toBe('TurnEnd');
  });

  it('免罪卡不挡其余十道：停留照写、卡一张不花', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const victim = g.players[1]!;
    givePassive(g, victim, 'forgive');
    const held = w.get(victim, Hand)!.cards.length;
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([victim]));
    w.res(MagicRitual).draft = ['Walker', [victim]];
    expect(pick(g, caster, 'Stay')).toBe(false);
    expect(w.get(victim, StaySentence)!.turnsLeft).toBe(1);
    expect(w.get(victim, Hand)!.cards.length).toBe(held);
  });

  it('嫁祸卡只对坐牢/住院：转给下一位，原主不进 targets', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const victim = g.players[1]!;
    const scapegoat = g.players[2]!;
    givePassive(g, victim, 'shift');
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([victim]));
    w.res(MagicRitual).draft = ['Walker', [victim]];
    expect(pick(g, caster, 'Jail')).toBe(true);
    answerPassive(g, victim, { kind: 'Shift', to: scapegoat });
    expect(w.get(victim, Detention)).toBeUndefined();
    expect(w.get(scapegoat, Detention)!.place).toBe('Jail');
    expect(msgs(w, Msg.MagicCast).at(-1)!.targets).toEqual([scapegoat]);
  });

  it('大福神不挡坐牢（神明豁免的是厄运，女巫的法术不是厄运）', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const victim = g.players[1]!;
    w.set(victim, new Possession('BigFortune'));
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([victim]));
    w.res(MagicRitual).draft = ['Walker', [victim]];
    expect(pick(g, caster, 'Jail')).toBe(false);
    expect(w.get(victim, Detention)!.place).toBe('Jail');
  });

  it('大衰神不加倍天数：仍 3 天', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const victim = g.players[1]!;
    w.set(victim, new Possession('BigDoom'));
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([victim]));
    w.res(MagicRitual).draft = ['Walker', [victim]];
    expect(pick(g, caster, 'Hospital')).toBe(false);
    expect(w.get(victim, Detention)!.term).toEqual({ kind: 'Turns', n: 3 });
  });

  it('只有持卡者被保护：施法者身上的卡不会替目标挡', () => {
    const g = makeGame();
    const w = g.app.world;
    const caster = g.players[0]!;
    const victim = g.players[1]!;
    givePassive(g, caster, 'forgive');
    openMagic(g, caster, 'Walker');
    w.setRes(new TurnOrder([victim]));
    w.res(MagicRitual).draft = ['Walker', [victim]];
    expect(pick(g, caster, 'Jail')).toBe(false);
    expect(w.get(victim, Detention)!.place).toBe('Jail');
  });
});
