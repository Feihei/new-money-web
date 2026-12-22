/**
 * 神明附身（P6a，gods.rs 的 TS 切片）：路上会自己走动的十二位，**踩到才算上身**。
 *
 * 「神在哪」只有两种答案：某一格上（`Occupancy.kind === 'God'`），或某个人身上
 * （`Possession`）。两种形态互斥，所以没有第二份真相。上身做成玩家身上的组件还白送
 * 一条结构保证：**一人一神**（同一组件类型在一个实体上只有一份）。
 *
 * 天数的尺与 `Detention` 同族：**数他自己的回合**，在他回合开始那一刻扣。被关着的人
 * 回合照样开始、照样扣 —— PLAN §三「坐牢 3 天期间神的 7 天照算 3 天」因此是自然结果。
 *
 * 本切片只落「谁在哪、还剩几天、自己上街」；效果装配（钱链、天使恶魔土地公的动手、
 * 衰神丢卡、请/送神符）分别是 P6b–P6d。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { fourDigits, Rng } from '../rng';
import { ActiveBoard } from './active';
import { Auction } from './auction';
import type { BoardDef } from './board';
import { briefOf, type CardBrief, ItemCards } from './cards';
import { Charge, Corrections, type Adjustment, type ChargeDomain, type Correction, type Scope } from './charge';
import { gainCard, Hand } from './hand';
import { landHostility, updateHostility } from './hostility';
import { Landing, PendingDecision } from './landing';
import { Msg } from './msgs';
import { Occupancy, occupancyOnTile, somebodyOnTile } from './occupancy';
import { PassiveGate } from './passive';
import { TokenPosition, Heading, Villain } from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';

/**
 * 开局在场的神明（06 §5.2）：小财神、小福神、小穷神、小衰神、天使，外加恶犬。
 * 成对轮换的每一对开局恰好出现小的那一位 / 恶犬，大神与土地公只能通过轮换出现。
 */
export const STARTING_LINEUP: readonly God[] = [
  'SmallRich',
  'SmallFortune',
  'SmallPoor',
  'SmallDoom',
  'Angel',
];
/** 开局在路上放的恶犬数（配对 11↔12 的前一半）。 */
export const STARTING_DOGS = 1;
/** 开局对象表里神明 + 恶犬的总数（06 §5.1：共 6 位）。 */
export const STARTING_GODS = STARTING_LINEUP.length + STARTING_DOGS;
/** 路上常驻几位（不含已经附身在谁身上的）。少了每天（DayEnd）至多补一位。 */
export const MAX_ON_BOARD = STARTING_GODS;
/** 一次刷出最多试几格找空位；试满仍没有就这一回合不刷。 */
const SPAWN_TRIES = 32;
/** 成对轮换出的新神要离原位置足够远（06 §5.2：原版 |dx|≥300 或 |dy|≥300 像素）。 */
export const RIVAL_FAR_CELLS = 3;

/** 一位神。`GODS` 的顺序就是抽取顺序，改它等于改每一局的刷出结果。 */
export type God =
  | 'BigRich'
  | 'SmallRich'
  | 'BigFortune'
  | 'SmallFortune'
  | 'BigPoor'
  | 'SmallPoor'
  | 'BigDoom'
  | 'SmallDoom'
  | 'Angel'
  | 'Devil'
  | 'LandDeity'
  | 'Death';

export const GODS: readonly God[] = [
  'BigRich',
  'SmallRich',
  'BigFortune',
  'SmallFortune',
  'BigPoor',
  'SmallPoor',
  'BigDoom',
  'SmallDoom',
  'Angel',
  'Devil',
  'LandDeity',
  'Death',
];

export const GOD_LABEL: Record<God, string> = {
  BigRich: '大财神',
  SmallRich: '小财神',
  BigFortune: '大福神',
  SmallFortune: '小福神',
  BigPoor: '大穷神',
  SmallPoor: '小穷神',
  BigDoom: '大衰神',
  SmallDoom: '小衰神',
  Angel: '天使',
  Devil: '恶魔',
  LandDeity: '土地公',
  Death: '死神',
};

/** 请神符可选的神明类型（06 §5.2：1..10、12、15；恶犬/礼物/宝箱都不是 `God`）。 */
export const SUMMONABLE_GODS: readonly God[] = [
  'SmallRich',
  'BigRich',
  'SmallFortune',
  'BigFortune',
  'SmallPoor',
  'BigPoor',
  'SmallDoom',
  'BigDoom',
  'Angel',
  'Devil',
  'LandDeity',
  'Death',
];

/** 这一位能不能被请神符请上身（穷尽表；类型 11 恶犬不在 `God` 里）。 */
export function summonable(god: God): boolean {
  return SUMMONABLE_GODS.includes(god);
}

/** 附身管几天：默认 7，死神 13。 */
export const GOD_DAYS: Record<God, number> = {
  BigRich: 7,
  SmallRich: 7,
  BigFortune: 7,
  SmallFortune: 7,
  BigPoor: 7,
  SmallPoor: 7,
  BigDoom: 7,
  SmallDoom: 7,
  Angel: 7,
  Devil: 7,
  LandDeity: 7,
  Death: 13,
};

