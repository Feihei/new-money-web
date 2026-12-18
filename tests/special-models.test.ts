import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseBoard, type TileDef } from '../src/core/game/board';
import { SPECIAL_KEYS, specialKeyFor } from '../src/render/buildings';

const load = (name: string) =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

describe('特殊格建筑键映射', () => {
  for (const [name, banks, insurers] of [
    ['china', 2, 1],
    ['taiwan', 1, 1],
  ] as const) {
    it(`${name}：银行与保险公司主环格拿到对应模型键`, () => {
      const board = load(name);
      const keys = new Map<string, number>();
      for (const tile of board.tiles) {
        const key = specialKeyFor(tile, false);
        if (key) keys.set(key, (keys.get(key) ?? 0) + 1);
      }
      expect(keys.get('bank') ?? 0).toBe(banks);
      expect(keys.get('insurance') ?? 0).toBe(insurers);
      // 其他公司（航空/科技/地产/百货）不误认成保险公司
      const companies = board.tiles.filter((t) => t.kind === 'company').length;
      expect(companies).toBeGreaterThan(insurers);
    });

    it(`${name}：支线尽端映射到监狱 / 医院模型`, () => {
      const board = load(name);
      const ends = board.tiles
        .flatMap((t) => (t.branch ? [t.branch.tiles[t.branch.tiles.length - 1]!] : []))
        .map((end) => specialKeyFor(end, true));
      expect(ends).toContain('prison');
      expect(ends).toContain('hospital');
    });
  }

  it('主环上的监狱/医院接入格不拿模型（照旧摆薄饼）', () => {
    const board = load('china');
    const junction = board.tiles.find((t) => t.kind === 'jail')!;
    expect(specialKeyFor(junction, false)).toBeNull();
    expect(specialKeyFor({ kind: 'road' } as TileDef, true)).toBeNull();
  });

  it('模型键表覆盖四类建筑', () => {
    expect([...SPECIAL_KEYS].sort()).toEqual(['bank', 'hospital', 'insurance', 'prison']);
  });
});
