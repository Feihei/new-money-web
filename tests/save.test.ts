/** P15a：快照的形状、可存点判据与「存两次字节一致」。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { World } from '../src/core/ecs/world';
import { AI_PROFILES, Controller } from '../src/core/game/ai';
import { AtmAccess } from '../src/core/game/bank';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate } from '../src/core/game/calendar';
import { Corrections } from '../src/core/game/charge';
import { recordCompanyEntry } from '../src/core/game/company_ledger';
import { CouponBoxes } from '../src/core/game/coupon';
import { Deck } from '../src/core/game/deck';
import { Possession } from '../src/core/game/gods';
import { Hand } from '../src/core/game/hand';
import { BuildingLevel, LandTag, Mortgaged, Owner, RentLedger } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/landing';
import { Jackpot } from '../src/core/game/lottery';
import { Occupancy } from '../src/core/game/occupancy';
import { TurnOrder } from '../src/core/game/order';
import { phase, TurnPhase } from '../src/core/game/phase';
import {
  BankBalance,
  Detention,
  Heading,
  LotteryTickets,
  MoveCap,
  Points,
  StaySentence,
  StockHoldings,
  TokenPosition,
  Wallet,
} from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import {
  canSave,
  captureSnapshot,
  judgeSave,
  saveFacts,
  SAVE_DENY_LABEL,
  SAVE_VERSION,
  type SaveFacts,
} from '../src/core/game/snapshot';
import { LandStatusCell } from '../src/core/game/status';
import { MarketClock, PriceHistory, StockId, StockPrice } from '../src/core/game/stock';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';
import { Rng } from '../src/core/rng';

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

interface Game {
  app: App;
  board: BoardDef;
  handles: GameHandles;
  world: World;
}

function makeGame(seed = 7n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    epoch: new GameDate(2048, 1, 2),
  });
  return { app, board, handles, world: app.world };
}

const OK: SaveFacts = {
  phase: 'WaitRoll',
  walking: false,
  windowOpen: false,
  gateAsking: false,
  auctionRunning: false,
  currentHuman: true,
};

describe('P15a 快照', () => {
  it('同一帧捕获两次逐字段相等', () => {
    const { world } = makeGame();
    expect(captureSnapshot(world)).toEqual(captureSnapshot(world));
  });

  it('JSON 往返再序列化字节一致', () => {
    const { world } = makeGame();
    const text = JSON.stringify(captureSnapshot(world));
    expect(JSON.stringify(JSON.parse(text))).toBe(text);
  });

  it('每个区块读的是世界真相（不是另一份影子）', () => {
    const { world, handles } = makeGame();
    const [p0, p1] = handles.players;
    if (p0 === undefined || p1 === undefined) throw new Error('开局应当有两位玩家');

    world.get(p0, Wallet)!.cash = 1_234;
    world.get(p0, Points)!.points = 56;
    world.get(p0, BankBalance)!.deposit = 70;
    world.get(p0, BankBalance)!.loan = 8;
    world.get(p0, StockHoldings)!.set('ACME', 3);
    world.get(p0, StockHoldings)!.set('BETA', 2);
    world.get(p0, Hand)!.cards.push('item_hike', 'item_seal');
    world.get(p0, LotteryTickets)!.add(17);
    world.get(p0, TokenPosition)!.tile = 9;
    world.get(p0, Heading)!.value = 'Backward';
    world.set(p0, new StaySentence(2));
    world.set(p0, new MoveCap(3));
    world.set(p0, new Detention('Hospital', { kind: 'Turns', n: 4 }));
    world.set(p0, new Possession('BigRich', 5));

    const land = world.q1(LandTag)[0];
    if (land === undefined) throw new Error('棋盘上应当有地块');
    const [landEntity, tag] = land;
    world.get(landEntity, Owner)!.id = 0;
    world.get(landEntity, BuildingLevel)!.level = 2;
    world.get(landEntity, Mortgaged)!.proceeds = 500;
    world.get(landEntity, RentLedger)!.times = 4;
    world.set(landEntity, new LandStatusCell('Sealed', 2));

    world.spawn(new StockId('ACME'), new StockPrice(1_500), new PriceHistory([1_400, 1_500]));
    world.res(CouponBoxes).take(3, 10, 6);
    world.res(Jackpot).pot = 4_200;
    world.res(Jackpot).lastDraw = 17;
    world.res(AtmAccess).player = 0;
    world.res(Corrections).register({
      bearer: p0,
      scope: { kind: 'Domain', domain: 'Rent' },
      adjustment: { kind: 'Scale', by: 0.5 },
      source: 'God',
    });
    recordCompanyEntry(world, 'ACME', 250, '门面服务费');
    world.res(GameSession).lastNews = 3;
    world.res(GameSession).suspensions.suspendStock(2);
    world.res(MarketClock).tick = 12;
    world.spawn(Occupancy.onTile('Roadblock', 1));

    const snap = captureSnapshot(world);
    expect(snap.version).toBe(SAVE_VERSION);
    expect(snap.meta.seed).toBe('7');
    expect(snap.meta.rules.handLimit).toBe(world.res(GameRules).handLimit);

    const me = snap.players.find((p) => p.id === 0)!;
    expect(me.cash).toBe(1_234);
    expect(me.points).toBe(56);
    expect(me.bank).toEqual({
      deposit: 70,
      loan: 8,
      financing: 0,
      loanDueDay: 0,
      bankRejectDays: 0,
      bankHaltDays: 0,
    });
    expect(me.holdings).toEqual([
      ['ACME', 3],
      ['BETA', 2],
    ]);
    expect(me.hand).toEqual(['item_hike', 'item_seal']);
    expect(me.lottery).toEqual([17]);
    expect(me.tile).toBe(9);
    expect(me.heading).toBe('Backward');
    expect(me.stayTurnsLeft).toBe(2);
    expect(me.moveCapTurnsLeft).toBe(3);
    expect(me.detention).toEqual({ place: 'Hospital', term: { kind: 'Turns', n: 4 } });
    expect(me.possession).toEqual({ god: 'BigRich', daysLeft: 5 });

    const myLand = snap.lands.find((l) => l.id === tag.id)!;
    expect(myLand.owner).toBe(0);
    expect(myLand.level).toBe(2);
    expect(myLand.mortgage).toBe(500);
    expect(myLand.rentTimes).toBe(4);
    expect(myLand.status).toEqual({ kind: 'Sealed', daysLeft: 2 });

    expect(snap.stocks).toEqual([{ id: 'ACME', price: 1_500, history: [1_400, 1_500] }]);
    expect(snap.couponBoxes).toEqual([[3, 16]]);
    expect(snap.jackpot).toEqual({ pot: 4_200, lastDraw: 17 });
    expect(snap.atm).toEqual({ player: 0 });
    expect(snap.companyLedgers).toEqual([
      {
        stock: 'ACME',
        year: 2048,
        month: 1,
        entries: [{ date: { year: 2048, month: 1, day: 2 }, amount: 250, why: '门面服务费' }],
      },
    ]);
    expect(snap.session.lastNews).toBe(3);
    expect(snap.session.suspensions.StockMarket).toBe(2);
    expect(snap.marketClock).toBe(12);
    expect(snap.corrections).toEqual([
      {
        bearer: { kind: 'Player', id: 0 },
        scope: { kind: 'Domain', domain: 'Rent' },
        adjustment: { kind: 'Scale', by: 0.5 },
        source: 'God',
      },
    ]);
    expect(snap.order.seats).toEqual([
      { kind: 'Player', id: 0 },
      { kind: 'Player', id: 1 },
    ]);
    expect(snap.occupancy.some((o) => o.kind === 'Roadblock' && o.at.kind === 'OnTile' && o.at.tile === 1)).toBe(
      true,
    );
    expect(snap.decks).toHaveLength(1);
    expect(snap.decks[0]!.kind).toBe('fate');
  });

  it('牌堆与随机流都按「走到哪儿」存，不按种子重算', () => {
    const { world } = makeGame();
    const rng = world.res(Rng);
    const before = captureSnapshot(world).rng;
    const die = rng.rollDie();
    const after = captureSnapshot(world).rng;
    expect(after.dice).not.toBe(before.dice);

    rng.setPositions(before);
    expect(rng.rollDie()).toBe(die);

    const deck = new Deck('item', 'Shuffled');
    const state = deck.state();
    expect(state).toEqual({ draw: [], discard: [] });
  });
});

describe('可存点', () => {
  it('六个理由各自说得出为什么；只有一个形状能存', () => {
    expect(judgeSave(OK)).toBeUndefined();
    expect(judgeSave({ ...OK, walking: true, phase: 'Walking' })).toBe('Walking');
    expect(judgeSave({ ...OK, phase: 'Landed' })).toBe('NotWaitRoll');
    expect(judgeSave({ ...OK, windowOpen: true })).toBe('WindowOpen');
    expect(judgeSave({ ...OK, gateAsking: true })).toBe('GateAsking');
    expect(judgeSave({ ...OK, auctionRunning: true })).toBe('AuctionRunning');
    expect(judgeSave({ ...OK, currentHuman: false })).toBe('ComputerTurn');
    for (const label of Object.values(SAVE_DENY_LABEL)) expect(label.length).toBeGreaterThan(0);
  });

  it('canSave 读的是世界：当前播放的是人、窗口关着才放行', () => {
    const { world, handles } = makeGame();
    const p0 = handles.players[0]!;
    const cell = world.state(TurnPhase);
    cell.current = 'WaitRoll';
    cell.pending = 'WaitRoll';

    expect(canSave(world)).toBeUndefined();
    expect(saveFacts(world).currentHuman).toBe(true);

    world.res(PendingDecision).offer(p0, { kind: 'BankTeller' });
    expect(canSave(world)).toBe('WindowOpen');
    world.res(PendingDecision).clear();

    cell.current = 'Walking';
    cell.pending = 'Walking';
    expect(canSave(world)).toBe('Walking');

    cell.current = 'Landed';
    cell.pending = 'Landed';
    expect(canSave(world)).toBe('NotWaitRoll');

    cell.current = 'WaitRoll';
    cell.pending = 'WaitRoll';
    world.set(p0, Controller.ai(AI_PROFILES.PLAIN));
    expect(canSave(world)).toBe('ComputerTurn');
  });
});
