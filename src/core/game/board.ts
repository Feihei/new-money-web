/** 棋盘定义（board.rs 的 TS 侧）：静态 schema、校验与环上拓扑查询。 */
import type { Heading } from '../ids';

export type TileKind =
  | 'property'
  | 'bank'
  | 'stock'
  | 'fate'
  | 'card'
  | 'jail'
  | 'hospital'
  | 'lottery'
  | 'god_deity'
  | 'neutral'
  | 'road'
  | 'transport'
  | 'coupon'
  | 'shop'
  | 'arcade'
  | 'company'
  | 'news'
  | 'magic';

export type BranchKind = 'jail' | 'hospital';
export type LandType = 'residential' | 'commercial' | 'insurance';

export type BuildingKind = 'mall' | 'hotel' | 'gas_station' | 'lab' | 'park';

export const BUILDING_KINDS: readonly BuildingKind[] = ['mall', 'hotel', 'gas_station', 'lab', 'park'];

export const FACILITY_LABEL: Record<BuildingKind, string> = {
  mall: '购物中心',
  hotel: '旅馆',
  gas_station: '加油站',
  lab: '研究所',
  park: '公园',
};

/** 设施一类的封顶层数：加油站收「本回合步数」、公园不收费，两者建成即终态。 */
export const FACILITY_MAX_LEVEL: Record<BuildingKind, number> = {
  mall: 5,
  hotel: 5,
  gas_station: 1,
  lab: 5,
  park: 1,
};

export function facilityUpgradable(kind: BuildingKind): boolean {
  return FACILITY_MAX_LEVEL[kind] > 1;
}

export type FeeDef =
  | { random_amount: { sides: number; tiers: number[] } }
  | { random_stay: { sides: number; per_day: number } }
  | { per_step: { rate: number; requires_mount: boolean } };

export type CompanyFee =
  | { random_stay: { sides: number; per_day: number } }
  | { per_step: { rate: number; requires_mount: boolean } }
  | { insure: { sides: number; premium_per_day: number; indemnity_per_day: number } };

export type GameKind = 'pop_balloons' | 'catch_treasure' | 'penguin_dig';

/** 原版点券格三档面额（06 §7.3）：t=10/11/12 分别 +50/+30/+10。 */
export const COUPON_VALUES: readonly number[] = [50, 30, 10];

export interface TileData {
  coupon?: number;
  refresh?: number;
  game?: GameKind;
  stock?: string;
  fee?: CompanyFee;
}

export interface RawBranchDef {
  type: BranchKind;
  tiles: RawTileDef[];
}

export interface RawTileDef {
  id?: number;
  col: number;
  row: number;
  type: TileKind;
  name: string;
  land_id?: number;
  branch?: RawBranchDef;
  data?: TileData;
}

export interface RawLandDef {
  id: number;
  col: number;
  row: number;
  size: number;
  name: string;
  owner?: unknown;
  level?: unknown;
  group?: string;
  land_type: LandType;
  price: number;
  rent: number[];
  upgrade_cost: number;
  building_kind?: BuildingKind;
  fee?: FeeDef;
}

export interface RawBoardDef {
  board_name: string;
  start_cash?: number;
  cell_size?: number;
  grid_cols: number;
  grid_rows: number;
  loop: RawTileDef[];
  lands?: RawLandDef[];
  facility_fees?: Record<string, FeeDef>;
  street_labels?: Record<string, string>;
}

export interface BranchDef {
  kind: BranchKind;
  tiles: TileDef[];
}

export interface TileDef {
  id: number;
  col: number;
  row: number;
  kind: TileKind;
  name: string;
  landId?: number;
  branch?: BranchDef;
  data: TileData;
}

export interface LandDef {
  id: number;
  col: number;
  row: number;
  size: number;
  name: string;
  group?: string;
  landType: LandType;
  price: number;
  rent: number[];
  upgradeCost: number;
  buildingKind?: BuildingKind;
  fee?: FeeDef;
}

const DEFAULT_CELL_SIZE = 2.0;
const DEFAULT_START_CASH = 20_000;

/**
 * 主环一步允许的最大跨度（按主轴格数）。
 * 1 = 只准 8 邻接（正交或 45°）；2 = 允许 (2,1)、(1,2) 这类浅斜街，转折角就不止 45°。
 */
