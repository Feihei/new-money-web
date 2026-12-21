/**
 * 股票模型对齐原版 03 §4（P0-5）：大盘/个股扰动、持久动量、估值回归、档位取整、
 * 单日 ±10%、涨跌停五态、周日/节假日休市、停牌/强制计数、流通池与本回合可买额度。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import {
  adjustStockPrice,
  refreshTurnQuota,
  stockMarketDrift,
  stockNext,
  stockTickSize,
  stockTrend,
} from '../src/core/game/economy';
import {
  forceStockLimit,
  marketTickOnDayEndSystem,
  marketTrade,
  priceOf,
  stockStateOf,
  suspendStock,
} from '../src/core/game/market';
import { BankBalance, StockHoldings } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import { Ledger } from '../src/core/game/settle';
import { MarketClock, PriceHistory, StockId, StockSet, StockState, type StockDef } from '../src/core/game/stock';
import { beginTurnSystem } from '../src/core/game/turn';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (): BoardDef =>
  parseBoard(readFileSync(new URL('../public/assets/data/boards/prototype.json', import.meta.url), 'utf8'));
const loadStocks = (): StockSet => StockSet.fromJson(readJson('stocks/stocks.json'));
const loadHolidays = (): HolidaySet => HolidaySet.fromJson(readJson('calendar/holidays.json'));

interface Game extends GameHandles {
  app: App;
  world: World;
}

function makeGame(epoch = new GameDate(2048, 1, 2), seed = 7n): Game {
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board: loadBoard(),
    seed,
    rules: GameRules.instant(),
    holidays: loadHolidays(),
    stocks: loadStocks(),
    epoch,
  });
  return { app, world: app.world, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) g.app.update();
}

function dayEnd(g: Game): void {
  marketTickOnDayEndSystem(g.world, new SystemRuntime(g.world));
}

const quote = (w: World, stock: string): number => priceOf(w, stock)!;
const state = (w: World, stock: string): StockState => stockStateOf(w, stock)!;

const def = (over: Partial<StockDef> = {}): StockDef => ({
  id: 'test',
  name: '测试股',
  base_price: 100,
  volatility: 1,
  price_floor: 1,
  price_ceiling: 9999,
  outstanding_shares: 10000,
  ...over,
});

describe('股票纯函数（原版 03 §4）', () => {
  it('价格档位按候选价分五档', () => {
    expect(stockTickSize(4.99)).toBe(0.01);
    expect(stockTickSize(5)).toBe(0.05);
    expect(stockTickSize(14.99)).toBe(0.05);
    expect(stockTickSize(15)).toBe(0.1);
    expect(stockTickSize(49.99)).toBe(0.1);
    expect(stockTickSize(50)).toBe(0.5);
    expect(stockTickSize(149.99)).toBe(0.5);
    expect(stockTickSize(150)).toBe(1);
    expect(stockTickSize(500)).toBe(1);
  });

  it('涨跌额按档位向零取整；价格夹在 1..9999', () => {
    expect(adjustStockPrice(80, 10)).toBe(88);
    expect(adjustStockPrice(80, -10)).toBe(72);
    expect(adjustStockPrice(200, 3.3)).toBeCloseTo(206, 5);
    // 80 × 1.033 = 82.64，档位 0.5 → 涨 2.5 到 82.5（向零取整）
    expect(adjustStockPrice(80, 3.3)).toBeCloseTo(82.5, 5);
    expect(adjustStockPrice(80, -3.3)).toBeCloseTo(77.5, 5);
    expect(adjustStockPrice(10, 5)).toBeCloseTo(10.5, 5);
    expect(adjustStockPrice(1, -10)).toBe(1);
    expect(adjustStockPrice(9999, 10)).toBe(9999);
  });

  it('涨跌停五态：到 ±10% 极限价即涨停/跌停', () => {
    expect(stockTrend(100, 110)).toBe('LimitUp');
    expect(stockTrend(100, 109.5)).toBe('Up');
    expect(stockTrend(100, 100)).toBe('Flat');
    expect(stockTrend(100, 90.5)).toBe('Down');
    expect(stockTrend(100, 90)).toBe('LimitDown');
    // 档位不是整数的价格也按 adjustStockPrice 的极限价判
    expect(stockTrend(20, adjustStockPrice(20, 10))).toBe('LimitUp');
    expect(stockTrend(20, adjustStockPrice(20, -10))).toBe('LimitDown');
  });

  it('大盘扰动 M = (rand − 16384) / 4097', () => {
    expect(stockMarketDrift(() => 16384)).toBe(0);
    expect(stockMarketDrift(() => 32767)).toBe(Math.fround(16383 / 4097));
    expect(stockMarketDrift(() => 0)).toBe(Math.fround(-16384 / 4097));
  });

  it('个股更新：动量 += r×volatility + M，截断 ±10，价格单日 ≤ ±10%', () => {
    const up = stockNext(100, 0, def(), 0, () => 32767);
    expect(up.momentum).toBe(10);
    expect(up.price).toBe(110);
    expect(up.impulse).toBeCloseTo(16383 / 1171, 4);

    const down = stockNext(100, 0, def(), 0, () => 0);
    expect(down.momentum).toBe(-10);
    expect(down.price).toBe(90);

    // 动量跨日保留：r=0、M=0 时动量不变
    const hold = stockNext(100, 5, def(), 0, () => 16384);
    expect(hold.momentum).toBe(5);
    expect(hold.price).toBe(105);
  });

  it('估值回归：关联企业（3 / 0.85）与无企业（8 / 0.5）', () => {
    const linked = def({ base_price: 100, valuation: 1_000_000 }); // 锚 100
    const unlinked = def({ base_price: 100 }); // 锚 100，上下界 8 / 0.5

    // 关联企业：昨收 400 > 100×3，正动量 ×0.5、负动量 ×2
    const hot = stockNext(400, 4, linked, 0, () => 16384);
    expect(hot.momentum).toBe(2);
    const hotDown = stockNext(400, -4, linked, 0, () => 16384);
    expect(hotDown.momentum).toBe(-8);
    // 关联企业：昨收 80 < 100×0.85，正动量 ×2、负动量 ×0.5
    const cheap = stockNext(80, 2, linked, 0, () => 16384);
    expect(cheap.momentum).toBe(4);
    const cheapDown = stockNext(80, -4, linked, 0, () => 16384);
    expect(cheapDown.momentum).toBe(-2);

    // 无企业：昨收 900 > 100×8 → 正动量 ×0.5
    expect(stockNext(900, 4, unlinked, 0, () => 16384).momentum).toBe(2);
    // 无企业：昨收 49 < 100×0.5 → 正动量 ×2
    expect(stockNext(49, 2, unlinked, 0, () => 16384).momentum).toBe(4);
    // 中间区间不动
    expect(stockNext(300, 4, unlinked, 0, () => 16384).momentum).toBe(4);
  });

  it('每回合可买量：流通池的 10%–29.99%，≤1000 全放且不耗随机数', () => {
    let calls = 0;
    const noRand = (): number => {
      calls += 1;
      return 999;
    };
    expect(refreshTurnQuota(1000, noRand)).toBe(1000);
    expect(refreshTurnQuota(800, noRand)).toBe(800);
    expect(calls).toBe(0);
    expect(refreshTurnQuota(10_000, () => 0)).toBe(1000);
    expect(refreshTurnQuota(10_000, () => 1999)).toBe(2999);
    expect(refreshTurnQuota(15_000, () => 1000)).toBe(3000);
  });
});

describe('行情系统（03 §4）', () => {
  it('开局 12 支股票与行情状态就位，开局与回合开始按流通池刷新额度', () => {
    const g = makeGame();
    const w = g.world;
    const set = w.res(StockSet);
    expect(set.stocks.length).toBe(12);
    for (const s of set.stocks) {
      const st = state(w, s.id);
      expect(st.floatPool).toBe(s.outstanding_shares);
      const quota = st.turnQuota;
      expect(quota).toBeGreaterThanOrEqual(Math.trunc(s.outstanding_shares * 0.1));
      expect(quota).toBeLessThan(Math.trunc(s.outstanding_shares * 0.3) + 1);
    }
    // 回合开始重算：把额度清零后直接走 beginTurnSystem
    const s0 = set.stocks[0]!;
    state(w, s0.id).turnQuota = 0;
    beginTurnSystem(w, new SystemRuntime(w));
    const q = state(w, s0.id).turnQuota;
    expect(q).toBeGreaterThanOrEqual(Math.trunc(s0.outstanding_shares * 0.1));
    expect(q).toBeLessThan(Math.trunc(s0.outstanding_shares * 0.3) + 1);
  });

  it('买入只走存款，受本回合额度与流通池限制；卖出加回额度与流通池', () => {
    const g = makeGame();
    const w = g.world;
    const p0 = g.players[0]!;
    step(g);
    const ledger = w.res(Ledger);
    const st = state(w, 'stock_001');
    const bank = w.get(p0, BankBalance)!;
    const cash = ledger.balance(p0);
    const deposit = bank.deposit;

    st.turnQuota = 3;
    st.floatPool = 100;
    const filled = marketTrade(w, ledger, p0, 'stock_001', 'Buy', 10);
    expect(filled?.[0]).toBe(3);
    expect(w.get(p0, StockHoldings)!.get('stock_001')).toBe(3);
    expect(ledger.balance(p0), '买入不走现金').toBe(cash);
    expect(bank.deposit).toBe(deposit - 3 * quote(w, 'stock_001'));
    expect(st.turnQuota).toBe(0);
    expect(st.floatPool).toBe(97);

    // 本回合额度用完：再买被拒
    expect(marketTrade(w, ledger, p0, 'stock_001', 'Buy', 1)).toBeUndefined();

    // 卖出 2 股：存款回来、额度与流通池加回
    const depositBefore = bank.deposit;
    const sold = marketTrade(w, ledger, p0, 'stock_001', 'Sell', 2);
    expect(sold?.[0]).toBe(2);
    expect(w.get(p0, StockHoldings)!.get('stock_001')).toBe(1);
    expect(bank.deposit).toBe(depositBefore + 2 * quote(w, 'stock_001'));
    expect(st.turnQuota).toBe(2);
    expect(st.floatPool).toBe(99);
  });

  it('停牌：买卖不受理、价格不变动量清零、计数每天递减', () => {
    const g = makeGame();
    const w = g.world;
    const p0 = g.players[0]!;
    step(g);
    const st = state(w, 'stock_001');
    const before = quote(w, 'stock_001');
    const history = w.get(stockEntity(w, 'stock_001'), PriceHistory)!;
    const histBefore = history.prices.length;
    st.momentum = 5;

    expect(suspendStock(w, 'stock_001', 2)).toBe(true);
    const ledger = w.res(Ledger);
    expect(marketTrade(w, ledger, p0, 'stock_001', 'Buy', 1)).toBeUndefined();
    expect(marketTrade(w, ledger, p0, 'stock_001', 'Sell', 1)).toBeUndefined();

    // 第 1 天：计数 2→1，仍停牌：价格不变、动量清零（K 线照记一根平价）
    dayEnd(g);
    expect(st.suspendDays).toBe(1);
    expect(st.momentum).toBe(0);
    expect(quote(w, 'stock_001')).toBe(before);
    expect(history.prices.length).toBe(histBefore + 1);

    // 第 2 天（2048-01-04 周六照常开盘）：计数 1→0，恢复交易并按新算法推价
    dayEnd(g);
    expect(st.suspendDays).toBe(0);
    expect(history.prices.length).toBe(histBefore + 2);
    expect(st.prevClose).toBe(before);
    expect(marketTrade(w, ledger, p0, 'stock_001', 'Buy', 1)).toBeDefined();
  });

  it('强制涨跌停立即生效：覆盖今日价并写进历史；每日按昨收继续复利，计数到点释放', () => {
    const g = makeGame();
    const w = g.world;
    step(g);
    const st = state(w, 'stock_001');
    // 初始昨收/现价 80
    expect(forceStockLimit(w, 'stock_001', 'Up', 2)).toBe(true);
    expect(st.momentum).toBe(10);
    expect(quote(w, 'stock_001')).toBe(88);
    expect(stockTrend(st.prevClose, quote(w, 'stock_001'))).toBe('LimitUp');
    const history = w.get(stockEntity(w, 'stock_001'), PriceHistory)!;
    expect(history.prices.at(-1)).toBe(88);
    // 涨停买不了、可以卖
    const p0 = g.players[0]!;
    const ledger = w.res(Ledger);
    expect(marketTrade(w, ledger, p0, 'stock_001', 'Buy', 1)).toBeUndefined();
    w.get(p0, StockHoldings)!.set('stock_001', 2);
    expect(marketTrade(w, ledger, p0, 'stock_001', 'Sell', 1)).toBeDefined();

    // 第 1 天：计数 2→1 仍强制涨停，按昨收 88 再涨 10% → 96.5（档位 0.5）
    dayEnd(g);
    expect(st.forcedUpDays).toBe(1);
    expect(st.prevClose).toBe(88);
    expect(quote(w, 'stock_001')).toBeCloseTo(96.5, 5);
    expect(st.momentum).toBe(10);
    expect(history.prices.length).toBe(2);

    // 第 2 天：计数 1→0，恢复随机更新
    dayEnd(g);
    expect(st.forcedUpDays).toBe(0);
    expect(st.momentum).toBeLessThanOrEqual(10);
    expect(history.prices.length).toBe(3);
  });

  it('强制跌停卖不出去、可以买', () => {
    const g = makeGame();
    const w = g.world;
    const p0 = g.players[0]!;
    step(g);
    const ledger = w.res(Ledger);
    w.get(p0, StockHoldings)!.set('stock_001', 2);
    expect(forceStockLimit(w, 'stock_001', 'Down', 1)).toBe(true);
    const st = state(w, 'stock_001');
    expect(quote(w, 'stock_001')).toBe(72);
    expect(stockTrend(st.prevClose, quote(w, 'stock_001'))).toBe('LimitDown');
    expect(marketTrade(w, ledger, p0, 'stock_001', 'Sell', 1)).toBeUndefined();
    expect(marketTrade(w, ledger, p0, 'stock_001', 'Buy', 1)).toBeDefined();
  });

  it('休市（周日）不推行情；节假日同样；周六照常开盘', () => {
    const g = makeGame();
    const w = g.world;
    const st = state(w, 'stock_001');
    const history = w.get(stockEntity(w, 'stock_001'), PriceHistory)!;
    expect(history.prices.length).toBe(0);
    expect(w.res(MarketClock).tick).toBe(0);

    // tick 1 = 1 月 3 日周五开盘
    dayEnd(g);
    expect(history.prices.length).toBe(1);
    // tick 2 = 1 月 4 日周六：原版照常开盘
    dayEnd(g);
    expect(history.prices.length).toBe(2);
    const satPrice = quote(w, 'stock_001');
    // tick 3 = 1 月 5 日周日：休市，价格与历史不变
    dayEnd(g);
    expect(history.prices.length).toBe(2);
    expect(quote(w, 'stock_001')).toBe(satPrice);
    // tick 4 = 1 月 6 日周一：开盘
    dayEnd(g);
    expect(history.prices.length).toBe(3);
    expect(st.prevClose).toBe(satPrice);
  });

  it('物价指数不参与股价：同种子同行情', () => {
    const a = makeGame(new GameDate(2048, 1, 2), 11n);
    const b = makeGame(new GameDate(2048, 1, 2), 11n);
    b.world.res(GameSession).priceIndex = 5;
    for (let i = 0; i < 5; i++) {
      dayEnd(a);
      dayEnd(b);
    }
    for (const s of loadStocks().stocks) {
      expect(quote(a.world, s.id)).toBe(quote(b.world, s.id));
      expect(state(a.world, s.id).momentum).toBe(state(b.world, s.id).momentum);
    }
  });
});

function stockEntity(w: World, stock: string): Entity {
  for (const [e, id] of w.q1(StockId)) if (id.value === stock) return e;
  throw new Error(`missing stock ${stock}`);
}
