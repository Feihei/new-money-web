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
  acquireDeniedWord,
  agePossession,
  attach,
  blessesLanding,
  blightsLanding,
  cardsLostPerTurn,
  deniesAcquire,
  detach,
  doomDays,
  doomMultiplier,
  drainCards,
  extraLevels,
  GOD_DAYS,
  GOD_LABEL,
  GOD_RIVAL,
  GODS,
  godOnTile,
  heldGod,
  MAX_ON_BOARD,
  moneyCorrections,
  nearestGod,
  Possession,
  Presence,
  presenceOf,
  resistingGod,
  resists,
  RIVAL_FAR_CELLS,
  rivalOfRemoved,
  STARTING_DOGS,
  STARTING_GODS,
  STARTING_LINEUP,
  SUMMONABLE_GODS,
  takesLanding,
  type God,
} from '../src/core/game/gods';
import { Charge, Corrections } from '../src/core/game/charge';
import { Msg } from '../src/core/game/msgs';
import { Inventory } from '../src/core/game/items';
import { gainCard, Hand } from '../src/core/game/hand';
import { BuildingLevel, Mortgaged, Owner } from '../src/core/game/land';
import { Occupancy, occupancyOnTile } from '../src/core/game/occupancy';
import { PendingDecision } from '../src/core/game/pending';
import { phase, setPhase } from '../src/core/game/phase';
import { Detention, Heading, MoveCap, StaySentence, TokenPosition, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import { Ledger } from '../src/core/game/settle';
import { setLandStatus } from '../src/core/game/status';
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
    Msg.CardGained,
    Msg.CardLost,
    Msg.BuyOffered,
    Msg.UpgradeOffered,
    Msg.LandBought,
    Msg.RentDue,
    Msg.LandTaken,
    Msg.LandBlessed,
    Msg.LandBlighted,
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
    about.kind === 'Shop' ||
    about.kind === 'RemoteBuild' ||
    about.kind === 'Build' ||
    about.kind === 'BlessBuild' ||
    about.kind === 'Lottery' ||
    // 魔法屋那一屏只认「离开」（法术走 MagicSpellPicked）：长跑里不点法术就是离开
    about.kind === 'MagicSpell'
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

// ===== P6b② 的夹具 =====

/** 起局并推到当前玩家的 `WaitRoll`（路上清空，免得随机刷出的神混进来）。 */
function pair(g: Game): { w: World; p0: Entity; p1: Entity } {
  clearOccupancies(g);
  waitRoll(g);
  const p0 = g.order.current()!;
  const p1 = g.players.find((p) => p !== p0)!;
  return { w: g.app.world, p0, p1 };
}

/** 由当前玩家把一张卡打在 `victim` 头上（走真入口：请求 → `playCardSystem` → 门）。 */
function playAt(g: Game, card: string, victim: Entity): void {
  const w = g.app.world;
  const p0 = g.order.current()!;
  gainCard(w, p0, card);
  w.send(Msg.PlayCardRequested, { player: p0, card, aim: { kind: 'Player', player: victim } });
  step(g, 3);
}

function playGrab(g: Game, land: number): void {
  const w = g.app.world;
  const p0 = g.order.current()!;
  pose(g, p0, g.board.tilesBoundToLand(land)[0]!);
  gainCard(w, p0, 'item_grab');
  w.send(Msg.PlayCardRequested, { player: p0, card: 'item_grab', aim: null });
  step(g, 3);
}

type DoomPlace = 'Jail' | 'Stay' | 'Cap';

function jailDays(w: World, p: Entity): number | undefined {
  const held = w.get(p, Detention);
  return held !== undefined && held.term.kind === 'Turns' ? held.term.n : undefined;
}

/** 由 p0 把 `card` 打在挂着 `god` 的 p1 头上，读回那格计时（三处各读各的尺）。 */
function daysPlayed(card: string, god: God | null, which: DoomPlace): number {
  const g = makeGame();
  const { w, p1 } = pair(g);
  if (god !== null) w.set(p1, new Possession(god));
  playAt(g, card, p1);
  const left =
    which === 'Jail'
      ? jailDays(w, p1)
      : which === 'Stay'
        ? w.get(p1, StaySentence)?.turnsLeft
        : w.get(p1, MoveCap)?.turnsLeft;
  expect(left, `${card} / ${god ?? '没有神'} 该在 p1 身上留下一格计时`).toBeTypeOf('number');
  return left as number;
}

/** 把 0/1 两块（同一条 brown 街）都记到 p0 名下。 */
function ownBoth(g: Game, p0: Entity, level = 0): void {
  const w = g.app.world;
  const pid = w.res(Ledger).idOf(p0)!;
  for (const land of [0, 1]) {
    const e = w.res(ActiveBoard).lands.get(land)!;
    w.get(e, Owner)!.id = pid;
    w.get(e, BuildingLevel)!.level = level;
  }
}

function levelOf(g: Game, land: number): number {
  return g.app.world.get(g.app.world.res(ActiveBoard).lands.get(land)!, BuildingLevel)!.level;
}

const insulateCount = (w: World, p: Entity): number =>
  w.get(p, Hand)!.cards.filter((id) => id === 'item_insulate').length;

/** 手握整组、付一次加盖费，回来 `[地块 0 的等级, 现金]`。 */
function builtWith(god: God | null): [number, number] {
  const g = makeGame();
  const { w, p0 } = pair(g);
  ownBoth(g, p0);
  if (god !== null) attach(w, p0, god, 0);
  g.session.priceIndex = 1;
  expect(ledgerOf(g).upgrade(p0, 0), `${god ?? '没有神'} 这一次加盖该办成`).not.toBeUndefined();
  return [levelOf(g, 0), cashOf(g, p0)];
}

/** 让 `god` 附在 p0 身上 `days` 天，两人按住、发 8 张卡，跑 `turns` 个全局回合后的丢卡数。 */
function cardsEaten(god: God, days: number, turns: number): number {
  const g = makeGame();
  const { w, p0, p1 } = pair(g);
  for (const p of [p0, p1]) w.set(p, new StaySentence(120));
  for (let i = 0; i < 8; i++) gainCard(w, p0, 'item_frame');
  attach(w, p0, god, 0);
  w.get(p0, Possession)!.daysLeft = days;
  g.ev.collect();
  const start = w.get(p0, Hand)!.len();
  const lost0 = g.ev.of(Msg.CardLost).length;
  const gained0 = g.ev.of(Msg.CardGained).length;

  for (let i = 0; i < turns; i++) playOneStayTurn(g);

  const lost = g.ev.of(Msg.CardLost).length - lost0;
  const gained = g.ev.of(Msg.CardGained).length - gained0;
  // 流水与手牌必须对上：每一条丢卡真的少一张，而少的每一张都留了流水
  expect(w.get(p0, Hand)!.len(), '丢卡流水与手牌对不上').toBe(start + gained - lost);
  for (const m of g.ev.of(Msg.CardLost)) expect(m.player).toBe(p0);
  return lost;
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
      expect(rivalOfRemoved(god)).toBe(rival.kind === 'God' ? rival.god : rival.kind === 'Dog' ? 'Dog' : undefined);
    }
    expect(rivalOfRemoved('Dog')).toBe('LandDeity');
    expect(rivalOfRemoved('LandDeity')).toBe('Dog');
    expect(rivalOfRemoved('Death')).toBeUndefined();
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
  it('开局摆放（06 §5.2）：只放小财神/小福神/小穷神/小衰神/天使 + 恶犬，各占一格且不重叠宝箱', () => {
    expect(STARTING_GODS).toBe(6);
    expect(STARTING_DOGS).toBe(1);
    expect([...STARTING_LINEUP].sort()).toEqual(
      ['Angel', 'SmallDoom', 'SmallFortune', 'SmallPoor', 'SmallRich'].sort(),
    );

    const a = makeGame();
    const w = a.app.world;
    const first = boardGods(a);
    expect(first.map((x) => x.god).sort()).toEqual([...STARTING_LINEUP].sort());
    expect(first.length).toBe(STARTING_LINEUP.length);
    for (const absent of ['BigRich', 'BigFortune', 'BigPoor', 'BigDoom', 'Devil', 'LandDeity', 'Death'] as const) {
      expect(first.some((x) => x.god === absent)).toBe(false);
    }
    const dogs = w.q1(Occupancy).filter(([, o]) => o.kind === 'Dog');
    expect(dogs.length).toBe(STARTING_DOGS);
    expect(dogs[0]![1].tile()).toBeTypeOf('number');

    const allTiles = w.q1(Occupancy).map(([, o]) => o.tile());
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

describe('成对轮换（06 §5.2）', () => {
  it('1↔2 … 9↔10、土地公↔恶犬：离场时在离原位足够远的地方放出同对的另一位', () => {
    const pairs: [God, God | 'Dog'][] = [
      ['SmallRich', 'BigRich'],
      ['BigRich', 'SmallRich'],
      ['SmallFortune', 'BigFortune'],
      ['BigFortune', 'SmallFortune'],
      ['SmallPoor', 'BigPoor'],
      ['BigPoor', 'SmallPoor'],
      ['SmallDoom', 'BigDoom'],
      ['BigDoom', 'SmallDoom'],
      ['Angel', 'Devil'],
      ['Devil', 'Angel'],
      ['LandDeity', 'Dog'],
    ];
    for (const [gone, next] of pairs) {
      const g = makeGame();
      const w = g.app.world;
      clearOccupancies(g);
      waitRoll(g);
      const p0 = g.order.current()!;
      pose(g, p0, 0);
      w.set(p0, new Possession(gone, 7, 0));

      detach(w, p0, 'Expired');

      const presence = presenceOf(w);
      expect(presence.holds(gone), `${gone} 离场后不该还在场`).toBe(false);
      if (next === 'Dog') {
        expect(presence.dog, `${gone} 离场后应放出恶犬`).toBe(true);
        expect(presence.holds('LandDeity')).toBe(false);
      } else {
        expect(presence.holds(next), `${gone} 离场后应放出 ${next}`).toBe(true);
        const rival = GOD_RIVAL[next];
        if (rival.kind === 'God') expect(presence.holds(rival.god)).toBe(false);
      }
      // 同一对场上恰一个；新位置离原位（0 号格）足够远
      const tile =
        next === 'Dog'
          ? w.q1(Occupancy).find(([, o]) => o.kind === 'Dog')?.[1].tile()
          : boardGods(g).find((x) => x.god === next)?.tile;
      expect(tile, `${gone} → ${next} 的落点`).toBeTypeOf('number');
      expect(tile).not.toBe(0);
      const from = g.board.tile(0)!;
      const to = g.board.tile(tile!)!;
      expect(
        Math.abs(from.col - to.col) >= RIVAL_FAR_CELLS || Math.abs(from.row - to.row) >= RIVAL_FAR_CELLS,
        `${gone} → ${next} 应落在远处`,
      ).toBe(true);
    }
  });

  it('送神符送走小穷神会放出大穷神；对位已在场时不重复放', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    attach(w, p0, 'SmallPoor', 3);
    detach(w, p0, 'Banished');
    expect(presenceOf(w).holds('BigPoor')).toBe(true);
    expect(boardGods(g).filter((x) => x.god === 'BigPoor').length).toBe(1);

    const g2 = makeGame();
    const w2 = g2.app.world;
    clearOccupancies(g2);
    waitRoll(g2);
    const q0 = g2.order.current()!;
    w2.spawn(Occupancy.deity('BigPoor', 10));
    w2.set(q0, new Possession('SmallPoor', 7, 0));
    detach(w2, q0, 'Expired');
    expect(boardGods(g2).filter((x) => x.god === 'BigPoor').length).toBe(1);
  });

  it('恶犬被踩掉后远处放出土地公，二者不同时在场', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    give(g, p0, 'RemoteDice');
    w.spawn(Occupancy.onTile('Dog', 1));

    remote(g, p0, 1);

    const presence = presenceOf(w);
    expect(presence.dog).toBe(false);
    expect(presence.holds('LandDeity')).toBe(true);
    const landDeity = boardGods(g).find((x) => x.god === 'LandDeity');
    expect(landDeity?.tile).toBeTypeOf('number');
    expect(landDeity!.tile).not.toBe(1);
  });

  it('请神符可选范围 1–10、12、15：十二位神明都在表里，恶犬请不到', () => {
    expect(SUMMONABLE_GODS).toEqual([
      'SmallRich',
      'BigRich',
      'SmallFortune',
      'BigFortune',
      'SmallPoor',
      'BigPoor',
      'SmallDoom',
      'BigDoom',
      'Angel',
      'Devil',
      'LandDeity',
      'Death',
    ]);
    expect(new Set(SUMMONABLE_GODS).size).toBe(GODS.length);
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 0);
    w.spawn(Occupancy.onTile('Dog', 1));
    expect(nearestGod(w, p0)).toBeUndefined();
    w.spawn(Occupancy.deity('Death', 2));
    expect(nearestGod(w, p0)?.god).toBe('Death');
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

  it('土地公期满 → 恶犬在远处接位（不在原地，06 §5.2）', () => {
    const g = makeGame();
    const w = g.app.world;
    clearOccupancies(g);
    // 当夜补神会把路上的神凑到 MAX_ON_BOARD：先摆两位在远处，补神跳过，5 号格留空
    w.spawn(Occupancy.deity('SmallRich', 10));
    w.spawn(Occupancy.deity('SmallPoor', 15));
    waitRoll(g);
    const p0 = g.order.current()!;
    pose(g, p0, 5);
    stayForever(g);
    w.set(p0, new Possession('LandDeity', 7, 5));
    w.get(p0, Possession)!.daysLeft = 1;

    playUntilTurnOf(g, p0);
    step(g, 2);

    expect(w.get(p0, Possession)).toBeUndefined();
    const dog = w.q1(Occupancy).find(([, o]) => o.kind === 'Dog');
    expect(dog).toBeDefined();
    const dogTile = dog![1].tile()!;
    expect(dogTile).not.toBe(5);
    const from = g.board.tile(5)!;
    const to = g.board.tile(dogTile)!;
    expect(
      Math.abs(from.col - to.col) >= RIVAL_FAR_CELLS || Math.abs(from.row - to.row) >= RIVAL_FAR_CELLS,
    ).toBe(true);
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
      // 这条测的是神明对同一笔租的修正链，把双方现金钉回 20000 让算式可复现
      setCashOf(g, p0!, 20_000);
      setCashOf(g, p1!, 20_000);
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
    const gift = cashOf(g, player) - 10_000;
    expect(gift).toBeGreaterThanOrEqual(1_000);
    expect(gift).toBeLessThanOrEqual(9_999);
    expect(rentQuote(g, player)).toBe(0);
    const done = ledgerOf(g).settle(new Charge({ kind: 'Rent', land: 0 }, player, owner, 5000));
    expect(done?.amount).toBe(0);
    expect(cashOf(g, owner)).toBe(10_000);
    expect(g.ev.of(Msg.GodDeed)).toEqual([{ player, god: 'BigRich', cash: gift, cards: [] }]);
  });

  it('小财神：向每位其他在场玩家收一笔三位数，两边读的是同一笔钱', () => {
    const g = makeGame();
    const { player } = landOn(g, 'SmallRich');
    const victim = g.players.find((p) => p !== player)!;
    const gained = cashOf(g, player) - 10_000;
    expect(gained).toBeGreaterThanOrEqual(100);
    expect(gained).toBeLessThanOrEqual(999);
    expect(10_000 - cashOf(g, victim)).toBe(gained);
    expect(g.app.world.get(player, Possession)!.god).toBe('SmallRich');
  });

  it('小财神收的钱不随物价指数放大（神明金额走 God 域）', () => {
    const g = makeGame();
    g.session.priceIndex = 2.5;
    const { player } = landOn(g, 'SmallRich');
    const gained = cashOf(g, player) - 10_000;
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
      expect(cashOf(g, player)).toBe(10_000);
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
      expect(cashOf(g, player), GOD_LABEL[god]).toBe(10_000);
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

describe('不是钱的那几处（P6b②）', () => {
  it('五张表逐位表态：谁免疫、谁翻倍、谁拦置产、谁多盖、谁吃卡', () => {
    const resist: Record<God, boolean> = {
      BigRich: false,
      SmallRich: false,
      BigFortune: true,
      SmallFortune: false,
      BigPoor: false,
      SmallPoor: false,
      BigDoom: false,
      SmallDoom: false,
      Angel: true,
      Devil: false,
      LandDeity: false,
      Death: false,
    };
    const mult: Record<God, number> = {
      BigRich: 1,
      SmallRich: 1,
      BigFortune: 1,
      SmallFortune: 1,
      BigPoor: 1,
      SmallPoor: 1,
      BigDoom: 2,
      SmallDoom: 1,
      Angel: 1,
      Devil: 2,
      LandDeity: 1,
      Death: 1,
    };
    const deny: Record<God, boolean> = {
      BigRich: false,
      SmallRich: false,
      BigFortune: false,
      SmallFortune: false,
      BigPoor: false,
      SmallPoor: false,
      BigDoom: true,
      SmallDoom: true,
      Angel: false,
      Devil: false,
      LandDeity: false,
      Death: true,
    };
    const extra: Record<God, number> = {
      BigRich: 0,
      SmallRich: 0,
      BigFortune: 1,
      SmallFortune: 0,
      BigPoor: 0,
      SmallPoor: 0,
      BigDoom: 0,
      SmallDoom: 0,
      Angel: 0,
      Devil: 0,
      LandDeity: 0,
      Death: 0,
    };
    const eat: Record<God, number> = {
      BigRich: 0,
      SmallRich: 0,
      BigFortune: 0,
      SmallFortune: 0,
      BigPoor: 0,
      SmallPoor: 0,
      BigDoom: 2,
      SmallDoom: 1,
      Angel: 0,
      Devil: 0,
      LandDeity: 0,
      Death: 0,
    };
    for (const god of GODS) {
      expect(resists(god), `${GOD_LABEL[god]} 免疫`).toBe(resist[god]);
      expect(doomMultiplier(god), `${GOD_LABEL[god]} 天数倍率`).toBe(mult[god]);
      expect(deniesAcquire(god), `${GOD_LABEL[god]} 拦置产`).toBe(deny[god]);
      expect(extraLevels(god), `${GOD_LABEL[god]} 多盖层数`).toBe(extra[god]);
      expect(cardsLostPerTurn(god), `${GOD_LABEL[god]} 吃卡张数`).toBe(eat[god]);
    }
    expect(doomDays(undefined, 5)).toBe(5);
    expect(doomDays('BigDoom', 5)).toBe(10);
    expect(doomDays('SmallDoom', 5)).toBe(5);
  });

  it('厄运天数：拘留／停留／乌龟三处共用那位神的那把尺', () => {
    const cases: [string, DoomPlace, number][] = [
      ['item_frame', 'Jail', 5],
      ['item_stay', 'Stay', 1],
      ['item_turtle', 'Cap', 3],
    ];
    for (const [card, which, plain] of cases) {
      expect(daysPlayed(card, null, which), `${card} 没有神`).toBe(plain);
      expect(daysPlayed(card, 'BigDoom', which), `${card} 大衰神`).toBe(plain * 2);
      expect(daysPlayed(card, 'Devil', which), `${card} 恶魔`).toBe(plain * 2);
      expect(daysPlayed(card, 'SmallDoom', which), `${card} 小衰神只动钱`).toBe(plain);
    }
  });

  it('大福神与天使把事整件挡掉，且不碰免罪卡；小福神照常', () => {
    for (const god of ['BigFortune', 'Angel'] as const) {
      const g = makeGame();
      const { w, p1 } = pair(g);
      const tileBefore = w.get(p1, TokenPosition)!.tile;
      w.set(p1, new Possession(god));
      w.get(p1, Hand)!.cards.push('item_insulate', 'item_insulate');
      playAt(g, 'item_frame', p1);

      expect(w.get(p1, Detention), GOD_LABEL[god]).toBeUndefined();
      expect(w.get(p1, TokenPosition)!.tile, '被挡下的那一件不该搬人').toBe(tileBefore);
      expect(w.res(PendingDecision).active(), '神挡下的事不该再问人').toBeUndefined();
      expect(insulateCount(w, p1), '免疫期间不许吃卡').toBe(2);
    }

    // 反例的反例：小福神不免厄运
    const g = makeGame();
    const { w, p1 } = pair(g);
    w.set(p1, new Possession('SmallFortune'));
    playAt(g, 'item_frame', p1);
    expect(jailDays(w, p1), '小福神该照常被关进去').toBe(5);
  });

  it('免疫也管停留、乌龟与掉头（事不是钱，但也不生效）', () => {
    const g = makeGame();
    const { w, p1 } = pair(g);
    w.set(p1, new Possession('BigFortune'));
    const heading = w.get(p1, Heading)!.value;

    playAt(g, 'item_turn', p1);
    expect(w.get(p1, Heading)!.value).toBe(heading);
    playAt(g, 'item_stay', p1);
    expect(w.get(p1, StaySentence)).toBeUndefined();
    playAt(g, 'item_turtle', p1);
    expect(w.get(p1, MoveCap)).toBeUndefined();
  });

  it('免疫是现读的：神一走，那一问就回来', () => {
    const g = makeGame();
    const { w, p1 } = pair(g);
    w.set(p1, new Possession('BigFortune'));
    w.get(p1, Hand)!.cards.push('item_insulate');

    playAt(g, 'item_frame', p1);
    expect(w.res(PendingDecision).active()).toBeUndefined();

    w.remove(p1, Possession);
    playAt(g, 'item_frame', p1);
    expect(w.res(PendingDecision).active(), '神一走，那一问就得回来').toEqual([p1, { kind: 'Passive' }]);

    w.send(Msg.PassiveAnswered, { player: p1, move: { kind: 'Use' } });
    step(g, 2);
    expect(w.get(p1, Detention)).toBeUndefined();
    expect(insulateCount(w, p1)).toBe(0);
  });

  it('衰神与死神让买地、加盖都办不成（不是 0 元成交）', () => {
    // 对照物：没有神时购地卡买得下来（脚下是别人的地）
    {
      const g = makeGame();
      const { w, p0, p1 } = pair(g);
      const landE = w.res(ActiveBoard).lands.get(0)!;
      w.get(landE, Owner)!.id = ledgerOf(g).idOf(p1)!;
      playGrab(g, 0);
      expect(w.get(p0, Hand)!.holds('item_grab')).toBe(false);
      expect(w.res(Ledger).view(0)?.owner).toBe(w.res(Ledger).idOf(p0));
      expect(cashOf(g, p0)).toBe(8_500);
    }

    for (const god of ['BigDoom', 'SmallDoom', 'Death'] as const) {
      const g = makeGame();
      const { w, p0, p1 } = pair(g);
      const landE = w.res(ActiveBoard).lands.get(0)!;
      const p1Id = ledgerOf(g).idOf(p1)!;
      w.get(landE, Owner)!.id = p1Id;
      w.set(p0, new Possession(god));

      expect(ledgerOf(g).buyPriceFrom(p0, 0), `${GOD_LABEL[god]} 不该报得出购地价`).toBeUndefined();
      playGrab(g, 0);
      expect(w.get(p0, Hand)!.holds('item_grab'), `${GOD_LABEL[god]}：卡该留在手里`).toBe(true);
      expect(w.res(Ledger).view(0)?.owner, GOD_LABEL[god]).toBe(p1Id);
      expect(cashOf(g, p0), GOD_LABEL[god]).toBe(10_000);

      ownBoth(g, p0);
      expect(ledgerOf(g).upgrade(p0, 0), `${GOD_LABEL[god]} 不该盖得起来`).toBeUndefined();
      expect(levelOf(g, 0)).toBe(0);
      expect(cashOf(g, p0)).toBe(10_000);
    }
  });

  it('大福神一次加盖跳两层、只付一次（Acquire 整族抵消）；小福神半价仍一级', () => {
    expect(builtWith(null)).toEqual([1, 9_200]);
    expect(builtWith('BigFortune')).toEqual([2, 10_000]);
    expect(builtWith('SmallFortune')).toEqual([1, 9_600]);
  });

  it('多出来的那一层在楼顶停住', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    const max = GameRules.instant().maxBuildingLevel;
    ownBoth(g, p0, max - 1);
    attach(w, p0, 'BigFortune', 0);
    g.session.priceIndex = 1;

    expect(ledgerOf(g).upgrade(p0, 0)).toBe(max);
    expect(ledgerOf(g).upgrade(p0, 0), '到顶之后神在场也不能再走一步').toBeUndefined();
    expect(levelOf(g, 0)).toBe(max);
  });

  it('衰神每回合吃卡：大 2 张小 1 张，财神不吃', () => {
    expect(cardsEaten('BigDoom', 3, 10)).toBe(4);
    expect(cardsEaten('SmallDoom', 3, 10)).toBe(2);
    expect(cardsEaten('BigRich', 3, 10)).toBe(0);
  });

  it('期满那一回合不再吃卡', () => {
    expect(cardsEaten('BigDoom', 1, 10)).toBe(0);
    expect(cardsEaten('BigDoom', 2, 10)).toBe(2);
  });
});

// ===== P6e：神明线的画面收口（措辞与规则层共读同一句判据） =====

describe('P6e：衰神拦住置产，报价连窗口都不开', () => {
  it('「必败」那一句带上是哪位神', () => {
    expect(acquireDeniedWord('BigDoom')).toBe('大衰神在，买地建屋必败');
    for (const god of GODS) {
      if (!deniesAcquire(god)) continue;
      expect(acquireDeniedWord(god), `${GOD_LABEL[god]} 那句没带上名字`).toContain(GOD_LABEL[god]);
    }
  });

  it('踩到无主地：没有神时照常报价，衰神在场连窗口都不开', () => {
    {
      const g = makeGame();
      const { p0 } = pair(g);
      landHere(g, p0, 1);
      expect(g.ev.of(Msg.BuyOffered)).toEqual([{ player: p0, land: 0 }]);
    }
    {
      const g = makeGame();
      const { w, p0 } = pair(g);
      attach(w, p0, 'BigDoom', 0);
      landHere(g, p0, 1);
      expect(g.ev.of(Msg.BuyOffered), '报价不该弹出来').toEqual([]);
      expect(w.res(PendingDecision).active()).toBeUndefined();
    }
  });

  it('站在自己地上：没有神时照常报加盖价，衰神在场不报价', () => {
    {
      const g = makeGame();
      const { p0 } = pair(g);
      ownBoth(g, p0);
      landHere(g, p0, 1);
      expect(g.ev.of(Msg.UpgradeOffered).length).toBe(1);
    }
    {
      const g = makeGame();
      const { w, p0 } = pair(g);
      ownBoth(g, p0);
      attach(w, p0, 'BigDoom', 0);
      landHere(g, p0, 1);
      expect(g.ev.of(Msg.UpgradeOffered), '加盖报价不该弹出来').toEqual([]);
      expect(w.res(PendingDecision).active()).toBeUndefined();
    }
  });
});

// ===== P6c：所到（天使加盖／恶魔降级／土地公直接占有） =====

/** 把当前玩家摆到某格并把状态机推进到 `Landed` 的 `OnEnter`（走步另有 e2e 用例）。 */
function landHere(g: Game, player: Entity, tile: number): void {
  pose(g, player, tile);
  setPhase(g.app.world, 'Landed');
  step(g);
}

/** 把地块记到某人名下（`null` = 无主）并设层数。 */
function setLand(g: Game, land: number, owner: Entity | null, level = 0): void {
  const w = g.app.world;
  const e = w.res(ActiveBoard).lands.get(land)!;
  w.get(e, Owner)!.id = owner === null ? null : w.res(Ledger).idOf(owner)!;
  w.get(e, BuildingLevel)!.level = level;
}

const ownerOfLand = (g: Game, land: number): Entity | null => {
  const id = ledgerOf(g).view(land)!.owner;
  return id === null ? null : (ledgerOf(g).holder(id) ?? null);
};

describe('所到的三张表（P6c）', () => {
  it('十二位逐位表态：加盖只有天使、降级只有恶魔、占有只有土地公', () => {
    const bless: Record<God, boolean> = {
      BigRich: false,
      SmallRich: false,
      BigFortune: false,
      SmallFortune: false,
      BigPoor: false,
      SmallPoor: false,
      BigDoom: false,
      SmallDoom: false,
      Angel: true,
      Devil: false,
      LandDeity: false,
      Death: false,
    };
    const blight: Record<God, boolean> = {
      BigRich: false,
      SmallRich: false,
      BigFortune: false,
      SmallFortune: false,
      BigPoor: false,
      SmallPoor: false,
      BigDoom: false,
      SmallDoom: false,
      Angel: false,
      Devil: true,
      LandDeity: false,
      Death: false,
    };
    const take: Record<God, boolean> = {
      BigRich: false,
      SmallRich: false,
      BigFortune: false,
      SmallFortune: false,
      BigPoor: false,
      SmallPoor: false,
      BigDoom: false,
      SmallDoom: false,
      Angel: false,
      Devil: false,
      LandDeity: true,
      Death: false,
    };
    for (const god of GODS) {
      expect(blessesLanding(god), `${GOD_LABEL[god]} blessesLanding`).toBe(bless[god]);
      expect(blightsLanding(god), `${GOD_LABEL[god]} blightsLanding`).toBe(blight[god]);
      expect(takesLanding(god), `${GOD_LABEL[god]} takesLanding`).toBe(take[god]);
    }
  });
});

describe('天使：落脚加盖（不分敌我、无主地也盖）', () => {
  it('别人的地：先照原样付租，答完收据那一层才长上来', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 1);
    attach(w, p0, 'Angel', 0);

    landHere(g, p0, 1);
    expect(ownerOfLand(g, 0)).toBe(p1);
    expect(levelOf(g, 0), '付钱那一问还没答，楼先不动').toBe(1);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('RentNotice');

    const rent = g.ev.of(Msg.RentDue)[0]!;
    expect(rent).toEqual({ payer: p0, owner: p1, land: 0, amount: 180 });
    expect(cashOf(g, p0)).toBe(10_000 - 180);
    expect(cashOf(g, p1)).toBe(10_000 + 180);

    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g, 2);
    expect(levelOf(g, 0), '收据答完才长这一层').toBe(2);
    expect(g.ev.of(Msg.LandBlessed)).toEqual([{ player: p0, land: 0, newLevel: 2, kind: null }]);
    expect(ownerOfLand(g, 0), '祝福不换归属').toBe(p1);
    expect(cashOf(g, p0), '祝福没有付款人').toBe(10_000 - 180);
  });

  it('无主地：报价答完成交，那一层加在刚买下的地上', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    attach(w, p0, 'Angel', 0);

    landHere(g, p0, 1);
    expect(w.res(PendingDecision).active()?.[1]).toEqual({ kind: 'Buy', land: 0 });
    w.send(Msg.DecisionChosen, { player: p0, action: 'Accept' });
    step(g, 2);

    expect(ownerOfLand(g, 0)).toBe(p0);
    expect(levelOf(g, 0)).toBe(1);
    expect(g.ev.of(Msg.LandBlessed)).toEqual([{ player: p0, land: 0, newLevel: 1, kind: null }]);
    expect(cashOf(g, p0), '买地照价，祝福免费').toBe(8_500);
  });

  it('自己的地：有升级窗可拒，拒后当场长；封顶停住、查封不动', () => {
    // 当场那一支：自家地现在也会弹升级报价，答「先不升」之后天使再免费长一层
    {
      const g = makeGame();
      const { w, p0 } = pair(g);
      setLand(g, 0, p0, 1);
      attach(w, p0, 'Angel', 0);
      landHere(g, p0, 1);
      expect(w.res(PendingDecision).active()?.[1].kind).toBe('Upgrade');
      w.send(Msg.DecisionChosen, { player: p0, action: 'Decline' });
      step(g, 2);
      expect(levelOf(g, 0)).toBe(2);
      expect(g.ev.of(Msg.LandBlessed)).toEqual([{ player: p0, land: 0, newLevel: 2, kind: null }]);
      expect(cashOf(g, p0), '自家地不付租，祝福也不花钱').toBe(10_000);
    }
    // 封顶
    {
      const g = makeGame();
      const { w, p0, p1 } = pair(g);
      const max = GameRules.instant().maxBuildingLevel;
      setLand(g, 0, p1, max);
      attach(w, p0, 'Angel', 0);
      landHere(g, p0, 1);
      w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
      step(g, 2);
      expect(levelOf(g, 0), '楼顶之上没有那一层').toBe(max);
    }
    // 查封
    {
      const g = makeGame();
      const { w, p0, p1 } = pair(g);
      setLand(g, 0, p1, 2);
      setLandStatus(w, 0, 'Sealed', 5);
      attach(w, p0, 'Angel', 0);
      landHere(g, p0, 1);
      expect(w.res(PendingDecision).active(), '查封不收租，也不该有收据').toBeUndefined();
      expect(levelOf(g, 0), '法院贴着条子的地不许施工').toBe(2);
      expect(g.ev.of(Msg.LandBlessed)).toEqual([]);
    }
  });

  it('封顶与查封在账本那一层就挡住（落格路径之外还有直接读点）', () => {
    const g = makeGame();
    const w = g.app.world;
    const ledger = ledgerOf(g);
    const max = GameRules.instant().maxBuildingLevel;

    setLand(g, 0, null, max);
    expect(ledger.bless(0), '楼顶之上没有那一层').toBe(max);

    setLand(g, 1, null, 0);
    expect(ledger.blight(1), '空地塌无可塌：前后相等，凭据由调用方按下不发').toEqual([0, 0]);

    setLand(g, 1, null, 2);
    setLandStatus(w, 1, 'Sealed', 5);
    expect(ledger.bless(1), '查封中的地不许施工').toBeUndefined();
    expect(ledger.blight(1), '查封中的地也不许拆').toBeUndefined();
    expect(levelOf(g, 1)).toBe(2);
  });
});

describe('恶魔：落脚降级（不分敌我、空地塌无可塌）', () => {
  it('别人的地：先照塌之前的层数收租，答完才塌', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 3);
    attach(w, p0, 'Devil', 0);

    landHere(g, p0, 1);
    expect(levelOf(g, 0), '收据没答，楼先不动').toBe(3);
    expect(g.ev.of(Msg.RentDue)[0]!.amount, '租按塌前的层数收').toBe(900);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g, 2);

    expect(levelOf(g, 0)).toBe(2);
    expect(g.ev.of(Msg.LandBlighted)).toEqual([{ player: p0, land: 0, oldLevel: 3, newLevel: 2 }]);
    expect(ownerOfLand(g, 0), '降级不动归属').toBe(p1);
    expect(cashOf(g, p1)).toBe(10_900);
  });

  it('自己的地：有升级窗可拒，拒后当场塌，且不赔钱', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    setLand(g, 0, p0, 2);
    attach(w, p0, 'Devil', 0);

    landHere(g, p0, 1);
    expect(w.res(PendingDecision).active()?.[1].kind).toBe('Upgrade');
    w.send(Msg.DecisionChosen, { player: p0, action: 'Decline' });
    step(g, 2);
    expect(levelOf(g, 0)).toBe(1);
    expect(g.ev.of(Msg.LandBlighted)).toEqual([{ player: p0, land: 0, oldLevel: 2, newLevel: 1 }]);
    expect(cashOf(g, p0)).toBe(10_000);
  });

  it('空地上什么都不发生：层数不塌成负数，也不发凭据', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 0);
    attach(w, p0, 'Devil', 0);

    landHere(g, p0, 1);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g, 2);
    expect(levelOf(g, 0)).toBe(0);
    expect(g.ev.of(Msg.LandBlighted)).toEqual([]);
  });
});

