/**
 * 读档装配（P15b）：把 `GameSnapshot` 放回一个刚 `beginGame` 过的世界。
 *
 * 分两遍走：`beginGame` 先按棋盘与数据建出实体的**形状**，这里再把存档里的
 * 真相逐块盖回去。两遍的分界线是 `SeatRef` —— 存档里指人的地方在这一遍翻译成
 * 本次装配的 `Entity`；实体本身不进存档。
 *
 * 读档落点是 `WaitRoll`：`TurnStart` 那一段（回合初扣停留、发薪、扣卡…）在存档
 * 之前已经走完，读档不能替它再走一遍。
 */
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { Controller } from './ai';
import { Auction } from './auction';
import { AtmAccess } from './bank';
import { GameDate } from './calendar';
import { Corrections } from './charge';
import { CompanyLedgers } from './company_ledger';
import { CouponBoxes } from './coupon';
import { Decks } from './deck';
import { Possession } from './gods';
import { Hand } from './hand';
import { Hostility } from './hostility';
import { Inventory, ItemSupply } from './items';
import { BuildingLevel, Facility, LandTag, Mortgaged, Owner, PlotKind, RentLedger } from './land';
import { Landing, PendingDecision } from './landing';
import { Jackpot } from './lottery';
import { MagicRitual } from './magic';
import { ArcadeDeal } from './minigame';
import { Occupancy, WalkHalt } from './occupancy';
import { TurnOrder } from './order';
import { PassiveGate } from './passive';
import { TurnPhase } from './phase';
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
  PlayerColor,
  PlayerName,
  PlayerTag,
  Points,
  Sleepwalk,
  StaySentence,
  StockHoldings,
  TokenPosition,
  Villain,
  WalkQueue,
  Wallet,
  type DetentionPlace,
  type Term,
  type VillainKind,
} from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { SAVE_VERSION, type GameSnapshot, type RulesSnapshot, type SeatRef } from './snapshot';
import { LandStatusCell } from './status';
import { MarketClock, PriceHistory, StockId, StockPrice, StockSet, StockState } from './stock';
import { LastRoll, Paused, PerformanceHold } from './turn';
import { BeatClock, WalkClock } from './walk';
import { beginGame, type GameConfig, type GameHandles } from './world';

/** 读档要由调用方给的只有「哪张盘、哪批数据」；种子/阵容/规则/日期全从存档来。 */
export type ResumeConfig = Omit<GameConfig, 'seed' | 'setup' | 'rules' | 'startCash' | 'epoch'>;

export function rulesFromSnapshot(raw: RulesSnapshot): GameRules {
  const r = new GameRules();
  r.startCash = raw.startCash;
  r.walkStepInterval = raw.walkStepInterval;
  r.diceBeat = raw.diceBeat;
  r.placeBeat = raw.placeBeat;
  r.maxBuildingLevel = raw.maxBuildingLevel;
  r.hikeRentMultiplier = raw.hikeRentMultiplier;
  r.dropRentDivisor = raw.dropRentDivisor;
  r.depositRate = raw.depositRate;
  r.loanTermDays = raw.loanTermDays ?? 90;
  r.dividendDay = raw.dividendDay;
  r.dividendRate = raw.dividendRate;
  r.maxPriceHistory = raw.maxPriceHistory;
  r.couponRefreshTurns = raw.couponRefreshTurns;
  r.handLimit = raw.handLimit;
  r.shopSlots = raw.shopSlots;
  r.shopBuyback = raw.shopBuyback;
  r.mortgagePercent = raw.mortgagePercent;
  r.redeemPercent = raw.redeemPercent;
  r.bailPoints = raw.bailPoints;
  r.villainBailPoints = raw.villainBailPoints;
  r.robberDepositPercent = raw.robberDepositPercent;
  r.thiefPointsPercent = raw.thiefPointsPercent;
  r.poorCashDivisor = raw.poorCashDivisor;
  r.minigames = {
    popBalloons: { ...raw.minigames.popBalloons },
    catchTreasure: { ...raw.minigames.catchTreasure },
    penguinDig: { ...raw.minigames.penguinDig },
  };
  r.lotteryNumbers = raw.lotteryNumbers;
  r.ticketPrice = raw.ticketPrice;
  r.jackpotRate = raw.jackpotRate;
  r.liquidationLots = raw.liquidationLots;
  r.auctionStepPercent = raw.auctionStepPercent;
  r.bigMoneyFloor = raw.bigMoneyFloor;
  return r;
}

