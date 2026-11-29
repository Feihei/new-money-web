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
  volatility: number;
  price_floor: number;
  price_ceiling: number;
  outstanding_shares: number;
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
      if (!(s.volatility > 0 && s.volatility <= 1)) {
        errs.push(`股票 ${s.id} 的 volatility=${s.volatility} 应落在 (0,1]`);
      }
      if (s.outstanding_shares === 0) errs.push(`股票 ${s.id} 的流通股数为 0`);
    }
    return errs;
  }
}

/** 行情钟：全市场统一的 tick 计数；一个 tick 就是一天。 */
export class MarketClock {
  constructor(public tick: number = 0) {}
}
