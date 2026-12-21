/** 回合阶段（`turn::TurnPhase`）：状态机令牌与读写入口。 */
import { StateDef } from '../ecs/state';
import type { World } from '../ecs/world';

export type TurnPhaseName =
  | 'Boot'
  | 'TurnStart'
  | 'WaitRoll'
  | 'Rolling'
  | 'Walking'
  | 'Halted'
  | 'Landed'
  | 'WaitDecision'
  | 'Placing'
  | 'TurnEnd'
  | 'DayEnd'
  | 'Over';

/** 初始态的 `OnEnter` 不会触发（Bevy 行为），开局装配直接把 pending 设成 TurnStart。 */
export const TurnPhase = new StateDef<TurnPhaseName>('TurnPhase', 'Boot');

export function phase(w: World): TurnPhaseName {
  return w.state(TurnPhase).current;
}

export function setPhase(w: World, next: TurnPhaseName): void {
  w.state(TurnPhase).pending = next;
}
