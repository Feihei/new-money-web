/**
 * 新闻中心（P11）：一块格 → 从整副新闻池里抽一条 → **当场自动播完**，不摆窗口、不要回答。
 *
 * 这个文件里只有两样新东西：`NewsScope`（这条打在谁头上）与 `draw`（全池随机 + 同场不连重）；
 * 其余动词全部复用卡池那一套 `CardEffect`，执行者也是同一个（`passive.ts` 的被动门）。
 *
 * 三条纪律：
 * - **新闻不挂 `Pending`**：这里没有「要不要」要等人回答，播完直接收尾。
 * - **`lastNews` 由「播」写，不由「抽」写**：注入路径播出去的那一条同样算「刚播过」。
 * - **抽与播分两步**：抽读随机流；播要能被开发旋钮直接点名，且不动随机流。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { Rng } from '../rng';
import { ActiveBoard } from './active';
import { detain } from './afflict';
import { parseEffect, type CardEffect, type LandArea } from './cards';
import { chairmanOf, CompanyLedgers, recordCompanyEntry } from './company';
import { areaOfLands } from './land';
import { Landing } from './landing';
import { forceStockLimit, stockStateOf, suspendStock } from './market';
import { Msg, type NewsAudience, type NewsFired } from './msgs';
import { detentionPlaceOf, Heading, Mount, TokenPosition, type DetentionPlace } from './player';
import { applyGroundEffect, newJob, submitJob, type Step } from './passive';
import { GameSession, institutionOf, type Institution } from './session';
import { Ledger } from './settle';
import { StockId } from './stock';

/** 一条新闻在池子里的位置。**存下标而不是 id 字符串**：存档里不会因改名失效。 */
export type NewsId = number;

/** 「这条新闻点名哪一位」。 */
export type PlayerPick = 'RandomOther' | 'Richest' | 'Landlord' | 'LeastLand' | 'Stockholder';

/** 「全场里的哪一类人」——`EveryoneIf` 带的那把筛子。答案可以是一个空集。 */
export type FieldFilter =
  | { kind: 'OnFoot' }
  | { kind: 'Riding' }
  | { kind: 'Detained'; place: DetentionPlace };

/** 这条新闻打在谁头上。判别联合，新增一档时解析与配对表都会红。 */
export type NewsScope =
  | { kind: 'Everyone' }
  | { kind: 'One'; pick: PlayerPick }
  | { kind: 'EveryoneIf'; filter: FieldFilter }
  | { kind: 'Around' }
  | { kind: 'Institution'; what: Institution };

export interface NewsDef {
  id: string;
  title: string;
  desc: string;
  scope: NewsScope;
  effects: readonly CardEffect[];
}

// ===== 解析 =====

function pickOf(raw: unknown): PlayerPick {
  switch (raw) {
    case 'random_other':
      return 'RandomOther';
    case 'richest':
      return 'Richest';
    case 'landlord':
      return 'Landlord';
    case 'least_land':
      return 'LeastLand';
    case 'stockholder':
      return 'Stockholder';
    default:
      throw new Error(`新闻 one 的点名方式不认识：${String(raw)}`);
  }
}

function filterOf(raw: unknown): FieldFilter {
  if (raw === 'on_foot') return { kind: 'OnFoot' };
  if (raw === 'riding') return { kind: 'Riding' };
  if (typeof raw === 'object' && raw !== null && 'detained' in raw) {
    return { kind: 'Detained', place: detentionPlaceOf((raw as { detained: unknown }).detained) };
  }
  throw new Error(`新闻 everyone_if 的筛子不认识：${JSON.stringify(raw)}`);
}

function scopeOf(raw: unknown): NewsScope {
  if (raw === 'everyone') return { kind: 'Everyone' };
  if (raw === 'around') return { kind: 'Around' };
  if (typeof raw === 'object' && raw !== null) {
    if ('one' in raw) return { kind: 'One', pick: pickOf((raw as { one: unknown }).one) };
    if ('everyone_if' in raw) {
      return { kind: 'EveryoneIf', filter: filterOf((raw as { everyone_if: unknown }).everyone_if) };
    }
    if ('institution' in raw) {
      return { kind: 'Institution', what: institutionOf((raw as { institution: unknown }).institution) };
    }
  }
  throw new Error(`新闻 scope 不认识：${JSON.stringify(raw)}`);
}

