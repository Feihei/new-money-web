/**
 * 棋盘生成：轮廓 + 街区计划 → 棋盘 JSON。
 *
 * 生成器只做三件事：
 *   1. 把轮廓展开成 8 方向直线段（每段一条街，拐角格一律是特殊格）；
 *   2. 按计划给每段填地块格 / 特殊格，并把地块摆到街的一侧；
 *   3. 摆支线（监狱 / 医院的死胡同）。
 *
 * 生成完交给 `src/core/game/board.ts` 的 `validate()` / `validateStreets()` 验收，
 * 规则层的那份不变量仍然是唯一的裁判。
 */
import type { BuildingKind, FeeDef, TileData, TileKind } from '../../src/core/game/board';
import { expandOutline, normals, centroid, type Cell, type Run } from './geometry';

/** 一格特殊格：种类 + 名字 + 附加数据。 */
export interface SpecialSpec {
  kind: TileKind;
  name?: string;
  data?: TileData;
}

/** 一条街的静态经济数据（沿用原盘的价格表，只换形状）。 */
export interface StreetSpec {
  /** 街键（`group`），同时是 `street_labels` 的键。 */
  key: string;
  /** 街名，如「外滩街」。 */
  label: string;
  price: number;
  rent: number[];
  upgradeCost: number;
  landType: 'residential' | 'commercial';
  /** 商业地预建设施（缺省 = 空商业地，等玩家自己建）。 */
  buildingKind?: BuildingKind;
  fee?: FeeDef;
  /** 这条街占几个道路格：住宅 4 块，商业 2 格（2×2 地由两格共享）。 */
  cells: number;
}

/** 一段轮廓对应的一段街。 */
export interface SegmentSpec {
  /** 有 = 这段是街；无 = 纯特殊格段（桥、路口、广场）。 */
  street?: StreetSpec;
  /** 街段内部（地块格之后、拐角格之前）的特殊格。 */
  mids?: SpecialSpec[];
  /** 地块摆在哪一侧：`auto` / `outside` = 远离环心，`inside` = 环内。 */
  side?: 'auto' | 'inside' | 'outside';
}

/** 一条死胡同支线。 */
export interface BranchSpec {
  /** 接入点所在的格子。 */
  at: Cell;
  kind: 'jail' | 'hospital';
  /** 支线走向（单位方向）。 */
  dir: Cell;
  /** 支线长度（不含接入点，含尽端格）。 */
  length: number;
  /** 尽端格名字。 */
  endName: string;
  /** 中间路格名字。 */
  roadName: string;
}

export interface MapSpec {
  name: string;
  startCash: number;
  cellSize?: number;
  cols: number;
  rows: number;
  /** 闭合轮廓的顶点（8 方向多边形）。 */
  outline: Cell[];
  /** 每条边一段，长度必须等于 outline 长度。 */
  segments: SegmentSpec[];
  /** 每个拐角的特殊格，长度必须等于 outline 长度。 */
  corners: SpecialSpec[];
  branches: BranchSpec[];
  facilityFees?: Record<string, FeeDef>;
  /** 环序从哪一格开始（默认取轮廓首顶点所在的那一格）。 */
  startAt?: Cell;
}

export interface GeneratedTile {
  id: number;
  col: number;
  row: number;
  type: TileKind;
  name: string;
  land_id?: number;
  branch?: { type: 'jail' | 'hospital'; tiles: unknown[] };
  data?: TileData;
}

export interface GeneratedLand {
  id: number;
  col: number;
  row: number;
  size: number;
  name: string;
  owner: null;
  level: 0;
  group: string;
  land_type: 'residential' | 'commercial';
  price: number;
  rent: number[];
  upgrade_cost: number;
  building_kind?: BuildingKind;
  fee?: FeeDef;
}

export interface GeneratedBoard {
  board_name: string;
  start_cash: number;
  cell_size: number;
  grid_cols: number;
  grid_rows: number;
  street_labels: Record<string, string>;
  facility_fees?: Record<string, FeeDef>;
  loop: GeneratedTile[];
  lands: GeneratedLand[];
}

const key = (c: Cell): string => `${c.col},${c.row}`;

/** 环上一格的角色。 */
interface Slot {
  cell: Cell;
  kind: TileKind;
  name: string;
  data?: TileData;
  /** 所属段序号。 */
  segment: number;
}

/**
 * 生成一张棋盘。环上格子按「街段地块格 → 段内特殊格 → 拐角格」的顺序排，
 * 与 `board.ts` 的街规（同一街是连续的一段直线、拐角格不绑地）一致。
 */
