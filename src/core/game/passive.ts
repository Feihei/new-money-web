/**
 * 被动卡之门（passive.rs 的切片）：免罪卡挡事、免费卡挡账、嫁祸卡换主语。
 *
 * 一张**事件表**管两列读数（可免／可转嫁），门是它的身体：一件事或一笔账在落到
 * 世界之前要过的咽喉。三个触发点（过路费、事件费、卡面效果）只负责把 `Job` 交进来，
 * 「问不问、问谁、问几遍」全在 `nextQuestion` 一处答。
 *
 * 三条纪律写在门里而不是来路上：问序先抵消后转嫁（`Ask` 是状态不是两个 `if`）、
 * 链最长两跳（`Job.shifted`）、同类多张只问一次（`holdsPassive` 答「有没有」）。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { briefOf, ItemCards, type CardBrief, type CardEffect, type CardPassive } from './cards';
import { Charge, Corrections, scale, stage, type ChargeKind } from './charge';
import { recordCompanyEntry } from './company_ledger';
import { Hand } from './hand';
import { areaOfLands } from './land';
import { Msg, type CardAim, type PassiveMove } from './msgs';
import { PendingDecision } from './pending';
import { phase, setPhase } from './phase';
import { Heading, MoveCap, StaySentence, type DetentionPlace } from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';
import { setLandStatus } from './status';
import type { LandStatus } from './economy';
import { detain } from './afflict';
import { attach, banishable, detach, doomDays, heldGod, nearestGod, resistingGod } from './gods';
import { carriedBomb } from './occupancy';

// ===== 事件表 =====

/** 表上的一行 = 一个**具体事件**。 */
export type PassiveEvent =
  | 'JailTrip'
  | 'HospitalTrip'
  | 'AwayTrip'
  | 'AirlineTrip'
  | 'Abduction'
  | 'Sleepwalk'
  | 'Hibernation'
  | 'Lodging'
  | 'Hold'
  | 'Hazard'
  | 'Rent'
  | 'Bill'
  | 'Acquire'
  | 'Windfall'
  | 'GodDeal';

/** 整张表。逐行断言的用例读它，新增一行而没进这张数组那条用例第一个红。 */
export const PASSIVE_EVENTS: readonly PassiveEvent[] = [
  'JailTrip',
  'HospitalTrip',
  'AwayTrip',
  'AirlineTrip',
  'Abduction',
  'Sleepwalk',
  'Hibernation',
  'Lodging',
  'Hold',
  'Hazard',
  'Rent',
  'Bill',
  'Acquire',
  'Windfall',
  'GodDeal',
];

/** 人话：顶栏、模态与 dump 三处读同一句。 */
export const PASSIVE_ROW_LABEL: Record<PassiveEvent, string> = {
  JailTrip: '坐牢',
  HospitalTrip: '住院',
  AwayTrip: '出国旅游',
  AirlineTrip: '出国旅游',
  Abduction: '被外星人劫持',
  Sleepwalk: '梦游',
  Hibernation: '冬眠',
  Lodging: '住店',
  Hold: '被按住',
  Hazard: '意外损害',
  Rent: '过路费',
  Bill: '罚款',
  Acquire: '置产',
  Windfall: '进账',
  GodDeal: '神明的账',
};

export const PASSIVE_CARD_LABEL: Record<CardPassive, string> = {
  forgive: '免罪卡',
  free_pass: '免费卡',
  shift: '嫁祸卡',
};

/**
 * 这一行的「可免」由哪张卡答；`null` = 没有抵消卡吃它。
 * 穷尽表：新增一行必须当场表态。
 */
export function offsetCardOf(row: PassiveEvent): CardPassive | null {
  switch (row) {
    case 'JailTrip':
    case 'HospitalTrip':
    case 'AwayTrip':
    case 'Abduction':
    case 'Sleepwalk':
    case 'Hibernation':
      return 'forgive';
    case 'Rent':
    case 'Bill':
      return 'free_pass';
    case 'AirlineTrip':
    case 'Lodging':
    case 'Hold':
    case 'Hazard':
    case 'Acquire':
    case 'Windfall':
    case 'GodDeal':
      return null;
    default: {
      const never: never = row;
      throw new Error(`unknown passive row ${String(never)}`);
    }
  }
}

