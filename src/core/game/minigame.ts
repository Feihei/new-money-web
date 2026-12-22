/** 小游戏格（minigame.rs 的切片）：规则层只定「玩哪一款、布局种子、成绩换点券」。 */
import type { SysFn } from '../ecs/app';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { Landing, PendingDecision } from './landing';
import { Msg } from './msgs';
import { setPhase } from './phase';
import { Controller } from './player';
import { GameRules, type MinigameKind } from './rules';
import { Ledger } from './settle';

export const MINIGAME_KINDS: readonly MinigameKind[] = ['pop_balloons', 'catch_treasure', 'penguin_dig'];

export const MINIGAME_LABEL: Record<MinigameKind, string> = {
  pop_balloons: '打气球',
  catch_treasure: '接财宝',
  penguin_dig: '企鹅挖宝',
};

/** 自动结算（电脑 / 托管 / 关动画）：点券 + 50 + rand()%20，三个游戏共用（06 §7.1）。 */
export const MINIGAME_AUTO_BASE = 50;
export const MINIGAME_AUTO_SPREAD = 20;

/** 掷一次自动结算的点券数：50..69 均匀分布。 */
export function autoMinigamePoints(rng: Rng): number {
  return MINIGAME_AUTO_BASE + rng.pickMinigame(0, MINIGAME_AUTO_SPREAD - 1);
}

/**
 * 三款小游戏的计分/生成表（06 §7.2 / 13）：
 * - 企鹅挖宝：种类 1..5 埋 3/12/3/9/1 件，分值 0/5/12/8/20，理论最高 188；
 * - 七彩气球：种类 0..8 得 种类+1 分（单次上限 999），9 翻倍、10 减半、11「?」六种效果；
 * - 喜从天降：rand()%20 → 0..8 铜钱(1)、9..14 元宝(3)、15..17 钱袋(5)、18..19 宝箱(10)，炸弹结束。
 */
export const MINIGAME_TABLES = {
  penguin_dig: {
    ticks: 150,
    tickMs: 100,
    buries: [
      { kind: 'bomb', count: 3, score: 0 },
      { kind: 'coin', count: 12, score: 5 },
      { kind: 'ruby', count: 3, score: 12 },
      { kind: 'sapphire', count: 9, score: 8 },
      { kind: 'diamond', count: 1, score: 20 },
    ],
    maxScore: 188,
  },
  pop_balloons: {
    ticks: 150,
    tickMs: 100,
    slots: 16,
    kindScores: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    kindScoreCap: 999,
    doubleKind: 9,
    halfKind: 10,
    mysteryKind: 11,
    mysteryEffects: ['time_up', 'freeze', 'speed_up', 'speed_down', 'reset', 'double'],
  },
  catch_treasure: {
    ticks: 360,
    tickMs: 50,
    slots: 16,
    dropScores: [10, 5, 3, 1],
    dropRolls: [
      [18, 19],
      [15, 17],
      [9, 14],
      [0, 8],
    ],
    bombScore: 0,
  },
} as const;

/** 喜从天降：`rand()%20` 的落点 → 掉落物种类（0 宝箱、1 钱袋、2 元宝、3 铜钱）。 */
export function catchDropKind(roll: number): number {
  if (roll < 9) return 3;
  if (roll < 15) return 2;
  if (roll < 18) return 1;
  return 0;
}

/** 这一趟游乐场的那一手布局种子（表现层拿它展开布局，不碰规则层随机流）。 */
export class ArcadeDeal {
  seed = 0n;
}

/**
 * 踩到游乐场：真人抽定玩哪一款、发一手布局，把回合挂住等成绩或「不玩了」；
 * 电脑（以及委托/关动画）不弹窗口，直接按 `50 + rand()%20` 自动结算（06 §7.1）。
 */
export const settleArcadeLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Arcade') return;
  const rng = w.res(Rng);
  const tileGame = w.res(ActiveBoard).def.tile(landing.tile)?.data.game;
  const controller = w.get(landing.player, Controller);
  if (controller?.isAi() ?? false) {
    const game =
      tileGame ?? MINIGAME_KINDS[rng.pickMinigame(0, MINIGAME_KINDS.length - 1)] ?? 'pop_balloons';
    const points = autoMinigamePoints(rng);
    w.res(Ledger).awardPoints(landing.player, points);
    w.send(Msg.MinigameScore, {
      player: landing.player,
      game,
      score: points,
      points,
      awarded: true,
    });
    return;
  }
  const game = tileGame ?? MINIGAME_KINDS[rng.pickMinigame(0, MINIGAME_KINDS.length - 1)] ?? 'pop_balloons';
  w.res(ArcadeDeal).seed = rng.arcadeSeed();
  w.res(PendingDecision).offer(landing.player, { kind: 'Minigame', game });
};

/**
 * 收一份成绩，按表换点券，然后交还回合。
 * 窗口不在（例如练习局）时 `awarded: false` 只记凭据；`awarded: true` 却被拒 —— 与柜台同一条纪律。
 */
export const minigameScoreSystem: SysFn = (w, rt) => {
  const pending = w.res(PendingDecision);
  const rules = w.res(GameRules);
  const ledger = w.res(Ledger);
  for (const r of rt.read(Msg.MinigameResult)) {
    const active = pending.active();
    const atWindow =
      active !== undefined &&
      active[0] === r.player &&
      active[1].kind === 'Minigame' &&
      active[1].game === r.game;
    if (!atWindow && r.awarded) continue;
    const payout = rules.payoutOf(r.game);
    const points = r.awarded ? payout.perScore * Math.min(r.score, payout.perfect) : 0;
    if (points > 0) ledger.awardPoints(r.player, points);
    w.send(Msg.MinigameScore, {
      player: r.player,
      game: r.game,
      score: r.score,
      points,
      awarded: r.awarded,
    });
    if (atWindow) {
      pending.clear();
      setPhase(w, 'TurnEnd');
    }
  }
};
