/**
 * 拍卖台（auction.ts，P9）：轮转、闸门、落槌与破产变卖。
 *
 * 验收读的是「世界变成了什么样」：谁的地、谁的钱、机器还占不占回合 —— 而不是某条日志。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import type { Entity } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import {
  Auction,
  OPEN_DENY_LABEL,
  auctionHoldSystem,
  bidAllowed,
  canOpen,
  closeIfDone,
  recordRaise,
  recordWithdraw,
  stepOf,
  type Lot,
} from '../src/core/game/auction';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet } from '../src/core/game/cards';
import { gainCard } from '../src/core/game/hand';
import { BuildingLevel, Mortgaged, Owner } from '../src/core/game/land';
import { Msg } from '../src/core/game/msgs';
import { Detention, TokenPosition, Wallet } from '../src/core/game/player';
import { TurnPhase, phase, setPhase } from '../src/core/game/phase';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import { Ledger } from '../src/core/game/settle';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

interface Game extends GameHandles {
  app: App;
  board: BoardDef;
}

/** 四人桌：一圈喊价至少要有三个人（开槌的人不算）。 */
function makeGame(seed = 21n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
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

function ledgerOf(g: Game): Ledger {
  return g.app.world.res(Ledger);
}

function auctionOf(g: Game): Auction {
  return g.app.world.res(Auction);
}

function playerId(g: Game, player: Entity): number {
  return ledgerOf(g).idOf(player)!;
}

/** 把一块地写成某个人的（等级、抵押与真买地读的是同一组组件）。 */
function own(g: Game, land: number, owner: number | null, level = 0, mortgaged = false): void {
  const e = g.app.world.res(ActiveBoard).lands.get(land)!;
  g.app.world.get(e, Owner)!.id = owner;
  g.app.world.get(e, BuildingLevel)!.level = level;
  g.app.world.get(e, Mortgaged)!.proceeds = mortgaged ? 100 : 0;
}

function ownerOf(g: Game, land: number): number | null {
  return ledgerOf(g).view(land)!.owner;
}

function cashOf(g: Game, player: Entity): number {
  return ledgerOf(g).balance(player);
}

/** 推到第一位玩家的 `WaitRoll` 并让状态切换落地。 */
function atWaitRoll(g: Game): void {
  step(g, 2);
}

function beat(g: Game, player: Entity, what: 'Raise' | 'Withdraw'): void {
  g.app.world.send(Msg.AuctionMove, { player, what });
  step(g);
}

/** 开局打一张拍卖卡，把拍卖台推到「已经开了一场」。 */
function auctionCard(g: Game, founder: Entity, land: number): Lot {
  atWaitRoll(g);
  // 拍卖卡只拍脚下地块：把开槌人摆到绑定这块地的格子上
  const tile = g.board.tilesBoundToLand(land)[0]!;
  g.app.world.get(founder, TokenPosition)!.tile = tile;
  gainCard(g.app.world, founder, 'item_auction');
  g.app.world.send(Msg.PlayCardRequested, {
    player: founder,
    card: 'item_auction',
    aim: null,
  });
  step(g);
  const lot = auctionOf(g).lot;
  expect(lot).not.toBeNull();
  return lot!;
}

describe('拍卖台：判据', () => {
  it('开不成场的每一条都有名字（灰按钮读同一张表）', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity];
    own(g, 0, playerId(g, p1));
    own(g, 1, playerId(g, p1), 0, true);

    const card = { kind: 'Card', founder: p0 } as const;
    expect(canOpen(ledgerOf(g), 0, card)).toBeUndefined();
    expect(canOpen(ledgerOf(g), 1, card)).toBe('Mortgaged');
    // 拍卖卡不检查地主：无主地、自己的地都能拍（流拍清地主留建筑）
    expect(canOpen(ledgerOf(g), 2, card)).toBeUndefined();
    expect(canOpen(ledgerOf(g), 0, { kind: 'Card', founder: p1 })).toBeUndefined();
    // 其余来路仍守老规矩
    expect(canOpen(ledgerOf(g), 2, { kind: 'Liquidation', dead: p0 })).toBeUndefined();
    expect(canOpen(ledgerOf(g), 0, { kind: 'Public' })).toBe('Private');
    expect(canOpen(ledgerOf(g), 3, { kind: 'Public' })).toBeUndefined();

    // 全场都破产：没有第二个人可以出价（清算场的地此刻本就无主）
    for (const p of g.players) ledgerOf(g).bankrupt(p, 0);
    expect(canOpen(ledgerOf(g), 2, { kind: 'Liquidation', dead: p0 })).toBe('NoBidder');
    expect(OPEN_DENY_LABEL.NoBidder).toBe('场上没有别人可以出价');
  });

  it('出价的四道判据顺序固定：没有场 → 不是你 → 衰神 → 钱', () => {
    expect(bidAllowed({ atLot: false, yours: false, deniedByGod: true, cash: 0, needed: 1 })).toBe(
      'NoAuction',
    );
    expect(bidAllowed({ atLot: true, yours: false, deniedByGod: true, cash: 0, needed: 1 })).toBe(
      'NotYourTurn',
    );
    expect(bidAllowed({ atLot: true, yours: true, deniedByGod: true, cash: 0, needed: 1 })).toBe(
      'GodRefuses',
    );
    expect(bidAllowed({ atLot: true, yours: true, deniedByGod: false, cash: 0, needed: 1 })).toBe(
      'TooBroke',
    );
    expect(
      bidAllowed({ atLot: true, yours: true, deniedByGod: false, cash: 1, needed: 1 }),
    ).toBeUndefined();
  });

  it('一档 = 起拍价的百分之几，夹 50 的下限', () => {
    expect(stepOf(1_500, 10)).toBe(150);
    expect(stepOf(300, 10)).toBe(50);
  });
});

