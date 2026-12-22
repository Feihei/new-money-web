/**
 * 手牌（P3a）：拿在手里、由玩家**主动打出**的那批道具卡。
 *
 * 与命运池的区别只在「谁决定什么时候生效」：命运是踩到格子就被抽、当场结算；
 * 道具卡在手里躺着，等他想要的那个时刻打出去。这里管三件事：
 * 容器 `Hand`（有序、有上限、满了替换最前面那张）、入口 `playCardSystem`
 * （与证券下单同一条窗口：掷骰前、只有本人）、承受者（卡上的效果打在谁头上）。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { briefOf, type CardDef, ItemCards } from './cards';
import { canOpen } from './auction';
import { FACILITY_MAX_LEVEL } from './board';
import { banishable, heldGod, nearestGod } from './gods';
import { Inventory } from './items';
import { footLandOf } from './land';
import { stockEntityOf } from './market';
import { carriedBomb, occupancyOnTile } from './occupancy';
import { PendingDecision } from './pending';
import { Msg, type CardAim } from './msgs';
import { TurnOrder } from './order';
import { newJob, submitJob, type Step } from './passive';
import { phase } from './phase';
import { GameRules } from './rules';
import { Ledger } from './settle';

/** 手里拿着的卡，按获得顺序排（最前面那张最先被挤掉）。 */
export class Hand {
  cards: string[] = [];

  len(): number {
    return this.cards.length;
  }

  holds(id: string): boolean {
    return this.cards.includes(id);
  }

  /**
   * 进一张卡。满手时先丢掉**最便宜**的那张（同价保留最先出现的，04 §2.1），
   * 再把新卡放进末尾；返回被挤掉的那张（`null` = 没挤掉任何人）。
   */
  gain(id: string, limit: number, priceOf?: (id: string) => number): string | null {
    const cap = Math.max(1, limit);
    let dropped: string | null = null;
    if (this.cards.length >= cap) {
      let at = 0;
      if (priceOf) {
        let best = Number.POSITIVE_INFINITY;
        for (let i = 0; i < this.cards.length; i++) {
          const cost = priceOf(this.cards[i]!);
          if (cost < best) {
            best = cost;
            at = i;
          }
        }
      }
      dropped = this.cards.splice(at, 1)[0] ?? null;
    }
    this.cards.push(id);
    return dropped;
  }

  /** 打出一张：移除**第一张**匹配的（同 id 有两张时打掉一格，不是清空）。 */
  spend(id: string): boolean {
    const at = this.cards.indexOf(id);
    if (at < 0) return false;
    this.cards.splice(at, 1);
    return true;
  }
}

/** 发一张卡进某人手里：上限、满手丢最便宜、被挤掉要发流水都在这一处办完。 */
export function gainCard(w: World, player: Entity, id: string): void {
  const set = w.res(ItemCards).set;
  const def = set.find(id);
  const hand = w.get(player, Hand);
  if (!def || !hand) return;
  const pushed = hand.gain(id, w.res(GameRules).handLimit, (cid) => set.find(cid)?.costPoints ?? 0);
  const pushedDef = pushed === null ? undefined : set.find(pushed);
  w.send(Msg.CardGained, {
    player,
    card: briefOf(def),
    pushedOut: pushedDef ? briefOf(pushedDef) : null,
  });
}

/** 某张卡此刻全局还剩多少张：初始库存 − 所有玩家手里持有的张数（04 §2.1 库存口径）。 */
export function cardRemaining(w: World, id: string): number {
  const def = w.res(ItemCards).set.find(id);
  if (!def) return 0;
  let held = 0;
  for (const [, hand] of w.q1(Hand)) {
    for (const card of hand.cards) {
      if (card === id) held += 1;
    }
  }
  return Math.max(0, def.stock - held);
}

/** 按库存剩余数展开候选池（每种卡重复「剩余张数」次，顺序同数据表）。 */
export function cardPool(w: World): string[] {
  const set = w.res(ItemCards).set;
  const pool: string[] = [];
  for (const def of set.cards) {
    const n = cardRemaining(w, def.id);
    for (let i = 0; i < n; i++) pool.push(def.id);
  }
  return pool;
}

