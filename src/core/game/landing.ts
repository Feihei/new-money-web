/** 落格分派与决策闭环（landing.rs + property.rs 的切片）。 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { Auction } from './auction';
import { Charge } from './charge';
import type { BoardDef, TileKind } from './board';
import { FACILITY_MAX_LEVEL, facilityUpgradable } from './board';
import { tollExemptReason, upgradeDeny, upgradeFacilityDeny } from './economy';
import type { LandView } from './economy';
import { applyGodLanding, GodLanding } from './gods';
import { Msg, type Decision } from './msgs';
import { TurnOrder } from './order';
import { setPhase } from './phase';
import { Detention, Mount, Sleepwalk, TokenPosition, Villain, Walker, type DetentionPlace } from './player';
import { GameRules } from './rules';
import { assess, protoOf, sidesOf, type FeePrototype } from './service';
import { Ledger } from './settle';
import { LastRoll } from './turn';
import { Rng } from '../rng';
import { BeatClock } from './walk';
import { RentLedger } from './land';
import { rentReroutedTo } from './villain';

export type LandingDomain =
  | 'Property'
  | 'Bank'
  | 'Market'
  | 'Card'
  | 'Coupon'
  | 'Shop'
  | 'Arcade'
  | 'Lottery'
  | 'Bail'
  | 'Company'
  | 'News'
  | 'Magic'
  | 'Nothing'
  | 'Villain'
  | 'Unimplemented';

/** 「这格归谁结算」的唯一一张表：新增 `TileKind` 而不表态会在这里编译失败。 */
export const DOMAIN_OF: Record<TileKind, LandingDomain> = {
  property: 'Property',
  bank: 'Bank',
  stock: 'Market',
  fate: 'Card',
  card: 'Card',
  coupon: 'Coupon',
  shop: 'Shop',
  arcade: 'Arcade',
  lottery: 'Lottery',
  jail: 'Bail',
  hospital: 'Bail',
  company: 'Company',
  news: 'News',
  magic: 'Magic',
  neutral: 'Nothing',
  road: 'Nothing',
  god_deity: 'Unimplemented',
  transport: 'Unimplemented',
};

/** 本帧落格的结算目标。 */
export interface Landed {
  player: Entity;
  tile: number;
  kind: TileKind;
  domain: LandingDomain;
  land: number | undefined;
}

export class Landing {
  value: Landed | null = null;
}

/** 待决事项：窗口的种类与关于哪块地（住 `pending.ts`，这里转出保持老入口）。 */
export { PendingDecision, type Pending } from './pending';

import { PendingDecision } from './pending';
import { newJob, PassiveGate, submitJob } from './passive';
export { detain } from './afflict';

export const classifyLandingSystem: SysFn = (w) => {
  // 新的一次落脚：上一趟「已付费加盖」的名额作废（原版 02 §3.2：每次停留最多 1 级）
  w.res(Ledger).beginStay();
  const landing = w.res(Landing);
  landing.value = null;
  const player = w.res(TurnOrder).current();
  if (player === undefined || !w.has(player, Walker)) return;
  const pos = w.get(player, TokenPosition);
  if (!pos) return;
  const tile = w.res(ActiveBoard).def.tile(pos.tile);
  if (!tile) return;
  landing.value = {
    player,
    tile: pos.tile,
    kind: tile.kind,
    domain: w.has(player, Villain) ? 'Villain' : DOMAIN_OF[tile.kind],
    land: tile.landId,
  };
};

