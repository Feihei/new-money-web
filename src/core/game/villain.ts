/**
 * 四大恶人（P12）：环上的第二种行动者。
 *
 * 一句话的形状：恶人不是「会走路的道具」，也不是「没有钱包的玩家」，而是**与玩家
 * 共用同一台回合机的另一种东西** —— 他挂 `Walker`/`TokenPosition`/`Heading`/`Mount`/
 * `WalkQueue`/`StaySentence`/`Detention`，所以他走、他停、他受伤；他不挂 `PlayerTag`/
 * `Wallet`/`Points`/`Hand`/`Inventory`/`BankBalance`，所以他没钱可付、没租可收、
 * 不进物价指数的分子、不算进「还剩几个人」。
 *
 * 三条地基：
 * - **保释只有一份实现，两个价目**：窗口不认识「恶人」这个词，价钱由 `bailCost` 一处答。
 * - **在笼里与不在轮转里是同一件事的两面**：笼中的恶人不进 `TurnOrder`，由
 *   `villainRotation` 在回合收尾、游标推进之后摘除。
 * - **恶人的回合走与玩家同一条意图**：被停留按住发 `RequestStay`，否则发 `RequestRoll`。
 *
 * 四个行为：强盗（出场扫存款 + 擦肩抢卡）、小偷（出场偷点券 + 穿路障/拆雷/搬箱）、
 * 流氓（路过勒索地价）、间谍（纯被动，租金改付雇主）。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { briefOf, ItemCards } from './cards';
import type { BoardDef } from './board';
import { gainCard, Hand } from './hand';
import { ActiveBoard } from './active';
import { Msg } from './msgs';
import { TurnOrder } from './order';
import { PendingDecision } from './pending';
import {
  Bankrupt,
  Detention,
  Heading,
  Hired,
  Mount,
  PlayerName,
  PlayerColor,
  PlayerTag,
  StaySentence,
  TokenPosition,
  VILLAIN_COLOR,
  VILLAIN_KINDS,
  VILLAIN_LABEL,
  Villain,
  Walker,
  WalkQueue,
  type DetentionPlace,
  type VillainKind,
} from './player';
import { Inventory, receiveTool } from './items';
import { GameRules } from './rules';
import { Ledger } from './settle';
import { detain } from './afflict';
import { Rng } from '../rng';

/** 这一处有没有门（主环上那一格，或某块地产上挂的分支）；没有门 = 关进去永远保不出来。 */
export function hasDoor(def: BoardDef, place: DetentionPlace): boolean {
  return def.tiles.some((t) => {
    const sameKind =
      (place === 'Jail' && t.kind === 'jail') || (place === 'Hospital' && t.kind === 'hospital');
    const branch = place === 'Jail' ? 'jail' : place === 'Hospital' ? 'hospital' : undefined;
    return sameKind || (branch !== undefined && t.branch?.kind === branch);
  });
}

/** 开局把四位恶人铺进监狱（**不进回合序**）。逻辑位置放在接入点。 */
export function spawnCagedVillains(w: World, def: BoardDef): Entity[] {
  const junction = def.branchJunction('jail')?.id ?? 0;
  return VILLAIN_KINDS.map((kind) =>
    w.spawn(
      new Walker(),
      new Villain(kind),
      new PlayerName(VILLAIN_LABEL[kind]),
      new PlayerColor(VILLAIN_COLOR[kind]),
      new TokenPosition(junction),
      new WalkQueue(),
      new Heading('Forward'),
      new Mount('Foot'),
      new Detention('Jail', { kind: 'UntilBailed' }),
    ),
  );
}

/** 这个人是不是小偷（走步循环只认这一个词，不认识他的雇主与道具栏）。 */
export function isThief(w: World, e: Entity): boolean {
  return w.get(e, Villain)?.kind === 'Thief';
}

/** 恶人的回合：与玩家、AI 共用同一套意图；不碰 `NextState`。 */
export const villainTurnSystem: SysFn = (w) => {
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  const villain = w.get(current, Villain);
  if (!villain) return;
  // 窗口开着时不许他插嘴（拍卖那一种会换人问）
  if (w.res(PendingDecision).active() !== undefined) return;
  if (w.has(current, StaySentence)) {
    w.send(Msg.RequestStay, { player: current });
    return;
  }
  // `dice: 0` = 按载具满载；恶人恒步行，永远一颗
  w.send(Msg.RequestRoll, { player: current, dice: 0 });
};

/**
 * 「在笼里」与「不在轮转里」的同步：只处理两件自洽的事。
 * 调用点必须排在 `endTurnSystem` **把游标推到下一位之后** —— 否则摘掉游标那位
 * 与随后的 advance 叠加，会凭空跳过一个回合。
 */
export function villainRotation(w: World): void {
  const order = w.res(TurnOrder);
  for (const [e, hire] of w.q2(Hired, Villain)) {
    if (w.has(e, Detention)) {
      order.remove(e);
      continue;
    }
    // 雇主破产/不在了：遣回笼子。`get` 失败（实体已不在）与 `Some(Bankrupt)` 同一句话
    const employerGone = !w.has(hire.employer, PlayerTag) || w.has(hire.employer, Bankrupt);
    if (!employerGone) continue;
    w.remove(e, Hired);
    detain(w, e, 'Jail', 0);
    order.remove(e);
  }
}

