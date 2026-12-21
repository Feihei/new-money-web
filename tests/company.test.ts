/** 公司企业真账（company.ts）：服务费入账、分红日按股摊、亏损摊派、保险买卖与赔付。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import {
  CompanyLedgers,
  BUILD_STOCK,
  insuranceClaimSystem,
  recordCompanyEntry,
  tickInsuranceSystem,
} from '../src/core/game/company';
import { ActiveBoard } from '../src/core/game/active';
import { BuildingLevel, Owner } from '../src/core/game/land';
import { detain, PendingDecision } from '../src/core/game/landing';
import { marketTickOnDayEndSystem } from '../src/core/game/market';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { Detention, Insured, StockHoldings, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { StockId, StockPrice, MarketClock, StockSet } from '../src/core/game/stock';
import { LastRoll } from '../src/core/game/turn';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const loadStocks = (): StockSet => StockSet.fromJson(readJson('stocks/stocks.json'));

class Events {
  private cursors = new Map<unknown, number>();
  private all = new Map<unknown, unknown[]>();

  constructor(private readonly w: World) {}

  track<T>(type: MessageType<T>): void {
    if (!this.cursors.has(type)) this.cursors.set(type, 0);
  }

  collect(): void {
    for (const [type, cursor] of this.cursors) {
      const [msgs, next] = this.w.messages.read(type as MessageType<unknown>, cursor);
      this.cursors.set(type, next);
      const arr = this.all.get(type) ?? [];
      arr.push(...msgs);
      this.all.set(type, arr);
    }
  }

  of<T>(type: MessageType<T>): T[] {
    return (this.all.get(type) ?? []) as T[];
  }
}

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
  ev: Events;
}

/** 科技公司 120/步（C 型）、保险公司 300/天保费 800/天赔付、航空公司 400/天（B 型）。 */
const COMPANY_STEP_TILE = 13;
const COMPANY_INSURE_TILE = 3;
const COMPANY_BUILD_TILE = 4; // 日产建设：D 型（没有 fee），踩到只开升级柜台

/** 固定 2048-01-02 开局：tick 13 = 1 月 15 日（分红日）。 */
function makeGame(seed = 7n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    stocks: loadStocks(),
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [
    Msg.ServiceCharged,
    Msg.InsuranceBought,
    Msg.IndemnityPaid,
    Msg.CompanyPayout,
    Msg.RemoteBuildOffered,
    Msg.LandUpgraded,
    Msg.CashChanged,
    Msg.PlayerBankrupt,
    Msg.PlayerDetained,
  ]) {
    ev.track(t);
  }
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

/** 把当前玩家挪到某一格、从 Landed 走一遍结算流水线。 */
function landAt(g: Game, tile: number, steps = 0): Entity {
  const w = g.app.world;
  step(g);
  const p = g.order.current()!;
  w.get(p, TokenPosition)!.tile = tile;
  if (steps > 0) w.res(LastRoll).value = { player: p, steps };
  setPhase(w, 'Landed');
  step(g);
  return p;
}

function cashOf(g: Game, p: Entity): number {
  return g.app.world.res(Ledger).balance(p);
}

/** 推到 1 月 15 日：tick 12 推完变 13，分红日那一半就在这一推里。 */
function marchToDividendDay(g: Game): void {
  g.app.world.res(MarketClock).tick = 12;
  marketTickOnDayEndSystem(g.app.world, new SystemRuntime(g.app.world));
  g.ev.collect();
}

describe('公司真账', () => {
  it('非董事长的服务费进了这家公司的当月账', () => {
    const g = makeGame();
    const w = g.app.world;
    const p = landAt(g, COMPANY_STEP_TILE, 5);
    expect(cashOf(g, p)).toBe(10_000 - 600);
    const page = w.res(CompanyLedgers).find('stock_001');
    expect(page?.net()).toBe(600);
    expect(page?.entries.map((e) => [e.amount, e.why])).toEqual([[600, '服务费']]);
  });

  it('董事长免单不产生账：0 元不是收入', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    w.get(p, StockHoldings)!.set('stock_001', 10);
    landAt(g, COMPANY_STEP_TILE, 5);
    expect(w.res(CompanyLedgers).find('stock_001')).toBeUndefined();
  });

  it('换月开新页：上个月的账不会混进这个月', () => {
    const g = makeGame();
    const w = g.app.world;
    w.res(MarketClock).tick = 40; // 2 月
    recordCompanyEntry(w, 'stock_001', 700, '服务费');
    expect(w.res(CompanyLedgers).find('stock_001')?.net()).toBe(700);
    w.res(MarketClock).tick = 13; // 回到 1 月
    recordCompanyEntry(w, 'stock_001', 600, '服务费');
    expect(w.res(CompanyLedgers).find('stock_001')?.net()).toBe(600);
  });
});

