# P13 魔法屋 — 实现规格（TS 移植版）

> 依据：`reference/game_core/src/magic.rs`、`reference/game_core/tests/magic.rs`（41 条）、
> `reference/docs/PLAN.md#L1035-L1126`。
> 范围：P13a（一屏 + 12 法术）+ P13c（条件由规则层摇、名单不上屏）。P13b（被动门 + 嫁祸卡）已完成，不重做。

## 1. 目标与玩法形状

踩到魔法屋格时**当场**：

1. 用 `pickMagic` 子流按权重摇一条筛选条件（11 条，总权重 21；「走路的人」权重 1，其余各 2）；
2. 用这条条件筛人，筛空则重摇，最多 32 次；钉住条件（`MagicFilterOverride`）时跳过重摇；
3. 名单写进 `MagicRitual.draft`，**不上屏**；
4. 直接把「法术」那一屏挂成 `Pending::MagicSpell(filter)`，发 `MagicOffered`；
5. 玩家点一道法术（`MagicSpellPicked`）→ 整份交给被动门（`submitJob`），门里的收尾发 `MagicCast` / `MagicBlocked` 并交还回合；拍卖成交时把回合押给拍卖台（不写 `TurnEnd`）。

三条不可动摇的纪律：

- **规则层与表现层同一判据**：筛选、法术可用性、免疫都由规则层类型/表决定，面板只念。
- **草稿与窗口同生同灭**：谁清窗口谁交回合；空名单也必须发 `MagicCast(targets: [])` 并交还回合。
- **免疫来自构造方式**：12 道里只有坐牢/住院构造「事」过门（可被免罪卡挡、可嫁祸）；停留/转向直接写状态，其余八道根本不进那条路；神明（大福神/大衰神）不改变女巫的结果与天数。

## 2. 现状与差距

| 位置 | 现状 | P13 需要的改动 |
|---|---|---|
| `src/core/game/magic.ts` | 不存在 | 新建：11 条件、12 法术、权重、摇/筛、落格系统、施法系统、`castStep`、`finishWitch` |
| `src/core/game/player.ts` | 无性别组件 | 加 `Gender`；`PlayerSetup.gender`；`spawnPlayers` 装配 |
| `src/core/game/pending.ts` | 无魔法屋窗口 | 加 `{ kind:'MagicSpell'; filter }` |
| `src/core/game/msgs.ts` | 无魔法屋消息 | 加 `MagicOffered/MagicSpellPicked/MagicCast/MagicBlocked` |
| `src/core/game/passive.ts` | `Step` 无 Spell/FateDraw；`Tail` 无 Witch；`affairOf` 无法术；`finish` 无 Witch | 扩联合、门、收尾；`Job` 加 `effected/blockedByCard` |
| `src/core/game/settle.ts` | 无 `ownedLands/bankAllCash/upgradeWitch` | 补三个方法 |
| `src/core/game/landing.ts` | `magic → 'Magic'` 已映射；`decisionSystem` 不认 MagicSpell | `decisionSystem` 加 MagicSpell 的离开分支（不认别的回答） |
| `src/core/game/world.ts` | 未注册魔法屋 | 注册资源 + 落格链 + 施法系统 |
| `src/app/controller.ts` | 无魔法屋模态/播报 | 建模态、回调、日志、`characters.json` 的 gender |
| `src/ui/screens.ts` | `HudModal` 无 Magic | 加 `Magic` 模态与 `onMagic` 回调 |
| `tests/` | 无 magic 测试 | 新建 `tests/magic.test.ts` |

已就位、不要重写：`rng.pickMagic(lo,hi)`（magic 子流）、`TileKind.magic` 与棋盘渲染（颜色/格名）、`Inventory.clearAll()`、`auction.canOpen`、`Ledger.damageLands`、`PassiveGate`、`gainCard`。

## 3. 数据契约

不新增 JSON 资产。性别来自 `public/assets/data/characters.json` 的 `gender` 字段（`"Male"|"Female"`）；缺省时按座位奇偶：P0 男、P1 女（与参考夹具一致）。

### 3.1 11 条条件（顺序即累计区间序）

