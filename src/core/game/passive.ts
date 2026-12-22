/**
 * 被动卡之门（passive.rs 的切片）：免罪卡挡事、免费卡挡账、嫁祸卡换主语。
 *
 * 一张**事件表**管两列读数（可免／可转嫁），门是它的身体：一件事或一笔账在落到
 * 世界之前要过的咽喉。三个触发点（过路费、事件费、卡面效果）只负责把 `Job` 交进来，
 * 「问不问、问谁、问几遍」全在 `nextQuestion` 一处答。
 *
 * 三条纪律写在门里而不是来路上：问序先抵消后转嫁（`Ask` 是状态不是两个 `if`）、
 * 链最长两跳（`Job.shifted`）、同类多张只问一次（`holdsPassive` 答「有没有」）。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { Auction, type Gavel } from './auction';
import { briefOf, CardSet, ItemCards, type CardBrief, type CardEffect, type CardPassive } from './cards';
import { Charge, Corrections, scale, stage, type ChargeKind } from './charge';
import { recordCompanyEntry } from './company_ledger';
import { gainCard, Hand } from './hand';
import { Inventory, ITEM_PRICE, returnToolToPool } from './items';
import { areaOfLands, footLandOf, Mortgaged, Owner, RentLedger } from './land';
import { Jackpot } from './lottery';
import { forceStockLimit, priceOf, stockStateOf } from './market';
import { Msg, type CardAim, type PassiveMove } from './msgs';
import { PendingDecision } from './pending';
import { phase, setPhase } from './phase';
import { buildingHostility, landHostility, updateHostility } from './hostility';
import { tollSplit } from './economy';
import {
  BankBalance,
  Detention,
  Heading,
  Hibernation,
  MoveCap,
  Mount,
  setAlly,
  Sleepwalk,
  StaySentence,
  TokenPosition,
  type DetentionPlace,
} from './player';
import type { NewsDef } from './news';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';
import { setLandStatus } from './status';
import type { LandStatus } from './economy';
import { detain } from './afflict';
import { attach, banishable, detach, doomDays, heldGod, nearestGod, resistingGod } from './gods';
import { carriedBomb, occupancyOnTile } from './occupancy';
import { Rng } from '../rng';
import { Decks } from './deck';
import { MAGIC_DAYS, MAGIC_SPELL_LABEL, castStep, finishWitch, isIdle, stepsOf, type MagicSpell } from './magic';

// ===== 事件表 =====

/** 表上的一行 = 一个**具体事件**。 */
export type PassiveEvent =
  | 'JailTrip'
  | 'HospitalTrip'
  | 'AwayTrip'
  | 'AirlineTrip'
  | 'Abduction'
  | 'Sleepwalk'
  | 'Hibernation'
  | 'Lodging'
  | 'Hold'
  | 'Hazard'
  | 'Rent'
  | 'Bill'
  | 'Acquire'
  | 'Windfall'
  | 'GodDeal';

/** 整张表。逐行断言的用例读它，新增一行而没进这张数组那条用例第一个红。 */
export const PASSIVE_EVENTS: readonly PassiveEvent[] = [
  'JailTrip',
  'HospitalTrip',
  'AwayTrip',
  'AirlineTrip',
  'Abduction',
  'Sleepwalk',
  'Hibernation',
  'Lodging',
  'Hold',
  'Hazard',
  'Rent',
  'Bill',
  'Acquire',
  'Windfall',
  'GodDeal',
];

/** 人话：顶栏、模态与 dump 三处读同一句。 */
export const PASSIVE_ROW_LABEL: Record<PassiveEvent, string> = {
  JailTrip: '坐牢',
  HospitalTrip: '住院',
  AwayTrip: '出国旅游',
  AirlineTrip: '出国旅游',
  Abduction: '被外星人劫持',
  Sleepwalk: '梦游',
  Hibernation: '冬眠',
  Lodging: '住店',
  Hold: '被按住',
  Hazard: '意外损害',
  Rent: '过路费',
  Bill: '罚款',
  Acquire: '置产',
  Windfall: '进账',
  GodDeal: '神明的账',
};

export const PASSIVE_CARD_LABEL: Record<CardPassive, string> = {
  forgive: '免罪卡',
  free_pass: '免费卡',
  shift: '嫁祸卡',
  revenge: '复仇卡',
};

/**
 * 这一行的「可免」由哪张卡答；`null` = 没有抵消卡吃它。
 * 穷尽表：新增一行必须当场表态。
 */
export function offsetCardOf(row: PassiveEvent): CardPassive | null {
  switch (row) {
    case 'JailTrip':
    case 'HospitalTrip':
    case 'AwayTrip':
    case 'Abduction':
    case 'Sleepwalk':
    case 'Hibernation':
      return 'forgive';
    case 'Rent':
    case 'Bill':
      return 'free_pass';
    case 'AirlineTrip':
    case 'Lodging':
    case 'Hold':
    case 'Hazard':
    case 'Acquire':
    case 'Windfall':
    case 'GodDeal':
      return null;
    default: {
      const never: never = row;
      throw new Error(`unknown passive row ${String(never)}`);
    }
  }
}

export function forgivable(row: PassiveEvent): boolean {
  return offsetCardOf(row) !== null;
}

/** 可转嫁那一列。**不可免者不可转**由表的读数保证（用例逐行验）。 */
export function shiftable(row: PassiveEvent): boolean {
  switch (row) {
    case 'JailTrip':
    case 'HospitalTrip':
    case 'AwayTrip':
    case 'Abduction':
    case 'Sleepwalk':
    case 'Hibernation':
    case 'Rent':
    case 'Bill':
      return true;
    case 'AirlineTrip':
    case 'Lodging':
    case 'Hold':
    case 'Hazard':
    case 'Acquire':
    case 'Windfall':
    case 'GodDeal':
      return false;
    default: {
      const never: never = row;
      throw new Error(`unknown passive row ${String(never)}`);
    }
  }
}

/** 一笔账是哪一行（「哪种钱归哪行」只有这一处映射）。 */
export function rowOfCharge(kind: ChargeKind): PassiveEvent {
  switch (kind.kind) {
    case 'Rent':
      return 'Rent';
    case 'Service':
    case 'Penalty':
    case 'Levy':
      return 'Bill';
    case 'BuyLand':
    case 'Upgrade':
    case 'Build':
      return 'Acquire';
    case 'Bonus':
      return 'Windfall';
    case 'God':
      return 'GodDeal';
    default: {
      const never: never = kind;
      throw new Error(`unknown charge ${String(never)}`);
    }
  }
}

/**
 * 把「被关起来」这一族按去处数成行 —— **只对得上来源的地方有效**。
 * 命运牌／卡面这一条路只有 trip 这一族；联合航空那一处必须自己点名 `AirlineTrip`。
 */
export function tripOf(place: DetentionPlace): PassiveEvent {
  switch (place) {
    case 'Jail':
      return 'JailTrip';
    case 'Hospital':
      return 'HospitalTrip';
    case 'Away':
      return 'AwayTrip';
    default: {
      const never: never = place;
      throw new Error(`unknown detention place ${String(never)}`);
    }
  }
}

// ===== 门 =====

export type Ask = 'Offset' | 'Shift';

/** 窗口上那一句问话。面板念这一句，所以它住在规则层。 */
export function askLabel(ask: Ask, card: CardPassive | null): string {
  if (ask === 'Shift') return '要嫁祸给谁？';
  switch (card) {
    case 'forgive':
      return '要用免罪卡吗？';
    case 'free_pass':
      return '要用免费卡吗？';
    default:
      return '要挡下这一件吗？';
  }
}

/** 门里的一步「接下来要办的事」。 */
export type Step =
  | { kind: 'Effect'; effect: CardEffect }
  /** 女巫的一道法术（十二道里八道走这一格；坐牢/住院/停留/转向在 `affairOf` 里截成「事」）。 */
  | { kind: 'Spell'; spell: MagicSpell }
  /** 从命运牌堆再抽一张并当场办它（女巫「抽命运 3 张」的每一张）。 */
  | { kind: 'FateDraw' }
  | { kind: 'Bill'; charge: Charge }
  | { kind: 'Trip'; row: PassiveEvent; place: DetentionPlace; turns: number };

