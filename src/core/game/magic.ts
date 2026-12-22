/**
 * 魔法屋（P13 / P13c / P2-11）：女巫给一个**摇出来的**目标组，玩家盲选一道法术。
 *
 * 形状与 `magic.rs` 一一对应：
 * - 踩到魔法屋 → 摇目标组、筛人、写草稿 → 直接开「法术」那一屏（没有「选条件」这一步）；
 * - 名单只活在 `MagicRitual` 里，不上屏；揭晓交给 `MagicCast` / `MagicBlocked`；
 * - 12 道里只有坐牢/住院构造「事」过被动门，停留/转向直接写状态，其余八道走 `castStep`；
 * - 神明（大福神/大衰神）不改变女巫的结果与天数 —— 它豁免的是厄运，女巫的法术不是厄运。
 *
 * **P2-11 按原版 06 §6 换口径**：
 * - 目标组从 11 条换成原版的 **12 组**（表序 = 原版编号 0..11），摇法是 `rand()%12`、
 *   筛空就重摇；0..5 组取最大值（**并列全选**），6..11 组是全体符合者；
 * - 电脑选法换成原版：自己在名单里 → 固定 6 号「得一张卡片」；否则 `rand()%11`
 *   （抽到 6 改 7）—— 6、11 号电脑永不选，7 号概率约 2/11；
 * - 十二道法术按原版编号排列，效果逐条照 06 §6.2（变卖卡片是**原价全额**，
 *   变卖道具先把交通工具折成道具，「空闲」是 5/7/9/11 号的前置条件）。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { Auction, canOpen, type Gavel } from './auction';
import { ItemCards } from './cards';
import { Possession } from './gods';
import { drawCardFromPool, gainCard, Hand } from './hand';
import { ITEM_PRICE, Inventory, returnToolToPool } from './items';
import { Landing } from './landing';
import { Msg } from './msgs';
import { newJob, submitJob, type Step, type Tail } from './passive';
import { PendingDecision } from './pending';
import { Detention, Gender, Mount, TokenPosition } from './player';
import { setPhase } from './phase';
import { Ledger } from './settle';

// ===== 12 个目标组 =====

/**
 * 女巫给的目标组（原版 06 §6.1 的表 0..11）。
 *
 * **表序就是原版编号**：`MAGIC_FILTERS[n]` = 原版 n 号组，`MAGIC_SPELLS[n]` = 原版 n 号法术。
 * 顺序是数据不是排版 —— 电脑选法按编号抽，重排这张表就等于改了玩法。
 *
 * **玩家不能指定具体人** —— 指定人会让「害人」变成一次查名操作，组别把它变成一次博弈
 * （「现金最多」在通胀局里未必是最富的那位）。
 */
export type MagicFilter =
  /** 0 资产最多 */
  | 'TopWealth'
  /** 1 土地最多（地块加设施的块数） */
  | 'TopLands'
  /** 2 房屋最多（有房的块数） */
  | 'TopHouses'
  /** 3 现金最多 */
  | 'TopCash'
  /** 4 存款最多 */
  | 'TopDeposit'
  /** 5 点券最多 */
  | 'TopPoints'
  /** 6 步行者 */
  | 'Walker'
  /** 7 骑机车者 */
  | 'OnBike'
  /** 8 开汽车者 */
  | 'OnCar'
  /** 9 有神附身者 */
  | 'Possessed'
  /** 10 所有男性 */
  | 'AllBoys'
  /** 11 所有女性 */
  | 'AllGirls';

export const MAGIC_FILTERS: readonly MagicFilter[] = [
  'TopWealth',
  'TopLands',
  'TopHouses',
  'TopCash',
  'TopDeposit',
  'TopPoints',
  'Walker',
  'OnBike',
  'OnCar',
  'Possessed',
  'AllBoys',
  'AllGirls',
];

export const MAGIC_FILTER_LABEL: Record<MagicFilter, string> = {
  TopWealth: '资产最多',
  TopLands: '土地最多',
  TopHouses: '房屋最多',
  TopCash: '现金最多',
  TopDeposit: '存款最多',
  TopPoints: '点券最多',
  Walker: '步行的人',
  OnBike: '骑机车的人',
  OnCar: '开汽车的人',
  Possessed: '有神附身的人',
  AllBoys: '所有男性',
  AllGirls: '所有女性',
};

/** 目标组总数（原版 `rand()%12`）。 */
export const MAGIC_GROUP_COUNT = 12;

