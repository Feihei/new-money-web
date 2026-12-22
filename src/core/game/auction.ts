/**
 * 拍卖台（auction.rs 的切片，P9）：一块地、一圈人、一个价。
 *
 * 结构是**一条队列**，不是「同时挂多个 bidder」：拍卖卡许下的那一槌、破产清算抽出的
 * 那几块，都排进 `standby`，一次只开一场。`holdsTurn()` 是这条纪律唯一的出口 ——
 * 落格收尾、回合收尾读的都是它，于是「机器还占着，回合就别走」只有一处判据。
 *
 * 三条纪律：
 * - **闸门只有 `canOpen` 一处**：拍卖卡、破产清算、将来新闻的公有地都问它；灰按钮与
 *   规则层因此不可能分叉。
 * - **`nextAmount` 是「按钮上那个数」与「规则层扣的那个数」同一个表达式**。
 * - **拿了回合就得交回去**：落槌时写 `resume`，整条队列都开不成时也写 —— 由
 *   `auctionHoldSystem` 统一交回；加价/放弃本身不动回合状态。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import type { LandId } from '../ids';
import { Rng } from '../rng';
import { Owner } from './land';
import { Msg } from './msgs';
import { TurnOrder } from './order';
import { PendingDecision } from './pending';
import { phase, setPhase } from './phase';
import { GameRules } from './rules';
import type { Ledger } from './settle';

// ===== 来路 =====

/** 这一场凭什么上拍。每格都写在类型上，`can_open` 的「有没有主人」才不会分叉。 */
export type Gavel =
  /** 拍卖卡：拍的是别人手里的地，所得归开槌的人。 */
  | { kind: 'Card'; founder: Entity }
  /** 破产变卖：地刚从死者名下摘掉，此刻本就无主，所得归银行。 */
  | { kind: 'Liquidation'; dead: Entity }
  /** 公有地挂牌（P12 新闻那条）：只拍无主地，所得归银行。 */
  | { kind: 'Public' }
  /**
   * 魔法屋 11 号（06 §6.2）：拍的是**站在格上的那个人**脚下的地，
   * 成交款付给他（不是施法者）；流拍时地主照旧 —— 拍卖卡那条「流拍清地主」不适用。
   */
  | { kind: 'Witch'; receiver: Entity };

/** 开槌的人；`undefined` = 没有开槌的人（清算 / 公有地，钱进银行）。 */
export function gavelBy(gavel: Gavel): Entity | undefined {
  if (gavel.kind === 'Card') return gavel.founder;
  if (gavel.kind === 'Witch') return gavel.receiver;
  return undefined;
}

/** 「从谁手里拍走」。清算那一场念死者，公有地念「政府挂牌」（`undefined`）。 */
export function sellerOf(gavel: Gavel, owner: Entity | undefined): Entity | undefined {
  if (gavel.kind === 'Liquidation') return gavel.dead;
  if (gavel.kind === 'Card') return owner;
  // 魔法屋那一槌：站在格上的人就是「卖主」，钱也进他手里（原版 06 §6.2 的 11 号）
  if (gavel.kind === 'Witch') return gavel.receiver;
  return undefined;
}

export interface Listing {
  land: LandId;
  gavel: Gavel;
}

/** 一处清算：死者的哪几块地待拍（只记地号，顺序已按地价从低到高）。 */
export interface LiquidationPlan {
  dead: Entity;
  plots: LandId[];
}

// ===== 一场 =====

export class Lot {
  constructor(
    readonly land: LandId,
    readonly gavel: Gavel,
    /** 原来在谁手里（画面上「从谁手里拍走」那一句）。 */
    readonly seller: Entity | undefined,
    /** 起拍价（已过物价）。还没人认价时 `nextAmount()` 就是它。 */
    readonly opening: number,
    /** 一档加多少。 */
    readonly step: number,
    public high: number,
    public leader: Entity | null,
    /** 还没放弃的人，按座位序。放弃就从这里减一位 —— 「谁已出局」因此只有一份真相。 */
    public pool: Entity[],
    /** `pool` 里此刻该谁。 */
    public turn: number,
  ) {}

  /** 下一个合法喊价。**按钮上的数与规则层扣的数必须是同一个表达式。** */
  nextAmount(): number {
    return this.leader === null ? this.opening : this.high + this.step;
  }

