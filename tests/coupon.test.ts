/** 点券格（coupon.ts）：一次性拾取、按回合冷却、只动点券不动现金。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { CouponBoxes, settleCouponLanding } from '../src/core/game/coupon';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { Landing } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { Points, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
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

/** 演示盘上 15 号是点券箱（面额 30，默认冷却 6 回合）。 */
const COUPON_TILE = 15;
const COUPON_AMOUNT = 30;

function makeGame(seed = 7n): Game {
  const board = loadBoard('prototype');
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
  ev.track(Msg.PointsChanged);
  ev.track(Msg.CashChanged);
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

/** 把当前玩家挪到某格并推进到 Landed，让落格链整条跑一遍。 */
function forceLanding(g: Game, player: Entity, tile: number): void {
  const w = g.app.world;
  w.get(player, TokenPosition)!.tile = tile;
  // 上一次落格把 pending 留在 TurnEnd：先回 WaitRoll 把它作废（不触发回合结束），再重新进 Landed。
  setPhase(w, 'WaitRoll');
  step(g);
  setPhase(w, 'Landed');
  step(g);
}

describe('CouponBoxes', () => {
  it('没被取过的格子一直可捡', () => {
    const boxes = new CouponBoxes();
    expect(boxes.isReady(COUPON_TILE, 0)).toBe(true);
    expect(boxes.isReady(COUPON_TILE, 99)).toBe(true);
    expect(boxes.taken()).toBe(0);
  });

  it('取走之后冷却到 take + refresh，冷却中不可捡', () => {
    const boxes = new CouponBoxes();
    boxes.take(COUPON_TILE, 4, 6);
    expect(boxes.isReady(COUPON_TILE, 4)).toBe(false);
    expect(boxes.isReady(COUPON_TILE, 9)).toBe(false);
    expect(boxes.isReady(COUPON_TILE, 10)).toBe(true);
    expect(boxes.taken()).toBe(1);
  });

  it('entries 按格号排序，fromEntries 是它的逆', () => {
    const boxes = new CouponBoxes();
    boxes.take(40, 1, 6);
    boxes.take(15, 2, 6);
    boxes.take(27, 3, 6);
    expect(boxes.entries()).toEqual([
      [15, 8],
      [27, 9],
      [40, 7],
    ]);
    const back = CouponBoxes.fromEntries(boxes.entries());
    expect(back.entries()).toEqual(boxes.entries());
  });
});

describe('点券格落格结算', () => {
  it('踩到点券箱 +30 点券，不动现金，也不挂待决窗口', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g);
    expect(w.get(p0, Points)!.points).toBe(0);

    forceLanding(g, p0, COUPON_TILE);
    expect(w.get(p0, Points)!.points).toBe(COUPON_AMOUNT);
    expect(g.ev.of(Msg.PointsChanged)).toEqual([
      { player: p0, delta: COUPON_AMOUNT, balance: COUPON_AMOUNT },
    ]);
    expect(g.ev.of(Msg.CashChanged)).toEqual([]);
    expect(w.get(p0, Wallet)!.cash).toBe(20_000);
  });

  it('同一回合再踩一次什么都发不出', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g);
    forceLanding(g, p0, COUPON_TILE);
    forceLanding(g, p0, COUPON_TILE);
    expect(w.get(p0, Points)!.points).toBe(COUPON_AMOUNT);
    expect(g.ev.of(Msg.PointsChanged).length).toBe(1);
  });

  it('冷却期满（turnCount 到 take + refresh）后别人也能捡', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    step(g);
    forceLanding(g, p0, COUPON_TILE);
    expect(w.get(p0, Points)!.points).toBe(COUPON_AMOUNT);

    // 冷却中：换另一个玩家踩也一样被拒（光标挪到 p1）
    g.order.cursor = 1;
    forceLanding(g, p1, COUPON_TILE);
    expect(w.get(p1, Points)!.points).toBe(0);

    w.res(GameSession).turnCount = 6;
    forceLanding(g, p1, COUPON_TILE);
    expect(w.get(p1, Points)!.points).toBe(COUPON_AMOUNT);
    expect(g.ev.of(Msg.PointsChanged).at(-1)).toEqual({
      player: p1,
      delta: COUPON_AMOUNT,
      balance: COUPON_AMOUNT,
    });

    // 同回合 p0 再踩：被 p1 的取走重新计时，照样拿不到
    g.order.cursor = 0;
    forceLanding(g, p0, COUPON_TILE);
    expect(w.get(p0, Points)!.points).toBe(COUPON_AMOUNT);
    expect(g.ev.of(Msg.PointsChanged).length).toBe(2);
  });

  it('非点券格不碰点券；面额缺省也不发', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g);
    forceLanding(g, p0, 1);
    expect(w.get(p0, Points)!.points).toBe(0);

    // 借道直接跑纯 system：面额抹成 0 → 什么都不发
    const landing = w.res(Landing);
    landing.value = { player: p0, tile: COUPON_TILE, kind: 'coupon', domain: 'Coupon', land: undefined };
    const tile = w.res(ActiveBoard).def.tile(COUPON_TILE)!;
    const saved = tile.data.coupon;
    tile.data.coupon = 0;
    settleCouponLanding(w, new SystemRuntime(w));
    tile.data.coupon = saved;
    expect(w.get(p0, Points)!.points).toBe(0);
  });
});