/**
 * 摇一个目标组编号（0..11）。原版是**均匀**的 `rand()%12`（06 §6.1 步骤 1）。
 *
 * 每一试都消耗一次 `pickMagic`，所以同种子同序列 —— 重摇也在同一条流上。
 */
export function drawGroup(rng: Rng): MagicFilter {
  return MAGIC_FILTERS[rng.pickMagic(0, MAGIC_GROUP_COUNT - 1)]!;
}

/**
 * 重摇的上限。原版是「直到名单非空」的死循环，本作留一个上限：
 * 12 组里 6..11 组可能筛空（例如全场没有骑机车的人），0..5 组取最大值后必非空
 * （初值 0 时全为 0 就算并列全选），所以 32 试足够走完。
 */
export const DRAW_TRIES = 32;

/** 开发/测试用的组别钉（`NM_MAGIC=<组别>` 的替身）：规则层只读这份资源。 */
export class MagicFilterOverride {
  constructor(public value: MagicFilter | null = null) {}
}

/**
 * 一场法事的草稿：**摇出来的**组别与它筛出的人。
 *
 * 与法术窗口同生同灭（施法完成或离场即清）。它是**资源**而不是 Pending 的字段 ——
 * Pending 装不下一个数组，而「筛出了谁」是施法结算要读的事实。
 * 名单**不上屏**：玩家看得见组别，看不见谁在名单里。
 */
export class MagicRitual {
  draft: [MagicFilter, Entity[]] | null = null;
}

/**
 * 摇一条**此刻筛得出人**的组别；每一试都消耗一次 `pickMagic`，所以同种子同序列。
 *
 * 原版是死循环（`rand()%12` 到名单非空为止），本作留 `DRAW_TRIES` 上限兜底。
 */
export function drawFilter(
  w: World,
  rng: Rng,
  pinned: MagicFilter | null,
): [MagicFilter, Entity[]] {
  if (pinned !== null) return [pinned, filterTargets(w, pinned)];
  for (let i = 0; i < DRAW_TRIES; i++) {
    const filter = drawGroup(rng);
    const found = filterTargets(w, filter);
    if (found.length > 0) return [filter, found];
  }  // 32 次都筛不出人：把最后一次的结果交回去，调用侧的空名单收尾分支接住它
  // （而不是在这里替玩家挑一条「一定有人」的组别 —— 那等于替他施法）
  const filter = drawGroup(rng);
  return [filter, filterTargets(w, filter)];
}

/**
 * 按组别筛人。名单只含**未破产玩家**（`ledger.solvent()` 的顺序 = 生成序 = 回合序）；
 * 恶人没有 `PlayerTag`，天然不在名单。
 *
 * 0..5 组是「最多」一族：取最大值（**初值 0**）、**并列的全部入选**（06 §6.1）。
 * 6..11 组是全体符合者。
 */
export function filterTargets(w: World, filter: MagicFilter): Entity[] {
  const ledger = w.res(Ledger);
  const everyone = ledger.solvent().map(([e]) => e);
  switch (filter) {
    case 'TopWealth':
      return topBy(everyone, (e) => wealthOf(w, e));
    case 'TopLands':
      return topBy(everyone, (e) => ledger.landCountOf(e));
    case 'TopHouses':
      return topBy(everyone, (e) => ledger.houseCountOf(e));
    case 'TopCash':
      return topBy(everyone, (e) => ledger.balance(e));
    case 'TopDeposit':
      return topBy(everyone, (e) => ledger.bankOf(e).deposit);
    case 'TopPoints':
      return topBy(everyone, (e) => ledger.points(e));
    case 'Walker':
      return everyone.filter((e) => mountOf(w, e) === 'Foot');
    case 'OnBike':
      return everyone.filter((e) => mountOf(w, e) === 'Bike');
    case 'OnCar':
      return everyone.filter((e) => mountOf(w, e) === 'Car');
    case 'Possessed':
      return everyone.filter((e) => w.has(e, Possession));
    case 'AllBoys':
      return everyone.filter((e) => w.get(e, Gender)?.value === 'Male');
    case 'AllGirls':
      return everyone.filter((e) => w.get(e, Gender)?.value === 'Female');
    default: {
      const never: never = filter;
      throw new Error(`unknown magic filter ${String(never)}`);
    }
  }
}

/** 他此刻骑着什么（没有载具组件 = 步行）。 */
export function mountOf(w: World, who: Entity): 'Foot' | 'Bike' | 'Car' {
  return w.get(who, Mount)?.value ?? 'Foot';
}

