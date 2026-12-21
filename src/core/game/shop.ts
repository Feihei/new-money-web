/**
 * 百货公司（shop.rs / 05 §8）：同一个柜台有卡片页与道具页；点券买卖，回收打 9 折。
 *
 * 四条口径决定了这里的形状：
 * - **只认柜台**：踩到那一格、停在上面、按「离开」之前这一段才算；路过不给长期资格。
 * - **只花点券**：与现金两套账（永不通兑），`Ledger` 的 `spendPoints`/`awardPoints`
 *   是唯一出入口。
 * - **货架每次进店固定**：`ShopStock` 是「这一趟的货」——卡片按随机流抽，道具依次列
 *   ID 1..8 中供应池非空者（每种一格）；买走一格就空一格，期间不重抽。
 * - **店主赠品**：百货格绑的那只股的董事长进店白拿一件，50% 随机道具 / 50% 随机卡。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { briefOf, ItemCards } from './cards';
import { chairmanOf } from './company';
import { gainCard, Hand } from './hand';
import {
  itemDef,
  ITEM_DEFS,
  ITEM_LABEL,
  ItemSupply,
  Inventory,
  MAX_ITEM_HELD,
  receiveRandomTool,
  receiveTool,
  SHOP_TOOL_KINDS,
  type ItemKind,
} from './items';
import { Landing, PendingDecision } from './landing';
import { Msg, type TradeSide } from './msgs';
import { phase } from './phase';
import { GameRules } from './rules';
import { Ledger } from './settle';

/** 这一趟进店摆出来的货：卡片货架 + 道具货架（各一种一格，顺序即陈列顺序）。 */
export class ShopStock {
  slots: string[] = [];
  tools: ItemKind[] = [];

  stocks(card: string): boolean {
    return this.slots.includes(card);
  }

  stocksTool(kind: ItemKind): boolean {
    return this.tools.includes(kind);
  }

  /** 卖掉一格卡：只删第一个匹配（货架本就不该重样，判据仍写成一条而不是靠数据）。 */
  takeSlot(card: string): boolean {
    const at = this.slots.indexOf(card);
    if (at < 0) return false;
    this.slots.splice(at, 1);
    return true;
  }

  /** 卖掉一格道具：一种道具进店最多买 1 个（格子买过即消失）。 */
  takeTool(kind: ItemKind): boolean {
    const at = this.tools.indexOf(kind);
    if (at < 0) return false;
    this.tools.splice(at, 1);
    return true;
  }
}

/**
 * 抽 `slots` 个货位（不放回）。部分 Fisher-Yates，与 Bevy `shop::restock` 同一算法，
 * 逐位吃同一个百货子流。
 */
export function restock(cards: readonly string[], slots: number, rng: Rng): string[] {
  const pool = cards.length;
  if (pool === 0) return [];
  const want = Math.min(slots, pool);
  const ids = Array.from({ length: pool }, (_, i) => i);
  for (let i = 0; i < want; i++) {
    const last = pool - 1 - i;
    const j = i + rng.pickShop(0, last);
    const tmp = ids[i]!;
    ids[i] = ids[j]!;
    ids[j] = tmp;
  }
  return ids.slice(0, want).map((at) => cards[at]!);
}

/** 回收价 = 表价 × 折扣分子 / 100，向下取整（整数乘除，玩家算得出来）。 */
export function buyback(cost: number, percent: number): number {
  return Math.floor((cost * percent) / 100);
}

/** 一笔买卖办不成的原因；UI 灰按钮与规则层拒绝共用这一张表。 */
export type ShopDeny = 'NoCounter' | 'NotStocked' | 'NotHeld' | 'TooBroke' | 'NoPrice' | 'HandFull';

export const SHOP_DENY_LABEL: Record<ShopDeny, string> = {
  NoCounter: '先踩到百货格',
  NotStocked: '这一趟没摆这张',
  NotHeld: '手里没有这张',
  TooBroke: '点券不够',
  NoPrice: '数据里没有售价',
  HandFull: '手牌已经满了',
};

/** 道具页拒绝原因（卡片的表 + 道具独有的「带满 9 个」）。 */
export type ShopToolDeny = 'NoCounter' | 'NoPrice' | 'NotStocked' | 'NotHeld' | 'TooBroke' | 'HeldFull';