export function generateBoard(spec: MapSpec): GeneratedBoard {
  const runs = expandOutline(spec.outline);
  if (spec.segments.length !== runs.length) {
    throw new Error(`段数 ${spec.segments.length} 与轮廓边数 ${runs.length} 对不上`);
  }
  if (spec.corners.length !== runs.length) {
    throw new Error(`拐角格数 ${spec.corners.length} 与轮廓边数 ${runs.length} 对不上`);
  }

  // ---- 逐段分配角色 ----
  // 一段的首格是上一段的拐角格（同一格只算一次），所以本段「自己的」格子是
  // 中间那些：run.cells[1 .. L-2]，最后一格是本段的拐角。
  const slots: Slot[] = [];
  const propertyBySegment = new Map<number, Cell[]>();
  runs.forEach((run, i) => {
    const seg = spec.segments[i]!;
    const L = run.cells.length;
    const corner = spec.corners[i]!;
    const body = run.cells.slice(1, L - 1); // 本段自己的格子（不含两端共用的角）
    const mids = seg.mids ?? [];
    if (seg.street) {
      const n = seg.street.cells;
      if (body.length < n + mids.length) {
        throw new Error(
          `段 ${i}（${seg.street.label}）只有 ${body.length} 格，` +
            `装不下 ${n} 个地块格 + ${mids.length} 个中间格`,
        );
      }
      propertyBySegment.set(i, body.slice(0, n));
      for (const cell of body.slice(0, n)) {
        slots.push({ cell, kind: 'property', name: '', segment: i });
      }
      mids.forEach((m, k) => {
        slots.push({ cell: body[n + k]!, kind: m.kind, name: m.name ?? defaultName(m.kind), data: m.data, segment: i });
      });
    } else {
      if (mids.length !== body.length) {
        throw new Error(`段 ${i} 是纯特殊格段，需要 ${body.length} 个中间格，实际给了 ${mids.length} 个`);
      }
      mids.forEach((m, k) => {
        slots.push({ cell: body[k]!, kind: m.kind, name: m.name ?? defaultName(m.kind), data: m.data, segment: i });
      });
    }
    slots.push({
      cell: run.cells[L - 1]!,
      kind: corner.kind,
      name: corner.name ?? defaultName(corner.kind),
      data: corner.data,
      segment: i,
    });
  });

  // ---- 环序旋转：让起点落在 spec.startAt ----
  const startCell = spec.startAt ?? spec.outline[0]!;
  const startAt = slots.findIndex((s) => key(s.cell) === key(startCell));
  if (startAt < 0) throw new Error(`起点 (${startCell.col},${startCell.row}) 不在环上`);
  const ordered = [...slots.slice(startAt), ...slots.slice(0, startAt)];

  // ---- 地块：摆在街的一侧 ----
  const used = new Set<string>();
  for (const s of ordered) used.add(key(s.cell));
  const lands: GeneratedLand[] = [];
  const streetLabels: Record<string, string> = {};
  /** 环格 → 地块 id。 */
  const landByCell = new Map<string, number>();
  let landId = 0;

  const ringCenter = centroid(ordered.map((s) => s.cell));

  runs.forEach((run, i) => {
    const street = spec.segments[i]!.street;
    if (!street) return;
    streetLabels[street.key] = street.label;
    const side = pickSide(run, ringCenter, spec.segments[i]!.side ?? 'auto');
    const cells = propertyBySegment.get(i) ?? [];
    const size = street.landType === 'commercial' ? 2 : 1;
    if (size === 2) {
      const axis = run.dir.col === 0 || run.dir.row === 0;
      if (!axis) {
        throw new Error(
          `街 ${street.label} 是斜街，不能挂 2×2 商业地：2×2 的地必须整块落在街的一侧，` +
            '斜街放不下（会被道路格压到）。请把商业地放到正交的街上。',
        );
      }
      const [a, b] = cells as [Cell, Cell];
      // 优先摆在街的外侧；外侧被占就换内侧（凹角处两块地会撞车）
      const candidates = [side, flip(side)];
      let foot: Cell[] | undefined;
      for (const s of candidates) {
        const f = [add(a, s), add(b, s), add(add(a, s), s), add(add(b, s), s)];
        if (f.every((c) => !used.has(key(c)))) {
          foot = f;
          break;
        }
      }
      if (!foot) throw new Error(`商业地 ${street.label} 两侧都放不下（与道路或地块重叠）`);
      const origin = foot.reduce(
        (acc, c) => ({ col: Math.min(acc.col, c.col), row: Math.min(acc.row, c.row) }),
        { col: Infinity, row: Infinity },
      );
      const id = landId++;
      for (const c of foot) used.add(key(c));
      lands.push({
        id,
        col: origin.col,
        row: origin.row,
        size: 2,
        name: `${street.label}1号`,
        owner: null,
        level: 0,
        group: street.key,
        land_type: street.landType,
        price: street.price,
        rent: street.rent.slice(),
        upgrade_cost: street.upgradeCost,
        ...(street.buildingKind ? { building_kind: street.buildingKind } : {}),
        ...(street.fee ? { fee: street.fee } : {}),
      });
      for (const c of [a, b]) landByCell.set(key(c), id);
    } else {
      cells.forEach((cell, k) => {
        const s = used.has(key(add(cell, side))) ? flip(side) : side;
        const foot = add(cell, s);
        if (used.has(key(foot))) {
          throw new Error(`地块 ${street.label}${k + 1}号 与已有格子重叠于 (${foot.col},${foot.row})`);
        }
        used.add(key(foot));
        const id = landId++;
        lands.push({
          id,
          col: foot.col,
          row: foot.row,
          size: 1,
          name: `${street.label}${k + 1}号`,
          owner: null,
          level: 0,
          group: street.key,
          land_type: street.landType,
          price: street.price,
          rent: street.rent.slice(),
          upgrade_cost: street.upgradeCost,
        });
        landByCell.set(key(cell), id);
      });
    }
  });

  // ---- 街道名落到环格上 ----
  runs.forEach((run, i) => {
    const street = spec.segments[i]!.street;
    if (!street) return;
    const cells = propertyBySegment.get(i) ?? [];
    cells.forEach((cell, k) => {
      const slot = ordered.find((s) => key(s.cell) === key(cell))!;
      slot.kind = 'property';
      slot.name = `${street.label}${k + 1}号`;
    });
  });

  // ---- 落成环格 ----
  const tiles: GeneratedTile[] = ordered.map((s, id) => ({
    id,
    col: s.cell.col,
    row: s.cell.row,
    type: s.kind,
    name: s.name,
    ...(s.data ? { data: s.data } : {}),
    ...(landByCell.has(key(s.cell)) ? { land_id: landByCell.get(key(s.cell))! } : {}),
  }));

  // ---- 支线（死胡同） ----
  for (const branch of spec.branches) {
    const junction = tiles.find((t) => t.col === branch.at.col && t.row === branch.at.row);
    if (!junction) throw new Error(`支线接入点 (${branch.at.col},${branch.at.row}) 不在环上`);
    const branchTiles: unknown[] = [];
    let prev = { col: junction.col, row: junction.row };
    for (let s = 1; s <= branch.length; s++) {
      const cell = { col: prev.col + branch.dir.col, row: prev.row + branch.dir.row };
      if (used.has(key(cell))) {
        throw new Error(`支线格 (${cell.col},${cell.row}) 与道路或地块重叠`);
      }
      used.add(key(cell));
      const last = s === branch.length;
      branchTiles.push({
        col: cell.col,
        row: cell.row,
        type: last ? branch.kind : 'road',
        name: last ? branch.endName : branch.roadName,
        data: {},
      });
      prev = cell;
    }
    junction.branch = { type: branch.kind, tiles: branchTiles };
    junction.type = branch.kind;
    junction.name = branch.endName;
  }

  return {
    board_name: spec.name,
    start_cash: spec.startCash,
    cell_size: spec.cellSize ?? 2,
    grid_cols: spec.cols,
    grid_rows: spec.rows,
    street_labels: streetLabels,
    ...(spec.facilityFees ? { facility_fees: spec.facilityFees } : {}),
    loop: tiles,
    lands,
  };
}

