/** 垂直切片的端到端验收：回合机 → 行走 → 落格 → 买地/收租/加盖 → 破产。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { canUpgrade, calculateRent, estateValue, ownsFullGroup, priceIndex } from '../src/core/game/economy';
import { Rng } from '../src/core/rng';
import { BuildingLevel, Mortgaged, Owner } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { TurnOrder } from '../src/core/game/order';
import { phase, setPhase, TurnPhase } from '../src/core/game/phase';
import { Detention, Mount, StaySentence, TokenPosition, WalkQueue, Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { GameSession } from '../src/core/game/session';
import { Ledger } from '../src/core/game/settle';
import { planWalk, stepsDue } from '../src/core/game/walk';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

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

function makeGame(seed = 7n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, { board, seed, rules: GameRules.instant() });
  const ev = new Events(app.world);
  for (const t of [
    Msg.TurnStarted,
    Msg.TurnEnded,
    Msg.DiceRolled,
    Msg.WalkStarted,
    Msg.TileStepped,
    Msg.PlayerArrived,
    Msg.BuyOffered,
    Msg.LandBought,
    Msg.UpgradeOffered,
    Msg.UpgradeBlocked,
    Msg.LandUpgraded,
    Msg.RentDue,
    Msg.CashChanged,
    Msg.PlayerBankrupt,
    Msg.GameOver,
    Msg.StaySkipped,
    Msg.StayLifted,
    Msg.DetentionSkipped,
    Msg.DetentionLifted,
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

function landEntity(g: Game, land: number): Entity {
  const e = g.app.world.res(ActiveBoard).lands.get(land);
  if (e === undefined) throw new Error(`land ${land} missing`);
  return e;
}

/** 把当前玩家挪到某格并把状态机推进到 Landed（走步本身另有 e2e 用例）。 */
function forceLanding(g: Game, player: Entity, tile: number): void {
  g.app.world.get(player, TokenPosition)!.tile = tile;
  setPhase(g.app.world, 'Landed');
  step(g);
}

function autoplay(g: Game, targetTurns: number): void {
  let sentRoll: string | null = null;
  let sentDecision: string | null = null;
  for (let i = 0; i < 4000 && g.session.turnCount < targetTurns; i++) {
    const w = g.app.world;
    const ph = phase(w);
    if (ph === 'WaitRoll') {
      const key = `${g.session.turnCount}:${g.order.current()}`;
      if (sentRoll !== key) {
        sentRoll = key;
        w.send(Msg.RequestRoll, { player: g.order.current()!, dice: 0 });
      }
    } else if (ph === 'WaitDecision') {
      const pending = w.res(PendingDecision).active();
      if (pending) {
        const [asked, about] = pending;
        if (about.kind === 'Auction') {
          // 拍卖窗：当前出价人放弃，拍卖台自己轮到下一位或落槌
          w.send(Msg.AuctionMove, { player: asked, what: 'Withdraw' });
        } else {
          const key = `${g.session.turnCount}:${asked}:${about.kind}`;
          if (sentDecision !== key) {
            sentDecision = key;
            const action = about.kind === 'Buy' ? 'Accept' : about.kind === 'Upgrade' ? 'Decline' : 'Acknowledge';
            w.send(Msg.DecisionChosen, { player: asked, action });
          }
        }
      }
    }
    // 物价指数（原版 02 §1）：候选 = trunc(trunc(Σ存活总资产 / 存活人数) / 每人开局资金)，只升不降。
    // 它在 DayEnd 链最前面算（先于股票日更新）；pending 已是 DayEnd 说明下一帧就跑那一链，
    // 此刻按当前世界算出预期，再走一步核对。
    const dayEndNext = w.state(TurnPhase).pending === 'DayEnd';
    const before = g.session.priceIndex;
    const ledger = w.res(Ledger);
    const candidate = dayEndNext
      ? priceIndex(ledger.totalAssets(), ledger.aliveCount(), g.rules.startCash)
      : undefined;
    step(g);
    if (dayEndNext) {
      expect(g.session.priceIndex, '物价指数 = 平均总资产 ÷ 每人开局资金，只升不降').toBe(
        Math.max(before, candidate!),
      );
    } else {
      expect(g.session.priceIndex, '物价指数只在 DayEnd 变').toBe(before);
    }
  }
  expect(g.session.turnCount, 'autoplay 没有跑够回合').toBeGreaterThanOrEqual(targetTurns);
}

