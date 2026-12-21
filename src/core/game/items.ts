/**
 * 道具栏与道具表（items.rs / 05 §1 的 TS 侧）：
 * ID 1..13 表驱动；1..8 进全局供应池各 10 个，9..13 不限量；每种持有上限 9。
 * 卡有身份、道具只有数量 —— 与 `Hand` 分家。
 */
import type { Entity, World } from '../ecs/world';
import type { Rng } from '../rng';
import type { OccupancyKind } from './occupancy';

/** 13 种道具，枚举值与原版 ID 顺序一致（顺序也是面板与快照的稳定顺序）。 */
export type ItemKind =
  | 'RobotDoll'
  | 'Roadblock'
  | 'Mine'
  | 'TimeBomb'
  | 'Motorbike'
  | 'Car'
  | 'Missile'
  | 'RemoteDice'
  | 'RobotWorker'
  | 'TimeMachine'
  | 'Teleporter'
  | 'Bulldozer'
  | 'Nuke';

/** 一种道具的全部静态数据。 */
export interface ItemDef {
  kind: ItemKind;
  /** 原版编号 1..13。 */
  id: number;
  label: string;
  /** 点券价（商店只收点券）。 */
  price: number;
  /** 全局供应池初值：1..8 = 10；9..13 = 0（不进供应池）。 */
  supply: number;
  /** 商店是否出售（只卖 1..8）。 */
  shopSell: boolean;
  /** 原版 f6/f7 分级（P2-12 AI 用）。 */
  f6: 0 | 1 | 2;
  f7: 0 | 1 | 2;
  /** 使用方式说明（UI 浮层用）。 */
  desc: string;
}

/** 05 §1 总表。价格单位一律为点券，不乘物价指数。 */
export const ITEM_DEFS: readonly ItemDef[] = [
  {
    kind: 'RobotDoll', id: 1, label: '机器娃娃', price: 15, supply: 10, shopSell: true, f6: 0, f7: 0,
    desc: '掷骰前用：从自己位置往前走 9 格，清除沿途所有地图对象。',
  },
  {
    kind: 'Roadblock', id: 2, label: '路障', price: 30, supply: 10, shopSell: true, f6: 0, f7: 1,
    desc: '谁走到就停，拦下一次后消失——包括你自己。掷骰前放，放在前方 6 格内。',
  },
  {
    kind: 'Mine', id: 3, label: '地雷', price: 25, supply: 10, shopSell: true, f6: 0, f7: 1,
    desc: '踩到的人住院 3 天、载具报废；自己踩也炸。',
  },
  {
    kind: 'TimeBomb', id: 4, label: '定时炸弹', price: 25, supply: 10, shopSell: true, f6: 0, f7: 1,
    desc: '拾取后累计走满 38 步爆炸：当格建筑降 1 级，当格所有人住院 5 天。',
  },
  {
    kind: 'Motorbike', id: 5, label: '机车', price: 80, supply: 10, shopSell: true, f6: 0, f7: 0,
    desc: '骑机车，骰子 2 颗（可选 1~2）。',
  },
  {
    kind: 'Car', id: 6, label: '汽车', price: 150, supply: 10, shopSell: true, f6: 1, f7: 0,
    desc: '开汽车，骰子 3 颗（可选 1~3）。',
  },
  {
    kind: 'Missile', id: 7, label: '飞弹', price: 100, supply: 10, shopSell: true, f6: 1, f7: 2,
    desc: '以目标为中心：建筑降 1 级，人物毁车 + 住院 3 天，对象被清除。',
  },
  {
    kind: 'RemoteDice', id: 8, label: '遥控骰子', price: 30, supply: 10, shopSell: true, f6: 1, f7: 0,
    desc: '掷骰前用一颗，指定本回合走 1..6 格（乌龟仍会夹到 1 格）。',
  },
  {
    kind: 'RobotWorker', id: 9, label: '机器工人', price: 30, supply: 0, shopSell: false, f6: 2, f7: 1,
    desc: '选一块地免费加盖 1 级（研究所研发，不在商店出售，但可以在商店卖出）。',
  },
  {
    kind: 'TimeMachine', id: 10, label: '时光机', price: 40, supply: 0, shopSell: false, f6: 2, f7: 2,
    desc: '恢复到上一次快照（全局状态回滚；研究所研发）。',
  },
  {
    kind: 'Teleporter', id: 11, label: '传送机', price: 95, supply: 0, shopSell: false, f6: 2, f7: 1,
    desc: '把人物、地图对象或地产搬到别处（研究所研发）。',
  },
  {
    kind: 'Bulldozer', id: 12, label: '工程车', price: 150, supply: 0, shopSell: false, f6: 2, f7: 2,
    desc: '7 个回合内改乘工程车（1 颗骰），停下时拆掉脚下别人的建筑（研究所研发）。',
  },
  {
    kind: 'Nuke', id: 13, label: '核子飞弹', price: 250, supply: 0, shopSell: false, f6: 2, f7: 2,
    desc: '范围内地产全部充公、人物毁车住院、对象清除（研究所研发）。',
  },
];

