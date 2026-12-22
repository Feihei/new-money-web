/** P14 AI：座位会自己发意图；打分、出错、长跑与「不替人类答题」。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime, sys, type SysFn } from '../src/core/ecs/app';
import type { Entity, World } from '../src/core/ecs/world';
import {
  AiCadence,
  AiClock,
  AiErrands,
  AI_PROFILES,
  auctionCeiling,
  auctionNumbers,
  Candidates,
  Controller,
  aiAnswerSystem,
  aiRollSystem,
  greedy,
  itemUse,
  leverage,
  plotValue,
  profileOf,
  type AiMove,
} from '../src/core/game/ai';
import { ActiveBoard } from '../src/core/game/active';
import { Auction } from '../src/core/game/auction';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { CardSet, ItemCards } from '../src/core/game/cards';
import { gainCard } from '../src/core/game/hand';
import { updateHostility } from '../src/core/game/hostility';
import { BuildingLevel, Owner } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/landing';
import { Msg, type PassiveMove } from '../src/core/game/msgs';
import { MagicRitual, type MagicSpell } from '../src/core/game/magic';
import { TurnOrder } from '../src/core/game/order';
import { phase, setPhase } from '../src/core/game/phase';
import { PassiveGate } from '../src/core/game/passive';
import {
  BankBalance,
  Detention,
  Points,
  StaySentence,
  TokenPosition,
  Villain,
  Wallet,
  type PlayerSetup,
} from '../src/core/game/player';
import { Rng } from '../src/core/rng';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import { Ledger } from '../src/core/game/settle';
import { ShopStock } from '../src/core/game/shop';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const loadBoard = (name: string): BoardDef =>
  parseBoard(readFileSync(new URL(`../public/assets/data/boards/${name}.json`, import.meta.url), 'utf8'));

const HUMAN: PlayerSetup = { name: '人', color: [1, 0.3, 0.3], gender: 'Male', controller: Controller.human() };

function seats(profiles: readonly (typeof AI_PROFILES.THREE)[number][]): PlayerSetup[] {
  return profiles.map((p, i) => ({
    name: `机${i}`,
    color: [0.3, 0.5, 1],
    gender: 'Female',
    controller: Controller.ai(p),
  }));
}

interface Game {
  app: App;
  board: BoardDef;
  handles: GameHandles;
  world: World;
}

function boot(setup: PlayerSetup[], boardName = 'prototype', seed = 7n): Game {
  const board = loadBoard(boardName);
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, { board, seed, setup: { players: setup }, rules: GameRules.instant() });
  // P14 测的是 AI 座位：四位恶人是 P12 的行动者，摘掉他们，世界剩下的人与地
  // 才是 AI 的读数对象。恶犬不用摘 —— 咬完即走，不会再形成吸收态。
  for (const v of handles.villains) {
    handles.order.remove(v);
    app.world.despawn(v);
  }
  return { app, board, handles, world: app.world };
}

/**
 * 测试里的「人类自动驾驶」：替真人座位按按钮，别的什么都不碰。
 *
 * 它与 core 的 AI 是两件事：AI 只答 `Controller.ai` 的座位，这个夹具只答 `human` 那一席。
 */
