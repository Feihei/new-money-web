// 规则层唯一的随机性来源（移植自 game_core/src/rng.rs）。
//
// 位级兼容是硬约束：Rust 侧用 `ChaCha8Rng::seed_from_u64(seed ^ TAG)`，
// 区间取数走 rand 0.9 的 `random_range`（Canon 方法），u64 走 `next_u64`。
// `tests/rng.parity.test.ts` 用 tools/oracle-rng 生成的样本逐位对拍 ——
// 这条一致性是「Rust 跑黄金轨迹、TS 重放比对」那套验收的地基。

import type { Heading } from './ids';

export const DIE_FACES = 6;

const MASK64 = (1n << 64n) - 1n;

export const STREAM_TAGS = {
  // 骰子流直接吃种子本身
  dice: 0n,
  cards: 0xca4d_5eed_0000_0001n,
  market: 0x0a0e_7700_0000_0002n,
  shop: 0x5b0f_5eed_0000_0003n,
  epoch: 0xec40_c000_0000_0004n,
  gift: 0x61f7_0000_0000_0005n,
  envelope: 0xe2e2_0000_0000_0006n,
  spawn: 0x5ba0_0000_0000_0007n,
  loot: 0x1007_0000_0000_0008n,
  god: 0x60d0_0000_0000_0009n,
  minigame: 0xa4ca_d000_0000_000an,
  lottery: 0x1077_0000_0000_000bn,
  auction: 0xa71c_0000_0000_000cn,
  service: 0x5e3c_0000_0000_000en,
  freebie: 0xf3ee_0000_0000_000fn,
  news: 0xbe5f_0000_0000_0010n,
  villain: 0x7a1a_0000_0000_0011n,
  magic: 0x9a61_c000_0000_0012n,
  start: 0x57a3_0000_0000_0013n,
  ai: 0xa1a1_0000_0000_0014n,
} as const;

export type StreamName = keyof typeof STREAM_TAGS;

/** `rand_core::SeedableRng::seed_from_u64`：PCG32 填满 32 字节密钥。 */
function seedBytesFromU64(seed: bigint): Uint8Array {
  const bytes = new Uint8Array(32);
  let state = seed & MASK64;
  const MUL = 6364136223846793005n;
  const INC = 11634580027462260723n;
  for (let i = 0; i < 32; i += 4) {
    state = (state * MUL + INC) & MASK64;
    const xorshifted = Number((((state >> 18n) ^ state) >> 27n) & 0xffff_ffffn) >>> 0;
    const rot = Number((state >> 59n) & 31n) >>> 0;
    const x = ((xorshifted >>> rot) | (xorshifted << ((32 - rot) & 31))) >>> 0;
    bytes[i] = x & 0xff;
    bytes[i + 1] = (x >>> 8) & 0xff;
    bytes[i + 2] = (x >>> 16) & 0xff;
    bytes[i + 3] = (x >>> 24) & 0xff;
  }
  return bytes;
}

