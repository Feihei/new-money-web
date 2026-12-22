/**
 * P14 AI 玩家：**一个会自己发意图的座位**，不是第二套规则。
 *
 * 它发的与真人点按钮时发的是**同一条消息**（`RequestRoll`／`DecisionChosen`／`AuctionMove`…），
 * 判据只读既有规则层出口：真能做的事 AI 都能做，AI 能做的事真人都在画面上看得到。
 *
 * ## 为什么住在规则层
 *
 * 打分要读账本：这块地买不买得起、下一笔要付多少、名下有几块押着的地。表现层那份一次性的
 * 自动应答拿不到世界。装进 core 还换来第二条更硬的：验收那句「1 人类 + 3 AI 可完局」从此在
 * `tests/ai.test.ts` 里成立，不必开窗口。
 *
 * ## 两条 system 注册在 PreUpdate
 *
 * 消息写在世界 `Update` 之前，同一帧就能被掷骰/答卷的读者拿到；不是靠「排在谁前面」的隐式顺序。
 *
 * ## 延迟不改答案
 *
 * `AiCadence` 只决定**什么时候开始问**，`decide` 只看世界此刻的样子。于是「同一颗种子跑出同
 * 一条轨迹」不依赖帧率。取间隔走第 20 条子流 `pickAi`：「AI 想了多久」不该改变骰子与牌序。
 *
 * ## 穷尽留在 `greedy`
 *
 * `greedy` 对 15 个 `Pending` 变体每一格都有答案；`decide` 只显式列出**已经会算账**的 12 格，
 * 其余落回 `greedy`。新增一种窗口而忘了给答案时，编译器当场在 `greedy` 里响 —— 与
 * `landing::domainOf` 同一条纪律；症状若是静默停摆，不 panic、不 warn，只是再没人行动。
 *
 * ## 与参考 Rust 的差异（TS 现状决定）
 *
 * TS 没有 `Pending::CompanyNotice`／`ServiceNotice` 这些窗口，所以不写对应的表；
 * `Affair` 多一档 `Ritual`（P13 女巫），必须表态；
 * `CardEffect` 没有 `MoveTo`。这些差异都在 `docs/specs/p14-ai/spec.md` 第 2 节记着。
 */
