/** 玩家侧组件（player.rs）：身份、钱包、位置、计时与开局装配。 */
import type { Entity, World } from '../ecs/world';
import type { Heading as HeadingName, Mount as MountName, TileIndex } from '../ids';
import type { Rng } from '../rng';
import { Inventory } from './items';

/** `PlayerId` 组件的替身：玩家序号（地块归属里存的也是它）。 */
export class PlayerTag {
  constructor(readonly id: number) {}
}

export class PlayerName {
  constructor(readonly name: string) {}
}

export class PlayerColor {
  constructor(readonly rgb: readonly [number, number, number]) {}
}

/** 照搬 Godot `board.gd:33-38` 的四色（对局人数上限即四条）。 */
export const PLAYER_COLORS: readonly PlayerColor[] = [
  new PlayerColor([1.0, 0.3, 0.3]),
  new PlayerColor([0.3, 0.5, 1.0]),
  new PlayerColor([0.3, 0.85, 0.4]),
  new PlayerColor([1.0, 0.75, 0.1]),
];

/** 棋子标记（回合机只看带它的实体）。 */
export class Walker {}

export class Wallet {
  constructor(public cash: number) {}
}

/** 点券：与现金分账的第二货币。 */
export class Points {
  constructor(public points: number = 0) {}
}

/** 银行存款与负债：利息只动这两格，不经过现金。 */
export class BankBalance {
  constructor(
    public deposit: number = 0,
    public loan: number = 0,
  ) {}
}

/** 持股（卖空即撤 key，与 `stock_market.gd` 的 `stocks.erase` 同一条语义）。 */
export class StockHoldings {
  constructor(public readonly shares: Map<string, number> = new Map()) {}

  get(id: string): number {
    return this.shares.get(id) ?? 0;
  }

  set(id: string, n: number): void {
    if (n === 0) this.shares.delete(id);
    else this.shares.set(id, n);
  }

  entries(): [string, number][] {
    return [...this.shares.entries()];
  }
}

/** 逻辑位置：永远只在主环上。 */
export class TokenPosition {
  constructor(public tile: TileIndex) {}
}

export class Heading {
  constructor(public value: HeadingName = 'Forward') {}

  sign(): number {
    return this.value === 'Forward' ? 1 : -1;
  }

  flipped(): Heading {
    return new Heading(this.value === 'Forward' ? 'Backward' : 'Forward');
  }
}

export class Mount {
  constructor(public value: MountName = 'Foot') {}

  dice(): number {
    switch (this.value) {
      case 'Foot':
        return 1;
      case 'Bike':
        return 2;
      case 'Car':
        return 3;
      default: {
        const never: never = this.value;
        throw new Error(`unknown mount ${String(never)}`);
      }
    }
  }
}

/** 一次行走的进度；`path` 为空即没在走。 */
export class WalkQueue {
  path: TileIndex[] = [];
  done = 0;
  from: TileIndex = 0;

  total(): number {
    return this.done + this.path.length;
  }
}

/** 停留计时（「不动」，与拘留的「不在牌桌上」是两条计时）。 */
export class StaySentence {
  constructor(public turnsLeft: number) {}
}

/** 乌龟卡：「这一回合走不远」。 */
export class MoveCap {
  constructor(public turnsLeft: number) {}
}

export class Bankrupt {}

/** 这一期的彩票号（一人可持多号、同号一人一张，按号排好序）。 */
export class LotteryTickets {
  numbers: number[] = [];

  holds(n: number): boolean {
    return this.numbers.includes(n);
  }

  /** 收下一张新号；已有同号时返回 `false` 且什么都不改。 */
  add(n: number): boolean {
    if (this.holds(n)) return false;
    this.numbers.push(n);
    this.numbers.sort((a, b) => a - b);
    return true;
  }

  clear(): void {
    this.numbers.length = 0;
  }
}

export type DetentionPlace = 'Jail' | 'Hospital' | 'Away';

export type Term = { kind: 'Turns'; n: number } | { kind: 'UntilBailed' };

/** 人寿保单（P10d②）：一天 = 自己的一个回合，与拘留/停留同一把尺。 */
export class Insured {
  constructor(
    readonly insurer: string,
    public daysLeft: number,
    readonly indemnityPerDay: number,
  ) {}
}

export class Detention {
  constructor(
    readonly place: DetentionPlace,
    readonly term: Term,
  ) {}

  /** 两张拘留合成一张：更久的那一张赢（等长时后来者赢）。 */
  keptAgainst(incoming: Detention): Detention {
    if (this.term.kind === 'UntilBailed') return this;
    if (incoming.term.kind === 'UntilBailed') return incoming;
    return this.term.n > incoming.term.n ? this : incoming;
  }
}

export interface PlayerSetup {
  name: string;
  color: readonly [number, number, number];
  ai?: boolean;
}

export interface GameSetup {
  players: PlayerSetup[];
}

export function defaultSetup(): GameSetup {
  return {
    players: [
      { name: '姬百年', color: [1.0, 0.3, 0.3] },
      { name: '范一文', color: [0.3, 0.5, 1.0] },
    ],
  };
}

/** 逐人开局：序号、钱包、随机落位与朝向（随机流的消费顺序与 Rust 一致）。 */
export function spawnPlayers(
  world: World,
  rng: Rng,
  setup: GameSetup,
  startCash: number,
  ringLen: number,
): Entity[] {
  const out: Entity[] = [];
  setup.players.forEach((p, i) => {
    const e = world.spawn(
      new PlayerTag(i),
      new PlayerName(p.name),
      new PlayerColor(p.color),
      new Walker(),
      new Wallet(startCash),
      new Points(0),
      new BankBalance(),
      new StockHoldings(),
      new TokenPosition(rng.pickStart(0, Math.max(0, ringLen - 1))),
      new Heading(rng.pickHeading()),
      new Mount('Foot'),
      new WalkQueue(),
      new LotteryTickets(),
      Inventory.starting(),
    );
    out.push(e);
  });
  return out;
}