/** 与某位神争同一路的那一位。 */
export type Rival = { kind: 'God'; god: God } | { kind: 'Dog' } | { kind: 'Alone' };

/** 对位：同一路同时只许一位在场（大的走了才刷小的）。 */
export const GOD_RIVAL: Record<God, Rival> = {
  BigRich: { kind: 'God', god: 'SmallRich' },
  SmallRich: { kind: 'God', god: 'BigRich' },
  BigFortune: { kind: 'God', god: 'SmallFortune' },
  SmallFortune: { kind: 'God', god: 'BigFortune' },
  BigPoor: { kind: 'God', god: 'SmallPoor' },
  SmallPoor: { kind: 'God', god: 'BigPoor' },
  BigDoom: { kind: 'God', god: 'SmallDoom' },
  SmallDoom: { kind: 'God', god: 'BigDoom' },
  Angel: { kind: 'God', god: 'Devil' },
  Devil: { kind: 'God', god: 'Angel' },
  // 土地公的对位是恶犬：它不是神，但占同一路，而且正是「期满接位」的下一任
  LandDeity: { kind: 'Dog' },
  Death: { kind: 'Alone' },
};

/**
 * 会不会自己上街被踩到。**死神不会**：他只由 P13 魔法屋的女巫召给某个人。
 * 写一句比较而不是十二行：新加的一位默认会上街。
 */
export function roams(god: God): boolean {
  return god !== 'Death';
}

/** 在场快照。**每次现读世界算出来的**，不是一个长期维护的资源。 */
export class Presence {
  gods: God[] = [];
  /** 路上有没有恶犬（土地公的对位）。 */
  dog = false;

  static observe(onBoard: Iterable<Occupancy>, attached: Iterable<God>): Presence {
    const seen = new Presence();
    for (const occ of onBoard) {
      if (occ.kind === 'God' && occ.god !== undefined) seen.gods.push(occ.god);
      else if (occ.kind === 'Dog') seen.dog = true;
    }
    for (const god of attached) seen.gods.push(god);
    return seen;
  }

  holds(god: God): boolean {
    return this.gods.includes(god);
  }

  /** 这一位的对位在场吗。 */
  rivalTaken(god: God): boolean {
    const rival = GOD_RIVAL[god];
    if (rival.kind === 'God') return this.holds(rival.god);
    if (rival.kind === 'Dog') return this.dog;
    return false;
  }

  /**
   * 现在还能刷谁：自己不在场、对位也不在场、而且愿意自己上街。
   * 顺序跟着 `GODS`，所以同一个在场集合永远给出同一个池。
   */
  pool(): God[] {
    return GODS.filter((god) => roams(god) && !this.holds(god) && !this.rivalTaken(god));
  }
}

/** 存在即被这位神附身；`daysLeft` 数他自己的剩余回合，`origin` 是这位神原在的格。 */
export class Possession {
  constructor(
    public god: God,
    public daysLeft: number = GOD_DAYS[god],
    public origin?: number,
  ) {}
}

/** 从世界读在场快照（判据全在 `Presence.observe`）。 */
export function presenceOf(w: World): Presence {
  const onBoard = w.q1(Occupancy).map(([, occ]) => occ);
  const attached = w.q1(Possession).map(([, held]) => held.god);
  return Presence.observe(onBoard, attached);
}

/** 这一格上站着哪位神。 */
export function godOnTile(w: World, tile: number): [Entity, Occupancy] | undefined {
  const found = occupancyOnTile(w, tile);
  if (!found || found[1].kind !== 'God') return undefined;
  return found;
}

export type GodExit = 'Expired' | 'Replaced' | 'Banished';

export const GOD_EXIT_LABEL: Record<GodExit, string> = {
  Expired: '期满',
  Replaced: '被顶走',
  Banished: '送走',
};

// ===== 效果装配（P6b①：钱链与上身一次性效果） =====

/**
 * 这位神挂在修正登记处的那几条。**穷尽表，不许出现 default** —— 加一位神必须当场回答
 * 「它改不改钱、改哪族钱」（与 `landing::domain_of`、`triggerOf` 同一条纪律）。
 *
 * 四条口径：
 * - 「被动支出」＝过路费与罚款两族，不含买地与加盖；后者是主动换资产的钱（`Acquire`）。
 * - 「买地免费」按域写，但管线最细的键是域而不是 kind。
 * - 穷神与衰神各只碰自己那一族，交叉不生效。
 * - 天使／恶魔／土地公／死神返回空表：它们改的是房子与归属，不是金额（P6c）。
 */
