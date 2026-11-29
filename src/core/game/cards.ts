/** 卡面数据（card.rs 的切片）：命运池与道具池的解析与校验。 */
import type { DetentionPlace } from './player';

export interface CardAddCash {
  action: 'add_cash';
  amount: number;
}

export interface CardDeductCash {
  action: 'deduct_cash';
  amount: number;
}

export interface CardDetain {
  action: 'detain';
  place: DetentionPlace;
  turns: number;
}

export interface CardReverse {
  action: 'reverse';
}

export interface CardStay {
  action: 'stay';
  turns: number;
}

export interface CardMoveCap {
  action: 'move_cap';
  turns: number;
}

/** 地块类效果的范围：中心那一块、整条街、全图。 */
export type LandArea = 'one' | 'street' | 'whole';

export interface CardLandStatus {
  action: 'land_status';
  status: 'price_hike' | 'sealed';
  days: number;
  area: LandArea;
}

export interface CardBuyLand {
  action: 'buy_land';
}

export interface CardAuction {
  action: 'auction';
}

export interface CardSummonGod {
  action: 'summon_god';
}

export interface CardBanishGod {
  action: 'banish_god';
}

/** 穷尽表：新增一条动词必须在这里表态（解析、校验、出牌三处都会红）。 */
export type CardEffect =
  | CardAddCash
  | CardDeductCash
  | CardDetain
  | CardReverse
  | CardStay
  | CardMoveCap
  | CardLandStatus
  | CardBuyLand
  | CardAuction
  | CardSummonGod
  | CardBanishGod;

/** 卡上的效果打在谁头上：`self` 是不带目标的卡。 */
export type CardTarget = 'self' | 'player' | 'anybody' | 'land' | 'unowned_land';

/** 被动卡没有「打出去」这个动作，只在事件落到头上那一刻被问起。 */
export type CardPassive = 'forgive' | 'free_pass' | 'shift';

export interface CardDef {
  id: string;
  type: 'fate' | 'item';
  title: string;
  desc: string;
  target: CardTarget;
  passive: CardPassive | null;
  /** 百货公司的卖价（点券）；命运牌没有价。 */
  costPoints: number;
  effects: readonly CardEffect[];
}

/** 顶栏 / modal 需要的那几行；牌堆只存下标，卡面从这份定义里查。 */
export interface CardBrief {
  id: string;
  title: string;
  desc: string;
}

interface RawEffect {
  action?: string;
  amount?: number;
  place?: string;
  turns?: number;
  status?: string;
  days?: number;
  area?: string;
}

interface RawCardDef {
  id: string;
  type: 'fate' | 'item';
  title: string;
  desc: string;
  cost_points?: number;
  target?: string;
  passive?: string;
  effects?: RawEffect[];
}

function placeOf(raw: string | undefined): DetentionPlace {
  switch (raw) {
    case 'jail':
      return 'Jail';
    case 'hospital':
      return 'Hospital';
    case 'away':
      return 'Away';
    default:
      throw new Error(`卡面 detain 的 place 不合法：${String(raw)}`);
  }
}

function targetOf(raw: string | undefined): CardTarget {
  switch (raw) {
    case undefined:
      return 'self';
    case 'player':
    case 'anybody':
    case 'land':
    case 'unowned_land':
      return raw;
    default:
      throw new Error(`卡面 target 不认识：${String(raw)}`);
  }
}

function passiveOf(raw: string | undefined): CardPassive | null {
  switch (raw) {
    case undefined:
      return null;
    case 'forgive':
    case 'free_pass':
    case 'shift':
      return raw;
    default:
      throw new Error(`卡面 passive 不认识：${String(raw)}`);
  }
}

