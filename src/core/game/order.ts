/** 回合轮转顺序（`turn::TurnOrder`）：破产玩家留在表里但被跳过。 */
import type { Entity } from '../ecs/world';

export class TurnOrder {
  cursor = 0;

  constructor(readonly order: Entity[]) {}

  current(): Entity | undefined {
    return this.order[this.cursor];
  }

  /** 保证游标落在可行动玩家上（必要时前进）；全员不可行动时返回 `undefined`。 */
  currentActive(isActive: (e: Entity) => boolean): Entity | undefined {
    const n = this.order.length;
    for (let i = 0; i < n; i++) {
      const idx = (this.cursor + i) % n;
      const e = this.order[idx]!;
      if (isActive(e)) {
        this.cursor = idx;
        return e;
      }
    }
    return undefined;
  }

  advanceToActive(isActive: (e: Entity) => boolean): Entity | undefined {
    const n = this.order.length;
    for (let i = 1; i <= n; i++) {
      const idx = (this.cursor + i) % n;
      const e = this.order[idx]!;
      if (isActive(e)) {
        this.cursor = idx;
        return e;
      }
    }
    return undefined;
  }
}
