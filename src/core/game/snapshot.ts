/**
 * 存档快照（P15a）：把世界的**真相**抄成一份能 JSON 化的普通对象。
 *
 * 三条纪律：
 * - **只存真相，不存影子**：视图、租金/地价、董事长、当月净额都是现算，不进快照。
 * - **实体不进存档**：`Entity` 是本次装配的句柄，跨读档没有意义；需要指人的地方
 *   一律换成 `SeatRef`（玩家按 `PlayerTag`、恶人按 `Villain.kind`），由读档侧翻译。
 * - **顺序是格式的一部分**：玩家/地块/股票按稳定键排序，牌堆与账页保留录入顺序，
 *   占位物按实体创建顺序（神明并行游走读它）—— 同一帧捕获两次、存→读→再存都必须逐字节一致。
 *
 * P15a 只做捕获与可存点判据；读档装配与文件落盘是 P15b。
 */
import type { Entity, World } from '../ecs/world';
import type { Heading as HeadingName, Mount as MountName, TileIndex } from '../ids';
import { Rng, type RngPositions } from '../rng';
import { Controller, type AiProfile } from './ai';
import { Auction } from './auction';
import { AtmAccess } from './bank';
import type { BuildingKind } from './board';
import type { Adjustment, Scope, Source } from './charge';
import { Corrections } from './charge';
import { CompanyLedgers } from './company_ledger';
import { CouponBoxes } from './coupon';
import { Decks, type CardKind, type DeckOrder, type DeckState } from './deck';
import type { LandStatus } from './economy';
import { Possession, type God } from './gods';
import { Hand } from './hand';
import { Hostility } from './hostility';
import { Inventory, ItemSupply, type ItemKind } from './items';
import { BuildingLevel, Facility, LandTag, Mortgaged, Owner, PlotKind, RentLedger } from './land';
import { PendingDecision } from './landing';
import { Jackpot } from './lottery';
import { Occupancy } from './occupancy';
import { TurnOrder } from './order';
import { PassiveGate } from './passive';
import { phase, type TurnPhaseName } from './phase';
import {
  Ally,
  BankBalance,
  Bankrupt,
  Detention,
  Gender,
  Heading,
  Hibernation,
  Hired,
  Insured,
  LotteryTickets,
  Mount,
  MoveCap,
  Sleepwalk,
  PlayerColor,
  PlayerName,
  PlayerTag,
  Points,
  StaySentence,
  StockHoldings,
  TokenPosition,
  Villain,
  VILLAIN_KINDS,
  Wallet,
  type DetentionPlace,
  type GenderName,
  type Term,
  type VillainKind,
} from './player';
import { GameRules, type Payout, type Payouts } from './rules';
import { GameSession } from './session';
import { LandStatusCell } from './status';
import { MarketClock, PriceHistory, StockId, StockPrice, StockState } from './stock';

export const SAVE_VERSION = 1;

/** 存档里怎么指一个人：玩家按座位号、恶人按身份。 */
export type SeatRef =
  | { kind: 'Player'; id: number }
  | { kind: 'Villain'; villain: VillainKind };

export interface GameDateSnapshot {
  year: number;
  month: number;
  day: number;
}

export interface SuspensionSnapshot {
  StockMarket: number;
}

export interface RulesSnapshot {
  startCash: number;
  walkStepInterval: number;
  diceBeat: number;
  placeBeat: number;
  maxBuildingLevel: number;
  hikeRentMultiplier: number;
  dropRentDivisor: number;
  depositRate: number;
  /** 贷款借期（旧档缺省按 90 天）。 */
  loanTermDays?: number;
  dividendDay: number;
  dividendRate: number;
  maxPriceHistory: number;
  couponRefreshTurns: number;
  handLimit: number;
  shopSlots: number;
  shopBuyback: number;
  mortgagePercent: number;
  redeemPercent: number;
  bailPoints: number;
  villainBailPoints: number;
  robberDepositPercent: number;
  thiefPointsPercent: number;
  poorCashDivisor: number;
  minigames: Payouts;
  lotteryNumbers: number;
  ticketPrice: number;
  jackpotRate: number;
  liquidationLots: number;
  auctionStepPercent: number;
  bigMoneyFloor: number;
}