function effectOf(raw: RawEffect): CardEffect {
  switch (raw.action) {
    case 'add_cash':
    case 'deduct_cash':
      return { action: raw.action, amount: raw.amount ?? 0 };
    case 'detain':
      return { action: 'detain', place: placeOf(raw.place), turns: raw.turns ?? 0 };
    case 'reverse':
      return { action: 'reverse' };
    case 'stay':
      return { action: 'stay', turns: raw.turns ?? 0 };
    case 'move_cap':
      return { action: 'move_cap', turns: raw.turns ?? 0 };
    case 'land_status': {
      if (raw.status !== 'price_hike' && raw.status !== 'sealed') {
        throw new Error(`卡面 land_status 的 status 不认识：${String(raw.status)}`);
      }
      const area = raw.area ?? 'street';
      if (area !== 'one' && area !== 'street' && area !== 'whole') {
        throw new Error(`卡面 land_status 的 area 不认识：${String(area)}`);
      }
      return { action: 'land_status', status: raw.status, days: raw.days ?? 0, area };
    }
    case 'buy_land':
      return { action: 'buy_land' };
    case 'auction':
      return { action: 'auction' };
    case 'summon_god':
      return { action: 'summon_god' };
    case 'banish_god':
      return { action: 'banish_god' };
    default:
      throw new Error(`卡面动作不认识：${String(raw.action)}`);
  }
}

/** 一副卡池；下标即身份（牌堆只存下标，与 Rust 的 `CardId(u32)` 同一口径）。 */
export class CardSet {
  constructor(readonly cards: readonly CardDef[]) {}

  static fromJson(raw: unknown): CardSet {
    const rows = raw as RawCardDef[];
    return new CardSet(
      rows.map((c) => ({
        id: c.id,
        type: c.type,
        title: c.title,
        desc: c.desc,
        target: targetOf(c.target),
        passive: passiveOf(c.passive),
        costPoints: c.cost_points ?? 0,
        effects: (c.effects ?? []).map(effectOf),
      })),
    );
  }

  card(index: number): CardDef | undefined {
    return this.cards[index];
  }

  find(id: string): CardDef | undefined {
    return this.cards.find((c) => c.id === id);
  }

  validate(): string[] {
    const errs: string[] = [];
    if (this.cards.length === 0) return ['卡池为空'];
    const seen = new Set<string>();
    for (const c of this.cards) {
      if (c.id.length === 0) errs.push('有卡的 id 为空');
      else if (seen.has(c.id)) errs.push(`卡 id 重复: ${c.id}`);
      seen.add(c.id);
      if (c.title.length === 0) errs.push(`卡 ${c.id} 缺 title`);
      if (c.desc.length === 0) errs.push(`卡 ${c.id} 缺 desc`);
      if (c.passive !== null && c.effects.length > 0) {
        errs.push(`被动卡 ${c.id} 不该带效果`);
      }
      if (c.passive === null && c.effects.length === 0) {
        errs.push(`卡 ${c.id} 既不是被动卡也没有效果`);
      }
      for (const e of c.effects) {
        switch (e.action) {
          case 'add_cash':
          case 'deduct_cash':
            if (!(e.amount > 0)) errs.push(`卡 ${c.id} 的金额应为正数：${e.amount}`);
            break;
          case 'detain':
          case 'stay':
          case 'move_cap':
            if (!(e.turns > 0)) errs.push(`卡 ${c.id} 的天数应为正数：${e.turns}`);
            break;
          case 'land_status':
            if (!(e.days > 0)) errs.push(`卡 ${c.id} 的天数应为正数：${e.days}`);
            if (c.target !== 'land') errs.push(`卡 ${c.id} 的 land_status 要求 target=land`);
            break;
          case 'buy_land':
            if (c.target !== 'unowned_land') {
              errs.push(`卡 ${c.id} 的 buy_land 要求 target=unowned_land`);
            }
            break;
          case 'reverse':
          case 'auction':
          case 'summon_god':
          case 'banish_god':
            break;
          default: {
            const never: never = e;
            errs.push(`卡 ${c.id} 的效果不认识：${JSON.stringify(never)}`);
          }
        }
      }
    }
    return errs;
  }
}

/** 道具池：手牌里的卡从中查卡面（命运池是另一份 `CardSet` 资源）。 */
export class ItemCards {
  constructor(readonly set: CardSet) {}
}

export function briefOf(def: CardDef): CardBrief {
  return { id: def.id, title: def.title, desc: def.desc };
}
