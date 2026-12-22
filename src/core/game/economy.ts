/** 经济核心的纯函数层（economy.rs）：只吃数字与快照，不碰世界、不发消息。 */
import type { Rng } from '../rng';
import type { BoardDef, LandType } from './board';
import { dateOf, type GameDate, type HolidaySet } from './calendar';
import type { God } from './gods';
import type { DetentionPlace } from './player';
import type { GameRules } from './rules';
import type { StockDef, StockTrend } from './stock';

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
  /** 业主被关在哪／是否出远门（免收判定第 5–7 条；`ownerDetained` 的老夹具可不填）。 */
  ownerDetention?: DetentionPlace | null;
  /** 业主附身的神（免收判定第 3 条：死神附身 → 免收）；`null` = 没神。 */
  ownerGod?: God | null;
  /** 业主冬眠中（免收判定第 8 条）。 */
  ownerHibernating?: boolean;
  /** 业主梦游中（免收判定第 9 条）。 */
  ownerSleepwalking?: boolean;
  /** 业主的同盟对象玩家号（免收判定第 2 条）；`null`/缺省 = 没有同盟。 */
  ownerAlly?: number | null;
}

/**
 * 过路费免收判定（原版 02 §3.4 的九条，按原版顺序）。
 * 命中第一条即免收；`undefined` = 照付。
 */
export type TollExemptReason =
  | 'Sealed' // 1 房屋查封
  | 'Ally' // 2 地与地主同盟
  | 'OwnerDeath' // 3 地主附身死神
  | 'Lodging' // 4 地主住宿中
  | 'Away' // 5 地主出国（消失）
  | 'Jail' // 6 地主坐牢
  | 'Hospital' // 7 地主住院
  | 'Hibernation' // 8 地主冬眠
  | 'Sleepwalk'; // 9 地主梦游

/** 原版 02 §3.4 的判定顺序；改顺序先改这里。 */
export const TOLL_EXEMPT_ORDER: readonly TollExemptReason[] = [
  'Sealed',
  'Ally',
  'OwnerDeath',
  'Lodging',
  'Away',
  'Jail',
  'Hospital',
  'Hibernation',
  'Sleepwalk',
];

export interface TollContext {
  /** 付款人玩家号（与 `ownerAlly` 比对出第 2 条「同盟」）。 */
  payer?: number;
  /** 地主的同盟对象玩家号；`null`/缺省 = 没有同盟。 */
  ownerAlly?: number | null;
}

/**
 * 过路费（与大型用地收费）的免收判定：按 `TOLL_EXEMPT_ORDER` 的顺序逐条问，命中第一条即返回。
 * 住宿（原版 +0x32）在本作与出国共用 `Away` 拘留；冬眠/梦游读 `LandView` 上的状态位。
 */
