/** 对局装配与系统接线（world.rs + lib.rs 的切片）。 */
import { App, chain, inState, sys, OnEnter } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { AiCadence, AiClock, AiErrands, aiAnswerSystem, aiRollSystem, Controller } from './ai';
import { Auction, auctionHoldSystem, auctionMoveSystem } from './auction';
import {
  applyMonthEndInterestSystem,
  AtmAccess,
  bankFinancingSystem,
  bankOpSystem,
  grantAtmAccessSystem,
  settleBankLanding,
} from './bank';
import { bailOpSystem, settleBailLanding } from './bail';
import type { BoardDef } from './board';
import { EPOCH_YEAR, GameDate, HolidaySet } from './calendar';
import { deliverCalendarEventsSystem } from './calendar_fx';
import { CardSet, ItemCards } from './cards';
import { Corrections } from './charge';
import { CompanyLedgers, insuranceClaimSystem, remoteBuildSystem, settleCompanyLanding, tickInsuranceSystem } from './company';
import { CouponBoxes, settleCouponLanding } from './coupon';
import { Decks, settleCardLanding } from './deck';
import { Hand, playCardSystem } from './hand';
import {
  GodLanding,
  landDeitySuccessionSystem,
  markGodLandingSystem,
  settleGodLandingSystem,
  settleLandDeityLandingSystem,
  spawnStartingGods,
  topUpGodsSystem,
  wanderGodsSystem,
} from './gods';
import { buildOpSystem, Landing, classifyLandingSystem, closeLandingSystem, decisionSystem, PendingDecision, settlePropertyLanding } from './landing';
import { spawnLands } from './land';
import {
  marketTickOnDayEndSystem,
  ageSuspensionsSystem,
  settleMarketLanding,
  tradeRequestSystem,
  refreshStockQuotas,
} from './market';
import { NewsSet, settleNewsLandingSystem } from './news';
import { MagicFilterOverride, MagicRitual, magicSpellSystem, settleMagicLandingSystem } from './magic';
import { ArcadeDeal, minigameScoreSystem, settleArcadeLanding } from './minigame';
import { mortgageOpSystem } from './mortgage';
import {
  accrueJackpotInterestSystem,
  drawLotterySystem,
  Jackpot,
  lotteryOpSystem,
  settleLotteryLanding,
} from './lottery';
import { TurnOrder } from './order';
import {
  finishHaltSystem,
  placeItemSystem,
  resolveHaltSystem,
  settleLandingOccupancySystem,
  spawnStartingChests,
  WalkHalt,
} from './occupancy';
import { setPhase, TurnPhase } from './phase';
import { defaultSetup, BankBalance, spawnPlayers, type GameSetup } from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';
import { Inventory, ItemSupply } from './items';
import { chairmanFreebieSystem, settleShopLanding, shopOpSystem, shopToolOpSystem, ShopStock } from './shop';
import { expireLandStatusSystem } from './status';
import { MarketClock, PriceHistory, StockId, StockPrice, StockSet, StockState } from './stock';
import { PassiveGate, passiveAnswerSystem } from './passive';
import {
  advanceBeatClockSystem,
  beginTurnSystem,
  endTurnSystem,
  finishBeatSystem,
  finishDayEndSystem,
  gameOverSystem,
  inBeat,
  LastRoll,
  notHeld,
  notPaused,
  Paused,
  PerformanceHold,
  remoteDiceSystem,
  rollDiceSystem,
  skipBeatSystem,
  takeStaySystem,
  updatePriceIndexSystem,
} from './turn';
import { advanceWalkClockSystem, BeatClock, walkStepSystem, WalkClock } from './walk';
import {
  hasDoor,
  hoodlumTollSystem,
  onHiredSystem,
  robberSnatchSystem,
  spawnCagedVillains,
  thiefDeliverSystem,
  villainTurnSystem,
} from './villain';