interface RawNewsDef {
  id: string;
  title: string;
  desc: string;
  scope?: unknown;
  effects?: unknown[];
}

/** 新闻池。既是资产，也克隆一份成资源给 dump 面板用（与 `HolidaySet` 同一条处理）。 */
export class NewsSet {
  constructor(readonly list: readonly NewsDef[]) {}

  static fromJson(raw: unknown): NewsSet {
    const rows = raw as RawNewsDef[];
    return new NewsSet(
      rows.map((n) => ({
        id: n.id,
        title: n.title,
        desc: n.desc,
        scope: scopeOf(n.scope),
        effects: (n.effects ?? []).map(parseEffect),
      })),
    );
  }

  find(id: string): NewsDef | undefined {
    return this.list.find((n) => n.id === id);
  }

  /**
   * 加载期的形状校验。七条拦法之外，任何一对「作用域 × 动词」不同族都在这里拒掉：
   * 让它过校验，玩家看到的是顶栏播出一条标题而街上什么都没变。
   */
  validate(): string[] {
    const errs: string[] = [];
    if (this.list.length === 0) return ['新闻池为空：踩到新闻中心不会有半条新闻'];
    const seen = new Set<string>();
    for (const n of this.list) {
      if (n.id.length === 0) errs.push('有新闻 id 为空');
      else if (seen.has(n.id)) errs.push(`新闻 id 重复: ${n.id}`);
      seen.add(n.id);
      if (n.title.length === 0) errs.push(`新闻 ${n.id} 缺 title`);
      if (n.desc.length === 0) errs.push(`新闻 ${n.id} 缺 desc`);
      if (n.effects.length === 0) errs.push(`新闻 ${n.id} 没有任何效果`);
      for (const e of n.effects) {
        const why = mismatch(n.scope, e);
        if (why !== undefined) {
          errs.push(`新闻 ${n.id} 的 ${JSON.stringify(e)} 与 ${JSON.stringify(n.scope)} 配不上：${why}`);
        }
        switch (e.action) {
          case 'add_cash':
          case 'deduct_cash':
            if (!(e.amount > 0)) errs.push(`新闻 ${n.id} 的现金效果数值非法: ${e.amount}`);
            break;
          case 'detain':
          case 'stay':
          case 'move_cap':
            if (!(e.turns > 0)) errs.push(`新闻 ${n.id} 的停走回合数是 0`);
            break;
          case 'levy':
            if (!(e.percent >= 1 && e.percent <= 100)) {
              errs.push(`新闻 ${n.id} 的税率是 ${e.percent}%，要写 1..=100`);
            }
            break;
          case 'land_status':
            if (!(e.days > 0)) errs.push(`新闻 ${n.id} 的地块状态天数是 0`);
            break;
          case 'suspend':
            if (!(e.days > 0)) errs.push(`新闻 ${n.id} 的停摆天数是 0`);
            break;
          case 'bank_reject':
            if (!(e.days > 0)) errs.push(`新闻 ${n.id} 的拒绝往来天数是 0`);
            break;
          case 'hibernate':
          case 'sleepwalk':
          case 'ally':
            if (!(e.turns > 0)) errs.push(`新闻 ${n.id} 的天数是 0`);
            break;
          case 'extend_detention':
            if (!(e.turns > 0)) errs.push(`新闻 ${n.id} 的延长天数是 0`);
            break;
          case 'add_loan':
            if (!(e.amount > 0)) errs.push(`新闻 ${n.id} 的贷款金额非法: ${e.amount}`);
            break;
          case 'steal_deposit':
          case 'stock_forfeit':
          case 'savings_dividend':
            if (!(e.percent >= 1 && e.percent <= 100)) {
              errs.push(`新闻 ${n.id} 的百分比是 ${e.percent}%，要写 1..=100`);
            }
            break;
          case 'stock_shock':
          case 'stock_halt':
          case 'company_jail':
            if (!(e.days > 0)) errs.push(`新闻 ${n.id} 的天数是 0`);
            break;
          case 'company_earnings':
            if (!(e.days > 0)) errs.push(`新闻 ${n.id} 的天数是 0`);
            if (e.amount === 0) errs.push(`新闻 ${n.id} 的盈亏金额不能为 0`);
            break;
          case 'stock_limit':
            if (!(e.days > 0)) errs.push(`新闻 ${n.id} 的强制涨跌停天数是 0`);
            break;
          case 'damage':
          case 'release':
          case 'auction':
          case 'buy_land':
          case 'reverse':
          case 'summon_god':
          case 'banish_god':
          case 'share_cash':
          case 'exchange_land':
          case 'exchange_building':
          case 'rebuild':
          case 'angel':
          case 'demon':
          case 'monster':
          case 'demolish':
          case 'steal':
          case 'own_demolish':
          case 'own_expropriate':
          case 'take_card':
          case 'sell_stocks':
          case 'lose_mount':
          case 'liquidate':
          case 'alien_attack':
          case 'stock_resume':
          case 'company_boost':
            break;
          default: {
            const never: never = e;
            errs.push(`新闻 ${n.id} 的效果不认识：${JSON.stringify(never)}`);
          }
        }
      }
    }
    return errs;
  }
}