/** 按牌池剩余加权抽一张道具卡（06 §7.3 / 04 §2.6）；池空返回 `undefined`。 */
export function drawCardFromPool(w: World, pick: (lo: number, hi: number) => number): CardDef | undefined {
  const pool = cardPool(w);
  if (pool.length === 0) return undefined;
  const id = pool[pick(0, pool.length - 1)];
  return id === undefined ? undefined : w.res(ItemCards).set.find(id);
}

/**
 * 此刻能出牌的人；`undefined` = 窗口关着。
 * 表现层用它决定面板亮不亮，与规则层认不认是同一句判据。
 */
export function playOpener(w: World): Entity | undefined {
  if (phase(w) !== 'WaitRoll') return undefined;
  if (w.res(PendingDecision).active() !== undefined) return undefined;
  return w.res(TurnOrder).current();
}

/** 出牌被判掉的理由；灰按钮与规则层读同一张表。 */
export type PlayDeny =
  | 'WindowClosed'
  | 'NoCard'
  | 'Passive'
  | 'BadAim'
  | 'NoVictim'
  | 'Unsupported'
  | 'NoGod'
  | 'NoBanish'
  | 'GodRefuses'
  /** 这块地上不了拍；具体是哪一条读 `auction.ts` 的 `OPEN_DENY_LABEL`。 */
  | 'AuctionDenied';

export const PLAY_DENY_LABEL: Record<PlayDeny, string> = {
  WindowClosed: '只能在自己掷骰前出牌',
  NoCard: '手里没有这张卡',
  Passive: '被动 · 事件落到头上那一刻才问你',
  BadAim: '这张卡不能打给它',
  NoVictim: '找不到承受的人',
  Unsupported: '这条效果还没接上',
  NoGod: '路上现在没有一位神',
  NoBanish: '身上没有神可送',
  // 今天只有死神不吃（`banishable` 那一格），所以这句不需要带名字
  GodRefuses: '死神不吃送神符',
  AuctionDenied: '这块地现在开不了拍卖',
};

/** 这一条效果今天接没接上（没接上的卡整张不出手，免得扣了卡什么都不做）。 */
const SUPPORTED = new Set<CardDef['effects'][number]['action']>([
  'add_cash',
  'deduct_cash',
  'detain',
  'reverse',
  'stay',
  'move_cap',
  'buy_land',
  'land_status',
  'summon_god',
  'banish_god',
  'auction',
  'levy',
  'share_cash',
  'bank_reject',
  'exchange_land',
  'exchange_building',
  'rebuild',
  'angel',
  'demon',
  'monster',
  'demolish',
  'steal',
  'hibernate',
  'sleepwalk',
  'stock_limit',
  'ally',
]);

/** 面板与规则层同读这一句：这张卡的每条效果都接上了吗。 */
export function effectsSupported(def: CardDef): boolean {
  return def.effects.every((e) => SUPPORTED.has(e.action));
}

/** 一个合法玩家目标：存在、未破产，`other` 时还要求不是出牌人。 */
function alivePlayer(ledger: Ledger, target: Entity | undefined, player: Entity, allowSelf: boolean): boolean {
  if (target === undefined) return false;
  if (!allowSelf && target === player) return false;
  return ledger.idOf(target) !== undefined && !ledger.isBankrupt(target);
}

/** 两块地是不是同类（小地块对小地块、设施对设施）。 */
function sameCategory(w: World, a: number, b: number): boolean {
  const def = w.res(ActiveBoard).def;
  const ca = def.land(a)?.landType === 'commercial';
  const cb = def.land(b)?.landType === 'commercial';
  return ca === cb;
}

/**
 * 目标合不合法。全表、不留 `_`：新增一种 target 必须当场决定它和每种目标怎么配。
 * `aimIsLegal` 同时喂面板与规则层 —— 两边各写一份判据迟早会分叉。
 */
