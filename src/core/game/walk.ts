/** 逐格行走（walk.rs）：步时换算、路径算术与走步循环。 */
import { Time } from '../ecs/app';
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import type { Heading as HeadingName, TileIndex } from '../ids';
import type { BoardDef } from './board';
import { rotateOnRemoval } from './gods';
import { returnToolToPool } from './items';
import { Msg } from './msgs';
import { BOMB_STEPS, Occupancy, triggerOf, WalkHalt, type HaltCause } from './occupancy';
import { setPhase } from './phase';
import { Detention, Heading, Mount, TokenPosition, Walker, WalkQueue } from './player';
import { GameRules } from './rules';
import { isThief } from './villain';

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
 * 「这一回合到底走几格」的唯一一份算术：乌龟夹步 → 方向 → 拓扑路径 → 路障截断。
 *
 * `rolled` 永远是**骰面（或遥控骰子选定的点数）**，`moved` 才是实际走的格数 ——
 * `DiceRolled.steps` 保持前者（P3d④b 与 ADR-002 §7.1）。两个掷骰入口共用这一份。
 */
export function planWalk(
  def: BoardDef,
  from: TileIndex,
  heading: HeadingName,
  rolled: number,
  cap: number | undefined,
  roadblocks?: ReadonlySet<number>,
): WalkPlan {
  const sign = heading === 'Forward' ? 1 : -1;
  const moved = cap !== undefined ? Math.min(rolled, 1) : rolled;
  const rolledPath = def.walkPath(from, rolled * sign);
  const rolledTo = rolledPath.length > 0 ? rolledPath[rolledPath.length - 1]! : from;
  let path = moved === rolled ? rolledPath : def.walkPath(from, moved * sign);
  // 路障截断：保留路障格本身（走进去才停下）
  if (roadblocks && roadblocks.size > 0) {
    const at = path.findIndex((t) => roadblocks.has(t));
    if (at >= 0) path = path.slice(0, at + 1);
  }
  const to = path.length > 0 ? path[path.length - 1]! : from;
  return new WalkPlan(rolled, moved, rolledTo, path, to, cap === undefined ? undefined : Math.max(cap - 1, 0));
}

/**
 * 逐格推进：补齐应到步数，每步一条 `TileStepped`；队列走空即到站并转入 `Landed`。
 *
 * P5 起走步循环还负责**道路放置物**：地雷/恶犬/定时炸弹的触发在这里清空剩余路径并停住，
 * 路障在这里拦下最后一步并当场消耗；只做与「还能不能走」有关的状态改动；
 * 住院与拆房由 `resolveHaltSystem` 在 `Halted` 阶段应用。
 */
