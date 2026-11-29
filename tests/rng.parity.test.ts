// 随机流对拍：参数从 tools/oracle-rng 生成，算法在 Rust 侧就是规则层真用的那一套。
// 任何一位对不上都说明 TS 的 ChaCha8 / 区间取数 / 水位语义与规则层分叉了。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ChaCha8, Rng, STREAM_TAGS, type StreamName } from '../src/core/rng';

interface RangeCase {
  stream: StreamName;
  seed: string;
  kind: 'range';
  lo: number;
  hi: number;
  draws: number[];
}
interface F32Case {
  stream: StreamName;
  seed: string;
  kind: 'f32';
  lo: number;
  hi: number;
  draws_bits: number[];
}
interface U64Case {
  stream: StreamName;
  seed: string;
  kind: 'u64';
  draws: string[];
}
interface SeekCase {
  stream: StreamName;
  seed: string;
  kind: 'seek';
  after_words: number;
  pos: string;
  draws: number[];
  replay: number[];
}
type Case = RangeCase | F32Case | U64Case | SeekCase;

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/rng_samples.json', import.meta.url)), 'utf8'),
) as { cases: Case[] };

function streamFor(stream: StreamName, seed: string): ChaCha8 {
  return new ChaCha8(BigInt(seed) ^ STREAM_TAGS[stream]);
}

describe('rng parity with Rust', () => {
  it('fixture is non-trivial', () => {
    expect(fixture.cases.length).toBeGreaterThan(50);
  });

  for (const [i, c] of fixture.cases.entries()) {
    it(`case #${i} ${c.stream}/${c.kind}/seed=${c.seed}`, () => {
      const rng = streamFor(c.stream, c.seed);
      switch (c.kind) {
        case 'range':
          expect(c.draws.map(() => rng.randomRange(c.lo, c.hi))).toEqual(c.draws);
          break;
        case 'f32': {
          const got = c.draws_bits.map(() => {
            const v = rng.randomRangeF32(c.lo, c.hi);
            const buf = new DataView(new ArrayBuffer(4));
            buf.setFloat32(0, v, true);
            return buf.getUint32(0, true);
          });
          expect(got).toEqual(c.draws_bits);
          break;
        }
        case 'u64':
          expect(c.draws.map(() => rng.nextU64().toString())).toEqual(c.draws);
          break;
        case 'seek': {
          for (let n = 0; n < c.after_words; n++) rng.nextU32();
          expect(rng.wordPos().toString()).toBe(c.pos);
          expect(c.draws.map(() => rng.nextU32())).toEqual(c.draws);
          // 回到同一水位应当复读同一段
          const rewound = streamFor(c.stream, c.seed);
          rewound.setWordPos(Number(c.pos));
          expect(c.replay.map(() => rewound.nextU32())).toEqual(c.replay);
          break;
        }
      }
    });
  }

  it('public stream API maps to the same tags', () => {
    const seed = 42n;
    const rng = new Rng(seed);
    const dice = new ChaCha8(seed ^ STREAM_TAGS.dice);
    const cards = new ChaCha8(seed ^ STREAM_TAGS.cards);
    for (let i = 0; i < 32; i++) {
      expect(rng.rollDie()).toBe(dice.randomRange(1, 6));
      expect(rng.pick(0, 51)).toBe(cards.randomRange(0, 51));
    }
  });

  it('positions round-trip through setPositions', () => {
    const rng = new Rng(1234n);
    for (let i = 0; i < 20; i++) rng.rollDie();
    for (let i = 0; i < 7; i++) rng.pick(0, 30);
    for (let i = 0; i < 3; i++) rng.rangeF32(0.94, 1.06);
    const at = rng.positions();
    const next = [rng.rollDie(), rng.rollDie(), rng.pick(0, 30)];

    const again = new Rng(1234n);
    again.setPositions(at);
    expect([again.rollDie(), again.rollDie(), again.pick(0, 30)]).toEqual(next);
  });
});