export function newsOf(set: NewsSet, id: NewsId): NewsDef | undefined {
  return set.list[id];
}

/** 旋钮那句「播哪一条」→ 下标；id 字符串与序号都认。认不出就是认不出。 */
export function findId(set: NewsSet, wanted: string): NewsId | undefined {
  const byId = set.list.findIndex((n) => n.id === wanted);
  if (byId >= 0) return byId;
  if (!/^\d+$/.test(wanted)) return undefined;
  const num = Number(wanted);
  return num < set.list.length ? num : undefined;
}

// ===== 作用域 × 动词 =====

export type Family = 'People' | 'Ground' | 'Institution' | 'Neither';

/** 动词属于哪一族。**不许 `_`**：新动词必须当场回答「它打在谁身上」。 */
export function familyOf(effect: CardEffect): Family {
  switch (effect.action) {
    case 'add_cash':
    case 'deduct_cash':
    case 'levy':
    case 'detain':
    case 'release':
    case 'reverse':
    case 'stay':
    case 'move_cap':
    case 'summon_god':
    case 'banish_god':
    case 'share_cash':
    case 'bank_reject':
    case 'sleepwalk':
    case 'hibernate':
    case 'steal':
    case 'ally':
    case 'extend_detention':
    case 'own_demolish':
    case 'own_expropriate':
    case 'add_loan':
    case 'steal_deposit':
    case 'take_card':
    case 'stock_forfeit':
    case 'sell_stocks':
    case 'lose_mount':
    case 'liquidate':
    case 'savings_dividend':
      return 'People';
    case 'land_status':
    case 'damage':
    case 'alien_attack':
      return 'Ground';
    case 'stock_shock':
    case 'stock_halt':
    case 'stock_resume':
    case 'company_jail':
    case 'company_earnings':
    case 'company_boost':
      return 'Institution';
    case 'auction':
      // 拍卖那一槌打在**地**上：公有地挂牌，所得归银行
      return 'Ground';
    case 'suspend':
      // 停摆改的是规矩，不是谁的钱、哪块地
      return 'Institution';
    case 'buy_land':
    case 'exchange_land':
    case 'exchange_building':
    case 'rebuild':
    case 'angel':
    case 'demon':
    case 'monster':
    case 'demolish':
    case 'stock_limit':
      // 买/换/改哪块地、哪支股是玩家按下去那一刻定的，新闻不替人挑
      return 'Neither';
    default: {
      const never: never = effect;
      throw new Error(`unknown card effect ${JSON.stringify(never)}`);
    }
  }
}