export const walkStepSystem: SysFn = (w) => {
  const clock = w.res(WalkClock);
  const rules = w.res(GameRules);
  const occupancies = w.q1(Occupancy);
  // 相遇快照：这一帧谁站在哪儿（被关着的人不在路上）。按实体排序让「转让给谁」稳定。
  const snapshot: [Entity, number][] = w
    .q1(TokenPosition, { with: [Walker], without: [Detention] })
    .sort((a, b) => a[0] - b[0])
    .map(([e, pos]) => [e, pos.tile] as [Entity, number]);

  for (const [e, queue, pos] of w.q3(WalkQueue, TokenPosition, Walker)) {
    if (queue.path.length === 0) continue;
    const mount = w.get(e, Mount) ?? new Mount();
    const thief = isThief(w, e);
    const due = stepsDue(clock.elapsed, rules.walkStepInterval, queue.total());
    let stopped = false;
    while (queue.done < due && queue.path.length > 0) {
      const tile = queue.path.shift()!;
      queue.done += 1;
      w.send(Msg.TileStepped, { player: e, tile });

      // ===== 这一格有什么 =====
      let mine: Entity | undefined;
      let dog: Entity | undefined;
      let bomb: Entity | undefined;
      for (const [oe, occ] of occupancies) {
        if (occ.at.kind !== 'OnTile' || occ.at.tile !== tile) continue;
        if (triggerOf(occ.kind) !== 'Pass') continue;
        switch (occ.kind) {
          case 'Mine':
            mine = oe;
            break;
          case 'Dog':
            dog = oe;
            break;
          case 'TimeBomb':
            bomb = oe;
            break;
          case 'Roadblock':
            // 挡一次即消失（2026-12-09 口径）：路径在掷骰入队时已截断到这一格，
            // 走到这里就是「被它拦下」的那一下，拦完就散。
            // 小偷例外：他不被挡，顺手把路障搬走（消息给雇主收货）。
            w.cmd.despawn(oe);
            returnToolToPool(w, 'Roadblock');
            if (thief) w.send(Msg.ItemThieved, { thief: e, item: 'Roadblock', tile });
            break;
          case 'Chest':
            break;
          case 'God':
            // 神是落脚触发（Land）；经过不附身，这一格在这里不可达但表要求写下来
            break;
          default: {
            const never: never = occ.kind;
            throw new Error(`unknown occupancy ${String(never)}`);
          }
        }
      }
      // 先拾取：OnTile 的炸弹改成 Carried，然后同一步就开始计数（拾取即第 1 步）
      if (bomb !== undefined) {
        const occ = w.get(bomb, Occupancy);
        if (occ) occ.at = { kind: 'Carried', by: e, stepsLeft: BOMB_STEPS };
      }

      let exploded = false;
      for (const [oe, occ] of occupancies) {
        if (occ.at.kind !== 'Carried' || occ.at.by !== e) continue;
        if (occ.at.stepsLeft > 1) {
          occ.at = { kind: 'Carried', by: e, stepsLeft: occ.at.stepsLeft - 1 };
        } else {
          w.cmd.despawn(oe);
          returnToolToPool(w, 'TimeBomb');
          exploded = true;
        }
      }

      // 相遇：路径经过另一名行动者当前所在格即转让（先爆炸后转让）
      if (!exploded) {
        const target = snapshot.find(([other, at]) => other !== e && at === tile)?.[0];
        if (target !== undefined) {
          for (const [, occ] of occupancies) {
            if (occ.at.kind !== 'Carried' || occ.at.by !== e) continue;
            const stepsLeft = occ.at.stepsLeft;
            occ.at = { kind: 'Carried', by: target, stepsLeft };
            w.send(Msg.BombTransferred, { from: e, to: target, tile, stepsLeft });
          }
        }
      }

      // 地雷：走进去就炸、消耗。小偷先下手拆走它，脚步不停（P12）。
      if (mine !== undefined) {
        w.cmd.despawn(mine);
        returnToolToPool(w, 'Mine');
        if (thief) {
          w.send(Msg.ItemThieved, { thief: e, item: 'Mine', tile });
          mine = undefined;
        }
      }
      // 恶犬：有车撞飞它；步行被咬之后它也会离开 —— 狗若留下，同一段路会变成
      // 「咬回医院路口 → 出院 → 原方向再咬」的吸收态（P14 长跑踩出）。
      // 移除恶犬随即在远处放出土地公（06 §5.2 / §5.6）。
      if (dog !== undefined) {
        w.cmd.despawn(dog);
        rotateOnRemoval(w, 'Dog', tile);
      }

      const cause: HaltCause | undefined = exploded
        ? 'TimeBomb'
        : mine !== undefined
          ? 'Mine'
          : dog !== undefined && mount.value === 'Foot'
            ? 'Dog'
            : undefined;
      if (cause !== undefined) {
        // 逻辑位置必须改回停下的这一格：中断不是到站
        pos.tile = tile;
        queue.path = [];
        w.res(WalkHalt).last = { player: e, tile, cause };
        w.send(Msg.WalkHalted, { player: e, tile, cause });
        setPhase(w, 'Halted');
        stopped = true;
        break;
      }
    }
    if (!stopped && queue.path.length === 0) {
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
