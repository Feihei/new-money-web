/**
 * 道路放置物（occupancy.rs 的 TS 落地，ADR-002）：
 * occupancy 是挂在主环格坐标上的运行时实体；拓扑真相仍只在 `BoardDef`。
 *
 * 四条口径：
 * - **一格一件**：所有落位都走 `placeItemSystem` 里那道闸门（同帧用 `Local` 集合补盲）。
 * - **经过 vs 落脚**：`triggerOf` 是穷尽表；路障/地雷/炸弹/恶犬在走步循环里触发，
 *   宝箱在 `PlayerArrived` 之后触发。
 * - **路障挡一次即消失**（2026-12-09 口径）：它只在掷骰入队时截断路径，走到那一格的人
 *   是「被它拦下」的那一下，拦完就散；小偷例外（他不被挡，路过顺手搬走）。
 * - **走步循环只做与移动有关的事**：住院、拆房、毁车由 `resolveHaltSystem` 在停下后应用。
 * - **中断不是到站**：发 `WalkHalted`，不发 `PlayerArrived`，也不结算脚下那一格。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { detain } from './afflict';
import type { BoardDef } from './board';
import {
  Inventory,
  itemOccupancy,
  pickRandomPoolTool,
  receiveRandomTool,
  returnToolToPool,
  type ItemKind,
} from './items';
import type { God } from './gods';
import { landsAroundTile } from './land';
import { Msg } from './msgs';
import { TurnOrder } from './order';
import { PendingDecision } from './pending';
import { phase, setPhase } from './phase';
import { Bankrupt, Mount, TokenPosition, Villain, Walker } from './player';
import { Ledger } from './settle';

/** 定时炸弹走满多少步爆（拾取即第 1 步，合计 38 步）。 */
export const BOMB_STEPS = 38;
/** 炸弹爆炸后的住院天数。 */
export const BOMB_HOSPITAL_DAYS = 5;
/** 地雷与恶犬的住院天数。 */
export const MINE_HOSPITAL_DAYS = 3;
/** 开局在路上撒几个宝箱。 */
export const STARTING_CHESTS = 2;

/** 一种道路放置物（神明由 `gods.ts` 放上来）。 */
export type OccupancyKind = 'Roadblock' | 'Mine' | 'TimeBomb' | 'Dog' | 'Chest' | 'God';

export const OCCUPANCY_LABEL: Record<OccupancyKind, string> = {
  Roadblock: '路障',
  Mine: '地雷',
  TimeBomb: '定时炸弹',
  Dog: '恶犬',
  Chest: '宝箱',
  God: '神明',
};

/** 位置是排他的：只能表示一个值，就写不出「既在地上又在人身上」。 */
export type OccupancyAt = { kind: 'OnTile'; tile: number } | { kind: 'Carried'; by: Entity; stepsLeft: number };

export class Occupancy {
  constructor(
    public kind: OccupancyKind,
    public at: OccupancyAt,
    /** 只有 `kind === 'God'` 时才有值：路上站的是哪一位。 */
    public god?: God,
  ) {}

  static onTile(kind: OccupancyKind, tile: number): Occupancy {
    return new Occupancy(kind, { kind: 'OnTile', tile });
  }

  static deity(god: God, tile: number): Occupancy {
    return new Occupancy('God', { kind: 'OnTile', tile }, god);
  }

  tile(): number | undefined {
    return this.at.kind === 'OnTile' ? this.at.tile : undefined;
  }
}

export type Trigger = 'Pass' | 'Land';

/** 穷尽表：新增种类必须当场表态「经过还是落脚」。 */
export const TRIGGER_OF: Record<OccupancyKind, Trigger> = {
  Roadblock: 'Pass',
  Mine: 'Pass',
  TimeBomb: 'Pass',
  Dog: 'Pass',
  Chest: 'Land',
  God: 'Land',
};

export function triggerOf(kind: OccupancyKind): Trigger {
  return TRIGGER_OF[kind];
}

// ===== 放置 =====

export type PlaceDeny = 'NotNow' | 'NotHeld' | 'NotPlaceable' | 'NoSuchTile' | 'Occupied' | 'SomebodyThere';