export function forgivable(row: PassiveEvent): boolean {
  return offsetCardOf(row) !== null;
}

/** 可转嫁那一列。**不可免者不可转**由表的读数保证（用例逐行验）。 */
export function shiftable(row: PassiveEvent): boolean {
  switch (row) {
    case 'JailTrip':
    case 'HospitalTrip':
    case 'AwayTrip':
    case 'Abduction':
    case 'Sleepwalk':
    case 'Hibernation':
    case 'Rent':
    case 'Bill':
      return true;
    case 'AirlineTrip':
    case 'Lodging':
    case 'Hold':
    case 'Hazard':
    case 'Acquire':
    case 'Windfall':
    case 'GodDeal':
      return false;
    default: {
      const never: never = row;
      throw new Error(`unknown passive row ${String(never)}`);
    }
  }
}

/** 一笔账是哪一行（「哪种钱归哪行」只有这一处映射）。 */
export function rowOfCharge(kind: ChargeKind): PassiveEvent {
  switch (kind.kind) {
    case 'Rent':
      return 'Rent';
    case 'Service':
    case 'Penalty':
    case 'Levy':
      return 'Bill';
    case 'BuyLand':
    case 'Upgrade':
    case 'Build':
      return 'Acquire';
    case 'Bonus':
      return 'Windfall';
    case 'God':
      return 'GodDeal';
    default: {
      const never: never = kind;
      throw new Error(`unknown charge ${String(never)}`);
    }
  }
}

/**
 * 把「被关起来」这一族按去处数成行 —— **只对得上来源的地方有效**。
 * 命运牌／卡面这一条路只有 trip 这一族；联合航空那一处必须自己点名 `AirlineTrip`。
 */
export function tripOf(place: DetentionPlace): PassiveEvent {
  switch (place) {
    case 'Jail':
      return 'JailTrip';
    case 'Hospital':
      return 'HospitalTrip';
    case 'Away':
      return 'AwayTrip';
    default: {
      const never: never = place;
      throw new Error(`unknown detention place ${String(never)}`);
    }
  }
}

// ===== 门 =====

export type Ask = 'Offset' | 'Shift';

/** 窗口上那一句问话。面板念这一句，所以它住在规则层。 */
export function askLabel(ask: Ask, card: CardPassive | null): string {
  if (ask === 'Shift') return '要嫁祸给谁？';
  switch (card) {
    case 'forgive':
      return '要用免罪卡吗？';
    case 'free_pass':
      return '要用免费卡吗？';
    default:
      return '要挡下这一件吗？';
  }
}

/** 门里的一步「接下来要办的事」。 */
export type Step =
  | { kind: 'Effect'; effect: CardEffect }
  | { kind: 'Bill'; charge: Charge }
  | { kind: 'Trip'; row: PassiveEvent; place: DetentionPlace; turns: number };

/** 门上正挂着的那一件：一件事或一笔账。 */
export type Affair =
  | { kind: 'Event'; row: PassiveEvent; victim: Entity; place: DetentionPlace; turns: number }
  | { kind: 'Bill'; charge: Charge };

export function affairRow(aff: Affair): PassiveEvent {
  return aff.kind === 'Event' ? aff.row : rowOfCharge(aff.charge.kind);
}

/** 此刻该挨它／付它的那位（嫁祸改的就是这一格）。 */
export function affairBearer(aff: Affair): Entity | undefined {
  return aff.kind === 'Event' ? aff.victim : (aff.charge.payer ?? undefined);
}

/** 办完之后凭据交给谁（五格＝五条来路，穷尽表）。 */
export type Tail =
  | { kind: 'Drawn'; card: CardBrief; player: Entity }
  | { kind: 'Played'; card: CardBrief; player: Entity }
  | { kind: 'Rent'; land: number; payee: Entity }
  | {
      kind: 'Service';
      label: string;
      payee: Entity | null;
      company: string | null;
      roll: number;
      stayDays: number;
    }
  | { kind: 'Quiet' };

