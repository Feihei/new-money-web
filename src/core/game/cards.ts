/** 卡面数据（card.rs 的切片）：命运池与道具池的解析与校验。 */
import type { LandDamage } from './damage';
import { detentionPlaceOf, type DetentionPlace } from './player';
import { institutionOf, type Institution } from './session';

export interface CardAddCash {
  action: 'add_cash';
  amount: number;
}

export interface CardDeductCash {
  action: 'deduct_cash';
  amount: number;
}

export interface CardDetain {
  action: 'detain';
  place: DetentionPlace;
  turns: number;
}

export interface CardReverse {
  action: 'reverse';
}

export interface CardStay {
  action: 'stay';
  turns: number;
}

export interface CardMoveCap {
  action: 'move_cap';
  turns: number;
}

/**
 * 地块类效果的范围：中心那一块、整条街、全图，或「附近 N 步」。
 * `nearby` 只在新闻数据里出现（天灾的「前后各一格」）；卡面仍是前三档。
 */
export type LandArea = 'one' | 'street' | 'whole' | { nearby: number };

export interface CardLandStatus {
  action: 'land_status';
  status: 'price_hike' | 'price_drop' | 'sealed';
  days: number;
  area: LandArea;
}

export interface CardBuyLand {
  action: 'buy_land';
}

export interface CardAuction {
  action: 'auction';
  /** 卡面缺省 `one`（拍卖卡自己带着是哪一块）；新闻的公有地拍卖会写 `street` 等。 */
  area: LandArea;
}

export interface CardSummonGod {
  action: 'summon_god';
}

export interface CardBanishGod {
  action: 'banish_god';
}

/** 按基数收一笔税：基数是钱（现金）、地（名下地产现值）还是股票（持仓市值）。 */
export interface CardLevy {
  action: 'levy';
  basis: 'cash' | 'land_value' | 'stock_value';
  percent: number;
}

/** 把某一处关着的人当场放出来（新闻专用；卡池无「点哪一处」的入口）。 */
export interface CardRelease {
  action: 'release';
  place: DetentionPlace;
}

/** 让某一家机构停摆几天（新闻专用；卡池没有「点哪一家」这一档）。 */
export interface CardSuspend {
  action: 'suspend';
  what: Institution;
  days: number;
}

/** 命运「支票跳票」：银行拒绝往来 `days` 天（原版 +59 += 30，神明判定可免除）。 */
export interface CardBankReject {
  action: 'bank_reject';
  days: number;
}

/** 对一片地打一拳（P11 天灾与强制征收）。 */
export interface CardDamage {
  action: 'damage';
  depth: LandDamage;
  area: LandArea;
}

/** 均贫/均富：把手上现金合在一起平分；`pair` 只算出牌人与目标，`all` 算全场在场玩家。 */
export interface CardShareCash {
  action: 'share_cash';
  scope: 'pair' | 'all';
}

/** 换地卡（ID4）：交换脚下地块与另一块同类地的地主，建筑留原地。 */
export interface CardExchangeLand {
  action: 'exchange_land';
}

/** 换屋卡（ID5）：交换两块同类地的建筑类型与等级，地主不变。 */
export interface CardExchangeBuilding {
  action: 'exchange_building';
}

/** 改建卡（ID7）：改脚下地块的建筑类型（小地块 0↔1，设施换一类）。 */
export interface CardRebuild {
  action: 'rebuild';
}

/** 天使卡（ID9）：小地块整段升级，设施只升目标一块。 */
export interface CardAngel {
  action: 'angel';
}

/** 恶魔卡（ID10）：小地块整段夷平，设施只拆目标一块，地主保留。 */
export interface CardDemon {
  action: 'demon';
}

/** 怪兽卡（ID11）：单块他人有建筑的地夷平，地主保留。 */
export interface CardMonster {
  action: 'monster';
}

/** 拆除卡（ID12）：他人有建筑的地降一级；或拆掉路面道具／身上的定时炸弹。 */
export interface CardDemolish {
  action: 'demolish';
}

