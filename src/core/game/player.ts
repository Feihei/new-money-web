/** 玩家侧组件（player.rs）：身份、钱包、位置、计时与开局装配。 */
import type { Entity, World } from '../ecs/world';
import type { Heading as HeadingName, Mount as MountName, TileIndex } from '../ids';
import type { Rng } from '../rng';
import type { AiProfile } from './ai';
import { Hostility } from './hostility';
import { Inventory } from './items';

/**
 * 这个座位由谁开车。**必挂**：查不到组件的人按人类处理。
 *
 * 「默认等人点」而不是「默认替他决定」是刻意的：漏挂一处的后果是「这个座位不动」，那看得见、
 * 报得出；反过来（漏挂＝AI 代打）的后果是「玩家的操作被静默吃掉」，而那种症状没人报。
 */
export class Controller {
  constructor(readonly profile: AiProfile | null = null) {}

  isAi(): boolean {
    return this.profile !== null;
  }

  static human(): Controller {
    return new Controller(null);
  }

  static ai(profile: AiProfile): Controller {
    return new Controller(profile);
  }
}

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

/**
 * 银行存款与负债：利息只动前两格，不经过现金。
 *
 * `financing` 是融资（P10d②，银行保险董事长特权）：从**其他玩家的存款**里挪来的钱，
 * 不占贷款额度、不计息，失去董事长身份时当场清算。
 */
