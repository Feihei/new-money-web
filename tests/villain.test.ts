/**
 * 四大恶人（villain.ts，P12）：载体、保释双价、四种出场/路过行为、轮转与回笼。
 *
 * 验收读世界：谁的钱、谁的卡、哪块地、轮转表里有谁 —— 不看日志。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { CardSet, ItemCards } from '../src/core/game/cards';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { Hand } from '../src/core/game/hand';
import { Inventory, ITEM_KINDS } from '../src/core/game/items';
import { BuildingLevel, Owner, RentLedger } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/pending';
import { Msg } from '../src/core/game/msgs';
import { Occupancy, settleLandingOccupancySystem } from '../src/core/game/occupancy';
import { TurnOrder } from '../src/core/game/order';
import { setPhase } from '../src/core/game/phase';
import {
  BankBalance,
  Detention,
  Hired,
  PlayerTag,
  Points,
  StaySentence,
  TokenPosition,
  VILLAIN_KINDS,
  Villain,
  WalkQueue,
} from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { setLandStatus } from '../src/core/game/status';
import { thiefDeliverSystem, villainRotation, villainTurnSystem } from '../src/core/game/villain';
import { walkStepSystem, WalkClock } from '../src/core/game/walk';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));
const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
}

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
    setup: {
      players: [
        { name: '姬百年', color: [1.0, 0.3, 0.3] },
        { name: '范一文', color: [0.3, 0.5, 1.0] },
        { name: '钱多多', color: [0.3, 0.85, 0.4] },
        { name: '赵四', color: [0.95, 0.75, 0.2] },
      ],
    },
  });
  return { app, board, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) g.app.update();
}

function msgs<T>(w: World, type: MessageType<T>): T[] {
  return w.messages.read(type, 0)[0] as T[];
}

function fakeReader(w: World) {
  return { read: (t: never) => w.messages.read(t, 0)[0] } as never;
}

/** 直接办一次保释雇佣（绕开窗口，与 bail.ts 成交那一支同一组三件事）。 */
function hire(g: Game, employer: Entity, kind: (typeof VILLAIN_KINDS)[number]): Entity {
  const w = g.app.world;
  const villain = w.q1(Villain).find(([, v]) => v.kind === kind)![0];
  w.remove(villain, Detention);
  w.set(villain, new Hired(employer));
  g.order.insertAfter(employer, villain);
  w.send(Msg.VillainHired, { villain, employer, kind });
  step(g);
  return villain;
}

/** 让恶人做事但别让他抢走回合（行为系统不读轮转）。 */
function takeOutOfOrder(g: Game, villain: Entity): void {
  g.order.remove(villain);
}

function cash(g: Game, e: Entity): number {
  return g.app.world.res(Ledger).balance(e);
}

function own(g: Game, land: number, owner: number | null, level = 0): void {
  const e = g.app.world.res(ActiveBoard).lands.get(land)!;
  g.app.world.get(e, Owner)!.id = owner;
  g.app.world.get(e, BuildingLevel)!.level = level;
}

describe('载体', () => {
  it('开局四人关在监狱、位置在接入点、不进轮转', () => {
    const g = makeGame();
    const w = g.app.world;
    expect(g.villains).toHaveLength(4);
    expect(w.q1(Villain).map(([, v]) => v.kind).sort()).toEqual([...VILLAIN_KINDS].sort());
    for (const v of g.villains) {
      expect(w.get(v, Detention)?.place).toBe('Jail');
      expect(w.get(v, Detention)?.term.kind).toBe('UntilBailed');
      expect(w.has(v, PlayerTag)).toBe(false);
      expect(g.order.order).not.toContain(v);
    }
    const junction = g.board.branchJunction('jail')!.id;
    for (const v of g.villains) expect(w.get(v, TokenPosition)!.tile).toBe(junction);
  });

  it('保释双价：恶人 300；成交后挂在雇主下一位', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const villain = g.villains[0]!;
    w.get(employer, Points)!.points = 300;
    w.res(PendingDecision).offer(employer, { kind: 'Bail', place: 'Jail' });

    w.send(Msg.BailRequested, { player: employer, target: villain });
    step(g);

    expect(w.get(employer, Points)!.points).toBe(0);
    expect(w.get(villain, Detention)).toBeUndefined();
    expect(w.get(villain, Hired)?.employer).toBe(employer);
    const at = g.order.order.indexOf(employer);
    expect(g.order.order[at + 1]).toBe(villain);
    expect(msgs(w, Msg.VillainHired)).toHaveLength(1);
  });

  it('恶人回合：没被按住发掷骰，被按住发停留', () => {
    const g = makeGame();
    const w = g.app.world;
    const villain = g.villains[0]!;
    w.setRes(new TurnOrder([villain]));
    villainTurnSystem(w, fakeReader(w));
    expect(msgs(w, Msg.RequestRoll)).toEqual([{ player: villain, dice: 0 }]);
    w.set(villain, new StaySentence(2));
    villainTurnSystem(w, fakeReader(w));
    expect(msgs(w, Msg.RequestStay)).toEqual([{ player: villain }]);
  });
});

