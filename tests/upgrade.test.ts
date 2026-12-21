/** 加盖（P0-3，原版 02 §3.2）：每趟停留最多付费 1 级、上限 5、只看现金不看存款、AI 现金够就一定盖。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { Entity } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { AI_PROFILES, Controller } from '../src/core/game/ai';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { canUpgrade, upgradeDeny, type LandView } from '../src/core/game/economy';
import { BuildingLevel, Owner } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { BankBalance, TokenPosition, Wallet, type PlayerSetup } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

/** prototype 的南京路：住宅，upgrade_cost = 800，房租 [60, 180, …]。 */
const LAND = 0;
const TILE = 1;
const COST = 800;

function giveLand(w: App['world'], owner: Entity, land = LAND, level = 0): void {
  const ledger = w.res(Ledger);
  const e = w.res(ActiveBoard).lands.get(land)!;
  w.get(e, Owner)!.id = ledger.idOf(owner)!;
  w.get(e, BuildingLevel)!.level = level;
}

function levelOf(g: GameHandles & { app: App }, land = LAND): number {
  const e = g.app.world.res(ActiveBoard).lands.get(land)!;
  return g.app.world.get(e, BuildingLevel)!.level;
}

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
}

function makeGame(setup?: PlayerSetup[], seed = 7n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    setup: setup ? { players: setup } : undefined,
  });
  return { app, board, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) g.app.update();
}

function view(over: Partial<LandView> = {}): LandView {
  return { id: LAND, group: 'brown', owner: 0, level: 0, mortgaged: false, status: null, ownerDetained: false, ...over };
}

describe('加盖判据表（原版 02 §3.2）', () => {
  const rules = new GameRules();

  it('上限 5：到顶返回 Maxed；其余各拒一事由一句', () => {
    expect(rules.maxBuildingLevel).toBe(5);
    expect(upgradeDeny(view(), 0, COST, 10_000, rules)).toBeUndefined();
    expect(upgradeDeny(view(), 1, COST, 10_000, rules)).toBe('NotOwner');
    expect(upgradeDeny(view({ mortgaged: true }), 0, COST, 10_000, rules)).toBe('Mortgaged');
    expect(upgradeDeny(view({ level: 5 }), 0, COST, 10_000, rules)).toBe('Maxed');
    expect(upgradeDeny(view({ status: 'Sealed' }), 0, COST, 10_000, rules)).toBe('Sealed');
    expect(upgradeDeny(view(), 0, COST, 10_000, rules, { upgradedThisStay: true })).toBe('AlreadyUpgraded');
    expect(upgradeDeny(view(), 0, COST, COST - 1, rules)).toBe('ShortOfCash');
    expect(canUpgrade(view(), 0, COST, 10_000, rules, { upgradedThisStay: true })).toBe(false);
  });
});

describe('Ledger.upgrade：每趟停留最多付费 1 级', () => {
  it('二连盖被拒：第二次返回 undefined、不扣钱；beginStay 后名额重置', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.players[0]!;
    const ledger = w.res(Ledger);
    giveLand(w, p);
    w.get(p, Wallet)!.cash = 100_000;

    ledger.beginStay();
    expect(ledger.upgrade(p, LAND)).toBe(1);
    expect(ledger.paidUpgradedInStay(p)).toBe(true);
    expect(ledger.upgrade(p, LAND), '同一次停留里二连盖被拒').toBeUndefined();
    expect(levelOf(g)).toBe(1);
    expect(ledger.balance(p)).toBe(100_000 - COST);

    // 新的一趟停留：名额重置，能再盖一级
    ledger.beginStay();
    expect(ledger.paidUpgradedInStay(p)).toBe(false);
    expect(ledger.upgrade(p, LAND)).toBe(2);
    expect(levelOf(g)).toBe(2);
    expect(ledger.balance(p)).toBe(100_000 - COST * 2);
  });

  it('上限 5：逐层盖到 5 级后返回 undefined（Maxed），不再扣钱', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.players[0]!;
    const ledger = w.res(Ledger);
    giveLand(w, p, LAND, 4);
    w.get(p, Wallet)!.cash = 100_000;

    ledger.beginStay();
    expect(ledger.upgrade(p, LAND)).toBe(5);
    ledger.beginStay();
    expect(ledger.upgrade(p, LAND)).toBeUndefined();
    expect(levelOf(g)).toBe(5);
    expect(ledger.balance(p)).toBe(100_000 - COST);
    expect(upgradeDeny(ledger.view(LAND)!, ledger.idOf(p)!, COST, 100_000, g.rules)).toBe('Maxed');
  });

  it('只看现金不看存款：现金差 1 元也拒，存款再多也没用；成交只扣现金', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.players[0]!;
    const ledger = w.res(Ledger);
    giveLand(w, p);
    const deposit = w.get(p, BankBalance)!.deposit;

    ledger.beginStay();
    w.get(p, Wallet)!.cash = COST - 1;
    expect(ledger.upgrade(p, LAND)).toBeUndefined();
    expect(levelOf(g)).toBe(0);
    expect(ledger.balance(p)).toBe(COST - 1);
    expect(w.get(p, BankBalance)!.deposit).toBe(deposit);

    w.get(p, Wallet)!.cash = COST;
    expect(ledger.upgrade(p, LAND)).toBe(1);
    expect(ledger.balance(p)).toBe(0);
    expect(w.get(p, BankBalance)!.deposit, '存款一分不动').toBe(deposit);
  });
});

