//! 随机流样本生成器：给 TS 侧的 `src/core/rng.ts` 做逐位对拍。
//!
//! 算法与 Rust 规则层完全同一套：`ChaCha8Rng::seed_from_u64(seed ^ TAG)`，
//! 区间取数走 `rand 0.9` 的 `random_range`（Canon 方法），u64 走 `next_u64`。
//! 输出 JSON：每条样本带 (stream, seed, kind, 参数, 抽样)。
//!
//! 运行：`cargo run -q --manifest-path tools/oracle-rng/Cargo.toml > tests/fixtures/rng_samples.json`

use rand::{Rng, RngCore, SeedableRng};
use rand_chacha::ChaCha8Rng;
use serde_json::{json, Value};

const CARDS_TAG: u64 = 0xCA4D_5EED_0000_0001;
const MARKET_TAG: u64 = 0x0A0E_7700_0000_0002;
const SHOP_TAG: u64 = 0x5B0F_5EED_0000_0003;
const EPOCH_TAG: u64 = 0xEC40_C000_0000_0004;
const GIFT_TAG: u64 = 0x61F7_0000_0000_0005;
const ENVELOPE_TAG: u64 = 0xE2E2_0000_0000_0006;
const SPAWN_TAG: u64 = 0x5BA0_0000_0000_0007;
const LOOT_TAG: u64 = 0x1007_0000_0000_0008;
const GOD_TAG: u64 = 0x60D0_0000_0000_0009;
const MINIGAME_TAG: u64 = 0xA4CA_D000_0000_000A;
const LOTTERY_TAG: u64 = 0x1077_0000_0000_000B;
const AUCTION_TAG: u64 = 0xA71C_0000_0000_000C;
const SERVICE_TAG: u64 = 0x5E3C_0000_0000_000E;
const FREEBIE_TAG: u64 = 0xF3EE_0000_0000_000F;
const NEWS_TAG: u64 = 0xBE5F_0000_0000_0010;
const VILLAIN_TAG: u64 = 0x7A1A_0000_0000_0011;
const MAGIC_TAG: u64 = 0x9A61_C000_0000_0012;
const START_TAG: u64 = 0x57A3_0000_0000_0013;
const AI_TAG: u64 = 0xA1A1_0000_0000_0014;

fn tag(name: &str) -> u64 {
    match name {
        "dice" => 0, // 骰子流直接吃种子本身
        "cards" => CARDS_TAG,
        "market" => MARKET_TAG,
        "shop" => SHOP_TAG,
        "epoch" => EPOCH_TAG,
        "gift" => GIFT_TAG,
        "envelope" => ENVELOPE_TAG,
        "spawn" => SPAWN_TAG,
        "loot" => LOOT_TAG,
        "god" => GOD_TAG,
        "minigame" => MINIGAME_TAG,
        "lottery" => LOTTERY_TAG,
        "auction" => AUCTION_TAG,
        "service" => SERVICE_TAG,
        "freebie" => FREEBIE_TAG,
        "news" => NEWS_TAG,
        "villain" => VILLAIN_TAG,
        "magic" => MAGIC_TAG,
        "start" => START_TAG,
        "ai" => AI_TAG,
        other => panic!("unknown stream {other}"),
    }
}

fn new_stream(name: &str, seed: u64) -> ChaCha8Rng {
    ChaCha8Rng::seed_from_u64(seed ^ tag(name))
}

fn main() {
    let seeds: [u64; 6] = [
        0,
        1,
        42,
        0x5EED_0000_0000_0001,
        0xDEAD_BEEF_CAFE_BABE,
        123_456_789_012_345,
    ];
    // 各流的典型区间：覆盖 1..=6、0..=0、0..=51、0..=9、0..=255 等边界。
    let ranges: [(&str, u32, u32); 8] = [
        ("dice", 1, 6),
        ("cards", 0, 0),
        ("cards", 0, 1),
        ("cards", 0, 51),
        ("envelope", 0, 9),
        ("lottery", 0, 35),
        ("minigame", 0, 2),
        ("auction", 0, 300),
    ];
    let float_ranges: [(&str, f32, f32); 3] =
        [("market", 0.94, 1.06), ("ai", 0.0, 1.0), ("market", -0.05, 0.05)];

    let mut cases: Vec<Value> = Vec::new();

    for &seed in &seeds {
        for &(stream, lo, hi) in &ranges {
            let mut rng = new_stream(stream, seed);
            let draws: Vec<u32> = (0..64).map(|_| rng.random_range(lo..=hi)).collect();
            cases.push(json!({
                "stream": stream, "seed": seed.to_string(), "kind": "range",
                "lo": lo, "hi": hi, "draws": draws,
            }));
        }
        for &(stream, lo, hi) in &float_ranges {
            let mut rng = new_stream(stream, seed);
            let draws: Vec<u32> = (0..32)
                .map(|_| rng.random_range(lo..=hi).to_bits())
                .collect();
            cases.push(json!({
                "stream": stream, "seed": seed.to_string(), "kind": "f32",
                "lo": lo, "hi": hi, "draws_bits": draws,
            }));
        }
        for stream in ["minigame", "spawn", "dice"] {
            let mut rng = new_stream(stream, seed);
            let draws: Vec<String> = (0..8).map(|_| rng.next_u64().to_string()).collect();
            cases.push(json!({
                "stream": stream, "seed": seed.to_string(), "kind": "u64", "draws": draws,
            }));
        }
        // 水位：抽 37 个 u32 之后读水位，再读 8 个 u32；另有一条 seek 回到该水位复读。
        {
            let mut rng = new_stream("dice", seed);
            for _ in 0..37 {
                rng.next_u32();
            }
            let pos = rng.get_word_pos().to_string();
            let after: Vec<u32> = (0..8).map(|_| rng.next_u32()).collect();
            let mut rewound = new_stream("dice", seed);
            let pos_u: u128 = pos.parse().unwrap();
            rewound.set_word_pos(pos_u);
            let replayed: Vec<u32> = (0..8).map(|_| rewound.next_u32()).collect();
            cases.push(json!({
                "stream": "dice", "seed": seed.to_string(), "kind": "seek",
                "after_words": 37, "pos": pos, "draws": after, "replay": replayed,
            }));
        }
    }

    let doc = json!({ "generator": "tools/oracle-rng", "cases": cases });
    println!("{}", serde_json::to_string_pretty(&doc).unwrap());
}
