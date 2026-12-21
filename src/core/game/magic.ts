/**
 * 魔法屋（P13 / P13c）：女巫给一条**摇出来的**条件，玩家盲选一道法术。
 *
 * 形状与 `magic.rs` 一一对应：
 * - 踩到魔法屋 → 摇条件、筛人、写草稿 → 直接开「法术」那一屏（没有「选条件」这一步）；
 * - 名单只活在 `MagicRitual` 里，不上屏；揭晓交给 `MagicCast` / `MagicBlocked`；
 * - 12 道里只有坐牢/住院构造「事」过被动门，停留/转向直接写状态，其余八道走 `castStep`；
 * - 神明（大福神/大衰神）不改变女巫的结果与天数 —— 它豁免的是厄运，女巫的法术不是厄运。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { Auction, canOpen, type Gavel } from './auction';
import { ItemCards } from './cards';
import { Possession } from './gods';
import { gainCard, Hand } from './hand';
import { ITEM_PRICE, Inventory, returnToolToPool } from './items';
import { Landing } from './landing';
import { Msg } from './msgs';
import { TurnOrder } from './order';
import { newJob, submitJob, type Step, type Tail } from './passive';
import { PendingDecision } from './pending';
import { Gender, Mount, TokenPosition } from './player';
import { setPhase } from './phase';
import { Ledger } from './settle';

// ===== 11 条条件 =====

/**
 * 女巫给的条件（P13，PLAN §三 那一行的 11 种）。
 *
 * **玩家不能指定具体人** —— 指定人会让「害人」变成一次查名操作，条件把它变成一次博弈
 * （「现金最多」在通胀局里未必是最富的那位）。
 */
export type MagicFilter =
  | 'Walker'
  | 'TopDeposit'
  | 'AllGirls'
  | 'AllBoys'
  | 'OnBike'
  | 'OnCar'
  | 'TopPoints'
  | 'TopLands'
  | 'TopCash'
  | 'Possessed'
  | 'TopWealth';

export const MAGIC_FILTERS: readonly MagicFilter[] = [
  'Walker',
  'TopDeposit',
  'AllGirls',
  'AllBoys',
  'OnBike',
  'OnCar',
  'TopPoints',
  'TopLands',
  'TopCash',
  'Possessed',
  'TopWealth',
];

export const MAGIC_FILTER_LABEL: Record<MagicFilter, string> = {
  Walker: '走路的人',
  TopDeposit: '存款最多',
  AllGirls: '所有女生',
  AllBoys: '所有男生',
  OnBike: '开机车',
  OnCar: '开汽车',
  TopPoints: '点券最多',
  TopLands: '土地最多',
  TopCash: '现金最多',
  Possessed: '神灵附身',
  TopWealth: '财产最多',
};

/**
 * 摇条件的权重（P13c）。**「走路的人」降权**：它恒等于施法者自己，留它是为了
 * 「偶尔真抽到自己」那一格荒诞感，但它不该与其他条等权。
 *
 * 表序就是累计区间序，所以这张表**必须与 `MAGIC_FILTERS` 同宽同集** ——
 * 漏一条不会编译失败，症状只会是「那条条件永远摇不出来」（有用例逐条比对）。
 */
export const FILTER_WEIGHTS: readonly (readonly [MagicFilter, number])[] = [
  ['Walker', 1],
  ['TopDeposit', 2],
  ['AllGirls', 2],
  ['AllBoys', 2],
  ['OnBike', 2],
  ['OnCar', 2],
  ['TopPoints', 2],
  ['TopLands', 2],
  ['TopCash', 2],
  ['Possessed', 2],
  ['TopWealth', 2],
];

/** 权重总和（1 + 10×2 = 21）。抽数落在 `1..=TOTAL_WEIGHT`，按累计区间选条件。 */
export const TOTAL_WEIGHT = 21;

/**
 * 重摇的上限。**逻辑上碰不到**：`Walker` 恒筛出施法者自己。
 * 写这个数是为了让「以后有人把走路的人从权重表里删掉」变成一次**落空**而不是一局卡死。
 */
export const DRAW_TRIES = 32;