/** 门上正挂着的那一件：一件事、一笔账，或一道落到头上的法术（日式「事」）。 */
export type Affair =
  | { kind: 'Event'; row: PassiveEvent; victim: Entity; place: DetentionPlace | null; turns: number }
  | { kind: 'Bill'; charge: Charge }
  /**
   * 女巫的坐牢/住院/停留/转向：它们照旧过门（免罪卡挡坐牢/住院、嫁祸可转），
   * 但**不读神明** —— 大福神豁免的是厄运，女巫的法术不是厄运。
   */
  | { kind: 'Ritual'; spell: MagicSpell; victim: Entity };

export function affairRow(aff: Affair): PassiveEvent {
  if (aff.kind === 'Event') return aff.row;
  if (aff.kind === 'Bill') return rowOfCharge(aff.charge.kind);
  switch (aff.spell) {
    case 'Jail':
      return 'JailTrip';
    case 'Hospital':
      return 'HospitalTrip';
    case 'Stay':
    case 'TurnBack':
      // 「落到头上的事」但不可免也不可转；与 `offsetCardOf`/`shiftable` 的 Hold 那一格同源
      return 'Hold';
    case 'GainCard':
    case 'BuildHere':
    case 'BankCash':
    case 'DrawFate':
    case 'SellCards':
    case 'SellItems':
    case 'Demolish':
    case 'AuctionHere':
      throw new Error(`不是「事」的法术走进了门：${aff.spell}`);
    default: {
      const never: never = aff.spell;
      throw new Error(`不是「事」的法术走进了门：${String(never)}`);
    }
  }
}

/** 此刻该挨它／付它的那位（嫁祸改的就是这一格）。 */
export function affairBearer(aff: Affair): Entity | undefined {
  if (aff.kind === 'Event') return aff.victim;
  if (aff.kind === 'Ritual') return aff.victim;
  return aff.charge.payer ?? undefined;
}

/** 办完之后凭据交给谁（五格＝五条来路，穷尽表）。 */
export type Tail =
  | { kind: 'Drawn'; card: CardBrief; player: Entity }
  | { kind: 'Played'; card: CardBrief; player: Entity }
  | { kind: 'Rent'; land: number; payee: Entity; reroutedFrom?: Entity; spy?: Entity }
  | {
      kind: 'Service';
      label: string;
      payee: Entity | null;
      company: string | null;
      roll: number;
      stayDays: number;
    }
  | { kind: 'Quiet' }
  /** 女巫的一道法术：`waiting` 里那几个还没落（一次法事可能筛出一批人）。 */
  | {
      kind: 'Witch';
      caster: Entity;
      spell: MagicSpell;
      hit: Entity[];
      blocked: Entity[];
      waiting: Entity[];
    }
  /** 新闻的人档：一次广播一条凭据，由名单**最后一位**落完时收尾。 */
  | {
      kind: 'News';
      broadcaster: Entity;
      def: NewsDef;
      hits: Entity[];
      waiting: { victim: Entity; steps: Step[] }[];
    };

/** 门挂着的一份办事调用。 */
export interface Job {
  /** 这一次调用原本挨它的那个人（嫁祸不改这一格）。 */
  victim: Entity;
  /** 还没执行的条目；第一条就是此刻被门截住的那一条（读数在 `front`）。 */
  todo: Step[];
  front: Affair | null;
  /** 这笔账真的结完之后那一笔（免掉的是 0 元账；付不起的人已经离场时为 `null`）。 */
  paid: Charge | null;
  source: string;
  aim: CardAim;
  tail: Tail;
  ask: Ask;
  /** 「已经转过一次」（链最长两跳）。 */
  shifted: boolean;
  /** 这件事最后落到谁头上了（嫁祸之后是接住的那位）。 */
  landedOn: Entity | null;
  /** 正挂着等人回答吗 —— 「问出去了、还没答」的唯一记录。 */
  parked: boolean;
  /** 这一趟真的改变了世界吗（法事的名单按它算，不按「落到头上了」算）。 */
  effected: boolean;
  /** 被一张抵消卡挡下来了吗（法事的 `blocked` 名单按它算）。 */
  blockedByCard: boolean;
  /** 这一趟许下的那一槌（拍卖卡用；其余调用不读它）。 */
  gavel: Gavel;
  /**
   * 打出来的是哪一张**道具卡**（卡号，如 `item_sleepwalk`）；不是卡就是 `undefined`。
   *
   * 敌意值按卡分档，而梦游卡／陷害卡／查税卡这三张走的是「过门」那条路 ——
   * 门里只看得到「谁被关起来」，分不出是陷害卡还是命运牌的坐牢，所以卡号得随门一起走。
   */
  card?: string;
}

export function newJob(
  victim: Entity,
  todo: Step[],
  source: string,
  aim: CardAim,
  tail: Tail,
  gavel: Gavel = { kind: 'Card', founder: victim },
  card?: string,
): Job {
  return {
    victim,
    todo,
    front: null,
    paid: null,
    source,
    aim,
    tail,
    ask: 'Offset',
    shifted: false,
    landedOn: null,
    parked: false,
    effected: false,
    blockedByCard: false,
    gavel,
    card,
  };
}

function landedOf(job: Job): Entity {
  return job.landedOn ?? job.victim;
}

/** 这道门本身：队列 + 归还地址。 */
export class PassiveGate {
  queue: Job[] = [];
  /** 门押住回合时记下的归还地址；`null` = 门没押过（落格链里回合本来就被挂着）。 */
  resume: 'WaitRoll' | 'TurnEnd' | null = null;

  holdsTurn(): boolean {
    return this.queue.length > 0;
  }

  front(): Job | undefined {
    return this.queue[0];
  }

  /** 此刻该答的那一位、哪一问、哪一行；`undefined` = 没有人在答。 */
  asking(): [Entity, Ask, PassiveEvent] | undefined {
    const job = this.queue[0];
    if (!job || !job.parked || !job.front) return undefined;
    const bearer = affairBearer(job.front);
    if (bearer === undefined) return undefined;
    return [bearer, job.ask, affairRow(job.front)];
  }

  /** 此刻挂着那一件（面板要念实付额时读它）。 */
  affair(): Affair | undefined {
    return this.queue[0]?.front ?? undefined;
  }
}

/** 手里有没有这一张被动卡（返回那一张的 id；判据是「有没有」而不是「几张」）。 */
export function holdsPassive(w: World, player: Entity, card: CardPassive): string | undefined {
  const hand = w.get(player, Hand);
  if (!hand) return undefined;
  const set = w.res(ItemCards).set;
  return hand.cards.find((id) => set.find(id)?.passive === card);
}

/** 数一数手里这一张有几份（只给面板念那句话用）。 */
export function countPassive(w: World, player: Entity, card: CardPassive): number {
  const hand = w.get(player, Hand);
  if (!hand) return 0;
  const set = w.res(ItemCards).set;
  return hand.cards.filter((id) => set.find(id)?.passive === card).length;
}

/** 花掉一张被动卡：先摘卡再发凭据（摘不到就一声不响，判据与手牌分叉时那一笔不该落地）。 */
function spendPassive(w: World, player: Entity, id: string): CardBrief | undefined {
  const hand = w.get(player, Hand);
  if (!hand || !hand.spend(id)) return undefined;
  const def = w.res(ItemCards).set.find(id);
  return def ? briefOf(def) : undefined;
}

/** 可以点名给谁：在场、没破产、不是自己（与陷害卡那一条判据同源）。 */
export function shiftCandidates(w: World, from: Entity): Entity[] {
  return w
    .res(Ledger)
    .solvent()
    .map(([who]) => who)
    .filter((who) => who !== from);
}

/** 这笔账过完物价与修正之后的实付额（面板与门读同一个表达式）。 */
export function stagedAmount(w: World, charge: Charge): number {
  return stage(charge, w.res(GameSession).priceIndex, w.tryRes(Corrections)).amount;
}

/** 「大额」那把尺按今天的物价折过之后是多少（钉死 2000 会被通胀稀释成永久免费券）。 */
function bigMoneyLine(w: World): number {
  return scale(w.res(GameRules).bigMoneyFloor, w.res(GameSession).priceIndex);
}

