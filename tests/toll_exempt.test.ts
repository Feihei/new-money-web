/** 过路费与免收判定（P0-2，原版 02 §3.3–3.5）：九条免收顺序、四档神明修正、涨价只翻地主那一份。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { Entity } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { Charge } from '../src/core/game/charge';
import {
  TOLL_EXEMPT_ORDER,
  tollExemptReason,
  type LandView,
  type TollContext,
  type TollExemptReason,
} from '../src/core/game/economy';
import { attach, Possession, type God } from '../src/core/game/gods';
import { Owner } from '../src/core/game/land';
import { Detention, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { setLandStatus } from '../src/core/game/status';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const loadBoard = (): BoardDef =>
  parseBoard(readFileSync(new URL('../public/assets/data/boards/prototype.json', import.meta.url), 'utf8'));

interface Game extends GameHandles {
  app: App;
  world: App['world'];
}

function makeGame(seed = 7n): Game {
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, { board: loadBoard(), seed, rules: GameRules.instant() });
  return { app, ...handles, world: app.world };
}

function view(over: Partial<LandView> = {}): LandView {
  return {
    id: 0,
    group: 'brown',
    owner: 0,
    level: 0,
    mortgaged: false,
    status: null,
    ownerDetained: false,
    ...over,
  };
}

describe('免收判定表（原版 02 §3.4）', () => {
  it('九条、顺序与原版一致', () => {
    expect(TOLL_EXEMPT_ORDER).toEqual([
      'Sealed',
      'Ally',
      'OwnerDeath',
      'Lodging',
      'Away',
      'Jail',
      'Hospital',
      'Hibernation',
      'Sleepwalk',
    ]);
  });

  it('逐条：每种状态单独存在时命中自己那一条，什么都没有就照付', () => {
    const rows: { why: TollExemptReason; land: LandView; ctx?: TollContext }[] = [
      { why: 'Sealed', land: view({ status: 'Sealed' }) },
      { why: 'Ally', land: view(), ctx: { payer: 3, ownerAlly: 3 } },
      { why: 'OwnerDeath', land: view({ ownerGod: 'Death' }) },
      { why: 'Away', land: view({ ownerDetained: true, ownerDetention: 'Away' }) },
      { why: 'Jail', land: view({ ownerDetained: true, ownerDetention: 'Jail' }) },
      { why: 'Hospital', land: view({ ownerDetained: true, ownerDetention: 'Hospital' }) },
    ];
    for (const r of rows) {
      expect(tollExemptReason(r.land, r.ctx), r.why).toBe(r.why);
    }
    // 照付：没有触发条件；同盟不是付款人也不算
    expect(tollExemptReason(view())).toBeUndefined();
    expect(tollExemptReason(view(), { payer: 1, ownerAlly: 2 })).toBeUndefined();
  });

  it('命中多条时取顺序在前的那条（查封 → 同盟 → 死神 → 被关）', () => {
    expect(
      tollExemptReason(
        view({ status: 'Sealed', ownerGod: 'Death', ownerDetained: true, ownerDetention: 'Jail' }),
        { payer: 3, ownerAlly: 3 },
      ),
    ).toBe('Sealed');
    expect(tollExemptReason(view({ ownerGod: 'Death' }), { payer: 3, ownerAlly: 3 })).toBe('Ally');
    expect(tollExemptReason(view({ ownerGod: 'Death', ownerDetained: true, ownerDetention: 'Away' }))).toBe(
      'OwnerDeath',
    );
  });

  it('住宿 / 冬眠 / 梦游在原版表里在位，本作暂无对应状态（判据恒假）', () => {
    for (const why of ['Lodging', 'Hibernation', 'Sleepwalk'] as const) {
      expect(TOLL_EXEMPT_ORDER).toContain(why);
    }
    expect(tollExemptReason(view())).toBeUndefined();
  });
});

describe('calculateRent 的免收（走 Ledger.view，不是手写快照）', () => {
  const brownRent = (g: Game): number => g.world.res(Ledger).rentOf(0);

  it('空地（0 级）也收 rent[0]；同街同业主的两块加总；没有例外时照收', () => {
    const g = makeGame();
    const w = g.world;
    const ledger = w.res(Ledger);
    w.get(w.res(ActiveBoard).lands.get(0)!, Owner)!.id = 0;
    w.get(w.res(ActiveBoard).lands.get(1)!, Owner)!.id = 0;
    // prototype 的 brown 街：两块 0 级各 60
    expect(brownRent(g)).toBe(60 + 60);
    expect(ledger.rentOf(1)).toBe(120);
  });

  it('原地主被关（坐牢 / 住院 / 出国）→ 免收', () => {
    const g = makeGame();
    const w = g.world;
    const p0 = g.players[0]!;
    w.get(w.res(ActiveBoard).lands.get(0)!, Owner)!.id = 0;
    expect(brownRent(g)).toBeGreaterThan(0);

    for (const place of ['Jail', 'Hospital', 'Away'] as const) {
      w.set(p0, new Detention(place, { kind: 'Turns', n: 2 }));
      expect(brownRent(g), place).toBe(0);
      w.remove(p0, Detention);
    }
    expect(brownRent(g)).toBeGreaterThan(0);
  });

  it('原地主附身死神 → 免收（原版 §3.4 第 3 条）', () => {
    const g = makeGame();
    const w = g.world;
    const p0 = g.players[0]!;
    w.get(w.res(ActiveBoard).lands.get(0)!, Owner)!.id = 0;
    const before = brownRent(g);
    expect(before).toBeGreaterThan(0);

    w.set(p0, new Possession('Death'));
    expect(brownRent(g)).toBe(0);
    // 不是死神的神不触发免收——只把 Possession 换掉即可（不用 attach，免得吃 bestow 的副作用）
    w.set(p0, new Possession('Angel'));
    expect(brownRent(g)).toBe(before);
  });

  it('查封（原版 §3.4 第 1 条）→ 免收；涨价 ×2 只翻地主那一份', () => {
    const g = makeGame();
    const w = g.world;
    const l0 = w.res(ActiveBoard).lands.get(0)!;
    const l1 = w.res(ActiveBoard).lands.get(1)!;
    w.get(l0, Owner)!.id = 0;
    w.get(l1, Owner)!.id = 0;
    const base = brownRent(g);
    expect(base).toBe(120);

    // 涨价卡是整街盖的：同街两块都挂上 → 地主这份加总翻倍
    setLandStatus(w, 0, 'PriceHike', 5);
    setLandStatus(w, 1, 'PriceHike', 5);
    expect(brownRent(g)).toBe(base * 2);

    // 查封（后盖前）：踩上去的这块被查封 → 整笔免收
    setLandStatus(w, 0, 'Sealed', 5);
    expect(brownRent(g)).toBe(0);
  });
});

describe('付款人神明修正（原版 02 §3.5）', () => {
  it('四档：小财神 ÷2 向下取整、大财神免、小穷神 ×1.5 向下取整、大穷神 ×2', () => {
    // 选 5001（奇数）看取整口径：原版小财神是 amount >> 1 = 2500，小穷神是 amount + (amount >> 1) = 7501
    const cases: { god: God | null; expected: number }[] = [
      { god: null, expected: 5001 },
      { god: 'SmallRich', expected: 2500 },
      { god: 'BigRich', expected: 0 },
      { god: 'SmallPoor', expected: 7501 },
      { god: 'BigPoor', expected: 10002 },
    ];
    for (const c of cases) {
      const g = makeGame();
      const w = g.world;
      const [p0, p1] = g.players as [Entity, Entity];
      w.get(p0, Wallet)!.cash = 20_000;
      if (c.god) attach(w, p0, c.god, 0);
      const done = w.res(Ledger).settle(new Charge({ kind: 'Rent', land: 0 }, p0, p1, 5001));
      expect(done?.amount, `${c.god ?? '无神'} 应付`).toBe(c.expected);
    }
  });
});
