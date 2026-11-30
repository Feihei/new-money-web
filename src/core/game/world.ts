/** 对局装配与系统接线（world.rs + lib.rs 的切片）。 */
import { App, chain, inState, sys, OnEnter } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { applyMonthEndInterestSystem, AtmAccess, bankOpSystem, grantAtmAccessSystem, settleBankLanding } from './bank';
import { bailOpSystem, settleBailLanding } from './bail';
import type { BoardDef } from './board';
import { EPOCH_YEAR, GameDate, HolidaySet } from './calendar';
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
import { Landing, classifyLandingSystem, closeLandingSystem, decisionSystem, PendingDecision, settlePropertyLanding } from './landing';
import { spawnLands } from './land';
import { marketTickOnTurnEndSystem, settleMarketLanding, tradeRequestSystem } from './market';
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
import { defaultSetup, spawnPlayers, type GameSetup } from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';
import { expireLandStatusSystem } from './status';
import { MarketClock, PriceHistory, StockId, StockPrice, StockSet } from './stock';
import { PassiveGate, passiveAnswerSystem } from './passive';
import {
  advanceBeatClockSystem,
  beginTurnSystem,
  endTurnSystem,
  finishBeatSystem,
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
  /** 钉死开局日期；不设 = 2048 年随机一个月的 1 日。 */
  epoch?: GameDate;
}

export interface GameHandles {
  players: Entity[];
  order: TurnOrder;
  session: GameSession;
  rules: GameRules;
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

  const stocks = config.stocks ?? new StockSet([]);
  for (const def of stocks.stocks) {
    world.spawn(new StockId(def.id), new StockPrice(def.base_price), new PriceHistory());
  }

  world.setRes(rules);
  world.setRes(rng);
  world.setRes(active);
  world.setRes(stocks);
  world.setRes(config.holidays ?? new HolidaySet());
  world.setRes(new MarketClock());
  world.setRes(new AtmAccess());
  world.setRes(new CouponBoxes());
  world.setRes(new Jackpot());
  world.setRes(new ArcadeDeal());
  world.setRes(new CompanyLedgers());
  const fateCards = config.fateCards ?? new CardSet([]);
  world.setRes(fateCards);
  world.setRes(new ItemCards(config.itemCards ?? new CardSet([])));
  world.setRes(Decks.dealt(fateCards.cards.length, rng));
  const order = new TurnOrder(players.slice());
  world.setRes(order);
  const session = new GameSession(config.seed, epoch);
  world.setRes(session);
  world.setRes(new Landing());
  world.setRes(new PendingDecision());
  world.setRes(new PassiveGate());
  world.setRes(new Corrections());
  world.setRes(new GodLanding());
  world.setRes(new BeatClock());
  world.setRes(new WalkClock());
  world.setRes(new WalkHalt());
  world.setRes(new LastRoll());
  world.setRes(new Paused(false));
  world.setRes(new PerformanceHold(false));
  world.setRes(new Ledger(world));

  setPhase(world, 'TurnStart');
  return { players, order, session, rules };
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
    OnEnter(TurnPhase, 'TurnStart'),
    chain(sys('begin_turn', beginTurnSystem), sys('tick_insurance', tickInsuranceSystem)),
  );

  app.addSystems(
    'Update',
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
    // 排在 walk_step 之后：instant 规则下整个行走一帧走完，ATM 要在落格那一帧就位。
    sys('grant_atm_access', grantAtmAccessSystem),
    sys('bank_op', bankOpSystem).runIf(notPaused),
    sys('bail_op', bailOpSystem).runIf(notPaused),
    sys('mortgage_op', mortgageOpSystem).runIf(notPaused),
    sys('remote_build', remoteBuildSystem).runIf(notPaused),
    sys('lottery_op', lotteryOpSystem).runIf(notPaused),
    sys('insurance_claim', insuranceClaimSystem).runIf(notPaused),
    sys('decision', decisionSystem).runIf(inState(TurnPhase, 'WaitDecision')).runIf(notPaused),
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
      sys('settle_bail', settleBailLanding),
      sys('settle_lottery', settleLotteryLanding),
      sys('settle_arcade', settleArcadeLanding),
      // 天使/恶魔的落脚动手：要看见「这一趟有没有窗口挂着」，所以排在保释之后
      sys('mark_god_landing', markGodLandingSystem),
      sys('close_landing', closeLandingSystem),
    ),
  );

  app.addSystems(
    OnEnter(TurnPhase, 'TurnEnd'),
    chain(
      sys('market_tick', marketTickOnTurnEndSystem),
      sys('expire_land_status', expireLandStatusSystem),
      sys('wander_gods', wanderGodsSystem),
      sys('top_up_gods', topUpGodsSystem),
      sys('lottery_draw', drawLotterySystem),
      sys('month_end_interest', applyMonthEndInterestSystem),
      sys('jackpot_interest', accrueJackpotInterestSystem),
      sys('update_price_index', updatePriceIndexSystem),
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