/** 这一步是「一件要问人的东西」吗；`null` = 不归门管，由 `applyOne` 直接办。 */
function affairOf(w: World, step: Step, victim: Entity): Affair | null {
  switch (step.kind) {
    case 'Effect': {
      const e = step.effect;
      switch (e.action) {
        case 'deduct_cash':
          return { kind: 'Bill', charge: new Charge({ kind: 'Penalty' }, victim, null, e.amount) };
        case 'add_cash':
          return { kind: 'Bill', charge: new Charge({ kind: 'Bonus' }, null, victim, e.amount) };
        case 'detain':
          return { kind: 'Event', row: tripOf(e.place), victim, place: e.place, turns: e.turns };
        case 'sleepwalk': {
          // 目标正在冬眠 → 这一张什么也不做（卡照样消耗）
          const hib = w.get(victim, Hibernation);
          if (hib && hib.active()) return null;
          return { kind: 'Event', row: 'Sleepwalk', victim, place: null, turns: e.turns };
        }
        case 'levy': {
          // 基数从世界里**现读**（现金、名下地价或持仓市值），再乘百分比；税额不随物价二次缩放
          const ledger = w.res(Ledger);
          const basis =
            e.basis === 'cash'
              ? ledger.balance(victim)
              : e.basis === 'land_value'
                ? ledger.landValueOf(victim)
                : ledger
                    .holdingsOf(victim)
                    .reduce((sum, [id, shares]) => sum + shares * ledger.stockPrice(id), 0);
          const amount = Math.floor((basis * e.percent) / 100);
          return { kind: 'Bill', charge: new Charge({ kind: 'Levy' }, victim, null, amount) };
        }
        case 'reverse':
        case 'stay':
        case 'move_cap':
        case 'buy_land':
        case 'land_status':
        case 'damage':
        case 'auction':
        case 'release':
        case 'suspend':
        case 'bank_reject':
        case 'summon_god':
        case 'banish_god':
        case 'share_cash':
        case 'exchange_land':
        case 'exchange_building':
        case 'rebuild':
        case 'angel':
        case 'demon':
        case 'monster':
        case 'demolish':
        case 'steal':
        case 'hibernate':
        case 'stock_limit':
        case 'ally':
        case 'extend_detention':
        case 'own_demolish':
        case 'own_expropriate':
        case 'add_loan':
        case 'steal_deposit':
        case 'take_card':
        case 'stock_forfeit':
        case 'sell_stocks':
        case 'lose_mount':
        case 'liquidate':
        case 'savings_dividend':
        case 'alien_attack':
        case 'stock_shock':
        case 'stock_halt':
        case 'stock_resume':
        case 'company_jail':
        case 'company_earnings':
        case 'company_boost':
          return null;
        default: {
          const never: never = e;
          throw new Error(`unknown card effect ${String(never)}`);
        }
      }
    }
    case 'Spell': {
      // 只有四条构造「事」过门；其余八道根本不进这条路 —— 「十二条里两条挡得住」由类型说
      switch (step.spell) {
        case 'Jail':
        case 'Hospital':
        case 'Stay':
        case 'TurnBack':
          return { kind: 'Ritual', spell: step.spell, victim };
        case 'GainCard':
        case 'BuildHere':
        case 'BankCash':
        case 'DrawFate':
        case 'SellCards':
        case 'SellItems':
        case 'Demolish':
        case 'AuctionHere':
          return null;
        default: {
          const never: never = step.spell;
          throw new Error(`unknown magic spell ${String(never)}`);
        }
      }
    }
    case 'FateDraw':
      return null;
    case 'Bill':
      return { kind: 'Bill', charge: step.charge };
    case 'Trip':
      return { kind: 'Event', row: step.row, victim, place: step.place, turns: step.turns }; // place 非空
    default: {
      const never: never = step;
      throw new Error(`unknown step ${String(never)}`);
    }
  }
}

/** 卡面的三种状态与规则层那张表的唯一翻译点。 */
const LAND_STATUS_OF: Record<'price_hike' | 'price_drop' | 'sealed', LandStatus> = {
  price_hike: 'PriceHike',
  price_drop: 'PriceDrop',
  sealed: 'Sealed',
};

/**
 * 地块类动词的唯一执行者：卡面与新闻共用（新闻还要收一份「拆了几块／收回几块」）。
 * 走到这里的只可能是 `Ground` 那一族；其余动词在 `applyOne` 里各自落地。
 */
export function applyGroundEffect(
  w: World,
  effect: CardEffect,
  center: number,
  gavel: Gavel,
): { hit: number; seized: number } {
  const ledger = w.res(Ledger);
  switch (effect.action) {
    case 'land_status': {
      const lands = areaOfLands(w.res(ActiveBoard).def, center, effect.area);
      for (const land of lands) setLandStatus(w, land, LAND_STATUS_OF[effect.status], effect.days);
      return { hit: 0, seized: 0 };
    }
    case 'damage': {
      const lands = areaOfLands(w.res(ActiveBoard).def, center, effect.area);
      return ledger.damageLands(lands, effect.depth);
    }
    case 'auction': {
      const auction = w.res(Auction);
      if (gavel.kind === 'Public') {
        // 公有地挂牌：只拍范围内无主的那几块，一块拍完才轮到下一块
        const lands = ledger.publicLands(center, effect.area);
        if (lands.length === 0) return { hit: 0, seized: 0 };
        for (const land of lands.slice(1)) auction.standby.push({ land, gavel });
        auction.requested = { land: lands[0]!, gavel };
        return { hit: 0, seized: 0 };
      }
      auction.requested = { land: center, gavel };
      return { hit: 0, seized: 0 };
    }
    case 'alien_attack': {
      const def = w.res(ActiveBoard).def;
      const lands = areaOfLands(def, center, effect.area);
      const tally = ledger.damageLands(lands, { kind: 'Clear', seize: true });
      const tiles = new Set<number>();
      for (const land of lands) for (const tile of def.tilesBoundToLand(land)) tiles.add(tile);
      for (const [player] of ledger.solvent()) {
        if (w.has(player, Detention)) continue;
        const pos = w.get(player, TokenPosition);
        if (!pos || !tiles.has(pos.tile)) continue;
        takeVehicle(w, player);
        detain(w, player, 'Hospital', 3);
      }
      return tally;
    }
    default:
      throw new Error(`不是地块类动词：${JSON.stringify(effect)}`);
  }
}

/** 出牌人：卡面效果的主动方是开槌人（命运/新闻没有开槌人，才退回承受者）。 */
function actorOf(job: Job): Entity {
  return job.gavel.kind === 'Card' ? job.gavel.founder : job.victim;
}

// ===== 敌意值 =====

/**
 * 敌意值不是钱，它只回答一个问题：「电脑最想坑谁」。
 *
 * 原版把记账点摊在好几处，但**顺序**只有一条：**事情落到头上 → 记敌意 → 然后才问免罪卡
 * 与嫁祸卡**（04 §3.21：「免罪卡在敌意记账之后、嫁祸之前判定」）。所以本节一律先记后问：
 * 被免罪卡挡掉的那一次，敌意照样已经记上了。
 */

/** 物价指数：敌意值那一族全部乘它。 */
function pi(w: World): number {
  return w.res(GameSession).priceIndex;
}

/**
 * 付过路费那一笔（02 §12.4）：付款人记恨收钱的那位，账额 ÷ 100。
 *
 * 同盟时总额里含同盟伙伴同路段那一份，**地主与伙伴各记自己那一份**
 * （原版：「收过路费时记 amount/100（同盟时地主与伙伴分别记）」）。
 *
 * 记在**原付款人**头上：原版是「神明修正之后、免费卡与嫁祸卡之前」记的，
 * 免单与嫁祸都不改这笔账记在谁头上。
 */