/** 先按存档里的阵容/规则/日期开局，再把真相盖回去。 */
export function resumeGame(world: World, config: ResumeConfig, snapshot: GameSnapshot): GameHandles {
  const seed = BigInt(snapshot.meta.seed);
  const rules = rulesFromSnapshot(snapshot.meta.rules);
  const handles = beginGame(world, {
    ...config,
    seed,
    rules,
    startCash: snapshot.meta.rules.startCash,
    epoch: new GameDate(
      snapshot.session.epoch.year,
      snapshot.session.epoch.month,
      snapshot.session.epoch.day,
    ),
    setup: {
      players: snapshot.players.map((p) => ({
        name: p.name,
        color: p.color,
        gender: p.gender,
        controller: p.controller ? Controller.ai({ ...p.controller }) : Controller.human(),
      })),
    },
  });
  restoreSnapshot(world, snapshot);
  return handles;
}

/** 把快照逐块盖进世界。调用方负责先跑过 `beginGame`。 */
export function restoreSnapshot(w: World, snap: GameSnapshot): void {
  if (snap.version !== SAVE_VERSION) {
    throw new Error(`存档版本 ${snap.version} 与当前 ${SAVE_VERSION} 不一致`);
  }
  const seed = BigInt(snap.meta.seed);
  const session = w.res(GameSession);
  if (session.seed !== seed) throw new Error('存档种子与当前对局不一致');
  if (
    session.epoch.year !== snap.session.epoch.year ||
    session.epoch.month !== snap.session.epoch.month ||
    session.epoch.day !== snap.session.epoch.day
  ) {
    throw new Error('存档开局日期与当前对局不一致');
  }

  Object.assign(w.res(GameRules), rulesFromSnapshot(snap.meta.rules));

  const players = new Map<number, Entity>();
  for (const [e, tag] of w.q1(PlayerTag)) players.set(tag.id, e);
  const villains = new Map<VillainKind, Entity>();
  for (const [e, villain] of w.q1(Villain)) villains.set(villain.kind, e);

  const seat = (ref: SeatRef): Entity => {
    const e =
      ref.kind === 'Player' ? players.get(ref.id) : villains.get(ref.villain);
    if (e === undefined) {
      throw new Error(ref.kind === 'Player' ? `存档里有第 ${ref.id} 号玩家，当前棋盘没有` : `存档里有${ref.villain}，当前棋盘没有`);
    }
    return e;
  };

  for (const p of snap.players) {
    const e = players.get(p.id);
    if (e === undefined) throw new Error(`存档里有第 ${p.id} 号玩家，当前棋盘没有`);
    restorePlayer(w, e, p);
  }
  for (const p of snap.players) {
    if (!p.ally) continue;
    const self = players.get(p.id);
    if (self !== undefined) w.set(self, new Ally(seat(p.ally.ally), p.ally.turns));
  }
  for (const v of snap.villains) {
    const e = villains.get(v.kind);
    if (e === undefined) throw new Error(`存档里有${v.kind}，当前棋盘没有`);
    restoreVillain(w, e, v, seat);
  }
  restoreLands(w, snap);
  restoreStocks(w, snap);
  restoreDecks(w, snap);
  w.res(ItemSupply).restore(snap.toolSupply);
  restoreOccupancy(w, snap, seat);

  const order = w.res(TurnOrder);
  order.order.length = 0;
  order.order.push(...snap.order.seats.map(seat));
  order.cursor = snap.order.cursor;

  const corrections = w.res(Corrections);
  corrections.clear();
  for (const c of snap.corrections) {
    corrections.register({
      bearer: seat(c.bearer),
      scope: c.scope,
      adjustment: c.adjustment,
      source: c.source,
    });
  }

  w.res(AtmAccess).player = snap.atm.player;
  w.setRes(CouponBoxes.fromEntries(snap.couponBoxes));
  w.res(Jackpot).pot = snap.jackpot.pot;
  w.res(Jackpot).lastDraw = snap.jackpot.lastDraw;
  w.res(CompanyLedgers).restore(snap.companyLedgers);

  session.turnCount = snap.session.turnCount;
  session.priceIndex = snap.session.priceIndex;
  session.lastNews = snap.session.lastNews;
  session.lastGiftYear = snap.session.lastGiftYear ?? null;
  session.lastEnvelopeYear = snap.session.lastEnvelopeYear ?? null;
  // 旧档没有储备位：库里全部是储户的钱，按存款总额重算是唯一说得通的近似
  session.bankVault =
    snap.session.bankVault ?? snap.players.reduce((sum, p) => sum + p.bank.deposit, 0);
  session.suspensions.setStock(snap.session.suspensions.StockMarket);
  w.res(MarketClock).tick = snap.marketClock;
  w.res(Rng).setPositions(snap.rng);

  clearTransient(w);
  const phaseCell = w.state(TurnPhase);
  phaseCell.current = 'WaitRoll';
  phaseCell.pending = 'WaitRoll';
}

