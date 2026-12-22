/** 命运牌堆（deck.ts / cards.ts）：定序发牌、抽穿重发、三条动词与拘留；道具卡 30 张逐张一例。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { Auction } from '../src/core/game/auction';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet, ItemCards, type CardDef } from '../src/core/game/cards';
import { Deck, Decks } from '../src/core/game/deck';
import { Possession } from '../src/core/game/gods';
import { gainCard, Hand, playDeny } from '../src/core/game/hand';
import { Inventory } from '../src/core/game/items';
import { BuildingLevel, Facility, Mortgaged, Owner, PlotKind } from '../src/core/game/land';
import { PendingDecision, detain } from '../src/core/game/landing';
import { priceOf, stockStateOf } from '../src/core/game/market';
import { Msg } from '../src/core/game/msgs';
import { carriedBomb, occupancyOnTile, Occupancy } from '../src/core/game/occupancy';
import { phase, setPhase, TurnPhase } from '../src/core/game/phase';
import {
  Ally,
  BankBalance,
  Detention,
  Hibernation,
  Heading,
  Mount,
  Sleepwalk,
  StaySentence,
  TokenPosition,
  MoveCap,
  Wallet,
} from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { LandStatusCell } from '../src/core/game/status';
import { StockSet } from '../src/core/game/stock';
import { beginTurnSystem } from '../src/core/game/turn';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';
import { Rng } from '../src/core/rng';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const loadFate = (): CardSet => CardSet.fromJson(readJson('cards/fate_cards.json'));

class Events {
  private cursors = new Map<unknown, number>();
  private all = new Map<unknown, unknown[]>();

  constructor(private readonly w: World) {}

  track<T>(type: MessageType<T>): void {
    if (!this.cursors.has(type)) this.cursors.set(type, 0);
  }

  collect(): void {
    for (const [type, cursor] of this.cursors) {
      const [msgs, next] = this.w.messages.read(type as MessageType<unknown>, cursor);
      this.cursors.set(type, next);
      const arr = this.all.get(type) ?? [];
      arr.push(...msgs);
      this.all.set(type, arr);
    }
  }

  of<T>(type: MessageType<T>): T[] {
    return (this.all.get(type) ?? []) as T[];
  }
}

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
  ev: Events;
}

/** 演示盘 5 号格是命运格。 */
const FATE_TILE = 5;

function makeGame(fateCards: CardSet = loadFate()): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    stocks: undefined,
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    fateCards,
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [
    Msg.CashChanged,
    Msg.PointsChanged,
    Msg.CardDrawn,
    Msg.PlayerDetained,
    Msg.PlayerBankrupt,
    Msg.DetentionSkipped,
  ]) {
    ev.track(t);
  }
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

/** 把当前回合玩家挪到某格并推进到 Landed，让落格链整条跑一遍。 */
function land(g: Game, tile: number): Entity {
  const w = g.app.world;
  const player = g.order.current()!;
  w.get(player, TokenPosition)!.tile = tile;
  setPhase(w, 'WaitRoll');
  step(g);
  setPhase(w, 'Landed');
  step(g);
  return player;
}

/** 读掉挂着的卡面窗口（Landed → WaitDecision → 回答 → TurnEnd → 下一位）。 */
function answer(g: Game): void {
  const w = g.app.world;
  step(g); // 进 WaitDecision
  const active = w.res(PendingDecision).active();
  if (active) w.send(Msg.DecisionChosen, { player: active[0], action: 'Acknowledge' });
  step(g, 3); // 回答 → TurnEnd → 下一位 TurnStart
}

const card = (id: string, effects: CardDef['effects']): CardDef => ({
  id,
  type: 'fate',
  title: '命运',
  desc: id,
  target: 'self',
  passive: null,
  costPoints: 0,
  stock: 0,
  effects,
});