function add(a: Cell, b: Cell): Cell {
  return { col: a.col + b.col, row: a.row + b.row };
}

/** 换到街的另一侧。 */
function flip(side: Cell): Cell {
  return { col: -side.col, row: -side.row };
}

/**
 * 选地块摆哪一侧。
 * - 正交街：取背离环心的法线（横向或纵向一格）。
 * - 斜街：整体横移一格（朝环外），与《大富翁4》参考盘的斜街楼群一致。
 */
function pickSide(run: Run, center: Cell, side: 'auto' | 'inside' | 'outside'): Cell {
  const probe = run.cells[Math.floor(run.cells.length / 2)]!;
  const diag = run.dir.col !== 0 && run.dir.row !== 0;
  if (diag) {
    const away: Cell = probe.col >= center.col ? { col: 1, row: 0 } : { col: -1, row: 0 };
    return side === 'inside' ? flip(away) : away;
  }
  const [n1, n2] = normals(run.dir);
  const out1 = (probe.col - center.col) * n1.col + (probe.row - center.row) * n1.row;
  const out2 = (probe.col - center.col) * n2.col + (probe.row - center.row) * n2.row;
  const away = out1 >= out2 ? n1 : n2;
  if (side === 'inside') return out1 >= out2 ? n2 : n1;
  return away;
}

const DEFAULT_NAMES: Partial<Record<TileKind, string>> = {
  bank: '银行',
  news: '新闻中心',
  lottery: '彩票中心',
  magic: '魔法屋',
  fate: '命运',
  arcade: '游乐场',
  coupon: '点券箱',
  road: '街口',
  jail: '看守所',
  hospital: '医院',
  shop: '百货公司',
  company: '公司',
};

function defaultName(kind: TileKind): string {
  return DEFAULT_NAMES[kind] ?? kind;
}
