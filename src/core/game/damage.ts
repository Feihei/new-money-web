/**
 * 建筑损害阶梯（damage.rs 的 TS 侧）：深度 × 归属。
 *
 * 形状上**写不出**「降层还夺地」那格：`Degrade` 那一支没有 `seize` 字段。
 * 范围在 `land.ts`（`areaOfLands` / `landsAroundTile`），这里只管单块的算术 ——
 * P3 的怪兽卡、P5 的定时炸弹、P10 的工程车、P11 的天灾都调这一份。
 */
export type LandDamage = { kind: 'Degrade'; levels: number } | { kind: 'Clear'; seize: boolean };

/** 这次要不要动所有权。 */
export function seizes(damage: LandDamage): boolean {
  return damage.kind === 'Clear' && damage.seize;
}

/**
 * 对单块地打一拳：把深度与归属落到「等级」与「业主」两个数上。
 * 0 级空地不会被降成负数；`Clear{seize:false}` 只拆房、地还是他的。
 */
export function strike(
  level: number,
  owner: number | null,
  damage: LandDamage,
): { level: number; owner: number | null } {
  switch (damage.kind) {
    case 'Degrade':
      return { level: Math.max(0, level - damage.levels), owner };
    case 'Clear':
      return { level: 0, owner: damage.seize ? null : owner };
    default: {
      const never: never = damage;
      throw new Error(`unknown land damage ${String(never)}`);
    }
  }
}