/** 门挂着的一份办事调用。 */
export interface Job {
  /** 这一次调用原本挨它的那个人（嫁祸不改这一格）。 */
  victim: Entity;
  /** 还没执行的条目；第一条就是此刻被门截住的那一条（读数在 `front`）。 */
  todo: Step[];
  front: Affair | null;
  /** 这笔账真的结完之后那一笔（免掉的是 0 元账；付不起的人已经离场时为 `null`）。 */
  paid: Charge | null;
  source: string;
  aim: CardAim;
  tail: Tail;
  ask: Ask;
  /** 「已经转过一次」（链最长两跳）。 */
  shifted: boolean;
  /** 这件事最后落到谁头上了（嫁祸之后是接住的那位）。 */
  landedOn: Entity | null;
  /** 正挂着等人回答吗 —— 「问出去了、还没答」的唯一记录。 */
  parked: boolean;
}

export function newJob(
  victim: Entity,
  todo: Step[],
  source: string,
  aim: CardAim,
  tail: Tail,
): Job {
  return {
    victim,
    todo,
    front: null,
    paid: null,
    source,
    aim,
    tail,
    ask: 'Offset',
    shifted: false,
    landedOn: null,
    parked: false,
  };
}

function landedOf(job: Job): Entity {
  return job.landedOn ?? job.victim;
}

/** 这道门本身：队列 + 归还地址。 */
export class PassiveGate {
  queue: Job[] = [];
  /** 门押住回合时记下的归还地址；`null` = 门没押过（落格链里回合本来就被挂着）。 */
  resume: 'WaitRoll' | 'TurnEnd' | null = null;

  holdsTurn(): boolean {
    return this.queue.length > 0;
  }

  front(): Job | undefined {
    return this.queue[0];
  }

  /** 此刻该答的那一位、哪一问、哪一行；`undefined` = 没有人在答。 */
  asking(): [Entity, Ask, PassiveEvent] | undefined {
    const job = this.queue[0];
    if (!job || !job.parked || !job.front) return undefined;
    const bearer = affairBearer(job.front);
    if (bearer === undefined) return undefined;
    return [bearer, job.ask, affairRow(job.front)];
  }

  /** 此刻挂着那一件（面板要念实付额时读它）。 */
  affair(): Affair | undefined {
    return this.queue[0]?.front ?? undefined;
  }
}

/** 手里有没有这一张被动卡（返回那一张的 id；判据是「有没有」而不是「几张」）。 */
export function holdsPassive(w: World, player: Entity, card: CardPassive): string | undefined {
  const hand = w.get(player, Hand);
  if (!hand) return undefined;
  const set = w.res(ItemCards).set;
  return hand.cards.find((id) => set.find(id)?.passive === card);
}

/** 数一数手里这一张有几份（只给面板念那句话用）。 */
export function countPassive(w: World, player: Entity, card: CardPassive): number {
  const hand = w.get(player, Hand);
  if (!hand) return 0;
  const set = w.res(ItemCards).set;
  return hand.cards.filter((id) => set.find(id)?.passive === card).length;
}

/** 花掉一张被动卡：先摘卡再发凭据（摘不到就一声不响，判据与手牌分叉时那一笔不该落地）。 */
function spendPassive(w: World, player: Entity, id: string): CardBrief | undefined {
  const hand = w.get(player, Hand);
  if (!hand || !hand.spend(id)) return undefined;
  const def = w.res(ItemCards).set.find(id);
  return def ? briefOf(def) : undefined;
}

/** 可以点名给谁：在场、没破产、不是自己（与陷害卡那一条判据同源）。 */
export function shiftCandidates(w: World, from: Entity): Entity[] {
  return w
    .res(Ledger)
    .solvent()
    .map(([who]) => who)
    .filter((who) => who !== from);
}

