/** 手牌与出牌（hand.ts）：容器上限、出牌窗口，以及陷害/转向/停留/乌龟/购地五条真效果。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { Owner } from '../src/core/game/land';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet } from '../src/core/game/cards';
import { Auction } from '../src/core/game/auction';
import { gainCard, Hand, playDeny } from '../src/core/game/hand';
import { Msg } from '../src/core/game/msgs';
import { PendingDecision } from '../src/core/game/pending';
import { setPhase } from '../src/core/game/phase';
import {
  Detention,
  Heading,
  MoveCap,
  StaySentence,
  StockHoldings,
  TokenPosition,
} from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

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

/** 演示盘 2 号格是监狱分支的接入点。 */
const JAIL_JUNCTION = 2;

function makeGame(): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    fateCards: CardSet.fromJson(readJson('cards/fate_cards.json')),
    itemCards: CardSet.fromJson(readJson('cards/item_cards.json')),
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [
    Msg.CardGained,
    Msg.CardPlayed,
    Msg.PlayerDetained,
    Msg.LandBought,
    Msg.CashChanged,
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

interface Players {
  p0: Entity;
  p1: Entity;
}

/** 推到第一位玩家的 `WaitRoll`（出牌窗口在那儿开着）。 */
function atWaitRoll(g: Game): Players {
  step(g);
  const p0 = g.order.current()!;
  const p1 = g.players.find((p) => p !== p0)!;
  return { p0, p1 };
}

function play(g: Game, player: Entity, card: string, aim: { kind: 'Player'; player: Entity } | { kind: 'Land'; land: number } | null = null): void {
  g.app.world.send(Msg.PlayCardRequested, { player, card, aim });
  step(g);
}

function handOf(g: Game, p: Entity): Hand {
  return g.app.world.get(p, Hand)!;
}

function cashOf(g: Game, p: Entity): number {
  return g.app.world.res(Ledger).balance(p);
}

/** 把某人摆到绑定某块地的格子上（脚下地块类卡片读它）。 */
function standOn(g: Game, p: Entity, land: number): void {
  const tile = g.board.tilesBoundToLand(land)[0]!;
  g.app.world.get(p, TokenPosition)!.tile = tile;
}

describe('手牌容器', () => {
  it('满 15 张再进一张：挤掉最前面那张，顺序保持', () => {
    const hand = new Hand();
    for (let i = 0; i < 15; i++) hand.cards.push(`c${i}`);
    expect(hand.gain('new', 15)).toBe('c0');
    expect(hand.len()).toBe(15);
    expect(hand.cards[0]).toBe('c1');
    expect(hand.cards[14]).toBe('new');
  });

  it('进卡发流水；被挤掉的那张也写在流水里', () => {
    const g = makeGame();
    const w = g.app.world;
    const p = atWaitRoll(g).p0;
    const hand = handOf(g, p);
    for (let i = 0; i < 15; i++) hand.cards.push('item_turn');
    gainCard(w, p, 'item_frame');
    step(g);
    const gained = g.ev.of(Msg.CardGained);
    expect(gained.length).toBe(1);
    expect(gained[0]!.card.title).toBe('陷害卡');
    expect(gained[0]!.pushedOut?.title).toBe('转向卡');
  });
});

describe('出牌窗口', () => {
  it('只有自己的 WaitRoll 能出牌：给别人、过了掷骰都不认', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    gainCard(w, p1, 'item_frame');

    const aim = { kind: 'Player' as const, player: p0 };
    play(g, p1, 'item_frame', aim);
    expect(g.ev.of(Msg.CardPlayed)).toEqual([]);
    expect(handOf(g, p1).holds('item_frame')).toBe(true);

    setPhase(w, 'Walking');
    step(g);
    expect(playDeny(w, p0, 'item_frame', aim)).toBe('WindowClosed');
  });
});

