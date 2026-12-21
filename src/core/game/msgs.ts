/** 规则层消息：形状与 `game_core/src/msg.rs` 一一对应（字段名改驼峰）。 */
import { defineMessage } from '../ecs/messages';
import type { Entity } from '../ecs/world';
import type { LandId, Mount as MountName, TileIndex } from '../ids';
import type { CardBrief } from './cards';
import type { BuildingKind } from './board';
import type { UpgradeDeny } from './economy';
import type { God, GodExit } from './gods';
import type { HaltCause } from './occupancy';
import type { DetentionPlace, VillainKind } from './player';
import type { PassiveEvent } from './passive';
import type { ItemKind } from './items';
import type { MinigameKind } from './rules';
import type { NewsScope } from './news';
import type { Institution } from './session';
import type { MagicSpell } from './magic';

export interface TurnStarted {
  player: Entity;
}

export interface TurnEnded {
  player: Entity;
}

/** 掷骰意图。`dice` 是玩家选的颗数（0 = 按载具满载）。 */
export interface RequestRoll {
  player: Entity;
  dice: number;
}

/** 「这一回合原地停留」（停留卡）。 */
export interface RequestStay {
  player: Entity;
}

/** 单击跳过当前过场拍子。 */
export interface RequestSkip {
  player: Entity;
}

export interface DiceRolled {
  player: Entity;
  /** 骰面点数（乌龟卡夹步不改它）。 */
  steps: number;
  dice: number;
  /** 每颗骰子的面，只有前 `dice` 个有效。 */
  faces: number[];
  from: TileIndex;
  /** 不截断时本该落到的格。 */
  to: TileIndex;
  /** 「摇」出来的吗（遥控骰子为 false，不进 `Rolling`）。 */
  tumble: boolean;
}

export interface WalkStarted {
  player: Entity;
  steps: number;
  from: TileIndex;
  to: TileIndex;
}

export interface TileStepped {
  player: Entity;
  tile: TileIndex;
}

export interface PlayerArrived {
  player: Entity;
  from: TileIndex;
  to: TileIndex;
}

export interface GameOver {
  winner: Entity | null;
}

/** 买地／加盖／建设这类「把钱换成资产」的支出分类（不是亏损，不该触发大额损失台词）。 */
export type CashCause = 'BuyLand' | 'Upgrade' | 'Build';

export interface CashChanged {
  player: Entity;
  delta: number;
  balance: number;
  /** 只有资产置换类支出才带；普通收付（租金／服务费／罚没等）不带。 */
  cause?: CashCause;
}

export interface PointsChanged {
  player: Entity;
  delta: number;
  balance: number;
}

export interface PlayerBankrupt {
  player: Entity;
  unpaid: number;
}

export interface BuyOffered {
  player: Entity;
  land: LandId;
}

export interface LandBought {
  player: Entity;
  land: LandId;
  price: number;
}

export interface UpgradeOffered {
  player: Entity;
  land: LandId;
  cost: number;
}

/** 站上自己住宅却盖不了时告诉界面「为什么」；规则层照旧不开窗口、不改任何状态。 */
export interface UpgradeBlocked {
  player: Entity;
  land: LandId;
  reason: UpgradeDeny;
}

export interface LandUpgraded {
  player: Entity;
  land: LandId;
  newLevel: number;
}

export interface RentDue {
  payer: Entity;
  owner: Entity;
  land: LandId;
  amount: number;
}

/**
 * 土地公落脚把地拿走了。与 `LandBought` 分两条：这一条**没有付款** ——
 * 过路费是另一笔账（`RentDue` 照原样收，原主还是原主），合成一条会读成「神帮他免了那一笔」。
 */
export interface LandTaken {
  player: Entity;
  land: LandId;
  /** 原主；`null` = 那块地本来就无主。 */
  from: Entity | null;
}

/** 天使落脚加盖一层（不分敌我、无主地也盖）：没有付款人。
 *  `kind` 非空时这一条是「天使在空商业地上免费立起的那一类设施」。 */