/** 这笔账过完物价与修正之后的实付额（面板与门读同一个表达式）。 */
export function stagedAmount(w: World, charge: Charge): number {
  return stage(charge, w.res(GameSession).priceIndex, w.tryRes(Corrections)).amount;
}

/** 「大额」那把尺按今天的物价折过之后是多少（钉死 2000 会被通胀稀释成永久免费券）。 */
function bigMoneyLine(w: World): number {
  return scale(w.res(GameRules).bigMoneyFloor, w.res(GameSession).priceIndex);
}

/** 这一步是「一件要问人的东西」吗；`null` = 不归门管，由 `applyOne` 直接办。 */
function affairOf(w: World, step: Step, victim: Entity): Affair | null {
  switch (step.kind) {
    case 'Effect': {
      const e = step.effect;
      switch (e.action) {
        case 'deduct_cash':
          return { kind: 'Bill', charge: new Charge({ kind: 'Penalty' }, victim, null, e.amount) };
        case 'add_cash':
          return { kind: 'Bill', charge: new Charge({ kind: 'Bonus' }, null, victim, e.amount) };
        case 'detain':
          return { kind: 'Event', row: tripOf(e.place), victim, place: e.place, turns: e.turns };
        case 'reverse':
        case 'stay':
        case 'move_cap':
        case 'buy_land':
        case 'land_status':
        case 'auction':
        case 'summon_god':
        case 'banish_god':
          return null;
        default: {
          const never: never = e;
          throw new Error(`unknown card effect ${String(never)}`);
        }
      }
    }
    case 'Bill':
      return { kind: 'Bill', charge: step.charge };
    case 'Trip':
      return { kind: 'Event', row: step.row, victim, place: step.place, turns: step.turns };
    default: {
      const never: never = step;
      throw new Error(`unknown step ${String(never)}`);
    }
  }
}

/** 卡面的两种状态与规则层那张表的唯一翻译点。 */
const LAND_STATUS_OF: Record<'price_hike' | 'sealed', LandStatus> = {
  price_hike: 'PriceHike',
  sealed: 'Sealed',
};

/** 不用问人的那几步（地块、处境、置产）在这里直接落到世界上。 */
function applyOne(w: World, effect: CardEffect, job: Job): void {
  const ledger = w.res(Ledger);
  switch (effect.action) {
    case 'add_cash':
    case 'deduct_cash':
    case 'detain':
      // 这三条在 `affairOf` 里已经截成账/事，走不到这里
      return;
    // 掉头／停留／乌龟与拘留同属「落到头上的事」，所以同样先问神：
    // 大福神与天使在场时整件不生效，也不消耗任何东西
    case 'reverse': {
      if (resistingGod(w, job.victim) !== undefined) return;
      const heading = w.get(job.victim, Heading);
      if (heading) heading.value = heading.value === 'Forward' ? 'Backward' : 'Forward';
      return;
    }
    case 'stay': {
      if (resistingGod(w, job.victim) !== undefined) return;
      // 取较大而不是覆盖：给已经停留的人再落一个短的，覆盖等于替他减刑
      const days = doomDays(heldGod(w, job.victim), effect.turns);
      const held = w.get(job.victim, StaySentence);
      if (held) held.turnsLeft = Math.max(held.turnsLeft, days);
      else w.set(job.victim, new StaySentence(days));
      return;
    }
    case 'move_cap': {
      if (resistingGod(w, job.victim) !== undefined) return;
      const days = doomDays(heldGod(w, job.victim), effect.turns);
      const held = w.get(job.victim, MoveCap);
      if (held) held.turnsLeft = Math.max(held.turnsLeft, days);
      else w.set(job.victim, new MoveCap(days));
      return;
    }
    case 'buy_land': {
      if (job.aim?.kind !== 'Land') return;
      const price = ledger.buy(job.victim, job.aim.land);
      if (price === undefined) return;
      w.send(Msg.LandBought, { player: job.victim, land: job.aim.land, price });
      return;
    }
    case 'land_status': {
      if (job.aim?.kind !== 'Land') return;
      const lands = areaOfLands(w.res(ActiveBoard).def, job.aim.land, effect.area);
      for (const land of lands) setLandStatus(w, land, LAND_STATUS_OF[effect.status], effect.days);
      return;
    }
    case 'summon_god': {
      // 请哪位不由玩家挑：判据与灰按钮那句读同一句 `nearestGod`，所以这里再算一次不会分叉
      const found = nearestGod(w, job.victim);
      if (!found) return;
      // 走的是与「踩到」同一个出口：请来的人照做他上身那一刻的事（给钱／送卡）
      attach(w, job.victim, found.god, found.tile);
      // 他已经从路上「不在了」：留在原地会变成一个站着没人能再踩到的神，
      // 那一格的槽位也得腾出来（ADR-002 一格一件）
      w.cmd.despawn(found.entity);
      return;
    }
    case 'banish_god': {
      const held = heldGod(w, job.victim);
      if (held === undefined || !banishable(held)) return;
      // 炸弹的账先读：detach 之后这段迭代就不该再借着世界去认「他还带着什么」
      const bomb = carriedBomb(w, job.victim);
      detach(w, job.victim, 'Banished');
      // PLAN §三 神明行那句「送神符连带送走身上定时炸弹」：同一张符办两件事
      if (bomb !== undefined) w.cmd.despawn(bomb);
      return;
    }
    case 'auction':
      // `playDeny` 已经把「没接上」的卡挡在门外
      return;
    default: {
      const never: never = effect;
      throw new Error(`unknown card effect ${String(never)}`);
    }
  }
}