export interface GameConfig {
  board: BoardDef;
  seed: bigint;
  setup?: GameSetup;
  /** 覆盖起始资金；不设就用棋盘数据里的默认档。 */
  startCash?: number;
  rules?: GameRules;
  /** 股票表；不设 = 盘上没有股市（开发夹具用）。 */
  stocks?: StockSet;
  /** 节假日表；不设 = 只有固定公历四条。 */
  holidays?: HolidaySet;
  /** 命运卡池；不设 = 命运格抽不出牌。 */
  fateCards?: CardSet;
  /** 道具卡池；不设 = 手牌里的卡查不到卡面。 */
  itemCards?: CardSet;
  /** 新闻池；不设 = 踩到新闻中心抽不出任何一条。 */
  news?: NewsSet;
  /** 钉死开局日期；不设 = 2048 年随机一个月的 1 日。 */
  epoch?: GameDate;
}

export interface GameHandles {
  players: Entity[];
  order: TurnOrder;
  session: GameSession;
  rules: GameRules;
  /** 四笼子里的恶人（开局就有；`Hired` 的另外算）。 */
  villains: Entity[];
}

/** 开局装配：校验数据、建地块与玩家、装资源，最后把状态指向 `TurnStart`。 */
export function beginGame(world: World, config: GameConfig): GameHandles {
  const errs = config.board.validate();
  if (errs.length > 0) throw new Error(`棋盘校验失败：${errs.join('；')}`);
  if (config.stocks) {
    const stockErrs = config.stocks.validate();
    if (stockErrs.length > 0) throw new Error(`股票表校验失败：${stockErrs.join('；')}`);
  }
  const holidayErrs = config.holidays?.validate() ?? [];
  if (holidayErrs.length > 0) throw new Error(`节假日表校验失败：${holidayErrs.join('；')}`);
  const cardErrs = config.fateCards?.validate() ?? [];
  if (cardErrs.length > 0) throw new Error(`命运卡校验失败：${cardErrs.join('；')}`);
  const itemErrs = config.itemCards?.validate() ?? [];
  if (itemErrs.length > 0) throw new Error(`道具卡校验失败：${itemErrs.join('；')}`);
  const newsErrs = config.news?.validate() ?? [];
  if (newsErrs.length > 0) throw new Error(`新闻池校验失败：${newsErrs.join('；')}`);

  const board = config.board;
  const rules = config.rules ?? new GameRules();
  rules.startCash = config.startCash ?? board.startCash;

  const active = new ActiveBoard(board);
  for (const [id, e] of spawnLands(world, board)) active.lands.set(id, e);

  const rng = new Rng(config.seed);
  const epoch = config.epoch ?? new GameDate(EPOCH_YEAR, rng.pickEpochMonth(), 1);
  const setup = config.setup ?? defaultSetup();
  const players = spawnPlayers(world, rng, setup, rules.startCash, board.loopLen());
  for (const p of players) world.set(p, new Hand());
  spawnStartingChests(world, board, rng);
  spawnStartingGods(world, board, rng);
  // 四位恶人开局就在笼里；棋盘上没有监狱门时只能警告（他们永远保不出来）
  if (!hasDoor(board, 'Jail')) {
    console.warn('棋盘上没有监狱门：四位恶人无处可关，本局不生成');
  }
  const villains = hasDoor(board, 'Jail') ? spawnCagedVillains(world, board) : [];

  const stocks = config.stocks ?? new StockSet([]);
  for (const def of stocks.stocks) {
    world.spawn(
      new StockId(def.id),
      new StockPrice(def.base_price),
      new PriceHistory(),
      new StockState(def.base_price, 0, 0, 0, 0, 0, def.outstanding_shares, 0),
    );
  }

  world.setRes(rules);
  world.setRes(rng);
  world.setRes(active);
  world.setRes(stocks);
  world.setRes(config.holidays ?? new HolidaySet());
  world.setRes(new MarketClock());
  world.setRes(new AtmAccess());
  world.setRes(new CouponBoxes());
  // 道具供应池：开局配送从池里扣（05 §2.1：每名玩家各领 6 件基础道具）
  const supply = new ItemSupply();
  world.setRes(supply);
  for (const p of players) {
    const inv = world.get(p, Inventory);
    if (!inv) continue;
    for (const [kind, n] of inv.entries()) {
      for (let i = 0; i < n; i++) supply.take(kind);
    }
  }
  world.setRes(new ShopStock());
  world.setRes(new Jackpot());
  world.setRes(new ArcadeDeal());
  world.setRes(new CompanyLedgers());
  const fateCards = config.fateCards ?? new CardSet([]);
  world.setRes(fateCards);
  world.setRes(new ItemCards(config.itemCards ?? new CardSet([])));
  world.setRes(config.news ?? new NewsSet([]));
  world.setRes(Decks.dealt(fateCards.cards.length, rng));
  const order = new TurnOrder(players.slice());
  world.setRes(order);
  const session = new GameSession(config.seed, epoch);
  // 初始存款已经在库里：储备从它起算，取款/融资才有真金可动
  session.bankVault = players.reduce((sum, p) => sum + (world.get(p, BankBalance)?.deposit ?? 0), 0);
  world.setRes(session);
  world.setRes(new Landing());
  world.setRes(new PendingDecision());
  world.setRes(new PassiveGate());
  world.setRes(new MagicFilterOverride());
  world.setRes(new MagicRitual());
  world.setRes(new Corrections());
  world.setRes(new GodLanding());
  world.setRes(new BeatClock());
  world.setRes(new WalkClock());
  world.setRes(new WalkHalt());
  world.setRes(new LastRoll());
  world.setRes(new Paused(false));
  world.setRes(new PerformanceHold(false));
  // P14：AI 座位先验、节奏与本回合差事。每局重建 App，所以不需要跨局归零。
  world.setRes(new AiCadence());
  world.setRes(new AiClock());
  world.setRes(new AiErrands());
  const ledger = new Ledger(world);
  world.setRes(ledger);
  world.setRes(new Auction(ledger));
  // `Controller` 是必挂组件：漏挂按人类处理（「这个座位不动」看得见，反过来的静默代打没人报）
  setup.players.forEach((p, i) => {
    const player = players[i];
    if (player !== undefined) world.set(player, p.controller ?? Controller.human());
  });

  // 开局按流通池摇一次每回合可买量（原版 03 §4.7：载入地图时调用一次）
  refreshStockQuotas(world);
  setPhase(world, 'TurnStart');
  return { players, order, session, rules, villains };
}