describe('走路算术', () => {
  it('steps_due 按步时换算并封顶', () => {
    expect(stepsDue(0, 0.18, 5)).toBe(0);
    expect(stepsDue(0.19, 0.18, 5)).toBe(1);
    expect(stepsDue(10, 0.18, 5)).toBe(5);
    expect(stepsDue(0, 0, 5)).toBe(5);
  });

  it('plan_walk：乌龟夹步只改实际步数，骰面照记', () => {
    const b = loadBoard('prototype');
    const capped = planWalk(b, 0, 'Forward', 5, 2);
    expect(capped.rolled).toBe(5);
    expect(capped.moved).toBe(1);
    expect(capped.path).toEqual([1]);
    expect(capped.to).toBe(1);
    expect(capped.rolledTo).toBe(5);
    expect(capped.capLeft).toBe(1);

    const backward = planWalk(b, 0, 'Backward', 3, undefined);
    expect(backward.path).toEqual([20, 19, 18]);
    expect(backward.to).toBe(18);
    expect(backward.capLeft).toBeUndefined();
  });
});

describe('经济纯函数', () => {
  it('整条街叠加租金，抵押/查封短路为 0', () => {
    const b = loadBoard('prototype');
    const rules = new GameRules();
    const brown0 = { id: 0, group: 'brown', owner: 0, level: 0, mortgaged: false, status: null, ownerDetained: false };
    const brown1 = { id: 1, group: 'brown', owner: 0, level: 0, mortgaged: false, status: null, ownerDetained: false };
    expect(calculateRent(b, brown0, [brown0, brown1], rules)).toBe(120);
    expect(calculateRent(b, brown0, [brown0, { ...brown1, owner: 1 }], rules)).toBe(60);
    expect(calculateRent(b, brown0, [brown0, brown1], rules)).toBe(120);
    expect(calculateRent(b, { ...brown0, mortgaged: true }, [brown0, brown1], rules)).toBe(0);
    expect(calculateRent(b, { ...brown0, status: 'Sealed' }, [brown0, brown1], rules)).toBe(0);

    const hikeView = { ...brown0, status: 'PriceHike' as const };
    expect(calculateRent(b, hikeView, [hikeView, brown1], rules)).toBe(180);
    const dropView = { ...brown0, status: 'PriceDrop' as const };
    expect(calculateRent(b, dropView, [dropView, brown1], rules)).toBe(90);
  });

  it('住宅地只要自己的就能加盖，抵押/满级/非业主/现金不足仍拒绝', () => {
    const mk = (id: number, owner: number | null, level = 0, mortgaged = false) => ({
      id,
      group: 'brown',
      owner,
      level,
      mortgaged,
      status: null,
      ownerDetained: false,
    });
    expect(ownsFullGroup([mk(0, 0), mk(1, 0)], 0, 'brown')).toBe(true);
    expect(ownsFullGroup([mk(0, 0), mk(1, 1)], 0, 'brown')).toBe(false);
    expect(ownsFullGroup([mk(0, 0, 0, true), mk(1, 0)], 0, 'brown')).toBe(false);
    const rules = new GameRules();
    expect(canUpgrade(mk(0, 0), 0, 800, 20_000, rules)).toBe(true);
    expect(canUpgrade(mk(0, 0), 1, 800, 20_000, rules)).toBe(false);
    expect(canUpgrade(mk(0, 0, 0, true), 0, 800, 20_000, rules)).toBe(false);
    expect(canUpgrade(mk(0, 0, rules.maxBuildingLevel), 0, 800, 20_000, rules)).toBe(false);
    expect(canUpgrade(mk(0, 0), 0, 800, 100, rules)).toBe(false);
  });

  it('price_index：平均总资产 ÷ 每人开局资金，两次向零取整，负资产按 0', () => {
    expect(priceIndex(40_000, 2, 20_000)).toBe(1);
    expect(priceIndex(80_000, 2, 20_000)).toBe(2);
    expect(priceIndex(79_999, 2, 20_000)).toBe(1);
    expect(priceIndex(30_000, 2, 20_000)).toBe(0);
    expect(priceIndex(-5, 2, 20_000)).toBe(0);
    expect(priceIndex(10, 0, 20_000)).toBe(1);
    expect(priceIndex(10, 2, 0)).toBe(1);
    const b = loadBoard('prototype');
    const view = { id: 0, group: 'brown', owner: 0, level: 2, mortgaged: false, status: null, ownerDetained: false };
    expect(estateValue(b, view)).toBe(1500 + 800 * 2);
  });
});