export interface LandBlessed {
  player: Entity;
  land: LandId;
  newLevel: number;
  kind: BuildingKind | null;
}

/** 恶魔落脚塌一层：`oldLevel > newLevel` 恒成立（空地塌无可塌时不发这条）。 */
export interface LandBlighted {
  player: Entity;
  land: LandId;
  oldLevel: number;
  newLevel: number;
}

export interface StaySkipped {
  player: Entity;
  turnsLeft: number;
}

export interface StayLifted {
  player: Entity;
}

export interface DetentionSkipped {
  player: Entity;
  place: DetentionPlace;
  /** `null` = 身上那条是笼子而不是钟（等保释）。 */
  left: number | null;
}

export interface DetentionLifted {
  player: Entity;
  place: DetentionPlace;
  junction: TileIndex;
}

/** 被送进拘留类状态；`end` 是死胡同格的网格坐标，`null` = 不在地图上（出国）。 */
export interface PlayerDetained {
  player: Entity;
  place: DetentionPlace;
  junction: TileIndex;
  end: { col: number; row: number } | null;
}

export interface MoveCapped {
  player: Entity;
  rolled: number;
  moved: number;
  turnsLeft: number;
}

export interface DecisionChosen {
  player: Entity;
  action: Decision;
}

export type Decision = 'Accept' | 'Decline' | 'Acknowledge';

// ===== 道路放置物与道具（P5）=====

/** 把一件放置类道具放到主环的某一格（路障／地雷／定时炸弹）。 */
export interface PlaceItemRequested {
  player: Entity;
  item: ItemKind;
  tile: TileIndex;
}

/** 放置成功。`item` 已经从道具栏扣掉；被拒的那一笔不发这条。 */
export interface ItemPlaced {
  player: Entity;
  item: ItemKind;
  tile: TileIndex;
}

/**
 * 走步被道路放置物中途打断（地雷／定时炸弹／恶犬）。
 * **与 `PlayerArrived` 互斥**：中断不是到站，脚下那一格不结算。
 */
export interface WalkHalted {
  player: Entity;
  tile: TileIndex;
  cause: HaltCause;
}

/** 定时炸弹在路径经过另一名玩家所在格时自动换主人（不问、不挂 `Pending`）。 */
export interface BombTransferred {
  from: Entity;
  to: Entity;
  tile: TileIndex;
  stepsLeft: number;
}

/** 落脚拾取宝箱：得到一个随机道具（路过不给 —— 宝箱是落脚触发）。 */
export interface ChestOpened {
  player: Entity;
  tile: TileIndex;
  item: ItemKind;
}

/** 用一颗遥控骰子决定**精确步数**（1..=6）；道具在受理时扣掉。 */
export interface RequestRemoteDice {
  player: Entity;
  steps: number;
}

/** 遥控骰子生效：这一回合按 `steps` 走（乌龟卡的夹步仍会把它压到 1）。 */
export interface RemoteDiceUsed {
  player: Entity;
  steps: number;
}

/** 载具被毁（地雷/炸弹）：回到步行，留一条凭据。 */
export interface MountChanged {
  player: Entity;
  mount: MountName;
}

// ===== 神明附身（P6）=====

/** 踩到路上的神 → 上身。`replaced` 非空说明顶掉了旧的那位（先有一条 `GodLeft`）。 */
export interface GodPossessed {
  player: Entity;
  god: God;
  days: number;
  tile: TileIndex;
  replaced: God | null;
}

/** 一位神离场：`Expired` 天数用尽，`Replaced` 被另一位顶走。 */
export interface GodLeft {
  player: Entity;
  god: God;
  reason: GodExit;
}

/** 路上新刷出一位神（开局那两位不走这条，只有每天补刷发）。 */
export interface GodAppeared {
  god: God;
  tile: TileIndex;
}

/**
 * 上身那一刻当场做的事（给钱／挨个收钱／抢钱／送卡），与常驻的钱链分开：
 * 那一张表管「这七天里他的每一笔账」，这一条只在他踩到神的那一帧发一次。
 */