export function aimIsLegal(w: World, def: CardDef, aim: CardAim, player: Entity): boolean {
  const ledger = w.res(Ledger);
  const pid = ledger.idOf(player);
  switch (def.target) {
    case 'self':
      return aim === null;
    case 'player':
      return aim?.kind === 'Player' && alivePlayer(ledger, aim.player, player, false);
    case 'anybody':
      return aim?.kind === 'Player' && alivePlayer(ledger, aim.player, player, true);
    case 'land':
      return aim?.kind === 'Land' && ledger.view(aim.land) !== undefined;
    case 'foot_land': {
      const foot = footLandOf(w, player);
      if (foot === undefined || ledger.view(foot) === undefined) return false;
      if (aim === null) return true;
      return aim.kind === 'Land' && aim.land === foot;
    }
    case 'foot_pair': {
      if (aim?.kind !== 'Land') return false;
      const foot = footLandOf(w, player);
      if (foot === undefined || ledger.view(foot) === undefined) return false;
      if (aim.land === foot || ledger.view(aim.land) === undefined) return false;
      return sameCategory(w, foot, aim.land);
    }
    case 'monster': {
      if (aim?.kind !== 'Land') return false;
      const view = ledger.view(aim.land);
      if (!view || !ledger.hasBuilding(aim.land)) return false;
      return view.owner !== pid;
    }
    case 'demolish': {
      if (aim === null) return false;
      if (aim.kind === 'Land') {
        const view = ledger.view(aim.land);
        if (!view || !ledger.hasBuilding(aim.land)) return false;
        return view.owner !== pid;
      }
      if (aim.kind === 'Tile') {
        const found = occupancyOnTile(w, aim.tile);
        if (!found) return false;
        const kind = found[1].kind;
        return kind === 'Roadblock' || kind === 'Mine' || kind === 'TimeBomb';
      }
      if (aim.kind === 'Bomb') return carriedBomb(w, aim.player) !== undefined;
      return false;
    }
    case 'steal': {
      if (aim?.kind !== 'Player' || !alivePlayer(ledger, aim.player, player, false)) return false;
      const pick = aim.steal;
      if (!pick) return false;
      if ('card' in pick) return w.get(aim.player, Hand)?.holds(pick.card) === true;
      return w.get(aim.player, Inventory)?.holds(pick.item) === true;
    }
    case 'stock':
      return aim?.kind === 'Stock' && stockEntityOf(w, aim.stock) !== undefined;
    default: {
      const never: never = def.target;
      throw new Error(`unknown card target ${String(never)}`);
    }
  }
}

/** 这张卡实际打到谁头上；购地卡打原地主，无主的自用/地块卡打出牌人自己。 */
function victimOf(
  w: World,
  def: CardDef,
  aim: CardAim,
  player: Entity,
): Entity | undefined {
  const ledger = w.res(Ledger);
  switch (def.target) {
    case 'self':
    case 'stock':
      return player;
    case 'player':
    case 'anybody':
    case 'steal':
      return aim?.kind === 'Player' ? aim.player : undefined;
    case 'land':
    case 'monster':
    case 'foot_pair':
      if (aim?.kind !== 'Land') return player;
      return ledger.ownerOf(aim.land) ?? player;
    case 'demolish': {
      if (aim?.kind === 'Land') return ledger.ownerOf(aim.land) ?? player;
      if (aim?.kind === 'Bomb') return aim.player;
      return player;
    }
    case 'foot_land': {
      const foot = footLandOf(w, player);
      if (foot === undefined) return undefined;
      const owner = ledger.ownerOf(foot);
      if (def.effects.some((e) => e.action === 'buy_land')) return owner;
      return owner ?? player;
    }
    default: {
      const never: never = def.target;
      throw new Error(`unknown card target ${String(never)}`);
    }
  }
}

/**
 * 两张神明符此刻**落空**的原因：路上没有神可请，或身上没有神可送／那位送不走。
 * 判据放在 `playCardSystem` 扣卡之前 —— **办不成时卡不消耗**；灰按钮那句为什么
 * 读的也是这一句（判据分叉的形状从来不是「钱少了」，是「卡没了事没成」）。
 */
