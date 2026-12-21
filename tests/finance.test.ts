/** 银行与证券（bank.rs / market.rs）：ATM 资格、柜台窗口、行情 tick、分红与账本中性。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { applyMonthEndInterestSystem, AtmAccess } from '../src/core/game/bank';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { dateOf, GameDate, HolidaySet } from '../src/core/game/calendar';
import {
  buyCost,
  buyPlan,
  depositInterest,
  depositPlan,
  dividendPerShare,
  loanPlan,
  repayPlan,
  sellPlan,
  sellProceeds,
  stockNext,
  withdrawPlan,
} from '../src/core/game/economy';
import { Owner } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/landing';
import { marketTickOnDayEndSystem, marketTrade, priceOf } from '../src/core/game/market';
import { Msg } from '../src/core/game/msgs';
import { phase, setPhase } from '../src/core/game/phase';
import { BankBalance, Heading, StockHoldings, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import { Ledger } from '../src/core/game/settle';
import { MarketClock, StockId, StockPrice, StockSet } from '../src/core/game/stock';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';
import { Rng } from '../src/core/rng';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const loadStocks = (): StockSet => StockSet.fromJson(readJson('stocks/stocks.json'));
const loadHolidays = (): HolidaySet => HolidaySet.fromJson(readJson('calendar/holidays.json'));

class Events {
  private cursors = new Map<unknown, number>();
  private all = new Map<unknown, unknown[]>();

  constructor(private readonly w: World) {}

  track<T>(type: MessageType<T>): void {
    if (!this.cursors.has(type)) this.cursors.set(type, 0);
  }

  collect(): void {
    for (const [type, cursor] of this.cursors) {
      const [msgs, next] = this.w.messages.read(type as MessageType<unknown>, cursor);
      this.cursors.set(type, next);
      const arr = this.all.get(type) ?? [];
      arr.push(...msgs);
      this.all.set(type, arr);
    }
  }

  of<T>(type: MessageType<T>): T[] {
    return (this.all.get(type) ?? []) as T[];
  }
}

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
  ev: Events;
}

/** 默认钉在 2048-01-02（周四）—— tick 0 就开盘，且不是节假日。 */
function makeGame(seed = 7n, epoch = new GameDate(2048, 1, 2)): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    stocks: loadStocks(),
    holidays: loadHolidays(),
    epoch,
  });
  const ev = new Events(app.world);
  for (const t of [
    Msg.TurnStarted,
    Msg.TurnEnded,
    Msg.TileStepped,
    Msg.PlayerArrived,
    Msg.CashChanged,
    Msg.BuyOffered,
    Msg.RentDue,
    Msg.PlayerBankrupt,
    Msg.GameOver,
    Msg.BankVisited,
    Msg.BankOpDone,
    Msg.StockTraded,
    Msg.StockVisited,
    Msg.StockPriceChanged,
  ]) {
    ev.track(t);
  }
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

function landEntity(g: Game, land: number): Entity {
  const e = g.app.world.res(ActiveBoard).lands.get(land);
  if (e === undefined) throw new Error(`land ${land} missing`);
  return e;
}

/** 把当前玩家挪到某格并把状态机推进到 Landed（与 turn_slice 同一套夹具）。 */
function forceLanding(g: Game, player: Entity, tile: number): void {
  g.app.world.get(player, TokenPosition)!.tile = tile;
  setPhase(g.app.world, 'Landed');
  step(g);
}

function autoplay(g: Game, targetTurns: number): void {
  let sentRoll: string | null = null;
  let sentDecision: string | null = null;
  for (let i = 0; i < 4000 && g.session.turnCount < targetTurns; i++) {
    const w = g.app.world;
    const ph = phase(w);
    if (ph === 'WaitRoll') {
      const key = `${g.session.turnCount}:${g.order.current()}`;
      if (sentRoll !== key) {
        sentRoll = key;
        w.send(Msg.RequestRoll, { player: g.order.current()!, dice: 0 });
      }
    } else if (ph === 'WaitDecision') {
      const pending = w.res(PendingDecision).active();
      if (pending) {
        const [asked, about] = pending;
        if (about.kind === 'Auction') {
          w.send(Msg.AuctionMove, { player: asked, what: 'Withdraw' });
        } else {
          const key = `${g.session.turnCount}:${asked}:${about.kind}`;
          if (sentDecision !== key) {
            sentDecision = key;
            const action =
              about.kind === 'Buy' ? 'Accept' : about.kind === 'Upgrade' ? 'Decline' : 'Acknowledge';
            w.send(Msg.DecisionChosen, { player: asked, action });
          }
        }
      }
    }
    step(g);
  }
  expect(g.session.turnCount, 'autoplay 没有跑够回合').toBeGreaterThanOrEqual(targetTurns);
}

