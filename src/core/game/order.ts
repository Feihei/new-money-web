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

  /**
   * 把 `e` 插到 `after` 的下一位（已在表里则不重复插）。
   *
   * 游标口径只有一条：插在游标**前**时游标 +1，否则游标仍指原来那位
   * （插在游标后 = 下一个就轮到他，这正是「保释出场当回合之后跟进」）。
   */
  insertAfter(after: Entity, e: Entity): boolean {
    if (this.order.includes(e)) return false;
    const at = this.order.indexOf(after);
    if (at < 0) {
      this.order.push(e);
      return true;
    }
    this.order.splice(at + 1, 0, e);
    if (at < this.cursor) this.cursor += 1;
    return true;
  }

  /**
   * 把 `e` 摘出轮转。摘的正是游标那位时游标**不动**（现指下一位）；
   * 摘的是游标之前的位则 -1；表空归零。
   */
  remove(e: Entity): boolean {
    const at = this.order.indexOf(e);
    if (at < 0) return false;
    this.order.splice(at, 1);
    if (this.order.length === 0) this.cursor = 0;
    else if (at < this.cursor) this.cursor -= 1;
    else if (at === this.cursor && this.cursor >= this.order.length) this.cursor = 0;
    return true;
  }
}
