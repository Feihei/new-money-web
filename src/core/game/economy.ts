/** 经济核心的纯函数层（economy.rs）：只吃数字与快照，不碰世界、不发消息。 */
import type { Rng } from '../rng';
import type { BoardDef, LandType } from './board';
import type { GameRules } from './rules';
import type { StockDef } from './stock';

export type LandStatus = 'PriceHike' | 'PriceDrop' | 'Sealed';

/** 土地运行时状态的只读快照。 */
export interface LandView {
  id: number;
  group?: string;
  owner: number | null;
  level: number;
  mortgaged: boolean;
  status: LandStatus | null;
  /** 业主此刻不在牌桌上（与抵押、查封同一类事实）。 */
  ownerDetained: boolean;
}

export function canBuy(land: LandView, price: number, cash: number): boolean {
  return land.owner === null && cash >= price;
}

export function landPrice(def: BoardDef, land: LandView): number | undefined {
  return def.land(land.id)?.price;
}

export function upgradeCost(def: BoardDef, land: LandView): number | undefined {
  return def.land(land.id)?.upgradeCost;
}

function plotRent(def: BoardDef, land: LandView, rules: GameRules): number {
  const defn = def.land(land.id);
  if (!defn) return 0;
  const base = defn.rent[land.level] ?? 0;
  switch (land.status) {
    case 'PriceHike':
      return base * rules.hikeRentMultiplier;
    case 'PriceDrop':
      return Math.floor(base / rules.dropRentDivisor);
    case 'Sealed':
    case null:
      return base;
    default: {
      const never: never = land.status;
      throw new Error(`unknown land status ${String(never)}`);
    }
  }
}

/**
 * 这一块地自己踩上去要收的钱：同街、同业主、还收得动的住宅地各算一份加起来。
 * 商业地只看自己那一份（设施收费不走租金表）。
 */
export function calculateRent(
  def: BoardDef,
  land: LandView,
  all: readonly LandView[],
  rules: GameRules,
): number {
  const owner = land.owner;
  if (owner === null) return 0;
  if (land.mortgaged) return 0;
  if (land.ownerDetained) return 0;
  if (land.status === 'Sealed') return 0;
  const group = land.group;
  if (group === undefined) return plotRent(def, land, rules);
  if (def.land(land.id)?.landType === 'commercial') return plotRent(def, land, rules);
  let sum = 0;
  for (const o of all) {
    if (o.group !== group) continue;
    if (o.owner !== owner) continue;
    if (o.mortgaged || o.ownerDetained) continue;
    if (o.status === 'Sealed') continue;
    const t: LandType | undefined = def.land(o.id)?.landType;
    if (t === 'commercial') continue;
    sum += plotRent(def, o, rules);
  }
  return sum;
}

/** 垄断：同组所有地块都被 `player` 持有且未抵押（无组返回 false）。 */
export function ownsFullGroup(
  all: readonly LandView[],
  player: number,
  group: string,
): boolean {
  let any = false;
  for (const l of all) {
    if (l.group !== group) continue;
    any = true;
    if (l.owner !== player || l.mortgaged) return false;
  }
  return any;
}

/** 这块地是不是组内最低层（唯一有资格加盖的那一格）。 */
export function isGroupFloor(all: readonly LandView[], land: LandView): boolean {
  const group = land.group;
  if (group === undefined) return false;
  let any = false;
  let min = Number.MAX_SAFE_INTEGER;
  for (const l of all) {
    if (l.group !== group) continue;
    any = true;
    min = Math.min(min, l.level);
  }
  return any && land.level <= min;
}

/** 设施加盖的理由，全是 `UpgradeDeny` 的成员（灰按钮共用同一张文案表）。 */
export type FacilityUpgradeDeny = Extract<UpgradeDeny, 'NotOwner' | 'Mortgaged' | 'Maxed' | 'Sealed' | 'ShortOfCash'>;