describe('出场行为', () => {
  it('强盗扫走全场存款的 20%，雇主自己也挨一刀', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const [p1, p2, p3] = g.players.filter((p) => p !== employer) as [Entity, Entity, Entity];
    w.get(employer, BankBalance)!.deposit = 300;
    w.get(p1, BankBalance)!.deposit = 1000;
    w.get(p2, BankBalance)!.deposit = 2000;
    w.get(p3, BankBalance)!.deposit = 500;

    hire(g, employer, 'Robber');

    expect(w.get(employer, BankBalance)!.deposit).toBe(240);
    expect(w.get(p1, BankBalance)!.deposit).toBe(800);
    expect(w.get(p2, BankBalance)!.deposit).toBe(1600);
    expect(w.get(p3, BankBalance)!.deposit).toBe(400);
    const robbed = msgs(w, Msg.DepositsRobbed)[0]!;
    expect(robbed.total).toBe(760);
    expect(robbed.victims).toHaveLength(4);
  });

  it('小偷偷走别人一半点券交给雇主；雇主自己不挨偷', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const [p1, p2] = g.players.filter((p) => p !== employer) as [Entity, Entity];
    w.get(employer, Points)!.points = 100;
    w.get(p1, Points)!.points = 1000;
    w.get(p2, Points)!.points = 500;

    hire(g, employer, 'Thief');

    expect(w.get(p1, Points)!.points).toBe(500);
    expect(w.get(p2, Points)!.points).toBe(250);
    expect(w.get(employer, Points)!.points).toBe(850);
    expect(msgs(w, Msg.PointsStolen)[0]!.victims).toHaveLength(2);
  });
});