describe('真效果', () => {
  it('陷害卡：把对手关进监狱 5 天，棋子在分支接入点', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    gainCard(w, p0, 'item_frame');

    play(g, p0, 'item_frame', { kind: 'Player', player: p1 });

    expect(w.get(p1, Detention)).toEqual(new Detention('Jail', { kind: 'Turns', n: 5 }));
    expect(w.get(p1, TokenPosition)!.tile).toBe(JAIL_JUNCTION);
    expect(g.ev.of(Msg.PlayerDetained).map((m) => [m.player, m.place])).toEqual([[p1, 'Jail']]);
    expect(g.ev.of(Msg.CardPlayed).map((m) => [m.player, m.victim, m.card.id])).toEqual([
      [p0, p1, 'item_frame'],
    ]);
    expect(handOf(g, p0).holds('item_frame')).toBe(false);
    expect(cashOf(g, p0)).toBe(10_000);
  });

  it('陷害卡不能打自己、也不能不带目标：卡留在手里', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0 } = atWaitRoll(g);
    gainCard(w, p0, 'item_frame');

    play(g, p0, 'item_frame', { kind: 'Player', player: p0 });
    play(g, p0, 'item_frame', null);

    expect(playDeny(w, p0, 'item_frame', null)).toBe('BadAim');
    expect(handOf(g, p0).holds('item_frame')).toBe(true);
    expect(w.get(p0, Detention)).toBeUndefined();
    expect(g.ev.of(Msg.CardPlayed)).toEqual([]);
  });

  it('转向卡：给自己掉头，再转一次转回来', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0 } = atWaitRoll(g);
    const before = w.get(p0, Heading)!.value;

    gainCard(w, p0, 'item_turn');
    play(g, p0, 'item_turn', { kind: 'Player', player: p0 });
    expect(w.get(p0, Heading)!.value).not.toBe(before);

    gainCard(w, p0, 'item_turn');
    play(g, p0, 'item_turn', { kind: 'Player', player: p0 });
    expect(w.get(p0, Heading)!.value).toBe(before);
    expect(g.ev.of(Msg.CardPlayed).length).toBe(2);
  });

  it('转向卡也能打对手', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    const before = w.get(p1, Heading)!.value;
    gainCard(w, p0, 'item_turn');

    play(g, p0, 'item_turn', { kind: 'Player', player: p1 });
    expect(w.get(p1, Heading)!.value).not.toBe(before);
  });

  it('停留卡：写 1 回合；短的不会覆盖更长的', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    w.set(p1, new StaySentence(3));

    gainCard(w, p0, 'item_stay');
    play(g, p0, 'item_stay', { kind: 'Player', player: p1 });
    expect(w.get(p1, StaySentence)!.turnsLeft).toBe(3);
    expect(g.ev.of(Msg.CardPlayed).length).toBe(1);

    w.remove(p1, StaySentence);
    gainCard(w, p0, 'item_stay');
    play(g, p0, 'item_stay', { kind: 'Player', player: p1 });
    expect(w.get(p1, StaySentence)!.turnsLeft).toBe(1);
  });

  it('乌龟卡：写 3 回合，也是取较大', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);

    gainCard(w, p0, 'item_turtle');
    play(g, p0, 'item_turtle', { kind: 'Player', player: p1 });
    expect(w.get(p1, MoveCap)!.turnsLeft).toBe(3);

    w.set(p1, new MoveCap(5));
    gainCard(w, p0, 'item_turtle');
    play(g, p0, 'item_turtle', { kind: 'Player', player: p1 });
    expect(w.get(p1, MoveCap)!.turnsLeft).toBe(5);
  });

  it('查税卡：指定对手按手上现金的 20% 缴所得税，卡被扣下', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    gainCard(w, p0, 'item_tax');

    play(g, p1, 'item_tax', { kind: 'Player', player: p0 });
    expect(handOf(g, p0).holds('item_tax')).toBe(true);

    play(g, p0, 'item_tax', { kind: 'Player', player: p1 });
    expect(cashOf(g, p1)).toBe(8_000);
    expect(cashOf(g, p0)).toBe(10_000);
    expect(handOf(g, p0).holds('item_tax')).toBe(false);
  });

  it('均贫卡：与指定对手平分手上现金，余数消失，存款不动', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    const ledger = w.res(Ledger);
    gainCard(w, p0, 'item_split');
    play(g, p0, 'item_split', { kind: 'Player', player: p0 });
    expect(cashOf(g, p0)).toBe(10_000);
    expect(handOf(g, p0).holds('item_split')).toBe(true);

    ledger.credit(p1, 5_001); // 10000 + 5001 = 15001，总和 25001 → 每人 12500
    const before0 = ledger.bankOf(p0).deposit;
    const before1 = ledger.bankOf(p1).deposit;
    play(g, p0, 'item_split', { kind: 'Player', player: p1 });

    expect(cashOf(g, p0)).toBe(12_500);
    expect(cashOf(g, p1)).toBe(12_500);
    expect(ledger.bankOf(p0).deposit).toBe(before0);
    expect(ledger.bankOf(p1).deposit).toBe(before1);
    expect(handOf(g, p0).holds('item_split')).toBe(false);
  });

  it('均富卡：不用指定目标，全场平分手上现金，余数消失', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    const ledger = w.res(Ledger);
    gainCard(w, p0, 'item_share');
    ledger.tryDebit(p0, 6_001); // p0 3999、p1 10000，总和 13999 → 每人 6999

    const before0 = ledger.bankOf(p0).deposit;
    const before1 = ledger.bankOf(p1).deposit;
    play(g, p0, 'item_share', null);

    expect(cashOf(g, p0)).toBe(6_999);
    expect(cashOf(g, p1)).toBe(6_999);
    expect(ledger.bankOf(p0).deposit).toBe(before0);
    expect(ledger.bankOf(p1).deposit).toBe(before1);
    expect(handOf(g, p0).holds('item_share')).toBe(false);
  });

  it('购地卡：买下脚下那块他人地，钱进原地主存款', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    const ledger = w.res(Ledger);
    expect(ledger.buy(p1, 0)).toBe(1_500);
    standOn(g, p0, 0);
    gainCard(w, p0, 'item_grab');
    const sellerDeposit = ledger.bankOf(p1).deposit;

    play(g, p0, 'item_grab', null);

    expect(ledger.view(0)?.owner).toBe(ledger.idOf(p0));
    expect(cashOf(g, p0)).toBe(10_000 - 1_500);
    expect(cashOf(g, p1)).toBe(8_500);
    expect(ledger.bankOf(p1).deposit).toBe(sellerDeposit + 1_500);
    expect(g.ev.of(Msg.LandBought)).toEqual([{ player: p0, land: 0, price: 1_500 }]);
    expect(g.ev.of(Msg.CardPlayed).map((m) => [m.player, m.victim])).toEqual([[p0, p1]]);
    expect(handOf(g, p0).holds('item_grab')).toBe(false);
  });

  it('购地卡不合法：无主地没有地主可买、自己的地不买、不在脚下的地不行', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    const ledger = w.res(Ledger);
    standOn(g, p0, 0);
    gainCard(w, p0, 'item_grab');
    step(g);

    // 无主地：找不到承受的地主 → NoVictim，卡留在手里
    expect(playDeny(w, p0, 'item_grab', null)).toBe('NoVictim');
    play(g, p0, 'item_grab', null);
    expect(handOf(g, p0).holds('item_grab')).toBe(true);

    // 自己的地：BadAim
    w.get(w.res(ActiveBoard).lands.get(0)!, Owner)!.id = ledger.idOf(p0)!;
    expect(playDeny(w, p0, 'item_grab', null)).toBe('BadAim');

    // 指定另一块地而不是脚下：BadAim
    expect(playDeny(w, p0, 'item_grab', { kind: 'Land', land: 1 })).toBe('BadAim');
    expect(handOf(g, p0).holds('item_grab')).toBe(true);
    expect(cashOf(g, p0)).toBe(10_000);
    expect(cashOf(g, p1)).toBe(10_000);
  });
});

