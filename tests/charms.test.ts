/**
 * P6d 的验收：请神符与送神符。
 *
 * **请神符**卖的是「不必走到那一格」，所以第一条用例不是「能不能上身」（P6a 测过），
 * 而是**它请的是哪一位**：环上双向最短，而不是「行进方向上前面那位」—— 前面那位
 * 下一回合本来就会踩到，为一件本来就会发生的事花 50 点券不叫玩法。
 *
 * **送神符**的主语是「（我身上）那位神」，用例全在**边界**上：身上没有神、
 * 那位送不走（死神）、炸弹单独在而神不在、想拿去送别人的神。四条都该**卡不消耗**。
 * 「连带送走身上那颗炸弹」有自己的一条用例与一条反例。
 *
 * 两张符都不推进回合、都不动钱（钱是买它那次花的），所以每条用例顺手断一句
 * 「还在掷骰之前」。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { CardSet } from '../src/core/game/cards';
import { Corrections } from '../src/core/game/charge';
import {
  attach,
  banishable,
  GOD_EXIT_LABEL,
  GOD_LABEL,
  GODS,
  heldGod,
  nearestGod,
  presenceOf,
} from '../src/core/game/gods';
import { gainCard, Hand, playDeny } from '../src/core/game/hand';
import { Occupancy } from '../src/core/game/occupancy';
import { Heading, Points, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';
import { Msg } from '../src/core/game/msgs';
import { phase } from '../src/core/game/phase';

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

function makeGame(seed = 7n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    fateCards: CardSet.fromJson(readJson('cards/fate_cards.json')),
    itemCards: CardSet.fromJson(readJson('cards/item_cards.json')),
  });
  const ev = new Events(app.world);
  for (const t of [Msg.GodPossessed, Msg.GodLeft, Msg.GodDeed, Msg.CardPlayed, Msg.CardGained]) {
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

function clearOccupancies(g: Game): void {
  for (const [e] of g.app.world.q1(Occupancy)) g.app.world.despawn(e);
}

/** 推到当前玩家的 `WaitRoll`（路上清空，免得开局随机刷出的神混进来）。 */
function pair(g: Game): { w: World; p0: Entity; p1: Entity } {
  clearOccupancies(g);
  for (let i = 0; i < 6 && phase(g.app.world) !== 'WaitRoll'; i++) step(g);
  expect(phase(g.app.world)).toBe('WaitRoll');
  const p0 = g.order.current()!;
  const p1 = g.players.find((p) => p !== p0)!;
  return { w: g.app.world, p0, p1 };
}

/** 在环上摆一位神（`tile` 那一格）。 */
function spawnGod(g: Game, god: (typeof GODS)[number], tile: number): void {
  g.app.world.spawn(Occupancy.deity(god, tile));
}

function tilesHolding(g: Game, god: (typeof GODS)[number]): number[] {
  const out: number[] = [];
  for (const [, occ] of g.app.world.q1(Occupancy)) {
    if (occ.kind === 'God' && occ.god === god && occ.tile() !== undefined) out.push(occ.tile()!);
  }
  return out;
}

const handOf = (g: Game, p: Entity): Hand => g.app.world.get(p, Hand)!;
const holds = (g: Game, p: Entity, id: string): boolean => handOf(g, p).holds(id);
const cashOf = (g: Game, p: Entity): number => g.app.world.get(p, Wallet)!.cash;
const pointsOf = (g: Game, p: Entity): number => g.app.world.get(p, Points)!.points;
const correctionsLen = (g: Game): number => g.app.world.res(Corrections).len();
const tileOf = (g: Game, p: Entity): number => g.app.world.get(p, TokenPosition)!.tile;

/** 发一张符到手里、按下去、跑一帧（出牌是同步的：门当场办完）。 */
function play(g: Game, player: Entity, id: string, aim: { kind: 'Player'; player: Entity } | null = null): void {
  gainCard(g.app.world, player, id);
  g.app.world.send(Msg.PlayCardRequested, { player, card: id, aim });
  step(g);
}

