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

  it('模型键表覆盖八类建筑（四栋特殊格 + 百货 + 三类公司）', () => {
    expect([...SPECIAL_KEYS].sort()).toEqual([
      'airline',
      'bank',
      'estate',
      'hospital',
      'insurance',
      'prison',
      'shop',
      'tech',
    ]);
  });

  it('百货公司格映射到 shop 槽位', () => {
    for (const name of ['shanghai', 'fogport']) {
      const shops = load(name).tiles.filter((t) => t.kind === 'shop');
      expect(shops.length, `${name} 没有百货公司格`).toBeGreaterThan(0);
      for (const s of shops) expect(specialKeyFor(s, false)).toBe('shop');
    }
  });

  it('公司格按行业取楼：科技 / 地产 / 保险 / 航空', () => {
    const expectKey = (board: string, tileName: string, key: string) => {
      const tile = load(board).tiles.find((t) => t.kind === 'company' && t.name === tileName);
      expect(tile, `${board} 缺少公司格 ${tileName}`).toBeTruthy();
      expect(specialKeyFor(tile!, false), `${board} ${tileName}`).toBe(key);
    };
    expectKey('shanghai', '申城科技', 'tech');
    expectKey('fogport', '雾港航运', 'tech');
    expectKey('shanghai', '浦江地产', 'estate');
    expectKey('fogport', '雾港地产', 'estate');
    expectKey('taiwan', '航空公司', 'airline');
    expectKey('taiwan', '保险公司', 'insurance');
    expectKey('taiwan', '科技公司', 'tech');
    expectKey('taiwan', '日产建设', 'estate');
  });

  it('可玩城市盘的监狱/医院支线够长，尽端建筑不和环线粘在一起', () => {
    for (const name of ['shanghai', 'fogport']) {
      const board = load(name);
      for (const kind of ['jail', 'hospital'] as const) {
        const branch = board.branchJunction(kind)?.branch;
        expect(branch?.tiles.length ?? 0, `${name} ${kind} 支线太短`).toBeGreaterThanOrEqual(3);
      }
    }
  });
});
