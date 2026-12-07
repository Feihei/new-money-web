/** 建筑模型闸门：`model/*.glb` 有就用真模型，缺一套就整类退回程序化方体。
 *
 * 模型是 Z-up、原点在脚底（参考实现 `dim::dwell_upright`），进场景先绕 X 立起来再缩。
 * 每套模型只解码一次；每块地按等级克隆一份、只切可见性，升级不产生挂载/卸载簿记。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { BuildingKind } from '../core/game/board';

/** 住宅模型缩放（参考实现 `DWELL_SCALE`：地块 2.0，墙基两侧各留约 0.38）。 */
export const DWELL_SCALE = 1.7;
/** 商业设施缩放（参考实现 `COM_SCALE`）。 */
export const COM_SCALE = 1.6;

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
    const [dwell, ...com] = await Promise.all([
      loadSet('dwell', 5, DWELL_SCALE),
      ...(Object.keys(COM_LEVELS) as BuildingKind[]).map((kind) =>
        loadSet(`com_${kind === 'gas_station' ? 'gas' : kind}`, COM_LEVELS[kind], COM_SCALE),
      ),
    ]);
    const kinds = Object.keys(COM_LEVELS) as BuildingKind[];
    const comMap = new Map<BuildingKind, BuildingSet>();
    com.forEach((set, i) => {
      if (set) comMap.set(kinds[i]!, set);
    });
    if (dwell === null && comMap.size === 0) return null;
    return { dwell, com: comMap };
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