/** 踩到地产格：无主报价、自己报价升级、别人的地收租（切片未接服务费）。 */
export const settlePropertyLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Property' || landing.land === undefined) return;
  const ledger = w.res(Ledger);
  const view = ledger.view(landing.land);
  const selfId = ledger.idOf(landing.player);
  if (!view || selfId === undefined) return;
  const pending = w.res(PendingDecision);
  const sleepwalking = w.has(landing.player, Sleepwalk);

  if (view.owner === null) {
    // 梦游中不能买地
    if (sleepwalking) return;
    // 衰神／死神在：置产必败，连报价都不弹 —— 弹一张按下去必然失败的模态，
    // 玩家会以为是自己按错了，而不是身上那位神不让买（与 `Books::acquire_denied` 同一句）
    if (ledger.deniedGod(landing.player) !== undefined) return;
    // 土地公踩到无主地**不问价**（过户由排在后面的 `settleLandDeityLandingSystem` 做）：
    // 先弹一张「是否购买此地」、答完才发现地已经归他，那是一个答完就失效的窗口
    if (ledger.takesLanding(landing.player)) return;
    pending.offer(landing.player, { kind: 'Buy', land: landing.land });
    w.send(Msg.BuyOffered, { player: landing.player, land: landing.land });
    return;
  }
  if (view.owner === selfId) {
    // 梦游中不能加盖／建设施
    if (!sleepwalking) offerOwnLand(w, ledger, landing.player, landing.land, view, true);
    return;
  }
  const defLand = w.res(ActiveBoard).def.land(landing.land);
  if (!defLand) return;
  if (defLand.landType === 'commercial') {
    // 商业设施收的是「这一次」的事件费，不是按月租金（P10）：
    // 收费按**运行时设施**的类别查参数（现建的用棋盘默认那一条），等级只乘金额
    const kind = ledger.facilityOf(landing.land);
    if (kind === undefined) return;
    // 原版 02 §3.4：大型用地收费与过路费共用同一张免收表（查封 / 同盟 / 地主死神 / 地主被关…）
    if (tollExemptReason(view, { payer: selfId, ownerAlly: view.ownerAlly ?? null }) !== undefined) return;
    const proto = protoOf(w.res(ActiveBoard).def.facilityFee(landing.land, kind));
    const ownerEntity = ledger.holder(view.owner);
    if (proto && ownerEntity !== undefined) {
      const level = Math.max(1, view.level);
      const label = level > 1 ? `${defLand.name}·${level}级` : defLand.name;
      billService(w, landing.player, proto, label, ownerEntity, null, level);
    }
    return;
  }
  const ownerEntity = ledger.holder(view.owner);
  if (ownerEntity === undefined) return;
  const rent = ledger.rentOf(landing.land, landing.player);
  if (rent <= 0) return;
  // 间谍：这块地**有人交过费**才算探到；收款人从结算那一刻就换成雇主，不做两段账
  const landEntity = ledger.landEntity(landing.land);
  const everPaid = landEntity !== undefined && (w.get(landEntity, RentLedger)?.times ?? 0) > 0;
  const spy = everPaid ? rentReroutedTo(w, landing.player, ownerEntity) : undefined;
  const payee = spy ?? ownerEntity;
  // 过路费交给门：能不能免、要不要嫁祸由 `passive.ts` 答；结清与凭据在尾巴里
  submitJob(
    w,
    newJob(
      landing.player,
      [{ kind: 'Bill', charge: new Charge({ kind: 'Rent', land: landing.land }, landing.player, payee, rent) }],
      defLand.name,
      null,
      { kind: 'Rent', land: landing.land, payee, reroutedFrom: spy ? ownerEntity : undefined, spy },
    ),
  );
};

/** 站在自己的地上：住宅 → 升级报价；商业地 → 空置开建设窗、已建成开设施升级窗。 */
export function offerOwnLand(
  w: World,
  ledger: Ledger,
  player: Entity,
  land: number,
  view: LandView,
  fromLanding: boolean,
): boolean {
  const def = w.res(ActiveBoard).def.land(land);
  if (!def) return false;
  const pending = w.res(PendingDecision);
  const offer = (about: Parameters<PendingDecision['offer']>[1]): void => {
    if (fromLanding) pending.offer(player, about);
    else pending.offerWithinTurn(player, about);
  };
  if (def.landType === 'commercial') {
    const pid = ledger.idOf(player);
    if (pid === undefined) return false;
    // 衰神／死神在：建设与加盖这一族都办不成（与买地同一条口径）
    if (ledger.deniedGod(player) !== undefined) return false;
    const facility = ledger.facilityOf(land);
    if (facility === undefined) {
      // 空商业地：押着／查封的地连窗都不开；现金不够照样开（按钮灰着、理由写着）
      if (view.mortgaged || view.status === 'Sealed') return false;
      const cost = ledger.quoted({ kind: 'Build', land }, player, def.upgradeCost);
      offer({ kind: 'Build', land });
      w.send(Msg.BuildOffered, { player, land, cost });
      return true;
    }
    // 已有设施：加油站／公园没有第二级，满级的那一类也不再报价
    const cap = FACILITY_MAX_LEVEL[facility];
    if (!facilityUpgradable(facility) || view.level >= cap) return false;
    const cost = ledger.quoted({ kind: 'Upgrade', land }, player, def.upgradeCost);
    const ctx = { upgradedThisStay: ledger.paidUpgradedInStay(player) };
    if (upgradeFacilityDeny(view, pid, cost, ledger.balance(player), cap, ctx) !== undefined) return false;
    offer({ kind: 'Upgrade', land });
    w.send(Msg.UpgradeOffered, { player, land, cost });
    return true;
  }
  const pid = ledger.idOf(player);
  if (pid === undefined) return false;
  // 衰神／死神在：加盖必败，与买地同一条口径 —— 不报价（规则层 `Ledger.upgrade` 也拒）
  if (ledger.deniedGod(player) !== undefined) return false;
  const cost = ledger.quoted({ kind: 'Upgrade', land }, player, def.upgradeCost);
  const deny = upgradeDeny(view, pid, cost, ledger.balance(player), w.res(GameRules), {
    upgradedThisStay: ledger.paidUpgradedInStay(player),
  });
  if (deny !== undefined) {
    w.send(Msg.UpgradeBlocked, { player, land, reason: deny });
    return false;
  }
  offer({ kind: 'Upgrade', land });
  w.send(Msg.UpgradeOffered, { player, land, cost });
  return true;
}

