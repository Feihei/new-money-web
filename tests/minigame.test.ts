/** 游乐场（minigame.ts）：规则层只定玩法与定价，成绩→点券走那张表。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { PendingDecision } from '../src/core/game/landing';
import { ArcadeDeal, MINIGAME_KINDS } from '../src/core/game/minigame';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { Points, TokenPosition } from '../src/core/game/player';
import { GameRules, type MinigameKind } from '../src/core/game/rules';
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

const ARCADE_TILE = 19;

function makeGame(seed = 7n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    stocks: undefined,
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [Msg.MinigameScore, Msg.PointsChanged, Msg.CashChanged]) ev.track(t);
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

/** 轮到第一人时把他挪到游乐场，把窗口开起来。 */
function openArcade(g: Game): Entity {
  const w = g.app.world;
  step(g);
  const p0 = g.order.current()!;
  w.get(p0, TokenPosition)!.tile = ARCADE_TILE;
  setPhase(w, 'Landed');
  step(g);
  return p0;
}

function dealt(g: Game): MinigameKind {
  const about = g.app.world.res(PendingDecision).active()?.[1];
  if (!about || about.kind !== 'Minigame') throw new Error('窗口没开成');
  return about.game;
}

function pointsOf(g: Game, p: Entity): number {
  return g.app.world.get(p, Points)!.points;
}

describe('游乐场窗口', () => {
  it('踩到游乐场：这一趟玩哪一款、布局种子都由规则层定下（同种子可复现）', () => {
    const g = makeGame(7n);
    const w = g.app.world;
    const p0 = openArcade(g);

    const rng = new Rng(7n);
    const expectedGame = MINIGAME_KINDS[rng.pickMinigame(0, MINIGAME_KINDS.length - 1)]!;
    const expectedSeed = rng.arcadeSeed();
    expect(dealt(g)).toBe(expectedGame);
    expect(w.res(ArcadeDeal).seed).toBe(expectedSeed);
    expect(w.res(PendingDecision).active()?.[0]).toBe(p0);
  });

  it('不玩了（Acknowledge）关窗、一分不发、回合照常走', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = openArcade(g);

    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g, 2);
    expect(w.res(PendingDecision).active()).toBeUndefined();
    expect(g.ev.of(Msg.MinigameScore)).toEqual([]);
    expect(pointsOf(g, p0)).toBe(0);
  });
});

describe('成绩换点券', () => {
  it('窗口前报成绩：按表付点券、发凭据、关窗', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = openArcade(g);
    const game = dealt(g);
    const payout = w.res(GameRules).payoutOf(game);

    w.send(Msg.MinigameResult, { player: p0, game, score: 7, awarded: true });
    step(g);

    const expected = payout.perScore * Math.min(7, payout.perfect);
    expect(pointsOf(g, p0)).toBe(expected);
    expect(g.ev.of(Msg.PointsChanged)).toEqual([{ player: p0, delta: expected, balance: expected }]);
    expect(g.ev.of(Msg.MinigameScore)).toEqual([
      { player: p0, game, score: 7, points: expected, awarded: true },
    ]);
    expect(w.res(PendingDecision).active()).toBeUndefined();
    // 点券是另一套账：小游戏一分现金都不动
    expect(g.ev.of(Msg.CashChanged)).toEqual([]);
  });

  it('超过满分按满分付（成绩不能刷点券）', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = openArcade(g);
    const game = dealt(g);
    const payout = w.res(GameRules).payoutOf(game);

    w.send(Msg.MinigameResult, { player: p0, game, score: payout.perfect * 5 + 3, awarded: true });
    step(g);
    expect(pointsOf(g, p0)).toBe(payout.perScore * payout.perfect);
  });

  it('0 分不发 PointsChanged，但凭据照留（「玩过、没给钱」与「什么都没发生」不同）', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = openArcade(g);
    const game = dealt(g);

    w.send(Msg.MinigameResult, { player: p0, game, score: 0, awarded: true });
    step(g);
    expect(g.ev.of(Msg.PointsChanged)).toEqual([]);
    expect(g.ev.of(Msg.MinigameScore)).toEqual([
      { player: p0, game, score: 0, points: 0, awarded: true },
    ]);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('窗口挂的是 A、报的是 B：被拒，窗口还在', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = openArcade(g);
    const game = dealt(g);
    const other = MINIGAME_KINDS.find((k) => k !== game)!;

    w.send(Msg.MinigameResult, { player: p0, game: other, score: 10, awarded: true });
    step(g);
    expect(g.ev.of(Msg.MinigameScore)).toEqual([]);
    expect(pointsOf(g, p0)).toBe(0);
    expect(w.res(PendingDecision).active()?.[1]).toEqual({ kind: 'Minigame', game });
  });

  it('不在游乐场却要求发钱：被拒；练习局（awarded=false）只记凭据', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    // 成绩系统只在 WaitDecision 里跑；这里没有窗口，但相位摆在那里（主菜单练习同形）
    setPhase(w, 'WaitDecision');
    step(g);

    w.send(Msg.MinigameResult, { player: p0, game: 'penguin_dig', score: 4, awarded: true });
    step(g);
    expect(g.ev.of(Msg.MinigameScore)).toEqual([]);

    w.send(Msg.MinigameResult, { player: p0, game: 'penguin_dig', score: 4, awarded: false });
    step(g);
    expect(g.ev.of(Msg.MinigameScore)).toEqual([
      { player: p0, game: 'penguin_dig', score: 4, points: 0, awarded: false },
    ]);
    expect(pointsOf(g, p0)).toBe(0);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });
});

describe('定价表', () => {
  it('三档上限压在同一个量级（踩到哪一种不该是抽奖）', () => {
    const rules = new GameRules();
    const bests = MINIGAME_KINDS.map((k) => {
      const p = rules.payoutOf(k);
      return p.perScore * p.perfect;
    });
    expect(Math.max(...bests)).toBeLessThanOrEqual(Math.min(...bests) * 2);
    expect(Math.max(...bests)).toBeGreaterThanOrEqual(50);
  });

  it('布局种子跟着种子走：同种子同一手、换种子换一手', () => {
    const deal = (seed: bigint): [number, bigint] => {
      const rng = new Rng(seed);
      return [rng.pickMinigame(0, MINIGAME_KINDS.length - 1), rng.arcadeSeed()];
    };
    expect(deal(11n)).toEqual(deal(11n));
    expect(deal(11n)).not.toEqual(deal(12n));
  });
});