describe('回合轮转', () => {
  it('current_active 跳过破产，advance 从下一位起找', () => {
    const order = new TurnOrder([0, 1, 2]);
    expect(order.current()).toBe(0);
    expect(order.currentActive((e) => e !== 0)).toBe(1);
    expect(order.cursor).toBe(1);
    expect(order.advanceToActive((e) => e !== 1)).toBe(2);
    expect(order.advanceToActive((e) => e !== 2)).toBe(0);
  });
});

describe('端到端：掷骰 → 走步 → 落格', () => {
  it('载具决定骰子颗数，骰面与随机流逐位一致', () => {
    const g = makeGame(11n);
    const p0 = g.players[0]!;
    const w = g.app.world;
    w.set(p0, new Mount('Bike'));
    step(g); // Boot → TurnStart → WaitRoll

    w.send(Msg.RequestRoll, { player: p0, dice: 0 });
    step(g);

    const rolled = g.ev.of(Msg.DiceRolled);
    expect(rolled.length).toBe(1);
    expect(rolled[0]!.dice).toBe(2);
    expect(rolled[0]!.faces.slice(0, 2).every((f) => f >= 1 && f <= 6)).toBe(true);
    expect(rolled[0]!.steps).toBe(rolled[0]!.faces[0]! + rolled[0]!.faces[1]!);

    const rng = new Rng(11n);
    expect(rolled[0]!.faces.slice(0, 2)).toEqual([rng.rollDie(), rng.rollDie()]);

    const pos = w.get(p0, TokenPosition)!;
    expect(pos.tile).toBe(rolled[0]!.to);
  });

  it('走完每一格都有 TileStepped，到站发 PlayerArrived 并进入落格', () => {
    const g = makeGame(5n);
    const p0 = g.players[0]!;
    step(g);
    g.app.world.send(Msg.RequestRoll, { player: p0, dice: 0 });
    step(g, 6);

    const steps = g.ev.of(Msg.TileStepped);
    const arrived = g.ev.of(Msg.PlayerArrived);
    expect(steps.length).toBeGreaterThanOrEqual(1);
    expect(g.ev.of(Msg.PlayerArrived).length).toBe(1);
    expect(arrived[0]!.to).toBe(steps[steps.length - 1]!.tile);
    expect(['Landed', 'WaitDecision']).toContain(phase(g.app.world));
  });
});