/** 开发/测试用的条件钉（`NM_MAGIC=<条件>` 的替身）：规则层只读这份资源。 */
export class MagicFilterOverride {
  constructor(public value: MagicFilter | null = null) {}
}

/**
 * 一场法事的草稿：**摇出来的**条件与它筛出的人。
 *
 * 与法术窗口同生同灭（施法完成或离场即清）。它是**资源**而不是 Pending 的字段 ——
 * Pending 装不下一个数组，而「筛出了谁」是施法结算要读的事实。
 * 名单**不上屏**：玩家看得见条件，看不见谁在名单里。
 */
export class MagicRitual {
  draft: [MagicFilter, Entity[]] | null = null;
}

/** 按 `FILTER_WEIGHTS` 抽一条条件（累计区间，一次取数定完 11 格）。 */
export function weightedFilter(rng: Rng): MagicFilter {
  const roll = rng.pickMagic(1, TOTAL_WEIGHT);
  let acc = 0;
  for (const [filter, weight] of FILTER_WEIGHTS) {
    acc += weight;
    if (roll <= acc) return filter;
  }
  // 走到这里说明权重表与总和漂了（抽数落在所有区间之外）。静默返回第一条就是替玩家改结果。
  console.warn(`魔法屋的权重表与总和 ${TOTAL_WEIGHT} 不一致，回落到第一条条件`);
  return FILTER_WEIGHTS[0]![0];
}

/** 摇一条**此刻筛得出人**的条件；每一试都消耗一次 `pickMagic`，所以同种子同序列。 */
export function drawFilter(
  w: World,
  rng: Rng,
  current: Entity,
  pinned: MagicFilter | null,
): [MagicFilter, Entity[]] {
  if (pinned !== null) return [pinned, filterTargets(w, pinned, current)];
  for (let i = 0; i < DRAW_TRIES; i++) {
    const filter = weightedFilter(rng);
    const found = filterTargets(w, filter, current);
    if (found.length > 0) return [filter, found];
  }  // 32 次都筛不出人：把最后一次的结果交回去，调用侧的空名单收尾分支接住它
  // （而不是在这里替玩家挑一条「一定有人」的条件 —— 那等于替他施法）
  const filter = weightedFilter(rng);
  return [filter, filterTargets(w, filter, current)];
}

/**
 * 按条件筛人。名单只含**未破产玩家**（`ledger.solvent()` 的顺序 = 生成序 = 回合序）；
 * 恶人没有 `PlayerTag`，天然不在名单。
 *
 * 「最多」一族并列取**先出现者**：永远有答案，没有并列抽签（那会把随机副作用塞进纯判据）。
 */
export function filterTargets(w: World, filter: MagicFilter, current: Entity): Entity[] {
  const ledger = w.res(Ledger);
  const everyone = ledger.solvent().map(([e]) => e);
  switch (filter) {
    case 'Walker':
      return [current];
    case 'TopDeposit':
      return topBy(everyone, (e) => ledger.bankOf(e).deposit);
    case 'TopCash':
      return topBy(everyone, (e) => ledger.balance(e));
    case 'TopPoints':
      return topBy(everyone, (e) => ledger.points(e));
    case 'TopLands':
      return topBy(everyone, (e) => ledger.landCountOf(e));
    case 'TopWealth':
      return topBy(everyone, (e) => wealthOf(w, e));
    case 'AllGirls':
      return everyone.filter((e) => w.get(e, Gender)?.value === 'Female');
    case 'AllBoys':
      return everyone.filter((e) => w.get(e, Gender)?.value === 'Male');
    case 'OnBike':
      return everyone.filter((e) => w.get(e, Mount)?.value === 'Bike');
    case 'OnCar':
      return everyone.filter((e) => w.get(e, Mount)?.value === 'Car');
    case 'Possessed':
      return everyone.filter((e) => w.has(e, Possession));
    default: {
      const never: never = filter;
      throw new Error(`unknown magic filter ${String(never)}`);
    }
  }
}