const MAX_STEP_SPAN = 2;

export class BoardDef {
  readonly name: string;
  readonly startCash: number;
  readonly cellSize: number;
  readonly gridCols: number;
  readonly gridRows: number;
  readonly tiles: TileDef[];
  readonly lands: LandDef[];
  readonly facilityFees = new Map<BuildingKind, FeeDef>();
  readonly streetLabels: Record<string, string>;
  private readonly landById = new Map<number, LandDef>();

  constructor(raw: RawBoardDef) {
    this.name = raw.board_name;
    this.startCash = raw.start_cash ?? DEFAULT_START_CASH;
    this.cellSize = raw.cell_size ?? DEFAULT_CELL_SIZE;
    this.gridCols = raw.grid_cols;
    this.gridRows = raw.grid_rows;
    this.tiles = raw.loop.map((t, i) => ({
      id: t.id ?? i,
      col: t.col,
      row: t.row,
      kind: t.type,
      name: t.name,
      landId: t.land_id,
      branch: t.branch
        ? {
            kind: t.branch.type,
            tiles: t.branch.tiles.map((b, j) => ({
              id: b.id ?? j,
              col: b.col,
              row: b.row,
              kind: b.type,
              name: b.name,
              data: b.data ?? {},
            })),
          }
        : undefined,
      data: t.data ?? {},
    }));
    this.lands = (raw.lands ?? []).map((l) => ({
      id: l.id,
      col: l.col,
      row: l.row,
      size: l.size,
      name: l.name,
      group: l.group,
      landType: l.land_type,
      price: l.price,
      rent: l.rent.slice(),
      upgradeCost: l.upgrade_cost,
      buildingKind: l.building_kind,
      fee: l.fee,
    }));
    for (const l of this.lands) this.landById.set(l.id, l);
    for (const [k, v] of Object.entries(raw.facility_fees ?? {})) {
      this.facilityFees.set(k as BuildingKind, v);
    }
    this.streetLabels = raw.street_labels ?? {};
  }

  static fromJson(text: string): BoardDef {
    return new BoardDef(JSON.parse(text) as RawBoardDef);
  }

  loopLen(): number {
    return this.tiles.length;
  }

  /** 环形取格：越界回绕、支持负下标（`rem_euclid`）。 */
  tile(index: number): TileDef | undefined {
    const n = this.tiles.length;
    if (n === 0) return undefined;
    return this.tiles[((index % n) + n) % n];
  }

  destination(from: number, steps: number): number {
    const n = this.tiles.length;
    if (n === 0) return from;
    return (((from + steps) % n) + n) % n;
  }

  wrapped(index: number): number {
    return this.destination(index, 0);
  }

  /** 从 `from` 走 `steps` 步途经的主环格（不含起点、含终点）；`steps` 符号即方向。 */
  walkPath(from: number, steps: number): number[] {
    if (steps === 0) return [];
    const dir = Math.sign(steps);
    const out: number[] = [];
    for (let k = 1; k <= Math.abs(steps); k++) out.push(this.wrapped(from + k * dir));
    return out;
  }

  ringDistance(from: number, to: number): number {
    const n = this.tiles.length;
    if (n === 0) return 0;
    const a = ((from % n) + n) % n;
    const b = ((to % n) + n) % n;
    const forward = b >= a ? b - a : n - (a - b);
    return Math.min(forward, n - forward);
  }

  stepsToward(from: number, to: number, heading: Heading): number {
    const n = this.tiles.length;
    if (n === 0) return 0;
    const a = ((from % n) + n) % n;
    const b = ((to % n) + n) % n;
    if (heading === 'Forward') return b >= a ? b - a : n - (a - b);
    return a >= b ? a - b : n - (b - a);
  }

  isDiagonalStep(from: number): boolean {
    const a = this.tile(from);
    const b = this.tile(from + 1);
    if (!a || !b) return false;
    return Math.abs(a.col - b.col) === 1 && Math.abs(a.row - b.row) === 1;
  }

  land(landId: number): LandDef | undefined {
    return this.landById.get(landId);
  }

  landForTile(index: number): LandDef | undefined {
    const id = this.tile(index)?.landId;
    return id === undefined ? undefined : this.land(id);
  }

  tilesBoundToLand(landId: number): number[] {
    return this.tiles.filter((t) => t.landId === landId).map((t) => t.id);
  }

