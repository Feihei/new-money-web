/** 真实公历与节假日（calendar.rs）：tick 记天数，epoch 是开局那天。 */

/** 开局年份固定 2048；起始月由历法子流在 1..=12 抽。2048 是闰年，闰日真的在局内。 */
export const EPOCH_YEAR = 2048;

/** 一个公历日期。用独立类而不是 `Date`：后者带时区，规则层要的是纯粹的「年月日」。 */
export class GameDate {
  constructor(
    readonly year: number,
    readonly month: number,
    readonly day: number,
  ) {}

  /** 距 1970-01-01 的天数（Howard Hinnant civil-from-days 的正向式）。 */
  toDays(): number {
    const y = this.month <= 2 ? this.year - 1 : this.year;
    const era = Math.floor((y >= 0 ? y : y - 399) / 400);
    const yoe = y - era * 400;
    const mp = (this.month + 9) % 12;
    const doy = Math.floor((153 * mp + 2) / 5) + this.day - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146_097 + doe - 719_468;
  }

  static fromDays(days: number): GameDate {
    const z = days + 719_468;
    const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
    const doe = z - era * 146_097;
    const yoe = Math.floor(
      (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
    );
    const y = yoe + era * 400;
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const month = mp < 10 ? mp + 3 : mp - 9;
    return new GameDate(y + (month <= 2 ? 1 : 0), month, day);
  }

  addDays(days: number): GameDate {
    return GameDate.fromDays(this.toDays() + days);
  }

  /** 1 = 周一 … 7 = 周日。 */
  weekday(): number {
    return ((((this.toDays() + 3) % 7) + 7) % 7) + 1;
  }

  isWeekend(): boolean {
    return this.weekday() >= 6;
  }

  monthEnd(): GameDate {
    return new GameDate(this.year, this.month, daysInMonth(this.year, this.month));
  }

  equals(other: GameDate): boolean {
    return this.year === other.year && this.month === other.month && this.day === other.day;
  }

  toString(): string {
    return `${String(this.year).padStart(4, '0')}-${String(this.month).padStart(2, '0')}-${String(this.day).padStart(2, '0')}`;
  }
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

/** tick 0 是开局那天；一天 = 一轮（所有人都走过一次，`DayEnd` 里 tick += 1）。 */
export function dateOf(tick: number, epoch: GameDate): GameDate {
  return epoch.addDays(tick);
}

/** 月末吗 —— 储金与贷款结息的那一天。 */
export function isMonthEnd(date: GameDate): boolean {
  return date.day === daysInMonth(date.year, date.month);
}

/** 今天发不发股息；`dividendDay` 超出当月天数时收拢到月末。 */
export function isDividendDay(date: GameDate, dividendDay: number): boolean {
  const wanted = Math.min(Math.max(dividendDay, 1), daysInMonth(date.year, date.month));
  return date.day === wanted;
}

/** 表里的一行农历四节（公历日期，`[月, 日]`）。 */
export interface LunarYearRow {
  year: number;
  spring_festival: [number, number];
  qingming: [number, number];
  dragon_boat: [number, number];
  mid_autumn: [number, number];
}

/** 节假日表：固定公历四条由日期算出，农历四节查表；表外年份显式降级。 */
export class HolidaySet {
  constructor(readonly years: readonly LunarYearRow[] = []) {}

  static fromJson(raw: unknown): HolidaySet {
    const doc = raw as { years?: LunarYearRow[] };
    return new HolidaySet(doc.years ?? []);
  }

  validate(): string[] {
    const errs: string[] = [];
    let last = Number.MIN_SAFE_INTEGER;
    for (const y of this.years) {
      if (y.year <= last) errs.push(`年份必须严格递增且不重复：${y.year}`);
      last = y.year;
      const rows: [string, [number, number]][] = [
        ['春节', y.spring_festival],
        ['清明', y.qingming],
        ['端午', y.dragon_boat],
        ['中秋', y.mid_autumn],
      ];
      for (const [what, md] of rows) {
        if (md[0] < 1 || md[0] > 12 || md[1] === 0 || md[1] > daysInMonth(y.year, md[0])) {
          errs.push(`${y.year} 年${what}日期非法：${JSON.stringify(md)}`);
        }
      }
    }
    return errs;
  }

  coverage(): [number, number] | undefined {
    const first = this.years[0];
    const last = this.years[this.years.length - 1];
    return first && last ? [first.year, last.year] : undefined;
  }

  lunar(year: number): LunarYearRow | undefined {
    return this.years.find((y) => y.year === year);
  }

  private at(row: LunarYearRow, md: [number, number]): GameDate {
    return new GameDate(row.year, md[0], md[1]);
  }

  springFestival(year: number): GameDate | undefined {
    const row = this.lunar(year);
    return row ? this.at(row, row.spring_festival) : undefined;
  }

  /** 今天是哪个节日；固定公历四条不查表，农历四节查表。 */
  holidayName(date: GameDate): string | undefined {
    const fixed = fixedHoliday(date);
    if (fixed !== undefined) return fixed;
    const row = this.lunar(date.year);
    if (!row) return undefined;
    const spring = this.at(row, row.spring_festival);
    if (
      date.equals(spring) ||
      date.equals(spring.addDays(1)) ||
      date.equals(spring.addDays(2))
    ) {
      return '春节';
    }
    if (date.equals(this.at(row, row.qingming))) return '清明';
    if (date.equals(this.at(row, row.dragon_boat))) return '端午';
    if (date.equals(this.at(row, row.mid_autumn))) return '中秋';
    return undefined;
  }

  /** 股市今天开不开（原版 03 §4.2）：星期日 ∪ 节假日（星期六照常开盘）。银行不看这一条（全年无休）。 */
  isMarketClosed(date: GameDate): boolean {
    return date.weekday() === 7 || this.holidayName(date) !== undefined;
  }
}

function fixedHoliday(date: GameDate): string | undefined {
  if (date.month === 1 && date.day === 1) return '元旦';
  if (date.month === 5 && date.day >= 1 && date.day <= 3) return '劳动节';
  if (date.month === 10 && date.day >= 1 && date.day <= 3) return '国庆节';
  if (date.month === 12 && date.day === 25) return '圣诞';
  return undefined;
}