describe('落脚流水：每次停留最多付费加盖 1 级', () => {
  it('踩自家地 → 报价并成交 1 级；同趟再调被拒；下一次落脚（新停留）才再有名额', () => {
    const g = makeGame();
    const w = g.app.world;
    const ledger = w.res(Ledger);
    step(g);
    const p = g.players[0]!;
    giveLand(w, p);

    // 第一趟停留：报价 → 接受 → 升 1 级
    w.get(p, TokenPosition)!.tile = TILE;
    setPhase(w, 'Landed');
    step(g);
    expect(w.res(PendingDecision).active()).toEqual([p, { kind: 'Upgrade', land: LAND }]);
    w.send(Msg.DecisionChosen, { player: p, action: 'Accept' });
    step(g);
    expect(levelOf(g)).toBe(1);
    expect(ledger.balance(p)).toBe(10_000 - COST);

    // 同一次停留再要求付费加盖：规则层直接拒
    expect(ledger.upgrade(p, LAND)).toBeUndefined();
    expect(levelOf(g)).toBe(1);
    expect(ledger.balance(p)).toBe(10_000 - COST);

    // 新一次落脚（beginStay 重置名额）→ 再盖 1 级
    setPhase(w, 'Landed');
    step(g);
    expect(w.res(PendingDecision).active()).toEqual([p, { kind: 'Upgrade', land: LAND }]);
    w.send(Msg.DecisionChosen, { player: p, action: 'Accept' });
    step(g);
    expect(levelOf(g)).toBe(2);
    expect(ledger.balance(p)).toBe(10_000 - COST * 2);
  });

  it('现金不足但存款够：不开报价，发 UpgradeBlocked(ShortOfCash)，等级不变', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.players[0]!;
    giveLand(w, p);
    w.get(p, Wallet)!.cash = COST - 1;
    w.get(p, BankBalance)!.deposit = 500_000;

    w.get(p, TokenPosition)!.tile = TILE;
    setPhase(w, 'Landed');
    step(g);

    expect(w.res(PendingDecision).active()).toBeUndefined();
    expect(levelOf(g)).toBe(0);
    const [blocked] = w.messages.read(Msg.UpgradeBlocked, 0);
    expect(blocked.at(-1)).toEqual({ player: p, land: LAND, reason: 'ShortOfCash' });
  });
});

describe('AI 加盖：现金够就一定盖（无保留金判断）', () => {
  it('现金刚好够一次加盖（远低于保命线）、存款很多：仍答 Accept，只扣现金', () => {
    const profile = { ...AI_PROFILES.PLAIN, fumble: 0 };
    const g = makeGame([{ name: '机', color: [0.3, 0.5, 1], gender: 'Female', controller: Controller.ai(profile) }]);
    const w = g.app.world;
    // 与 ai.test 同一口径：把恶人摘掉，世界里只剩这一席与地
    for (const v of g.villains) {
      g.order.remove(v);
      w.despawn(v);
    }
    const ai = g.players[0]!;
    const ledger = w.res(Ledger);
    giveLand(w, ai);
    w.get(ai, Wallet)!.cash = COST;
    w.get(ai, BankBalance)!.deposit = 50_000;

    ledger.beginStay();
    w.res(PendingDecision).offer(ai, { kind: 'Upgrade', land: LAND });
    setPhase(w, 'WaitDecision');
    for (let i = 0; i < 30 && levelOf(g) === 0; i++) step(g);

    expect(levelOf(g), '现金够就必须加盖，不看保留线/回本').toBe(1);
    expect(ledger.balance(ai)).toBe(0);
    expect(w.get(ai, BankBalance)!.deposit, '不动存款').toBe(50_000);
  });

  it('现金不够时答 Decline：等级与现金都不变', () => {
    const profile = { ...AI_PROFILES.PLAIN, fumble: 0 };
    const g = makeGame([{ name: '机', color: [0.3, 0.5, 1], gender: 'Female', controller: Controller.ai(profile) }]);
    const w = g.app.world;
    for (const v of g.villains) {
      g.order.remove(v);
      w.despawn(v);
    }
    const ai = g.players[0]!;
    const ledger = w.res(Ledger);
    giveLand(w, ai);
    w.get(ai, Wallet)!.cash = COST - 1;
    w.get(ai, BankBalance)!.deposit = 50_000;

    ledger.beginStay();
    w.res(PendingDecision).offer(ai, { kind: 'Upgrade', land: LAND });
    setPhase(w, 'WaitDecision');
    for (let i = 0; i < 30 && w.res(PendingDecision).active() !== undefined; i++) step(g);

    expect(w.res(PendingDecision).active()).toBeUndefined();
    expect(levelOf(g)).toBe(0);
    expect(ledger.balance(ai)).toBe(COST - 1);
  });
});
