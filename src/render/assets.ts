/** 本地美术素材的闸门：盘上有就用，没有（或加载失败）就退回程序化几何。
 *
 * 与参考实现同一条纪律：素材不入库，所以「缺文件」是正常状态而不是错误 ——
 * 这里一声不响地回落到几何，调用方不用各自判一遍。
 */
import * as THREE from 'three';
import type { TileKind } from '../core/game/board';
import type { God } from '../core/game/gods';

const ROOT = '/assets';

/** 一条待机横条切几帧（4096×512 → 8 格 512×512；近景镜头约 1:1 屏幕像素）。设计常量，不靠图片自述。 */
export const SPRITE_FRAMES = 8;

/**
 * 诨名 → 素材键。sprite 横条、道具图标与语音目录各有各的拼写，
 * 这张表只收前两套（语音键在 `characters.json` 的 id 上）。
 */
const ROSTER: readonly (readonly [string, string])[] = [
  ['姬百年', 'jibainian'],
  ['莱息', 'laixi'],
  ['玛租', 'mazu'],
  ['贺兰山', 'helanshan'],
  ['温久枝', 'wenjiuzhi'],
  ['范一文', 'fanyiwen'],
  ['多吉', 'duoji'],
  ['阿香', 'axiang'],
  ['陆仁佳', 'lvrenjia'],
  ['塔萝', 'taluo'],
  ['索元', 'suoyuan'],
  ['滑铁卢', 'huatielu'],
  ['沈万三', 'shenwansan'],
  ['包太太', 'baotai'],
  ['雷当', 'leidang'],
  ['葛守田', 'geshoutian'],
];

/** 名字 → sprite/prop 键；表外的人（测试夹具、临时对手）没有脸也没有道具。 */
export function spriteKeyOf(name: string): string | null {
  return ROSTER.find(([who]) => who === name)?.[1] ?? null;
}

/** 特殊格圆盘图标：文件名与枚举名只差一个下划线（god_deity → goddeity）。 */
const DISC_FILE: Record<Exclude<TileKind, 'property' | 'road'>, string> = {
  bank: 'bank',
  stock: 'stock',
  fate: 'fate',
  card: 'card',
  jail: 'jail',
  hospital: 'hospital',
  lottery: 'lottery',
  god_deity: 'goddeity',
  neutral: 'neutral',
  transport: 'transport',
  coupon: 'coupon',
  shop: 'shop',
  arcade: 'arcade',
  company: 'company',
  news: 'news',
  magic: 'magic',
};

/** 十二位神明与五种道路放置物的立牌（`pieces/`，透明底方图）。 */
const GOD_FILE: Record<God, string> = {
  BigRich: 'god_bigrich',
  SmallRich: 'god_smallrich',
  BigFortune: 'god_bigfortune',
  SmallFortune: 'god_smallfortune',
  BigPoor: 'god_bigpoor',
  SmallPoor: 'god_smallpoor',
  BigDoom: 'god_bigdoom',
  SmallDoom: 'god_smalldoom',
  Angel: 'god_angel',
  Devil: 'god_devil',
  LandDeity: 'god_landdeity',
  Death: 'god_death',
};

const OCC_FILE: Record<string, string> = {
  Roadblock: 'icon_roadblock',
  Mine: 'icon_mine',
  TimeBomb: 'icon_timebomb',
  Dog: 'icon_dog',
  Chest: 'icon_chest',
};

/** 放置物的素材键：神明按位，其余按种类；没有素材时返回 `null`（退回程序化几何）。 */
export function pieceKeyOf(kind: string, god?: God): string | null {
  if (kind === 'God') return god ? GOD_FILE[god] : null;
  return OCC_FILE[kind] ?? null;
}

export function spriteUrl(key: string): string {
  return `${ROOT}/sprite/${key}.png`;
}

export function propUrl(key: string, edge: boolean): string {
  return `${ROOT}/prop/${key}${edge ? '_edge' : ''}.png`;
}

export function cardUrl(id: string): string {
  return `${ROOT}/cards/${id}.png`;
}

export function uiUrl(name: string): string {
  return `${ROOT}/ui/${name}`;
}

const images = new Map<string, HTMLImageElement>();
const missing = new Set<string>();
const textures = new Map<string, THREE.Texture>();

function loadOne(rel: string): Promise<void> {
  if (images.has(rel) || missing.has(rel)) return Promise.resolve();
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      images.set(rel, img);
      resolve();
    };
    img.onerror = () => {
      missing.add(rel);
      resolve();
    };
    img.src = `${ROOT}/${rel}`;
  });
}

/** 并行预载；失败的文件进 `missing`，之后不再重试，也不再报错。 */
export async function loadImages(rels: readonly string[]): Promise<void> {
  await Promise.all([...new Set(rels)].map(loadOne));
}

