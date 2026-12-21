/** 「一天 = 一轮」（P0-0，原版 01 §3.1）：日期与日结算只在每轮最后一位收尾后（DayEnd）跑一次。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import { parseBoard, type BoardDef } from '../src/core/game/board';
import { phase, TurnPhase } from '../src/core/game/phase';
import { Msg } from '../src/core/game/msgs';
import { StaySentence } from '../src/core/game/player';
import { GameRules } from '../src/core/game/rules';
import { MarketClock } from '../src/core/game/stock';
import { beginGame, installCore, type GameHandles } from '../src/core/game/world';

const loadBoard = (): BoardDef =>
  parseBoard(readFileSync(new URL('../public/assets/data/boards/prototype.json', import.meta.url), 'utf8'));

interface Game extends GameHandles {
  app: App;
  world: App['world'];
}

function makeGame(seed = 7n): Game {
  const app = new App();
  installCore(app);
  const handles = beginGame(app.world, { board: loadBoard(), seed, rules: GameRules.instant() });
  return { app, ...handles, world: app.world };
}

/** 把当前这一位用「原地停留」送走，并走到下一位的 `WaitRoll`；返回途中经过的阶段序列。 */
function completeTurn(g: Game): string[] {
  const w = g.world;
  const seen: string[] = [];
  const before = g.session.turnCount;
  const note = (): void => {
    const p = phase(w);
    if (seen[seen.length - 1] !== p) seen.push(p);
  };
  for (let i = 0; i < 120; i++) {
    note();
    if (g.session.turnCount > before && (phase(w) === 'WaitRoll' || phase(w) === 'Over')) return seen;
    if (phase(w) === 'WaitRoll') {
      const cur = g.order.current()!;
      if (!w.has(cur, StaySentence)) w.set(cur, new StaySentence(1));
      w.send(Msg.RequestStay, { player: cur });
    }
    g.app.update();
  }
  throw new Error('回合没有走完');
}

function toWaitRoll(g: Game): void {
  for (let i = 0; i < 12 && phase(g.world) !== 'WaitRoll'; i++) g.app.update();
  expect(phase(g.world)).toBe('WaitRoll');
}

describe('一天 = 一轮（P0-0）', () => {
  it('日期只在每轮最后一位收尾后推进：第一人结束不变，最后一位结束 +1 并回到第一人', () => {
    const g = makeGame();
    const w = g.world;
    toWaitRoll(g);
    expect(w.res(MarketClock).tick).toBe(0);

    const first = g.order.current()!;
    const second = g.players.find((p) => p !== first)!;

    // 第一位的回合结束：只是换人，不是一天
    const p0phases = completeTurn(g);
    expect(g.order.current()).toBe(second);
    expect(w.res(MarketClock).tick).toBe(0);
    expect(p0phases).not.toContain('DayEnd');

    // 最后一位收尾 → DayEnd（过一晚、日期 +1）→ 回到第一位
    const p1phases = completeTurn(g);
    expect(g.order.current()).toBe(first);
    expect(w.res(MarketClock).tick).toBe(1);
    expect(p1phases).toContain('DayEnd');

    // 再走一轮：每天只加 1
    completeTurn(g);
    expect(w.res(MarketClock).tick).toBe(1);
    completeTurn(g);
    expect(w.res(MarketClock).tick).toBe(2);
  });

  it('DayEnd 一晚之后由 finish_day_end 交回 TurnStart，不会停在晚间结算里', () => {
    const g = makeGame();
    const w = g.world;
    toWaitRoll(g);
    completeTurn(g); // 第一位结束，轮到第二位

    // 跑到第二位收尾后的 DayEnd 帧
    let sawDayEnd = false;
    for (let i = 0; i < 120; i++) {
      if (phase(w) === 'DayEnd') {
        sawDayEnd = true;
        expect(w.state(TurnPhase).pending).toBe('TurnStart');
        break;
      }
      if (phase(w) === 'WaitRoll') {
        const cur = g.order.current()!;
        if (!w.has(cur, StaySentence)) w.set(cur, new StaySentence(1));
        w.send(Msg.RequestStay, { player: cur });
      }
      g.app.update();
    }
    expect(sawDayEnd).toBe(true);
  });

  it('物价指数的日重算跟着 DayEnd 走：同一轮里第一位结束时不重算', () => {
    const g = makeGame();
    const w = g.world;
    toWaitRoll(g);
    const first = g.order.current()!;
    expect(w.res(MarketClock).tick).toBe(0);
    // 把指数钉成 0（低于最小值 1）：日结只升不降，候选 1 > 0 才会写回 —— 写回了就说明 update_price_index 跑了
    g.session.priceIndex = 0;
    completeTurn(g);
    expect(g.session.priceIndex).toBe(0);
    completeTurn(g);
    expect(g.session.priceIndex).toBe(1);
    expect(w.res(MarketClock).tick).toBe(1);
    expect(g.order.current()).toBe(first);
  });
});