| 枚举 | 文案 | 权重 |
|---|---|---|
| `Walker` | 走路的人 | 1 |
| `TopDeposit` | 存款最多 | 2 |
| `AllGirls` | 所有女生 | 2 |
| `AllBoys` | 所有男生 | 2 |
| `OnBike` | 开机车 | 2 |
| `OnCar` | 开汽车 | 2 |
| `TopPoints` | 点券最多 | 2 |
| `TopLands` | 土地最多 | 2 |
| `TopCash` | 现金最多 | 2 |
| `Possessed` | 神灵附身 | 2 |
| `TopWealth` | 财产最多 | 2 |

`TOTAL_WEIGHT = 21`；抽数 `roll = pickMagic(1, 21)`，按累计区间选条件；表漂了 `console.warn` 并回落第一条（不静默改结果）。
`DRAW_TRIES = 32`。钉住条件时跳过重摇（空名单照开窗口 —— 坑 38 唯一可达的路）。

### 3.2 12 道法术（名称 + desc）

按此顺序：得一张卡 / 就地加盖 / 存现金 / 抽命运 3 张 / 变卖所有卡 / 变卖所有道具 / 坐牢 3 天 / 住院 3 天 / 原地停留 / 就地拆除 / 向后转 / 拍卖当格土地。
`desc` 逐条沿用 `magic.rs` 的 `MagicSpell::desc()`（玩家点得下去的说明，放规则层）。
`MAGIC_DAYS = 3`（女巫自己的天数表，不读 `doomDays`）。

### 3.3 筛选口径

- 名单只含**未破产玩家**（`ledger.solvent()`，顺序 = 生成序 = 回合序）；恶人无 `PlayerTag`，天然不在名单。
- 「最多」一族：`topBy` 取最大，并列取先出现者；**0 也是合法答案**。
- `Walker` = `TurnOrder.current()`，兜底踩格者自己。
- `AllGirls/AllBoys` 读 `Gender` 组件，不读姓名。
- `OnBike/OnCar` 读 `Mount.value`。
- `Possessed` 读 `w.has(e, Possession)`。
- `TopWealth = 现金 + 存款 − 贷款 + 持股现价×股数 + 名下地 marketValue 之和`。
  TS 无 `financing` 组件（P10d② 在 TS 以保费一次性结算），因此不扣 financing —— 这是与原实现的唯一记账偏差，在测试注释里写明。

## 4. 规则层改动（逐文件、逐函数）

### 4.1 `src/core/game/player.ts`

```ts
export type GenderName = 'Male' | 'Female';
export class Gender { constructor(readonly value: GenderName) {} }
export interface PlayerSetup { name: string; color: readonly [number,number,number]; gender?: GenderName; ai?: boolean }
```

- `spawnPlayers` 第 i 位：`new Gender(p.gender ?? (i % 2 === 0 ? 'Male' : 'Female'))`。
- `defaultSetup()` 显式给 P0 `Male`、P1 `Female`。
- 不消耗随机流（RNG 消费顺序不变）。

### 4.2 `src/core/game/magic.ts`（新建）

导出（名称即对外契约）：

- `type MagicFilter`（11 联合）、`MAGIC_FILTERS: readonly MagicFilter[11]`、`MAGIC_FILTER_LABEL: Record<MagicFilter,string>`。
- `FILTER_WEIGHTS: readonly (readonly [MagicFilter, number])[]`、`TOTAL_WEIGHT = 21`、`DRAW_TRIES = 32`。
- `class MagicFilterOverride { value: MagicFilter | null = null }`（资源；web 不读环境变量，仅测试/开发钉）。
- `class MagicRitual { draft: [MagicFilter, Entity[]] | null = null }`（资源）。
- `type MagicSpell`（12 联合）、`MAGIC_SPELLS: readonly MagicSpell[12]`、`MAGIC_SPELL_LABEL`、`MAGIC_SPELL_DESC`、`MAGIC_DAYS = 3`。
- `weightedFilter(rng: Rng): MagicFilter`。
- `topBy(rows: Entity[], value: (e: Entity) => number): Entity[]`（导出给测试）。
- `wealthOf(w: World, who: Entity): number`（导出给测试）。
- `filterTargets(w: World, filter: MagicFilter, current: Entity): Entity[]`。
- `drawFilter(w: World, rng: Rng, current: Entity, pinned: MagicFilter | null): [MagicFilter, Entity[]]`。
- `landUnder(w: World, target: Entity): number | undefined`（`TokenPosition.tile` → `ActiveBoard.def.tile()` 的 `landId`）。
- `stepsOf(spell: MagicSpell): Step[]`（`DrawFate` → 3×`{kind:'FateDraw'}`；其余 1×`{kind:'Spell',spell}`）。
- `settleMagicLandingSystem: SysFn`。
- `magicSpellSystem: SysFn`。
- `finishWitch(w, caster, spell, hit: Entity[], blocked: Entity[]): void`。
- `castStep(w, spell, target, gavel: Gavel): boolean`。

