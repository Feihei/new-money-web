/**
 * 银行对齐原版 02 §8（P0-4）：贷款无息 / 有贷款无月息、额度 = 总资产、
 * 借款进存款 + 90 天到期（周日/节假日顺延）、到期先存后现强制扣款、拒往/停贷计数。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { AI_PROFILES, Controller } from '../src/core/game/ai';
import { AtmAccess, bankOpDeny, type BankAccess } from '../src/core/game/bank';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet, type CardDef } from '../src/core/game/cards';
import {
  bankCounterActive,
  bankCounterAdd,
  bankCounterDays,
  bankCounterTick,
  calcMaxLoan,
  depositInterest,
  loanDueDay,
  loanPlan,
  repayPlan,
} from '../src/core/game/economy';
import { Owner } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { Bankrupt, BankBalance, StockHoldings, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { MarketClock } from '../src/core/game/stock';
import { beginTurnSystem } from '../src/core/game/turn';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (): BoardDef =>
  parseBoard(readFileSync(new URL('../public/assets/data/boards/prototype.json', import.meta.url), 'utf8'));

/** 原型盘 5 号格是命运格（与 cards.test 同一夹具）。 */
const FATE_TILE = 5;

interface Game extends GameHandles {
  app: App;
  world: World;
}

function makeGame(epoch = new GameDate(2048, 1, 1), fateCards?: CardSet): Game {
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board: loadBoard(),
    seed: 7n,
    rules: GameRules.instant(),
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    fateCards,
    epoch,
  });
  return { app, world: app.world, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) g.app.update();
}

function atCounter(g: Game, player: Entity): void {
  g.world.get(player, TokenPosition)!.tile = 8;
  setPhase(g.world, 'Landed');
  step(g);
}