export class BankBalance {
  constructor(
    public deposit: number = 0,
    public loan: number = 0,
    public financing: number = 0,
    /** 贷款到期日（tick，0 = 无贷款 / 未设）：今天 + 90 天，遇周日/节假日顺延。 */
    public loanDueDay: number = 0,
    /** 拒绝往来计数（0 = 正常，-1 = 本回合最后一天）；存提借还融资全停，到期扣款照常。 */
    public bankRejectDays: number = 0,
    /** 暂停放款计数（0 = 正常，-1 = 本回合最后一天）；不能借，人类不能取款。 */
    public bankHaltDays: number = 0,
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

/** 性别：规则层的一句话（「所有女生」），**不读姓名** —— 名字是角色设定，改了文案不能改玩法。 */
export type GenderName = 'Male' | 'Female';

export class Gender {
  constructor(readonly value: GenderName) {}
}

export class Mount {
  constructor(public value: MountName = 'Foot') {}

  /** 有载具（机车/汽车）—— 新闻里「按载具筛人」读这一句。 */
  isVehicle(): boolean {
    return this.value !== 'Foot';
  }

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

/**
 * 冬眠/梦游/同盟的回合计数（原版状态字节同族）：
 * `value` 非零即在生效；`-1` 是最后一天（本回合仍生效，下个自己回合开始清除）。
 */
export class Hibernation {
  constructor(public value: number) {}

  active(): boolean {
    return this.value !== 0;
  }
}

export class Sleepwalk {
  constructor(public value: number) {}

  active(): boolean {
    return this.value !== 0;
  }
}

/** 同盟：`ally` 是盟友实体；`value` 是剩余计数（同冬眠/梦游的 -1 末日标记）。 */
export class Ally {
  constructor(
    public ally: Entity,
    public value: number,
  ) {}

  active(): boolean {
    return this.value !== 0;
  }
}

/** 解除某人的同盟（双向：对方若也指向他，一并摘掉）。 */
export function endAlly(w: World, player: Entity): void {
  const held = w.get(player, Ally);
  if (!held) return;
  w.remove(player, Ally);
  const other = w.get(held.ally, Ally);
  if (other && other.ally === player) w.remove(held.ally, Ally);
}

/** 互设同盟（先解双方旧盟）。 */
export function setAlly(w: World, a: Entity, b: Entity, turns: number): void {
  endAlly(w, a);
  endAlly(w, b);
  w.set(a, new Ally(b, turns));
  w.set(b, new Ally(a, turns));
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

/** 数据里的拘留处写法 → 规则层的三档。卡面与新闻共用这一句。 */
export function detentionPlaceOf(raw: unknown): DetentionPlace {
  switch (raw) {
    case 'jail':
      return 'Jail';
    case 'hospital':
      return 'Hospital';
    case 'away':
      return 'Away';
    default:
      throw new Error(`拘留处不认识：${String(raw)}`);
  }
}

export type Term = { kind: 'Turns'; n: number } | { kind: 'UntilBailed' };

// ===== 四大恶人（P12）：与玩家共用同一台回合机的另一种行动者 =====

export type VillainKind = 'Robber' | 'Thief' | 'Hoodlum' | 'Spy';

/** 四个人的名字是这张表的对外口径：改了要连同 PLAN §三 那一行一起改。 */
export const VILLAIN_KINDS: readonly VillainKind[] = ['Robber', 'Thief', 'Hoodlum', 'Spy'];

export const VILLAIN_LABEL: Record<VillainKind, string> = {
  Robber: '强盗',
  Thief: '小偷',
  Hoodlum: '流氓',
  Spy: '间谍',
};

/** 上屏的棋子色（外圈四角；与玩家四色拉开）。 */
export const VILLAIN_COLOR: Record<VillainKind, readonly [number, number, number]> = {
  Robber: [0.82, 0.24, 0.22],
  Thief: [0.56, 0.36, 0.82],
  Hoodlum: [0.76, 0.47, 0.2],
  Spy: [0.18, 0.62, 0.56],
};

/** 他是恶人（而不是玩家）。四种的身份差别全在行为表读的那一格。 */
export class Villain {
  constructor(readonly kind: VillainKind) {}
}

/** 受谁雇用。存在即在环上走；换雇主只换这一位，不改他「是谁」。 */
export class Hired {
  constructor(public employer: Entity) {}
}

/** 数据里的写法 → 四种恶人。认不出返回 `undefined`，不默认某一位（写错一个字母不该变成多一个贼）。 */
export function villainKindFromKey(key: string): VillainKind | undefined {
  switch (key) {
    case 'robber':
      return 'Robber';
    case 'thief':
      return 'Thief';
    case 'hoodlum':
      return 'Hoodlum';
    case 'spy':
      return 'Spy';
    default:
      return undefined;
  }
}

/** 人寿保单（P10d②）：按**自己的回合**开始减 1（与拘留/停留同一把尺）。 */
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
  /** 缺省按座位奇偶：P0 男、P1 女（与参考夹具同一条默认）。 */
  gender?: GenderName;
  /** 电脑先验；不设（或缺省为 `Controller.human()`）＝真人。 */
  controller?: Controller;
}

export interface GameSetup {
  players: PlayerSetup[];
}

export function defaultSetup(): GameSetup {
  return {
    players: [
      { name: '姬百年', color: [1.0, 0.3, 0.3], gender: 'Male' },
      { name: '范一文', color: [0.3, 0.5, 1.0], gender: 'Female' },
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
  // 4 代口径：初始资金现金、存款各占一半
  const cash = Math.floor(startCash / 2);
  const out: Entity[] = [];
  setup.players.forEach((p, i) => {
    const e = world.spawn(
      new PlayerTag(i),
      new PlayerName(p.name),
      new PlayerColor(p.color),
      new Walker(),
      new Wallet(cash),
      new Points(0),
      new BankBalance(startCash - cash),
      new StockHoldings(),
      new TokenPosition(rng.pickStart(0, Math.max(0, ringLen - 1))),
      new Heading(rng.pickHeading()),
      new Gender(p.gender ?? (i % 2 === 0 ? 'Male' : 'Female')),
      new Mount('Foot'),
      new WalkQueue(),
      new LotteryTickets(),
      new Hostility(new Array(setup.players.length).fill(0)),
      Inventory.starting(),
    );
    out.push(e);
  });
  return out;
}