/** 作用域与动词必须同族；`undefined` = 这一对成立。 */
export function mismatch(scope: NewsScope, effect: CardEffect): string | undefined {
  // 两条跨两档的一致性：动词自带的那个位必须与作用域点的那一格对上
  if (effect.action === 'release') {
    if (scope.kind === 'EveryoneIf' && scope.filter.kind === 'Detained' && scope.filter.place === effect.place) {
      return undefined;
    }
    if (scope.kind === 'EveryoneIf' && scope.filter.kind === 'Detained') {
      return '它放的那一处与作用域筛的那一处不是同一个地方';
    }
    return '它放的是关在某一处的人，而这一条的作用域没筛那一处';
  }
  if (effect.action === 'extend_detention') {
    if (scope.kind === 'EveryoneIf' && scope.filter.kind === 'Detained' && scope.filter.place === effect.place) {
      return undefined;
    }
    if (scope.kind === 'EveryoneIf' && scope.filter.kind === 'Detained') {
      return '它延长的那一处与作用域筛的那一处不是同一个地方';
    }
    return '它延长的是关在某一处的人，而这一条的作用域没筛那一处';
  }
  if (effect.action === 'suspend') {
    if (scope.kind === 'Institution' && scope.what === effect.what) return undefined;
    if (scope.kind === 'Institution') return '它停的那一家与作用域点的那一家不是同一家机构';
    return '它改的是一家机构的规矩，而这一条的作用域没点机构';
  }
  if (effect.action === 'share_cash') {
    return '均贫/均富是道具卡效果，要由出牌人参与结算，不能作为新闻';
  }
  switch (scope.kind) {
    case 'Everyone':
    case 'One':
    case 'EveryoneIf':
      switch (familyOf(effect)) {
        case 'People':
          return undefined;
        case 'Ground':
          return '它打在一块地上，而这一条的作用域是人';
        case 'Institution':
          return '它改的是一条规矩，而这一条的作用域是人';
        case 'Neither':
          return '它要的是玩家当场挑一块地，新闻不替人挑';
      }
      break;
    case 'Around':
      switch (familyOf(effect)) {
        case 'Ground':
          return undefined;
        case 'People':
          return '它打在一个人的身上，而这一条的作用域是一片地';
        case 'Institution':
          return '它改的是一条规矩，而这一条的作用域是一片地';
        case 'Neither':
          return '它要的是玩家当场挑一块地，新闻不替人挑';
      }
      break;
    case 'Institution':
      switch (familyOf(effect)) {
        case 'Institution':
          if (
            effect.action === 'stock_shock' ||
            effect.action === 'stock_halt' ||
            effect.action === 'stock_resume' ||
            effect.action === 'company_jail' ||
            effect.action === 'company_earnings' ||
            effect.action === 'company_boost'
          ) {
            return scope.what === 'StockMarket'
              ? undefined
              : '这家机构管的是股市，而作用域点的是另一家机构';
          }
          return '它停的那一家与作用域点的那一家不是同一家机构';
        case 'People':
          return '它打在一个人的身上，而这一条的作用域是一家机构';
        case 'Ground':
          return '它打在一块地上，而这一条的作用域是一家机构';
        case 'Neither':
          return '它要的是玩家当场挑一块地，新闻不替人挑';
      }
      break;
    default: {
      const never: never = scope;
      throw new Error(`unknown news scope ${JSON.stringify(never)}`);
    }
  }
  return undefined;
}

/** 地块类动词的作用范围；不打在地上的动词没有。三张表必须同时表态。 */
export function verbArea(effect: CardEffect): LandArea | undefined {
  switch (effect.action) {
    case 'land_status':
    case 'damage':
    case 'alien_attack':
    case 'auction':
      return effect.area;
    case 'add_cash':
    case 'deduct_cash':
    case 'levy':
    case 'detain':
    case 'release':
    case 'extend_detention':
    case 'buy_land':
    case 'reverse':
    case 'stay':
    case 'move_cap':
    case 'summon_god':
    case 'banish_god':
    case 'suspend':
    case 'bank_reject':
    case 'share_cash':
    case 'exchange_land':
    case 'exchange_building':
    case 'rebuild':
    case 'angel':
    case 'demon':
    case 'monster':
    case 'demolish':
    case 'steal':
    case 'hibernate':
    case 'sleepwalk':
    case 'stock_limit':
    case 'ally':
    case 'own_demolish':
    case 'own_expropriate':
    case 'add_loan':
    case 'steal_deposit':
    case 'take_card':
    case 'stock_forfeit':
    case 'sell_stocks':
    case 'lose_mount':
    case 'liquidate':
    case 'savings_dividend':
    case 'stock_shock':
    case 'stock_halt':
    case 'stock_resume':
    case 'company_jail':
    case 'company_earnings':
    case 'company_boost':
      return undefined;
    default: {
      const never: never = effect;
      throw new Error(`unknown card effect ${JSON.stringify(never)}`);
    }
  }
}