describe('银行纯函数（02 §8）', () => {
  it('额度 = 总资产（不是地产价 × 倍数）；累计负债不超上限', () => {
    expect(calcMaxLoan(20_000)).toBe(20_000);
    expect(calcMaxLoan(-500)).toBe(0);
    expect(loanPlan(20_000, 0, 20_000)).toBe(20_000);
    expect(loanPlan(1, 20_000, 20_000)).toBeUndefined();
    expect(loanPlan(0, 0, 20_000)).toBeUndefined();
  });

  it('还款先扣存款再扣现金，不够则拒', () => {
    expect(repayPlan(5_000, 1_000, 4_000, 3_000)).toEqual({
      paid: 3_000,
      fromDeposit: 3_000,
      fromCash: 0,
    });
    expect(repayPlan(5_000, 2_500, 500, 3_000)).toEqual({
      paid: 3_000,
      fromDeposit: 500,
      fromCash: 2_500,
    });
    expect(repayPlan(3_000, 1_000, 1_000, 3_000)).toBeUndefined();
  });

  it('存款月息按 ×1.1 截断', () => {
    const rules = new GameRules();
    expect(depositInterest(10_000, rules)).toBe(1_000);
    expect(depositInterest(9_999, rules)).toBe(999);
    expect(depositInterest(0, rules)).toBe(0);
  });

  it('到期日 = 今天 + 90 天；周日顺延，节假日顺延', () => {
    const epoch = new GameDate(2048, 1, 1);
    const holidays = new HolidaySet();
    // 2048-01-01 周三：+4 天落在 1 月 5 日（tick 4）周日 → 顺延到周一（tick 5）
    expect(loanDueDay(0, epoch, holidays, 4)).toBe(5);
    // 2048-01-06 周一 + 90 天 = 4 月 5 日周日 → 顺延到周一
    expect(loanDueDay(5, epoch, holidays, 90)).toBe(96);
    // +359 天落在 12 月 25 日圣诞 → 顺延一天
    expect(loanDueDay(0, epoch, holidays, 359)).toBe(360);
  });

  it('拒往/停贷计数：末日标记（-1）当回合仍生效，下回合清 0', () => {
    expect(bankCounterActive(0)).toBe(false);
    expect(bankCounterActive(1)).toBe(true);
    expect(bankCounterTick(2)).toBe(1);
    expect(bankCounterTick(1)).toBe(-1);
    expect(bankCounterActive(-1)).toBe(true);
    expect(bankCounterTick(-1)).toBe(0);
    expect(bankCounterDays(0)).toBe(0);
    expect(bankCounterDays(1)).toBe(2);
    expect(bankCounterDays(-1)).toBe(1);
    expect(bankCounterAdd(0, 30)).toBe(30);
    expect(bankCounterAdd(5, 30)).toBe(35);
    expect(bankCounterAdd(-1, 30)).toBe(30);
  });

  it('银行操作判据表：窗口 / 拒往 / 停贷（人类取款被拒，电脑仍可提）', () => {
    const base: BankAccess = {
      atm: true,
      counter: false,
      rejected: false,
      lendingHalted: false,
      human: true,
    };
    expect(bankOpDeny('Deposit', base)).toBeUndefined();
    expect(bankOpDeny('Withdraw', base)).toBeUndefined();
    expect(bankOpDeny('Borrow', base)).toBe('CounterOnly');
    expect(bankOpDeny('Repay', base)).toBe('CounterOnly');
    expect(bankOpDeny('Deposit', { ...base, atm: false })).toBe('NoWindow');
    expect(bankOpDeny('Borrow', { ...base, counter: true })).toBeUndefined();

    expect(bankOpDeny('Deposit', { ...base, rejected: true })).toBe('Rejected');
    expect(bankOpDeny('Withdraw', { ...base, rejected: true })).toBe('Rejected');
    expect(bankOpDeny('Borrow', { ...base, counter: true, rejected: true })).toBe('Rejected');
    expect(bankOpDeny('Repay', { ...base, counter: true, rejected: true })).toBe('Rejected');

    const halted: BankAccess = { ...base, counter: true, lendingHalted: true };
    expect(bankOpDeny('Deposit', halted)).toBeUndefined();
    expect(bankOpDeny('Repay', halted)).toBeUndefined();
    expect(bankOpDeny('Borrow', halted)).toBe('LendingHalted');
    expect(bankOpDeny('Withdraw', halted)).toBe('WithdrawHalted');
    expect(bankOpDeny('Withdraw', { ...halted, human: false })).toBeUndefined();
  });
});