  tileAtGrid(col: number, row: number): { index: number | undefined; tile: TileDef } | undefined {
    for (const t of this.tiles) if (t.col === col && t.row === row) return { index: t.id, tile: t };
    for (const j of this.tiles) {
      const bt = j.branch?.tiles.find((t) => t.col === col && t.row === row);
      if (bt) return { index: undefined, tile: bt };
    }
    return undefined;
  }

  branchJunction(kind: BranchKind): TileDef | undefined {
    return this.tiles.find((t) => t.branch?.kind === kind);
  }

  branchEnd(kind: BranchKind): TileDef | undefined {
    const b = this.branchJunction(kind)?.branch;
    return b?.tiles[b.tiles.length - 1];
  }

  facilityFee(landId: number, kind: BuildingKind): FeeDef | undefined {
    const l = this.land(landId);
    if (l?.buildingKind === kind) return l.fee;
    return this.facilityFees.get(kind);
  }

  worldPos(col: number, row: number): { x: number; z: number } {
    return { x: col * this.cellSize, z: row * this.cellSize };
  }

  landWorldPos(landId: number): { x: number; z: number } | undefined {
    const l = this.land(landId);
    if (!l) return undefined;
    const offset = (l.size - 1) * 0.5;
    return this.worldPos(l.col + offset, l.row + offset);
  }

  /** 离某一格最近的地块（先比最短距离，同距时比「沿 heading 先遇到谁」）。 */
  nearestLand(at: number, heading: Heading): { landId: number; tile: number; distance: number } | undefined {
    let best: { landId: number; tile: number; distance: number; ahead: number } | undefined;
    for (let i = 0; i < this.tiles.length; i++) {
      const id = this.tiles[i]!.landId;
      if (id === undefined) continue;
      const distance = this.ringDistance(at, i);
      const ahead = this.stepsToward(at, i, heading);
      if (!best || distance < best.distance || (distance === best.distance && ahead < best.ahead)) {
        best = { landId: id, tile: i, distance, ahead };
      }
    }
    return best && { landId: best.landId, tile: best.tile, distance: best.distance };
  }

