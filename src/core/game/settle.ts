/** 账本（settle.rs 的 `Books`）：钱的唯一出口、地产成交与破产清算。 */
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { Auction, type LiquidationPlan } from './auction';
import { HolidaySet } from './calendar';
import { Charge, Corrections, stage, type ChargeKind } from './charge';
import { buildOpAllowed, facilityHasFee, type BuildDeny } from './build';
import { FACILITY_MAX_LEVEL, facilityUpgradable, type BuildingKind } from './board';
import { strike, type LandDamage } from './damage';
import { bankCounterActive, bankCounterAdd, bankCounterDays, canBuy, canUpgrade, canUpgradeFacility, calculateRent, calcMaxLoan, depositInterest, depositPlan, estateValue, landPrice, loanDueDay, loanPlan, mortgageCashout, netWorth, priceIndex, redeemCost, repayPlan, tollSplit, withdrawPlan } from './economy';
import type { LandView } from './economy';
import { deniesAcquire, extraLevels, heldGod, takesLanding, type God } from './gods';
import { Hostility } from './hostility';
import { areaOfLands, BuildingLevel, Facility, LandTag, Mortgaged, Owner, PlotKind } from './land';
import type { LandArea } from './cards';
import { Msg, type CashCause } from './msgs';
import {
  Ally,
  BankBalance,
  Bankrupt,
  Detention,
  Hibernation,
  PlayerTag,
  Points,
  Sleepwalk,
  StockHoldings,
  Wallet,
  type DetentionPlace,
} from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { LandStatusCell } from './status';
import { MarketClock, StockId, StockPrice } from './stock';

export class InsufficientFunds extends Error {
  constructor(
    readonly needed: number,
    readonly available: number,
  ) {
    super(`need ${needed}, have ${available}`);
    this.name = 'InsufficientFunds';
  }
}

/** 资产置换类记账科目 → 现金用途标签；其余收付返回 undefined。 */
function cashCauseOf(kind: ChargeKind): CashCause | undefined {
  switch (kind.kind) {
    case 'BuyLand':
    case 'Upgrade':
    case 'Build':
      return kind.kind;
    default:
      return undefined;
  }
}

export class Ledger {
  /**
   * 这一次停留已经付费加盖过的玩家（原版 02 §3.2：每次停留最多付费加盖 1 级）。
   * 每次新落脚／停留由 `beginStay` 清空；免费入口（建设公司董事长、天使、女巫）不记。
   */
  private upgradedInStay: Entity | null = null;

  constructor(private readonly world: World) {}

  /** 新的一次停留开始：上一趟的「已付费加盖」作废。 */
  beginStay(): void {
    this.upgradedInStay = null;
  }

  /** 这次停留里这位玩家是否已经付费加盖过（灰色按钮与规则层读同一句）。 */
  paidUpgradedInStay(player: Entity): boolean {
    return this.upgradedInStay === player;
  }

  private get active(): ActiveBoard {
    return this.world.res(ActiveBoard);
  }

  private get rules(): GameRules {
    return this.world.res(GameRules);
  }

  private get index(): number {
    return this.world.res(GameSession).priceIndex;
  }

  landEntity(land: number): Entity | undefined {
    return this.active.lands.get(land);
  }

  /** 这块地上现在立着什么（空商业地没有 `Facility` 组件，`undefined` = 还没设施）。 */
  facilityOf(land: number): BuildingKind | undefined {
    const e = this.landEntity(land);
    return e === undefined ? undefined : this.world.get(e, Facility)?.kind;
  }

  view(land: number): LandView | undefined {
    const e = this.landEntity(land);
    if (e === undefined) return undefined;
    const tag = this.world.get(e, LandTag);
    const owner = this.world.get(e, Owner);
    const level = this.world.get(e, BuildingLevel);
    const mortgage = this.world.get(e, Mortgaged);
    if (!tag || !owner || !level || !mortgage) return undefined;
    const def = this.active.def.land(tag.id);
    const holder = owner.id === null ? undefined : this.holder(owner.id);
    const detention = holder === undefined ? undefined : this.world.get(holder, Detention);
    const detained = holder !== undefined && this.world.has(holder, Detention);
    const cell = this.world.get(e, LandStatusCell);
    const allyEntity = holder === undefined ? undefined : this.world.get(holder, Ally)?.ally;
    return {
      id: tag.id,
      group: def?.group,
      owner: owner.id,
      level: level.level,
      mortgaged: mortgage.held(),
      status: cell?.status ?? null,
      ownerDetained: detained,
      ownerDetention: detention?.place ?? null,
      ownerGod: holder === undefined ? null : (heldGod(this.world, holder) ?? null),
      ownerHibernating: holder !== undefined && this.world.has(holder, Hibernation),
      ownerSleepwalking: holder !== undefined && this.world.has(holder, Sleepwalk),
      ownerAlly: allyEntity === undefined ? null : (this.idOf(allyEntity) ?? null),
    };
  }

  views(): LandView[] {
    const out: LandView[] = [];
    for (const land of this.active.lands.keys()) {
      const v = this.view(land);
      if (v) out.push(v);
    }
    return out;
  }

  idOf(player: Entity): number | undefined {
    return this.world.get(player, PlayerTag)?.id;
  }

  holder(id: number): Entity | undefined {
    for (const [e, tag] of this.world.q1(PlayerTag)) {
      if (tag.id === id) return e;
    }
    return undefined;
  }

  ownerOf(land: number): Entity | undefined {
    const owner = this.view(land)?.owner;
    return owner === null || owner === undefined ? undefined : this.holder(owner);
  }

  /** 这个人此刻被拘留着（拍卖台的名单里要跳过：他在牢里，喊不了价）。 */
  detained(player: Entity): boolean {
    return this.world.has(player, Detention);
  }

  /** 此刻关在某一处的那些人（新闻按处筛人；破产者已经不在牌桌上）。 */
  held(place: DetentionPlace): Entity[] {
    const out: Entity[] = [];
    for (const [e, d] of this.world.q1(Detention)) {
      if (d.place === place && !this.world.has(e, Bankrupt)) out.push(e);
    }
    return out;
  }

  /** 名下地块（按地号升序）——「财产最多」逐块问现值时的清单。 */
  ownedLands(player: Entity): number[] {
    const pid = this.idOf(player);
    if (pid === undefined) return [];
    const out: number[] = [];
    for (const v of this.views()) if (v.owner === pid) out.push(v.id);
    return out.sort((a, b) => a - b);
  }

  /** 名下地块的块数（「第一大地主」先数块）。 */  landCountOf(player: Entity): number {
    const pid = this.idOf(player);
    if (pid === undefined) return 0;
    let n = 0;
    for (const v of this.views()) if (v.owner === pid) n += 1;
    return n;
  }

  /**
   * 名下**有房**的块数（魔法屋「房屋最多」那一组，06 §6.1 的 2 号）。
   *
   * 与 `landCountOf` 差在「有没有房」：空地不算，设施与盖起来的房屋都算。
   */
  houseCountOf(player: Entity): number {
    const pid = this.idOf(player);
    if (pid === undefined) return 0;
    let n = 0;
    for (const v of this.views()) if (v.owner === pid && v.level > 0) n += 1;
    return n;
  }