function rotl(v: number, n: number): number {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

const f32View = new DataView(new ArrayBuffer(4));

function f32(v: number): number {
  f32View.setFloat32(0, v, true);
  return f32View.getFloat32(0, true);
}

/** ChaCha8 的一条流：与 rand_chacha 0.9 的 `ChaCha8Rng` 同输出、同位次。 */
export class ChaCha8 {
  private readonly input = new Uint32Array(16);
  private readonly block = new Uint32Array(16);
  private nextBlock = 0;
  private index = 16; // 16 = 当前块已耗尽，下次取数先生成

  constructor(seed: bigint) {
    const key = seedBytesFromU64(seed);
    const I = this.input;
    I[0] = 0x61707865;
    I[1] = 0x3320646e;
    I[2] = 0x79622d32;
    I[3] = 0x6b206574;
    for (let i = 0; i < 8; i++) {
      I[4 + i] =
        (key[i * 4]! | (key[i * 4 + 1]! << 8) | (key[i * 4 + 2]! << 16) | (key[i * 4 + 3]! << 24)) >>> 0;
    }
    // 计数器（64 位）与 nonce（8 字节 = 0）都在块生成时写入
  }

  private generate(): void {
    const x = this.input;
    x[12] = this.nextBlock >>> 0;
    x[13] = Math.floor(this.nextBlock / 0x1_0000_0000) >>> 0;
    x[14] = 0;
    x[15] = 0;
    const w = new Uint32Array(x);
    for (let r = 0; r < 4; r++) {
      // 列
      this.qr(w, 0, 4, 8, 12);
      this.qr(w, 1, 5, 9, 13);
      this.qr(w, 2, 6, 10, 14);
      this.qr(w, 3, 7, 11, 15);
      // 对角
      this.qr(w, 0, 5, 10, 15);
      this.qr(w, 1, 6, 11, 12);
      this.qr(w, 2, 7, 8, 13);
      this.qr(w, 3, 4, 9, 14);
    }
    for (let i = 0; i < 16; i++) this.block[i] = (w[i]! + x[i]!) >>> 0;
    this.nextBlock++;
    this.index = 0;
  }

  private qr(w: Uint32Array, a: number, b: number, c: number, d: number): void {
    w[a] = (w[a]! + w[b]!) >>> 0;
    w[d] = rotl((w[d]! ^ w[a]!) >>> 0, 16);
    w[c] = (w[c]! + w[d]!) >>> 0;
    w[b] = rotl((w[b]! ^ w[c]!) >>> 0, 12);
    w[a] = (w[a]! + w[b]!) >>> 0;
    w[d] = rotl((w[d]! ^ w[a]!) >>> 0, 8);
    w[c] = (w[c]! + w[d]!) >>> 0;
    w[b] = rotl((w[b]! ^ w[c]!) >>> 0, 7);
  }

  nextU32(): number {
    if (this.index >= 16) this.generate();
    return this.block[this.index++]!;
  }

  nextU64(): bigint {
    const lo = BigInt(this.nextU32());
    const hi = BigInt(this.nextU32());
    return (lo | (hi << 32n)) & MASK64;
  }

  /** 已经消费掉多少个 u32（= `get_word_pos`，ChaCha 的 68 位计数器在本项目里当 u64 用）。 */
  wordPos(): number {
    if (this.nextBlock === 0) return 0;
    return (this.nextBlock - 1) * 16 + this.index;
  }

  setWordPos(pos: number): void {
    const block = Math.floor(pos / 16);
    this.nextBlock = block;
    this.generate(); // 生成该块，index 归 0
    this.index = pos % 16;
  }

  /** rand 0.9 `Rng::random_range(lo..=hi)` 的 Canon 方法（有偏，一次额外抽样）。 */
  randomRange(lo: number, hi: number): number {
    const range = (hi - lo + 1) >>> 0;
    if (range === 0) return this.nextU32();
    const x = this.nextU32();
    const tmp = BigInt(x) * BigInt(range);
    let result = Number(tmp >> 32n) >>> 0;
    const loOrder = Number(tmp & 0xffff_ffffn) >>> 0;
    const negRange = (-range) >>> 0;
    if (loOrder > negRange) {
      const y = this.nextU32();
      const tmp2 = BigInt(y) * BigInt(range);
      const newHi = Number(tmp2 >> 32n) >>> 0;
      if (loOrder + newHi > 0xffff_ffff) result = (result + 1) >>> 0;
    }
    return (lo + result) >>> 0;
  }

  /** rand 0.9 `Rng::random_range(lo..=hi)` 的浮点分支（`sample_single_inclusive`）。 */
  randomRangeF32(loIn: number, hiIn: number): number {
    // Rust 侧区间端点是 f32 字面量，且这条路径直接用 `scale = high - low`，不做 max_rand 修正
    const lo = f32(loIn);
    const hi = f32(hiIn);
    const scale = f32(hi - lo);
    const x = this.nextU32();
    // [1, 2)：尾数取 x>>9（23 位），指数固定为 0 的偏移形式
    const value1_2 = 1 + (x >>> 9) / 8388608;
    const value0_1 = f32(value1_2 - 1);
    return f32(f32(value0_1 * scale) + lo);
  }
}

export interface RngPositions {
  dice: number;
  cards: number;
  market: number;
  shop: number;
  epoch: number;
  gift: number;
  envelope: number;
  spawn: number;
  loot: number;
  god: number;
  minigame: number;
  lottery: number;
  auction: number;
  service: number;
  freebie: number;
  news: number;
  villain: number;
  magic: number;
  start: number;
  ai: number;
}

const STREAM_NAMES = Object.keys(STREAM_TAGS) as StreamName[];

/** 全局唯一的随机性来源（20 条互不相干的子流）。 */
export class Rng {
  readonly seed: bigint;
  private readonly streams: Record<StreamName, ChaCha8>;

  constructor(seed: bigint) {
    this.seed = seed & MASK64;
    this.streams = {} as Record<StreamName, ChaCha8>;
    for (const name of STREAM_NAMES) {
      this.streams[name] = new ChaCha8((this.seed ^ STREAM_TAGS[name]) & MASK64);
    }
  }

  private s(name: StreamName): ChaCha8 {
    return this.streams[name];
  }

  pickNews(lo: number, hi: number): number {
    return this.s('news').randomRange(lo, hi);
  }

  pickVillain(lo: number, hi: number): number {
    return this.s('villain').randomRange(lo, hi);
  }

  pickMagic(lo: number, hi: number): number {
    return this.s('magic').randomRange(lo, hi);
  }

  pickService(lo: number, hi: number): number {
    return this.s('service').randomRange(lo, hi);
  }

  pickFreebie(lo: number, hi: number): number {
    return this.s('freebie').randomRange(lo, hi);
  }

  pickLottery(lo: number, hi: number): number {
    return this.s('lottery').randomRange(lo, hi);
  }

  pickAuction(lo: number, hi: number): number {
    return this.s('auction').randomRange(lo, hi);
  }

  pickMinigame(lo: number, hi: number): number {
    return this.s('minigame').randomRange(lo, hi);
  }

  arcadeSeed(): bigint {
    return this.s('minigame').nextU64();
  }

  pickGod(lo: number, hi: number): number {
    return this.s('god').randomRange(lo, hi);
  }

  pickSpawn(lo: number, hi: number): number {
    return this.s('spawn').randomRange(lo, hi);
  }

  pickStart(lo: number, hi: number): number {
    return this.s('start').randomRange(lo, hi);
  }

  pickHeading(): Heading {
    return this.s('start').randomRange(0, 1) === 0 ? 'Forward' : 'Backward';
  }

  pickLoot(lo: number, hi: number): number {
    return this.s('loot').randomRange(lo, hi);
  }

  pickEpochMonth(): number {
    return this.s('epoch').randomRange(1, 12);
  }

  pickGift(cards: number): number {
    return this.s('gift').randomRange(0, Math.max(1, cards) - 1);
  }

  pickEnvelopeDigit(): number {
    return this.s('envelope').randomRange(0, 9);
  }

  rollDie(): number {
    return this.s('dice').randomRange(1, DIE_FACES);
  }

  /** 牌堆流（洗牌的 `0..=i`）。 */
  pick(lo: number, hi: number): number {
    return this.s('cards').randomRange(lo, hi);
  }

  pickAi(): number {
    return this.s('ai').randomRangeF32(0, 1);
  }

  pickShop(lo: number, hi: number): number {
    return this.s('shop').randomRange(lo, hi);
  }

  /** 行情流：原版 `rand()`（0 到 32767 的整数），大盘/个股扰动与每回合交易量共用。 */
  stockRand(): number {
    return this.s('market').randomRange(0, 32767);
  }

  /** 行情流：连续浮点区间（旧接口，保留给随机性对照用例）。 */
  rangeF32(lo: number, hi: number): number {
    return this.s('market').randomRangeF32(lo, hi);
  }

  positions(): RngPositions {
    return {
      dice: this.s('dice').wordPos(),
      cards: this.s('cards').wordPos(),
      market: this.s('market').wordPos(),
      shop: this.s('shop').wordPos(),
      epoch: this.s('epoch').wordPos(),
      gift: this.s('gift').wordPos(),
      envelope: this.s('envelope').wordPos(),
      spawn: this.s('spawn').wordPos(),
      loot: this.s('loot').wordPos(),
      god: this.s('god').wordPos(),
      minigame: this.s('minigame').wordPos(),
      lottery: this.s('lottery').wordPos(),
      auction: this.s('auction').wordPos(),
      service: this.s('service').wordPos(),
      freebie: this.s('freebie').wordPos(),
      news: this.s('news').wordPos(),
      villain: this.s('villain').wordPos(),
      magic: this.s('magic').wordPos(),
      start: this.s('start').wordPos(),
      ai: this.s('ai').wordPos(),
    };
  }

  setPositions(at: RngPositions): void {
    for (const name of STREAM_NAMES) {
      this.s(name).setWordPos(at[name]);
    }
  }
}

/** 四个数字拼成一笔钱（春节红包与财神共用）。 */
export function fourDigits(leading: number, rest: [number, number, number]): number {
  return leading * 1000 + rest[0] * 100 + rest[1] * 10 + rest[2];
}
