/** three.js 表现层：棋盘、地块与棋子。只读 core 的世界，不反向推进规则。 */
import * as THREE from 'three';
import type { BoardDef, TileDef, TileKind } from '../core/game/board';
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
import { markShared, setForLand, type BuildingModels, type BuildingSet } from './buildings';
import { chalkFrameTexture, grassTexture, iconTexture, roadTexture } from './procedural';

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

const FACILITY_LABEL: Record<BuildingKind, string> = {
  mall: '购物中心',
  hotel: '旅馆',
  gas_station: '加油站',
  lab: '研究所',
  park: '公园',
};

const TOKEN_SPRITE_H = 1.5;
const TOKEN_FEET_Y = 0.16;

/** 跟随取景：纵向可见多少世界单位（棋子约占屏幕的四分之一高）。 */
const FOLLOW_VIEW_HEIGHT = 4.7;
/** 焦距跟着当前棋子走的平滑时间常数（参考实现的 CAM_FOLLOW_TAU）。 */
const FOLLOW_TAU = 0.12;

/** 神明立牌：一位神或一枚道具在地面上的高度与落脚点。 */
const GOD_PIECE_H = 1.55;
const GOD_FEET_Y = 0.1;
const ICON_PIECE_H = 0.62;
const ICON_FEET_Y = 0.16;
/** 被携带的定时炸弹悬在棋子头顶（参考实现同一条锚点）。 */
const CARRIED_LIFT = 1.72;
const CARRIED_LABEL_Y = 0.62;

export interface SceneLandState {
  id: number;
  ownerColor: string | null;
  level: number;
  landType: string;
  /** 空地归属标志物的素材键；`null` = 没主或没有这件道具。 */
  propKey: string | null;
}

export interface ScenePlayerState {
  id: number;
  tile: number;
  color: string;
  current: boolean;
  /** 角色表里的诨名：决定用哪张待机横条。 */
  name: string;
}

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