/** 抢夺卡（ID13）：从另一名玩家手里抢一张卡或一个道具。 */
export interface CardSteal {
  action: 'steal';
}

/** 冬眠卡（ID15）：除自己外在场且未被关着的玩家冬眠 `turns` 回合。 */
export interface CardHibernate {
  action: 'hibernate';
  turns: number;
}

/** 梦游卡（ID16）：目标梦游 `turns` 回合（过免罪/嫁祸门，可触发复仇）。 */
export interface CardSleepwalk {
  action: 'sleepwalk';
  turns: number;
}

/** 红卡/黑卡（ID24/25）：指定股票强制涨停/跌停 `days` 天并立即生效。 */
export interface CardStockLimit {
  action: 'stock_limit';
  direction: 'up' | 'down';
  days: number;
}

/** 同盟卡（ID29）：双方互设同盟 `turns` 回合（互免过路费）。 */
export interface CardAlly {
  action: 'ally';
  turns: number;
}

/** 新闻「延长刑期/延长住院」（P1-8）：把关在该处的人天数再加 `turns`。 */
export interface CardExtendDetention {
  action: 'extend_detention';
  place: DetentionPlace;
  turns: number;
}

/** 命运「强制拆除房屋」：拆自己一块有建筑的地，按楼价补偿现金。 */
export interface CardOwnDemolish {
  action: 'own_demolish';
}

/** 命运「强制征收土地」：收走自己一块空地，按地价补偿现金。 */
export interface CardOwnExpropriate {
  action: 'own_expropriate';
}

/** 命运「被冒名贷款」：直接背上 `amount` 贷款（不经过额度与存款）。 */
export interface CardAddLoan {
  action: 'add_loan';
  amount: number;
}

/** 命运「侵入银行电脑」：把其他玩家存款的 `percent`% 转进自己存款。 */
export interface CardStealDeposit {
  action: 'steal_deposit';
  percent: number;
}

/** 命运「生日」：向其他每位有手牌的玩家收一张卡。 */
export interface CardTakeCard {
  action: 'take_card';
}

/** 命运「违约交割」：持仓的 `percent`% 被卖出，所得进奖池。 */
export interface CardStockForfeit {
  action: 'stock_forfeit';
  percent: number;
}

/** 命运「变卖所有股票」：全部持仓按市价卖出，钱进现金。 */
export interface CardSellStocks {
  action: 'sell_stocks';
}

/** 命运「机车被偷/汽车撞电线杆」：失去载具回步行；车还回供应池。 */
export interface CardLoseMount {
  action: 'lose_mount';
}

/** 命运「变卖卡片道具」：手牌与道具按原价全额换成点券。 */
export interface CardLiquidate {
  action: 'liquidate';
}

/** 新闻「储金红利」：无贷款且有利息的玩家，存款按 `percent`% 增加。 */
export interface CardSavingsDividend {
  action: 'savings_dividend';
  percent: number;
}

/** 新闻「外星人攻打地球」：范围内清空夺地，范围内未拘留的人丢车住院 3 天。 */
export interface CardAlienAttack {
  action: 'alien_attack';
  area: LandArea;
}

/** 新闻「股市崩盘/全面上涨」：全市场立即强制跌停/涨停 `days` 天。 */
export interface CardStockShock {
  action: 'stock_shock';
  direction: 'up' | 'down';
  days: number;
}

/** 新闻「个股停牌/恢复上市」：随机一支股票停牌 `days` 天 / 随机解除一支停牌。 */
export interface CardStockHalt {
  action: 'stock_halt';
  days: number;
}

export interface CardStockResume {
  action: 'stock_resume';
}

/** 新闻「企业违法超贷」：随机一位企业经营者坐牢 `days` 天。 */
export interface CardCompanyJail {
  action: 'company_jail';
  days: number;
}

/** 新闻「企业罚款/海外投资/噪音」：随机一家企业记一笔盈亏并强制涨跌停。 */
export interface CardCompanyEarnings {
  action: 'company_earnings';
  amount: number;
  direction: 'up' | 'down';
  days: number;
}

