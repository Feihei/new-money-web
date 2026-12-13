/** 待决窗口（landing.rs 的 `Pending`/`PendingDecision`）：挂给谁、关于什么。 */
import type { Entity } from '../ecs/world';
import type { CardBrief } from './cards';
import type { DetentionPlace } from './player';
import type { MagicFilter } from './magic';
import type { MinigameKind } from './rules';

/** 待决事项：窗口的种类与关于哪块地。 */
export type Pending =
  | { kind: 'Buy'; land: number }
  | { kind: 'Upgrade'; land: number }
  | { kind: 'RentNotice'; land: number; paid: number }
  | { kind: 'Card'; card: CardBrief | null }
  | { kind: 'BankTeller' }
  /** 百货柜台：这一趟的货架由 `ShopStock` 摆着，人站在柜台前才能买卖。 */
  | { kind: 'Shop' }
  | { kind: 'RemoteBuild' }
  /** 站在自己的空商业地上：五类设施选一类立起来（`BuildRequested` 逐笔办）。 */
  | { kind: 'Build'; land: number }
  /** 天使在空商业地上的免费选型窗：同一形、另一条价目（不扣款）。 */
  | { kind: 'BlessBuild'; land: number }
  | { kind: 'Lottery' }
  | { kind: 'Minigame'; game: MinigameKind }
  | { kind: 'Bail'; place: DetentionPlace }
  /** 被动卡之门挂着这一问（`passive.ts` 的 `PassiveGate` 才是它的正文）。 */
  | { kind: 'Passive' }
  /** 拍卖台：窗口挂给「此刻该出价的那一位」，三种 `Decision` 一律不认（P9）。 */
  | { kind: 'Auction' }
  /** 魔法屋：女巫摇出的条件；名单在 `MagicRitual` 里，**不上屏**（P13c）。 */
  | { kind: 'MagicSpell'; filter: MagicFilter };

export class PendingDecision {
  player: Entity | null = null;
  about: Pending | null = null;
  /** 这一问来自落脚流水线（停留开出来的窗口为 false）。 */
  fromLanding = true;

  offer(player: Entity, about: Pending): void {
    this.player = player;
    this.about = about;
    this.fromLanding = true;
  }

  offerWithinTurn(player: Entity, about: Pending): void {
    this.player = player;
    this.about = about;
    this.fromLanding = false;
  }

  active(): [Entity, Pending] | undefined {
    if (this.player === null || this.about === null) return undefined;
    return [this.player, this.about];
  }

  clear(): void {
    this.player = null;
    this.about = null;
    this.fromLanding = true;
  }
}
