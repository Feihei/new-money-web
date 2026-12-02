/** 地块组件（land.rs）：归属、等级、抵押与设施。 */
import type { Entity, World } from '../ecs/world';
import type { BoardDef, BuildingKind } from './board';
import type { LandArea } from './cards';

export class LandTag {
  constructor(readonly id: number) {}
}

export class Owner {
  constructor(public id: number | null) {}
}

/** 建筑等级：0 = 空地，1..=5 = 建筑 Lv1..Lv5。 */
export class BuildingLevel {
  constructor(public level: number) {}
}

/** 抵押本金（0 = 没押）。 */
export class Mortgaged {
  constructor(public proceeds: number = 0) {}

  held(): boolean {
    return this.proceeds > 0;
  }
}

export class Facility {
  constructor(readonly kind: BuildingKind) {}
}

/** 收过几次租金（审计用）。 */
export class RentLedger {
  times = 0;
}

/**
 * 一片地块的范围（卡面 `area`）：中心那一块、同一条街、或全图。
 * 中心那块没挂街时「整街」只剩它自己 —— 缺配置不该扩大作用面。
 */
export function areaOfLands(def: BoardDef, center: number, area: LandArea): number[] {
  const hub = def.land(center);
  if (!hub) return [];
  switch (area) {
    case 'one':
      return [center];
    case 'street': {
      if (hub.group === undefined) return [center];
      return def.lands.filter((l) => l.group === hub.group).map((l) => l.id);
    }
    case 'whole':
      return def.lands.map((l) => l.id);
    default:
      // 剩下的只有 `{nearby}`：以中心地块绑定的环格为源，取环上 N 步以内的地块
      return nearbyLands(def, center, area.nearby);
  }
}

/**
 * 以某块地为中心、主环上 `span` 步以内绑到的地块（P11 天灾的「前后各一格」）。
 *
 * 与 [`landsAroundTile`] 的分工：那一把尺量的是「某一格到某块地」，这一把量的是
 * 「某块地到某块地」—— 新闻的锚是一块地，不是播报者脚下那一格。
 */
export function nearbyLands(def: BoardDef, centerLand: number, span: number): number[] {
  const hub = def.tilesBoundToLand(centerLand);
  if (hub.length === 0) return [];
  const out: number[] = [];
  for (const land of def.lands) {
    const bound = def.tilesBoundToLand(land.id);
    if (bound.some((t) => hub.some((h) => def.ringDistance(h, t) <= span))) out.push(land.id);
  }
  return out;
}

/**
 * 以主环上某一格为中心、`span` 步以内绑到的所有地块（P5 炸弹的当格、P11 天灾的范围）。
 *
 * 用下标而不是 `def.tile()`：后者会回绕，于是越界格会悄悄变成环上某格，
 * 「越界什么都没打到」就成了一条假中心。
 */
export function landsAroundTile(def: BoardDef, tile: number, span: number): number[] {
  const n = def.tiles.length;
  if (n === 0 || tile < 0 || tile >= n) return [];
  const out: number[] = [];
  for (const land of def.lands) {
    const bound = def.tilesBoundToLand(land.id);
    if (bound.some((i) => def.ringDistance(tile, i) <= span)) out.push(land.id);
  }
  return out;
}

export function spawnLands(world: World, board: BoardDef): Map<number, Entity> {  const lands = new Map<number, Entity>();
  for (const l of board.lands) {
    const comps: object[] = [
      new LandTag(l.id),
      new Owner(null),
      new BuildingLevel(l.buildingKind ? 1 : 0),
      new Mortgaged(0),
      new RentLedger(),
    ];
    if (l.buildingKind) comps.push(new Facility(l.buildingKind));
    lands.set(l.id, world.spawn(...comps));
  }
  return lands;
}