/** 商业设施只看自己那一块：不问垄断，也没有「组内最低层」。 */
export function upgradeFacilityDeny(
  land: LandView,
  by: number,
  cost: number,
  cash: number,
  cap: number,
): FacilityUpgradeDeny | undefined {
  if (land.owner !== by) return 'NotOwner';
  if (land.mortgaged) return 'Mortgaged';
  if (land.level >= cap) return 'Maxed';
  if (land.status === 'Sealed') return 'Sealed';
  if (cash < cost) return 'ShortOfCash';
  return undefined;
}

export function canUpgradeFacility(
  land: LandView,
  by: number,
  cost: number,
  cash: number,
  cap: number,
): boolean {
  return upgradeFacilityDeny(land, by, cost, cash, cap) === undefined;
}

/** 加盖被判掉的理由；`undefined` = 办得成。灰按钮与规则层读同一张表。 */
export type UpgradeDeny =
  | 'NotOwner'
  | 'Mortgaged'
  | 'Maxed'
  | 'Sealed'
  | 'NoGroup'
  | 'Monopoly'
  | 'NotFloor'
  | 'ShortOfCash';

export function upgradeDeny(
  land: LandView,
  by: number,
  all: readonly LandView[],
  cost: number,
  cash: number,
  rules: GameRules,
): UpgradeDeny | undefined {
  if (land.owner !== by) return 'NotOwner';
  if (land.mortgaged) return 'Mortgaged';
  if (land.level >= rules.maxBuildingLevel) return 'Maxed';
  if (land.status === 'Sealed') return 'Sealed';
  const group = land.group;
  if (group === undefined) return 'NoGroup';
  if (!ownsFullGroup(all, by, group)) return 'Monopoly';
  if (!isGroupFloor(all, land)) return 'NotFloor';
  if (cash < cost) return 'ShortOfCash';
  return undefined;
}

export function canUpgrade(
  land: LandView,
  by: number,
  all: readonly LandView[],
  cost: number,
  cash: number,
  rules: GameRules,
): boolean {
  return upgradeDeny(land, by, all, cost, cash, rules) === undefined;
}

/** 未抵押地产总价：可贷额度的基数。 */
export function propertyValue(
  def: BoardDef,
  all: readonly LandView[],
  player: number,
): number {
  let sum = 0;
  for (const l of all) {
    if (l.owner === player && !l.mortgaged) sum += landPrice(def, l) ?? 0;
  }
  return sum;
}

/** 名义账面价值：地价 + 已花出去的加盖费（建筑数 = level）。 */
export function estateValue(def: BoardDef, land: LandView): number {
  const price = landPrice(def, land) ?? 0;
  return price + (upgradeCost(def, land) ?? 0) * land.level;
}

export function netWorth(
  cash: number,
  deposit: number,
  loan: number,
  estate: number,
  stockValue: number,
): number {
  return cash + deposit - loan + estate + stockValue;
}

/** 物价指数 = 现资产总和 ÷ 初始总和（分母非正时 1.0，分子为负按 0）。 */
export function priceIndex(total: number, initial: number): number {
  if (initial <= 0) return 1;
  return Math.fround(Math.max(total, 0) / initial);
}

export function calcMaxLoan(
  def: BoardDef,
  all: readonly LandView[],
  player: number,
  rules: GameRules,
): number {
  return Math.floor(Math.fround(propertyValue(def, all, player)) * rules.maxLoanRatio);
}

// ===== 银行（bank_system.gd）=====

/** 存款合法额：`amount > 0` 且现金够；否则 `undefined`。 */
export function depositPlan(amount: number, cash: number): number | undefined {
  return amount > 0 && cash >= amount ? amount : undefined;
}

/** 取款合法额：`amount > 0` 且余额够。 */
export function withdrawPlan(amount: number, deposit: number): number | undefined {
  return amount > 0 && deposit >= amount ? amount : undefined;
}

