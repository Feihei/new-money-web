/** 神明附身（P6a）：身份表、上路与漫游、附身与离场、天数、对位不撞车。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { CardSet } from '../src/core/game/cards';
import {
  agePossession,
  attach,
  GOD_DAYS,
  GOD_LABEL,
  GOD_RIVAL,
  GODS,
  godOnTile,
  MAX_ON_BOARD,
  moneyCorrections,
  Possession,
  Presence,
  presenceOf,
  STARTING_GODS,
  type God,
} from '../src/core/game/gods';
import { Charge, Corrections } from '../src/core/game/charge';
import { Msg } from '../src/core/game/msgs';
import { Inventory } from '../src/core/game/items';
import { Hand } from '../src/core/game/hand';
import { Occupancy, occupancyOnTile } from '../src/core/game/occupancy';
import { PendingDecision } from '../src/core/game/pending';
import { phase } from '../src/core/game/phase';
import { Detention, Heading, StaySentence, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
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
    Msg.PlayerArrived,
    Msg.GodPossessed,
    Msg.GodLeft,
    Msg.GodAppeared,
    Msg.GodDeed,
    Msg.BuyOffered,
    Msg.RemoteDiceUsed,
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

function waitRoll(g: Game): void {
  for (let i = 0; i < 6 && phase(g.app.world) !== 'WaitRoll'; i++) step(g);
  expect(phase(g.app.world)).toBe('WaitRoll');
}

function pose(g: Game, player: Entity, tile: number): void {
  g.app.world.get(player, TokenPosition)!.tile = tile;
  g.app.world.get(player, Heading)!.value = 'Forward';
}

function give(g: Game, player: Entity, item: 'RemoteDice'): void {
  // 遥控骰子只为让步数确定；道具栏本身由 P5 保证存在
  g.app.world.get(player, Inventory)!.gain(item, 1);
}

function remote(g: Game, player: Entity, steps: number): void {
  g.app.world.send(Msg.RequestRemoteDice, { player, steps });
  step(g, 3);
}

/** 在 1 号格摆一位神，让当前玩家从 0 号格走一步踩上去；返回踩到的人和踩之前的手牌数。 */
function landOn(g: Game, god: God): { player: Entity; handBefore: number } {
  clearOccupancies(g);
  waitRoll(g);
  const player = g.order.current()!;
  const handBefore = g.app.world.get(player, Hand)!.len();
  pose(g, player, 0);
  give(g, player, 'RemoteDice');
  g.app.world.spawn(Occupancy.deity(god, 1));
  remote(g, player, 1);
  return { player, handBefore };
}

const cashOf = (g: Game, player: Entity): number => g.app.world.get(player, Wallet)!.cash;

const setCashOf = (g: Game, player: Entity, value: number): void => {
  g.app.world.get(player, Wallet)!.cash = value;
};

const ledgerOf = (g: Game): Ledger => new Ledger(g.app.world);

const rentQuote = (g: Game, payer: Entity, base = 5000): number =>
  ledgerOf(g).quoted({ kind: 'Rent', land: 0 }, payer, base);

const correctionsLen = (g: Game): number => g.app.world.res(Corrections).len();

function clearOccupancies(g: Game): void {
  for (const [e] of g.app.world.q1(Occupancy)) g.app.world.despawn(e);
}

function boardGods(g: Game): { god: God; tile: number }[] {
  const out: { god: God; tile: number }[] = [];
  for (const [, occ] of g.app.world.q1(Occupancy)) {
    const tile = occ.tile();
    if (occ.kind === 'God' && occ.god !== undefined && tile !== undefined) out.push({ god: occ.god, tile });
  }
  return out.sort((a, b) => a.tile - b.tile);
}

function answerDecision(g: Game): void {
  const w = g.app.world;
  const active = w.res(PendingDecision).active();
  if (!active) return;
  const [asked, about] = active;
  if (about.kind === 'Minigame') {
    w.send(Msg.MinigameResult, { player: asked, game: about.game, score: 0, awarded: true });
  } else if (
    about.kind === 'Bail' ||
    about.kind === 'BankTeller' ||
    about.kind === 'RemoteBuild' ||
    about.kind === 'Lottery'
  ) {
    w.send(Msg.DecisionChosen, { player: asked, action: 'Acknowledge' });
  } else {
    w.send(Msg.DecisionChosen, { player: asked, action: 'Decline' });
  }
}