function noteRentHostility(w: World, charge: Charge): void {
  const ledger = w.res(Ledger);
  const payer = charge.payer;
  if (payer === null) return;
  const kind = charge.kind;
  if (kind.kind !== 'Rent') return;
  const amount = stagedAmount(w, charge);
  if (amount <= 0) return;
  const view = ledger.view(kind.land);
  if (!view || view.owner === null) return;
  const owner = ledger.holder(view.owner);
  if (owner === undefined) return;
  updateHostility(w, payer, owner, Math.trunc(amount / 100));
  const allySeat = view.ownerAlly;
  if (allySeat === null || allySeat === undefined) return;
  const ally = ledger.holder(allySeat);
  if (ally === undefined) return;
  const split = tollSplit(w.res(ActiveBoard).def, view, ledger.views(), w.res(GameRules), {
    payer: ledger.idOf(payer),
    ownerAlly: allySeat,
  });
  if (split.total <= 0 || split.allyShare <= 0) return;
  // 神明修正改的是总额，比例不变
  const allyAmount = Math.trunc(amount * (split.allyShare / split.total));
  updateHostility(w, payer, ally, Math.trunc(allyAmount / 100));
}

/** 查税卡（04 §3.26）：被查的人记恨出牌人，税额 ÷ 100。 */
function noteLevyHostility(w: World, job: Job, charge: Charge): void {
  if (job.card !== 'item_tax') return;
  const victim = charge.payer;
  if (victim === null) return;
  const tax = charge.base;
  if (tax <= 0) return;
  updateHostility(w, victim, actorOf(job), Math.trunc(tax / 100));
}

/**
 * 「事」落到头上时记的那一笔（04 §3.16 / §3.17 与 06 §6.2）：
 * - 女巫的坐牢／住院：目标对**造访者** +90×PI（同盟当场解除 —— 正敌意本来就解盟）；
 * - 梦游卡与陷害卡：**原目标**对出牌人 +150×PI。
 *
 * 记在**原目标**头上：原版是「敌意记账之后、嫁祸之前」（04 §3.21）。
 */
function noteAffairHostility(w: World, job: Job, aff: Affair): void {
  if (aff.kind === 'Ritual') {
    if (aff.spell !== 'Jail' && aff.spell !== 'Hospital') return;
    updateHostility(w, aff.victim, actorOf(job), 90 * pi(w));
    return;
  }
  if (aff.kind !== 'Event') return;
  if (job.card !== 'item_sleepwalk' && job.card !== 'item_frame') return;
  updateHostility(w, aff.victim, actorOf(job), 150 * pi(w));
}

/**
 * 一块地的「地主是谁、地价多少、几级」—— 敌意值按**过户之前**的样子算，
 * 所以抄下来的那一份要与过户同时发生。
 */
function landOwnerFact(
  w: World,
  land: number,
): { owner: Entity; price: number; level: number } | undefined {
  const ledger = w.res(Ledger);
  const view = ledger.view(land);
  if (!view || view.owner === null) return undefined;
  const owner = ledger.holder(view.owner);
  if (owner === undefined) return undefined;
  return { owner, price: w.res(ActiveBoard).def.land(land)?.price ?? 0, level: view.level };
}

/** 购地卡 / 拍卖卡（04 §3.3 / §3.8）：原地主记恨出牌人，`地价 × PI × (等级+2)/5`。 */
function noteLandOwnerHostility(w: World, land: number, actor: Entity): void {
  const fact = landOwnerFact(w, land);
  if (!fact) return;
  updateHostility(w, fact.owner, actor, landHostility(fact.price, pi(w), fact.level));
}

/** 按抄下来的那一份记（过户已经办完、读不到旧地主时用）。 */
function noteLandFactHostility(
  w: World,
  fact: { owner: Entity; price: number; level: number } | undefined,
  actor: Entity,
): void {
  if (!fact) return;
  updateHostility(w, fact.owner, actor, landHostility(fact.price, pi(w), fact.level));
}

/**
 * 恶魔卡（04 §3.10）：小地块同路段每一块、设施只目标那一块，
 * 各按 `等级 × 30 × PI` 记给原地主（地主保留，房子夷平）。
 */
function noteDemonHostility(w: World, land: number, actor: Entity): void {
  const ledger = w.res(Ledger);
  const def = w.res(ActiveBoard).def;
  const defLand = def.land(land);
  if (!defLand) return;
  const targets =
    defLand.landType === 'commercial'
      ? [land]
      : areaOfLands(def, land, 'street').filter((id) => def.land(id)?.landType !== 'commercial');
  for (const id of targets) {
    const view = ledger.view(id);
    if (!view || view.owner === null) continue;
    const owner = ledger.holder(view.owner);
    if (owner === undefined) continue;
    updateHostility(w, owner, actor, buildingHostility(view.level, pi(w)));
  }
}

/** 梦游/新闻/命运里被收回交通工具（机车/汽车 → 步行，车辆还回供应池）。 */
function takeVehicle(w: World, player: Entity): void {
  const mount = w.get(player, Mount);
  if (!mount || mount.value === 'Foot') return;
  const old = mount.value;
  mount.value = 'Foot';
  if (old === 'Bike') returnToolToPool(w, 'Motorbike');
  else if (old === 'Car') returnToolToPool(w, 'Car');
  w.send(Msg.MountChanged, { player, mount: 'Foot' });
}

/** 给某人安上梦游：承受者就是使用者时少算一天（原版 4 / 5 的口径）。 */
function applySleepwalk(w: World, bearer: Entity, baseTurns: number, caster?: Entity): void {
  const turns = caster !== undefined && bearer === caster ? Math.max(1, baseTurns - 1) : baseTurns;
  const days = doomDays(heldGod(w, bearer), turns);
  w.set(bearer, new Sleepwalk(days));
  takeVehicle(w, bearer);
}

/** 被陷害/梦游的原目标若手里有复仇卡且没被免罪/嫁祸挡掉，自动反打。 */
function tryRevenge(w: World, job: Job, attacked: Entity, row: PassiveEvent): boolean {
  if (job.shifted) return false;
  if (job.gavel.kind !== 'Card') return false;
  const founder = job.gavel.founder;
  if (founder === attacked) return false;
  if (attacked !== job.victim) return false;
  const id = holdsPassive(w, attacked, 'revenge');
  if (id === undefined) return false;
  const brief = spendPassive(w, attacked, id);
  if (!brief) return false;
  w.send(Msg.PassiveUsed, { player: attacked, card: brief, event: row, movedTo: null, saved: 0 });
  return true;
}