export interface HoverInfo {
  title: string;
  lines: string[];
  landId?: number;
  clientX: number;
  clientY: number;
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
  base: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  tower: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  roof: THREE.Mesh<THREE.ConeGeometry, THREE.MeshStandardMaterial>;
  baseColor: number;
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

function labelSprite(text: string): THREE.Sprite {
  const pad = 12;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d canvas unavailable');
  const font = '600 30px "Noto Sans SC", "Microsoft YaHei", sans-serif';
  ctx.font = font;
  const width = Math.ceil(ctx.measureText(text).width) + pad * 2;
  canvas.width = width;
  canvas.height = 48;
  ctx.font = font;
  ctx.fillStyle = 'rgba(12, 15, 19, 0.72)';
  ctx.beginPath();
  ctx.roundRect(0, 0, width, 48, 10);
  ctx.fill();
  ctx.fillStyle = '#e8edf2';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, width / 2, 25);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
  const sprite = new THREE.Sprite(material);
  const scale = 0.011;
  sprite.scale.set(width * scale, 48 * scale, 1);
  return sprite;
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
  private readonly tileMeshes: THREE.Object3D[] = [];
  private readonly pickTargets: THREE.Object3D[] = [];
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
  private hovered: THREE.Object3D | null = null;
  private hoverInfo: HoverInfo | null = null;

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
    this.tileMeshes.length = 0;
    this.pickTargets.length = 0;
    this.hovered = null;
    this.hoverInfo = null;
    this.ring.visible = false;
  }

  build(board: BoardDef, art: BoardArt | null = null, models: BuildingModels | null = null): void {
    this.clearGroup();
    this.board = board;
    this.art = art;
    this.models = models;
    this.span = this.spanOf(board);
    const cell = board.cellSize;

    const grass = art?.grass ? art.grass.clone() : grassTexture();
    grass.wrapS = THREE.RepeatWrapping;
    grass.wrapT = THREE.RepeatWrapping;
    grass.repeat.set(board.gridCols, board.gridRows);
    grass.needsUpdate = true;
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(board.gridCols * cell + 2, board.gridRows * cell + 2),
      new THREE.MeshStandardMaterial({ map: grass, color: 0xffffff, roughness: 0.95 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(((board.gridCols - 1) * cell) / 2, -0.12, ((board.gridRows - 1) * cell) / 2);
    ground.receiveShadow = true;
    this.group.add(ground);

    this.addRoadNetwork(board, cell);

    const slabGeo = new THREE.BoxGeometry(cell * 0.92, 0.14, cell * 0.92);
    for (const tile of board.tiles) {
      this.addTileSlab(tile, slabGeo, cell);
      for (const branch of tile.branch?.tiles ?? []) this.addTileSlab(branch, slabGeo, cell);
    }

    for (const land of board.lands) {
      const w = land.size * cell * 0.94;
      const baseColor = this.art
        ? land.landType === 'commercial'
          ? 0xcfd3c4
          : 0xd6d2bc
        : land.landType === 'commercial'
          ? 0x3d5a5a
          : 0x4a5c3f;
      const base = new THREE.Mesh(
        new THREE.BoxGeometry(w, 0.16, w),
        new THREE.MeshStandardMaterial({ color: baseColor, roughness: 0.9 }),
      );
      const cx = (land.col + (land.size - 1) / 2) * cell;
      const cz = (land.row + (land.size - 1) / 2) * cell;
      base.position.set(cx, 0, cz);
      base.receiveShadow = true;
      base.castShadow = true;
      base.userData = { landId: land.id };
      this.group.add(base);
      this.pickTargets.push(base);

      if (this.art?.plate) {
        const sheet = new THREE.Mesh(
          new THREE.PlaneGeometry(w * 0.99, w * 0.99),
          new THREE.MeshBasicMaterial({
            map: this.art.plate,
            transparent: true,
            depthWrite: false,
            toneMapped: false,
          }),
        );
        sheet.rotation.x = -Math.PI / 2;
        sheet.position.set(cx, 0.082, cz);
        sheet.renderOrder = 0;
        this.group.add(sheet);
      }

      this.addChalkFrame(cx, cz, w, land.size);

      const baseHeight = 0.5;
      const towerWidth = w * 0.62;
      const tower = new THREE.Mesh(
        new THREE.BoxGeometry(towerWidth, baseHeight, towerWidth),
        new THREE.MeshStandardMaterial({ color: 0x808a96, roughness: 0.75 }),
      );
      tower.position.set(cx, 0.08 + baseHeight / 2, cz);
      tower.castShadow = true;
      tower.receiveShadow = true;
      tower.userData = { landId: land.id };
      this.group.add(tower);
      this.pickTargets.push(tower);

      const roof = new THREE.Mesh(
        new THREE.ConeGeometry(towerWidth * 0.74, 0.44, 4),
        new THREE.MeshStandardMaterial({ color: 0x7a4a3a, roughness: 0.85 }),
      );
      roof.rotation.y = Math.PI / 4;
      roof.castShadow = true;
      roof.visible = false;
      roof.userData = { landId: land.id };
      this.group.add(roof);
      this.pickTargets.push(roof);

      const building = this.addBuilding(land, cx, cz);

      this.landViews.set(land.id, {
        base,
        tower,
        roof,
        baseColor,
        baseHeight,
        towerWidth,
        prop: null,
        propKey: null,
        propEdge: null,
        building,
      });
    }

    const center = new THREE.Vector3(((board.gridCols - 1) * cell) / 2, 0, ((board.gridRows - 1) * cell) / 2);
    this.focus.copy(center);
    this.followSnap = true;
    this.placeCamera();
    this.camera.updateProjectionMatrix();
    this.resize();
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

  /** 地块边框：有美术就用粉笔角片拼外框，没有就退回程序化虚线。 */
  private addChalkFrame(cx: number, cz: number, w: number, cells: number): void {
    const art = this.art;
    if (art?.chalkCorner && cells >= 2) {
      const q = w * 0.5;
      const corners = [
        [-1, -1, 0],
        [1, -1, -Math.PI / 2],
        [1, 1, Math.PI],
        [-1, 1, Math.PI / 2],
      ] as const;
      for (const [sx, sz, angle] of corners) {
        const piece = new THREE.Mesh(
          new THREE.PlaneGeometry(q, q),
          new THREE.MeshBasicMaterial({
            map: art.chalkCorner,
            color: 0x4a453c,
            transparent: true,
            depthWrite: false,
            toneMapped: false,
          }),
        );
        piece.rotation.set(-Math.PI / 2, 0, angle);
        piece.position.set(cx + (sx * w) / 4, 0.086, cz + (sz * w) / 4);
        piece.renderOrder = 1;
        this.group.add(piece);
      }
      return;
    }
    const frame = new THREE.Mesh(
      new THREE.PlaneGeometry(w * 0.99, w * 0.99),
      new THREE.MeshBasicMaterial({
        map: art?.chalkFrame ?? chalkFrameTexture(cells),
        color: art?.chalkFrame ? 0x4a453c : 0xffffff,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    frame.rotation.x = -Math.PI / 2;
    frame.position.set(cx, 0.084, cz);
    frame.renderOrder = 1;
    this.group.add(frame);
  }

  /** 一块地的真建筑：整套模型都克隆好、只切可见性。 */
  private addBuilding(
    land: { landType: string; buildingKind?: BuildingKind },
    cx: number,
    cz: number,
  ): BuildingView | null {
    const models = this.models;
    if (!models) return null;
    const set: BuildingSet | null = setForLand(models, land);
    if (!set) return null;

    const root = new THREE.Group();
    root.position.set(cx, 0.09, cz);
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

  /** 主环与分支连成一组沥青带；地块与格子的方砖压在上面，缝里露出路面。 */
  private addRoadNetwork(board: BoardDef, cell: number): void {
    const links: [TileDef, TileDef][] = [];
    for (let i = 0; i < board.tiles.length; i++) {
      links.push([board.tiles[i]!, board.tile(i + 1)!]);
    }
    for (const tile of board.tiles) {
      const branch = tile.branch;
      if (!branch || branch.tiles.length === 0) continue;
      links.push([tile, branch.tiles[0]!]);
      for (let i = 0; i < branch.tiles.length - 1; i++) {
        links.push([branch.tiles[i]!, branch.tiles[i + 1]!]);
      }
    }

    const plain = this.art?.road
      ? null
      : new THREE.MeshStandardMaterial({ map: roadTexture(), color: 0xffffff, roughness: 0.98, metalness: 0 });
    for (const [a, b] of links) {
      const dx = (b.col - a.col) * cell;
      const dz = (b.row - a.row) * cell;
      const len = Math.hypot(dx, dz);
      if (len <= 0.001) continue;
      let material = plain;
      if (this.art?.road) {
        const map = this.art.road.clone();
        map.wrapS = THREE.RepeatWrapping;
        map.wrapT = THREE.RepeatWrapping;
        map.repeat.set(Math.max(1, Math.round(len / cell)), 1);
        map.needsUpdate = true;
        material = new THREE.MeshStandardMaterial({ map, color: 0xffffff, roughness: 0.98, metalness: 0 });
      }
      const strip = new THREE.Mesh(new THREE.BoxGeometry(len + cell * 0.3, 0.02, cell * 0.46), material!);
      strip.position.set(((a.col + b.col) / 2) * cell, -0.105, ((a.row + b.row) / 2) * cell);
      strip.rotation.y = Math.atan2(-dz, dx);
      strip.receiveShadow = true;
      this.group.add(strip);
    }
  }

  private addTileSlab(tile: TileDef, geo: THREE.BoxGeometry, cell: number): void {
    const asphalt = tile.kind === 'road';
    const art = this.art;
    const slab = new THREE.Mesh(
      geo,
      new THREE.MeshStandardMaterial({
        color: asphalt ? (art ? 0x6d747c : 0xffffff) : art ? 0xb9b3a0 : TILE_COLORS[tile.kind],
        map: asphalt && !art ? roadTexture() : null,
        roughness: 0.85,
        metalness: 0.05,
      }),
    );
    slab.position.set(tile.col * cell, 0, tile.row * cell);
    slab.receiveShadow = true;
    slab.userData = { tileName: tile.name, tileKind: tile.kind, landId: tile.landId };
    this.group.add(slab);
    this.tileMeshes.push(slab);
    this.pickTargets.push(slab);

    if (art?.plate && !asphalt) {
      const plate = new THREE.Mesh(
        new THREE.PlaneGeometry(cell * 0.9, cell * 0.9),
        new THREE.MeshBasicMaterial({
          map: art.plate,
          transparent: true,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      plate.rotation.x = -Math.PI / 2;
      plate.position.set(tile.col * cell, 0.072, tile.row * cell);
      plate.renderOrder = 1;
      this.group.add(plate);
    }

    if (art?.road && asphalt) {
      const road = new THREE.Mesh(
        new THREE.PlaneGeometry(cell * 0.94, cell * 0.94),
        new THREE.MeshBasicMaterial({ map: art.road, toneMapped: false }),
      );
      road.rotation.x = -Math.PI / 2;
      road.position.set(tile.col * cell, 0.071, tile.row * cell);
      road.renderOrder = 1;
      this.group.add(road);
    }

    const disc = art?.discs[tile.kind] ?? null;    if (disc) {
      const icon = new THREE.Mesh(
        new THREE.PlaneGeometry(cell * 0.88, cell * 0.88),
        new THREE.MeshBasicMaterial({
          map: disc,
          transparent: true,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      icon.rotation.x = -Math.PI / 2;
      icon.position.set(tile.col * cell, 0.076, tile.row * cell);
      icon.renderOrder = 2;
      this.group.add(icon);
    } else if (tile.kind !== 'property' && tile.kind !== 'road') {
      const icon = new THREE.Mesh(
        new THREE.PlaneGeometry(cell * 0.62, cell * 0.62),
        new THREE.MeshBasicMaterial({
          map: iconTexture(tile.kind),
          transparent: true,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      icon.rotation.x = -Math.PI / 2;
      icon.position.set(tile.col * cell, 0.078, tile.row * cell);
      icon.renderOrder = 2;
      this.group.add(icon);
    }

    const label = labelSprite(tile.name);
    label.position.set(tile.col * cell, 2.15, tile.row * cell);
    // 跟随镜头是近景取景，标签按整盘时代的尺寸会盖住半屏，收到与棋子同宽。
    label.scale.multiplyScalar(0.45);
    this.group.add(label);
  }

  private landTitle(landId: number): string {
    const land = this.board?.land(landId);
    return land?.name ?? `地块 ${landId}`;
  }

  updateHover(clientX: number, clientY: number): HoverInfo | null {
    if (!this.board) return null;
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickTargets, false);
    const hit = hits[0];
    if (!hit) {
      this.hoverInfo = null;
      return null;
    }
    const data = hit.object.userData as { tileName?: string; tileKind?: TileKind; landId?: number };
    const landId = data.landId;
    const land = landId === undefined ? undefined : this.board.land(landId);
    if (land) {
      this.hoverInfo = {
        title: land.name,
        lines: [
          `${land.landType === 'commercial' ? '商业地' : '住宅地'} · 地价 $${land.price}`,
          land.buildingKind ? `设施：${FACILITY_LABEL[land.buildingKind]}` : '可建住宅',
        ],
        landId: land.id,
        clientX,
        clientY,
      };
    } else if (data.tileName) {
      this.hoverInfo = {
        title: data.tileName,
        lines: [KIND_LABEL[data.tileKind ?? 'neutral']],
        clientX,
        clientY,
      };
    } else {
      this.hoverInfo = null;
    }
    return this.hoverInfo;
  }

  getHover(): HoverInfo | null {
    return this.hoverInfo;
  }

  clearBoard(): void {
    this.clearGroup();
    this.board = undefined;
  }

  worldOfTile(tile: number): THREE.Vector3 | undefined {
    const def = this.board?.tile(tile);
    if (!def || !this.board) return undefined;
    return new THREE.Vector3(def.col * this.board.cellSize, 0, def.row * this.board.cellSize);
  }

  sync(lands: readonly SceneLandState[], players: readonly ScenePlayerState[], dt: number): void {
    for (const state of lands) {
      const view = this.landViews.get(state.id);
      if (!view) continue;
      const owner = state.ownerColor ? new THREE.Color(state.ownerColor) : null;
      if (this.art) {
        view.base.material.color.setHex(view.baseColor);
        // 有楼的地靠整块地的归属色说话（模型保持原色，与参考实现的描边同一个意思）
        if (owner) view.base.material.color.lerp(owner, view.building ? 0.35 : 0.18);
      } else if (owner) view.base.material.color.copy(owner).multiplyScalar(0.5);
      else view.base.material.color.setHex(view.baseColor);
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
        view.tower.position.y = 0.08 + height / 2;
        view.roof.visible = view.tower.visible;
        view.roof.position.y = 0.08 + height + 0.22;
      }
      this.syncProp(view, state, owner);
    }

    const screenRight = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const perTile = new Map<number, number>();
    for (const p of players) perTile.set(p.tile, (perTile.get(p.tile) ?? 0) + 1);
    const seen = new Set<number>();
    const placed = new Map<number, number>();
    for (const p of players) {
      seen.add(p.id);
      const slot = placed.get(p.tile) ?? 0;
      placed.set(p.tile, slot + 1);
      const count = perTile.get(p.tile) ?? 1;
      const base = this.worldOfTile(p.tile);
      if (!base) continue;
      const angle = count > 1 ? (slot / count) * Math.PI * 2 : 0;
      const radius = count > 1 ? 0.52 : 0;
      base.x += Math.cos(angle) * radius;
      base.z += Math.sin(angle) * radius;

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

    // 镜头跟着当前棋子的视觉位置走（不是逻辑格号）：跟插值后的位置，镜头才不会甩在棋子前面。
    const active = players.find((p) => p.current && this.tokenViews.has(p.id));
    if (active) {
      const at = this.tokenViews.get(active.id)!.current;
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
    const cx = (land.col + (land.size - 1) / 2) * board.cellSize;
    const cz = (land.row + (land.size - 1) / 2) * board.cellSize;
    const root = new THREE.Group();
    root.position.set(cx, 0, cz);
    root.quaternion.copy(this.camera.quaternion);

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
      mesh.position.set(0, 0.1 + size / 2, z);
      mesh.renderOrder = order;
      root.add(mesh);
      return mesh;
    };

    const edge = art.propEdge ? layer(art.propEdge, owner, 3, 0.012) : null;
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
    const god = occ.kind === 'God' && texture !== null;

    if (texture) {
      const height = god ? GOD_PIECE_H : ICON_PIECE_H;
      const material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        alphaTest: 0.4,
        toneMapped: false,
        side: THREE.DoubleSide,
      });
      material.userData.keepMap = true;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(height, height), material);
      mesh.position.y = carried ? 0 : (god ? GOD_FEET_Y : ICON_FEET_Y) + height / 2;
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

    const sprite = labelSprite(occ.label);
    sprite.position.y = carried
      ? CARRIED_LABEL_Y
      : texture && occ.kind === 'God'
        ? GOD_FEET_Y + GOD_PIECE_H + 0.24
        : texture
          ? ICON_FEET_Y + ICON_PIECE_H + 0.18
          : 0.7;
    sprite.scale.multiplyScalar(0.6);
    root.add(sprite);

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
