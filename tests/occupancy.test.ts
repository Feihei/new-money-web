/** 道具与路面放置物（P5）：五条验收各一条，外加闸门与宝箱口径。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { CardSet } from '../src/core/game/cards';
import { Inventory, ITEM_LABEL, ITEM_KINDS, type ItemKind } from '../src/core/game/items';
import { BuildingLevel, Owner } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/pending';
import { Msg } from '../src/core/game/msgs';
import {
  BOMB_STEPS,
  occupancyOnTile,
  Occupancy,
  placeDenied,
  PLACE_DENY_LABEL,
  triggerOf,
  TRIGGER_OF,
} from '../src/core/game/occupancy';
import { phase } from '../src/core/game/phase';
import { Detention, Heading, Mount, MoveCap, TokenPosition } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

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
  for (const t of [
    Msg.TileStepped,
    Msg.DiceRolled,
    Msg.PlayerArrived,
    Msg.WalkHalted,
    Msg.ItemPlaced,
    Msg.ChestOpened,
    Msg.BombTransferred,
    Msg.MountChanged,
    Msg.PlayerDetained,
    Msg.BuyOffered,
    Msg.RemoteDiceUsed,
    Msg.CashChanged,
  ]) {
    ev.track(t);
  }
  // 开局宝箱走随机子流：本文件的用例自己摆放置物，先清场让坐标确定
  for (const [e] of app.world.q1(Occupancy)) app.world.despawn(e);
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

function waitRoll(g: Game): void {
  for (let i = 0; i < 6 && phase(g.app.world) !== 'WaitRoll'; i++) step(g);
  expect(phase(g.app.world)).toBe('WaitRoll');
}

function pose(g: Game, player: Entity, tile: number, heading: 'Forward' | 'Backward' = 'Forward'): void {
  g.app.world.get(player, TokenPosition)!.tile = tile;
  g.app.world.get(player, Heading)!.value = heading;
}

function give(g: Game, player: Entity, item: ItemKind, n = 1): void {
  const inv = g.app.world.get(player, Inventory);
  if (!inv) throw new Error('玩家没有道具栏');
  inv.gain(item, n);
}

function place(g: Game, player: Entity, item: ItemKind, tile: number): void {
  g.app.world.send(Msg.PlaceItemRequested, { player, item, tile });
  step(g);
}

function roll(g: Game, player: Entity): void {
  g.app.world.send(Msg.RequestRoll, { player, dice: 0 });
  step(g, 3);
}

function remote(g: Game, player: Entity, steps: number): void {
  g.app.world.send(Msg.RequestRemoteDice, { player, steps });
  step(g, 3);
}

/** 把回合推下去，直到指定玩家进入 `WaitRoll`（落格窗口一律「办完 / 不买」）。 */
function untilWaitRoll(g: Game, player: Entity): void {
  for (let i = 0; i < 400; i++) {
    const w = g.app.world;
    const ph = phase(w);
    if (ph === 'WaitRoll' && g.order.current() === player) return;
    if (ph === 'WaitRoll') {
      w.send(Msg.RequestRoll, { player: g.order.current()!, dice: 0 });
    } else if (ph === 'WaitDecision') {
      const active = w.res(PendingDecision).active();
      if (active) {
        const [asked, about] = active;
        const action = about.kind === 'Buy' || about.kind === 'Upgrade' ? 'Decline' : 'Acknowledge';
        w.send(Msg.DecisionChosen, { player: asked, action });
      }
    }
    step(g);
  }
  throw new Error(`没有等到玩家 ${player} 的 WaitRoll`);
}

const tileOf = (g: Game, p: Entity): number => g.app.world.get(p, TokenPosition)!.tile;
const detentionOf = (g: Game, p: Entity): Detention | undefined => g.app.world.get(p, Detention);

