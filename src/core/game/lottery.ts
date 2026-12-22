/** 乐透（lottery.rs 的切片）：奖池、买券、每月 15 号开奖。 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { dateOf, isDividendDay, isMonthEnd } from './calendar';
import { Landing, PendingDecision } from './landing';
import { Msg } from './msgs';
import { phase, setPhase } from './phase';
import { LotteryTickets } from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';
import { MarketClock } from './stock';

/** 奖池：不是任何人的钱包，动的每一笔发 `JackpotChanged` 而不是 `CashChanged`。 */
export class Jackpot {
  pot = 0;
  lastDraw: number | null = null;
}

/** 这一注买不成的原因；灰按钮文案与规则层拒绝共用这一张表。 */
export type LotteryDeny = 'NoCounter' | 'BadNumber' | 'AlreadyHeld' | 'Taken' | 'TooBroke';

export function lotteryDenyLabel(deny: LotteryDeny): string {
  switch (deny) {
    case 'NoCounter':
      return '先踩到彩票中心';
    case 'BadNumber':
      return '没有这个号';
    case 'AlreadyHeld':
      return '这个号你已经买过了';
    case 'Taken':
      return '这个号已经被别人买走了';
    case 'TooBroke':
      return '现金不够';
    default: {
      const never: never = deny;
      throw new Error(`unknown lottery deny ${String(never)}`);
    }
  }
}

/**
 * 这一注此刻买不买得成。顺序是「窗口 → 号码 → 钱」：窗口不对时后面几条都不必查；
 * 「号被别人占了」排在现金之前 —— 被占走的号有钱也买不成。
 */
export function buyAllowed(
  atCounter: boolean,
  number: number,
  numbers: number,
  held: boolean,
  taken: boolean,
  cash: number,
  price: number,
): LotteryDeny | undefined {
  if (!atCounter) return 'NoCounter';
  if (!Number.isInteger(number) || number < 1 || number > numbers) return 'BadNumber';
  if (held) return 'AlreadyHeld';
  if (taken) return 'Taken';
  if (cash < price) return 'TooBroke';
  return undefined;
}

/** 踩到彩票格：挂上窗口，回合停在 `WaitDecision` 直到玩家按「离开」。 */
export const settleLotteryLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Lottery') return;
  w.res(PendingDecision).offer(landing.player, { kind: 'Lottery' });
};

/** 柜台前是谁的窗口（只认踩到彩票格的那位）。 */
function atLotteryCounter(w: World, player: Entity): boolean {
  const active = w.res(PendingDecision).active();
  return active !== undefined && active[0] === player && active[1].kind === 'Lottery';
}

/** 这个号被别的活着的人占着没有（券本身就是唯一真相，不另立号码表）。 */
export function takenByOther(w: World, ledger: Ledger, player: Entity, number: number): boolean {
  for (const [holder, tickets] of w.q1(LotteryTickets)) {
    if (holder === player || !tickets.holds(number)) continue;
    if (!ledger.isBankrupt(holder)) return true;
  }
  return false;
}

/** 逐笔买券。自由动作：不推进回合，「离开」那一句才交还回合。 */
export const lotteryOpSystem: SysFn = (w, rt) => {
  const ph = phase(w);
  if (ph === 'Boot' || ph === 'Over') return;
  const rules = w.res(GameRules);
  const ledger = w.res(Ledger);
  const jackpot = w.res(Jackpot);
  for (const r of rt.read(Msg.BuyTicketRequested)) {
    const tickets = w.get(r.player, LotteryTickets);
    if (!tickets) continue;
    const deny = buyAllowed(
      atLotteryCounter(w, r.player),
      r.number,
      rules.lotteryNumbers,
      tickets.holds(r.number),
      takenByOther(w, ledger, r.player, r.number),
      ledger.balance(r.player),
      rules.ticketPrice,
    );
    if (deny !== undefined) continue;
    if (!ledger.tryDebit(r.player, rules.ticketPrice)) continue;
    if (!tickets.add(r.number)) continue;
    jackpot.pot += rules.ticketPrice;
    w.send(Msg.LotteryBought, { player: r.player, number: r.number, price: rules.ticketPrice });
    w.send(Msg.JackpotChanged, { delta: rules.ticketPrice, balance: jackpot.pot, why: 'Ticket' });
    // 每次停留只能买 1 张（06 §8）：买完即离开柜台、交还回合
    w.res(PendingDecision).clear();
    setPhase(w, 'TurnEnd');
  }
};

/** 这一期已售出的号码（存活玩家持有、按号码升序；破产者的号码释放）。 */
export function soldNumbers(w: World, ledger: Ledger, numbers: number): number[] {
  const held = new Set<number>();
  for (const [player] of ledger.solvent()) {
    const tickets = w.get(player, LotteryTickets);
    if (!tickets) continue;
    for (const n of tickets.numbers) {
      if (n >= 1 && n <= numbers) held.add(n);
    }
  }
  return [...held].sort((a, b) => a - b);
}

/** 是否有人持票 ≥ 11 张（06 §8：此时从已售号码里抽，必有人中）。 */
export function hasMustHitHolder(w: World, ledger: Ledger): boolean {
  return ledger.solvent().some(([player]) => (w.get(player, LotteryTickets)?.numbers.length ?? 0) >= 11);
}

/** 每月 15 号开奖，排在行情 tick 之后（读的是今天的新日期）。 */
export const drawLotterySystem: SysFn = (w) => {
  const rules = w.res(GameRules);
  const today = dateOf(w.res(MarketClock).tick, w.res(GameSession).epoch);
  if (!isDividendDay(today, rules.dividendDay)) return;
  const ledger = w.res(Ledger);
  const jackpot = w.res(Jackpot);
  // 一张都没卖出时跳过（06 §8）
  const sold = soldNumbers(w, ledger, rules.lotteryNumbers);
  if (sold.length === 0) return;
  const rng = w.res(Rng);
  const number = hasMustHitHolder(w, ledger)
    ? sold[rng.pickLottery(0, sold.length - 1)]!
    : rng.pickLottery(1, Math.max(1, rules.lotteryNumbers));
  const winner = ledger
    .solvent()
    .map(([player]) => player)
    .find((player) => w.get(player, LotteryTickets)?.holds(number) ?? false);
  const pot = jackpot.pot;

  if (winner !== undefined) {
    if (pot > 0) {
      ledger.credit(winner, pot);
      w.send(Msg.LotteryWon, { player: winner, number, amount: pot });
      jackpot.pot = 0;
      w.send(Msg.JackpotChanged, { delta: -pot, balance: 0, why: 'PaidOut' });
    }
    // 一期一结：有人猜中就把全场的券清掉（独占因此也是「换期」）
    for (const [, tickets] of w.q1(LotteryTickets)) tickets.clear();
  }
  jackpot.lastDraw = number;
  w.send(Msg.LotteryDrawn, { number, winner: winner ?? null, pot });
};

/** 月末给奖池结一次息（与储金结息同一天；0 元不发凭据）。 */
export const accrueJackpotInterestSystem: SysFn = (w) => {
  const rules = w.res(GameRules);
  const today = dateOf(w.res(MarketClock).tick, w.res(GameSession).epoch);
  if (!isMonthEnd(today)) return;
  const jackpot = w.res(Jackpot);
  if (jackpot.pot <= 0) return;
  const gain = Math.floor(jackpot.pot * rules.jackpotRate);
  if (gain <= 0) return;
  jackpot.pot += gain;
  w.send(Msg.JackpotChanged, { delta: gain, balance: jackpot.pot, why: 'Interest' });
};
