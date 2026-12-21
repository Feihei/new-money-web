/** 股票市场（market.rs）：行情 tick、分红、买卖受理。 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { dateOf, HolidaySet, isDividendDay } from './calendar';
import { CompanyLedgers, payCompanyDividends } from './company';
import {
  adjustStockPrice,
  buyPlan,
  dividendPerShare,
  recordPrice,
  refreshTurnQuota,
  sellPlan,
  stockMarketDrift,
  stockNext,
  stockTrend,
  type StockForce,
} from './economy';
import { Landing } from './landing';
import { Msg, type TradeSide } from './msgs';
import { TurnOrder } from './order';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';
import { StockId, StockPrice, PriceHistory, MarketClock, StockSet, StockState } from './stock';
import { Rng } from '../rng';

/** 今天受理下单吗：日历休市与新闻停牌合成一句（切片只有日历那一条来源）。 */
export type Halt = { kind: 'Open' } | { kind: 'Calendar' } | { kind: 'News'; days: number };

export function marketHalt(closedByCalendar: boolean, suspendedFor = 0): Halt {
  if (closedByCalendar) return { kind: 'Calendar' };
  if (suspendedFor > 0) return { kind: 'News', days: suspendedFor };
  return { kind: 'Open' };
}

export function haltIsOpen(halt: Halt): boolean {
  return halt.kind === 'Open';
}

/** 灰按钮与浮层那句「为什么不能下单」。 */
export function haltWhy(halt: Halt): string | undefined {
  switch (halt.kind) {
    case 'Open':
      return undefined;
    case 'Calendar':
      return '股市休市，下单不受理';
    case 'News':
      return `股市停牌（剩 ${halt.days} 天），下单不受理`;
    default: {
      const never: never = halt;
      throw new Error(`unknown halt ${String(never)}`);
    }
  }
}

/** 下单处与 UI 读的是同一句：日历休市与新闻停牌合成一档。 */
export function marketHaltNow(holidays: HolidaySet, session: GameSession, tick: number): Halt {
  const closed = holidays.isMarketClosed(dateOf(tick, session.epoch));
  return marketHalt(closed, session.suspensions.stockDaysLeft());
}

/** 每天（一轮结束的 `DayEnd`）股市停牌计龄（银行停贷按玩家自己的回合递减）。 */
export const ageSuspensionsSystem: SysFn = (w) => {
  w.res(GameSession).suspensions.age();
};

export function priceOf(w: World, stock: string): number | undefined {
  for (const [, sid, price] of w.q2(StockId, StockPrice)) {
    if (sid.value === stock) return price.value;
  }
  return undefined;
}

export function stockEntityOf(w: World, stock: string): Entity | undefined {
  for (const [e, sid] of w.q1(StockId)) {
    if (sid.value === stock) return e;
  }
  return undefined;
}

export function stockStateOf(w: World, stock: string): StockState | undefined {
  const e = stockEntityOf(w, stock);
  return e === undefined ? undefined : w.get(e, StockState);
}

/** 给某只股设定强制涨停/跌停天数并**立即**生效（原版 03 §4.6，红卡/黑卡/新闻用）。 */
export function forceStockLimit(w: World, stock: string, side: StockForce, days: number): boolean {
  const e = stockEntityOf(w, stock);
  if (e === undefined || days <= 0) return false;
  const price = w.get(e, StockPrice);
  const state = w.get(e, StockState);
  if (!price || !state) return false;
  if (side === 'Up') state.forcedUpDays = days;
  else state.forcedDownDays = days;
  // 立即生效：不检查休市与停牌、不消耗随机数；覆盖历史缓冲的“今天那一格”
  state.momentum = side === 'Up' ? 10 : -10;
  const old = price.value;
  const next = adjustStockPrice(state.prevClose, state.momentum);
  price.value = next;
  const history = w.get(e, PriceHistory);
  if (history) {
    if (history.prices.length > 0) history.prices[history.prices.length - 1] = next;
    else history.prices.push(next);
  }
  if (old !== next) w.send(Msg.StockPriceChanged, { stock, old, new: next });
  return true;
}

/** 让某只股停牌 `days` 天（新闻用；停牌期间价格不变、动量清零、买卖都不受理）。 */
export function suspendStock(w: World, stock: string, days: number): boolean {
  const state = stockStateOf(w, stock);
  if (!state || days <= 0) return false;
  state.suspendDays = days;
  return true;
}

/** 每个玩家回合开始（以及开局）按流通池重算每支股的本回合可买量（03 §4.7）。 */
export function refreshStockQuotas(w: World): void {
  const rng = w.tryRes(Rng);
  if (!rng) return;
  for (const [e] of w.q1(StockId)) {
    const state = w.get(e, StockState);
    if (!state) continue;
    state.turnQuota = refreshTurnQuota(state.floatPool, () => rng.stockRand());
  }
}

/** 踩到证券格：只报到，行情已经在每天（一轮）结束推进。 */
export const settleMarketLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Market') return;
  w.send(Msg.StockVisited, { player: landing.player });
};

/** 每日换日先走停牌/强制涨跌停计数（原版 03 §4.1 第 4 步，休市日照常递减）。 */
function tickStockCounters(w: World): void {
  for (const [, state] of w.q1(StockState)) {
    if (state.suspendDays > 0) state.suspendDays -= 1;
    if (state.forcedUpDays > 0) state.forcedUpDays -= 1;
    if (state.forcedDownDays > 0) state.forcedDownDays -= 1;
  }
}

