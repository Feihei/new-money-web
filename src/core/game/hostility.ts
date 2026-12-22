/**
 * 敌意值（AI 仇恨值）：原版 02 §12.4 / 04 §0.3 / 07 §3.3(10)。
 *
 * 每个玩家对另外每个玩家有一个敌意值，**它不是金钱**：它只回答一个问题 ——
 * 「电脑最想坑谁」。原版有三处规矩，本作照抄：
 *
 * 1. `victim == actor` 时什么都不做（自己坑自己不计敌意）；
 * 2. `hostility[victim][actor] += n`，结果小于 0 截为 0；`n < 0` 且原值为 0 时**不变**
 *    （减不动一个本来就是零的敌意）；
 * 3. `n > 0` 且 **victim 的同盟对象正是 actor** → **立即解盟**：
 *    对盟友动任何产生正敌意的手，都等于撕毁盟约。
 *
 * 数值表（原版口径，逐条见 07 §3.3(10) 与 04 §3）：
 * - 付过路费：`+trunc(费用 / 100)`（同盟分账时地主与伙伴各记自己那一份）；
 * - 住对方的旅馆：`+20 × 天数 × 物价指数`；
 * - 攻击卡：按各卡规定（见 `passive.ts` 里每张卡的记账点）；
 * - 魔法屋的坐牢／住院：`+90 × 物价指数`；
 * - 同盟双方每天各 `−20 × 物价指数`（在同盟计数递减的那一处）。
 *
 * 读档要带它（`snapshot.ts`），所以它住在**玩家身上**而不是世界里的一张表。
 */
import type { Entity, World } from '../ecs/world';
import { Ally, endAlly, PlayerTag } from './player';

/** 座位号（敌意表的下标）：没有 `PlayerTag` 的不是玩家（恶人、地图物件）。 */
function seatOf(w: World, who: Entity): number | undefined {
  return w.get(who, PlayerTag)?.id;
}

/** 敌意值表：下标是**座位号**，长度随玩家数（玩家 4 位 + 恶人若干）。 */
export class Hostility {
  constructor(public values: number[] = []) {}

  toward(seat: number): number {
    return this.values[seat] ?? 0;
  }

  set(seat: number, value: number): void {
    this.values[seat] = value;
  }
}

/** 他对某人的敌意值（没有记录就是 0）。 */
export function hostilityOf(w: World, who: Entity, toward: Entity): number {
  const seat = seatOf(w, toward);
  if (seat === undefined) return 0;
  return w.get(who, Hostility)?.toward(seat) ?? 0;
}

/**
 * 记一笔敌意（原版 `_rich4_update_hostility`）。
 *
 * `delta > 0` 且这一位正与对方结盟 → **当场解盟**（原版：盟友之间任何产生正敌意的手都撕盟）。
 * `delta < 0` 且原值是 0 → 不动（减不动一个零）。
 */
export function updateHostility(w: World, victim: Entity, actor: Entity, delta: number): void {
  if (victim === actor) return;
  const seat = seatOf(w, actor);
  if (seat === undefined) return;
  const held = w.get(victim, Hostility);
  if (!held) return;
  const before = held.toward(seat);
  if (delta < 0 && before === 0) return;
  held.set(seat, Math.max(0, before + Math.trunc(delta)));
  if (delta > 0) {
    const ally = w.get(victim, Ally);
    if (ally && ally.ally === actor) endAlly(w, victim);
  }
}

// ===== 两档公式 =====

/**
 * 购地卡 / 拍卖卡 / 土地公那一档：`地价 × PI × (等级 + 2) / 5`。
 *
 * 原版把这三个数当 **double** 压栈传给按 int 读的敌意函数（04 §0.3 的 ABI 怪癖），
 * 读到的是尾数碎片而不是这个值；D3 #2 已定**按修正后的行为实现**，所以这里老实取整。
 */
export function landHostility(price: number, pi: number, level: number): number {
  return Math.trunc((price * pi * (level + 2)) / 5);
}

/** 恶魔卡 / 怪兽卡那一档：`等级 × 30 × PI`（04 §3.10 / §3.11）。 */
export function buildingHostility(level: number, pi: number): number {
  return Math.trunc(level * 30 * pi);
}

/**
 * 敌意值最大的那一位（原版 `_rich4_find_most_hostile_player`）：
 * 只看**大于 0** 的；并列取座位号小的；一个都没有就是 `undefined`。
 *
 * 这是电脑选攻击目标的那把尺（04 §2.6：嫁祸卡、攻击类道具）。
 */
export function mostHostile(w: World, who: Entity): Entity | undefined {
  const held = w.get(who, Hostility);
  if (!held) return undefined;
  let best: [number, Entity] | null = null;
  for (const [player, tag] of w.q1(PlayerTag)) {
    if (player === who) continue;
    const value = held.toward(tag.id);
    if (value <= 0) continue;
    if (best === null || value > best[0]) best = [value, player];
  }
  return best === null ? undefined : best[1];
}