export const ITEM_KINDS: readonly ItemKind[] = ITEM_DEFS.map((d) => d.kind);

const DEF_BY_KIND: Record<ItemKind, ItemDef> = Object.fromEntries(
  ITEM_DEFS.map((d) => [d.kind, d]),
) as Record<ItemKind, ItemDef>;

export function itemDef(kind: ItemKind): ItemDef {
  const def = DEF_BY_KIND[kind];
  if (!def) throw new Error(`unknown item ${String(kind)}`);
  return def;
}

export const ITEM_LABEL = Object.fromEntries(
  ITEM_DEFS.map((d) => [d.kind, d.label]),
) as Record<ItemKind, string>;

export const ITEM_PRICE = Object.fromEntries(
  ITEM_DEFS.map((d) => [d.kind, d.price]),
) as Record<ItemKind, number>;

/** 商店道具货架只会出现这些（ID 1..8）。 */
export const SHOP_TOOL_KINDS: readonly ItemKind[] = ITEM_DEFS.filter((d) => d.shopSell).map(
  (d) => d.kind,
);

/** 每种道具的持有上限（05 §1：全部为 9）。 */
export const MAX_ITEM_HELD = 9;

/** 这种道具放到路上变成哪一种放置物；`undefined` = 它不改路面。 */
export function itemOccupancy(kind: ItemKind): OccupancyKind | undefined {
  switch (kind) {
    case 'Roadblock':
      return 'Roadblock';
    case 'Mine':
      return 'Mine';
    case 'TimeBomb':
      return 'TimeBomb';
    case 'RobotDoll':
    case 'Motorbike':
    case 'Car':
    case 'Missile':
    case 'RemoteDice':
    case 'RobotWorker':
    case 'TimeMachine':
    case 'Teleporter':
    case 'Bulldozer':
    case 'Nuke':
      return undefined;
    default: {
      const never: never = kind;
      throw new Error(`unknown item ${String(never)}`);
    }
  }
}

/**
 * 全局道具供应池（05 §1/§2.1）：ID 1..8 各 10 个，9..13 不进池（不限量）。
 * 守恒口径：供应池 + 所有玩家库存 + 地图对象 + 乘坐中的车辆 = 10（每种 1..8）。
 */
export class ItemSupply {
  private readonly counts = new Map<ItemKind, number>();

  constructor() {
    this.reset();
  }

  reset(): void {
    this.counts.clear();
    for (const def of ITEM_DEFS) {
      if (def.supply > 0) this.counts.set(def.kind, def.supply);
    }
  }

  /** 这种道具有没有全局供应池（1..8 为真，9..13 为假）。 */
  pooled(kind: ItemKind): boolean {
    return itemDef(kind).supply > 0;
  }

  /** 供应池还剩多少；不进池的 9..13 返回 `Infinity`。 */
  remaining(kind: ItemKind): number {
    const def = itemDef(kind);
    if (def.supply <= 0) return Number.POSITIVE_INFINITY;
    return this.counts.get(kind) ?? 0;
  }

  canTake(kind: ItemKind, n = 1): boolean {
    if (!this.pooled(kind)) return true;
    return (this.counts.get(kind) ?? 0) >= n;
  }

  /** 从池里取 `n` 个；不够返回 `false` 且一个都不扣。9..13 直接返回 `true`。 */
  take(kind: ItemKind, n = 1): boolean {
    const def = itemDef(kind);
    if (def.supply <= 0) return true;
    const held = this.counts.get(kind) ?? 0;
    if (held < n) return false;
    this.counts.set(kind, held - n);
    return true;
  }

  /** 归还 `n` 个进池（不超过该种初值上限）。9..13 什么都不做。 */
  give(kind: ItemKind, n = 1): void {
    const def = itemDef(kind);
    if (def.supply <= 0 || n <= 0) return;
    const held = this.counts.get(kind) ?? 0;
    this.counts.set(kind, Math.min(def.supply, held + n));
  }

