/** three.js 表现层：棋盘、地块与棋子。只读 core 的世界，不反向推进规则。 */
import * as THREE from 'three';
import type { BoardDef, TileDef, TileKind } from '../core/game/board';
import type { BuildingKind } from '../core/game/board';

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

export interface SceneLandState {
  id: number;
  ownerColor: string | null;
  level: number;
  landType: string;
}

export interface ScenePlayerState {
  id: number;
  tile: number;
  color: string;
  current: boolean;
}

/** 路上的一件放置物；`kind` 是规则层的种类名，`label` 是给人看的那两个字。 */
export interface SceneOccupancyState {
  tile: number;
  kind: string;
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
  mesh: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshStandardMaterial>;
  current: THREE.Vector3;
  target: THREE.Vector3;
}

interface LandView {
  base: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  tower: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  baseColor: number;
  baseHeight: number;
  towerWidth: number;
}

interface OccView {
  root: THREE.Group;
  key: string;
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
  private readonly occViews = new Map<number, OccView>();
  private readonly landViews = new Map<number, LandView>();
  private readonly tileMeshes: THREE.Object3D[] = [];
  private readonly pickTargets: THREE.Object3D[] = [];
  private readonly ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
  private board: BoardDef | undefined;
  private span = 20;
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
      new THREE.TorusGeometry(0.46, 0.06, 10, 32),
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
    const half = Math.max(this.span * 0.53, 6);
    const halfW = Math.max(half * aspect, this.span * 0.5);
    const halfH = Math.max(half, this.span * 0.5 / aspect);
    this.camera.left = -halfW;
    this.camera.right = halfW;
    this.camera.top = halfH;
    this.camera.bottom = -halfH;
    this.camera.updateProjectionMatrix();
  }

  private clearGroup(): void {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      child.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else mat?.dispose();
        const sprite = obj as THREE.Sprite;
        if (sprite.isSprite) sprite.material.map?.dispose();
      });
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

  build(board: BoardDef): void {
    this.clearGroup();
    this.board = board;
    this.span = this.spanOf(board);
    const cell = board.cellSize;

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(board.gridCols * cell + 2, board.gridRows * cell + 2),
      new THREE.MeshStandardMaterial({ color: 0x14181d, roughness: 0.95 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(((board.gridCols - 1) * cell) / 2, -0.12, ((board.gridRows - 1) * cell) / 2);
    ground.receiveShadow = true;
    this.group.add(ground);

    const slabGeo = new THREE.BoxGeometry(cell * 0.92, 0.14, cell * 0.92);
    for (const tile of board.tiles) {
      this.addTileSlab(tile, slabGeo, cell);
      for (const branch of tile.branch?.tiles ?? []) this.addTileSlab(branch, slabGeo, cell);
    }

    for (const land of board.lands) {
      const w = land.size * cell * 0.94;
      const baseColor = land.landType === 'commercial' ? 0x3d5a5a : 0x4a5c3f;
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

      this.landViews.set(land.id, { base, tower, baseColor, baseHeight, towerWidth });
    }

    const center = new THREE.Vector3(((board.gridCols - 1) * cell) / 2, 0, ((board.gridRows - 1) * cell) / 2);
    const dir = new THREE.Vector3(1, 1.15, 1).normalize();
    this.camera.position.copy(center).addScaledVector(dir, Math.max(this.span * 1.6, 24));
    this.camera.lookAt(center);
    this.camera.updateProjectionMatrix();
    this.resize();
  }

  private addTileSlab(tile: TileDef, geo: THREE.BoxGeometry, cell: number): void {
    const slab = new THREE.Mesh(
      geo,
      new THREE.MeshStandardMaterial({
        color: TILE_COLORS[tile.kind],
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

    const label = labelSprite(tile.name);
    label.position.set(tile.col * cell, 1.05, tile.row * cell);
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
      if (owner) view.base.material.color.copy(owner).multiplyScalar(0.5);
      else view.base.material.color.setHex(view.baseColor);
      view.tower.material.color.copy(owner ?? new THREE.Color(0x707a86));
      view.tower.visible = state.level > 0 || owner !== null;
      const height = state.level > 0 ? view.baseHeight + state.level * 0.5 : 0.26;
      view.tower.scale.y = height / view.baseHeight;
      view.tower.position.y = 0.08 + height / 2;
    }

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
      const radius = count > 1 ? 0.32 : 0;
      base.x += Math.cos(angle) * radius;
      base.z += Math.sin(angle) * radius;
      base.y = 0.42;

      let token = this.tokenViews.get(p.id);
      if (!token) {
        const mesh = new THREE.Mesh(
          new THREE.CylinderGeometry(0.3, 0.34, 0.62, 20),
          new THREE.MeshStandardMaterial({ color: new THREE.Color(p.color), roughness: 0.45, metalness: 0.1 }),
        );
        mesh.castShadow = true;
        mesh.position.copy(base);
        this.group.add(mesh);
        token = { mesh, current: base.clone(), target: base.clone() };
        this.tokenViews.set(p.id, token);
      }
      token.mesh.material.color.set(p.color);
      token.target.copy(base);
      token.current.lerp(token.target, Math.min(1, dt * 9));
      token.mesh.position.copy(token.current);
      if (p.current) {
        this.ring.visible = true;
        this.ring.position.set(token.current.x, 0.1, token.current.z);
        this.ring.rotation.z += dt * 1.6;
      }
    }
    for (const [id, token] of [...this.tokenViews]) {
      if (seen.has(id)) continue;
      this.group.remove(token.mesh);
      token.mesh.geometry.dispose();
      token.mesh.material.dispose();
      this.tokenViews.delete(id);
    }
    if (!players.some((p) => p.current)) this.ring.visible = false;
  }

  /** 路面放置物：一格一件，按 `tile` 增量增删（种类变了就换标记）。 */
  syncOccupancy(list: readonly SceneOccupancyState[]): void {
    const seen = new Set<number>();
    for (const occ of list) {
      seen.add(occ.tile);
      const existing = this.occViews.get(occ.tile);
      if (existing && existing.key === occ.kind) continue;
      if (existing) this.dropOcc(occ.tile);
      const base = this.worldOfTile(occ.tile);
      if (!base) continue;
      const color = OCC_COLORS[occ.kind] ?? 0xffffff;
      const root = new THREE.Group();
      const marker = new THREE.Mesh(
        new THREE.CylinderGeometry(0.18, 0.18, 0.2, 14),
        new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.32, roughness: 0.4 }),
      );
      marker.position.y = 0.14;
      marker.castShadow = true;
      root.add(marker);
      const sprite = labelSprite(occ.label);
      sprite.position.y = 0.7;
      sprite.scale.multiplyScalar(0.6);
      root.add(sprite);
      root.position.copy(base);
      this.group.add(root);
      this.occViews.set(occ.tile, { root, key: occ.kind });
    }
    for (const tile of [...this.occViews.keys()]) {
      if (!seen.has(tile)) this.dropOcc(tile);
    }
  }

  private dropOcc(tile: number): void {
    const view = this.occViews.get(tile);
    if (!view) return;
    this.group.remove(view.root);
    view.root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      mesh.geometry?.dispose();
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat?.dispose();
      const sprite = obj as THREE.Sprite;
      if (sprite.isSprite) sprite.material.map?.dispose();
    });
    this.occViews.delete(tile);
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }
}