describe('牌堆', () => {
  it('定序牌按数据行序发，抽穿后从头再来', () => {
    const deck = Deck.dealt('fate', 7, new Rng(1n));
    expect(deck.total()).toBe(7);
    expect(deck.remaining()).toBe(7);
    const first = [0, 1, 2, 3, 4, 5, 6].map(() => deck.draw(new Rng(1n)));
    expect(first).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(deck.remaining()).toBe(0);
    expect(deck.drawn()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // 抽穿重发：丢弃堆清空、从头再来
    expect(deck.draw(new Rng(1n))).toBe(0);
    expect(deck.total()).toBe(7);
    expect(deck.drawn()).toEqual([0]);
  });

  it('洗牌牌一张不漏且对种子敏感', () => {
    const orderOf = (seed: bigint): number[] => {
      const deck = Deck.dealt('item', 7, new Rng(seed));
      return [0, 1, 2, 3, 4, 5, 6].map(() => deck.draw(new Rng(seed))!);
    };
    const a = orderOf(5n);
    expect([...a].sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const b = orderOf(6n);
    expect(a).not.toEqual(b);
  });

  it('空牌堆抽不出牌，但 Decks 不崩', () => {
    const decks = Decks.dealt(0, new Rng(3n));
    expect(decks.fate.draw(new Rng(3n))).toBeUndefined();
  });
});

describe('卡面数据', () => {
  it('命运池 37 张、校验干净', () => {
    const set = loadFate();
    expect(set.cards.length).toBe(37);
    expect(set.validate()).toEqual([]);
    expect(set.find('fate_001')!.effects).toEqual([{ action: 'own_demolish' }]);
    expect(set.find('fate_034')!.effects).toEqual([
      { action: 'detain', place: 'Jail', turns: 3 },
    ]);
  });

  it('命运池 37 张按固定顺序循环发牌', () => {
    const total = loadFate().cards.length;
    const deck = Deck.dealt('fate', total, new Rng(7n));
    const rng = new Rng(7n);
    const first = Array.from({ length: total }, () => deck.draw(rng));
    expect(first).toEqual(Array.from({ length: total }, (_, i) => i));
    expect(deck.remaining()).toBe(0);
    expect(deck.draw(rng)).toBe(0);
  });

  it('命运卡面配套且校验干净，汽车撞电线杆只丢车', () => {
    const fate = loadFate();
    expect(fate.find('fate_012')!.effects).toEqual([{ action: 'lose_mount' }]);
    const items = CardSet.fromJson(readJson('cards/item_cards.json'));
    expect(items.validate()).toEqual([]);
    expect(items.find('item_split')!.effects).toEqual([{ action: 'share_cash', scope: 'pair' }]);
    expect(items.find('item_share')!.effects).toEqual([{ action: 'share_cash', scope: 'all' }]);
    expect(items.find('item_split')!.costPoints).toBe(200);
    expect(items.find('item_share')!.costPoints).toBe(200);
  });

  it('不认识的动词与去处当场报错', () => {
    expect(() => CardSet.fromJson([{ id: 'x', type: 'fate', title: 't', desc: 'd', effects: [{ action: 'teleport' }] }])).toThrow();
    expect(() =>
      CardSet.fromJson([{ id: 'x', type: 'fate', title: 't', desc: 'd', effects: [{ action: 'detain', place: 'moon', turns: 1 }] }]),
    ).toThrow();
  });

  it('校验拦下空卡池与非法金额', () => {
    expect(new CardSet([]).validate().length).toBeGreaterThan(0);
    const set = new CardSet([{ ...card('x', [{ action: 'add_cash', amount: 0 }]) }]);
    expect(set.validate().length).toBeGreaterThan(0);
  });
});

describe('命运格落格', () => {
  it('抽到入狱命运：挂拘留、挪到死胡同、开卡面窗口，不动现金', () => {
    const g = makeGame(new CardSet([loadFate().find('fate_034')!]));
    const w = g.app.world;
    step(g);
    const p = land(g, FATE_TILE);

    expect(w.get(p, Detention)!.place).toBe('Jail');
    expect(w.get(p, Detention)!.term).toEqual({ kind: 'Turns', n: 3 });
    expect(w.get(p, TokenPosition)!.tile).toBe(2); // 2 号格是监狱分支的接入点
    expect(g.ev.of(Msg.PlayerDetained)).toEqual([
      { player: p, place: 'Jail', junction: 2, end: { col: 4, row: 0 } },
    ]);
    expect(g.ev.of(Msg.CashChanged)).toEqual([]);
    expect(g.ev.of(Msg.CardDrawn).map((m) => m.card.id)).toEqual(['fate_034']);

    expect(w.res(PendingDecision).active()).toEqual([
      p,
      { kind: 'Card', card: { id: 'fate_034', title: '坐牢（一）', desc: '直接入狱 3 天。' } },
    ]);
  });

  it('卡面窗口答完才收摊', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    land(g, FATE_TILE);
    expect(w.res(PendingDecision).active()).toBeDefined();
    answer(g);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('中奖卡加钱、税卡扣钱，都走现金流水', () => {
    const add = makeGame(new CardSet([card('win', [{ action: 'add_cash', amount: 4000 }])]));
    step(add);
    const p0 = land(add, FATE_TILE);
    expect(add.app.world.get(p0, Wallet)!.cash).toBe(14_000);
    expect(add.ev.of(Msg.CashChanged)).toEqual([{ player: p0, delta: 4_000, balance: 14_000 }]);
    answer(add);

    const tax = makeGame(new CardSet([card('tax', [{ action: 'deduct_cash', amount: 5000 }])]));
    step(tax);
    const p1 = land(tax, FATE_TILE);
    expect(tax.app.world.get(p1, Wallet)!.cash).toBe(5_000);
    expect(tax.ev.of(Msg.CashChanged)).toEqual([{ player: p1, delta: -5_000, balance: 5_000 }]);
  });

  it('命运：强制拆除自家楼按层补偿，强制征收空地带地价补偿', () => {
    const board = loadBoard('prototype');
    for (const [id, level] of [
      ['fate_001', 2],
      ['fate_002', 0],
    ] as const) {
      const g = makeGame(new CardSet([loadFate().find(id)!]));
      const w = g.app.world;
      step(g);
      const p = g.order.current()!;
      const e = w.res(ActiveBoard).lands.get(0)!;
      const ledger = w.res(Ledger);
      w.get(e, Owner)!.id = ledger.idOf(p)!;
      w.get(e, BuildingLevel)!.level = level;
      const def = board.land(0)!;
      const comp = level > 0 ? level * (def.upgradeCost ?? 0) : (def.price ?? 0);
      const before = w.get(p, Wallet)!.cash;
      land(g, FATE_TILE);
      answer(g);
      expect(w.get(e, BuildingLevel)!.level).toBe(0);
      expect(w.get(e, Owner)!.id).toBe(id === 'fate_002' ? null : ledger.idOf(p));
      expect(w.get(p, Wallet)!.cash).toBe(before + comp);
    }
  });

  it('命运：冒名贷款直接背债；侵入银行转走他人 10% 存款进自己存款', () => {
    const g = makeGame(new CardSet([loadFate().find('fate_003')!]));
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    const bank = w.get(p, BankBalance)!;
    const loanBefore = bank.loan;
    land(g, FATE_TILE);
    answer(g);
    expect(bank.loan).toBe(loanBefore + 10_000);

    const g2 = makeGame(new CardSet([loadFate().find('fate_005')!]));
    const w2 = g2.app.world;
    step(g2);
    const p0 = g2.order.current()!;
    const p1 = g2.players.find((x) => x !== p0)!;
    const b0 = w2.get(p0, BankBalance)!;
    const b1 = w2.get(p1, BankBalance)!;
    b0.deposit = 500;
    b1.deposit = 1000;
    land(g2, FATE_TILE);
    answer(g2);
    expect(b0.deposit).toBe(600);
    expect(b1.deposit).toBe(900);
  });

  it('扣不起当场破产，卡面照样挂出来', () => {
    const g = makeGame(new CardSet([card('tax', [{ action: 'deduct_cash', amount: 5000 }])]));
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    w.get(p, Wallet)!.cash = 1_000;
    land(g, FATE_TILE);
    expect(w.get(p, Wallet)!.cash).toBe(0);
    expect(g.ev.of(Msg.PlayerBankrupt).length).toBe(1);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('Card');
  });

  it('出国不挪棋子：junction 就是脚下那格、end 为空', () => {
    const g = makeGame(new CardSet([card('trip', [{ action: 'detain', place: 'Away', turns: 2 }])]));
    const w = g.app.world;
    step(g);
    const p = land(g, FATE_TILE);
    expect(w.get(p, Detention)!.place).toBe('Away');
    expect(w.get(p, TokenPosition)!.tile).toBe(FATE_TILE);
    expect(g.ev.of(Msg.PlayerDetained)).toEqual([
      { player: p, place: 'Away', junction: FATE_TILE, end: null },
    ]);
  });

  it('两张拘留比长度：短的不覆盖长的，长的覆盖短的', () => {
    const g = makeGame(new CardSet([loadFate().find('fate_034')!]));
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    land(g, FATE_TILE); // 3 天

    w.get(p, TokenPosition)!.tile = 8;
    detain(w, p, 'Jail', 1);
    expect(w.get(p, Detention)!.term).toEqual({ kind: 'Turns', n: 3 });
    detain(w, p, 'Jail', 5);
    expect(w.get(p, Detention)!.term).toEqual({ kind: 'Turns', n: 5 });
  });
});

// ===== P1-6：道具卡 30 张 =====

const loadItems = (): CardSet => CardSet.fromJson(readJson('cards/item_cards.json'));
const loadStocks = (): StockSet => StockSet.fromJson(readJson('stocks/stocks.json'));

function makeItemGame(itemCards: CardSet = loadItems()): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    stocks: loadStocks(),
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    fateCards: loadFate(),
    itemCards,
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [Msg.CardPlayed, Msg.LandBought, Msg.CashChanged, Msg.PlayerDetained, Msg.PassiveUsed]) {
    ev.track(t);
  }
  return { app, board, ev, ...handles };
}

function atWait(g: Game): { p0: Entity; p1: Entity } {
  for (let i = 0; i < 10 && phase(g.app.world) !== 'WaitRoll'; i++) step(g);
  expect(phase(g.app.world)).toBe('WaitRoll');
  const p0 = g.order.current()!;
  const p1 = g.players.find((p) => p !== p0)!;
  return { p0, p1 };
}

function playItem(
  g: Game,
  p: Entity,
  id: string,
  aim: Parameters<typeof playDeny>[3] = null,
): void {
  const w = g.app.world;
  gainCard(w, p, id);
  w.send(Msg.PlayCardRequested, { player: p, card: id, aim });
  step(g, 3);
}

function landEntity(g: Game, id: number): Entity {
  return g.app.world.res(ActiveBoard).lands.get(id)!;
}

function setOwner(g: Game, id: number, p: Entity | null): void {
  const w = g.app.world;
  w.get(landEntity(g, id), Owner)!.id = p === null ? null : w.res(Ledger).idOf(p)!;
}

function ownerId(g: Game, id: number): number | null {
  return g.app.world.res(Ledger).view(id)!.owner;
}

function levelOf(g: Game, id: number): number {
  return g.app.world.get(landEntity(g, id), BuildingLevel)!.level;
}

function setLevel(g: Game, id: number, n: number): void {
  g.app.world.get(landEntity(g, id), BuildingLevel)!.level = n;
}

function plotOf(g: Game, id: number): number {
  return g.app.world.get(landEntity(g, id), PlotKind)?.kind ?? 0;
}

function setPlot(g: Game, id: number, n: number): void {
  const w = g.app.world;
  const e = landEntity(g, id);
  const held = w.get(e, PlotKind);
  if (held) held.kind = n;
  else w.set(e, new PlotKind(n));
}

function setFacility(g: Game, id: number, kind: 'mall' | 'hotel' | 'gas_station' | 'lab' | 'park'): void {
  g.app.world.set(landEntity(g, id), new Facility(kind));
}

function standOnLand(g: Game, p: Entity, id: number): void {
  g.app.world.get(p, TokenPosition)!.tile = g.board.tilesBoundToLand(id)[0]!;
}

function cashOf(g: Game, p: Entity): number {
  return g.app.world.res(Ledger).balance(p);
}

describe('道具卡 30 张：数据与价格', () => {
  it('30 张齐全、校验干净，价格按 04 §1 表对齐', () => {
    const set = loadItems();
    expect(set.cards.length).toBe(30);
    expect(set.validate()).toEqual([]);
    const prices: Record<string, number> = {
      item_share: 200,
      item_split: 200,
      item_grab: 35,
      item_exchange_land: 25,
      item_exchange_house: 20,
      item_turn: 20,
      item_rebuild: 15,
      item_auction: 20,
      item_angel: 160,
      item_demon: 180,
      item_monster: 60,
      item_demolish: 15,
      item_steal: 25,
      item_stay: 20,
      item_hibernate: 100,
      item_sleepwalk: 25,
      item_frame: 20,
      item_revenge: 20,
      item_shift: 40,
      item_free: 25,
      item_insulate: 25,
      item_banish: 10,
      item_summon: 20,
      item_red: 50,
      item_black: 30,
      item_tax: 35,
      item_hike: 35,
      item_seal: 35,
      item_ally: 40,
      item_turtle: 70,
    };
    for (const [id, cost] of Object.entries(prices)) {
      expect(set.find(id)?.costPoints, id).toBe(cost);
    }
    expect(set.find('item_tax')!.effects).toEqual([{ action: 'levy', basis: 'cash', percent: 20 }]);
    expect(set.find('item_grab')!.target).toBe('foot_land');
    expect(set.find('item_auction')!.target).toBe('foot_land');
  });
});

describe('道具卡 30 张：逐张一例', () => {
  it('均富卡：全场现金平分，余数消失', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const ledger = g.app.world.res(Ledger);
    ledger.credit(p1, 3); // 10000 + 10003 = 20003 → 每人 10001，余 1 消失
    playItem(g, p0, 'item_share');
    expect(cashOf(g, p0)).toBe(10_001);
    expect(cashOf(g, p1)).toBe(10_001);
  });

  it('均贫卡：与目标两人平分，余数消失', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    w.get(p0, Wallet)!.cash = 10_000;
    w.get(p1, Wallet)!.cash = 5; // 10005 / 2 = 5002 余 1
    playItem(g, p0, 'item_split', { kind: 'Player', player: p1 });
    expect(cashOf(g, p0)).toBe(5_002);
    expect(cashOf(g, p1)).toBe(5_002);
  });

  it('购地卡：只能买脚下他人地，价进原地主存款，建筑随地', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const ledger = g.app.world.res(Ledger);
    setOwner(g, 0, p1);
    setLevel(g, 0, 2);
    standOnLand(g, p0, 0);
    const dep = ledger.bankOf(p1).deposit;
    playItem(g, p0, 'item_grab');
    expect(ownerId(g, 0)).toBe(ledger.idOf(p0));
    expect(levelOf(g, 0)).toBe(2);
    expect(cashOf(g, p0)).toBe(10_000 - (1_500 + 2 * 800));
    expect(ledger.bankOf(p1).deposit).toBe(dep + 1_500 + 2 * 800);
    expect(cashOf(g, p1)).toBe(10_000);
  });

  it('换地卡：交换地主，建筑与等级留原地', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const ledger = g.app.world.res(Ledger);
    setOwner(g, 0, p0);
    setLevel(g, 0, 2);
    setOwner(g, 1, p1);
    setLevel(g, 1, 0);
    standOnLand(g, p0, 0);
    gainCard(g.app.world, p0, 'item_exchange_land');
    expect(playDeny(g.app.world, p0, 'item_exchange_land', { kind: 'Land', land: 1 })).toBeUndefined();
    g.app.world.send(Msg.PlayCardRequested, {
      player: p0,
      card: 'item_exchange_land',
      aim: { kind: 'Land', land: 1 },
    });
    step(g, 3);
    expect(g.app.world.get(p0, Hand)!.holds('item_exchange_land')).toBe(false);
    expect(ownerId(g, 0)).toBe(ledger.idOf(p1));
    expect(ownerId(g, 1)).toBe(ledger.idOf(p0));
    expect(levelOf(g, 0)).toBe(2);
    expect(levelOf(g, 1)).toBe(0);
    expect(cashOf(g, p0)).toBe(10_000);
  });

  it('换屋卡：交换建筑类型与等级，地主不变', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const ledger = g.app.world.res(Ledger);
    setOwner(g, 0, p0);
    setLevel(g, 0, 2);
    setPlot(g, 0, 0);
    setOwner(g, 1, p1);
    setLevel(g, 1, 4);
    setPlot(g, 1, 1);
    standOnLand(g, p0, 0);
    playItem(g, p0, 'item_exchange_house', { kind: 'Land', land: 1 });
    expect(ownerId(g, 0)).toBe(ledger.idOf(p0));
    expect(ownerId(g, 1)).toBe(ledger.idOf(p1));
    expect(levelOf(g, 0)).toBe(4);
    expect(levelOf(g, 1)).toBe(2);
    expect(plotOf(g, 0)).toBe(1);
    expect(plotOf(g, 1)).toBe(0);
  });

  it('改建卡：小地块 0↔1 且类型非 0 时等级压到 1；设施换类型也压级', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    setOwner(g, 0, p1);
    setLevel(g, 0, 3);
    setPlot(g, 0, 0);
    standOnLand(g, p0, 0);
    playItem(g, p0, 'item_rebuild');
    expect(plotOf(g, 0)).toBe(1);
    expect(levelOf(g, 0)).toBe(1);
    expect(ownerId(g, 0)).toBe(w.res(Ledger).idOf(p1));
    playItem(g, p0, 'item_rebuild');
    expect(plotOf(g, 0)).toBe(0);
    expect(levelOf(g, 0)).toBe(1);
    expect(cashOf(g, p0)).toBe(10_000);

    setOwner(g, 2, p1);
    setLevel(g, 2, 3);
    setFacility(g, 2, 'mall');
    standOnLand(g, p0, 2);
    playItem(g, p0, 'item_rebuild', { kind: 'Land', land: 2, building: 'gas_station' });
    expect(w.res(Ledger).facilityOf(2)).toBe('gas_station');
    expect(levelOf(g, 2)).toBe(1);
  });

  it('天使卡：小地块同路段整段升级，设施只升目标一块', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const ledger = g.app.world.res(Ledger);
    setOwner(g, 0, p1);
    setLevel(g, 0, 1);
    setOwner(g, 1, p1);
    setLevel(g, 1, 0);
    playItem(g, p0, 'item_angel', { kind: 'Land', land: 0 });
    expect(levelOf(g, 0)).toBe(2);
    expect(levelOf(g, 1)).toBe(1);
    expect(ownerId(g, 0)).toBe(ledger.idOf(p1));
    expect(cashOf(g, p0)).toBe(10_000);

    setOwner(g, 2, p1);
    setLevel(g, 2, 1);
    setFacility(g, 2, 'mall');
    playItem(g, p0, 'item_angel', { kind: 'Land', land: 2 });
    expect(levelOf(g, 2)).toBe(2);
    expect(ledger.facilityOf(2)).toBe('mall');
  });

  it('恶魔卡：小地块整段夷平，设施只拆目标且地主保留', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const ledger = g.app.world.res(Ledger);
    setOwner(g, 0, p1);
    setLevel(g, 0, 3);
    setPlot(g, 0, 1);
    setOwner(g, 1, p1);
    setLevel(g, 1, 2);
    setPlot(g, 1, 1);
    playItem(g, p0, 'item_demon', { kind: 'Land', land: 0 });
    expect(levelOf(g, 0)).toBe(0);
    expect(levelOf(g, 1)).toBe(0);
    expect(plotOf(g, 0)).toBe(0);
    expect(plotOf(g, 1)).toBe(0);
    expect(ownerId(g, 0)).toBe(ledger.idOf(p1));
    expect(ownerId(g, 1)).toBe(ledger.idOf(p1));

    setOwner(g, 2, p1);
    setLevel(g, 2, 3);
    setFacility(g, 2, 'mall');
    playItem(g, p0, 'item_demon', { kind: 'Land', land: 2 });
    expect(levelOf(g, 2)).toBe(0);
    expect(ledger.facilityOf(2)).toBeUndefined();
    expect(ownerId(g, 2)).toBe(ledger.idOf(p1));
  });

  it('怪兽卡：单块他人有建筑的地夷平（无主有建筑也行），自己的地不行', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    setOwner(g, 0, p1);
    setLevel(g, 0, 3);
    playItem(g, p0, 'item_monster', { kind: 'Land', land: 0 });
    expect(levelOf(g, 0)).toBe(0);
    expect(ownerId(g, 0)).toBe(w.res(Ledger).idOf(p1));

    setOwner(g, 1, null);
    setLevel(g, 1, 2);
    playItem(g, p0, 'item_monster', { kind: 'Land', land: 1 });
    expect(levelOf(g, 1)).toBe(0);
    expect(ownerId(g, 1)).toBeNull();

    setOwner(g, 3, p0);
    setLevel(g, 3, 2);
    gainCard(w, p0, 'item_monster');
    expect(playDeny(w, p0, 'item_monster', { kind: 'Land', land: 3 })).toBe('BadAim');
    expect(cashOf(g, p0)).toBe(10_000);
  });

  it('拆除卡：建筑降一级；路障与身上的定时炸弹也能拆', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    setOwner(g, 0, p1);
    setLevel(g, 0, 2);
    playItem(g, p0, 'item_demolish', { kind: 'Land', land: 0 });
    expect(levelOf(g, 0)).toBe(1);
    expect(ownerId(g, 0)).toBe(w.res(Ledger).idOf(p1));
    playItem(g, p0, 'item_demolish', { kind: 'Land', land: 0 });
    expect(levelOf(g, 0)).toBe(0);

    for (const [e] of w.q1(Occupancy)) w.despawn(e);
    w.spawn(Occupancy.onTile('Roadblock', 3));
    const blocker = occupancyOnTile(w, 3);
    expect(blocker).toBeDefined();
    playItem(g, p0, 'item_demolish', { kind: 'Tile', tile: 3 });
    expect(occupancyOnTile(w, 3)).toBeUndefined();

    w.spawn(new Occupancy('TimeBomb', { kind: 'Carried', by: p1, stepsLeft: 30 }));
    expect(carriedBomb(w, p1)).toBeDefined();
    playItem(g, p0, 'item_demolish', { kind: 'Bomb', player: p1 });
    expect(carriedBomb(w, p1)).toBeUndefined();
    expect(cashOf(g, p0)).toBe(10_000);
  });

  it('抢夺卡：抢卡进手牌、抢道具进道具栏', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    w.get(p1, Hand)!.cards.push('item_turn');
    const inv0 = w.get(p0, Inventory)!;
    const inv1 = w.get(p1, Inventory)!;
    playItem(g, p0, 'item_steal', { kind: 'Player', player: p1, steal: { card: 'item_turn' } });
    expect(w.get(p0, Hand)!.holds('item_turn')).toBe(true);
    expect(w.get(p1, Hand)!.holds('item_turn')).toBe(false);

    expect(inv1.count('Roadblock')).toBe(1);
    playItem(g, p0, 'item_steal', { kind: 'Player', player: p1, steal: { item: 'Roadblock' } });
    expect(inv1.count('Roadblock')).toBe(0);
    expect(inv0.count('Roadblock')).toBe(2);

    gainCard(w, p0, 'item_steal');
    expect(
      playDeny(w, p0, 'item_steal', { kind: 'Player', player: p1, steal: { card: 'item_turn' } }),
    ).toBe('BadAim');
  });

  it('冬眠卡：除自己外在场且未被关着的人冬眠 5 回合，梦游清 0', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    w.set(p1, new Sleepwalk(3));
    playItem(g, p0, 'item_hibernate');
    expect(w.get(p1, Hibernation)?.value).toBe(5);
    expect(w.has(p1, Sleepwalk)).toBe(false);
    expect(w.has(p0, Hibernation)).toBe(false);
  });

  it('冬眠计数：跳过 5 个自己的回合，第 6 个回合醒来', () => {
    const g = makeItemGame();
    const { p1 } = atWait(g);
    const w = g.app.world;
    w.set(p1, new Hibernation(5));
    g.order.cursor = g.order.order.indexOf(p1);
    for (let i = 0; i < 5; i++) {
      beginTurnSystem(w, new SystemRuntime(w));
      expect(w.state(TurnPhase).pending).toBe('TurnEnd');
      expect(w.get(p1, Hibernation)?.active()).toBe(true);
    }
    beginTurnSystem(w, new SystemRuntime(w));
    expect(w.has(p1, Hibernation)).toBe(false);
    expect(w.state(TurnPhase).pending).toBe('WaitRoll');
  });

  it('梦游卡：目标梦游 5 回合、收回车辆、梦游中地主收不到过路费', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    const ledger = w.res(Ledger);
    setOwner(g, 0, p1);
    setLevel(g, 0, 1);
    expect(ledger.rentOf(0, p0)).toBeGreaterThan(0);
    w.get(p1, Mount)!.value = 'Car';
    playItem(g, p0, 'item_sleepwalk', { kind: 'Player', player: p1 });
    expect(w.get(p1, Sleepwalk)?.value).toBe(5);
    expect(w.get(p1, Mount)!.value).toBe('Foot');
    expect(w.has(p0, Sleepwalk)).toBe(false);
    expect(ledger.rentOf(0, p0)).toBe(0);
  });

  it('梦游卡打冬眠中的人：无事发生但卡照扣', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    w.set(p1, new Hibernation(5));
    playItem(g, p0, 'item_sleepwalk', { kind: 'Player', player: p1 });
    expect(w.has(p1, Sleepwalk)).toBe(false);
    expect(w.get(p0, Hand)!.holds('item_sleepwalk')).toBe(false);
  });

  it('梦游计数：每回合自动移动并递减', () => {
    const g = makeItemGame();
    const { p1 } = atWait(g);
    const w = g.app.world;
    w.set(p1, new Sleepwalk(5));
    g.order.cursor = g.order.order.indexOf(p1);
    beginTurnSystem(w, new SystemRuntime(w));
    expect(w.get(p1, Sleepwalk)?.value).toBe(4);
    expect(w.state(TurnPhase).pending).not.toBe('WaitRoll');
  });

  it('复仇卡：被陷害/梦游时自动反打', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    w.get(p1, Hand)!.cards.push('item_revenge');
    playItem(g, p0, 'item_frame', { kind: 'Player', player: p1 });
    expect(w.get(p1, Detention)).toEqual(new Detention('Jail', { kind: 'Turns', n: 5 }));
    expect(w.get(p0, Detention)).toEqual(new Detention('Jail', { kind: 'Turns', n: 5 }));
    expect(w.get(p1, Hand)!.holds('item_revenge')).toBe(false);
    expect(g.ev.of(Msg.PassiveUsed).some((m) => m.card.title === '复仇卡' && m.event === 'JailTrip')).toBe(true);

    const g2 = makeItemGame();
    const { p0: a, p1: b } = atWait(g2);
    const w2 = g2.app.world;
    w2.get(b, Hand)!.cards.push('item_revenge');
    playItem(g2, a, 'item_sleepwalk', { kind: 'Player', player: b });
    expect(w2.get(b, Sleepwalk)?.value).toBe(5);
    expect(w2.get(a, Sleepwalk)?.value).toBe(5);
    expect(w2.get(b, Hand)!.holds('item_revenge')).toBe(false);
  });

  it('免罪卡挡掉陷害时不触发复仇', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    w.get(p1, Hand)!.cards.push('item_insulate', 'item_revenge');
    playItem(g, p0, 'item_frame', { kind: 'Player', player: p1 });
    expect(w.res(PendingDecision).active()).toEqual([p1, { kind: 'Passive' }]);
    w.send(Msg.PassiveAnswered, { player: p1, move: { kind: 'Use' } });
    step(g, 3);
    expect(w.has(p1, Detention)).toBe(false);
    expect(w.has(p0, Detention)).toBe(false);
    expect(w.get(p1, Hand)!.holds('item_insulate')).toBe(false);
    expect(w.get(p1, Hand)!.holds('item_revenge')).toBe(true);
  });

  it('红卡/黑卡：指定股票立即涨跌停并挂 3 天', () => {
    const g = makeItemGame();
    const { p0 } = atWait(g);
    const w = g.app.world;
    const before1 = priceOf(w, 'stock_001')!;
    playItem(g, p0, 'item_red', { kind: 'Stock', stock: 'stock_001' });
    expect(priceOf(w, 'stock_001')!).toBeGreaterThan(before1);
    expect(stockStateOf(w, 'stock_001')!.forcedUpDays).toBe(3);
    expect(stockStateOf(w, 'stock_001')!.momentum).toBe(10);

    const before2 = priceOf(w, 'stock_002')!;
    playItem(g, p0, 'item_black', { kind: 'Stock', stock: 'stock_002' });
    expect(priceOf(w, 'stock_002')!).toBeLessThan(before2);
    expect(stockStateOf(w, 'stock_002')!.forcedDownDays).toBe(3);
    expect(stockStateOf(w, 'stock_002')!.momentum).toBe(-10);

    gainCard(w, p0, 'item_red');
    expect(playDeny(w, p0, 'item_red', { kind: 'Stock', stock: 'nope' })).toBe('BadAim');
  });

  it('同盟卡：互设 7 回合，彼此踩地免收过路费', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    const ledger = w.res(Ledger);
    setOwner(g, 0, p1);
    setLevel(g, 0, 1);
    expect(ledger.rentOf(0, p0)).toBeGreaterThan(0);
    playItem(g, p0, 'item_ally', { kind: 'Player', player: p1 });
    expect(w.get(p0, Ally)?.ally).toBe(p1);
    expect(w.get(p0, Ally)?.value).toBe(7);
    expect(w.get(p1, Ally)?.ally).toBe(p0);
    expect(w.get(p1, Ally)?.value).toBe(7);
    expect(ledger.rentOf(0, p0)).toBe(0);
    setOwner(g, 1, p0);
    setLevel(g, 1, 1);
    expect(ledger.rentOf(1, p1)).toBe(0);
  });

  it('同盟计数：7 个各自回合后解除双方同盟', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    playItem(g, p0, 'item_ally', { kind: 'Player', player: p1 });
    const i0 = g.order.order.indexOf(p0);
    const i1 = g.order.order.indexOf(p1);
    for (let i = 0; i < 7; i++) {
      g.order.cursor = i0;
      beginTurnSystem(w, new SystemRuntime(w));
      g.order.cursor = i1;
      beginTurnSystem(w, new SystemRuntime(w));
    }
    expect(w.has(p0, Ally) || w.has(p1, Ally)).toBe(true);
    g.order.cursor = i0;
    beginTurnSystem(w, new SystemRuntime(w));
    expect(w.has(p0, Ally)).toBe(false);
    expect(w.has(p1, Ally)).toBe(false);
  });

  it('查税卡：按目标现金 20% 征税', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    playItem(g, p0, 'item_tax', { kind: 'Player', player: p1 });
    expect(cashOf(g, p1)).toBe(8_000);
  });

  it('免费卡：大额税单问一次，用掉整笔免付', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    w.get(p1, Wallet)!.cash = 20_000; // 20% = 4000 > 2000 大额线
    w.get(p1, Hand)!.cards.push('item_free');
    playItem(g, p0, 'item_tax', { kind: 'Player', player: p1 });
    expect(w.res(PendingDecision).active()).toEqual([p1, { kind: 'Passive' }]);
    w.send(Msg.PassiveAnswered, { player: p1, move: { kind: 'Use' } });
    step(g, 3);
    expect(cashOf(g, p1)).toBe(20_000);
    expect(w.get(p1, Hand)!.holds('item_free')).toBe(false);
  });

  it('嫁祸卡：把陷害转给施害者', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    w.get(p1, Hand)!.cards.push('item_shift');
    playItem(g, p0, 'item_frame', { kind: 'Player', player: p1 });
    expect(w.res(PendingDecision).active()).toEqual([p1, { kind: 'Passive' }]);
    w.send(Msg.PassiveAnswered, { player: p1, move: { kind: 'Shift', to: p0 } });
    step(g, 3);
    expect(w.has(p1, Detention)).toBe(false);
    expect(w.get(p0, Detention)).toEqual(new Detention('Jail', { kind: 'Turns', n: 5 }));
    expect(w.get(p1, Hand)!.holds('item_shift')).toBe(false);
  });

  it('停留/转向/乌龟/请神/送神/涨价/查封/拍卖各一例', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    const before = w.get(p1, Heading)!.value;
    playItem(g, p0, 'item_turn', { kind: 'Player', player: p1 });
    expect(w.get(p1, Heading)!.value).not.toBe(before);
    playItem(g, p0, 'item_stay', { kind: 'Player', player: p1 });
    expect(w.get(p1, StaySentence)?.turnsLeft).toBe(1);
    playItem(g, p0, 'item_turtle', { kind: 'Player', player: p1 });
    expect(w.get(p1, MoveCap)?.turnsLeft).toBe(3);

    for (const [e] of w.q1(Occupancy)) w.despawn(e);
    w.spawn(Occupancy.deity('SmallFortune', 1));
    playItem(g, p0, 'item_summon');
    expect(w.get(p0, Possession)?.god).toBe('SmallFortune');
    w.set(p0, new Possession('SmallDoom'));
    playItem(g, p0, 'item_banish');
    expect(w.has(p0, Possession)).toBe(false);

    setOwner(g, 0, p1);
    playItem(g, p0, 'item_hike', { kind: 'Land', land: 0 });
    expect(w.get(landEntity(g, 0), LandStatusCell)?.status).toBe('PriceHike');
    playItem(g, p0, 'item_seal', { kind: 'Land', land: 0 });
    expect(w.get(landEntity(g, 0), LandStatusCell)?.status).toBe('Sealed');

    setOwner(g, 3, p1);
    standOnLand(g, p0, 3);
    playItem(g, p0, 'item_auction');
    expect(w.res(Auction).lot?.land).toBe(3);
  });
});

