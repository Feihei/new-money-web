/** 被动卡之门（passive.ts）：免罪只挡事、免费只挡账、嫁祸换主语，链最长两跳。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { CardSet } from '../src/core/game/cards';
import { gainCard, Hand } from '../src/core/game/hand';
import { Owner } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/landing';
import { Msg, type PassiveMove } from '../src/core/game/msgs';
import { phase, setPhase } from '../src/core/game/phase';
import {
  askLabel,
  forgivable,
  offsetCardOf,
  PASSIVE_EVENTS,
  PassiveGate,
  rowOfCharge,
  shiftable,
  tripOf,
} from '../src/core/game/passive';
import { Detention, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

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

interface Opts {
  /** 「大额」那把尺；钉 0 让每一笔账都值得一问。 */
  floor?: number;
  players?: number;
}

function makeGame(opts: Opts = {}): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const rules = GameRules.instant();
  rules.bigMoneyFloor = opts.floor ?? 2_000;
  const roster: { name: string; color: readonly [number, number, number] }[] = [
    { name: '姬百年', color: [1.0, 0.3, 0.3] },
    { name: '范一文', color: [0.3, 0.5, 1.0] },
    { name: '孙小美', color: [0.5, 0.8, 0.4] },
  ];
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules,
    setup: opts.players ? { players: roster.slice(0, opts.players) } : undefined,
    fateCards: CardSet.fromJson(readJson('cards/fate_cards.json')),
    itemCards: CardSet.fromJson(readJson('cards/item_cards.json')),
  });
  const ev = new Events(app.world);
  for (const t of [
    Msg.CardPlayed,
    Msg.PlayerDetained,
    Msg.PassiveUsed,
    Msg.BlameShifted,
    Msg.RentDue,
    Msg.CashChanged,
    Msg.LandBought,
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

function landEntity(g: Game, land: number): Entity {
  const e = g.app.world.res(ActiveBoard).lands.get(land);
  if (e === undefined) throw new Error(`land ${land} missing`);
  return e;
}

/** 把当前玩家挪到某格并把状态机推进到 `Landed` 的 `OnEnter`。 */
function forceLanding(g: Game, player: Entity, tile: number): void {
  g.app.world.get(player, TokenPosition)!.tile = tile;
  setPhase(g.app.world, 'Landed');
  step(g);
}

function answer(g: Game, player: Entity, move: PassiveMove): void {
  g.app.world.send(Msg.PassiveAnswered, { player, move });
  step(g, 2);
}

function play(g: Game, player: Entity, card: string, aim: { kind: 'Player'; player: Entity } | null = null): void {
  g.app.world.send(Msg.PlayCardRequested, { player, card, aim });
  step(g);
}

const cashOf = (g: Game, p: Entity): number => g.app.world.get(p, Wallet)!.cash;

/**
 * 把棋盘摆成「p1 踩在 p0 的整条街上」：p0 持有 0/1 两块地（同一条街），
 * 回合游标交给 p1，落点是 1 号格（`landId` 0）。`before` 在落地之前发牌。
 */
function atRent(
  g: Game,
  before?: (w: World, p1: Entity, p2: Entity | undefined) => void,
): { p0: Entity; p1: Entity; p2: Entity | undefined } {
  const w = g.app.world;
  step(g);
  const p0 = g.order.current()!;
  const rest = g.players.filter((p) => p !== p0);
  const p1 = rest[0]!;
  const p2 = rest[1];
  g.order.cursor = 1;
  const pid = w.res(Ledger).idOf(p0)!;
  for (const id of [0, 1]) w.get(landEntity(g, id), Owner)!.id = pid;
  before?.(w, p1, p2);
  forceLanding(g, p1, 1);
  return { p0, p1, p2 };
}

describe('被动卡表', () => {
  it('十五行逐行表态：可转嫁的一定可免（不可免者不可转）', () => {
    expect(new Set(PASSIVE_EVENTS).size).toBe(15);
    for (const row of PASSIVE_EVENTS) {
      if (shiftable(row)) expect(forgivable(row)).toBe(true);
    }
    expect(offsetCardOf('JailTrip')).toBe('forgive');
    expect(offsetCardOf('Rent')).toBe('free_pass');
    expect(offsetCardOf('Hazard')).toBeNull();
    expect(offsetCardOf('GodDeal')).toBeNull();
    expect(shiftable('Hazard')).toBe(false);
    expect(askLabel('Offset', 'forgive')).toBe('要用免罪卡吗？');
    expect(askLabel('Shift', null)).toBe('要嫁祸给谁？');
  });

  it('账与事件各自归行：服务费算罚款、置产与进账单列', () => {
    expect(rowOfCharge({ kind: 'Rent', land: 0 })).toBe('Rent');
    expect(rowOfCharge({ kind: 'Service' })).toBe('Bill');
    expect(rowOfCharge({ kind: 'Penalty' })).toBe('Bill');
    expect(rowOfCharge({ kind: 'BuyLand', land: 0 })).toBe('Acquire');
    expect(rowOfCharge({ kind: 'Bonus' })).toBe('Windfall');
    expect(tripOf('Jail')).toBe('JailTrip');
    expect(tripOf('Hospital')).toBe('HospitalTrip');
    expect(tripOf('Away')).toBe('AwayTrip');
  });
});

describe('免罪卡', () => {
  it('挡下陷害：卡烧掉、人没进去、回合还回掷骰前', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    gainCard(w, p1, 'item_insulate');
    gainCard(w, p0, 'item_frame');

    play(g, p0, 'item_frame', { kind: 'Player', player: p1 });
    expect(w.res(PassiveGate).asking()).toEqual([p1, 'Offset', 'JailTrip']);
    expect(w.res(PendingDecision).active()).toEqual([p1, { kind: 'Passive' }]);
    expect(w.get(p1, Detention)).toBeUndefined();

    answer(g, p1, { kind: 'Use' });
    expect(w.get(p1, Detention)).toBeUndefined();
    expect(w.get(p1, Hand)!.holds('item_insulate')).toBe(false);
    expect(w.get(p0, Hand)!.holds('item_frame')).toBe(false);
    expect(g.ev.of(Msg.PassiveUsed)).toEqual([
      expect.objectContaining({ player: p1, event: 'JailTrip', movedTo: null, saved: 0 }),
    ]);
    expect(g.ev.of(Msg.PlayerDetained)).toEqual([]);
    expect(g.ev.of(Msg.CardPlayed).map((m) => [m.player, m.victim, m.card.id])).toEqual([
      [p0, p1, 'item_frame'],
    ]);
    expect(w.res(PendingDecision).active()).toBeUndefined();
    expect(phase(w)).toBe('WaitRoll');
  });

  it('放弃这一问不烧卡：人照样进去，牌还在手里', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    gainCard(w, p1, 'item_insulate');
    gainCard(w, p0, 'item_frame');

    play(g, p0, 'item_frame', { kind: 'Player', player: p1 });
    answer(g, p1, { kind: 'Decline' });

    expect(w.get(p1, Detention)).toEqual(new Detention('Jail', { kind: 'Turns', n: 5 }));
    expect(w.get(p1, Hand)!.holds('item_insulate')).toBe(true);
    expect(g.ev.of(Msg.PassiveUsed)).toEqual([]);
    expect(g.ev.of(Msg.PlayerDetained).map((m) => [m.player, m.place])).toEqual([[p1, 'Jail']]);
    expect(phase(w)).toBe('WaitRoll');
  });

  it('免费卡吃不下这件事：问都不问，人照样进去', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    gainCard(w, p1, 'item_free');
    gainCard(w, p0, 'item_frame');

    play(g, p0, 'item_frame', { kind: 'Player', player: p1 });

    expect(w.res(PassiveGate).asking()).toBeUndefined();
    expect(w.get(p1, Detention)?.place).toBe('Jail');
    expect(w.get(p1, Hand)!.holds('item_free')).toBe(true);
  });
});