  /** 此刻该出价的人。`undefined` = 这一场已经没人可问了。 */
  bidder(): Entity | undefined {
    return this.pool[this.turn];
  }

  by(): Entity | undefined {
    return gavelBy(this.gavel);
  }
}

/** 散场那一刻的读数。`soldTo === null` 是流标，`price` 带起拍价供播报。 */
export interface Close {
  soldTo: Entity | null;
  price: number;
}

/** 这一条来路拍完之后，回合该回哪一阶段。来路决定归还地址，只写这一处。 */
function resumeOf(gavel: Gavel): 'WaitRoll' | 'TurnEnd' {
  // 拍卖卡是掷骰前打的，拍完他还要接着走；清算与新闻都发生在落格结算里，拍完这一回合就该收尾
  return gavel.kind === 'Card' ? 'WaitRoll' : 'TurnEnd';
}

/** 拍卖机本身。`requested` 是「许下的那一槌」，`standby` 是排着队的，`liquidation` 是还没抽签的。 */
export class Auction {
  lot: Lot | null = null;
  standby: Listing[] = [];
  liquidation: LiquidationPlan[] = [];
  requested: Listing | null = null;
  resume: 'WaitRoll' | 'TurnEnd' | null = null;

  constructor(readonly ledger: Ledger) {}

  /**
   * 这台机器还占着回合吗。
   *
   * 只写 `lot !== null` 是不够的：一处清算在两场之间确实有那么一帧 `lot === null`，
   * 而那一帧里回合机照样不该走 —— 下一块地就排在队列里，它要的只是「再问一圈人」。
   */
  holdsTurn(): boolean {
    return (
      this.lot !== null ||
      this.standby.length > 0 ||
      this.liquidation.length > 0 ||
      this.requested !== null
    );
  }
}

// ===== 判据 =====

/** 开不成场的原因。灰按钮的文案与规则层的拒绝共用这一张表。 */
export type OpenDeny = 'Unowned' | 'Private' | 'OwnLand' | 'Mortgaged' | 'Sealed' | 'NoBidder';

export const OPEN_DENY_LABEL: Record<OpenDeny, string> = {
  Unowned: '这块地还没有主人',
  Private: '这块地已有主人，公有地拍卖只拍无主的',
  OwnLand: '不能拍卖自己的地',
  Mortgaged: '这块地押在银行',
  Sealed: '这块地被查封',
  NoBidder: '场上没有别人可以出价',
};

/** 出价不成的原因。每颗灰按钮都得带一句为什么。 */
export type BidDeny = 'NoAuction' | 'NotYourTurn' | 'GodRefuses' | 'TooBroke';

export const BID_DENY_LABEL: Record<BidDeny, string> = {
  NoAuction: '现在没有拍卖',
  NotYourTurn: '还没轮到你',
  GodRefuses: '衰神在，拍地必败',
  TooBroke: '现金不够这一档',
};

/** 判一次出价要读的那几样。面板与规则层读同一份，才会「灰按钮按下去确实没声音」。 */
export interface BidFacts {
  atLot: boolean;
  /** 现在问的就是他。 */
  yours: boolean;
  /** 他身上那位让置产必败。 */
  deniedByGod: boolean;
  cash: number;
  /** 下一档要多少。 */
  needed: number;
}

/**
 * 顺序是刻意的：先问「有没有这一场」，再问「是不是你」，再问「你办不办得动」，
 * 最后才问钱 —— 前三条不对时，钱那条会说出一句误导的话。
 */
export function bidAllowed(facts: BidFacts): BidDeny | undefined {
  if (!facts.atLot) return 'NoAuction';
  if (!facts.yours) return 'NotYourTurn';
  if (facts.deniedByGod) return 'GodRefuses';
  if (facts.cash < facts.needed) return 'TooBroke';
  return undefined;
}

/**
 * 谁**有资格**出价（判据，不含次序）：没破产、不在拘留处、不是开槌的人。
 *
 * 大衰神那位**留在名单上** —— 他被挡的是出价那一刻，不是从名单上被抹掉。
 * 判据与座位序分开，是因为出牌前那一道「这张卡会不会落空」只借得到账本、借不到座位序。
 */
export function bidders(ledger: Ledger, by: Entity | undefined): Entity[] {
  const out: Entity[] = [];
  for (const [player] of ledger.solvent()) {
    if (player === by) continue;
    if (ledger.detained(player)) continue;
    out.push(player);
  }
  return out;
}