`castStep` 逐条（返回 `true` 才进 `MagicCast.targets`）：

| 法术 | 行为 | 落空条件 |
|---|---|---|
| GainCard | `n = ItemCards.set.cards.length`；`idx = rng.pickMagic(0,n-1)`；`gainCard(w,target,id)` | 池空 / 无 Hand |
| BuildHere | `landUnder` → `ledger.upgradeWitch(land)` | 无地 / 押着 / 满级 |
| BankCash | `ledger.bankAllCash(target) > 0` | 现金为 0 |
| DrawFate | 不应到达（`warn`+false） | — |
| SellCards | 手牌空 → false；否则逐张 `floor(costPoints*90/100)` 累加，`awardPoints` | 手牌空 |
| SellItems | `inventory.clearAll()`；空 → false；`Σ ITEM_PRICE[k]*count`，`awardPoints` | 道具栏空 |
| Jail/Hospital/Stay/TurnBack | 不应到达（`warn`+false，归门） | — |
| Demolish | `landUnder` → 记 `before` → `damageLands([land], {kind:'Degrade',levels:1})` → `after < before` 才算生效 | 无地 / 空地 |
| AuctionHere | `landUnder` → `canOpen(ledger, land, gavel)`；通过则 `Auction.requested = {land, gavel}` | 无地 / 押着 / 自己的 / 无别人 |

`AuctionHere` 的 `gavel` 必须是门带来的 `{kind:'Card', founder: caster}`，不能在这里改成被施法者。

`settleMagicLandingSystem`：只认 `Landed.domain === 'Magic'`；`current = TurnOrder.current() ?? landing.player`；`pinned = tryRes(MagicFilterOverride)?.value ?? null`；`drawFilter` → 写 `MagicRitual.draft` → `pending.offer(player, {kind:'MagicSpell', filter})` → `send(MagicOffered,{player})`。

`magicSpellSystem`（每帧跑，不受 `WaitDecision` 限制）：

1. 窗口不是 `MagicSpell` 时，若 `ritual.draft !== null` 则清空（同生同灭）并返回；
2. 只认窗口主语投来的 `MagicSpellPicked`；
3. 草稿丢失 → `console.warn` + `pending.clear()` + `setPhase('TurnEnd')`；
4. 消费草稿；`pending.clear()`；
5. 名单空 → `finishWitch(w, caster, spell, [], [])`；
6. 否则取第一位 `submitJob(newJob(first, stepsOf(spell), 女巫「label」, null, {kind:'Witch', caster, spell, hit:[], blocked:[], waiting}, {kind:'Card', founder: caster}))`。

`finishWitch`：先逐位发 `MagicBlocked`；`handed = spell === 'AuctionHere' && hit.length > 0`；发 `MagicCast {player: caster, spell, targets: hit}`；`!handed` 时 `setPhase('TurnEnd')`。

### 4.3 `src/core/game/pending.ts`

```ts
| { kind: 'MagicSpell'; filter: MagicFilter }
```
（`import type { MagicFilter } from './magic'`，不引入运行期循环。）

### 4.4 `src/core/game/msgs.ts`