import { Time, type SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { DIE_FACES, Rng } from '../rng';
import { ActiveBoard } from './active';
import { Auction, type Lot } from './auction';
import { BUILDING_KINDS, FACILITY_MAX_LEVEL, facilityUpgradable, type BoardDef, type BuildingKind } from './board';
import { HolidaySet } from './calendar';
import { ItemCards, type CardDef, type CardEffect } from './cards';
import { scale } from './charge';
import { chairmanOf, BUILD_STOCK } from './company';
import {
  calcMaxLoan,
  calculateRent,
  canUpgrade,
  canUpgradeFacility,
  loanPlan,
  mortgageCashout,
  repayPlan,
  type LandStatus,
  type LandView,
} from './economy';
import { Hand } from './hand';
import { mostHostile } from './hostility';
import { Inventory, ITEM_KINDS, type ItemKind } from './items';
import { Facility } from './land';
import { PendingDecision } from './landing';
import { Jackpot } from './lottery';
import { MAGIC_DAYS, MAGIC_SPELLS, MagicRitual, type MagicSpell } from './magic';
import { marketHaltNow } from './market';
import { counterPlots, mortgageOpAllowed, readMortgageFacts } from './mortgage';
import { Msg, type BidMove, type CardAim, type Decision, type PassiveMove } from './msgs';
import { MINE_HOSPITAL_DAYS, occupancyOnTile, placeDenied, somebodyOnTile } from './occupancy';
import { TurnOrder } from './order';
import { affairRow, holdsPassive, PassiveGate, shiftable, type Affair, type Ask } from './passive';
import type { Pending } from './pending';
import {
  Controller,
  Detention,
  Heading,
  LotteryTickets,
  Mount,
  PlayerTag,
  StaySentence,
  TokenPosition,
  type DetentionPlace,
} from './player';

export { Controller };
import { GameRules, type MinigameKind } from './rules';
import { protoOf } from './service';
import { GameSession } from './session';
import { Ledger } from './settle';
import { ShopStock } from './shop';
import { MarketClock, PriceHistory, StockId, StockPrice } from './stock';

// ===== 座位与先验 =====

/** 三档性格。**`decide` 里没有任何一处 `switch` 过它**：性格是数不是枚举。 */
export type AiStyle = 'Shark' | 'Plain' | 'Goody';

/** 上屏用的名字。全项目只有这一处把 `AiStyle` 翻成人话。 */
export const AI_STYLE_LABEL: Record<AiStyle, string> = {
  Shark: '大佬奸',
  Plain: '普通人',
  Goody: '乖宝宝',
};

/**
 * AI 的先验：五个偏好 + 一个失误率。
 *
 * `harm`（害意）单独一格，因为四维里没有任何一格表达「用不用卡与道具往别人头上落事」。
 * `fumble` 不是偏好而是「这次算不算错」的概率：它不参与打分，只决定要不要改用次优的那个。
 * `who` **只上屏，没有任何判据读它**。
 */
export interface AiProfile {
  /** 置业倾向：越高越敢把现金压进房子 —— 它决定买完要留下的**保命线**有多薄。 */
  buy: number;
  /** 敢不敢动身家换现金：贷款、押地、卖股是同一句话的两个方向。 */
  debt: number;
  /** 买不买股。 */
  stock: number;
  /** 升不升级、建不建。 */
  build: number;
  /** 害意：用卡、放道具、进魔法屋选哪一道。 */
  harm: number;
  /** 失误率：落在这一格之内就改用次优的那个答案。 */
  fumble: number;
  who: AiStyle;
}

/** 大佬奸：爱买股、常用卡道具害人、进魔法屋也选人害。 */
const SHARK: AiProfile = { buy: 0.9, debt: 0.8, stock: 0.9, build: 0.8, harm: 0.9, fumble: 0.05, who: 'Shark' };
/** 普通人：中间那一档，场上多数本该是这一档。 */
const PLAIN: AiProfile = { buy: 0.55, debt: 0.4, stock: 0.4, build: 0.5, harm: 0.3, fumble: 0.15, who: 'Plain' };
/** 乖宝宝：基本不买股、很少害人，而且缺钱也不动自己的资产（4 代实测那一档的归宿）。 */
const GOODY: AiProfile = { buy: 0.3, debt: 0.1, stock: 0.1, build: 0.25, harm: 0.05, fumble: 0.35, who: 'Goody' };

export const AI_PROFILES = {
  SHARK,
  PLAIN,
  GOODY,
  /** 三档预设。座位不够分时按这个次序领。 */
  THREE: [SHARK, PLAIN, GOODY] as const,
};

/**
 * **肯不肯动身家的那道门槛**：`debt`（或 `stock`）低于它的座位，缺钱时宁可破产也不押地、
 * 不借、不卖股。设计值而不是算出来的数 —— 4 代实测「AI 从不抵押，直到破产」是一个**人**的
 * 行为，所以它必须能被某一档性格复现，而不是被某一档的算术复现。
 */
export const LIQUIDIZE = 0.25;
/** 肯不肯拿闲钱去买股的门槛。 */
export const STOCK_APPETITE = 0.6;
/** 现价/均价低于这一档才买：见着有闲钱就买，那不是理财是做市。 */
export const STOCK_DIP = 0.9;
/** 害意门槛：低于它的座位不主动往别人头上落事。 */
export const HARM_START = 0.2;

// ===== 节奏与差事（墙钟，不进快照）=====

/** AI 想多久。core 默认 0（无头测试）；浏览器在 `startGame` 后写一份有间隔的。 */
export class AiCadence {
  constructor(
    readonly min = 0,
    readonly max = 0,
  ) {}

  /** `min<=0 || max<=min` 时不抽流：没有变化就不该消耗随机数。 */
  gap(rng: Rng): number {
    if (this.min <= 0 || this.max <= this.min) return Math.max(0, this.min);
    return this.min + (this.max - this.min) * rng.pickAi();
  }
}

/** 下一次可以动手的时刻（`Time.elapsed` 的绝对值）。 */
export class AiClock {
  readyAt = 0;
}

/** 本回合已经办过的差事。四格都带「谁 + 第几回合」。 */
export class AiErrands {
  banked: { player: Entity; turn: number } | null = null;
  rebalanced: { player: Entity; turn: number } | null = null;
  playedCard: { player: Entity; turn: number } | null = null;
  planted: { player: Entity; turn: number } | null = null;
  /**
   * 这一回合试的是**卡**还是**道具**（原版 07 §3.2 第 4 步：`rand() & 1`，
   * 为 1 试卡、为 0 试道具 —— **每回合只试其中一种**）。
   *
   * 它是「一回合一抽」的闸门：抽完就记下这一回合试过哪一种，另一条路这一回合就不碰。
   */
  tried: { player: Entity; turn: number; what: 'Card' | 'Item' } | null = null;
  /**
   * 远程建设（日产建设公司）一回合只动一块地。
   *
   * 规格 3.3 原本只列四格，但 `RemoteBuild` 在 TS 真实存在：不记这一格，窗口每帧都会被再答
   * 一次，一块地能在一次访问里被连升到顶 —— 「一次动作只做一件」就不再成立。见落地记录。
   */
  built: { player: Entity; turn: number } | null = null;
  /**
   * 这一趟已经买过一张了。
   *
   * 百货窗口买完照开（与建设、柜台同形），没有这一格 AI 会一帧一张把货架搬空 ——
   * 而每一次动作之间本该隔着一次「想一想」。
   */
  shopped: { player: Entity; turn: number } | null = null;
}

// ===== 答案形状 =====

export type TellerMove =
  | { kind: 'Idle' }
  | { kind: 'Withdraw'; amount: number }
  | { kind: 'Borrow'; amount: number }
  | { kind: 'Repay'; amount: number }
  | { kind: 'Mortgage'; land: number }
  | { kind: 'Redeem'; land: number };

export type TradeMove = { kind: 'Buy' | 'Sell'; stock: string; shares: number };
export type PlayMove = { kind: 'Pass' } | { kind: 'Card'; card: string; aim: CardAim };
export type PlaceMove = { kind: 'Pass' } | { kind: 'Plant'; item: ItemKind; tile: number };

export type AiMove =
  | { kind: 'Decide'; action: Decision }
  | { kind: 'Score'; game: MinigameKind; score: number }
  | { kind: 'Ticket' }
  | { kind: 'Bid'; what: BidMove }
  | { kind: 'Gate'; move: PassiveMove }
  | { kind: 'Teller'; move: TellerMove }
  | { kind: 'Trade'; move: TradeMove }
  | { kind: 'Play'; move: PlayMove }
  | { kind: 'Place'; move: PlaceMove }
  | { kind: 'RemoteBuild'; land: number }
  | { kind: 'Build'; land: number; facility: BuildingKind }
  | { kind: 'Buy'; card: string }
  | { kind: 'Cast'; spell: MagicSpell }
  | { kind: 'Bail'; target: Entity };

/** 打了分的格子里，决定「要办的那件事」长什么样。 */
type ScoredMove = Exclude<AiMove, { kind: 'Score' }>;

// ===== 候选表 =====

/**
 * 候选表：**被拒的候选不进表**（付不起、不够格、神挡着），不许写成负分。
 * `add` 的顺序就是平局次序（JS `Array.sort` 稳定）。
 */
export class Candidates {
  private readonly items: [number, ScoredMove][] = [];

  add(score: number, mv: ScoredMove): void {
    this.items.push([score, mv]);
  }

  /** 有没有 >0 分的真动作。 */
  hasMove(): boolean {
    return this.items.some(([score]) => score > 0);
  }

  /** 稳定排序取第一名；`fumble` 且有两名时取第二名（第二名可能是 0 分的基准）。 */
  take(fumble: boolean): ScoredMove | undefined {
    if (this.items.length === 0) return undefined;
    const sorted = [...this.items].sort((a, b) => b[0] - a[0]);
    const at = fumble && sorted.length > 1 ? 1 : 0;
    return sorted[at]?.[1];
  }
}

// ===== 纯读数 =====

/** 街头收租按「回本倍数」定价：租得越贵，同样的加成越值钱。 */
export function leverage(build: number): number {
  return 4 + 24 * build;
}

/** 一笔投入的净价：回本时 0，贵一倍为负，街租叠加为正。 */
export function plotValue(uplift: number, cost: number, lev: number): number {
  return uplift * lev - cost;
}

/** 掷骰能走到的那一段里，第 `d` 步被踩中的概率（越近越高）。 */
export function hitChance(reach: number, d: number): number {
  return (reach - d + 1) / (reach + 1);
}

type ItemUse = { kind: 'NotYet' } | { kind: 'Mine'; days: number } | { kind: 'Roadblock' };

/** 这件道具往别人脚下放值不值；`NotYet` 是不往别人头上落的那些。 */
export function itemUse(item: ItemKind): ItemUse {
  switch (item) {
    case 'Roadblock':
      return { kind: 'Roadblock' };
    case 'Mine':
      return { kind: 'Mine', days: MINE_HOSPITAL_DAYS };
    case 'RobotDoll':
    case 'TimeBomb':
    case 'Motorbike':
    case 'Car':
    case 'Missile':
    case 'RemoteDice':
    case 'RobotWorker':
    case 'TimeMachine':
    case 'Teleporter':
    case 'Bulldozer':
    case 'Nuke':
      return { kind: 'NotYet' };
    default: {
      const never: never = item;
      throw new Error(`unknown item ${String(never)}`);
    }
  }
}

type CardUse =
  | { kind: 'Grab' }
  | { kind: 'Status'; status: LandStatus }
  | { kind: 'Detain' }
  | { kind: 'Stay' }
  | { kind: 'Slow'; turns: number }
  | { kind: 'Turn' }
  | { kind: 'Share'; scope: 'pair' | 'all' }
  | { kind: 'NotYet' };

/** 卡面效果 → AI 认的那几路。**穷尽**：新增一种效果时编译器在这里响。 */
export function cardUse(effect: CardEffect): CardUse {
  switch (effect.action) {
    case 'buy_land':
      return { kind: 'Grab' };
    case 'land_status':
      switch (effect.status) {
        case 'price_hike':
          return { kind: 'Status', status: 'PriceHike' };
        case 'price_drop':
          return { kind: 'Status', status: 'PriceDrop' };
        case 'sealed':
          return { kind: 'Status', status: 'Sealed' };
        default: {
          const never: never = effect.status;
          throw new Error(`unknown land status ${String(never)}`);
        }
      }
    case 'detain':
      return { kind: 'Detain' };
    case 'stay':
      return { kind: 'Stay' };
    case 'move_cap':
      return { kind: 'Slow', turns: Math.max(1, effect.turns) };
    case 'reverse':
      return { kind: 'Turn' };
    case 'share_cash':
      return { kind: 'Share', scope: effect.scope };
    case 'add_cash':
    case 'deduct_cash':
    case 'auction':
    case 'summon_god':
    case 'banish_god':
    case 'levy':
    case 'release':
    case 'suspend':
    case 'damage':
    case 'bank_reject':
    case 'exchange_land':
    case 'exchange_building':
    case 'rebuild':
    case 'angel':
    case 'demon':
    case 'monster':
    case 'demolish':
    case 'steal':
    case 'hibernate':
    case 'sleepwalk':
    case 'stock_limit':
    case 'ally':
    case 'extend_detention':
    case 'own_demolish':
    case 'own_expropriate':
    case 'add_loan':
    case 'steal_deposit':
    case 'take_card':
    case 'stock_forfeit':
    case 'sell_stocks':
    case 'lose_mount':
    case 'liquidate':
    case 'savings_dividend':
    case 'alien_attack':
    case 'stock_shock':
    case 'stock_halt':
    case 'stock_resume':
    case 'company_jail':
    case 'company_earnings':
    case 'company_boost':
      return { kind: 'NotYet' };
    default: {
      const never: never = effect;
      throw new Error(`unknown card effect ${String(never)}`);
    }
  }
}

/**
 * 不打分的那份答案：对 **15 个 `Pending` 变体穷尽**。
 *
 * 穷尽只在这里，所以「AI 会不会把回合机挂死」那张编译期网不会因为 `decide` 新增一臂而漏；
 * `decide` 里少写一臂只是「还没学会」，不是「会停住」。
 */
export function greedy(about: Pending, rules: GameRules): AiMove {
  switch (about.kind) {
    case 'Buy':
    case 'Upgrade':
      return { kind: 'Decide', action: 'Accept' };
    case 'Minigame':
      // 成绩要先过零分线：0 分与「没成绩」在规则层不是一回事
      return { kind: 'Score', game: about.game, score: Math.floor(rules.payoutOf(about.game).perfect / 2) };
    case 'Lottery':
      return { kind: 'Ticket' };
    case 'Auction':
      return { kind: 'Bid', what: 'Raise' };
    case 'Passive':
      return { kind: 'Gate', move: { kind: 'Decline' } };
    case 'MagicSpell':
    case 'RentNotice':
    case 'Card':
    case 'BankTeller':
    case 'Shop':
    case 'RemoteBuild':
    case 'Build':
    case 'BlessBuild':
    case 'Bail':
      return { kind: 'Decide', action: 'Acknowledge' };
    default: {
      const never: never = about;
      throw new Error(`unknown pending ${JSON.stringify(never)}`);
    }
  }
}

// ===== 世界读取与打分 =====

/** 查这个座位是不是电脑；查不到（或 `Controller.human()`）＝人类。 */
export function profileOf(w: World, player: Entity): AiProfile | null {
  return w.get(player, Controller)?.profile ?? null;
}

function turnOf(w: World): number {
  return w.res(GameSession).turnCount;
}

function sameErrand(e: { player: Entity; turn: number } | null, player: Entity, turn: number): boolean {
  return e !== null && e.player === player && e.turn === turn;
}

/** 停一拍：把下一次动手时刻推到 `elapsed + gap`。 */
function charge(w: World): void {
  const gap = w.res(AiCadence).gap(w.res(Rng));
  w.res(AiClock).readyAt = w.res(Time).elapsed + gap;
}

/** 手滑：只有真的要办事时才抽这一流。 */
function fumble(w: World, profile: AiProfile): boolean {
  return w.res(Rng).pickAi() < profile.fumble;
}

/**
 * 拍卖出价上限的三段算术（07 §3.3(9) / `fcn_00439f0d`）：
 *
 * ```
 * r        = 0.5 + rand()/32767 × 0.3              （0.5–0.8）
 * 稀缺系数 = 6 − 4 × (无主地数 / 总地数)
 * 估值 v   = trunc(((等级 >> 1) + 1 + 同名街道自有地数) × 起拍价 × PI × 稀缺系数 × r)
 * 封顶     = trunc(地价 × PI × (3 + rand()/65536))
 * 上限     = min(v, 封顶, 现金)
 * ```
 *
 * 拆成纯函数是为了让用例能逐条钉住这几个数 —— 竞价公式错一位，
 * 「电脑为什么不出价」这种症状在局面上根本看不出来。
 */
export interface AuctionNumbers {
  /** 稀缺系数 = 6 − 4 × (无主地数 / 总地数) */
  scarcity: number;
  /** 估值 v */
  value: number;
  /** 封顶 */
  cap: number;
}

export function auctionNumbers(args: {
  /** 这一块地的等级 */
  level: number;
  /** 同名街道自有地数 */
  same: number;
  /** 起拍价（已过物价） */
  opening: number;
  /** 地价（未过物价） */
  price: number;
  /** 物价指数 */
  pi: number;
  /** 同类地里的无主块数 */
  free: number;
  /** 同类地的总块数 */
  total: number;
  /** rand()/32767 × 0.3 + 0.5 */
  r: number;
  /** rand()/65536 */
  capRand: number;
}): AuctionNumbers {
  const scarcity = 6 - (4 * args.free) / Math.max(1, args.total);
  const value = Math.trunc(
    ((args.level >> 1) + 1 + args.same) * args.opening * args.pi * scarcity * args.r,
  );
  const cap = Math.trunc(args.price * args.pi * (3 + args.capRand));
  return { scarcity, value, cap };
}

/** 出价上限 = min(估值, 封顶, 现金)。 */
export function auctionCeiling(n: AuctionNumbers, cash: number): number {
  return Math.min(n.value, n.cap, cash);
}

/** 读世界、写候选表。一条规则一条读数，不在 system 里各写一遍。 */
class AiHand {
  constructor(private readonly w: World) {}

  private get ledger(): Ledger {
    return this.w.res(Ledger);
  }

  private get board(): BoardDef {
    return this.w.res(ActiveBoard).def;
  }

  private get rules(): GameRules {
    return this.w.res(GameRules);
  }

  private get session(): GameSession {
    return this.w.res(GameSession);
  }

  // ----- 基础读数 -----

  /** 别人名下最贵一笔租金 + 自己押着的地赎回款：明天不办任何事也要付得起的钱（贷款不计息）。 */
  reserve(subject: Entity): number {
    const me = this.ledger.idOf(subject);
    if (me === undefined) return 0;
    let worst = 0;
    for (const v of this.ledger.views()) {
      if (v.owner === null || v.owner === me) continue;
      const paid = this.ledger.quoted({ kind: 'Rent', land: v.id }, subject, this.ledger.rentOf(v.id));
      if (paid > worst) worst = paid;
    }
    let redeem = 0;
    for (const v of this.ledger.views()) {
      if (v.owner === me && v.mortgaged) redeem += this.ledger.redeemCostOf(v.id) ?? 0;
    }
    return worst + redeem;
  }

  /** 保命线：越高越敢把现金压进房子；随物价指数折。 */
  safetyLine(profile: AiProfile): number {
    const base = Math.round(2000 + 20000 * (1 - profile.buy) ** 2);
    return scale(base, this.session.priceIndex);
  }

  keep(subject: Entity, profile: AiProfile): number {
    return Math.max(this.reserve(subject), this.safetyLine(profile));
  }

  /** 花完这一笔，明天还活得下去吗。 */
  canAfford(subject: Entity, profile: AiProfile, cost: number): boolean {
    const cash = this.ledger.balance(subject);
    if (cash < cost) return false;
    return cash + this.ledger.bankOf(subject).deposit - cost >= this.keep(subject, profile);
  }

  /** 要补到多少钱才过夜：留底之外还差多少。 */
  target(subject: Entity, profile: AiProfile): number {
    return Math.floor(this.reserve(subject) * (2 - profile.debt));
  }

  /** 还有没有无主的地 —— 有主的地一块都不剩才轮到股票。 */
  landLeft(): boolean {
    return this.ledger.views().some((v) => v.owner === null);
  }

  marketOpen(): boolean {
    return marketHaltNow(this.w.res(HolidaySet), this.session, this.w.res(MarketClock).tick).kind === 'Open';
  }

  /** 其他活着的座位，按座位号升序（平局次序）。 */
  foes(subject: Entity): Entity[] {
    return this.ledger
      .solvent()
      .filter(([e]) => e !== subject)
      .sort((a, b) => a[1] - b[1])
      .map(([e]) => e);
  }

  /** 这个玩家名下的地一轮租（按他当收款人算）。 */
  rentSum(payer: Entity, owner: Entity): number {
    const id = this.ledger.idOf(owner);
    if (id === undefined) return 0;
    let sum = 0;
    for (const v of this.ledger.views()) {
      if (v.owner !== id) continue;
      sum += this.ledger.quoted({ kind: 'Rent', land: v.id }, payer, this.ledger.rentOf(v.id));
    }
    return sum;
  }

  private rentWith(subject: Entity, land: number, change: (v: LandView) => void): number {
    const views = this.ledger.views();
    const v = views.find((x) => x.id === land);
    if (!v) return 0;
    change(v);
    const nominal = calculateRent(this.board, v, views, this.rules);
    return this.ledger.quoted({ kind: 'Rent', land }, subject, nominal);
  }

  /** 假定这块地已经是我的，一轮收多少。 */
  rentIfMine(subject: Entity, land: number): number {
    const me = this.ledger.idOf(subject);
    if (me === undefined) return 0;
    return this.rentWith(subject, land, (v) => {
      v.owner = me;
      v.mortgaged = false;
      v.ownerDetained = false;
      v.ownerDetention = null;
      v.ownerGod = null;
    });
  }

  /** 假定这块地赎回之后，一轮收多少。 */
  rentIfFree(subject: Entity, land: number): number {
    return this.rentWith(subject, land, (v) => {
      v.mortgaged = false;
    });
  }

  private facilityKind(land: number): BuildingKind | undefined {
    const e = this.ledger.landEntity(land);
    return e === undefined ? undefined : this.w.get(e, Facility)?.kind;
  }

  /** 一次访问设施的平均收费（三原型各按期望值折；功能型没有尺 → 0）。 */
  private visitFee(land: number, kind: BuildingKind): number {
    const proto = protoOf(this.board.facilityFee(land, kind));
    if (!proto) return 0;
    switch (proto.kind) {
      case 'RandomAmount': {
        if (proto.tiers.length === 0) return 0;
        return proto.tiers.reduce((a, b) => a + b, 0) / proto.tiers.length;
      }
      case 'RandomStay':
        return (proto.perDay * (proto.sides + 1)) / 2;
      case 'PerStep': {
        const share = proto.requiresMount ? this.vehicleShare() : 1;
        return (proto.rate * (DIE_FACES + 1) * share) / 2;
      }
      case 'Functional':
        return 0;
      default: {
        const never: never = proto;
        throw new Error(`unknown fee prototype ${String(never)}`);
      }
    }
  }

  private vehicleShare(): number {
    const alive = this.ledger.solvent();
    if (alive.length === 0) return 0;
    const riding = alive.filter(([e]) => this.w.get(e, Mount)?.isVehicle() === true).length;
    return riding / alive.length;
  }

  /** 这次落脚落到这块地值多少（正数＝好事）。 */
  landingValue(tile: number, subject: Entity): number {
    const def = this.board.landForTile(tile);
    if (!def) return 0;
    const view = this.ledger.view(def.id);
    if (!view) return 0;
    const me = this.ledger.idOf(subject);
    if (me === undefined) return 0;
    if (view.owner === null) {
      return this.ledger.buyPrice(subject, def.id) === undefined ? 0 : this.rentIfMine(subject, def.id);
    }
    if (view.owner === me) {
      if (view.mortgaged || view.status === 'Sealed') return 0;
      if (def.landType === 'commercial') {
        if (this.facilityKind(def.id) !== undefined) return 0;
        let best = 0;
        for (const kind of BUILDING_KINDS) best = Math.max(best, this.visitFee(def.id, kind));
        return best;
      }
      const uplift = this.upgradeUplift(subject, def.id, false);
      return uplift ? uplift[1] : 0;
    }
    const kind = this.facilityKind(def.id);
    if (kind !== undefined) return -this.visitFee(def.id, kind);
    if (view.mortgaged || view.status === 'Sealed') return 0;
    return -this.ledger.quoted({ kind: 'Rent', land: def.id }, subject, this.ledger.rentOf(def.id));
  }

  private stepTo(tile: number, steps: number, sign: number): number {
    return this.board.wrapped(tile + sign * steps);
  }

  private reachOf(player: Entity): number {
    const mount = this.w.get(player, Mount);
    return (mount?.dice() ?? 1) * DIE_FACES;
  }

  private headingOf(player: Entity): number {
    return this.w.get(player, Heading)?.sign() ?? 1;
  }

  /** 自己这一掷会踩到的所有格。 */
  private ahead(subject: Entity): number[] {
    const pos = this.w.get(subject, TokenPosition);
    if (!pos) return [];
    const sign = this.headingOf(subject);
    const reach = this.reachOf(subject);
    const out: number[] = [];
    for (let d = 1; d <= reach; d++) out.push(this.stepTo(pos.tile, d, sign));
    return out;
  }

  private inMyWay(subject: Entity, tile: number): boolean {
    return this.ahead(subject).includes(tile);
  }

  /** 别人踩到这一格要交多少（收不上钱就是 null）。 */
  private tollAt(payer: Entity, tile: number): number | null {
    const def = this.board.landForTile(tile);
    if (!def) return null;
    const view = this.ledger.view(def.id);
    if (!view || view.owner === null || view.owner === this.ledger.idOf(payer)) return null;
    const paid = this.ledger.quoted({ kind: 'Rent', land: def.id }, payer, this.ledger.rentOf(def.id));
    return paid > 0 ? paid : null;
  }

  // ----- 出价与升级 -----

  /**
   * 加盖的净价：`[实付, 收费增量]`；办不成返回 `undefined`。
   *
   * 商业设施只看自己那一块：加油站／公园没有第二级，封顶按设施类别定；
   * 增量是「升一级多收一份基础服务费」（收费按等级线性乘）。
   */
  upgradeUplift(subject: Entity, land: number, free: boolean): [number, number] | undefined {
    const me = this.ledger.idOf(subject);
    if (me === undefined) return undefined;
    const view = this.ledger.view(land);
    const def = this.board.land(land);
    if (!view || !def) return undefined;
    if (view.owner !== me || view.mortgaged || view.status === 'Sealed') return undefined;
    if (this.ledger.deniedGod(subject) !== undefined) return undefined;
    // 原版 02 §3.2：付费加盖每趟停留只许 1 级（免费入口 `free` 不占名额）
    const ctx = { upgradedThisStay: !free && this.ledger.paidUpgradedInStay(subject) };
    if (def.landType === 'commercial') {
      const kind = this.ledger.facilityOf(land);
      if (kind === undefined || !facilityUpgradable(kind)) return undefined;
      const cap = FACILITY_MAX_LEVEL[kind];
      if (view.level >= cap) return undefined;
      const cost = free ? 0 : this.ledger.quoted({ kind: 'Upgrade', land }, subject, def.upgradeCost);
      if (!canUpgradeFacility(view, me, cost, this.ledger.balance(subject), cap, ctx)) return undefined;
      return [cost, this.visitFee(land, kind)];
    }
    if (view.level >= this.rules.maxBuildingLevel) return undefined;
    const cost = free ? 0 : this.ledger.quoted({ kind: 'Upgrade', land }, subject, def.upgradeCost);
    const views = this.ledger.views();
    if (!canUpgrade(view, me, cost, this.ledger.balance(subject), this.rules, ctx)) return undefined;
    const now = this.ledger.quoted({ kind: 'Rent', land }, subject, this.ledger.rentOf(land));
    const at = views.findIndex((v) => v.id === land);
    const laterView = { ...views[at]!, level: views[at]!.level + 1 };
    const later = this.ledger.quoted(
      { kind: 'Rent', land },
      subject,
      calculateRent(this.board, laterView, views.map((v) => (v.id === land ? laterView : v)), this.rules),
    );
    return [cost, later - now];
  }

  // ----- 11 张打分表 -----

  /**
   * 买地（07 §3.3(1) / 02 §12.1）：
   *
   * ```
   * 保底 = min(trunc(初始资金 × 0.05), 7000) × PI
   * 买   ⇔ 现金 + 存款 − 价格 > 保底
   * ```
   *
   * 这条判据**不看性格、不随机**（原版 `fcn_0041d7d4` 就是这一句），
   * 所以性格那条保命线不再叠加在这里 —— 它留在加盖、埋物与出牌上。
   * 另一个前置条件照旧：钱要**用现金**付（现金不够就根本不会成交）。
   */
  buyTable(subject: Entity, _profile: AiProfile, land: number): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Decide', action: 'Decline' });
    const price = this.ledger.buyPrice(subject, land);
    if (price === undefined) return table;
    if (this.ledger.balance(subject) < price) return table;
    const reserve = Math.min(Math.trunc(this.rules.startCash * 0.05), 7000) * this.session.priceIndex;
    const left = this.ledger.balance(subject) + this.ledger.bankOf(subject).deposit - price;
    if (left > reserve) table.add(1, { kind: 'Decide', action: 'Accept' });
    return table;
  }

  /**
   * 原版 02 §3.2 / §12.2：电脑只要现金 ≥ 费用就**一定**加盖 —— 没有保留资金判断，也不算回本。
   * 只有现金不够（或判据表拒了）才回 Decline。
   */
  upgradeTable(subject: Entity, _profile: AiProfile, land: number): Candidates {
    const table = new Candidates();
    const uplift = this.upgradeUplift(subject, land, false);
    if (uplift && this.ledger.balance(subject) >= uplift[0]) {
      table.add(1, { kind: 'Decide', action: 'Accept' });
      return table;
    }
    table.add(0, { kind: 'Decide', action: 'Decline' });
    return table;
  }

  tellerTable(subject: Entity, profile: AiProfile): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Teller', move: { kind: 'Idle' } });
    // 拒绝往来：柜台整趟不受理，电脑也不办任何一笔（到期强制扣款由回合开始照常办）
    if (this.ledger.bankRejected(subject)) return table;
    if (sameErrand(this.w.res(AiErrands).banked, subject, turnOf(this.w))) return table;
    const cash = this.ledger.balance(subject);
    const target = this.target(subject, profile);
    const bank = this.ledger.bankOf(subject);
    const me = this.ledger.idOf(subject);
    if (me === undefined) return table;

    // 现金见底先把自己的存款取出来：开局对半分后存款不再是死钱
    const cashFloor = Math.max(this.keep(subject, profile), Math.floor(this.rules.startCash / 2));
    const topUp = Math.min(bank.deposit, cashFloor - cash);
    if (topUp > 0) table.add(1, { kind: 'Teller', move: { kind: 'Withdraw', amount: topUp } });

    // 缺钱：只在这一档性格肯动身家时借/押
    const gap = Math.max(target - cash, 0);
    if (gap > 0 && profile.debt >= LIQUIDIZE) {
      const max = calcMaxLoan(this.ledger.assetsOf(subject));
      const headroom = max - bank.loan;
      const want = Math.min(gap, Math.floor(headroom * profile.debt));
      // 暂停放款时电脑不借款（ATM 提款不受此限，见 bankOpDeny）
      if (want > 0 && !this.ledger.lendingHalted(subject)) {
        const planned = loanPlan(want, bank.loan, max);
        if (planned !== undefined) table.add(1, { kind: 'Teller', move: { kind: 'Borrow', amount: planned } });
      }
      const pawn = this.pickPawn(subject, gap);
      if (pawn !== null) table.add(1, { kind: 'Teller', move: { kind: 'Mortgage', land: pawn } });
    }

    // 余钱：贷款不计息，还贷的分数取实还额（还清后当月恢复存款月息），赎回的分数是「重新收得到的租」
    const surplus = Math.max(cash - target, 0);
    if (surplus > 0 && bank.loan > 0) {
      const planned = repayPlan(surplus, cash, bank.deposit, bank.loan);
      if (planned !== undefined) {
        table.add(planned.paid, { kind: 'Teller', move: { kind: 'Repay', amount: planned.paid } });
      }
    }
    for (const { land, view } of counterPlots(this.ledger, subject)) {
      if (!view.mortgaged) continue;
      const facts = readMortgageFacts(this.ledger, subject, land, true);
      if (mortgageOpAllowed('Redeem', facts) !== undefined) continue;
      table.add(Math.max(0, this.rentIfFree(subject, land)), { kind: 'Teller', move: { kind: 'Redeem', land } });
    }
    return table;
  }

  /** 押哪一块：够补缺口的里面挑升得最少的那块；不够就挑押得最多的一块。 */
  private pickPawn(subject: Entity, gap: number): number | null {
    let fits: { land: number; gave: number } | null = null;
    let least: { land: number; gave: number } | null = null;
    for (const { land, view } of counterPlots(this.ledger, subject)) {
      if (view.mortgaged) continue;
      const facts = readMortgageFacts(this.ledger, subject, land, false);
      if (mortgageOpAllowed('Take', facts) !== undefined) continue;
      const gave = mortgageCashout(this.board, view, this.rules);
      if (gave <= 0) continue;
      if (gave >= gap && (fits === null || gave < fits.gave)) fits = { land, gave };
      if (least === null || gave > least.gave) least = { land, gave };
    }
    return fits?.land ?? least?.land ?? null;
  }

  remoteBuildTable(subject: Entity, profile: AiProfile): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Decide', action: 'Acknowledge' });
    if (sameErrand(this.w.res(AiErrands).built, subject, turnOf(this.w))) return table;
    const free = chairmanOf(this.ledger, BUILD_STOCK) === subject;
    const me = this.ledger.idOf(subject);
    if (me === undefined) return table;
    for (const v of [...this.ledger.views()].sort((a, b) => a.id - b.id)) {
      if (v.owner !== me) continue;
      const uplift = this.upgradeUplift(subject, v.id, free);
      if (!uplift) continue;
      const [cost, delta] = uplift;
      if (!free && !this.canAfford(subject, profile, cost)) continue;
      table.add(plotValue(delta, cost, leverage(profile.build)), { kind: 'RemoteBuild', land: v.id });
    }
    return table;
  }

  /**
   * 建设窗口（P10c）：五类设施同价，挑的是**访客会被收多少**。研究所与公园没有这把尺，
   * 恒为 0 分，上不了桌。设施收的是别人的钱 —— `harm` 不够的座位不往自家地上架收银台。
   * 已经动过土的那一回合表上只剩「先不建」：窗口办完照开，`Acknowledge` 才关。
   */
  buildTable(subject: Entity, profile: AiProfile, land: number): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Decide', action: 'Acknowledge' });
    if (sameErrand(this.w.res(AiErrands).built, subject, turnOf(this.w))) return table;
    if (profile.harm < HARM_START) return table;
    for (const kind of BUILDING_KINDS) {
      const probe = this.ledger.buildProbe(subject, land, kind);
      if ('deny' in probe) continue;
      if (!this.canAfford(subject, profile, probe.cost)) continue;
      const fee = this.visitFee(land, kind);
      if (fee <= 0) continue;
      table.add(fee * profile.harm, { kind: 'Build', land, facility: kind });
    }
    return table;
  }

  /** 天使的免费选型窗：同一把尺，不问现金也不问归属（判据换成 `blessProbe`）。 */
  blessBuildTable(subject: Entity, profile: AiProfile, land: number): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Decide', action: 'Acknowledge' });
    if (sameErrand(this.w.res(AiErrands).built, subject, turnOf(this.w))) return table;
    if (profile.harm < HARM_START) return table;
    for (const kind of BUILDING_KINDS) {
      if (this.ledger.blessProbe(land, kind) !== undefined) continue;
      const fee = this.visitFee(land, kind);
      if (fee <= 0) continue;
      table.add(fee * profile.harm, { kind: 'Build', land, facility: kind });
    }
    return table;
  }

  /**
   * 电脑的出价上限（07 §3.3(9) / `fcn_00439f0d`）：
   *
   * 算术本身在模块级的 `auctionNumbers` / `auctionCeiling`（纯函数，用例直接钉它）。
   * 两个随机数都走 AI 那条子流（「AI 想了多久」不该改变骰子与牌序）。
   */
  bidCeiling(subject: Entity, lot: Lot): number {
    const def = this.board.land(lot.land);
    if (!def) return 0;
    const pi = this.session.priceIndex;
    const level = this.ledger.view(lot.land)?.level ?? 0;
    const commercial = def.landType === 'commercial';
    // 稀缺系数按**同一类地**算：住宅看住宅，设施看设施（重制版也是这么分的）
    const kin = this.ledger
      .views()
      .filter((v) => (this.board.land(v.id)?.landType === 'commercial') === commercial);
    const free = kin.filter((v) => v.owner === null).length;
    // 同名街道自有地数（设施不参与那一项）
    const me = this.ledger.idOf(subject);
    const same =
      commercial || me === undefined
        ? 0
        : kin.filter((v) => v.owner === me && v.group === def.group).length;
    const numbers = auctionNumbers({
      level,
      same,
      opening: lot.opening,
      price: def.price,
      pi,
      free,
      total: kin.length,
      r: 0.5 + this.w.res(Rng).pickAi() * 0.3,
      capRand: this.w.res(Rng).pickAi(),
    });
    return auctionCeiling(numbers, this.ledger.balance(subject));
  }

  bidTable(subject: Entity, _profile: AiProfile): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Bid', what: 'Withdraw' });
    const lot = this.w.res(Auction).lot;
    if (!lot || lot.bidder() !== subject) return table;
    const ceiling = this.bidCeiling(subject, lot);
    const needed = lot.nextAmount();
    if (needed <= ceiling && this.ledger.balance(subject) >= needed) {
      table.add(ceiling - needed, { kind: 'Bid', what: 'Raise' });
    }
    return table;
  }

  /** 第一个没人拿的号（从上次开奖号往后转一圈）。 */
  lotteryNumber(subject: Entity): number | null {
    const numbers = this.rules.lotteryNumbers;
    if (numbers <= 0) return null;
    const last = this.w.res(Jackpot).lastDraw ?? 1;
    const start = Math.min(Math.max(last, 1), numbers);
    const mine = this.w.get(subject, LotteryTickets);
    for (let step = 0; step < numbers; step++) {
      const n = ((start - 1 + step) % numbers) + 1;
      if (mine?.holds(n)) continue;
      let taken = false;
      for (const [holder, tickets] of this.w.q1(LotteryTickets)) {
        if (holder === subject || !tickets.holds(n)) continue;
        if (!this.ledger.isBankrupt(holder)) {
          taken = true;
          break;
        }
      }
      if (!taken) return n;
    }
    return null;
  }

  lotteryTable(subject: Entity, profile: AiProfile): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Decide', action: 'Acknowledge' });
    const number = this.lotteryNumber(subject);
    if (number !== null && this.canAfford(subject, profile, this.rules.ticketPrice)) table.add(1, { kind: 'Ticket' });
    return table;
  }

  /**
   * 魔法屋的十二道法术（06 §6.1 步骤 2）。
   *
   * 原版的电脑只有两条路：
   * - **自己在名单里** → 固定 6 号「得一张卡片」（自己挨这一道，先抓张牌）；
   * - **否则** → 在 0..5、7..10 号里抽：6 号与 11 号电脑**永不选**（原版 `rand()%11`，
   *   抽到 6 改 7），7 号的概率因此约 2/11。
   *
   * 性格（`profile.harm`）只在这条原版允许的范围里调权重 —— 《暴富》要电脑「按性格选」，
   * 但不许它挑原版挑不到的那两道。
   *
   * 电脑**不读名单里的别人**：它只问「我在不在名单里」（原版也只问这一句）。
   */
  spellTable(subject: Entity, profile: AiProfile): Candidates {
    const table = new Candidates();
    const draft = this.w.res(MagicRitual).draft;
    const inList = draft !== null && draft[1].includes(subject);
    if (inList) {
      table.add(1, { kind: 'Cast', spell: 'GainCard' });
      return table;
    }
    for (const spell of MAGIC_SPELLS) {
      if (spell === 'GainCard' || spell === 'AuctionHere') continue;
      // 7 号（向后转）在原版里是双倍权重：`rand()%11` 抽到 6 改 7
      const boost = spell === 'TurnBack' ? 2 : 1;
      table.add(blindWeight(spell, profile.harm) * boost, { kind: 'Cast', spell });
    }
    return table;
  }

  /**
   * 百货（P14d④d）：买一张**今天就用得上**的卡。
   *
   * 判据借的是出牌那张表（`cardAims`）——「这张卡现在值多少分」比任何标价都准：
   * 同一条式子决定他会不会打出去，于是「买了却永远不打」在结构上不会发生。
   * 点券除了百货与小游戏之外没有别的出口，所以价钱只当闸门（买得起），不当分数。
   *
   * 被动卡买不了：它们的价值是「被问到时省下多少」，而那张表要门上有事时才填得出来。
   */
  shopTable(subject: Entity, profile: AiProfile): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Decide', action: 'Acknowledge' });
    if (sameErrand(this.w.res(AiErrands).shopped, subject, turnOf(this.w))) return table;
    const points = this.ledger.points(subject);
    const set = this.w.res(ItemCards).set;
    const shelf: { card: string; def: CardDef; price: number }[] = [];
    for (const card of this.w.res(ShopStock).slots) {
      const def = set.find(card);
      if (!def || def.effects.length !== 1) continue;
      if (def.costPoints <= points) shelf.push({ card, def, price: def.costPoints });
    }
    // 同分时便宜的那张先摆上桌：候选表的并列由加入次序裁决
    shelf.sort((a, b) => a.price - b.price || (a.card < b.card ? -1 : a.card > b.card ? 1 : 0));
    for (const { card, def } of shelf) {
      const best = this.cardAims(subject, profile, def).reduce((at, [score]) => Math.max(at, score), 0);
      if (best > 0) table.add(best, { kind: 'Buy', card });
    }
    return table;
  }

  gateTable(subject: Entity, profile: AiProfile, ask: Ask, aff: Affair): Candidates {
    const table = new Candidates();
    const row = affairRow(aff);
    if (ask === 'Offset') {
      const budget = this.affairValue(subject, aff);
      const shiftWorth =
        shiftable(row) && holdsPassive(this.w, subject, 'shift') !== undefined
          ? this.shiftWorth(subject, profile, aff)
          : 0;
      table.add(budget + shiftWorth, { kind: 'Gate', move: { kind: 'Decline' } });
      if (budget > 0) table.add(budget, { kind: 'Gate', move: { kind: 'Use' } });
    } else {
      table.add(0, { kind: 'Gate', move: { kind: 'Decline' } });
      if (profile.harm >= HARM_START) {
        // 电脑的嫁祸对象（04 §2.6）：敌意值最高的那位；全都是 0 时，
        // 从「还在场上、且没被关着」的那些里随机挑一个
        const target = mostHostile(this.w, subject) ?? this.randomFoe(subject);
        if (target !== undefined) {
          table.add(this.affairValue(target, aff) * profile.harm, { kind: 'Gate', move: { kind: 'Shift', to: target } });
        }
      }
    }
    return table;
  }

  /**
   * 电脑的嫁祸对象在「敌意全是 0」时的兜底（04 §2.6）：
   * 从「仍在游戏、且不在饭店/消失/牢/院」的其他玩家里随机挑一个；一个都没有就不嫁祸。
   */
  private randomFoe(subject: Entity): Entity | undefined {
    const pool = this.foes(subject).filter((foe) => !this.ledger.detained(foe));
    if (pool.length === 0) return undefined;
    const at = this.w.res(Rng).pickAi();
    return pool[Math.min(pool.length - 1, Math.floor(at * pool.length))];
  }

  bailTable(subject: Entity, profile: AiProfile, place: DetentionPlace): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Decide', action: 'Acknowledge' });
    if (profile.harm >= HARM_START) return table;
    const points = this.ledger.points(subject);
    for (const [e] of this.w.q1(PlayerTag)) {
      if (e === subject || this.ledger.isBankrupt(e)) continue;
      const d = this.w.get(e, Detention);
      if (!d || d.place !== place) continue;
      if (this.rules.bailPoints > points) continue;
      table.add(1, { kind: 'Bail', target: e });
    }
    return table;
  }

  /** 这件事落在 `who` 头上值多少钱；只读既有的钱与租。 */
  private affairValue(who: Entity, aff: Affair): number {
    switch (aff.kind) {
      case 'Bill':
        return this.ledger.quoted(aff.charge.kind, who, aff.charge.base);
      case 'Event':
        return this.rentSum(who, who) * aff.turns;
      case 'Ritual': {
        const days = aff.spell === 'Jail' || aff.spell === 'Hospital' || aff.spell === 'Stay' ? MAGIC_DAYS : 0;
        return this.rentSum(who, who) * days;
      }
      default: {
        const never: never = aff;
        throw new Error(`unknown affair ${JSON.stringify(never)}`);
      }
    }
  }

  /** 推给别人的价钱：最挡路的那位要付的数 × 害意；乖宝宝不上桌。 */
  private shiftWorth(subject: Entity, profile: AiProfile, aff: Affair): number {
    if (profile.harm < HARM_START) return 0;
    let worst = 0;
    for (const foe of this.foes(subject)) worst = Math.max(worst, this.affairValue(foe, aff));
    return worst * profile.harm;
  }

  // ----- 出牌 / 埋物 / 理财 -----

  cardTable(subject: Entity, profile: AiProfile): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Play', move: { kind: 'Pass' } });
    const hand = this.w.get(subject, Hand);
    if (!hand) return table;
    const set = this.w.res(ItemCards).set;
    for (const id of hand.cards) {
      const def = set.find(id);
      if (!def || def.effects.length !== 1) continue;
      for (const [score, aim] of this.cardAims(subject, profile, def)) {
        table.add(score, { kind: 'Play', move: { kind: 'Card', card: id, aim } });
      }
    }
    return table;
  }

  private cardAims(subject: Entity, profile: AiProfile, def: CardDef): [number, CardAim][] {
    const use = cardUse(def.effects[0]!);
    switch (use.kind) {
      case 'Grab':
        return this.grabAims(subject, profile);
      case 'Status':
        return this.statusAims(subject, profile, use.status);
      case 'Detain':
        return this.detainAims(subject, profile);
      case 'Stay':
        return this.stayAims(subject, profile);
      case 'Slow':
        return this.slowAims(subject, use.turns);
      case 'Turn':
        return this.turnAims(subject);
      case 'Share': {
        // 均贫/均富是逆风翻盘牌：手里现金低于 2000×物价指数才考虑出手
        if (this.ledger.balance(subject) >= scale(this.rules.bigMoneyFloor, this.session.priceIndex)) return [];
        return use.scope === 'pair' ? this.pairShareAims(subject, profile) : this.allShareAims(subject);
      }
      case 'NotYet':
        return [];
      default: {
        const never: never = use;
        throw new Error(`unknown card use ${JSON.stringify(never)}`);
      }
    }
  }

  /** 购地卡：与买地同一把尺；把最贵的那块无主地变成我的。 */
  private grabAims(subject: Entity, _profile: AiProfile): [number, CardAim][] {
    let best: { score: number; land: number } | null = null;
    for (const v of [...this.ledger.views()].sort((a, b) => a.id - b.id)) {
      if (v.owner !== null) continue;
      const score = this.rentIfMine(subject, v.id);
      if (score <= 0) continue;
      if (best === null || score > best.score) best = { score, land: v.id };
    }
    return best ? [[best.score, { kind: 'Land', land: best.land }]] : [];
  }

  /** 涨价只盖自己的街；查封只盖别人的；跌价永远不上桌。 */
  private statusAims(subject: Entity, profile: AiProfile, status: LandStatus): [number, CardAim][] {
    if (status === 'PriceDrop') return [];
    if (status === 'Sealed' && profile.harm < HARM_START) return [];
    const me = this.ledger.idOf(subject);
    if (me === undefined) return [];
    const out: [number, CardAim][] = [];
    for (const v of [...this.ledger.views()].sort((a, b) => a.id - b.id)) {
      if (v.status === status) continue;
      const rent = this.ledger.rentOf(v.id);
      if (rent <= 0) continue;
      const mine = v.owner === me;
      if (status === 'PriceHike') {
        if (mine) out.push([rent * profile.build, { kind: 'Land', land: v.id }]);
      } else if (v.owner !== null && !mine) {
        out.push([rent * profile.harm, { kind: 'Land', land: v.id }]);
      }
    }
    return out;
  }

  /**
   * 陷害卡：原版挑的是**敌意值最高的那位**（04 §2.6 / 07 §3.3(10)）。
   *
   * 一个敌意都没有的时候才退回本作自己的尺（「挡在我前面最贵的那位」）。
   */
  private detainAims(subject: Entity, profile: AiProfile): [number, CardAim][] {
    if (profile.harm < HARM_START) return [];
    const out: [number, CardAim][] = [];
    const hated = mostHostile(this.w, subject);
    if (hated !== undefined && !this.ledger.detained(hated)) {
      const score = Math.max(1, Math.round(this.rentSum(subject, hated) * profile.harm));
      out.push([score, { kind: 'Player', player: hated }]);
      return out;
    }
    for (const foe of this.foes(subject)) {
      if (this.ledger.detained(foe)) continue;
      const value = this.rentSum(subject, foe) * profile.harm;
      if (value > 0) out.push([value, { kind: 'Player', player: foe }]);
    }
    return out;
  }

  /** 停留卡：把自己挪到收得到钱的那一格。TS 没有商业建设窗口，所以这里恒为空。 */
  private stayAims(_subject: Entity, _profile: AiProfile): [number, CardAim][] {
    return [];
  }

  /** 均贫卡：只挑手上现金比自己多的对手，分数按平分后能多拿多少算。 */
  private pairShareAims(subject: Entity, profile: AiProfile): [number, CardAim][] {
    const mine = this.ledger.balance(subject);
    const out: [number, CardAim][] = [];
    for (const foe of this.foes(subject)) {
      const gain = Math.floor((this.ledger.balance(foe) - mine) / 2);
      if (gain > 0) out.push([gain * Math.max(1, profile.harm), { kind: 'Player', player: foe }]);
    }
    return out;
  }

  /** 均富卡：不指定目标，只有全场平摊后自己现金变多才值得打。 */
  private allShareAims(subject: Entity): [number, CardAim][] {
    const alive = this.ledger.solvent().map(([p]) => p);
    if (alive.length < 2) return [];
    const total = alive.reduce((sum, p) => sum + this.ledger.balance(p), 0);
    const gain = Math.floor(total / alive.length) - this.ledger.balance(subject);
    return gain > 0 ? [[gain, null]] : [];
  }

  /** 乌龟卡：自己少走几步，把后面那一段值钱的路让出来。 */
  private slowAims(subject: Entity, turns: number): [number, CardAim][] {
    const pos = this.w.get(subject, TokenPosition);
    if (!pos) return [];
    const sign = this.headingOf(subject);
    let sum = 0;
    for (let d = 1; d <= turns; d++) sum += this.landingValue(this.stepTo(pos.tile, d, sign), subject);
    return sum > 0 ? [[sum, { kind: 'Player', player: subject }]] : [];
  }

  /** 转向卡：把「回去的那一段」换成「前进的那一段」。 */
  private turnAims(subject: Entity): [number, CardAim][] {
    const pos = this.w.get(subject, TokenPosition);
    if (!pos) return [];
    const sign = this.headingOf(subject);
    const reach = this.reachOf(subject);
    let gain = 0;
    for (let d = 1; d <= reach; d++) {
      const now = this.landingValue(this.stepTo(pos.tile, d, sign), subject);
      const flipped = this.landingValue(this.stepTo(pos.tile, d, -sign), subject);
      gain += flipped - now;
    }
    return gain > 0 ? [[gain, { kind: 'Player', player: subject }]] : [];
  }

  plantTable(subject: Entity, profile: AiProfile): Candidates {
    const table = new Candidates();
    table.add(0, { kind: 'Place', move: { kind: 'Pass' } });
    if (profile.harm < HARM_START) return table;
    const inv = this.w.get(subject, Inventory);
    if (!inv) return table;
    const def = this.board;
    for (const foe of this.foes(subject)) {
      if (this.ledger.detained(foe)) continue;
      const pos = this.w.get(foe, TokenPosition);
      if (!pos) continue;
      const sign = this.headingOf(foe);
      const reach = this.reachOf(foe);
      const income = this.rentSum(subject, foe) * profile.harm;
      for (const item of ITEM_KINDS) {
        const held = inv.count(item);
        if (held <= 0) continue;
        const use = itemUse(item);
        if (use.kind === 'NotYet') continue;
        let best: { score: number; tile: number } | null = null;
        for (let d = 1; d <= reach; d++) {
          const tile = this.stepTo(pos.tile, d, sign);
          if (placeDenied(item, held, tile >= 0 && tile < def.loopLen(), occupancyOnTile(this.w, tile) !== undefined, somebodyOnTile(this.w, tile)) !== undefined) {
            continue;
          }
          if (this.inMyWay(subject, tile)) continue;
          let value: number;
          if (use.kind === 'Mine') {
            value = income * use.days;
          } else {
            const toll = this.tollAt(foe, tile);
            if (toll === null) continue;
            value = toll * profile.harm;
          }
          if (value <= 0) continue;
          const score = value * hitChance(reach, d);
          if (best === null || score > best.score) best = { score, tile };
        }
        if (best) table.add(best.score, { kind: 'Place', move: { kind: 'Plant', item, tile: best.tile } });
      }
    }
    return table;
  }

  /** 回合前理财：补水位卖一只，闲钱多且没地可买时买一只跌下去的（买股走存款）。 */
  treasury(subject: Entity, profile: AiProfile): TradeMove | null {
    if (!this.marketOpen()) return null;
    const cash = this.ledger.balance(subject);
    const deposit = this.ledger.bankOf(subject).deposit;
    const target = this.target(subject, profile);
    if (cash < target) {
      if (profile.debt < LIQUIDIZE) return null;
      return this.sellPlan(subject, target - cash);
    }
    const spare = deposit - this.reserve(subject);
    if (spare > 0 && profile.stock >= STOCK_APPETITE && !this.landLeft()) return this.buyPlan(spare);
    return null;
  }

  private holdingsSorted(subject: Entity): [string, number][] {
    return [...this.ledger.holdingsOf(subject)].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }

  private sellPlan(subject: Entity, want: number): TradeMove | null {
    let left = want;
    let sold = 0;
    let stock = '';
    for (const [id, shares] of this.holdingsSorted(subject)) {
      if (left <= 0) break;
      const price = this.ledger.stockPrice(id);
      const n = Math.min(shares, Math.ceil(left / Math.max(price, 1)));
      if (n <= 0) continue;
      left -= n * price;
      if (n > sold) {
        sold = n;
        stock = id;
      }
    }
    return sold > 0 ? { kind: 'Sell', stock, shares: sold } : null;
  }

  private buyPlan(spare: number): TradeMove | null {
    let best: { id: string; price: number } | null = null;
    for (const [e, sid] of this.w.q1(StockId)) {
      const price = this.w.get(e, StockPrice)?.value;
      const history = this.w.get(e, PriceHistory);
      if (price === undefined || !history || history.prices.length === 0) continue;
      const mean = history.prices.reduce((a, b) => a + b, 0) / history.prices.length;
      if (mean <= 0 || price / mean > STOCK_DIP) continue;
      if (best === null || price < best.price || (price === best.price && sid.value < best.id)) {
        best = { id: sid.value, price };
      }
    }
    if (!best) return null;
    const shares = Math.floor(spare / best.price);
    return shares > 0 ? { kind: 'Buy', stock: best.id, shares } : null;
  }

  // ----- 决策与发消息 -----

  /** 打分只在会算账的 9 格上盖过 `greedy`，其余一律落回它。 */
  decide(subject: Entity, about: Pending, fumbled: boolean): AiMove {
    const profile = profileOf(this.w, subject);
    if (profile === null) return greedy(about, this.rules);
    let table: Candidates;
    switch (about.kind) {
      case 'Buy':
        table = this.buyTable(subject, profile, about.land);
        break;
      case 'Upgrade':
        table = this.upgradeTable(subject, profile, about.land);
        break;
      case 'BankTeller':
        table = this.tellerTable(subject, profile);
        break;
      case 'RemoteBuild':
        table = this.remoteBuildTable(subject, profile);
        break;
      case 'Build':
        table = this.buildTable(subject, profile, about.land);
        break;
      case 'BlessBuild':
        table = this.blessBuildTable(subject, profile, about.land);
        break;
      case 'Auction':
        table = this.bidTable(subject, profile);
        break;
      case 'Lottery':
        table = this.lotteryTable(subject, profile);
        break;
      case 'MagicSpell':
        table = this.spellTable(subject, profile);
        break;
      case 'Shop':
        table = this.shopTable(subject, profile);
        break;
      case 'Passive': {
        const gate = this.w.res(PassiveGate);
        const asking = gate.asking();
        const aff = gate.affair();
        if (!asking || asking[0] !== subject || !aff) return greedy(about, this.rules);
        table = this.gateTable(subject, profile, asking[1], aff);
        break;
      }
      case 'Bail':
        table = this.bailTable(subject, profile, about.place);
        break;
      default:
        return greedy(about, this.rules);
    }
    return table.take(fumbled) ?? greedy(about, this.rules);
  }

  /** 把答案落成**与真人按钮同一条**消息。返回是否真的发出。 */
  emit(subject: Entity, mv: AiMove): boolean {
    const w = this.w;
    const turn = turnOf(w);
    switch (mv.kind) {
      case 'Decide':
        w.send(Msg.DecisionChosen, { player: subject, action: mv.action });
        return true;
      case 'Score':
        w.send(Msg.MinigameResult, { player: subject, game: mv.game, score: mv.score, awarded: true });
        return true;
      case 'Ticket': {
        const number = this.lotteryNumber(subject);
        if (number !== null) w.send(Msg.BuyTicketRequested, { player: subject, number });
        w.send(Msg.DecisionChosen, { player: subject, action: 'Acknowledge' });
        return true;
      }
      case 'Bid': {
        const lot = w.res(Auction).lot;
        if (!lot || lot.bidder() !== subject) return false;
        const what: BidMove =
          mv.what === 'Raise' && this.ledger.balance(subject) < lot.nextAmount() ? 'Withdraw' : mv.what;
        w.send(Msg.AuctionMove, { player: subject, what });
        return true;
      }
      case 'Gate':
        w.send(Msg.PassiveAnswered, { player: subject, move: mv.move });
        return true;
      case 'Teller': {
        switch (mv.move.kind) {
          case 'Idle':
            w.send(Msg.DecisionChosen, { player: subject, action: 'Acknowledge' });
            break;
          case 'Withdraw':
            w.send(Msg.BankOpRequested, { player: subject, op: 'Withdraw', amount: mv.move.amount });
            break;
          case 'Borrow':
            w.send(Msg.BankOpRequested, { player: subject, op: 'Borrow', amount: mv.move.amount });
            break;
          case 'Repay':
            w.send(Msg.BankOpRequested, { player: subject, op: 'Repay', amount: mv.move.amount });
            break;
          case 'Mortgage':
            w.send(Msg.MortgageRequested, { player: subject, op: 'Take', land: mv.move.land });
            break;
          case 'Redeem':
            w.send(Msg.MortgageRequested, { player: subject, op: 'Redeem', land: mv.move.land });
            break;
          default: {
            const never: never = mv.move;
            throw new Error(`unknown teller move ${JSON.stringify(never)}`);
          }
        }
        if (mv.move.kind !== 'Idle') w.res(AiErrands).banked = { player: subject, turn };
        return true;
      }
      case 'Trade':
        w.send(Msg.StockTradeRequested, {
          player: subject,
          stock: mv.move.stock,
          side: mv.move.kind,
          shares: mv.move.shares,
        });
        w.res(AiErrands).rebalanced = { player: subject, turn };
        return true;
      case 'Play':
        if (mv.move.kind === 'Pass') return false;
        w.send(Msg.PlayCardRequested, { player: subject, card: mv.move.card, aim: mv.move.aim });
        w.res(AiErrands).playedCard = { player: subject, turn };
        return true;
      case 'Place':
        if (mv.move.kind === 'Pass') return false;
        w.send(Msg.PlaceItemRequested, { player: subject, item: mv.move.item, tile: mv.move.tile });
        w.res(AiErrands).planted = { player: subject, turn };
        return true;
      case 'RemoteBuild':
        w.send(Msg.RemoteUpgradeRequested, { player: subject, land: mv.land });
        w.res(AiErrands).built = { player: subject, turn };
        return true;
      case 'Build':
        w.send(Msg.BuildRequested, { player: subject, land: mv.land, kind: mv.facility });
        w.res(AiErrands).built = { player: subject, turn };
        return true;
      case 'Buy':
        w.send(Msg.ShopOpRequested, { player: subject, side: 'Buy', card: mv.card });
        w.res(AiErrands).shopped = { player: subject, turn };
        return true;
      case 'Cast':
        w.send(Msg.MagicSpellPicked, { player: subject, spell: mv.spell });
        return true;
      case 'Bail':
        w.send(Msg.BailRequested, { player: subject, target: mv.target });
        return true;
      default: {
        const never: never = mv;
        throw new Error(`unknown ai move ${JSON.stringify(never)}`);
      }
    }
  }
}