  /** 名下地块的现值之和（「第一大地主」的决胜键；与拍卖起拍同一个表达式）。 */
  landValueOf(player: Entity): number {
    const pid = this.idOf(player);
    if (pid === undefined) return 0;
    let sum = 0;
    for (const v of this.views()) {
      if (v.owner !== pid) continue;
      sum += this.marketValue(v.id) ?? 0;
    }
    return sum;
  }

  /** 范围内**无主**的地（公有地拍卖的执行侧与凭据侧共用这一个集合）。 */
  publicLands(center: number, area: LandArea): number[] {
    return areaOfLands(this.active.def, center, area)
      .filter((land) => this.view(land)?.owner === null)
      .sort((a, b) => a - b);
  }

  balance(player: Entity): number {
    return this.world.get(player, Wallet)?.cash ?? 0;
  }

  isBankrupt(player: Entity): boolean {
    return this.world.has(player, Bankrupt);
  }

  /**
   * 他身上那位让**置产这一族**（买地、加盖）办不成的神；`undefined` = 没有这一位。
   * 判据与 `buyPrice`/`upgrade` 读同一句 `deniesAcquire`：报价窗口开不开、灰按钮念哪句，
   * 与规则层认不认不会分叉。
   */
  deniedGod(player: Entity): God | undefined {
    const god = heldGod(this.world, player);
    return god !== undefined && deniesAcquire(god) ? god : undefined;
  }

  solvent(): [Entity, number][] {
    const out: [Entity, number][] = [];
    for (const [e, tag] of this.world.q1(PlayerTag)) {
      if (!this.world.has(e, Bankrupt)) out.push([e, tag.id]);
    }
    return out;
  }

  private get corrections(): Corrections | undefined {
    return this.world.tryRes(Corrections);
  }

  /** 名义价对这位玩家实际是多少（物价指数 + 修正登记处，报价与成交同一条链）。 */
  quoted(kind: ChargeKind, player: Entity, base: number): number {
    return stage(new Charge(kind, player, null, base), this.index, this.corrections).amount;
  }

  rentOf(land: number, payer?: Entity): number {
    const view = this.view(land);
    if (!view) return 0;
    const pid = payer === undefined ? undefined : this.idOf(payer);
    return calculateRent(this.active.def, view, this.views(), this.rules, {
      payer: pid,
      ownerAlly: view.ownerAlly ?? null,
    });
  }

  /** 买下来实付多少；`undefined` = 买不了（无主才卖、钱要够、身上的神不拦）。 */
  buyPrice(player: Entity, land: number): number | undefined {
    // 衰神／死神附身者「置产这一族的事办不成」—— 不是 0 元成交，是办不成
    const god = heldGod(this.world, player);
    if (god !== undefined && deniesAcquire(god)) return undefined;
    const view = this.view(land);
    if (!view) return undefined;
    const price = this.quoted({ kind: 'BuyLand', land }, player, estateValue(this.active.def, view));
    return canBuy(view, price, this.balance(player)) ? price : undefined;
  }

  buy(player: Entity, land: number): number | undefined {
    const price = this.buyPrice(player, land);
    if (price === undefined) return undefined;
    const pid = this.idOf(player);
    const e = this.landEntity(land);
    if (pid === undefined || e === undefined) return undefined;
    if (!this.tryDebit(player, price, 'BuyLand')) return undefined;
    const owner = this.world.get(e, Owner);
    if (owner) owner.id = pid;
    return price;
  }

  /**
   * 购地卡（ID3）：只能买**脚下**有主的他人地。
   * 价 = (地价 + 等级 × 每级费) × 物价；钱进原地主的**存款**，建筑随地。
   * 返回 `undefined` = 买不成（无主 / 自己的 / 钱不够 / 身上有拦置产的神），卡不消耗。
   */
  buyPriceFrom(player: Entity, land: number): number | undefined {
    const god = heldGod(this.world, player);
    if (god !== undefined && deniesAcquire(god)) return undefined;
    const view = this.view(land);
    const pid = this.idOf(player);
    if (!view || pid === undefined) return undefined;
    if (view.owner === null || view.owner === pid) return undefined;
    const price = this.quoted({ kind: 'BuyLand', land }, player, estateValue(this.active.def, view));
    return this.balance(player) >= price ? price : undefined;
  }

  buyFrom(player: Entity, land: number): number | undefined {
    const price = this.buyPriceFrom(player, land);
    if (price === undefined) return undefined;
    const pid = this.idOf(player);
    const view = this.view(land);
    const e = this.landEntity(land);
    if (pid === undefined || !view || view.owner === null || e === undefined) return undefined;
    const seller = this.holder(view.owner);
    if (!this.tryDebit(player, price, 'BuyLand')) return undefined;
    const owner = this.world.get(e, Owner);
    if (owner) owner.id = pid;
    if (seller) {
      const bank = this.world.get(seller, BankBalance);
      if (bank) bank.deposit += price;
      this.world.res(GameSession).bankVault += price;
    }
    return price;
  }

  /** 这块地上有没有建筑（设施存在，或小地块等级 > 0）。 */
  hasBuilding(land: number): boolean {
    if (this.facilityOf(land) !== undefined) return true;
    return (this.view(land)?.level ?? 0) > 0;
  }

  private setFacility(entity: Entity, kind: BuildingKind | undefined): void {
    const held = this.world.get(entity, Facility);
    if (kind === undefined) {
      if (held) this.world.remove(entity, Facility);
    } else if (held) {
      held.kind = kind;
    } else {
      this.world.set(entity, new Facility(kind));
    }
  }

  /** 换地卡（ID4）：交换地主，建筑与等级留原地。 */
  exchangeOwners(a: number, b: number): boolean {
    const ea = this.landEntity(a);
    const eb = this.landEntity(b);
    if (ea === undefined || eb === undefined || a === b) return false;
    const oa = this.world.get(ea, Owner);
    const ob = this.world.get(eb, Owner);
    if (!oa || !ob) return false;
    const tmp = oa.id;
    oa.id = ob.id;
    ob.id = tmp;
    return true;
  }

  /** 换屋卡（ID5）：交换建筑类型与等级，地主不变。 */
  exchangeBuildings(a: number, b: number): boolean {
    const ea = this.landEntity(a);
    const eb = this.landEntity(b);
    if (ea === undefined || eb === undefined || a === b) return false;
    const la = this.world.get(ea, BuildingLevel);
    const lb = this.world.get(eb, BuildingLevel);
    if (!la || !lb) return false;
    const def = this.active.def;
    const aCommercial = def.land(a)?.landType === 'commercial';
    const bCommercial = def.land(b)?.landType === 'commercial';
    if (aCommercial !== bCommercial) return false;
    const lv = la.level;
    la.level = lb.level;
    lb.level = lv;
    if (aCommercial) {
      const ka = this.facilityOf(a);
      const kb = this.facilityOf(b);
      this.setFacility(ea, kb);
      this.setFacility(eb, ka);
    } else {
      const pa = this.world.get(ea, PlotKind);
      const pb = this.world.get(eb, PlotKind);
      const ka = pa?.kind ?? 0;
      const kb = pb?.kind ?? 0;
      if (pa) pa.kind = kb;
      else this.world.set(ea, new PlotKind(kb));
      if (pb) pb.kind = ka;
      else this.world.set(eb, new PlotKind(ka));
    }
    return true;
  }

