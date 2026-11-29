/** 公司企业（company.rs 的 P10d① 切片）：固定门面格 + 绑定股票 + 董事长免单。 */
import type { SysFn } from '../ecs/app';
import type { Entity } from '../ecs/world';
import { ActiveBoard } from './active';
import { billService, Landing } from './landing';
import { Msg } from './msgs';
import { protoOf } from './service';
import { Ledger } from './settle';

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
 * 其余人按原型收一笔；B 型（航空转盘）付完把人送出国 `stayDays` 天。
 *
 * 保险公司那张保单归 P10d②（`protoOf` 对它返回 `undefined`），这里表现为「这一格不收费」；
 * 日产建设是无 `fee` 的功能型格，也走同一条静默返回。
 */
export const settleCompanyLanding: SysFn = (w) => {
  const landing = w.res(Landing).value;
  if (!landing || landing.domain !== 'Company') return;
  const tile = w.res(ActiveBoard).def.tile(landing.tile);
  const stock = tile?.data.stock;
  const proto = protoOf(tile?.data.fee);
  if (!tile || !stock || !proto) return;

  const ledger = w.res(Ledger);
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
  billService(w, landing.player, proto, tile.name, null);
};