/** 门此刻该不该问、问哪一句。会把 `job.ask` 推到下一格；`false` = 可以落了。 */
function nextQuestion(w: World, job: Job): boolean {
  const aff = job.front;
  if (!aff) return false;
  const bearer = affairBearer(aff);
  if (bearer === undefined) return false;
  if (aff.kind === 'Bill') {
    // 已经被规则勾成 0 的账没有可免的东西，也不值得为它烧一张嫁祸
    const quoted = stagedAmount(w, aff.charge);
    if (quoted <= 0 || quoted <= bigMoneyLine(w)) return false;
  }
  for (;;) {
    if (job.ask === 'Offset') {
      const card = offsetCardOf(affairRow(aff));
      if (card !== null && holdsPassive(w, bearer, card) !== undefined) return true;
      job.ask = 'Shift';
    } else {
      return (
        shiftable(affairRow(aff)) &&
        !job.shifted &&
        holdsPassive(w, bearer, 'shift') !== undefined &&
        shiftCandidates(w, bearer).length > 0
      );
    }
  }
}

/** 把窗口挂到该答的那一位身上，并记下答完回哪一格。 */
function offer(w: World, job: Job): void {
  const aff = job.front;
  if (!aff) return;
  const bearer = affairBearer(aff);
  if (bearer === undefined) return;
  w.res(PendingDecision).offer(bearer, { kind: 'Passive' });
  const gate = w.res(PassiveGate);
  if (gate.resume === null) gate.resume = phase(w) === 'WaitRoll' ? 'WaitRoll' : 'TurnEnd';
  if (phase(w) !== 'WaitDecision') setPhase(w, 'WaitDecision');
}

/** 落地那一条：事与账在这一句里各有一条出口，「落」只有这一处。 */
function landNow(w: World, job: Job): void {
  const aff = job.front;
  if (!aff) return;
  job.front = null;
  job.ask = 'Offset';
  if (aff.kind === 'Event') {
    // 厄运天数过那位神那一格：拘留／停留／乌龟三处共用同一句乘法
    detain(w, aff.victim, aff.place, doomDays(heldGod(w, aff.victim), aff.turns));
    job.landedOn = aff.victim;
    return;
  }
  const done = w.res(Ledger).settle(aff.charge);
  if (!done) {
    // 付不起：破产已宣告，人都离场了，剩下的条目不必再办
    job.todo = [];
    return;
  }
  job.paid = done;
  job.landedOn = done.payer ?? done.payee ?? null;
}

