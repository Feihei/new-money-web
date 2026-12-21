/** P10c 商业设施：付费建设、设施升级、天使免费选型与判据表。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { attach } from '../src/core/game/gods';
import { PendingDecision } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { LastRoll } from '../src/core/game/turn';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const EMPTY_LAND = 4;
const EMPTY_TILE = 5;
const OTHER_EMPTY_LAND = 9;
const OTHER_EMPTY_TILE = 12;
const RESIDENTIAL_LAND = 0;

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

function makeGame(seed = 7n): Game {
  const board = loadBoard('taiwan');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    stocks: undefined,
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [Msg.BuildOffered, Msg.FacilityBuilt, Msg.LandBlessed, Msg.UpgradeOffered, Msg.CashChanged]) ev.track(t);
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

function landAt(g: Game, tile: number, steps = 0): Entity {
  const w = g.app.world;
  step(g);
  const p = g.order.current()!;
  w.get(p, TokenPosition)!.tile = tile;
  if (steps > 0) w.res(LastRoll).value = { player: p, steps };
  setPhase(w, 'Landed');
  step(g);
  return p;
}

function openWindow(g: Game): [Entity, { kind: string; land?: number }] | undefined {
  return g.app.world.res(PendingDecision).active() as [Entity, { kind: string; land?: number }] | undefined;
}

describe('付费建设', () => {
  it('站在自己的空商业地上开建设窗；建成即 Lv1，窗口办完照开', () => {
    const g = makeGame();
    step(g);
    const w = g.app.world;
    const p = g.order.current()!;
    const ledger = w.res(Ledger);
    expect(ledger.buy(p, EMPTY_LAND)).toBeDefined();
    const afterBuy = ledger.balance(p);

    landAt(g, EMPTY_TILE);
    expect(openWindow(g)).toEqual([p, { kind: 'Build', land: EMPTY_LAND }]);
    const offered = g.ev.of(Msg.BuildOffered)[0]!;
    expect(offered.player).toBe(p);
    expect(offered.land).toBe(EMPTY_LAND);
    expect(offered.cost).toBeGreaterThan(0);

    w.send(Msg.BuildRequested, { player: p, land: EMPTY_LAND, kind: 'mall' });
    step(g);
    expect(ledger.facilityOf(EMPTY_LAND)).toBe('mall');
    expect(ledger.view(EMPTY_LAND)!.level).toBe(1);
    expect(ledger.balance(p)).toBe(afterBuy - offered.cost);
    expect(g.ev.of(Msg.FacilityBuilt)).toEqual([
      { player: p, land: EMPTY_LAND, kind: 'mall', cost: offered.cost },
    ]);
    expect(g.ev.of(Msg.CashChanged)).toContainEqual({
      player: p,
      delta: -offered.cost,
      balance: afterBuy - offered.cost,
      cause: 'Build',
    });
    // 建完窗口不自己关：`Acknowledge` 才是「先不建 / 办完了」
    expect(openWindow(g)).toEqual([p, { kind: 'Build', land: EMPTY_LAND }]);
  });

  it('建设判据表：非商业、非业主、已占、缺参数、衰神、现金不足各念一句', () => {
    const g = makeGame();
    step(g);
    const w = g.app.world;
    const p = g.order.current()!;
    const owner = g.players[1]!;
    const ledger = w.res(Ledger);
    w.get(owner, Wallet)!.cash += 500_000;

    expect(ledger.buy(p, RESIDENTIAL_LAND)).toBeDefined();
    expect(ledger.buildProbe(p, RESIDENTIAL_LAND, 'mall')).toEqual({ deny: 'NotCommercial' });
    expect(ledger.buy(owner, EMPTY_LAND)).toBeDefined();
    expect(ledger.buildProbe(p, EMPTY_LAND, 'mall')).toEqual({ deny: 'NotOwner' });
    const probe = ledger.buildProbe(owner, EMPTY_LAND, 'mall');
    expect('cost' in probe).toBe(true);
    expect(ledger.build(owner, EMPTY_LAND, 'mall')).toBeDefined();
    expect(ledger.buildProbe(owner, EMPTY_LAND, 'hotel')).toEqual({ deny: 'Occupied' });

    // 另一块空商业地：衰神在场 → 建不了；现金不足 → 也建不了
    expect(ledger.buy(owner, OTHER_EMPTY_LAND)).toBeDefined();
    attach(w, owner, 'BigDoom', 0);
    expect(ledger.buildProbe(owner, OTHER_EMPTY_LAND, 'mall')).toEqual({ deny: 'DeniedByGod' });
  });

  it('现金不足照样开窗（按钮灰着），规则层拒绝', () => {
    const g = makeGame();
    step(g);
    const w = g.app.world;
    const owner = g.players[1]!;
    const ledger = w.res(Ledger);
    expect(ledger.buy(owner, EMPTY_LAND)).toBeDefined();
    w.get(owner, Wallet)!.cash = 0;
    expect(ledger.buildProbe(owner, EMPTY_LAND, 'mall')).toEqual({ deny: 'ShortOfCash' });
    expect(ledger.build(owner, EMPTY_LAND, 'mall')).toBeUndefined();
  });
});

describe('设施升级', () => {
  it('每升一级加一层，封顶后不再报价；加油站建成即终态', () => {
    const g = makeGame();
    step(g);
    const w = g.app.world;
    const owner = g.players[1]!;
    const ledger = w.res(Ledger);
    w.get(owner, Wallet)!.cash += 100_000;
    expect(ledger.buy(owner, EMPTY_LAND)).toBeDefined();
    expect(ledger.build(owner, EMPTY_LAND, 'mall')).toBeDefined();
    for (let level = 2; level <= 5; level++) {
      // 每次停留最多付费加盖 1 级（原版 02 §3.2）：逐层升要跨停留
      ledger.beginStay();
      expect(ledger.upgrade(owner, EMPTY_LAND)).toBe(level);
    }
    ledger.beginStay();
    expect(ledger.upgrade(owner, EMPTY_LAND)).toBeUndefined();

    w.get(owner, Wallet)!.cash += 100_000;
    expect(ledger.buy(owner, OTHER_EMPTY_LAND)).toBeDefined();
    expect(ledger.build(owner, OTHER_EMPTY_LAND, 'gas_station')).toBeDefined();
    expect(ledger.upgrade(owner, OTHER_EMPTY_LAND)).toBeUndefined();
  });

  it('满级设施落上去不开升级窗', () => {
    const g = makeGame();
    step(g);
    const w = g.app.world;
    const p = g.order.current()!;
    const ledger = w.res(Ledger);
    expect(ledger.buy(p, EMPTY_LAND)).toBeDefined();
    expect(ledger.build(p, EMPTY_LAND, 'gas_station')).toBeDefined();

    landAt(g, EMPTY_TILE);
    expect(openWindow(g)).toBeUndefined();
  });
});

describe('天使免费选型', () => {
  it('空商业地：不买也能免费立一座，设施归地主、钱一分不动', () => {
    const g = makeGame();
    step(g);
    const w = g.app.world;
    const p = g.order.current()!;
    const ledger = w.res(Ledger);
    attach(w, p, 'Angel', 0);

    landAt(g, EMPTY_TILE);
    expect(openWindow(g)?.[1].kind).toBe('Buy');
    w.send(Msg.DecisionChosen, { player: p, action: 'Decline' });
    step(g);
    expect(openWindow(g)).toEqual([p, { kind: 'BlessBuild', land: EMPTY_LAND }]);
    const before = ledger.balance(p);

    w.send(Msg.BuildRequested, { player: p, land: EMPTY_LAND, kind: 'lab' });
    step(g);
    expect(ledger.facilityOf(EMPTY_LAND)).toBe('lab');
    expect(ledger.view(EMPTY_LAND)!.level).toBe(1);
    expect(ledger.balance(p)).toBe(before);
    expect(g.ev.of(Msg.LandBlessed)).toEqual([
      { player: p, land: EMPTY_LAND, newLevel: 1, kind: 'lab' },
    ]);
    expect(openWindow(g)).toEqual([p, { kind: 'BlessBuild', land: EMPTY_LAND }]);

    w.send(Msg.DecisionChosen, { player: p, action: 'Acknowledge' });
    step(g);
    expect(openWindow(g)).toBeUndefined();
  });

  it('非空商业地不换选型窗，仍按在原层数上加一层', () => {
    const g = makeGame();
    step(g);
    const w = g.app.world;
    const p = g.order.current()!;
    const ledger = w.res(Ledger);
    w.get(p, Wallet)!.cash += 20_000;
    expect(ledger.buy(p, EMPTY_LAND)).toBeDefined();
    expect(ledger.build(p, EMPTY_LAND, 'mall')).toBeDefined();
    attach(w, p, 'Angel', 0);

    landAt(g, EMPTY_TILE);
    // 先拒掉自家商业地的升级窗，天使才动手
    expect(openWindow(g)?.[1]).toEqual({ kind: 'Upgrade', land: EMPTY_LAND });
    w.send(Msg.DecisionChosen, { player: p, action: 'Decline' });
    step(g);
    expect(ledger.view(EMPTY_LAND)!.level).toBe(2);
    expect(g.ev.of(Msg.LandBlessed)).toEqual([
      { player: p, land: EMPTY_LAND, newLevel: 2, kind: null },
    ]);
  });
});