export interface GodDeed {
  player: Entity;
  god: God;
  /** 正数＝神给了钱，负数＝神拿走了钱，0＝没动现金。 */
  cash: number;
  cards: CardBrief[];
}

// ===== 卡牌 =====

/** 抽到一张卡：卡面给顶栏流水与 modal，效果已经结算完。 */
export interface CardDrawn {
  player: Entity;
  card: CardBrief;
}

// ===== 手牌（P3a）=====

/** 抢夺时点选的战利品：一张卡或一个道具（二选一）。 */
export type StealPick = { card: string } | { item: ItemKind };

/**
 * 请求里带来的目标：`null` = 这张卡不带目标（打给自己、脚下地块或不需要选）。
 * - `Player`：另一名玩家（抢夺时带 `steal` 点选，可带 `building`? no）
 * - `Land`：地块（改建/天使设施选型时带 `building` 指定新设施类型）
 * - `Tile`：路面格（拆除卡拆路障/地雷/炸弹）
 * - `Bomb`：拆某位玩家身上的定时炸弹
 * - `Stock`：红卡/黑卡指定股票
 */
export type CardAim =
  | { kind: 'Player'; player: Entity; steal?: StealPick }
  | { kind: 'Land'; land: number; building?: BuildingKind }
  | { kind: 'Tile'; tile: number }
  | { kind: 'Bomb'; player: Entity }
  | { kind: 'Stock'; stock: string }
  | null;

/** 打出一张道具卡：主语只认当前回合玩家，窗口与证券下单同一条。 */
export interface PlayCardRequested {
  player: Entity;
  card: string;
  aim: CardAim;
}

/** 一张卡进了手牌；`pushedOut` 是被上限挤掉的那张（满了替换最前面）。 */
export interface CardGained {
  player: Entity;
  card: CardBrief;
  pushedOut: CardBrief | null;
}

/** 衰神每回合从手里弄走一张：`by` 是那位神。 */
export interface CardLost {
  player: Entity;
  card: CardBrief;
  by: God;
}

/** 打出去的卡：`player` 是出牌的人，`victim` 是效果落在谁头上。 */
export interface CardPlayed {
  player: Entity;
  victim: Entity;
  card: CardBrief;
}

// ===== 被动卡之门（P13b② 切片）=====

export type PassiveMove = { kind: 'Use' } | { kind: 'Decline' } | { kind: 'Shift'; to: Entity };

/** 被问到的那一位的回答；只认门上挂着的那一位。 */
export interface PassiveAnswered {
  player: Entity;
  move: PassiveMove;
}

/** 一张被动卡真的花掉了：`saved` 是省下／转走的数（事那侧没有钱、是 0）。 */
export interface PassiveUsed {
  player: Entity;
  card: CardBrief;
  event: PassiveEvent;
  movedTo: Entity | null;
  saved: number;
}

/** 一件祸从甲挪到了乙。 */
export interface BlameShifted {
  from: Entity;
  to: Entity;
  event: PassiveEvent;
}

// ===== 保释（P4③）=====

/** 站在拘留场所的接入点，花点券把**别人**放出来。 */
export interface BailRequested {
  player: Entity;
  target: Entity;
}

/** 一笔保释办成了：谁出的钱、放的是谁、花了多少点券。 */
export interface PlayerBailed {
  player: Entity;
  by: Entity;
  place: DetentionPlace;
  points: number;
  junction: TileIndex;
}

// ===== 抵押（P3d③）=====

export type MortgageOp = 'Take' | 'Redeem';

/** 柜台上的抵押/赎回请求。 */
export interface MortgageRequested {
  player: Entity;
  land: LandId;
  op: MortgageOp;
}

/** 一笔办成了：押到手多少，或赎回来付了多少。 */
export interface MortgageDone {
  player: Entity;
  op: MortgageOp;
  land: LandId;
  amount: number;
}

// ===== 乐透（P8）=====

export type JackpotWhy = 'Ticket' | 'Interest' | 'PaidOut' | 'Forfeit';