/** 往某人身上塞一颗**已经带着**的定时炸弹（真实路径是踩到它，夹具只写结果）。 */
function handABomb(g: Game, player: Entity): void {
  g.app.world.spawn(new Occupancy('TimeBomb', { kind: 'Carried', by: player, stepsLeft: 30 }));
}

function bombsOf(g: Game): number {
  return g.app.world.q1(Occupancy).filter(([, occ]) => occ.kind === 'TimeBomb').length;
}

describe('请神符的选法（规则层）', () => {
  it('读双向最短：背后那位一步、前面那位两步，请的是背后那位', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    w.get(p0, TokenPosition)!.tile = 0;
    w.get(p0, Heading)!.value = 'Forward';
    spawnGod(g, 'Angel', 2);
    spawnGod(g, 'Devil', 20);

    expect(nearestGod(w, p0)).toMatchObject({ god: 'Devil', tile: 20, steps: 1 });
  });

  it('同距由行进方向决胜：转个身就换一位', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    w.get(p0, TokenPosition)!.tile = 0;
    spawnGod(g, 'Angel', 5);
    spawnGod(g, 'Devil', 16);
    // 环长 21：5 号与 16 号离 0 号都是 5 步

    w.get(p0, Heading)!.value = 'Forward';
    expect(nearestGod(w, p0)).toMatchObject({ god: 'Angel', steps: 5 });
    w.get(p0, Heading)!.value = 'Backward';
    expect(nearestGod(w, p0)).toMatchObject({ god: 'Devil', steps: 5 });
  });

  it('路上一位神都没有：没人可请', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    expect(nearestGod(w, p0)).toBeUndefined();
  });

  it('送神符表：十二位里只有死神说「送不走」', () => {
    for (const god of GODS) {
      expect(banishable(god), GOD_LABEL[god]).toBe(god !== 'Death');
    }
    expect(GOD_EXIT_LABEL.Banished).toBe('送走');
  });
});

describe('请神符', () => {
  it('请的是最近那位，路上不留痕，人还在 WaitRoll', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    w.get(p0, TokenPosition)!.tile = 0;
    w.get(p0, Heading)!.value = 'Forward';
    spawnGod(g, 'Angel', 2);
    spawnGod(g, 'Devil', 20);

    play(g, p0, 'item_summon');

    expect(heldGod(w, p0)).toBe('Devil');
    expect(tilesHolding(g, 'Devil')).toEqual([]);
    expect(tilesHolding(g, 'Angel')).toEqual([2]);
    expect(tileOf(g, p0)).toBe(0);
    expect(phase(w)).toBe('WaitRoll');
    expect(holds(g, p0, 'item_summon')).toBe(false);
  });

  it('请来的那位照做他「被踩到」那一刻的事（大财神给四位数）', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    w.get(p0, TokenPosition)!.tile = 0;
    spawnGod(g, 'BigRich', 12);
    const before = cashOf(g, p0);

    play(g, p0, 'item_summon');

    const gift = cashOf(g, p0) - before;
    expect(gift).toBeGreaterThanOrEqual(1000);
    expect(gift).toBeLessThanOrEqual(9999);
    expect(correctionsLen(g)).toBe(1);
    expect(g.ev.of(Msg.GodDeed).map((m) => m.god)).toEqual(['BigRich']);
  });

  it('请来的神顶掉身上旧神，只留新那条修正链', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    attach(w, p0, 'SmallRich', 0);
    expect(correctionsLen(g)).toBe(1);
    w.get(p0, TokenPosition)!.tile = 0;
    spawnGod(g, 'BigFortune', 12);

    play(g, p0, 'item_summon');

    expect(heldGod(w, p0)).toBe('BigFortune');
    expect(correctionsLen(g)).toBe(1);
    expect(g.ev.of(Msg.GodLeft)).toEqual([{ player: p0, god: 'SmallRich', reason: 'Replaced' }]);
  });

  it('请神不是消灭一位神：对位照样挡他在场', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    w.get(p0, TokenPosition)!.tile = 0;
    spawnGod(g, 'BigRich', 12);

    play(g, p0, 'item_summon');

    expect(tilesHolding(g, 'BigRich')).toEqual([]);
    const presence = presenceOf(w);
    expect(presence.holds('BigRich')).toBe(true);
    expect(presence.pool()).not.toContain('SmallRich');
  });

  it('路上空着：符留在手里，没有附身，也不发出牌流水', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);

    play(g, p0, 'item_summon');

    expect(holds(g, p0, 'item_summon')).toBe(true);
    expect(heldGod(w, p0)).toBeUndefined();
    expect(g.ev.of(Msg.CardPlayed)).toEqual([]);
  });
});