/**
 * 「最多」那一族的公共形状：取最大值（**初值 0**），**并列的全部入选**（06 §6.1）。
 *
 * 初值 0 是原版的写法：全都拿 0 分时，人人都是「最多」，于是这组会选中所有人；
 * 全场都是负数（欠债）时最大仍是 0，谁也不等於 0 → 空名单 → 摇组重摇。
 */
export function topBy(rows: readonly Entity[], value: (e: Entity) => number): Entity[] {
  let best = 0;
  for (const e of rows) best = Math.max(best, value(e));
  return rows.filter((e) => value(e) === best);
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
 * 十二种法术（原版 06 §6.2 的表 0..11）。
 *
 * **表序 = 原版编号**：`MAGIC_SPELLS[n]` 就是原版 n 号法术（电脑按编号抽，别重排）。
 *
 * 「作用对象」分两族：人（得卡/存现金/抽命运/变卖卡/变卖道具/坐牢/住院/停留/转向）与
 * 他脚下的地（加盖/拆除/拍卖）。穷尽表把每一条接的出口写死，加第十三种时编译器会来问。
 */
export type MagicSpell =
  /** 0 变卖所有卡片（原价全额） */
  | 'SellCards'
  /** 1 抽取命运三张 */
  | 'DrawFate'
  /** 2 立刻坐牢三天 */
  | 'Jail'
  /** 3 原地停留一回合 */
  | 'Stay'
  /** 4 存入所有现金 */
  | 'BankCash'
  /** 5 就地加盖房屋（要求空闲） */
  | 'BuildHere'
  /** 6 得一张卡片 */
  | 'GainCard'
  /** 7 向后转（要求空闲） */
  | 'TurnBack'
  /** 8 变卖所有道具（交通工具先折成道具） */
  | 'SellItems'
  /** 9 就地拆除房屋（要求空闲） */
  | 'Demolish'
  /** 10 住院检查三天 */
  | 'Hospital'
  /** 11 拍卖当格土地（要求空闲） */
  | 'AuctionHere';

export const MAGIC_SPELLS: readonly MagicSpell[] = [
  'SellCards',
  'DrawFate',
  'Jail',
  'Stay',
  'BankCash',
  'BuildHere',
  'GainCard',
  'TurnBack',
  'SellItems',
  'Demolish',
  'Hospital',
  'AuctionHere',
];

export const MAGIC_SPELL_LABEL: Record<MagicSpell, string> = {
  SellCards: '变卖所有卡片',
  DrawFate: '抽命运 3 张',
  Jail: '坐牢 3 天',
  Stay: '原地停留',
  BankCash: '存现金',
  BuildHere: '就地加盖',
  GainCard: '得一张卡',
  TurnBack: '向后转',
  SellItems: '变卖所有道具',
  Demolish: '就地拆除',
  Hospital: '住院 3 天',
  AuctionHere: '拍卖当格土地',
};

/** 这一条落到人头上是什么。与卡面 `desc` 同一条分工：文案在规则层，面板只念。 */
export const MAGIC_SPELL_DESC: Record<MagicSpell, string> = {
  SellCards: '手牌全部按原价换成点券，一张不剩',
  DrawFate: '当场连抽三张命运牌，每张照常结算（神明的修正吃得到）',
  Jail: '把他关进监狱 3 回合 —— 十二道里两道挡得住的之一（免罪卡）',
  Stay: '轮到他时那一回合走不了（人还在场上，地照收租）',
  BankCash: '他身上的现金全部转进存款（防抢，也防自己的手痒）',
  BuildHere: '他脚下那一格免费升一层，不管那块地是谁的',
  GainCard: '从货架上摸一张道具卡进手牌（满了挤掉最前面那张）',
  TurnBack: '他掉头，沿同一圈倒着走（再施一次就转回来）',
  SellItems: '交通工具先折成道具，连同道具栏全部按标价换成点券；人改为步行',
  Demolish: '他脚下那栋楼降一层，地还是他的',
  Hospital: '送他去医院 3 回合，期间他的地不收租（免罪卡挡得住）',
  AuctionHere: '他脚下那块地当场挂拍，成交款付给他，流拍时地主照旧',
};

/** 女巫判 3 天：PLAN §三 的原文（坐牢 3／住院 3）。卡面的天数在卡上，这里的天数在这张表上。 */
export const MAGIC_DAYS = 3;

/**
 * 原版的「空闲」：旅馆、消失、坐牢、住院天数全为 0（06 §6.2 的前置条件）。
 *
 * 本作没有「旅馆天数」「消失天数」这两种玩家状态，剩下两种就是拘留 ——
 * 有拘留（坐牢/住院/出远门）就不空闲。5/7/9/11 号四道问的就是它。
 */
export function isIdle(w: World, who: Entity): boolean {
  return w.get(who, Detention) === undefined;
}

/**
 * 电脑选法（06 §6.1 步骤 2）：
 *
 * - **自己在名单里** → 固定 6 号「得一张卡片」（自己挨这一道，先抓张牌）；
 * - **否则** → `e = rand()%11`，抽到 6 改 7 —— 于是 6 号与 11 号电脑永不选，
 *   7 号的概率约 2/11。
 *
 * `inList` 由调用方回答（AI 只问「我在不在名单里」，不问别人在不在）。
 */
export function computerSpell(rng: Rng, inList: boolean): MagicSpell {
  if (inList) return 'GainCard';
  const e = rng.pickMagic(0, 10);
  return MAGIC_SPELLS[e === 6 ? 7 : e]!;
}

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

/** 踩格那一段：摇组别、筛人、写草稿、直接开「法术」那一屏。**不交还回合**。 */
export const settleMagicLandingSystem: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Magic') return;
  const pinned = w.tryRes(MagicFilterOverride)?.value ?? null;
  const [filter, found] = drawFilter(w, w.res(Rng), pinned);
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
 *
 * 前置条件不满足就**静默跳过**（06 §6.1 步骤 3）：返回 `false`，这一位不进 `MagicCast.targets`。
 */
export function castStep(w: World, spell: MagicSpell, target: Entity): boolean {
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
      // 发的是**道具卡**（货架那一副），按牌池剩余数加权；取数走专用子流，不碰牌堆序
      const rng = w.res(Rng);
      const def = drawCardFromPool(w, (lo, hi) => rng.pickMagic(lo, hi));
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
      // 原价全额（06 §6.2 的 0 号）：不是百货的九折回收价
      let earned = 0;
      for (const id of hand.cards) {
        earned += set.find(id)?.costPoints ?? 0;
      }
      hand.cards.length = 0;
      if (earned > 0) ledger.awardPoints(target, earned);
      return true;
    }
    case 'SellItems': {
      const inventory = w.get(target, Inventory);
      if (!inventory) return false;
      const rows = inventory.clearAll();
      // 交通工具先折成道具（06 §6.2 的 8 号），再连同道具一起按标价全额折成点券；
      // 人因此改为步行（骰子 1 颗）。车折成的道具同样还池 —— 守恒不因变卖破例。
      const mount = w.get(target, Mount);
      if (mount && mount.value !== 'Foot') {
        rows.push([mount.value === 'Bike' ? 'Motorbike' : 'Car', 1]);
        mount.value = 'Foot';
        w.send(Msg.MountChanged, { player: target, mount: 'Foot' });
      }
      if (rows.length === 0) return false;
      // 按标价全额 —— 变卖不是折扣柜台，女巫不抽成
      let earned = 0;
      for (const [kind, count] of rows) {
        earned += ITEM_PRICE[kind] * count;
        returnToolToPool(w, kind, count);
      }
      if (earned > 0) ledger.awardPoints(target, earned);
      return true;
    }
    case 'BuildHere': {
      if (!isIdle(w, target)) return false;
      const land = landUnder(w, target);
      return land !== undefined && ledger.upgradeWitch(land) !== undefined;
    }
    case 'Demolish': {
      if (!isIdle(w, target)) return false;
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
      if (!isIdle(w, target)) return false;
      const land = landUnder(w, target);
      if (land === undefined) return false;
      // 款项付给**站在格上的那个人**（原版 06 §6.2 的 11 号），不是施法者；
      // 流拍时地主照旧（拍卖卡的「流拍清地主」不适用于这一槌）。
      const hammer: Gavel = { kind: 'Witch', receiver: target };
      // 与拍卖机同一道闸门：不问的话，顶栏会说「挂上拍卖台」而机器悄悄丢掉这一槌
      if (canOpen(ledger, land, hammer) !== undefined) return false;
      w.res(Auction).requested = { land, gavel: hammer };
      return true;
    }
    default: {
      const never: never = spell;
      throw new Error(`unknown magic spell ${String(never)}`);
    }
  }
}