function humanButtons(human: Entity): SysFn {
  return (w) => {
    const ph = phase(w);
    if (ph === 'WaitRoll') {
      const current = w.res(TurnOrder).current();
      if (current !== human) return;
      if (w.get(human, StaySentence) !== undefined) w.send(Msg.RequestStay, { player: human });
      else w.send(Msg.RequestRoll, { player: human, dice: 0 });
      return;
    }
    if (ph !== 'WaitDecision') return;
    const pending = w.res(PendingDecision).active();
    if (!pending || pending[0] !== human) return;
    const about = pending[1];
    switch (about.kind) {
      case 'Buy': {
        const price = w.res(Ledger).buyPrice(human, about.land);
        w.send(Msg.DecisionChosen, { player: human, action: price === undefined ? 'Decline' : 'Accept' });
        return;
      }
      case 'Upgrade':
        w.send(Msg.DecisionChosen, { player: human, action: 'Decline' });
        return;
      case 'Minigame':
        w.send(Msg.MinigameResult, {
          player: human,
          game: about.game,
          score: Math.floor(w.res(GameRules).payoutOf(about.game).perfect / 2),
          awarded: true,
        });
        return;
      case 'Auction': {
        const lot = w.res(Auction).lot;
        if (lot && lot.bidder() === human) w.send(Msg.AuctionMove, { player: human, what: 'Withdraw' });
        return;
      }
      case 'Passive': {
        const asking = w.res(PassiveGate).asking();
        if (asking && asking[0] === human) w.send(Msg.PassiveAnswered, { player: human, move: { kind: 'Decline' } });
        return;
      }
      case 'Lottery':
      case 'MagicSpell':
      case 'RentNotice':
      case 'Card':
      case 'BankTeller':
      case 'Shop':
      case 'RemoteBuild':
      case 'Build':
      case 'BlessBuild':
      case 'Bail':
        w.send(Msg.DecisionChosen, { player: human, action: 'Acknowledge' });
        return;
      default: {
        const never: never = about;
        throw new Error(`human autopilot: ${JSON.stringify(never)}`);
      }
    }
  };
}

// 延迟取组件，避免在夹具顶部再写一遍 import 列表
function run(g: Game, frames: number): void {
  for (let i = 0; i < frames; i++) g.app.update();
}

describe('AI 基座', () => {
  it('greedy 对 15 个窗口每一种都有答案', () => {
    const rules = new GameRules();
    const cases: [Parameters<typeof greedy>[0], AiMove['kind']][] = [
      [{ kind: 'Buy', land: 1 }, 'Decide'],
      [{ kind: 'Upgrade', land: 1 }, 'Decide'],
      [{ kind: 'RentNotice', land: 1, paid: 100 }, 'Decide'],
      [{ kind: 'Card', card: null }, 'Decide'],
      [{ kind: 'BankTeller' }, 'Decide'],
      [{ kind: 'Shop' }, 'Decide'],
      [{ kind: 'RemoteBuild' }, 'Decide'],
      [{ kind: 'Build', land: 1 }, 'Decide'],
      [{ kind: 'BlessBuild', land: 1 }, 'Decide'],
      [{ kind: 'Lottery' }, 'Ticket'],
      [{ kind: 'Minigame', game: 'pop_balloons' }, 'Score'],
      [{ kind: 'Bail', place: 'Jail' }, 'Decide'],
      [{ kind: 'Passive' }, 'Gate'],
      [{ kind: 'Auction' }, 'Bid'],
      [{ kind: 'MagicSpell', filter: 'Walker' }, 'Decide'],
    ];
    for (const [about, kind] of cases) expect(greedy(about, rules).kind).toBe(kind);
    const score = greedy({ kind: 'Minigame', game: 'pop_balloons' }, rules);
    expect(score).toEqual({ kind: 'Score', game: 'pop_balloons', score: 12 });
    expect(greedy({ kind: 'Buy', land: 1 }, rules)).toEqual({ kind: 'Decide', action: 'Accept' });
    expect(greedy({ kind: 'Auction' }, rules)).toEqual({ kind: 'Bid', what: 'Raise' });
    expect(greedy({ kind: 'Passive' }, rules)).toEqual({ kind: 'Gate', move: { kind: 'Decline' } });
  });

  it('三档性格读成三种人：五个偏好递减、失误率递增', () => {
    const [shark, plain, goody] = AI_PROFILES.THREE;
    for (const key of ['buy', 'debt', 'stock', 'build', 'harm'] as const) {
      expect(shark[key]).toBeGreaterThan(plain[key]);
      expect(plain[key]).toBeGreaterThan(goody[key]);
    }
    expect(shark.fumble).toBeLessThan(plain.fumble);
    expect(plain.fumble).toBeLessThan(goody.fumble);
    for (const p of AI_PROFILES.THREE) {
      for (const key of ['buy', 'debt', 'stock', 'build', 'harm', 'fumble'] as const) {
        expect(p[key]).toBeGreaterThanOrEqual(0);
        expect(p[key]).toBeLessThanOrEqual(1);
      }
    }
  });

  it('候选表：5 分赢 1 分；手滑取第二名；只有一条不越界；同分按加入顺序', () => {
    const table = new Candidates();
    table.add(1, { kind: 'Decide', action: 'Decline' });
    table.add(5, { kind: 'Decide', action: 'Accept' });
    table.add(3, { kind: 'Ticket' });
    expect(table.take(false)).toEqual({ kind: 'Decide', action: 'Accept' });
    expect(table.take(true)).toEqual({ kind: 'Ticket' });

    const only = new Candidates();
    only.add(2, { kind: 'Ticket' });
    expect(only.take(true)).toEqual({ kind: 'Ticket' });

    const tie = new Candidates();
    tie.add(2, { kind: 'Bid', what: 'Raise' });
    tie.add(2, { kind: 'Bid', what: 'Withdraw' });
    expect(tie.take(false)).toEqual({ kind: 'Bid', what: 'Raise' });

    const idle = new Candidates();
    idle.add(0, { kind: 'Decide', action: 'Decline' });
    expect(idle.hasMove()).toBe(false);
  });

  it('回本倍数与净价：回本 0、贵一倍为负、街租叠加为正', () => {
    expect(leverage(0)).toBe(4);
    expect(leverage(1)).toBe(28);
    expect(plotValue(100, 400, 4)).toBe(0);
    expect(plotValue(100, 800, 4)).toBeLessThan(0);
    expect(plotValue(200, 400, 4)).toBeGreaterThan(0);
    expect(itemUse('Mine')).toEqual({ kind: 'Mine', days: 3 });
    expect(itemUse('Roadblock')).toEqual({ kind: 'Roadblock' });
    expect(itemUse('TimeBomb')).toEqual({ kind: 'NotYet' });
  });
});