/** 打一手「原地停留」，让回合从一个人走到下一个人（缺 `StaySentence` 时会超帧，由断言兜住）。 */
function playOneStayTurn(g: Game): void {
  const start = g.session.turnCount;
  for (let i = 0; i < 300; i++) {
    const w = g.app.world;
    if (w.res(GameSession).turnCount > start || phase(w) === 'Over') return;
    const ph = phase(w);
    if (ph === 'WaitRoll') {
      const cur = g.order.current();
      if (cur !== undefined) w.send(Msg.RequestStay, { player: cur });
    } else if (ph === 'WaitDecision') {
      answerDecision(g);
    }
    step(g);
  }
  throw new Error('回合没有结束：检查 StaySentence');
}

function stayForever(g: Game): void {
  for (const p of g.players) g.app.world.set(p, new StaySentence(999));
}

/** 走到 `target` 的下一次回合开始（`target` 当前回合已开始的话，等一整圈）。 */
function playUntilTurnOf(g: Game, target: Entity): void {
  for (let i = 0; i < 8; i++) {
    playOneStayTurn(g);
    if (g.order.current() === target) {
      // 让下一帧的 `TurnStart` 入口跑完（回合开始那一刻才扣神的天数）
      step(g, 2);
      return;
    }
  }
  throw new Error('等不到目标玩家的回合');
}

describe('神明身份表', () => {
  it('十二位、名字互异、每人一个天数；死神 13 天且不上街', () => {
    expect(GODS.length).toBe(12);
    expect(new Set(GODS.map((g) => GOD_LABEL[g])).size).toBe(GODS.length);
    for (const god of GODS) {
      expect(GOD_DAYS[god]).toBeGreaterThanOrEqual(1);
      expect(GOD_DAYS[god]).toBe(god === 'Death' ? 13 : 7);
    }
  });

  it('对位成对；土地公对恶犬；死神独行', () => {
    for (const god of GODS) {
      const rival = GOD_RIVAL[god];
      if (rival.kind === 'God') expect(GOD_RIVAL[rival.god]).toEqual({ kind: 'God', god });
      else if (rival.kind === 'Dog') expect(god).toBe('LandDeity');
      else expect(god).toBe('Death');
    }
  });

  it('在场快照两半都读：路上是哪位、身上是谁；池子挡住对位', () => {
    const onBoard = [Occupancy.deity('BigRich', 1), Occupancy.onTile('Dog', 2), Occupancy.onTile('Chest', 3)];
    const seen = Presence.observe(onBoard, ['SmallPoor']);
    expect(seen.gods).toEqual(['BigRich', 'SmallPoor']);
    expect(seen.dog).toBe(true);
    expect(seen.rivalTaken('SmallRich')).toBe(true);
    expect(seen.rivalTaken('LandDeity')).toBe(true);
    expect(seen.pool()).not.toContain('SmallRich');
    expect(seen.pool()).not.toContain('LandDeity');
    expect(seen.pool()).not.toContain('SmallPoor');
    expect(seen.pool()).not.toContain('Death');
    expect(seen.pool()).toContain('Angel');
  });
});

describe('上路', () => {
  it('开局放满两位、各占一格且不与宝箱重叠；同种子同刷出', () => {
    const a = makeGame();
    const first = boardGods(a);
    expect(first.length).toBe(STARTING_GODS);
    expect(new Set(first.map((x) => x.tile)).size).toBe(STARTING_GODS);
    const allTiles = a.app.world.q1(Occupancy).map(([, o]) => o.tile());
    expect(new Set(allTiles).size).toBe(allTiles.length);

    const b = makeGame();
    expect(boardGods(b)).toEqual(first);
  });

  it('补刷：一次至多一位、不超名额、不抽对位', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    w.set(p0, new Possession('SmallRich'));
    stayForever(g);

    for (let i = 0; i < 3; i++) playOneStayTurn(g);

    const appeared = g.ev.of(Msg.GodAppeared);
    // 断言一个随机世界的性质之前，先证明那个随机真的发生过
    expect(appeared.length).toBeGreaterThan(0);
    for (const entry of appeared) expect(entry.god).not.toBe('BigRich');
    expect(appeared.every((entry) => entry.god !== 'SmallRich')).toBe(true);
    expect(boardGods(g).length).toBeLessThanOrEqual(MAX_ON_BOARD);
  });
});

