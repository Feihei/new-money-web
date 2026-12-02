/** P15b：单槽位存储的读写与「读不出来就说为什么」。 */
import { describe, expect, it } from 'vitest';
import { parseSave, readSave, SAVE_KEY, writeSave, type SaveFile, type SaveStorage } from '../src/app/save';
import { SAVE_VERSION, type GameSnapshot } from '../src/core/game/snapshot';

function storageOf(seed?: [string, string]): SaveStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  if (seed) data.set(seed[0], seed[1]);
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function snapshot(): GameSnapshot {
  return {
    version: SAVE_VERSION,
    players: [{}, {}],
  } as unknown as GameSnapshot;
}

const file = (over: Partial<SaveFile> = {}): SaveFile => ({
  version: SAVE_VERSION,
  boardId: 'prototype',
  playerCount: 2,
  snapshot: snapshot(),
  ...over,
});

describe('P15b 存档槽', () => {
  it('写进去再读出来是同一份（含盘号与人数）', () => {
    const storage = storageOf();
    writeSave(file(), storage);
    const read = readSave(storage);
    expect(read.file?.boardId).toBe('prototype');
    expect(read.file?.playerCount).toBe(2);
    expect(read.file?.snapshot).toEqual(snapshot());
  });

  it('空格子、坏 JSON、版本不对、人数对不上各自说得出为什么', () => {
    expect(readSave(storageOf()).why).toBe('还没有存档');
    expect(readSave(storageOf([SAVE_KEY, '{oops'])).why).toBe('存档不是有效的 JSON');

    const old = JSON.stringify({ ...file(), version: SAVE_VERSION + 1 });
    expect(readSave(storageOf([SAVE_KEY, old])).why).toContain('存档版本');

    const mismatch = JSON.stringify({ ...file(), playerCount: 3 });
    expect(readSave(storageOf([SAVE_KEY, mismatch])).why).toBe('存档里的人数与快照不一致');

    const noBoard = JSON.stringify({ ...file(), boardId: '' });
    expect(readSave(storageOf([SAVE_KEY, noBoard])).why).toBe('存档没有记录棋盘');
  });

  it('没有存储时不会假装写成功', () => {
    expect(readSave(null).why).toBe('浏览器不允许本地存储');
    expect(() => writeSave(file(), null)).toThrow('浏览器不允许本地存储');
  });

  it('parseSave 只接受对象且把版本钉在当前档', () => {
    expect(() => parseSave('[]')).toThrow('存档不是一个对象');
    const ok = parseSave(JSON.stringify(file()));
    expect(ok.version).toBe(SAVE_VERSION);
    expect(ok.snapshot.version).toBe(SAVE_VERSION);
  });
});
