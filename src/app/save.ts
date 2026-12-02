/** 单槽位本地存档（P15b）：`localStorage` 里一格里放「哪张盘 + 哪个快照」。 */
import type { GameSnapshot } from '../core/game/snapshot';
import { SAVE_VERSION } from '../core/game/snapshot';

export const SAVE_KEY = 'new-money-web/save/v1';

export interface SaveFile {
  version: number;
  boardId: string;
  playerCount: number;
  snapshot: GameSnapshot;
}

/** `localStorage` 的窄接口：测试用假存储，浏览器用真的。 */
export interface SaveStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function browserStorage(): SaveStorage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

export type SaveRead = { file: SaveFile; why?: undefined } | { file?: undefined; why: string };

/** 菜单那半：「有没有存档、为什么读不了」与「读出来的是什么」共用这一个入口。 */
export function readSave(storage: SaveStorage | null = browserStorage() ?? null): SaveRead {
  if (storage === null) return { why: '浏览器不允许本地存储' };
  const text = storage.getItem(SAVE_KEY);
  if (text === null) return { why: '还没有存档' };
  try {
    return { file: parseSave(text) };
  } catch (err) {
    return { why: err instanceof Error ? err.message : String(err) };
  }
}

export function parseSave(text: string): SaveFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('存档不是有效的 JSON');
  }
  if (!isRecord(raw)) throw new Error('存档不是一个对象');
  if (raw.version !== SAVE_VERSION) {
    throw new Error(`存档版本 ${String(raw.version)} 与当前 ${SAVE_VERSION} 不一致`);
  }
  if (typeof raw.boardId !== 'string' || raw.boardId.length === 0) {
    throw new Error('存档没有记录棋盘');
  }
  if (
    typeof raw.playerCount !== 'number' ||
    !Number.isInteger(raw.playerCount) ||
    raw.playerCount < 1 ||
    raw.playerCount > 4
  ) {
    throw new Error('存档里的人数不对');
  }
  const snapshot = raw.snapshot;
  if (!isRecord(snapshot)) throw new Error('存档缺少快照');
  if (snapshot.version !== SAVE_VERSION) {
    throw new Error(`快照版本 ${String(snapshot.version)} 与当前 ${SAVE_VERSION} 不一致`);
  }
  if (!Array.isArray(snapshot.players) || snapshot.players.length !== raw.playerCount) {
    throw new Error('存档里的人数与快照不一致');
  }
  return {
    version: SAVE_VERSION,
    boardId: raw.boardId,
    playerCount: raw.playerCount,
    snapshot: snapshot as unknown as GameSnapshot,
  };
}

export function writeSave(file: SaveFile, storage: SaveStorage | null = browserStorage() ?? null): void {
  if (storage === null) throw new Error('浏览器不允许本地存储');
  storage.setItem(
    SAVE_KEY,
    JSON.stringify({
      version: SAVE_VERSION,
      boardId: file.boardId,
      playerCount: file.playerCount,
      snapshot: file.snapshot,
    }),
  );
}

export function clearSave(storage: SaveStorage | null = browserStorage() ?? null): void {
  storage?.removeItem(SAVE_KEY);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