/** 把回合推下去，直到指定玩家进入 `WaitRoll`（落格窗口一律「办完 / 不买」）。 */
function untilWaitRoll(g: Game, player: Entity): void {
  for (let i = 0; i < 400; i++) {
    const w = g.app.world;
    const ph = phase(w);
    if (ph === 'WaitRoll' && g.order.current() === player) return;
    if (ph === 'WaitRoll') {
      w.send(Msg.RequestRoll, { player: g.order.current()!, dice: 0 });
    } else if (ph === 'WaitDecision') {
      const active = w.res(PendingDecision).active();
      if (active) {
        const [asked, about] = active;
        const action = about.kind === 'Buy' || about.kind === 'Upgrade' ? 'Decline' : 'Acknowledge';
        w.send(Msg.DecisionChosen, { player: asked, action });
      }
    }
    step(g);
  }
  throw new Error(`没有等到玩家 ${player} 的 WaitRoll`);
}

describe('银行/股票纯函数', () => {
  it('存取借还的合法额', () => {
    expect(depositPlan(100, 100)).toBe(100);
    expect(depositPlan(101, 100)).toBeUndefined();
    expect(depositPlan(0, 100)).toBeUndefined();
    expect(withdrawPlan(100, 100)).toBe(100);
    expect(withdrawPlan(101, 100)).toBeUndefined();
    expect(loanPlan(100, 0, 100)).toBe(100);
    expect(loanPlan(1, 100, 100)).toBeUndefined();
    // 先扣存款再扣现金
    expect(repayPlan(500, 1000, 200, 300)).toEqual({ paid: 300, fromDeposit: 200, fromCash: 100 });
    expect(repayPlan(500, 100, 100, 300)).toBeUndefined();
    expect(repayPlan(500, 1000, 1000, 0)).toBeUndefined();
  });

  it('存款月息按 ×1.1 截断取增额；贷款不计息', () => {
    const rules = new GameRules();
    expect(depositInterest(10_000, rules)).toBe(1_000);
    expect(depositInterest(9_999, rules)).toBe(999);
    expect(depositInterest(0, rules)).toBe(0);
  });

  it('买卖取整方向相反，买不满按钱折算', () => {
    expect(buyCost(80, 10)).toBe(800);
    expect(buyCost(80.5, 3)).toBe(242);
    expect(sellProceeds(80.5, 3)).toBe(241);
    expect(buyPlan(80, 20_000, 1_000)).toEqual([250, 20_000]);
    expect(buyPlan(80, 100, 10)).toEqual([1, 80]);
    expect(buyPlan(80, 79, 10)).toBeUndefined();
    expect(sellPlan(80, 5, 10)).toEqual([5, 400]);
    expect(sellPlan(80, 0, 10)).toBeUndefined();
  });

  it('股价按原版算法：单日涨跌 ≤ ±10%，价格落在 1..9999', () => {
    const def = loadStocks().find('stock_001')!;
    let seed = 5;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) % 32768;
      return seed;
    };
    let price = def.base_price;
    let momentum = 0;
    for (let i = 0; i < 60; i++) {
      const step = stockNext(price, momentum, def, 0, rand);
      expect(step.price).toBeGreaterThanOrEqual(1);
      expect(step.price).toBeLessThanOrEqual(9999);
      expect(step.price).toBeLessThanOrEqual(price * 1.1 + 1e-3);
      expect(step.price).toBeGreaterThanOrEqual(price * 0.9 - 1e-3);
      expect(step.momentum).toBeGreaterThanOrEqual(-10);
      expect(step.momentum).toBeLessThanOrEqual(10);
      price = step.price;
      momentum = step.momentum;
    }
  });
});