/** 「最多」那一族的公共形状：取最大，并列取**先出现的**。0 也是合法答案。 */
export function topBy(rows: readonly Entity[], value: (e: Entity) => number): Entity[] {
  let best: [number, Entity] | null = null;
  for (const e of rows) {
    const v = value(e);
    if (best === null || v > best[0]) best = [v, e];
  }
  return best === null ? [] : [best[1]];
}

/**
 * 单人财富：现金 + 存款 − 贷款 − 融资债 + 持股现值 + 名下地的现值。
 *
 * 「地的现值」走 `marketValue`（与拍卖起拍同一个数）。`financing` 是欠银行保险的
 * 那笔（P10d②），与贷款同侧扣 —— 女巫眼里的「最有钱」不该把挪用来的钱算成净资产。
 */
export function wealthOf(w: World, who: Entity): number {
  const ledger = w.res(Ledger);
  const bank = ledger.bankOf(who);
  let worth = ledger.balance(who) + bank.deposit - bank.loan - bank.financing;
  for (const land of ledger.ownedLands(who)) worth += ledger.marketValue(land) ?? 0;
  for (const [id, shares] of ledger.holdingsOf(who)) {
    worth += Math.trunc(ledger.stockPrice(id)) * shares;
  }
  return worth;
}

// ===== 12 道法术 =====

/**
 * 十二种法术（P13，PLAN §三 那一行的 12 种）。
 *
 * 「作用对象」分两族：人（得卡/存现金/抽命运/变卖卡/变卖道具/坐牢/住院/停留/转向）与
 * 他脚下的地（加盖/拆除/拍卖）。穷尽表把每一条接的出口写死，加第十三种时编译器会来问。
 */
export type MagicSpell =
  | 'GainCard'
  | 'BuildHere'
  | 'BankCash'
  | 'DrawFate'
  | 'SellCards'
  | 'SellItems'
  | 'Jail'
  | 'Hospital'
  | 'Stay'
  | 'Demolish'
  | 'TurnBack'
  | 'AuctionHere';

export const MAGIC_SPELLS: readonly MagicSpell[] = [
  'GainCard',
  'BuildHere',
  'BankCash',
  'DrawFate',
  'SellCards',
  'SellItems',
  'Jail',
  'Hospital',
  'Stay',
  'Demolish',
  'TurnBack',
  'AuctionHere',
];

export const MAGIC_SPELL_LABEL: Record<MagicSpell, string> = {
  GainCard: '得一张卡',
  BuildHere: '就地加盖',
  BankCash: '存现金',
  DrawFate: '抽命运 3 张',
  SellCards: '变卖所有卡',
  SellItems: '变卖所有道具',
  Jail: '坐牢 3 天',
  Hospital: '住院 3 天',
  Stay: '原地停留',
  Demolish: '就地拆除',
  TurnBack: '向后转',
  AuctionHere: '拍卖当格土地',
};

/** 这一条落到人头上是什么。与卡面 `desc` 同一条分工：文案在规则层，面板只念。 */
export const MAGIC_SPELL_DESC: Record<MagicSpell, string> = {
  GainCard: '从货架上摸一张道具卡进手牌（满了挤掉最前面那张）',
  BuildHere: '他脚下那一格免费升一层，不管那块地是谁的',
  BankCash: '他身上的现金全部转进存款（防抢，也防自己的手痒）',
  DrawFate: '当场连抽三张命运牌，每张照常结算（神明的修正吃得到）',
  SellCards: '手牌全部按九折换成点券，一张不剩',
  SellItems: '道具栏全部按标价换成点券，一件不剩',
  Jail: '把他关进监狱 3 回合 —— 十二道里两道挡得住的之一（免罪卡）',
  Hospital: '送他去医院 3 回合，期间他的地不收租（免罪卡挡得住）',
  Stay: '轮到他时那一回合走不了（人还在场上，地照收租）',
  Demolish: '他脚下那栋楼降一层，地还是他的',
  TurnBack: '他掉头，沿同一圈倒着走（再施一次就转回来）',
  AuctionHere: '他脚下那块地当场挂拍，起拍是它此刻的身价',
};

/** 女巫判 3 天：PLAN §三 的原文（坐牢 3／住院 3）。卡面的天数在卡上，这里的天数在这张表上。 */
export const MAGIC_DAYS = 3;