export const PLACE_DENY_LABEL: Record<PlaceDeny, string> = {
  NotNow: '掷骰前才能放',
  NotHeld: '身上没有这个道具',
  NotPlaceable: '这个道具不能放在路上',
  NoSuchTile: '这一格不在主环上',
  Occupied: '这一格已经有东西了',
  SomebodyThere: '这一格上有人',
};

/** 纯判据：UI 的灰按钮与规则层的拒绝共用这一张表。 */
export function placeDenied(
  item: ItemKind,
  held: number,
  tileExists: boolean,
  occupied: boolean,
  somebodyThere: boolean,
): PlaceDeny | undefined {
  if (itemOccupancy(item) === undefined) return 'NotPlaceable';
  if (held <= 0) return 'NotHeld';
  if (!tileExists) return 'NoSuchTile';
  if (occupied) return 'Occupied';
  if (somebodyThere) return 'SomebodyThere';
  return undefined;
}

/** 这一格上挂着的那件东西（一格一件）。 */
export function occupancyOnTile(w: World, tile: number): [Entity, Occupancy] | undefined {
  for (const [e, occ] of w.q1(Occupancy)) {
    if (occ.at.kind === 'OnTile' && occ.at.tile === tile) return [e, occ];
  }
  return undefined;
}

/** 这一格上有谁（玩家主动放置的合法性读它）。 */
export function somebodyOnTile(w: World, tile: number): boolean {
  return w.q1(TokenPosition, { with: [Walker] }).some(([, pos]) => pos.tile === tile);
}

/** 谁身上带着一颗定时炸弹（送神符要把它一起送走）。 */
export function carriedBomb(w: World, player: Entity): Entity | undefined {
  for (const [e, occ] of w.q1(Occupancy)) {
    if (occ.kind === 'TimeBomb' && occ.at.kind === 'Carried' && occ.at.by === player) return e;
  }
  return undefined;
}

/** 路径上所有路障所在格：`planWalk` 据此截断（纯拓扑不知道 occupancy）。 */
export function roadblockTiles(w: World): Set<number> {
  const out = new Set<number>();
  for (const [, occ] of w.q1(Occupancy)) {
    if (occ.kind === 'Roadblock' && occ.at.kind === 'OnTile') out.add(occ.at.tile);
  }
  return out;
}

const CLAIMED = Symbol('claimed tiles');

/** 把一件放置类道具放到指定主环格。只在 `WaitRoll`、只认当前回合玩家。 */
export const placeItemSystem: SysFn = (w, rt) => {
  const pending = w.res(PendingDecision);
  if (phase(w) !== 'WaitRoll' || pending.active() !== undefined) return;
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  const inventory = w.get(current, Inventory);
  if (!inventory) return;
  const def = w.res(ActiveBoard).def;
  // `Local` 跨帧，每次开头清空 —— 它只覆盖「这一帧还没落地的 spawn」，不是长期索引
  const claimed = rt.local(CLAIMED, () => new Set<number>());
  claimed.clear();

  for (const request of rt.read(Msg.PlaceItemRequested)) {
    if (request.player !== current) continue;
    const held = inventory.count(request.item);
    const exists = request.tile >= 0 && request.tile < def.loopLen();
    const occupied = claimed.has(request.tile) || occupancyOnTile(w, request.tile) !== undefined;
    if (placeDenied(request.item, held, exists, occupied, somebodyOnTile(w, request.tile)) !== undefined) {
      continue;
    }
    const kind = itemOccupancy(request.item);
    if (kind === undefined) continue;
    if (!inventory.spend(request.item, 1)) continue;
    claimed.add(request.tile);
    w.cmd.spawn(Occupancy.onTile(kind, request.tile));
    w.send(Msg.ItemPlaced, { player: current, item: request.item, tile: request.tile });
  }
};

// ===== 开局宝箱 =====

/** 开局在环上撒 `STARTING_CHESTS` 个宝箱（走专用 `spawn` 子流，不动骰子与牌堆）。 */
export function spawnStartingChests(w: World, def: BoardDef, rng: Rng): number[] {
  const n = def.loopLen();
  if (n === 0) return [];
  const want = Math.min(STARTING_CHESTS, n);
  const picked: number[] = [];
  while (picked.length < want) {
    const at = rng.pickSpawn(0, n - 1);
    if (!picked.includes(at)) picked.push(at);
  }
  for (const at of picked) w.spawn(Occupancy.onTile('Chest', at));
  return picked;
}