/** 不用问人的那几步（地块、处境、置产）在这里直接落到世界上。 */
function applyOne(w: World, effect: CardEffect, job: Job): void {
  const ledger = w.res(Ledger);
  switch (effect.action) {
    case 'add_cash':
    case 'deduct_cash':
    case 'detain':
      // 这三条在 `affairOf` 里已经截成账/事，走不到这里
      return;
    // 掉头／停留／乌龟与拘留同属「落到头上的事」，所以同样先问神：
    // 大福神与天使在场时整件不生效，也不消耗任何东西
    case 'reverse': {
      if (resistingGod(w, job.victim) !== undefined) return;
      const heading = w.get(job.victim, Heading);
      if (heading) heading.value = heading.value === 'Forward' ? 'Backward' : 'Forward';
      return;
    }
    case 'stay': {
      if (resistingGod(w, job.victim) !== undefined) return;
      // 取较大而不是覆盖：给已经停留的人再落一个短的，覆盖等于替他减刑
      const days = doomDays(heldGod(w, job.victim), effect.turns);
      const held = w.get(job.victim, StaySentence);
      if (held) held.turnsLeft = Math.max(held.turnsLeft, days);
      else w.set(job.victim, new StaySentence(days));
      return;
    }
    case 'move_cap': {
      if (resistingGod(w, job.victim) !== undefined) return;
      const days = doomDays(heldGod(w, job.victim), effect.turns);
      const held = w.get(job.victim, MoveCap);
      if (held) held.turnsLeft = Math.max(held.turnsLeft, days);
      else w.set(job.victim, new MoveCap(days));
      return;
    }
    case 'buy_land': {
      const actor = actorOf(job);
      const land = job.aim?.kind === 'Land' ? job.aim.land : footLandOf(w, actor);
      if (land === undefined) return;
      // 过户之前把「谁的地、地价、几级」抄下来（04 §3.3 的敌意按过户前的样子算）
      const fact = landOwnerFact(w, land);
      const price = ledger.buyFrom(actor, land);
      if (price === undefined) return;
      noteLandFactHostility(w, fact, actor);
      job.effected = true;
      w.send(Msg.LandBought, { player: actor, land, price });
      return;
    }
    case 'land_status': {
      if (job.aim?.kind !== 'Land') return;
      applyGroundEffect(w, effect, job.aim.land, job.gavel);
      return;
    }
    case 'damage':
    case 'alien_attack': {
      if (job.aim?.kind !== 'Land') return;
      applyGroundEffect(w, effect, job.aim.land, job.gavel);
      return;
    }
    case 'levy':
      // 在 `affairOf` 里已经截成账，走不到这里
      return;
    case 'share_cash': {
      const founder = job.gavel.kind === 'Card' ? job.gavel.founder : undefined;
      if (founder === undefined) return;
      if (effect.scope === 'pair') {
        const target = job.victim;
        if (target === founder) return;
        // 均贫（04 §3.2）：对方现金高于平均的那一半记成敌意
        const avg = Math.trunc((ledger.balance(founder) + ledger.balance(target)) / 2);
        const extra = ledger.balance(target) - avg;
        if (extra > 0) updateHostility(w, target, founder, Math.trunc(extra / 100));
        ledger.shareCashPair(founder, target);
        job.landedOn = target;
      } else {
        // 均富（04 §3.1）：全场平摊，现金高于平均的那些人记恨出牌人
        const alive = ledger.solvent().map(([p]) => p);
        const total = alive.reduce((sum, p) => sum + ledger.balance(p), 0);
        const avg = alive.length === 0 ? 0 : Math.trunc(total / alive.length);
        for (const p of alive) {
          const extra = ledger.balance(p) - avg;
          if (extra > 0) updateHostility(w, p, founder, Math.trunc(extra / 100));
        }
        ledger.shareCashAll(alive);
        job.landedOn = founder;
      }
      job.effected = true;
      return;
    }
    case 'release': {
      const held = w.get(job.victim, Detention);
      if (!held || held.place !== effect.place) return;
      const pos = w.get(job.victim, TokenPosition);
      w.remove(job.victim, Detention);
      // 与期满同一个出口：死胡同格上的棋子回哪一格只有一份答案
      w.send(Msg.DetentionLifted, {
        player: job.victim,
        place: held.place,
        junction: pos?.tile ?? 0,
      });
      return;
    }
    case 'extend_detention': {
      const held = w.get(job.victim, Detention);
      if (!held || held.place !== effect.place || held.term.kind !== 'Turns') return;
      w.set(job.victim, new Detention(held.place, { kind: 'Turns', n: held.term.n + effect.turns }));
      job.effected = true;
      return;
    }
    case 'own_demolish': {
      for (const land of ledger.ownedLands(job.victim)) {
        const view = ledger.view(land);
        if (!view || view.level <= 0) continue;
        const def = w.res(ActiveBoard).def.land(land);
        if (!ledger.monster(land)) continue;
        const comp = view.level * (def?.upgradeCost ?? 0);
        if (comp > 0) ledger.credit(job.victim, comp);
        job.effected = true;
        return;
      }
      return;
    }
    case 'own_expropriate': {
      for (const land of ledger.ownedLands(job.victim)) {
        const view = ledger.view(land);
        if (!view || view.level !== 0) continue;
        const e = ledger.landEntity(land);
        if (e === undefined) continue;
        const owner = w.get(e, Owner);
        const mortgage = w.get(e, Mortgaged);
        if (owner) owner.id = null;
        if (mortgage) mortgage.proceeds = 0;
        const comp = w.res(ActiveBoard).def.land(land)?.price ?? 0;
        if (comp > 0) ledger.credit(job.victim, comp);
        job.effected = true;
        return;
      }
      return;
    }
    case 'add_loan': {
      const bank = w.get(job.victim, BankBalance);
      if (!bank) return;
      bank.loan += scale(effect.amount, w.res(GameSession).priceIndex);
      job.effected = true;
      return;
    }
    case 'steal_deposit': {
      const actor = job.victim;
      const actorBank = w.get(actor, BankBalance);
      if (!actorBank) return;
      let moved = 0;
      for (const [player] of ledger.solvent()) {
        if (player === actor) continue;
        const bank = w.get(player, BankBalance);
        if (!bank || bank.deposit <= 0) continue;
        const take = Math.floor((bank.deposit * effect.percent) / 100);
        if (take <= 0) continue;
        bank.deposit -= take;
        actorBank.deposit += take;
        moved += take;
      }
      if (moved > 0) job.effected = true;
      return;
    }
    case 'take_card': {
      const actor = job.victim;
      for (const [player] of ledger.solvent()) {
        if (player === actor) continue;
        const hand = w.get(player, Hand);
        if (!hand || hand.cards.length === 0) continue;
        const stolen = hand.cards.shift()!;
        gainCard(w, actor, stolen);
        job.effected = true;
      }
      return;
    }
    case 'stock_forfeit': {
      for (const [id, shares] of ledger.holdingsOf(job.victim)) {
        const lose = Math.floor((shares * effect.percent) / 100);
        if (lose <= 0) continue;
        ledger.setHoldings(job.victim, id, shares - lose);
        const state = stockStateOf(w, id);
        if (state) state.floatPool += lose;
        const gained = lose * ledger.stockPrice(id);
        if (gained > 0) {
          const jackpot = w.res(Jackpot);
          jackpot.pot += gained;
          w.send(Msg.JackpotChanged, { delta: gained, balance: jackpot.pot, why: 'Forfeit' });
        }
        job.effected = true;
      }
      return;
    }
    case 'sell_stocks': {
      for (const [id, shares] of ledger.holdingsOf(job.victim)) {
        if (shares <= 0) continue;
        const state = stockStateOf(w, id);
        if (state) state.floatPool += shares;
        ledger.setHoldings(job.victim, id, 0);
        ledger.credit(job.victim, shares * ledger.stockPrice(id));
        job.effected = true;
      }
      return;
    }
    case 'lose_mount': {
      const mount = w.get(job.victim, Mount);
      if (!mount || mount.value === 'Foot') return;
      takeVehicle(w, job.victim);
      job.effected = true;
      return;
    }
    case 'liquidate': {
      const actor = job.victim;
      let earned = 0;
      let any = false;
      const hand = w.get(actor, Hand);
      if (hand && hand.cards.length > 0) {
        const set = w.res(ItemCards).set;
        for (const id of hand.cards) earned += set.find(id)?.costPoints ?? 0;
        hand.cards.length = 0;
        any = true;
      }
      const inv = w.get(actor, Inventory);
      if (inv) {
        const rows = inv.clearAll();
        for (const [kind, count] of rows) {
          earned += ITEM_PRICE[kind] * count;
          returnToolToPool(w, kind, count);
        }
        if (rows.length > 0) any = true;
      }
      if (earned > 0) ledger.awardPoints(actor, earned);
      if (any) job.effected = true;
      return;
    }
    case 'savings_dividend': {
      const bank = w.get(job.victim, BankBalance);
      if (!bank || bank.loan !== 0 || bank.deposit <= 0) return;
      const gain = Math.floor((bank.deposit * effect.percent) / 100);
      if (gain <= 0) return;
      bank.deposit += gain;
      job.effected = true;
      return;
    }
    case 'suspend': {
      if (effect.what === 'Bank') w.res(Ledger).haltLending(job.victim, effect.days);
      else w.res(GameSession).suspensions.suspendStock(effect.days);
      return;
    }
    case 'bank_reject': {
      // 命运「支票跳票」：原版先过神明判定，可能免除
      if (resistingGod(w, job.victim) !== undefined) return;
      w.res(Ledger).rejectBank(job.victim, effect.days);
      return;
    }
    case 'summon_god': {
      // 请哪位不由玩家挑：判据与灰按钮那句读同一句 `nearestGod`，所以这里再算一次不会分叉
      const found = nearestGod(w, job.victim);
      if (!found) return;
      // 走的是与「踩到」同一个出口：请来的人照做他上身那一刻的事（给钱／送卡）
      attach(w, job.victim, found.god, found.tile);
      // 他已经从路上「不在了」：留在原地会变成一个站着没人能再踩到的神，
      // 那一格的槽位也得腾出来（ADR-002 一格一件）
      w.cmd.despawn(found.entity);
      return;
    }
    case 'banish_god': {
      const held = heldGod(w, job.victim);
      if (held === undefined || !banishable(held)) return;
      // 炸弹的账先读：detach 之后这段迭代就不该再借着世界去认「他还带着什么」
      const bomb = carriedBomb(w, job.victim);
      detach(w, job.victim, 'Banished');
      // PLAN §三 神明行那句「送神符连带送走身上定时炸弹」：同一张符办两件事
      if (bomb !== undefined) w.cmd.despawn(bomb);
      return;
    }
    case 'auction': {
      const actor = actorOf(job);
      const land = job.aim?.kind === 'Land' ? job.aim.land : footLandOf(w, actor);
      if (land === undefined) return;
      // 拍卖卡（04 §3.8）：开拍之前就记，流拍也记
      noteLandOwnerHostility(w, land, actor);
      // 只许愿，不建场：起拍价、名单与次序都由拍卖台在它自己的那一帧算（同一处实现）。
      applyGroundEffect(w, effect, land, job.gavel);
      return;
    }
    case 'exchange_land':
    case 'exchange_building': {
      if (job.aim?.kind !== 'Land') return;
      const actor = actorOf(job);
      const foot = footLandOf(w, actor);
      if (foot === undefined || foot === job.aim.land) return;
      const done =
        effect.action === 'exchange_land'
          ? ledger.exchangeOwners(foot, job.aim.land)
          : ledger.exchangeBuildings(foot, job.aim.land);
      if (done) job.effected = true;
      return;
    }
    case 'rebuild': {
      const actor = actorOf(job);
      const foot = job.aim?.kind === 'Land' ? job.aim.land : footLandOf(w, actor);
      if (foot === undefined) return;
      const building = job.aim?.kind === 'Land' ? job.aim.building : undefined;
      if (ledger.rebuild(foot, building)) job.effected = true;
      return;
    }
    case 'angel': {
      if (job.aim?.kind !== 'Land') return;
      if (ledger.angel(job.aim.land, job.aim.building)) job.effected = true;
      return;
    }
    case 'demon': {
      if (job.aim?.kind !== 'Land') return;
      noteDemonHostility(w, job.aim.land, actorOf(job));
      if (ledger.demon(job.aim.land)) job.effected = true;
      return;
    }
    case 'monster': {
      if (job.aim?.kind !== 'Land') return;
      // 怪兽卡（04 §3.11）：原地主记恨出牌人 `等级 × 30 × PI`
      const fact = landOwnerFact(w, job.aim.land);
      if (fact) updateHostility(w, fact.owner, actorOf(job), buildingHostility(fact.level, pi(w)));
      if (ledger.monster(job.aim.land)) job.effected = true;
      return;
    }
    case 'demolish': {
      if (job.aim === null) return;
      if (job.aim.kind === 'Land') {
        // 拆除卡（04 §3.12）：原地主记恨出牌人，固定 30×PI（与等级无关）
        const fact = landOwnerFact(w, job.aim.land);
        if (fact) updateHostility(w, fact.owner, actorOf(job), 30 * pi(w));
        if (ledger.demolish(job.aim.land)) job.effected = true;
        return;
      }
      if (job.aim.kind === 'Tile') {
        const found = occupancyOnTile(w, job.aim.tile);
        if (!found) return;
        const kind = found[1].kind;
        if (kind !== 'Roadblock' && kind !== 'Mine' && kind !== 'TimeBomb') return;
        w.cmd.despawn(found[0]);
        returnToolToPool(w, kind);
        job.effected = true;
        return;
      }
      if (job.aim.kind === 'Bomb') {
        const bomb = carriedBomb(w, job.aim.player);
        if (bomb === undefined) return;
        w.cmd.despawn(bomb);
        returnToolToPool(w, 'TimeBomb');
        job.effected = true;
        return;
      }
      return;
    }
    case 'steal': {
      if (job.aim?.kind !== 'Player' || !job.aim.steal) return;
      const actor = actorOf(job);
      const target = job.aim.player;
      const pick = job.aim.steal;
      // 抢夺卡（04 §3.13）：被抢的人记恨出牌人，金额是**被抢走那件东西的价**
      // （D3 #3：抢到道具用道具价，不照原版错用卡价表）
      const price =
        'card' in pick
          ? (w.res(ItemCards).set.find(pick.card)?.costPoints ?? 0)
          : (ITEM_PRICE[pick.item] ?? 0);
      if ('card' in pick) {
        const targetHand = w.get(target, Hand);
        if (!targetHand || !targetHand.spend(pick.card)) return;
        gainCard(w, actor, pick.card);
      } else {
        const targetInv = w.get(target, Inventory);
        const actorInv = w.get(actor, Inventory);
        if (!targetInv || !actorInv || !targetInv.spend(pick.item, 1)) return;
        actorInv.gain(pick.item, 1);
      }
      job.landedOn = target;
      job.effected = true;
      updateHostility(w, target, actor, price);
      return;
    }
    case 'hibernate': {
      const actor = actorOf(job);
      for (const [player] of ledger.solvent()) {
        if (player === actor) continue;
        if (w.has(player, Detention)) continue;
        // 冬眠卡（04 §3.15）：每一位记恨出牌人 150×PI
        updateHostility(w, player, actor, 150 * pi(w));
        w.remove(player, Sleepwalk);
        w.set(player, new Hibernation(effect.turns));
        job.effected = true;
      }
      return;
    }
    case 'sleepwalk':
      // 梦游在 `affairOf` 里已经截成「事」过门，走不到这里
      return;
    case 'stock_limit': {
      if (job.aim?.kind !== 'Stock') return;
      const stock = job.aim.stock;
      const side = effect.direction === 'up' ? 'Up' : 'Down';
      // 黑卡（04 §3.25）：持股的人记恨出牌人 `持股数 × 跌幅 ÷ 200`
      const before = priceOf(w, stock) ?? 0;
      const applied = forceStockLimit(w, stock, side, effect.days);
      if (applied && side === 'Down') {
        const drop = before - (priceOf(w, stock) ?? before);
        if (drop > 0) {
          const actor = actorOf(job);
          for (const [player] of ledger.solvent()) {
            const held = ledger.holdingsOf(player).find(([id]) => id === stock);
            if (!held || held[1] <= 0) continue;
            updateHostility(w, player, actor, Math.trunc((held[1] * drop) / 200));
          }
        }
      }
      if (applied) job.effected = true;
      return;
    }
    case 'ally': {
      const actor = actorOf(job);
      const target = job.aim?.kind === 'Player' ? job.aim.player : job.victim;
      if (target === actor) return;
      setAlly(w, actor, target, effect.turns);
      job.landedOn = target;
      job.effected = true;
      return;
    }
    case 'stock_shock':
    case 'stock_halt':
    case 'stock_resume':
    case 'company_jail':
    case 'company_earnings':
    case 'company_boost':
      // 新闻机构档的全局行情效果在 `news.ts` 的 Institution 分支直接落地
      return;
    default: {
      const never: never = effect;
      throw new Error(`unknown card effect ${String(never)}`);
    }
  }
}

