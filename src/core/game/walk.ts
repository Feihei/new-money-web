/** 逐格行走（walk.rs）：步时换算、路径算术与走步循环。 */
import { Time } from '../ecs/app';
import type { SysFn } from '../ecs/app';
import type { World } from '../ecs/world';
import type { Heading as HeadingName, TileIndex } from '../ids';
import type { BoardDef } from './board';
import { Msg } from './msgs';
import { setPhase } from './phase';
import { Heading, TokenPosition, Walker, WalkQueue } from './player';
import { GameRules } from './rules';

/** 行走时钟：本段行走累计的秒数（同一时刻至多一人在走）。 */
export class WalkClock {
  elapsed = 0;
}

/** 时钟换算应到步数：`floor(elapsed / interval)`，封顶 `total`；`interval <= 0` 一步到位。 */
export function stepsDue(elapsed: number, interval: number, total: number): number {
  if (interval <= 0) return total;
  return Math.min(Math.floor(elapsed / interval), total);
}

export const advanceWalkClockSystem: SysFn = (w) => {
  w.res(WalkClock).elapsed += w.res(Time).delta;
};

export class WalkPlan {
  constructor(
    readonly rolled: number,
    readonly moved: number,
    readonly rolledTo: TileIndex,
    readonly path: TileIndex[],
    readonly to: TileIndex,
    readonly capLeft: number | undefined,
  ) {}
}

/**
 * 「这一回合到底走几格」的唯一一份算术：乌龟夹步 → 方向 → 拓扑路径。
 * （路障截断属于 occupancy，切片尚未接入。）
 */
export function planWalk(
  def: BoardDef,
  from: TileIndex,
  heading: HeadingName,
  rolled: number,
  cap: number | undefined,
): WalkPlan {
  const sign = heading === 'Forward' ? 1 : -1;
  const moved = cap !== undefined ? Math.min(rolled, 1) : rolled;
  const rolledPath = def.walkPath(from, rolled * sign);
  const rolledTo = rolledPath.length > 0 ? rolledPath[rolledPath.length - 1]! : from;
  const path = moved === rolled ? rolledPath : def.walkPath(from, moved * sign);
  const to = path.length > 0 ? path[path.length - 1]! : from;
  return new WalkPlan(rolled, moved, rolledTo, path, to, cap === undefined ? undefined : Math.max(cap - 1, 0));
}

/** 逐格推进：补齐应到步数，每步一条 `TileStepped`；队列走空即到站并转入 `Landed`。 */
export const walkStepSystem: SysFn = (w) => {
  const clock = w.res(WalkClock);
  const rules = w.res(GameRules);
  for (const [e, queue, pos] of w.q3(WalkQueue, TokenPosition, Walker)) {
    if (queue.path.length === 0) continue;
    const due = stepsDue(clock.elapsed, rules.walkStepInterval, queue.total());
    while (queue.done < due && queue.path.length > 0) {
      const tile = queue.path.shift()!;
      queue.done += 1;
      w.send(Msg.TileStepped, { player: e, tile });
    }
    if (queue.path.length === 0) {
      w.send(Msg.PlayerArrived, { player: e, from: queue.from, to: pos.tile });
      setPhase(w, 'Landed');
    }
  }
};

/** 掷骰后要把计划落到玩家身上的那一份（`apply_plan` 的输入）。 */
export interface WalkTarget {
  pos: TokenPosition;
  queue: WalkQueue;
  from: TileIndex;
}

export function applyPlan(
  w: World,
  target: WalkTarget,
  plan: WalkPlan,
  opts: { player: number; dice: number; faces: number[]; tumble: boolean },
): void {
  const { player, dice, faces, tumble } = opts;
  target.pos.tile = plan.to;
  target.queue.path = plan.path.slice();
  target.queue.done = 0;
  target.queue.from = target.from;
  w.res(WalkClock).elapsed = 0;
  w.send(Msg.DiceRolled, {
    player,
    steps: plan.rolled,
    dice,
    faces,
    from: target.from,
    to: plan.rolledTo,
    tumble,
  });
  w.send(Msg.WalkStarted, { player, steps: plan.rolled, from: target.from, to: plan.to });
  const exit = target.queue.path.length === 0 ? 'Landed' : 'Walking';
  const rules = w.res(GameRules);
  if (tumble && rules.diceBeat > 0) {
    const beat = w.res(BeatClock);
    beat.elapsed = 0;
    beat.exit = exit;
    setPhase(w, 'Rolling');
  } else {
    setPhase(w, exit);
  }
}

/** 拍子钟：这一拍过了几秒、走完去哪（由开拍的人写下 `exit`）。 */
export class BeatClock {
  elapsed = 0;
  exit: 'Landed' | 'Walking' | 'TurnEnd' = 'TurnEnd';
}

/** 掷骰入口用到的玩家状态。 */
export interface RollState {
  pos: TokenPosition;
  queue: WalkQueue;
  heading: Heading;
}

export function rollStateOf(w: World, player: number): RollState | undefined {
  const pos = w.get(player, TokenPosition);
  const queue = w.get(player, WalkQueue);
  const heading = w.get(player, Heading);
  if (!pos || !queue || !heading) return undefined;
  return { pos, queue, heading };
}