  /** 移植 `board.rs::validate` 的全部不变式；返回错误列表（空＝通过）。 */
  validate(): string[] {
    const errs: string[] = [];
    if (this.tiles.length === 0) return ['主环为空'];

    for (let i = 0; i < this.tiles.length; i++) {
      const t = this.tiles[i]!;
      if (t.id !== i) errs.push(`loop[${i}] 的 id=${t.id} 与下标不符`);
      if (t.col >= this.gridCols || t.row >= this.gridRows) {
        errs.push(`格 ${t.id} (${t.col},${t.row}) 越界 ${this.gridCols}x${this.gridRows}`);
      }
    }

    for (let i = 0; i < this.tiles.length; i++) {
      const a = this.tiles[i]!;
      const b = this.tiles[(i + 1) % this.tiles.length]!;
      const dc = Math.abs(a.col - b.col);
      const dr = Math.abs(a.row - b.row);
      if (dc === 0 && dr === 0) {
        errs.push(`主环断裂：格 ${a.id} 与 ${b.id} 坐标重合`);
        continue;
      }
      if (Math.max(dc, dr) > MAX_STEP_SPAN) {
        errs.push(`主环断裂：格 ${a.id}(${a.col},${a.row}) → ${b.id}(${b.col},${b.row}) 非法步长`);
        continue;
      }
      if (Math.max(dc, dr) === 2) {
        // 跨格的一步（浅斜街）：路面会从中间那几格上方掠过，
        // 那些格若也在主环上，路网就自己贴上了。
        const mx = (a.col + b.col) / 2;
        const my = (a.row + b.row) / 2;
        const dx = b.col - a.col;
        const dy = b.row - a.row;
        const len2 = dx * dx + dy * dy;
        for (const t of this.tiles) {
          if (t.id === a.id || t.id === b.id) continue;
          const ux = t.col - a.col;
          const uy = t.row - a.row;
          const proj = (ux * dx + uy * dy) / len2;
          if (proj <= 0 || proj >= 1) continue;
          const perp = Math.abs(ux * dy - uy * dx) / Math.sqrt(len2);
          if (perp <= 0.75) {
            errs.push(`主环自贴边：格 ${a.id} → ${b.id} 跨过了主环格 ${t.id}(${t.col},${t.row})`);
            break;
          }
        }
      }
    }

    // 真盘（带街名表）的转折格必须是非地块格；演示盘 prototype 是早期夹具（分支挂在地产格上），不套用。
    if (Object.keys(this.streetLabels).length > 0) {
      const n = this.tiles.length;
      for (let i = 0; i < n; i++) {
        const prev = this.tiles[(i - 1 + n) % n]!;
        const cur = this.tiles[i]!;
        const next = this.tiles[(i + 1) % n]!;
        const inDx = cur.col - prev.col;
        const inDy = cur.row - prev.row;
        const outDx = next.col - cur.col;
        const outDy = next.row - cur.row;
        const inLen = Math.hypot(inDx, inDy);
        const outLen = Math.hypot(outDx, outDy);
        if (inLen === 0 || outLen === 0) continue;
        const dot = (inDx * outDx + inDy * outDy) / (inLen * outLen);
        if (dot < 0.9999 && (cur.kind === 'property' || cur.landId !== undefined)) {
          const bound = cur.landId !== undefined ? `（绑定土地 ${cur.landId}）` : '';
          errs.push(`拐角格 ${cur.id}(${cur.col},${cur.row}) 不能是 ${cur.kind}${bound}：转折处必须是非地块格`);
        }
      }
    }

    const seen = new Map<string, number>();
    for (const t of this.tiles) {
      const key = `${t.col},${t.row}`;
      const prev = seen.get(key);
      if (prev !== undefined) errs.push(`道路格 ${prev} 与 ${t.id} 坐标重复 (${t.col},${t.row})`);
      else seen.set(key, t.id);
    }

    for (const t of this.tiles) {
      if (t.kind === 'property') {
        if (t.landId === undefined) errs.push(`property 格 ${t.id} 缺 land_id`);
        else if (!this.land(t.landId)) errs.push(`property 格 ${t.id} 的 land_id=${t.landId} 不存在`);
      } else if (t.landId !== undefined) {
        errs.push(`${t.kind} 格 ${t.id} 不应绑定土地 ${t.landId}`);
      }
    }

    for (const t of this.tiles) {
      const d = t.data;
      if (t.kind === 'coupon') {
        if (!d.coupon) errs.push(`coupon 格 ${t.id}(${t.name}) 缺 data.coupon 面额`);
        else if (!COUPON_VALUES.includes(d.coupon)) {
          errs.push(`coupon 格 ${t.id}(${t.name}) 的面额 ${d.coupon} 应为 10/30/50（06 §7.3）`);
        }
        if (d.refresh === 0) errs.push(`coupon 格 ${t.id}(${t.name}) 的 refresh=0 与「一次性」矛盾`);
      } else if (d.coupon !== undefined || d.refresh !== undefined) {
        errs.push(`${t.kind} 格 ${t.id}(${t.name}) 不该带点券字段`);
      }
      if (t.kind !== 'arcade' && d.game !== undefined) {
        errs.push(`${t.kind} 格 ${t.id}(${t.name}) 不该带 game 字段`);
      }
      if (t.kind === 'company') {
        if (!d.stock) errs.push(`company 格 ${t.id}(${t.name}) 缺 data.stock`);
        if (d.fee && 'random_stay' in d.fee && d.fee.random_stay.sides === 0) {
          errs.push(`company 格 ${t.id}(${t.name}) 的 B 型骰面数为 0`);
        }
        if (d.fee && 'insure' in d.fee) {
          const f = d.fee.insure;
          if (f.sides === 0) errs.push(`company 格 ${t.id}(${t.name}) 的 B 型骰面数为 0`);
          if (f.premium_per_day <= 0 || f.indemnity_per_day <= 0) {
            errs.push(`company 格 ${t.id}(${t.name}) 的保费/赔付单价必须是正数`);
          }
        }
      } else if (t.kind === 'shop') {
        if (!d.stock) errs.push(`shop 格 ${t.id}(${t.name}) 缺 data.stock`);
        if (d.fee !== undefined) errs.push(`shop 格 ${t.id}(${t.name}) 不该带 fee 字段`);
      } else if (d.stock !== undefined || d.fee !== undefined) {
        errs.push(`${t.kind} 格 ${t.id}(${t.name}) 不该带公司字段`);
      }
    }

    const landCells = new Set<string>();
    const branchCells = new Set<string>();
    for (const j of this.tiles) {
      for (const bt of j.branch?.tiles ?? []) branchCells.add(`${bt.col},${bt.row}`);
    }

    for (const l of this.lands) {
      if (l.size < 1 || l.size > 2) errs.push(`土地 ${l.id} 的 size=${l.size} 非法（应为 1 或 2）`);
      if (l.rent.length === 0) errs.push(`土地 ${l.id} 的 rent 表为空`);
      if (l.col >= this.gridCols || l.row >= this.gridRows) errs.push(`土地 ${l.id} (${l.col},${l.row}) 越界`);

      const bound = this.tilesBoundToLand(l.id);
      if (bound.length === 0) errs.push(`土地 ${l.id} 没有任何道路格绑定`);
      else if (l.size === 2 && bound.length !== 2) errs.push(`2x2 土地 ${l.id} 应被 2 个道路格共享，实际 ${bound.length}`);
      else if (l.size === 1 && bound.length !== 1) errs.push(`1x1 土地 ${l.id} 应只绑 1 个道路格，实际 ${bound.length}`);

      for (let dc = 0; dc < l.size; dc++) {
        for (let dr = 0; dr < l.size; dr++) {
          const cell = `${l.col + dc},${l.row + dr}`;
          if (landCells.has(cell)) {
            errs.push(`土地足迹重叠于 (${l.col + dc},${l.row + dr})`);
            continue;
          }
          landCells.add(cell);
          if (this.tiles.some((t) => t.col === l.col + dc && t.row === l.row + dr)) {
            errs.push(`土地 ${l.id} 与道路格重叠于 (${l.col + dc},${l.row + dr})`);
          }
          if (branchCells.has(cell)) errs.push(`土地 ${l.id} 压在死胡同格 (${l.col + dc},${l.row + dr}) 上`);
        }
      }

      const touches = bound.some((id) => {
        const t = this.tiles.find((x) => x.id === id);
        if (!t) return false;
        for (let dc = 0; dc < l.size; dc++) {
          for (let dr = 0; dr < l.size; dr++) {
            const c = l.col + dc;
            const r = l.row + dr;
            if (Math.abs(t.col - c) <= 1 && Math.abs(t.row - r) <= 1 && !(t.col === c && t.row === r)) return true;
          }
        }
        return false;
      });
      if (!touches) errs.push(`土地 ${l.id} 与它绑定的道路格不相邻`);

      if (l.landType === 'commercial') {
        if (l.size !== 2) errs.push(`商业地 ${l.id} 的 size=${l.size}，商业设施只能建在 2x2 上`);
        const kind = l.buildingKind;
        const fee = l.fee;
        if (kind === 'mall') {
          if (!fee || !('random_amount' in fee)) {
            errs.push(`土地 ${l.id} 的设施 mall 与收费不匹配`);
          } else if (fee.random_amount.sides === 0 || fee.random_amount.tiers.length !== fee.random_amount.sides) {
            errs.push(
              `购物中心 ${l.id} 的档位表 ${fee.random_amount.tiers.length} 条盖不住骰面 ${fee.random_amount.sides}`,
            );
          }
        } else if (kind === 'hotel') {
          if (!fee || !('random_stay' in fee) || fee.random_stay.sides === 0) {
            errs.push(`旅馆 ${l.id} 的收费形状不匹配`);
          }
        } else if (kind === 'gas_station') {
          if (!fee || !('per_step' in fee)) errs.push(`土地 ${l.id} 的设施 gas_station 与收费不匹配`);
        } else if (kind === 'lab' || kind === 'park') {
          if (fee !== undefined) errs.push(`土地 ${l.id} 的设施 ${kind} 不该带 fee`);
        } else if (kind === undefined) {
          if (fee !== undefined) errs.push(`土地 ${l.id} 的设施 ${kind} 与收费不匹配`);
        }
      } else if (l.buildingKind !== undefined) {
        errs.push(`${l.landType} 地 ${l.id} 不该挂商业设施 ${l.buildingKind}`);
      } else if (l.fee !== undefined) {
        errs.push(`${l.landType} 地 ${l.id} 不该带收费参数`);
      }
    }

    for (const [kind, fee] of this.facilityFees) {
      let ok = false;
      if (kind === 'mall') {
        ok = 'random_amount' in fee && fee.random_amount.sides > 0 && fee.random_amount.tiers.length === fee.random_amount.sides;
      } else if (kind === 'hotel') {
        ok = 'random_stay' in fee && fee.random_stay.sides > 0;
      } else if (kind === 'gas_station') {
        ok = 'per_step' in fee;
      }
      if (!ok) errs.push(`默认设施参数 ${kind} 与收费不匹配`);
    }

    for (const j of this.tiles) {
      const b = j.branch;
      if (!b) continue;
      if (b.tiles.length === 0) errs.push(`格 ${j.id} 的 ${b.kind} 分支没有格子`);
      let prev = { col: j.col, row: j.row };
      for (const bt of b.tiles) {
        if (bt.col >= this.gridCols || bt.row >= this.gridRows) errs.push(`${b.kind} 分支格 (${bt.col},${bt.row}) 越界`);
        if (this.tiles.some((t) => t.col === bt.col && t.row === bt.row)) {
          errs.push(`死胡同格 (${bt.col},${bt.row}) 出现在主环上`);
        }
        if (Math.abs(bt.col - prev.col) > 1 || Math.abs(bt.row - prev.row) > 1) {
          errs.push(`分支不连通：(${prev.col},${prev.row}) → (${bt.col},${bt.row})`);
        }
        prev = { col: bt.col, row: bt.row };
      }
    }

    return errs;
  }

