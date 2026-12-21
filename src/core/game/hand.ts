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
import { briefOf, type CardDef, ItemCards } from './cards';
import { canOpen } from './auction';
import { banishable, heldGod, nearestGod } from './gods';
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

  /** 进一张卡，返回被挤掉的最前面那张（`null` = 没挤掉任何人）。 */
  gain(id: string, limit: number): string | null {
    this.cards.push(id);
    const cap = Math.max(1, limit);
    if (this.cards.length > cap) return this.cards.shift() ?? null;
    return null;
  }

  /** 打出一张：移除**第一张**匹配的（同 id 有两张时打掉一格，不是清空）。 */
  spend(id: string): boolean {
    const at = this.cards.indexOf(id);
    if (at < 0) return false;
    this.cards.splice(at, 1);
    return true;
  }
}

/** 发一张卡进某人手里：上限与「被挤掉要发流水」在这一处办完。 */
export function gainCard(w: World, player: Entity, id: string): void {
  const set = w.res(ItemCards).set;
  const def = set.find(id);
  const hand = w.get(player, Hand);
  if (!def || !hand) return;
  const pushed = hand.gain(id, w.res(GameRules).handLimit);
  const pushedDef = pushed === null ? undefined : set.find(pushed);
  w.send(Msg.CardGained, {
    player,
    card: briefOf(def),
    pushedOut: pushedDef ? briefOf(pushedDef) : null,
  });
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
]);

/** 面板与规则层同读这一句：这张卡的每条效果都接上了吗。 */
export function effectsSupported(def: CardDef): boolean {
  return def.effects.every((e) => SUPPORTED.has(e.action));
}

/**
 * 目标合不合法。十五格全表、不留 `_`：新增一种 target 必须当场决定它和每种目标怎么配。
 * `aimIsLegal` 同时喂面板与规则层 —— 两边各写一份判据迟早会分叉。
 */
export function aimIsLegal(ledger: Ledger, def: CardDef, aim: CardAim, player: Entity): boolean {
  switch (def.target) {
    case 'self':
      return aim === null;
    case 'player':
      return (
        aim?.kind === 'Player' &&
        aim.player !== player &&
        ledger.idOf(aim.player) !== undefined &&
        !ledger.isBankrupt(aim.player)
      );
    case 'anybody':
      return (
        aim?.kind === 'Player' &&
        ledger.idOf(aim.player) !== undefined &&
        !ledger.isBankrupt(aim.player)
      );
    case 'land':
      return aim?.kind === 'Land' && ledger.ownerOf(aim.land) !== undefined;
    case 'unowned_land':
      return aim?.kind === 'Land' && ledger.buyPrice(player, aim.land) !== undefined;
    default: {
      const never: never = def.target;
      throw new Error(`unknown card target ${String(never)}`);
    }
  }
}

/** 这张卡实际打到谁头上；购地卡与自用卡都填出牌人自己。 */
function victimOf(
  ledger: Ledger,
  def: CardDef,
  aim: CardAim,
  player: Entity,
): Entity | undefined {
  switch (def.target) {
    case 'self':
    case 'unowned_land':
      return player;
    case 'player':
    case 'anybody':
      return aim?.kind === 'Player' ? aim.player : undefined;
    case 'land':
      return aim?.kind === 'Land' ? ledger.ownerOf(aim.land) : undefined;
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
        if (aim?.kind !== 'Land') return 'BadAim';
        const denied = canOpen(w.res(Ledger), aim.land, { kind: 'Card', founder: player });
        if (denied !== undefined) return 'AuctionDenied';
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
  const ledger = w.res(Ledger);
  if (!aimIsLegal(ledger, def, aim, player)) return 'BadAim';
  if (!effectsSupported(def)) return 'Unsupported';
  if (victimOf(ledger, def, aim, player) === undefined) return 'NoVictim';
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
    const victim = victimOf(w.res(Ledger), def, r.aim, r.player);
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
      ),
    );
  }
};