describe('贷款与存款（02 §8.4–8.5）', () => {
  it('额度 = 总资产；借款进存款、定下到期日；再借不改到期日；还清清到期日', () => {
    const g = makeGame(new GameDate(2048, 1, 1));
    const w = g.world;
    const p0 = g.players[0]!;
    const ledger = w.res(Ledger);
    const bank = w.get(p0, BankBalance)!;
    w.get(w.res(ActiveBoard).lands.get(0)!, Owner)!.id = 0; // 地价 1500

    // 总资产 = 现金 10_000 + 存款 10_000 + 地 1500 = 21_500
    expect(ledger.loanLimit(p0)).toBe(21_500);
    expect(ledger.borrow(p0, 21_501)).toBe(false);
    expect(bank.loan).toBe(0);

    // tick 5 = 1 月 6 日周一；+90 天落在周日 → 到期日顺延到 tick 96
    w.res(MarketClock).tick = 5;
    expect(ledger.borrow(p0, 21_500)).toBe(true);
    expect(bank.loan).toBe(21_500);
    expect(bank.deposit).toBe(31_500);
    expect(ledger.balance(p0), '借款进存款，不进现金').toBe(10_000);
    expect(bank.loanDueDay).toBe(96);
    expect(ledger.borrow(p0, 1), '累计负债到顶').toBe(false);

    // 第二次借款沿用第一笔到期日：先还 1_000 再由额度内借回，日期不被改写
    w.res(MarketClock).tick = 20;
    expect(ledger.repay(p0, 1_000)).toBe(true);
    expect(bank.loanDueDay).toBe(96);
    expect(ledger.borrow(p0, 1_000)).toBe(true);
    expect(bank.loanDueDay).toBe(96);

    // 还清：先扣存款、到期日清 0
    const depositBefore = bank.deposit;
    expect(ledger.repay(p0, bank.loan)).toBe(true);
    expect(bank.loan).toBe(0);
    expect(bank.deposit).toBe(depositBefore - 21_500);
    expect(bank.loanDueDay).toBe(0);
  });

  it('月结：贷款中无存款月息、贷款不计息；还清后当月恢复', () => {
    const g = makeGame(new GameDate(2048, 1, 1));
    const w = g.world;
    const [p0, p1] = g.players as [Entity, Entity];
    const ledger = w.res(Ledger);
    const a = w.get(p0, BankBalance)!;
    const b = w.get(p1, BankBalance)!;
    a.deposit = 12_000;
    a.loan = 2_000;
    b.deposit = 10_000;

    ledger.applyInterestAll();
    expect(a.deposit, '有贷款拿不到月息').toBe(12_000);
    expect(a.loan, '贷款不计息').toBe(2_000);
    expect(b.deposit).toBe(11_000);

    // 还清当月（下一次月结）恢复
    expect(ledger.repay(p0, 2_000)).toBe(true);
    expect(a.deposit, '还款先扣存款').toBe(10_000);
    ledger.applyInterestAll();
    expect(a.deposit).toBe(11_000);
  });

  it('到期强制扣款：先扣存款再扣现金，不卖股票地产', () => {
    const g = makeGame(new GameDate(2048, 1, 1));
    const w = g.world;
    const p0 = g.players[0]!;
    const bank = w.get(p0, BankBalance)!;
    bank.deposit = 7_000;
    w.get(p0, Wallet)!.cash = 5_000;
    bank.loan = 9_000;
    bank.loanDueDay = 10;
    w.res(MarketClock).tick = 10;

    beginTurnSystem(w, new SystemRuntime(w));
    expect(bank.loan).toBe(0);
    expect(bank.loanDueDay).toBe(0);
    expect(bank.deposit).toBe(0);
    expect(w.get(p0, Wallet)!.cash).toBe(3_000);
    expect(w.has(p0, Bankrupt)).toBe(false);
  });

  it('到期扣款把现金也扣穿 → 当场破产；拒绝往来期间强制扣款照常', () => {
    const g = makeGame(new GameDate(2048, 1, 1));
    const w = g.world;
    const p0 = g.players[0]!;
    const bank = w.get(p0, BankBalance)!;
    bank.deposit = 2_000;
    w.get(p0, Wallet)!.cash = 1_000;
    bank.loan = 5_000;
    bank.loanDueDay = 10;
    bank.bankRejectDays = 5; // 拒往不能挡强制扣款
    w.get(p0, StockHoldings)!.set('stock_001', 10);
    w.res(MarketClock).tick = 10;

    beginTurnSystem(w, new SystemRuntime(w));
    expect(bank.loan).toBe(0);
    expect(bank.deposit).toBe(0);
    expect(w.get(p0, Wallet)!.cash).toBe(0);
    expect(w.has(p0, Bankrupt)).toBe(true);
    expect(w.get(p0, StockHoldings)!.get('stock_001'), '不变卖股票').toBe(10);
  });
});

