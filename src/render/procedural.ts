/** 程序化素材：草地、沥青、地块粉笔框与特殊格图标。画一次，之后按 key 复用。 */
import * as THREE from 'three';
import type { TileKind } from '../core/game/board';

const cache = new Map<string, THREE.CanvasTexture>();

interface IconStyle {
  glyph: string;
  color: string;
}

const ICON_STYLE: Record<TileKind | 'park', IconStyle> = {
  property: { glyph: '地', color: '#7f9a70' },
  bank: { glyph: '银', color: '#6aa8e0' },
  stock: { glyph: '证', color: '#55c2b8' },
  fate: { glyph: '命', color: '#a98ae0' },
  card: { glyph: '机', color: '#b28ae0' },
  jail: { glyph: '狱', color: '#d07070' },
  hospital: { glyph: '医', color: '#e08a6a' },
  lottery: { glyph: '彩', color: '#e0b050' },
  god_deity: { glyph: '神', color: '#d8c060' },
  neutral: { glyph: '空', color: '#8a97a3' },
  road: { glyph: '路', color: '#7e8a96' },
  transport: { glyph: '车', color: '#8aa5c0' },
  coupon: { glyph: '券', color: '#6cc07a' },
  shop: { glyph: '店', color: '#e09a5a' },
  arcade: { glyph: '游', color: '#e070a0' },
  company: { glyph: '公', color: '#8a9ae0' },
  news: { glyph: '新', color: '#5cc8dc' },
  magic: { glyph: '魔', color: '#b070d0' },
  park: { glyph: '园', color: '#6fbf73' },
};

function cached(key: string, size: number, paint: (ctx: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const hit = cache.get(key);
  if (hit) return hit;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d canvas unavailable');
  paint(ctx);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  cache.set(key, texture);
  return texture;
}

type Rgb = readonly [number, number, number];

const GRASS_DARK: Rgb = [44, 66, 34];
const GRASS_MID: Rgb = [84, 112, 46];
const GRASS_LIGHT: Rgb = [128, 152, 72];
const ASPHALT_DARK: Rgb = [28, 32, 37];
const ASPHALT_MID: Rgb = [42, 48, 54];
const ASPHALT_LIGHT: Rgb = [64, 70, 77];

const ROAD_EDGE_GREEN = 0.22;

function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000;
}