/**
 * 收一笔事件费：摇数（走服务子流）→ `assess` → 交给门。B 型的「送人」在钱结清之后
 * 由尾巴再交一份信封（付不起当场破产，人都没了就不必再走）。回执在尾巴里发。
 */
export function billService(
  w: World,
  player: Entity,
  proto: FeePrototype,
  label: string,
  payee: Entity | null,
  company: string | null = null,
  multiplier = 1,
): void {
  const sides = sidesOf(proto);
  const roll = sides > 0 ? w.res(Rng).pickService(1, sides) : 0;
  const last = w.res(LastRoll).value;
  const steps = last && last.player === player ? last.steps : 0;
  const mount = w.get(player, Mount)?.value ?? 'Foot';
  const bill = assess(proto, roll, steps, mount);
  if (!bill) return;
  submitJob(
    w,
    newJob(
      player,
      [{ kind: 'Bill', charge: new Charge({ kind: 'Service' }, player, payee, bill.base * multiplier) }],
      label,
      null,
      { kind: 'Service', label, payee, company, roll, stayDays: bill.stayDays },
    ),
  );
}

/**
 * 建设窗口的逐笔办理（`BuildRequested`）。窗口有两种来源 —— 自己站上商业地（`Build`）
 * 与天使的免费选型（`BlessBuild`）—— 判据各走 `Ledger.buildProbe` / `blessProbe`，
 * 办完窗口照开：`Acknowledge` 才是「先不建 / 办完了」。
 */
export const buildOpSystem: SysFn = (w, rt) => {
  const pending = w.res(PendingDecision);
  const active = pending.active();
  if (!active) return;
  const [asked, about] = active;
  if (about.kind !== 'Build' && about.kind !== 'BlessBuild') return;
  const blessing = about.kind === 'BlessBuild';
  const ledger = w.res(Ledger);
  for (const r of rt.read(Msg.BuildRequested)) {
    if (r.player !== asked || r.land !== about.land) continue;
    if (blessing) {
      const newLevel = ledger.blessBuild(r.land, r.kind);
      if (newLevel !== undefined) {
        w.send(Msg.LandBlessed, { player: r.player, land: r.land, newLevel, kind: r.kind });
      }
      continue;
    }
    const cost = ledger.build(r.player, r.land, r.kind);
    if (cost !== undefined) {
      w.send(Msg.FacilityBuilt, { player: r.player, land: r.land, kind: r.kind, cost });
    }
  }
};

/** 流水线最后一段：有人等回答（含门/拍卖台还押着）就停在 `WaitDecision`，否则收摊。 */
export const closeLandingSystem: SysFn = (w) => {
  // 拍卖台还占着时也停在这一格：清算的第一块地排在队列里，收尾写早了它就没人来拍。
  // 台子自己会交回回合（哪怕整条队列都开不成），这里只负责别抢在它前面收摊。
  const auction = w.tryRes(Auction);
  const held =
    w.res(PendingDecision).active() !== undefined ||
    w.res(PassiveGate).holdsTurn() ||
    (auction?.holdsTurn() ?? false);
  setPhase(w, held ? 'WaitDecision' : 'TurnEnd');
};

/** 这一格是不是某条拘留分支的接入点，是的话它管哪一处。 */
export function branchPlace(def: BoardDef, tile: number): DetentionPlace | undefined {
  const kind = def.tile(tile)?.branch?.kind;
  return kind === 'jail' ? 'Jail' : kind === 'hospital' ? 'Hospital' : undefined;
}

/** 这一处此刻关着谁（全部 `Walker` 玩家；恶人不在本切片）。 */
export function heldAt(w: World, place: DetentionPlace): Entity[] {
  const out: Entity[] = [];
  for (const [e, d] of w.q1(Detention)) {
    if (d.place === place && w.has(e, Walker)) out.push(e);
  }
  return out;
}