describe('拒往 / 停贷（02 §8.2）', () => {
  it('回合开始递减计数，最后一天的下一回合才失效', () => {
    const g = makeGame();
    const w = g.world;
    const p0 = g.players[0]!;
    const bank = w.get(p0, BankBalance)!;
    bank.bankRejectDays = 1;
    bank.bankHaltDays = 2;

    const rt = new SystemRuntime(w);
    beginTurnSystem(w, rt);
    expect(bank.bankRejectDays).toBe(-1);
    expect(bank.bankHaltDays).toBe(1);
    expect(w.res(Ledger).bankRejected(p0)).toBe(true);

    beginTurnSystem(w, rt);
    expect(bank.bankRejectDays).toBe(0);
    expect(bank.bankHaltDays).toBe(-1);
    expect(w.res(Ledger).bankRejected(p0)).toBe(false);
    expect(w.res(Ledger).lendingHalted(p0)).toBe(true);

    beginTurnSystem(w, rt);
    expect(bank.bankHaltDays).toBe(0);
    expect(w.res(Ledger).lendingHalted(p0)).toBe(false);
  });

  it('拒绝往来挡住存取借还；停贷只挡借与人类取款，电脑仍可提款', () => {
    const g = makeGame();
    const w = g.world;
    const [p0, p1] = g.players as [Entity, Entity];
    const ledger = w.res(Ledger);
    const bank0 = w.get(p0, BankBalance)!;
    const bank1 = w.get(p1, BankBalance)!;
    step(g); // 进 WaitRoll
    w.res(AtmAccess).player = p0;

    // 拒绝往来：存款也办不了
    bank0.bankRejectDays = 1;
    w.send(Msg.BankOpRequested, { player: p0, op: 'Deposit', amount: 1_000 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);
    expect(bank0.deposit).toBe(10_000);

    // 停贷：人类存款照办，取款被拒
    bank0.bankRejectDays = 0;
    bank0.bankHaltDays = 1;
    w.send(Msg.BankOpRequested, { player: p0, op: 'Withdraw', amount: 1_000 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);
    expect(bank0.deposit).toBe(10_000);
    w.send(Msg.BankOpRequested, { player: p0, op: 'Deposit', amount: 1_000 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(9_000);
    expect(bank0.deposit).toBe(11_000);

    // 电脑（原版托管/电脑分支）在停贷期间仍可提款
    w.set(p1, Controller.ai(AI_PROFILES.PLAIN));
    bank1.bankHaltDays = 1;
    w.res(AtmAccess).player = p1;
    w.send(Msg.BankOpRequested, { player: p1, op: 'Withdraw', amount: 1_000 });
    step(g);
    expect(bank1.deposit).toBe(9_000);
    expect(w.get(p1, Wallet)!.cash).toBe(11_000);
  });

  it('柜台窗口：停贷期间借不了款，还款照办', () => {
    const g = makeGame();
    const w = g.world;
    const p0 = g.players[0]!;
    const ledger = w.res(Ledger);
    const bank = w.get(p0, BankBalance)!;
    step(g);
    atCounter(g, p0);
    expect(w.res(PendingDecision).active()).toEqual([p0, { kind: 'BankTeller' }]);

    bank.bankHaltDays = 1;
    w.send(Msg.BankOpRequested, { player: p0, op: 'Borrow', amount: 1_000 });
    step(g);
    expect(bank.loan).toBe(0);
    expect(bank.deposit).toBe(10_000);

    bank.loan = 500;
    w.send(Msg.BankOpRequested, { player: p0, op: 'Repay', amount: 500 });
    step(g);
    expect(bank.loan).toBe(0);
    expect(ledger.bankOf(p0).deposit).toBe(9_500);
  });

  it('命运「支票跳票」：拒绝往来加 30 天', () => {
    const def: CardDef = {
      id: 'fate_jump',
      type: 'fate',
      title: '命运',
      desc: '支票跳票，银行拒绝往来一个月',
      target: 'self',
      passive: null,
      costPoints: 0,
      stock: 0,
      effects: [{ action: 'bank_reject', days: 30 }],
    };
    const g = makeGame(new GameDate(2048, 1, 2), new CardSet([def]));
    const w = g.world;
    const p0 = g.players[0]!;
    step(g);
    w.get(p0, TokenPosition)!.tile = FATE_TILE;
    setPhase(w, 'Landed');
    step(g);

    expect(w.res(Ledger).bankRejected(p0)).toBe(true);
    expect(w.get(p0, BankBalance)!.bankRejectDays).toBe(30);
  });
});