describe('道具栏', () => {
  it('按种类堆叠；不够时一个都不扣；空种类从清单消失', () => {
    const inv = new Inventory();
    expect(inv.isEmpty()).toBe(true);
    expect(inv.gain('Mine', 2)).toBe(2);
    expect(inv.gain('Mine', 3)).toBe(5);
    expect(inv.spend('Mine', 2)).toBe(true);
    expect(inv.count('Mine')).toBe(3);
    expect(inv.spend('Mine', 4)).toBe(false);
    expect(inv.count('Mine')).toBe(3);
    expect(inv.spend('Mine', 3)).toBe(true);
    expect(inv.holds('Mine')).toBe(false);
    expect(inv.entries()).toEqual([]);
  });

  it('开局送六种基础道具（各 1 个）；13 种道具都有名有价', () => {
    const start = Inventory.starting();
    expect(start.count('Roadblock')).toBe(1);
    expect(start.entries()).toEqual([
      ['RobotDoll', 1],
      ['Roadblock', 1],
      ['Mine', 1],
      ['TimeBomb', 1],
      ['RemoteDice', 1],
      ['RobotWorker', 1],
    ]);
    for (const kind of ITEM_KINDS) expect(ITEM_LABEL[kind].length).toBeGreaterThan(0);
  });
});

describe('放置物口径', () => {
  it('五种放置物逐格表态：路障/地雷/炸弹/恶犬经过触发，宝箱落脚才有', () => {
    expect(TRIGGER_OF.Roadblock).toBe('Pass');
    expect(TRIGGER_OF.Mine).toBe('Pass');
    expect(TRIGGER_OF.TimeBomb).toBe('Pass');
    expect(TRIGGER_OF.Dog).toBe('Pass');
    expect(TRIGGER_OF.Chest).toBe('Land');
    expect(triggerOf('Chest')).toBe('Land');
  });

  it('拒绝的每一句都不一样，且判据顺序固定', () => {
    expect(placeDenied('RemoteDice', 1, true, false, false)).toBe('NotPlaceable');
    expect(placeDenied('Mine', 0, true, false, false)).toBe('NotHeld');
    expect(placeDenied('Mine', 1, false, false, false)).toBe('NoSuchTile');
    expect(placeDenied('Mine', 1, true, true, false)).toBe('Occupied');
    expect(placeDenied('Mine', 1, true, false, true)).toBe('SomebodyThere');
    expect(placeDenied('Mine', 1, true, false, false)).toBeUndefined();
    const words = Object.values(PLACE_DENY_LABEL);
    expect(new Set(words).size).toBe(words.length);
    expect(words.every((w) => w.length > 0)).toBe(true);
  });

  it('一格一件：同帧两条请求只落一件，被拒的那件不扣道具', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    w.get(p0, Inventory)!.clearAll();
    give(g, p0, 'Mine', 2);

    w.send(Msg.PlaceItemRequested, { player: p0, item: 'Mine', tile: 3 });
    w.send(Msg.PlaceItemRequested, { player: p0, item: 'Mine', tile: 3 });
    step(g);

    expect(g.ev.of(Msg.ItemPlaced).length).toBe(1);
    expect(w.get(p0, Inventory)!.count('Mine')).toBe(1);
    expect(occupancyOnTile(w, 3)?.[1].kind).toBe('Mine');
  });

  it('有人的格子放不了；越界格放不了', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    pose(g, p0, 0);
    pose(g, p1, 5);

    place(g, p0, 'Roadblock', 5);
    place(g, p0, 'Roadblock', 99);
    expect(g.ev.of(Msg.ItemPlaced)).toEqual([]);
    expect(w.get(p0, Inventory)!.count('Roadblock')).toBe(1);
  });
});

describe('路障', () => {
  it('挡一次即消失：截断剩余步数、走到路障格停下，DiceRolled.steps 仍是骰面（含放置者自己）', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    give(g, p0, 'RemoteDice');

    // 2 号格是监狱接入点，P12 起站着四位恶人（放不了）—— 换一格干净的路面
    const at = [3, 4, 5].find((t) => occupancyOnTile(w, t) === undefined)!;
    place(g, p0, 'Roadblock', at);
    expect(g.ev.of(Msg.ItemPlaced)).toEqual([{ player: p0, item: 'Roadblock', tile: at }]);
    remote(g, p0, 5);

    // 路障格保留到这一脚：后面的 3 格一步都不走；拦完就散
    expect(tileOf(g, p0)).toBe(at);
    expect(g.ev.of(Msg.DiceRolled)[0]!.steps).toBe(5);
    expect(g.ev.of(Msg.DiceRolled)[0]!.to).toBe(5);
    expect(g.ev.of(Msg.TileStepped).map((s) => s.tile)).toEqual(
      Array.from({ length: at }, (_, i) => i + 1),
    );
    expect(occupancyOnTile(w, at)).toBeUndefined();
  });

  it('拦下第一个人之后就散了：第二个人再走到那一格不再停下', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    pose(g, p0, 0);
    pose(g, p1, 0);

    const at = 1; // 南京路：干净路面，落格只会弹买地报价
    place(g, p0, 'Roadblock', at);
    give(g, p0, 'RemoteDice');
    remote(g, p0, 5);
    expect(tileOf(g, p0)).toBe(at);
    expect(occupancyOnTile(w, at)).toBeUndefined();

    untilWaitRoll(g, p1);
    give(g, p1, 'RemoteDice');
    remote(g, p1, 6);
    // 路障已经散了：P1 一路走到 6 号格，不在 1 号停下
    expect(tileOf(g, p1)).toBe(6);
  });
});

