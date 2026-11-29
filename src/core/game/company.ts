/** 公司企业（company.rs 的 P10d① 切片）：门面收费进当月真账、分红日按股摊、保险与赔付。 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { ActiveBoard } from './active';
import { dateOf, isDividendDay, type GameDate } from './calendar';
import { Charge } from './charge';
import { billService, Landing, PendingDecision } from './landing';
import { Msg } from './msgs';
import { phase } from './phase';
import { Detention, Insured } from './player';
import { GameRules } from './rules';
import { GameSession } from './session';
import { Ledger } from './settle';
import { protoOf } from './service';
import { MarketClock } from './stock';
import { TurnOrder } from './order';
import { Rng } from '../rng';

/** 一笔公司账。`amount` 带符号：服务费与保费是正数，保险赔付写负数。 */
export interface LedgerEntry {
  date: GameDate;
  amount: number;
  why: string;
}

/** 某家公司**当月**的一页账；上个分红日结清后条目清空，页还在。 */
export class MonthLedger {
  year = 0;
  month = 0;
  entries: LedgerEntry[] = [];

  /** 当月净额：正 = 盈利（分红进股东钱包），负 = 亏损（按比例扣股东现金）。 */
  net(): number {
    return this.entries.reduce((a, e) => a + e.amount, 0);
  }
}

/** 全体公司的当月账，按股票 id 一家一页 —— 门面可以换棋盘，账跟着股票走。 */
export class CompanyLedgers {
  private readonly pages = new Map<string, MonthLedger>();

  /** 入账唯一入口：没有就开一页，跨月就翻新页。 */
  currentMut(stock: string, date: GameDate): MonthLedger {
    let page = this.pages.get(stock);
    if (!page) {
      page = new MonthLedger();
      this.pages.set(stock, page);
    }
    if (page.year !== date.year || page.month !== date.month) {
      page.year = date.year;
      page.month = date.month;
      page.entries = [];
    }
    return page;
  }

  /** `undefined` = 这家公司从没收过一分钱 —— 分红走市场兜底。 */
  find(stock: string): MonthLedger | undefined {
    return this.pages.get(stock);
  }

  /** 结账：返回当月净额并清空条目（一期一结）。 */
  closeMonth(stock: string): { year: number; month: number; net: number } | undefined {
    const page = this.pages.get(stock);
    if (!page) return undefined;
    const net = page.net();
    const { year, month } = page;
    page.entries = [];
    return { year, month, net };
  }
}

/** 记一笔公司账；0 元的账不记 —— 免单不是收入，记它只会让分红日多算一笔空账。 */
export function recordCompanyEntry(w: World, stock: string, amount: number, why: string): void {
  if (amount === 0) return;
  const date = dateOf(w.res(MarketClock).tick, w.res(GameSession).epoch);
  w.res(CompanyLedgers).currentMut(stock, date).entries.push({ date, amount, why });
}

/**
 * 持股最多者自动当董事长；破产者不算（`solvent()` 已筛掉）。
 * 严格大于才换人 —— 同股数时先遍历到的那位留任。每次踩格现算，不缓存导出值。
 */
export function chairmanOf(ledger: Ledger, stock: string): Entity | undefined {
  let best: [number, Entity] | undefined;
  for (const [player] of ledger.solvent()) {
    const shares = ledger.holdingsOf(player).find(([id]) => id === stock)?.[1] ?? 0;
    if (shares === 0) continue;
    if (!best || best[0] < shares) best = [shares, player];
  }
  return best?.[1];
}

/**
 * 踩到公司门面：董事长免单（连账都不产生，只发一条 0 元凭据让面板说得出为什么），
 * 其余人按原型收一笔进公司账；保险摇出投保天数，B 型付完把人送出国 `stayDays` 天。
 *
 * 日产建设（无 `fee` 的功能型格）的远程升级未接，表现为「这一格不收费」。
 */
export const settleCompanyLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Company') return;
  const tile = w.res(ActiveBoard).def.tile(landing.tile);
  const stock = tile?.data.stock;
  if (!tile || !stock) return;

  const ledger = w.res(Ledger);
  const fee = tile.data.fee;
  // D 型（日产建设）：没有 fee —— 踩到不收费，只开远程升级窗口。
  // 窗口对谁都开（包括董事长：他「免费升两层」的特权就发生在这一格里）。
  if (!fee) {
    w.res(PendingDecision).offer(landing.player, { kind: 'RemoteBuild' });
    w.send(Msg.RemoteBuildOffered, { player: landing.player, label: tile.name });
    return;
  }
  if (chairmanOf(ledger, stock) === landing.player) {
    w.send(Msg.ServiceCharged, {
      player: landing.player,
      payee: null,
      label: tile.name,
      amount: 0,
      roll: 0,
      stayDays: 0,
    });
    return;
  }
  if ('insure' in fee) {
    buyInsurance(w, ledger, landing.player, stock, fee.insure);
    return;
  }
  const proto = protoOf(fee);
  if (!proto) return;
  const done = billService(w, landing.player, proto, tile.name, null);
  if (done) recordCompanyEntry(w, stock, done.amount, '服务费');
};

/** 建设公司（日产建设）的股票：它的董事长远程盖楼免钱、一次两层。 */
export const BUILD_STOCK = 'stock_002';