describe('附身', () => {
  it('踩到路上的神 → 上身、路上的实体消失', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    give(g, p0, 'RemoteDice');
    const godEntity = w.spawn(Occupancy.deity('BigFortune', 1));

    remote(g, p0, 1);

    expect(w.get(p0, Possession)).toMatchObject({ god: 'BigFortune', daysLeft: 7 });
    expect(g.ev.of(Msg.GodPossessed)).toEqual([
      { player: p0, god: 'BigFortune', days: 7, tile: 1, replaced: null },
    ]);
    expect(w.has(godEntity, Occupancy)).toBe(false);
    expect(godOnTile(w, 1)).toBeUndefined();
  });

  it('路过神那一格不附身（附身只由落脚触发）', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    give(g, p0, 'RemoteDice');
    w.spawn(Occupancy.deity('Angel', 1));

    remote(g, p0, 2);

    expect(w.get(p0, Possession)).toBeUndefined();
    expect(g.ev.of(Msg.GodPossessed)).toEqual([]);
    expect(godOnTile(w, 1)?.[1].god).toBe('Angel');
  });

  it('顶走：旧的那位留一条 Replaced 凭据，新的接上', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    give(g, p0, 'RemoteDice');
    w.set(p0, new Possession('SmallRich'));
    w.spawn(Occupancy.deity('Angel', 1));

    remote(g, p0, 1);

    expect(g.ev.of(Msg.GodLeft)).toEqual([{ player: p0, god: 'SmallRich', reason: 'Replaced' }]);
    expect(g.ev.of(Msg.GodPossessed)).toEqual([
      { player: p0, god: 'Angel', days: 7, tile: 1, replaced: 'SmallRich' },
    ]);
    expect(w.get(p0, Possession)!.god).toBe('Angel');
  });

  it('附身的人照样走：遥控骰子 2 点走两格', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    give(g, p0, 'RemoteDice');
    w.set(p0, new Possession('BigRich'));

    remote(g, p0, 2);

    expect(w.get(p0, TokenPosition)!.tile).toBe(2);
    expect(w.get(p0, Possession)!.god).toBe('BigRich');
  });
});

describe('天数与离场', () => {
  it('期满：最后一格服完的那一回合离场，留 Expired 凭据', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    stayForever(g);
    w.set(p0, new Possession('BigDoom'));
    w.get(p0, Possession)!.daysLeft = 1;

    playUntilTurnOf(g, p0);

    expect(w.get(p0, Possession)).toBeUndefined();
    expect(g.ev.of(Msg.GodLeft)).toEqual([{ player: p0, god: 'BigDoom', reason: 'Expired' }]);
  });

  it('拘留期间照老：他坐牢的回合，神的 7 天照样扣', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    stayForever(g);
    w.set(p0, new Possession('SmallRich'));
    w.get(p0, Possession)!.daysLeft = 5;
    w.set(p0, new Detention('Hospital', { kind: 'Turns', n: 2 }));

    playUntilTurnOf(g, p0);

    expect(w.get(p0, Possession)!.daysLeft).toBe(4);
    expect(w.get(p0, Detention)?.term).toEqual({ kind: 'Turns', n: 1 });
  });

  it('土地公期满 → 恶犬接位在他站的那一格', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 5);
    stayForever(g);
    w.set(p0, new Possession('LandDeity'));
    w.get(p0, Possession)!.daysLeft = 1;

    playUntilTurnOf(g, p0);
    step(g, 2);

    expect(w.get(p0, Possession)).toBeUndefined();
    expect(occupancyOnTile(w, 5)?.[1].kind).toBe('Dog');
  });

  it('神自己走到人那一格不附身（那一步发生在 TurnEnd，没有人在行动）', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    const p1 = g.players.find((p) => p !== p0)!;
    stayForever(g);
    w.spawn(Occupancy.deity('BigPoor', 4));

    let sawGodOnPlayer = false;
    const session = w.res(GameSession);
    const start = session.turnCount;
    while (session.turnCount < start + 30) {
      // 两个人钉在固定的格子上：没有人会「落脚」，唯一的移动只来自神自己
      pose(g, p0, 5);
      pose(g, p1, 8);
      const ph = phase(w);
      if (ph === 'WaitRoll') {
        const cur = g.order.current();
        if (cur !== undefined) w.send(Msg.RequestStay, { player: cur });
      } else if (ph === 'WaitDecision') {
        answerDecision(g);
      }
      step(g);
      if (godOnTile(w, 5)) sawGodOnPlayer = true;
      expect(w.get(p0, Possession)).toBeUndefined();
      expect(w.get(p1, Possession)).toBeUndefined();
    }
    // 同样：先说清「神真的走到过人的格子上」，否则这条断言是空的
    expect(sawGodOnPlayer).toBe(true);
  });
});

