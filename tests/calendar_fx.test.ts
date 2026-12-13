/** 日历事件（P2b）：圣诞礼物与春节红包的发放、防重与随机流隔离。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App, SystemRuntime } from '../src/core/ecs/app';
import { parseBoard } from '../src/core/game/board';
import { HolidaySet, GameDate } from '../src/core/game/calendar';
import { deliverCalendarEventsSystem } from '../src/core/game/calendar_fx';
import { CardSet, ItemCards } from '../src/core/game/cards';
import { Hand } from '../src/core/game/hand';
import { Msg } from '../src/core/game/msgs';
import { Wallet } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { captureSnapshot } from '../src/core/game/snapshot';
import { resumeGame } from '../src/core/game/resume';
import { Rng } from '../src/core/rng';
import { beginGame, installCore } from '../src/core/game/world';

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(`../public/assets/data/${rel}`, import.meta.url), 'utf8'));

const loadBoard = () => parseBoard(readFileSync(new URL('../public/assets/data/boards/prototype.json', import.meta.url), 'utf8'));
const loadItems = (): CardSet => CardSet.fromJson(readJson('cards/item_cards.json'));
const loadHolidays = (): HolidaySet => HolidaySet.fromJson(readJson('calendar/holidays.json'));

function boot(epoch: GameDate) {
  const board = loadBoard();
  const itemCards = loadItems();
  const holidays = loadHolidays();
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, {
    board,
    seed: 7n,
    rules: GameRules.instant(),
    itemCards,
    holidays,
    epoch,
  });
  return { app, board, itemCards, holidays, handles, world: app.world };
}

describe('日历事件', () => {
  it('圣诞礼物：从整副道具池各发一张，一年只发一次，不动骰子与牌堆', () => {
    const g = boot(new GameDate(2048, 12, 25));
    const w = g.world;
    const hands = g.handles.players.map((p) => w.get(p, Hand)!);
    const lens = hands.map((h) => h.len());
    const before = w.res(Rng).positions();
    const pool = w.res(ItemCards).set.cards.map((c) => c.id);

    deliverCalendarEventsSystem(w, new SystemRuntime(w));

    const gifts = w.messages.read(Msg.GiftsGiven, 0)[0];
    expect(gifts).toHaveLength(1);
    expect(gifts[0]!.year).toBe(2048);
    expect(gifts[0]!.gifts).toHaveLength(hands.length);
    hands.forEach((h, i) => {
      expect(h.len()).toBe(lens[i]! + 1);
      expect(pool).toContain(h.cards[h.cards.length - 1]);
    });

    const after = w.res(Rng).positions();
    expect(after.gift).toBeGreaterThan(before.gift);
    expect(after.dice).toBe(before.dice);
    expect(after.cards).toBe(before.cards);

    // 同一天再问一次：不重发
    deliverCalendarEventsSystem(w, new SystemRuntime(w));
    hands.forEach((h, i) => expect(h.len()).toBe(lens[i]! + 1));
    expect(w.messages.read(Msg.GiftsGiven, 0)[0]).toHaveLength(1);
  });

  it('春节红包：按农历表首日发一次，金额入现金，只吃红包子流', () => {
    // 2048 年的春节是 2/14
    const g = boot(new GameDate(2048, 2, 14));
    const w = g.world;
    const wallets = g.handles.players.map((p) => w.get(p, Wallet)!);
    const cash = wallets.map((x) => x.cash);
    const before = w.res(Rng).positions();

    deliverCalendarEventsSystem(w, new SystemRuntime(w));

    const envelopes = w.messages.read(Msg.RedEnvelope, 0)[0];
    expect(envelopes).toHaveLength(wallets.length);
    envelopes.forEach((e, i) => {
      expect(e.amount).toBeGreaterThanOrEqual(0);
      expect(e.amount).toBeLessThanOrEqual(9999);
      expect(wallets[i]!.cash).toBe(cash[i]! + e.amount);
    });

    const after = w.res(Rng).positions();
    expect(after.envelope).toBeGreaterThan(before.envelope);
    expect(after.dice).toBe(before.dice);
    expect(after.cards).toBe(before.cards);

    // 同一天再问一次：不重发
    const walletNow = wallets.map((x) => x.cash);
    deliverCalendarEventsSystem(w, new SystemRuntime(w));
    wallets.forEach((x, i) => expect(x.cash).toBe(walletNow[i]!));
    expect(w.messages.read(Msg.RedEnvelope, 0)[0]).toHaveLength(envelopes.length);
  });

  it('读档回到同一天不重发礼物（发过的年份进存档）', () => {
    const g = boot(new GameDate(2048, 12, 25));
    deliverCalendarEventsSystem(g.world, new SystemRuntime(g.world));
    const snap = captureSnapshot(g.world);
    expect(snap.session.lastGiftYear).toBe(2048);

    const app2 = new App();
    installCore(app2);
    const resumed = resumeGame(
      app2.world,
      { board: g.board, itemCards: g.itemCards, holidays: g.holidays },
      snap,
    );
    const lens = resumed.players.map((p) => app2.world.get(p, Hand)!.len());

    deliverCalendarEventsSystem(app2.world, new SystemRuntime(app2.world));

    resumed.players.forEach((p, i) => expect(app2.world.get(p, Hand)!.len()).toBe(lens[i]!));
    expect(app2.world.messages.read(Msg.GiftsGiven, 0)[0]).toHaveLength(0);
  });
});