/** 把有资格的人按**座位序**排一遍：同种子复现同一串喊价，靠的是「谁先喊」不是随机。 */
export function seatOrder(order: TurnOrder, eligible: Entity[]): Entity[] {
  const at = (player: Entity): number => {
    const idx = order.order.indexOf(player);
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };
  return eligible.slice().sort((a, b) => at(a) - at(b));
}

/**
 * 这块地此刻能不能上拍。**唯一的闸门**，三条入口都问它。
 *
 * 「有没有主人」这一问的答案按来路相反，而那句相反就写在 `Gavel` 上：拍卖卡拍的是
 * 别人手里的地；清算场里那块地刚从死者名下摘掉、此刻本就无主；公有地要的就是无主地。
 */
export function canOpen(ledger: Ledger, land: LandId, gavel: Gavel): OpenDeny | undefined {
  const view = ledger.view(land);
  if (!view) return 'Unowned';
  if (gavel.kind === 'Public') {
    if (view.owner !== null) return 'Private';
  }
  // 拍卖卡与魔法屋那一槌都不检查地主（无主、自己的都能拍；拍卖卡流拍清地主留建筑，
  // 魔法屋流拍地主照旧）；其余来路仍守老规矩
  const by = gavelBy(gavel);
  if (gavel.kind !== 'Card' && gavel.kind !== 'Witch' && by !== undefined && ledger.ownerOf(land) === by)
    return 'OwnLand';
  if (view.mortgaged) return 'Mortgaged';
  if (view.status === 'Sealed') return 'Sealed';
  if (bidders(ledger, by).length === 0) return 'NoBidder';
  return undefined;
}

export type OpenResult = { lot: Lot } | { deny: OpenDeny };

/**
 * 建一场。起拍价读的是这块地**此刻**在世界上的样子（地价 + 地上那一栋楼，再过物价）——
 * 「起拍 = 买下它本来要付的钱」不是注释，而是 `Ledger.marketValue` 与 `buyPrice` 共用一条式子。
 */
export function openLot(
  ledger: Ledger,
  order: TurnOrder,
  rules: GameRules,
  listing: Listing,
): OpenResult {
  const deny = canOpen(ledger, listing.land, listing.gavel);
  if (deny !== undefined) return { deny };
  const opening = ledger.marketValue(listing.land);
  if (opening === undefined) return { deny: 'Unowned' };
  const by = gavelBy(listing.gavel);
  return {
    lot: new Lot(
      listing.land,
      listing.gavel,
      sellerOf(listing.gavel, ledger.ownerOf(listing.land)),
      opening,
      stepOf(opening, rules.auctionStepPercent),
      opening,
      null,
      seatOrder(order, bidders(ledger, by)),
      0,
    ),
  };
}

/** 一档加多少：起拍价的百分之几，夹一个下限 —— 没有下限的拍卖点起来是点击练习。 */
export function stepOf(opening: number, percent: number): number {
  return Math.max(Math.trunc((opening * percent) / 100), 50);
}

/** 一次加价之后：他还留在名单上，只是轮到座位序里下一位。 */
export function recordRaise(lot: Lot, player: Entity, amount: number): void {
  lot.high = amount;
  lot.leader = player;
  if (lot.pool.length > 0) lot.turn = (lot.turn + 1) % lot.pool.length;
}

/** 一次放弃之后：他从名单上减掉，「该谁」落在同一个下标上（越界时取模绕回队首）。 */
export function recordWithdraw(lot: Lot, player: Entity): void {
  const at = lot.pool.indexOf(player);
  if (at === -1) return;
  lot.pool.splice(at, 1);
  lot.turn = lot.pool.length === 0 ? 0 : at % lot.pool.length;
}

/**
 * 这一场结了没有。两条出口都在「剩下的人喊不动了」那一刻成立：
 * - 名单空了 → 有领先者就卖给他；没有领先者就是流标。
 * - 只剩一位**而且他就是领先者** → 当场落槌（再问他只会让他给自己加价）。
 *   剩下最后一位但不是领先者的那位必须被再问一次：他可能愿意出更高的价。
 */
