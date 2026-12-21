/** 对局元信息（`turn::GameSession` 的切片）：回合计数、种子、开局日期、物价指数。 */
import { EPOCH_YEAR, GameDate } from './calendar';

/** 会被「停摆」新闻点名的两家机构。 */
export type Institution = 'StockMarket' | 'Bank';

/** 数据里的机构写法 → 规则层两档。卡面与新闻共用这一句。 */
export function institutionOf(raw: unknown): Institution {
  switch (raw) {
    case 'stock_market':
      return 'StockMarket';
    case 'bank':
      return 'Bank';
    default:
      throw new Error(`机构名不认识：${String(raw)}`);
  }
}

/**
 * 停摆表（P11c②）：两格固定槽位，不写成 `Vec`。
 *
 * 这一族只有两家机构，写成表就要为「同一家出现两次」定一条优先级，而那条规则今天
 * 没有答案。叠加上去的口径与拘留、停留同一条：**更久的那一张赢**（不是覆盖）。
 * 挂在 `GameSession` 上而不是单开资源：它要进存档（P15），而「开局归零」由新的一局
 * 顺带解决 —— 跨局残留少一个入口。
 */
export class Suspensions {
  private readonly days: Record<Institution, number> = { StockMarket: 0, Bank: 0 };

  daysLeft(what: Institution): number {
    return this.days[what];
  }

  /** 更久的那张赢；返回落定后的天数（顶栏念世界上的数，不念条目上的数）。 */
  suspend(what: Institution, days: number): number {
    this.days[what] = Math.max(this.days[what], days);
    return this.days[what];
  }

  /** 读档用：直接钉到快照上的天数（不经过「更久的那张赢」）。 */
  set(what: Institution, days: number): void {
    this.days[what] = Math.max(0, days);
  }

  /** 每天（一轮结束的 `DayEnd`）减一天，减到 0 为止。 */
  age(): void {
    for (const what of Object.keys(this.days) as Institution[]) {
      this.days[what] = Math.max(0, this.days[what] - 1);
    }
  }
}

export class GameSession {
  turnCount = 0;
  priceIndex = 1;
  /** 上一场播过的新闻下标；`null` = 还没播过（同场不连重读它）。 */
  lastNews: number | null = null;
  /** 哪一年的圣诞礼物已经发过；读档回到同一天不能重发。 */
  lastGiftYear: number | null = null;
  /** 哪一年的春节红包已经发过（同一条防重）。 */
  lastEnvelopeYear: number | null = null;
  /**
   * 银行储备（P10d②）：库里只有储户放进去的真金。存款进、取款出，允许透支为负；
   * 差额由银行保险的董事长兜底，融资三件套挪的也是这一笔。
   */
  bankVault = 0;
  readonly suspensions = new Suspensions();

  constructor(
    readonly seed: bigint,
    readonly epoch: GameDate = new GameDate(EPOCH_YEAR, 1, 1),
  ) {}
}