  /** 改建卡（ID7）：改脚下有建筑地块的类型；小地块 0↔1，设施换 `kind`。 */
  rebuild(land: number, buildingKind?: BuildingKind): boolean {
    const e = this.landEntity(land);
    const defLand = this.active.def.land(land);
    const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
    if (e === undefined || !defLand || !level || level.level === 0) return false;
    if (defLand.landType === 'commercial') {
      if (buildingKind === undefined) return false;
      this.setFacility(e, buildingKind);
      if (FACILITY_MAX_LEVEL[buildingKind] <= 1 && level.level > 1) level.level = 1;
      return true;
    }
    const plot = this.world.get(e, PlotKind);
    const next = (plot?.kind ?? 0) === 0 ? 1 : 0;
    if (plot) plot.kind = next;
    else this.world.set(e, new PlotKind(next));
    if (next !== 0 && level.level > 1) level.level = 1;
    return true;
  }

  /** 天使卡（ID9）：小地块同路段全部升一级；设施只升目标这一块。 */
  angel(land: number, buildingKind?: BuildingKind): boolean {
    const def = this.active.def;
    const defLand = def.land(land);
    if (!defLand) return false;
    const max = this.rules.maxBuildingLevel;
    if (defLand.landType === 'commercial') {
      const e = this.landEntity(land);
      const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
      if (e === undefined || !level) return false;
      const kind = this.facilityOf(land);
      if (kind === undefined || level.level === 0) {
        if (buildingKind === undefined) return false;
        this.setFacility(e, buildingKind);
        if (level.level === 0) level.level = 1;
        return true;
      }
      const cap = FACILITY_MAX_LEVEL[kind];
      if (level.level < cap) level.level += 1;
      return true;
    }
    for (const id of areaOfLands(def, land, 'street')) {
      if (def.land(id)?.landType === 'commercial') continue;
      const e = this.landEntity(id);
      const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
      if (e === undefined || !level || level.level >= max) continue;
      const plot = this.world.get(e, PlotKind);
      const kind = plot?.kind ?? 0;
      if (kind === 0) level.level += 1;
      else if (level.level === 0) level.level = 1;
    }
    return true;
  }

  /** 恶魔卡（ID10）：小地块同路段全部夷平；设施只拆目标这一块；地主保留。 */
  demon(land: number): boolean {
    const def = this.active.def;
    const defLand = def.land(land);
    if (!defLand) return false;
    if (defLand.landType === 'commercial') {
      const e = this.landEntity(land);
      const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
      if (e === undefined || !level) return false;
      level.level = 0;
      this.setFacility(e, undefined);
      return true;
    }
    for (const id of areaOfLands(def, land, 'street')) {
      if (def.land(id)?.landType === 'commercial') continue;
      const e = this.landEntity(id);
      const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
      if (e === undefined || !level) continue;
      level.level = 0;
      const plot = this.world.get(e, PlotKind);
      if (plot) plot.kind = 0;
      else this.world.set(e, new PlotKind(0));
    }
    return true;
  }

  /** 怪兽卡（ID11）：单块夷平，地主保留；设施一并拆掉（类型归 0）。 */
  monster(land: number): boolean {
    const defLand = this.active.def.land(land);
    const e = this.landEntity(land);
    const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
    if (!defLand || e === undefined || !level) return false;
    level.level = 0;
    if (defLand.landType === 'commercial') {
      this.setFacility(e, undefined);
    } else {
      const plot = this.world.get(e, PlotKind);
      if (plot) plot.kind = 0;
      else this.world.set(e, new PlotKind(0));
    }
    return true;
  }

  /** 拆除卡（ID12）：地块降一级；非 0 类型的小地块直接归零，设施降到 0 则拆掉。 */
  demolish(land: number): boolean {
    const defLand = this.active.def.land(land);
    const e = this.landEntity(land);
    const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
    if (!defLand || e === undefined || !level) return false;
    if (defLand.landType === 'commercial') {
      if (level.level > 0) level.level -= 1;
      if (level.level === 0) this.setFacility(e, undefined);
      return true;
    }
    const plot = this.world.get(e, PlotKind);
    if (plot && plot.kind !== 0) {
      plot.kind = 0;
      level.level = 0;
      return true;
    }
    if (level.level > 0) level.level -= 1;
    return true;
  }

  /**
   * 加盖一级；返回新等级。判据全在 `economy::canUpgrade`（住宅）／`canUpgradeFacility`（商业）。
   *
   * 原版 02 §3.2：每次停留最多**付费**加盖 1 级 —— 一次成功的付费加盖之后，同一趟停留里
   * 再调只会被拒（`AlreadyUpgraded`）；免费入口（董事长 `chairman`、天使、女巫）不占这次名额。
   */
  upgrade(player: Entity, land: number, chairman = false): number | undefined {
    const god = heldGod(this.world, player);
    if (god !== undefined && deniesAcquire(god)) return undefined;
    const view = this.view(land);
    if (!view) return undefined;
    const def = this.active.def.land(land);
    if (!def) return undefined;
    const pid = this.idOf(player);
    const e = this.landEntity(land);
    if (pid === undefined || e === undefined) return undefined;
    // 封顶与判据都按「这块地是住宅还是商业」分叉：商业设施只看自己那一块，
    // 加油站／公园的 cap 是 1（不可升级），到这里直接没有升级这回事
    const commercial = def.landType === 'commercial';
    let cap = this.rules.maxBuildingLevel;
    if (commercial) {
      const kind = this.facilityOf(land);
      if (kind === undefined || !facilityUpgradable(kind)) return undefined;
      cap = FACILITY_MAX_LEVEL[kind];
    }
    const cost = chairman ? 0 : this.quoted({ kind: 'Upgrade', land }, player, def.upgradeCost);
    const cash = this.balance(player);
    const ctx = { upgradedThisStay: !chairman && this.paidUpgradedInStay(player) };
    const allowed = commercial
      ? canUpgradeFacility(view, pid, cost, cash, cap, ctx)
      : canUpgrade(view, pid, cost, cash, this.rules, ctx);
    if (!allowed) return undefined;
    if (cost > 0 && !this.tryDebit(player, cost, 'Upgrade')) return undefined;
    const level = this.world.get(e, BuildingLevel);
    if (!level) return undefined;
    // 董事长一次盖两层；大福神一次多盖一层（与董事长不叠加）。
    // 封顶那一位上多出来的那层少掉（4 代也没有「盖穿顶」）
    const bump = chairman ? 2 : 1 + (god !== undefined ? extraLevels(god) : 0);
    level.level = Math.min(level.level + bump, cap);
    if (!chairman) this.upgradedInStay = player;
    return level.level;
  }

