/** 点券格（coupon.rs）：一次性拾取 + 按回合冷却刷新。 */
import type { SysFn } from '../ecs/app';
import { ActiveBoard } from './active';
import { Landing } from './landing';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';

/**
 * 已取走的点券箱：`格 → 哪一回合重新出现`。
 * 回合数是 `GameSession.turnCount`（全场合计），与「几天后长回来」同一口径。
 */
export class CouponBoxes {
  private readonly readyAt = new Map<number, number>();

  isReady(tile: number, turn: number): boolean {
    const ready = this.readyAt.get(tile);
    return ready === undefined || turn >= ready;
  }

  take(tile: number, turn: number, refresh: number): void {
    this.readyAt.set(tile, turn + refresh);
  }

  /** 按格号排序导出（存档字节一致性）；`fromEntries` 是它的逆。 */
  entries(): [number, number][] {
    return [...this.readyAt.entries()].sort((a, b) => a[0] - b[0]);
  }

  static fromEntries(entries: readonly [number, number][]): CouponBoxes {
    const boxes = new CouponBoxes();
    for (const [tile, at] of entries) boxes.readyAt.set(tile, at);
    return boxes;
  }

  /** 被取走过的格子数（只给日志与测试看，规则不读它）。 */
  taken(): number {
    return this.readyAt.size;
  }
}

/**
 * 踩到点券箱：还在就捡走并记冷却；已被抢或冷却中什么都不发。
 * 刻意不挂 `Pending` —— 捡箱子没有「要不要」，到账由 `PointsChanged` 说话。
 */
export const settleCouponLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Coupon') return;
  const def = w.res(ActiveBoard).def.tile(landing.tile);
  if (!def) return;
  const amount = def.data.coupon;
  if (amount === undefined || amount <= 0) return;
  const refresh = def.data.refresh ?? w.res(GameRules).couponRefreshTurns;
  const boxes = w.res(CouponBoxes);
  const turn = w.res(GameSession).turnCount;
  if (!boxes.isReady(landing.tile, turn)) return;
  boxes.take(landing.tile, turn, refresh);
  w.res(Ledger).awardPoints(landing.player, amount);
};