describe('出牌拒绝全表（playDeny）', () => {
  it('每种理由都讲得出为什么', () => {
    const g = makeItemGame();
    const { p0, p1 } = atWait(g);
    const w = g.app.world;
    const ledger = w.res(Ledger);

    expect(playDeny(w, p0, 'item_frame', null)).toBe('NoCard');

    gainCard(w, p0, 'item_insulate');
    expect(playDeny(w, p0, 'item_insulate', null)).toBe('Passive');

    gainCard(w, p0, 'item_frame');
    expect(playDeny(w, p0, 'item_frame', null)).toBe('BadAim');

    standOnLand(g, p0, 0);
    gainCard(w, p0, 'item_grab');
    expect(playDeny(w, p0, 'item_grab', null)).toBe('NoVictim');

    w.get(landEntity(g, 0), Mortgaged)!.proceeds = 100;
    gainCard(w, p0, 'item_auction');
    expect(playDeny(w, p0, 'item_auction', null)).toBe('AuctionDenied');

    for (const [e] of w.q1(Occupancy)) w.despawn(e);
    gainCard(w, p0, 'item_summon');
    expect(playDeny(w, p0, 'item_summon', null)).toBe('NoGod');

    gainCard(w, p0, 'item_banish');
    expect(playDeny(w, p0, 'item_banish', null)).toBe('NoBanish');

    w.set(p0, new Possession('Death'));
    expect(playDeny(w, p0, 'item_banish', null)).toBe('GodRefuses');

    setPhase(w, 'Walking');
    step(g);
    expect(playDeny(w, p0, 'item_frame', { kind: 'Player', player: p1 })).toBe('WindowClosed');

    setPhase(w, 'WaitRoll');
    step(g, 2);
    expect(phase(w)).toBe('WaitRoll');
    const bad: CardDef = {
      id: 'item_bad',
      type: 'item',
      title: '未接上',
      desc: 'd',
      target: 'self',
      passive: null,
      costPoints: 1,
      stock: 1,
      effects: [{ action: 'suspend', what: 'Bank', days: 2 }],
    };
    w.setRes(new ItemCards(new CardSet([bad])));
    w.get(p0, Hand)!.cards.push('item_bad');
    expect(playDeny(w, p0, 'item_bad', null)).toBe('Unsupported');
    expect(ledger.balance(p0)).toBe(10_000);
  });
});