/** 站在彩票中心买一注。 */
export interface BuyTicketRequested {
  player: Entity;
  number: number;
}

export interface LotteryBought {
  player: Entity;
  number: number;
  price: number;
}

/** 奖池动了：不属于任何人的钱，所以不发 `CashChanged`。 */
export interface JackpotChanged {
  delta: number;
  balance: number;
  why: JackpotWhy;
}

export interface LotteryDrawn {
  number: number;
  winner: Entity | null;
  pot: number;
}

export interface LotteryWon {
  player: Entity;
  number: number;
  amount: number;
}

// ===== 拍卖（P9）=====

/** 一次拍卖里的两个动作。金额不在请求里：`Lot.nextAmount()` 是面板与规则层共用的那一句。 */
export type BidMove = 'Raise' | 'Withdraw';

/** 有人对正在进行的那一场做了一个动作：意图，不是结果（与 `RequestStay` 同一条纪律）。 */
export interface AuctionMove {
  player: Entity;
  what: BidMove;
}

/** 开场那一句。`by === null` 说「这是破产变卖，没有开槌的人，所得归银行」。 */
export interface AuctionStarted {
  land: LandId;
  by: Entity | null;
  seller: Entity | null;
  opening: number;
  step: number;
  bidders: number;
}

/** 有人喊了一个价：`amount` 是他这一刻认下的数。 */
export interface BidPlaced {
  player: Entity;
  land: LandId;
  amount: number;
}

/** 有人退出了这一场（不再被问，面板上念成「已放弃」）。 */
export interface BidWithdrawn {
  player: Entity;
  land: LandId;
}

/** 落槌。`by === null` 时钱进了银行；`seller` 是「从谁手里拍走」。 */
export interface AuctionWon {
  player: Entity;
  land: LandId;
  price: number;
  by: Entity | null;
  seller: Entity | null;
}

/** 流标：没人出价，或领先者落槌时付不出 —— 两种都不转手，`price` 供播报。 */
export interface AuctionFailed {
  land: LandId;
  by: Entity | null;
  seller: Entity | null;
  price: number;
}

// ===== 小游戏（P7）=====

/** 表现层报上来的一局成绩（单位由那一款自己定；定价由规则层那张表算）。 */
export interface MinigameResult {
  player: Entity;
  game: MinigameKind;
  score: number;
  /** 主菜单练习局为 false：照样记一条凭据，但一分不发、也不关窗口。 */
  awarded: boolean;
}

/** 规则层认了这份成绩：`points` 是真正发下去的点券（练习局恒为 0）。 */
export interface MinigameScore {
  player: Entity;
  game: MinigameKind;
  score: number;
  points: number;
  awarded: boolean;
}

// ===== 银行 =====

export type BankOp = 'Deposit' | 'Withdraw' | 'Borrow' | 'Repay';

/** 踩到银行格：柜台开起来，带上此刻的存贷余额供 HUD 显示。 */
export interface BankVisited {
  player: Entity;
  deposit: number;
  loan: number;
}

export interface BankOpRequested {
  player: Entity;
  op: BankOp;
  amount: number;
}

/** 已办成的一笔；`amount` 是实际过手额，被拒的不发这条。 */
export interface BankOpDone {
  player: Entity;
  op: BankOp;
  amount: number;
}

/**
 * 融资一次（P10d②，银行保险董事长特权）：`chairman` 挪用了 `amount` 的他人存款进
 * 自己现金（记 `CashChanged` 正数），`financing` 债务同步 +`amount` 不计息。
 * 兜底那一半也发这条 —— 「钱从现金口袋进了银行储备、换成融资债」是同一类账目事实。
 */
export interface FinancingDrawn {
  chairman: Entity;
  amount: number;
}

/** 融资被收回：`player` 的银行保险董事长身份没了，背着的 `amount` 用现金当场清算。 */
export interface FinancingRecalled {
  player: Entity;
  amount: number;
}

/**
 * 一笔融资请求：`player`（银行保险的董事长）要从 `ofPlayer` 的存款里挪 `amount`。
 * 资格每帧重算，余额不足按实挪数成交（与证券的部分成交同一形）。
 */