describe('AI 座位', () => {
  it('每个座位带着配置里给它的 Controller', () => {
    const setup = [HUMAN, ...seats([AI_PROFILES.SHARK, AI_PROFILES.PLAIN, AI_PROFILES.GOODY])];
    const g = boot(setup);
    expect(profileOf(g.world, g.handles.players[0]!)).toBeNull();
    expect(profileOf(g.world, g.handles.players[1]!)?.who).toBe('Shark');
    expect(profileOf(g.world, g.handles.players[2]!)?.who).toBe('Plain');
    expect(profileOf(g.world, g.handles.players[3]!)?.who).toBe('Goody');
  });

  it('同一窗口：人类座位没人答，电脑座位自己答', () => {
    // 只有人类座位的局：窗口挂给他，跑 30 帧仍挂着（没有第二个人来替他答）
    const solo = boot([HUMAN]);
    const human = solo.handles.players[0]!;
    const land = solo.board.lands[0]!.id;
    solo.world.res(PendingDecision).offer(human, { kind: 'Buy', land });
    setPhase(solo.world, 'WaitDecision');
    run(solo, 30);
    expect(solo.world.res(PendingDecision).active()?.[0]).toBe(human);

    // 同一个窗口改挂给电脑座位：30 帧内被它自己答掉
    const g = boot([HUMAN, ...seats([AI_PROFILES.PLAIN])]);
    const ai = g.handles.players[1]!;
    g.world.res(PendingDecision).offer(ai, { kind: 'Buy', land });
    setPhase(g.world, 'WaitDecision');
    run(g, 30);
    expect(g.world.res(PendingDecision).active()).toBeUndefined();
  });

  it('AI 只动自己的随机流：掷骰与牌堆不被它消费', () => {
    const g = boot(seats([AI_PROFILES.PLAIN, AI_PROFILES.SHARK]));
    g.app.update(); // 走到 WaitRoll
    const w = g.world;
    const rng = w.res(Rng);
    const before = rng.positions();
    // 给一个有间隔的节奏，让 charge 真的抽一次 ai 流
    w.setRes(new AiCadence(0.5, 1));
    aiRollSystem(w, new SystemRuntime(w));
    const after = rng.positions();
    expect(after.dice).toBe(before.dice);
    expect(after.cards).toBe(before.cards);
    expect(after.ai).toBeGreaterThan(before.ai);
  });

  it('全 AI 局会自己买地、加盖', () => {
    const g = boot(seats([AI_PROFILES.SHARK, AI_PROFILES.PLAIN, AI_PROFILES.GOODY, AI_PROFILES.SHARK]));
    run(g, 400);
    const ledger = g.world.res(Ledger);
    const owned = ledger.views().filter((v) => v.owner !== null);
    expect(owned.length).toBeGreaterThan(0);
    expect(owned.some((v) => v.level > 0)).toBe(true);
  });

  it('全 AI 局在上海盘会把空商业地立起来（建设窗不再死寂）', () => {
    // 上海盘按新街区规则重排后，种子 7 的旧轨迹提前破产；P2-10 开局六神后种子 2 也不走建设窗；
    // 换种子 3 覆盖同一路径。
    const g = boot(seats([AI_PROFILES.SHARK, AI_PROFILES.PLAIN, AI_PROFILES.SHARK]), 'shanghai', 3n);
    run(g, 3000);
    const ledger = g.world.res(Ledger);
    const empty = g.board.lands.filter((l) => l.landType === 'commercial' && l.buildingKind === undefined);
    expect(empty.length).toBeGreaterThan(0);
    expect(empty.some((l) => ledger.facilityOf(l.id) !== undefined)).toBe(true);
  });

  it('大佬奸不保释人：保释是害人的反面', () => {
    const g = boot(seats([AI_PROFILES.SHARK, AI_PROFILES.PLAIN]));
    const shark = g.handles.players[0]!;
    const other = g.handles.players[1]!;
    g.world.get(shark, Points)!.points = 5000;
    g.world.set(other, new Detention('Jail', { kind: 'UntilBailed' }));
    const pending = g.world.res(PendingDecision);
    pending.offer(shark, { kind: 'Bail', place: 'Jail' });
    setPhase(g.world, 'WaitDecision');

    run(g, 30);

    // 大佬奸答了 Acknowledge（窗口关掉），但没掏点券把人捞出来
    expect(g.world.res(PendingDecision).active()).toBeUndefined();
    expect(g.world.has(other, Detention)).toBe(true);
    expect(g.world.get(shark, Points)!.points).toBe(5000);
  });

  it('逛百货会买一张今天用得上的卡，一回合只买一张', () => {
    const profile = { ...AI_PROFILES.SHARK, fumble: 0 };
    const g = boot(seats([profile, AI_PROFILES.PLAIN]));
    const ai = g.handles.players[0]!;
    const points = g.world.get(ai, Points)!;
    points.points = 500;
    const set = CardSet.fromJson(
      JSON.parse(readFileSync(new URL('../public/assets/data/cards/item_cards.json', import.meta.url), 'utf8')),
    );
    g.world.setRes(new ItemCards(set));
    // 货架上摆两张主动卡与一张被动卡：被动卡没有「今天值多少」那把尺，不该被买
    g.world.res(ShopStock).slots = ['item_grab', 'item_grab', 'item_insulate'];
    g.world.res(PendingDecision).offer(ai, { kind: 'Shop' });
    setPhase(g.world, 'WaitDecision');

    run(g, 30);

    // 买了一张购地卡（35 点）：架上的第二张就是「一回合只买一张」的探针
    expect(points.points).toBe(465);
    expect(g.world.res(ShopStock).slots).toEqual(['item_grab', 'item_insulate']);
    expect(g.world.res(PendingDecision).active()).toBeUndefined();
  });

  it('均富卡 200 点券：现金不低于 2000×物价指数时不买，低于才买来逆风翻盘', () => {
    const profile = { ...AI_PROFILES.SHARK, fumble: 0 };
    const g = boot(seats([profile, AI_PROFILES.PLAIN]));
    const ai = g.handles.players[0]!;
    const points = g.world.get(ai, Points)!;
    points.points = 500;
    const set = CardSet.fromJson(
      JSON.parse(readFileSync(new URL('../public/assets/data/cards/item_cards.json', import.meta.url), 'utf8')),
    );
    g.world.setRes(new ItemCards(set));
    const shop = g.world.res(ShopStock);
    const offerShop = (): void => {
      shop.slots = ['item_share'];
      g.world.res(PendingDecision).offer(ai, { kind: 'Shop' });
      setPhase(g.world, 'WaitDecision');
      run(g, 30);
    };

    offerShop();
    // 现金 10000 高于 2000×物价指数：不买
    expect(points.points).toBe(500);
    expect(shop.slots).toEqual(['item_share']);

    // 现金压到阈值以下：愿意掏 200 点买来翻盘
    g.world.get(ai, Wallet)!.cash = 500;
    offerShop();
    expect(points.points).toBe(300);
    expect(shop.slots).toEqual([]);
  });

  it('被停留的 AI 发的是「停留」而不是「掷骰」', () => {
    const g = boot(seats([AI_PROFILES.PLAIN]));
    const ai = g.handles.players[0]!;
    // 先把 AI 冻住，等回合机停在它的 WaitRoll，再塞一句停留
    g.world.res(AiClock).readyAt = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 50 && phase(g.world) !== 'WaitRoll'; i++) g.app.update();
    expect(phase(g.world)).toBe('WaitRoll');
    expect(g.handles.order.current()).toBe(ai);
    g.world.set(ai, new StaySentence(1));
    g.world.res(AiClock).readyAt = 0;

    run(g, 5);

    // 只有发 RequestStay 才会被 takeStaySystem 消费掉；发掷骰则这句永远挂着
    expect(g.world.has(ai, StaySentence)).toBe(false);
  });

  it('魔法屋：电脑不选 6、11 号；自己在名单里就固定 6 号（06 §6.1 步骤 2）', () => {
    const profiles = [AI_PROFILES.SHARK, AI_PROFILES.PLAIN, AI_PROFILES.GOODY];
    const g = boot(seats(profiles));
    const w = g.world;
    const ai = g.handles.players[0]!;
    const other = g.handles.players[1]!;
    const magic = w.res(MagicRitual);
    const picked: MagicSpell[] = [];
    let cursor = 0;

    // 不在名单里：电脑只在 0..5、7..10 号里挑（6、11 号永不出现）
    for (const profile of profiles) {
      for (let round = 0; round < 5; round++) {
        magic.draft = ['TopCash', [other]];
        w.res(PendingDecision).offer(ai, { kind: 'MagicSpell', filter: 'TopCash' });
        setPhase(w, 'WaitDecision');
        aiAnswerSystem(w, new SystemRuntime(w));
        const [batch, next] = w.messages.read(Msg.MagicSpellPicked, cursor);
        cursor = next;
        expect(batch).toHaveLength(1);
        picked.push(batch[0]!.spell);
        w.res(PendingDecision).clear();
      }
    }
    for (const spell of picked) {
      expect(spell).not.toBe('GainCard');
      expect(spell).not.toBe('AuctionHere');
    }

    // 自己在名单里 → 固定 6 号「得一张卡片」
    magic.draft = ['TopCash', [ai]];
    w.res(PendingDecision).offer(ai, { kind: 'MagicSpell', filter: 'TopCash' });
    setPhase(w, 'WaitDecision');
    aiAnswerSystem(w, new SystemRuntime(w));
    const [batch] = w.messages.read(Msg.MagicSpellPicked, cursor);
    expect(batch.at(-1)!.spell).toBe('GainCard');
  });

  it('1 人类 + 3 AI 能走到 GameOver，中途不停摆', () => {    const setup = [HUMAN, ...seats([AI_PROFILES.SHARK, AI_PROFILES.PLAIN, AI_PROFILES.GOODY])];
    const g = boot(setup);
    const human = g.handles.players[0]!;
    g.app.addSystems('PreUpdate', sys('human_buttons', humanButtons(human)));

    for (let i = 0; i < 150_000 && phase(g.world) !== 'Over'; i++) g.app.update();
    expect(phase(g.world)).toBe('Over');
    expect(g.handles.session.turnCount).toBeGreaterThan(50);
  });
});