/**
 * 远程升级柜台：逐笔受理 `RemoteUpgradeRequested`，窗口照开 —— 交还回合是
 * 「先不建」那一下（与银行柜台同一条窗口纪律）。判据与扣款全在 `Ledger::upgrade`；
 * 唯一分叉是建设公司的董事长（同一条判据、不花钱、一次升两层）。办不成的静默丢弃，
 * 面板该把按不动的按钮亮成灰的。
 */
export const remoteBuildSystem: SysFn = (w, rt) => {
  const active = w.res(PendingDecision).active();
  if (!active || active[1].kind !== 'RemoteBuild') return;
  const asked = active[0];
  const ledger = w.res(Ledger);
  const chairman = chairmanOf(ledger, BUILD_STOCK);
  for (const r of rt.read(Msg.RemoteUpgradeRequested)) {
    if (r.player !== asked) continue;
    const newLevel =
      chairman === asked ? ledger.upgradeChairman(asked, r.land) : ledger.upgrade(asked, r.land);
    if (newLevel === undefined) continue;
    w.send(Msg.LandUpgraded, { player: asked, land: r.land, newLevel });
  }
};

/** 保险（P10d②）：转盘摇出的是投保天数，人原地不动，付保费换一张保单。 */
function buyInsurance(
  w: World,
  ledger: Ledger,
  player: Entity,
  stock: string,
  fee: { sides: number; premium_per_day: number; indemnity_per_day: number },
): void {
  const days = fee.sides > 0 ? w.res(Rng).pickService(1, fee.sides) : 0;
  const done = ledger.settle(new Charge({ kind: 'Service' }, player, null, fee.premium_per_day * days));
  if (!done) return;
  recordCompanyEntry(w, stock, done.amount, '保费');
  if (done.amount > 0) w.set(player, new Insured(stock, days, fee.indemnity_per_day));
  w.send(Msg.InsuranceBought, { player, stock, days, premium: done.amount });
}

/**
 * 保险赔付：投保人在保单效期内被拘留，公司按天赔现金、账上记一笔负数。
 * 盯 `PlayerDetained` —— 四条拘留路径全汇到这条消息；天数读拘留组件此刻那一份。
 */
export const insuranceClaimSystem: SysFn = (w, rt) => {
  const ph = phase(w);
  if (ph === 'Boot' || ph === 'Over') return;
  const ledger = w.res(Ledger);
  for (const notice of rt.read(Msg.PlayerDetained)) {
    const policy = w.get(notice.player, Insured);
    if (!policy) continue;
    const det = w.get(notice.player, Detention);
    if (!det || det.term.kind !== 'Turns') continue;
    const amount = policy.indemnityPerDay * det.term.n;
    recordCompanyEntry(w, policy.insurer, -amount, '保险赔付');
    ledger.credit(notice.player, amount);
    w.send(Msg.IndemnityPaid, {
      player: notice.player,
      stock: policy.insurer,
      days: det.term.n,
      amount,
    });
  }
};

/** 保单效期逐回合扣表：一天 = 自己的一个回合，与拘留/停留同一把尺。 */
export const tickInsuranceSystem: SysFn = (w) => {
  const current = w.res(TurnOrder).current();
  if (current === undefined) return;
  const policy = w.get(current, Insured);
  if (!policy) return;
  policy.daysLeft -= 1;
  if (policy.daysLeft <= 0) w.remove(current, Insured);
};

/**
 * 分红日把每家公司的当月净额按持股比例摊给持股人。
 * 正负同一条公式：盈利月进钱包，亏损月按比例扣现金（扣不出当场破产）。
 * `perShare` 向零取整；摊不到一股的那个月不发也不扣。只发有公司账的股票，
 * 没门面的那几只回落到市场兜底公式（以 `find` 有没有这一页分家）。
 */
export function payCompanyDividends(w: World): void {
  const rules = w.res(GameRules);
  const date = dateOf(w.res(MarketClock).tick, w.res(GameSession).epoch);
  if (!isDividendDay(date, rules.dividendDay)) return;
  const ledger = w.res(Ledger);
  const ledgers = w.res(CompanyLedgers);
  const byStock = new Map<string, [Entity, number][]>();
  for (const [player] of ledger.solvent()) {
    for (const [id, shares] of ledger.holdingsOf(player)) {
      if (shares <= 0) continue;
      const list = byStock.get(id) ?? [];
      list.push([player, shares]);
      byStock.set(id, list);
    }
  }
  // 键序 = 股票 id 字典序：多家公司同日分红时发放次序与座位序无关
  for (const stock of [...byStock.keys()].sort()) {
    const closed = ledgers.closeMonth(stock);
    if (!closed || closed.net === 0) continue;
    const holders = byStock.get(stock)!;
    const totalShares = holders.reduce((sum, [, n]) => sum + n, 0);
    const perShare = Math.trunc(closed.net / totalShares);
    if (perShare === 0) continue;
    for (const [player, shares] of holders) {
      const amount = perShare * shares;
      if (amount > 0) ledger.credit(player, amount);
      else if (amount < 0 && !ledger.isBankrupt(player)) {
        if (!ledger.tryDebit(player, -amount)) ledger.bankrupt(player, -amount);
      }
      w.send(Msg.CompanyPayout, { stock, player, shares, perShare, profit: closed.net });
    }
  }
}