// ===== 出场行为 =====

/** 保释成交那一帧的出场行为：强盗扫存款、小偷偷点券；另两种出场不发一笔。 */
export const onHiredSystem: SysFn = (w, rt) => {
  const ledger = w.res(Ledger);
  const rules = w.res(GameRules);
  for (const done of rt.read(Msg.VillainHired)) {
    switch (done.kind) {
      case 'Robber': {
        const doneRob = ledger.sweepDeposits(rules.robberDepositPercent);
        w.send(Msg.DepositsRobbed, {
          villain: done.villain,
          employer: done.employer,
          total: doneRob.total,
          victims: doneRob.victims,
        });
        break;
      }
      case 'Thief': {
        const doneSteal = ledger.stealPoints(done.employer, rules.thiefPointsPercent);
        w.send(Msg.PointsStolen, {
          villain: done.villain,
          employer: done.employer,
          total: doneSteal.total,
          victims: doneSteal.victims,
        });
        break;
      }
      case 'Hoodlum':
      case 'Spy':
        break;
      default: {
        const never: never = done.kind;
        throw new Error(`unknown villain ${String(never)}`);
      }
    }
  }
};

/** 强盗擦肩抢卡：每一步踩到玩家所在格，就各抢一张，转给雇主（雇主自己不被抢）。 */
export const robberSnatchSystem: SysFn = (w, rt) => {
  const rng = w.res(Rng);
  const ledger = w.res(Ledger);
  const set = w.res(ItemCards).set;
  for (const step of rt.read(Msg.TileStepped)) {
    const villain = w.get(step.player, Villain);
    if (villain?.kind !== 'Robber') continue;
    const hire = w.get(step.player, Hired);
    if (!hire) continue;
    const victims = w
      .q2(PlayerTag, TokenPosition)
      .filter(
        ([e, , pos]) =>
          e !== hire.employer &&
          !w.has(e, Bankrupt) &&
          !ledger.detained(e) &&
          pos.tile === step.tile,
      )
      .map(([e]) => e)
      .sort((a, b) => a - b);
    for (const victim of victims) {
      const hand = w.get(victim, Hand);
      if (!hand || hand.cards.length === 0) continue;
      const pick = rng.pickVillain(0, hand.cards.length - 1);
      const card = hand.cards[pick]!;
      hand.cards.splice(pick, 1);
      gainCard(w, hire.employer, card);
      const def = set.find(card);
      if (def) {
        w.send(Msg.CardSnatched, {
          robber: step.player,
          victim,
          employer: hire.employer,
          card: briefOf(def),
        });
      }
    }
  }
};

/** 流氓勒索：每一步路过别人的地，向地主勒索地价等额；钱归流氓自己（世界外消失）。 */
export const hoodlumTollSystem: SysFn = (w, rt) => {
  const ledger = w.res(Ledger);
  const def = w.res(ActiveBoard).def;
  for (const step of rt.read(Msg.TileStepped)) {
    const villain = w.get(step.player, Villain);
    if (villain?.kind !== 'Hoodlum') continue;
    const land = def.landForTile(step.tile);
    if (!land) continue;
    const owner = ledger.ownerOf(land.id);
    if (owner === undefined) continue;
    const hire = w.get(step.player, Hired);
    if (hire && hire.employer === owner) continue;
    const view = ledger.view(land.id);
    if (!view || view.status === 'Sealed') continue;
    const amount = ledger.landMarketPrice(land.id) ?? 0;
    if (amount <= 0) continue;
    // 付不起当场破产 —— 与租金同一条出口；勒索者不进笼
    if (!ledger.tryDebit(owner, amount)) ledger.bankrupt(owner, amount);
    w.send(Msg.TollExtorted, { hoodlum: step.player, land: land.id, owner, amount });
  }
};

/** 小偷的赃物送到雇主道具栏；查不到雇主时东西就地消失（赃物不能凭空还给街上）。 */
export const thiefDeliverSystem: SysFn = (w, rt) => {
  for (const done of rt.read(Msg.ItemThieved)) {
    const hire = w.get(done.thief, Hired);
    if (!hire) {
      console.warn('小偷偷到东西却查不到雇主，赃物就地消失');
      continue;
    }
    const inventory = w.get(hire.employer, Inventory);
    if (!inventory) continue;
    // 05 §2.2：雇主走 receive_tool（已持有 9 个或池空则领不到）
    receiveTool(w, hire.employer, done.item);
  }
};

// ===== 间谍（纯被动）=====

/**
 * 这笔租金该不该改付给别人：场上有**受雇且在环上**（没被关着）的间谍，
 * 踩地的人与地主都不是雇主时，返回雇主；否则 `undefined`（世界与没有间谍时一模一样）。
 * 「该地从未有人交过费」由调用方读 `RentLedger` 判 —— 那是这块地的历史。
 */
export function rentReroutedTo(w: World, payer: Entity, owner: Entity): Entity | undefined {
  for (const [e, hire, villain] of w.q2(Hired, Villain)) {
    if (villain.kind !== 'Spy') continue;
    if (w.has(e, Detention)) continue;
    if (hire.employer === payer || hire.employer === owner) continue;
    return hire.employer;
  }
  return undefined;
}

export type { VillainKind };