// ===== P2-12：AI 的三条判据与敌意选目标 =====

const itemCardSet = (): CardSet =>
  CardSet.fromJson(
    JSON.parse(readFileSync(new URL('../public/assets/data/cards/item_cards.json', import.meta.url), 'utf8')),
  );

describe('P2-12：AI 的三条判据', () => {
  it('买地判据（07 §3.3(1)）：现金 + 存款 − 价格 > min(初始资金 5%, 7000)×PI', () => {
    const g = boot([HUMAN, ...seats([{ ...AI_PROFILES.PLAIN, fumble: 0 }])]);
    const w = g.world;
    const ai = g.handles.players[1]!;
    const ledger = w.res(Ledger);
    const land = g.board.lands[0]!.id;
    const price = ledger.buyPrice(ai, land)!;
    const pi = w.res(GameSession).priceIndex;
    const reserve = Math.min(Math.trunc(w.res(GameRules).startCash * 0.05), 7000) * pi;
    const wallet = w.get(ai, Wallet)!;
    const bank = w.get(ai, BankBalance)!;
    const offer = (): void => {
      w.res(PendingDecision).offer(ai, { kind: 'Buy', land });
      setPhase(w, 'WaitDecision');
      run(g, 30);
    };

    // 现金 + 存款 − 价格 恰好等于保底 → 不买（判据是**严格大于**）
    wallet.cash = price;
    bank.deposit = reserve;
    offer();
    expect(ledger.view(land)!.owner).toBeNull();

    // 压过保底一线：买
    bank.deposit = reserve + 1;
    offer();
    expect(ledger.view(land)!.owner).toBe(ledger.idOf(ai));
  });

  it('每回合只试一种（07 §3.2 第 4 步）：抽到道具就不出牌，抽到卡就不埋东西', () => {
    let triedCard = 0;
    for (const seed of [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]) {
      const g = boot(seats([{ ...AI_PROFILES.SHARK, fumble: 0 }, AI_PROFILES.PLAIN]), 'prototype', seed);
      const w = g.world;
      const ai = g.handles.players[0]!;
      const other = g.handles.players[1]!;
      w.setRes(new ItemCards(itemCardSet()));
      // 对方名下有值钱的地 → 陷害卡值得打
      const e = w.res(ActiveBoard).lands.get(0)!;
      w.get(e, Owner)!.id = w.res(Ledger).idOf(other)!;
      w.get(e, BuildingLevel)!.level = 2;
      gainCard(w, ai, 'item_frame');

      // 冻住电脑，等回合机停在它的 WaitRoll
      w.res(AiClock).readyAt = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 50 && phase(w) !== 'WaitRoll'; i++) g.app.update();
      expect(w.res(TurnOrder).current()).toBe(ai);
      w.res(AiClock).readyAt = 0;
      run(g, 5);

      const errands = w.res(AiErrands);
      expect(errands.tried?.player).toBe(ai);
      if (errands.tried?.what === 'Card') {
        triedCard += 1;
        expect(errands.playedCard, '抽到卡就出牌').not.toBeNull();
        expect(errands.planted, '抽到卡就不埋东西').toBeNull();
      } else {
        expect(errands.playedCard, '抽到道具就不出牌').toBeNull();
      }
    }
    expect(triedCard, '八个种子里至少有一个抽到卡').toBeGreaterThan(0);
  });

  it('拍卖出价上限（07 §3.3(9)）：稀缺系数、估值、封顶与现金三者取小', () => {
    const n = auctionNumbers({
      level: 2,
      same: 0,
      opening: 1000,
      price: 1000,
      pi: 1,
      free: 0,
      total: 10,
      r: 0.5,
      capRand: 0,
    });
    expect(n.scarcity).toBe(6); // 6 − 4 × 0/10
    expect(n.value).toBe(Math.trunc(((2 >> 1) + 1) * 1000 * 1 * 6 * 0.5));
    expect(n.cap).toBe(3000); // 地价 × PI × (3 + 0)
    expect(auctionCeiling(n, 999_999)).toBe(Math.min(n.value, n.cap));
    expect(auctionCeiling(n, 100), '现金不够时以现金为上限').toBe(100);

    // 估值这一头也能当上限：封顶给得够高时就是估值说了算
    const rich = auctionNumbers({
      level: 0,
      same: 0,
      opening: 1000,
      price: 10000,
      pi: 1,
      free: 0,
      total: 10,
      r: 0.5,
      capRand: 0,
    });
    expect(rich.cap).toBe(30000);
    expect(auctionCeiling(rich, 999_999)).toBe(rich.value);

    // 地越稀缺，估值越低（稀缺系数 = 6 − 4 × 无主占比）
    const plenty = auctionNumbers({
      level: 2,
      same: 0,
      opening: 1000,
      price: 1000,
      pi: 1,
      free: 10,
      total: 10,
      r: 0.5,
      capRand: 0,
    });
    expect(plenty.scarcity).toBe(2);
    expect(plenty.value).toBeLessThan(n.value);

    // 同一路段自己手里的地越多，估值越高
    const own = auctionNumbers({
      level: 2,
      same: 2,
      opening: 1000,
      price: 1000,
      pi: 1,
      free: 0,
      total: 10,
      r: 0.5,
      capRand: 0,
    });
    expect(own.value).toBeGreaterThan(n.value);
  });
});

