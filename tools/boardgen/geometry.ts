/**
 * 棋盘几何：轮廓顶点 → 8 方向直线段（街段）。
 *
 * 这里的「轮廓」是闭合多边形，每条边必须落在 8 个方向之一（正交或 45°），
 * 这样一条边就天然是「一条直线街」——与 `board.ts` 的街规（同一街必须是
 * 连续的一段直线）对得上。地形感来自轮廓本身怎么拐，而不是靠棋盘代码。
 */

export interface Cell {
  col: number;
  row: number;
}

/** 8 个方向的单位步长，顺序即角度递增（东 → 东南 → 南 → …）。 */
export const STEP8: readonly Cell[] = [
  { col: 1, row: 0 },
  { col: 1, row: 1 },
  { col: 0, row: 1 },
  { col: -1, row: 1 },
  { col: -1, row: 0 },
  { col: -1, row: -1 },
  { col: 0, row: -1 },
  { col: 1, row: -1 },
];

/** 方向名（给人看的）：东、东南、南、西南、西、西北、北、东北。 */
export const DIR8_NAME: readonly string[] = ['东', '东南', '南', '西南', '西', '西北', '北', '东北'];

/** 两格之间的方向；不是 8 方向返回 -1。 */
export function stepIndex(dc: number, dr: number): number {
  for (let i = 0; i < STEP8.length; i++) {
    const s = STEP8[i]!;
    if (s.col === dc && s.row === dr) return i;
  }
  return -1;
}

/** 一条直线段：从起点沿固定方向走若干格。 */
export interface Run {
  /** 段上的格子（含首尾）。 */
  cells: Cell[];
  /** 这一段的单位方向。 */
  dir: Cell;
  /** 段的序号（对应轮廓里的第几条边）。 */
  index: number;
}

/**
 * 轮廓 → 直线段列表。每条边展开成一串同向格子；相邻两段共享拐角格，
 * 拼接时只算一次，所以整条环上拐角格有且只有一个。
 */
export function expandOutline(vertices: readonly Cell[]): Run[] {
  if (vertices.length < 3) throw new Error('轮廓至少要 3 个顶点');
  const runs: Run[] = [];
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i]!;
    const b = vertices[(i + 1) % vertices.length]!;
    const dc = b.col - a.col;
    const dr = b.row - a.row;
    // 方向取符号，长度另算：一条边可以走多格，但方向必须是 8 方向之一。
    const sign = (v: number): number => (v > 0 ? 1 : v < 0 ? -1 : 0);
    const dir = stepIndex(sign(dc), sign(dr));
    if (dir < 0) {
      throw new Error(
        `边 ${i} 不是 8 方向直线：(${a.col},${a.row}) → (${b.col},${b.row})；` +
          '每条边只能是正交或 45°，否则这条街就不是直线。',
      );
    }
    const d = STEP8[dir]!;
    const steps = Math.max(Math.abs(dc), Math.abs(dr));
    const cells: Cell[] = [];
    for (let s = 0; s <= steps; s++) {
      cells.push({ col: a.col + d.col * s, row: a.row + d.row * s });
    }
    runs.push({ cells, dir: d, index: i });
  }
  return runs;
}

/** 环上所有格子（按绕行顺序）。 */
export function ringCells(runs: readonly Run[]): Cell[] {
  const out: Cell[] = [];
  runs.forEach((run, i) => {
    for (let k = 0; k < run.cells.length; k++) {
      if (i > 0 && k === 0) continue; // 与上一段共享拐角格
      out.push(run.cells[k]!);
    }
  });
  return out;
}

/** 折线围出来的面积（鞋带公式，正负只表方向）。 */
export function signedArea(cells: readonly Cell[]): number {
  let sum = 0;
  for (let i = 0; i < cells.length; i++) {
    const a = cells[i]!;
    const b = cells[(i + 1) % cells.length]!;
    sum += a.col * b.row - b.col * a.row;
  }
  return sum / 2;
}

/** 折线的重心（用格子中心，平均即可）。 */
export function centroid(cells: readonly Cell[]): Cell {
  let sx = 0;
  let sy = 0;
  for (const c of cells) {
    sx += c.col;
    sy += c.row;
  }
  return { col: sx / cells.length, row: sy / cells.length };
}

/** 两个格子的 4 邻接距离（曼哈顿）。 */
export function manhattan(a: Cell, b: Cell): number {
  return Math.abs(a.col - b.col) + Math.abs(a.row - b.row);
}

/** 8 邻接（斜着也算挨着）。 */
export function adjacent8(a: Cell, b: Cell): boolean {
  return Math.abs(a.col - b.col) <= 1 && Math.abs(a.row - b.row) <= 1;
}

/** 段方向的左右法线（未归一化，斜向时长度 √2）。 */
export function normals(dir: Cell): [Cell, Cell] {
  return [
    { col: dir.row, row: -dir.col },
    { col: -dir.row, row: dir.col },
  ];
}
