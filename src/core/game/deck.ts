/** 牌堆（deck.rs 的切片）：命运按数据顺序循环发，道具洗牌发。 */
import type { SysFn } from '../ecs/app';
import { Rng } from '../rng';
import { briefOf, CardSet } from './cards';
import { drawCardFromPool, gainCard } from './hand';
import { Landing } from './landing';
import { newJob, submitJob, type Step } from './passive';

export type CardKind = 'fate' | 'item';

export type DeckOrder = 'Fixed' | 'Shuffled';

/** 牌堆的持久状态：堆里还剩哪些、这一轮已抽出哪些（两边都按下标存）。 */
export interface DeckState {
  draw: number[];
  discard: number[];
}

/** 每种牌怎么发。穷尽表：新增一副池必须当场决定它的发法。 */
export function orderOf(kind: CardKind): DeckOrder {
  switch (kind) {
    case 'fate':
      return 'Fixed';
    case 'item':
      return 'Shuffled';
    default: {
      const never: never = kind;
      throw new Error(`unknown card kind ${String(never)}`);
    }
  }
}

/**
 * 一副可循环抽的牌。`drawPile` 末尾是堆顶；抽穿后整副重发。
 * `Fixed` 那支不读随机流 —— 顺序完全由数据行序决定，存档只要存「发到第几张」。
 */
export class Deck {
  private drawPile: number[] = [];
  private discardPile: number[] = [];

  constructor(readonly kind: CardKind, readonly order: DeckOrder) {}

  static dealt(kind: CardKind, total: number, rng: Rng): Deck {
    const deck = new Deck(kind, orderOf(kind));
    deck.deal(total, rng);
    return deck;
  }

  remaining(): number {
    return this.drawPile.length;
  }

  total(): number {
    return this.drawPile.length + this.discardPile.length;
  }

  /** 这一轮已抽出的下标，按抽出顺序（抽穿重发时清空）。 */
  drawn(): readonly number[] {
    return this.discardPile;
  }

  /** 快照用：堆与弃牌两边的下标原样抄一份（顺序就是真相）。 */
  state(): DeckState {
    return { draw: [...this.drawPile], discard: [...this.discardPile] };
  }

  /** 读档用：把两摞牌原样换回去；不重新洗、不读随机流。 */
  restore(state: DeckState): void {
    this.drawPile = [...state.draw];
    this.discardPile = [...state.discard];
  }

  /** 发满 `n` 张；开局装配与抽穿重发走同一条。`Fixed` 倒序入堆，弹出时才是正序。 */
  private deal(n: number, rng: Rng): void {
    this.discardPile = [];
    if (this.order === 'Fixed') {
      this.drawPile = [];
      for (let i = n - 1; i >= 0; i--) this.drawPile.push(i);
    } else {
      this.drawPile = [];
      for (let i = 0; i < n; i++) this.drawPile.push(i);
      fisherYates(this.drawPile, rng);
    }
  }

  /** 整副重发：定序牌按顺序再来一遍，洗牌牌重新打乱。 */
  shuffle(rng: Rng): void {
    this.deal(this.total(), rng);
  }

  /** 抽一张；牌堆空了先自动重发。一副牌都没有时返回 `undefined`。 */
  draw(rng: Rng): number | undefined {
    if (this.drawPile.length === 0) {
      if (this.total() === 0) return undefined;
      this.shuffle(rng);
    }
    const card = this.drawPile.pop();
    if (card === undefined) return undefined;
    this.discardPile.push(card);
    return card;
  }
}

/** 种子化 Fisher-Yates：从堆尾往前，每个位置与本机之前的某处交换。 */
function fisherYates(pile: number[], rng: Rng): void {
  for (let i = pile.length - 1; i >= 1; i--) {
    const j = rng.pick(0, i);
    const tmp = pile[i]!;
    pile[i] = pile[j]!;
    pile[j] = tmp;
  }
}

/** 这一局的两副牌（切片只装命运那副）。 */
export class Decks {
  constructor(readonly fate: Deck) {}

  static dealt(fateTotal: number, rng: Rng): Decks {
    return new Decks(Deck.dealt('fate', fateTotal, rng));
  }
}

/**
 * 踩到命运格：抽一张、把整套效果交给门（免罪卡在事那侧、免费卡在钱那侧）、
 * 收尾时把卡面挂成「等玩家读完」。命运池的效果都打在抽卡人自己身上。
 */
export const settleCardLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Card') return;
  // 卡片格（t=13）：按牌池剩余数加权随机得 1 张道具卡（06 §7.3 / 04 §2.6）
  if (landing.kind === 'card') {
    const rng = w.res(Rng);
    const def = drawCardFromPool(w, (lo, hi) => rng.pick(lo, hi));
    if (def) gainCard(w, landing.player, def.id);
    return;
  }
  const index = w.res(Decks).fate.draw(w.res(Rng));
  if (index === undefined) return;
  const def = w.res(CardSet).card(index);
  if (!def) return;

  const steps: Step[] = def.effects.map((effect) => ({ kind: 'Effect', effect }));
  submitJob(
    w,
    newJob(landing.player, steps, def.id, null, { kind: 'Drawn', card: briefOf(def), player: landing.player }),
  );
};