function unmetPrecondition(
  w: World,
  def: CardDef,
  player: Entity,
  aim: CardAim,
): PlayDeny | undefined {
  const ledger = w.res(Ledger);
  for (const effect of def.effects) {
    switch (effect.action) {
      case 'summon_god':
        if (nearestGod(w, player) === undefined) return 'NoGod';
        break;
      case 'banish_god': {
        const held = heldGod(w, player);
        if (held === undefined) return 'NoBanish';
        if (!banishable(held)) return 'GodRefuses';
        break;
      }
      case 'auction': {
        // 出牌前先问一次「这块地会不会上不了拍」：与规则层同一道闸门，卡不白扣。
        const land = aim?.kind === 'Land' ? aim.land : footLandOf(w, player);
        if (land === undefined) return 'BadAim';
        const denied = canOpen(ledger, land, { kind: 'Card', founder: player });
        if (denied !== undefined) return 'AuctionDenied';
        break;
      }
      case 'buy_land': {
        const foot = footLandOf(w, player);
        if (foot === undefined || ledger.buyPriceFrom(player, foot) === undefined) return 'BadAim';
        break;
      }
      case 'rebuild': {
        const foot = footLandOf(w, player);
        const view = foot === undefined ? undefined : ledger.view(foot);
        if (!view || view.level === 0) return 'BadAim';
        const defLand = w.res(ActiveBoard).def.land(foot!);
        if (defLand?.landType === 'commercial') {
          const kind = aim?.kind === 'Land' ? aim.building : undefined;
          if (kind === undefined || FACILITY_MAX_LEVEL[kind] === undefined) return 'BadAim';
        }
        break;
      }
      case 'angel': {
        if (aim?.kind !== 'Land') return 'BadAim';
        const view = ledger.view(aim.land);
        if (!view) return 'BadAim';
        const defLand = w.res(ActiveBoard).def.land(aim.land);
        if (defLand?.landType === 'commercial' && view.level === 0) {
          if (aim.building === undefined || FACILITY_MAX_LEVEL[aim.building] === undefined) return 'BadAim';
        }
        break;
      }
      default:
        break;
    }
  }
  return undefined;
}

/** 出牌的三道门（窗口、卡在手、目标合法）外加「这条效果接没接上」与「这张符落不落空」。 */
export function playDeny(w: World, player: Entity, card: string, aim: CardAim): PlayDeny | undefined {
  if (playOpener(w) !== player) return 'WindowClosed';
  const set = w.res(ItemCards).set;
  const def = set.find(card);
  if (!def) return 'NoCard';
  if (def.passive !== null) return 'Passive';
  const hand = w.get(player, Hand);
  if (!hand || !hand.holds(card)) return 'NoCard';
  if (!aimIsLegal(w, def, aim, player)) return 'BadAim';
  if (!effectsSupported(def)) return 'Unsupported';
  if (victimOf(w, def, aim, player) === undefined) return 'NoVictim';
  return unmetPrecondition(w, def, player, aim);
}

/** 出牌：主语只认当前回合玩家；先扣卡再把整套效果交给门（办到一半也不该留下能再打的卡）。 */
export const playCardSystem: SysFn = (w, rt) => {
  const opener = playOpener(w);
  if (opener === undefined) return;
  for (const r of rt.read(Msg.PlayCardRequested)) {
    if (r.player !== opener) continue;
    if (playDeny(w, r.player, r.card, r.aim) !== undefined) continue;
    const def = w.res(ItemCards).set.find(r.card);
    if (!def) continue;
    const hand = w.get(r.player, Hand);
    if (!hand) continue;
    const victim = victimOf(w, def, r.aim, r.player);
    if (victim === undefined) continue;
    hand.spend(r.card);
    const steps: Step[] = def.effects.map((effect) => ({ kind: 'Effect', effect }));
    submitJob(
      w,
      newJob(
        victim,
        steps,
        def.id,
        r.aim,
        { kind: 'Played', card: briefOf(def), player: r.player },
        { kind: 'Card', founder: r.player },
        def.id,
      ),
    );
  }
};