export interface FinancingDrawRequested {
  player: Entity;
  ofPlayer: Entity;
  amount: number;
}

// ===== 事件型收费（P10：商业设施与公司企业）=====

/** 一笔服务费/事件费：`payee` 为 `null` 时进公司账（外部对手方）；`stayDays > 0` 表示 B 型还带离场。 */
export interface ServiceCharged {
  player: Entity;
  payee: Entity | null;
  label: string;
  amount: number;
  roll: number;
  stayDays: number;
}

/** 买下一张保单（P10d②）：投保天数与保费都写在凭据上。 */
export interface InsuranceBought {
  player: Entity;
  stock: string;
  days: number;
  premium: number;
}

/** 保单赔付：公司账记负数，钱进被保人的钱包。 */
export interface IndemnityPaid {
  player: Entity;
  stock: string;
  days: number;
  amount: number;
}

/** 公司分红的一笔：`perShare` 带符号（亏损月按比例扣钱），`profit` 是当月净额。 */
export interface CompanyPayout {
  stock: string;
  player: Entity;
  shares: number;
  perShare: number;
  profit: number;
}

/** 站在自己的空商业地上：建设窗口开了（付不起也开，按钮灰着）。 */
export interface BuildOffered {
  player: Entity;
  land: LandId;
  cost: number;
}

/** 建设窗口里的一笔请求：改建哪一类设施。 */
export interface BuildRequested {
  player: Entity;
  land: LandId;
  kind: BuildingKind;
}

/** 建成了：设施立在这块地上（商业地建成即 Lv1）。 */
export interface FacilityBuilt {
  player: Entity;
  land: LandId;
  kind: BuildingKind;
  cost: number;
}

/** 踩到日产建设：升级柜台开了（不收费，窗口等「先不建」）。 */
export interface RemoteBuildOffered {
  player: Entity;
  label: string;
}

/** 柜台里的一次远程加盖请求：判据与扣款都在账本那一侧。 */
export interface RemoteUpgradeRequested {
  player: Entity;
  land: number;
}

// ===== 证券 =====

export type TradeSide = 'Buy' | 'Sell';

export interface StockPriceChanged {
  stock: string;
  old: number;
  new: number;
}

export interface StockTraded {
  player: Entity;
  stock: string;
  shares: number;
  price: number;
  side: TradeSide;
}

/** 只在 `WaitRoll`（掷骰之前）受理，且只认当前回合玩家。 */
export interface StockTradeRequested {
  player: Entity;
  stock: string;
  side: TradeSide;
  shares: number;
}

/** 踩到证券格：只报到，行情已经改到每天（一轮）结束推进。 */
export interface StockVisited {
  player: Entity;
}

// ===== 百货公司（P3d②）=====

/** 柜台里的一笔买卖意图：目标卡与方向；价钱由规则层从卡面读，面板不许自己定价。 */
export interface ShopOpRequested {
  player: Entity;
  side: TradeSide;
  card: string;
}

/** 已经办成的百货交易。`points` 是实际动过的点券：买入＝卡面价，卖出＝回收价。 */
export interface ShopOpDone {
  player: Entity;
  side: TradeSide;
  card: CardBrief;
  points: number;
}

/** 道具页的一笔买卖意图：只认道具种类，价钱由规则层查表。 */
export interface ShopToolOpRequested {
  player: Entity;
  side: TradeSide;
  item: ItemKind;
}

/** 已经办成的道具页交易。`points` 口径同卡面：买入＝表价，卖出＝九折回收价。 */
export interface ShopToolOpDone {
  player: Entity;
  side: TradeSide;
  item: ItemKind;
  points: number;
}

/** 百货格绑的那只股的董事长进店白拿了一件（点券分文不动）。 */
export interface ChairmanTook {
  player: Entity;
  stock: string;
  item: string;
}

// ===== 日历事件（P2b）=====

/** 圣诞礼物：一年一条，列出每位在场者收到哪张卡。 */
export interface GiftGiven {
  player: Entity;
  card: CardBrief;
}