describe('ATM 资格', () => {
  it('经过银行格就发卡：从 7 号格掷骰必过 8 号银行', () => {
    const g = makeGame(5n);
    const w = g.app.world;
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    step(g);

    w.get(p0, TokenPosition)!.tile = 7;
    w.get(p0, Heading)!.value = 'Forward';
    w.send(Msg.RequestRoll, { player: p0, dice: 0 });
    step(g, 4);

    expect(g.ev.of(Msg.TileStepped).some((s) => s.tile === 8)).toBe(true);
    expect(w.res(AtmAccess).allows(p0)).toBe(true);
    expect(w.res(AtmAccess).allows(p1)).toBe(false);
  });

  it('卡跟着人走：别人回合开始不清，自己回合开始才清', () => {
    const g = makeGame(5n);
    const w = g.app.world;
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    step(g);

    // 这里只测清除时点，发卡本身由上面那条用例覆盖
    w.res(AtmAccess).player = p0;
    untilWaitRoll(g, p1);
    expect(g.order.current()).toBe(p1);
    expect(w.res(AtmAccess).allows(p0)).toBe(true);

    untilWaitRoll(g, p0);
    expect(g.order.current()).toBe(p0);
    expect(w.res(AtmAccess).allows(p0)).toBe(false);
  });
});