```ts
export interface MagicOffered { player: Entity }
export interface MagicSpellPicked { player: Entity; spell: MagicSpell }
export interface MagicCast { player: Entity; spell: MagicSpell; targets: Entity[] }
export interface MagicBlocked { player: Entity; spell: MagicSpell; victim: Entity }
```
注册到 `Msg`。类型来自 `import type { MagicSpell } from './magic'`。

### 4.5 `src/core/game/passive.ts`

- `Step` 增：`{ kind:'Spell'; spell: MagicSpell }`、`{ kind:'FateDraw' }`。
- `Tail` 增：`{ kind:'Witch'; caster: Entity; spell: MagicSpell; hit: Entity[]; blocked: Entity[]; waiting: Entity[] }`。
- `Job` 增：`effected: boolean`、`blockedByCard: boolean`（`newJob` 初始化 false）。
- `Affair` 增：`{ kind:'Ritual'; spell: MagicSpell; victim: Entity }`。
  - `affairRow`：Jail→`JailTrip`、Hospital→`HospitalTrip`、Stay/TurnBack→`Hold`；其余法术 `never`。
  - `affairBearer`：`victim`。
- `affairOf`：
  - `Step::Spell`：Jail/Hospital/Stay/TurnBack → `{kind:'Ritual', ...}`；其余八道 → `null`；
  - `Step::FateDraw` → `null`。
- `landNow`：
  - `Ritual`：Jail/Hospital → `detain(w, victim, place, MAGIC_DAYS)`（**不过 `doomDays`**）；Stay → `StaySentence = max(现有,1)`；TurnBack → 翻 `Heading`；然后 `job.effected = true; job.landedOn = victim`；
  - 现有 Event/Bill 分支不变。
- `answerMoves` 的 `Use` 分支：当 `aff.kind === 'Event' || aff.kind === 'Ritual'` 且卡真的花掉时置 `job.blockedByCard = true`。
- `one()`：
  - `Effect` → `applyOne`；
  - `Spell` → `job.effected ||= castStep(w, step.spell, job.victim, job.gavel)`；
  - `FateDraw` → 从 `Decks.fate.draw` 抽一张；抽到则 `send(CardDrawn,{player:victim,card:briefOf(def)})`、置 `effected=true`、把该卡 `effects` 以 `{kind:'Effect'}` **前插**到 `job.todo`；牌堆空则什么都不做；
  - `Bill/Trip` 走到这里视为分叉：`throw`（与现有 `uncounted` 同一纪律）。
- `finish` 增 `Witch`：
  ```
  if (job.effected) tail.hit.push(landedOf(job));
  else if (job.blockedByCard) tail.blocked.push(job.victim);
  const next = tail.waiting.shift();
  if (next !== undefined) submitJob(newJob(next, stepsOf(spell), source, null, tail, {kind:'Card', founder: caster}));
  else finishWitch(w, caster, spell, tail.hit, tail.blocked);
  ```
- `decisionSystem`（在 landing.ts）：`MagicSpell` 只认 `Acknowledge`（离开）；其余回答不关窗；`Acknowledge` 走现有 `pending.clear()` + `TurnEnd` 收尾；`magicSpellSystem` 下一帧清草稿。

### 4.6 `src/core/game/settle.ts`

```ts
ownedLands(player: Entity): number[]                 // 按地号升序
bankAllCash(player: Entity): number                  // 现金全转存款；返回搬走的数；0 不动
upgradeWitch(land: number): number | undefined       // 免费 +1；押着/满级 → undefined；不看所有权与现金
```

`upgradeWitch` 只留两个物理前提（与参考一致）：未抵押、未满级；不读查封、不读神明、不叠加 `extraLevels`。

### 4.7 `src/core/game/world.ts`

- `beginGame`：`world.setRes(new MagicFilterOverride())`、`world.setRes(new MagicRitual())`。
- `installCore` 落格链：在 `settle_news` 之后、`mark_god_landing` 之前插入 `sys('settle_magic', settleMagicLandingSystem)`。
- Update 链：在 `decision` **之前**插入 `sys('magic_spell', magicSpellSystem).runIf(notPaused)`。