export interface SessionSnapshot {
  turnCount: number;
  priceIndex: number;
  epoch: GameDateSnapshot;
  lastNews: number | null;
  /** 节日防重位：读档回到同一天不能重发礼物/红包。旧档缺省按 `null`。 */
  lastGiftYear?: number | null;
  lastEnvelopeYear?: number | null;
  /** 银行储备；旧档缺省按存款总额重算。 */
  bankVault?: number;
  suspensions: SuspensionSnapshot;
}

export interface DetentionSnapshot {
  place: DetentionPlace;
  term: Term;
}

export interface InsuredSnapshot {
  insurer: string;
  daysLeft: number;
  indemnityPerDay: number;
}

export interface PossessionSnapshot {
  god: God;
  daysLeft: number;
  /** 神明原在的格（成对轮换的「离原位足够远」读数；旧档缺省按玩家当前格）。 */
  origin?: number;
}

export interface PlayerSnapshot {
  id: number;
  name: string;
  color: [number, number, number];
  gender: GenderName;
  /** `null` = 真人；否则是这一座 AI 的先验（含上屏用的 `who`）。 */
  controller: AiProfile | null;
  cash: number;
  points: number;
  /** `financing` 是 P10d② 加的、贷款到期日与两种银行计数是 P0-4 加的；旧档缺省按 0。 */
  bank: {
    deposit: number;
    loan: number;
    financing?: number;
    loanDueDay?: number;
    bankRejectDays?: number;
    bankHaltDays?: number;
  };
  holdings: [string, number][];
  hand: string[];
  inventory: [ItemKind, number][];
  lottery: number[];
  tile: TileIndex;
  heading: HeadingName;
  mount: MountName;
  detention: DetentionSnapshot | null;
  stayTurnsLeft: number | null;
  moveCapTurnsLeft: number | null;
  /** P1-6：冬眠/梦游的计数（-1 = 末日，null = 没有）；旧档缺省按 null。 */
  hibernationTurns?: number | null;
  sleepwalkTurns?: number | null;
  /** P1-6：同盟对象与天数；旧档缺省按 null。 */
  ally?: { ally: SeatRef; turns: number } | null;
  /** P2-12：敌意值（按座位号，下标 = 座位）；旧档缺省按空表。 */
  hostility?: number[];
  insured: InsuredSnapshot | null;
  bankrupt: boolean;
  possession: PossessionSnapshot | null;
}

export interface VillainSnapshot {
  kind: VillainKind;
  tile: TileIndex;
  heading: HeadingName;
  mount: MountName;
  detention: DetentionSnapshot | null;
  stayTurnsLeft: number | null;
  moveCapTurnsLeft: number | null;
  hired: SeatRef | null;
  possession: PossessionSnapshot | null;
}

export interface LandSnapshot {
  id: number;
  owner: number | null;
  level: number;
  mortgage: number;
  rentTimes: number;
  facility: BuildingKind | null;
  /** 小地块建筑类型（0/1）；P1-6 加的，旧档缺省按 0。 */
  plotKind?: number | null;
  status: { kind: LandStatus; daysLeft: number } | null;
}

export interface StockSnapshot {
  id: string;
  price: number;
  history: number[];
  /** P0-5 加的行情状态；旧档缺省按「昨收=现价、动量/计数/额度=0、流通池=初始流通股」恢复。 */
  prevClose?: number;
  momentum?: number;
  lastImpulse?: number;
  suspendDays?: number;
  forcedUpDays?: number;
  forcedDownDays?: number;
  floatPool?: number;
  turnQuota?: number;
}

export interface DeckSnapshot extends DeckState {
  kind: CardKind;
  order: DeckOrder;
}

export type OccupancyAtSnapshot =
  | { kind: 'OnTile'; tile: number }
  | { kind: 'Carried'; by: SeatRef; stepsLeft: number };

export interface OccupancySnapshot {
  kind: Occupancy['kind'];
  at: OccupancyAtSnapshot;
  god: God | null;
}

export interface CorrectionSnapshot {
  bearer: SeatRef;
  scope: Scope;
  adjustment: Adjustment;
  source: Source;
}

export interface CompanyLedgerSnapshot {
  stock: string;
  year: number;
  month: number;
  entries: { date: GameDateSnapshot; amount: number; why: string }[];
}