/** 门此刻该不该问、问哪一句。会把 `job.ask` 推到下一格；`false` = 可以落了。 */
function nextQuestion(w: World, job: Job): boolean {
  const aff = job.front;
  if (!aff) return false;
  const bearer = affairBearer(aff);
  if (bearer === undefined) return false;
  if (aff.kind === 'Bill') {
    // 已经被规则勾成 0 的账没有可免的东西，也不值得为它烧一张嫁祸
    const quoted = stagedAmount(w, aff.charge);
    if (quoted <= 0 || quoted <= bigMoneyLine(w)) return false;
  }
  for (;;) {
    if (job.ask === 'Offset') {
      const card = offsetCardOf(affairRow(aff));
      if (card !== null && holdsPassive(w, bearer, card) !== undefined) return true;
      job.ask = 'Shift';
    } else {
      return (
        shiftable(affairRow(aff)) &&
        !job.shifted &&
        holdsPassive(w, bearer, 'shift') !== undefined &&
        shiftCandidates(w, bearer).length > 0
      );
    }
  }
}

/** 把窗口挂到该答的那一位身上，并记下答完回哪一格。 */
function offer(w: World, job: Job): void {
  const aff = job.front;
  if (!aff) return;
  const bearer = affairBearer(aff);
  if (bearer === undefined) return;
  w.res(PendingDecision).offer(bearer, { kind: 'Passive' });
  const gate = w.res(PassiveGate);
  if (gate.resume === null) gate.resume = phase(w) === 'WaitRoll' ? 'WaitRoll' : 'TurnEnd';
  if (phase(w) !== 'WaitDecision') setPhase(w, 'WaitDecision');
}

