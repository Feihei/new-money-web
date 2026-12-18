import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BoardDef, parseBoard } from '../src/core/game/board';

const load = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

describe('board data', () => {
  it('loads and validates the fixture plus both city boards', () => {
    const boards = ['prototype', 'shanghai', 'fogport'].map(load);
    for (const b of boards) {
      const errs = b.validate();
      expect(errs, `${b.name}: ${errs.join(' / ')}`).toEqual([]);
    }
    expect(boards[0]!.loopLen()).toBe(21);
    expect(boards[0]!.lands.length).toBe(6);
    expect(boards[0]!.startCash).toBe(20_000);
    for (const city of boards.slice(1)) {
      expect(city.loopLen()).toBe(48);
      expect(city.lands.length, city.name).toBe(26);
    }
    expect(boards[1]!.name).toBe('shanghai');
    expect(boards[2]!.name).toBe('fogport');
  });

  it('city boards keep every bend tile free of land', () => {
    for (const name of ['shanghai', 'fogport']) {
      const b = load(name);
      const n = b.loopLen();
      let bends = 0;
      let bendIndex = -1;
      for (let i = 0; i < n; i++) {
        const prev = b.tiles[(i - 1 + n) % n]!;
        const cur = b.tiles[i]!;
        const next = b.tiles[(i + 1) % n]!;
        const inDx = cur.col - prev.col;
        const inDy = cur.row - prev.row;
        const outDx = next.col - cur.col;
        const outDy = next.row - cur.row;
        const dot =
          (inDx * outDx + inDy * outDy) /
          (Math.hypot(inDx, inDy) * Math.hypot(outDx, outDy));
        if (dot >= 0.9999) continue;
        bends++;
        if (bendIndex < 0) bendIndex = i;
        expect(cur.kind, `${name} tile ${cur.id}`).not.toBe('property');
        expect(cur.landId, `${name} tile ${cur.id}`).toBeUndefined();
      }
      expect(bends, name).toBeGreaterThan(0);

      const raw = JSON.parse(
        readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'),
      );
      const bend = raw.loop[bendIndex];
      raw.loop[bendIndex] = {
        id: bend.id,
        col: bend.col,
        row: bend.row,
        type: 'property',
        name: '错位地块',
        land_id: 0,
      };
      const errs = parseBoard(JSON.stringify(raw)).validate();
      expect(errs.some((e) => e.includes(`拐角格 ${bend.id}`)), `${name}: ${errs.join(' / ')}`).toBe(true);
    }
  });

  it('city boards keep special tiles frequent enough to breathe', () => {
    for (const name of ['shanghai', 'fogport']) {
      const b = load(name);
      const kinds = b.tiles.map((t) => t.kind);
      const property = kinds.filter((k) => k === 'property').length;
      const coupon = kinds.filter((k) => k === 'coupon').length;
      // 地产不超过六成：整圈要有点券/小游戏/商店这些非地产格。
      expect(property / b.loopLen(), name).toBeLessThanOrEqual(0.62);
      expect(coupon, name).toBeGreaterThanOrEqual(3);
      expect(kinds.filter((k) => k === 'arcade').length, name).toBe(1);
      expect(kinds.filter((k) => k === 'shop').length, name).toBeGreaterThanOrEqual(1);
    }
  });

  it('wraps indexes with rem_euclid semantics', () => {
    const b = load('shanghai');
    expect(b.wrapped(-1)).toBe(47);
    expect(b.wrapped(48)).toBe(0);
    expect(b.wrapped(100)).toBe(4);
    expect(b.tile(-1)!.id).toBe(47);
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
    const b = load('shanghai');
    const jail = b.branchEnd('jail');
    expect(jail?.kind).toBe('jail');
    expect(b.branchJunction('hospital')?.branch?.tiles.length).toBeGreaterThan(0);
    // 银行格上没有地；property 格上必有地
    for (const t of b.tiles) {
      if (t.kind === 'property') expect(b.landForTile(t.id)).toBeDefined();
      else expect(b.landForTile(t.id)).toBeUndefined();
    }
    const first = b.tiles.find((t) => t.kind === 'property')!;
    expect(b.tilesBoundToLand(first.landId!).length).toBe(b.land(first.landId!)!.size);
  });

  it('every 2x2 commercial land is shared by two road tiles', () => {
    for (const name of ['shanghai', 'fogport']) {
      const b = load(name);
      for (const l of b.lands.filter((x) => x.size === 2)) {
        expect(b.tilesBoundToLand(l.id).length, `${name} land ${l.id}`).toBe(2);
      }
    }
  });

  it('city boards keep every street within the residential/commercial composition rule', () => {
    for (const name of ['shanghai', 'fogport']) {
      const b = load(name);
      expect(b.validateStreets(), name).toEqual([]);
      const groups = new Map<string, { res: number; comm: number; cells: number }>();
      for (const l of b.lands) {
        if (l.group === undefined) continue;
        const g = groups.get(l.group) ?? { res: 0, comm: 0, cells: 0 };
        if (l.landType === 'residential') g.res += 1;
        else if (l.landType === 'commercial') g.comm += 1;
        g.cells += b.tilesBoundToLand(l.id).length;
        groups.set(l.group, g);
      }
      for (const [group, g] of groups) {
        const tag = `${name}:${group}`;
        expect(g.comm, `${tag} 商业地块数`).toBeLessThanOrEqual(2);
        if (g.res === 0) {
          expect(g.comm, `${tag} 无住宅时应有 1-2 块商业`).toBeGreaterThanOrEqual(1);
          expect(g.cells, `${tag} 商业占 2 或 4 格`).toBe(g.comm * 2);
        } else {
          expect(g.comm, `${tag} 有住宅时最多 1 块商业`).toBeLessThanOrEqual(1);
          expect(g.res, `${tag} 住宅地块数`).toBeGreaterThanOrEqual(3);
          expect(g.res, `${tag} 住宅地块数`).toBeLessThanOrEqual(6);
        }
      }
    }
  });

  it('city boards leave at least one commercial lot empty for the build window', () => {
    for (const name of ['shanghai', 'fogport']) {
      const b = load(name);
      const empty = b.lands.filter((l) => l.landType === 'commercial' && l.buildingKind === undefined);
      expect(empty.length, name).toBeGreaterThanOrEqual(1);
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
    const b = load('shanghai');
    const t = b.tiles[5]!;
    expect(b.tileAtGrid(t.col, t.row)?.index).toBe(5);
    const bt = b.branchEnd('jail')!;
    expect(b.tileAtGrid(bt.col, bt.row)?.index).toBeUndefined();
  });
});