function smooth(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** 可无缝平铺的 value noise：晶格坐标按 period 回绕，u/v 取 [0,1) 的归一化纹理坐标。 */
function tileNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const fx = smooth(x - xi);
  const fy = smooth(y - yi);
  const x0 = ((xi % period) + period) % period;
  const y0 = ((yi % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const y1 = (y0 + 1) % period;
  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

function fbm(u: number, v: number, period: number, octaves: number, seed: number): number {
  let sum = 0;
  let norm = 0;
  let amp = 0.5;
  let p = period;
  for (let o = 0; o < octaves; o++) {
    sum += amp * tileNoise(u, v, p, seed + o * 1013);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** 三色渐变：t=0 底色，0.5 中间调，1 亮部。 */
function ramp(dark: Rgb, mid: Rgb, light: Rgb, t: number): Rgb {
  return t < 0.5 ? mixRgb(dark, mid, t * 2) : mixRgb(mid, light, (t - 0.5) * 2);
}

/** 底色 + 低频斑块 + 高频颗粒 + 像素级噪点。 */
function grain(x: number, y: number, u: number, v: number, period: number, seed: number): number {
  const patch = fbm(u, v, 4, 4, seed);
  const clump = fbm(u, v, period, 3, seed ^ 0x51ed270b);
  const micro = hash2(x, y, seed ^ 0x9e3779b9);
  return clamp01(0.5 + (patch - 0.5) * 0.8 + (clump - 0.5) * 0.75 + (micro - 0.5) * 0.28);
}

function paintPixels(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  at: (x: number, y: number) => Rgb,
): void {
  const img = ctx.createImageData(width, height);
  const data = img.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = at(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function grassPixel(x: number, y: number, size: number): Rgb {
  return ramp(GRASS_DARK, GRASS_MID, GRASS_LIGHT, grain(x, y, x / size, y / size, 32, 0x1b873593));
}

function asphaltPixel(x: number, y: number, size: number): Rgb {
  return ramp(ASPHALT_DARK, ASPHALT_MID, ASPHALT_LIGHT, grain(x, y, x / size, y / size, 40, 0x7f4a7c15));
}

export function grassTexture(): THREE.CanvasTexture {
  const size = 256;
  const texture = cached('grass', size, (ctx) => {
    paintPixels(ctx, size, size, (x, y) => grassPixel(x, y, size));
  });
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

/** 纯沥青底 + 噪波，不含白线；供路口圆垫使用，保证与街带同一套颗粒。 */
export function asphaltTexture(): THREE.CanvasTexture {
  const size = 256;
  const texture = cached('asphalt', size, (ctx) => {
    paintPixels(ctx, size, size, (x, y) => asphaltPixel(x, y, size));
  });
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

/** 一格路面：程序化草地边带 + 噪波沥青 + 程序化白线（中央虚线、两侧边线）。 */
export function roadTexture(): THREE.CanvasTexture {
  const size = 256;
  const texture = cached('road', size, (ctx) => {
    const top = Math.round(size * ROAD_EDGE_GREEN);
    const bottom = size - top;
    const center = (size - 1) / 2;
    const dashPeriod = size / 5;
    const dashLength = dashPeriod * 0.7;
    const paint = (x: number, y: number): Rgb => {
      const u = x / size;
      const v = y / size;
      if (y < top || y >= bottom) return grassPixel(x, y, size);
      let rgb = asphaltPixel(x, y, size);
      const edgeLine = (y >= top + 2 && y < top + 5) || (y >= bottom - 5 && y < bottom - 2);
      const phase = ((x % dashPeriod) + dashPeriod) % dashPeriod;
      const centerLine = Math.abs(y - center) < 4.5 && phase < dashLength;
      if (edgeLine || centerLine) {
        // 磨损：线条沿噪波轻微断续，不是纯白硬边
        const wear = 0.72 + 0.24 * hash2(x, y, 0x85ebca6b);
        rgb = mixRgb(rgb, [232, 235, 232], wear);
      }
      return rgb;
    };
    paintPixels(ctx, size, size, paint);
  });
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

export function chalkFrameTexture(cells: number): THREE.CanvasTexture {
  const size = cells > 1 ? 512 : 256;
  return cached(`chalk-${cells}`, size, (ctx) => {
    const inset = size * 0.055;
    const line = size * 0.016;
    ctx.lineCap = 'round';
    for (let pass = 0; pass < 3; pass++) {
      ctx.strokeStyle = pass === 0 ? 'rgba(224, 231, 222, 0.62)' : 'rgba(224, 231, 222, 0.24)';
      ctx.lineWidth = line * (pass === 0 ? 1 : 0.55);
      ctx.setLineDash([size * 0.07, size * 0.045]);
      ctx.lineDashOffset = pass * size * 0.018;
      ctx.strokeRect(inset, inset, size - inset * 2, size - inset * 2);
    }
    ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(232, 238, 230, 0.5)';
    ctx.lineWidth = line * 0.8;
    const tick = size * 0.05;
    for (const [x, y, sx, sy] of [
      [inset, inset, 1, 1],
      [size - inset, inset, -1, 1],
      [inset, size - inset, 1, -1],
      [size - inset, size - inset, -1, -1],
    ] as const) {
      ctx.beginPath();
      ctx.moveTo(x + sx * tick, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y + sy * tick);
      ctx.stroke();
    }
  });
}

export function iconTexture(kind: TileKind | 'park'): THREE.CanvasTexture {
  return cached(`icon-${kind}`, 256, (ctx) => {
    const { glyph, color } = ICON_STYLE[kind];
    const c = 128;
    const glow = ctx.createRadialGradient(c, c, 40, c, c, 118);
    glow.addColorStop(0, 'rgba(10, 14, 18, 0.86)');
    glow.addColorStop(0.82, 'rgba(10, 14, 18, 0.82)');
    glow.addColorStop(1, 'rgba(10, 14, 18, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(c, c, 118, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = color;
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(c, c, 102, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(240, 246, 250, 0.28)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(c, c, 88, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = '#f0f4f8';
    ctx.font = '700 116px "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(glyph, c, c + 4);
  });
}
