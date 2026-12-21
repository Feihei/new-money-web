/** 股票市场（market.rs）：行情 tick、分红、买卖受理。 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { dateOf, HolidaySet, isDividendDay } from './calendar';
import { CompanyLedgers, payCompanyDividends } from './company';
import { buyPlan, dividendPerShare, recordPrice, sellPlan, stockTick } from './economy';
import { Landing } from './landing';
import { Msg, type TradeSide } from './msgs';
import { TurnOrder } from './order';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';
import { StockId, StockPrice, PriceHistory, MarketClock, StockSet } from './stock';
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

/** 踩到证券格：只报到，行情已经在每天（一轮）结束推进。 */
export const settleMarketLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Market') return;
  w.send(Msg.StockVisited, { player: landing.player });
};

function advancePrices(w: World, rules: GameRules, set: StockSet): void {
  const rng = w.res(Rng);
  for (const [, id, price, history] of w.q3(StockId, StockPrice, PriceHistory)) {
    const def = set.find(id.value);
    if (!def) continue;
    const [old, next] = stockTick(price.value, def, rng, rules);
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
  const owned = ledger.holdingsOf(player).find(([id]) => id === stock)?.[1] ?? 0;
  const deposit = ledger.bankOf(player).deposit;
  const plan = side === 'Buy' ? buyPlan(price, deposit, shares) : sellPlan(price, owned, shares);
  if (!plan) return undefined;
  const [filled, amount] = plan;
  if (side === 'Buy') {
    if (!ledger.tryDebitDeposit(player, amount)) return undefined;
    ledger.setHoldings(player, stock, owned + filled);
  } else {
    ledger.creditDeposit(player, amount);
    ledger.setHoldings(player, stock, owned - filled);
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