describe('P2-12：AI 用敌意值选目标', () => {
  it('嫁祸卡的对象是敌意值最高的那位（04 §2.6）', () => {
    const g = boot(seats([{ ...AI_PROFILES.SHARK, fumble: 0 }, AI_PROFILES.PLAIN, AI_PROFILES.PLAIN]));
    const w = g.world;
    const [ai, rich, hated] = g.handles.players as [Entity, Entity, Entity];
    w.setRes(new ItemCards(itemCardSet()));
    // 对方名下有一块 5 级的徐家汇：过路费 8000（够大，嫁祸卡会被问起）
    const e = w.res(ActiveBoard).lands.get(3)!;
    w.get(e, Owner)!.id = w.res(Ledger).idOf(rich)!;
    w.get(e, BuildingLevel)!.level = 5;
    // 嫁祸卡在 AI 手里
    gainCard(w, ai, 'item_shift');
    // 「最恨的那位」什么地产都没有，只是敌意值最高
    updateHostility(w, ai, hated, 500);

    // 让电脑走到自己的回合，再踩上那块地
    w.res(AiClock).readyAt = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 50 && phase(w) !== 'WaitRoll'; i++) g.app.update();
    expect(w.res(TurnOrder).current()).toBe(ai);
    w.get(ai, TokenPosition)!.tile = g.board.tilesBoundToLand(3)[0]!;
    setPhase(w, 'Landed');
    g.app.update();

    // 门在问「嫁祸给谁」
    expect(w.res(PassiveGate).asking()?.[1]).toBe('Shift');

    w.res(AiClock).readyAt = 0;
    aiAnswerSystem(w, new SystemRuntime(w));
    const answers = w.messages.read(Msg.PassiveAnswered, 0)[0] as { move: PassiveMove }[];
    expect(answers.at(-1)!.move).toEqual({ kind: 'Shift', to: hated });
  });

  it('陷害卡打的是最恨的那位，不是最值钱的那位（04 §2.6）', () => {
    let played = 0;
    for (const seed of [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]) {
      const g = boot(seats([{ ...AI_PROFILES.SHARK, fumble: 0 }, AI_PROFILES.PLAIN, AI_PROFILES.PLAIN]), 'prototype', seed);
      const w = g.world;
      const [ai, rich, hated] = g.handles.players as [Entity, Entity, Entity];
      w.setRes(new ItemCards(itemCardSet()));
      // 「最值钱的那位」：名下有一块 2 级的南京路
      const e = w.res(ActiveBoard).lands.get(0)!;
      w.get(e, Owner)!.id = w.res(Ledger).idOf(rich)!;
      w.get(e, BuildingLevel)!.level = 2;
      // 「最恨的那位」：什么地产都没有，但敌意值最高
      updateHostility(w, ai, hated, 500);
      gainCard(w, ai, 'item_frame');

      w.res(AiClock).readyAt = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 50 && phase(w) !== 'WaitRoll'; i++) g.app.update();
      expect(w.res(TurnOrder).current()).toBe(ai);
      w.res(AiClock).readyAt = 0;
      run(g, 5);

      const errands = w.res(AiErrands);
      if (errands.tried?.what !== 'Card') continue; // 这一位抽到的是道具（每回合只试一种）
      expect(errands.playedCard, '抽到卡就出牌').not.toBeNull();
      played += 1;
      // 陷害卡的效果就是「关进监狱 5 天」—— 看世界状态，不看消息（消息一出就被消费掉了）
      expect(w.get(hated, Detention), '打的是最恨的那位').toBeDefined();
      expect(w.get(rich, Detention), '不是最值钱的那位').toBeUndefined();
    }
    expect(played, '八个种子里至少有一个抽到卡').toBeGreaterThan(0);
  });
});