export function tollExemptReason(land: LandView, ctx: TollContext = {}): TollExemptReason | undefined {
  if (land.status === 'Sealed') return 'Sealed';
  if (ctx.payer !== undefined && ctx.ownerAlly !== undefined && ctx.ownerAlly !== null && ctx.payer === ctx.ownerAlly) {
    return 'Ally';
  }
  if (land.ownerGod === 'Death') return 'OwnerDeath';
  const place = land.ownerDetention ?? (land.ownerDetained ? 'Jail' : null);
  if (place === 'Away') return 'Away';
  if (place === 'Jail') return 'Jail';
  if (place === 'Hospital') return 'Hospital';
  if (land.ownerHibernating === true) return 'Hibernation';
  if (land.ownerSleepwalking === true) return 'Sleepwalk';
  return undefined;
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
 *
 * 免收判定走 `tollExemptReason`（原版 02 §3.4 九条）；原地主被关着 / 查封 / 附身死神都归零。
 * 同盟分账（原版 02 §3.3 的 allyRatio）见 `tollSplit`。
 */
export function calculateRent(
  def: BoardDef,
  land: LandView,
  all: readonly LandView[],
  rules: GameRules,
  ctx: TollContext = {},
): number {
  return tollSplit(def, land, all, rules, ctx).total;
}

/** 过路费的三份账：付款人应付多少、地主拿多少、同盟伙伴拿多少（02 §3.3 / §3.7）。 */
export interface TollSplit {
  /** 付款人应付的总额（地主部分 + 同盟伙伴部分）。 */
  total: number;
  /** 地主那一份。 */
  ownerShare: number;
  /** 同盟伙伴那一份（没有同盟、没有同段地就是 0）。 */
  allyShare: number;
}

/**
 * 过路费与**同盟分账**（原版 02 §3.3 的 `allyRatio` 与 §3.7 的两笔转账）：
 *
 * ```
 * base     = 地主在同名路段（或连锁）的过路费
 * allyPart = 同盟伙伴在同名路段（或连锁）的过路费
 * total    = base + allyPart
 * allyShare = trunc(total × allyPart / total)；ownerShare = total − allyShare
 * ```
 *
 * 地主与伙伴**各收各的那一份**（收款进现金，与本作其它过路费一致）。
 */
export function tollSplit(
  def: BoardDef,
  land: LandView,
  all: readonly LandView[],
  rules: GameRules,
  ctx: TollContext = {},
): TollSplit {
  const none: TollSplit = { total: 0, ownerShare: 0, allyShare: 0 };
  if (land.owner === null) return none;
  if (land.mortgaged) return none;
  if (tollExemptReason(land, ctx) !== undefined) return none;
  const base = ownerPart(def, land, all, rules, ctx);
  const allySeat = ctx.ownerAlly !== undefined ? ctx.ownerAlly : (land.ownerAlly ?? null);
  if (allySeat === null) return { total: base, ownerShare: base, allyShare: 0 };
  const part = allyPart(def, land, all, rules, allySeat, ctx);
  if (part <= 0) return { total: base, ownerShare: base, allyShare: 0 };
  const total = base + part;
  const allyShare = Math.trunc(total * (part / total));
  return { total, ownerShare: total - allyShare, allyShare };
}

/** 地主自己在这一路段（或连锁）的过路费。 */
function ownerPart(
  def: BoardDef,
  land: LandView,
  all: readonly LandView[],
  rules: GameRules,
  ctx: TollContext,
): number {
  const owner = land.owner;
  if (owner === null) return 0;
  const group = land.group;
  if (group === undefined) return plotRent(def, land, rules);
  if (def.land(land.id)?.landType === 'commercial') return plotRent(def, land, rules);
  let sum = 0;
  for (const o of all) {
    if (o.group !== group) continue;
    if (o.owner !== owner) continue;
    if (o.mortgaged) continue;
    if (tollExemptReason(o, { payer: ctx.payer, ownerAlly: o.ownerAlly }) !== undefined) continue;
    const t: LandType | undefined = def.land(o.id)?.landType;
    if (t === 'commercial') continue;
    sum += plotRent(def, o, rules);
  }
  return sum;
}

/** 同盟伙伴在同一路段的地并入总额（02 §3.3 的 `allyPart`）；伙伴自己被关着就不收他那份。 */
function allyPart(
  def: BoardDef,
  land: LandView,
  all: readonly LandView[],
  rules: GameRules,
  allySeat: number,
  ctx: TollContext,
): number {
  const group = land.group;
  if (group === undefined) return 0;
  let sum = 0;
  for (const o of all) {
    if (o.group !== group) continue;
    if (o.owner !== allySeat) continue;
    if (o.mortgaged) continue;
    if (tollExemptReason(o, { payer: ctx.payer, ownerAlly: o.ownerAlly }) !== undefined) continue;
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

/** 设施加盖的理由，全是 `UpgradeDeny` 的成员（灰按钮共用同一张文案表）。 */
export type FacilityUpgradeDeny = Extract<
  UpgradeDeny,
  'NotOwner' | 'Mortgaged' | 'Maxed' | 'Sealed' | 'AlreadyUpgraded' | 'ShortOfCash'
>;

/** 加盖的停留状态（由调用方从账本读出）。缺省 = 还没在这次停留加盖过。 */
export interface UpgradeContext {
  /** 这一次停留已经付费加盖过一次（原版 02 §3.2：每次停留最多付费加盖 1 级）。 */
  upgradedThisStay?: boolean;
}

/** 商业设施只看自己那一块：设施封顶按类别算。 */
export function upgradeFacilityDeny(
  land: LandView,
  by: number,
  cost: number,
  cash: number,
  cap: number,
  ctx: UpgradeContext = {},
): FacilityUpgradeDeny | undefined {
  if (land.owner !== by) return 'NotOwner';
  if (land.mortgaged) return 'Mortgaged';
  if (land.level >= cap) return 'Maxed';
  if (land.status === 'Sealed') return 'Sealed';
  if (ctx.upgradedThisStay) return 'AlreadyUpgraded';
  if (cash < cost) return 'ShortOfCash';
  return undefined;
}

export function canUpgradeFacility(
  land: LandView,
  by: number,
  cost: number,
  cash: number,
  cap: number,
  ctx: UpgradeContext = {},
): boolean {
  return upgradeFacilityDeny(land, by, cost, cash, cap, ctx) === undefined;
}

/** 加盖被判掉的理由；`undefined` = 办得成。灰按钮与规则层读同一张表。 */
export type UpgradeDeny =
  | 'NotOwner'
  | 'Mortgaged'
  | 'Maxed'
  | 'Sealed'
  | 'AlreadyUpgraded'
  | 'ShortOfCash';

/**
 * 大富翁4 口径（原版 02 §3.2）：自己的地、未抵押未查封未满级、这次停留还没付费盖过、现金够（只看现金）。
 */
export function upgradeDeny(
  land: LandView,
  by: number,
  cost: number,
  cash: number,
  rules: GameRules,
  ctx: UpgradeContext = {},
): UpgradeDeny | undefined {
  if (land.owner !== by) return 'NotOwner';
  if (land.mortgaged) return 'Mortgaged';
  if (land.level >= rules.maxBuildingLevel) return 'Maxed';
  if (land.status === 'Sealed') return 'Sealed';
  if (ctx.upgradedThisStay) return 'AlreadyUpgraded';
  if (cash < cost) return 'ShortOfCash';
  return undefined;
}

export function canUpgrade(
  land: LandView,
  by: number,
  cost: number,
  cash: number,
  rules: GameRules,
  ctx: UpgradeContext = {},
): boolean {
  return upgradeDeny(land, by, cost, cash, rules, ctx) === undefined;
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

/**
 * 物价指数候选值（原版 02 §1）：`trunc( trunc(Σ存活玩家总资产 / 存活人数) / 每人开局资金 )`。
 *
 * 原版**只升不降**：调用方取 `max(旧值, 候选值)`，新游戏初值为 1。
 * 人数或开局资金非正（本作不会出现，只作除零兜底）时返回 1；总资产为负按 0。
 */
export function priceIndex(total: number, alive: number, fund: number): number {
  if (alive <= 0 || fund <= 0) return 1;
  return Math.trunc(Math.trunc(Math.max(total, 0) / alive) / fund);
}

/**
 * 累计贷款上限（原版 02 §8.4）：不能超过当前总资产 `wealth`（§7.1 口径，已含贷款扣除）。
 * 可借额 = `maxLoan − 已有贷款`，所以累计负债永远不超过借款那一刻的总资产。
 */
export function calcMaxLoan(wealth: number): number {
  return Math.max(0, wealth);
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

/** 还款怎么分账：先扣存款，不够的部分再扣现金。 */
export interface RepayPlan {
  paid: number;
  fromDeposit: number;
  fromCash: number;
}

/**
 * 还款合法额（原版 02 §8.4）：多还的部分不收；现金 + 存款不够 → `undefined`；
 * **先扣存款再扣现金**。
 */
export function repayPlan(
  amount: number,
  cash: number,
  deposit: number,
  loan: number,
): RepayPlan | undefined {
  if (amount <= 0 || loan <= 0) return undefined;
  const paid = Math.min(amount, loan);
  if (cash + deposit < paid) return undefined;
  const fromDeposit = Math.min(Math.max(0, deposit), paid);
  return { paid, fromDeposit, fromCash: paid - fromDeposit };
}

/** 贷款到期日（原版 02 §8.4）：今天 + 借期；落在星期日或节假日就顺延一天，直到不是为止。 */
export function loanDueDay(
  todayTick: number,
  epoch: GameDate,
  holidays: HolidaySet,
  termDays: number,
): number {
  let due = dateOf(todayTick, epoch).addDays(termDays);
  while (due.weekday() === 7 || holidays.holidayName(due) !== undefined) due = due.addDays(1);
  return due.toDays() - epoch.toDays();
}

/**
 * 存款月息（原版 02 §8.5）：`trunc(存款 × 1.1)`，返回增量。只有无贷款者才拿这笔钱。
 */
export function depositInterest(deposit: number, rules: GameRules): number {
  if (deposit <= 0) return 0;
  const grown = Math.trunc(Math.fround(Math.fround(deposit) * Math.fround(1 + rules.depositRate)));
  return grown - deposit;
}

// ===== 银行计数（原版 02 §8.2，带 0x80 末日标记的回合计数器）=====

/**
 * 编码：`0` = 已失效；正数 = 还能生效的天数；`-1` = 本回合是最后一天（下回合开始清 0）。
 * 每次**该玩家自己的回合开始**先调用这一句：原版先减 1，减到 0 时写 0x80（当回合仍有效）。
 */
export function bankCounterTick(value: number): number {
  if (value === -1) return 0;
  if (value > 0) return value === 1 ? -1 : value - 1;
  return 0;
}

/** 本回合是否仍在生效。 */
export function bankCounterActive(value: number): boolean {
  return value !== 0;
}

/** 上屏天数（含今天，原版 ATM 读 `(value & 0x7f) + 1`）。 */
export function bankCounterDays(value: number): number {
  if (value === 0) return 0;
  return value === -1 ? 1 : value + 1;
}

/** 原版「加 N 天」：仍在生效时从剩余天数累加；末日标记按已用完算。 */
export function bankCounterAdd(value: number, days: number): number {
  if (days <= 0) return value;
  const left = value > 0 ? value : 0;
  return left + days;
}

/** 抵押到手：账面价 × `mortgagePercent` / 100，向下取整。 */
export function mortgageCashout(def: BoardDef, land: LandView, rules: GameRules): number {
  return Math.floor((estateValue(def, land) * rules.mortgagePercent) / 100);
}

/** 赎回价：本金 × `redeemPercent` / 100，向下取整（本金 750、一成 → 825）。 */
export function redeemCost(principal: number, rules: GameRules): number {
  return Math.floor((principal * rules.redeemPercent) / 100);
}

// ===== 股票（原版 03 §4）=====

export type StockForce = 'Up' | 'Down';

export interface StockStep {
  price: number;
  momentum: number;
  impulse: number;
}

/** 价格档位（03 §4.4）：以候选价 `cand` 决定最小变动单位。 */
export function stockTickSize(cand: number): number {
  if (cand < 5) return 0.01;
  if (cand < 15) return 0.05;
  if (cand < 50) return 0.1;
  if (cand < 150) return 0.5;
  return 1;
}

/**
 * 价格换算（03 §4.4 `fcn_00428ec5`）：候选价 = 昨收 × (pct + 100) / 100；
 * 涨幅/跌幅都向零取整到档位 tick 的整数倍（取整的是**涨跌额**，不是把价格对齐到网格）；
 * 结果夹在 1..9999。单日涨跌不会超过 ±10%。
 */
export function adjustStockPrice(prev: number, pct: number): number {
  const cand = (prev * (pct + 100)) / 100;
  const tick = stockTickSize(cand);
  // 按 tick 的整数倍向零取整；加 1e-9 抵掉「正好整格」被浮点算成少一格（如 10×1.05 的 0.5/0.05）
  const steps = Math.floor((Math.abs(cand - prev) + 1e-9) / tick);
  const delta = steps * tick;
  const result = pct > 0 ? prev + delta : prev - delta;
  const clamped = result < 1 ? 1 : result > 9999 ? 9999 : result;
  return Math.fround(clamped);
}

/** 涨跌五态（03 §4.5）：与昨收比，到 ±10% 极限价即涨停/跌停。 */
export function stockTrend(prevClose: number, price: number): StockTrend {
  if (price > prevClose) return price >= adjustStockPrice(prevClose, 10) ? 'LimitUp' : 'Up';
  if (price < prevClose) return price <= adjustStockPrice(prevClose, -10) ? 'LimitDown' : 'Down';
  return 'Flat';
}

/** 大盘扰动 M（03 §4.3）：`(rand() − 16384) / 4097`，rand 返回 0..32767。 */
export function stockMarketDrift(rand: () => number): number {
  return Math.fround((rand() - 16384) / 4097);
}

/**
 * 单只股票一天的更新（03 §4.3）：吃 `(prev, momentum, def, drift, rand)`，
 * 吐 `(price, momentum, impulse)`。
 * - `momentum += r × volatility + M`，跨日保留；
 * - 估值回归：关联企业锚 `valuation/10000`（上界 3、下界 0.85），否则 `base_price`（8、0.5）；
 *   昨收越界时按动量方向 ×0.5 或 ×2（越上界压下，越下界托起）；
 * - 动量截断到 ±10，再按档位换算成价。
 */
export function stockNext(
  prev: number,
  momentum: number,
  def: StockDef,
  drift: number,
  rand: () => number,
): StockStep {
  const r = (rand() - 16384) / 1171;
  const impulse = Math.fround(r);
  let mom = Math.fround(Math.fround(momentum) + r * def.volatility);
  mom = Math.fround(mom + drift);
  const linked = def.valuation !== undefined;
  const ref = linked ? def.valuation! / 10000 : def.base_price;
  const [hi, lo] = linked ? [3, 0.85] : [8, 0.5];
  if (prev > ref) {
    if (prev > ref * hi) mom = Math.fround(mom * (mom > 0 ? 0.5 : 2));
  } else if (prev < ref * lo) {
    mom = Math.fround(mom * (mom > 0 ? 2 : 0.5));
  }
  mom = Math.max(-10, Math.min(10, mom));
  return { price: adjustStockPrice(prev, mom), momentum: mom, impulse };
}

/** 每回合可买量（03 §4.7）：流通池 ≤ 1000 全放；否则 `trunc(流通池 × (1000 + rand()%2000) / 10000)`。 */
export function refreshTurnQuota(floatPool: number, rand: () => number): number {
  if (floatPool <= 1000) return Math.max(0, floatPool);
  return Math.trunc((floatPool * (1000 + (rand() % 2000))) / 10000);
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
