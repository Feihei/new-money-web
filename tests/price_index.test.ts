/** 物价指数（P0-1，原版 02 §1 / §7.1）：平均口径、只升不降、资产口径（地产不乘 PI、融资不扣）。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { Owner } from '../src/core/game/land';
import { Bankrupt, BankBalance, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { updatePriceIndexSystem } from '../src/core/game/turn';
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

describe('物价指数（原版 02 §1）', () => {
  it('候选值 = trunc(trunc(Σ存活总资产 / 存活人数) / 每人开局资金)：破产者不计人数也不计资产', () => {
    const g = makeGame();
    const w = g.world;
    const ledger = w.res(Ledger);
    // 2 人局、每人开局资金 20_000：开局各 10_000 现金 + 10_000 存款
    expect(ledger.aliveCount()).toBe(2);
    expect(ledger.totalAssets()).toBe(40_000);
    expect(ledger.priceIndexCandidate()).toBe(1);

    // 一人破产：人数 1、分子只剩另一人的 20_000 —— 分母仍是「每人」开局资金，不是总人数 × 资金
    w.set(g.players[1]!, new Bankrupt());
    expect(ledger.aliveCount()).toBe(1);
    expect(ledger.totalAssets()).toBe(20_000);
    expect(ledger.priceIndexCandidate()).toBe(1);

    // 平均资产到了 3 倍开局资金 → 候选 3（现金 10_000 → 50_000，总资产 60_000）
    w.get(g.players[0]!, Wallet)!.cash = 50_000;
    expect(ledger.totalAssets()).toBe(60_000);
    expect(ledger.priceIndexCandidate()).toBe(3);
  });

  it('只升不降：候选低于现值不回写，候选高于现值才升', () => {
    const g = makeGame();
    const w = g.world;
    const rt = new SystemRuntime(w);

    g.session.priceIndex = 3;
    updatePriceIndexSystem(w, rt);
    expect(g.session.priceIndex).toBe(3); // 候选 1 < 3：不降

    g.session.priceIndex = 1;
    // p0 现金 10_000 → 50_000：总资产 80_000，平均 40_000 → 候选 2
    w.get(g.players[0]!, Wallet)!.cash = 50_000;
    updatePriceIndexSystem(w, rt);
    expect(g.session.priceIndex).toBe(2);
  });

  it('资产口径：地产按原价（地价 + 等级 × 每级费），不乘物价指数', () => {
    const g = makeGame();
    const w = g.world;
    const ledger = w.res(Ledger);
    const p0 = g.players[0]!;
    const land = w.res(ActiveBoard).lands.get(0)!;
    w.get(land, Owner)!.id = 0;

    const base = ledger.assetsOf(p0);
    expect(base).toBe(20_000 + 1_500);
    g.session.priceIndex = 3;
    expect(ledger.assetsOf(p0)).toBe(base);
  });

  it('贷款要扣，特别融资不扣（原版缺陷 #13 照搬）', () => {
    const g = makeGame();
    const w = g.world;
    const ledger = w.res(Ledger);
    const p0 = g.players[0]!;
    const bank = w.get(p0, BankBalance)!;
    const base = ledger.assetsOf(p0);

    bank.loan = 5_000;
    expect(ledger.assetsOf(p0)).toBe(base - 5_000);
    bank.loan = 0;

    bank.financing = 5_000;
    expect(ledger.assetsOf(p0)).toBe(base);
  });
});