describe('路过行为', () => {
  it('强盗擦过同格玩家，抢一张卡交给雇主', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const victim = g.players.find((p) => p !== employer)!;
    const robber = hire(g, employer, 'Robber');
    takeOutOfOrder(g, robber);

    const card = w.res(ItemCards).set.cards[0]!.id;
    w.get(victim, Hand)!.cards.push(card);
    w.get(robber, TokenPosition)!.tile = 7;
    w.get(victim, TokenPosition)!.tile = 7;

    w.send(Msg.TileStepped, { player: robber, tile: 7 });
    step(g);

    expect(w.get(victim, Hand)!.cards).not.toContain(card);
    expect(w.get(employer, Hand)!.cards).toContain(card);
    expect(msgs(w, Msg.CardSnatched)[0]!.card.id).toBe(card);
  });

  it('流氓向地主勒索地价，钱离开牌桌；封地不收', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const owner = g.players.find((p) => p !== employer)!;
    own(g, 0, g.app.world.res(Ledger).idOf(owner)!, 1);
    const hoodlum = hire(g, employer, 'Hoodlum');
    takeOutOfOrder(g, hoodlum);

    const tile = g.board.tilesBoundToLand(0)[0]!;
    const price = w.res(Ledger).landMarketPrice(0)!;
    const before = cash(g, owner);
    w.send(Msg.TileStepped, { player: hoodlum, tile });
    step(g);
    expect(before - cash(g, owner)).toBe(price);
    expect(msgs(w, Msg.TollExtorted)[0]!.amount).toBe(price);

    // 封地：同一次路过不再扣钱
    const sealed = cash(g, owner);
    setLandStatus(w, 0, 'Sealed', 3);
    w.send(Msg.TileStepped, { player: hoodlum, tile });
    step(g);
    expect(cash(g, owner)).toBe(sealed);
  });

  it('小偷穿路障、拆地雷、搬宝箱，赃物进雇主道具栏', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const thief = g.villains.find((v) => w.get(v, Villain)?.kind === 'Thief')!;
    w.remove(thief, Detention);
    w.set(thief, new Hired(employer));
    g.order.remove(thief);
    expect(w.get(thief, Hired)?.employer).toBe(employer);

    // 清掉开局宝箱，免得 3 号格叠着两只箱子
    for (const [e, occ] of w.q1(Occupancy)) if (occ.kind === 'Chest') w.despawn(e);
    w.spawn(Occupancy.onTile('Roadblock', 1));
    w.spawn(Occupancy.onTile('Mine', 2));
    w.spawn(Occupancy.onTile('Chest', 3));
    w.get(thief, WalkQueue)!.path = [1, 2, 3];
    w.get(thief, WalkQueue)!.done = 0;
    // `applyPlan` 在掷骰那一刻就把逻辑位置写到终点，走步只消费路径
    w.get(thief, TokenPosition)!.tile = 3;
    w.res(WalkClock).elapsed = 100;

    walkStepSystem(w, fakeReader(w));
    expect(msgs(w, Msg.WalkHalted)).toEqual([]);
    expect(msgs(w, Msg.TileStepped).map((m) => m.tile)).toEqual([1, 2, 3]);
    // walkStep 走完最后一步时自己发了 PlayerArrived；宝箱是落格触发
    settleLandingOccupancySystem(w, fakeReader(w));
    // 一次送货读完两条来源（走步的雷/路障 + 落格的宝箱），别让测试假读者把同一批再送一遍
    thiefDeliverSystem(w, fakeReader(w));

    expect(w.get(thief, TokenPosition)!.tile).toBe(3);
    const stolen = msgs(w, Msg.ItemThieved);
    expect(stolen).toHaveLength(3);
    expect(stolen.map((m) => m.item)).toEqual(
      expect.arrayContaining(['Roadblock', 'Mine']),
    );
    const bag = w.get(employer, Inventory)!;
    // 开局道具栏自带一只路障，赃物再叠一只；地雷至少一只
    expect(bag.count('Roadblock')).toBeGreaterThanOrEqual(2);
    expect(bag.count('Mine')).toBeGreaterThanOrEqual(1);
    expect(ITEM_KINDS.reduce((n, k) => n + bag.count(k), 0)).toBeGreaterThanOrEqual(3);
  });

  it('间谍把这笔租改付雇主：地主一分不收，收据写着雇主', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const payer = g.order.current()!;
    const owner = g.players.find((p) => p !== payer)!;
    const spyBoss = g.players.find((p) => p !== payer && p !== owner)!;
    own(g, 1, w.res(Ledger).idOf(owner)!, 1);
    const landEntity = w.res(ActiveBoard).lands.get(1)!;
    w.get(landEntity, RentLedger)!.times = 1;

    const spy = hire(g, spyBoss, 'Spy');
    takeOutOfOrder(g, spy);

    const tile = g.board.tilesBoundToLand(1)[0]!;
    w.get(payer, TokenPosition)!.tile = tile;
    setPhase(w, 'Landed');
    step(g);

    const rent = w.res(Ledger).rentOf(1);
    expect(rent).toBeGreaterThan(0);
    expect(cash(g, owner)).toBe(20_000);
    expect(cash(g, spyBoss)).toBe(20_000 + rent);
    const reroute = msgs(w, Msg.RentRerouted).at(-1)!;
    expect(reroute.employer).toBe(spyBoss);
    expect(reroute.amount).toBe(rent);
  });
});

describe('轮转', () => {
  it('雇主破产：恶人摘掉雇约、回笼、移出轮转', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const hoodlum = hire(g, employer, 'Hoodlum');
    expect(g.order.order).toContain(hoodlum);

    w.res(Ledger).bankrupt(employer, 0);
    villainRotation(w);

    expect(w.get(hoodlum, Hired)).toBeUndefined();
    expect(w.get(hoodlum, Detention)?.place).toBe('Jail');
    expect(g.order.order).not.toContain(hoodlum);
  });

  it('雇主还在但恶人进了笼：只摘轮转，雇约留着（下次保释再续）', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const thief = hire(g, employer, 'Thief');
    w.set(thief, new Detention('Hospital', { kind: 'UntilBailed' }));
    villainRotation(w);
    expect(g.order.order).not.toContain(thief);
    expect(w.get(thief, Hired)?.employer).toBe(employer);
  });

  it('健康的受雇恶人：轮转不碰他，还留在环上', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const employer = g.order.current()!;
    const hoodlum = hire(g, employer, 'Hoodlum');
    villainRotation(w);
    expect(g.order.order).toContain(hoodlum);
    expect(w.get(hoodlum, Hired)?.employer).toBe(employer);
    expect(w.get(hoodlum, Detention)).toBeUndefined();
  });
});
