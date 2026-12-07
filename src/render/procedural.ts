/** 程序化素材：草地、沥青、地块粉笔框与特殊格图标。画一次，之后按 key 复用。 */
import * as THREE from 'three';
import type { TileKind } from '../core/game/board';

const cache = new Map<string, THREE.CanvasTexture>();

interface IconStyle {
  glyph: string;
  color: string;
}

const ICON_STYLE: Record<TileKind, IconStyle> = {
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

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function speckle(
  ctx: CanvasRenderingContext2D,
  size: number,
  count: number,
  colors: readonly string[],
  rand: () => number,
  min = 0.6,
  max = 2.2,
): void {
  for (let i = 0; i < count; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = min + rand() * (max - min);
    ctx.fillStyle = colors[Math.floor(rand() * colors.length)]!;
    for (const dx of [-size, 0, size]) {
      for (const dy of [-size, 0, size]) {
        if (x + dx < -4 || x + dx > size + 4 || y + dy < -4 || y + dy > size + 4) continue;
        ctx.beginPath();
        ctx.arc(x + dx, y + dy, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

export function grassTexture(): THREE.CanvasTexture {
  const texture = cached('grass', 256, (ctx) => {
    ctx.fillStyle = '#162018';
    ctx.fillRect(0, 0, 256, 256);
    speckle(ctx, 256, 1500, ['#1c2a20', '#213326', '#19241c', '#263a2a'], seeded(0x9e3779b9), 0.6, 2.4);
    ctx.strokeStyle = 'rgba(90, 120, 86, 0.28)';
    ctx.lineWidth = 1;
    const rand = seeded(0x51ed270b);
    for (let i = 0; i < 260; i++) {
      const x = rand() * 256;
      const y = rand() * 256;
      const h = 2 + rand() * 5;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + (rand() - 0.5) * 2, y - h);
      ctx.stroke();
    }
  });
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

export function roadTexture(): THREE.CanvasTexture {
  const texture = cached('road', 256, (ctx) => {
    ctx.fillStyle = '#242a30';
    ctx.fillRect(0, 0, 256, 256);
    speckle(ctx, 256, 1900, ['#2b3138', '#1e242a', '#30363d', '#272d33'], seeded(0x7f4a7c15), 0.5, 2.0);
    const rand = seeded(0x2545f491);
    ctx.strokeStyle = 'rgba(12, 15, 18, 0.45)';
    ctx.lineWidth = 1;
    for (let i = 0; i < 12; i++) {
      let x = rand() * 256;
      let y = rand() * 256;
      ctx.beginPath();
      ctx.moveTo(x, y);
      for (let k = 0; k < 5; k++) {
        x += (rand() - 0.5) * 26;
        y += (rand() - 0.5) * 26;
        ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  });
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

export function chalkFrameTexture(cells: number): THREE.CanvasTexture {
  const size = cells > 1 ? 512 : 256;
  return cached(`chalk-${cells}`, size, (ctx) => {
    const inset = size * 0.055;
    const line = size * 0.012;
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

export function iconTexture(kind: TileKind): THREE.CanvasTexture {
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
