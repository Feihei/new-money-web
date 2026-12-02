/** 保释（bail.rs 的切片）：走到拘留场所的接入点，花点券把**别人**放出来。 */
import type { SysFn } from '../ecs/app';
import type { Entity } from '../ecs/world';
import { Landing, PendingDecision, heldAt } from './landing';
import { Msg } from './msgs';
import { phase } from './phase';
import { Detention, Hired, TokenPosition, Villain, Walker, type DetentionPlace } from './player';
import { TurnOrder } from './order';
import { GameRules } from './rules';
import { Ledger } from './settle';

/** 办不成的原因。灰按钮文案与规则层拒绝共用这一张表（同 `ShopDeny` 那类）。 */
export type BailDeny = 'NoWindow' | 'NotHeldHere' | 'NoPoints';

export function bailDenyLabel(deny: BailDeny): string {
  switch (deny) {
    case 'NoWindow':
      return '要走到拘留所门口';
    case 'NotHeldHere':
      return '这个人不关在这里';
    case 'NoPoints':
      return '点券不够';
    default: {
      const never: never = deny;
      throw new Error(`unknown bail deny ${String(never)}`);
    }
  }
}

/**
 * 这一笔办不办得成。顺序是「窗口 → 对象 → 钱」：窗口不对时不必读到别人被关在哪儿。
 * 返回 `undefined` = 能办。
 */
export function bailAllowed(
  atWindow: boolean,
  window: DetentionPlace,
  targetPlace: DetentionPlace | undefined,
  points: number,
  cost: number,
): BailDeny | undefined {
  if (!atWindow) return 'NoWindow';
  if (targetPlace !== window) return 'NotHeldHere';
  if (points < cost) return 'NoPoints';
  return undefined;
}

/** 主环上有 `type: jail|hospital` 的格时：落格分派的那一支，没人可保就什么都不做。 */
export const settleBailLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Bail') return;
  const place: DetentionPlace = landing.kind === 'hospital' ? 'Hospital' : 'Jail';
  if (heldAt(w, place).length === 0) return;
  w.res(PendingDecision).offer(landing.player, { kind: 'Bail', place });
};

/** 逐笔办保释。窗口留着：同一处关着好几个人时可以一个个放，直到玩家按「离开」。 */
export const bailOpSystem: SysFn = (w, rt) => {
  const ph = phase(w);
  if (ph === 'Boot' || ph === 'Over') return;
  const pending = w.res(PendingDecision);
  const active = pending.active();
  if (!active) return;
  const [asker, about] = active;
  if (about.kind !== 'Bail') return;
  const ledger = w.res(Ledger);
  const rules = w.res(GameRules);
  // `w.remove` 当场生效，但同一帧的第二条请求仍要先看这份名单 —— 与 P3d③ 同一条坑
  const freed = new Set<Entity>();
  for (const r of rt.read(Msg.BailRequested)) {
    if (r.player !== asker || freed.has(r.target)) continue;
    if (!w.has(r.target, Walker)) continue;
    const held = w.get(r.target, Detention);
    // 同一张窗口两个价目：恶人 300、玩家 30（价钱只在这一处答）
    const villain = w.get(r.target, Villain);
    const cost = villain ? rules.villainBailPoints : rules.bailPoints;
    const deny = bailAllowed(true, about.place, held?.place, ledger.points(asker), cost);
    if (deny !== undefined) continue;
    if (!ledger.spendPoints(asker, cost)) continue;
    w.remove(r.target, Detention);
    freed.add(r.target);
    const junction = w.get(r.target, TokenPosition)?.tile ?? 0;
    if (villain) {
      // 出笼那三件事必须成对：替谁办事、什么时候动、出场行为分派
      w.set(r.target, new Hired(asker));
      w.res(TurnOrder).insertAfter(asker, r.target);
      w.send(Msg.VillainHired, { villain: r.target, employer: asker, kind: villain.kind });
    }
    w.send(Msg.PlayerBailed, {
      player: r.target,
      by: asker,
      place: about.place,
      points: cost,
      junction,
    });
  }
};
