/** 卡面数据（card.rs 的切片）：命运池这一副卡的解析与校验。 */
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

/** 切片只认命运池用到的三条动词；新增一条必须在这里表态。 */
export type CardEffect = CardAddCash | CardDeductCash | CardDetain;

export interface CardDef {
  id: string;
  type: 'fate' | 'item';
  title: string;
  desc: string;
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
}

interface RawCardDef {
  id: string;
  type: 'fate' | 'item';
  title: string;
  desc: string;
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

function effectOf(raw: RawEffect): CardEffect {
  switch (raw.action) {
    case 'add_cash':
    case 'deduct_cash':
      return { action: raw.action, amount: raw.amount ?? 0 };
    case 'detain':
      return { action: 'detain', place: placeOf(raw.place), turns: raw.turns ?? 0 };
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
      for (const e of c.effects) {
        if ((e.action === 'add_cash' || e.action === 'deduct_cash') && !(e.amount > 0)) {
          errs.push(`卡 ${c.id} 的金额应为正数：${e.amount}`);
        }
        if (e.action === 'detain' && !(e.turns > 0)) {
          errs.push(`卡 ${c.id} 的拘留天数应为正数：${e.turns}`);
        }
      }
    }
    return errs;
  }
}

export function briefOf(def: CardDef): CardBrief {
  return { id: def.id, title: def.title, desc: def.desc };
}
