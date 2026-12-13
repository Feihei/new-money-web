/**
 * 百货公司（shop.rs）：点券买卖道具卡，回收打 9 折，每次进店重抽货架。
 *
 * 三条口径决定了这里的形状：
 * - **只认柜台**：踩到那一格、停在上面、按「离开」之前这一段才算；路过不给长期资格。
 * - **只花点券**：与现金两套账（永不通兑），`Ledger` 的 `spendPoints`/`awardPoints`
 *   是唯一出入口。
 * - **货架每次进店重抽**：`ShopStock` 是「这一趟的货」，买走一格就空一格；抽签走
 *   `Rng` 的百货子流，买几次货不该改变下一张命运牌。
 */
import type { SysFn } from '../ecs/app';
import type { World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { briefOf, ItemCards } from './cards';
import { chairmanOf } from './company';
import { gainCard, Hand } from './hand';
import { Landing, PendingDecision } from './landing';
import { Msg, type TradeSide } from './msgs';
import { phase } from './phase';
import { GameRules } from './rules';
import { Ledger } from './settle';

/** 这一趟进店摆出来的货：一个卡 id = 一个货位，顺序就是陈列顺序。 */
export class ShopStock {
  slots: string[] = [];

  stocks(card: string): boolean {
    return this.slots.includes(card);
  }

  /** 卖掉一格：只删第一个匹配（货架本就不该重样，判据仍写成一条而不是靠数据）。 */
  takeSlot(card: string): boolean {
    const at = this.slots.indexOf(card);
    if (at < 0) return false;
    this.slots.splice(at, 1);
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

/** 回收价 = 卡面点券价 × 折扣分子 / 100，向下取整（整数乘除，玩家算得出来）。 */
export function buyback(cost: number, percent: number): number {
  return Math.floor((cost * percent) / 100);
}

/** 一笔买卖办不成的原因；UI 灰按钮与规则层拒绝共用这一张表。 */
export type ShopDeny = 'NoCounter' | 'NotStocked' | 'NotHeld' | 'TooBroke' | 'NoPrice';

export const SHOP_DENY_LABEL: Record<ShopDeny, string> = {
  NoCounter: '先踩到百货格',
  NotStocked: '这一趟没摆这张',
  NotHeld: '手里没有这张',
  TooBroke: '点券不够',
  NoPrice: '数据里没有售价',
};

/**
 * 买或卖此刻办不办得成。先问窗口，再问这一笔 —— 不在柜台前时后面三条都不必查，
 * 而 UI 上也只有这一种情况需要把整块面板灰掉。
 */
export function shopOpAllowed(
  side: TradeSide,
  atCounter: boolean,
  price: number,
  inStock: boolean,
  inHand: boolean,
  points: number,
): ShopDeny | undefined {
  if (!atCounter) return 'NoCounter';
  if (!(price > 0)) return 'NoPrice';
  if (side === 'Buy') {
    if (!inStock) return 'NotStocked';
    if (points < price) return 'TooBroke';
    return undefined;
  }
  return inHand ? undefined : 'NotHeld';
}

/** 踩到百货格：重抽货架，挂上柜台窗口，回合停在 `WaitDecision` 直到「离开」。 */
export const settleShopLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Shop') return;
  const cards = w.res(ItemCards).set.cards.map((c) => c.id);
  w.res(ShopStock).slots = restock(cards, w.res(GameRules).shopSlots, w.res(Rng));
  w.res(PendingDecision).offer(landing.player, { kind: 'Shop' });
};

/**
 * 董事长白拿一件：百货格绑的那只股的持股最多者，进店先免费从货架随机拿走一件，
 * 然后照常走买/卖流程。抽签走白拿子流，与陈列子流分家。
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
  const shelf = w.res(ShopStock);
  if (shelf.slots.length === 0) return;
  const at = w.res(Rng).pickFreebie(0, shelf.slots.length - 1);
  const card = shelf.slots[at]!;
  shelf.slots.splice(at, 1);
  const def = w.res(ItemCards).set.find(card);
  gainCard(w, player, card);
  w.send(Msg.ChairmanTook, { player, stock: stockId, item: def?.title ?? card });
};

/**
 * 办一笔百货交易。不改回合状态、也不该改：买与卖是柜台前的自由动作，回合由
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