describe('免费卡', () => {
  it('过路费变成 0 元的账：收据照弹（写着 0）、两边现金不动', () => {
    const g = makeGame({ floor: 0 });
    const w = g.app.world;
    const { p0, p1 } = atRent(g, (world, p1) => gainCard(world, p1, 'item_free'));

    expect(w.res(PassiveGate).asking()).toEqual([p1, 'Offset', 'Rent']);
    answer(g, p1, { kind: 'Use' });

    expect(g.ev.of(Msg.RentDue)).toEqual([{ payer: p1, owner: p0, land: 0, amount: 0 }]);
    expect(cashOf(g, p1)).toBe(20_000);
    expect(cashOf(g, p0)).toBe(20_000);
    expect(w.res(PendingDecision).active()).toEqual([p1, { kind: 'RentNotice', land: 0, paid: 0 }]);
    expect(g.ev.of(Msg.PassiveUsed)).toEqual([
      expect.objectContaining({ player: p1, event: 'Rent', saved: 120 }),
    ]);

    w.send(Msg.DecisionChosen, { player: p1, action: 'Acknowledge' });
    step(g, 2);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('小额账单不值一张卡：低于门槛就不问，照价付', () => {
    const g = makeGame({ floor: 1_000 });
    const w = g.app.world;
    const { p0, p1 } = atRent(g, (world, p1) => gainCard(world, p1, 'item_free'));

    expect(w.res(PassiveGate).asking()).toBeUndefined();
    expect(g.ev.of(Msg.RentDue)).toEqual([{ payer: p1, owner: p0, land: 0, amount: 120 }]);
    expect(cashOf(g, p1)).toBe(19_880);
    expect(w.get(p1, Hand)!.holds('item_free')).toBe(true);
  });

  it('免罪卡吃不下账单：手里有也不问，照价付', () => {
    const g = makeGame({ floor: 0 });
    const w = g.app.world;
    const { p0, p1 } = atRent(g, (world, p1) => gainCard(world, p1, 'item_insulate'));

    expect(w.res(PassiveGate).asking()).toBeUndefined();
    expect(g.ev.of(Msg.RentDue)).toEqual([{ payer: p1, owner: p0, land: 0, amount: 120 }]);
    expect(cashOf(g, p1)).toBe(19_880);
    expect(cashOf(g, p0)).toBe(20_120);
  });
});

describe('嫁祸卡', () => {
  it('换主语：接住的人付钱，开槌的人分文不动', () => {
    const g = makeGame({ floor: 0, players: 3 });
    const w = g.app.world;
    const { p0, p1, p2 } = atRent(g, (world, p1) => gainCard(world, p1, 'item_shift'));
    expect(p2).toBeDefined();

    expect(w.res(PassiveGate).asking()).toEqual([p1, 'Shift', 'Rent']);
    answer(g, p1, { kind: 'Shift', to: p2! });

    expect(g.ev.of(Msg.BlameShifted)).toEqual([{ from: p1, to: p2, event: 'Rent' }]);
    expect(g.ev.of(Msg.PassiveUsed)).toEqual([
      expect.objectContaining({ player: p1, event: 'Rent', movedTo: p2, saved: 120 }),
    ]);
    expect(g.ev.of(Msg.RentDue)).toEqual([{ payer: p2, owner: p0, land: 0, amount: 120 }]);
    expect(cashOf(g, p1)).toBe(20_000);
    expect(cashOf(g, p2!)).toBe(19_880);
    expect(cashOf(g, p0)).toBe(20_120);
    expect(w.get(p1, Hand)!.holds('item_shift')).toBe(false);

    w.send(Msg.DecisionChosen, { player: p1, action: 'Acknowledge' });
    step(g, 2);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('链最长两跳：接住的人能用自己的卡抵消，但不能再往下转', () => {
    const g = makeGame({ floor: 0, players: 3 });
    const w = g.app.world;
    const { p0, p1, p2 } = atRent(g, (world, p1, p2) => {
      gainCard(world, p1, 'item_shift');
      gainCard(world, p2!, 'item_free');
      gainCard(world, p2!, 'item_shift');
    });

    answer(g, p1, { kind: 'Shift', to: p2! });
    // 第二跳只剩抵消这一问 —— 他手里的嫁祸卡被 `shifted` 挡掉
    expect(w.res(PassiveGate).asking()).toEqual([p2, 'Offset', 'Rent']);

    answer(g, p2!, { kind: 'Use' });
    expect(g.ev.of(Msg.BlameShifted)).toHaveLength(1);
    expect(g.ev.of(Msg.PassiveUsed)).toHaveLength(2);
    expect(g.ev.of(Msg.RentDue)).toEqual([{ payer: p2, owner: p0, land: 0, amount: 0 }]);
    expect(w.get(p2!, Hand)!.holds('item_free')).toBe(false);
    expect(w.get(p2!, Hand)!.holds('item_shift')).toBe(true);
    expect(cashOf(g, p2!)).toBe(20_000);
  });
});
