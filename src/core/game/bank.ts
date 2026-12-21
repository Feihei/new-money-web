/** 银行（bank.rs）：ATM 资格、柜台窗口、月末结息。 */
import type { SysFn } from '../ecs/app';
import type { World } from '../ecs/world';
import { ActiveBoard } from './active';
import { dateOf } from './calendar';
import { chairmanOf, FINANCE_STOCK } from './company';
import { Landing, PendingDecision } from './landing';
import { Msg, type BankOp } from './msgs';
import { phase } from './phase';
import { Controller } from './player';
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
 * 一次银行操作的此刻环境（原版 02 §8.1–8.2）。灰按钮与规则层读同一张判据表。
 */
export interface BankAccess {
  /** 路过银行格拿到的 ATM 卡（存/取）。 */
  atm: boolean;
  /** 站在银行格上，柜台还开着（四件事都能办）。 */
  counter: boolean;
  /** 拒绝往来：存、提、借、还、融资全停（到期强制扣款照常）。 */
  rejected: boolean;
  /** 暂停放款：不能借款；人类不能提款（电脑 ATM 仍可提）。 */
  lendingHalted: boolean;
  /** 这位玩家是真人（托管/电脑走另一条口径）。 */
  human: boolean;
}

/** 银行操作被拒的理由；`undefined` = 办得成。 */
export type BankDeny = 'NoWindow' | 'CounterOnly' | 'Rejected' | 'LendingHalted' | 'WithdrawHalted';

/**
 * 银行操作判据表（原版 02 §8.1–8.2）：
 * - 存/取：ATM 或柜台任一即可；借/还只在柜台；
 * - 拒绝往来：四件事全拒（融资另有入口）；
 * - 暂停放款：借被拒；人类取款被拒（只能存），电脑/托管仍可提。
 * 银行全年无休：日历只挡股市。
 */
export function bankOpDeny(op: BankOp, access: BankAccess): BankDeny | undefined {
  if (access.rejected) return 'Rejected';
  switch (op) {
    case 'Deposit':
    case 'Withdraw':
      if (!access.atm && !access.counter) return 'NoWindow';
      break;
    case 'Borrow':
    case 'Repay':
      if (!access.counter) return access.atm ? 'CounterOnly' : 'NoWindow';
      break;
    default: {
      const never: never = op;
      throw new Error(`unknown bank op ${String(never)}`);
    }
  }
  if (access.lendingHalted) {
    if (op === 'Borrow') return 'LendingHalted';
    if (op === 'Withdraw' && access.human) return 'WithdrawHalted';
  }
  return undefined;
}

/** 灰按钮与浮层的拒绝理由文案（与判据表同一份）。 */
export function bankDenyLabel(deny: BankDeny): string {
  switch (deny) {
    case 'NoWindow':
      return '不在银行窗口';
    case 'CounterOnly':
      return '只有站在银行格上才能借款/还款';
    case 'Rejected':
      return '银行拒绝往来';
    case 'LendingHalted':
      return '暂停放款';
    case 'WithdrawHalted':
      return '暂停放款期间只能存款';
    default: {
      const never: never = deny;
      throw new Error(`unknown bank deny ${String(never)}`);
    }
  }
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

/** 月结（原版 02 §8.5）：日推进跨月（新的一天是 1 号）时结息；排在行情 tick 之后，读的是新日期。 */
export const applyMonthEndInterestSystem: SysFn = (w) => {
  const today = dateOf(w.res(MarketClock).tick, w.res(GameSession).epoch);
  if (today.day !== 1) return;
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
  for (const r of rt.read(Msg.BankOpRequested)) {
    const behindCounter = pending.player === r.player && pending.about?.kind === 'BankTeller';
    const human = !(w.get(r.player, Controller)?.isAi() ?? false);
    const deny = bankOpDeny(r.op, {
      atm: atm.allows(r.player),
      counter: behindCounter,
      rejected: ledger.bankRejected(r.player),
      lendingHalted: ledger.lendingHalted(r.player),
      human,
    });
    if (deny !== undefined) continue;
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

/**
 * 融资三件套（P10d②，银行保险董事长的特权）的规则层。账目全在 `Ledger`，这里只管
 * **谁此刻有资格**与**该发哪条凭据**：
 *
 * - **收回（③）每帧先查**：身份是持股数的导出值，反超可能发生在任何路径上（买卖成交、
 *   破产变卖、神明抽股）—— 没有一条「身份变了」的消息可等，逐帧对账才是有效判据。
 * - **挪用（①）**：只认当前的董事长本人，别人的请求读掉就丢；余额不足按实挪数成交。
 * - **兜底（②）最后办**：储备透支只可能来自取款，而取款在 `bankOpSystem` 里 ——
 *   本 system 排在它之后，到这一帧储备是正是负已有定论。
 */
export const bankFinancingSystem: SysFn = (w, rt) => {
  const ph = phase(w);
  if (ph === 'Boot' || ph === 'Over') return;
  const ledger = w.res(Ledger);

  // ③ 收回：不再是董事长却还背着融资债的，当场清算
  const current = chairmanOf(ledger, FINANCE_STOCK);
  for (const [player, paid] of ledger.financingRecallAll(current)) {
    w.send(Msg.FinancingRecalled, { player, amount: paid });
  }

  const chairman = chairmanOf(ledger, FINANCE_STOCK);
  if (chairman === undefined) {
    // 盘上没有银行保险的董事长：挪用请求全部作废（兜底也无从谈起）
    rt.read(Msg.FinancingDrawRequested);
    return;
  }
  // ① 挪用：认人只认董事长本人；拒绝往来时进不了董事长室，暂停放款时周转按钮按不动
  const chairmanBanned = ledger.bankRejected(chairman) || ledger.lendingHalted(chairman);
  for (const r of rt.read(Msg.FinancingDrawRequested)) {
    if (r.player !== chairman || chairmanBanned) continue;
    const moved = ledger.financingDraw(chairman, r.ofPlayer, r.amount);
    if (moved > 0) w.send(Msg.FinancingDrawn, { chairman, amount: moved });
  }
  // ② 兜底：储备被取穿了（负数），董事长补差额 —— 差额同样记成他的融资债
  const covered = ledger.financingCover(chairman);
  if (covered > 0) w.send(Msg.FinancingDrawn, { chairman, amount: covered });
};