  /** 建设公司的董事长：同一条判据，不花钱、一次升两层。 */
  upgradeChairman(player: Entity, land: number): number | undefined {
    return this.upgrade(player, land, true);
  }

  /**
   * 「这块地建这一类的具体价钱」与「建不建得成」的同一个问法。**UI 的灰按钮必须走这里**：
   * 判据与金额各写一遍，就会出现「按钮写着 2,200、扣掉 2,600」那种面板与账本各说各话。
   */
  buildProbe(player: Entity, land: number, kind: BuildingKind): { cost: number } | { deny: BuildDeny } {
    const view = this.view(land);
    if (!view) return { deny: 'NoWindow' };
    const pid = this.idOf(player);
    if (pid === undefined || view.owner !== pid) return { deny: 'NotOwner' };
    const defLand = this.active.def.land(land);
    if (!defLand) return { deny: 'NoWindow' };
    const occupied = this.facilityOf(land) !== undefined;
    const base = defLand.upgradeCost;
    const cost = this.quoted({ kind: 'Build', land }, player, base);
    const deny = buildOpAllowed(
      view,
      defLand.landType === 'commercial',
      occupied,
      facilityHasFee(this.active.def, land, kind),
      this.deniedGod(player) !== undefined,
      cost,
      this.balance(player),
    );
    return deny === undefined ? { cost } : { deny };
  }

  /**
   * 建商业设施：扣**实付**造价，返回它。造价与升级同一格数据（`upgrade_cost`）——
   * 「在这块地上立一座购物中心」与「加盖一级」是同一笔建设费。
   * 商业地建成即 Lv1（住宅是买地 Lv0、加盖第一层才起楼）。
   */
  build(player: Entity, land: number, kind: BuildingKind): number | undefined {
    const probe = this.buildProbe(player, land, kind);
    if ('deny' in probe) return undefined;
    const e = this.landEntity(land);
    if (!e) return undefined;
    if (probe.cost > 0 && !this.tryDebit(player, probe.cost, 'Build')) return undefined;
    this.world.set(e, new Facility(kind));
    const level = this.world.get(e, BuildingLevel);
    if (!level) return undefined;
    level.level = Math.max(level.level, 1);
    return probe.cost;
  }

  /**
   * 女巫的「就地加盖」：他脚下那块地**免费**升一级（06 §6.2 的 5 号）。
   *
   * 与 `upgrade` 相邻但不共用：那条问「他是不是业主、现钱够不够」，这一条全都不问 ——
   * 女巫不收费，也不管那块地是谁的。只留两个物理前提：未抵押、未满级。
   * 大福神的 `extraLevels` **不叠加**（法术写的是「升一级」）。
   *
   * 上限按地块自己的形状走（原版 `fcn_0040b110`）：普通房屋 5 级；连锁店 0 级时变成 1 级、
   * 之后不再长；设施按它自己的封顶层数。
   */
  upgradeWitch(land: number): number | undefined {
    const view = this.view(land);
    if (!view || view.mortgaged) return undefined;
    const e = this.landEntity(land);
    if (e === undefined) return undefined;
    const level = this.world.get(e, BuildingLevel);
    if (!level) return undefined;
    const plot = this.world.get(e, PlotKind);
    if (plot && plot.kind === 1) {
      // 连锁店：只有 1 级 —— 0 级时「变成 1」，此后再长不动
      if (level.level !== 0) return undefined;
      level.level = 1;
      return level.level;
    }
    const facility = this.world.get(e, Facility);
    const cap = facility ? FACILITY_MAX_LEVEL[facility.kind] : this.rules.maxBuildingLevel;
    if (level.level >= cap) return undefined;
    level.level += 1;
    return level.level;
  }

  /** 女巫的「存现金」：全部现金转进存款；返回搬走的数（0 = 什么都没动）。 */
  bankAllCash(player: Entity): number {
    const all = this.balance(player);
    if (all <= 0) return 0;
    const bank = this.world.get(player, BankBalance);
    if (!bank || !this.tryDebit(player, all)) return 0;
    bank.deposit += all;
    return all;
  }

  /**
   * 他身上那位神是不是「踩到的地直接归他」（土地公）。唯一读点：弹不弹购买报价
   * （`landing.ts`）与过不过户（`takeLand`）读同一句，不可能一个说行一个说不行。
   */
  takesLanding(player: Entity): boolean {
    const god = heldGod(this.world, player);
    return god !== undefined && takesLanding(god);
  }

  /**
   * 土地公那一格：**直接占有**这块地。与 `buy` 分开写 —— 买地那一整套（报价、物价、
   * 修正、扣款、`LandBought`）说的都是「一笔交易成立」，而这里他踩上去，地就归他。
   * 过路费不在这里收，由 `settlePropertyLanding` 照原样收（「照付原主」）。
   *
   * 三种办不成：没这块地／已经是他的（不发凭据）；押给银行的地不给占 ——
   * 押到手那笔钱在原主钱包里，债不该跟着地走（与拍卖 `OpenDeny::Mortgaged` 同一条口径）。
   * 查封中照样能占：那条子挡的是施工与收租，不是归属。
   */
  takeLand(player: Entity, land: number): boolean {
    const view = this.view(land);
    const pid = this.idOf(player);
    const e = this.landEntity(land);
    if (!view || pid === undefined || e === undefined) return false;
    if (view.owner === pid || view.mortgaged) return false;
    const owner = this.world.get(e, Owner);
    if (!owner) return false;
    owner.id = pid;
    return true;
  }

  /**
   * 天使那一格：白加一层楼（不分敌我、无主地也盖）。与 `upgrade` 分开写 ——
   * 那边五道结构判定加一次扣款合起来是「一笔交易」，而祝福没有付款人也不该有。
   * 只留两道：封顶（没有「盖穿顶」）与查封（法院贴着条子的地不许施工）。
   * 抵押不挡：长高一层不替任何人解押，债还是原额。
   */
  bless(land: number): number | undefined {
    const view = this.view(land);
    if (!view || view.status === 'Sealed') return undefined;
    const e = this.landEntity(land);
    const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
    if (!level) return undefined;
    level.level = Math.min(level.level + 1, this.rules.maxBuildingLevel);
    return level.level;
  }

  /**
   * 天使在**空商业地**上「这一类建不建得起来」的同一问法。与 `buildProbe` 分开写是刻意的：
   * 那条问业主、问现金等（都不属于天使），这一条只答「商业、空地、未查封、
   * 收费型设施得有参数」四条。
   */
  blessProbe(land: number, kind: BuildingKind): BuildDeny | undefined {
    const view = this.view(land);
    if (!view) return 'NoWindow';
    if (view.status === 'Sealed') return 'Sealed';
    const defLand = this.active.def.land(land);
    if (!defLand) return 'NoWindow';
    if (defLand.landType !== 'commercial') return 'NotCommercial';
    if (this.facilityOf(land) !== undefined) return 'Occupied';
    if (!facilityHasFee(this.active.def, land, kind)) return 'NoFee';
    return undefined;
  }

