/** three.js 表现层：棋盘、地块与棋子。只读 core 的世界，不反向推进规则。 */
import * as THREE from 'three';
import type { BoardDef, LandDef, TileDef, TileKind } from '../core/game/board';
import type { BuildingKind } from '../core/game/board';
import type { God } from '../core/game/gods';
import {
  actorArtOfKey,
  pieceKeyOf,
  sheetFrame,
  spriteKeyOf,
  SPRITE_FRAMES,
  type ActorArt,
  type BoardArt,
} from './assets';
import {
  markShared,
  setForLand,
  specialKeyFor,
  SPECIAL_SCALE,
  type BuildingModels,
  type BuildingSet,
} from './buildings';
import { asphaltTexture, chalkFrameTexture, grassTexture, iconTexture, roadTexture } from './procedural';

const TILE_COLORS: Record<TileKind, number> = {
  property: 0x46584a,
  bank: 0x2f5f8a,
  stock: 0x3b7f7f,
  fate: 0x6f5a9a,
  card: 0x6f5a9a,
  jail: 0x6b3f3f,
  hospital: 0x6b4f3f,
  lottery: 0x8a6a2e,
  god_deity: 0x8a7a3a,
  neutral: 0x3a3f46,
  road: 0x272c33,
  transport: 0x4a5a6a,
  coupon: 0x3f7a4a,
  shop: 0x7a4f2e,
  arcade: 0x9a3f6a,
  company: 0x4a4f7a,
  news: 0x2f9fb3,
  magic: 0x6a3a8a,
};

/** 转折处空白道路格上的公园标志色。 */
const PARK_COLOR = 0x3f6f4a;

const KIND_LABEL: Record<TileKind, string> = {
  property: '地产',
  bank: '银行',
  stock: '证券',
  fate: '命运',
  card: '机会',
  jail: '监狱',
  hospital: '医院',
  lottery: '彩票',
  god_deity: '神明',
  neutral: '空地',
  road: '道路',
  transport: '车站',
  coupon: '点券',
  shop: '百货',
  arcade: '游乐场',
  company: '公司',
  news: '新闻中心',
  magic: '魔法屋',
};

const TOKEN_SPRITE_H = 1.5;
const TOKEN_FEET_Y = 0.16;

/** 地块只剩画在草地上的粉笔框，没有底座；这是框线与地上物件共用的落脚面
 *  （草皮在 -0.12，抬 0.01 躲开 z 竞争）。 */
const PLOT_SURFACE_Y = -0.11;

/** 跟随取景：纵向可见多少世界单位。立牌素材里人物几乎占满整帧（实测 99%），
 *  所以棋子视觉高≈TOKEN_SPRITE_H；取六倍让角色高度约占屏幕的六分之一。 */
const FOLLOW_VIEW_HEIGHT = TOKEN_SPRITE_H * 6;
/** 焦距跟着当前棋子走的平滑时间常数（参考实现的 CAM_FOLLOW_TAU）。 */
const FOLLOW_TAU = 0.12;

/** 落在格上的立牌（神明与路障/地雷/宝箱等道具）：地面上共用的高度与落脚点。 */
const PIECE_H = 0.62;
const PIECE_FEET_Y = 0.16;
/** 被携带的定时炸弹悬在棋子头顶（参考实现同一条锚点）。 */
const CARRIED_LIFT = 1.72;

export interface SceneLandState {
  id: number;
  ownerColor: string | null;
  level: number;
  landType: string;
  /** 空地归属标志物的素材键；`null` = 没主或没有这件道具。 */
  propKey: string | null;
  /** 运行时立起来的商业设施（开局烘焙在盘数据里的那块不进这里）。 */
  facility: BuildingKind | null;
}

export interface ScenePlayerState {
  id: number;
  tile: number;
  /** 被关着（入狱 / 住院）时的视觉落点：支线尽端的网格坐标。有它就站那儿，
   *  `tile` 仍是环线上的接入点（放出来从接入点接着走）。 */
  rest?: { col: number; row: number };
  color: string;
  current: boolean;
  /** 角色表里的诨名：决定用哪张待机横条。 */
  name: string;
}

/** 被关在支线尽端时的站位（相对格心的 XZ 偏移）：楼占满一格，棋子排在楼前（+Z 朝镜头）
 *  与两肩，避免被 3D 建筑模型吞进去。 */
const REST_SPOTS: readonly (readonly [number, number])[] = [
  [0, 1.02],
  [-0.6, 0.98],
  [0.6, 0.98],
  [-0.98, 0.78],
  [0.98, 0.78],
  [0, 1.38],
  [-0.48, 1.36],
  [0.48, 1.36],
];

/** 路上的一件放置物；`kind` 是规则层的种类名，`label` 是给人看的那两个字。
 *
 * 位置有两种：落在某一格上，或被某位玩家带着走（定时炸弹）。两者互斥，
 * 所以 `at` 写成联合而不是两个可空字段。
 */
export interface SceneOccupancyState {
  at: { kind: 'tile'; tile: number } | { kind: 'carried'; by: number };
  /** 规则层的种类名；`God` 时 `god` 说明是哪一位。 */
  kind: string;
  god?: God;
  label: string;
}

const OCC_COLORS: Record<string, number> = {
  Roadblock: 0xf0b429,
  Mine: 0xd0483f,
  TimeBomb: 0xb04ad0,
  Dog: 0xc47a3a,
  Chest: 0xe0c34a,
  God: 0xffd34d,
};

/** 点出来的一张小提示：棋盘上不铺常驻文字，想知道这一格是什么就点它。 */
export interface TileHint {
  title: string;
  lines: string[];
  landId?: number;
  clientX: number;
  clientY: number;
}

/** 一格在折线路面上的姿态：`yaw` 让方图/圆盘的局部 +X 对齐道路走向。 */
interface TileFrame {
  at: THREE.Vector3;
  yaw: number;
  /** 这一格进出的两条臂不同向（转弯），转角处要补一块圆形沥青。 */
  bend: boolean;
}