export interface GameSnapshot {
  version: number;
  meta: {
    seed: string;
    rules: RulesSnapshot;
  };
  session: SessionSnapshot;
  players: PlayerSnapshot[];
  villains: VillainSnapshot[];
  lands: LandSnapshot[];
  stocks: StockSnapshot[];
  decks: DeckSnapshot[];
  occupancy: OccupancySnapshot[];
  order: { seats: SeatRef[]; cursor: number };
  corrections: CorrectionSnapshot[];
  atm: { player: number | null };
  couponBoxes: [number, number][];
  jackpot: { pot: number; lastDraw: number | null };
  companyLedgers: CompanyLedgerSnapshot[];
  /** P1-7：有限供应池（ID 1..8）剩余量；旧档缺省按各 10。 */
  toolSupply?: [ItemKind, number][];
  rng: RngPositions;
  marketClock: number;
}

// ===== 可存点 =====

/** 存档口此刻看到的六样事实；灰按钮与规则层读同一份。 */
export interface SaveFacts {
  phase: TurnPhaseName;
  walking: boolean;
  windowOpen: boolean;
  gateAsking: boolean;
  auctionRunning: boolean;
  currentHuman: boolean;
}

/** 存不下的理由。每一格都要说得出为什么，灰按钮照抄。 */
export type SaveDeny =
  | 'Walking'
  | 'NotWaitRoll'
  | 'WindowOpen'
  | 'GateAsking'
  | 'AuctionRunning'
  | 'ComputerTurn';

export const SAVE_DENY_LABEL: Record<SaveDeny, string> = {
  Walking: '等这一步走完再存',
  NotWaitRoll: '等这一回合走到掷骰之前',
  WindowOpen: '先把眼前这个窗口答完',
  GateAsking: '先答完手里这张被动卡',
  AuctionRunning: '拍卖还没落槌',
  ComputerTurn: '等你的回合，掷骰之前才能存',
};

/**
 * 可存点只有一个：**轮到人、掷骰之前、没有任何过程机器在跑**。
 * 顺序就是判据的先后 —— 「正在走」比「不是掷骰前」更具体，所以先答它。
 */
export function judgeSave(facts: SaveFacts): SaveDeny | undefined {
  if (facts.walking) return 'Walking';
  if (facts.phase !== 'WaitRoll') return 'NotWaitRoll';
  if (facts.windowOpen) return 'WindowOpen';
  if (facts.gateAsking) return 'GateAsking';
  if (facts.auctionRunning) return 'AuctionRunning';
  if (!facts.currentHuman) return 'ComputerTurn';
  return undefined;
}

export function saveFacts(w: World): SaveFacts {
  const current = w.res(TurnOrder).current();
  const controller = current === undefined ? undefined : w.get(current, Controller);
  return {
    phase: phase(w),
    walking: phase(w) === 'Walking',
    windowOpen: w.res(PendingDecision).active() !== undefined,
    gateAsking: w.res(PassiveGate).holdsTurn(),
    auctionRunning: w.res(Auction).holdsTurn(),
    // 漏挂 `Controller` 按人类处理（与 `beginGame` 的同一条默认）
    currentHuman: current !== undefined && (controller?.profile ?? null) === null,
  };
}

/** `undefined` = 此刻能存；否则是那句写在按钮旁边的为什么。 */
export function canSave(w: World): SaveDeny | undefined {
  return judgeSave(saveFacts(w));
}

// ===== 捕获 =====

