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
      let diagonal = 0;
      let bends = 0;
      for (let i = 0; i < n; i++) {
        const a = def.tiles[i]!;
        const b = def.tiles[(i + 1) % n]!;
        if (Math.abs(a.col - b.col) === 1 && Math.abs(a.row - b.row) === 1) diagonal++;
        const prev = def.tiles[(i - 1 + n) % n]!;
        const inDx = a.col - prev.col;
        const inDy = a.row - prev.row;
        const outDx = b.col - a.col;
        const outDy = b.row - a.row;
        const dot = (inDx * outDx + inDy * outDy) / (Math.hypot(inDx, inDy) * Math.hypot(outDx, outDy));
        if (dot < 0.9999) bends++;
      }
      // 45° 斜街：每一段切角都带一列斜街
      expect(diagonal, spec.name).toBeGreaterThanOrEqual(16);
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

  it('斜街上也排得下地块（沿街横移一格）', () => {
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
          const step = (a: { col: number; row: number }, b: { col: number; row: number }) =>
            Math.abs(a.col - b.col) === 1 && Math.abs(a.row - b.row) === 1;
          if (step(prev, t) || step(t, next)) diagonalStreets.add(l.group!);
        }
      }
      // 至少两条斜街有楼
      expect(diagonalStreets.size, spec.name).toBeGreaterThanOrEqual(2);
    }
  });

  it('落盘的两张盘都能直接加载', () => {
    for (const name of ['shanghai', 'fogport']) {
      const b = load(name);
      expect(b.validate(), name).toEqual([]);
      expect(b.validateStreets(), name).toEqual([]);
    }
  });
});