/** 一块地的姿态：贴着它绑的那条街，向外退半条街 + 半个足迹。 */
interface LandFrame {
  at: THREE.Vector3;
  yaw: number;
  side: number;
}

function cellKey(t: { col: number; row: number }): string {
  return `${t.col},${t.row}`;
}

/** 圆盘图标躺平且「上」对着屏幕上方（与参考实现同一组旋转）。 */
const DISC_YAW = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 4);
const DISC_FLAT = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);

function discQuaternion(): THREE.Quaternion {
  return DISC_YAW.clone().multiply(DISC_FLAT);
}

interface TokenView {
  root: THREE.Group;
  disc: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
  sprite: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> | null;
  body: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null;
  current: THREE.Vector3;
  target: THREE.Vector3;
  clock: number;
  frame: number;
  facing: number;
}

interface BuildingView {
  root: THREE.Group;
  /** 下标 = 等级 − 1；只露当前那一栋。 */
  variants: THREE.Group[];
}

interface LandView {
  /** 粉笔框线：地块唯一的可见部分，框里直接是草地。 */
  frame: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  tower: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  roof: THREE.Mesh<THREE.ConeGeometry, THREE.MeshStandardMaterial>;
  baseHeight: number;
  towerWidth: number;
  prop: THREE.Group | null;
  propKey: string | null;
  propEdge: THREE.MeshBasicMaterial | null;
  building: BuildingView | null;
}

interface OccView {
  root: THREE.Group;
  /** 种类 + 神明 + 文案；变了就整枚重建。 */
  key: string;
}

/** 拆掉一棵子树：几何、材质与贴图都放掉（贴图可能是克隆出来的那一份）。 */
function disposeTree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    // 建筑模型与 GLTF 材质跨局共享，拆场只拆棋盘自己的东西
    if (obj.userData.shared === true) return;
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose();
    const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
    const list = Array.isArray(mat) ? mat : mat ? [mat] : [];
    for (const m of list) {
      // 立牌贴图来自棋盘素材缓存（跨局共享），拆场只放材质与几何
      if (m.userData?.keepMap !== true) {
        const map = (m as THREE.MeshBasicMaterial).map;
        map?.dispose();
      }
      m.dispose();
    }
    const sprite = obj as THREE.Sprite;
    if (sprite.isSprite) sprite.material.map?.dispose();
  });
}