describe('地雷与恶犬', () => {
  it('踩地雷：住院 3 天、载具被毁、地雷消耗；放置者自己踩也炸', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    w.set(p0, new Mount('Bike'));
    w.get(p0, Inventory)!.clearAll();
    give(g, p0, 'RemoteDice');
    give(g, p0, 'Mine');

    place(g, p0, 'Mine', 1);
    expect(w.get(p0, Inventory)!.holds('Mine')).toBe(false);
    remote(g, p0, 3);

    const halt = g.ev.of(Msg.WalkHalted);
    expect(halt).toEqual([{ player: p0, tile: 1, cause: 'Mine' }]);
    expect(g.ev.of(Msg.PlayerArrived)).toEqual([]);
    // 中断那一格不结算；人被挪到医院的死胡同接入点
    expect(tileOf(g, p0)).toBe(g.board.branchJunction('hospital')!.id);
    expect(detentionOf(g, p0)?.place).toBe('Hospital');
    expect(detentionOf(g, p0)?.term).toEqual({ kind: 'Turns', n: 3 });
    expect(w.get(p0, Mount)!.value).toBe('Foot');
    expect(g.ev.of(Msg.MountChanged)).toEqual([{ player: p0, mount: 'Foot' }]);
    expect(occupancyOnTile(w, 1)).toBeUndefined();
  });

  it('步行撞恶犬被咬住院、狗咬完离开；开车把它撞飞', () => {
    const walked = makeGame();
    {
      const w = walked.app.world;
      waitRoll(walked);
      const p0 = walked.order.current()!;
      pose(walked, p0, 0);
      give(walked, p0, 'RemoteDice');
      w.spawn(Occupancy.onTile('Dog', 1));
      remote(walked, p0, 2);
      expect(walked.ev.of(Msg.WalkHalted)[0]?.cause).toBe('Dog');
      expect(detentionOf(walked, p0)?.term).toEqual({ kind: 'Turns', n: 3 });
      expect(occupancyOnTile(w, 1)).toBeUndefined();
    }

    const driven = makeGame(9n);
    {
      const w = driven.app.world;
      waitRoll(driven);
      const p0 = driven.order.current()!;
      pose(driven, p0, 0);
      w.set(p0, new Mount('Car'));
      give(driven, p0, 'RemoteDice');
      w.spawn(Occupancy.onTile('Dog', 1));
      remote(driven, p0, 2);
      expect(driven.ev.of(Msg.WalkHalted)).toEqual([]);
      expect(detentionOf(driven, p0)).toBeUndefined();
      expect(occupancyOnTile(w, 1)).toBeUndefined();
      expect(tileOf(driven, p0)).toBe(2);
    }
  });
});

