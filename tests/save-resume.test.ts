/** P15b：读档装配 —— 存下来的世界能原样放回去，并接着跑出同一条轨迹。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { AI_PROFILES, Controller } from '../src/core/game/ai';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate } from '../src/core/game/calendar';
import { Possession } from '../src/core/game/gods';
import { BuildingLevel, Facility, LandTag, Mortgaged, Owner, RentLedger } from '../src/core/game/land';
import { phase } from '../src/core/game/phase';
import { resumeGame } from '../src/core/game/resume';
import {
  Bankrupt,
  Detention,
  Insured,
  MoveCap,
  StaySentence,
} from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { canSave, captureSnapshot, type GameSnapshot } from '../src/core/game/snapshot';
import { LandStatusCell } from '../src/core/game/status';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

interface Game {
  app: App;
  board: BoardDef;
  handles: GameHandles;
  world: World;
}

function newWorld(board: BoardDef): App {
  void board;
  const app = new App();
  installCore(app);
  return app;
}

function makeGame(seed = 7n): Game {
  const board = loadBoard('prototype');
  const app = newWorld(board);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    epoch: new GameDate(2048, 1, 2),
  });
  return { app, board, handles, world: app.world };
}

function driveToWaitRoll(app: App): void {
  for (let i = 0; i < 200; i++) {
    if (phase(app.world) === 'WaitRoll') return;
    app.update(1 / 60);
  }
  throw new Error('开局没有走到 WaitRoll');
}

function text(snap: GameSnapshot): string {
  return JSON.stringify(snap);
}

describe('P15b 读档装配', () => {
  it('存档装回去再捕获，逐字节等于原档', () => {
    const a = makeGame();
    const snap = JSON.parse(text(captureSnapshot(a.world))) as GameSnapshot;

    const app = newWorld(a.board);
    resumeGame(app.world, { board: a.board }, snap);

    expect(text(captureSnapshot(app.world))).toBe(text(snap));
    expect(phase(app.world)).toBe('WaitRoll');
    expect(canSave(app.world)).toBeUndefined();
  });

  it('读档之后接着跑，与没读档的那一局同一条轨迹', () => {
    const a = makeGame();
    driveToWaitRoll(a.app);
    const snap = JSON.parse(text(captureSnapshot(a.world))) as GameSnapshot;

    const app = newWorld(a.board);
    const resumed = resumeGame(app.world, { board: a.board }, snap);

    // 存档点是真人回合；两边都换成同一个 AI 才跑得下去（这条改在存档之后发生，不影响快照）
    const p0 = a.handles.players[0]!;
    a.world.set(p0, Controller.ai(AI_PROFILES.PLAIN));
    const q0 = resumed.players[0]!;
    app.world.set(q0, Controller.ai(AI_PROFILES.PLAIN));

    for (let i = 0; i < 60; i++) {
      a.app.update(1 / 60);
      app.update(1 / 60);
    }

    expect(text(captureSnapshot(app.world))).toBe(text(captureSnapshot(a.world)));
  });

  it('快照里没有的计时与状态会被读档摘掉（不是只往上叠）', () => {
    const a = makeGame();
    const p0 = a.handles.players[0]!;
    a.world.set(p0, new StaySentence(2));
    a.world.set(p0, new MoveCap(3));
    a.world.set(p0, new Detention('Hospital', { kind: 'Turns', n: 4 }));
    a.world.set(p0, new Insured('平安', 5, 500));
    a.world.set(p0, new Possession('BigRich', 5));
    a.world.set(p0, new Bankrupt());
    const [landE] = a.world.q1(LandTag)[0]!;
    a.world.set(landE, new LandStatusCell('Sealed', 2));
    const snap = JSON.parse(text(captureSnapshot(a.world))) as GameSnapshot;

    const app = newWorld(a.board);
    const armed = resumeGame(app.world, { board: a.board }, snap);
    const armed0 = armed.players[0]!;
    expect(app.world.has(armed0, StaySentence)).toBe(true);
    expect(app.world.has(armed0, MoveCap)).toBe(true);
    expect(app.world.has(armed0, Detention)).toBe(true);
    expect(app.world.has(armed0, Insured)).toBe(true);
    expect(app.world.has(armed0, Possession)).toBe(true);
    expect(app.world.has(armed0, Bankrupt)).toBe(true);

    // 把来源世界上的这些可选件摘掉，再存一份干净的；读档不能把旧的那份留在身上
    a.world.remove(p0, StaySentence);
    a.world.remove(p0, MoveCap);
    a.world.remove(p0, Detention);
    a.world.remove(p0, Insured);
    a.world.remove(p0, Possession);
    a.world.remove(p0, Bankrupt);
    a.world.remove(landE, LandStatusCell);
    const clean = JSON.parse(text(captureSnapshot(a.world))) as GameSnapshot;

    const b = newWorld(a.board);
    const resumed = resumeGame(b.world, { board: a.board }, clean);
    const r0 = resumed.players[0]!;
    expect(b.world.has(r0, StaySentence)).toBe(false);
    expect(b.world.has(r0, MoveCap)).toBe(false);
    expect(b.world.has(r0, Detention)).toBe(false);
    expect(b.world.has(r0, Insured)).toBe(false);
    expect(b.world.has(r0, Possession)).toBe(false);
    expect(b.world.has(r0, Bankrupt)).toBe(false);
    const landE2 = b.world.res(ActiveBoard).lands.get(clean.lands[0]!.id)!;
    expect(b.world.has(landE2, LandStatusCell)).toBe(false);
  });

  it('地块归属、等级、抵押、设施与状态都从快照回来', () => {
    const a = makeGame();
    const [e, tag] = a.world.q1(LandTag)[0]!;
    a.world.get(e, Owner)!.id = 1;
    a.world.get(e, BuildingLevel)!.level = 3;
    a.world.get(e, Mortgaged)!.proceeds = 800;
    a.world.get(e, RentLedger)!.times = 2;
    a.world.set(e, new Facility('hotel'));
    a.world.set(e, new LandStatusCell('PriceHike', 4));
    const snap = captureSnapshot(a.world);
    expect(snap.lands.find((l) => l.id === tag.id)).toEqual({
      id: tag.id,
      owner: 1,
      level: 3,
      mortgage: 800,
      rentTimes: 2,
      facility: 'hotel',
      plotKind: 0,
      status: { kind: 'PriceHike', daysLeft: 4 },
    });

    const app = newWorld(a.board);
    resumeGame(app.world, { board: a.board }, snap);
    const e2 = app.world.res(ActiveBoard).lands.get(tag.id)!;
    expect(app.world.get(e2, Owner)?.id).toBe(1);
    expect(app.world.get(e2, BuildingLevel)?.level).toBe(3);
    expect(app.world.get(e2, Mortgaged)?.proceeds).toBe(800);
    expect(app.world.get(e2, RentLedger)?.times).toBe(2);
    expect(app.world.get(e2, Facility)?.kind).toBe('hotel');
    expect(app.world.get(e2, LandStatusCell)).toEqual(new LandStatusCell('PriceHike', 4));
  });
});