/** 把切片的 system 挂到 App 上（顺序与 Rust `lib.rs` 一致）。 */
export function installCore(app: App): void {
  app.initState(TurnPhase);

  app.addSystems(
    'First',
    sys('advance_walk_clock', advanceWalkClockSystem)
      .runIf(inState(TurnPhase, 'Walking'))
      .runIf(notPaused)
      .runIf(notHeld),
    sys('advance_beat_clock', advanceBeatClockSystem).runIf(inBeat).runIf(notPaused).runIf(notHeld),
  );

  app.addSystems(
    'PreUpdate',
    // 回合前的 AI 差事：排在状态转移之前、世界 Update 之前；当帧写的消息当帧读得到
    sys('ai_roll', aiRollSystem)
      .runIf(inState(TurnPhase, 'WaitRoll'))
      .runIf(notPaused)
      .runIf(notHeld),
    // 窗口：电脑座位自己答，人类座位一个字都不碰
    sys('ai_answer', aiAnswerSystem).runIf(inState(TurnPhase, 'WaitDecision')).runIf(notPaused),
  );

  app.addSystems(
    OnEnter(TurnPhase, 'TurnStart'),
    chain(
      // 节日在新一天的第一个回合开始之前结算（一天 = 一轮，日期已在 `DayEnd` 推进）
      sys('calendar_fx', deliverCalendarEventsSystem),
      sys('begin_turn', beginTurnSystem),
      sys('tick_insurance', tickInsuranceSystem),
    ),
  );

  app.addSystems(
    'Update',
    // 恶人的回合：与玩家共用同一台意图机（先写请求，后面的掷骰/停留同帧消费）
    sys('villain_turn', villainTurnSystem)
      .runIf(inState(TurnPhase, 'WaitRoll'))
      .runIf(notPaused)
      .runIf(notHeld),
    sys('roll_dice', rollDiceSystem)
      .runIf(inState(TurnPhase, 'WaitRoll'))
      .runIf(notPaused)
      .runIf(notHeld),
    sys('place_item', placeItemSystem)
      .runIf(inState(TurnPhase, 'WaitRoll'))
      .runIf(notPaused)
      .runIf(notHeld),
    sys('remote_dice', remoteDiceSystem)
      .runIf(inState(TurnPhase, 'WaitRoll'))
      .runIf(notPaused)
      .runIf(notHeld),
    sys('take_stay', takeStaySystem)
      .runIf(inState(TurnPhase, 'WaitRoll'))
      .runIf(notPaused)
      .runIf(notHeld),
    sys('trade_request', tradeRequestSystem)
      .runIf(inState(TurnPhase, 'WaitRoll'))
      .runIf(notPaused)
      .runIf(notHeld),
    sys('play_card', playCardSystem)
      .runIf(inState(TurnPhase, 'WaitRoll'))
      .runIf(notPaused)
      .runIf(notHeld),
    // 土地公期满 → 恶犬接位：读 `GodLeft`，每帧跑（与 Rust 同一位置）
    sys('land_deity_succession', landDeitySuccessionSystem),
    sys('walk_step', walkStepSystem)
      .runIf(inState(TurnPhase, 'Walking'))
      .runIf(notPaused)
      .runIf(notHeld),
    // 恶人的擦肩行为：读 walk_step 这一帧发出的 `TileStepped`
    sys('robber_snatch', robberSnatchSystem),
    sys('hoodlum_toll', hoodlumTollSystem),
    // 小偷的赃物送货：读同一帧的 `ItemThieved`（雷/路障来自 walk_step，宝箱来自落格 OnEnter）
    sys('thief_deliver', thiefDeliverSystem),
    // 排在 walk_step 之后：instant 规则下整个行走一帧走完，ATM 要在落格那一帧就位。
    sys('grant_atm_access', grantAtmAccessSystem),
    sys('bank_op', bankOpSystem).runIf(notPaused),
    // 融资必须排在 bank_op 之后：储备透支是取款写下的，兜底要读到取款之后的储备
    sys('bank_financing', bankFinancingSystem).runIf(notPaused),
    sys('shop_op', shopOpSystem).runIf(notPaused),
    sys('shop_tool_op', shopToolOpSystem).runIf(notPaused),
    sys('bail_op', bailOpSystem).runIf(notPaused),
    // 保释成交当帧的出场行为（扫存款/偷点券）
    sys('on_hired', onHiredSystem).runIf(notPaused),
    sys('mortgage_op', mortgageOpSystem).runIf(notPaused),
    sys('remote_build', remoteBuildSystem).runIf(notPaused),
    // 建设窗口（P10c）：本地选设施与天使免费选型，逐笔办、办完窗口照开
    sys('build_op', buildOpSystem).runIf(notPaused),
    sys('lottery_op', lotteryOpSystem).runIf(notPaused),
    sys('insurance_claim', insuranceClaimSystem).runIf(notPaused),
    // 魔法屋：施法当帧提交门/拍卖（排在 decision 之前）
    sys('magic_spell', magicSpellSystem).runIf(notPaused),
    sys('decision', decisionSystem).runIf(inState(TurnPhase, 'WaitDecision')).runIf(notPaused),
    // 拍卖台：排在 decision 之后、被动门之前（与 Rust 的 chain 同一顺序）。
    // `auction_hold` 每帧维持窗口，出价只由 `AuctionMove` 推进。
    sys('auction_move', auctionMoveSystem).runIf(notPaused),
    sys('auction_hold', auctionHoldSystem).runIf(notPaused),
    sys('passive_answer', passiveAnswerSystem).runIf(inState(TurnPhase, 'WaitDecision')).runIf(notPaused),
    sys('minigame_score', minigameScoreSystem).runIf(inState(TurnPhase, 'WaitDecision')),
    sys('end_turn', endTurnSystem)
      .runIf(inState(TurnPhase, 'TurnEnd'))
      .runIf(notPaused)
      .runIf(notHeld),
    chain(sys('skip_beat', skipBeatSystem), sys('finish_beat', finishBeatSystem))
      .runIf(inBeat)
      .runIf(notPaused)
      .runIf(notHeld),
  );

  app.addSystems(
    OnEnter(TurnPhase, 'Landed'),
    chain(
      sys('settle_landing_occupancy', settleLandingOccupancySystem),
      sys('settle_god_landing', settleGodLandingSystem),
      sys('classify_landing', classifyLandingSystem),
      sys('settle_property', settlePropertyLanding),
      // 土地公：踩到的地直接归他 —— 排在地产结算之后，先照原样收这一趟的租再过户
      sys('settle_land_deity', settleLandDeityLandingSystem),
      sys('settle_company', settleCompanyLanding),
      sys('settle_bank', settleBankLanding),
      sys('settle_market', settleMarketLanding),
      sys('settle_deck', settleCardLanding),
      sys('settle_coupon', settleCouponLanding),
      sys('settle_shop', settleShopLanding),
      // 董事长白拿：排在换货之后，拿的就是「这一趟的货」
      sys('chairman_freebie', chairmanFreebieSystem),
      sys('settle_bail', settleBailLanding),
      sys('settle_lottery', settleLotteryLanding),
      sys('settle_arcade', settleArcadeLanding),
      // 新闻中心：结算完连收据都不摆，直接收尾（别的域都各有一张窗口）
      sys('settle_news', settleNewsLandingSystem),
      // 魔法屋：摇条件、筛人、直接把法术那一屏挂上（不占 HUD 格）
      sys('settle_magic', settleMagicLandingSystem),
      // 天使/恶魔的落脚动手：要看见「这一趟有没有窗口挂着」，所以排在保释之后
      sys('mark_god_landing', markGodLandingSystem),
      sys('close_landing', closeLandingSystem),
    ),
  );

  // 一天 = 一轮（01 §3.1）：上面这些只在**一轮的最后一位行动者**收尾后进 `DayEnd` 跑一次；
  // 普通玩家的 `TurnEnd` 只是把回合交下一位。
  app.addSystems(
    OnEnter(TurnPhase, 'DayEnd'),
    chain(
      // 原版每日顺序（02 §1、03 §4.1）：先算物价指数，再做股票日更新 ——
      // 所以 PI 里的股票市值读的是昨天收盘价
      sys('update_price_index', updatePriceIndexSystem),
      sys('market_tick', marketTickOnDayEndSystem),
      // 停摆计龄必须排在行情 tick 之后：先推行情再减天数，否则「停 1 天」当天就成 0
      sys('age_suspensions', ageSuspensionsSystem),
      sys('expire_land_status', expireLandStatusSystem),
      sys('wander_gods', wanderGodsSystem),
      sys('top_up_gods', topUpGodsSystem),
      sys('lottery_draw', drawLotterySystem),
      sys('month_end_interest', applyMonthEndInterestSystem),
      sys('jackpot_interest', accrueJackpotInterestSystem),
      // 一晚过完，新的一天从下一位（一轮的开头）的 `TurnStart` 开始
      sys('finish_day_end', finishDayEndSystem),
    ),
  );

  app.addSystems(OnEnter(TurnPhase, 'Over'), chain(sys('game_over', gameOverSystem)));

  app.addSystems(
    OnEnter(TurnPhase, 'Halted'),
    chain(sys('resolve_halt', resolveHaltSystem), sys('finish_halt', finishHaltSystem)),
  );
}

export { TurnPhase } from './phase';
export type { TurnPhaseName } from './phase';