export interface GiftsGiven {
  year: number;
  gifts: GiftGiven[];
}

/** 春节红包：金额已在规则层落账；`0000` 是合法的空红包。 */
export interface RedEnvelope {
  player: Entity;
  amount: number;
}

// ===== 新闻（P11）=====

/** 一条新闻真的落到了哪里：人档、地档、机构档各一种读数。 */
export type NewsAudience =
  | { kind: 'People'; players: Entity[] }
  | { kind: 'Ground'; center: number | null; lands: number[]; hit: number; seized: number }
  | { kind: 'Institution'; what: Institution; days: number };

/**
 * 一次广播的凭据。**一次广播一条**：人档的名单会拖过被动门好几十帧，
 * 逐人发就成了「好几条新闻」，而玩家看见的明明是一条。
 */
export interface NewsFired {
  broadcaster: Entity;
  news: {
    id: string;
    title: string;
    desc: string;
    scope: NewsScope;
    audience: NewsAudience;
  };
}

// ===== 四大恶人（P12）=====

/** 一位恶人被保释、当场替雇主办事。出场行为由 `villain.ts` 的 `on_hired` 分派。 */
export interface VillainHired {
  villain: Entity;
  employer: Entity;
  kind: VillainKind;
}

/** 强盗出场扫存款：总额与挨刀人数（含雇主）。 */
export interface DepositsRobbed {
  villain: Entity;
  employer: Entity;
  total: number;
  victims: Entity[];
}

/** 小偷偷点券给雇主：总额与受害人数（0 点券的人不算）。 */
export interface PointsStolen {
  villain: Entity;
  employer: Entity;
  total: number;
  victims: Entity[];
}

/** 强盗擦肩抢卡：受害者的卡进雇主手里。 */
export interface CardSnatched {
  robber: Entity;
  victim: Entity;
  employer: Entity;
  card: CardBrief;
}

/** 流氓路过别人的地，勒索地价等额（钱归流氓自己，世界外消失）。 */
export interface TollExtorted {
  hoodlum: Entity;
  land: LandId;
  owner: Entity;
  amount: number;
}

/** 小偷从路上/箱子里搬走一件东西（给谁由 `thief_deliver` 凭 `Hired` 回答）。 */
export interface ItemThieved {
  thief: Entity;
  item: ItemKind;
  tile: TileIndex;
}

/** 间谍把这笔租改付给雇主：收据上的收款人已经是雇主，这一条回答「为什么」。 */
export interface RentRerouted {
  spy: Entity;
  employer: Entity;
  land: LandId;
  amount: number;
}

// ===== 魔法屋（P13）=====

/** 踩到魔法屋：条件已经摇完、名单进了草稿，窗口直接是「法术」那一屏。 */
export interface MagicOffered {
  player: Entity;
}

/** 玩家点了那一屏上的一道法术；只认窗口主语。 */
export interface MagicSpellPicked {
  player: Entity;
  spell: MagicSpell;
}

/** 一道法事办完的凭据；`targets` 为空 = 落空，也要发（坑 38）。 */
export interface MagicCast {
  player: Entity;
  spell: MagicSpell;
  targets: Entity[];
}

/** 谁用手里的卡把这一道挡住了（今天只有免罪卡挡坐牢/住院两条）。 */
export interface MagicBlocked {
  player: Entity;
  spell: MagicSpell;
  victim: Entity;
}

