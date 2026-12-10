/** P15c 设置的四个值、坏文件的退路，以及「旋钮压过文件」。 */
import { describe, expect, it } from 'vitest';
import type { SaveStorage } from '../src/app/save';
import {
  applyQuerySettings,
  applyWalkSpeed,
  DEFAULT_SETTINGS,
  loadSettings,
  normalizeSettings,
  saveSettings,
  SETTINGS_KEY,
  SPEED_STEPS,
} from '../src/app/settings';

function storageOf(seed?: [string, string]): SaveStorage {
  const data = new Map<string, string>();
  if (seed) data.set(seed[0], seed[1]);
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

const volumes = { bgm: 2, sfx: 3, voice: 4 };

describe('P15c 设置', () => {
  it('写进去再读出来仍是同一份；默认速度正好是某一档', () => {
    const storage = storageOf();
    const saved = { walkStepInterval: 0.08, debugPanel: true, sidePanel: 'date' as const, volumes: { bgm: 1, sfx: 4, voice: 0 } };
    saveSettings(saved, storage);
    expect(loadSettings(storage)).toEqual(saved);
    expect(storage.getItem(SETTINGS_KEY)).not.toBeNull();
    expect(SPEED_STEPS.some((step) => step.seconds === DEFAULT_SETTINGS.walkStepInterval)).toBe(true);
  });

  it('没有存储、没有文件、坏 JSON 都不崩，回落默认', () => {
    expect(loadSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings(storageOf())).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings(storageOf([SETTINGS_KEY, '{oops']))).toEqual(DEFAULT_SETTINGS);
    expect(() => saveSettings(DEFAULT_SETTINGS, null)).toThrow('浏览器不允许本地存储');
  });

  it('半份文件保留认得的格子，档位外的数只回退那一格', () => {
    expect(normalizeSettings({ walkStepInterval: 0.3 })).toEqual({
      walkStepInterval: 0.3,
      debugPanel: false,
      sidePanel: 'map',
      volumes,
    });
    expect(normalizeSettings({ walkStepInterval: 12345, debugPanel: true, sidePanel: 'date' })).toEqual({
      walkStepInterval: DEFAULT_SETTINGS.walkStepInterval,
      debugPanel: true,
      sidePanel: 'date',
      volumes,
    });
    expect(normalizeSettings({ walkStepInterval: '快', debugPanel: '开' })).toEqual(DEFAULT_SETTINGS);
  });

  it('音量三格各自越界只坏自己', () => {
    const normalized = normalizeSettings({ volumes: { bgm: 5, sfx: 1.5, voice: 0 } });
    expect(normalized.volumes).toEqual({ bgm: 2, sfx: 3, voice: 0 });
    expect(normalizeSettings({ volumes: '大' }).volumes).toEqual(volumes);
  });

  it('查询串压过文件：debug 两向都管用，读不懂的值退回文件', () => {
    const fromFile = { walkStepInterval: 0.3, debugPanel: false, sidePanel: 'map' as const, volumes };
    expect(applyQuerySettings(fromFile, '?debug=1').debugPanel).toBe(true);
    expect(applyQuerySettings({ ...fromFile, debugPanel: true }, '?debug=0').debugPanel).toBe(false);
    expect(applyQuerySettings({ ...fromFile, debugPanel: true }, '?debug=yes').debugPanel).toBe(true);
    expect(applyQuerySettings(fromFile, '?speed=0.08')).toEqual({ ...fromFile, walkStepInterval: 0.08 });
    expect(applyQuerySettings(fromFile, '?speed=0.123')).toEqual(fromFile);
    expect(applyQuerySettings(fromFile, '?side=date').sidePanel).toBe('date');
    expect(applyQuerySettings({ ...fromFile, sidePanel: 'date' }, '?side=map').sidePanel).toBe('map');
    expect(applyQuerySettings(fromFile, '?side=大').sidePanel).toBe('map');
  });

  it('音量查询串：认五档，越界不动；三格各自独立', () => {
    const fromFile = { walkStepInterval: 0.3, debugPanel: false, sidePanel: 'map' as const, volumes };
    expect(applyQuerySettings(fromFile, '?bgm=0&sfx=4&voice=1').volumes).toEqual({ bgm: 0, sfx: 4, voice: 1 });
    expect(applyQuerySettings(fromFile, '?bgm=9').volumes).toEqual(volumes);
    expect(applyQuerySettings(fromFile, '?voice=abc').volumes).toEqual(volumes);
  });

  it('行走速度每帧写回规则：改了设置，规则层那个数跟着变', () => {
    const rules = { walkStepInterval: 0.18 };
    applyWalkSpeed(rules, { walkStepInterval: 0.45, debugPanel: false, sidePanel: 'map', volumes });
    expect(rules.walkStepInterval).toBe(0.45);
    applyWalkSpeed(rules, { walkStepInterval: 0.45, debugPanel: false, sidePanel: 'map', volumes });
    expect(rules.walkStepInterval).toBe(0.45);
  });
});