describe('拍卖台：一场', () => {
  it('三圈喊价：开槌的人不在名单里，落槌时地与人钱一起到位', () => {
    const g = makeGame();
    const [p0, p1, p2, p3] = g.players as [Entity, Entity, Entity, Entity];
    own(g, 0, playerId(g, p1));

    const lot = auctionCard(g, p0, 0);
    expect(lot.opening).toBe(1_500);
    expect(lot.step).toBe(150);
    expect(lot.pool).toEqual([p1, p2, p3]);
    expect(lot.bidder()).toBe(p1);

    // 开槌的人喊不动（不在名单里），轮不到的人也不能替当前这位喊
    beat(g, p0, 'Raise');
    expect(auctionOf(g).lot!.high).toBe(1_500);
    beat(g, p2, 'Withdraw');
    expect(auctionOf(g).lot!.pool).toEqual([p1, p2, p3]);

    beat(g, p1, 'Raise'); // 1,500 · 领先
    beat(g, p2, 'Raise'); // 1,650
    beat(g, p3, 'Withdraw');
    beat(g, p1, 'Raise'); // 1,800
    beat(g, p2, 'Withdraw'); // 只剩领先者 → 当场落槌

    expect(auctionOf(g).lot).toBeNull();
    expect(ownerOf(g, 0)).toBe(playerId(g, p1));
    expect(cashOf(g, p1)).toBe(10_000 - 1_800);
    expect(cashOf(g, p0)).toBe(10_000 + 1_800);
    expect(cashOf(g, p2)).toBe(10_000);
    const paid = g.app.world.messages
      .read(Msg.CashChanged, 0)[0]
      .find((m) => m.player === p1 && m.delta === -1_800);
    expect(paid?.cause).toBe('BuyLand');

    const won = g.app.world.messages.read(Msg.AuctionWon, 0)[0][0];
    expect(won).toMatchObject({ player: p1, land: 0, price: 1_800, by: p0 });
  });

  it('落槌时领先者付不出钱：流标，地不转手，开槌的人也不收钱', () => {
    const g = makeGame();
    const [p0, p1, p2, p3] = g.players as [Entity, Entity, Entity, Entity];
    own(g, 0, playerId(g, p1));

    auctionCard(g, p0, 0);
    beat(g, p1, 'Raise'); // 1,500
    beat(g, p2, 'Raise'); // 1,650
    beat(g, p3, 'Withdraw');
    beat(g, p1, 'Raise'); // 1,800
    // 拍卖期间他仍能动 ATM：落槌那一步真的可能付不出（出口是流标，不是先扣再退）
    g.app.world.get(p1, Wallet)!.cash = 0;
    beat(g, p2, 'Withdraw');

    expect(auctionOf(g).lot).toBeNull();
    // 拍卖卡流拍：地主清空，建筑保留
    expect(ownerOf(g, 0)).toBeNull();
    expect(cashOf(g, p1)).toBe(0);
    expect(cashOf(g, p0)).toBe(10_000);
    const failed = g.app.world.messages.read(Msg.AuctionFailed, 0)[0];
    expect(failed).toHaveLength(1);
  });

  it('一圈人全放弃：流标，地不转手且地主清空，回合交回掷骰前', () => {
    const g = makeGame();
    const [p0, p1, p2, p3] = g.players as [Entity, Entity, Entity, Entity];
    own(g, 0, playerId(g, p1));

    auctionCard(g, p0, 0);
    beat(g, p1, 'Withdraw');
    beat(g, p2, 'Withdraw');
    beat(g, p3, 'Withdraw'); // 名单空了 → 流标

    expect(auctionOf(g).lot).toBeNull();
    expect(ownerOf(g, 0)).toBeNull();
    expect(cashOf(g, p0)).toBe(10_000);
    const failed = g.app.world.messages.read(Msg.AuctionFailed, 0)[0];
    expect(failed).toHaveLength(1);
    // 拍卖卡是掷骰前打的：散了场他还要接着走
    step(g);
    expect(phase(g.app.world)).toBe('WaitRoll');
  });

  it('加不起下一档的人可以放弃，但「加价」确实没声音', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity, Entity, Entity];
    own(g, 0, playerId(g, p1));
    g.app.world.get(p1, Wallet)!.cash = 100;

    auctionCard(g, p0, 0);
    expect(auctionOf(g).lot!.bidder()).toBe(p1);

    beat(g, p1, 'Raise');
    expect(g.app.world.messages.read(Msg.BidPlaced, 0)[0]).toHaveLength(0);

    beat(g, p1, 'Withdraw');
    expect(g.app.world.messages.read(Msg.BidWithdrawn, 0)[0]).toHaveLength(1);
    expect(auctionOf(g).lot!.pool).toHaveLength(2);
  });

  it('被拘留的人不在名单里', () => {
    const g = makeGame();
    const [p0, p1, p2, p3] = g.players as [Entity, Entity, Entity, Entity];
    own(g, 0, playerId(g, p1));
    g.app.world.set(p2, new Detention('Jail', { kind: 'Turns', n: 2 }));

    const lot = auctionCard(g, p0, 0);
    expect(lot.pool).toEqual([p1, p3]);
  });

  it('起拍价跟着物价指数走，地上一层楼也算进去', () => {
    const g = makeGame();
    const [p0, p1] = g.players as [Entity, Entity, Entity, Entity];
    own(g, 0, playerId(g, p1), 1);
    g.app.world.res(GameSession).priceIndex = 2;

    const lot = auctionCard(g, p0, 0);
    expect(lot.opening).toBe((1_500 + 800) * 2);
    expect(lot.step).toBe(Math.trunc((lot.opening * 10) / 100));
  });
});