describe('分红日', () => {
  it('有真账的公司按股摊净额：600 净利 / 40 股 = 每股 15', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = landAt(g, COMPANY_STEP_TILE, 5);
    const p1 = g.players.find((e) => e !== p0)!;
    w.get(p0, StockHoldings)!.set('stock_001', 10);
    w.get(p1, StockHoldings)!.set('stock_001', 30);
    const before0 = cashOf(g, p0);
    const before1 = cashOf(g, p1);

    marchToDividendDay(g);

    expect(g.ev.of(Msg.CompanyPayout)).toEqual([
      { stock: 'stock_001', player: p0, shares: 10, perShare: 15, profit: 600 },
      { stock: 'stock_001', player: p1, shares: 30, perShare: 15, profit: 600 },
    ]);
    expect(cashOf(g, p0)).toBe(before0 + 150);
    expect(cashOf(g, p1)).toBe(before1 + 450);
    // 一期一结：发完条目清空
    expect(w.res(CompanyLedgers).find('stock_001')?.net()).toBe(0);
  });

  it('不是分红日不发：同一页账留到 15 号', () => {
    const g = makeGame();
    const w = g.app.world;
    landAt(g, COMPANY_STEP_TILE, 5);
    const p1 = g.players[1]!;
    w.get(p1, StockHoldings)!.set('stock_001', 10);
    const before = cashOf(g, p1);

    w.res(MarketClock).tick = 11; // 1 月 14 日
    marketTickOnDayEndSystem(w, new SystemRuntime(w));
    expect(g.ev.of(Msg.CompanyPayout)).toEqual([]);
    expect(cashOf(g, p1)).toBe(before);
    expect(w.res(CompanyLedgers).find('stock_001')?.net()).toBe(600);
  });

  it('没有门面的股票走市场兜底，有账的公司不会被发两遍', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = landAt(g, COMPANY_STEP_TILE, 5);
    const p1 = g.players.find((e) => e !== p0)!;
    w.get(p0, StockHoldings)!.set('stock_001', 10);
    w.get(p1, StockHoldings)!.set('stock_004', 10);
    for (const [, id, price] of w.q2(StockId, StockPrice)) {
      if (id.value === 'stock_004') price.value = 100; // 兜底 = trunc(100 × 0.015) × 10 = 10
    }
    const before0 = cashOf(g, p0);
    const before1 = cashOf(g, p1);

    marchToDividendDay(g);

    expect(cashOf(g, p0)).toBe(before0 + 600);
    expect(g.ev.of(Msg.CompanyPayout).filter((m) => m.player === p1)).toEqual([]);
    expect(cashOf(g, p1)).toBe(before1 + 10);
  });

  it('亏损月按比例扣现金：-400 / 40 股 = 每股 -10', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1] = g.players as [Entity, Entity];
    recordCompanyEntry(w, 'stock_005', -400, '保险赔付');
    w.get(p0, StockHoldings)!.set('stock_005', 10);
    w.get(p1, StockHoldings)!.set('stock_005', 30);

    marchToDividendDay(g);

    expect(g.ev.of(Msg.CompanyPayout).map((m) => [m.player, m.perShare, m.profit])).toEqual([
      [p0, -10, -400],
      [p1, -10, -400],
    ]);
    expect(cashOf(g, p0)).toBe(9_900);
    expect(cashOf(g, p1)).toBe(9_700);
  });

  it('亏损摊到付不起的人：现金清零、当场破产，凭据照发', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1] = g.players as [Entity, Entity];
    recordCompanyEntry(w, 'stock_005', -400, '保险赔付');
    w.get(p0, StockHoldings)!.set('stock_005', 10);
    w.get(p1, StockHoldings)!.set('stock_005', 30);
    w.get(p0, Wallet)!.cash = 50;

    marchToDividendDay(g);

    expect(cashOf(g, p0)).toBe(0);
    expect(w.get(p0, Wallet)!.cash).toBe(0);
    expect(g.ev.of(Msg.PlayerBankrupt).map((m) => [m.player, m.unpaid])).toEqual([[p0, 100]]);
    expect(w.has(p0, StockHoldings)).toBe(true);
    // 破产者不再参与同一次分红
    expect(cashOf(g, p1)).toBe(9_700);
  });
});