/** 执行玩家的回答。只认被挂着的那位；语义由 `Pending` 决定。 */
export const decisionSystem: SysFn = (w, rt) => {
  const pending = w.res(PendingDecision);
  const active = pending.active();
  if (!active) return;
  const [asked, about] = active;
  let answer: Decision | undefined;
  for (const a of rt.read(Msg.DecisionChosen)) {
    if (a.player === asked) answer = a.action;
  }
  if (answer === undefined) return;

  const ledger = w.res(Ledger);
  const fromLanding = pending.fromLanding;
  // 门的窗口归门：认了任何一条回答都会把窗口清掉，而门还在等下一问
  if (about.kind === 'Passive') return;
  // 拍卖台不认三种回答：出价与放弃走 `Msg.AuctionMove` 那条路
  if (about.kind === 'Auction') return;
  let placed = false;
  switch (about.kind) {
    case 'Buy': {
      if (answer === 'Acknowledge') return;
      if (answer === 'Accept') {
        const price = ledger.buy(asked, about.land);
        if (price !== undefined) {
          placed = true;
          w.send(Msg.LandBought, { player: asked, land: about.land, price });
        }
      }
      break;
    }
    case 'Upgrade': {
      if (answer === 'Acknowledge') return;
      if (answer === 'Accept') {
        const newLevel = ledger.upgrade(asked, about.land);
        if (newLevel !== undefined) {
          placed = true;
          w.send(Msg.LandUpgraded, { player: asked, land: about.land, newLevel });
        }
      }
      break;
    }
    case 'RentNotice':
    case 'Card':
      break;
    case 'MagicSpell':
      // 魔法屋那一屏只认「离开」：法术由 `Msg.MagicSpellPicked` 走施法系统，
      // 别的 `Decision` 不关窗（免得一个 Accept 把女巫的名单白白清掉）
      if (answer !== 'Acknowledge') return;
      break;
    case 'BankTeller':
    case 'Shop':
    case 'RemoteBuild':
    case 'Build':
    case 'BlessBuild':
    case 'Lottery':
    case 'Minigame':
      // 柜台/百货/升级台/建设窗/彩票中心是「办完」才关的窗口，游乐场是「不玩了/空手离开」：
      // 另两个答复都不关窗（与 Rust 的窗口类待决同一口径）。
      if (answer !== 'Acknowledge') return;
      break;
    case 'Bail':
      // 保释窗口可以连着放好几个人，离开才算办完。
      if (answer !== 'Acknowledge') return;
      break;
    default: {
      const never: never = about;
      throw new Error(`unknown pending ${String(never)}`);
    }
  }

  // 神明落脚动手：落格流水线把它记下，等购买/付租这一问答完、钱各归各位，房子现在才动
  // （天使长一层；恶魔塌一层 —— 房东照塌**之前**的层数收的租，塌的这一级不抵租）。
  // 排在保释后置问之前：先动房子、再问放人，两问各自都能接到下一问。
  // 排除 `BlessBuild` 自己：选型窗答完时待办早已清掉，这里再拦一遍是死代码。
  const mark = w.res(GodLanding);
  const queued = mark.value;
  if (fromLanding && about.kind !== 'BlessBuild' && queued && queued[0] === asked) {
    mark.value = null;
    // 天使在空商业地上不改层数，而是摆出免费选型窗 —— 那一扇窗现在就是这一问，
    // 不能接着往下跑（`pending.clear()` 会把它连同回合一起收掉）
    if (applyGodLanding(w, queued[0], queued[1], queued[2])) return;
  }

  // 落脚结算完、那一格又是拘留分支的接入点时，把保释窗口接着摆出来
  // （演示盘的分支挂在地产格上，所以「走到监狱门口」表现为报价/收租之后再多一问）。
  const landing = w.res(Landing).value;
  if (fromLanding && about.kind !== 'Bail' && landing && landing.player === asked) {
    const place = branchPlace(w.res(ActiveBoard).def, landing.tile);
    if (place !== undefined && heldAt(w, place).length > 0) {
      pending.offer(asked, { kind: 'Bail', place });
      return;
    }
  }

  pending.clear();
  const rules = w.res(GameRules);
  if (placed && rules.placeBeat > 0) {
    const beat = w.res(BeatClock);
    beat.elapsed = 0;
    beat.exit = 'TurnEnd';
    setPhase(w, 'Placing');
  } else {
    setPhase(w, 'TurnEnd');
  }
};