/** 独占式捕获：一次读完 world，不建实体、不发消息、不动任何计数器。 */
export function captureSnapshot(w: World): GameSnapshot {
  const session = w.res(GameSession);
  const rules = w.res(GameRules);
  const order = w.res(TurnOrder);
  const atm = w.res(AtmAccess);
  const jackpot = w.res(Jackpot);

  return {
    version: SAVE_VERSION,
    meta: {
      seed: session.seed.toString(),
      rules: rulesSnapshot(rules),
    },
    session: {
      turnCount: session.turnCount,
      priceIndex: session.priceIndex,
      epoch: dateSnapshot(session.epoch),
      lastNews: session.lastNews,
      lastGiftYear: session.lastGiftYear,
      lastEnvelopeYear: session.lastEnvelopeYear,
      bankVault: session.bankVault,
      suspensions: {
        StockMarket: session.suspensions.stockDaysLeft(),
      },
    },
    players: capturePlayers(w),
    villains: captureVillains(w),
    lands: captureLands(w),
    stocks: captureStocks(w),
    decks: captureDecks(w),
    occupancy: captureOccupancy(w),
    order: { seats: order.order.map((e) => seatOf(w, e)), cursor: order.cursor },
    corrections: captureCorrections(w),
    atm: { player: atm.player },
    couponBoxes: w.res(CouponBoxes).entries().map(([tile, at]) => [tile, at]),
    jackpot: { pot: jackpot.pot, lastDraw: jackpot.lastDraw },
    companyLedgers: captureCompanyLedgers(w),
    toolSupply: w.res(ItemSupply).entries(),
    rng: { ...w.res(Rng).positions() },
    marketClock: w.res(MarketClock).tick,
  };
}

function capturePlayers(w: World): PlayerSnapshot[] {
  const out: PlayerSnapshot[] = [];
  for (const [e, tag] of w.q1(PlayerTag)) {
    const name = must(w.get(e, PlayerName), 'PlayerName', e);
    const color = must(w.get(e, PlayerColor), 'PlayerColor', e);
    const gender = must(w.get(e, Gender), 'Gender', e);
    const controller = w.get(e, Controller);
    const wallet = must(w.get(e, Wallet), 'Wallet', e);
    const points = must(w.get(e, Points), 'Points', e);
    const bank = must(w.get(e, BankBalance), 'BankBalance', e);
    const holdings = must(w.get(e, StockHoldings), 'StockHoldings', e);
    const hand = must(w.get(e, Hand), 'Hand', e);
    const inventory = must(w.get(e, Inventory), 'Inventory', e);
    const lottery = must(w.get(e, LotteryTickets), 'LotteryTickets', e);
    const pos = must(w.get(e, TokenPosition), 'TokenPosition', e);
    const heading = must(w.get(e, Heading), 'Heading', e);
    const mount = must(w.get(e, Mount), 'Mount', e);
    out.push({
      id: tag.id,
      name: name.name,
      color: [color.rgb[0], color.rgb[1], color.rgb[2]],
      gender: gender.value,
      controller: controller?.profile ? { ...controller.profile } : null,
      cash: wallet.cash,
      points: points.points,
      bank: {
        deposit: bank.deposit,
        loan: bank.loan,
        financing: bank.financing,
        loanDueDay: bank.loanDueDay,
        bankRejectDays: bank.bankRejectDays,
        bankHaltDays: bank.bankHaltDays,
      },
      holdings: holdings
        .entries()
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([id, n]) => [id, n]),
      hand: [...hand.cards],
      inventory: inventory.entries().map(([kind, n]) => [kind, n]),
      lottery: [...lottery.numbers],
      tile: pos.tile,
      heading: heading.value,
      mount: mount.value,
      detention: detentionSnapshot(w.get(e, Detention)),
      stayTurnsLeft: w.get(e, StaySentence)?.turnsLeft ?? null,
      moveCapTurnsLeft: w.get(e, MoveCap)?.turnsLeft ?? null,
      hibernationTurns: w.get(e, Hibernation)?.value ?? null,
      sleepwalkTurns: w.get(e, Sleepwalk)?.value ?? null,
      ally: w.get(e, Ally)
        ? { ally: seatOf(w, w.get(e, Ally)!.ally), turns: w.get(e, Ally)!.value }
        : null,
      hostility: [...(w.get(e, Hostility)?.values ?? [])],
      insured: insuredSnapshot(w.get(e, Insured)),
      bankrupt: w.has(e, Bankrupt),
      possession: possessionSnapshot(w.get(e, Possession)),
    });
  }
  return out.sort((a, b) => a.id - b.id);
}