describe('保险', () => {
  it('买保单：摇出天数、按天付保费、原地不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const p = landAt(g, COMPANY_INSURE_TILE);
    const bought = g.ev.of(Msg.InsuranceBought)[0]!;
    expect(bought.stock).toBe('stock_003');
    expect(bought.days).toBeGreaterThanOrEqual(1);
    expect(bought.days).toBeLessThanOrEqual(4);
    expect(bought.premium).toBe(300 * bought.days);
    expect(w.get(p, Insured)).toEqual(new Insured('stock_003', bought.days, 800));
    expect(w.get(p, Detention)).toBeUndefined();
    // 保费进公司账，转天分红日会把这一笔摊给股东
    expect(w.res(CompanyLedgers).find('stock_003')?.net()).toBe(bought.premium);
  });

  it('保单效期内被拘留就赔：天数读拘留那一条，账上记负数', () => {
    const g = makeGame();
    const w = g.app.world;
    const p = landAt(g, COMPANY_INSURE_TILE);
    const bought = g.ev.of(Msg.InsuranceBought)[0]!;
    const before = cashOf(g, p);

    detain(w, p, 'Hospital', 3);
    step(g, 2);

    expect(g.ev.of(Msg.IndemnityPaid)).toEqual([
      { player: p, stock: 'stock_003', days: 3, amount: 2_400 },
    ]);
    expect(cashOf(g, p)).toBe(before + 2_400);
    expect(w.res(CompanyLedgers).find('stock_003')?.net()).toBe(bought.premium - 2_400);
  });

  it('没有保单就不赔；不在牌桌上的 `UntilBailed` 也不赔', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    detain(w, p, 'Jail', 2);
    step(g, 2);
    expect(g.ev.of(Msg.IndemnityPaid)).toEqual([]);

    w.set(p, new Detention('Jail', { kind: 'UntilBailed' }));
    w.set(p, new Insured('stock_003', 5, 800));
    w.send(Msg.PlayerDetained, { player: p, place: 'Jail', junction: 0, end: null });
    step(g, 1);
    expect(g.ev.of(Msg.IndemnityPaid)).toEqual([]);
  });

  it('保单按自己的回合扣天：到期就摘掉，不跨月', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    w.set(p, new Insured('stock_003', 2, 800));
    const rt = new SystemRuntime(w);

    tickInsuranceSystem(w, rt);
    expect(w.get(p, Insured)?.daysLeft).toBe(1);
    tickInsuranceSystem(w, rt);
    expect(w.get(p, Insured)).toBeUndefined();
  });
});

/** 直接把一块地塞给某人（走升层柜台那条路之前的前置）。 */
function giveLand(g: Game, land: number, owner: Entity, level = 0): void {
  const w = g.app.world;
  const e = w.res(ActiveBoard).lands.get(land)!;
  const pid = w.res(Ledger).idOf(owner)!;
  w.get(e, Owner)!.id = pid;
  w.get(e, BuildingLevel)!.level = level;
}

function levelOf(g: Game, land: number): number {
  const e = g.app.world.res(ActiveBoard).lands.get(land)!;
  return g.app.world.get(e, BuildingLevel)!.level;
}

/** 柜台里按一颗按钮：发请求、推一帧让 `remote_build` 读到它。 */
function requestRemote(g: Game, player: Entity, land: number): void {
  g.app.world.send(Msg.RemoteUpgradeRequested, { player, land });
  step(g);
}