export const SHOP_TOOL_DENY_LABEL: Record<ShopToolDeny, string> = {
  NoCounter: '先踩到百货格',
  NoPrice: '数据里没有售价',
  NotStocked: '这一趟没摆这个道具',
  NotHeld: '身上没有这个道具',
  TooBroke: '点券不够',
  HeldFull: '这种道具已经带满 9 个',
};

/**
 * 买或卖此刻办不办得成。先问窗口，再问这一笔 —— 不在柜台前时后面几条都不必查，
 * 而 UI 上也只有这一种情况需要把整块面板灰掉。
 */
export function shopOpAllowed(
  side: TradeSide,
  atCounter: boolean,
  price: number,
  inStock: boolean,
  inHand: boolean,
  points: number,
  handFull = false,
): ShopDeny | undefined {
  if (!atCounter) return 'NoCounter';
  if (!(price > 0)) return 'NoPrice';
  if (side === 'Buy') {
    if (!inStock) return 'NotStocked';
    if (handFull) return 'HandFull';
    if (points < price) return 'TooBroke';
    return undefined;
  }
  return inHand ? undefined : 'NotHeld';
}

/** 道具页买卖判据（与卡片页同形，少一句手牌上限、多一句持有上限 9）。 */
export function shopToolOpAllowed(
  side: TradeSide,
  atCounter: boolean,
  price: number,
  inStock: boolean,
  held: number,
  points: number,
): ShopToolDeny | undefined {
  if (!atCounter) return 'NoCounter';
  if (!(price > 0)) return 'NoPrice';
  if (side === 'Buy') {
    if (!inStock) return 'NotStocked';
    if (held >= MAX_ITEM_HELD) return 'HeldFull';
    if (points < price) return 'TooBroke';
    return undefined;
  }
  return held > 0 ? undefined : 'NotHeld';
}

/** 踩到百货格：重抽卡片货架、按供应池列出 1..8 道具，挂上柜台窗口，停在 WaitDecision。 */
export const settleShopLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Shop') return;
  const cards = w.res(ItemCards).set.cards.map((c) => c.id);
  const shelf = w.res(ShopStock);
  shelf.slots = restock(cards, w.res(GameRules).shopSlots, w.res(Rng));
  const supply = w.res(ItemSupply);
  shelf.tools = SHOP_TOOL_KINDS.filter((kind) => supply.canTake(kind));
  w.res(PendingDecision).offer(landing.player, { kind: 'Shop' });
};

/**
 * 董事长白拿一件（05 §8.5）：百货格绑的那只股的持股最多者，进店先免费拿一件——
 * 50% 从供应池随机抽一个道具，50% 从卡片货架随机拿一张卡，然后照常走买/卖流程。
 * 道具池抽空时退回卡片分支。
 */
export const chairmanFreebieSystem: SysFn = (w) => {
  const active = w.res(PendingDecision).active();
  if (!active || active[1].kind !== 'Shop') return;
  const player = active[0];
  const landing = w.res(Landing).value;
  if (!landing) return;
  const stockId = w.res(ActiveBoard).def.tile(landing.tile)?.data.stock;
  if (!stockId) return;
  if (chairmanOf(w.res(Ledger), stockId) !== player) return;
  const rng = w.res(Rng);
  const shelf = w.res(ShopStock);
  if (rng.pickFreebie(0, 1) === 1) {
    const tool = receiveRandomTool(w, player, rng, 'freebie');
    if (tool !== undefined) {
      w.send(Msg.ChairmanTook, { player, stock: stockId, item: ITEM_LABEL[tool] });
      return;
    }
  }
  if (shelf.slots.length === 0) return;
  const at = rng.pickFreebie(0, shelf.slots.length - 1);
  const card = shelf.slots[at]!;
  shelf.slots.splice(at, 1);
  const def = w.res(ItemCards).set.find(card);
  gainCard(w, player, card);
  w.send(Msg.ChairmanTook, { player, stock: stockId, item: def?.title ?? card });
};

/**
 * 办一笔卡片交易。不改回合状态、也不该改：买与卖是柜台前的自由动作，回合由
 * 「离开」那一句交还。只认柜台前那个人 —— 窗口就是全部的判据。
 */