  /**
   * 天使的免费立起：空商业地上按选出的 `kind` 建一座设施，**不收费、不问归属** ——
   * 谁的地，设施就归谁。抵押不挡（天使不收钱）。
   */
  blessBuild(land: number, kind: BuildingKind): number | undefined {
    if (this.blessProbe(land, kind) !== undefined) return undefined;
    const e = this.landEntity(land);
    if (!e) return undefined;
    const level = this.world.get(e, BuildingLevel);
    if (!level) return undefined;
    this.world.set(e, new Facility(kind));
    level.level = Math.max(level.level, 1);
    return level.level;
  }

  /**
   * 恶魔的降级：`bless` 的镜像动词。返回 `[塌前, 塌后]` —— 调用方拿 `after < before`
   * 判「这一下真的塌了没有」，空地塌无可塌就不发凭据。与定时炸弹同一条损害阶梯
   * （`damage::strike` 的 `Degrade`：永不动所有权、0 级不出负数）。查封不拆，抵押不挡。
   */
  blight(land: number): [number, number] | undefined {
    const view = this.view(land);
    if (!view || view.status === 'Sealed') return undefined;
    const e = this.landEntity(land);
    const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
    const owner = e === undefined ? undefined : this.world.get(e, Owner);
    if (!level || !owner) return undefined;
    const before = level.level;
    const after = strike(level.level, owner.id, { kind: 'Degrade', levels: 1 });
    level.level = after.level;
    owner.id = after.owner;
    return [before, level.level];
  }

  /** 走管线的一笔收付；付不起当场破产并返回 `undefined`。 */
  settle(charge: Charge): Charge | undefined {
    const staged = stage(charge, this.index, this.corrections);
    if (staged.payer === null) {
      if (staged.payee !== null) this.credit(staged.payee, staged.amount);
      return staged;
    }
    if (!this.tryDebit(staged.payer, staged.amount, cashCauseOf(staged.kind))) {
      this.bankrupt(staged.payer, staged.amount);
      return undefined;
    }
    if (staged.payee !== null) {
      // 同盟分账（02 §3.7）：地主收自己那一份，同盟伙伴直接收他那一份
      const share = this.allyShareOf(staged);
      this.credit(staged.payee, staged.amount - share.amount);
      if (share.ally !== undefined) this.credit(share.ally, share.amount);
      // 敌意**不在这里记**：原版是「神明修正之后、免费卡与嫁祸卡之前」记的，
      // 那一格在 `passive.ts` 的过门处（`noteRentHostility`）—— 免单与嫁祸都不改它记给谁
    }
    return staged;
  }

  /**
   * 同盟伙伴那一份（02 §3.3 的 `allyRatio` 与 §3.7 的两笔转账）：
   * 付款人这笔过路费里，直接进同盟伙伴口袋的那部分。
   *
   * 只有「收款人就是地主」这一路才分：间谍那条（钱改交给雇主）照旧整笔给收款人。
   */
  private allyShareOf(staged: Charge): { ally: Entity | undefined; amount: number } {
    const none = { ally: undefined, amount: 0 };
    if (staged.kind.kind !== 'Rent' || staged.payee === null) return none;
    const view = this.view(staged.kind.land);
    if (!view || view.owner === null) return none;
    if (this.idOf(staged.payee) !== view.owner) return none;
    const allySeat = view.ownerAlly ?? null;
    if (allySeat === null) return none;
    const ally = this.holder(allySeat);
    if (ally === undefined) return none;
    const split = tollSplit(this.active.def, view, this.views(), this.rules, {
      payer: staged.payer === null ? undefined : this.idOf(staged.payer),
      ownerAlly: allySeat,
    });
    if (split.total <= 0 || split.allyShare <= 0) return none;
    // 神明修正改的是总额，比例不变
    const amount = Math.trunc(staged.amount * (split.allyShare / split.total));
    if (amount <= 0) return none;
    return { ally, amount };
  }

  /** 加钱的唯一入口；`amount <= 0` 什么都不做。 */  credit(player: Entity, amount: number): void {
    if (amount <= 0) return;
    const wallet = this.world.get(player, Wallet);
    if (!wallet) return;
    wallet.cash += amount;
    this.world.send(Msg.CashChanged, { player, delta: amount, balance: wallet.cash });
  }

  /** 扣钱：不够时**一分都不扣**并返回 false。`cause` 只标资产置换类支出。 */
  tryDebit(player: Entity, amount: number, cause?: CashCause): boolean {
    if (amount <= 0) return true;
    const wallet = this.world.get(player, Wallet);
    if (!wallet || wallet.cash < amount) return false;
    wallet.cash -= amount;
    this.world.send(Msg.CashChanged, {
      player,
      delta: -amount,
      balance: wallet.cash,
      ...(cause === undefined ? {} : { cause }),
    });
    return true;
  }

  debit(player: Entity, amount: number): void {
    if (this.tryDebit(player, amount)) return;
    const available = this.balance(player);
    throw new InsufficientFunds(amount, available);
  }

  /**
   * 这块地的「市价」：`BuyLand` 那一档过一遍结算修正管线，**不带付钱人**。
   *
   * 报价侧走 `quoted()`，但拍卖的开槌价不是谁在买：带付钱人会把「买地免费」之类的
   * 修正算进去，于是开槌价成了零。这与 `Books::market_value` 用 `payer: None` 同一句。
   */
  marketValue(land: number): number | undefined {
    const view = this.view(land);
    if (!view) return undefined;
    const base = estateValue(this.active.def, view);
    return stage(new Charge({ kind: 'BuyLand', land }, null, null, base), this.index, this.corrections)
      .amount;
  }

  /**
   * 拍卖落槌：锚住的价卖给买主，地产转手。
   *
   * 钱**不进 `settle()`**：它不是「过路费 / 买地」那类会触发神明豁免的钱，开槌时已经
   * 按市价锚好；这里只扣、只记，不再过修正管线，也不会因为买主破产而另起一轮拍卖。
   * 付不出时**一分不扣**并返回 undefined，地不转手（流标）。
   */
  auctionSale(buyer: Entity, land: number, price: number): number | undefined {
    const pid = this.idOf(buyer);
    if (pid === undefined) return undefined;
    if (!this.tryDebit(buyer, price, 'BuyLand')) return undefined;
    const e = this.landEntity(land);
    if (e === undefined) return price;
    const owner = this.world.get(e, Owner);
    if (owner) owner.id = pid;
    return price;
  }

