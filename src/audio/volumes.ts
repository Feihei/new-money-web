/** 三条音量总线：0..4 五档，默认 BGM 50 / 音效 75 / 语音 100。 */

export type VolumeBus = 'bgm' | 'sfx' | 'voice';

export interface Volumes {
  bgm: number;
  sfx: number;
  voice: number;
}

export const VOLUME_LABELS: readonly string[] = ['0%', '25%', '50%', '75%', '100%'];

export const DEFAULT_VOLUMES: Volumes = { bgm: 2, sfx: 3, voice: 4 };

export function isVolumeLevel(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4;
}

export function normalizeVolumes(raw: unknown): Volumes {
  const obj = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    bgm: isVolumeLevel(obj.bgm) ? obj.bgm : DEFAULT_VOLUMES.bgm,
    sfx: isVolumeLevel(obj.sfx) ? obj.sfx : DEFAULT_VOLUMES.sfx,
    voice: isVolumeLevel(obj.voice) ? obj.voice : DEFAULT_VOLUMES.voice,
  };
}

/** 档位 → HTMLAudio / GainNode 的线性音量。 */
export function gainOf(level: number): number {
  return Math.max(0, Math.min(4, level)) / 4;
}