/** 范围内的地挑不挑客（拍卖只拍无主那几块）。 */
export function onlyPublic(effect: CardEffect): boolean {
  switch (effect.action) {
    case 'auction':
      return true;
    case 'land_status':
    case 'damage':
    case 'alien_attack':
      return false;
    case 'add_cash':
    case 'deduct_cash':
    case 'levy':
    case 'detain':
    case 'release':
    case 'extend_detention':
    case 'buy_land':
    case 'reverse':
    case 'stay':
    case 'move_cap':
    case 'summon_god':
    case 'banish_god':
    case 'suspend':
    case 'bank_reject':
    case 'share_cash':
    case 'exchange_land':
    case 'exchange_building':
    case 'rebuild':
    case 'angel':
    case 'demon':
    case 'monster':
    case 'demolish':
    case 'steal':
    case 'hibernate':
    case 'sleepwalk':
    case 'stock_limit':
    case 'ally':
    case 'own_demolish':
    case 'own_expropriate':
    case 'add_loan':
    case 'steal_deposit':
    case 'take_card':
    case 'stock_forfeit':
    case 'sell_stocks':
    case 'lose_mount':
    case 'liquidate':
    case 'savings_dividend':
    case 'stock_shock':
    case 'stock_halt':
    case 'stock_resume':
    case 'company_jail':
    case 'company_earnings':
    case 'company_boost':
      return false;
    default: {
      const never: never = effect;
      throw new Error(`unknown card effect ${JSON.stringify(never)}`);
    }
  }
}

// ===== 抽取 =====

/** `draw` 的取数值域；有上一条时比池子少一格（那一格用来跳过）。 */
export function rollSpan(pool: number, last: NewsId | null): [number, number] {
  if (last !== null && pool > 1) return [0, pool - 2];
  return [0, Math.max(0, pool - 1)];
}

/**
 * 全池随机 + 同一场次内不连抽同一条。
 *
 * 不是「抽到一样就重抽」：那是一条取数次数不定的路径。这里少取一格、把 `>= prev`
 * 顶过一位，所以上一条永远抽不到，其余每一条各命中一次。
 */
export function draw(pool: number, last: NewsId | null, roll: number): NewsId | null {
  if (pool <= 0) return null;
  const prev = pool > 1 && last !== null ? last : null;
  const taken = roll;
  const id = prev !== null && taken >= prev ? taken + 1 : taken;
  return id % pool;
}

// ===== 点名 / 锚点 / 清单 =====

function people(w: World, scope: NewsScope, actor: Entity): Entity[] {
  const ledger = w.res(Ledger);
  switch (scope.kind) {
    case 'Everyone':
      return ledger.solvent().map(([p]) => p);
    case 'One': {
      const field = ledger.solvent().map(([p]) => p);
      switch (scope.pick) {
        case 'RandomOther': {
          const others = field.filter((p) => p !== actor);
          if (others.length === 0) return [];
          return [others[w.res(Rng).pickNews(0, others.length - 1)]!];
        }
        case 'Richest': {
          let best: [number, Entity] | null = null;
          for (const p of field) {
            const cash = ledger.balance(p);
            if (best === null || cash > best[0]) best = [cash, p];
          }
          return best === null ? [] : [best[1]];
        }
        case 'Landlord': {
          let best: [number, number, Entity] | null = null;
          for (const p of field) {
            const count = ledger.landCountOf(p);
            if (count === 0) continue;
            const value = ledger.landValueOf(p);
            if (best === null || count > best[0] || (count === best[0] && value > best[1])) {
              best = [count, value, p];
            }
          }
          return best === null ? [] : [best[2]];
        }
        case 'LeastLand': {
          let best: [number, Entity] | null = null;
          for (const p of field) {
            const count = ledger.landCountOf(p);
            if (best === null || count < best[0]) best = [count, p];
          }
          return best === null ? [] : [best[1]];
        }
        case 'Stockholder': {
          let best: [number, Entity] | null = null;
          for (const p of field) {
            const total = ledger
              .holdingsOf(p)
              .reduce((sum, [, shares]) => sum + Math.max(0, shares), 0);
            if (total <= 0) continue;
            if (best === null || total > best[0]) best = [total, p];
          }
          return best === null ? [] : [best[1]];
        }
        default: {
          const never: never = scope.pick;
          throw new Error(`unknown player pick ${String(never)}`);
        }
      }
    }
    case 'EveryoneIf': {
      const filter = scope.filter;
      const held = filter.kind === 'Detained' ? new Set(ledger.held(filter.place)) : null;
      return ledger
        .solvent()
        .map(([p]) => p)
        .filter((p) => {
          switch (filter.kind) {
            case 'OnFoot':
            case 'Riding': {
              const mount = w.get(p, Mount);
              if (!mount) {
                console.warn('某位玩家身上没有 Mount 组件，两把按载具的筛子都把他算成缺席');
                return false;
              }
              return mount.isVehicle() === (filter.kind === 'Riding');
            }
            case 'Detained':
              return held!.has(p);
            default: {
              const never: never = filter;
              throw new Error(`unknown field filter ${String(never)}`);
            }
          }
        });
    }
    case 'Around':
      console.warn('地档新闻走进了人档的取数：这一条该由 groundAnchor 回答锚点');
      return [];
    case 'Institution':
      console.warn('机构档新闻走进了人档的取数：这一条改的是规矩，没有承受者可点');
      return [];
    default: {
      const never: never = scope;
      throw new Error(`unknown news scope ${JSON.stringify(never)}`);
    }
  }
}