type Out = 'Waiting' | 'Running' | 'Finished';

/** 办一步。 */
function one(w: World, job: Job): Out {
  if (job.front) {
    landNow(w, job);
    return 'Running';
  }
  const step = job.todo.shift();
  if (!step) return 'Finished';
  const aff = affairOf(w, step, job.victim);
  if (aff) {
    // **先问神再问卡**：被神豁免的厄运不消耗任何东西，也不看这一行可不可免。
    // 反过来写，大福神在场时每一件事都会白白花掉玩家一张免罪卡。
    if (aff.kind === 'Event' && resistingGod(w, aff.victim) !== undefined) return 'Running';
    job.front = aff;
    job.ask = 'Offset';
    return nextQuestion(w, job) ? 'Waiting' : 'Running';
  }
  if (step.kind !== 'Effect') throw new Error(`uncounted ${step.kind}`);
  applyOne(w, step.effect, job);
  return 'Running';
}

/** 一直办到「需要问人」或者队列空。 */
function pump(w: World): void {
  const gate = w.res(PassiveGate);
  while (gate.queue.length > 0) {
    const job = gate.queue.shift()!;
    const out = one(w, job);
    if (out === 'Waiting') {
      job.parked = true;
      offer(w, job);
      gate.queue.unshift(job);
      return;
    }
    if (out === 'Running') {
      gate.queue.unshift(job);
      continue;
    }
    finish(w, job);
    if (gate.asking() !== undefined) return;
  }
  handBack(w);
}

/** 信封跑完了：把凭据交给原路（五格穷尽）。 */
function finish(w: World, job: Job): void {
  const landed = landedOf(job);
  const paid = job.paid;
  switch (job.tail.kind) {
    case 'Drawn': {
      w.send(Msg.CardDrawn, { player: job.tail.player, card: job.tail.card });
      w.res(PendingDecision).offer(job.tail.player, { kind: 'Card', card: job.tail.card });
      return;
    }
    case 'Played':
      w.send(Msg.CardPlayed, { player: job.tail.player, victim: landed, card: job.tail.card });
      return;
    case 'Rent': {
      // 付不起 → 破产已宣告，既不发收据也不弹窗口（与 ③ 之前那句 `if let Ok(done)` 同口径）
      if (!paid) return;
      w.send(Msg.RentDue, {
        payer: paid.payer ?? job.victim,
        owner: job.tail.payee,
        land: job.tail.land,
        amount: paid.amount,
      });
      w.res(PendingDecision).offer(job.victim, {
        kind: 'RentNotice',
        land: job.tail.land,
        paid: paid.amount,
      });
      return;
    }
    case 'Service': {
      if (!paid) return;
      const payer = paid.payer ?? job.victim;
      // 公司那一笔过完管线才记账：免单（0 元）不记
      if (job.tail.company !== null) recordCompanyEntry(w, job.tail.company, paid.amount, '服务费');
      if (job.tail.stayDays > 0) {
        // B 型：钱结清之后才送人（付不起当场破产，人都没了就不必再走）
        submitJob(
          w,
          newJob(
            job.victim,
            [{ kind: 'Trip', row: 'AirlineTrip', place: 'Away', turns: job.tail.stayDays }],
            job.tail.label,
            null,
            { kind: 'Quiet' },
          ),
        );
      }
      w.send(Msg.ServiceCharged, {
        player: payer,
        payee: job.tail.payee,
        label: job.tail.label,
        amount: paid.amount,
        roll: job.tail.roll,
        stayDays: job.tail.stayDays,
      });
      return;
    }
    case 'Quiet':
      return;
    default: {
      const never: never = job.tail;
      throw new Error(`unknown tail ${String(never)}`);
    }
  }
}

/** 门空了以后收掉自己那格窗口，并把回合交还给挂住之前那一格（谁清窗口谁交回合）。 */
function handBack(w: World): void {
  const gate = w.res(PassiveGate);
  const returnTo = gate.resume;
  gate.resume = null;
  if (returnTo === null) return;
  const pending = w.res(PendingDecision);
  const active = pending.active();
  if (active && active[1].kind === 'Passive') pending.clear();
  if (pending.active() !== undefined || gate.holdsTurn()) return;
  setPhase(w, returnTo);
}