function captureVillains(w: World): VillainSnapshot[] {
  const rank = new Map<VillainKind, number>(VILLAIN_KINDS.map((kind, i) => [kind, i]));
  const out: VillainSnapshot[] = [];
  for (const [e, villain] of w.q1(Villain)) {
    const pos = must(w.get(e, TokenPosition), 'TokenPosition', e);
    const heading = must(w.get(e, Heading), 'Heading', e);
    const mount = must(w.get(e, Mount), 'Mount', e);
    const hired = w.get(e, Hired);
    out.push({
      kind: villain.kind,
      tile: pos.tile,
      heading: heading.value,
      mount: mount.value,
      detention: detentionSnapshot(w.get(e, Detention)),
      stayTurnsLeft: w.get(e, StaySentence)?.turnsLeft ?? null,
      moveCapTurnsLeft: w.get(e, MoveCap)?.turnsLeft ?? null,
      hired: hired ? seatOf(w, hired.employer) : null,
      possession: possessionSnapshot(w.get(e, Possession)),
    });
  }
  return out.sort((a, b) => (rank.get(a.kind) ?? 0) - (rank.get(b.kind) ?? 0));
}

function captureLands(w: World): LandSnapshot[] {
  const out: LandSnapshot[] = [];
  for (const [e, tag] of w.q1(LandTag)) {
    const owner = must(w.get(e, Owner), 'Owner', e);
    const level = must(w.get(e, BuildingLevel), 'BuildingLevel', e);
    const mortgage = must(w.get(e, Mortgaged), 'Mortgaged', e);
    const rent = must(w.get(e, RentLedger), 'RentLedger', e);
    const facility = w.get(e, Facility);
    const status = w.get(e, LandStatusCell);
    const plot = w.get(e, PlotKind);
    out.push({
      id: tag.id,
      owner: owner.id,
      level: level.level,
      mortgage: mortgage.proceeds,
      rentTimes: rent.times,
      facility: facility?.kind ?? null,
      plotKind: plot?.kind ?? null,
      status: status ? { kind: status.status, daysLeft: status.daysLeft } : null,
    });
  }
  return out.sort((a, b) => a.id - b.id);
}