describe('长跑', () => {
  it('30 回合里同一位神从不同时在两处，对位也从不同时在场', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    w.set(p0, new Possession('BigRich'));

    const session = w.res(GameSession);
    const start = session.turnCount;
    let frames = 0;
    while (session.turnCount < start + 30 && frames < 8000) {
      const ph = phase(w);
      if (ph === 'Over') break;
      if (ph === 'WaitRoll') {
        const cur = g.order.current();
        if (cur !== undefined) w.send(Msg.RequestRoll, { player: cur, dice: 1 });
      } else if (ph === 'WaitDecision') {
        answerDecision(g);
      }
      step(g);
      frames += 1;

      const seen = new Map<God, number>();
      for (const god of presenceOf(w).gods) seen.set(god, (seen.get(god) ?? 0) + 1);
      for (const [god, n] of seen) {
        expect(n).toBe(1);
        const rival = GOD_RIVAL[god];
        if (rival.kind === 'God') expect(seen.has(rival.god)).toBe(false);
        if (rival.kind === 'Dog') expect(w.q1(Occupancy).some(([, o]) => o.kind === 'Dog')).toBe(false);
      }
    }
    expect(session.turnCount).toBeGreaterThanOrEqual(start + 30);
  });

  it('agePossession 是纯状态操作：没神时返回 undefined', () => {
    const g = makeGame();
    const w = g.app.world;
    expect(agePossession(w, g.players[0]!)).toBeUndefined();
    attach(w, g.players[0]!, 'Angel', 0);
    expect(w.get(g.players[0]!, Possession)!.daysLeft).toBe(7);
  });
});