function restorePlayer(w: World, e: Entity, p: GameSnapshot['players'][number]): void {
  w.set(e, new PlayerName(p.name));
  w.set(e, new PlayerColor(p.color));
  w.set(e, new Gender(p.gender));
  w.set(e, p.controller ? Controller.ai({ ...p.controller }) : Controller.human());

  must(w.get(e, Wallet), 'Wallet', e).cash = p.cash;
  must(w.get(e, Points), 'Points', e).points = p.points;
  const bank = must(w.get(e, BankBalance), 'BankBalance', e);
  bank.deposit = p.bank.deposit;
  bank.loan = p.bank.loan;
  bank.financing = p.bank.financing ?? 0;
  bank.loanDueDay = p.bank.loanDueDay ?? 0;
  bank.bankRejectDays = p.bank.bankRejectDays ?? 0;
  bank.bankHaltDays = p.bank.bankHaltDays ?? 0;
  const holdings = must(w.get(e, StockHoldings), 'StockHoldings', e);
  holdings.shares.clear();
  for (const [id, n] of p.holdings) holdings.set(id, n);
  must(w.get(e, Hand), 'Hand', e).cards = [...p.hand];
  const inventory = must(w.get(e, Inventory), 'Inventory', e);
  inventory.clearAll();
  for (const [kind, n] of p.inventory) inventory.gain(kind, n);
  must(w.get(e, LotteryTickets), 'LotteryTickets', e).numbers = [...p.lottery];

  must(w.get(e, TokenPosition), 'TokenPosition', e).tile = p.tile;
  must(w.get(e, Heading), 'Heading', e).value = p.heading;
  must(w.get(e, Mount), 'Mount', e).value = p.mount;
  setDetention(w, e, p.detention);
  setCountdown(w, e, StaySentence, p.stayTurnsLeft);
  setCountdown(w, e, MoveCap, p.moveCapTurnsLeft);
  if (p.hibernationTurns != null) w.set(e, new Hibernation(p.hibernationTurns));
  else w.remove(e, Hibernation);
  if (p.sleepwalkTurns != null) w.set(e, new Sleepwalk(p.sleepwalkTurns));
  else w.remove(e, Sleepwalk);
  if (p.insured) w.set(e, new Insured(p.insured.insurer, p.insured.daysLeft, p.insured.indemnityPerDay));
  else w.remove(e, Insured);
  // 敌意值（按座位号）；旧档没有这一项 → 空表（人人都还在 0 上）
  must(w.get(e, Hostility), 'Hostility', e).values = [...(p.hostility ?? [])];
  if (p.bankrupt) w.set(e, new Bankrupt());
  else w.remove(e, Bankrupt);
  if (p.possession) w.set(e, new Possession(p.possession.god, p.possession.daysLeft, p.possession.origin));
  else w.remove(e, Possession);
}

function restoreVillain(
  w: World,
  e: Entity,
  v: GameSnapshot['villains'][number],
  seat: (ref: SeatRef) => Entity,
): void {
  must(w.get(e, TokenPosition), 'TokenPosition', e).tile = v.tile;
  must(w.get(e, Heading), 'Heading', e).value = v.heading;
  must(w.get(e, Mount), 'Mount', e).value = v.mount;
  setDetention(w, e, v.detention);
  setCountdown(w, e, StaySentence, v.stayTurnsLeft);
  setCountdown(w, e, MoveCap, v.moveCapTurnsLeft);
  if (v.hired) w.set(e, new Hired(seat(v.hired)));
  else w.remove(e, Hired);
  if (v.possession) w.set(e, new Possession(v.possession.god, v.possession.daysLeft, v.possession.origin));
  else w.remove(e, Possession);
}

function setDetention(w: World, e: Entity, d: { place: DetentionPlace; term: Term } | null): void {
  if (d) w.set(e, new Detention(d.place, d.term));
  else w.remove(e, Detention);
}

function setCountdown(
  w: World,
  e: Entity,
  type: typeof StaySentence | typeof MoveCap,
  turnsLeft: number | null,
): void {
  if (turnsLeft === null) {
    w.remove(e, type);
    return;
  }
  w.set(e, type === StaySentence ? new StaySentence(turnsLeft) : new MoveCap(turnsLeft));
}

