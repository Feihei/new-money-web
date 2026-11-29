/** 结算修正管线（charge.rs）：物价缩放 + 账的形状。切片里修正登记处还是空的。 */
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

/** 乘系数回整数：四舍五入、不穿到负数。 */
export function scale(amount: number, by: number): number {
  if (by === 1) return amount;
  return Math.max(0, Math.round(amount * by));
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
}

/**
 * 过一遍管线：金额**只从 base 推**，所以报价与成交是同一个表达式。
 * 切片没有修正登记处，唯一会动的只有物价指数。
 */
export function stage(charge: Charge, priceIndex: number): Charge {
  const out = new Charge(charge.kind, charge.payer, charge.payee, charge.base);
  out.amount = scalesWithPrice(charge.kind) ? scale(charge.base, priceIndex) : charge.base;
  return out;
}