/** 新闻「企业获利倍增」：当月净利大于 10000 的企业利润翻倍，并按原利润决定涨停天数。 */
export interface CardCompanyBoost {
  action: 'company_boost';
}

/** 穷尽表：新增一条动词必须在这里表态（解析、校验、出牌三处都会红）。 */
export type CardEffect =
  | CardAddCash
  | CardDeductCash
  | CardDetain
  | CardReverse
  | CardStay
  | CardMoveCap
  | CardLandStatus
  | CardBuyLand
  | CardAuction
  | CardSummonGod
  | CardBanishGod
  | CardLevy
  | CardRelease
  | CardSuspend
  | CardBankReject
  | CardDamage
  | CardShareCash
  | CardExchangeLand
  | CardExchangeBuilding
  | CardRebuild
  | CardAngel
  | CardDemon
  | CardMonster
  | CardDemolish
  | CardSteal
  | CardHibernate
  | CardSleepwalk
  | CardStockLimit
  | CardAlly
  | CardExtendDetention
  | CardOwnDemolish
  | CardOwnExpropriate
  | CardAddLoan
  | CardStealDeposit
  | CardTakeCard
  | CardStockForfeit
  | CardSellStocks
  | CardLoseMount
  | CardLiquidate
  | CardSavingsDividend
  | CardAlienAttack
  | CardStockShock
  | CardStockHalt
  | CardStockResume
  | CardCompanyJail
  | CardCompanyEarnings
  | CardCompanyBoost;

/**
 * 卡上的效果打在谁头上：
 * `self` 无目标；`player` 另一名正式玩家；`anybody` 任意玩家（含自己）；
 * `land` 任意地块；`foot_land` 脚下地块；`foot_pair` 与脚下同类的另一块地；
 * `monster`/`demolish` 非自己且有建筑的地（拆除还认路面道具）；`steal` 另一名玩家并点选卡/道具；
 * `stock` 一支股票。
 */
export type CardTarget =
  | 'self'
  | 'player'
  | 'anybody'
  | 'land'
  | 'foot_land'
  | 'foot_pair'
  | 'monster'
  | 'demolish'
  | 'steal'
  | 'stock';

/** 被动卡没有「打出去」这个动作，只在事件落到头上那一刻被问起。 */
export type CardPassive = 'forgive' | 'free_pass' | 'shift' | 'revenge';

export interface CardDef {
  id: string;
  type: 'fate' | 'item';
  title: string;
  desc: string;
  target: CardTarget;
  passive: CardPassive | null;
  /** 百货公司的卖价（点券）；命运牌没有价。 */
  costPoints: number;
  /** 全局共享库存（04 §1 原版 30 种合计 100 张；命运牌为 0）。 */
  stock: number;
  effects: readonly CardEffect[];
}

/** 顶栏 / modal 需要的那几行；牌堆只存下标，卡面从这份定义里查。 */
export interface CardBrief {
  id: string;
  title: string;
  desc: string;
}

interface RawEffect {
  action?: string;
  amount?: number;
  place?: string;
  turns?: number;
  status?: string;
  days?: number;
  area?: unknown;
  basis?: string;
  percent?: number;
  what?: string;
  depth?: unknown;
  scope?: string;
  direction?: string;
}

interface RawCardDef {
  id: string;
  type: 'fate' | 'item';
  title: string;
  desc: string;
  stock?: number;
  cost_points?: number;
  target?: string;
  passive?: string;
  effects?: RawEffect[];
}

function placeOf(raw: string | undefined): DetentionPlace {
  return detentionPlaceOf(raw);
}

function targetOf(raw: string | undefined): CardTarget {
  switch (raw) {
    case undefined:
      return 'self';
    case 'player':
    case 'anybody':
    case 'land':
    case 'foot_land':
    case 'foot_pair':
    case 'monster':
    case 'demolish':
    case 'steal':
    case 'stock':
      return raw;
    default:
      throw new Error(`卡面 target 不认识：${String(raw)}`);
  }
}