// ===== 落脚触发 =====

/** 读 `PlayerArrived.to`（不是最后一个 `TileStepped`）：中断时两者不是同一格。 */
export const settleLandingOccupancySystem: SysFn = (w, rt) => {
  for (const arrival of rt.read(Msg.PlayerArrived)) {
    const found = occupancyOnTile(w, arrival.to);
    if (!found || found[1].kind !== 'Chest') continue;
    // 恶人没有道具栏：小偷把整只箱子连底搬走（给谁由 `thief_deliver` 凭 `Hired` 回答），
    // 其余三位路过宝箱不碰它 —— 他们的口袋不是玩家的口袋。
    const villain = w.get(arrival.player, Villain);
    if (villain) {
      if (villain.kind === 'Thief') {
        const item = pickRandomPoolTool(w, w.res(Rng), 'loot');
        w.cmd.despawn(found[0]);
        if (item !== undefined) w.send(Msg.ItemThieved, { thief: arrival.player, item, tile: arrival.to });
      }
      continue;
    }
    const inventory = w.get(arrival.player, Inventory);
    if (!inventory) continue;
    const item = receiveRandomTool(w, arrival.player, w.res(Rng), 'loot');
    w.cmd.despawn(found[0]);
    if (item !== undefined) w.send(Msg.ChestOpened, { player: arrival.player, tile: arrival.to, item });
  }
};

// ===== 中断 =====

export type HaltCause = 'Mine' | 'TimeBomb' | 'Dog';

export const HALT_LABEL: Record<HaltCause, string> = {
  Mine: '地雷',
  TimeBomb: '定时炸弹',
  Dog: '恶犬',
};

/** 最后一次中断。走步循环写、`resolveHaltSystem` 取走（后者要读账本，走步循环不该背那一包）。 */
export class WalkHalt {
  last: { player: Entity; tile: number; cause: HaltCause } | null = null;
}

/** 毁载具：回到步行并留一条凭据（已经步行的人不发）。 */
function loseMount(w: World, player: Entity): void {
  const mount = w.get(player, Mount);
  if (!mount || mount.value === 'Foot') return;
  // 05 §5.4：毁车时机车/汽车报废还池（不回库存）
  const destroyed = mount.value === 'Bike' ? 'Motorbike' : 'Car';
  mount.value = 'Foot';
  returnToolToPool(w, destroyed);
  w.send(Msg.MountChanged, { player, mount: 'Foot' });
}

/** 停下之后应用后果：住院、炸弹的当格降层与当格伤人。**不结算脚下那一格**。 */
export const resolveHaltSystem: SysFn = (w) => {
  const halt = w.res(WalkHalt);
  const stop = halt.last;
  halt.last = null;
  if (!stop) return;
  const def = w.res(ActiveBoard).def;
  const ledger = w.res(Ledger);
  // 地雷与炸弹都会毁车；恶犬不毁 —— 有车的人把它撞飞
  if (stop.cause === 'Mine' || stop.cause === 'TimeBomb') loseMount(w, stop.player);
  if (stop.cause === 'Mine' || stop.cause === 'Dog') {
    detain(w, stop.player, 'Hospital', MINE_HOSPITAL_DAYS);
    return;
  }
  // 定时炸弹：当格降 1 级、保所有权（11-05 口径：范围按环上格数，炸弹＝当格）
  ledger.damageLands(landsAroundTile(def, stop.tile, 0), { kind: 'Degrade', levels: 1 });
  // 爆心这一格上每一个还没出局的行动者（含携带者）
  const victims = w
    .q2(TokenPosition, Walker)
    .filter(([e, pos]) => !w.has(e, Bankrupt) && def.ringDistance(stop.tile, pos.tile) <= 0)
    .map(([e]) => e);
  for (const victim of victims) detain(w, victim, 'Hospital', BOMB_HOSPITAL_DAYS);
};

/** 中断后果结算完的收尾（与「域 system 不碰 NextState」同一条分工）。 */
export const finishHaltSystem: SysFn = (w) => {
  setPhase(w, 'TurnEnd');
};