describe('拍卖台：破产变卖', () => {
  it('四处地产抽三块上拍：先抽签再按原序排队，未抽中的那块保持原样', () => {
    const g = makeGame(8n);
    const [p0] = g.players as [Entity, Entity, Entity, Entity];
    const pid = playerId(g, p0);
    own(g, 0, pid, 0);
    own(g, 1, pid, 0);
    own(g, 2, pid, 1);
    own(g, 3, pid, 2);

    ledgerOf(g).bankrupt(p0, 50);
    // 待拍的料必须在抹掉归属的那一刻记下
    expect(auctionOf(g).liquidation).toHaveLength(1);
    expect(auctionOf(g).liquidation[0]!.plots).toEqual([0, 1, 2, 3]);
    // 归属已清空，但楼还站着（清算场不拆楼）
    for (const land of [0, 1, 2, 3]) expect(ownerOf(g, land)).toBeNull();
    expect(ledgerOf(g).view(3)!.level).toBe(2);

    step(g);
    expect(auctionOf(g).lot).not.toBeNull();
    expect(auctionOf(g).standby).toHaveLength(2); // 三块上拍，一处清算

    const started: number[] = [];
    // 三场都靠「全放弃」散场，地不转手，方便只看抽签结果
    for (let round = 0; round < 3; round++) {
      const lot = auctionOf(g).lot;
      expect(lot).not.toBeNull();
      started.push(lot!.land);
      while (auctionOf(g).lot === lot) {
        const bidder = auctionOf(g).lot!.bidder();
        expect(bidder).toBeDefined();
        beat(g, bidder!, 'Withdraw');
      }
    }
    expect(new Set(started).size).toBe(3);
    expect(started.every((l) => l >= 0 && l <= 3)).toBe(true);
    expect(auctionOf(g).liquidation).toEqual([]);
    expect(auctionOf(g).standby).toEqual([]);
    // 没被抽中的那一块仍是「无主、楼还在」
    for (const land of [0, 1, 2, 3]) expect(ownerOf(g, land)).toBeNull();
  });

  it('没有地产的人破产不会开拍卖', () => {
    const g = makeGame();
    const [p0] = g.players as [Entity, Entity, Entity, Entity];
    ledgerOf(g).bankrupt(p0, 50);
    step(g);
    expect(auctionOf(g).liquidation).toEqual([]);
    expect(auctionOf(g).lot).toBeNull();
  });
});