/** 已载入图片 → 缓存的 sRGB 贴图；没载入（或载入失败）就是 `null`。 */
export function textureOf(rel: string): THREE.Texture | null {
  const hit = textures.get(rel);
  if (hit) return hit;
  const img = images.get(rel);
  if (!img) return null;
  const texture = new THREE.Texture(img);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  textures.set(rel, texture);
  return texture;
}

/** 棋盘全套贴图；任一张缺失只让那一处退回几何。 */
export interface BoardArt {
  grass: THREE.Texture | null;
  plate: THREE.Texture | null;
  road: THREE.Texture | null;
  chalkFrame: THREE.Texture | null;
  chalkCorner: THREE.Texture | null;
  discs: Partial<Record<TileKind, THREE.Texture>>;
  /** 神明与道路放置物立牌，键是 `pieceKeyOf` 的返回值。 */
  pieces: Map<string, THREE.Texture>;
}

const GRASS = 'textures/road/grass.png';
const PLATE = 'textures/board/plate.png';
const ROAD_UNIT = 'textures/road/units/straight_orth.png';
const CHALK_FRAME = 'textures/board/chalk_frame.png';
const CHALK_CORNER = 'textures/board/chalk_corner.png';

export async function loadBoardArt(): Promise<BoardArt> {
  const discKinds = Object.keys(DISC_FILE) as Exclude<TileKind, 'property' | 'road'>[];
  const pieceKeys = [...Object.values(GOD_FILE), ...Object.values(OCC_FILE)];
  await loadImages([
    GRASS,
    PLATE,
    ROAD_UNIT,
    CHALK_FRAME,
    CHALK_CORNER,
    ...discKinds.map((kind) => `textures/disc/${DISC_FILE[kind]}.png`),
    ...pieceKeys.map((key) => `pieces/${key}.png`),
  ]);
  const discs: Partial<Record<TileKind, THREE.Texture>> = {};
  for (const kind of discKinds) {
    const tex = textureOf(`textures/disc/${DISC_FILE[kind]}.png`);
    if (tex) discs[kind] = tex;
  }
  const pieces = new Map<string, THREE.Texture>();
  for (const key of pieceKeys) {
    const tex = textureOf(`pieces/${key}.png`);
    if (tex) pieces.set(key, tex);
  }
  return {
    grass: textureOf(GRASS),
    plate: textureOf(PLATE),
    road: textureOf(ROAD_UNIT),
    chalkFrame: textureOf(CHALK_FRAME),
    chalkCorner: textureOf(CHALK_CORNER),
    discs,
    pieces,
  };
}

/** 一位角色的三张图：待机横条、道具本体、道具归属色蒙版。 */
export interface ActorArt {
  spriteKey: string;
  sheet: THREE.Texture;
  propBody: THREE.Texture | null;
  propEdge: THREE.Texture | null;
}

const actors = new Map<string, ActorArt>();

/** 预载这一桌人的脸与道具（缺谁只是谁退回几何/没有标志物）。 */
export async function loadActors(names: readonly string[]): Promise<Map<string, ActorArt>> {
  const keys = [...new Set(names.map(spriteKeyOf).filter((k): k is string => k !== null))];
  await loadImages(
    keys.flatMap((key) => [
      `sprite/${key}.png`,
      `prop/${key}.png`,
      `prop/${key}_edge.png`,
    ]),
  );
  const out = new Map<string, ActorArt>();
  for (const name of names) {
    const key = spriteKeyOf(name);
    if (!key) continue;
    const sheet = textureOf(`sprite/${key}.png`);
    if (!sheet) continue;
    const art: ActorArt = {
      spriteKey: key,
      sheet,
      propBody: textureOf(`prop/${key}.png`),
      propEdge: textureOf(`prop/${key}_edge.png`),
    };
    actors.set(name, art);
    out.set(name, art);
  }
  return out;
}

/** 同步取已预载的演员素材；没预载就是 `null`。 */
export function actorArtOf(name: string): ActorArt | null {
  return actors.get(name) ?? null;
}

/** 按素材键取演员（地块归属标志物只知道键，不知道名字）。 */
export function actorArtOfKey(key: string): ActorArt | null {
  for (const art of actors.values()) if (art.spriteKey === key) return art;
  return null;
}

/** 一张横条的某一帧：克隆贴图改 offset/repeat，底图仍只有一份。 */
export function sheetFrame(art: ActorArt, frame: number): THREE.Texture {
  const texture = art.sheet.clone();
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.repeat.set(1 / SPRITE_FRAMES, 1);
  texture.offset.set((frame % SPRITE_FRAMES) / SPRITE_FRAMES, 0);
  texture.needsUpdate = true;
  return texture;
}
