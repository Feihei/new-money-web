/** 股票（stock.rs）：每只股一个实体，静态配置在 `StockSet` 里查。 */

export class StockId {
  constructor(readonly value: string) {}
}

export class StockPrice {
  constructor(public value: number) {}
}

/** 收盘价历史（最多 `GameRules.maxPriceHistory` 条）。 */
export class PriceHistory {
  constructor(public prices: number[] = []) {}
}

export interface StockDef {
  id: string;
  name: string;
  base_price: number;
  /** 波动系数（原版口径 0.4–2.0）；个股扰动 `r × volatility` 的乘数。 */
  volatility: number;
  price_floor: number;
  price_ceiling: number;
  /** 初始流通池（开局可在股市买到的总股数；卖出会加回这个池子）。 */
  outstanding_shares: number;
  /** 关联企业估值（原版 +0x24）：有则估值回归锚 = `valuation / 10000`（上界 3、下界 0.85）。 */
  valuation?: number;
}

/** 涨跌五态（原版 03 §4.5）。 */
export type StockTrend = 'LimitUp' | 'Up' | 'Flat' | 'Down' | 'LimitDown';

/**
 * 单只股票的行情状态（原版 `stocks_on_map` 的动态字段）：
 * 昨收/动量跨日保留；停牌、强制涨跌停按天递减；流通池与每回合可买量决定交易上限。
 */
export class StockState {
  constructor(
    /** 昨收：每日更新前 = 当前价；开盘/强制涨跌停与五态判定都读它。 */
    public prevClose: number,
    /** 持久动量（−10..10），停牌清零、强制涨跌停钉在 ±10。 */
    public momentum = 0,
    /** 当日个股随机扰动（只记录）。 */
    public lastImpulse = 0,
    /** 停牌剩余天数（非 0 = 停牌，价格不变、动量清零）。 */
    public suspendDays = 0,
    /** 强制涨停剩余天数（原版 forced 高 4 位）。 */
    public forcedUpDays = 0,
    /** 强制跌停剩余天数（原版 forced 低 4 位）。 */
    public forcedDownDays = 0,
    /** 市场流通池（开局 = `outstanding_shares`；市场买入减、卖出加）。 */
    public floatPool = 0,
    /** 本回合可买量（每个玩家回合开始按流通池的 10%–29.99% 重算）。 */
    public turnQuota = 0,
  ) {}
}

export class StockSet {
  constructor(readonly stocks: readonly StockDef[]) {}

  static fromJson(raw: unknown): StockSet {
    return new StockSet(raw as StockDef[]);
  }

  find(id: string): StockDef | undefined {
    return this.stocks.find((s) => s.id === id);
  }

  validate(): string[] {
    const errs: string[] = [];
    if (this.stocks.length === 0) return ['股票列表为空'];
    const seen = new Set<string>();
    for (const s of this.stocks) {
      if (s.id.length === 0) errs.push('有股票 id 为空');
      else if (seen.has(s.id)) errs.push(`股票 id 重复: ${s.id}`);
      seen.add(s.id);
      if (s.name.length === 0) errs.push(`股票 ${s.id} 缺 name`);
      if (!(s.price_floor > 0 && s.price_floor < s.price_ceiling)) {
        errs.push(`股票 ${s.id} 的价格区间非法: [${s.price_floor}, ${s.price_ceiling}]`);
      }
      if (!(s.base_price > 0 && s.base_price >= s.price_floor && s.base_price <= s.price_ceiling)) {
        errs.push(`股票 ${s.id} 的 base_price=${s.base_price} 不在区间内`);
      }
      if (!(s.volatility > 0 && s.volatility <= 5)) {
        errs.push(`股票 ${s.id} 的 volatility=${s.volatility} 应落在 (0,5]`);
      }
      if (!(s.outstanding_shares > 0)) errs.push(`股票 ${s.id} 的流通股数必须为正`);
      if (s.valuation !== undefined && !(s.valuation > 0)) {
        errs.push(`股票 ${s.id} 的 valuation=${s.valuation} 必须为正`);
      }
    }
    return errs;
  }
}

/** 行情钟：全市场统一的 tick 计数；一个 tick 就是一天。 */
export class MarketClock {
  constructor(public tick: number = 0) {}
}