describe('日产建设 · 远程加盖', () => {
  it('D 型公司不收钱：踩到只开窗口，答「先不建」才交还回合', () => {
    const g = makeGame();
    const w = g.app.world;
    const p = landAt(g, COMPANY_BUILD_TILE);

    expect(g.ev.of(Msg.ServiceCharged)).toEqual([]);
    expect(cashOf(g, p)).toBe(10_000);
    expect(g.ev.of(Msg.RemoteBuildOffered)).toEqual([{ player: p, label: '日产建设' }]);
    expect(w.res(PendingDecision).active()).toEqual([p, { kind: 'RemoteBuild' }]);

    w.send(Msg.DecisionChosen, { player: p, action: 'Acknowledge' });
    step(g);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('远程加盖：一趟停留只许付费盖一级（二连盖被拒），换一趟停留才能再盖', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    giveLand(g, 0, p);
    giveLand(g, 1, p);
    landAt(g, COMPANY_BUILD_TILE);

    requestRemote(g, p, 0);
    expect(levelOf(g, 0)).toBe(1);
    expect(cashOf(g, p)).toBe(10_000 - 800);
    expect(g.ev.of(Msg.LandUpgraded)).toEqual([{ player: p, land: 0, newLevel: 1 }]);
    expect(g.ev.of(Msg.CashChanged)).toContainEqual({
      player: p,
      delta: -800,
      balance: 10_000 - 800,
      cause: 'Upgrade',
    });

    // 原版 02 §3.2：每次停留最多付费加盖 1 级 —— 同一次停留里二连盖被拒，不扣钱、不发凭据
    requestRemote(g, p, 0);
    expect(levelOf(g, 0)).toBe(1);
    expect(cashOf(g, p)).toBe(10_000 - 800);
    expect(g.ev.of(Msg.LandUpgraded).length).toBe(1);
    expect(g.ev.of(Msg.CashChanged).length).toBe(1);
    expect(w.res(PendingDecision).active()).toEqual([p, { kind: 'RemoteBuild' }]);

    // 换一趟停留（重新落格）：名额重置，还能再盖一级
    landAt(g, COMPANY_BUILD_TILE);
    requestRemote(g, p, 0);
    expect(levelOf(g, 0)).toBe(2);
    expect(cashOf(g, p)).toBe(10_000 - 1600);
    expect(g.ev.of(Msg.LandUpgraded).length).toBe(2);
  });

  it('别人的地在这张柜台升不了：不扣钱、不发凭据', () => {
    const g = makeGame();
    step(g);
    const [p0, p1] = g.players as [Entity, Entity];
    giveLand(g, 3, p1);
    landAt(g, COMPANY_BUILD_TILE);

    requestRemote(g, p0, 3);
    expect(levelOf(g, 3)).toBe(0);
    expect(cashOf(g, p0)).toBe(10_000);
    expect(g.ev.of(Msg.LandUpgraded)).toEqual([]);
  });

  it('董事长（这家公司最大股东）免费、一次两层，封顶不多盖', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    w.get(p, StockHoldings)!.set(BUILD_STOCK, 5);
    giveLand(g, 0, p);
    giveLand(g, 1, p);
    landAt(g, COMPANY_BUILD_TILE);

    requestRemote(g, p, 0);
    expect(levelOf(g, 0)).toBe(2);
    expect(cashOf(g, p)).toBe(10_000);

    requestRemote(g, p, 1);
    expect(levelOf(g, 1)).toBe(2);

    requestRemote(g, p, 0);
    expect(levelOf(g, 0)).toBe(4);
    requestRemote(g, p, 1);
    expect(levelOf(g, 1)).toBe(4);

    // 4 → 6 封在 5；到了顶再点就只剩一条 Maxed 的拒绝
    requestRemote(g, p, 0);
    expect(levelOf(g, 0)).toBe(5);
    requestRemote(g, p, 0);
    expect(levelOf(g, 0)).toBe(5);
    expect(g.ev.of(Msg.LandUpgraded).filter((m) => m.land === 0).length).toBe(3);
    expect(cashOf(g, p)).toBe(10_000);
  });
});