/** 落地那一条：事与账在这一句里各有一条出口，「落」只有这一处。 */
function landNow(w: World, job: Job): void {
  const aff = job.front;
  if (!aff) return;
  job.front = null;
  job.ask = 'Offset';
  if (aff.kind === 'Ritual') {
    // 女巫的「事」：坐牢/住院写自己的 3 天（不读 doomDays），停留叠加一回合，转向翻方向。
    // 神明那一半不接 —— 大福神豁免的是厄运，女巫的法术不是厄运。
    let applied = true;
    switch (aff.spell) {
      case 'Jail':
      case 'Hospital':
        detain(w, aff.victim, aff.spell === 'Jail' ? 'Jail' : 'Hospital', MAGIC_DAYS);
        break;
      case 'Stay': {
        // 原版 06 §6.2 的 3 号：停留 = (原值+1) & 0x7f —— **叠加**，不是覆盖
        const held = w.get(aff.victim, StaySentence);
        if (held) held.turnsLeft = Math.min(0x7f, held.turnsLeft + 1);
        else w.set(aff.victim, new StaySentence(1));
        break;
      }
      case 'TurnBack': {
        // 7 号的前置条件是「空闲」：不空闲就静默跳过（这一位不进 `MagicCast.targets`）
        if (!isIdle(w, aff.victim)) {
          applied = false;
          break;
        }
        const heading = w.get(aff.victim, Heading);
        if (!heading) {
          applied = false;
          break;
        }
        heading.value = heading.value === 'Forward' ? 'Backward' : 'Forward';
        break;
      }
      case 'GainCard':
      case 'BuildHere':
      case 'BankCash':
      case 'DrawFate':
      case 'SellCards':
      case 'SellItems':
      case 'Demolish':
      case 'AuctionHere':
        throw new Error(`不是「事」的法术落进了门：${aff.spell}`);
      default: {
        const never: never = aff.spell;
        throw new Error(`不是「事」的法术落进了门：${String(never)}`);
      }
    }
    job.effected = applied;
    job.landedOn = aff.victim;
    return;
  }
  if (aff.kind === 'Event') {
    // 梦游：不进门后的拘留，改安梦游状态；原目标持复仇卡且未被嫁祸挡掉时反打使用者
    if (aff.row === 'Sleepwalk') {
      applySleepwalk(w, aff.victim, aff.turns, job.gavel.kind === 'Card' ? job.gavel.founder : undefined);
      if (job.gavel.kind === 'Card' && tryRevenge(w, job, aff.victim, 'Sleepwalk')) {
        applySleepwalk(w, job.gavel.founder, 5);
      }
      job.effected = true;
      job.landedOn = aff.victim;
      return;
    }
    if (aff.place === null) {
      job.landedOn = aff.victim;
      return;
    }
    // 厄运天数过那位神那一格：拘留／停留／乌龟三处共用同一句乘法
    detain(w, aff.victim, aff.place, doomDays(heldGod(w, aff.victim), aff.turns));
    if (aff.row === 'JailTrip' && aff.place === 'Jail') {
      if (job.gavel.kind === 'Card' && tryRevenge(w, job, aff.victim, 'JailTrip')) {
        detain(w, job.gavel.founder, 'Jail', 5);
      }
    }
    job.landedOn = aff.victim;
    return;
  }
  const done = w.res(Ledger).settle(aff.charge);
  if (!done) {
    // 付不起：破产已宣告，人都离场了，剩下的条目不必再办
    job.todo = [];
    return;
  }
  // 「交过费」是这块地的历史：只在真的收过租（amount > 0）时累加，被白嫖的不留案底
  if (done.kind.kind === 'Rent' && done.amount > 0) {
    const e = w.res(Ledger).landEntity(done.kind.land);
    const ledger = e === undefined ? undefined : w.get(e, RentLedger);
    if (ledger) ledger.times += 1;
  }
  job.paid = done;
  job.landedOn = done.payer ?? done.payee ?? null;
}

type Out = 'Waiting' | 'Running' | 'Finished';

/** 办一步。 */
function one(w: World, job: Job): Out {
  if (job.front) {
    landNow(w, job);
    return 'Running';
  }
  const step = job.todo.shift();
  if (!step) return 'Finished';
  const aff = affairOf(w, step, job.victim);
  if (aff) {
    // **先问神再问卡**：被神豁免的厄运不消耗任何东西，也不看这一行可不可免。
    // 反过来写，大福神在场时每一件事都会白白花掉玩家一张免罪卡。
    if (aff.kind === 'Event' && resistingGod(w, aff.victim) !== undefined) return 'Running';
    // 敌意值**先记后问**（04 §3.21）：免罪卡与嫁祸卡都不改这笔账记在谁头上
    if (aff.kind === 'Bill') {
      if (aff.charge.kind.kind === 'Rent') noteRentHostility(w, aff.charge);
      else if (aff.charge.kind.kind === 'Levy') noteLevyHostility(w, job, aff.charge);
    } else {
      noteAffairHostility(w, job, aff);
    }
    job.front = aff;
    job.ask = 'Offset';
    return nextQuestion(w, job) ? 'Waiting' : 'Running';
  }
  if (step.kind === 'Effect') {
    applyOne(w, step.effect, job);
    return 'Running';
  }
  if (step.kind === 'Spell') {
    if (castStep(w, step.spell, job.victim)) job.effected = true;
    return 'Running';
  }
  if (step.kind === 'FateDraw') {
    // 女巫的「抽命运 3 张」：每一张都照常过门（所以神明的修正吃得到）。
    // 抽到就算这道法术**办成了事**，即使那张牌后来被挡掉 —— 名单数的是「法术落到谁头上」。
    const decks = w.tryRes(Decks);
    if (!decks) return 'Running';
    const index = decks.fate.draw(w.res(Rng));
    if (index === undefined) return 'Running';
    const def = w.res(CardSet).card(index);
    if (!def) return 'Running';
    job.effected = true;
    w.send(Msg.CardDrawn, { player: job.victim, card: briefOf(def) });
    const injected: Step[] = def.effects.map((effect) => ({ kind: 'Effect', effect }));
    job.todo.unshift(...injected);
    return 'Running';
  }
  // 账与送人只会从 `affairOf` 那一格进来；走到这里是两张表分叉了
  throw new Error(`uncounted ${step.kind}`);
}

/** 一直办到「需要问人」或者队列空。 */
function pump(w: World): void {
  const gate = w.res(PassiveGate);
  while (gate.queue.length > 0) {
    const job = gate.queue.shift()!;
    const out = one(w, job);
    if (out === 'Waiting') {
      job.parked = true;
      offer(w, job);
      gate.queue.unshift(job);
      return;
    }
    if (out === 'Running') {
      gate.queue.unshift(job);
      continue;
    }
    finish(w, job);
    if (gate.asking() !== undefined) return;
  }
  handBack(w);
}