function restoreLands(w: World, snap: GameSnapshot): void {
  const board = w.res(ActiveBoard);
  for (const l of snap.lands) {
    const e = board.lands.get(l.id);
    if (e === undefined) throw new Error(`存档里有第 ${l.id} 块地，当前棋盘没有`);
    must(w.get(e, LandTag), 'LandTag', e);
    must(w.get(e, Owner), 'Owner', e).id = l.owner;
    must(w.get(e, BuildingLevel), 'BuildingLevel', e).level = l.level;
    must(w.get(e, Mortgaged), 'Mortgaged', e).proceeds = l.mortgage;
    must(w.get(e, RentLedger), 'RentLedger', e).times = l.rentTimes;
    if (l.facility) w.set(e, new Facility(l.facility));
    else w.remove(e, Facility);
    if (l.plotKind != null) w.set(e, new PlotKind(l.plotKind));
    else w.remove(e, PlotKind);
    if (l.status) w.set(e, new LandStatusCell(l.status.kind, l.status.daysLeft));
    else w.remove(e, LandStatusCell);
  }
}

function restoreStocks(w: World, snap: GameSnapshot): void {
  const byId = new Map<string, Entity>();
  for (const [e, id] of w.q1(StockId)) byId.set(id.value, e);
  for (const s of snap.stocks) {
    const e = byId.get(s.id);
    if (e === undefined) throw new Error(`存档里有股票 ${s.id}，当前股票表没有`);
    must(w.get(e, StockPrice), 'StockPrice', e).value = s.price;
    const history = w.get(e, PriceHistory);
    if (history) history.prices = [...s.history];
    else w.set(e, new PriceHistory([...s.history]));
    const def = w.tryRes(StockSet)?.find(s.id);
    let state = w.get(e, StockState);
    if (!state) {
      state = new StockState(s.prevClose ?? s.price, 0, 0, 0, 0, 0, def?.outstanding_shares ?? 0, 0);
      w.set(e, state);
    }
    state.prevClose = s.prevClose ?? s.price;
    state.momentum = s.momentum ?? 0;
    state.lastImpulse = s.lastImpulse ?? 0;
    state.suspendDays = s.suspendDays ?? 0;
    state.forcedUpDays = s.forcedUpDays ?? 0;
    state.forcedDownDays = s.forcedDownDays ?? 0;
    state.floatPool = s.floatPool ?? def?.outstanding_shares ?? state.floatPool;
    state.turnQuota = s.turnQuota ?? 0;
  }
}

function restoreDecks(w: World, snap: GameSnapshot): void {
  if (snap.decks.length !== 1 || snap.decks[0]?.kind !== 'fate') {
    throw new Error('存档里的牌堆形状不对（当前只有命运一副）');
  }
  const fate = snap.decks[0]!;
  const deck = w.res(Decks).fate;
  if (deck.kind !== fate.kind || deck.order !== fate.order) {
    throw new Error('存档里的牌堆种类与当前对局不一致');
  }
  deck.restore({ draw: [...fate.draw], discard: [...fate.discard] });
}

function restoreOccupancy(
  w: World,
  snap: GameSnapshot,
  seat: (ref: SeatRef) => Entity,
): void {
  for (const [e] of w.q1(Occupancy)) w.despawn(e);
  for (const o of snap.occupancy) {
    const at =
      o.at.kind === 'OnTile'
        ? ({ kind: 'OnTile', tile: o.at.tile } as const)
        : ({ kind: 'Carried', by: seat(o.at.by), stepsLeft: o.at.stepsLeft } as const);
    w.spawn(new Occupancy(o.kind, at, o.god ?? undefined));
  }
}

/**
 * 过程机器与墙钟不进存档：读档时把它们清回开局态。
 * `beginGame` 已经建过一遍；这里再清一次，是为了「同一个世界读第二份档」也不带上一局的尾巴。
 */
function clearTransient(w: World): void {
  w.res(Landing).value = null;
  w.res(PendingDecision).clear();
  const gate = w.res(PassiveGate);
  gate.queue = [];
  gate.resume = null;
  const auction = w.res(Auction);
  auction.lot = null;
  auction.standby = [];
  auction.liquidation = [];
  auction.requested = null;
  auction.resume = null;
  w.res(MagicRitual).draft = null;
  w.res(ArcadeDeal).seed = 0n;
  w.res(LastRoll).value = null;
  w.res(WalkHalt).last = null;
  w.res(WalkClock).elapsed = 0;
  const beat = w.res(BeatClock);
  beat.elapsed = 0;
  beat.exit = 'TurnEnd';
  w.res(Paused).value = false;
  w.res(PerformanceHold).value = false;
  for (const [, queue] of w.q1(WalkQueue)) {
    queue.path = [];
    queue.done = 0;
  }
}

function must<T>(v: T | undefined, what: string, e: Entity): T {
  if (v === undefined) throw new Error(`读档缺组件：实体 ${e} 没有 ${what}`);
  return v;
}