function captureStocks(w: World): StockSnapshot[] {
  const out: StockSnapshot[] = [];
  for (const [e, id] of w.q1(StockId)) {
    const price = must(w.get(e, StockPrice), 'StockPrice', e);
    const history = w.get(e, PriceHistory);
    const state = w.get(e, StockState);
    out.push({
      id: id.value,
      price: price.value,
      history: history ? [...history.prices] : [],
      ...(state
        ? {
            prevClose: state.prevClose,
            momentum: state.momentum,
            lastImpulse: state.lastImpulse,
            suspendDays: state.suspendDays,
            forcedUpDays: state.forcedUpDays,
            forcedDownDays: state.forcedDownDays,
            floatPool: state.floatPool,
            turnQuota: state.turnQuota,
          }
        : {}),
    });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function captureDecks(w: World): DeckSnapshot[] {
  const fate = w.res(Decks).fate;
  return [{ kind: fate.kind, order: fate.order, ...fate.state() }];
}

function captureOccupancy(w: World): OccupancySnapshot[] {
  // 实体创建顺序是玩法状态的一部分：神明并行游走时按它决定谁先摇那一条流。
  // 读档按同一顺序重建，后续才与没读档的那一局走同一条轨迹（见 P15b 用例）。
  const out: OccupancySnapshot[] = [];
  for (const [, occ] of w.q1(Occupancy)) {
    out.push({
      kind: occ.kind,
      at:
        occ.at.kind === 'OnTile'
          ? { kind: 'OnTile', tile: occ.at.tile }
          : { kind: 'Carried', by: seatOf(w, occ.at.by), stepsLeft: occ.at.stepsLeft },
      god: occ.god ?? null,
    });
  }
  return out;
}

function captureCorrections(w: World): CorrectionSnapshot[] {
  return w
    .res(Corrections)
    .entries()
    .map((c) => ({
      bearer: seatOf(w, c.bearer),
      scope: scopeSnapshot(c.scope),
      adjustment: adjustmentSnapshot(c.adjustment),
      source: c.source,
    }));
}

function captureCompanyLedgers(w: World): CompanyLedgerSnapshot[] {
  return w.res(CompanyLedgers).entries().map(([stock, page]) => ({
    stock,
    year: page.year,
    month: page.month,
    entries: page.entries.map((entry) => ({
      date: dateSnapshot(entry.date),
      amount: entry.amount,
      why: entry.why,
    })),
  }));
}

function rulesSnapshot(r: GameRules): RulesSnapshot {
  return {
    startCash: r.startCash,
    walkStepInterval: r.walkStepInterval,
    diceBeat: r.diceBeat,
    placeBeat: r.placeBeat,
    maxBuildingLevel: r.maxBuildingLevel,
    hikeRentMultiplier: r.hikeRentMultiplier,
    dropRentDivisor: r.dropRentDivisor,
    depositRate: r.depositRate,
    loanTermDays: r.loanTermDays,
    dividendDay: r.dividendDay,
    dividendRate: r.dividendRate,
    maxPriceHistory: r.maxPriceHistory,
    couponRefreshTurns: r.couponRefreshTurns,
    handLimit: r.handLimit,
    shopSlots: r.shopSlots,
    shopBuyback: r.shopBuyback,
    mortgagePercent: r.mortgagePercent,
    redeemPercent: r.redeemPercent,
    bailPoints: r.bailPoints,
    villainBailPoints: r.villainBailPoints,
    robberDepositPercent: r.robberDepositPercent,
    thiefPointsPercent: r.thiefPointsPercent,
    poorCashDivisor: r.poorCashDivisor,
    minigames: payoutsSnapshot(r.minigames),
    lotteryNumbers: r.lotteryNumbers,
    ticketPrice: r.ticketPrice,
    jackpotRate: r.jackpotRate,
    liquidationLots: r.liquidationLots,
    auctionStepPercent: r.auctionStepPercent,
    bigMoneyFloor: r.bigMoneyFloor,
  };
}

function payoutsSnapshot(p: Payouts): Payouts {
  return {
    popBalloons: payoutSnapshot(p.popBalloons),
    catchTreasure: payoutSnapshot(p.catchTreasure),
    penguinDig: payoutSnapshot(p.penguinDig),
  };
}

function payoutSnapshot(p: Payout): Payout {
  return { perfect: p.perfect, perScore: p.perScore };
}

function dateSnapshot(d: { year: number; month: number; day: number }): GameDateSnapshot {
  return { year: d.year, month: d.month, day: d.day };
}

function detentionSnapshot(d: Detention | undefined): DetentionSnapshot | null {
  if (!d) return null;
  return {
    place: d.place,
    term: d.term.kind === 'Turns' ? { kind: 'Turns', n: d.term.n } : { kind: 'UntilBailed' },
  };
}

function insuredSnapshot(i: Insured | undefined): InsuredSnapshot | null {
  if (!i) return null;
  return { insurer: i.insurer, daysLeft: i.daysLeft, indemnityPerDay: i.indemnityPerDay };
}

function possessionSnapshot(p: Possession | undefined): PossessionSnapshot | null {
  if (!p) return null;
  return { god: p.god, daysLeft: p.daysLeft, origin: p.origin };
}

function scopeSnapshot(scope: Scope): Scope {
  switch (scope.kind) {
    case 'Any':
      return { kind: 'Any' };
    case 'Domain':
      return { kind: 'Domain', domain: scope.domain };
    case 'Domains':
      return { kind: 'Domains', domains: [...scope.domains] };
    default: {
      const never: never = scope;
      throw new Error(`unknown scope ${String(never)}`);
    }
  }
}

function adjustmentSnapshot(adjustment: Adjustment): Adjustment {
  switch (adjustment.kind) {
    case 'Cancel':
      return { kind: 'Cancel' };
    case 'Scale':
      return { kind: 'Scale', by: adjustment.by };
    case 'Flat':
      return { kind: 'Flat', delta: adjustment.delta };
    default: {
      const never: never = adjustment;
      throw new Error(`unknown adjustment ${String(never)}`);
    }
  }
}

function seatOf(w: World, e: Entity): SeatRef {
  const tag = w.get(e, PlayerTag);
  if (tag) return { kind: 'Player', id: tag.id };
  const villain = w.get(e, Villain);
  if (villain) return { kind: 'Villain', villain: villain.kind };
  throw new Error(`快照遇到不认识的动作者：实体 ${e}`);
}

function must<T>(v: T | undefined, what: string, e: Entity): T {
  if (v === undefined) throw new Error(`快照缺组件：实体 ${e} 没有 ${what}`);
  return v;
}