/** 这一条新闻的锚点：播报者**脚下那块地**（脚下不是地时往环上找最近的一块）。 */
export function groundAnchor(w: World, actor: Entity): number | null {
  const pos = w.get(actor, TokenPosition);
  const heading = w.get(actor, Heading);
  if (!pos || !heading) return null;
  const found = w.res(ActiveBoard).def.nearestLand(pos.tile, heading.value);
  return found?.landId ?? null;
}

/** 这一播真的扫到了哪几块地（各动词范围取并集、去重、排序）。 */
export function touched(w: World, center: number, effects: readonly CardEffect[]): number[] {
  const ledger = w.res(Ledger);
  const def = w.res(ActiveBoard).def;
  const out = new Set<number>();
  for (const effect of effects) {
    const area = verbArea(effect);
    if (area === undefined) continue;
    const found = onlyPublic(effect) ? ledger.publicLands(center, area) : areaOfLands(def, center, area);
    for (const land of found) out.add(land);
  }
  return [...out].sort((a, b) => a - b);
}

// ===== 播 =====

function noticeOf(def: NewsDef, audience: NewsAudience): NewsFired['news'] {
  return { id: def.id, title: def.title, desc: def.desc, scope: def.scope, audience };
}

/** 人档把人一个个交进被动门；最后一位落完时只发一条凭据。 */
function submitHits(w: World, actor: Entity, def: NewsDef, targets: readonly Entity[]): void {
  const waiting = targets.map((victim) => ({
    victim,
    steps: def.effects.map((effect): Step => ({ kind: 'Effect', effect })),
  }));
  const first = waiting.shift();
  if (!first) return;
  submitJob(
    w,
    newJob(
      first.victim,
      first.steps,
      def.id,
      null,
      { kind: 'News', broadcaster: actor, def, hits: [], waiting },
      { kind: 'Public' },
    ),
  );
}

/**
 * 把指定那一条新闻打在 `actor` 播出来的广播里。返回「这一条真的在池子里吗」。
 *
 * **它不动随机流**：取数是「抽」那一半的事；但它会写 `lastNews` ——
 * 那个位的语义是「这一场刚播出去的是哪条」，而不是「刚抽到的是哪条」。
 */