function passiveOf(raw: string | undefined): CardPassive | null {
  switch (raw) {
    case undefined:
      return null;
    case 'forgive':
    case 'free_pass':
    case 'shift':
    case 'revenge':
      return raw;
    default:
      throw new Error(`卡面 passive 不认识：${String(raw)}`);
  }
}

/** 机构名：卡面与新闻数据同一份写法。 */
function institutionName(raw: string | undefined): Institution {
  return institutionOf(raw);
}

/** 范围：字符串三档，或 `{nearby:{span}}`。`fallback` 为缺省值；`undefined` = 必填。 */
function areaOf(raw: unknown, fallback: LandArea | undefined): LandArea {
  if (raw === undefined) {
    if (fallback === undefined) throw new Error('卡面效果缺 area');
    return fallback;
  }
  if (typeof raw === 'string') {
    if (raw === 'one' || raw === 'street' || raw === 'whole') return raw;
    throw new Error(`卡面 area 不认识：${raw}`);
  }
  if (typeof raw === 'object' && raw !== null && 'nearby' in raw) {
    const near = (raw as { nearby?: { span?: unknown } }).nearby;
    const span = typeof near?.span === 'number' ? near.span : NaN;
    if (!Number.isInteger(span) || span < 0) {
      throw new Error(`卡面 area.nearby 的 span 不合法：${JSON.stringify(raw)}`);
    }
    return { nearby: span };
  }
  throw new Error(`卡面 area 不认识：${JSON.stringify(raw)}`);
}

/** 损害深度：`{clear:{seize}}` 或 `{degrade:{levels}}`。 */
function depthOf(raw: unknown): LandDamage {
  if (typeof raw === 'object' && raw !== null) {
    if ('clear' in raw) {
      const clear = (raw as { clear?: { seize?: unknown } }).clear;
      return { kind: 'Clear', seize: clear?.seize === true };
    }
    if ('degrade' in raw) {
      const degrade = (raw as { degrade?: { levels?: unknown } }).degrade;
      const levels = typeof degrade?.levels === 'number' ? degrade.levels : NaN;
      if (!Number.isInteger(levels) || levels <= 0) {
        throw new Error(`卡面 damage 的 degrade 层数不合法：${JSON.stringify(raw)}`);
      }
      return { kind: 'Degrade', levels };
    }
  }
  throw new Error(`卡面 damage 的 depth 不认识：${JSON.stringify(raw)}`);
}

function levyBasisOf(raw: string | undefined): 'cash' | 'land_value' | 'stock_value' {
  switch (raw) {
    case 'cash':
      return 'cash';
    case 'land_value':
      return 'land_value';
    case 'stock_value':
      return 'stock_value';
    default:
      throw new Error(`卡面 levy 的 basis 不认识：${String(raw)}`);
  }
}

function directionOf(raw: string | undefined, label: string): 'up' | 'down' {
  if (raw === 'up' || raw === 'down') return raw;
  throw new Error(`${label} 的 direction 不认识：${String(raw)}`);
}

export function parseEffect(raw: unknown): CardEffect {
  return effectOfRaw(raw as RawEffect);
}

