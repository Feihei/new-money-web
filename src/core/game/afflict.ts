/** 「把一件事落到某人头上」（afflict.rs 的切片）：今天只有拘留这一族。 */
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { Msg } from './msgs';
import { Detention, TokenPosition, Villain, type DetentionPlace, type Term } from './player';

/**
 * 送进拘留：写入计时并把棋子挪到死胡同接入点（`Away` 不在棋盘上，原地不动）。
 * 「更久的那一张赢」——两张拘留不比谁后到，比谁长。
 *
 * 同一颗伤口在两种行动者身上不是同一个句子（P12）：玩家是「住院 N 天」，
 * 恶人是「回笼等保释」。这条判据只写在这一处，雷/犬/炸弹不必各问一遍「他是谁」。
 */
export function detain(w: World, player: Entity, place: DetentionPlace, turns: number): void {
  const term: Term = w.has(player, Villain) ? { kind: 'UntilBailed' } : { kind: 'Turns', n: turns };
  const incoming = new Detention(place, term);
  const existing = w.get(player, Detention);
  const pos = w.get(player, TokenPosition);
  if (existing && existing.keptAgainst(incoming) === existing) {
    if (pos) {
      w.send(Msg.PlayerDetained, { player, place: existing.place, junction: pos.tile, end: null });
    }
    return;
  }
  const def = w.res(ActiveBoard).def;
  const branch = place === 'Jail' ? 'jail' : place === 'Hospital' ? 'hospital' : undefined;
  const junction = branch ? def.branchJunction(branch) : undefined;
  const end = branch ? def.branchEnd(branch) : undefined;
  if (pos && junction) pos.tile = junction.id;
  w.set(player, incoming);
  w.send(Msg.PlayerDetained, {
    player,
    place,
    junction: pos?.tile ?? junction?.id ?? 0,
    end: end ? { col: end.col, row: end.row } : null,
  });
}