/** 贷款合法额：累计负债不超上限。 */
export function loanPlan(amount: number, loanNow: number, maxLoan: number): number | undefined {
  return amount > 0 && loanNow + amount <= maxLoan ? amount : undefined;
}

/** 还款合法额：多还的部分不收，实还 `min(amount, loan)`。 */
export function repayPlan(amount: number, cash: number, loan: number): number | undefined {
  if (amount <= 0 || loan <= 0) return undefined;
  const actual = Math.min(amount, loan);
  return cash >= actual ? actual : undefined;
}

/** 存款利息（每月一次，月末）：进余额不进现金。 */
export function depositInterest(deposit: number, rules: GameRules): number {
  if (deposit <= 0) return 0;
  return Math.floor(Math.fround(Math.fround(deposit) * Math.fround(rules.depositRate)));
}

/** 贷款利息（每月一次，与储金同一天）：进负债不进现金。 */
export function loanInterest(loan: number, rules: GameRules): number {
  if (loan <= 0) return 0;
  return Math.floor(Math.fround(Math.fround(loan) * Math.fround(rules.loanRate)));
}

/** 抵押到手：账面价 × `mortgagePercent` / 100，向下取整。 */
export function mortgageCashout(def: BoardDef, land: LandView, rules: GameRules): number {
  return Math.floor((estateValue(def, land) * rules.mortgagePercent) / 100);
}

/** 赎回价：本金 × `redeemPercent` / 100，向下取整（本金 750、一成 → 825）。 */
export function redeemCost(principal: number, rules: GameRules): number {
  return Math.floor((principal * rules.redeemPercent) / 100);
}

// ===== 股票（stock_market.gd）=====

/** 推进一只股一个 tick：`new = old × (1 + baseDrift + noise)`，clamp 后四舍五入到分。 */
export function stockTick(
  price: number,
  def: StockDef,
  rng: Rng,
  rules: GameRules,
): [number, number] {
  const old = price;
  const noise = rng.rangeF32(-def.volatility, def.volatility);
  let next = Math.fround(old * Math.fround(Math.fround(1 + rules.stockBaseDrift) + noise));
  next = Math.min(Math.max(next, def.price_floor), def.price_ceiling);
  next = Math.fround(Math.round(Math.fround(next * 100)) / 100);
  return [old, next];
}

/** 每股股息 = `floor(股价 × rate)`。 */
export function dividendPerShare(price: number, rules: GameRules): number {
  return Math.floor(Math.fround(price * Math.fround(rules.dividendRate)));
}

/** 记录收盘价并维持历史上限。 */
export function recordPrice(history: number[], price: number, max: number): void {
  history.push(price);
  while (history.length > max) history.shift();
}

/** 买入成交价：向上取整。 */
export function buyCost(price: number, shares: number): number {
  return Math.ceil(Math.fround(price * Math.fround(shares)));
}

/** 卖出市值：向下取整。 */
export function sellProceeds(price: number, shares: number): number {
  return Math.floor(Math.fround(price * Math.fround(shares)));
}

/** 买入计划：现金不足时按余额折算可买股数，一次算清（`[实买股数, 花费]`）。 */
export function buyPlan(
  price: number,
  cash: number,
  want: number,
): [number, number] | undefined {
  if (want === 0 || price <= 0) return undefined;
  let n = want;
  if (buyCost(price, n) > cash) {
    n = Math.floor(Math.fround(Math.fround(cash) / price));
    while (n > 0 && buyCost(price, n) > cash) n -= 1;
  }
  return n > 0 ? [n, buyCost(price, n)] : undefined;
}

/** 卖出计划：最多卖掉持有量（`[实卖股数, 入账]`）。 */
export function sellPlan(
  price: number,
  owned: number,
  want: number,
): [number, number] | undefined {
  const actual = Math.min(owned, want);
  return actual > 0 ? [actual, sellProceeds(price, actual)] : undefined;
}