describe('定时炸弹', () => {
  it('拾取即第 1 步，之后每走一步减一', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    give(g, p0, 'RemoteDice');
    give(g, p0, 'TimeBomb');

    place(g, p0, 'TimeBomb', 1);
    remote(g, p0, 3);

    const found = w.q1(Occupancy).find(([, occ]) => occ.kind === 'TimeBomb');
    expect(found?.[1].at).toEqual({ kind: 'Carried', by: p0, stepsLeft: BOMB_STEPS - 3 });
    expect(tileOf(g, p0)).toBe(3);
  });

  it('走满 38 步爆炸：当格住院 5 天、当格建筑降 1 级、所有权不动', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    const pid = w.res(Ledger).idOf(p0)!;
    pose(g, p0, 0);
    give(g, p0, 'RemoteDice');

    // 炸弹只剩最后一步；1 号地（格 1）有主、Lv3
    w.spawn(new Occupancy('TimeBomb', { kind: 'Carried', by: p0, stepsLeft: 1 }));
    const land = w.res(ActiveBoard).lands.get(0)!;
    w.get(land, Owner)!.id = pid;
    w.get(land, BuildingLevel)!.level = 3;

    remote(g, p0, 2);

    expect(g.ev.of(Msg.WalkHalted)).toEqual([{ player: p0, tile: 1, cause: 'TimeBomb' }]);
    expect(g.ev.of(Msg.BuyOffered)).toEqual([]); // 中断不是到站，那一格不结算
    expect(detentionOf(g, p0)?.place).toBe('Hospital');
    expect(detentionOf(g, p0)?.term).toEqual({ kind: 'Turns', n: 5 });
    expect(w.get(land, BuildingLevel)!.level).toBe(2);
    expect(w.get(land, Owner)!.id).toBe(pid);
  });

  it('相遇时转让给同格的另一个人，步数不重置', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    pose(g, p0, 0);
    pose(g, p1, 1);
    give(g, p0, 'RemoteDice');
    w.spawn(new Occupancy('TimeBomb', { kind: 'Carried', by: p0, stepsLeft: 5 }));

    remote(g, p0, 1);

    expect(g.ev.of(Msg.BombTransferred)).toEqual([
      { from: p0, to: p1, tile: 1, stepsLeft: 4 },
    ]);
    const bomb = w.q1(Occupancy).find(([, occ]) => occ.kind === 'TimeBomb');
    expect(bomb?.[1].at).toEqual({ kind: 'Carried', by: p1, stepsLeft: 4 });
  });
});

describe('宝箱', () => {
  it('落脚才开箱；路过不给', () => {
    const passed = makeGame();
    {
      const w = passed.app.world;
      waitRoll(passed);
      const p0 = passed.order.current()!;
      pose(passed, p0, 0);
      give(passed, p0, 'RemoteDice');
      w.spawn(Occupancy.onTile('Chest', 1));
      remote(passed, p0, 2);
      expect(passed.ev.of(Msg.ChestOpened)).toEqual([]);
      expect(occupancyOnTile(w, 1)?.[1].kind).toBe('Chest');
    }

    const landed = makeGame(9n);
    {
      const w = landed.app.world;
      waitRoll(landed);
      const p0 = landed.order.current()!;
      pose(landed, p0, 0);
      const base = w.get(p0, Inventory)!.entries().reduce((a, [, n]) => a + n, 0);
      give(landed, p0, 'RemoteDice');
      w.spawn(Occupancy.onTile('Chest', 2));
      remote(landed, p0, 2);
      const opened = landed.ev.of(Msg.ChestOpened);
      expect(opened.length).toBe(1);
      expect(opened[0]!.tile).toBe(2);
      // 遥控骰子花掉 1 个、宝箱进 1 个：总数回到起点 + 1
      expect(w.get(p0, Inventory)!.entries().reduce((a, [, n]) => a + n, 0)).toBe(base + 1);
      expect(occupancyOnTile(w, 2)).toBeUndefined();
    }
  });
});

describe('遥控骰子与乌龟', () => {
  it('遥控骰子定步数并扣道具；乌龟计时者掷 5 只走 1 格，而 steps 仍是 5', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    w.get(p0, Inventory)!.clearAll();
    give(g, p0, 'RemoteDice');
    w.set(p0, new MoveCap(3));

    remote(g, p0, 5);

    expect(g.ev.of(Msg.RemoteDiceUsed)).toEqual([{ player: p0, steps: 5 }]);
    expect(w.get(p0, Inventory)!.holds('RemoteDice')).toBe(false);
    expect(tileOf(g, p0)).toBe(1);
    expect(g.ev.of(Msg.DiceRolled)[0]!.steps).toBe(5);
    expect(g.ev.of(Msg.DiceRolled)[0]!.to).toBe(5);
    expect(w.get(p0, MoveCap)!.turnsLeft).toBe(2);
  });

  it('没有遥控骰子时不受理；步数越界也不扣', () => {
    const g = makeGame();
    const w = g.app.world;
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    w.get(p0, Inventory)!.clearAll();

    remote(g, p0, 3);
    expect(g.ev.of(Msg.DiceRolled)).toEqual([]);
    expect(tileOf(g, p0)).toBe(0);

    give(g, p0, 'RemoteDice');
    remote(g, p0, 99);
    expect(w.get(p0, Inventory)!.count('RemoteDice')).toBe(1);
    expect(g.ev.of(Msg.DiceRolled)).toEqual([]);
  });
});