/** 一道法术在门里是几行条目：只有「抽命运 3 张」是三条，其余一条。 */
export function stepsOf(spell: MagicSpell): Step[] {
  if (spell === 'DrawFate') return [{ kind: 'FateDraw' }, { kind: 'FateDraw' }, { kind: 'FateDraw' }];
  return [{ kind: 'Spell', spell }];
}

/** 他脚下那一格绑定的地。三条地法术共用这一个读数。 */
export function landUnder(w: World, target: Entity): number | undefined {
  const pos = w.get(target, TokenPosition);
  if (!pos) return undefined;
  return w.res(ActiveBoard).def.tile(pos.tile)?.landId;
}

/** 踩格那一段：摇条件、筛人、写草稿、直接开「法术」那一屏。**不交还回合**。 */
export const settleMagicLandingSystem: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Magic') return;
  const current = w.res(TurnOrder).current() ?? landing.player;
  const pinned = w.tryRes(MagicFilterOverride)?.value ?? null;
  const [filter, found] = drawFilter(w, w.res(Rng), current, pinned);
  w.res(MagicRitual).draft = [filter, found];
  w.res(PendingDecision).offer(landing.player, { kind: 'MagicSpell', filter });
  w.send(Msg.MagicOffered, { player: landing.player });
};

/**
 * 施法那一步：把这道法术**整份交给门**，然后收掉自己的窗口与草稿。
 *
 * 交还回合由门的收尾（`finishWitch`）做 —— 「谁清窗口谁交回合」；拍卖成交时门不交，
 * 由拍卖机接管这一回合。
 */
export const magicSpellSystem: SysFn = (w, rt) => {
  const pending = w.res(PendingDecision);
  const ritual = w.res(MagicRitual);
  const active = pending.active();
  if (!active || active[1].kind !== 'MagicSpell') {
    // 草稿与法术窗口同生同灭：玩家按「离开」时只收窗口，草稿必须跟着走
    if (ritual.draft !== null) ritual.draft = null;
    return;
  }
  const [asked] = active;
  let answer: MagicSpell | undefined;
  for (const p of rt.read(Msg.MagicSpellPicked)) {
    if (p.player === asked) answer = p.spell;
  }
  if (answer === undefined) return;
  if (ritual.draft === null) {
    // 草稿与窗口分叉了（不该发生）。窗口照关，法术不施；谁清窗口谁交回合
    console.warn('魔法屋的草稿没了，法术落空');
    pending.clear();
    setPhase(w, 'TurnEnd');
    return;
  }
  const [, wanted] = ritual.draft;
  // 草稿与名单一次消耗掉：门里那份 `Witch` 尾巴现在是「还剩谁」的唯一记录
  ritual.draft = null;
  pending.clear();
  if (wanted.length === 0) {
    // 生产路径摇不出空名单（drawFilter 会重摇），这一格只有钉住条件时才走得到；
    // 落空仍然是一次有凭据的法事：空名单、MagicCast 照发、回合交还照走（坑 38）
    finishWitch(w, asked, answer, [], []);
    return;
  }
  const first = wanted[0]!;
  const waiting = wanted.slice(1);
  const source = `女巫「${MAGIC_SPELL_LABEL[answer]}」`;
  const tail: Tail = { kind: 'Witch', caster: asked, spell: answer, hit: [], blocked: [], waiting };
  submitJob(
    w,
    newJob(first, stepsOf(answer), source, null, tail, { kind: 'Card', founder: asked }),
  );
};

/**
 * 施法完成：落槌名单与「被挡掉的那几位」各自成凭据，然后交还回合。
 *
 * `AuctionHere` 把回合**押给了拍卖机**：这里若也写 `TurnEnd`，同一回合就有两处各写一个
 * 下一状态（坑 37）。落空（`hit` 为空）不算押出去，仍由这里交回合。
 */
export function finishWitch(
  w: World,
  caster: Entity,
  spell: MagicSpell,
  hit: Entity[],
  blocked: Entity[],
): void {
  for (const victim of blocked) w.send(Msg.MagicBlocked, { player: caster, spell, victim });
  const handedToAuction = spell === 'AuctionHere' && hit.length > 0;
  w.send(Msg.MagicCast, { player: caster, spell, targets: hit });
  if (!handedToAuction) setPhase(w, 'TurnEnd');
}

