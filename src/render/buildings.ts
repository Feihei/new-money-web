/** 建筑模型闸门：`model/*.glb` 有就用真模型，缺一套就整类退回程序化方体。
 *
 * 模型是 Z-up、原点在脚底（参考实现 `dim::dwell_upright`），进场景先绕 X 立起来再缩。
 * 每套模型只解码一次；每块地按等级克隆一份、只切可见性，升级不产生挂载/卸载簿记。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { BuildingKind, TileDef } from '../core/game/board';

/** 住宅模型缩放（参考实现 `DWELL_SCALE`：地块 2.0，墙基两侧各留约 0.38）。 */
export const DWELL_SCALE = 1.7;
/** 商业设施缩放（参考实现 `COM_SCALE`）。 */
export const COM_SCALE = 1.6;
/** 特殊格模型缩放（参考实现 `render::special::SCALE`：最宽的监狱约 2.0，装得进一格）。 */
export const SPECIAL_SCALE = 1.15;

/** 特殊格建筑槽位：银行 / 医院 / 监狱 / 保险公司 / 百货公司 / 科技公司 / 地产公司 / 航空公司。 */
export type SpecialKey =
  | 'bank'
  | 'hospital'
  | 'prison'
  | 'insurance'
  | 'shop'
  | 'tech'
  | 'estate'
  | 'airline';
/** 需要尝试加载的槽位（`special_<键>.glb`，缺哪栋就退回环上薄饼 / 支线尽端旧样子）。 */
export const SPECIAL_KEYS: readonly SpecialKey[] = [
  'bank',
  'hospital',
  'prison',
  'insurance',
  'shop',
  'tech',
  'estate',
  'airline',
];

/** 公司格按股票行业（`data.stock`）选楼：科技 / 地产 / 银行保险 / 民生消费 / 航空。 */
const COMPANY_BY_STOCK: Record<string, SpecialKey> = {
  stock_001: 'tech',
  stock_002: 'estate',
  stock_003: 'insurance',
  stock_004: 'shop',
  stock_005: 'airline',
};

/**
 * 这一格该摆哪栋特殊建筑：`inBranch` 区分主环格与支线格。
 * - 主环：银行格 → `bank`；百货公司格（`shop`）→ `shop`；
 *   公司格按股票行业取楼（`fee.insure` 优先算 `insurance`，其余看 `data.stock`，见 [`COMPANY_BY_STOCK`]）。
 *   环上格子的圆片图标照旧保留，模型摆到环外紧挨这一格的外侧（没有支线）；
 * - 支线：监狱支线尽头 → `prison`；医院支线尽头 → `hospital`（模型直接换掉尽端的薄饼）。
 * 其余（含主环的监狱/医院接入格、未知公司）返回 `null`。
 */
export function specialKeyFor(tile: TileDef, inBranch = false): SpecialKey | null {
  if (inBranch) {
    if (tile.kind === 'jail') return 'prison';
    if (tile.kind === 'hospital') return 'hospital';
    return null;
  }
  if (tile.kind === 'bank') return 'bank';
  if (tile.kind === 'shop') return 'shop';
  if (tile.kind === 'company') {
    const fee = tile.data?.fee;
    if (fee && 'insure' in fee) return 'insurance';
    const stock = tile.data?.stock;
    return (stock && COMPANY_BY_STOCK[stock]) || null;
  }
  return null;
}

/** 每类商业设施在盘上的最高一级：加油站与公园只烘了 L1。 */
const COM_LEVELS: Record<BuildingKind, number> = {
  mall: 5,
  hotel: 5,
  gas_station: 1,
  lab: 5,
  park: 1,
};

export interface BuildingSet {
  /** 下标 = 等级 − 1；长度就是这一套能画到几级。 */
  levels: THREE.Object3D[];
  scale: number;
}

export interface BuildingModels {
  dwell: BuildingSet | null;
  com: Map<BuildingKind, BuildingSet>;
  /** 特殊格建筑：逐栋独立，缺哪栋就只留环上的薄饼圆盘（或支线尽端的旧样子）。 */
  specials: Map<SpecialKey, THREE.Object3D>;
}

const ROOT = '/assets/model';

async function loadScene(path: string): Promise<THREE.Object3D | null> {
  try {
    const gltf = await new GLTFLoader().loadAsync(`${ROOT}/${path}`);
    return gltf.scene;
  } catch {
    // 盘上没有、或不是合法 glb：这一级缺席，由调用方决定整类退回
    return null;
  }
}

async function loadSet(prefix: string, levels: number, scale: number): Promise<BuildingSet | null> {
  const scenes = await Promise.all(
    Array.from({ length: levels }, (_, i) => loadScene(`${prefix}_L${i + 1}.glb`)),
  );
  // 一套不齐就整套不用：缺一级时升级会突然换成方体，比一开始就用方体更难受
  if (scenes.some((scene) => scene === null)) return null;
  return { levels: scenes as THREE.Object3D[], scale };
}

let cached: Promise<BuildingModels | null> | null = null;

/** 预载全部建筑模型（整套判定：住宅五级、每类商业按自己的级数）。 */
export function loadBuildingModels(): Promise<BuildingModels | null> {
  cached ??= (async () => {
    const kinds = Object.keys(COM_LEVELS) as BuildingKind[];
    const [dwell, comSets, specialScenes] = await Promise.all([
      loadSet('dwell', 5, DWELL_SCALE),
      Promise.all(
        kinds.map((kind) =>
          loadSet(`com_${kind === 'gas_station' ? 'gas' : kind}`, COM_LEVELS[kind], COM_SCALE),
        ),
      ),
      Promise.all(SPECIAL_KEYS.map((key) => loadScene(`special_${key}.glb`))),
    ]);
    const comMap = new Map<BuildingKind, BuildingSet>();
    comSets.forEach((set, i) => {
      if (set) comMap.set(kinds[i]!, set);
    });
    const specials = new Map<SpecialKey, THREE.Object3D>();
    specialScenes.forEach((scene, i) => {
      if (scene) specials.set(SPECIAL_KEYS[i]!, scene);
    });
    if (dwell === null && comMap.size === 0 && specials.size === 0) return null;
    return { dwell, com: comMap, specials };
  })();
  return cached;
}

/** 模型子树共享几何与材质：拆场时不能跟着棋盘一起 dispose。 */
export function markShared(root: THREE.Object3D): void {
  root.traverse((obj) => {
    obj.userData.shared = true;
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) mesh.castShadow = mesh.receiveShadow = true;
  });
}

/** 一块地该用哪一套：住宅看 `dwell`，商业看设施类别。 */
export function setForLand(
  models: BuildingModels,
  land: { landType: string; buildingKind?: BuildingKind },
): BuildingSet | null {
  if (land.landType === 'commercial') {
    return land.buildingKind ? models.com.get(land.buildingKind) ?? null : null;
  }
  return land.landType === 'residential' ? models.dwell : null;
}