describe('钱链与上身一次性效果（P6b①）', () => {
  it('钱链是一张穷尽表：八位动钱、四位不动；每条都挂着 bearer 与 God 来源', () => {
    const want: Record<God, number> = {
      BigRich: 1,
      SmallRich: 1,
      BigFortune: 1,
      SmallFortune: 1,
      BigPoor: 1,
      SmallPoor: 1,
      BigDoom: 2,
      SmallDoom: 2,
      Angel: 0,
      Devil: 0,
      LandDeity: 0,
      Death: 0,
    };
    for (const god of GODS) {
      const rows = moneyCorrections(god, 7);
      expect(rows, GOD_LABEL[god]).toHaveLength(want[god]);
      for (const row of rows) {
        expect(row.bearer).toBe(7);
        expect(row.source).toBe('God');
      }
    }
    expect(moneyCorrections('BigDoom', 0).map((r) => r.adjustment)).toEqual([
      { kind: 'Scale', by: 2 },
      { kind: 'Cancel' },
    ]);
  });

  it('同一笔 5000 过路费：大穷神先抢四分之一再翻倍，小穷神只抬五成', () => {
    const cases: { god: God | null; payer: number; owner: number }[] = [
      { god: null, payer: 15_000, owner: 25_000 },
      { god: 'BigPoor', payer: 5_000, owner: 30_000 },
      { god: 'SmallPoor', payer: 12_500, owner: 27_500 },
    ];
    for (const c of cases) {
      const g = makeGame();
      const [p0, p1] = g.players;
      if (c.god) attach(g.app.world, p0!, c.god, 0);
      const done = ledgerOf(g).settle(new Charge({ kind: 'Rent', land: 0 }, p0!, p1!, 5000));
      expect(done?.amount, `${c.god ?? '没有神'}`).toBe(c.owner - 20_000);
      expect(cashOf(g, p0!)).toBe(c.payer);
      expect(cashOf(g, p1!)).toBe(c.owner);
    }
  });

  it('大财神：租金整笔抵消，并当场给一笔四位数（凭据与钱对得上）', () => {
    const g = makeGame();
    const { player } = landOn(g, 'BigRich');
    const owner = g.players.find((p) => p !== player)!;
    expect(g.app.world.get(player, Possession)!.god).toBe('BigRich');
    const gift = cashOf(g, player) - 20_000;
    expect(gift).toBeGreaterThanOrEqual(1_000);
    expect(gift).toBeLessThanOrEqual(9_999);
    expect(rentQuote(g, player)).toBe(0);
    const done = ledgerOf(g).settle(new Charge({ kind: 'Rent', land: 0 }, player, owner, 5000));
    expect(done?.amount).toBe(0);
    expect(cashOf(g, owner)).toBe(20_000);
    expect(g.ev.of(Msg.GodDeed)).toEqual([{ player, god: 'BigRich', cash: gift, cards: [] }]);
  });

  it('小财神：向每位其他在场玩家收一笔三位数，两边读的是同一笔钱', () => {
    const g = makeGame();
    const { player } = landOn(g, 'SmallRich');
    const victim = g.players.find((p) => p !== player)!;
    const gained = cashOf(g, player) - 20_000;
    expect(gained).toBeGreaterThanOrEqual(100);
    expect(gained).toBeLessThanOrEqual(999);
    expect(20_000 - cashOf(g, victim)).toBe(gained);
    expect(g.app.world.get(player, Possession)!.god).toBe('SmallRich');
  });

  it('小财神收的钱不随物价指数放大（神明金额走 God 域）', () => {
    const g = makeGame();
    g.session.priceIndex = 2.5;
    const { player } = landOn(g, 'SmallRich');
    const gained = cashOf(g, player) - 20_000;
    expect(gained).toBeGreaterThanOrEqual(100);
    expect(gained).toBeLessThanOrEqual(999);
  });

  it('大穷神按比例抢钱、向下取整', () => {
    for (const start of [20_000, 20_001, 999]) {
      const g = makeGame();
      const p0 = g.players[0]!;
      setCashOf(g, p0, start);
      attach(g.app.world, p0, 'BigPoor', 0);
      expect(cashOf(g, p0), `现金 ${start}`).toBe(start - Math.trunc(start / 4));
    }
  });

  it('福神送卡不送钱：大福神两张、小福神一张，各留一条凭据', () => {
    const cases: [God, number][] = [
      ['BigFortune', 2],
      ['SmallFortune', 1],
    ];
    for (const [god, want] of cases) {
      const g = makeGame();
      const { player, handBefore } = landOn(g, god);
      expect(g.app.world.get(player, Possession)!.god).toBe(god);
      expect(g.app.world.get(player, Hand)!.len()).toBe(handBefore + want);
      expect(cashOf(g, player)).toBe(20_000);
      const deeds = g.ev.of(Msg.GodDeed);
      expect(deeds).toHaveLength(1);
      expect(deeds[0]!.god).toBe(god);
      expect(deeds[0]!.cash).toBe(0);
      expect(deeds[0]!.cards).toHaveLength(want);
    }
  });

  it('不当场动钱的三位：小穷神与两位衰神上身时现金不动、也不留凭据', () => {
    for (const god of ['SmallPoor', 'BigDoom', 'SmallDoom'] as const) {
      const g = makeGame();
      const { player } = landOn(g, god);
      expect(g.app.world.get(player, Possession)!.god).toBe(god);
      expect(cashOf(g, player), GOD_LABEL[god]).toBe(20_000);
      expect(g.ev.of(Msg.GodDeed), GOD_LABEL[god]).toEqual([]);
    }
  });

  it('神期满：他给的那几条跟着一起走', () => {
    const g = makeGame();
    const p0 = g.players[0]!;
    attach(g.app.world, p0, 'BigPoor', 0);
    expect(correctionsLen(g)).toBe(1);
    expect(rentQuote(g, p0)).toBe(10_000);

    for (let i = 0; i < GOD_DAYS.BigPoor; i++) agePossession(g.app.world, p0);
    g.ev.collect();

    expect(g.ev.of(Msg.GodLeft)).toEqual([{ player: p0, god: 'BigPoor', reason: 'Expired' }]);
    expect(correctionsLen(g)).toBe(0);
    expect(rentQuote(g, p0)).toBe(5_000);
  });

  it('顶走：旧神那几条不留行，新神那几条顶上来', () => {
    const g = makeGame();
    const p0 = g.players[0]!;
    attach(g.app.world, p0, 'BigPoor', 0);
    attach(g.app.world, p0, 'BigFortune', 0);
    g.ev.collect();

    expect(g.ev.of(Msg.GodLeft)).toEqual([{ player: p0, god: 'BigPoor', reason: 'Replaced' }]);
    expect(correctionsLen(g)).toBe(1);
    expect(rentQuote(g, p0)).toBe(5_000);
    const buy = ledgerOf(g).quoted({ kind: 'BuyLand', land: 0 }, p0, 1_500);
    expect(buy).toBe(0);
  });

  it('两个人各挂一位：修正只认自己那个主语', () => {
    const g = makeGame();
    const [p0, p1] = g.players;
    attach(g.app.world, p0!, 'BigRich', 0);
    attach(g.app.world, p1!, 'BigPoor', 0);

    expect(correctionsLen(g)).toBe(2);
    expect(rentQuote(g, p0!)).toBe(0);
    expect(rentQuote(g, p1!)).toBe(10_000);
  });
});
