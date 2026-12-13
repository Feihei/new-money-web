/** 事件型收费（service.ts + 商业设施 + 公司企业）：四原型、董事长免单、Away 离场。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { MessageType } from '../src/core/ecs/messages';
import type { Entity, World } from '../src/core/ecs/world';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { PendingDecision } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { setPhase } from '../src/core/game/phase';
import { Detention, Insured, StockHoldings, TokenPosition } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { LastRoll } from '../src/core/game/turn';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';
import { assess, protoOf, sidesOf, type FeePrototype } from '../src/core/game/service';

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

const COMMERCIAL_LAND = 2;
const COMMERCIAL_TILE = 6;
const COMPANY_STEP_TILE = 13;
const COMPANY_STAY_TILE = 16;
const COMPANY_INSURE_TILE = 3;

interface ServiceMsg {
  player: Entity;
  payee: Entity | null;
  label: string;
  amount: number;
  roll: number;
  stayDays: number;
}

function makeGame(seed = 7n): Game {
  const board = loadBoard('prototype');
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed,
    rules: GameRules.instant(),
    stocks: undefined,
    holidays: HolidaySet.fromJson(readJson('calendar/holidays.json')),
    epoch: new GameDate(2048, 1, 2),
  });
  const ev = new Events(app.world);
  for (const t of [Msg.ServiceCharged, Msg.CashChanged, Msg.PlayerDetained, Msg.BuyOffered, Msg.InsuranceBought]) ev.track(t);
  return { app, board, ev, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) {
    g.app.update();
    g.ev.collect();
  }
}

/** 把当前玩家挪到某一格、从 Landed 走一遍结算流水线。 */
function landAt(g: Game, tile: number, steps = 0): Entity {
  const w = g.app.world;
  step(g);
  const p = g.order.current()!;
  w.get(p, TokenPosition)!.tile = tile;
  if (steps > 0) w.res(LastRoll).value = { player: p, steps };
  setPhase(w, 'Landed');
  step(g);
  return p;
}

function cashOf(g: Game, p: Entity): number {
  return g.app.world.res(Ledger).balance(p);
}

function services(g: Game): ServiceMsg[] {
  return g.ev.of(Msg.ServiceCharged);
}

describe('四原型', () => {
  it('数据到原型：三家原型各就各位，保险（保单）不是原型', () => {
    const amount = protoOf({ random_amount: { sides: 6, tiers: [200, 400, 600, 800, 1200, 1600] } });
    expect(amount).toEqual({ kind: 'RandomAmount', sides: 6, tiers: [200, 400, 600, 800, 1200, 1600] });
    expect(sidesOf(amount!)).toBe(6);

    const stay = protoOf({ random_stay: { sides: 6, per_day: 400 } });
    expect(stay).toEqual({ kind: 'RandomStay', sides: 6, perDay: 400 });
    expect(sidesOf(stay!)).toBe(6);

    const step = protoOf({ per_step: { rate: 120, requires_mount: false } });
    expect(step).toEqual({ kind: 'PerStep', rate: 120, requiresMount: false });
    expect(sidesOf(step!)).toBe(0);

    expect(protoOf({ insure: { sides: 4, premium_per_day: 300, indemnity_per_day: 800 } })).toBeUndefined();
    expect(protoOf(undefined)).toBeUndefined();
  });

  it('A/B/C 各算各的额：档位、按天、按步；缺档与步行没油费都是「没这回事」', () => {
    const amount: FeePrototype = { kind: 'RandomAmount', sides: 4, tiers: [100, 200, 300, 400] };
    expect(assess(amount, 3, 0, 'Foot')).toEqual({ base: 300, stayDays: 0 });
    expect(assess(amount, 5, 0, 'Foot')).toBeUndefined();
    expect(assess(amount, 0, 0, 'Foot')).toBeUndefined();

    const stay: FeePrototype = { kind: 'RandomStay', sides: 6, perDay: 400 };
    expect(assess(stay, 4, 0, 'Foot')).toEqual({ base: 1600, stayDays: 4 });

    const step: FeePrototype = { kind: 'PerStep', rate: 120, requiresMount: false };
    expect(assess(step, 0, 5, 'Foot')).toEqual({ base: 600, stayDays: 0 });

    const gas: FeePrototype = { kind: 'PerStep', rate: 80, requiresMount: true };
    expect(assess(gas, 0, 5, 'Foot')).toBeUndefined();
    expect(assess(gas, 0, 5, 'Car')).toEqual({ base: 400, stayDays: 0 });

    expect(assess({ kind: 'Functional' }, 1, 1, 'Foot')).toBeUndefined();
  });
});