describe('土地公：落脚直接占有（过路费照付原主）', () => {
  it('别人的地：租照收给原主，过户留凭据；楼跟着地走', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 2);
    attach(w, p0, 'LandDeity', 0);

    landHere(g, p0, 1);
    expect(g.ev.of(Msg.RentDue)).toEqual([{ payer: p0, owner: p1, land: 0, amount: 450 }]);
    expect(cashOf(g, p0)).toBe(10_000 - 450);
    expect(cashOf(g, p1)).toBe(10_000 + 450);
    expect(ownerOfLand(g, 0), '地翻到土地公名下').toBe(p0);
    expect(levelOf(g, 0), '过户的是这块地现在的样子').toBe(2);
    expect(g.ev.of(Msg.LandTaken)).toEqual([{ player: p0, land: 0, from: p1 }]);
  });

  it('无主地：不问价、不收钱，直接归他', () => {
    const g = makeGame();
    const { w, p0 } = pair(g);
    attach(w, p0, 'LandDeity', 0);

    landHere(g, p0, 1);
    expect(g.ev.of(Msg.BuyOffered), '报价不该弹出来').toEqual([]);
    expect(g.ev.of(Msg.LandBought)).toEqual([]);
    expect(ownerOfLand(g, 0)).toBe(p0);
    expect(cashOf(g, p0)).toBe(10_000);
    expect(g.ev.of(Msg.LandTaken)).toEqual([{ player: p0, land: 0, from: null }]);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('押给银行的地不给占；查封中的地照样能占', () => {
    {
      const g = makeGame();
      const { w, p0, p1 } = pair(g);
      setLand(g, 0, p1, 2);
      w.set(w.res(ActiveBoard).lands.get(0)!, new Mortgaged(750));
      attach(w, p0, 'LandDeity', 0);
      landHere(g, p0, 1);
      expect(ownerOfLand(g, 0), '债不跟着地走：押着的地不拿').toBe(p1);
      expect(g.ev.of(Msg.LandTaken)).toEqual([]);
    }
    {
      const g = makeGame();
      const { w, p0, p1 } = pair(g);
      setLand(g, 0, p1, 2);
      setLandStatus(w, 0, 'Sealed', 5);
      attach(w, p0, 'LandDeity', 0);
      landHere(g, p0, 1);
      expect(ownerOfLand(g, 0), '查封挡的是施工与收租，不是归属').toBe(p0);
      expect(g.ev.of(Msg.LandTaken)).toEqual([{ player: p0, land: 0, from: p1 }]);
    }
  });
});

describe('不是这三位就只付租、不动楼', () => {
  it('小穷神走同一条街：租翻倍照付，地还是原主的', () => {
    const g = makeGame();
    const { w, p0, p1 } = pair(g);
    setLand(g, 0, p1, 2);
    attach(w, p0, 'BigPoor', 0);

    landHere(g, p0, 1);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Acknowledge' });
    step(g, 2);

    expect(g.ev.of(Msg.RentDue)[0]!.amount, '大穷神在场：租翻倍').toBe(900);
    expect(levelOf(g, 0)).toBe(2);
    expect(ownerOfLand(g, 0)).toBe(p1);
    expect(g.ev.of(Msg.LandTaken)).toEqual([]);
    expect(g.ev.of(Msg.LandBlessed)).toEqual([]);
    expect(g.ev.of(Msg.LandBlighted)).toEqual([]);
  });
});
