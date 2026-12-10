/** P15c 玩家设置：行走速度、调试面板、右栏下格与三条音量总线，单键落在 localStorage。 */
import { DEFAULT_VOLUMES, isVolumeLevel, normalizeVolumes, type Volumes } from '../audio/volumes';
import { browserStorage, type SaveStorage } from './save';

export const SETTINGS_KEY = 'new-money-web/settings/v1';

/** 速度档：`秒/格` 与显示名。`0` 与 `GameRules.instant()` 同义。 */
export const SPEED_STEPS: readonly { seconds: number; label: string }[] = [
  { seconds: 0, label: '瞬间' },
  { seconds: 0.08, label: '很快' },
  { seconds: 0.18, label: '默认' },
  { seconds: 0.3, label: '慢' },
  { seconds: 0.45, label: '很慢' },
];

/** 对局右栏下格显示什么：棋盘小地图，或者今天几月几号。 */
export type SidePanel = 'map' | 'date';

export interface Settings {
  walkStepInterval: number;
  debugPanel: boolean;
  sidePanel: SidePanel;
  volumes: Volumes;
}

export const DEFAULT_SETTINGS: Settings = {
  walkStepInterval: 0.18,
  debugPanel: false,
  sidePanel: 'map',
  volumes: { ...DEFAULT_VOLUMES },
};

/** 只认识的键：缺一格用默认值，坏值也只用默认值填那一格。 */
export function normalizeSettings(raw: unknown): Settings {
  const obj = isRecord(raw) ? raw : {};
  const speed = SPEED_STEPS.some((step) => step.seconds === obj.walkStepInterval)
    ? (obj.walkStepInterval as number)
    : DEFAULT_SETTINGS.walkStepInterval;
  const debug = typeof obj.debugPanel === 'boolean' ? obj.debugPanel : DEFAULT_SETTINGS.debugPanel;
  const side = obj.sidePanel === 'date' || obj.sidePanel === 'map' ? obj.sidePanel : DEFAULT_SETTINGS.sidePanel;
  return { walkStepInterval: speed, debugPanel: debug, sidePanel: side, volumes: normalizeVolumes(obj.volumes) };
}

export function loadSettings(storage: SaveStorage | null = browserStorage() ?? null): Settings {
  if (storage === null) return { ...DEFAULT_SETTINGS };
  let text: string | null;
  try {
    text = storage.getItem(SETTINGS_KEY);
  } catch (err) {
    console.warn('读设置失败，按默认值运行', err);
    return { ...DEFAULT_SETTINGS };
  }
  if (text === null) return { ...DEFAULT_SETTINGS };
  try {
    return normalizeSettings(JSON.parse(text));
  } catch (err) {
    console.warn('设置文件损坏，按默认值运行', err);
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(
  settings: Settings,
  storage: SaveStorage | null = browserStorage() ?? null,
): void {
  if (storage === null) throw new Error('浏览器不允许本地存储');
  storage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

/**
 * 快照/冒烟入口：`?debug=1` 强制开、`?debug=0` 强制关，别的值退回文件；
 * `?speed=<秒>` 只在五个档位里认，认不出同样退回文件。
 */
export function applyQuerySettings(settings: Settings, search: string): Settings {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const next = { ...settings };

  const debug = params.get('debug');
  if (debug === '1') next.debugPanel = true;
  else if (debug === '0') next.debugPanel = false;

  const side = params.get('side');
  if (side === 'map' || side === 'date') next.sidePanel = side;

  const rawSpeed = params.get('speed');
  if (rawSpeed !== null) {
    const parsed = Number(rawSpeed);
    if (SPEED_STEPS.some((step) => step.seconds === parsed)) next.walkStepInterval = parsed;
  }

  const volumes = { ...next.volumes };
  let touched = false;
  for (const bus of ['bgm', 'sfx', 'voice'] as const) {
    const raw = params.get(bus);
    if (raw === null) continue;
    const parsed = Number(raw);
    if (isVolumeLevel(parsed)) {
      volumes[bus] = parsed;
      touched = true;
    }
  }
  if (touched) next.volumes = volumes;
  return next;
}

/** 行走速度是偏好：每帧把它写回规则，读档换进来的旧值会在下一帧被改回来。 */
export function applyWalkSpeed(rules: { walkStepInterval: number }, settings: Settings): void {
  if (rules.walkStepInterval !== settings.walkStepInterval) {
    rules.walkStepInterval = settings.walkStepInterval;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
