import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BoardDef, parseBoard } from '../src/core/game/board';

const load = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

describe('board data', () => {
  it('loads and validates all three boards', () => {
    const boards = ['prototype', 'taiwan', 'china'].map(load);
    for (const b of boards) {
      const errs = b.validate();
      expect(errs, `${b.name}: ${errs.join(' / ')}`).toEqual([]);
    }
    expect(boards[0]!.loopLen()).toBe(21);
    expect(boards[0]!.lands.length).toBe(6);
    expect(boards[0]!.startCash).toBe(20_000);
    expect(boards[1]!.loopLen()).toBe(100);
    expect(boards[1]!.lands.length).toBe(75);
    expect(boards[2]!.loopLen()).toBe(140);
    expect(boards[2]!.lands.length).toBe(107);
  });

  it('wraps indexes with rem_euclid semantics', () => {
    const b = load('taiwan');
    expect(b.wrapped(-1)).toBe(99);
    expect(b.wrapped(100)).toBe(0);
    expect(b.wrapped(250)).toBe(50);
    expect(b.tile(-1)!.id).toBe(99);
  });

  it('walk_path follows the heading sign and length', () => {
    const b = load('prototype');
    expect(b.walkPath(0, 0)).toEqual([]);
    expect(b.walkPath(0, 3)).toEqual([1, 2, 3]);
    expect(b.walkPath(0, -3)).toEqual([20, 19, 18]);
    expect(b.walkPath(19, 4)).toEqual([20, 0, 1, 2]);
  });

  it('ring distance and steps toward are direction-aware', () => {
    const b = load('prototype');
    // 21 格的环：0 与 10 同距（10 vs 11）
    expect(b.ringDistance(0, 10)).toBe(10);
    expect(b.stepsToward(0, 10, 'Forward')).toBe(10);
    expect(b.stepsToward(0, 10, 'Backward')).toBe(11);
    expect(b.stepsToward(0, 1, 'Backward')).toBe(20);
  });

  it('finds branches and lands', () => {
    const b = load('taiwan');
    const jail = b.branchEnd('jail');
    expect(jail?.kind).toBe('jail');
    expect(b.branchJunction('hospital')?.branch?.tiles.length).toBeGreaterThan(0);
    // 银行格上没有地；property 格上必有地
    for (const t of b.tiles) {
      if (t.kind === 'property') expect(b.landForTile(t.id)).toBeDefined();
      else expect(b.landForTile(t.id)).toBeUndefined();
    }
    const first = b.tiles.find((t) => t.kind === 'property')!;
    expect(b.tilesBoundToLand(first.landId!).length).toBe(1);
  });

  it('every 2x2 commercial land is shared by two road tiles', () => {
    for (const name of ['taiwan', 'china']) {
      const b = load(name);
      for (const l of b.lands.filter((x) => x.size === 2)) {
        expect(b.tilesBoundToLand(l.id).length, `${name} land ${l.id}`).toBe(2);
      }
    }
  });

  it('rejects a board with a broken loop', () => {
    const b = load('prototype');
    const text = readFileSync(new URL('../public/assets/data/boards/prototype.json', import.meta.url), 'utf8');
    const raw = JSON.parse(text);
    raw.loop[3].col = 99;
    const broken = parseBoard(JSON.stringify(raw));
    expect(broken.validate().length).toBeGreaterThan(0);
    void b;
  });

  it('tile_at_grid finds ring and branch cells', () => {
    const b = load('taiwan');
    const t = b.tiles[5]!;
    expect(b.tileAtGrid(t.col, t.row)?.index).toBe(5);
    const bt = b.branchEnd('jail')!;
    expect(b.tileAtGrid(bt.col, bt.row)?.index).toBeUndefined();
  });
});
