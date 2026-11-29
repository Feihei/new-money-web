/** 事件型收费原型（service.rs）：商业用地与公司企业共用的那批「骰子决定收多少」。 */
import type { CompanyFee, FeeDef } from './board';
import type { Mount } from '../ids';

/** 四个原型。参数全部来自棋盘数据；原型本身不知道载体是谁。 */
export type FeePrototype =
  | { kind: 'RandomAmount'; sides: number; tiers: number[] }
  | { kind: 'RandomStay'; sides: number; perDay: number }
  | { kind: 'PerStep'; rate: number; requiresMount: boolean }
  | { kind: 'Functional' };

export interface ServiceBill {
  base: number;
  stayDays: number;
}

export function protoOf(fee: FeeDef | CompanyFee | undefined): FeePrototype | undefined {
  if (!fee) return undefined;
  if ('random_amount' in fee) {
    return { kind: 'RandomAmount', sides: fee.random_amount.sides, tiers: fee.random_amount.tiers.slice() };
  }
  if ('random_stay' in fee) {
    return { kind: 'RandomStay', sides: fee.random_stay.sides, perDay: fee.random_stay.per_day };
  }
  if ('per_step' in fee) {
    return { kind: 'PerStep', rate: fee.per_step.rate, requiresMount: fee.per_step.requires_mount };
  }
  // insure（保险公司）不是原型：它产出的是一张保单而不是一笔离场，归 P10d②
  return undefined;
}

/** 这一原型摇几面；不摇数（C/D 型）返回 0。 */
export function sidesOf(proto: FeePrototype): number {
  return proto.kind === 'RandomAmount' || proto.kind === 'RandomStay' ? proto.sides : 0;
}

export function isFunctional(proto: FeePrototype): boolean {
  return proto.kind === 'Functional';
}

export function isVehicle(mount: Mount): boolean {
  return mount !== 'Foot';
}

/**
 * 踩到服务载体上这一次该收什么。
 * `undefined` ＝**根本不产生这笔账**：功能型、C 型步行且必须载具、档位表缺这一档。
 * 免单（金额 0）要过管线留痕，与「没这回事」是两件事。
 */
export function assess(proto: FeePrototype, roll: number, steps: number, mount: Mount): ServiceBill | undefined {
  switch (proto.kind) {
    case 'RandomAmount': {
      if (!Number.isInteger(roll) || roll < 1) return undefined;
      const base = proto.tiers[roll - 1];
      return base === undefined ? undefined : { base, stayDays: 0 };
    }
    case 'RandomStay':
      return { base: proto.perDay * roll, stayDays: roll };
    case 'PerStep':
      if (proto.requiresMount && !isVehicle(mount)) return undefined;
      return { base: proto.rate * steps, stayDays: 0 };
    case 'Functional':
      return undefined;
    default: {
      const never: never = proto;
      throw new Error(`unknown fee prototype ${String(never)}`);
    }
  }
}
