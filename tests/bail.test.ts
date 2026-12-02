/** 保释（bail.ts）：花点券把别人从拘留场所放出来。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { bailAllowed, bailDenyLabel } from '../src/core/game/bail';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { PendingDecision, detain, heldAt } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { Detention, Points, TokenPosition, Villain } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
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

/** 演示盘 2 号格是监狱分支的接入点（汉口路，地产格）。 */
const JAIL_JUNCTION = 2;

function makeGame(): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    stocks: undefined,
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [Msg.PointsChanged, Msg.BailRequested, Msg.PlayerBailed, Msg.PlayerDetained]) {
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

/** 把当前回合玩家挪到接入点并推到 Landed，再拒掉地产报价，走到保释窗口。 */
function landAtJunction(g: Game): Entity {
  const w = g.app.world;
  const player = g.order.current()!;
  w.get(player, TokenPosition)!.tile = JAIL_JUNCTION;
  setPhase(w, 'WaitRoll');
  step(g);
  setPhase(w, 'Landed');
  step(g);
  const active = w.res(PendingDecision).active();
  expect(active?.[1].kind).toBe('Buy');
  w.send(Msg.DecisionChosen, { player, action: 'Decline' });
  step(g);
  return player;
}

describe('保释判据', () => {
  it('顺序是窗口 → 对象 → 钱，三种拒绝三句话', () => {
    expect(bailAllowed(false, 'Jail', 'Jail', 100, 30)).toBe('NoWindow');
    expect(bailAllowed(true, 'Jail', 'Hospital', 100, 30)).toBe('NotHeldHere');
    expect(bailAllowed(true, 'Jail', undefined, 100, 30)).toBe('NotHeldHere');
    expect(bailAllowed(true, 'Jail', 'Jail', 29, 30)).toBe('NoPoints');
    expect(bailAllowed(true, 'Jail', 'Jail', 30, 30)).toBeUndefined();
    const labels = ['NoWindow', 'NotHeldHere', 'NoPoints'].map((d) =>
      bailDenyLabel(d as 'NoWindow'),
    );
    expect(new Set(labels).size).toBe(3);
  });
});

describe('保释窗口', () => {
  it('接入点上有人关着：拒掉报价之后接着摆保释窗口', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    detain(w, p1, 'Jail', 3);
    // P12 起监狱里还关着四位恶人：接入点上「有人」不再等于「只有 p1」
    expect(heldAt(w, 'Jail')).toContain(p1);
    expect(heldAt(w, 'Jail')).toHaveLength(5);

    landAtJunction(g);
    expect(w.res(PendingDecision).active()).toEqual([p0, { kind: 'Bail', place: 'Jail' }]);
  });

  it('接入点没人关着：拒掉报价后直接收摊，不弹空窗口', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    // 清空开局就关着的四位恶人，还原「接入点空空如也」这一条前提
    for (const [v] of w.q1(Villain)) w.remove(v, Detention);
    landAtJunction(g);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });
});

describe('办保释', () => {
  it('扣点券、摘拘留、发凭据，窗口留着', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    detain(w, p1, 'Jail', 3);
    w.get(p0, Points)!.points = 100;
    landAtJunction(g);

    w.send(Msg.BailRequested, { player: p0, target: p1 });
    step(g);

    expect(w.get(p0, Points)!.points).toBe(70);
    expect(w.has(p1, Detention)).toBe(false);
    expect(w.get(p1, TokenPosition)!.tile).toBe(JAIL_JUNCTION);
    expect(g.ev.of(Msg.PlayerBailed)).toEqual([
      { player: p1, by: p0, place: 'Jail', points: 30, junction: JAIL_JUNCTION },
    ]);
    expect(g.ev.of(Msg.PointsChanged)).toEqual([{ player: p0, delta: -30, balance: 70 }]);
    // 窗口不随一笔保释关闭：还可以接着放别人，离开时才收
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('Bail');
  });

  it('点券不够：一分不扣、人不放、窗口照挂', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    detain(w, p1, 'Jail', 3);
    w.get(p0, Points)!.points = 29;
    landAtJunction(g);

    w.send(Msg.BailRequested, { player: p0, target: p1 });
    step(g);

    expect(w.get(p0, Points)!.points).toBe(29);
    expect(w.get(p1, Detention)!.place).toBe('Jail');
    expect(g.ev.of(Msg.PlayerBailed)).toEqual([]);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('Bail');
  });

  it('同一帧两条请求只收一份钱、只放一次人', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    detain(w, p1, 'Jail', 3);
    w.get(p0, Points)!.points = 100;
    landAtJunction(g);

    w.send(Msg.BailRequested, { player: p0, target: p1 });
    w.send(Msg.BailRequested, { player: p0, target: p1 });
    step(g);

    expect(w.get(p0, Points)!.points).toBe(70);
    expect(g.ev.of(Msg.PlayerBailed).length).toBe(1);
  });

  it('没站在窗口前的人发请求不算数', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    detain(w, p1, 'Jail', 3);
    w.get(p1, Points)!.points = 100;
    landAtJunction(g);

    // p1 身上有点券，但窗口挂的是 p0
    w.send(Msg.BailRequested, { player: p1, target: p1 });
    step(g);
    expect(w.get(p1, Detention)!.place).toBe('Jail');
    expect(w.get(p1, Points)!.points).toBe(100);
  });

  it('回答「离开」才关窗口，随后交还回合', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    detain(w, p1, 'Jail', 3);
    w.get(p0, Points)!.points = 100;
    landAtJunction(g);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });
});
