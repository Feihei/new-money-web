/** 百货公司（shop.ts）：货架重抽、9 折回收、柜台窗口与董事长白拿。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet, ItemCards } from '../src/core/game/cards';
import { Hand } from '../src/core/game/hand';
import { PendingDecision } from '../src/core/game/landing';
import { Msg, type TradeSide } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { Points, StockHoldings, TokenPosition } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import {
  buyback,
  restock,
  SHOP_DENY_LABEL,
  shopOpAllowed,
  ShopStock,
} from '../src/core/game/shop';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';
import { Rng } from '../src/core/rng';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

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

/** 演示盘 18 号是百货公司（绑 stock_004）。 */
const SHOP_TILE = 18;

function makeGame(): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    itemCards: CardSet.fromJson(readJson('cards/item_cards.json')),
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [
    Msg.PointsChanged,
    Msg.CardGained,
    Msg.ShopOpDone,
    Msg.ChairmanTook,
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

/** 把当前玩家挪到某格并推进到 Landed，让落格链整条跑一遍。 */
function forceLanding(g: Game, player: Entity, tile: number): void {
  const w = g.app.world;
  w.get(player, TokenPosition)!.tile = tile;
  setPhase(w, 'WaitRoll');
  step(g);
  setPhase(w, 'Landed');
  step(g);
}

function atWaitRoll(g: Game): Entity {
  step(g);
  return g.order.current()!;
}

function op(g: Game, player: Entity, card: string, side: TradeSide): void {
  g.app.world.send(Msg.ShopOpRequested, { player, side, card });
  step(g);
}

describe('货架重抽', () => {
  it('不放回、同种子复现、换种子变货', () => {
    const cards = Array.from({ length: 20 }, (_, i) => `c${i}`);
    const a = restock(cards, 3, new Rng(11n));
    expect(a.length).toBe(3);
    expect(new Set(a).size).toBe(3);
    expect(restock(cards, 3, new Rng(11n))).toEqual(a);
    expect(restock(cards, 3, new Rng(12n))).not.toEqual(a);
  });

  it('货位比池子多时只摆整副，空池子没有货', () => {
    const cards = ['a', 'b', 'c', 'd', 'e'];
    const shelf = restock(cards, 12, new Rng(1n));
    expect(shelf.length).toBe(5);
    expect(new Set(shelf)).toEqual(new Set(cards));
    expect(restock([], 3, new Rng(1n))).toEqual([]);
  });

  it('买走一格只删那一格，顺序不变', () => {
    const stock = new ShopStock();
    stock.slots = ['x', 'y', 'z'];
    expect(stock.stocks('y')).toBe(true);
    expect(stock.takeSlot('y')).toBe(true);
    expect(stock.slots).toEqual(['x', 'z']);
    expect(stock.takeSlot('y')).toBe(false);
  });
});

describe('回收价', () => {
  it('9 折向下取整：20→18、45→40、5→4', () => {
    for (const [cost, want] of [
      [20, 18],
      [45, 40],
      [5, 4],
      [30, 27],
    ] as const) {
      expect(buyback(cost, 90)).toBe(want);
    }
  });
});

describe('买卖判据', () => {
  it('买入要柜台、货在架上且点券够；卖出只问手里有没有', () => {
    expect(shopOpAllowed('Buy', true, 30, true, false, 30)).toBeUndefined();
    expect(shopOpAllowed('Buy', true, 30, true, false, 29)).toBe('TooBroke');
    expect(shopOpAllowed('Buy', true, 30, false, true, 500)).toBe('NotStocked');
    expect(shopOpAllowed('Sell', true, 30, false, true, 0)).toBeUndefined();
    expect(shopOpAllowed('Sell', true, 30, true, false, 500)).toBe('NotHeld');
  });

  it('窗口排在最前；没有价钱的卡是数据错误', () => {
    expect(shopOpAllowed('Buy', false, 30, true, true, 500)).toBe('NoCounter');
    expect(shopOpAllowed('Buy', true, 0, true, true, 500)).toBe('NoPrice');
  });

  it('每种拒绝都有一句不同的话', () => {
    const words = Object.values(SHOP_DENY_LABEL);
    expect(new Set(words).size).toBe(words.length);
    expect(words.every((w) => w.length > 0)).toBe(true);
  });
});

describe('百货柜台', () => {
  it('踩到百货格：重抽三格货架，窗口挂上，回合停在待决', () => {
    const g = makeGame();
    const p0 = atWaitRoll(g);
    forceLanding(g, p0, SHOP_TILE);
    expect(g.app.world.res(PendingDecision).active()).toEqual([p0, { kind: 'Shop' }]);
    expect(g.app.world.res(ShopStock).slots.length).toBe(3);
  });

  it('买入：扣点券、卡进手牌、货架少一格', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    w.get(p0, Points)!.points = 100;
    forceLanding(g, p0, SHOP_TILE);
    const card = w.res(ShopStock).slots[0]!;
    const cost = w.res(ItemCards).set.find(card)!.costPoints;

    op(g, p0, card, 'Buy');

    expect(w.get(p0, Points)!.points).toBe(100 - cost);
    expect(w.get(p0, Hand)!.holds(card)).toBe(true);
    expect(w.res(ShopStock).stocks(card)).toBe(false);
    expect(g.ev.of(Msg.ShopOpDone)).toEqual([
      { player: p0, side: 'Buy', card: expect.objectContaining({ id: card }), points: cost },
    ]);
  });

  it('卖出：卡离手、点券按 9 折回来', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    w.get(p0, Points)!.points = 100;
    forceLanding(g, p0, SHOP_TILE);
    const card = w.res(ShopStock).slots[0]!;
    const cost = w.res(ItemCards).set.find(card)!.costPoints;
    op(g, p0, card, 'Buy');

    op(g, p0, card, 'Sell');

    expect(w.get(p0, Hand)!.holds(card)).toBe(false);
    expect(w.get(p0, Points)!.points).toBe(100 - cost + buyback(cost, 90));
  });

  it('点券不够时买不动，货架与手牌都不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    w.get(p0, Points)!.points = 0;
    forceLanding(g, p0, SHOP_TILE);
    const card = w.res(ShopStock).slots[0]!;

    op(g, p0, card, 'Buy');

    expect(w.get(p0, Hand)!.len()).toBe(0);
    expect(w.res(ShopStock).stocks(card)).toBe(true);
    expect(g.ev.of(Msg.ShopOpDone)).toEqual([]);
  });

  it('按「离开」关窗，之后不再受理买卖', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    w.get(p0, Points)!.points = 100;
    forceLanding(g, p0, SHOP_TILE);
    const card = w.res(ShopStock).slots[0]!;

    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g);
    op(g, p0, card, 'Buy');

    expect(w.get(p0, Hand)!.len()).toBe(0);
  });

  it('董事长进店白拿一件：货架少一格、手牌多一张、点券分文不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    w.get(p0, Points)!.points = 0;
    w.get(p0, StockHoldings)!.set('stock_004', 10);
    forceLanding(g, p0, SHOP_TILE);

    expect(w.get(p0, Hand)!.len()).toBe(1);
    expect(w.res(ShopStock).slots.length).toBe(2);
    expect(w.get(p0, Points)!.points).toBe(0);
    expect(g.ev.of(Msg.ChairmanTook).length).toBe(1);
  });
});
