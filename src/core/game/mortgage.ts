/** 抵押与赎回（mortgage.rs 的切片）：柜台业务，押出去换不计息现金，连本带费赎回来。 */
import type { SysFn } from '../ecs/app';
import type { Entity } from '../ecs/world';
import type { LandView } from './economy';
import { PendingDecision } from './landing';
import { Msg, type MortgageOp } from './msgs';
import { phase } from './phase';
import { Ledger } from './settle';

/** 判一件抵押/赎回要读的七样东西：面板与规则层读同一份。 */
export interface MortgageFacts {
  /** 人站在银行柜台前吗（`Pending::BankTeller` 挂着他） */
  atCounter: boolean;
  onBoard: boolean;
  owned: boolean;
  held: boolean;
  sealed: boolean;
  /** 这一笔要过手多少：抵押是收钱所以是 0，赎回是本金 + 手续费 */
  cost: number;
  cash: number;
}

/** 办不成的原因。灰按钮文案与规则层拒绝共用这一张表。 */
export type MortgageDeny =
  | 'NoCounter'
  | 'NotOnBoard'
  | 'NotYours'
  | 'AlreadyHeld'
  | 'NotHeld'
  | 'Sealed'
  | 'NoCash';

export function mortgageDenyLabel(deny: MortgageDeny): string {
  switch (deny) {
    case 'NoCounter':
      return '要走进银行柜台';
    case 'NotOnBoard':
      return '棋盘里没有这块地';
    case 'NotYours':
      return '这块地不是你的';
    case 'AlreadyHeld':
      return '已经押在这里了';
    case 'NotHeld':
      return '这块地没押着';
    case 'Sealed':
      return '法院贴着条子';
    case 'NoCash':
      return '现金不够赎回';
    default: {
      const never: never = deny;
      throw new Error(`unknown mortgage deny ${String(never)}`);
    }
  }
}

/**
 * 这一件办不办得成。顺序是「窗口 → 对象 → 查封 → 押没押 → 钱」：
 * 窗口不对时不必查地块，别人的地连「押没押」都不该被读到。
 */
export function mortgageOpAllowed(op: MortgageOp, f: MortgageFacts): MortgageDeny | undefined {
  if (!f.atCounter) return 'NoCounter';
  if (!f.onBoard) return 'NotOnBoard';
  if (!f.owned) return 'NotYours';
  if (f.sealed) return 'Sealed';
  if (op === 'Take') return f.held ? 'AlreadyHeld' : undefined;
  if (!f.held) return 'NotHeld';
  if (f.cash < f.cost) return 'NoCash';
  return undefined;
}

/** 把事实查齐。面板与规则层都走这一条，灰按钮的理由与拒绝是同一个数。 */
export function readMortgageFacts(
  ledger: Ledger,
  player: Entity,
  land: number,
  atCounter: boolean,
): MortgageFacts {
  const view = ledger.view(land);
  const pid = ledger.idOf(player);
  // 主语查不到时一律「不是他的」：两个 `undefined` 直接比会让「无主地 + 不存在的玩家」相等
  const owned = pid !== undefined && view !== undefined && view.owner === pid;
  return {
    atCounter,
    onBoard: view !== undefined,
    owned,
    held: view?.mortgaged ?? false,
    sealed: view?.status === 'Sealed',
    cost: ledger.redeemCostOf(land) ?? 0,
    cash: ledger.balance(player),
  };
}

/** 名下可以摆上柜台的地块（含已押着的 —— 那些长成「赎回」那一行），按地块号排。 */
export function counterPlots(ledger: Ledger, player: Entity): { land: number; view: LandView }[] {
  const pid = ledger.idOf(player);
  if (pid === undefined) return [];
  return ledger
    .views()
    .filter((v) => v.owner === pid)
    .map((view) => ({ land: view.id, view }))
    .sort((a, b) => a.land - b.land);
}

/** 柜台上的抵押与赎回。自由动作：不推进回合，「办完」那一句才交还回合。 */
export const mortgageOpSystem: SysFn = (w, rt) => {
  const ph = phase(w);
  if (ph === 'Boot' || ph === 'Over') return;
  const ledger = w.res(Ledger);
  const pending = w.res(PendingDecision);
  for (const r of rt.read(Msg.MortgageRequested)) {
    const active = pending.active();
    const atCounter = active !== undefined && active[0] === r.player && active[1].kind === 'BankTeller';
    const facts = readMortgageFacts(ledger, r.player, r.land, atCounter);
    if (mortgageOpAllowed(r.op, facts) !== undefined) continue;
    const moved = r.op === 'Take' ? ledger.mortgage(r.player, r.land) : ledger.redeem(r.player, r.land);
    if (moved === undefined) continue;
    w.send(Msg.MortgageDone, { player: r.player, op: r.op, land: r.land, amount: moved });
  }
};