/** 信封跑完了：把凭据交给原路（五格穷尽）。 */
function finish(w: World, job: Job): void {
  const landed = landedOf(job);
  const paid = job.paid;
  switch (job.tail.kind) {
    case 'Drawn': {
      w.send(Msg.CardDrawn, { player: job.tail.player, card: job.tail.card });
      w.res(PendingDecision).offer(job.tail.player, { kind: 'Card', card: job.tail.card });
      return;
    }
    case 'Played':
      w.send(Msg.CardPlayed, { player: job.tail.player, victim: landed, card: job.tail.card });
      return;
    case 'Rent': {
      // 付不起 → 破产已宣告，既不发收据也不弹窗口（与 ③ 之前那句 `if let Ok(done)` 同口径）
      if (!paid) return;
      if (job.tail.reroutedFrom !== undefined && job.tail.spy !== undefined) {
        w.send(Msg.RentRerouted, {
          spy: job.tail.spy,
          employer: job.tail.payee,
          land: job.tail.land,
          amount: paid.amount,
        });
      }
      w.send(Msg.RentDue, {
        payer: paid.payer ?? job.victim,
        owner: job.tail.payee,
        land: job.tail.land,
        amount: paid.amount,
      });
      w.res(PendingDecision).offer(job.victim, {
        kind: 'RentNotice',
        land: job.tail.land,
        paid: paid.amount,
      });
      return;
    }
    case 'Service': {
      if (!paid) return;
      const payer = paid.payer ?? job.victim;
      // 住店（02 §12.4 / 07 §3.3(10)）：住宿的人记恨店主 `20 × 天数 × PI`
      // （只有「住」型收费才带天数：旅馆的 `random_stay`；商场与加油站不带）
      if (job.tail.stayDays > 0 && job.tail.payee !== null) {
        updateHostility(w, payer, job.tail.payee, 20 * job.tail.stayDays * pi(w));
      }
      // 公司那一笔过完管线才记账：免单（0 元）不记
      if (job.tail.company !== null) recordCompanyEntry(w, job.tail.company, paid.amount, '服务费');
      if (job.tail.stayDays > 0) {
        // B 型：钱结清之后才送人（付不起当场破产，人都没了就不必再走）
        submitJob(
          w,
          newJob(
            job.victim,
            [{ kind: 'Trip', row: 'AirlineTrip', place: 'Away', turns: job.tail.stayDays }],
            job.tail.label,
            null,
            { kind: 'Quiet' },
          ),
        );
      }
      w.send(Msg.ServiceCharged, {
        player: payer,
        payee: job.tail.payee,
        label: job.tail.label,
        amount: paid.amount,
        roll: job.tail.roll,
        stayDays: job.tail.stayDays,
      });
      return;
    }
    case 'Quiet':
      return;
    case 'Witch': {
      const tail = job.tail;
      if (job.effected) tail.hit.push(landedOf(job));
      else if (job.blockedByCard) tail.blocked.push(job.victim);
      const next = tail.waiting.shift();
      if (next !== undefined) {
        // 名单还没走完：把下一位交给门，尾巴原样带过去（一次法事一条凭据）
        submitJob(
          w,
          newJob(
            next,
            stepsOf(tail.spell),
            `女巫「${MAGIC_SPELL_LABEL[tail.spell]}」`,
            null,
            tail,
            { kind: 'Card', founder: tail.caster },
          ),
        );
        return;
      }
      finishWitch(w, tail.caster, tail.spell, tail.hit, tail.blocked);
      return;
    }
    case 'News': {
      const tail = job.tail;
      tail.hits.push(landedOf(job));
      const next = tail.waiting.shift();
      if (next) {
        // 名单还没走完：把下一位交给门，尾巴原样带过去（一次广播只发一条凭据）
        submitJob(w, newJob(next.victim, next.steps, tail.def.id, null, tail, { kind: 'Public' }));
        return;
      }
      w.send(Msg.NewsFired, {
        broadcaster: tail.broadcaster,
        news: {
          id: tail.def.id,
          title: tail.def.title,
          desc: tail.def.desc,
          scope: tail.def.scope,
          audience: { kind: 'People', players: [...tail.hits] },
        },
      });
      return;
    }
    default: {
      const never: never = job.tail;
      throw new Error(`unknown tail ${String(never)}`);
    }
  }
}

/** 门空了以后收掉自己那格窗口，并把回合交还给挂住之前那一格（谁清窗口谁交回合）。 */
function handBack(w: World): void {
  const gate = w.res(PassiveGate);
  const returnTo = gate.resume;
  gate.resume = null;
  if (returnTo === null) return;
  const pending = w.res(PendingDecision);
  const active = pending.active();
  if (active && active[1].kind === 'Passive') pending.clear();
  if (pending.active() !== undefined || gate.holdsTurn()) return;
  setPhase(w, returnTo);
}

/** 处理一句回答。返回 `true` = 这一次调用可以往下跑了，`false` = 还要再问一句。 */
function answerMoves(w: World, job: Job, move: PassiveMove, asked: Entity): boolean {
  const aff = job.front;
  if (!aff) return true;
  const from = affairBearer(aff);
  if (from === undefined) return true;

  if (job.ask === 'Offset' && move.kind === 'Use') {
    const card = offsetCardOf(affairRow(aff));
    if (card === null) return true;
    const id = holdsPassive(w, from, card);
    if (id === undefined) {
      job.front = null;
      return true;
    }
    const brief = spendPassive(w, from, id);
    if (!brief) {
      job.front = null;
      return true;
    }
    const saved = aff.kind === 'Bill' ? stagedAmount(w, aff.charge) : 0;
    w.send(Msg.PassiveUsed, { player: from, card: brief, event: affairRow(aff), movedTo: null, saved });
    if (aff.kind === 'Event' || aff.kind === 'Ritual') {
      job.front = null;
      job.blockedByCard = true;
    } else {
      // 账照样落地，只是落成一笔 0 元的账：收据要弹、上面写着 0
      job.front = {
        kind: 'Bill',
        charge: new Charge(aff.charge.kind, aff.charge.payer, aff.charge.payee, 0),
      };
    }
    return true;
  }

  if (job.ask === 'Shift' && move.kind === 'Shift') {
    const to = move.to;
    if (!shiftCandidates(w, from).includes(to)) return true;
    const id = holdsPassive(w, from, 'shift');
    if (id === undefined) {
      job.front = null;
      return true;
    }
    const brief = spendPassive(w, from, id);
    if (!brief) {
      job.front = null;
      return true;
    }
    const saved = aff.kind === 'Bill' ? stagedAmount(w, aff.charge) : 0;
    w.send(Msg.PassiveUsed, { player: from, card: brief, event: affairRow(aff), movedTo: to, saved });
    w.send(Msg.BlameShifted, { from, to, event: affairRow(aff) });
    // 改的是 front 里那一位，不是 job.victim：一张卡的两件事不该因为第一件被转走就整个换人
    job.front =
      aff.kind === 'Event'
        ? { ...aff, victim: to }
        : aff.kind === 'Ritual'
          ? { kind: 'Ritual', spell: aff.spell, victim: to }
          : {
              kind: 'Bill',
              charge: new Charge(aff.charge.kind, to, aff.charge.payee, aff.charge.base),
            };
    job.shifted = true;
    // 新主语先问抵消那一问；他「往下转」的那一问被 `shifted` 挡掉 —— 链最长两跳
    job.ask = 'Offset';
    return !nextQuestion(w, job);
  }

  if (job.ask === 'Offset' && move.kind === 'Decline') {
    job.ask = 'Shift';
    return !nextQuestion(w, job);
  }

  if (job.ask === 'Shift' && move.kind === 'Decline') return true;

  // 认不出来的那几格：这一问继续挂着（不替他答）
  void asked;
  return false;
}

/** 把一份办事调用交给门。三类触发点的唯一入口。 */
export function submitJob(w: World, job: Job): void {
  w.res(PassiveGate).queue.push(job);
  pump(w);
}

/** 门的每帧驱动：读回答、推到下一问、答完了把剩下的条目交回原路。 */
export const passiveAnswerSystem: SysFn = (w, rt) => {
  const answers = rt.read(Msg.PassiveAnswered);
  const gate = w.res(PassiveGate);
  const asking = gate.asking();
  if (!asking) return;
  const [asked] = asking;
  let reply: PassiveMove | undefined;
  for (const a of answers) if (a.player === asked) reply = a.move;
  if (!reply) return;
  const job = gate.queue.shift();
  if (!job) return;
  job.parked = false;
  if (!answerMoves(w, job, reply, asked)) {
    job.parked = true;
    offer(w, job);
    gate.queue.unshift(job);
    return;
  }
  gate.queue.unshift(job);
  pump(w);
};