export const Msg = {  TurnStarted: defineMessage<TurnStarted>('TurnStarted'),
  TurnEnded: defineMessage<TurnEnded>('TurnEnded'),
  RequestRoll: defineMessage<RequestRoll>('RequestRoll'),
  RequestStay: defineMessage<RequestStay>('RequestStay'),
  RequestSkip: defineMessage<RequestSkip>('RequestSkip'),
  DiceRolled: defineMessage<DiceRolled>('DiceRolled'),
  WalkStarted: defineMessage<WalkStarted>('WalkStarted'),
  TileStepped: defineMessage<TileStepped>('TileStepped'),
  PlayerArrived: defineMessage<PlayerArrived>('PlayerArrived'),
  GameOver: defineMessage<GameOver>('GameOver'),
  CashChanged: defineMessage<CashChanged>('CashChanged'),
  PointsChanged: defineMessage<PointsChanged>('PointsChanged'),
  PlayerBankrupt: defineMessage<PlayerBankrupt>('PlayerBankrupt'),
  BuyOffered: defineMessage<BuyOffered>('BuyOffered'),
  LandBought: defineMessage<LandBought>('LandBought'),
  UpgradeOffered: defineMessage<UpgradeOffered>('UpgradeOffered'),
  UpgradeBlocked: defineMessage<UpgradeBlocked>('UpgradeBlocked'),
  BuildOffered: defineMessage<BuildOffered>('BuildOffered'),
  BuildRequested: defineMessage<BuildRequested>('BuildRequested'),
  FacilityBuilt: defineMessage<FacilityBuilt>('FacilityBuilt'),
  LandUpgraded: defineMessage<LandUpgraded>('LandUpgraded'),
  LandTaken: defineMessage<LandTaken>('LandTaken'),
  LandBlessed: defineMessage<LandBlessed>('LandBlessed'),
  LandBlighted: defineMessage<LandBlighted>('LandBlighted'),
  RentDue: defineMessage<RentDue>('RentDue'),
  StaySkipped: defineMessage<StaySkipped>('StaySkipped'),
  StayLifted: defineMessage<StayLifted>('StayLifted'),
  DetentionSkipped: defineMessage<DetentionSkipped>('DetentionSkipped'),
  DetentionLifted: defineMessage<DetentionLifted>('DetentionLifted'),
  PlayerDetained: defineMessage<PlayerDetained>('PlayerDetained'),
  MoveCapped: defineMessage<MoveCapped>('MoveCapped'),
  DecisionChosen: defineMessage<DecisionChosen>('DecisionChosen'),
  PlaceItemRequested: defineMessage<PlaceItemRequested>('PlaceItemRequested'),
  ItemPlaced: defineMessage<ItemPlaced>('ItemPlaced'),
  WalkHalted: defineMessage<WalkHalted>('WalkHalted'),
  BombTransferred: defineMessage<BombTransferred>('BombTransferred'),
  ChestOpened: defineMessage<ChestOpened>('ChestOpened'),
  RequestRemoteDice: defineMessage<RequestRemoteDice>('RequestRemoteDice'),
  RemoteDiceUsed: defineMessage<RemoteDiceUsed>('RemoteDiceUsed'),
  MountChanged: defineMessage<MountChanged>('MountChanged'),
  GodPossessed: defineMessage<GodPossessed>('GodPossessed'),
  GodLeft: defineMessage<GodLeft>('GodLeft'),
  GodAppeared: defineMessage<GodAppeared>('GodAppeared'),
  GodDeed: defineMessage<GodDeed>('GodDeed'),
  CardDrawn: defineMessage<CardDrawn>('CardDrawn'),
  PlayCardRequested: defineMessage<PlayCardRequested>('PlayCardRequested'),
  CardGained: defineMessage<CardGained>('CardGained'),
  CardLost: defineMessage<CardLost>('CardLost'),
  CardPlayed: defineMessage<CardPlayed>('CardPlayed'),
  PassiveAnswered: defineMessage<PassiveAnswered>('PassiveAnswered'),
  PassiveUsed: defineMessage<PassiveUsed>('PassiveUsed'),
  BlameShifted: defineMessage<BlameShifted>('BlameShifted'),
  BailRequested: defineMessage<BailRequested>('BailRequested'),
  PlayerBailed: defineMessage<PlayerBailed>('PlayerBailed'),
  MortgageRequested: defineMessage<MortgageRequested>('MortgageRequested'),
  MortgageDone: defineMessage<MortgageDone>('MortgageDone'),
  BuyTicketRequested: defineMessage<BuyTicketRequested>('BuyTicketRequested'),
  LotteryBought: defineMessage<LotteryBought>('LotteryBought'),
  JackpotChanged: defineMessage<JackpotChanged>('JackpotChanged'),
  LotteryDrawn: defineMessage<LotteryDrawn>('LotteryDrawn'),
  LotteryWon: defineMessage<LotteryWon>('LotteryWon'),
  AuctionMove: defineMessage<AuctionMove>('AuctionMove'),
  AuctionStarted: defineMessage<AuctionStarted>('AuctionStarted'),
  BidPlaced: defineMessage<BidPlaced>('BidPlaced'),
  BidWithdrawn: defineMessage<BidWithdrawn>('BidWithdrawn'),
  AuctionWon: defineMessage<AuctionWon>('AuctionWon'),
  AuctionFailed: defineMessage<AuctionFailed>('AuctionFailed'),
  MinigameResult: defineMessage<MinigameResult>('MinigameResult'),
  MinigameScore: defineMessage<MinigameScore>('MinigameScore'),
  BankVisited: defineMessage<BankVisited>('BankVisited'),
  BankOpRequested: defineMessage<BankOpRequested>('BankOpRequested'),
  BankOpDone: defineMessage<BankOpDone>('BankOpDone'),
  FinancingDrawRequested: defineMessage<FinancingDrawRequested>('FinancingDrawRequested'),
  FinancingDrawn: defineMessage<FinancingDrawn>('FinancingDrawn'),
  FinancingRecalled: defineMessage<FinancingRecalled>('FinancingRecalled'),
  GiftsGiven: defineMessage<GiftsGiven>('GiftsGiven'),
  RedEnvelope: defineMessage<RedEnvelope>('RedEnvelope'),
  ServiceCharged: defineMessage<ServiceCharged>('ServiceCharged'),
  InsuranceBought: defineMessage<InsuranceBought>('InsuranceBought'),
  IndemnityPaid: defineMessage<IndemnityPaid>('IndemnityPaid'),
  CompanyPayout: defineMessage<CompanyPayout>('CompanyPayout'),
  RemoteBuildOffered: defineMessage<RemoteBuildOffered>('RemoteBuildOffered'),
  RemoteUpgradeRequested: defineMessage<RemoteUpgradeRequested>('RemoteUpgradeRequested'),
  StockPriceChanged: defineMessage<StockPriceChanged>('StockPriceChanged'),
  StockTraded: defineMessage<StockTraded>('StockTraded'),
  StockTradeRequested: defineMessage<StockTradeRequested>('StockTradeRequested'),
  StockVisited: defineMessage<StockVisited>('StockVisited'),
  ShopOpRequested: defineMessage<ShopOpRequested>('ShopOpRequested'),
  ShopOpDone: defineMessage<ShopOpDone>('ShopOpDone'),
  ShopToolOpRequested: defineMessage<ShopToolOpRequested>('ShopToolOpRequested'),
  ShopToolOpDone: defineMessage<ShopToolOpDone>('ShopToolOpDone'),
  ChairmanTook: defineMessage<ChairmanTook>('ChairmanTook'),
  NewsFired: defineMessage<NewsFired>('NewsFired'),
  VillainHired: defineMessage<VillainHired>('VillainHired'),
  DepositsRobbed: defineMessage<DepositsRobbed>('DepositsRobbed'),
  PointsStolen: defineMessage<PointsStolen>('PointsStolen'),
  CardSnatched: defineMessage<CardSnatched>('CardSnatched'),
  TollExtorted: defineMessage<TollExtorted>('TollExtorted'),
  ItemThieved: defineMessage<ItemThieved>('ItemThieved'),
  RentRerouted: defineMessage<RentRerouted>('RentRerouted'),
  MagicOffered: defineMessage<MagicOffered>('MagicOffered'),
  MagicSpellPicked: defineMessage<MagicSpellPicked>('MagicSpellPicked'),
  MagicCast: defineMessage<MagicCast>('MagicCast'),
  MagicBlocked: defineMessage<MagicBlocked>('MagicBlocked'),
} as const;
