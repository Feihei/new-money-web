/**
 * 地块限时状态（status.rs 的 P3c①）：一个种类 + 一个倒计时 + 到点自己消失。
 *
 * 一格只挂一个状态 —— 「涨价」与「查封」同时挂着说不清租金翻倍还是零，单槽位让
 * 「后盖前」成为结构而不是一张优先级表。天数只在每天结束（`DayEnd`，与行情 tick 同批）
 * 减一次：一个回合、一轮里不管结算多少笔都不掉天数。
 */
import type { SysFn } from '../ecs/app';
import type { World } from '../ecs/world';
import { ActiveBoard } from './active';
import type { LandStatus } from './economy';

export class LandStatusCell {
  constructor(
    public status: LandStatus,
    public daysLeft: number,
  ) {}

  /** 过一天；`true` = 今天过完就到期，调用方负责摘组件。 */
  age(): boolean {
    this.daysLeft = Math.max(0, this.daysLeft - 1);
    return this.daysLeft === 0;
  }
}

export const LAND_STATUS_LABEL: Record<LandStatus, string> = {
  PriceHike: '涨价',
  PriceDrop: '调跌',
  Sealed: '查封',
};

/** 盖一个状态：同一个槽位，后来的赢。 */
export function setLandStatus(w: World, land: number, status: LandStatus, days: number): void {
  const e = w.res(ActiveBoard).lands.get(land);
  if (e === undefined) return;
  const cell = w.get(e, LandStatusCell);
  if (cell) {
    cell.status = status;
    cell.daysLeft = days;
  } else {
    w.set(e, new LandStatusCell(status, days));
  }
}

/** 这块地此刻挂着什么（读组件，不绕快照 —— 面板与规则层读的是同一处）。 */
export function landStatusCell(w: World, land: number): LandStatusCell | undefined {
  const e = w.res(ActiveBoard).lands.get(land);
  return e === undefined ? undefined : w.get(e, LandStatusCell);
}

export function clearLandStatus(w: World, land: number): void {
  const e = w.res(ActiveBoard).lands.get(land);
  if (e !== undefined) w.remove(e, LandStatusCell);
}

/** 每天（一轮结束的 `DayEnd`）让所有地块状态过一天（到期即摘）。 */
export function ageLandStatuses(w: World): void {
  for (const [e, cell] of w.q1(LandStatusCell)) {
    if (cell.age()) w.remove(e, LandStatusCell);
  }
}

export const expireLandStatusSystem: SysFn = (w) => {
  ageLandStatuses(w);
};
