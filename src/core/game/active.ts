/** 对局中的棋盘运行时：定义 + 地块实体索引（`world::ActiveBoard`）。 */
import type { Entity } from '../ecs/world';
import type { BoardDef } from './board';

export class ActiveBoard {
  readonly lands = new Map<number, Entity>();

  constructor(readonly def: BoardDef) {}
}