/** 处理一句回答。返回 `true` = 这一次调用可以往下跑了，`false` = 还要再问一句。 */
function answerMoves(w: World, job: Job, move: PassiveMove, asked: Entity): boolean {
  const aff = job.front;
  if (!aff) return true;
  const from = affairBearer(aff);
  if (from === undefined) return true;

  if (job.ask === 'Offset' && move.kind === 'Use') {
    const card = offsetCardOf(affairRow(aff));
    if (card === null) return true;
    const id = holdsPassive(w, from, card);
    if (id === undefined) {
      job.front = null;
      return true;
    }
    const brief = spendPassive(w, from, id);
    if (!brief) {
      job.front = null;
      return true;
    }
    const saved = aff.kind === 'Bill' ? stagedAmount(w, aff.charge) : 0;
    w.send(Msg.PassiveUsed, { player: from, card: brief, event: affairRow(aff), movedTo: null, saved });
    if (aff.kind === 'Event') {
      job.front = null;
    } else {
      // 账照样落地，只是落成一笔 0 元的账：收据要弹、上面写着 0
      job.front = {
        kind: 'Bill',
        charge: new Charge(aff.charge.kind, aff.charge.payer, aff.charge.payee, 0),
      };
    }
    return true;
  }

  if (job.ask === 'Shift' && move.kind === 'Shift') {
    const to = move.to;
    if (!shiftCandidates(w, from).includes(to)) return true;
    const id = holdsPassive(w, from, 'shift');
    if (id === undefined) {
      job.front = null;
      return true;
    }
    const brief = spendPassive(w, from, id);
    if (!brief) {
      job.front = null;
      return true;
    }
    const saved = aff.kind === 'Bill' ? stagedAmount(w, aff.charge) : 0;
    w.send(Msg.PassiveUsed, { player: from, card: brief, event: affairRow(aff), movedTo: to, saved });
    w.send(Msg.BlameShifted, { from, to, event: affairRow(aff) });
    // 改的是 front 里那一位，不是 job.victim：一张卡的两件事不该因为第一件被转走就整个换人
    job.front =
      aff.kind === 'Event'
        ? { ...aff, victim: to }
        : {
            kind: 'Bill',
            charge: new Charge(aff.charge.kind, to, aff.charge.payee, aff.charge.base),
          };
    job.shifted = true;
    // 新主语先问抵消那一问；他「往下转」的那一问被 `shifted` 挡掉 —— 链最长两跳
    job.ask = 'Offset';
    return !nextQuestion(w, job);
  }

  if (job.ask === 'Offset' && move.kind === 'Decline') {
    job.ask = 'Shift';
    return !nextQuestion(w, job);
  }

  if (job.ask === 'Shift' && move.kind === 'Decline') return true;

  // 认不出来的那几格：这一问继续挂着（不替他答）
  void asked;
  return false;
}

/** 把一份办事调用交给门。三类触发点的唯一入口。 */
export function submitJob(w: World, job: Job): void {
  w.res(PassiveGate).queue.push(job);
  pump(w);
}

/** 门的每帧驱动：读回答、推到下一问、答完了把剩下的条目交回原路。 */
export const passiveAnswerSystem: SysFn = (w, rt) => {
  const answers = rt.read(Msg.PassiveAnswered);
  const gate = w.res(PassiveGate);
  const asking = gate.asking();
  if (!asking) return;
  const [asked] = asking;
  let reply: PassiveMove | undefined;
  for (const a of answers) if (a.player === asked) reply = a.move;
  if (!reply) return;
  const job = gate.queue.shift();
  if (!job) return;
  job.parked = false;
  if (!answerMoves(w, job, reply, asked)) {
    job.parked = true;
    offer(w, job);
    gate.queue.unshift(job);
    return;
  }
  gate.queue.unshift(job);
  pump(w);
};