describe('两张「打不出去」的卡', () => {
  it('被动卡（免罪）不摆出牌动作：卡留在手里', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0 } = atWaitRoll(g);
    gainCard(w, p0, 'item_insulate');

    play(g, p0, 'item_insulate', null);

    expect(playDeny(w, p0, 'item_insulate', null)).toBe('Passive');
    expect(handOf(g, p0).holds('item_insulate')).toBe(true);
    expect(g.ev.of(Msg.CardPlayed)).toEqual([]);
  });

  it('拍卖卡不再算「没接上」：出牌即开一场，卡被扣下', () => {
    const g = makeGame();
    const w = g.app.world;
    const { p0, p1 } = atWaitRoll(g);
    step(g); // 让 TurnStart → WaitRoll 的切换落地（`play` 是自己再推一帧）
    expect(w.res(Ledger).buy(p1, 0)).toBe(1_500);
    standOn(g, p0, 0);
    gainCard(w, p0, 'item_auction');

    expect(playDeny(w, p0, 'item_auction', null)).toBeUndefined();
    play(g, p0, 'item_auction', null);

    expect(handOf(g, p0).holds('item_auction')).toBe(false);
    expect(w.res(Auction).lot?.land).toBe(0);
    const active = w.res(PendingDecision).active();
    expect(active?.[0]).toBe(p1);
    expect(active?.[1]).toEqual({ kind: 'Auction' });
  });
});
