/** 账本（settle.rs 的 `Books`）：钱的唯一出口、地产成交与破产清算。 */
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { Auction, type LiquidationPlan } from './auction';
import { Charge, Corrections, stage, type ChargeKind } from './charge';
import { strike, type LandDamage } from './damage';
import { canBuy, canUpgrade, calculateRent, calcMaxLoan, depositInterest, depositPlan, estateValue, landPrice, loanInterest, loanPlan, mortgageCashout, netWorth, priceIndex, redeemCost, repayPlan, withdrawPlan } from './economy';
import type { LandView } from './economy';
import { deniesAcquire, extraLevels, heldGod, takesLanding, type God } from './gods';
import { areaOfLands, BuildingLevel, LandTag, Mortgaged, Owner } from './land';
import type { LandArea } from './cards';
import { Msg } from './msgs';
import {
  BankBalance,
  Bankrupt,
  Detention,
  PlayerTag,
  Points,
  StockHoldings,
  Wallet,
  type DetentionPlace,
} from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { LandStatusCell } from './status';
import { StockId, StockPrice } from './stock';

export class InsufficientFunds extends Error {
  constructor(
    readonly needed: number,
    readonly available: number,
  ) {
    super(`need ${needed}, have ${available}`);
    this.name = 'InsufficientFunds';
  }
}

