/** 地块限时状态（status.ts 的 P3c①）：单槽位后盖前、整街盖章、回合末减一天、查封压租金。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import type { Entity } from '../src/core/ecs/world';
import { ActiveBoard } from '../src/core/game/active';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { GameDate, HolidaySet } from '../src/core/game/calendar';
import { CardSet } from '../src/core/game/cards';
import { upgradeDeny } from '../src/core/game/economy';
import { gainCard } from '../src/core/game/hand';
import { areaOfLands } from '../src/core/game/land';
import { PendingDecision } from '../src/core/game/landing';
import { Msg } from '../src/core/game/msgs';
import { phase } from '../src/core/game/phase';
import { GameRules } from '../src/core/game/rules';
import { Ledger } from '../src/core/game/settle';
import { ageLandStatuses, LandStatusCell } from '../src/core/game/status';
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
  });
  return { app, board, ...handles };
}

function step(g: Game, n = 1): void {
  for (let i = 0; i < n; i++) g.app.update();
}

function atWaitRoll(g: Game): Entity {
  step(g);
  return g.order.current()!;
}

function other(g: Game, p: Entity): Entity {
  return g.players.find((x) => x !== p)!;
}

function play(g: Game, player: Entity, card: string, aim: { kind: 'Land'; land: number }): void {
  g.app.world.send(Msg.PlayCardRequested, { player, card, aim });
  step(g);
}

function cellOf(g: Game, land: number): LandStatusCell | undefined {
  const w = g.app.world;
  const e = w.res(ActiveBoard).lands.get(land);
  return e === undefined ? undefined : w.get(e, LandStatusCell);
}

describe('地块限时状态', () => {
  it('涨价卡按整街盖：同街两块都挂 5 天，租金翻倍', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    const p1 = other(g, p0);
    const ledger = w.res(Ledger);
    expect(ledger.buy(p1, 0)).toBe(1_500);
    expect(ledger.buy(p1, 1)).toBe(1_500);
    const before = ledger.rentOf(0);

    gainCard(w, p0, 'item_hike');
    play(g, p0, 'item_hike', { kind: 'Land', land: 0 });

    expect(ledger.view(0)?.status).toBe('PriceHike');
    expect(ledger.view(1)?.status).toBe('PriceHike');
    expect(cellOf(g, 0)?.daysLeft).toBe(5);
    expect(cellOf(g, 1)?.daysLeft).toBe(5);
    expect(ledger.rentOf(0)).toBe(before * w.res(GameRules).hikeRentMultiplier);
  });

  it('查封单槽位后盖前：租金归零、也不许加盖', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    const p1 = other(g, p0);
    const ledger = w.res(Ledger);
    expect(ledger.buy(p1, 0)).toBe(1_500);
    expect(ledger.buy(p1, 1)).toBe(1_500);

    gainCard(w, p0, 'item_hike');
    play(g, p0, 'item_hike', { kind: 'Land', land: 0 });
    gainCard(w, p0, 'item_seal');
    play(g, p0, 'item_seal', { kind: 'Land', land: 0 });

    expect(ledger.view(0)?.status).toBe('Sealed');
    expect(ledger.view(1)?.status).toBe('Sealed');
    expect(cellOf(g, 0)?.daysLeft).toBe(5);
    expect(ledger.rentOf(0)).toBe(0);
    const pid = ledger.idOf(p1)!;
    const cost = g.board.land(0)!.upgradeCost;
    expect(upgradeDeny(ledger.view(0)!, pid, cost, 99_999, w.res(GameRules))).toBe('Sealed');
  });

  it('五天过完自己摘掉：计数不回绕，租金回到原样', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    const p1 = other(g, p0);
    const ledger = w.res(Ledger);
    expect(ledger.buy(p1, 0)).toBe(1_500);
    expect(ledger.buy(p1, 1)).toBe(1_500);
    const before = ledger.rentOf(0);

    gainCard(w, p0, 'item_hike');
    play(g, p0, 'item_hike', { kind: 'Land', land: 0 });

    ageLandStatuses(w);
    ageLandStatuses(w);
    ageLandStatuses(w);
    ageLandStatuses(w);
    expect(cellOf(g, 0)?.daysLeft).toBe(1);
    ageLandStatuses(w);
    expect(cellOf(g, 0)).toBeUndefined();
    expect(ledger.view(0)?.status).toBeNull();
    expect(ledger.rentOf(0)).toBe(before);
    // 到期后再 age 不许回绕成「剩 42 亿天」
    ageLandStatuses(w);
    expect(cellOf(g, 0)).toBeUndefined();
  });

  it('每轮末那一批会自己减一天：一个人的回合结束不算，走完一整轮（DayEnd）才减', () => {
    const g = makeGame();
    const w = g.app.world;
    const p0 = atWaitRoll(g);
    const p1 = other(g, p0);
    expect(w.res(Ledger).buy(p1, 0)).toBe(1_500);

    gainCard(w, p0, 'item_hike');
    play(g, p0, 'item_hike', { kind: 'Land', land: 0 });
    expect(cellOf(g, 0)?.daysLeft).toBe(5);

    const playTurn = (player: Entity): void => {
      const before = g.session.turnCount;
      for (let i = 0; i < 80 && g.session.turnCount === before; i++) {
        if (phase(w) === 'WaitRoll' && g.order.current() === player) {
          w.send(Msg.RequestRoll, { player, dice: 0 });
        }
        const active = w.res(PendingDecision).active();
        if (active) {
          const action = active[1].kind === 'Buy' || active[1].kind === 'Upgrade' ? 'Decline' : 'Acknowledge';
          w.send(Msg.DecisionChosen, { player: active[0], action });
        }
        step(g);
      }
      expect(g.session.turnCount).toBeGreaterThan(before);
    };

    playTurn(p0);
    // 一个人的回合结束只是把回合交给下一位：这一天还没过完，状态不掉
    expect(g.order.current()).toBe(p1);
    expect(cellOf(g, 0)?.daysLeft).toBe(5);
    // 走完一整轮 → DayEnd 过一天
    playTurn(p1);
    step(g); // 晚间结算（DayEnd）在下一帧的进入回调里跑
    expect(cellOf(g, 0)?.daysLeft).toBe(4);
  });

  it('范围解析：一块 / 整街 / 全图', () => {
    const g = makeGame();
    const def = g.board;
    expect(areaOfLands(def, 0, 'one')).toEqual([0]);
    const street = areaOfLands(def, 0, 'street');
    expect(street).toContain(0);
    expect(street).toContain(1);
    expect(areaOfLands(def, 0, 'whole')).toHaveLength(def.lands.length);
  });
});
