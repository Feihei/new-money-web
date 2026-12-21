/**
 * 结算修正管线（charge.rs）：物价缩放 + 域的划分 + 常驻修正登记处。
 *
 * 三条纪律：
 * - **只从 `base` 算起**：[`stage`] 的金额永远由原始金额推出来，不在上一次的成果上叠 ——
 *   报价与成交调多少次都是同一个数。
 * - **豁免表是穷尽表，不许出现 default 兜底**：新增一种钱必须当场回答它受不受物价缩放。
 * - **修正按域筛而不是按 kind 筛**：kind 带着地块号，当不了键。
 */
import type { Entity } from '../ecs/world';
import type { LandId } from '../ids';

export type ChargeKind =
  | { kind: 'Rent'; land: LandId }
  | { kind: 'Service' }
  | { kind: 'BuyLand'; land: LandId }
  | { kind: 'Upgrade'; land: LandId }
  | { kind: 'Build'; land: LandId }
  | { kind: 'Penalty' }
  | { kind: 'Levy' }
  | { kind: 'Bonus' }
  | { kind: 'God' };

/**
 * 「这类钱归哪个域」。修正的作用域按域筛，不按 `ChargeKind` 筛。
 *
 * **过路费与「取得不动产」是两个域**：「踩别人地不付钱」与「买地免费」是两种不同的
 * 特权（大财神 / 大福神），并成一个域就写不出这个区别。神明金额自成一域（物价点名豁免）。
 */
export type ChargeDomain = 'Rent' | 'Acquire' | 'Penalty' | 'Bonus' | 'God';

/** kind → 域。**不许出现 default**。 */
export function chargeDomainOf(kind: ChargeKind): ChargeDomain {
  switch (kind.kind) {
    case 'Rent':
    case 'Service':
      return 'Rent';
    case 'BuyLand':
    case 'Upgrade':
    case 'Build':
      return 'Acquire';
    case 'Penalty':
    case 'Levy':
      return 'Penalty';
    case 'Bonus':
      return 'Bonus';
    case 'God':
      return 'God';
    default: {
      const never: never = kind;
      throw new Error(`unknown charge ${String(never)}`);
    }
  }
}

/** 物价指数缩不缩这一类钱（穷尽表，不许出现 default）。 */
export function scalesWithPrice(kind: ChargeKind): boolean {
  switch (kind.kind) {
    case 'Rent':
    case 'Service':
    case 'BuyLand':
    case 'Upgrade':
    case 'Build':
    case 'Penalty':
    case 'Bonus':
      return true;
    case 'Levy':
    case 'God':
      return false;
    default: {
      const never: never = kind;
      throw new Error(`unknown charge ${String(never)}`);
    }
  }
}

/** 乘系数回整数：向下取整、不穿到负数。
 *  原版的神明修正用位移：小财神 `amount >> 1`、小穷神 `amount + (amount >> 1)`（= floor(1.5×)）——
 *  都是向下取整；物价指数缩放（P0-1 起为整数）也用它。 */
export function scale(amount: number, by: number): number {
  if (by === 1) return amount;
  return Math.max(0, Math.floor(amount * by));
}

/** 修正的作用域。 */
export type Scope =
  | { kind: 'Any' }
  | { kind: 'Domain'; domain: ChargeDomain }
  /** 一条规则管两族钱（小财神的租金与罚金都减半），登记成两条它会变两位神。 */
  | { kind: 'Domains'; domains: readonly ChargeDomain[] };

export function scopeMatches(scope: Scope, kind: ChargeKind): boolean {
  switch (scope.kind) {
    case 'Any':
      return true;
    case 'Domain':
      return chargeDomainOf(kind) === scope.domain;
    case 'Domains':
      return scope.domains.includes(chargeDomainOf(kind));
    default: {
      const never: never = scope;
      throw new Error(`unknown scope ${String(never)}`);
    }
  }
}

/** 一条修正对金额做的是什么（全是**不问人**的修正：抵、乘、加减）。 */
export type Adjustment =
  | { kind: 'Cancel' }
  | { kind: 'Scale'; by: number }
  | { kind: 'Flat'; delta: number };

/** 谁给的：寿命由来源管（神明到期时那边清场）。 */
export type Source = 'Card' | 'God' | 'Rule';

/** 一条登记好的常开修正。 */
export interface Correction {
  /** 只对这位玩家承担的账生效 */
  bearer: Entity;
  scope: Scope;
  adjustment: Adjustment;
  source: Source;
}

/**
 * 修正登记处。今天往里登记的只有神明（`gods.moneyCorrections`），寿命由给它的那一位管。
 *
 * 没有「按名字撤销某条」的接口：寿命由来源管，`release` 的键是 `(bearer, source)` ——
 * 同一条链上给一个人的几条修正寿命相同，id 只会逼来源记第二份账。
 */
export class Corrections {
  private items: Correction[] = [];

  register(correction: Correction): void {
    this.items.push(correction);
  }

  *forBearer(bearer: Entity): Iterable<Correction> {
    for (const c of this.items) if (c.bearer === bearer) yield c;
  }

  /** 撤销某个人身上、由某个来源给的全部修正。返回撤掉几条。 */
  release(bearer: Entity, source: Source): number {
    const before = this.items.length;
    this.items = this.items.filter((c) => !(c.bearer === bearer && c.source === source));
    return before - this.items.length;
  }

  entries(): readonly Correction[] {
    return this.items;
  }

  /** 读档用：登记处整批换掉（寿命仍由各来源自己管）。 */
  clear(): void {
    this.items = [];
  }

  len(): number {
    return this.items.length;
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }
}

export class Charge {
  amount: number;

  constructor(
    readonly kind: ChargeKind,
    readonly payer: Entity | null,
    readonly payee: Entity | null,
    readonly base: number,
  ) {
    this.amount = base;
  }

  /** 付钱的一方，没有付钱方时是收钱的一方。修正按 bearer 找人。 */
  bearer(): Entity | null {
    return this.payer ?? this.payee;
  }
}

/**
 * 过一遍链：先物价指数（世界的状态，永远在），再按登记顺序应用各条修正。
 *
 * 报价侧（`Ledger.quoted` / `passive.stagedAmount`）与成交侧（`Ledger.settle`）走的是
 * 同一个函数 —— 「模态上写的价」与「扣掉的价」不可能不一致。
 *
 * 顺序是**规则**不是实现细节：`Cancel` 先把金额归零，后面的系数乘不动零。
 */
export function stage(charge: Charge, priceIndex: number, corrections?: Corrections): Charge {
  const out = new Charge(charge.kind, charge.payer, charge.payee, charge.base);
  out.amount = scalesWithPrice(charge.kind) ? scale(charge.base, priceIndex) : charge.base;
  const bearer = charge.bearer();
  if (bearer === null || corrections === undefined) return out;
  for (const correction of corrections.forBearer(bearer)) {
    if (!scopeMatches(correction.scope, charge.kind)) continue;
    switch (correction.adjustment.kind) {
      case 'Cancel':
        // 金额本来就是 0 的不做任何事；可抵消位留给 P13 的免疫规则
        if (out.amount > 0) out.amount = 0;
        break;
      case 'Scale':
        out.amount = scale(out.amount, correction.adjustment.by);
        break;
      case 'Flat':
        out.amount = Math.max(0, out.amount + correction.adjustment.delta);
        break;
      default: {
        const never: never = correction.adjustment;
        throw new Error(`unknown adjustment ${String(never)}`);
      }
    }
  }
  return out;
}