export class Ledger {
  constructor(private readonly world: World) {}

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
    const detained = holder !== undefined && this.world.has(holder, Detention);
    const cell = this.world.get(e, LandStatusCell);
    return {
      id: tag.id,
      group: def?.group,
      owner: owner.id,
      level: level.level,
      mortgaged: mortgage.held(),
      status: cell?.status ?? null,
      ownerDetained: detained,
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

  rentOf(land: number): number {
    const view = this.view(land);
    if (!view) return 0;
    return calculateRent(this.active.def, view, this.views(), this.rules);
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
    if (!this.tryDebit(player, price)) return undefined;
    const owner = this.world.get(e, Owner);
    if (owner) owner.id = pid;
    return price;
  }

  /** 加盖一级；返回新等级。判据全在 `economy::canUpgrade`（切片只走住宅）。 */
  upgrade(player: Entity, land: number, chairman = false): number | undefined {
    const god = heldGod(this.world, player);
    if (god !== undefined && deniesAcquire(god)) return undefined;
    const view = this.view(land);
    if (!view) return undefined;
    const def = this.active.def.land(land);
    if (!def || def.landType === 'commercial') return undefined;
    const pid = this.idOf(player);
    const e = this.landEntity(land);
    if (pid === undefined || e === undefined) return undefined;
    const cost = chairman ? 0 : this.quoted({ kind: 'Upgrade', land }, player, def.upgradeCost);
    if (!canUpgrade(view, pid, this.views(), cost, this.balance(player), this.rules)) {
      return undefined;
    }
    if (cost > 0 && !this.tryDebit(player, cost)) return undefined;
    const level = this.world.get(e, BuildingLevel);
    if (!level) return undefined;
    // 董事长一次盖两层；大福神一次多盖一层（与董事长不叠加）。
    // 封顶那一位上多出来的那层少掉（4 代也没有「盖穿顶」）
    const bump = chairman ? 2 : 1 + (god !== undefined ? extraLevels(god) : 0);
    level.level = Math.min(level.level + bump, this.rules.maxBuildingLevel);
    return level.level;
  }

  /** 建设公司的董事长：同一条判据，不花钱、一次升两层。 */
  upgradeChairman(player: Entity, land: number): number | undefined {
    return this.upgrade(player, land, true);
  }

  /**
   * 女巫的「就地加盖」：他脚下那块地**免费**升一级（P13）。
   *
   * 与 `upgrade` 相邻但不共用：那条问「他是不是业主、现钱够不够」，这一条全都不问 ——
   * 女巫不收费，也不管那块地是谁的。只留两个物理前提：未抵押、未满级。
   * 大福神的 `extraLevels` **不叠加**（法术写的是「升一级」）。
   */
  upgradeWitch(land: number): number | undefined {
    const view = this.view(land);
    if (!view || view.mortgaged) return undefined;
    const e = this.landEntity(land);
    const level = e === undefined ? undefined : this.world.get(e, BuildingLevel);
    if (!level || level.level >= this.rules.maxBuildingLevel) return undefined;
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
    if (!this.tryDebit(staged.payer, staged.amount)) {
      this.bankrupt(staged.payer, staged.amount);
      return undefined;
    }
    if (staged.payee !== null) this.credit(staged.payee, staged.amount);
    return staged;
  }

  /** 加钱的唯一入口；`amount <= 0` 什么都不做。 */  credit(player: Entity, amount: number): void {
    if (amount <= 0) return;
    const wallet = this.world.get(player, Wallet);
    if (!wallet) return;
    wallet.cash += amount;
    this.world.send(Msg.CashChanged, { player, delta: amount, balance: wallet.cash });
  }

  /** 扣钱：不够时**一分都不扣**并返回 false。 */
  tryDebit(player: Entity, amount: number): boolean {
    if (amount <= 0) return true;
    const wallet = this.world.get(player, Wallet);
    if (!wallet || wallet.cash < amount) return false;
    wallet.cash -= amount;
    this.world.send(Msg.CashChanged, { player, delta: -amount, balance: wallet.cash });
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
    if (!this.tryDebit(buyer, price)) return undefined;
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

  /** 全场现资产（物价指数的分子）：现金 + 存款 − 负债 + 地产折价 + 股票市值。 */
  totalAssets(): number {
    let total = 0;
    for (const [player] of this.solvent()) total += this.assetsOf(player);
    return total;
  }

  /** 一个人此刻的现资产；与物价指数的分子同一条式子（HUD 的「总资产」读它）。 */
  assetsOf(player: Entity): number {
    const pid = this.idOf(player);
    if (pid === undefined) return 0;
    const def = this.active.def;
    let nominal = 0;
    for (const l of this.views()) {
      if (l.owner === pid) nominal += estateValue(def, l);
    }
    const estate = Math.round(nominal * this.index);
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

  /** 存款：现金 → 余额；非法额或现金不足 → `false`，两边都不动。 */
  deposit(player: Entity, amount: number): boolean {
    const moved = depositPlan(amount, this.balance(player));
    const bank = this.world.get(player, BankBalance);
    if (moved === undefined || !bank) return false;
    bank.deposit += moved;
    this.debit(player, moved);
    return true;
  }

  /** 取款：余额 → 现金。 */
  withdraw(player: Entity, amount: number): boolean {
    const bank = this.world.get(player, BankBalance);
    if (!bank) return false;
    const moved = withdrawPlan(amount, bank.deposit);
    if (moved === undefined) return false;
    bank.deposit -= moved;
    this.credit(player, moved);
    return true;
  }

  /** 借款：累计负债不超「未抵押地价 × 系数」（缺陷 #1 的修复点）。 */
  borrow(player: Entity, amount: number): boolean {
    const pid = this.idOf(player);
    const bank = this.world.get(player, BankBalance);
    if (pid === undefined || !bank) return false;
    const max = calcMaxLoan(this.active.def, this.views(), pid, this.rules);
    const got = loanPlan(amount, bank.loan, max);
    if (got === undefined) return false;
    bank.loan += got;
    this.credit(player, got);
    return true;
  }

  /** 还款：多还的部分不收。 */
  repay(player: Entity, amount: number): boolean {
    const bank = this.world.get(player, BankBalance);
    if (!bank) return false;
    const paid = repayPlan(amount, this.balance(player), bank.loan);
    if (paid === undefined) return false;
    bank.loan -= paid;
    this.debit(player, paid);
    return true;
  }

  /** 月末结息：储金与贷款各按利率进余额/负债，都不经过现金。 */
  applyInterestAll(): void {
    for (const [player] of this.solvent()) {
      const bank = this.world.get(player, BankBalance);
      if (!bank) continue;
      bank.deposit += depositInterest(bank.deposit, this.rules);
      bank.loan += loanInterest(bank.loan, this.rules);
    }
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

  /** 初始资产总和：开局人数 × 起始现金。 */
  initialAssets(): number {
    return this.world.q1(PlayerTag).length * this.rules.startCash;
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

  /** 测试与将来重算之间的桥：直接按给定指数返回一个比值。 */
  indexFor(total: number): number {
    return priceIndex(total, this.initialAssets());
  }
}
