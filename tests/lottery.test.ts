/** 乐透（lottery.ts）：奖池是第三套账、独占号码、每月 15 号开奖、月末结息。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { dateOf, GameDate, HolidaySet } from '../src/core/game/calendar';
import { PendingDecision } from '../src/core/game/landing';
import {
  accrueJackpotInterestSystem,
  buyAllowed,
  drawLotterySystem,
  hasMustHitHolder,
  Jackpot,
  lotteryDenyLabel,
  soldNumbers,
  takenByOther,
} from '../src/core/game/lottery';
import { MarketClock } from '../src/core/game/stock';
import { marketTickOnDayEndSystem } from '../src/core/game/market';
import { Msg } from '../src/core/game/msgs';
import { setPhase, phase } from '../src/core/game/phase';
import { Bankrupt, LotteryTickets, StaySentence, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';
import { Rng } from '../src/core/rng';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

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

const LOTTERY_TILE = 20;

function makeGame(seed = 7n, epoch = new GameDate(2048, 1, 2)): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    stocks: undefined,
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch,
  });
  const ev = new Events(app.world);
  for (const t of [
    Msg.LotteryBought,
    Msg.JackpotChanged,
    Msg.LotteryDrawn,
    Msg.LotteryWon,
    Msg.CashChanged,
    Msg.PointsChanged,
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

/** 轮到第一人时把他挪到彩票格，把窗口开起来。 */
function openLottery(g: Game): Entity {
  const w = g.app.world;
  step(g);
  const p0 = g.order.current()!;
  w.get(p0, TokenPosition)!.tile = LOTTERY_TILE;
  setPhase(w, 'Landed');
  step(g);
  return p0;
}

