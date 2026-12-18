/** 命运牌堆（deck.ts / cards.ts）：定序发牌、抽穿重发、三条动词与拘留。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet, type CardDef } from '../src/core/game/cards';
import { Deck, Decks } from '../src/core/game/deck';
import { PendingDecision, detain } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { Detention, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';
import { Rng } from '../src/core/rng';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const loadFate = (): CardSet => CardSet.fromJson(readJson('cards/fate_cards.json'));

class Events {
  private cursors = new Map<unknown, number>();
  private all = new Map<unknown, unknown[]>();

  constructor(private readonly w: World) {}

  track<T>(type: MessageType<T>): void {
    if (!this.cursors.has(type)) this.cursors.set(type, 0);
  }

  collect(): void {
    for (const [type, cursor] of this.cursors) {
      const [msgs, next] = this.w.messages.read(type as MessageType<unknown>, cursor);
      this.cursors.set(type, next);
      const arr = this.all.get(type) ?? [];
      arr.push(...msgs);
      this.all.set(type, arr);
    }
  }

  of<T>(type: MessageType<T>): T[] {
    return (this.all.get(type) ?? []) as T[];
  }
}

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
  ev: Events;
}

/** 演示盘 5 号格是命运格。 */
const FATE_TILE = 5;

function makeGame(fateCards: CardSet = loadFate()): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    stocks: undefined,
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    fateCards,
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [
    Msg.CashChanged,
    Msg.PointsChanged,
    Msg.CardDrawn,
    Msg.PlayerDetained,
    Msg.PlayerBankrupt,
    Msg.DetentionSkipped,
  ]) {
    ev.track(t);
  }
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

/** 把当前回合玩家挪到某格并推进到 Landed，让落格链整条跑一遍。 */
function land(g: Game, tile: number): Entity {
  const w = g.app.world;
  const player = g.order.current()!;
  w.get(player, TokenPosition)!.tile = tile;
  setPhase(w, 'WaitRoll');
  step(g);
  setPhase(w, 'Landed');
  step(g);
  return player;
}

/** 读掉挂着的卡面窗口（Landed → WaitDecision → 回答 → TurnEnd → 下一位）。 */
function answer(g: Game): void {
  const w = g.app.world;
  step(g); // 进 WaitDecision
  const active = w.res(PendingDecision).active();
  if (active) w.send(Msg.DecisionChosen, { player: active[0], action: 'Acknowledge' });
  step(g, 3); // 回答 → TurnEnd → 下一位 TurnStart
}

const card = (id: string, effects: CardDef['effects']): CardDef => ({
  id,
  type: 'fate',
  title: '命运',
  desc: id,
  target: 'self',
  passive: null,
  costPoints: 0,
  effects,
});