describe('银行柜台', () => {
  it('初始资金现金、存款对半分，银行储备从初始存款起算', () => {
    const g = makeGame(3n);
    const w = g.app.world;
    for (const p of g.players) {
      expect(w.get(p, Wallet)!.cash).toBe(10_000);
      expect(w.get(p, BankBalance)!.deposit).toBe(10_000);
    }
    expect(w.res(GameSession).bankVault).toBe(20_000);
  });

  it('踩到银行格开柜台，存/取/借/还各走对那一列', () => {
    const g = makeGame(3n);
    const w = g.app.world;
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    step(g);

    // 柜台之前既无 ATM 也无窗口：静默拒绝
    w.send(Msg.BankOpRequested, { player: p0, op: 'Deposit', amount: 1_000 });
    step(g);
    expect(g.ev.of(Msg.BankOpDone)).toEqual([]);
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);

    forceLanding(g, p0, 8);
    expect(w.res(PendingDecision).active()).toEqual([p0, { kind: 'BankTeller' }]);
    expect(g.ev.of(Msg.BankVisited)).toEqual([{ player: p0, deposit: 10_000, loan: 0 }]);
    expect(phase(w)).toBe('Landed');

    // 可借额度 = 当前总资产（现金 10_000 + 存款 10_000 + 徐家汇 3_800 = 23_800）
    w.get(landEntity(g, 3), Owner)!.id = 0;

    w.send(Msg.BankOpRequested, { player: p0, op: 'Deposit', amount: 5_000 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(5_000);
    expect(w.get(p0, BankBalance)!.deposit).toBe(15_000);
    expect(g.ev.of(Msg.BankOpDone).at(-1)).toEqual({ player: p0, op: 'Deposit', amount: 5_000 });

    w.send(Msg.BankOpRequested, { player: p0, op: 'Withdraw', amount: 2_000 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(7_000);
    expect(w.get(p0, BankBalance)!.deposit).toBe(13_000);

    w.send(Msg.BankOpRequested, { player: p0, op: 'Borrow', amount: 7_000 });
    step(g);
    // 借款进存款，不进现金；第一笔定下到期日
    expect(w.get(p0, Wallet)!.cash).toBe(7_000);
    expect(w.get(p0, BankBalance)!.deposit).toBe(20_000);
    expect(w.get(p0, BankBalance)!.loan).toBe(7_000);
    expect(w.get(p0, BankBalance)!.loanDueDay).toBeGreaterThan(0);

    // 超限：累计负债 27_000 > 总资产 23_800 —— 静默拒绝，一分不动
    w.send(Msg.BankOpRequested, { player: p0, op: 'Borrow', amount: 20_000 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(7_000);
    expect(w.get(p0, BankBalance)!.deposit).toBe(20_000);
    expect(w.get(p0, BankBalance)!.loan).toBe(7_000);
    expect(g.ev.of(Msg.BankOpDone).length).toBe(3);

    // 还款先扣存款
    w.send(Msg.BankOpRequested, { player: p0, op: 'Repay', amount: 3_000 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(7_000);
    expect(w.get(p0, BankBalance)!.deposit).toBe(17_000);
    expect(w.get(p0, BankBalance)!.loan).toBe(4_000);

    // 柜台只认被挂着的那一位
    w.send(Msg.BankOpRequested, { player: p1, op: 'Deposit', amount: 1_000 });
    step(g);
    expect(w.get(p1, Wallet)!.cash).toBe(10_000);
    expect(w.get(p1, BankBalance)!.deposit).toBe(10_000);

    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('还款多还的部分不收，还清后到期日清 0；没地产也能按总资产借', () => {
    const g = makeGame(3n);
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g);
    forceLanding(g, p0, 8);

    const bank = w.get(p0, BankBalance)!;
    bank.loan = 500;
    bank.loanDueDay = 123;
    w.send(Msg.BankOpRequested, { player: p0, op: 'Repay', amount: 5_000 });
    step(g);
    expect(bank.loan).toBe(0);
    expect(bank.loanDueDay).toBe(0);
    expect(bank.deposit).toBe(9_500);
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);

    // 无地产时额度 = 现金 + 存款 = 20_000，借 1_000 进存款
    w.send(Msg.BankOpRequested, { player: p0, op: 'Borrow', amount: 1_000 });
    step(g);
    expect(bank.loan).toBe(1_000);
    expect(bank.deposit).toBe(10_500);
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);
  });

  it('月结只给无贷款者存款月息，贷款不计息；还清后当月恢复', () => {
    const g = makeGame(7n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    const [p0, p1] = g.players as [Entity, Entity];
    const a = w.get(p0, BankBalance)!;
    const b = w.get(p1, BankBalance)!;
    a.deposit = 10_000;
    a.loan = 5_000;
    b.deposit = 10_000;

    w.res(MarketClock).tick = 30; // 1 月 31 日：还没跨月
    applyMonthEndInterestSystem(w, new SystemRuntime(w));
    expect(a.deposit).toBe(10_000);

    w.res(MarketClock).tick = 31; // 2 月 1 日：跨月
    applyMonthEndInterestSystem(w, new SystemRuntime(w));
    expect(a.deposit, '有贷款拿不到月息').toBe(10_000);
    expect(a.loan, '贷款不计息').toBe(5_000);
    expect(b.deposit).toBe(11_000);

    // 还清后下一个月恢复月息（2048 是闰年：3 月 1 日 = tick 60）
    a.loan = 0;
    w.res(MarketClock).tick = 60;
    applyMonthEndInterestSystem(w, new SystemRuntime(w));
    expect(a.deposit).toBe(11_000);
    expect(w.messages.read(Msg.CashChanged, 0)[0]).toEqual([]);
  });
});

describe('证券交易', () => {
  it('掷骰前可买卖，掷骰后不受理，只认当前玩家', () => {
    const g = makeGame(3n);
    const w = g.app.world;
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    step(g);

    w.send(Msg.StockTradeRequested, { player: p0, stock: 'stock_001', side: 'Buy', shares: 10 });
    step(g);
    expect(g.ev.of(Msg.StockTraded)).toEqual([
      { player: p0, stock: 'stock_001', shares: 10, price: 80, side: 'Buy' },
    ]);
    // 买股走存款：现金不动，存款扣 800
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);
    expect(w.get(p0, BankBalance)!.deposit).toBe(9_200);
    expect(w.get(p0, StockHoldings)!.get('stock_001')).toBe(10);

    w.send(Msg.StockTradeRequested, { player: p1, stock: 'stock_001', side: 'Buy', shares: 10 });
    step(g);
    expect(w.get(p1, Wallet)!.cash).toBe(10_000);
    expect(w.get(p1, BankBalance)!.deposit).toBe(10_000);
    expect(w.get(p1, StockHoldings)!.get('stock_001')).toBe(0);
    expect(g.ev.of(Msg.StockTraded).length).toBe(1);

    w.send(Msg.StockTradeRequested, { player: p0, stock: 'stock_001', side: 'Sell', shares: 4 });
    step(g);
    expect(g.ev.of(Msg.StockTraded).at(-1)).toEqual({
      player: p0,
      stock: 'stock_001',
      shares: 4,
      price: 80,
      side: 'Sell',
    });
    // 卖股所得也进存款
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);
    expect(w.get(p0, BankBalance)!.deposit).toBe(9_520);
    expect(w.get(p0, StockHoldings)!.get('stock_001')).toBe(6);

    w.send(Msg.RequestRoll, { player: p0, dice: 0 });
    step(g, 3);
    w.send(Msg.StockTradeRequested, { player: p0, stock: 'stock_001', side: 'Sell', shares: 2 });
    step(g, 3);
    expect(g.ev.of(Msg.StockTraded).length).toBe(2);
    expect(w.get(p0, StockHoldings)!.get('stock_001')).toBe(6);
  });

  it('休市只挡股市：元旦与周日拒单，周六照常，银行照办', () => {
    const g = makeGame(3n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g);

    // tick 0 = 元旦，tick 4 = 1 月 5 日周日
    w.send(Msg.StockTradeRequested, { player: p0, stock: 'stock_001', side: 'Buy', shares: 1 });
    step(g);
    w.res(MarketClock).tick = 4;
    w.send(Msg.StockTradeRequested, { player: p0, stock: 'stock_001', side: 'Buy', shares: 1 });
    step(g);
    expect(g.ev.of(Msg.StockTraded)).toEqual([]);

    // tick 3 = 1 月 4 日周六（原版只有周日休市）照常开盘；tick 5 = 周一也能买
    w.res(MarketClock).tick = 3;
    w.send(Msg.StockTradeRequested, { player: p0, stock: 'stock_001', side: 'Buy', shares: 1 });
    step(g);
    expect(g.ev.of(Msg.StockTraded).length).toBe(1);
    w.res(MarketClock).tick = 5;
    w.send(Msg.StockTradeRequested, { player: p0, stock: 'stock_001', side: 'Buy', shares: 1 });
    step(g);
    expect(g.ev.of(Msg.StockTraded).length).toBe(2);

    // 同一张休市表不挡银行：元旦也一样能存
    forceLanding(g, p0, 8);
    const depositBefore = w.get(p0, BankBalance)!.deposit;
    w.send(Msg.BankOpRequested, { player: p0, op: 'Deposit', amount: 1_000 });
    step(g);
    expect(w.get(p0, BankBalance)!.deposit).toBe(depositBefore + 1_000);
  });

  it('每一轮结束推一次行情（一天 = 一轮），价格始终在区间内', () => {
    const g = makeGame(17n);
    autoplay(g, 8);
    // autoplay 停在刚收尾的那一帧（pending = DayEnd）；再走一步，晚间结算才把 tick 推上去
    step(g);
    const w = g.app.world;
    // 2 人局：8 个回合 = 4 轮 = 4 天
    expect(w.res(MarketClock).tick).toBe(4);
    expect(g.ev.of(Msg.StockPriceChanged).length).toBeGreaterThan(0);
    const set = loadStocks();
    for (const def of set.stocks) {
      const price = priceOf(w, def.id)!;
      expect(price).toBeGreaterThanOrEqual(def.price_floor);
      expect(price).toBeLessThanOrEqual(def.price_ceiling);
    }
  });

  it('15 号按持股分红，用的是当天推完的新价', () => {
    const g = makeGame(9n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    const p0 = g.players[0]!;
    w.res(Ledger).setHoldings(p0, 'stock_001', 10);
    // 钉住高价位，免得随机游走把股息压成 0（那是被测的另一件事）
    for (const [, id, price] of w.q2(StockId, StockPrice)) {
      if (id.value === 'stock_001') price.value = 300;
    }

    w.res(MarketClock).tick = 13; // 1 月 14 日
    const rt = new SystemRuntime(w);
    marketTickOnDayEndSystem(w, rt);
    expect(w.res(MarketClock).tick).toBe(14);
    expect(dateOf(w.res(MarketClock).tick, g.session.epoch).toString()).toBe('2048-01-15');

    const cash = w.messages.read(Msg.CashChanged, 0)[0];
    const expected = dividendPerShare(priceOf(w, 'stock_001')!, w.res(GameRules)) * 10;
    expect(expected).toBeGreaterThan(0);
    expect(cash).toEqual([{ player: p0, delta: expected, balance: 10_000 + expected }]);
    expect(w.get(p0, Wallet)!.cash).toBe(10_000 + expected);

    marketTickOnDayEndSystem(w, rt);
    expect(w.messages.read(Msg.CashChanged, 0)[0].length).toBe(1);
  });

  it('存款/借款/买股都不改变净资产的指数', () => {
    const g = makeGame(3n);
    const w = g.app.world;
    const p0 = g.players[0]!;
    const ledger = w.res(Ledger);
    expect(ledger.totalAssets()).toBe(40_000);

    expect(ledger.deposit(p0, 5_000)).toBe(true);
    expect(ledger.totalAssets()).toBe(40_000);
    expect(ledger.priceIndexCandidate()).toBe(1);
    expect(ledger.withdraw(p0, 5_000)).toBe(true);
    expect(ledger.totalAssets()).toBe(40_000);

    // 直接塞一块地会凭空抬总数（它绕过了购买），之后每一笔交易都要中性
    w.get(landEntity(g, 3), Owner)!.id = 0;
    expect(ledger.totalAssets()).toBe(43_800);
    expect(ledger.borrow(p0, 7_600)).toBe(true);
    expect(ledger.totalAssets()).toBe(43_800);
    // p0 总资产 23_800，已贷 7_600 → 再借 16_200 正好到顶，多 1 元拒
    expect(ledger.borrow(p0, 16_200)).toBe(true);
    expect(ledger.totalAssets()).toBe(43_800);
    expect(ledger.borrow(p0, 1)).toBe(false);

    expect(marketTrade(w, ledger, p0, 'stock_001', 'Buy', 10)).toEqual([10, 80]);
    expect(ledger.totalAssets()).toBe(43_800);
    expect(ledger.deposit(p0, 1_000)).toBe(true);
    expect(ledger.totalAssets()).toBe(43_800);
    expect(w.res(GameSession).turnCount).toBe(0);
  });
});

describe('均贫与均富', () => {
  it('均贫：两人现金合并平分，余数归发起人，存款不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1] = g.players as [Entity, Entity];
    const ledger = w.res(Ledger);
    w.get(p0, Wallet)!.cash = 10_000;
    w.get(p1, Wallet)!.cash = 15_001;
    const before0 = ledger.bankOf(p0).deposit;
    const before1 = ledger.bankOf(p1).deposit;

    ledger.shareCashPair(p0, p1);

    expect(ledger.balance(p0)).toBe(12_501);
    expect(ledger.balance(p1)).toBe(12_500);
    expect(ledger.bankOf(p0).deposit).toBe(before0);
    expect(ledger.bankOf(p1).deposit).toBe(before1);
  });

  it('均富：全场现金平分，余数按名单序一人一元，总额守恒', () => {
    const g = makeGame();
    const w = g.app.world;
    const [p0, p1] = g.players as [Entity, Entity];
    const extra = w.spawn(new Wallet(4));
    const ledger = w.res(Ledger);
    w.get(p0, Wallet)!.cash = 1_000;
    w.get(p1, Wallet)!.cash = 2_000;

    ledger.shareCashAll([p0, p1, extra]);

    expect([ledger.balance(p0), ledger.balance(p1), ledger.balance(extra)]).toEqual([1_002, 1_001, 1_001]);
    expect(ledger.bankOf(p0).deposit).toBe(10_000);
    expect(ledger.bankOf(p1).deposit).toBe(10_000);
  });
});