describe('送神符', () => {
  it('送走神也撤掉他带来的整条修正链', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    attach(w, p0, 'BigDoom', 0);
    expect(correctionsLen(g)).toBe(2);

    play(g, p0, 'item_banish');

    expect(heldGod(w, p0)).toBeUndefined();
    expect(correctionsLen(g)).toBe(0);
    expect(g.ev.of(Msg.GodLeft)).toEqual([{ player: p0, god: 'BigDoom', reason: 'Banished' }]);
    expect(holds(g, p0, 'item_banish')).toBe(false);
  });

  it('连带送走身上的定时炸弹', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    attach(w, p0, 'Devil', 0);
    handABomb(g, p0);
    expect(bombsOf(g)).toBe(1);

    play(g, p0, 'item_banish');

    expect(bombsOf(g)).toBe(0);
    expect(heldGod(w, p0)).toBeUndefined();
  });

  it('只有炸弹没有神：这不是清仓券，炸弹与符都留下', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    handABomb(g, p0);

    play(g, p0, 'item_banish');

    expect(bombsOf(g)).toBe(1);
    expect(holds(g, p0, 'item_banish')).toBe(true);
    expect(g.ev.of(Msg.CardPlayed)).toEqual([]);
  });

  it('死神不吃这一张，其余十一位都吃', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    attach(w, p0, 'Death', 0);

    play(g, p0, 'item_banish');

    expect(heldGod(w, p0)).toBe('Death');
    expect(holds(g, p0, 'item_banish')).toBe(true);
  });

  it('不能拿去送别人的神：带目标的请求整张办不成', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    attach(w, p1, 'BigPoor', 0);

    play(g, p0, 'item_banish', { kind: 'Player', player: p1 });

    expect(heldGod(w, p1)).toBe('BigPoor');
    expect(heldGod(w, p0)).toBeUndefined();
    expect(holds(g, p0, 'item_banish')).toBe(true);
  });

  it('身上没有神：符留在手里', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);

    play(g, p0, 'item_banish');

    expect(holds(g, p0, 'item_banish')).toBe(true);
    expect(heldGod(w, p0)).toBeUndefined();
  });
});

describe('两张符的共同口径', () => {
  it('写状态不碰钱：现金与点券全程分文不动', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    w.get(p0, TokenPosition)!.tile = 0;
    spawnGod(g, 'Angel', 12);
    const before = [cashOf(g, p0), pointsOf(g, p0)];

    play(g, p0, 'item_summon');
    expect([cashOf(g, p0), pointsOf(g, p0)]).toEqual(before);

    clearOccupancies(g);
    play(g, p0, 'item_banish');
    expect([cashOf(g, p0), pointsOf(g, p0)]).toEqual(before);
  });

  it('灰按钮那句为什么与规则层同读一张表', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    gainCard(w, p0, 'item_summon');
    gainCard(w, p0, 'item_banish');

    expect(playDeny(w, p0, 'item_summon', null)).toBe('NoGod');
    expect(playDeny(w, p0, 'item_banish', null)).toBe('NoBanish');

    spawnGod(g, 'BigRich', 5);
    expect(playDeny(w, p0, 'item_summon', null)).toBeUndefined();

    attach(w, p0, 'Death', 0);
    expect(playDeny(w, p0, 'item_banish', null)).toBe('GodRefuses');
  });
});