顺序理由：施法当帧提交门/拍卖；拍卖机同帧后续接管；`close_landing` 不需要看到魔法屋（窗口已经是 `Pending`）。

## 5. 表现层

### 5.1 `src/ui/screens.ts`

- `HudModal` 增：
  ```ts
  | { kind:'Magic'; condition: string; spells: { spell: MagicSpell; label: string; desc: string }[] }
  ```
- `HudCallbacks` 增 `onMagic(spell: MagicSpell): void`。
- `renderModal` 增 `Magic` 分支：
  - 标题「魔法屋」；
  - 一行「女巫摇出的条件：「`condition`」」；
  - 12 行按钮（label），每行下方 `desc`；
  - 一行小字「她没说筛出了谁 —— 名单里也可能有你自己」；
  - 「离开」按钮 → `cb.onAnswer('Acknowledge')`。

### 5.2 `src/app/controller.ts`

- 导入 `MAGIC_FILTER_LABEL`、`MAGIC_SPELLS`、`MAGIC_SPELL_LABEL`，`Msg.Magic*`，类型 `MagicSpell`。
- `buildModal`：`about.kind === 'MagicSpell'` → 返回 `{kind:'Magic', condition: MAGIC_FILTER_LABEL[about.filter], spells: ...}`。
- 回调 `onMagic(spell)` → `send(Msg.MagicSpellPicked, {player: this.human, spell})`。
- `trackMessages`：
  - `MagicOffered` → 日志「女巫摇出的条件：「X」」；
  - `MagicCast` → 有目标：「女巫的「spell」落到 A、B」；空：「女巫的「spell」落了空」；
  - `MagicBlocked` → 「「spell」被 X 挡下（本来落到 Y）」；
  - `MagicSpellPicked` 不播报（操作本身）。
- 角色表：`RawCharacter` 与 `CharacterOption` 增 `gender`；`pickPlayers` 带入 `gender`。

### 5.3 不新增 HUD 格

魔法屋只有模态；格名/格色已在 `board-scene.ts` 就位。

## 6. 免疫矩阵（验收口径，测试逐格）

| 目标身上有 | 坐牢 / 住院 | 其余十道 |
|---|---|---|
| 免罪卡 | 挡下，吃掉一张；发 `MagicBlocked`；不进 `MagicCast.targets` | 照常生效，一张不花 |
| 嫁祸卡 | 可转嫁给另一名在场者；原主不进 targets | 不可转 |
| 大福神 | 照常生效，3 天 | 照常生效 |
| 大衰神 | 照常生效，**仍 3 天**（不读 `doomDays`） | 照常生效 |

「抽命运 3 张」是间接效果：抽到的命运牌照常过门，所以免罪卡挡的是**牌**、神明修正吃得到；
但 `MagicCast.targets` 仍然包含被施法者（抽到牌就算这一道法术落到她头上）。

## 7. 验证

- `npx tsc --noEmit`
- `npx vitest run`（现有 406 + 新增全绿）
- `npm run build`
- red-check（至少 3 次，每次只红对应用例）：
  1. 把 `drawFilter` 的重摇短路成「第一试直接返回」→ 「摇出来的条件一定筛得出人」红；
  2. 把 `affairOf` 的 `Ritual` 改成 `Event`（走神明豁免）→ 大福神那一列红；
  3. 把 `finishWitch` 的 `handed_to_auction` 守卫去掉 → 拍卖用例的「回合停在施法者」红。
- 浏览器冒烟：踩魔法屋 → 见条件与 12 道法术；点「变卖所有卡」→ 对手手牌清空、点券增加；点「离开」→ 回合继续；点「拍卖当格土地」→ 拍卖台开价且回合不前进。

## 8. 不做

- 不做「选条件」两步（P13c 已废除 `Pending::Magic` / `MagicFilterPicked`）。
- 不把名单上屏；不新增 dump 面板（web 无 dump，测试直接读 `MagicRitual`）。
- 不改 `news_items.json` / `characters.json` 的结构（只读 `gender`）。
- 不把 `NM_MAGIC` 环境变量接进 web（无 egui 环境体系）；`MagicFilterOverride` 只作为测试接缝。
- 不提交 git。