describe('拍卖台：整条队列开不成', () => {
  it('许下的那一槌开不成：回合交回掷骰前，不留在 WaitDecision', () => {
    const g = makeGame();
    atWaitRoll(g);
    const p1 = g.players[1]!;
    own(g, 0, playerId(g, p1));
    own(g, 1, playerId(g, p1), 0, true);
    const auction = auctionOf(g);
    // 许下时还没押出去，开槌前押给了银行 —— 抵押中的地拍不成
    auction.requested = { land: 1, gavel: { kind: 'Card', founder: p1 } };
    setPhase(g.app.world, 'WaitDecision');

    auctionHoldSystem(g.app.world, new SystemRuntime(g.app.world));

    expect(auction.lot).toBeNull();
    expect(auction.requested).toBeNull();
    expect(g.app.world.state(TurnPhase).pending).toBe('WaitRoll');
  });

  it('清算整队都没人可出价：回合交到收尾，不留在 WaitDecision', () => {
    const g = makeGame();
    atWaitRoll(g);
    // 全场都被关着 → 没有第二个人可以出价，清算的每一块都开不成
    for (const p of g.players) g.app.world.set(p, new Detention('Jail', { kind: 'Turns', n: 2 }));
    const auction = auctionOf(g);
    auction.standby.push({ land: 0, gavel: { kind: 'Liquidation', dead: g.players[0]! } });
    setPhase(g.app.world, 'WaitDecision');

    auctionHoldSystem(g.app.world, new SystemRuntime(g.app.world));

    expect(auction.lot).toBeNull();
    expect(auction.standby).toHaveLength(0);
    expect(g.app.world.state(TurnPhase).pending).toBe('TurnEnd');
  });
});

describe('拍卖台：纯函数', () => {
  it('放弃后「该谁」落在被减掉那位的下一位（越界绕回队首）', () => {
    const lot = {
      pool: [1, 2, 3] as Entity[],
      turn: 1,
      high: 100,
      leader: 1,
    } as unknown as Lot;
    recordWithdraw(lot, 2);
    expect(lot.pool).toEqual([1, 3]);
    expect(lot.turn).toBe(1);
    recordWithdraw(lot, 3);
    expect(lot.pool).toEqual([1]);
    expect(lot.turn).toBe(0);
  });

  it('只剩领先者时立刻落槌；只剩非领先者时还要再问一次', () => {
    const lot = {
      pool: [1, 2] as Entity[],
      turn: 1,
      high: 100,
      opening: 50,
      leader: 1,
    } as unknown as Lot;
    expect(closeIfDone(lot)).toBeUndefined();
    lot.pool = [1];
    expect(closeIfDone(lot)).toEqual({ soldTo: 1, price: 100 });
    // 剩下的最后一位不是领先者：必须再问一次，他可能愿意出更高的价
    lot.leader = 2;
    expect(closeIfDone(lot)).toBeUndefined();
    lot.pool = [];
    expect(closeIfDone(lot)).toEqual({ soldTo: 2, price: 100 });
  });

  it('加价后留在名单上，只是轮到下一位', () => {
    const lot = {
      pool: [1, 2, 3] as Entity[],
      turn: 2,
      high: 100,
      leader: null,
    } as unknown as Lot;
    recordRaise(lot, 3, 120);
    expect(lot.high).toBe(120);
    expect(lot.leader).toBe(3);
    expect(lot.turn).toBe(0);
  });
});