describe('落地流程', () => {
  it('无主地报价 → 成交扣钱过户；物价指数保持中性', () => {
    const g = makeGame(3n);
    const p0 = g.players[0]!;
    const w = g.app.world;
    step(g);

    forceLanding(g, p0, 1);
    expect(g.ev.of(Msg.BuyOffered).length).toBe(1);
    expect(w.res(PendingDecision).active()).toEqual([p0, { kind: 'Buy', land: 0 }]);

    w.send(Msg.DecisionChosen, { player: p0, action: 'Accept' });
    step(g);

    expect(g.ev.of(Msg.LandBought)).toEqual([{ player: p0, land: 0, price: 1500 }]);
    expect(g.ev.of(Msg.CashChanged)).toContainEqual({
      player: p0,
      delta: -1500,
      balance: 8_500,
      cause: 'BuyLand',
    });
    expect(w.get(p0, Wallet)!.cash).toBe(8_500);
    expect(w.get(landEntity(g, 0), Owner)!.id).toBe(0);

    // 回合收尾再走一格 → 物价指数必须还是 1（买地是中性交易）
    step(g, 2);
    expect(g.session.priceIndex).toBe(1);
  });

  it('拒绝购买：什么都不动，回合照常收尾', () => {
    const g = makeGame(3n);
    const p0 = g.players[0]!;
    const w = g.app.world;
    step(g);
    forceLanding(g, p0, 1);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Decline' });
    step(g);
    expect(g.ev.of(Msg.LandBought)).toEqual([]);
    expect(w.get(p0, Wallet)!.cash).toBe(10_000);
    expect(w.get(landEntity(g, 0), Owner)!.id).toBeNull();
  });

  it('踩别人的整条街：租金按同街各块相加', () => {
    const g = makeGame(9n);
    const w = g.app.world;
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    step(g);
    // p1 走、p0 收租：把轮转挪到 p1
    g.order.cursor = 1;
    w.get(landEntity(g, 0), Owner)!.id = 0;
    w.get(landEntity(g, 1), Owner)!.id = 0;

    forceLanding(g, p1, 1);
    step(g); // 回答收据

    expect(g.ev.of(Msg.RentDue)).toEqual([{ payer: p1, owner: p0, land: 0, amount: 120 }]);
    const rent = g.ev.of(Msg.CashChanged).find((m) => m.player === p1 && m.delta === -120);
    expect(rent?.cause).toBeUndefined();
    expect(w.get(p1, Wallet)!.cash).toBe(9_880);
    expect(w.get(p0, Wallet)!.cash).toBe(10_120);
    expect(w.res(PendingDecision).active()?.[1]).toEqual({ kind: 'RentNotice', land: 0, paid: 120 });

    w.send(Msg.DecisionChosen, { player: p1, action: 'Acknowledge' });
    step(g);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('抵押中的地不收租：没有收据也没有窗口', () => {
    const g = makeGame(9n);
    const w = g.app.world;
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    step(g);
    g.order.cursor = 1;
    w.get(landEntity(g, 0), Owner)!.id = 0;
    w.set(landEntity(g, 0), new Mortgaged(750));

    forceLanding(g, p1, 1);
    step(g);
    expect(g.ev.of(Msg.RentDue)).toEqual([]);
    expect(w.res(PendingDecision).active()).toBeUndefined();
    expect(phase(w)).toBe('TurnEnd');
  });

  it('自己的住宅地：报价加盖 → 成交升级；同块可继续逐层加盖', () => {
    const g = makeGame(13n);
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g);
    w.get(landEntity(g, 0), Owner)!.id = 0;

    forceLanding(g, p0, 1);
    expect(g.ev.of(Msg.UpgradeOffered)).toEqual([{ player: p0, land: 0, cost: 800 }]);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Accept' });
    step(g);
    expect(g.ev.of(Msg.LandUpgraded)).toEqual([{ player: p0, land: 0, newLevel: 1 }]);
    expect(g.ev.of(Msg.CashChanged)).toContainEqual({
      player: p0,
      delta: -800,
      balance: 9_200,
      cause: 'Upgrade',
    });
    expect(w.get(landEntity(g, 0), BuildingLevel)!.level).toBe(1);
    expect(w.get(p0, Wallet)!.cash).toBe(9_200);

    // 只有这一块地、没有整街垄断，也能继续把同一块升到 2 层
    g.app.world.get(p0, TokenPosition)!.tile = 1;
    setPhase(w, 'Landed');
    step(g, 2);
    expect(g.ev.of(Msg.UpgradeOffered).length).toBe(2);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Accept' });
    step(g);
    expect(w.get(landEntity(g, 0), BuildingLevel)!.level).toBe(2);
    expect(g.ev.of(Msg.LandUpgraded).length).toBe(2);
    expect(w.get(p0, Wallet)!.cash).toBe(8_400);
  });

  it('住宅未垄断：单块自己的地也能报价并加盖', () => {
    const g = makeGame(17n);
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g);
    w.get(landEntity(g, 0), Owner)!.id = 0;

    forceLanding(g, p0, 1);
    expect(g.ev.of(Msg.UpgradeOffered)).toEqual([{ player: p0, land: 0, cost: 800 }]);
    expect(w.res(PendingDecision).active()).toEqual([p0, { kind: 'Upgrade', land: 0 }]);
    w.send(Msg.DecisionChosen, { player: p0, action: 'Accept' });
    step(g);
    expect(g.ev.of(Msg.UpgradeBlocked)).toEqual([]);
    expect(g.ev.of(Msg.LandUpgraded)).toEqual([{ player: p0, land: 0, newLevel: 1 }]);
    expect(w.get(landEntity(g, 0), BuildingLevel)!.level).toBe(1);
    expect(w.get(p0, Wallet)!.cash).toBe(9_200);
  });

  it('抵押的住宅不报价，但发 UpgradeBlocked 说清原因', () => {
    const g = makeGame(17n);
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g);
    w.get(landEntity(g, 0), Owner)!.id = 0;
    w.set(landEntity(g, 0), new Mortgaged(750));

    forceLanding(g, p0, 1);
    expect(g.ev.of(Msg.UpgradeOffered)).toEqual([]);
    expect(g.ev.of(Msg.UpgradeBlocked)).toEqual([{ player: p0, land: 0, reason: 'Mortgaged' }]);
    expect(w.res(PendingDecision).active()).toBeUndefined();
    step(g);
    expect(phase(w)).toBe('TurnEnd');
  });

  it('付不起租金：当场破产，剩一人即终局', () => {
    const g = makeGame(21n);
    const w = g.app.world;
    const [p0, p1] = [g.players[0]!, g.players[1]!];
    step(g);
    w.get(landEntity(g, 0), Owner)!.id = 1;
    w.get(landEntity(g, 1), Owner)!.id = 1;
    w.get(p0, Wallet)!.cash = 100;

    forceLanding(g, p0, 1);
    step(g, 3);

    expect(g.ev.of(Msg.PlayerBankrupt)).toEqual([{ player: p0, unpaid: 120 }]);
    expect(w.get(p0, Wallet)!.cash).toBe(0);
    expect(w.get(landEntity(g, 0), Owner)!.id).toBe(1);
    expect(g.ev.of(Msg.GameOver)).toEqual([{ winner: p1 }]);
    expect(phase(w)).toBe('Over');
  });
});

