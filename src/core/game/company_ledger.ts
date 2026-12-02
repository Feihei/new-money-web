/** 公司当月损益账（company.rs 的账本一半）：分红按它摊，门面收费往它里记。 */
import type { World } from '../ecs/world';
import { dateOf, GameDate } from './calendar';
import { GameSession } from './session';
import { MarketClock } from './stock';

/** 一笔公司账。`amount` 带符号：服务费与保费是正数，保险赔付写负数。 */
export interface LedgerEntry {
  date: GameDate;
  amount: number;
  why: string;
}

/** 某家公司**当月**的账；上个分红日结清后条目清空，页还在。 */
export class MonthLedger {
  year = 0;
  month = 0;
  entries: LedgerEntry[] = [];

  /** 当月净额：正 = 盈利（分红进股东钱包），负 = 亏损（按比例扣股东现金）。 */
  net(): number {
    return this.entries.reduce((a, e) => a + e.amount, 0);
  }
}

/** 全体公司的当月账，按股票 id 一家一页 —— 门面可以换棋盘，账跟着股票走。 */
export class CompanyLedgers {
  private readonly pages = new Map<string, MonthLedger>();

  /** 入账唯一入口：没有就开一页，跨月就翻新页。 */
  currentMut(stock: string, date: GameDate): MonthLedger {
    let page = this.pages.get(stock);
    if (!page) {
      page = new MonthLedger();
      this.pages.set(stock, page);
    }
    if (page.year !== date.year || page.month !== date.month) {
      page.year = date.year;
      page.month = date.month;
      page.entries = [];
    }
    return page;
  }

  /** `undefined` = 这家公司从没收过一分钱 —— 分红走市场兜底。 */
  find(stock: string): MonthLedger | undefined {
    return this.pages.get(stock);
  }

  /** 结账：返回当月净额并清空条目（一期一结）。 */
  closeMonth(stock: string): { year: number; month: number; net: number } | undefined {
    const page = this.pages.get(stock);
    if (!page) return undefined;
    const net = page.net();
    const { year, month } = page;
    page.entries = [];
    return { year, month, net };
  }

  /** 快照用：按股票 id 排序的全部账页（`Map` 的插入序不是真相）。 */
  entries(): [string, MonthLedger][] {
    return [...this.pages.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }

  /** 读档用：整本换掉；日期从快照的普通对象重建。 */
  restore(
    pages: readonly {
      stock: string;
      year: number;
      month: number;
      entries: readonly { date: { year: number; month: number; day: number }; amount: number; why: string }[];
    }[],
  ): void {
    this.pages.clear();
    for (const raw of pages) {
      const page = new MonthLedger();
      page.year = raw.year;
      page.month = raw.month;
      page.entries = raw.entries.map((e) => ({
        date: new GameDate(e.date.year, e.date.month, e.date.day),
        amount: e.amount,
        why: e.why,
      }));
      this.pages.set(raw.stock, page);
    }
  }
}

/** 记一笔公司账；0 元的账不记 —— 免单不是收入，记它只会让分红日多算一笔空账。 */
export function recordCompanyEntry(w: World, stock: string, amount: number, why: string): void {
  if (amount === 0) return;
  const date = dateOf(w.res(MarketClock).tick, w.res(GameSession).epoch);
  w.res(CompanyLedgers).currentMut(stock, date).entries.push({ date, amount, why });
}