export function closeIfDone(lot: Lot): Close | undefined {
  if (lot.pool.length === 0) return closeOf(lot);
  const onlyLeader = lot.pool.length === 1 && lot.leader === lot.pool[0];
  if (onlyLeader) return closeOf(lot);
  return undefined;
}

function closeOf(lot: Lot): Close {
  return { soldTo: lot.leader, price: lot.leader === null ? lot.opening : lot.high };
}

// ===== 系统 =====

/**
 * 办「加价」与「放弃」。
 *
 * 它**不动回合状态**：散场时只把队列与 `resume` 落进资源，窗口与阶段都由
 * `auctionHoldSystem` 维持 —— 「散场同帧接着开下一块」因此只有一处实现。
 */
export const auctionMoveSystem: SysFn = (w, rt) => {
  const auction = w.res(Auction);
  const ledger = auction.ledger;
  // 先收齐再逐条办：每条都按**当时**的窗口判，所以同帧两条「加价」只有第一条成立。
  const requests = rt.read(Msg.AuctionMove);
  for (const request of requests) {
    const lot = auction.lot;
    if (!lot) continue;
    const player = request.player;
    const yours = lot.bidder() === player;
    const facts: BidFacts = {
      atLot: true,
      yours,
      deniedByGod: ledger.deniedGod(player) !== undefined,
      cash: ledger.balance(player),
      needed: lot.nextAmount(),
    };
    // 放弃永远办得成（只要轮到他）：把「不想玩了」挡在门外，回合机就死停在这一格。
    if (request.what === 'Raise') {
      if (bidAllowed(facts) !== undefined) continue;
    } else if (!yours) {
      continue;
    }
    const land = lot.land;
    if (request.what === 'Raise') {
      const amount = lot.nextAmount();
      recordRaise(lot, player, amount);
      w.send(Msg.BidPlaced, { player, land, amount });
    } else {
      recordWithdraw(lot, player);
      w.send(Msg.BidWithdrawn, { player, land });
    }
    const close = closeIfDone(lot);
    if (close === undefined) continue;
    auction.lot = null;
    settleAuction(w, lot, close);
  }
};

/** 落槌那一段：过户、收钱、写凭据，再决定这台机器是空着还是接着排下一块。 */
function settleAuction(w: World, lot: Lot, close: Close): void {
  const auction = w.res(Auction);
  const ledger = auction.ledger;
  const by = lot.by();
  const land = lot.land;
  if (close.soldTo !== null) {
    // 钱可能真的不够：拍卖期间他仍能动 ATM，落槌那一步就付不出了。出口是**流标**
    //（地不转手），与「买地付不出就什么也不发生」同一条既有口径。
    if (ledger.auctionSale(close.soldTo, land, close.price) !== undefined) {
      if (by !== undefined) ledger.credit(by, close.price);
      w.send(Msg.AuctionWon, {
        player: close.soldTo,
        land,
        price: close.price,
        by: by ?? null,
        seller: lot.seller ?? null,
      });
    } else {
      clearOwnerOnFailedCard(w, lot);
      w.send(Msg.AuctionFailed, {
        land,
        by: by ?? null,
        seller: lot.seller ?? null,
        price: close.price,
      });
    }
  } else {
    clearOwnerOnFailedCard(w, lot);
    w.send(Msg.AuctionFailed, {
      land,
      by: by ?? null,
      seller: lot.seller ?? null,
      price: close.price,
    });
  }
  // 只有这台机器**彻底空了**才写归还地址：还排着下一块时不写，
  // `auctionHoldSystem` 同一帧就会把下一场挂上，中间插一次「回合收尾」会让那块地没人来拍。
  // `requested` 也是队列的一部分：拍卖卡许下的那一槌还排着，就不算空。
  if (
    auction.standby.length === 0 &&
    auction.liquidation.length === 0 &&
    auction.requested === null
  ) {
    auction.resume = resumeOf(lot.gavel);
  }
  auction.lot = null;
}

/** 拍卖卡流拍：地主清空，建筑与等级保留（原版「地主清为 0、建筑保留」）。 */
function clearOwnerOnFailedCard(w: World, lot: Lot): void {
  if (lot.gavel.kind !== 'Card') return;
  const ledger = w.res(Auction).ledger;
  const entity = ledger.landEntity(lot.land);
  if (entity === undefined) return;
  const owner = w.get(entity, Owner);
  if (owner) owner.id = null;
}