describe('牌堆', () => {
  it('定序牌按数据行序发，抽穿后从头再来', () => {
    const deck = Deck.dealt('fate', 7, new Rng(1n));
    expect(deck.total()).toBe(7);
    expect(deck.remaining()).toBe(7);
    const first = [0, 1, 2, 3, 4, 5, 6].map(() => deck.draw(new Rng(1n)));
    expect(first).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(deck.remaining()).toBe(0);
    expect(deck.drawn()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // 抽穿重发：丢弃堆清空、从头再来
    expect(deck.draw(new Rng(1n))).toBe(0);
    expect(deck.total()).toBe(7);
    expect(deck.drawn()).toEqual([0]);
  });

  it('洗牌牌一张不漏且对种子敏感', () => {
    const orderOf = (seed: bigint): number[] => {
      const deck = Deck.dealt('item', 7, new Rng(seed));
      return [0, 1, 2, 3, 4, 5, 6].map(() => deck.draw(new Rng(seed))!);
    };
    const a = orderOf(5n);
    expect([...a].sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const b = orderOf(6n);
    expect(a).not.toEqual(b);
  });

  it('空牌堆抽不出牌，但 Decks 不崩', () => {
    const decks = Decks.dealt(0, new Rng(3n));
    expect(decks.fate.draw(new Rng(3n))).toBeUndefined();
  });
});

describe('卡面数据', () => {
  it('命运池七张、校验干净', () => {
    const set = loadFate();
    expect(set.cards.length).toBe(7);
    expect(set.validate()).toEqual([]);
    expect(set.find('fate_001')!.effects).toEqual([
      { action: 'detain', place: 'Jail', turns: 3 },
    ]);
  });

  it('命运所得税按现金 5%，均贫/均富卡面配套且校验干净', () => {
    const fate = loadFate();
    expect(fate.find('fate_003')!.effects).toEqual([{ action: 'levy', basis: 'cash', percent: 5 }]);
    const items = CardSet.fromJson(readJson('cards/item_cards.json'));
    expect(items.validate()).toEqual([]);
    expect(items.find('item_split')!.effects).toEqual([{ action: 'share_cash', scope: 'pair' }]);
    expect(items.find('item_share')!.effects).toEqual([{ action: 'share_cash', scope: 'all' }]);
    expect(items.find('item_split')!.costPoints).toBe(200);
    expect(items.find('item_share')!.costPoints).toBe(200);
  });

  it('命运所得税实际扣手上现金的 5%', () => {
    const g = makeGame(new CardSet([loadFate().find('fate_003')!]));
    step(g);
    const p = land(g, FATE_TILE);
    step(g, 2);
    expect(g.app.world.get(p, Wallet)!.cash).toBe(9_500);
  });

  it('不认识的动词与去处当场报错', () => {
    expect(() => CardSet.fromJson([{ id: 'x', type: 'fate', title: 't', desc: 'd', effects: [{ action: 'teleport' }] }])).toThrow();
    expect(() =>
      CardSet.fromJson([{ id: 'x', type: 'fate', title: 't', desc: 'd', effects: [{ action: 'detain', place: 'moon', turns: 1 }] }]),
    ).toThrow();
  });

  it('校验拦下空卡池与非法金额', () => {
    expect(new CardSet([]).validate().length).toBeGreaterThan(0);
    const set = new CardSet([{ ...card('x', [{ action: 'add_cash', amount: 0 }]) }]);
    expect(set.validate().length).toBeGreaterThan(0);
  });
});

describe('命运格落格', () => {
  it('第一张是入狱：挂拘留、挪到死胡同、开卡面窗口，不动现金', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = land(g, FATE_TILE);

    expect(w.get(p, Detention)!.place).toBe('Jail');
    expect(w.get(p, Detention)!.term).toEqual({ kind: 'Turns', n: 3 });
    expect(w.get(p, TokenPosition)!.tile).toBe(2); // 2 号格是监狱分支的接入点
    expect(g.ev.of(Msg.PlayerDetained)).toEqual([
      { player: p, place: 'Jail', junction: 2, end: { col: 4, row: 0 } },
    ]);
    expect(g.ev.of(Msg.CashChanged)).toEqual([]);
    expect(g.ev.of(Msg.CardDrawn).map((m) => m.card.id)).toEqual(['fate_001']);

    expect(w.res(PendingDecision).active()).toEqual([
      p,
      { kind: 'Card', card: { id: 'fate_001', title: '命运', desc: '直接入狱！' } },
    ]);
  });

  it('卡面窗口答完才收摊', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    land(g, FATE_TILE);
    expect(w.res(PendingDecision).active()).toBeDefined();
    answer(g);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('中奖卡加钱、税卡扣钱，都走现金流水', () => {
    const add = makeGame(new CardSet([card('win', [{ action: 'add_cash', amount: 4000 }])]));
    step(add);
    const p0 = land(add, FATE_TILE);
    expect(add.app.world.get(p0, Wallet)!.cash).toBe(14_000);
    expect(add.ev.of(Msg.CashChanged)).toEqual([{ player: p0, delta: 4_000, balance: 14_000 }]);
    answer(add);

    const tax = makeGame(new CardSet([card('tax', [{ action: 'deduct_cash', amount: 5000 }])]));
    step(tax);
    const p1 = land(tax, FATE_TILE);
    expect(tax.app.world.get(p1, Wallet)!.cash).toBe(5_000);
    expect(tax.ev.of(Msg.CashChanged)).toEqual([{ player: p1, delta: -5_000, balance: 5_000 }]);
  });

  it('扣不起当场破产，卡面照样挂出来', () => {
    const g = makeGame(new CardSet([card('tax', [{ action: 'deduct_cash', amount: 5000 }])]));
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    w.get(p, Wallet)!.cash = 1_000;
    land(g, FATE_TILE);
    expect(w.get(p, Wallet)!.cash).toBe(0);
    expect(g.ev.of(Msg.PlayerBankrupt).length).toBe(1);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('Card');
  });

  it('出国不挪棋子：junction 就是脚下那格、end 为空', () => {
    const g = makeGame(new CardSet([card('trip', [{ action: 'detain', place: 'Away', turns: 2 }])]));
    const w = g.app.world;
    step(g);
    const p = land(g, FATE_TILE);
    expect(w.get(p, Detention)!.place).toBe('Away');
    expect(w.get(p, TokenPosition)!.tile).toBe(FATE_TILE);
    expect(g.ev.of(Msg.PlayerDetained)).toEqual([
      { player: p, place: 'Away', junction: FATE_TILE, end: null },
    ]);
  });

  it('两张拘留比长度：短的不覆盖长的，长的覆盖短的', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    land(g, FATE_TILE); // 3 天

    w.get(p, TokenPosition)!.tile = 8;
    detain(w, p, 'Jail', 1);
    expect(w.get(p, Detention)!.term).toEqual({ kind: 'Turns', n: 3 });
    detain(w, p, 'Jail', 5);
    expect(w.get(p, Detention)!.term).toEqual({ kind: 'Turns', n: 5 });
  });
});
