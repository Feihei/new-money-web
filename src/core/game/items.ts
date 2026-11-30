/** 道具栏（items.rs 的 TS 侧）：按种类计数堆叠的实物道具，与 `Hand`（卡）分家。 */
import type { OccupancyKind } from './occupancy';

/**
 * 一种可堆叠的实物道具。
 *
 * 为什么与手牌分家：**卡有身份，道具只有数量**（两张陷害卡是两条记录，
 * 两个路障在规则上完全一样），而且两者的上限/来源/去处都不同。
 */
export type ItemKind = 'Roadblock' | 'Mine' | 'TimeBomb' | 'RemoteDice';

/** 面板按这个顺序排（使用频率的直觉顺序，不是字母序）。 */
export const ITEM_KINDS: readonly ItemKind[] = ['Roadblock', 'Mine', 'TimeBomb', 'RemoteDice'];

export const ITEM_LABEL: Record<ItemKind, string> = {
  Roadblock: '路障',
  Mine: '地雷',
  TimeBomb: '定时炸弹',
  RemoteDice: '遥控骰子',
};

/** 研究所售价（P5 只存着，等 P10 装配研究所时直接用）。 */
export const ITEM_PRICE: Record<ItemKind, number> = {
  Roadblock: 30,
  Mine: 40,
  TimeBomb: 50,
  RemoteDice: 30,
};

/** 这种道具放到路上变成哪一种放置物；`undefined` = 它不改路面（遥控骰子改的是步数）。 */
export function itemOccupancy(kind: ItemKind): OccupancyKind | undefined {
  switch (kind) {
    case 'Roadblock':
      return 'Roadblock';
    case 'Mine':
      return 'Mine';
    case 'TimeBomb':
      return 'TimeBomb';
    case 'RemoteDice':
      return undefined;
    default: {
      const never: never = kind;
      throw new Error(`unknown item ${String(never)}`);
    }
  }
}

/**
 * 道具栏。存在即「这个人身上带着这些道具」，空栏也照样挂着 ——
 * 与 `Hand` 同一条理由：没有组件与「有但空」在面板上是两件事。
 */
export class Inventory {
  private readonly counts = new Map<ItemKind, number>();

  /** 开局配送：今天只有路障有实现，所以先送一个。 */
  static starting(): Inventory {
    const inv = new Inventory();
    inv.gain('Roadblock', 1);
    return inv;
  }

  count(kind: ItemKind): number {
    return this.counts.get(kind) ?? 0;
  }

  holds(kind: ItemKind): boolean {
    return this.count(kind) > 0;
  }

  isEmpty(): boolean {
    for (const n of this.counts.values()) if (n > 0) return false;
    return true;
  }

  /** 进 `n` 个，返回进完之后的持有量。`n <= 0` 什么都不做（不留计数为 0 的槽）。 */
  gain(kind: ItemKind, n: number): number {
    if (n <= 0) return this.count(kind);
    const next = this.count(kind) + n;
    this.counts.set(kind, next);
    return next;
  }

  /** 用掉 `n` 个。不够时**一个都不扣**并返回 `false`；扣到 0 的 key 直接删掉。 */
  spend(kind: ItemKind, n: number): boolean {
    const held = this.count(kind);
    if (held < n) return false;
    if (held === n) this.counts.delete(kind);
    else this.counts.set(kind, held - n);
    return true;
  }

  /** 一次性见底（P13「变卖所有道具」用）；返回变卖前的那份清单。 */
  clearAll(): [ItemKind, number][] {
    const out = this.entries();
    this.counts.clear();
    return out;
  }

  /** `(种类, 数量)`，按枚举顺序 —— 面板据此重建，顺序因此是确定的。 */
  entries(): [ItemKind, number][] {
    const out: [ItemKind, number][] = [];
    for (const kind of ITEM_KINDS) {
      const n = this.count(kind);
      if (n > 0) out.push([kind, n]);
    }
    return out;
  }
}