function effectOfRaw(raw: RawEffect): CardEffect {
  switch (raw.action) {
    case 'add_cash':
    case 'deduct_cash':
      return { action: raw.action, amount: raw.amount ?? 0 };
    case 'detain':
      return { action: 'detain', place: placeOf(raw.place), turns: raw.turns ?? 0 };
    case 'reverse':
      return { action: 'reverse' };
    case 'stay':
      return { action: 'stay', turns: raw.turns ?? 0 };
    case 'move_cap':
      return { action: 'move_cap', turns: raw.turns ?? 0 };
    case 'land_status': {
      if (raw.status !== 'price_hike' && raw.status !== 'price_drop' && raw.status !== 'sealed') {
        throw new Error(`卡面 land_status 的 status 不认识：${String(raw.status)}`);
      }
      return {
        action: 'land_status',
        status: raw.status,
        days: raw.days ?? 0,
        area: areaOf(raw.area, 'street'),
      };
    }
    case 'buy_land':
      return { action: 'buy_land' };
    case 'auction':
      return { action: 'auction', area: areaOf(raw.area, 'one') };
    case 'summon_god':
      return { action: 'summon_god' };
    case 'banish_god':
      return { action: 'banish_god' };
    case 'levy':
      return { action: 'levy', basis: levyBasisOf(raw.basis), percent: raw.percent ?? 0 };
    case 'release':
      return { action: 'release', place: placeOf(raw.place) };
    case 'suspend':
      return { action: 'suspend', what: institutionName(raw.what), days: raw.days ?? 0 };
    case 'bank_reject':
      return { action: 'bank_reject', days: raw.days ?? 0 };
    case 'damage':
      return { action: 'damage', depth: depthOf(raw.depth), area: areaOf(raw.area, undefined) };
    case 'share_cash':
      if (raw.scope !== 'pair' && raw.scope !== 'all') {
        throw new Error(`卡面 share_cash 的 scope 不认识：${String(raw.scope)}`);
      }
      return { action: 'share_cash', scope: raw.scope };
    case 'exchange_land':
      return { action: 'exchange_land' };
    case 'exchange_building':
      return { action: 'exchange_building' };
    case 'rebuild':
      return { action: 'rebuild' };
    case 'angel':
      return { action: 'angel' };
    case 'demon':
      return { action: 'demon' };
    case 'monster':
      return { action: 'monster' };
    case 'demolish':
      return { action: 'demolish' };
    case 'steal':
      return { action: 'steal' };
    case 'hibernate':
      return { action: 'hibernate', turns: raw.turns ?? 5 };
    case 'sleepwalk':
      return { action: 'sleepwalk', turns: raw.turns ?? 5 };
    case 'stock_limit':
      if (raw.direction !== 'up' && raw.direction !== 'down') {
        throw new Error(`卡面 stock_limit 的 direction 不认识：${String(raw.direction)}`);
      }
      return { action: 'stock_limit', direction: raw.direction, days: raw.days ?? 3 };
    case 'ally':
      return { action: 'ally', turns: raw.turns ?? 7 };
    case 'extend_detention':
      return { action: 'extend_detention', place: placeOf(raw.place), turns: raw.turns ?? 0 };
    case 'own_demolish':
      return { action: 'own_demolish' };
    case 'own_expropriate':
      return { action: 'own_expropriate' };
    case 'add_loan':
      return { action: 'add_loan', amount: raw.amount ?? 0 };
    case 'steal_deposit':
      return { action: 'steal_deposit', percent: raw.percent ?? 0 };
    case 'take_card':
      return { action: 'take_card' };
    case 'stock_forfeit':
      return { action: 'stock_forfeit', percent: raw.percent ?? 0 };
    case 'sell_stocks':
      return { action: 'sell_stocks' };
    case 'lose_mount':
      return { action: 'lose_mount' };
    case 'liquidate':
      return { action: 'liquidate' };
    case 'savings_dividend':
      return { action: 'savings_dividend', percent: raw.percent ?? 0 };
    case 'alien_attack':
      return { action: 'alien_attack', area: areaOf(raw.area, 'one') };
    case 'stock_shock':
      return {
        action: 'stock_shock',
        direction: directionOf(raw.direction, 'stock_shock'),
        days: raw.days ?? 0,
      };
    case 'stock_halt':
      return { action: 'stock_halt', days: raw.days ?? 0 };
    case 'stock_resume':
      return { action: 'stock_resume' };
    case 'company_jail':
      return { action: 'company_jail', days: raw.days ?? 0 };
    case 'company_earnings':
      return {
        action: 'company_earnings',
        amount: raw.amount ?? 0,
        direction: directionOf(raw.direction, 'company_earnings'),
        days: raw.days ?? 0,
      };
    case 'company_boost':
      return { action: 'company_boost' };
    default:
      throw new Error(`卡面动作不认识：${String(raw.action)}`);
  }
}