describe('商业设施（A 型）', () => {
  it('踩到别人的购物中心：按档位付给业主，骰面与金额同一笔凭据', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const owner = g.players[1]!;
    const paid = w.res(Ledger).buy(owner, COMMERCIAL_LAND)!;
    expect(paid).toBeDefined();

    const before = cashOf(g, g.order.current()!);
    const p = landAt(g, COMMERCIAL_TILE);
    const tiers = [200, 400, 600, 800, 1200, 1600];

    const [msg] = services(g);
    expect(msg?.player).toBe(p);
    expect(msg?.payee).toBe(owner);
    expect(msg?.label).toBe('外滩商业区');
    expect(msg?.roll).toBeGreaterThanOrEqual(1);
    expect(msg?.roll).toBeLessThanOrEqual(6);
    expect(msg?.amount).toBe(tiers[msg!.roll - 1]);
    expect(msg?.stayDays).toBe(0);
    expect(cashOf(g, p)).toBe(before - msg!.amount);
    expect(cashOf(g, owner)).toBe(20_000 - paid + msg!.amount);
    // 事件费不开窗口：付完直接收摊
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });

  it('无主的商业地照旧是先买地，不产生事件费', () => {
    const g = makeGame();
    const w = g.app.world;
    const p = landAt(g, COMMERCIAL_TILE);
    expect(services(g)).toEqual([]);
    expect(w.res(PendingDecision).active()).toEqual([p, { kind: 'Buy', land: COMMERCIAL_LAND }]);
    expect(cashOf(g, p)).toBe(20_000);
  });

  it('站在自己的商业地上：一分不收，开的是设施升级窗', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    const paid = w.res(Ledger).buy(p, COMMERCIAL_LAND)!;

    landAt(g, COMMERCIAL_TILE);
    expect(services(g)).toEqual([]);
    expect(w.res(PendingDecision).active()).toEqual([p, { kind: 'Upgrade', land: COMMERCIAL_LAND }]);
    expect(cashOf(g, p)).toBe(20_000 - paid);
  });

  it('设施等级乘服务费：L2 是数据档位 × 2，住店天数不变', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const owner = g.players[1]!;
    const paid = w.res(Ledger).buy(owner, COMMERCIAL_LAND)!;
    expect(w.res(Ledger).upgrade(owner, COMMERCIAL_LAND)).toBe(2);
    const afterUpgrade = cashOf(g, owner);

    const p = landAt(g, COMMERCIAL_TILE);
    const tiers = [200, 400, 600, 800, 1200, 1600];
    const [msg] = services(g);
    expect(msg?.player).toBe(p);
    expect(msg?.label).toBe('外滩商业区·2级');
    expect(msg?.amount).toBe(tiers[msg!.roll - 1]! * 2);
    expect(msg?.stayDays).toBe(0);
    expect(cashOf(g, owner)).toBe(afterUpgrade + msg!.amount);
  });
});

describe('公司企业（B/C 型 + 董事长）', () => {
  it('C 型按本回合骰面收：科技公司 120/步，付给公司（外部对手方）', () => {
    const g = makeGame();
    const p = landAt(g, COMPANY_STEP_TILE, 5);

    const [msg] = services(g);
    expect(msg).toEqual({
      player: p,
      payee: null,
      label: '科技公司',
      amount: 600,
      roll: 0,
      stayDays: 0,
    });
    expect(cashOf(g, p)).toBe(20_000 - 600);
  });

  it('B 型住店：按天付钱，人当场送去 Away，天数由账本身给', () => {
    const g = makeGame();
    const w = g.app.world;
    const p = landAt(g, COMPANY_STAY_TILE);

    const [msg] = services(g);
    expect(msg?.label).toBe('航空公司');
    expect(msg?.roll).toBeGreaterThanOrEqual(1);
    expect(msg?.roll).toBeLessThanOrEqual(6);
    expect(msg?.stayDays).toBe(msg!.roll);
    expect(msg?.amount).toBe(400 * msg!.roll);
    expect(cashOf(g, p)).toBe(20_000 - msg!.amount);

    const det = w.get(p, Detention)!;
    expect(det.place).toBe('Away');
    expect(det.term).toEqual({ kind: 'Turns', n: msg!.roll });
    expect(g.ev.of(Msg.PlayerDetained).some((m) => m.player === p && m.place === 'Away')).toBe(true);
  });

  it('董事长最大股东踩自家门：免单但留痕（0 元也要说得清）', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    const rival = g.players[1]!;
    w.get(rival, StockHoldings)!.set('stock_001', 3);
    w.get(p, StockHoldings)!.set('stock_001', 10);

    landAt(g, COMPANY_STEP_TILE, 5);
    expect(services(g)).toEqual([
      { player: p, payee: null, label: '科技公司', amount: 0, roll: 0, stayDays: 0 },
    ]);
    expect(cashOf(g, p)).toBe(20_000);
  });

  it('同股数时先占住的那位不被赶下台（严格大于才算新董事长）', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    const rival = g.players[1]!;
    w.get(p, StockHoldings)!.set('stock_001', 10);
    w.get(rival, StockHoldings)!.set('stock_001', 10);

    landAt(g, COMPANY_STEP_TILE, 5);
    expect(services(g)[0]?.amount).toBe(0);
    expect(cashOf(g, p)).toBe(20_000);
  });

  it('不是董事长的人踩公司格要照付', () => {
    const g = makeGame();
    const w = g.app.world;
    step(g);
    const p = g.order.current()!;
    const rival = g.players[1]!;
    w.get(rival, StockHoldings)!.set('stock_001', 10);

    landAt(g, COMPANY_STEP_TILE, 5);
    const [msg] = services(g);
    expect(msg?.amount).toBe(600);
    expect(cashOf(g, p)).toBe(20_000 - 600);
  });

  it('保险公司收的是保费：摇出天数、原地不动、留下一张保单（P10d②）', () => {
    const g = makeGame();
    const w = g.app.world;
    const p = landAt(g, COMPANY_INSURE_TILE);
    const ins = g.ev.of(Msg.InsuranceBought)[0]!;
    expect(ins.player).toBe(p);
    expect(ins.stock).toBe('stock_003');
    expect(ins.days).toBeGreaterThanOrEqual(1);
    expect(ins.days).toBeLessThanOrEqual(4);
    expect(ins.premium).toBe(300 * ins.days);
    expect(cashOf(g, p)).toBe(20_000 - ins.premium);
    expect(w.get(p, Insured)).toEqual(new Insured('stock_003', ins.days, 800));
    expect(w.get(p, Detention)).toBeUndefined();
    expect(services(g)).toEqual([]);
    expect(w.res(PendingDecision).active()).toBeUndefined();
  });
});
