/** 回合状态机（turn.rs 的切片）：轮转、掷骰、停留、收尾与拍子钟。 */
import { Time } from '../ecs/app';
import type { RunCond, SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { AtmAccess } from './bank';
import { bankCounterTick } from './economy';
import { agePossession, drainCards } from './gods';
import { updateHostility } from './hostility';
import { Inventory } from './items';
import { refreshStockQuotas } from './market';
import { offerOwnLand, PendingDecision } from './landing';
import { Msg } from './msgs';
import { roadblockTiles } from './occupancy';
import { isThief, villainRotation } from './villain';
import { TurnOrder } from './order';
import { setPhase, TurnPhase, phase } from './phase';
import {
  Ally,
  BankBalance,
  Bankrupt,
  Detention,
  endAlly,
  Hibernation,
  Mount,
  MoveCap,
  PlayerTag,
  Sleepwalk,
  StaySentence,
  TokenPosition,
  Walker,
} from './player';
import { GameRules } from './rules';
import { Rng } from '../rng';
import { GameSession } from './session';
import { Ledger } from './settle';
import { MarketClock } from './stock';
import { applyPlan, BeatClock, planWalk, rollStateOf, WalkClock } from './walk';

export { TurnPhase } from './phase';
export type { TurnPhaseName } from './phase';
export { TurnOrder } from './order';

export class Paused {
  constructor(public value: boolean = false) {}
}

export class PerformanceHold {
  constructor(public value: boolean = false) {}
}

/** 本回合掷出的骰面（落格收费要读它，`DiceRolled` 消息活不过整段行走）。 */
export class LastRoll {
  value: { player: Entity; steps: number } | null = null;
}

export const notPaused: RunCond = (w) => !(w.tryRes(Paused)?.value ?? false);
export const notHeld: RunCond = (w) => !(w.tryRes(PerformanceHold)?.value ?? false);
export const inBeat: RunCond = (w) => phase(w) === 'Rolling' || phase(w) === 'Placing';

function isActiveMover(w: Parameters<RunCond>[0], e: Entity): boolean {
  return w.has(e, Walker) && !w.has(e, Bankrupt);
}

/** 这一掷用几颗骰子：`0` = 按载具满载；选了就夹在 `1..=上限`。 */
export function diceCount(requested: number, mount: Mount): number {
  if (requested === 0) return mount.dice();
  return Math.min(Math.max(requested, 1), mount.dice());
}

/** 回合开始：跳过被拘留的人、到期放人，否则进 `WaitRoll`。 */
export const beginTurnSystem: SysFn = (w) => {
  const order = w.res(TurnOrder);
  const player = order.currentActive((e) => isActiveMover(w, e));
  if (player === undefined) {
    w.send(Msg.GameOver, { winner: null });
    setPhase(w, 'Over');
    return;
  }
  // 每个玩家回合开始按流通池重算每支股本回合可买量（原版 03 §4.7）
  refreshStockQuotas(w);
  // ATM 活到**持有人自己的**下一回合开始；别人回合开始不清。
  const atm = w.tryRes(AtmAccess);
  if (atm && atm.player === player) atm.player = null;
  // 银行计数与贷款到期（原版 02 §8.2 / §8.4）：都在**该玩家自己的回合开始**办。
  // 拒绝往来 / 暂停放款：先按末日标记走一格（当回合仍有效），再检查到期强制扣款
  // （拒绝往来也照常强制扣）。
  const bank = w.get(player, BankBalance);
  if (bank) {
    bank.bankRejectDays = bankCounterTick(bank.bankRejectDays);
    bank.bankHaltDays = bankCounterTick(bank.bankHaltDays);
    if (bank.loan > 0 && bank.loanDueDay > 0 && bank.loanDueDay <= w.res(MarketClock).tick) {
      const ledger = w.res(Ledger);
      ledger.forceLoanDue(player);
      // 到期扣款把现金也扣穿 → 当场破产；这个座位不再行动，直接交给下一位
      if (ledger.isBankrupt(player)) {
        w.send(Msg.TurnStarted, { player });
        setPhase(w, 'TurnEnd');
        return;
      }
    }
  }
  // 身上那位神老一天 —— 排在拘留分支之前，被关着的人神也照老。
  // 期满离场由 `GodLeft` 说，对位由 `detach` 当场轮换放回路上（06 §5.2）。
  // 衰神每回合丢卡读的是**老完之后还在不在**：期满那一回合不再丢。
  const kept = agePossession(w, player);
  if (kept !== undefined) drainCards(w, player, kept);
  // 同盟计数：每个自己的回合开始走一格；走到末日后的下一回合解除双方同盟
  // 同盟每日：双方各 −20×PI（04 §3.29 / 07 §3.3(10)）—— 就在同盟计数递减的那一处
  const ally = w.get(player, Ally);
  if (ally) {
    if (ally.value === -1) endAlly(w, player);
    else {
      if (ally.value > 0) {
        const relief = -20 * w.res(GameSession).priceIndex;
        updateHostility(w, player, ally.ally, relief);
        updateHostility(w, ally.ally, player, relief);
      }
      ally.value = bankCounterTick(ally.value);
    }
  }
  const pos = w.get(player, TokenPosition);
  const held = w.get(player, Detention);
  if (held) {
    if (held.term.kind === 'UntilBailed') {
      w.send(Msg.TurnStarted, { player });
      w.send(Msg.DetentionSkipped, { player, place: held.place, left: null });
      setPhase(w, 'TurnEnd');
      return;
    }
    // 原版计数器（01 §3.2）：设 N 天 = 影响 N 个自己的回合，第 N+1 个回合开始时解除。
    // 回合开始时先减 1；减到 0 的这一回合仍然跳过（原版的 0x80「已到期、等下回合处理」），
    // 下一回合开始时 n === 0 才放人、照常行动。
    if (held.term.n > 0) {
      const left = held.term.n - 1;
      w.set(player, new Detention(held.place, { kind: 'Turns', n: left }));
      w.send(Msg.TurnStarted, { player });
      w.send(Msg.DetentionSkipped, { player, place: held.place, left });
      setPhase(w, 'TurnEnd');
      return;
    }
    w.remove(player, Detention);
    if (pos) w.send(Msg.DetentionLifted, { player, place: held.place, junction: pos.tile });
  }
  // 冬眠：本回合直接跳过（计数走格；末日那一回合仍算冬眠）
  const hibernation = w.get(player, Hibernation);
  if (hibernation) {
    if (hibernation.value === -1) {
      w.remove(player, Hibernation);
    } else {
      hibernation.value = bankCounterTick(hibernation.value);
      if (hibernation.active()) {
        w.send(Msg.TurnStarted, { player });
        setPhase(w, 'TurnEnd');
        return;
      }
    }
  }
  // 梦游：自动掷一颗骰子移动（不能主动掷骰、不能出牌；不能买地加盖在 landing 里挡）
  const sleepwalk = w.get(player, Sleepwalk);
  if (sleepwalk) {
    if (sleepwalk.value === -1) {
      w.remove(player, Sleepwalk);
    } else {
      sleepwalk.value = bankCounterTick(sleepwalk.value);
      if (sleepwalk.active()) {
        const st = rollStateOf(w, player);
        if (st) {
          w.send(Msg.TurnStarted, { player });
          const faces = [w.res(Rng).rollDie(), 0, 0];
          const rolled = faces[0]!;
          const cap = w.get(player, MoveCap);
          const plan = planWalk(
            w.res(ActiveBoard).def,
            st.pos.tile,
            st.heading.value,
            rolled,
            cap?.turnsLeft,
            isThief(w, player) ? undefined : roadblockTiles(w),
          );
          w.res(LastRoll).value = { player, steps: plan.rolled };
          applyPlan(
            w,
            { pos: st.pos, queue: st.queue, from: st.pos.tile },
            plan,
            { player, dice: 1, faces, tumble: false },
          );
          if (cap) {
            const left = plan.capLeft ?? 0;
            if (left === 0) w.remove(player, MoveCap);
            else cap.turnsLeft = left;
            w.send(Msg.MoveCapped, { player, rolled: plan.rolled, moved: plan.moved, turnsLeft: left });
          }
          return;
        }
      }
    }
  }
  w.send(Msg.TurnStarted, { player });
  setPhase(w, 'WaitRoll');
};

/** 把这一回合用在「原地停留」上（点了才生效，可顺带在自家地上加盖）。 */
export const takeStaySystem: SysFn = (w, rt) => {
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  let asked = false;
  for (const r of rt.read(Msg.RequestStay)) asked ||= r.player === current;
  if (!asked) return;
  const sentence = w.get(current, StaySentence);
  if (!sentence) return;
  if (sentence.turnsLeft > 1) {
    sentence.turnsLeft -= 1;
    w.send(Msg.StaySkipped, { player: current, turnsLeft: sentence.turnsLeft });
  } else {
    w.remove(current, StaySentence);
    w.send(Msg.StayLifted, { player: current });
  }
  const ledger = w.res(Ledger);
  // 停留也是一次「停留」：原地这两天的那一趟重新给一次付费加盖的名额（原版 02 §3.2）
  ledger.beginStay();
  const offered = offerHere(w, ledger, current);
  setPhase(w, offered ? 'WaitDecision' : 'TurnEnd');
};

function offerHere(w: World, ledger: Ledger, player: Entity): boolean {
  const pending = w.res(PendingDecision);
  if (pending.active() !== undefined) return false;
  const pos = w.get(player, TokenPosition);
  if (!pos) return false;
  const land = w.res(ActiveBoard).def.landForTile(pos.tile);
  if (!land) return false;
  const view = ledger.view(land.id);
  const me = ledger.idOf(player);
  if (!view || me === undefined || view.owner !== me) return false;
  return offerOwnLand(w, ledger, player, land.id, view, false);
}

/** 掷骰并定下本次移动（逻辑位置此刻即指向终点）。 */
export const rollDiceSystem: SysFn = (w, rt) => {
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  let asked = false;
  let wanted = 0;
  for (const r of rt.read(Msg.RequestRoll)) {
    if (r.player === current) {
      asked = true;
      wanted = r.dice;
    }
  }
  if (!asked) return;
  const st = rollStateOf(w, current);
  if (!st) return;
  if (w.has(current, StaySentence)) return;

  const from = st.pos.tile;
  const mount = w.get(current, Mount) ?? new Mount();
  const dice = diceCount(wanted, mount);
  const faces: number[] = [0, 0, 0];
  const rng = w.res(Rng);
  for (let i = 0; i < dice; i++) faces[i] = rng.rollDie();
  const rolled = faces.slice(0, dice).reduce((a, b) => a + b, 0);

  const cap = w.get(current, MoveCap);
  const plan = planWalk(
    w.res(ActiveBoard).def,
    from,
    st.heading.value,
    rolled,
    cap?.turnsLeft,
    // 小偷是唯一不把路障当墙的人：路径照常穿过，走步循环里再把它搬走
    isThief(w, current) ? undefined : roadblockTiles(w),
  );
  w.res(LastRoll).value = { player: current, steps: plan.rolled };
  applyPlan(
    w,
    { pos: st.pos, queue: st.queue, from },
    plan,
    { player: current, dice, faces, tumble: true },
  );
  if (cap) {
    const left = plan.capLeft ?? 0;
    if (left === 0) w.remove(current, MoveCap);
    else cap.turnsLeft = left;
    w.send(Msg.MoveCapped, { player: current, rolled: plan.rolled, moved: plan.moved, turnsLeft: left });
  }
};

/**
 * 用一颗遥控骰子定步数（1..=6）。与掷骰共享 `planWalk`/`applyPlan` ——
 * 乌龟夹步与路障截断不会因为换了入口就漏掉。道具在受理时扣掉。
 */
export const remoteDiceSystem: SysFn = (w, rt) => {
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  let chosen: number | undefined;
  for (const r of rt.read(Msg.RequestRemoteDice)) {
    if (r.player === current) chosen = r.steps;
  }
  if (chosen === undefined) return;
  if (!(chosen >= 1 && chosen <= 6)) return;
  const st = rollStateOf(w, current);
  if (!st) return;
  if (w.has(current, StaySentence)) return;
  const inventory = w.get(current, Inventory);
  if (!inventory || !inventory.spend('RemoteDice', 1)) return;

  const from = st.pos.tile;
  const cap = w.get(current, MoveCap);
  const plan = planWalk(
    w.res(ActiveBoard).def,
    from,
    st.heading.value,
    chosen,
    cap?.turnsLeft,
    // 小偷是唯一不把路障当墙的人：路径照常穿过，走步循环里再把它搬走
    isThief(w, current) ? undefined : roadblockTiles(w),
  );
  w.send(Msg.RemoteDiceUsed, { player: current, steps: chosen });
  w.res(LastRoll).value = { player: current, steps: plan.rolled };
  applyPlan(
    w,
    { pos: st.pos, queue: st.queue, from },
    plan,
    { player: current, dice: 1, faces: [chosen, 0, 0], tumble: false },
  );
  if (cap) {
    const left = plan.capLeft ?? 0;
    if (left === 0) w.remove(current, MoveCap);
    else cap.turnsLeft = left;
    w.send(Msg.MoveCapped, { player: current, rolled: plan.rolled, moved: plan.moved, turnsLeft: left });
  }
};

/** 回合收尾：先问「还剩几个玩家」（终局），再问「下一个是谁」（轮转）。
 *  游标绕回（下一位不比这一位靠后）= 这一轮走完了：去 `DayEnd` 过一晚，再回 `TurnStart`。 */
export const endTurnSystem: SysFn = (w) => {
  const order = w.res(TurnOrder);
  const player = order.current();
  if (player === undefined) return;
  w.send(Msg.TurnEnded, { player });
  w.res(GameSession).turnCount += 1;

  let living = 0;
  let winner: Entity | null = null;
  for (const [e] of w.q1(Walker)) {
    if (!w.has(e, PlayerTag) || w.has(e, Bankrupt)) continue;
    living += 1;
    winner ??= e;
  }
  if (living <= 1) {
    w.send(Msg.GameOver, { winner });
    setPhase(w, 'Over');
    return;
  }
  const before = order.cursor;
  order.advanceToActive((e) => isActiveMover(w, e));
  // 新游标不大于旧游标 = 往前找时绕回了表头，一轮到此为止（一天 = 一轮，01 §3.1）
  const wrapped = order.cursor <= before;
  // 游标已经离开刚收尾的这一位：现在摘笼中恶人/遣返失主恶人才不会与 advance 叠加
  villainRotation(w);
  setPhase(w, wrapped ? 'DayEnd' : 'TurnStart');
};

/** 一晚结算（`DayEnd` 链）走完：新的一天从玩家 0 的回合开始。 */
export const finishDayEndSystem: SysFn = (w) => {
  setPhase(w, 'TurnStart');
};

/** 每天（每轮结束）重算物价指数（原版 02 §1）：候选值 = trunc(trunc(Σ存活总资产 / 存活人数) / 每人开局资金)，
 *  **只升不降**（初值 1）。资产口径见 02 §7.1：地产按原价不乘 PI，特别融资不扣。 */
export const updatePriceIndexSystem: SysFn = (w) => {
  const ledger = w.res(Ledger);
  const session = w.res(GameSession);
  const candidate = ledger.priceIndexCandidate();
  if (candidate > session.priceIndex) session.priceIndex = candidate;
};

export const advanceBeatClockSystem: SysFn = (w) => {
  w.res(BeatClock).elapsed += w.res(Time).delta;
};

/** 拍子的自然出口：钟走完规则给的时长，就去开拍时写下的那个出口。 */
export const finishBeatSystem: SysFn = (w) => {
  const now = phase(w);
  const rules = w.res(GameRules);
  const dur = now === 'Rolling' ? rules.diceBeat : now === 'Placing' ? rules.placeBeat : null;
  if (dur === null) return;
  const clock = w.res(BeatClock);
  if (clock.elapsed >= dur) setPhase(w, clock.exit);
};

/** 玩家单击跳过这一拍：只认当前回合玩家。 */
export const skipBeatSystem: SysFn = (w, rt) => {
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  let asked = false;
  for (const r of rt.read(Msg.RequestSkip)) asked ||= r.player === current;
  if (asked) setPhase(w, w.res(BeatClock).exit);
};

export const gameOverSystem: SysFn = (w) => {
  const session = w.res(GameSession);
  console.info(`对局结束：${session.turnCount} 回合（种子 ${session.seed.toString()}）`);
};