export function fireNews(w: World, actor: Entity, id: NewsId): boolean {
  const set = w.tryRes(NewsSet);
  if (!set) {
    console.warn('新闻池资产读不到，没能播出任何新闻');
    return false;
  }
  const def = newsOf(set, id);
  if (!def) {
    console.warn(`新闻池里没有 #${id} 这一条`);
    return false;
  }
  const session = w.res(GameSession);
  session.lastNews = id;

  switch (def.scope.kind) {
    case 'Everyone':
    case 'One':
    case 'EveryoneIf': {
      const targets = people(w, def.scope, actor);
      if (targets.length === 0) {
        w.send(Msg.NewsFired, {
          broadcaster: actor,
          news: noticeOf(def, { kind: 'People', players: [] }),
        });
        return true;
      }
      submitHits(w, actor, def, targets);
      return true;
    }
    case 'Around': {
      const center = groundAnchor(w, actor);
      const lands = center === null ? [] : touched(w, center, def.effects);
      let hit = 0;
      let seized = 0;
      if (center !== null) {
        for (const effect of def.effects) {
          const tally = applyGroundEffect(w, effect, center, { kind: 'Public' });
          hit += tally.hit;
          seized += tally.seized;
        }
      }
      w.send(Msg.NewsFired, {
        broadcaster: actor,
        news: noticeOf(def, { kind: 'Ground', center, lands, hit, seized }),
      });
      return true;
    }
    case 'Institution': {
      const what = def.scope.what;
      let days = 0;
      const stockIds = (): string[] => w.q1(StockId).map(([, id]) => id.value);
      for (const effect of def.effects) {
        switch (effect.action) {
          case 'suspend': {
            if (effect.what === 'Bank') {
              // 原版 02 §8.2：新闻「银行挤兑停止放款」把所有存活玩家的停贷计数设为 N 天
              for (const [player] of w.res(Ledger).solvent()) w.res(Ledger).haltLending(player, effect.days);
              days = Math.max(days, effect.days);
            } else {
              days = Math.max(days, session.suspensions.suspendStock(effect.days));
            }
            break;
          }
          case 'stock_shock': {
            const side = effect.direction === 'up' ? 'Up' : 'Down';
            for (const stock of stockIds()) forceStockLimit(w, stock, side, effect.days);
            days = Math.max(days, effect.days);
            break;
          }
          case 'stock_halt': {
            const ids = stockIds();
            if (ids.length === 0) break;
            const pick = ids[w.res(Rng).pickNews(0, ids.length - 1)]!;
            if (suspendStock(w, pick, effect.days)) days = Math.max(days, effect.days);
            break;
          }
          case 'stock_resume': {
            const halted = stockIds().filter((id) => (stockStateOf(w, id)?.suspendDays ?? 0) > 0);
            if (halted.length === 0) break;
            const pick = halted[w.res(Rng).pickNews(0, halted.length - 1)]!;
            const state = stockStateOf(w, pick);
            if (state) state.suspendDays = 0;
            break;
          }
          case 'company_jail': {
            const ledger = w.res(Ledger);
            const operators: Entity[] = [];
            for (const stock of stockIds()) {
              const chair = chairmanOf(ledger, stock);
              if (chair !== undefined) operators.push(chair);
            }
            if (operators.length === 0) break;
            const target = operators[w.res(Rng).pickNews(0, operators.length - 1)]!;
            detain(w, target, 'Jail', effect.days);
            days = Math.max(days, effect.days);
            break;
          }
          case 'company_earnings': {
            const ids = stockIds();
            if (ids.length === 0) break;
            const stock = ids[w.res(Rng).pickNews(0, ids.length - 1)]!;
            recordCompanyEntry(w, stock, effect.amount, '新闻');
            forceStockLimit(w, stock, effect.direction === 'up' ? 'Up' : 'Down', effect.days);
            days = Math.max(days, effect.days);
            break;
          }
          case 'company_boost': {
            const pages = w
              .res(CompanyLedgers)
              .entries()
              .map(([stock, page]) => [stock, page.net()] as const)
              .filter(([, net]) => net > 10000);
            if (pages.length === 0) break;
            const [stock, profit] = pages[w.res(Rng).pickNews(0, pages.length - 1)]!;
            recordCompanyEntry(w, stock, profit, '新闻');
            const upDays = Math.min(15, Math.max(1, Math.floor(profit / 10000)));
            forceStockLimit(w, stock, 'Up', upDays);
            days = Math.max(days, upDays);
            break;
          }
          default:
            break;
        }
      }
      w.send(Msg.NewsFired, {
        broadcaster: actor,
        news: noticeOf(def, { kind: 'Institution', what, days }),
      });
      return true;
    }
    default: {
      const never: never = def.scope;
      throw new Error(`unknown news scope ${JSON.stringify(never)}`);
    }
  }
}

/** 落格分派：踩到新闻中心 → 抽一条 → 当场播完，不挂窗口。 */
export const settleNewsLandingSystem: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'News') return;
  const set = w.tryRes(NewsSet);
  if (!set) {
    console.warn('新闻池资产读不到，这一格没能播出任何新闻');
    return;
  }
  const pool = set.list.length;
  if (pool === 0) return;
  const session = w.res(GameSession);
  const [lo, hi] = rollSpan(pool, session.lastNews);
  const roll = w.res(Rng).pickNews(lo, hi);
  const id = draw(pool, session.lastNews, roll);
  if (id === null) return;
  fireNews(w, landing.player, id);
};