export function moneyCorrections(god: God, bearer: Entity): Correction[] {
  const row = (scope: Scope, adjustment: Adjustment): Correction => ({
    bearer,
    scope,
    adjustment,
    source: 'God',
  });
  const domain = (d: ChargeDomain, adjustment: Adjustment): Correction =>
    row({ kind: 'Domain', domain: d }, adjustment);
  switch (god) {
    case 'BigRich':
      return [domain('Rent', { kind: 'Cancel' })];
    case 'SmallRich':
      return [
        row({ kind: 'Domains', domains: ['Rent', 'Penalty'] }, { kind: 'Scale', by: 0.5 }),
      ];
    case 'BigFortune':
      return [domain('Acquire', { kind: 'Cancel' })];
    case 'SmallFortune':
      return [domain('Acquire', { kind: 'Scale', by: 0.5 })];
    case 'BigPoor':
      return [domain('Rent', { kind: 'Scale', by: 2 })];
    case 'SmallPoor':
      return [domain('Rent', { kind: 'Scale', by: 1.5 })];
    case 'BigDoom':
      return [
        domain('Penalty', { kind: 'Scale', by: 2 }),
        domain('Bonus', { kind: 'Cancel' }),
      ];
    case 'SmallDoom':
      return [
        domain('Penalty', { kind: 'Scale', by: 1.5 }),
        domain('Bonus', { kind: 'Scale', by: 0.5 }),
      ];
    case 'Angel':
    case 'Devil':
    case 'LandDeity':
    case 'Death':
      return [];
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/**
 * 上身即登记：先撤销再挂。同一帧里「顶走旧神、挂上新神」与「同一位按两次」都收敛到同一条链。
 * 撤销键的是 `(bearer, 'God')`，不必知道旧的那位给了哪几条。
 */
export function grantEffects(corrections: Corrections, god: God, bearer: Entity): void {
  corrections.release(bearer, 'God');
  for (const correction of moneyCorrections(god, bearer)) corrections.register(correction);
}

/** 离场即撤销。返回撤掉几条（给「神到期了但租金还是双倍」这类缺陷留个可断言的数）。 */
export function revokeEffects(corrections: Corrections, bearer: Entity): number {
  return corrections.release(bearer, 'God');
}

/**
 * 福神送卡。池是**整副道具卡**而不是百货货架：神不该被「这一趟店里没上这款」限制住。
 * 上限与「满了挤掉最前面那张」全交给 `gainCard`，这里不复制第二条判据。
 */
function dealGodCards(w: World, bearer: Entity, want: number): CardBrief[] {
  const set = w.res(ItemCards).set;
  const pool = set.cards.length;
  if (pool === 0) return [];
  const rng = w.res(Rng);
  const given: CardBrief[] = [];
  for (let i = 0; i < want; i++) {
    const def = set.card(rng.pickGod(0, pool - 1));
    if (!def) break;
    gainCard(w, bearer, def.id);
    given.push(briefOf(def));
  }
  return given;
}

/**
 * 上身那一刻**当场做完的那件事**（给钱／挨个收钱／抢钱／送卡），与常驻钱链分开：
 * 那一张表管「这七天里他的每一笔账」，这一句只在他踩到神的那一帧做一次。
 *
 * 钱全部走账本：小财神那笔是**有名目的钱**，被收的人付不起就要当场破产；
 * 大财神那笔纯收入走 `credit` —— 没有付款人，也就没有「付不起」。
 */
export function bestow(w: World, player: Entity, god: God): void {
  const ledger = new Ledger(w);
  const rng = w.res(Rng);
  let cash = 0;
  let cards: CardBrief[] = [];
  switch (god) {
    case 'BigRich': {
      // 四位数：千位 1–9、后三位各 0–9。逐位取数与春节红包共用同一台老虎机
      const leading = 1 + rng.pickGod(0, 8);
      const rest: [number, number, number] = [
        rng.pickGod(0, 9),
        rng.pickGod(0, 9),
        rng.pickGod(0, 9),
      ];
      const gift = fourDigits(leading, rest);
      ledger.credit(player, gift);
      cash = gift;
      break;
    }
    case 'SmallRich': {
      // 名单先算好再去收：`settle` 会把付不起的人判破产，不能在迭代中改动正在读的名单
      const victims = ledger
        .solvent()
        .map(([entity]) => entity)
        .filter((entity) => entity !== player);
      for (const victim of victims) {
        const base = 100 + rng.pickGod(0, 899);
        const done = ledger.settle(new Charge({ kind: 'God' }, victim, player, base));
        if (!done) continue;
        cash += done.amount;
      }
      break;
    }
    case 'BigFortune':
      cards = dealGodCards(w, player, 2);
      break;
    case 'SmallFortune':
      cards = dealGodCards(w, player, 1);
      break;
    case 'BigPoor': {
      const divisor = Math.max(1, w.res(GameRules).poorCashDivisor);
      const loss = Math.trunc(ledger.balance(player) / divisor);
      if (loss > 0) {
        // 收款方是 null = 这笔钱离开游戏，于是下一回合的物价指数分子里少掉它
        const done = ledger.settle(new Charge({ kind: 'God' }, player, null, loss));
        if (done) cash = -done.amount;
      }
      break;
    }
    case 'SmallPoor':
    case 'BigDoom':
    case 'SmallDoom':
    case 'Angel':
    case 'Devil':
    case 'LandDeity':
    case 'Death':
      break;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
  if (cash !== 0 || cards.length > 0) {
    w.send(Msg.GodDeed, { player, god, cash, cards });
  }
}

// ===== 不是钱的那几处（P6b②） =====

/**
 * 这位神在场时，落到 bearer 头上的**事**（拘留／停留／转向／乌龟）整件不生效。
 * **穷尽表，不许 default**：今天只有大福神与天使说「免」，其余十位写下来的都是「不免」。
 *
 * 这是**现读的判据**而不是玩家身上的一层护身：卡给的免罪有次数、会被吃掉，
 * 神给的免疫没有次数、随神一起消失。两者塞进同一个容器就会出现「上身覆盖掉卡、
 * 离场把卡一起摘走」的丢账。
 */
export function resists(god: God): boolean {
  switch (god) {
    case 'BigFortune':
    case 'Angel':
      return true;
    case 'SmallFortune':
    case 'BigRich':
    case 'SmallRich':
    case 'BigPoor':
    case 'SmallPoor':
    case 'BigDoom':
    case 'SmallDoom':
    // 恶魔与死神是「延长厄运天数」而不是「免除」，土地公不管事
    case 'Devil':
    case 'LandDeity':
    case 'Death':
      return false;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/** 这位神在场时，落到 bearer 头上的厄运天数乘几（穷尽表）。 */
export function doomMultiplier(god: God): number {
  switch (god) {
    case 'BigDoom':
    case 'Devil':
      return 2;
    case 'SmallDoom':
    case 'BigFortune':
    case 'SmallFortune':
    case 'BigRich':
    case 'SmallRich':
    case 'BigPoor':
    case 'SmallPoor':
    case 'Angel':
    case 'LandDeity':
    case 'Death':
      return 1;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/** 厄运天数过一遍「那位神说延长几倍」：拘留／停留／乌龟三处共用这一句。 */
export function doomDays(god: God | undefined, days: number): number {
  return god === undefined ? days : days * doomMultiplier(god);
}

/**
 * 这位神在场时，**置产这一族的事办不成**：买地必败、加盖必败。
 *
 * 它不是 `Adjustment::Cancel`：Cancel 把金额改成 0，而 0 元成交仍然是成交 ——
 * 那是大福神的「买地免费」，正好相反。「事办不成」没有金额可改，所以走这句判据。
 */
export function deniesAcquire(god: God): boolean {
  switch (god) {
    case 'BigDoom':
    case 'SmallDoom':
    case 'Death':
      return true;
    case 'BigRich':
    case 'SmallRich':
    case 'BigFortune':
    case 'SmallFortune':
    case 'BigPoor':
    case 'SmallPoor':
    case 'Angel':
    case 'Devil':
    case 'LandDeity':
      return false;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/**
 * 「置产这一族今天不给做」那一句，带神名（判据是 [`deniesAcquire`]，这里只负责念出来）。
 * 灰按钮与规则层共读 —— 只说「买不了」而不说是哪位神拦的，等于把信息推给玩家去查。
 */
export function acquireDeniedWord(god: God): string {
  return `${GOD_LABEL[god]}在，买地建屋必败`;
}

/** 这位神在场时，一次加盖**多盖几层**（层不是倍；封顶照旧由上限夹住）。 */
export function extraLevels(god: God): number {
  switch (god) {
    case 'BigFortune':
      return 1;
    case 'SmallFortune':
    case 'BigRich':
    case 'SmallRich':
    case 'BigPoor':
    case 'SmallPoor':
    case 'BigDoom':
    case 'SmallDoom':
    case 'Angel':
    case 'Devil':
    case 'LandDeity':
    case 'Death':
      return 0;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/** 这位神在场时，**每回合从他手里弄走几张卡**（穷尽表）。 */
export function cardsLostPerTurn(god: God): number {
  switch (god) {
    case 'BigDoom':
      return 2;
    case 'SmallDoom':
      return 1;
    case 'BigRich':
    case 'SmallRich':
    case 'BigFortune':
    case 'SmallFortune':
    case 'BigPoor':
    case 'SmallPoor':
    case 'Angel':
    case 'Devil':
    case 'LandDeity':
    case 'Death':
      return 0;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/** 此刻上身的是谁（`undefined` = 没神）。 */
export function heldGod(w: World, player: Entity): God | undefined {
  return w.get(player, Possession)?.god;
}

/** 此刻豁免厄运的是谁（凭据要说得出是哪一位挡的）。 */
export function resistingGod(w: World, player: Entity): God | undefined {
  const god = heldGod(w, player);
  return god !== undefined && resists(god) ? god : undefined;
}

/**
 * 衰神那一回合的抽卡：随机弄走 `cardsLostPerTurn` 张，手里空了就少弄几张。
 * 它是容器上的 drain，不是账也不是一时的事：上限与挤档全在 `hand.ts`。
 * 抽哪一张走神明子流 —— 弄丢几张卡不该改变下一个骰点。
 */
export function drainCards(w: World, player: Entity, god: God): number {
  const hand = w.get(player, Hand);
  if (!hand) return 0;
  const set = w.res(ItemCards).set;
  const rng = w.res(Rng);
  let gone = 0;
  for (let i = 0; i < cardsLostPerTurn(god); i++) {
    if (hand.len() === 0) break;
    const id = hand.cards[rng.pickGod(0, hand.len() - 1)];
    if (id === undefined || !hand.spend(id)) break;
    const def = set.find(id);
    w.send(Msg.CardLost, {
      player,
      card: def ? briefOf(def) : { id, title: id, desc: '' },
      by: god,
    });
    gone += 1;
  }
  return gone;
}

// ===== 所到：天使／恶魔／土地公（P6c） =====

/**
 * 这位神让附身的人**落脚**那一格长一层吗（天使）。读点是落格流水线的收尾与
 * 回答窗口的那条链（两处都问这一句）。**穷尽表，不许 default**。
 */
export function blessesLanding(god: God): boolean {
  switch (god) {
    case 'Angel':
      return true;
    case 'BigRich':
    case 'SmallRich':
    case 'BigFortune':
    case 'SmallFortune':
    case 'BigPoor':
    case 'SmallPoor':
    case 'BigDoom':
    case 'SmallDoom':
    case 'Devil':
    case 'LandDeity':
    case 'Death':
      return false;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/**
 * 这位神让附身的人**落脚**那一格塌一层吗（恶魔）。与天使共用同一条读点，
 * 而且要等购买/付租金答完才落 —— 房东照塌**之前**的层数收租，塌的这一级不白塌。
 */
export function blightsLanding(god: God): boolean {
  switch (god) {
    case 'Devil':
      return true;
    case 'BigRich':
    case 'SmallRich':
    case 'BigFortune':
    case 'SmallFortune':
    case 'BigPoor':
    case 'SmallPoor':
    case 'BigDoom':
    case 'SmallDoom':
    case 'Angel':
    case 'LandDeity':
    case 'Death':
      return false;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/** 这位神让附身的人**踩到**的那块地直接归他吗（土地公）。读点同族。 */
export function takesLanding(god: God): boolean {
  switch (god) {
    case 'LandDeity':
      return true;
    case 'BigRich':
    case 'SmallRich':
    case 'BigFortune':
    case 'SmallFortune':
    case 'BigPoor':
    case 'SmallPoor':
    case 'BigDoom':
    case 'SmallDoom':
    case 'Angel':
    case 'Devil':
    case 'Death':
      return false;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/**
 * 天使／恶魔的落脚动手**记在这里等窗口答完**（`[player, land, god]`）。
 *
 * 为什么是资源而不是当场做：动手的时机押在「买地/交租那一问答完」上，而回答发生在
 * `WaitDecision` —— 离落格流水线已经隔了一个相位。记错也只能错到本回合结束：
 * 每一次落格都会把它整个重写。
 */
export class GodLanding {
  value: [Entity, number, God] | null = null;
}

/**
 * 把落脚动手真正落下去（天使加盖 / 恶魔降级）。窗口前与窗口后两个读点共用这一句，
 * 免得「当场落」与「答完落」各写一套判断。
 *
 * 返回 `true` = 这一下没有动手，而是给空商业地摆出了天使的免费选型窗
 * （`BlessBuild`，`buildOpSystem` 办）—— 调用方必须就此收手，别把窗口清掉。
 */
export function applyGodLanding(w: World, player: Entity, land: number, god: God): boolean {
  const ledger = new Ledger(w);
  if (blessesLanding(god)) {
    // 商业空地：天使不问归属、不收钱，直接让玩家从五类设施里挑一座立起来
    const def = w.res(ActiveBoard).def.land(land);
    if (def?.landType === 'commercial' && ledger.facilityOf(land) === undefined) {
      w.res(PendingDecision).offer(player, { kind: 'BlessBuild', land });
      return true;
    }
    const level = ledger.bless(land);
    if (level !== undefined) w.send(Msg.LandBlessed, { player, land, newLevel: level, kind: null });
    return false;
  }
  if (blightsLanding(god)) {
    // 恶魔（06 §5.1）：拆掉那一层落地时，地主对**附身者** +30×PI
    const before = ledger.view(land);
    const holder = before && before.owner !== null ? ledger.holder(before.owner) : undefined;
    const levels = ledger.blight(land);
    if (holder !== undefined && levels !== undefined && levels[0] > 0) {
      updateHostility(w, holder, player, 30 * w.res(GameSession).priceIndex);
    }
    // 空地塌无可塌：没真的塌掉一层就不发凭据（「恶魔来过但什么都没发生」不播报）
    if (levels && levels[1] < levels[0]) {
      w.send(Msg.LandBlighted, { player, land, oldLevel: levels[0], newLevel: levels[1] });
    }
  }
  return false;
}

/**
 * 落格流水线的收尾（排在全部域结算之后、关这一趟之前）：天使/恶魔落脚到一块地上时，
 * 答完买地/交租那些窗口之前**不动房子** —— 那是「先长楼再收租」的怪顺序。
 * 有窗口挂着就记进 `GodLanding`，由 `decisionSystem` 在那一问答完之后消费。
 * 查封中的地不施工（省得窗口开着又落空）。
 */
export const markGodLandingSystem: SysFn = (w) => {
  const queued = w.res(GodLanding);
  // 上一次落格留下的待办不许活着跨过这一次
  queued.value = null;
  const landing = w.res(Landing).value;
  if (!landing) return;
  const god = heldGod(w, landing.player);
  if (god === undefined) return;
  if (!blessesLanding(god) && !blightsLanding(god)) return;
  const land = landing.land;
  if (land === undefined) return;
  const view = w.res(Ledger).view(land);
  if (!view || view.status === 'Sealed') return;
  if (
    w.res(PendingDecision).active() !== undefined ||
    w.res(PassiveGate).holdsTurn() ||
    (w.tryRes(Auction)?.holdsTurn() ?? false)
  ) {
    queued.value = [landing.player, land, god];
    return;
  }
  applyGodLanding(w, landing.player, land, god);
};

/**
 * 土地公：踩到的那块地**直接归他**。排在 `settlePropertyLanding` **之后** ——
 * 那个先后就是「过路费照付原主」的实现：先照原样把这一趟的租收掉（此刻原主还是原主），
 * 再过户。反过来写就是「地成他的、租金付给自己」，那笔钱凭空消失。
 *
 * 无主那一支的报价由 `settlePropertyLanding` 负责不出（它问 `Ledger.takesLanding`），
 * 否则玩家先被问「是否购买此地」，答完才发现地已经归他。
 */
export const settleLandDeityLandingSystem: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Property' || landing.land === undefined) return;
  const ledger = w.res(Ledger);
  if (!ledger.takesLanding(landing.player)) return;
  const land = landing.land;
  // 原主先抄下来：`takeLand` 之后地块已经是他的，凭据要说「从谁手里拿的」
  const from = ledger.ownerOf(land) ?? null;
  // 土地公（06 §5.1）：原地主对附身者 + 地价×PI×(等级+2)/5（房子跟着地一起被夺走）
  const fact = landFact(w, land);
  if (ledger.takeLand(landing.player, land)) {
    if (fact) {
      updateHostility(w, fact.owner, landing.player, landHostility(fact.price, w.res(GameSession).priceIndex, fact.level));
    }
    w.send(Msg.LandTaken, { player: landing.player, land, from });
  }
};

/** 一块地的「地主是谁、地价多少、几级」—— 夺地之前的快照（敌意按过户前算）。 */
function landFact(w: World, land: number): { owner: Entity; price: number; level: number } | undefined {
  const ledger = w.res(Ledger);
  const view = ledger.view(land);
  if (!view || view.owner === null) return undefined;
  const owner = ledger.holder(view.owner);
  if (owner === undefined) return undefined;
  return { owner, price: w.res(ActiveBoard).def.land(land)?.price ?? 0, level: view.level };
}

// ===== 两张符（P6d） =====

/**
 * 送神符送得走谁。**穷尽表，不许 default**：加一位神必须当场回答「这张符管不管它」。
 *
 * 唯一说「不送」的是死神 —— PLAN §三 那句「送神符对死神无效」。他今天既上不了街
 * 也没有召唤路径，所以这条判据在正路上走不到，但表要先说对。
 *
 * 读法上的边界：**只能送自己身上的那位**。这张卡没有目标，对手身上的神不是
 * 我能单方面送走的东西。
 */
export function banishable(god: God): boolean {
  switch (god) {
    case 'Death':
      return false;
    case 'BigRich':
    case 'SmallRich':
    case 'BigFortune':
    case 'SmallFortune':
    case 'BigPoor':
    case 'SmallPoor':
    case 'BigDoom':
    case 'SmallDoom':
    case 'Angel':
    case 'Devil':
    case 'LandDeity':
      return true;
    default: {
      const never: never = god;
      throw new Error(`unknown god ${String(never)}`);
    }
  }
}

/**
 * 请神符的选法：路上**离我最近**那一位，连同他站的那一格与离几步。
 *
 * 「最近」读的是双向最短（`BoardDef.ringDistance`）而不是「我走过去要几步」——
 * 后面那位如果沿行进方向最近，他下一回合本来就会踩到，这张卡就白买了一次走路
 * （与购地卡同一条理由：这些卡卖的不是折扣，是「不必走到那一格」）。
 * 同距由行进方向决胜（`stepsToward`），所以一张转向卡会换掉请到的那位。
 *
 * 候选只来自路上：别人身上的那位不在这里（请神符不能从别人身上抢），
 * 恶犬不是神，也不在对象里。面板与规则层读同一句，不各算一遍。
 */
export function nearestGod(
  w: World,
  player: Entity,
): { entity: Entity; god: God; tile: number; steps: number } | undefined {
  const pos = w.get(player, TokenPosition);
  if (!pos) return undefined;
  const heading = w.get(player, Heading)?.value ?? 'Forward';
  const def = w.res(ActiveBoard).def;
  let best: { entity: Entity; god: God; tile: number; steps: number } | undefined;
  let bestKey: [number, number] | undefined;
  for (const [entity, occ] of w.q1(Occupancy)) {
    if (occ.kind !== 'God' || occ.god === undefined) continue;
    if (!summonable(occ.god)) continue;
    const tile = occ.tile();
    if (tile === undefined) continue;
    const distance = def.ringDistance(pos.tile, tile);
    const ahead = def.stepsToward(pos.tile, tile, heading);
    if (bestKey !== undefined && (distance > bestKey[0] || (distance === bestKey[0] && ahead >= bestKey[1]))) {
      continue;
    }
    bestKey = [distance, ahead];
    best = { entity, god: occ.god, tile, steps: distance };
  }
  return best;
}

/**
 * 一位神上身。**只有这一个出口**，因为四件事必须同时成立：旧的那位留一条「怎么走的」
 * 凭据、新的挂上、新神的那条修正链登记完、一次性效果当场做完。
 *
 * 「挂状态」与「装配效果」合成一句而不是留给调用方两行：后者被忘记时不会崩也不会红，
 * 只会得到「踩到财神，身上多一位、账上什么都不动」。
 */
export function attach(w: World, player: Entity, god: God, tile: number): void {
  const held = w.get(player, Possession);
  const replaced = held?.god ?? null;
  if (held) detach(w, player, 'Replaced');
  grantEffects(w.res(Corrections), god, player);
  w.set(player, new Possession(god, GOD_DAYS[god], tile));
  bestow(w, player, god);
  w.send(Msg.GodPossessed, { player, god, days: GOD_DAYS[god], tile, replaced });
}

/** 一位神离场（到期 / 被顶走 / 被送神符送走）：撤销登记、摘组件、留凭据，并让对位出场。 */
export function detach(w: World, player: Entity, reason: GodExit): void {
  const held = w.get(player, Possession);
  if (!held) return;
  const origin = held.origin ?? w.get(player, TokenPosition)?.tile;
  revokeEffects(w.res(Corrections), player);
  w.remove(player, Possession);
  w.send(Msg.GodLeft, { player, god: held.god, reason });
  // 06 §5.2 成对轮换：对象被移除时在离原位足够远的地方放出同一对的另一个
  rotateOnRemoval(w, held.god, origin);
}

/**
 * 这个人的回合开始：身上那位神老一天，扣到最后一格就当场离场。
 * **必须排在拘留分支之前**：这样「被关着的人神也照老」不需要第二条判据。
 * 返回扣完之后他还有谁（`undefined` = 这一回合开始他自由了）。
 */
export function agePossession(w: World, player: Entity): God | undefined {
  const held = w.get(player, Possession);
  if (!held) return undefined;
  if (held.daysLeft > 1) {
    held.daysLeft -= 1;
    return held.god;
  }
  detach(w, player, 'Expired');
  return undefined;
}

/** 踩到路上的神 → 上身；路上的实体就此消失，那一格的槽位同时空出来。 */
export const settleGodLandingSystem: SysFn = (w, rt) => {
  for (const arrival of rt.read(Msg.PlayerArrived)) {
    // 恶人身上没有神位：他踩到神不是「附身」，是「踩过去」
    if (w.has(arrival.player, Villain)) continue;
    const found = godOnTile(w, arrival.to);
    if (!found) continue;
    const god = found[1].god;
    if (god === undefined) continue;
    attach(w, arrival.player, god, arrival.to);
    w.cmd.despawn(found[0]);
  }
};

// ===== 成对轮换（06 §5.2） =====

/** 1↔2 … 9↔10、11↔12（恶犬↔土地公）；死神不轮换。 */
export function rivalOfRemoved(removed: God | 'Dog'): God | 'Dog' | undefined {
  if (removed === 'Dog') return 'LandDeity';
  const rival = GOD_RIVAL[removed];
  if (rival.kind === 'God') return rival.god;
  if (rival.kind === 'Dog') return 'Dog';
  return undefined;
}

function isFarTile(def: BoardDef, from: number, to: number): boolean {
  const a = def.tile(from);
  const b = def.tile(to);
  if (!a || !b) return false;
  return Math.abs(a.col - b.col) >= RIVAL_FAR_CELLS || Math.abs(a.row - b.row) >= RIVAL_FAR_CELLS;
}

/**
 * 移除一位神明/恶犬后放出同对的另一个：选离原位置足够远的空位，找不到足够远的就退
 * 而求其次选任意空格。对位已经在场（或属于死神）时不重复放。返回放下的位置。
 */
export function rotateOnRemoval(
  w: World,
  removed: God | 'Dog',
  origin?: number,
): { kind: 'God' | 'Dog'; god?: God; tile: number } | undefined {
  const next = rivalOfRemoved(removed);
  if (next === undefined) return undefined;
  const presence = presenceOf(w);
  if (next === 'Dog') {
    if (presence.dog) return undefined;
  } else if (presence.holds(next)) {
    return undefined;
  }
  const def = w.res(ActiveBoard).def;
  const span = def.loopLen();
  if (span === 0) return undefined;
  const free: number[] = [];
  for (let tile = 0; tile < span; tile++) {
    if (occupancyOnTile(w, tile) !== undefined) continue;
    if (somebodyOnTile(w, tile)) continue;
    free.push(tile);
  }
  const notOrigin = origin === undefined ? free : free.filter((tile) => tile !== origin);
  const far = origin === undefined ? notOrigin : notOrigin.filter((tile) => isFarTile(def, origin, tile));
  const pool = far.length > 0 ? far : notOrigin.length > 0 ? notOrigin : free;
  if (pool.length === 0) return undefined;
  const tile = pool[w.res(Rng).pickGod(0, pool.length - 1)]!;
  if (next === 'Dog') {
    w.spawn(Occupancy.onTile('Dog', tile));
    return { kind: 'Dog', tile };
  }
  w.spawn(Occupancy.deity(next, tile));
  w.send(Msg.GodAppeared, { god: next, tile });
  return { kind: 'God', god: next, tile };
}

// ===== 刷出与漫游 =====

/** 找一格空位放下一个对象；走「一格一件」且不压在玩家脚下，不在这里判第二遍。 */
function placeOne(
  w: World,
  def: BoardDef,
  claimed: Set<number>,
  rng: Rng,
  make: (tile: number) => Occupancy,
): number | undefined {
  const span = def.loopLen();
  if (span === 0) return undefined;
  for (let i = 0; i < SPAWN_TRIES; i++) {
    const tile = rng.pickGod(0, span - 1);
    if (claimed.has(tile) || occupancyOnTile(w, tile) !== undefined || somebodyOnTile(w, tile)) continue;
    claimed.add(tile);
    w.spawn(make(tile));
    return tile;
  }
  return undefined;
}

/**
 * 开局摆放（06 §5.2）：小财神、小福神、小穷神、小衰神、天使各一位 + 恶犬一只，
 * 各占一个随机空节点；与已在场的礼物/宝箱不重叠。
 */
export function spawnStartingGods(w: World, def: BoardDef, rng: Rng): { god: God; tile: number }[] {
  const claimed = new Set<number>();
  const placed: { god: God; tile: number }[] = [];
  for (const god of STARTING_LINEUP) {
    const tile = placeOne(w, def, claimed, rng, (at) => Occupancy.deity(god, at));
    if (tile !== undefined) placed.push({ god, tile });
  }
  for (let i = 0; i < STARTING_DOGS; i++) {
    placeOne(w, def, claimed, rng, (at) => Occupancy.onTile('Dog', at));
  }
  return placed;
}

const TOP_UP_CLAIMED = Symbol('claimed god tiles');

/** 每天（`DayEnd`）至多补一位，把路上凑到 `MAX_ON_BOARD` 位（一次放满只在开局）。 */
export const topUpGodsSystem: SysFn = (w, rt) => {
  const def = w.res(ActiveBoard).def;
  const onBoard = w.q1(Occupancy).filter(([, occ]) => occ.kind === 'God').length;
  if (onBoard >= MAX_ON_BOARD) return;
  const pool = presenceOf(w).pool();
  if (pool.length === 0) return;
  const rng = w.res(Rng);
  const claimed = rt.local(TOP_UP_CLAIMED, () => new Set<number>());
  claimed.clear();
  const god = pool[rng.pickGod(0, pool.length - 1)]!;
  const tile = placeOne(w, def, claimed, rng, (at) => Occupancy.deity(god, at));
  if (tile !== undefined) w.send(Msg.GodAppeared, { god, tile });
};

/**
 * 每天结束（`DayEnd`），路上每位神自己挪一格。
 *
 * 两条边界：**挪到有人站着的格可以**（「这一格上有人」只挡玩家主动放置）；
 * **挪到已有放置物的格不行**（一格一件对谁都一样），挤不进去就这一回合站着不动。
 * **走到玩家那一格不算附身**：附身只由落脚触发（ADR-002 §9 交给 P6 拍的那半条）。
 */
export const wanderGodsSystem: SysFn = (w) => {
  const len = w.res(ActiveBoard).def.loopLen();
  if (len < 2) return;
  const rng = w.res(Rng);
  const moving: [Entity, number][] = [];
  for (const [entity, occ] of w.q1(Occupancy)) {
    const tile = occ.tile();
    if (occ.kind === 'God' && tile !== undefined) moving.push([entity, tile]);
  }
  // 旧格全体先占着：两位神不许互换位置或踩到对方
  const claimed = new Set<number>(moving.map(([, tile]) => tile));
  for (const [entity, from] of moving) {
    // 一步，方向各半：神比人晃得慢，而小盘上挪两格就成了巡逻
    const forward = rng.pickGod(0, 1) === 0;
    const to = (from + (forward ? 1 : len - 1)) % len;
    const blocked = claimed.has(to) || occupancyOnTile(w, to) !== undefined;
    claimed.delete(from);
    if (blocked) continue;
    const occ = w.get(entity, Occupancy);
    if (!occ) continue;
    occ.at = { kind: 'OnTile', tile: to };
    claimed.add(to);
  }
};
