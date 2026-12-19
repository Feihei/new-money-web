/**
 * 棋盘几何：轮廓顶点 → 直线段（街段）。
 *
 * 这里的「轮廓」是闭合多边形，每条边必须是一条直线：格与格之间等距同向，
 * 步向量取该边位移的最大公约约分后的整向量（例如 (8,4) → 步长 (2,1)，
 * 也就是 26.6° 的浅斜街）。步向量的主轴跨度不超过 `MAX_STEP_SPAN`，
 * 否则这一步跨太远，路网看着像断掉。
 * 地形感来自轮廓本身怎么拐，而不是靠棋盘代码。
 */

/** 主轴跨度上限：1 = 只准 8 邻接（正交 / 45°）；2 = 允许 (2,1)、(1,2) 这类浅斜街。 */
export const MAX_STEP_SPAN = 2;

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

/** 最大公约数（把边的位移约分成「一步走多远」）。 */
export function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** 一条直线段：从起点沿固定方向走若干格。 */
export interface Run {
  /** 段上的格子（含首尾）。 */
  cells: Cell[];
  /** 这一段的步向量（整向量，可以是 (2,1) 这种浅斜）。 */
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
    const g = gcd(dc, dr);
    if (g === 0) throw new Error(`边 ${i} 长度为 0：(${a.col},${a.row})`);
    // 步向量 = 位移约分后的整向量；这条边的格子数 = g + 1。
    const step: Cell = { col: dc / g, row: dr / g };
    const span = Math.max(Math.abs(step.col), Math.abs(step.row));
    if (span > MAX_STEP_SPAN) {
      throw new Error(
        `边 ${i} 的坡太陡：((${a.col},${a.row}) → (${b.col},${b.row})) 一步跨 ${span} 格，` +
          `上限 ${MAX_STEP_SPAN}；请让这条边的位移含有更大的公约数。`,
      );
    }
    const cells: Cell[] = [];
    for (let s = 0; s <= g; s++) {
      cells.push({ col: a.col + step.col * s, row: a.row + step.row * s });
    }
    runs.push({ cells, dir: step, index: i });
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

/** 段方向的左右法线（未归一化）。 */
export function normals(dir: Cell): [Cell, Cell] {
  return [
    { col: dir.row, row: -dir.col },
    { col: -dir.row, row: dir.col },
  ];
}