/** 一副卡池；下标即身份（牌堆只存下标，与 Rust 的 `CardId(u32)` 同一口径）。 */
export class CardSet {
  constructor(readonly cards: readonly CardDef[]) {}

  static fromJson(raw: unknown): CardSet {
    const rows = raw as RawCardDef[];
    return new CardSet(
      rows.map((c) => ({
        id: c.id,
        type: c.type,
        title: c.title,
        desc: c.desc,
        target: targetOf(c.target),
        passive: passiveOf(c.passive),
        costPoints: c.cost_points ?? 0,
        stock: c.stock ?? 0,
        effects: (c.effects ?? []).map(parseEffect),
      })),
    );
  }

  card(index: number): CardDef | undefined {
    return this.cards[index];
  }

  find(id: string): CardDef | undefined {
    return this.cards.find((c) => c.id === id);
  }

  validate(): string[] {
    const errs: string[] = [];
    if (this.cards.length === 0) return ['卡池为空'];
    const seen = new Set<string>();
    for (const c of this.cards) {
      if (c.id.length === 0) errs.push('有卡的 id 为空');
      else if (seen.has(c.id)) errs.push(`卡 id 重复: ${c.id}`);
      seen.add(c.id);
      if (c.title.length === 0) errs.push(`卡 ${c.id} 缺 title`);
      if (c.desc.length === 0) errs.push(`卡 ${c.id} 缺 desc`);
      if (c.type === 'item' && !(c.costPoints > 0)) {
        errs.push(`道具卡 ${c.id} 是货架商品却没有 cost_points`);
      }
      if (!Number.isInteger(c.stock) || c.stock < 0) {
        errs.push(`卡 ${c.id} 的库存 ${c.stock} 应为非负整数`);
      }
      if (c.passive !== null && c.effects.length > 0) {
        errs.push(`被动卡 ${c.id} 不该带效果`);
      }
      if (c.passive === null && c.effects.length === 0) {
        errs.push(`卡 ${c.id} 既不是被动卡也没有效果`);
      }
      for (const e of c.effects) {
        switch (e.action) {
          case 'add_cash':
          case 'deduct_cash':
            if (!(e.amount > 0)) errs.push(`卡 ${c.id} 的金额应为正数：${e.amount}`);
            break;
          case 'detain':
          case 'stay':
          case 'move_cap':
            if (!(e.turns > 0)) errs.push(`卡 ${c.id} 的天数应为正数：${e.turns}`);
            break;
          case 'land_status':
            if (!(e.days > 0)) errs.push(`卡 ${c.id} 的天数应为正数：${e.days}`);
            if (c.target !== 'land') errs.push(`卡 ${c.id} 的 land_status 要求 target=land`);
            break;
          case 'buy_land':
            if (c.target !== 'foot_land') {
              errs.push(`卡 ${c.id} 的 buy_land 要求 target=foot_land`);
            }
            break;
          case 'exchange_land':
          case 'exchange_building':
            if (c.target !== 'foot_pair') {
              errs.push(`卡 ${c.id} 的 ${e.action} 要求 target=foot_pair`);
            }
            break;
          case 'rebuild':
            if (c.target !== 'foot_land') {
              errs.push(`卡 ${c.id} 的 rebuild 要求 target=foot_land`);
            }
            break;
          case 'angel':
          case 'demon':
            if (c.target !== 'land') {
              errs.push(`卡 ${c.id} 的 ${e.action} 要求 target=land`);
            }
            break;
          case 'monster':
            if (c.target !== 'monster') {
              errs.push(`卡 ${c.id} 的 monster 要求 target=monster`);
            }
            break;
          case 'demolish':
            if (c.target !== 'demolish') {
              errs.push(`卡 ${c.id} 的 demolish 要求 target=demolish`);
            }
            break;
          case 'steal':
            if (c.target !== 'steal') {
              errs.push(`卡 ${c.id} 的 steal 要求 target=steal`);
            }
            break;
          case 'hibernate':
          case 'sleepwalk':
          case 'ally':
            if (!(e.turns > 0)) errs.push(`卡 ${c.id} 的天数应为正数：${e.turns}`);
            if (e.action === 'sleepwalk' || e.action === 'ally') {
              if (c.target !== 'player') errs.push(`卡 ${c.id} 的 ${e.action} 要求 target=player`);
            }
            if (e.action === 'hibernate' && c.target !== 'self') {
              errs.push(`卡 ${c.id} 的 hibernate 要求 target=self`);
            }
            break;
          case 'stock_limit':
            if (!(e.days > 0)) errs.push(`卡 ${c.id} 的强制涨跌停天数应为正数：${e.days}`);
            if (c.target !== 'stock') errs.push(`卡 ${c.id} 的 stock_limit 要求 target=stock`);
            break;
          case 'levy':
            if (!(e.percent >= 1 && e.percent <= 100)) {
              errs.push(`卡 ${c.id} 的税率是 ${e.percent}%，要写 1..=100`);
            }
            break;
          case 'extend_detention':
            if (!(e.turns > 0)) errs.push(`卡 ${c.id} 的延长天数应为正数：${e.turns}`);
            break;
          case 'add_loan':
            if (!(e.amount > 0)) errs.push(`卡 ${c.id} 的贷款金额应为正数：${e.amount}`);
            break;
          case 'steal_deposit':
          case 'stock_forfeit':
          case 'savings_dividend':
            if (!(e.percent >= 1 && e.percent <= 100)) {
              errs.push(`卡 ${c.id} 的百分比是 ${e.percent}%，要写 1..=100`);
            }
            break;
          case 'stock_shock':
          case 'stock_halt':
          case 'company_jail':
            if (!(e.days > 0)) errs.push(`卡 ${c.id} 的天数应为正数：${e.days}`);
            break;
          case 'company_earnings':
            if (!(e.days > 0)) errs.push(`卡 ${c.id} 的天数应为正数：${e.days}`);
            if (!(e.amount !== 0)) errs.push(`卡 ${c.id} 的盈亏金额不能为 0`);
            break;
          case 'own_demolish':
          case 'own_expropriate':
          case 'take_card':
          case 'sell_stocks':
          case 'lose_mount':
          case 'liquidate':
          case 'stock_resume':
          case 'company_boost':
          case 'alien_attack':
            break;
          case 'bank_reject':
            if (!(e.days > 0)) errs.push(`卡 ${c.id} 的拒绝往来天数应为正数：${e.days}`);
            break;
          case 'release':
            break;
          case 'suspend':
            // 卡没有「点哪一家」这一档目标；放进卡池的下一步必然要给面板加一排按钮
            errs.push(`卡 ${c.id} 的 suspend 只能由新闻的机构作用域使用`);
            break;
          case 'damage':
            if (c.target !== 'land') errs.push(`卡 ${c.id} 的 damage 要求 target=land`);
            break;
          case 'share_cash':
            if (e.scope === 'pair' && c.target !== 'player') {
              errs.push(`卡 ${c.id} 的 share_cash(pair) 要求 target=player`);
            }
            if (e.scope === 'all' && c.target !== 'self') {
              errs.push(`卡 ${c.id} 的 share_cash(all) 要求 target=self`);
            }
            break;
          case 'reverse':
          case 'auction':
          case 'summon_god':
          case 'banish_god':
            break;
          default: {
            const never: never = e;
            errs.push(`卡 ${c.id} 的效果不认识：${JSON.stringify(never)}`);
          }
        }
      }
    }
    return errs;
  }
}

/** 道具池：手牌里的卡从中查卡面（命运池是另一份 `CardSet` 资源）。 */
export class ItemCards {
  constructor(readonly set: CardSet) {}
}

export function briefOf(def: CardDef): CardBrief {
  return { id: def.id, title: def.title, desc: def.desc };
}