describe('停留与拘留', () => {
  it('停留计时字面递减：先 StaySkipped 再 StayLifted，且这一回合不许掷骰', () => {
    const g = makeGame(2n);
    const w = g.app.world;
    const p0 = g.players[0]!;
    step(g); // WaitRoll
    w.set(p0, new StaySentence(2));
    w.send(Msg.RequestRoll, { player: p0, dice: 0 });
    w.send(Msg.RequestStay, { player: p0 });
    step(g);

    expect(g.ev.of(Msg.DiceRolled)).toEqual([]);
    expect(g.ev.of(Msg.StaySkipped)).toEqual([{ player: p0, turnsLeft: 1 }]);
    expect(w.get(p0, StaySentence)!.turnsLeft).toBe(1);
    expect(w.state(TurnPhase).pending).toBe('TurnEnd');
  });

  it('拘留按原版计数器：设 N 天 = 跳 N 个自己的回合，第 N+1 个回合才放人', () => {
    const g = makeGame(2n);
    const w = g.app.world;
    const p0 = g.players[0]!;
    const p1 = g.players[1]!;
    w.set(p0, new Detention('Jail', { kind: 'Turns', n: 3 }));
    // 另一位每回合原地停留，让轮转自己转起来
    w.set(p1, new StaySentence(99));

    for (let i = 0; i < 200; i++) {
      if (phase(w) === 'WaitRoll' && g.order.current() === p1) {
        w.send(Msg.RequestStay, { player: p1 });
      }
      step(g);
      if (phase(w) === 'WaitRoll' && g.order.current() === p0) break;
    }

    expect(g.ev.of(Msg.DetentionSkipped)).toEqual([
      { player: p0, place: 'Jail', left: 2 },
      { player: p0, place: 'Jail', left: 1 },
      { player: p0, place: 'Jail', left: 0 },
    ]);
    expect(w.has(p0, Detention)).toBe(false);
    expect(g.ev.of(Msg.DetentionLifted)).toHaveLength(1);
    expect(phase(w)).toBe('WaitRoll');
    expect(g.order.current()).toBe(p0);
  });

  it('笼中没有钟：永远跳过，放人只有保释', () => {
    const g = makeGame(2n);
    const w = g.app.world;
    const p0 = g.players[0]!;
    w.set(p0, new Detention('Hospital', { kind: 'UntilBailed' }));
    step(g);
    expect(g.ev.of(Msg.DetentionSkipped)).toEqual([{ player: p0, place: 'Hospital', left: null }]);
    expect(w.get(p0, Detention)).toBeDefined();
  });
});

describe('自动跑局', () => {
  it('连跑 20 回合：现金流水可审计、物价指数只从货币供应推、位置始终合法', () => {
    const g = makeGame(18n);
    autoplay(g, 20);

    const w = g.app.world;
    expect(g.session.turnCount).toBeGreaterThanOrEqual(20);
    expect(phase(w)).not.toBe('Over');

    const deltas = new Map<Entity, number>();
    for (const c of g.ev.of(Msg.CashChanged)) {
      deltas.set(c.player, (deltas.get(c.player) ?? 0) + c.delta);
    }
    for (const p of g.players) {
      expect(w.get(p, Wallet)!.cash).toBe(10_000 + (deltas.get(p) ?? 0));
    }

    // 「中性」不是「必须等于 1」：事件费付给公司（外部对手方）会从全场资产里带走一截，
    // 指数跟着往下走；公司账与分红（P10d②）接上之后这条回路才会闭。这里钉的是口径本身。
    // 递推本身已由 `autoplay` 在每一帧更新时验过；这里只剩下「它真的在算」。
    expect(g.session.priceIndex).toBeGreaterThan(0);
    expect(w.res(GameSession).turnCount).toBe(g.session.turnCount);

    for (const p of g.players) {
      const tile = w.get(p, TokenPosition)!.tile;
      expect(tile).toBeGreaterThanOrEqual(0);
      expect(tile).toBeLessThan(g.board.loopLen());
      expect(w.get(p, WalkQueue)!.path).toEqual([]);
    }
    for (const d of g.ev.of(Msg.DiceRolled)) {
      expect(d.steps).toBe(d.faces.slice(0, d.dice).reduce((a, b) => a + b, 0));
    }
  });
});