  /** 该付而付不起 → 当场破产：现金清零、地块摘归属、抵押清零。 */
  bankrupt(player: Entity, unpaid: number): void {
    if (this.isBankrupt(player)) return;
    const wallet = this.world.get(player, Wallet);
    if (wallet && wallet.cash !== 0) {
      const lost = wallet.cash;
      wallet.cash = 0;
      this.world.send(Msg.CashChanged, { player, delta: -lost, balance: 0 });
    }
    const pid = this.idOf(player);
    if (pid !== undefined) {
      // 待拍的那份料必须在扣不到钱的那一刻记下：之后 `Owner` 会被抹掉，地就再也找不回来了。
      // 顺序取「地价从低到高」，与抵押清单同一句（`mortgage.ts` 的纪律）。
      const held: number[] = [];
      for (const [land, e] of this.active.lands) {
        const owner = this.world.get(e, Owner);
        if (owner && owner.id === pid) held.push(land);
      }
      if (held.length > 0) {
        held.sort((a, b) => a - b);
        const plan: LiquidationPlan = { dead: player, plots: held };
        const auction = this.world.tryRes(Auction);
        if (auction) auction.liquidation.push(plan);
      }
      for (const e of this.active.lands.values()) {
        const owner = this.world.get(e, Owner);
        const mortgage = this.world.get(e, Mortgaged);
        if (owner && owner.id === pid) {
          owner.id = null;
          if (mortgage) mortgage.proceeds = 0;
        }
      }
    }
    this.world.set(player, new Bankrupt());
    // 破产：他人对这一位的敌意清零（原版 02 §9.3；自己的那份也一并归零）
    const own = this.world.get(player, Hostility);
    if (own) own.values.fill(0);
    if (pid !== undefined) {
      for (const [other] of this.solvent()) {
        const held = this.world.get(other, Hostility);
        if (held) held.set(pid, 0);
      }
    }
    this.world.send(Msg.PlayerBankrupt, { player, unpaid });
  }

  /**
   * 强盗出场：全场存款各抽 `percent`%（**含雇主自己**），只动 `deposit`、不动贷款与融资
   * （抢负债等于替银行销账）。返回总额与挨刀的人。
   */
  sweepDeposits(percent: number): { total: number; victims: Entity[] } {
    let total = 0;
    const victims: Entity[] = [];
    for (const [player] of this.solvent()) {
      const bank = this.world.get(player, BankBalance);
      if (!bank || bank.deposit <= 0) continue;
      const take = Math.floor((bank.deposit * percent) / 100);
      if (take <= 0) continue;
      bank.deposit -= take;
      total += take;
      victims.push(player);
    }
    return { total, victims };
  }

  /**
   * 小偷出场：其他玩家点券各偷 `percent`% 给雇主（雇主自己不算，空口袋不算）。
   * 走 `spendPoints` / `awardPoints` 正路，每人一条 `PointsChanged`。
   */
  stealPoints(employer: Entity, percent: number): { total: number; victims: Entity[] } {
    let total = 0;
    const victims: Entity[] = [];
    for (const [player] of this.solvent()) {
      if (player === employer) continue;
      const points = this.points(player);
      if (points <= 0) continue;
      const take = Math.floor((points * percent) / 100);
      if (take <= 0) continue;
      if (!this.spendPoints(player, take)) continue;
      total += take;
      victims.push(player);
    }
    if (total > 0) this.awardPoints(employer, total);
    return { total, victims };
  }

  /** 这块地的**地价**（不含楼）× 物价：流氓勒索与「买地」同一档缩放，不认任何人的免费特权。 */
  landMarketPrice(land: number): number | undefined {
    const view = this.view(land);
    if (!view) return undefined;
    const base = landPrice(this.active.def, view) ?? 0;
    return stage(new Charge({ kind: 'BuyLand', land }, null, null, base), this.index, this.corrections)
      .amount;
  }

  /** 全场现资产（物价指数的分子）：存活玩家总资产之和。 */
  totalAssets(): number {
    let total = 0;
    for (const [player] of this.solvent()) total += this.assetsOf(player);
    return total;
  }

  /** 存活玩家数（原版 `who_plays != 0` 的槽位数）：物价指数除的就是它。 */
  aliveCount(): number {
    return this.solvent().length;
  }

  /** 物价指数候选值（不写回世界）：`trunc(trunc(Σ总资产 / 存活人数) / 每人开局资金)`。
   *  「只升不降」由调用方（日结的 `updatePriceIndexSystem`）取 `max(旧值, 候选值)`。 */
  priceIndexCandidate(): number {
    return priceIndex(this.totalAssets(), this.aliveCount(), this.rules.startCash);
  }

  /** 一个人此刻的现资产（原版 02 §7.1）：现金 + 存款 − 贷款 − 抵押本金 + 地产原价 + 股票市值。
   *  地产按**原始价格**（地价 + 等级 × 每级费），**不乘物价指数**；特别融资不扣（原版缺陷 #13 照搬）。 */
  assetsOf(player: Entity): number {
    const pid = this.idOf(player);
    if (pid === undefined) return 0;
    const def = this.active.def;
    let nominal = 0;
    for (const l of this.views()) {
      if (l.owner === pid) nominal += estateValue(def, l);
    }
    const estate = nominal;
    let stocks = 0;
    for (const [id, n] of this.holdingsOf(player)) {
      stocks += Math.trunc(Math.fround(this.stockPrice(id) * Math.fround(n)));
    }
    const bank = this.bankOf(player);
    return netWorth(this.balance(player), bank.deposit, bank.loan + this.mortgageDebt(pid), estate, stocks);
  }

  /** 抵押本金也是「欠银行的钱」：不扣它，抵押就等于把钱从分子里抹掉。 */
  private mortgageDebt(pid: number): number {
    let debt = 0;
    for (const e of this.active.lands.values()) {
      if (this.world.get(e, Owner)?.id !== pid) continue;
      debt += this.world.get(e, Mortgaged)?.proceeds ?? 0;
    }
    return debt;
  }

  /** 给一片地块打一拳（P5 的定时炸弹；P11 的天灾也走这里）。返回扫到/夺走的块数。 */
  damageLands(lands: readonly number[], damage: LandDamage): { hit: number; seized: number } {
    let hit = 0;
    let seized = 0;
    for (const land of lands) {
      const e = this.landEntity(land);
      if (e === undefined) continue;
      const level = this.world.get(e, BuildingLevel);
      const owner = this.world.get(e, Owner);
      const mortgage = this.world.get(e, Mortgaged);
      if (!level || !owner || !mortgage) continue;
      hit += 1;
      const before = owner.id;
      const after = strike(level.level, owner.id, damage);
      level.level = after.level;
      owner.id = after.owner;
      // 夺地时抵押一并摘掉：地都收走了，那笔本金不该还挂在账上
      if (before !== null && after.owner === null) {
        seized += 1;
        mortgage.proceeds = 0;
      }
    }
    return { hit, seized };
  }

  // ===== 银行账本（bank_system.gd）=====

  bankOf(player: Entity): BankBalance {
    return this.world.get(player, BankBalance) ?? new BankBalance();
  }

  holdingsOf(player: Entity): [string, number][] {
    return this.world.get(player, StockHoldings)?.entries() ?? [];
  }

  setHoldings(player: Entity, stock: string, shares: number): void {
    this.world.get(player, StockHoldings)?.set(stock, shares);
  }

  /** 现价；盘上没有这只股按 0（不另开「未知」分支）。 */
  stockPrice(id: string): number {
    for (const [, sid, price] of this.world.q2(StockId, StockPrice)) {
      if (sid.value === id) return price.value;
    }
    return 0;
  }