function advancePrices(w: World, rules: GameRules, set: StockSet): void {
  const rng = w.res(Rng);
  const rand = (): number => rng.stockRand();
  const drift = stockMarketDrift(rand);
  for (const [e, id, price, history] of w.q3(StockId, StockPrice, PriceHistory)) {
    const def = set.find(id.value);
    if (!def) continue;
    let state = w.get(e, StockState);
    if (!state) {
      state = new StockState(price.value, 0, 0, 0, 0, 0, def.outstanding_shares, 0);
      w.set(e, state);
    }
    const old = price.value;
    state.prevClose = old;
    let next: number;
    if (state.suspendDays > 0) {
      // 停牌：动量清零、价格不变、不消耗随机数
      state.momentum = 0;
      next = adjustStockPrice(old, 0);
    } else if (state.forcedUpDays > 0 || state.forcedDownDays > 0) {
      // 强制涨跌停：高位（涨停）优先；不消耗随机数
      state.momentum = state.forcedUpDays > 0 ? 10 : -10;
      next = adjustStockPrice(old, state.momentum);
    } else {
      const step = stockNext(old, state.momentum, def, drift, rand);
      state.momentum = step.momentum;
      state.lastImpulse = step.impulse;
      next = step.price;
    }
    price.value = next;
    recordPrice(history.prices, next, rules.maxPriceHistory);
    w.send(Msg.StockPriceChanged, { stock: id.value, old, new: next });
  }
}

/** 每月 15 号分红：有公司账的股票分当月真账（company.ts），其余回落到 `floor(股价 × rate) × 股数`。 */
function payDividends(w: World, ledger: Ledger, session: GameSession, rules: GameRules): void {
  const today = dateOf(w.res(MarketClock).tick, session.epoch);
  if (!isDividendDay(today, rules.dividendDay)) return;
  // 先发公司真账这一半（会扣钱、会破产），兜底那一半随后重新收一遍持股人
  payCompanyDividends(w);
  const ledgers = w.res(CompanyLedgers);
  const prices = new Map<string, number>();
  for (const [, id, price] of w.q2(StockId, StockPrice)) prices.set(id.value, price.value);
  for (const [player] of ledger.solvent()) {
    let total = 0;
    for (const [id, shares] of ledger.holdingsOf(player)) {
      if (ledgers.find(id) !== undefined) continue;
      const price = prices.get(id);
      if (price === undefined) continue;
      total += dividendPerShare(price, rules) * shares;
    }
    ledger.credit(player, total);
  }
}

/** 每轮结束 = 一天过去（`DayEnd` 链）：休市那天 tick 照走、行情不推，分红照发。 */
export const marketTickOnDayEndSystem: SysFn = (w) => {
  const clock = w.res(MarketClock);
  clock.tick += 1;
  const rules = w.res(GameRules);
  const session = w.res(GameSession);
  const holidays = w.res(HolidaySet);
  tickStockCounters(w);
  const halt = marketHaltNow(holidays, session, clock.tick);
  if (haltIsOpen(halt)) advancePrices(w, rules, w.res(StockSet));
  payDividends(w, w.res(Ledger), session, rules);
};

/** 成交：改持仓 + 走存款账户 + 发 `StockTraded`。返回 `[实成交股数, 成交价]`。 */
export function marketTrade(
  w: World,
  ledger: Ledger,
  player: Entity,
  stock: string,
  side: TradeSide,
  shares: number,
): [number, number] | undefined {
  const price = priceOf(w, stock);
  if (price === undefined) return undefined;
  const state = stockStateOf(w, stock);
  let want = shares;
  if (state) {
    // 停牌：买卖都不受理
    if (state.suspendDays !== 0) return undefined;
    const trend = stockTrend(state.prevClose, price);
    if (side === 'Buy' && trend === 'LimitUp') return undefined;
    if (side === 'Sell' && trend === 'LimitDown') return undefined;
    // 每回合可买量（原版 03 §4.7）：买入不能超过本回合额度
    if (side === 'Buy') want = Math.min(want, state.turnQuota);
  }
  const owned = ledger.holdingsOf(player).find(([id]) => id === stock)?.[1] ?? 0;
  const deposit = ledger.bankOf(player).deposit;
  const plan = side === 'Buy' ? buyPlan(price, deposit, want) : sellPlan(price, owned, want);
  if (!plan) return undefined;
  const [filled, amount] = plan;
  if (side === 'Buy') {
    if (!ledger.tryDebitDeposit(player, amount)) return undefined;
    ledger.setHoldings(player, stock, owned + filled);
    if (state) {
      state.turnQuota = Math.max(0, state.turnQuota - filled);
      state.floatPool = Math.max(0, state.floatPool - filled);
    }
  } else {
    ledger.creditDeposit(player, amount);
    ledger.setHoldings(player, stock, owned - filled);
    if (state) {
      state.turnQuota += filled;
      state.floatPool += filled;
    }
  }
  w.send(Msg.StockTraded, { player, stock, shares: filled, price, side });
  return [filled, price];
}

/** 受理买卖请求：只在 `WaitRoll`（外部状态门）且开盘时，只认当前回合玩家。 */
export const tradeRequestSystem: SysFn = (w, rt) => {
  const requests = rt.read(Msg.StockTradeRequested);
  if (requests.length === 0) return;
  const session = w.res(GameSession);
  const halt = marketHaltNow(w.res(HolidaySet), session, w.res(MarketClock).tick);
  if (!haltIsOpen(halt)) return;
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  const ledger = w.res(Ledger);
  for (const r of requests) {
    if (r.player !== current) continue;
    marketTrade(w, ledger, current, r.stock, r.side, r.shares);
  }
};
