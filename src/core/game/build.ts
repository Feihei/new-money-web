/** 商业设施建设（property.rs 的 P10c 切片）：拒绝理由与「这一笔能不能办」的唯一判据。 */
import type { BoardDef, BuildingKind } from './board';
import type { LandView } from './economy';

export type BuildDeny =
  | 'NoWindow'
  | 'NotOwner'
  | 'Mortgaged'
  | 'Sealed'
  | 'Occupied'
  | 'NotCommercial'
  | 'NoFee'
  | 'DeniedByGod'
  | 'ShortOfCash';

export const BUILD_DENY_LABEL: Record<BuildDeny, string> = {
  NoWindow: '这块地不在盘上',
  NotOwner: '这块地不是你的',
  Mortgaged: '这块地押在银行',
  Sealed: '查封中不能施工',
  Occupied: '这里已经立着设施了',
  NotCommercial: '住宅地不建设施',
  NoFee: '这里建不了这一类',
  DeniedByGod: '衰神在场，建了必塌',
  ShortOfCash: '现金不够',
};

/**
 * 建设窗口的一笔请求能不能办。规则层（`Ledger.buildProbe`）与面板的灰按钮
 * 喂的是同一张表，谁都不许自己另写一套 if。
 */
export function buildOpAllowed(
  view: LandView,
  isCommercial: boolean,
  occupied: boolean,
  hasFee: boolean,
  deniedByGod: boolean,
  cost: number,
  cash: number,
): BuildDeny | undefined {
  if (!isCommercial) return 'NotCommercial';
  if (view.owner === null) return 'NotOwner';
  if (occupied) return 'Occupied';
  if (view.mortgaged) return 'Mortgaged';
  if (view.status === 'Sealed') return 'Sealed';
  if (deniedByGod) return 'DeniedByGod';
  if (!hasFee) return 'NoFee';
  if (cash < cost) return 'ShortOfCash';
  return undefined;
}

/** 收费型设施必须有参数；研究所/公园不收费，不需要条目。 */
export function facilityHasFee(board: BoardDef, land: number, kind: BuildingKind): boolean {
  switch (kind) {
    case 'mall':
    case 'hotel':
    case 'gas_station':
      return board.facilityFee(land, kind) !== undefined;
    case 'lab':
    case 'park':
      return true;
    default: {
      const never: never = kind;
      throw new Error(`unknown building kind ${String(never)}`);
    }
  }
}