  /** 存款账户扣款（买股票走这里）：不够时一分不扣并返回 `false`。 */
  tryDebitDeposit(player: Entity, amount: number): boolean {
    if (amount <= 0) return true;
    const bank = this.world.get(player, BankBalance);
    if (!bank || bank.deposit < amount) return false;
    bank.deposit -= amount;
    return true;
  }

  /** 存款账户入账（卖股票走这里）。 */
  creditDeposit(player: Entity, amount: number): void {
    if (amount <= 0) return;
    const bank = this.world.get(player, BankBalance);
    if (!bank) return;
    bank.deposit += amount;
  }

  /** 把现金直接写成 `target`，只发一笔差额 `CashChanged`（均贫/均富共用）。 */
  private setCash(player: Entity, target: number): void {
    const wallet = this.world.get(player, Wallet);
    if (!wallet) return;
    const delta = target - wallet.cash;
    if (delta === 0) return;
    wallet.cash = target;
    this.world.send(Msg.CashChanged, { player, delta, balance: wallet.cash });
  }

  /** 均贫：两人手上现金合在一起平分，整除余数消失；存款与股票不动。 */
  shareCashPair(caster: Entity, target: Entity): void {
    if (caster === target) return;
    const total = this.balance(caster) + this.balance(target);
    const half = Math.trunc(total / 2);
    this.setCash(caster, half);
    this.setCash(target, half);
  }

  /** 均富：名单里的玩家们把手上现金合在一起平分，整除余数消失。 */
  shareCashAll(players: readonly Entity[]): void {
    if (players.length === 0) return;
    const total = players.reduce((sum, p) => sum + this.balance(p), 0);
    const each = Math.trunc(total / players.length);
    for (const p of players) this.setCash(p, each);
  }

  /** 存款：现金 → 余额；非法额或现金不足 → `false`，两边都不动。 */
  deposit(player: Entity, amount: number): boolean {
    const moved = depositPlan(amount, this.balance(player));
    const bank = this.world.get(player, BankBalance);
    if (moved === undefined || !bank) return false;
    bank.deposit += moved;
    // 库里只有储户放进去的钱：融资挪的、兜底的，都是这一笔真金
    this.world.res(GameSession).bankVault += moved;
    this.debit(player, moved);
    return true;
  }

  /**
   * 取款：余额 → 现金。储备同步 -`moved`（钱真的从库里拿走），**允许透支** ——
   * 差额由银行保险的董事长兜底，这一帧拒绝取款会把「4 代的银行会付不出钱」整条删掉。
   */
  withdraw(player: Entity, amount: number): boolean {
    const bank = this.world.get(player, BankBalance);
    if (!bank) return false;
    const moved = withdrawPlan(amount, bank.deposit);
    if (moved === undefined) return false;
    bank.deposit -= moved;
    this.world.res(GameSession).bankVault -= moved;
    this.credit(player, moved);
    return true;
  }

  // ===== 融资三件套（P10d②，银行保险董事长的特权）=====
  //
  // 三条都只动 `BankBalance.financing`、储备与现金，**不碰** `loan`（挪用不是贷款，
  // 不计息）。谁有资格发起由 `bank.ts` 的 financing system 判。

  /**
   * ① 挪用：从 `ofPlayer` 的存款里划 `amount` 进董事长现金，`financing` 记等额债。
   * 只能挪真存着的钱（上限是他的余额）。返回实挪数额（0 = 他没存款或参数非法）。
   */
  financingDraw(chairman: Entity, ofPlayer: Entity, amount: number): number {
    if (amount <= 0 || chairman === ofPlayer) return 0;
    const moved = Math.min(amount, Math.max(0, this.bankOf(ofPlayer).deposit));
    if (moved <= 0) return 0;
    const of = this.world.get(ofPlayer, BankBalance);
    const chair = this.world.get(chairman, BankBalance);
    if (!of || !chair) return 0;
    of.deposit -= moved;
    this.world.res(GameSession).bankVault -= moved;
    this.credit(chairman, moved);
    chair.financing += moved;
    return moved;
  }

  /**
   * ② 兜底：储户取款把储备取穿（负数）后，董事长补 `-vault` 那个差额，
   * 补进的钱记成他自己的 `financing` 债。返回实补数额。
   */
  financingCover(chairman: Entity): number {
    const need = -this.world.res(GameSession).bankVault;
    if (need <= 0) return 0;
    const bank = this.world.get(chairman, BankBalance);
    if (!bank) return 0;
    const pay = Math.min(need, Math.max(0, this.balance(chairman)));
    if (pay <= 0) return 0;
    this.debit(chairman, pay);
    this.world.res(GameSession).bankVault += pay;
    bank.financing += pay;
    return pay;
  }

  /**
   * ③ 收回：董事长丢了身份的瞬间，融资债当场清算 —— 用他的现金一次还清进储备；
   * 现金不够的部分记成银行的坏账（储备回不到原位，但 `financing` 必须清零）。
   * 返回实还数额。
   */
  financingRecall(chairman: Entity): number {
    const bank = this.world.get(chairman, BankBalance);
    if (!bank || bank.financing <= 0) return 0;
    const pay = Math.min(bank.financing, Math.max(0, this.balance(chairman)));
    if (pay > 0) {
      this.debit(chairman, pay);
      this.world.res(GameSession).bankVault += pay;
    }
    bank.financing = 0;
    return pay;
  }

  /** ③（广播版）所有仍背着融资债、但**已不是** `chairman` 的人，当场清算。 */
  financingRecallAll(chairman: Entity | undefined): [Entity, number][] {
    const out: [Entity, number][] = [];
    for (const [player] of this.solvent()) {
      if (player === chairman) continue;
      if (this.bankOf(player).financing <= 0) continue;
      out.push([player, this.financingRecall(player)]);
    }
    return out;
  }

  /** 这种借款最多能借到多少（累计贷款上限，原版 02 §8.4）：当前总资产（§7.1 口径）。 */
  loanLimit(player: Entity): number {
    return calcMaxLoan(this.assetsOf(player));
  }

  /** 读档/UI 用：贷款到期日（tick；0 = 无）。 */
  loanDueOf(player: Entity): number {
    return this.bankOf(player).loanDueDay;
  }

  /** 借款（原版 02 §8.4）：累计负债不超当前总资产；钱进**存款**；第一笔定到期日（已有到期日不改）。 */
  borrow(player: Entity, amount: number): boolean {
    const bank = this.world.get(player, BankBalance);
    if (!bank) return false;
    const max = calcMaxLoan(this.assetsOf(player));
    const got = loanPlan(amount, bank.loan, max);
    if (got === undefined) return false;
    bank.loan += got;
    bank.deposit += got;
    // 借出来的信用进了存款账户，也要算进银行可付的储备
    this.world.res(GameSession).bankVault += got;
    if (bank.loanDueDay === 0) {
      const session = this.world.res(GameSession);
      const holidays = this.world.tryRes(HolidaySet) ?? new HolidaySet();
      bank.loanDueDay = loanDueDay(
        this.world.res(MarketClock).tick,
        session.epoch,
        holidays,
        this.rules.loanTermDays,
      );
    }
    return true;
  }