  /** 有限池的当前数量（按 ID 顺序）—— 快照用。 */
  entries(): [ItemKind, number][] {
    const out: [ItemKind, number][] = [];
    for (const def of ITEM_DEFS) {
      if (def.supply <= 0) continue;
      out.push([def.kind, this.counts.get(def.kind) ?? 0]);
    }
    return out;
  }

  /** 读档恢复；缺省（旧档）保持新局初值。 */
  restore(entries: readonly (readonly [ItemKind, number])[] | undefined): void {
    this.reset();
    if (!entries) return;
    for (const [kind, n] of entries) {
      const def = DEF_BY_KIND[kind];
      if (!def || def.supply <= 0) continue;
      this.counts.set(kind, Math.max(0, Math.min(def.supply, Math.trunc(n))));
    }
  }
}

/**
 * 领取道具（05 §2.1 `rich4_receive_tool`）：
 * 持有已满 9 个 → 不领取；1..8 供应池为 0 → 不领取；否则入栏（1..8 扣池）。
 */
export function receiveTool(w: World, player: Entity, kind: ItemKind): boolean {
  const inv = w.get(player, Inventory);
  if (!inv) return false;
  if (inv.count(kind) >= MAX_ITEM_HELD) return false;
  if (!w.res(ItemSupply).take(kind)) return false;
  inv.gain(kind, 1);
  return true;
}

/** 用掉/卖出一个：库存 -1；1..8 还池，9..13 直接消失。 */
export function afterUseTool(w: World, player: Entity, kind: ItemKind): boolean {
  const inv = w.get(player, Inventory);
  if (!inv || !inv.spend(kind, 1)) return false;
  w.res(ItemSupply).give(kind);
  return true;
}

/** 地图对象被移除 / 车辆报废：只还池（对象本来就不在库存里）。 */
export function returnToolToPool(w: World, kind: ItemKind, n = 1): void {
  w.res(ItemSupply).give(kind, n);
}

/** 从供应池按剩余量加权抽一个（05 §2.3）；池空返回 `undefined` 且不消耗随机流。 */
export function pickRandomPoolTool(w: World, rng: Rng, stream: 'loot' | 'freebie' = 'loot'): ItemKind | undefined {
  const supply = w.res(ItemSupply);
  const candidates: ItemKind[] = [];
  for (const def of ITEM_DEFS) {
    if (def.supply <= 0) continue;
    const n = supply.remaining(def.kind);
    for (let i = 0; i < n; i++) candidates.push(def.kind);
  }
  if (candidates.length === 0) return undefined;
  const at = stream === 'freebie' ? rng.pickFreebie(0, candidates.length - 1) : rng.pickLoot(0, candidates.length - 1);
  return candidates[at]!;
}

/** 随机领取一个道具（05 §2.3）：先按池重抽，再走 `receiveTool`。 */
export function receiveRandomTool(
  w: World,
  player: Entity,
  rng: Rng,
  stream: 'loot' | 'freebie' = 'loot',
): ItemKind | undefined {
  const chosen = pickRandomPoolTool(w, rng, stream);
  if (chosen === undefined) return undefined;
  receiveTool(w, player, chosen);
  return chosen;
}

/**
 * 道具栏。存在即「这个人身上带着这些道具」，空栏也照样挂着 ——
 * 与 `Hand` 同一条理由：没有组件与「有但空」在面板上是两件事。
 */
export class Inventory {
  private readonly counts = new Map<ItemKind, number>();

  /** 开局配送（05 §2.1）：机器娃娃/路障/地雷/定时炸弹/遥控骰子/机器工人 各 1。 */
  static starting(): Inventory {
    const inv = new Inventory();
    for (const kind of [
      'RobotDoll',
      'Roadblock',
      'Mine',
      'TimeBomb',
      'RemoteDice',
      'RobotWorker',
    ] as const) {
      inv.gain(kind, 1);
    }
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

  /** 进 `n` 个，返回进完之后的持有量；每种最多 9 个。`n <= 0` 什么都不做。 */
  gain(kind: ItemKind, n: number): number {
    if (n <= 0) return this.count(kind);
    const next = Math.min(MAX_ITEM_HELD, this.count(kind) + n);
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

  /** 一次性见底（变卖所有道具用）；返回变卖前的那份清单。 */
  clearAll(): [ItemKind, number][] {
    const out = this.entries();
    this.counts.clear();
    return out;
  }

  /** `(种类, 数量)`，按 ID 顺序 —— 面板据此重建，顺序因此是确定的。 */
  entries(): [ItemKind, number][] {
    const out: [ItemKind, number][] = [];
    for (const kind of ITEM_KINDS) {
      const n = this.count(kind);
      if (n > 0) out.push([kind, n]);
    }
    return out;
  }
}