describe('买券判据', () => {
  it('放行与顺序：窗口 → 号码 → 自持 → 被占 → 现金', () => {
    expect(buyAllowed(true, 7, 36, false, false, 10_000, 1_000)).toBeUndefined();
    expect(buyAllowed(false, 0, 36, true, true, 0, 1_000)).toBe('NoCounter');
    expect(buyAllowed(true, 0, 36, false, false, 10_000, 1_000)).toBe('BadNumber');
    expect(buyAllowed(true, 37, 36, false, false, 10_000, 1_000)).toBe('BadNumber');
    expect(buyAllowed(true, 7, 36, true, false, 10_000, 1_000)).toBe('AlreadyHeld');
    expect(buyAllowed(true, 7, 36, false, true, 10_000, 1_000)).toBe('Taken');
    expect(buyAllowed(true, 7, 36, false, false, 999, 1_000)).toBe('TooBroke');
  });

  it('五种拒绝说五句不同的话', () => {
    const labels = (['NoCounter', 'BadNumber', 'AlreadyHeld', 'Taken', 'TooBroke'] as const).map(
      lotteryDenyLabel,
    );
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('号码独占', () => {
  it('别人手里的号读得到；自己手里的不算「被占」', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    const ledger = w.res(Ledger);
    w.get(p1, LotteryTickets)!.add(7);

    expect(takenByOther(w, ledger, p0, 7)).toBe(true);
    expect(takenByOther(w, ledger, p1, 7)).toBe(false);
    expect(takenByOther(w, ledger, p0, 8)).toBe(false);
  });

  it('破产的人占着的号不算数（一期一结后号必须能放出来）', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    w.get(p1, LotteryTickets)!.add(7);
    w.set(p1, new Bankrupt());

    expect(takenByOther(w, w.res(Ledger), p0, 7)).toBe(false);
  });
});

describe('彩票中心窗口', () => {
  it('踩到彩票格开出窗口；买一注：现金进池、凭据两条、同号不再受理', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = openLottery(g);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('Lottery');

    w.send(Msg.BuyTicketRequested, { player: p0, number: 7 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(9_000);
    expect(w.res(Jackpot).pot).toBe(1_000);
    expect(w.get(p0, LotteryTickets)!.holds(7)).toBe(true);
    expect(g.ev.of(Msg.LotteryBought)).toEqual([{ player: p0, number: 7, price: 1_000 }]);
    expect(g.ev.of(Msg.JackpotChanged)).toEqual([{ delta: 1_000, balance: 1_000, why: 'Ticket' }]);
    // 买券是玩家自己掏钱：这 1000 元走 `CashChanged`；池子自己的涨落只发 `JackpotChanged`
    expect(g.ev.of(Msg.CashChanged)).toEqual([{ player: p0, delta: -1_000, balance: 9_000 }]);

    w.send(Msg.BuyTicketRequested, { player: p0, number: 7 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(9_000);
    expect(g.ev.of(Msg.LotteryBought).length).toBe(1);
  });

  it('每次停留只能买 1 张：同帧第二注不生效，买完即离柜', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = openLottery(g);
    const p1 = g.players[1]!;
    w.get(p1, LotteryTickets)!.add(5);

    w.send(Msg.BuyTicketRequested, { player: p0, number: 3 });
    w.send(Msg.BuyTicketRequested, { player: p0, number: 4 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(9_000);
    expect(w.res(Jackpot).pot).toBe(1_000);
    expect(w.get(p0, LotteryTickets)!.numbers).toEqual([3]);
    expect(w.res(PendingDecision).active()).toBeUndefined();

    // 再开一次窗口买别人的号与超界号都被拒，窗口留在原地
    openLottery(g);
    w.send(Msg.BuyTicketRequested, { player: p0, number: 5 });
    w.send(Msg.BuyTicketRequested, { player: p0, number: 37 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(9_000);
    expect(w.get(p0, LotteryTickets)!.numbers).toEqual([3]);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('Lottery');
  });

  it('不在彩票中心的请求被拒；离开之后窗口关掉', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;

    w.send(Msg.BuyTicketRequested, { player: p0, number: 7 });
    step(g);
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);
    expect(w.res(Jackpot).pot).toBe(0);
    expect(g.ev.of(Msg.LotteryBought)).toEqual([]);

    openLottery(g);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g, 2);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });
});

describe('开奖与结息', () => {
  it('15 号开奖：中的那位独得整池，全场的券清空', () => {
    const g = makeGame(5n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    step(g);
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    // 彩票流此前一笔未取，用同一个种子把这一期会开出的号先算出来（判据要可复现）
    const expected = new Rng(5n).pickLottery(1, 36);
    const other = expected === 1 ? 2 : 1;
    w.get(p0, LotteryTickets)!.add(expected);
    w.get(p1, LotteryTickets)!.add(other);
    w.res(Jackpot).pot = 3_000;

    w.res(MarketClock).tick = 13; // 1 月 14 日
    const rt = new SystemRuntime(w);
    marketTickOnDayEndSystem(w, rt);
    expect(dateOf(w.res(MarketClock).tick, g.session.epoch).toString()).toBe('2048-01-15');

    drawLotterySystem(w, rt);
    g.ev.collect();
    const drawn = g.ev.of(Msg.LotteryDrawn);
    expect(drawn).toEqual([{ number: expected, winner: p0, pot: 3_000 }]);
    expect(w.get(p0, Wallet)!.cash).toBe(13_000);
    expect(w.res(Jackpot).pot).toBe(0);
    expect(w.res(Jackpot).lastDraw).toBe(expected);
    expect(w.get(p0, LotteryTickets)!.numbers).toEqual([]);
    expect(w.get(p1, LotteryTickets)!.numbers).toEqual([]);
    expect(g.ev.of(Msg.LotteryWon)).toEqual([{ player: p0, number: expected, amount: 3_000 }]);
  });

  it('不是 15 号不开奖', () => {
    const g = makeGame(5n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    step(g);
    w.res(Jackpot).pot = 1_000;
    w.res(MarketClock).tick = 12; // 1 月 13 日
    drawLotterySystem(w, new SystemRuntime(w));
    expect(g.ev.of(Msg.LotteryDrawn)).toEqual([]);
    expect(w.res(Jackpot).pot).toBe(1_000);
  });

  it('一张都没卖出时跳过开奖：不抽号、不发凭据、奖池原样累积', () => {
    const g = makeGame(5n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    step(g);
    w.res(Jackpot).pot = 1_500;
    w.res(MarketClock).tick = 14; // 1 月 15 日
    drawLotterySystem(w, new SystemRuntime(w));
    expect(g.ev.of(Msg.LotteryDrawn)).toEqual([]);
    expect(w.res(Jackpot).pot).toBe(1_500);
    expect(w.res(Jackpot).lastDraw).toBeNull();
  });

  it('持票 ≥ 11 张必中：开奖号从已售号码里抽，每期必有人独得', () => {
    const g = makeGame(5n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    step(g);
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    // p0 持 11 张（触发保底），p1 持 1 张；已售号码共 12 个
    for (let n = 1; n <= 11; n++) w.get(p0, LotteryTickets)!.add(n);
    w.get(p1, LotteryTickets)!.add(36);
    const ledger = w.res(Ledger);
    expect(hasMustHitHolder(w, ledger)).toBe(true);
    expect(soldNumbers(w, ledger, 36)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 36]);

    const sold = soldNumbers(w, ledger, 36);
    const index = new Rng(5n).pickLottery(0, sold.length - 1);
    const expected = sold[index]!;
    w.res(Jackpot).pot = 3_000;
    w.res(MarketClock).tick = 14; // 1 月 15 日
    drawLotterySystem(w, new SystemRuntime(w));
    g.ev.collect();

    const winner = expected <= 11 ? p0 : p1;
    expect(g.ev.of(Msg.LotteryDrawn)).toEqual([{ number: expected, winner, pot: 3_000 }]);
    expect(g.ev.of(Msg.LotteryWon)).toEqual([{ player: winner, number: expected, amount: 3_000 }]);
    expect(w.get(p0, LotteryTickets)!.numbers).toEqual([]);
    expect(w.get(p1, LotteryTickets)!.numbers).toEqual([]);
    expect(w.res(Jackpot).pot).toBe(0);
  });

  it('保底门槛是 11 张：10 张不算，第 11 张才触发', () => {
    const g = makeGame(5n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    step(g);
    const p0 = g.players[0]!;
    const ledger = w.res(Ledger);
    const tickets = w.get(p0, LotteryTickets)!;
    for (let n = 1; n <= 10; n++) tickets.add(n);
    expect(hasMustHitHolder(w, ledger)).toBe(false);
    tickets.add(11);
    expect(hasMustHitHolder(w, ledger)).toBe(true);
  });

  it('没人猜中：池与券都留到下月', () => {
    const g = makeGame(5n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    step(g);
    const p1 = g.players[1]!;
    const expected = new Rng(5n).pickLottery(1, 36);
    const misses = expected === 1 ? 2 : 1;
    w.get(p1, LotteryTickets)!.add(misses);
    w.res(Jackpot).pot = 1_500;
    w.res(MarketClock).tick = 14; // 1 月 15 日
    drawLotterySystem(w, new SystemRuntime(w));
    g.ev.collect();

    const drawn = g.ev.of(Msg.LotteryDrawn);
    expect(drawn).toEqual([{ number: expected, winner: null, pot: 1_500 }]);
    expect(w.res(Jackpot).pot).toBe(1_500);
    expect(w.get(p1, LotteryTickets)!.numbers).toEqual([misses]);
  });

  it('月末给池子结 5% 息，只有那一天；0 元不发凭据', () => {
    const g = makeGame(5n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    step(g);
    const rt = new SystemRuntime(w);
    w.res(Jackpot).pot = 1_000;

    w.res(MarketClock).tick = 29; // 1 月 30 日
    accrueJackpotInterestSystem(w, rt);
    g.ev.collect();
    expect(w.res(Jackpot).pot).toBe(1_000);

    w.res(MarketClock).tick = 30; // 1 月 31 日
    accrueJackpotInterestSystem(w, rt);
    g.ev.collect();
    expect(w.res(Jackpot).pot).toBe(1_050);
    expect(g.ev.of(Msg.JackpotChanged)).toEqual([{ delta: 50, balance: 1_050, why: 'Interest' }]);

    w.res(Jackpot).pot = 0;
    accrueJackpotInterestSystem(w, rt);
    g.ev.collect();
    expect(g.ev.of(Msg.JackpotChanged).length).toBe(1);
  });

  it('走完一整轮结束的整条链：DayEnd 先推行情 tick，再就地开奖', () => {
    const g = makeGame(5n, new GameDate(2048, 1, 1));
    const w = g.app.world;
    const p0 = openLottery(g);
    const p1 = g.players.find((p) => p !== p0)!;
    const expected = new Rng(5n).pickLottery(1, 36);
    w.get(p0, LotteryTickets)!.add(expected);
    w.res(Jackpot).pot = 2_000;
    w.res(MarketClock).tick = 13; // 这一轮结束时正好是 1 月 15 日

    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    // 一天 = 一轮：让同一轮的最后一位原地停留，把这一轮走完才会进 DayEnd
    w.set(p1, new StaySentence(1));
    for (let i = 0; i < 120 && w.res(MarketClock).tick === 13; i++) {
      if (phase(w) === 'WaitRoll' && g.order.current() === p1) {
        w.send(Msg.RequestStay, { player: p1 });
      }
      step(g);
    }

    expect(dateOf(w.res(MarketClock).tick, g.session.epoch).toString()).toBe('2048-01-15');
    expect(g.ev.of(Msg.LotteryDrawn)).toEqual([{ number: expected, winner: p0, pot: 2_000 }]);
    expect(w.res(Jackpot).pot).toBe(0);
    expect(w.get(p0, Wallet)!.cash).toBe(12_000);
  });
});