  /**
   * 还款（原版 02 §8.4）：多还的部分不收；**先扣存款再扣现金**；还清时到期日清 0。
   */
  repay(player: Entity, amount: number): boolean {
    const bank = this.world.get(player, BankBalance);
    if (!bank) return false;
    const plan = repayPlan(amount, this.balance(player), bank.deposit, bank.loan);
    if (plan === undefined) return false;
    if (plan.fromDeposit > 0) {
      bank.deposit -= plan.fromDeposit;
      this.world.res(GameSession).bankVault -= plan.fromDeposit;
    }
    if (plan.fromCash > 0) this.debit(player, plan.fromCash);
    bank.loan -= plan.paid;
    if (bank.loan === 0) bank.loanDueDay = 0;
    return true;
  }

  /**
   * 贷款到期强制扣款（原版 02 §8.4）：先扣存款，存款不够的部分扣现金，都不够就破产。
   * 不变卖股票与地产；扣掉的钱不进任何人。返回实际付出的金额。
   */
  forceLoanDue(player: Entity): number {
    const bank = this.world.get(player, BankBalance);
    if (!bank) return 0;
    bank.loanDueDay = 0;
    const amount = bank.loan;
    if (amount <= 0) return 0;
    bank.loan = 0;
    const fromDeposit = Math.min(Math.max(0, bank.deposit), amount);
    if (fromDeposit > 0) {
      bank.deposit -= fromDeposit;
      this.world.res(GameSession).bankVault -= fromDeposit;
    }
    let rest = amount - fromDeposit;
    if (rest > 0) {
      const wallet = this.world.get(player, Wallet);
      const fromCash = Math.min(Math.max(0, wallet?.cash ?? 0), rest);
      if (fromCash > 0) this.debit(player, fromCash);
      rest -= fromCash;
    }
    if (rest > 0) this.bankrupt(player, rest);
    return amount - rest;
  }

  /**
   * 月结（原版 02 §8.5）：只有**没有贷款**的人拿存款月息（`trunc(存款 × 1.1)`）；
   * 贷款不计息，有贷款的人当月没有月息（还清的当月恢复）。
   */
  applyInterestAll(): void {
    for (const [player] of this.solvent()) {
      const bank = this.world.get(player, BankBalance);
      if (!bank || bank.loan > 0) continue;
      bank.deposit += depositInterest(bank.deposit, this.rules);
    }
  }

  // ===== 拒绝往来 / 暂停放款计数（原版 02 §8.2）=====

  /** 这位玩家正在被拒绝往来：存、提、借、还、融资全停（到期强制扣款照常）。 */
  bankRejected(player: Entity): boolean {
    return bankCounterActive(this.bankOf(player).bankRejectDays);
  }

  /** 这位玩家正在被暂停放款：不能申请借款，人类不能取款。 */
  lendingHalted(player: Entity): boolean {
    return bankCounterActive(this.bankOf(player).bankHaltDays);
  }

  /** 上屏读数：拒绝往来还剩几天（含今天；0 = 正常）。 */
  bankRejectDays(player: Entity): number {
    return bankCounterDays(this.bankOf(player).bankRejectDays);
  }

  /** 上屏读数：暂停放款还剩几天（含今天；0 = 正常）。 */
  lendingHaltedDays(player: Entity): number {
    return bankCounterDays(this.bankOf(player).bankHaltDays);
  }

  /** 命运「支票跳票」：拒绝往来 **加** `days` 天（原版 +59 += 30）。 */
  rejectBank(player: Entity, days: number): void {
    const bank = this.world.get(player, BankBalance);
    if (!bank || days <= 0) return;
    bank.bankRejectDays = bankCounterAdd(bank.bankRejectDays, days);
  }

  /** 新闻「银行挤兑停止放款」：把 `days` 设为暂停放款天数（原版 +60 = 15）。 */
  haltLending(player: Entity, days: number): void {
    const bank = this.world.get(player, BankBalance);
    if (!bank || days <= 0) return;
    const left = bank.bankHaltDays > 0 ? bank.bankHaltDays : bank.bankHaltDays === -1 ? 1 : 0;
    bank.bankHaltDays = Math.max(left, days);
  }

  // ===== 抵押与赎回（P3d③）=====

  /** 这块地押着多少本金；没押 → `undefined`。 */
  mortgagePrincipal(land: number): number | undefined {
    const e = this.landEntity(land);
    if (e === undefined) return undefined;
    const m = this.world.get(e, Mortgaged);
    if (!m || !m.held()) return undefined;
    return m.proceeds;
  }

  /** 赎回这块地要付多少；没押 → `undefined`。 */
  redeemCostOf(land: number): number | undefined {
    const principal = this.mortgagePrincipal(land);
    return principal === undefined ? undefined : redeemCost(principal, this.rules);
  }

  /** 押给银行：到手＝账面 × `mortgagePercent`，本金就地写进地块（同一帧两条请求只成一次）。 */
  mortgage(player: Entity, land: number): number | undefined {
    const view = this.view(land);
    const pid = this.idOf(player);
    const e = this.landEntity(land);
    if (!view || pid === undefined || e === undefined) return undefined;
    if (view.owner !== pid || view.mortgaged) return undefined;
    const got = mortgageCashout(this.active.def, view, this.rules);
    if (got <= 0) return undefined;
    const m = this.world.get(e, Mortgaged);
    if (!m) return undefined;
    m.proceeds = got;
    this.credit(player, got);
    return got;
  }

  /** 赎回：付「本金 × 110%」；钱不够一分不扣、地还押着。 */
  redeem(player: Entity, land: number): number | undefined {
    const view = this.view(land);
    const pid = this.idOf(player);
    const e = this.landEntity(land);
    if (!view || pid === undefined || e === undefined) return undefined;
    if (view.owner !== pid || !view.mortgaged) return undefined;
    const m = this.world.get(e, Mortgaged);
    if (!m) return undefined;
    const cost = redeemCost(m.proceeds, this.rules);
    if (!this.tryDebit(player, cost)) return undefined;
    m.proceeds = 0;
    return cost;
  }

  /** 点券与现金分账（本切片只用开局点数与将来卡牌消费）。 */
  points(player: Entity): number {
    return this.world.get(player, Points)?.points ?? 0;
  }

  /** 点券加账的唯一入口；`amount <= 0` 什么都不做，不走现金。 */
  awardPoints(player: Entity, amount: number): number | undefined {
    if (amount <= 0) return undefined;
    const points = this.world.get(player, Points);
    if (!points) return undefined;
    points.points += amount;
    this.world.send(Msg.PointsChanged, { player, delta: amount, balance: points.points });
    return points.points;
  }

  /** 点券扣账：不够时一分不扣并返回 false（与现金同一条纪律）。 */
  spendPoints(player: Entity, amount: number): boolean {
    if (amount <= 0) return true;
    const points = this.world.get(player, Points);
    if (!points || points.points < amount) return false;
    points.points -= amount;
    this.world.send(Msg.PointsChanged, { player, delta: -amount, balance: points.points });
    return true;
  }
}