/**
 * 把一道**不需要问人**的法术落到一个人头上。返回 `true` = 生效了（进 `MagicCast.targets`）。
 *
 * 坐牢/住院/停留/转向四条在 `passive.affairOf` 里就被截成「事」，走不到这里；
 * 剩下这些改的是钱、资产或手牌 —— 「十二条里只有两条挡得住」由类型说，而不是这里的一条 `if`。
 */
export function castStep(w: World, spell: MagicSpell, target: Entity, gavel: Gavel): boolean {
  const ledger = w.res(Ledger);
  switch (spell) {
    case 'Jail':
    case 'Hospital':
    case 'Stay':
    case 'TurnBack':
      // 那四条归门管。走到这里只可能是两张表分叉了 —— 宁可响一声，也不要替门把那一问吞掉
      console.warn('门里那四条法术走进了「不问人」那一条路（affairOf 与这里分叉了）');
      return false;
    case 'DrawFate':
      console.warn('「抽命运 3 张」的条目应该是 FateDraw（stepsOf 与这里分叉了）');
      return false;
    case 'GainCard': {
      // 发的是**道具卡**（货架那一副）；下标走专用子流：这一局施过几次法不该改变牌堆序
      const set = w.res(ItemCards).set;
      const count = set.cards.length;
      if (count === 0) return false;
      const def = set.card(w.res(Rng).pickMagic(0, count - 1));
      if (!def) return false;
      if (!w.has(target, Hand)) return false;
      gainCard(w, target, def.id);
      return true;
    }
    case 'BankCash':
      return ledger.bankAllCash(target) > 0;
    case 'SellCards': {
      const hand = w.get(target, Hand);
      if (!hand || hand.cards.length === 0) return false;
      const set = w.res(ItemCards).set;
      // 价与卖回百货同一条式子（9 折）：售价从同一副池的定义里读
      let earned = 0;
      for (const id of hand.cards) {
        const price = set.find(id)?.costPoints ?? 0;
        earned += Math.floor((price * 90) / 100);
      }
      hand.cards.length = 0;
      if (earned > 0) ledger.awardPoints(target, earned);
      return true;
    }
    case 'SellItems': {
      const inventory = w.get(target, Inventory);
      if (!inventory) return false;
      const rows = inventory.clearAll();
      if (rows.length === 0) return false;
      // 按研究所标价全额 —— 变卖不是折扣柜台，女巫不抽成
      let earned = 0;
      for (const [kind, count] of rows) {
        earned += ITEM_PRICE[kind] * count;
        returnToolToPool(w, kind, count);
      }
      if (earned > 0) ledger.awardPoints(target, earned);
      return true;
    }
    case 'BuildHere': {
      const land = landUnder(w, target);
      return land !== undefined && ledger.upgradeWitch(land) !== undefined;
    }
    case 'Demolish': {
      const land = landUnder(w, target);
      if (land === undefined) return false;
      const before = ledger.view(land)?.level;
      const tally = ledger.damageLands([land], { kind: 'Degrade', levels: 1 });
      const now = ledger.view(land)?.level;
      // 「生效」按**层数真的少了一层**判，不按 `tally.hit`：hit 数的是范围盖到几块地，
      // 空地也会被算一次命中 —— 拿它当答案，顶栏会对一块空地念出「拆掉了她的楼」
      return tally.hit > 0 && before !== undefined && now !== undefined && now < before;
    }
    case 'AuctionHere': {
      const land = landUnder(w, target);
      if (land === undefined) return false;
      // 与拍卖机同一道闸门：不问的话，顶栏会说「挂上拍卖台」而机器悄悄丢掉这一槌
      if (canOpen(ledger, land, gavel) !== undefined) return false;
      w.res(Auction).requested = { land, gavel };
      return true;
    }
    default: {
      const never: never = spell;
      throw new Error(`unknown magic spell ${String(never)}`);
    }
  }
}
