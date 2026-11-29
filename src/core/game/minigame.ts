/** 小游戏格（minigame.rs 的切片）：规则层只定「玩哪一款、布局种子、成绩换点券」。 */
import type { SysFn } from '../ecs/app';
import { Rng } from '../rng';
import { Landing, PendingDecision } from './landing';
import { Msg } from './msgs';
import { setPhase } from './phase';
import { GameRules, type MinigameKind } from './rules';
import { Ledger } from './settle';

export const MINIGAME_KINDS: readonly MinigameKind[] = ['pop_balloons', 'catch_treasure', 'penguin_dig'];

export const MINIGAME_LABEL: Record<MinigameKind, string> = {
  pop_balloons: '打气球',
  catch_treasure: '接财宝',
  penguin_dig: '企鹅挖宝',
};

/** 这一趟游乐场的那一手布局种子（表现层拿它展开布局，不碰规则层随机流）。 */
export class ArcadeDeal {
  seed = 0n;
}

/** 踩到游乐场：抽定这一趟玩哪一款、发一手布局，把回合挂住等成绩或「不玩了」。 */
export const settleArcadeLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Arcade') return;
  const rng = w.res(Rng);
  const game = MINIGAME_KINDS[rng.pickMinigame(0, MINIGAME_KINDS.length - 1)] ?? 'pop_balloons';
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