/**
 * 魔法屋的盲选权重：利己三道 `1-harm`，损人四道 `harm`，中性五道 `0.35`。
 *
 * 不读 `MagicRitual.draft` 里的**别人**：那份名单不上屏，AI 只问「我在不在名单里」
 * （见 `spellTable`）。
 */
function blindWeight(spell: MagicSpell, harm: number): number {
  switch (spell) {
    case 'GainCard':
    case 'BuildHere':
    case 'TurnBack':
      return 1 - harm;
    case 'Jail':
    case 'Hospital':
    case 'Demolish':
    case 'AuctionHere':
      return harm;
    case 'BankCash':
    case 'DrawFate':
    case 'SellCards':
    case 'SellItems':
    case 'Stay':
      return 0.35;
    default: {
      const never: never = spell;
      throw new Error(`unknown spell ${String(never)}`);
    }
  }
}

// ===== 两条 system =====

/** 轮到 AI：出牌 → 埋物 → 理财 → 掷骰/停留，**一步一帧**。 */
export const aiRollSystem: SysFn = (w) => {
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  // 拍卖会换人问；窗口挂着时这一步不该往前推
  if (w.res(PendingDecision).active() !== undefined) return;
  const profile = profileOf(w, current);
  if (profile === null) return;
  if (w.res(Time).elapsed < w.res(AiClock).readyAt) return;

  const hand = new AiHand(w);
  const errands = w.res(AiErrands);
  const turn = turnOf(w);

  // 1. 出牌 / 2. 埋东西：原版 07 §3.2 第 4 步 `rand() & 1` —— 为 1 试卡、为 0 试道具，
  // **每回合只试其中一种**。这一位抽一次就定了：抽到卡就不碰道具，抽到道具就不碰卡。
  if (!sameErrand(errands.tried, current, turn)) {
    const what = Math.floor(w.res(Rng).pickAi() * 2) === 1 ? 'Card' : 'Item';
    errands.tried = { player: current, turn, what };
    const table = what === 'Card' ? hand.cardTable(current, profile) : hand.plantTable(current, profile);
    if (table.hasMove()) {
      const mv = table.take(fumble(w, profile));
      const acted =
        mv !== undefined &&
        (what === 'Card'
          ? mv.kind === 'Play' && mv.move.kind === 'Card'
          : mv.kind === 'Place' && mv.move.kind === 'Plant');
      if (acted && mv !== undefined) {
        charge(w);
        hand.emit(current, mv);
        return;
      }
    }
  }

  // 3. 理财
  if (!sameErrand(errands.rebalanced, current, turn)) {
    const mv = hand.treasury(current, profile);
    if (mv !== null && !fumble(w, profile)) {
      charge(w);
      hand.emit(current, { kind: 'Trade', move: mv });
      return;
    }
    errands.rebalanced = { player: current, turn };
  }

  // 4. 掷骰 / 停留
  charge(w);
  if (w.get(current, StaySentence) !== undefined) {
    w.send(Msg.RequestStay, { player: current });
  } else {
    w.send(Msg.RequestRoll, { player: current, dice: 0 });
  }
};

/** 有人被挂着窗口：电脑座位自己答，人类座位一个字都不碰。 */
export const aiAnswerSystem: SysFn = (w) => {
  const active = w.res(PendingDecision).active();
  if (!active) return;
  const [subject, about] = active;
  const profile = profileOf(w, subject);
  // 人类座位的窗口留给 UI；这一行是「同一窗口两份回答」的分界线
  if (profile === null) return;
  if (w.res(Time).elapsed < w.res(AiClock).readyAt) return;
  // 门与窗口不同步的那一帧：门里问的不是他，就别答
  if (about.kind === 'Passive') {
    const asking = w.res(PassiveGate).asking();
    if (!asking || asking[0] !== subject) return;
  }
  charge(w);
  const hand = new AiHand(w);
  hand.emit(subject, hand.decide(subject, about, fumble(w, profile)));
};
