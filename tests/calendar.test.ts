/** 真实公历与节假日表（calendar.rs 的 TS 侧）：换算、闰年、股息日与休市判据。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  dateOf,
  daysInMonth,
  EPOCH_YEAR,
  GameDate,
  HolidaySet,
  isDividendDay,
  isLeapYear,
  isMonthEnd,
  type LunarYearRow,
} from '../src/core/game/calendar';

const loadHolidays = (): HolidaySet =>
  HolidaySet.fromJson(
    JSON.parse(
      readFileSync(new URL('../public/assets/data/calendar/holidays.json', import.meta.url), 'utf8'),
    ),
  );

const d = (year: number, month: number, day: number): GameDate => new GameDate(year, month, day);

const row = (
  year: number,
  spring: [number, number],
  qingming: [number, number],
  dragon: [number, number],
  mid: [number, number],
): LunarYearRow => ({
  year,
  spring_festival: spring,
  qingming,
  dragon_boat: dragon,
  mid_autumn: mid,
});

describe('公历换算', () => {
  it('与 1970 纪元对齐，往返无损', () => {
    expect(d(1970, 1, 1).toDays()).toBe(0);
    expect(GameDate.fromDays(0).toString()).toBe('1970-01-01');

    for (let year = 1900; year <= 2100; year += 7) {
      for (const month of [1, 2, 3, 6, 12]) {
        for (const day of [1, daysInMonth(year, month)]) {
          const date = d(year, month, day);
          expect(GameDate.fromDays(date.toDays()).toString()).toBe(date.toString());
        }
      }
    }
  });

  it('跨年与闰日都在局内走得到', () => {
    expect(d(2048, 12, 31).addDays(1).toString()).toBe('2049-01-01');
    expect(d(2048, 2, 28).addDays(1).toString()).toBe('2048-02-29');
    expect(d(2049, 2, 28).addDays(1).toString()).toBe('2049-03-01');
    expect(d(2048, 2, 29).toDays() + 1).toBe(d(2048, 3, 1).toDays());
  });

  it('闰年规则含世纪年', () => {
    expect(isLeapYear(2048)).toBe(true);
    expect(isLeapYear(2049)).toBe(false);
    expect(isLeapYear(2000)).toBe(true);
    expect(isLeapYear(2100)).toBe(false);
    expect(daysInMonth(2048, 2)).toBe(29);
    expect(daysInMonth(2049, 2)).toBe(28);
    expect(daysInMonth(2100, 2)).toBe(28);
    expect(daysInMonth(2048, 4)).toBe(30);
    expect(daysInMonth(2048, 13)).toBe(0);
  });

  it('星期按 ISO 编号（1=周一，7=周日）', () => {
    expect(d(1970, 1, 1).weekday()).toBe(4);
    expect(d(2024, 1, 1).weekday()).toBe(1);
    expect(d(2048, 1, 1).weekday()).toBe(3);
    expect(d(2048, 1, 2).weekday()).toBe(4);
    expect(d(2048, 1, 4).weekday()).toBe(6);
    expect(d(2048, 1, 5).weekday()).toBe(7);
    expect(d(2048, 1, 4).isWeekend()).toBe(true);
    expect(d(2048, 1, 5).isWeekend()).toBe(true);
    expect(d(2048, 1, 6).isWeekend()).toBe(false);
  });

  it('date_of：tick 0 是开局那天', () => {
    const epoch = d(EPOCH_YEAR, 1, 1);
    expect(dateOf(0, epoch).toString()).toBe('2048-01-01');
    expect(dateOf(59, epoch).toString()).toBe('2048-02-29');
    expect(dateOf(366, epoch).toString()).toBe('2049-01-01');
  });

  it('月末与股息日（越界时收拢到月末）', () => {
    expect(isMonthEnd(d(2048, 2, 29))).toBe(true);
    expect(isMonthEnd(d(2048, 2, 28))).toBe(false);
    expect(isMonthEnd(d(2049, 2, 28))).toBe(true);
    expect(isMonthEnd(d(2048, 4, 30))).toBe(true);
    expect(isMonthEnd(d(2048, 4, 29))).toBe(false);

    expect(isDividendDay(d(2048, 1, 15), 15)).toBe(true);
    expect(isDividendDay(d(2048, 1, 14), 15)).toBe(false);
    expect(isDividendDay(d(2048, 4, 30), 31)).toBe(true);
    expect(isDividendDay(d(2048, 4, 29), 31)).toBe(false);
    expect(isDividendDay(d(2048, 2, 29), 15)).toBe(false);
    expect(isDividendDay(d(2048, 2, 15), 15)).toBe(true);
  });
});

describe('节假日表', () => {
  it('入档的表能过校验并覆盖 2048–2052', () => {
    const set = loadHolidays();
    expect(set.validate()).toEqual([]);
    expect(set.coverage()).toEqual([2048, 2052]);
  });

  it('固定公历四条不看表', () => {
    const set = new HolidaySet();
    expect(set.holidayName(d(2048, 1, 1))).toBe('元旦');
    expect(set.holidayName(d(2048, 5, 1))).toBe('劳动节');
    expect(set.holidayName(d(2048, 5, 3))).toBe('劳动节');
    expect(set.holidayName(d(2048, 5, 4))).toBeUndefined();
    expect(set.holidayName(d(2048, 10, 2))).toBe('国庆节');
    expect(set.holidayName(d(2048, 10, 4))).toBeUndefined();
    expect(set.holidayName(d(2048, 12, 25))).toBe('圣诞');
  });

  it('农历四节查表：春节算三天，其余各一天', () => {
    const set = loadHolidays();
    expect(set.springFestival(2048)!.toString()).toBe('2048-02-14');
    expect(set.holidayName(d(2048, 2, 14))).toBe('春节');
    expect(set.holidayName(d(2048, 2, 15))).toBe('春节');
    expect(set.holidayName(d(2048, 2, 16))).toBe('春节');
    expect(set.holidayName(d(2048, 2, 17))).toBeUndefined();
    expect(set.holidayName(d(2048, 4, 4))).toBe('清明');
    expect(set.holidayName(d(2048, 6, 15))).toBe('端午');
    expect(set.holidayName(d(2048, 9, 22))).toBe('中秋');
    expect(set.holidayName(d(2088, 2, 20))).toBeUndefined();
    expect(set.holidayName(d(2048, 9, 7))).toBeUndefined();
    // 2052 是农历闰八月，中秋 9-7 已在档内
    expect(set.holidayName(d(2052, 9, 7))).toBe('中秋');
  });

  it('表外年份显式降级：只剩固定公历四条', () => {
    const set = loadHolidays();
    expect(set.lunar(2053)).toBeUndefined();
    expect(set.holidayName(d(2053, 2, 14))).toBeUndefined();
    expect(set.holidayName(d(2053, 9, 22))).toBeUndefined();
    expect(set.holidayName(d(2053, 1, 1))).toBe('元旦');
  });

  it('休市 = 周日 ∪ 节假日（周六照常开盘；银行不看它）', () => {
    const set = loadHolidays();
    expect(set.isMarketClosed(d(2048, 1, 4))).toBe(false); // 周六照常开盘
    expect(set.isMarketClosed(d(2048, 1, 5))).toBe(true); // 周日
    expect(set.isMarketClosed(d(2048, 1, 6))).toBe(false); // 周一
    expect(set.isMarketClosed(d(2048, 1, 1))).toBe(true); // 元旦
    expect(set.isMarketClosed(d(2048, 1, 2))).toBe(false);
    expect(set.isMarketClosed(d(2048, 12, 25))).toBe(true);
  });

  it('坏表被校验拒绝', () => {
    const dup = new HolidaySet([
      row(2048, [2, 14], [4, 4], [6, 15], [9, 22]),
      row(2048, [2, 15], [4, 4], [6, 15], [9, 22]),
    ]);
    expect(dup.validate().length).toBeGreaterThan(0);

    const badDay = new HolidaySet([row(2049, [2, 30], [4, 4], [6, 4], [9, 11])]);
    expect(badDay.validate().length).toBeGreaterThan(0);

    const badMonth = new HolidaySet([row(2050, [13, 1], [4, 4], [6, 23], [9, 30])]);
    expect(badMonth.validate().length).toBeGreaterThan(0);
  });
});