  /** 街规：同一街必须是连续的一段直线，同价同租表，并按「街名+序号号」命名。 */
  validateStreets(): string[] {
    const errs: string[] = [];
    if (Object.keys(this.streetLabels).length === 0) return errs;
    const byGroup = new Map<string, LandDef[]>();
    for (const l of this.lands) {
      if (!l.group) {
        errs.push(`土地 ${l.id}(${l.name}) 缺 group`);
        continue;
      }
      if (this.streetLabels[l.group] === undefined) {
        errs.push(`土地 ${l.id}(${l.name}) 的 group=${l.group} 未在 street_labels 中登记`);
      }
      const list = byGroup.get(l.group) ?? [];
      list.push(l);
      byGroup.set(l.group, list);
    }
    for (const [group, list] of byGroup) {
      const label = this.streetLabels[group] ?? group;
      const base = list[0]!;
      for (const l of list) {
        if (l.price !== base.price) errs.push(`街 ${label} 的土地 ${l.id} 地价与同街不一致`);
        if (l.rent.join(',') !== base.rent.join(',')) errs.push(`街 ${label} 的土地 ${l.id} 租金表与同街不一致`);
        if (l.upgradeCost !== base.upgradeCost) errs.push(`街 ${label} 的土地 ${l.id} 升级价与同街不一致`);
      }
      const indices: number[] = [];
      for (const l of list) indices.push(...this.tilesBoundToLand(l.id));
      indices.sort((a, b) => a - b);
      let straight = true;
      if (indices.length > 0) {
        for (let k = 1; k < indices.length; k++) {
          if (indices[k] !== indices[k - 1]! + 1) {
            straight = false;
            errs.push(`街 ${label} 的绑定格不是连续的一段：${indices.join(',')}`);
            break;
          }
        }
        if (straight && indices.length > 1) {
          const first = this.tiles[indices[0]!]!;
          const second = this.tiles[indices[1]!]!;
          const dc = second.col - first.col;
          const dr = second.row - first.row;
          for (let k = 2; k < indices.length; k++) {
            const p = this.tiles[indices[k - 1]!]!;
            const q = this.tiles[indices[k]!]!;
            if (q.col - p.col !== dc || q.row - p.row !== dr) {
              errs.push(`街 ${label} 必须是一条直线`);
              break;
            }
          }
        }
      }
      const ordered = [...list].sort(
        (a, b) => (this.tilesBoundToLand(a.id)[0] ?? 0) - (this.tilesBoundToLand(b.id)[0] ?? 0),
      );
      ordered.forEach((l, i) => {
        const expect = `${label}${i + 1}号`;
        if (l.name !== expect) errs.push(`土地 ${l.id} 名为「${l.name}」，应为「${expect}」`);
      });
    }
    return errs;
  }
}

export function parseBoard(text: string): BoardDef {
  return BoardDef.fromJson(text);
}