/**
 * 维持这台机器：建场、把窗口挂到该出价的人身上、散场时把回合交回去。
 * 必须排在 `auctionMoveSystem` **之后**（同一条链）。
 */
export const auctionHoldSystem: SysFn = (w) => {
  const at = phase(w);
  if (at === 'Boot' || at === 'Over') return;
  const auction = w.res(Auction);
  // 机器空着才去找下一块 —— 一场没散就开第二场等于同时挂着两个 bidder。
  if (auction.lot === null) {
    const fresh = nextLot(w);
    if (fresh !== undefined) {
      w.send(Msg.AuctionStarted, {
        land: fresh.land,
        by: fresh.by() ?? null,
        seller: fresh.seller ?? null,
        opening: fresh.opening,
        step: fresh.step,
        bidders: fresh.pool.length,
      });
      auction.lot = fresh;
    }
  }
  if (auction.lot !== null) {
    const bidder = auction.lot.bidder();
    if (bidder !== undefined) w.res(PendingDecision).offer(bidder, { kind: 'Auction' });
    setPhase(w, 'WaitDecision');
    return;
  }
  const pending = w.res(PendingDecision);
  const active = pending.active();
  if (active !== undefined && active[1].kind === 'Auction') pending.clear();
  const resume = auction.resume;
  auction.resume = null;
  if (resume !== null) setPhase(w, resume);
};

/**
 * 下一场该开哪一块。三条来源按优先级：**拍卖卡许下的那一槌** → **排着队的下一块** →
 * **死者留下的一处新清算**（现选、现排队、再取第一块）。
 *
 * 开不成就跳过这一块而不是卡住整台机器 —— 「一块押着的地把一场清算永久停住」比它要防的
 * 那个错误难查得多。
 *
 * 但跳过不等于**一声不响地走掉**：整条队列都开不成时，没有人落槌，也就没人写 `resume`，
 * 回合会永远停在 `WaitDecision`。所以这里记下最后一块被跳过的来路，由它决定归还地址 ——
 * 机器拿了回合，就得自己交回去。
 */
function nextLot(w: World): Lot | undefined {
  const auction = w.res(Auction);
  const rules = w.res(GameRules);
  const order = w.res(TurnOrder);
  let dropped: Gavel | undefined;
  if (auction.requested !== null) {
    const listing = auction.requested;
    auction.requested = null;
    const opened = openLot(auction.ledger, order, rules, listing);
    if ('lot' in opened) return opened.lot;
    dropped = listing.gavel;
  }
  // 死者留下的整处清算：现选几块排进队（一次一处，两处破产先拍完这一处）
  if (auction.standby.length === 0 && auction.liquidation.length > 0) {
    const plan = auction.liquidation.shift()!;
    for (const land of pickLots(w.res(Rng), plan.plots, rules.liquidationLots)) {
      auction.standby.push({ land, gavel: { kind: 'Liquidation', dead: plan.dead } });
    }
  }
  while (auction.standby.length > 0) {
    const listing = auction.standby.shift()!;
    const opened = openLot(auction.ledger, order, rules, listing);
    if ('lot' in opened) return opened.lot;
    dropped = listing.gavel;
  }
  if (dropped !== undefined) auction.resume = resumeOf(dropped);
  return undefined;
}

/**
 * 从死者的地产里抽最多 `count` 块，**不放回**，并按原序交回去。
 *
 * 抽法走拍卖子流：「这一局进过几次店」不该改变谁的地被拍。
 * 按原序交回去是为了让「哪一块排第一」只由种子决定，不随插入顺序抖。
 */
export function pickLots(rng: Rng, plots: LandId[], count: number): LandId[] {
  const want = Math.min(count, plots.length);
  const free = plots.map((_, i) => i);
  const taken: number[] = [];
  for (let i = 0; i < want; i++) {
    if (free.length === 0) break;
    const at = rng.pickAuction(0, free.length - 1);
    taken.push(free[at]!);
    // `Vec::swap_remove` 的替身：抽中的坑用队尾填上。用 splice 会保留相对次序，
    // 同一串随机数就会抽出不同的地 —— 这里是逐位对拍的一部分，不是风格选择。
    free[at] = free[free.length - 1]!;
    free.pop();
  }
  taken.sort((a, b) => a - b);
  return taken.map((i) => plots[i]!);
}
