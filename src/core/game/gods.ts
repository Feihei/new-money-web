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
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import type { BoardDef } from './board';
import { Msg } from './msgs';
import { Occupancy, occupancyOnTile } from './occupancy';
import { TokenPosition } from './player';

/** 开局在路上放几位神（装配那一步，一次放满）。 */
export const STARTING_GODS = 2;
/** 路上常驻几位（不含已经附身在谁身上的）。少了每回合至多补一位。 */
export const MAX_ON_BOARD = 2;
/** 一次刷出最多试几格找空位；试满仍没有就这一回合不刷。 */
const SPAWN_TRIES = 8;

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

/** 存在即被这位神附身；`daysLeft` 数他自己的剩余回合。 */
export class Possession {
  constructor(
    public god: God,
    public daysLeft: number = GOD_DAYS[god],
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

export type GodExit = 'Expired' | 'Replaced';

export const GOD_EXIT_LABEL: Record<GodExit, string> = {
  Expired: '期满',
  Replaced: '被顶走',
};

/**
 * 一位神上身。**只有这一个出口**：先让旧的那位留一条「怎么走的」凭据，再挂新的。
 * 「挂状态」与「装配效果」将来合成一句 —— 后者被忘记时不会崩也不会红，只会得到
 * 「踩到财神，身上多一位、账上什么都不动」。
 */
export function attach(w: World, player: Entity, god: God, tile: number): void {
  const held = w.get(player, Possession);
  const replaced = held?.god ?? null;
  if (held) detach(w, player, 'Replaced');
  w.set(player, new Possession(god));
  w.send(Msg.GodPossessed, { player, god, days: GOD_DAYS[god], tile, replaced });
}

/** 一位神离场（到期 / 被顶走）：摘组件、留凭据。效果撤销随 P6b 一起接。 */
export function detach(w: World, player: Entity, reason: GodExit): void {
  const held = w.get(player, Possession);
  if (!held) return;
  w.remove(player, Possession);
  w.send(Msg.GodLeft, { player, god: held.god, reason });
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
    const found = godOnTile(w, arrival.to);
    if (!found) continue;
    const god = found[1].god;
    if (god === undefined) continue;
    attach(w, arrival.player, god, arrival.to);
    w.cmd.despawn(found[0]);
  }
};

/**
 * 土地公期满 → 恶犬接位。恶犬放在他**此刻站的那一格**；挤不进去就顺着环往前找
 * 第一格空的 —— 「接位」不该因为路上有个路障就整件消失。
 */
export const landDeitySuccessionSystem: SysFn = (w, rt) => {
  for (const gone of rt.read(Msg.GodLeft)) {
    if (gone.god !== 'LandDeity' || gone.reason !== 'Expired') continue;
    const pos = w.get(gone.player, TokenPosition);
    if (!pos) continue;
    const len = w.res(ActiveBoard).def.loopLen();
    for (let step = 0; step < len; step++) {
      const tile = (pos.tile + step) % len;
      if (occupancyOnTile(w, tile) !== undefined) continue;
      w.cmd.spawn(Occupancy.onTile('Dog', tile));
      break;
    }
  }
};

// ===== 刷出与漫游 =====

/** 找一格把这位神放下去；走同一条「一格一件」判据，不在这里判第二遍。 */
function placeOne(w: World, def: BoardDef, claimed: Set<number>, rng: Rng, god: God): number | undefined {
  const span = def.loopLen();
  if (span === 0) return undefined;
  for (let i = 0; i < SPAWN_TRIES; i++) {
    const tile = rng.pickGod(0, span - 1);
    if (claimed.has(tile) || occupancyOnTile(w, tile) !== undefined) continue;
    claimed.add(tile);
    w.spawn(Occupancy.deity(god, tile));
    return tile;
  }
  return undefined;
}

/** 开局在路上放满 `STARTING_GODS` 位（与撒宝箱同一步；已在场的不重叠）。 */
export function spawnStartingGods(w: World, def: BoardDef, rng: Rng): { god: God; tile: number }[] {
  const claimed = new Set<number>();
  const presence = new Presence();
  const placed: { god: God; tile: number }[] = [];
  for (let i = 0; i < STARTING_GODS; i++) {
    const pool = presence.pool();
    if (pool.length === 0) break;
    const god = pool[rng.pickGod(0, pool.length - 1)]!;
    const tile = placeOne(w, def, claimed, rng, god);
    if (tile === undefined) continue;
    presence.gods.push(god);
    placed.push({ god, tile });
  }
  return placed;
}

const TOP_UP_CLAIMED = Symbol('claimed god tiles');

/** 每回合至多补一位，把路上凑到 `MAX_ON_BOARD` 位（一次放满只在开局）。 */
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
  const tile = placeOne(w, def, claimed, rng, god);
  if (tile !== undefined) w.send(Msg.GodAppeared, { god, tile });
};

/**
 * 每回合结束，路上每位神自己挪一格。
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
