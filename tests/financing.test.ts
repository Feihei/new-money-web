/** 银行融资（P10d②）：储备、挪用、兜底、收回与存档。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import { bankFinancingSystem } from '../src/core/game/bank';
import { parseBoard } from '../src/core/game/board';
import { Msg } from '../src/core/game/msgs';
import { TurnPhase } from '../src/core/game/phase';
import { BankBalance, Wallet } from '../src/core/game/player';
import { resumeGame } from '../src/core/game/resume';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import { Ledger } from '../src/core/game/settle';
import { captureSnapshot } from '../src/core/game/snapshot';
import { StockSet } from '../src/core/game/stock';
import { beginGame, installCore } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = () =>
  parseBoard(readFileSync(new URL('../public/assets/data/boards/prototype.json', import.meta.url), 'utf8'));
const loadStocks = (): StockSet => StockSet.fromJson(readJson('stocks/stocks.json'));

function boot() {
  const board = loadBoard();
  const stocks = loadStocks();
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, { board, seed: 7n, rules: GameRules.instant(), stocks });
  // 单测手动跑 system 前先把状态机推进到对局中（Boot 会被银行 system 挡掉）
  app.world.state(TurnPhase).current = 'TurnStart';
  // 这些用例只测储备与融资本身，把开局对半分的那笔存款清零，好让期望值从 0 起算
  for (const p of handles.players) app.world.get(p, BankBalance)!.deposit = 0;
  app.world.res(GameSession).bankVault = 0;
  return { app, board, stocks, handles, world: app.world };
}

describe('银行储备', () => {
  it('存款进储备、取款出储备；单人取款不许取穿自己的存款', () => {
    const { world, handles } = boot();
    const [p0] = handles.players as [number, number];
    const ledger = world.res(Ledger);
    const session = world.res(GameSession);
    const wallet = world.get(p0, Wallet)!;
    const start = wallet.cash;

    expect(ledger.deposit(p0, 5_000)).toBe(true);
    expect(session.bankVault).toBe(5_000);
    expect(wallet.cash).toBe(start - 5_000);

    expect(ledger.withdraw(p0, 3_000)).toBe(true);
    expect(world.get(p0, BankBalance)!.deposit).toBe(2_000);
    expect(wallet.cash).toBe(start - 2_000);
    expect(session.bankVault).toBe(2_000);

    // 超出自己的存款：拒绝，账目一条不动
    expect(ledger.withdraw(p0, 5_000)).toBe(false);
    expect(world.get(p0, BankBalance)!.deposit).toBe(2_000);
    expect(wallet.cash).toBe(start - 2_000);
    expect(session.bankVault).toBe(2_000);
  });
});

describe('融资三件套', () => {
  it('挪用只挪真存着的钱，债记在董事长名下', () => {
    const { world, handles } = boot();
    const [p0, p1] = handles.players as [number, number];
    const ledger = world.res(Ledger);
    const chair = world.get(p0, BankBalance)!;
    const saver = world.get(p1, BankBalance)!;
    const cash0 = world.get(p0, Wallet)!.cash;

    ledger.deposit(p1, 4_000);
    expect(ledger.financingDraw(p0, p1, 10_000)).toBe(4_000);
    expect(saver.deposit).toBe(0);
    expect(chair.financing).toBe(4_000);
    expect(world.get(p0, Wallet)!.cash).toBe(cash0 + 4_000);
    expect(world.res(GameSession).bankVault).toBe(0);

    // 参数非法一条都不动
    expect(ledger.financingDraw(p0, p0, 1_000)).toBe(0);
    expect(ledger.financingDraw(p0, p1, -5)).toBe(0);
  });

  it('兜底用董事长现金补储备透支；收回时现金不足只还得出多少算多少', () => {
    const { world, handles } = boot();
    const [p0] = handles.players as [number, number];
    const ledger = world.res(Ledger);
    const session = world.res(GameSession);
    const chair = world.get(p0, BankBalance)!;
    const wallet = world.get(p0, Wallet)!;

    session.bankVault = -1_500;
    const cash = wallet.cash;
    expect(ledger.financingCover(p0)).toBe(1_500);
    expect(session.bankVault).toBe(0);
    expect(wallet.cash).toBe(cash - 1_500);
    expect(chair.financing).toBe(1_500);

    chair.financing = 5_000;
    wallet.cash = 2_000;
    expect(ledger.financingRecall(p0)).toBe(2_000);
    expect(chair.financing).toBe(0);
    expect(wallet.cash).toBe(0);
    expect(session.bankVault).toBe(2_000);
  });

  it('收回广播：不再是董事长的人被清算，现任董事长不受影响', () => {
    const { world, handles } = boot();
    const [p0, p1] = handles.players as [number, number];
    const ledger = world.res(Ledger);
    const a = world.get(p0, BankBalance)!;
    const b = world.get(p1, BankBalance)!;

    a.financing = 300;
    b.financing = 700;
    const rows = ledger.financingRecallAll(p0);

    expect(rows).toEqual([[p1, 700]]);
    expect(a.financing).toBe(300);
    expect(b.financing).toBe(0);
  });

  it('系统只认现任董事长，并按请求实挪', () => {
    const { world, handles } = boot();
    const [p0, p1] = handles.players as [number, number];
    const ledger = world.res(Ledger);
    ledger.setHoldings(p0, 'stock_003', 10);
    ledger.deposit(p1, 4_000);

    world.send(Msg.FinancingDrawRequested, { player: p1, ofPlayer: p0, amount: 1_000 });
    world.send(Msg.FinancingDrawRequested, { player: p0, ofPlayer: p1, amount: 3_000 });
    bankFinancingSystem(world, new SystemRuntime(world));

    const drawn = world.messages.read(Msg.FinancingDrawn, 0)[0];
    expect(drawn).toEqual([{ chairman: p0, amount: 3_000 }]);
    expect(world.get(p0, BankBalance)!.financing).toBe(3_000);
    expect(world.get(p1, BankBalance)!.deposit).toBe(1_000);
  });

  it('系统最后兜底负数储备，并把身份反超的旧董事长清算掉', () => {
    const { world, handles } = boot();
    const [p0, p1] = handles.players as [number, number];
    const ledger = world.res(Ledger);
    const session = world.res(GameSession);
    const chair = world.get(p0, BankBalance)!;
    const wallet = world.get(p0, Wallet)!;

    // 身份反超：p1 持股更多 → p0 的债当场清算
    ledger.setHoldings(p0, 'stock_003', 10);
    ledger.setHoldings(p1, 'stock_003', 20);
    chair.financing = 500;
    const cash = wallet.cash;
    session.bankVault = -800;

    bankFinancingSystem(world, new SystemRuntime(world));

    const recalled = world.messages.read(Msg.FinancingRecalled, 0)[0];
    expect(recalled).toEqual([{ player: p0, amount: 500 }]);
    expect(chair.financing).toBe(0);
    // 收回 500 进储备，兜底再由新董事长（p1）补 300
    expect(session.bankVault).toBe(0);
    expect(wallet.cash).toBe(cash - 500);

    const drawn = world.messages.read(Msg.FinancingDrawn, 0)[0];
    expect(drawn).toEqual([{ chairman: p1, amount: 300 }]);
    expect(world.get(p1, BankBalance)!.financing).toBe(300);
  });
});

describe('存档', () => {
  it('融资债与储备进快照；旧档缺字段时融资归零、储备按存款重算', () => {
    const { board, stocks, world, handles } = boot();
    const [p0, p1] = handles.players as [number, number];
    world.res(Ledger).deposit(p1, 1_500);
    world.get(p0, BankBalance)!.financing = 900;
    world.res(GameSession).bankVault = -200;

    const snap = captureSnapshot(world);
    expect(snap.session.bankVault).toBe(-200);
    expect(snap.players.find((p) => p.id === 0)!.bank.financing).toBe(900);

    const old = structuredClone(snap) as typeof snap;
    delete old.session.bankVault;
    delete old.session.lastGiftYear;
    delete old.session.lastEnvelopeYear;
    for (const p of old.players) delete p.bank.financing;

    const app2 = new App();
    installCore(app2);
    const resumed = resumeGame(app2.world, { board, stocks }, old);
    const deposits = old.players.reduce((sum, p) => sum + p.bank.deposit, 0);
    expect(app2.world.res(GameSession).bankVault).toBe(deposits);
    resumed.players.forEach((p) => expect(app2.world.get(p, BankBalance)!.financing).toBe(0));
  });
});