export const shopOpSystem: SysFn = (w, rt) => {
  const ph = phase(w);
  if (ph === 'Boot' || ph === 'Over') return;
  const pending = w.res(PendingDecision);
  const set = w.res(ItemCards).set;
  const ledger = w.res(Ledger);
  const shelf = w.res(ShopStock);
  const rules = w.res(GameRules);
  for (const r of rt.read(Msg.ShopOpRequested)) {
    const def = set.find(r.card);
    if (!def) continue;
    const hand = w.get(r.player, Hand);
    if (!hand) continue;
    const atCounter = pending.player === r.player && pending.about?.kind === 'Shop';
    const denied = shopOpAllowed(
      r.side,
      atCounter,
      def.costPoints,
      shelf.stocks(r.card),
      hand.holds(r.card),
      ledger.points(r.player),
      hand.len() >= rules.handLimit,
    );
    if (denied !== undefined) continue;
    if (r.side === 'Buy') {
      // 先扣钱：扣不成时货架与手牌都不该动过
      if (!ledger.spendPoints(r.player, def.costPoints)) continue;
      shelf.takeSlot(r.card);
      gainCard(w, r.player, r.card);
      w.send(Msg.ShopOpDone, {
        player: r.player,
        side: 'Buy',
        card: briefOf(def),
        points: def.costPoints,
      });
    } else {
      const back = buyback(def.costPoints, rules.shopBuyback);
      if (!hand.spend(r.card)) continue;
      ledger.awardPoints(r.player, back);
      w.send(Msg.ShopOpDone, {
        player: r.player,
        side: 'Sell',
        card: briefOf(def),
        points: back,
      });
    }
  }
};

/**
 * 办一笔道具交易（05 §8.4）：
 * - 买：点券 ≥ 表价、持有 < 9、货架有且供应池还有 → 先 `receiveTool` 再扣点券；
 * - 卖：任意一种持有的道具 ×1，得 ⌊0.9×表价⌋；1..8 回供应池，9..13 直接消失。
 */
export const shopToolOpSystem: SysFn = (w, rt) => {
  const ph = phase(w);
  if (ph === 'Boot' || ph === 'Over') return;
  const pending = w.res(PendingDecision);
  const ledger = w.res(Ledger);
  const shelf = w.res(ShopStock);
  const rules = w.res(GameRules);
  const supply = w.res(ItemSupply);
  for (const r of rt.read(Msg.ShopToolOpRequested)) {
    if (!ITEM_DEFS.some((d) => d.kind === r.item)) continue;
    const def = itemDef(r.item);
    const inventory = w.get(r.player, Inventory);
    if (!inventory) continue;
    const atCounter = pending.player === r.player && pending.about?.kind === 'Shop';
    const inStock = shelf.stocksTool(r.item) && supply.canTake(r.item);
    const denied = shopToolOpAllowed(
      r.side,
      atCounter,
      def.price,
      inStock,
      inventory.count(r.item),
      ledger.points(r.player),
    );
    if (denied !== undefined) continue;
    if (r.side === 'Buy') {
      // 先领取（会再判持有上限与供应池），再扣点券；点券不足已在上面挡掉
      if (!receiveTool(w, r.player, r.item)) continue;
      if (!ledger.spendPoints(r.player, def.price)) {
        afterUseToolRollback(w, r.player, r.item, supply);
        continue;
      }
      shelf.takeTool(r.item);
      w.send(Msg.ShopToolOpDone, {
        player: r.player,
        side: 'Buy',
        item: r.item,
        points: def.price,
      });
    } else {
      const back = buyback(def.price, rules.shopBuyback);
      if (!inventory.spend(r.item, 1)) continue;
      supply.give(r.item);
      ledger.awardPoints(r.player, back);
      w.send(Msg.ShopToolOpDone, {
        player: r.player,
        side: 'Sell',
        item: r.item,
        points: back,
      });
    }
  }
};

/** 理论上不会走到（点券已预检）；真走到了就把刚领的道具退回去，守恒不破。 */
function afterUseToolRollback(w: World, player: Entity, kind: ItemKind, supply: ItemSupply): void {
  const inv = w.get(player, Inventory);
  if (inv) inv.spend(kind, 1);
  supply.give(kind);
}