export class BoardScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 400);
  private readonly group = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly tokenViews = new Map<number, TokenView>();
  private readonly occViews = new Map<string, OccView>();
  private readonly landViews = new Map<number, LandView>();
  private readonly pickTargets: THREE.Object3D[] = [];
  /** 每一格的中心与定义：点地面时按距离找最近的那一格。 */
  private readonly tilePicks: { def: TileDef; at: THREE.Vector3 }[] = [];
  private readonly groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  /** 主环每格的折线姿态；下标 = 格号。 */
  private ringFrames: TileFrame[] = [];
  /** 主环与支线的格（按 col,row）→ 姿态。 */
  private readonly frames = new Map<string, TileFrame>();
  /** 地块 id → 姿态。 */
  private readonly landFrames = new Map<number, LandFrame>();
  private readonly ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
  private board: BoardDef | undefined;
  private art: BoardArt | null = null;
  private models: BuildingModels | null = null;
  private span = 20;
  /** 镜头看的那一点（地面上的 XZ）：当前棋子的插值位置。 */
  private readonly focus = new THREE.Vector3();
  private readonly camDir = new THREE.Vector3(1, 1.15, 1).normalize();
  /** 换局后第一次同步直接对准，不从棋盘中心飞过去。 */
  private followSnap = true;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.scene.background = new THREE.Color(0x0f1216);
    this.scene.add(this.group);

    const hemi = new THREE.HemisphereLight(0xbcd2e8, 0x1a1f26, 1.15);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff1d6, 2.2);
    sun.position.set(18, 30, 12);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 160;
    const shadowExtent = 60;
    sun.shadow.camera.left = -shadowExtent;
    sun.shadow.camera.right = shadowExtent;
    sun.shadow.camera.top = shadowExtent;
    sun.shadow.camera.bottom = -shadowExtent;
    this.scene.add(sun);

    this.ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.4, 0.045, 10, 32),
      new THREE.MeshBasicMaterial({ color: 0xf0b429 }),
    );
    this.ring.rotation.x = Math.PI / 2;
    this.ring.visible = false;
    this.scene.add(this.ring);

    window.addEventListener('resize', () => this.resize());
    this.resize();
  }

  private spanOf(board: BoardDef): number {
    return Math.max(board.gridCols, board.gridRows) * board.cellSize;
  }

  resize(): void {
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(width, height, false);
    const aspect = width / height;
    // 正交取景只由这一组数决定：高度钉死，宽度随窗口比例走。棋盘再大也一样，
    // 反正镜头只跟着当前棋子看它周围几格。
    const halfH = FOLLOW_VIEW_HEIGHT / 2;
    const halfW = halfH * aspect;
    this.camera.left = -halfW;
    this.camera.right = halfW;
    this.camera.top = halfH;
    this.camera.bottom = -halfH;
    this.camera.updateProjectionMatrix();
  }

  private clearGroup(): void {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      disposeTree(child);
    }
    this.landViews.clear();
    this.tokenViews.clear();
    this.occViews.clear();
    this.pickTargets.length = 0;
    this.tilePicks.length = 0;
    this.ringFrames = [];
    this.frames.clear();
    this.landFrames.clear();
    this.ring.visible = false;
  }

  build(board: BoardDef, art: BoardArt | null = null, models: BuildingModels | null = null): void {
    this.clearGroup();
    this.board = board;
    this.art = art;
    this.models = models;
    this.span = this.spanOf(board);
    const cell = board.cellSize;
    this.buildGeometry(board);

    // 草地底板铺满折线环与地块的实际范围：斜街会把环推出网格外，只按网格铺会露边。
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    const grow = (x: number, z: number): void => {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    };
    for (const frame of this.frames.values()) grow(frame.at.x, frame.at.z);
    for (const frame of this.landFrames.values()) grow(frame.at.x, frame.at.z);
    if (!Number.isFinite(minX)) {
      minX = maxX = minZ = maxZ = 0;
    }
    const pad = cell * 2;
    const width = maxX - minX + pad * 2;
    const depth = maxZ - minZ + pad * 2;
    const centerX = (minX + maxX) / 2;
    const centerZ = (minZ + maxZ) / 2;

    const grass = grassTexture();
    grass.wrapS = THREE.RepeatWrapping;
    grass.wrapT = THREE.RepeatWrapping;
    grass.repeat.set(Math.max(1, Math.round(width / cell)), Math.max(1, Math.round(depth / cell)));
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(width, depth),
      new THREE.MeshStandardMaterial({ map: grass, color: 0xffffff, roughness: 0.95 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(centerX, -0.12, centerZ);
    ground.receiveShadow = true;
    this.group.add(ground);

    // 街道是连续的线性路面；地块才是方格，摆在街的外侧。
    this.addRoadNetwork(board, cell);

    board.tiles.forEach((tile, i) => {
      this.addTileMarker(tile, cell, false, i);
      for (const branch of tile.branch?.tiles ?? []) this.addTileMarker(branch, cell, true);
    });

    for (const land of board.lands) this.addLand(land, cell);

    this.focus.set(centerX, 0, centerZ);
    this.followSnap = true;
    this.placeCamera();
    this.camera.updateProjectionMatrix();
    this.resize();
  }

  /** 主环按等步长折线铺开：相邻两格中心距恒为 `cellSize`，斜街也边对边咬合。
   *
   * 网格坐标只用来读方向；地块的位置由它绑定的道路格推出来，摆在街的同一侧。
   */
  private buildGeometry(board: BoardDef): void {
    const n = board.tiles.length;
    if (n === 0) return;
    const cell = board.cellSize;
    const stepDir = (a: { col: number; row: number }, b: { col: number; row: number }): THREE.Vector3 =>
      new THREE.Vector3(b.col - a.col, 0, b.row - a.row).normalize();

    const dirIn: THREE.Vector3[] = [];
    for (let i = 0; i < n; i++) {
      dirIn.push(stepDir(board.tiles[i === 0 ? n - 1 : i - 1]!, board.tiles[i]!));
    }
    const positions: THREE.Vector3[] = [];
    for (let i = 0; i < n; i++) {
      const tile = board.tiles[i]!;
      positions.push(
        i === 0
          ? new THREE.Vector3(tile.col * cell, 0, tile.row * cell)
          : positions[i - 1]!.clone().addScaledVector(dirIn[i]!, cell),
      );
    }
    for (let i = 0; i < n; i++) {
      const inDir = dirIn[i]!;
      const outDir = dirIn[(i + 1) % n]!;
      const bis = inDir.clone().add(outDir);
      const dir = bis.lengthSq() < 1e-6 ? outDir : bis.normalize();
      const frame = {
        at: positions[i]!,
        yaw: Math.atan2(-dir.z, dir.x),
        bend: inDir.dot(outDir) < 0.9999,
      };
      this.ringFrames.push(frame);
      this.frames.set(cellKey(board.tiles[i]!), frame);
      this.tilePicks.push({ def: board.tiles[i]!, at: positions[i]! });
    }

    // 支线同样按等步长从接入点走出去
    for (let i = 0; i < n; i++) {
      const branch = board.tiles[i]!.branch;
      if (!branch || branch.tiles.length === 0) continue;
      let prevDef: { col: number; row: number } = board.tiles[i]!;
      let prevAt = positions[i]!;
      for (const bt of branch.tiles) {
        const dir = stepDir(prevDef, bt);
        const at = prevAt.clone().addScaledVector(dir, cell);
        this.frames.set(cellKey(bt), { at, yaw: Math.atan2(-dir.z, dir.x), bend: false });
        this.tilePicks.push({ def: bt, at });
        prevDef = bt;
        prevAt = at;
      }
    }

    for (const land of board.lands) this.landFrames.set(land.id, this.deriveLandFrame(board, land, dirIn));
  }

  /** 地块中心 = 绑定格中心的均值 + 外侧法线 ×（半条街 + 半个足迹）。 */
  private deriveLandFrame(board: BoardDef, land: LandDef, dirIn: THREE.Vector3[]): LandFrame {
    const cell = board.cellSize;
    const size = Math.max(1, land.size);
    const side = cell * size;
    const bound: number[] = [];
    board.tiles.forEach((t, i) => {
      if (t.landId === land.id) bound.push(i);
    });
    if (bound.length === 0) {
      const offset = (size - 1) / 2;
      return {
        at: new THREE.Vector3((land.col + offset) * cell, 0, (land.row + offset) * cell),
        yaw: 0,
        side,
      };
    }

    const anchor = new THREE.Vector3();
    for (const i of bound) anchor.add(this.ringFrames[i]!.at);
    anchor.multiplyScalar(1 / bound.length);

    const run = new THREE.Vector3();
    for (const i of bound) {
      run.add(dirIn[i]!);
      run.add(dirIn[(i + 1) % board.tiles.length]!);
    }
    if (run.lengthSq() < 1e-6) run.set(1, 0, 0);
    else run.normalize();

    let anchorCol = 0;
    let anchorRow = 0;
    for (const i of bound) {
      anchorCol += board.tiles[i]!.col;
      anchorRow += board.tiles[i]!.row;
    }
    anchorCol /= bound.length;
    anchorRow /= bound.length;
    const footCol = land.col + (size - 1) / 2;
    const footRow = land.row + (size - 1) / 2;
    const perpX = run.z;
    const perpZ = -run.x;
    const sign = (footCol - anchorCol) * perpX + (footRow - anchorRow) * perpZ >= 0 ? 1 : -1;
    const at = anchor
      .clone()
      .addScaledVector(new THREE.Vector3(perpX * sign, 0, perpZ * sign), cell * 0.5 + side * 0.5);
    return { at, yaw: Math.atan2(-run.z, run.x), side };
  }

  /** 把相机摆到 `focus` 正上方的固定方向；只平移，不转向（立牌朝向因此也恒定）。 */
  private placeCamera(): void {
    const dist = Math.max(this.span * 1.6, 24);
    this.camera.position.set(
      this.focus.x + this.camDir.x * dist,
      this.camDir.y * dist,
      this.focus.z + this.camDir.z * dist,
    );
    this.camera.lookAt(this.focus.x, 0, this.focus.z);
    this.camera.updateMatrixWorld();
  }

  /** 粉笔框线：整块地就画这一圈虚线，没有底座、没有填色，框里直接露出草地。 */
  private addChalkFrame(
    cx: number,
    cz: number,
    w: number,
    cells: number,
    yaw: number,
  ): THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> {
    const frame = new THREE.Mesh(
      new THREE.PlaneGeometry(w * 0.99, w * 0.99),
      new THREE.MeshBasicMaterial({
        map: chalkFrameTexture(cells),
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    frame.rotation.set(-Math.PI / 2, yaw, 0, 'YXZ');
    frame.position.set(cx, PLOT_SURFACE_Y + 0.002, cz);
    frame.renderOrder = 1;
    this.group.add(frame);
    return frame;
  }

  /** 一块地的真建筑：整套模型都克隆好、只切可见性。 */
  private addBuilding(
    land: { landType: string; buildingKind?: BuildingKind },
    cx: number,
    cz: number,
    yaw: number,
  ): BuildingView | null {
    const models = this.models;
    if (!models) return null;
    const set: BuildingSet | null = setForLand(models, land);
    if (!set) return null;

    const root = new THREE.Group();
    root.position.set(cx, PLOT_SURFACE_Y, cz);
    root.rotation.y = yaw;
    this.group.add(root);

    const variants: THREE.Group[] = [];
    for (const proto of set.levels) {
      const holder = new THREE.Group();
      holder.rotation.x = -Math.PI / 2;
      holder.scale.setScalar(set.scale);
      const body = proto.clone(true);
      markShared(body);
      holder.add(body);
      holder.visible = false;
      root.add(holder);
      variants.push(holder);
    }
    return { root, variants };
  }

  /** 主环与分支连成一条连续沥青街带；转弯与三岔处补圆形沥青，盖住两段之间的缝。 */
  private addRoadNetwork(board: BoardDef, cell: number): void {
    interface Link {
      a: TileFrame;
      b: TileFrame;
    }
    const links: Link[] = [];
    const frameOf = (t: TileDef): TileFrame | undefined => this.frames.get(cellKey(t));
    for (let i = 0; i < board.tiles.length; i++) {
      const a = frameOf(board.tiles[i]!);
      const b = frameOf(board.tiles[(i + 1) % board.tiles.length]!);
      if (a && b) links.push({ a, b });
    }
    for (const tile of board.tiles) {
      const branch = tile.branch;
      if (!branch || branch.tiles.length === 0) continue;
      let prev = frameOf(tile);
      for (const bt of branch.tiles) {
        const next = frameOf(bt);
        if (prev && next) links.push({ a: prev, b: next });
        prev = next;
      }
    }

    const roadBase = roadTexture();
    for (const { a, b } of links) {
      const dx = b.at.x - a.at.x;
      const dz = b.at.z - a.at.z;
      const len = Math.hypot(dx, dz);
      if (len <= 0.001) continue;
      const map = roadBase.clone();
      map.wrapS = THREE.RepeatWrapping;
      map.wrapT = THREE.RepeatWrapping;
      map.repeat.set(Math.max(1, Math.round(len / cell)), 1);
      map.needsUpdate = true;
      const material = new THREE.MeshStandardMaterial({ map, color: 0xffffff, roughness: 0.98, metalness: 0 });
      const strip = new THREE.Mesh(new THREE.BoxGeometry(len + cell * 0.25, 0.04, cell * 0.92), material);
      strip.position.set((a.at.x + b.at.x) / 2, -0.02, (a.at.z + b.at.z) / 2);
      strip.rotation.y = Math.atan2(-dz, dx);
      strip.receiveShadow = true;
      this.group.add(strip);
    }

    // 转角与三岔处补圆形沥青：两条矩形街带在拐点外侧会缺一块，圆垫必须大到盖住
    // 外角（斜角距离约 0.65 cell）和引出的接缝。直路上的特殊格不铺圆垫，
    // 只靠自己的小圆底座 + 图标。
    const patchGeo = new THREE.CircleGeometry(cell * 0.75, 32);
    const patchMap = asphaltTexture().clone();
    patchMap.wrapS = THREE.RepeatWrapping;
    patchMap.wrapT = THREE.RepeatWrapping;
    patchMap.repeat.set(1.5, 1.5);
    patchMap.needsUpdate = true;
    const patchMat = new THREE.MeshStandardMaterial({ map: patchMap, color: 0xffffff, roughness: 0.98 });
    for (let i = 0; i < this.ringFrames.length; i++) {
      const frame = this.ringFrames[i]!;
      if (!frame.bend && !board.tiles[i]!.branch) continue;
      const patch = new THREE.Mesh(patchGeo, patchMat);
      patch.rotation.x = -Math.PI / 2;
      patch.position.set(frame.at.x, 0.001, frame.at.z);
      this.group.add(patch);
    }
  }

  /** 特殊格：一块坐在路面上的圆形薄饼 + 圆形图标；普通格只剩街面。
   *  转折/三岔的空白路格没有规则用途，也放一个公园图标，避免拐角处空洞。 */
  private addTileMarker(
    tile: TileDef,
    cell: number,
    inBranch = false,
    ringIndex = -1,
  ): void {
    const frame = this.frames.get(cellKey(tile));
    if (!frame) return;
    const at = frame.at;
    const specialKey = specialKeyFor(tile, inBranch);
    const proto = specialKey ? this.models?.specials.get(specialKey) : undefined;
    if (proto) {
      if (inBranch) {
        // 支线尽端（监狱 / 医院）：模型就是尽端的标记，薄饼不要
        this.addSpecialBuilding(proto, tile, at, 0.005);
        return;
      }
      // 环上特殊格（银行 / 保险公司 / 百货公司）：圆片图标留在环上，
      // 建筑摆到环外紧挨这一格的外侧（像 1×1 地块那样站在街的外侧草地上）。
      this.addSpecialBuilding(proto, tile, at.clone().add(this.ringOutside(ringIndex, cell)), PLOT_SURFACE_Y);
    }
    const marker: TileKind | 'park' | null =
      tile.kind !== 'property' && tile.kind !== 'road'
        ? tile.kind
        : tile.kind === 'road' && (frame.bend || tile.branch)
          ? 'park'
          : null;
    if (!marker) return;
    const radius = cell * 0.4;
    const base = new THREE.Mesh(
      new THREE.CylinderGeometry(radius, radius, 0.14, 28),
      new THREE.MeshStandardMaterial({
        color: marker === 'park' ? PARK_COLOR : TILE_COLORS[marker],
        roughness: 0.88,
      }),
    );
    base.position.set(at.x, 0.07, at.z);
    base.receiveShadow = true;
    base.castShadow = true;
    base.userData = { tileCol: tile.col, tileRow: tile.row };
    this.group.add(base);
    this.pickTargets.push(base);

    const disc = marker === 'park' ? null : this.art?.discs[marker] ?? null;
    const icon = new THREE.Mesh(
      new THREE.CircleGeometry(radius * 0.98, 32),
      new THREE.MeshBasicMaterial({
        map: disc ?? iconTexture(marker),
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    icon.quaternion.copy(discQuaternion());
    icon.position.set(at.x, 0.146, at.z);
    icon.renderOrder = 2;
    this.group.add(icon);
  }

  /** 环上第 `index` 格「环外紧挨着格子」的水平位移（相对格心，已乘格边长）：
   *  取前后两段路各自背离环心的外侧法线。直路格取一条法线 × 格边长（落在街外侧相邻一格），
   *  转角格取两条法线之和 × 格边长（落在环外拐角那一格的中心）。 */
  private ringOutside(index: number, cell: number): THREE.Vector3 {
    const n = this.ringFrames.length;
    const i = ((index % n) + n) % n;
    const p = this.ringFrames[i]!.at;
    const prev = this.ringFrames[(i - 1 + n) % n]!.at;
    const next = this.ringFrames[(i + 1) % n]!.at;
    const center = new THREE.Vector3();
    for (const f of this.ringFrames) center.add(f.at);
    center.multiplyScalar(1 / n);
    const away = p.clone().sub(center);
    const side = (from: THREE.Vector3, to: THREE.Vector3): THREE.Vector3 => {
      const dir = to.clone().sub(from).normalize();
      const normal = new THREE.Vector3(dir.z, 0, -dir.x);
      if (normal.dot(away) < 0) normal.negate();
      return normal;
    };
    const nIn = side(prev, p);
    const nOut = side(p, next);
    if (nIn.dot(nOut) > 0.999) return nIn.multiplyScalar(cell);
    return nIn.add(nOut).multiplyScalar(cell);
  }

  /** 特殊格的真模型：`baseY` 是脚底高度（支线尽端踩路面 0.005，环外草地踩 PLOT_SURFACE_Y），
   *  Z-up → Y-up 立起，正面朝 +Z（与相机同侧）。整棵子树的网格都当这一格的拾取目标。 */
  private addSpecialBuilding(
    proto: THREE.Object3D,
    tile: TileDef,
    at: THREE.Vector3,
    baseY: number,
  ): void {
    const root = new THREE.Group();
    root.position.set(at.x, baseY, at.z);
    this.group.add(root);
    const holder = new THREE.Group();
    holder.rotation.x = -Math.PI / 2;
    holder.scale.setScalar(SPECIAL_SCALE);
    const body = proto.clone(true);
    markShared(body);
    holder.add(body);
    root.add(holder);
    body.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.userData.tileCol = tile.col;
      mesh.userData.tileRow = tile.row;
      this.pickTargets.push(mesh);
    });
  }

  /** 一块地：只有一圈粉笔框和地上的建筑，框内直接是草地。 */
  private addLand(land: LandDef, cell: number): void {
    const frame = this.landFrames.get(land.id);
    if (!frame) return;
    const cx = frame.at.x;
    const cz = frame.at.z;
    const w = frame.side * 0.94;

    // 地块没有实体了，点击仍要认得出这一块：一块只有拾取用途的透明面
    const pick = new THREE.Mesh(
      new THREE.PlaneGeometry(w, w),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }),
    );
    pick.rotation.set(-Math.PI / 2, frame.yaw, 0, 'YXZ');
    pick.position.set(cx, PLOT_SURFACE_Y, cz);
    pick.userData = { landId: land.id };
    this.group.add(pick);
    this.pickTargets.push(pick);

    const chalk = this.addChalkFrame(cx, cz, w, land.size, frame.yaw);

    const baseHeight = 0.5;
    const towerWidth = w * 0.62;
    const tower = new THREE.Mesh(
      new THREE.BoxGeometry(towerWidth, baseHeight, towerWidth),
      new THREE.MeshStandardMaterial({ color: 0x808a96, roughness: 0.75 }),
    );
    tower.position.set(cx, PLOT_SURFACE_Y + baseHeight / 2, cz);
    tower.rotation.y = frame.yaw;
    tower.castShadow = true;
    tower.receiveShadow = true;
    tower.userData = { landId: land.id };
    this.group.add(tower);
    this.pickTargets.push(tower);

    const roof = new THREE.Mesh(
      new THREE.ConeGeometry(towerWidth * 0.74, 0.44, 4),
      new THREE.MeshStandardMaterial({ color: 0x7a4a3a, roughness: 0.85 }),
    );
    roof.rotation.y = frame.yaw + Math.PI / 4;
    roof.castShadow = true;
    roof.visible = false;
    roof.userData = { landId: land.id };
    this.group.add(roof);
    this.pickTargets.push(roof);

    const building = this.addBuilding(land, cx, cz, frame.yaw);

    this.landViews.set(land.id, {
      frame: chalk,
      tower,
      roof,
      baseHeight,
      towerWidth,
      prop: null,
      propKey: null,
      propEdge: null,
      building,
    });
  }

  /** 点击棋盘时取那一格的事实：有实体的建筑/特殊格按射线命中，空地按地面交点找最近格。 */
  pickAt(clientX: number, clientY: number): TileHint | null {
    const board = this.board;
    if (!board) return null;
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);

    const hit = this.raycaster.intersectObjects(this.pickTargets, false)[0];
    if (hit) {
      const data = hit.object.userData as { landId?: number; tileCol?: number; tileRow?: number };
      if (data.landId !== undefined) {
        const land = board.land(data.landId);
        if (land) return this.landHint(land, clientX, clientY);
      }
      if (data.tileCol !== undefined && data.tileRow !== undefined) {
        const def = board.tileAtGrid(data.tileCol, data.tileRow)?.tile;
        if (def) return this.tileHint(def, clientX, clientY);
      }
    }

    const ground = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(this.groundPlane, ground)) return null;
    let best: { def: TileDef; d: number } | undefined;
    for (const p of this.tilePicks) {
      const d = Math.hypot(ground.x - p.at.x, ground.z - p.at.z);
      if (!best || d < best.d) best = { def: p.def, d };
    }
    if (!best || best.d > board.cellSize * 0.72) return null;
    return this.tileHint(best.def, clientX, clientY);
  }

  private landHint(land: LandDef, clientX: number, clientY: number): TileHint {
    return {
      title: land.name,
      lines: [`${land.landType === 'commercial' ? '商业地' : '住宅地'} · 地价 $${land.price}`],
      landId: land.id,
      clientX,
      clientY,
    };
  }

  private tileHint(def: TileDef, clientX: number, clientY: number): TileHint {
    const land = def.landId === undefined ? undefined : this.board?.land(def.landId);
    if (land) return this.landHint(land, clientX, clientY);
    const kind = KIND_LABEL[def.kind];
    const lines: string[] = [];
    if (def.kind === 'coupon' && def.data.coupon) lines.push(`面额 ${def.data.coupon} 点券`);
    else if (kind !== def.name) lines.push(kind);
    return { title: def.name, lines, clientX, clientY };
  }

  clearBoard(): void {
    this.clearGroup();
    this.board = undefined;
  }

  worldOfTile(tile: number): THREE.Vector3 | undefined {
    const frame = this.ringFrames[tile];
    return frame ? frame.at.clone() : undefined;
  }

  /** `focus` 是「此刻在说话的人」（台词优先，对齐 Bevy 的镜头焦点评级）；
   *  没人说话时回到当前回合的棋子。 */
  sync(
    lands: readonly SceneLandState[],
    players: readonly ScenePlayerState[],
    dt: number,
    focus?: number,
  ): void {
    for (const state of lands) {
      const view = this.landViews.get(state.id);
      if (!view) continue;
      const owner = state.ownerColor ? new THREE.Color(state.ownerColor) : null;
      if (!view.building && state.facility) {
        // 开局盘数据里没有设施的地：真建起来那一刻才挂模型（一次），之后只切等级
        const frame = this.landFrames.get(state.id);
        if (frame) {
          view.building = this.addBuilding(
            { landType: 'commercial', buildingKind: state.facility },
            frame.at.x,
            frame.at.z,
            frame.yaw,
          );
        }
      }
      if (view.building) {
        // 有真模型：方体与纸屋顶整块收起来，按等级露一栋
        view.tower.visible = false;
        view.roof.visible = false;
        const shown = Math.max(0, Math.min(state.level, view.building.variants.length));
        view.building.root.visible = shown > 0;
        for (let i = 0; i < view.building.variants.length; i++) {
          view.building.variants[i]!.visible = i + 1 === shown;
        }
      } else {
        view.tower.material.color.copy(owner ?? new THREE.Color(this.art ? 0xb9ab8e : 0x707a86));
        view.tower.visible = state.level > 0 || (!this.art && owner !== null);
        const height = state.level > 0 ? view.baseHeight + state.level * 0.5 : 0.26;
        view.tower.scale.y = height / view.baseHeight;
        view.tower.position.y = PLOT_SURFACE_Y + height / 2;
        view.roof.visible = view.tower.visible;
        view.roof.position.y = PLOT_SURFACE_Y + height + 0.22;
      }
      this.syncProp(view, state, owner);
    }

    const screenRight = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    // 分角与站位都按「眼睛站的那一处」算：被关着的人虽然逻辑 tile 是接入点，
    // 眼睛在支线尽端，不该和接入点上的路人挤同一个圆。
    const spotOf = (p: ScenePlayerState): string =>
      p.rest ? `b:${p.rest.col},${p.rest.row}` : `t:${p.tile}`;
    const perSpot = new Map<string, number>();
    for (const p of players) perSpot.set(spotOf(p), (perSpot.get(spotOf(p)) ?? 0) + 1);
    const seen = new Set<number>();
    const placed = new Map<string, number>();
    for (const p of players) {
      seen.add(p.id);
      const spot = spotOf(p);
      const slot = placed.get(spot) ?? 0;
      placed.set(spot, slot + 1);
      const count = perSpot.get(spot) ?? 1;
      const base = p.rest
        ? this.frames.get(`${p.rest.col},${p.rest.row}`)?.at.clone()
        : this.worldOfTile(p.tile);
      if (!base) continue;
      if (p.rest) {
        const offset = REST_SPOTS[slot % REST_SPOTS.length]!;
        base.x += offset[0];
        base.z += offset[1];
      } else {
        const angle = count > 1 ? (slot / count) * Math.PI * 2 : 0;
        const radius = count > 1 ? 0.52 : 0;
        base.x += Math.cos(angle) * radius;
        base.z += Math.sin(angle) * radius;
      }

      let token = this.tokenViews.get(p.id);
      if (!token) {
        token = this.createToken(p, base);
        this.tokenViews.set(p.id, token);
      }
      token.disc.material.color.set(p.color);
      token.target.copy(base);
      const before = token.current.clone();
      token.current.lerp(token.target, Math.min(1, dt * 9));
      token.root.position.copy(token.current);

      const step = token.current.clone().sub(before);
      const moving = step.lengthSq() > 1e-6;
      const screenX = step.dot(screenRight);
      // 斜街在屏幕上几乎竖着走，横向分量读不出方向：这时保留朝向，不赌一个。
      if (moving && Math.abs(screenX) > Math.hypot(step.x, step.z) * 0.15) {
        // 镜像一拍翻过去 —— 滑过 0 的补间会让纸片在屏幕上一两帧变成一条线。
        token.facing = screenX >= 0 ? 1 : -1;
      }
      if (token.sprite) {
        token.sprite.quaternion.copy(this.camera.quaternion);
        token.sprite.scale.x = TOKEN_SPRITE_H * token.facing;
        token.clock += dt;
        const frame = Math.floor(token.clock * (moving ? 11 : 5)) % SPRITE_FRAMES;
        if (frame !== token.frame) {
          token.frame = frame;
          token.sprite.material.map!.offset.x = frame / SPRITE_FRAMES;
        }
      }
      if (p.current) {
        this.ring.visible = true;
        this.ring.position.set(token.current.x, 0.1, token.current.z);
        this.ring.rotation.z += dt * 1.6;
      }
    }
    for (const [id, token] of [...this.tokenViews]) {
      if (seen.has(id)) continue;
      this.group.remove(token.root);
      disposeTree(token.root);
      this.tokenViews.delete(id);
    }
    if (!players.some((p) => p.current)) this.ring.visible = false;

    // 镜头焦点的优先级：说话的人 > 当前回合的人。跟的是插值后的视觉位置
    // （不是逻辑格号）：跟插值后的位置，镜头才不会甩在棋子前面。
    const followed =
      (focus !== undefined ? players.find((p) => p.id === focus && this.tokenViews.has(p.id)) : undefined) ??
      players.find((p) => p.current && this.tokenViews.has(p.id));
    if (followed) {
      const at = this.tokenViews.get(followed.id)!.current;
      if (this.followSnap) {
        this.focus.copy(at);
        this.followSnap = false;
      } else {
        const k = 1 - Math.exp(-dt / FOLLOW_TAU);
        this.focus.x += (at.x - this.focus.x) * k;
        this.focus.z += (at.z - this.focus.z) * k;
      }
      this.placeCamera();
    }
  }

  /** 一颗棋子：有横条就是正对镜头的立牌，没有就退回一颗纯色棋子（参考实现的球）。 */
  /** 棋子头顶在客户区里的 CSS 像素坐标与立牌占位框；棋子还没建出来时为 `null`。 */
  tokenScreen(
    playerId: number,
  ): { x: number; y: number; width: number; height: number } | null {
    const token = this.tokenViews.get(playerId);
    if (!token) return null;
    const at = new THREE.Vector3(
      token.current.x,
      TOKEN_FEET_Y + TOKEN_SPRITE_H + 0.15,
      token.current.z,
    ).project(this.camera);
    const rect = this.renderer.domElement.getBoundingClientRect();
    const height = (TOKEN_SPRITE_H / FOLLOW_VIEW_HEIGHT) * rect.height;
    return {
      x: ((at.x + 1) / 2) * rect.width,
      y: ((1 - at.y) / 2) * rect.height,
      width: height,
      height,
    };
  }

  private createToken(p: ScenePlayerState, at: THREE.Vector3): TokenView {
    const root = new THREE.Group();
    root.position.copy(at);
    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(0.32, 24),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(p.color), transparent: true, opacity: 0.9 }),
    );
    disc.rotation.x = -Math.PI / 2;
    disc.position.y = 0.088;
    disc.renderOrder = 1;
    root.add(disc);

    const key = spriteKeyOf(p.name);
    const actor: ActorArt | null = key ? actorArtOfKey(key) : null;
    let sprite: TokenView['sprite'] = null;
    let body: TokenView['body'] = null;
    if (actor) {
      sprite = new THREE.Mesh(
        new THREE.PlaneGeometry(1, 1),
        new THREE.MeshBasicMaterial({
          map: sheetFrame(actor, 0),
          transparent: true,
          alphaTest: 0.45,
          toneMapped: false,
          side: THREE.DoubleSide,
        }),
      );
      sprite.scale.set(TOKEN_SPRITE_H, TOKEN_SPRITE_H, 1);
      sprite.position.y = TOKEN_FEET_Y + TOKEN_SPRITE_H / 2;
      sprite.quaternion.copy(this.camera.quaternion);
      root.add(sprite);
    } else {
      body = new THREE.Mesh(
        new THREE.SphereGeometry(0.32, 20, 14),
        new THREE.MeshStandardMaterial({ color: new THREE.Color(p.color), roughness: 0.45, metalness: 0.1 }),
      );
      body.castShadow = true;
      body.position.y = 0.4;
      root.add(body);
    }
    this.group.add(root);
    return {
      root,
      disc,
      sprite,
      body,
      current: at.clone(),
      target: at.clone(),
      clock: (p.id % SPRITE_FRAMES) / SPRITE_FRAMES,
      frame: 0,
      facing: 1,
    };
  }

  /** 空地归属标志物：只在 Lv0 出现；一立楼就收起来（楼本身用归属色说话）。 */
  private syncProp(view: LandView, state: SceneLandState, owner: THREE.Color | null): void {
    const want = owner && state.level === 0 ? state.propKey : null;
    if (want === view.propKey) {
      if (view.propEdge && owner) view.propEdge.color.copy(owner);
      return;
    }
    if (view.prop) {
      this.group.remove(view.prop);
      disposeTree(view.prop);
    }
    view.prop = null;
    view.propEdge = null;
    view.propKey = null;
    if (!want) return;
    const art = actorArtOfKey(want);
    const board = this.board;
    const land = board?.land(state.id);
    if (!art?.propBody || !board || !land) return;

    const size = land.size >= 2 ? 1.15 : 0.9;
    const frame = this.landFrames.get(land.id);
    const cx = frame?.at.x ?? (land.col + (land.size - 1) / 2) * board.cellSize;
    const cz = frame?.at.z ?? (land.row + (land.size - 1) / 2) * board.cellSize;
    const root = new THREE.Group();
    root.position.set(cx, 0, cz);
    root.quaternion.copy(this.camera.quaternion);

    // 地块没有厚度了，贴图再按「中心对齐格心」放就会埋进草地里一半；
    // 这里统一让底边落在格心（框心），整张图露在草地之上。
    const layerY = PLOT_SURFACE_Y + size / 2;

    const layer = (map: THREE.Texture, tint: THREE.Color | null, order: number, z: number) => {
      const material = new THREE.MeshBasicMaterial({
        map,
        transparent: true,
        alphaTest: 0.4,
        toneMapped: false,
        side: THREE.DoubleSide,
      });
      if (tint) material.color.copy(tint);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
      mesh.scale.set(size, size, 1);
      mesh.position.set(0, layerY, z);
      mesh.renderOrder = order;
      root.add(mesh);
      return mesh;
    };

    // 蒙版是实心剪影，必须退到本体**后面**（billboard 的 +Z 朝向镜头）：退到前面会靠深度测试把本体整块挡成剪影。
    const edge = art.propEdge ? layer(art.propEdge, owner, 3, -0.012) : null;
    layer(art.propBody, null, 4, 0);
    view.propEdge = edge ? (edge.material as THREE.MeshBasicMaterial) : null;
    this.group.add(root);
    view.prop = root;
    view.propKey = want;
  }

  /** 路面放置物：一格一件或被人携带，按锚点增量增删（种类变了就换立牌）。 */
  syncOccupancy(list: readonly SceneOccupancyState[]): void {
    const seen = new Set<string>();
    for (const occ of list) {
      const slot = occ.at.kind === 'tile' ? `t:${occ.at.tile}` : `c:${occ.at.by}`;
      seen.add(slot);
      const key = `${occ.kind}:${occ.god ?? ''}:${occ.label}`;
      const existing = this.occViews.get(slot);
      if (existing && existing.key !== key) this.dropOcc(slot);
      let view = this.occViews.get(slot);
      if (!view) {
        const created = this.createOccView(occ, key);
        if (!created) continue;
        view = created;
        this.occViews.set(slot, view);
      }
      this.placeOcc(view, occ);
    }
    for (const slot of [...this.occViews.keys()]) {
      if (!seen.has(slot)) this.dropOcc(slot);
    }
  }

  /** 落格放置物立在地心；被携带的炸弹每帧跟着棋子走。 */
  private createOccView(occ: SceneOccupancyState, key: string): OccView | null {
    const anchor = occ.at;
    if (anchor.kind === 'tile' && !this.worldOfTile(anchor.tile)) return null;
    const carried = anchor.kind === 'carried';
    const root = new THREE.Group();
    const file = pieceKeyOf(occ.kind, occ.god);
    const texture = file ? this.art?.pieces.get(file) ?? null : null;

    if (texture) {
      const material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        alphaTest: 0.4,
        toneMapped: false,
        side: THREE.DoubleSide,
      });
      material.userData.keepMap = true;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(PIECE_H, PIECE_H), material);
      mesh.position.y = carried ? 0 : PIECE_FEET_Y + PIECE_H / 2;
      mesh.quaternion.copy(this.camera.quaternion);
      root.add(mesh);
    } else {
      const color = OCC_COLORS[occ.kind] ?? 0xffffff;
      const marker = new THREE.Mesh(
        new THREE.CylinderGeometry(0.18, 0.18, 0.2, 14),
        new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.32, roughness: 0.4 }),
      );
      marker.position.y = 0.14;
      marker.castShadow = true;
      root.add(marker);
    }

    this.group.add(root);
    return { root, key };
  }

  private placeOcc(view: OccView, occ: SceneOccupancyState): void {
    const at = occ.at.kind === 'tile'
      ? this.worldOfTile(occ.at.tile)
      : this.carriedAnchor(occ.at.by);
    if (!at) {
      view.root.visible = false;
      return;
    }
    view.root.visible = true;
    view.root.position.copy(at);
  }

  /** 携带中的炸弹沿用棋子的插值位置：锚点算不出来时先藏起来，不留在上一帧。 */
  private carriedAnchor(by: number): THREE.Vector3 | undefined {
    const token = this.tokenViews.get(by);
    if (!token) return undefined;
    return token.current.clone().add(new THREE.Vector3(0, CARRIED_LIFT, 0));
  }

  private dropOcc(slot: string): void {
    const view = this.occViews.get(slot);
    if (!view) return;
    this.group.remove(view.root);
    disposeTree(view.root);
    this.occViews.delete(slot);
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }
}
