/** 抵押与赎回（mortgage.ts）：柜台业务、本金就地写、赎回带一成。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { PendingDecision } from '../src/core/game/landing';
import { mortgageOpAllowed, mortgageDenyLabel, readMortgageFacts, type MortgageFacts } from '../src/core/game/mortgage';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { TokenPosition, Wallet } from '../src/core/game/player';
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

const BANK_TILE = 8;
const LAND = 0; // 南京路，地价 1500

function makeGame(): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    stocks: undefined,
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [Msg.MortgageDone, Msg.CashChanged]) ev.track(t);
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

/** 落到银行格，把柜台窗口开起来。 */
function landOnBank(g: Game): Entity {
  const w = g.app.world;
  const player = g.order.current()!;
  w.get(player, TokenPosition)!.tile = BANK_TILE;
  setPhase(w, 'WaitRoll');
  step(g);
  setPhase(w, 'Landed');
  step(g);
  return player;
}

const facts = (over: Partial<MortgageFacts> = {}): MortgageFacts => ({
  atCounter: true,
  onBoard: true,
  owned: true,
  held: false,
  sealed: false,
  cost: 0,
  cash: 20_000,
  ...over,
});

describe('抵押判据', () => {
  it('普通抵押放行；窗口、对象、查封、押没押、钱按这个顺序问', () => {
    expect(mortgageOpAllowed('Take', facts())).toBeUndefined();
    expect(mortgageOpAllowed('Take', facts({ atCounter: false, owned: false }))).toBe('NoCounter');
    expect(mortgageOpAllowed('Take', facts({ owned: false }))).toBe('NotYours');
    expect(mortgageOpAllowed('Take', facts({ onBoard: false }))).toBe('NotOnBoard');
    expect(mortgageOpAllowed('Take', facts({ sealed: true }))).toBe('Sealed');
    expect(mortgageOpAllowed('Redeem', facts({ held: true, sealed: true, cost: 825 }))).toBe('Sealed');
    expect(mortgageOpAllowed('Take', facts({ held: true }))).toBe('AlreadyHeld');
    expect(mortgageOpAllowed('Redeem', facts({ held: false }))).toBe('NotHeld');
  });

  it('赎回问现金，抵押不问：身无分文正是来抵押的理由', () => {
    expect(mortgageOpAllowed('Redeem', facts({ held: true, cost: 825, cash: 824 }))).toBe('NoCash');
    expect(mortgageOpAllowed('Redeem', facts({ held: true, cost: 825, cash: 825 }))).toBeUndefined();
    expect(mortgageOpAllowed('Take', facts({ cash: 0 }))).toBeUndefined();
  });

  it('七种拒绝说七句不同的话', () => {
    const labels = (
      ['NoCounter', 'NotOnBoard', 'NotYours', 'AlreadyHeld', 'NotHeld', 'Sealed', 'NoCash'] as const
    ).map(mortgageDenyLabel);
    expect(labels.every((l) => l.length > 0)).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('柜台办抵押', () => {
  it('押到手＝账面五成，本金写进地块；赎回付本金一成', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const ledger = w.res(Ledger);
    expect(ledger.buy(p0, LAND)).toBe(1500);
    expect(w.get(p0, Wallet)!.cash).toBe(18_500);

    landOnBank(g);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('BankTeller');

    w.send(Msg.MortgageRequested, { player: p0, land: LAND, op: 'Take' });
    step(g);
    expect(ledger.mortgagePrincipal(LAND)).toBe(750);
    expect(w.get(p0, Wallet)!.cash).toBe(19_250);
    expect(ledger.redeemCostOf(LAND)).toBe(825);
    expect(g.ev.of(Msg.MortgageDone)).toEqual([
      { player: p0, op: 'Take', land: LAND, amount: 750 },
    ]);

    w.send(Msg.MortgageRequested, { player: p0, land: LAND, op: 'Redeem' });
    step(g);
    expect(ledger.mortgagePrincipal(LAND)).toBeUndefined();
    expect(w.get(p0, Wallet)!.cash).toBe(19_250 - 825);
    expect(g.ev.of(Msg.MortgageDone).length).toBe(2);
  });

  it('同一帧两条押同一块地只收一次钱', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    w.res(Ledger).buy(p0, LAND);
    landOnBank(g);

    w.send(Msg.MortgageRequested, { player: p0, land: LAND, op: 'Take' });
    w.send(Msg.MortgageRequested, { player: p0, land: LAND, op: 'Take' });
    step(g);

    expect(w.get(p0, Wallet)!.cash).toBe(19_250);
    expect(g.ev.of(Msg.MortgageDone).length).toBe(1);
  });

  it('不在柜台前：请求被拒，一分不动', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    w.res(Ledger).buy(p0, LAND);

    w.send(Msg.MortgageRequested, { player: p0, land: LAND, op: 'Take' });
    step(g);

    expect(w.get(p0, Wallet)!.cash).toBe(18_500);
    expect(w.res(Ledger).mortgagePrincipal(LAND)).toBeUndefined();
    expect(g.ev.of(Msg.MortgageDone)).toEqual([]);
  });

  it('现金不够赎回：地还押着、一分不扣', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const ledger = w.res(Ledger);
    ledger.buy(p0, LAND);
    landOnBank(g);
    w.send(Msg.MortgageRequested, { player: p0, land: LAND, op: 'Take' });
    step(g);

    w.get(p0, Wallet)!.cash = 100;
    w.send(Msg.MortgageRequested, { player: p0, land: LAND, op: 'Redeem' });
    step(g);

    expect(w.get(p0, Wallet)!.cash).toBe(100);
    expect(ledger.mortgagePrincipal(LAND)).toBe(750);
    expect(g.ev.of(Msg.MortgageDone).length).toBe(1);
  });

  it('别人的地：请求被拒，地主的地仍押不出去', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    w.res(Ledger).buy(p1, LAND);
    landOnBank(g);

    w.send(Msg.MortgageRequested, { player: p0, land: LAND, op: 'Take' });
    step(g);
    expect(w.res(Ledger).mortgagePrincipal(LAND)).toBeUndefined();
  });
});

describe('柜台读数', () => {
  it('readMortgageFacts 与面板读同一份：名下的地才 owned，押着才 held', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const ledger = w.res(Ledger);
    ledger.buy(p0, LAND);

    const mine = readMortgageFacts(ledger, p0, LAND, true);
    expect(mine.owned).toBe(true);
    expect(mine.held).toBe(false);
    expect(mine.cost).toBe(0);
    expect(mortgageOpAllowed('Take', mine)).toBeUndefined();

    const notMine = readMortgageFacts(ledger, g.players[1]!, LAND, true);
    expect(notMine.owned).toBe(false);
    expect(mortgageOpAllowed('Take', notMine)).toBe('NotYours');
  });
});
