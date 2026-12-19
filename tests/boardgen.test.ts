import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BoardDef, type RawBoardDef } from '../src/core/game/board';
import { generateBoard } from '../tools/boardgen/generate';
import { MAPS } from '../tools/boardgen/maps';

const load = (name: string): BoardDef =>
  parse(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

function parse(text: string): BoardDef {
  return BoardDef.fromJson(text);
}

describe('棋盘生成器', () => {
  for (const spec of MAPS) {
    it(`${spec.name}：轮廓生成的棋盘过规则层校验`, () => {
      const board = generateBoard(spec);
      const def = new BoardDef(board as unknown as RawBoardDef);
      expect(def.validate(), def.validate().join(' / ')).toEqual([]);
      expect(def.validateStreets(), def.validateStreets().join(' / ')).toEqual([]);
      expect(def.loopLen()).toBe(48);
      expect(def.lands.length).toBe(26);
    });

    it(`${spec.name}：仓库里的棋盘数据与生成器保持一致`, () => {
      const board = generateBoard(spec);
      const onDisk = JSON.parse(
        readFileSync(new URL(`../public/assets/data/boards/${spec.name}.json`, import.meta.url), 'utf8'),
      );
      expect(onDisk).toEqual(JSON.parse(JSON.stringify(board)));
    });
  }

  it('环路是随地形拐的八边形，而不是矩形', () => {
    for (const spec of MAPS) {
      const board = generateBoard(spec);
      const def = new BoardDef(board as unknown as RawBoardDef);
      const n = def.loopLen();
      let slanted = 0; // 斜向步：Δcol 与 Δrow 都非 0（坡度不限 45°）
      let free = 0; // 跨两格的一步：(2,1)/(1,2) 这类 26.6°/63.4° 的自由坡度
      let bends = 0;
      for (let i = 0; i < n; i++) {
        const a = def.tiles[i]!;
        const b = def.tiles[(i + 1) % n]!;
        const dc = Math.abs(a.col - b.col);
        const dr = Math.abs(a.row - b.row);
        if (dc !== 0 && dr !== 0) slanted++;
        if (Math.max(dc, dr) === 2) free++;
        const prev = def.tiles[(i - 1 + n) % n]!;
        const inDx = a.col - prev.col;
        const inDy = a.row - prev.row;
        const outDx = b.col - a.col;
        const outDy = b.row - a.row;
        const dot = (inDx * outDx + inDy * outDy) / (Math.hypot(inDx, inDy) * Math.hypot(outDx, outDy));
        if (dot < 0.9999) bends++;
      }
      // 斜街：每一段切角都带一列斜街
      expect(slanted, spec.name).toBeGreaterThanOrEqual(16);
      // 转折角自由：至少有一处不是 45°，否则就退回了「一律 45°」的老形状
      expect(free, `${spec.name} 应当至少有一处非 45° 的转折`).toBeGreaterThan(0);
      // 拐角：八条边首尾相接，至少八个转角
      expect(bends, spec.name).toBeGreaterThanOrEqual(8);
      // 拐角格一律不是地块
      for (let i = 0; i < n; i++) {
        const prev = def.tiles[(i - 1 + n) % n]!;
        const a = def.tiles[i]!;
        const b = def.tiles[(i + 1) % n]!;
        const inDx = a.col - prev.col;
        const inDy = a.row - prev.row;
        const outDx = b.col - a.col;
        const outDy = b.row - a.row;
        const dot = (inDx * outDx + inDy * outDy) / (Math.hypot(inDx, inDy) * Math.hypot(outDx, outDy));
        if (dot < 0.9999) expect(a.kind, `${spec.name} tile ${i}`).not.toBe('property');
      }
    }
  });

  it('斜街上也排得下地块（沿街错开一格）', () => {
    for (const spec of MAPS) {
      const board = generateBoard(spec);
      const def = new BoardDef(board as unknown as RawBoardDef);
      const n = def.loopLen();
      const diagonalStreets = new Set<string>();
      for (const l of def.lands) {
        for (const id of def.tilesBoundToLand(l.id)) {
          const t = def.tiles[id]!;
          const prev = def.tiles[(id - 1 + n) % n]!;
          const next = def.tiles[(id + 1) % n]!;
          // 斜向步：两个分量都非 0（45° 与 26.6°/63.4° 都算）
          const step = (a: { col: number; row: number }, b: { col: number; row: number }) =>
            Math.abs(a.col - b.col) !== 0 && Math.abs(a.row - b.row) !== 0;
          if (step(prev, t) || step(t, next)) diagonalStreets.add(l.group!);
        }
      }
      // 至少两条斜街有楼
      expect(diagonalStreets.size, spec.name).toBeGreaterThanOrEqual(2);
    }
  });

  it('两张盘的坡度组合不一样（一眼能看出不是同一张图）', () => {
    const slopesOf = (spec: (typeof MAPS)[number]): string[] => {
      const def = new BoardDef(generateBoard(spec) as unknown as RawBoardDef);
      const n = def.loopLen();
      const out = new Set<string>();
      for (let i = 0; i < n; i++) {
        const a = def.tiles[i]!;
        const b = def.tiles[(i + 1) % n]!;
        const dc = b.col - a.col;
        const dr = b.row - a.row;
        if (dc !== 0 && dr !== 0) out.add(`${dc},${dr}`);
      }
      return [...out].sort();
    };
    const a = MAPS[0]!;
    const b = MAPS[1]!;
    expect(slopesOf(a)).not.toEqual(slopesOf(b));
  });

  it('落盘的两张盘都能直接加载', () => {
    for (const name of ['shanghai', 'fogport']) {
      const b = load(name);
      expect(b.validate(), name).toEqual([]);
      expect(b.validateStreets(), name).toEqual([]);
    }
  });
});
