/** 落格分派与决策闭环（landing.rs + property.rs 的切片）。 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { Charge } from './charge';
import type { BoardDef, TileKind } from './board';
import type { CardBrief } from './cards';
import { canUpgrade } from './economy';
import type { LandView } from './economy';
import { Msg, type Decision } from './msgs';
import { TurnOrder } from './order';
import { setPhase } from './phase';
import { Detention, Mount, type DetentionPlace, TokenPosition, Walker } from './player';
import { GameRules, type MinigameKind } from './rules';
import { assess, protoOf, sidesOf, type FeePrototype } from './service';
import { Ledger } from './settle';
import { LastRoll } from './turn';
import { Rng } from '../rng';
import { BeatClock } from './walk';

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

/** 待决事项：窗口的种类与关于哪块地。 */
export type Pending =
  | { kind: 'Buy'; land: number }
  | { kind: 'Upgrade'; land: number }
  | { kind: 'RentNotice'; land: number }
  | { kind: 'Card'; card: CardBrief | null }
  | { kind: 'BankTeller' }
  | { kind: 'RemoteBuild' }
  | { kind: 'Lottery' }
  | { kind: 'Minigame'; game: MinigameKind }
  | { kind: 'Bail'; place: DetentionPlace };

export class PendingDecision {
  player: Entity | null = null;
  about: Pending | null = null;
  /** 这一问来自落脚流水线（停留开出来的窗口为 false）。 */
  fromLanding = true;

  offer(player: Entity, about: Pending): void {
    this.player = player;
    this.about = about;
    this.fromLanding = true;
  }

  offerWithinTurn(player: Entity, about: Pending): void {
    this.player = player;
    this.about = about;
    this.fromLanding = false;
  }

  active(): [Entity, Pending] | undefined {
    if (this.player === null || this.about === null) return undefined;
    return [this.player, this.about];
  }

  clear(): void {
    this.player = null;
    this.about = null;
    this.fromLanding = true;
  }
}

export const classifyLandingSystem: SysFn = (w) => {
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
    domain: DOMAIN_OF[tile.kind],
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

  if (view.owner === null) {
    pending.offer(landing.player, { kind: 'Buy', land: landing.land });
    w.send(Msg.BuyOffered, { player: landing.player, land: landing.land });
    return;
  }
  if (view.owner === selfId) {
    offerOwnLand(w, ledger, landing.player, landing.land, view, true);
    return;
  }
  const defLand = w.res(ActiveBoard).def.land(landing.land);
  if (!defLand) return;
  if (defLand.landType === 'commercial') {
    // 商业设施收的是「这一次」的事件费，不是按月租金（P10）
    const board = w.res(ActiveBoard).def;
    const fee = defLand.fee ?? (defLand.buildingKind ? board.facilityFees.get(defLand.buildingKind) : undefined);
    const proto = protoOf(fee);
    const ownerEntity = ledger.holder(view.owner);
    if (proto && ownerEntity !== undefined) billService(w, landing.player, proto, defLand.name, ownerEntity);
    return;
  }
  const ownerEntity = ledger.holder(view.owner);
  if (ownerEntity === undefined) return;
  const rent = ledger.rentOf(landing.land);
  if (rent <= 0) return;
  const done = ledger.settle(
    new Charge({ kind: 'Rent', land: landing.land }, landing.player, ownerEntity, rent),
  );
  if (!done) return;
  w.send(Msg.RentDue, {
    payer: landing.player,
    owner: ownerEntity,
    land: landing.land,
    amount: done.amount,
  });
  pending.offer(landing.player, { kind: 'RentNotice', land: landing.land });
};

/** 站在自己的地上：住宅 → 升级报价（商业地建设/设施升级属于后续阶段）。 */
export function offerOwnLand(
  w: World,
  ledger: Ledger,
  player: Entity,
  land: number,
  view: LandView,
  fromLanding: boolean,
): boolean {
  const def = w.res(ActiveBoard).def.land(land);
  if (!def || def.landType === 'commercial') return false;
  const pid = ledger.idOf(player);
  if (pid === undefined) return false;
  const cost = ledger.quoted({ kind: 'Upgrade', land }, player, def.upgradeCost);
  if (!canUpgrade(view, pid, ledger.views(), cost, ledger.balance(player), w.res(GameRules))) {
    return false;
  }
  const pending = w.res(PendingDecision);
  if (fromLanding) pending.offer(player, { kind: 'Upgrade', land });
  else pending.offerWithinTurn(player, { kind: 'Upgrade', land });
  w.send(Msg.UpgradeOffered, { player, land, cost });
  return true;
}

/**
 * 送进拘留：写入计时并把棋子挪到死胡同接入点（`Away` 不在棋盘上，原地不动）。
 * 「更久的那一张赢」——两张拘留不比谁后到，比谁长。
 */
export function detain(w: World, player: Entity, place: DetentionPlace, turns: number): void {
  const incoming = new Detention(place, { kind: 'Turns', n: turns });
  const existing = w.get(player, Detention);
  const pos = w.get(player, TokenPosition);
  if (existing && existing.keptAgainst(incoming) === existing) {
    if (pos) {
      w.send(Msg.PlayerDetained, { player, place: existing.place, junction: pos.tile, end: null });
    }
    return;
  }
  const def = w.res(ActiveBoard).def;
  const branch = place === 'Jail' ? 'jail' : place === 'Hospital' ? 'hospital' : undefined;
  const junction = branch ? def.branchJunction(branch) : undefined;
  const end = branch ? def.branchEnd(branch) : undefined;
  if (pos && junction) pos.tile = junction.id;
  w.set(player, incoming);
  w.send(Msg.PlayerDetained, {
    player,
    place,
    junction: pos?.tile ?? junction?.id ?? 0,
    end: end ? { col: end.col, row: end.row } : null,
  });
}

/**
 * 收一笔事件费：摇数（走服务子流）→ `assess` → 过结算管线 → 发凭据。
 * B 型（住店/转盘）付完还把人送进 `Away` —— 离场天数由账本身给。
 * 返回过完管线的这一笔（公司账要记它的实付额）；`undefined` ＝根本没产生这笔账。
 */
export function billService(
  w: World,
  player: Entity,
  proto: FeePrototype,
  label: string,
  payee: Entity | null,
): Charge | undefined {
  const sides = sidesOf(proto);
  const roll = sides > 0 ? w.res(Rng).pickService(1, sides) : 0;
  const last = w.res(LastRoll).value;
  const steps = last && last.player === player ? last.steps : 0;
  const mount = w.get(player, Mount)?.value ?? 'Foot';
  const bill = assess(proto, roll, steps, mount);
  if (!bill) return undefined;
  const done = w.res(Ledger).settle(new Charge({ kind: 'Service' }, player, payee, bill.base));
  if (!done) return undefined;
  w.send(Msg.ServiceCharged, {
    player,
    payee,
    label,
    amount: done.amount,
    roll,
    stayDays: bill.stayDays,
  });
  if (bill.stayDays > 0) detain(w, player, 'Away', bill.stayDays);
  return done;
}

/** 流水线最后一段：有人等回答就停在 `WaitDecision`，否则收摊。 */
export const closeLandingSystem: SysFn = (w) => {
  setPhase(w, w.res(PendingDecision).active() ? 'WaitDecision' : 'TurnEnd');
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
    case 'BankTeller':
    case 'RemoteBuild':
    case 'Lottery':
    case 'Minigame':
      // 柜台/升级台/彩票中心是「办完」才关的窗口，游乐场是「不玩了/空手离开」：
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
