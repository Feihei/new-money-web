/** 银行（bank.rs）：ATM 资格、柜台窗口、月末结息。 */
import type { SysFn } from '../ecs/app';
import type { World } from '../ecs/world';
import { ActiveBoard } from './active';
import { dateOf, isMonthEnd } from './calendar';
import { Landing, PendingDecision } from './landing';
import { Msg, type BankOp } from './msgs';
import { phase } from './phase';
import { Ledger } from './settle';
import { GameSession } from './session';
import { MarketClock } from './stock';

/** 谁手里有 ATM 卡：路过后有效到**持有人自己的**下一回合开始。 */
export class AtmAccess {
  constructor(public player: number | null = null) {}

  allows(player: number): boolean {
    return this.player === player;
  }
}

/**
 * 哪种操作要在哪个窗口才准办。存/取 ATM 或柜台任一即可；借/还只在柜台。
 * 银行全年无休：日历只挡股市。
 */
export function bankOpAllowed(op: BankOp, atm: boolean, counter: boolean): boolean {
  switch (op) {
    case 'Deposit':
    case 'Withdraw':
      return atm || counter;
    case 'Borrow':
    case 'Repay':
      return counter;
    default: {
      const never: never = op;
      throw new Error(`unknown bank op ${String(never)}`);
    }
  }
}

/**
 * 「停止放款」还剩几天（0 = 照常营业）。灰按钮与规则层读同一句：
 * 停摆只挡借 —— 存、取、还三颗照旧，否则就是凭空给欠债的人多记一笔逾期。
 */
export function bankLendingHalted(session: GameSession): number {
  return session.suspensions.daysLeft('Bank');
}

function isBank(w: World, tile: number): boolean {
  return w.res(ActiveBoard).def.tile(tile)?.kind === 'bank';
}

/** 踩到银行格：开出柜台窗口，回合停在 `WaitDecision` 直到「办完」。 */
export const settleBankLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Bank') return;
  const bank = w.res(Ledger).bankOf(landing.player);
  w.send(Msg.BankVisited, { player: landing.player, deposit: bank.deposit, loan: bank.loan });
  w.res(PendingDecision).offer(landing.player, { kind: 'BankTeller' });
};

/** 月末结息：排在行情 tick 之后，读的是今天的新日期。 */
export const applyMonthEndInterestSystem: SysFn = (w) => {
  const today = dateOf(w.res(MarketClock).tick, w.res(GameSession).epoch);
  if (!isMonthEnd(today)) return;
  w.res(Ledger).applyInterestAll();
};

/** 走过银行格即解锁 ATM（路过与停下都算）。必须排在 walk_step 之后。 */
export const grantAtmAccessSystem: SysFn = (w, rt) => {
  const steps = rt.read(Msg.TileStepped);
  if (!w.hasRes(ActiveBoard)) return;
  const atm = w.res(AtmAccess);
  for (const step of steps) {
    if (isBank(w, step.tile)) atm.player = step.player;
  }
};

/** 办一笔银行操作：自由动作，不推进回合，也不该推进（§4.6 红线在 UI 侧的镜像）。 */
export const bankOpSystem: SysFn = (w, rt) => {
  const ph = phase(w);
  if (ph === 'Boot' || ph === 'Over') return;
  const atm = w.res(AtmAccess);
  const pending = w.res(PendingDecision);
  const ledger = w.res(Ledger);
  const lendingHalted = bankLendingHalted(w.res(GameSession));
  for (const r of rt.read(Msg.BankOpRequested)) {
    const behindCounter = pending.player === r.player && pending.about?.kind === 'BankTeller';
    if (!bankOpAllowed(r.op, atm.allows(r.player), behindCounter)) continue;
    // 新闻停贷期间不受理新贷款；还款不受影响
    if (r.op === 'Borrow' && lendingHalted > 0) continue;
    let moved = false;
    switch (r.op) {
      case 'Deposit':
        moved = ledger.deposit(r.player, r.amount);
        break;
      case 'Withdraw':
        moved = ledger.withdraw(r.player, r.amount);
        break;
      case 'Borrow':
        moved = ledger.borrow(r.player, r.amount);
        break;
      case 'Repay':
        moved = ledger.repay(r.player, r.amount);
        break;
      default: {
        const never: never = r.op;
        throw new Error(`unknown bank op ${String(never)}`);
      }
    }
    if (moved) w.send(Msg.BankOpDone, { player: r.player, op: r.op, amount: r.amount });
  }
};
