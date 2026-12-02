# P11 新闻系统 — 实现规格（TS 移植版）

## 1. 目标

把 `reference/game_core/src/news.rs`（1343 行）与 `PLAN.md#L864-L1000` 记录的 P11a/b/c 三批，全量落到 `new-money-web` 的 TS 规则层与表现层：

- P11a：新闻池资产、抽取算法（全池随机 + 同场不连重）、`Everyone` / `One` 作用域、落格分派、播报、不挂窗口。
- P11b：`Around`（锚在播报者脚下最近的地）、`EveryoneIf` 三把筛子、`Damage`、`Levy`、`Release`、`Landlord`、`price_drop`。
- P11c：`Institution` 作用域、`Suspend`（股市停牌 / 银行停贷）、公有地拍卖（`Gavel::Public`）。

数据源已就位：`public/assets/data/news/news_items.json` 17 条（news_001..news_017），不新增、不改动。

## 2. 现状与差距

| 位置 | 现状 | P11 需要的改动 |
|---|---|---|
| `src/core/game/news.ts` | 不存在 | 新建：池、作用域、配对表、抽取、播报、落格系统 |
| `src/core/game/cards.ts` | 无 `levy/release/suspend/damage`；`land_status` 无 `price_drop`；`auction` 无 `area`；`LandArea` 无 `nearby` | 扩类型、解析、校验 |
| `src/core/game/passive.ts` | `applyOne` 无新动词；`Tail` 无新闻收尾 | 扩执行与收尾 |
| `src/core/game/land.ts` | `areaOfLands` 无 `nearby` | 加附近范围 |
| `src/core/game/session.ts` | 无 `lastNews`、无 `suspensions` | 加状态 |
| `src/core/game/market.ts` | `Halt` 有 `News` 但 `marketHaltNow` 不读停牌 | 接停牌 |
| `src/core/game/bank.ts` | 借款不受停贷影响 | `Borrow` 被停贷挡住 |
| `src/core/game/settle.ts` | 无 `held(place)` / `publicLands` / `landCountOf` / `landValueOf` | 补查询 |
| `src/core/game/auction.ts` | `Gavel` 三档已齐 | 公有地排队与收尾期数确认 |
| `src/core/game/landing.ts` | `news` 已映射 `News`，无结算 | 仅接线，不改表 |
| `src/core/game/world.ts` | 未注册新闻、停牌计龄 | 接线 |
| `src/app/controller.ts`、`src/ui/screens.ts` | 无新闻播报 | 顶栏/日志四种形状、格名格色 |
| `tests/` | 无 news 测试 | 新建 `tests/news.test.ts` |

## 3. 数据契约

`news_items.json` 的三种 `scope` 写法与四种新 `effect` 写法：

```jsonc
"scope": "everyone" | "around"
"scope": {"one": "random_other" | "richest" | "landlord"}
"scope": {"everyone_if": "on_foot" | "riding" | {"detained": "jail"|"hospital"|"away"}}
"scope": {"institution": "stock_market" | "bank"}

{"action":"levy", "basis":"cash"|"land_value", "percent": 1..100}
{"action":"release", "place":"jail"|"hospital"|"away"}
{"action":"suspend", "what":"stock_market"|"bank", "days": 1..}
{"action":"damage", "depth":{"clear":{"seize":true}} | {"degrade":{"levels":n}}, "area":"one"|"street"|"whole"|{"nearby":{"span":n}}}
{"action":"land_status", "status":"price_hike"|"price_drop"|"sealed", "days":1.., "area":同上}
{"action":"auction", "area":"one"|"street"|"whole"|{"nearby":{"span":n}}}   // 卡面缺省 one
```

## 4. 规则层改动（逐文件、逐函数）

### 4.1 `src/core/game/cards.ts`

- `LandArea` 扩为：
  ```ts
  export type LandArea = 'one' | 'street' | 'whole' | { nearby: number };
  ```
- 新增效果接口（并入 `CardEffect` 穷尽联合）：
  ```ts
  CardLevy    { action:'levy'; basis:'cash'|'land_value'; percent:number }
  CardRelease { action:'release'; place: DetentionPlace }
  CardSuspend { action:'suspend'; what: Institution; days:number }
  CardDamage  { action:'damage'; depth: LandDamage; area: LandArea }
  ```
  `Institution` 从 `session.ts` 导入；`LandDamage` 从 `damage.ts` 导入（无循环依赖）。
- `CardLandStatus.status` 扩为 `'price_hike' | 'price_drop' | 'sealed'`；`CardAuction` 加 `area: LandArea`。
- `RawEffect` 扩 `basis/percent/what/depth` 字段；新增 `areaOf(raw)` 解析字符串与 `{nearby:{span}}`；`depthOf(raw)` 解析 `clear/degrade`；`institutionOf(raw)`。
- `effectOf` 增四个分支；`land_status` 接受 `price_drop`；`auction` 的 `area` 缺省 `'one'`。
- `CardSet.validate` 的 `switch (e.action)` 为新动词表态：
  - `levy`：`percent` 必须 `1..=100`（0 与 >100 都是坏数据）。
  - `release`：`place` 解析期已保证合法。
  - `suspend`：**卡池当场拒收**（`Suspend 只能由新闻的机构作用域使用，卡池没有「点哪一家」这一档`）；同时要求 `target` 不是 `land`。
  - `damage`：`days` 不适用；要求 `target === 'land'`。
  - `auction`：不要求 target。
- 规则：`price_drop` 与 `price_hike` 共用同一个单槽位状态，后来的赢。

### 4.2 `src/core/game/land.ts`

- 新增 `export function nearbyLands(def: BoardDef, centerLand: number, span: number): number[]`：
  以中心地块绑定的所有环格为源，取与其它地块任一绑定环格 `ringDistance <= span` 的地块（含中心自己）；用于 `area:{nearby}`。
- `areaOfLands` 增 `{ nearby: number }` 分支，其余三档不变；`default` 仍 `never` 穷尽。

### 4.3 `src/core/game/session.ts`

```ts
export type Institution = 'StockMarket' | 'Bank';

export class Suspensions {
  private readonly days: Record<Institution, number> = { StockMarket: 0, Bank: 0 };
  daysLeft(what: Institution): number;
  /** 更久的那张赢；返回落定后的天数（顶栏念世界上的数，不念条目上的数）。 */
  suspend(what: Institution, days: number): number;
  /** 回合末减一天，减到 0 为止。 */
  age(): void;
}

export class GameSession {
  ...
  /** 上一场播过的新闻下标；`null` = 还没播过（同场不连重读它）。 */
  lastNews: number | null = null;
  readonly suspensions = new Suspensions();
}
```
不进 `GameRules`：池子与天数是数据，`GameRules` 只放跨条目共用的参数（与 PLAN 的偏差记录一致）。

### 4.4 `src/core/game/news.ts`（新建）

按 Rust 结构一比一移植，函数名与 TS 风格：

- 类型：`NewsId = number`；`PlayerPick = 'RandomOther'|'Richest'|'Landlord'`；`FieldFilter`（判别联合）；`NewsScope`（判别联合：`Everyone/One/EveryoneIf/Around/Institution`）；`NewsDef { id,title,desc,scope,effects }`；`NewsSet`（类，`fromJson`/`card`/`find`/`validate`）。
- `familyOf(effect)`：`People | Ground | Institution | Neither`，**不许 `_`**。`buy_land → Neither`。
- `mismatch(scope, effect): string | undefined`：
  - `release` 只与 `EveryoneIf(Detained(同一处))` 配；
  - `suspend` 只与 `Institution(同一家)` 配；
  - 其余按 `familyOf` 与作用域族配对，错误文案沿用 Rust（测试按文案断言）。
- `NewsSet.validate(): string[]`：空池 / id 空或重复 / 缺 title / 缺 desc / 无效果 / 每对 `(scope,effect)` 过 `mismatch` / 金额 >0 / `turns>0` / `percent 1..=100` / `days>0`（land_status 与 suspend）/ 允许 `damage`。
- `newsOf(set, id)`、`findId(set, wanted)`（id 字符串或序号）。
- `rollSpan(pool, last): [number, number]`：
  `last !== null && pool > 1 ? [0, pool-2] : [0, pool-1]`。
- `draw(pool, last, roll): NewsId | null`：`prev` 仅 `pool>1` 时生效，`roll>=prev` 顶一位，末尾 `% pool` 兜底。
- `people(w, scope, actor): Entity[]`：
  - `Everyone` → `ledger.solvent()`；
  - `One(RandomOther)` → 排除 actor 后 `rng.pickNews(0, len-1)`；只剩他时返回空；
  - `One(Richest)` → 现金最多，并列取座位序前；
  - `One(Landlord)` → 块数最多、再比 `landValueOf`，0 块者不算；
  - `EveryoneIf(OnFoot|Riding)` → 读 `Mount` 的载具判定；缺组件者排除；
  - `EveryoneIf(Detained(place))` → `ledger.held(place)` 与 solvent 求交；
  - `Around` / `Institution` → `warn` + 空（走到就是接线错）。
- `groundAnchor(w, actor): number | null`：`TokenPosition.tile` + `Heading` → `def.nearestLand(tile, heading)?.landId`。
- `verbArea(effect)`、`onlyPublic(effect)`、`touched(w, center, effects)`：
  - 三张表都穷尽、交互不变量：地档 ⟺ 有范围；挑客必须打在地档。
  - `auction` 只取范围内 `ledger.publicLands(center, area)`。
- `fireNews(w, actor, id): boolean`：
  - 先写 `session.lastNews = id`（注入路径同样算「刚播过」）。
  - People：目标为空 → 直接发 `NewsFired`（0 人）；否则把每个目标的 steps 装进 `Tail.News` 的待办，交给 `submitJob` 逐个过被动门，最后一条收尾时只发一次 `NewsFired`。
  - Around：算锚与 `touched`；对每个效果用 `applyOne`（`aim = {kind:'Land',land:center}`、`gavel = {kind:'Public'}`）就地落地；发 `NewsFired`（center/lands/hit/seized）。
  - Institution：`applyOne`（aim `null`、`gavel Public`）；`days = session.suspensions.daysLeft(what)`；发 `NewsFired`。
- `settleNewsLandingSystem: SysFn`：落格 `domain==='News'` → 读 `NewsSet`；`roll = rng.pickNews(...rollSpan(pool,last))`；`draw` → `fireNews`。池为空/越界只 `warn` 不猜。
- 新闻**不挂 Pending**：本文件不 import `PendingDecision`，落格后由 `closeLandingSystem` 按既有逻辑收尾。

### 4.5 `src/core/game/passive.ts`

- `applyOne` 增四支：
  - `levy`：`return`（在 `affairOf` 里已截成 `Bill`）。
  - `release`：调用既有的摘拘留实现（`afflict.ts` 里与期满共用的那个「摘组件 + 带接入点」），发 `Msg.DetentionLifted`；不另写第三条出口。
  - `suspend`：`w.res(GameSession).suspensions.suspend(effect.what, effect.days)`。
  - `damage`：`job.aim.kind !== 'Land'` 直接 return；`lands = areaOfLands/area:{nearby}`；`ledger.damageLands(lands, effect.depth)`。
- `affairOf` 的 `Effect` 分支：`levy` 截成 `Bill`，金额按基数现读：
  - `cash` → `ledger.balance(victim)`；`land_value` → `ledger.landValueOf(victim)`；
  - `amount = floor(basis * percent / 100)`；0 元也照样成一条 0 账（与「这条轮到你了但你没地」同一口径）。
  - `ChargeKind` 用既有的 `'Levy'`（`charge.ts` 若未登记则补，并要求 `scalesWithPrice('Levy') === false`）。
- `Tail` 增 `{ kind:'News'; broadcaster; def: NewsDef; hits: Entity[]; waiting: {victim: Entity; steps: Step[]}[] }`。
- `finish` 增 `case 'News'`：把本 job 的 `landedOn` 加入 hits；若 `waiting` 非空，取下一个 `submitJob(newJob(next,...))`；否则发 `Msg.NewsFired`，audience 为 People(hits)。
- 门仍然逐帧推进；新闻一次广播在**最后一条落完**才发一条凭据（不逐人发）。

### 4.6 `src/core/game/settle.ts`

新增只读查询（与既有 `Books` 语义一致）：

- `held(place: DetentionPlace): Entity[]`：遍历 `Detention` 且 `place` 相符、仍在牌桌上。
- `landCountOf(player: Entity): number`：名下地块块数。
- `landValueOf(player: Entity): number`：名下地块 `marketValue` 之和。
- `publicLands(center: number, area: LandArea): number[]`：`areaOfLands` 过滤 `owner === null`，排序去重；执行侧与凭据侧共用。

### 4.7 `src/core/game/market.ts`

- `marketHaltNow(holidays, session, tick)` 改为：
  `marketHalt(holidays.isMarketClosed(dateOf(...)), session.suspensions.daysLeft('StockMarket'))`。
- 行情推进与 `tradeRequestSystem` 自动继承停牌（`haltIsOpen` 为假即挡）；分红不受影响（保持现状）。
- 新增 `export const ageSuspensionsSystem: SysFn`：`w.res(GameSession).suspensions.age()`。

### 4.8 `src/core/game/bank.ts`

- 找到 `bankOpSystem` 的 `Borrow` 分支：停贷期间（`session.suspensions.daysLeft('Bank') > 0`）不受理借款；`Deposit/Withdraw/Repay` 不受影响。
- 暴露 `bankLendingHalted(session): number` 供 UI 念「停止放款（剩 N 天）」与灰按钮（规则与表现同一判据）。

### 4.9 `src/core/game/auction.ts`

- 确认 `Gavel.Public` 已存在（已存在，不改形状）。
- 确认 `auction` 散场回阶段：`Card → WaitRoll`、`Liquidation|Public → TurnEnd`；若现实现只区分 Card/其他，改成三档穷尽。
- 新增 `enqueuePublic(lands: readonly number[])` 或在 `applyOne` 内直接：第一块进 `requested`，其余 `standby.push({land,gavel:{kind:'Public'}})`；`holdsTurn` 已覆盖。
- 公有地不改变业主、所得归银行（`gavelBy(Public) === undefined`，既有逻辑）。

### 4.10 `src/core/game/msgs.ts`

新增：

```ts
export type NewsAudience =
  | { kind:'People'; players: Entity[] }
  | { kind:'Ground'; center: number | null; lands: number[]; hit: number; seized: number }
  | { kind:'Institution'; what: Institution; days: number };

export interface NewsFired {
  broadcaster: Entity;
  news: { id: string; title: string; desc: string; scope: NewsScope; audience: NewsAudience };
}
```
注册 `Msg.NewsFired`。`Scope` 用 `NewsScope` 类型（从 `news.ts` 导入会形成 msgs↔news 循环；把 `NewsScope` 抽到 `news.ts` 并让 `msgs.ts` 仅 `import type`，TS 类型循环可接受；若编译报循环，则把 `NewsScope` 定义移入 `msgs.ts` 由 `news.ts` 反向引用）。

### 4.11 `src/core/game/world.ts`

- `GameConfig` 增 `news?: NewsSet`；`beginGame` 校验并 `world.setRes(config.news ?? new NewsSet([]))`；`new GameSession` 自带 `lastNews/suspensions`（新局归零）。
- `OnEnter(Landed)` 链在 `settle_lottery`/`settle_arcade` 之后、`close_landing` 之前插入 `sys('settle_news', settleNewsLandingSystem)`。
- 回合末链加入 `sys('age_suspensions', ageSuspensionsSystem)`，**排在 `market_tick_on_turn_end` 之后**（先推行情再减天数，否则「停 1 天」当天就成 0）。若现回合末链在别处，按同一顺序插入。
- 确认 `expire_land_status` 已在回合末运行（P3c 已有，不改）。

## 5. 表现层改动

### 5.1 `src/app/controller.ts`

- 消息处理：与 `CardDrawn` 同一处消费 `Msg.NewsFired`，写日志/顶栏，并更新 `lastNews` 展示。
- 新增纯函数 `newsHeadline(audience, title, nameOf, landNameOf): string`，四种形状：
  - People 0 人：`号外「{title}」：场上没有可点名的人`
  - People 1 人：`号外「{title}」：点到 1 个人（{名字}）`
  - People N 人：`号外「{title}」：全场 N 人各挨了一下 —— a、b、…`（同额时不逐个念金额，逐名列出）
  - Ground：无锚 → `这一带没有地可打`；0 块 → `{锚} 一带没有地`；N 块 → `{锚} 一带 N 块 —— a、b 夷为平地 N 块（土地收回 M 块）`
  - Institution：`号外「{title}」：银行 停止放款 3 天`（机构名 + 动词短语 + 世界剩余天数）
- 证券浮层：`haltWhy` 已能念「股市停牌（剩 N 天）」；把停牌天数纳入模态签名（停牌变化时重建）。
- 银行柜台：`Borrow` 两颗在停贷时灰掉并念「停止放款（剩 N 天）」；存/取/还三颗不变。
- dump（若有）：新增「新闻」行 `上一条 #N「标题」 · 池 N 条`；新增「停摆」行，全开也写「两家都开着」。

### 5.2 `src/ui/screens.ts`

- 新闻中心格：名字「新闻中心」、天青色（与公司钢青、点券绿拉开）；若格名/格色表是穷尽映射，`news` 必须表态。
- 顶栏读 `newsHeadline` 的输出，不另写一套文案。

## 6. 测试与验收（`tests/news.test.ts`）

纯函数（对齐 Rust 单测 17 条的关键格）：

1. 空池是数据错误；2. 无效果新闻拒；3. 重复 id 拒；4. 地档动词在人档下拒、在地档下过；5. 人物动词在地档拒；6. `land_status days=0` 拒；7. `buy_land` 两档都拒；8. 公有地拍卖：地档过，人档三种各拒；9. 机构：同家过、串家拒、四种非机构档拒、机构档+现金拒；10. 停摆 0 天拒；11. 三张表一致性（地档 ⟺ 带范围；挑客 ⟹ 地档）；12. release 配对四处；13. 筛选档是人物档；14. 税率 0/101/250 拒、100 过；15. 停走 0 拒；16. findId 两种写法与越界；17. 不连重/首播全覆盖/单条/两条交替/越界不 panic。

集成（对齐 Rust 12+16+8+4 的验收，按 web 可执行子集）：

- 补贴：全场各一条 `CashChanged`，金额 == 凭据数（不写死卡面数）。
- `richest`：现金最多者挨刀，播报者最富时也挨。
- `random_other`：永不点到播报者。
- `landlord`：块数决胜、零地主不点名。
- `everyone_if(on_foot/riding)`：用 `Mount` 组件筛；空集播出 0 人。
- `detained(hospital)+release`：住院者出院、`DetentionLifted` 带接入点；监狱那位不动（反面用例）。
- `around`：锚 = 播报者脚下最近一块地（用 `nearestLand`）；`damage` 清单含无主地；`seize` 夺地且不赔钱。
- `land_status price_hike/price_drop`：到期自掉（跑回合末）。
- `levy`：现金税与地价税在物价指数 1.0/2.0 下不被二次缩放；无地者 0 账。
- `auction(street)`：只挂无主地；有主地不在名单；一块拍完才轮到下一块；钱离开牌桌。
- `suspend`：股市停牌挡下单且行情冻结、天数到期恢复；银行停贷只挡借、不挡还。

## 7. 明确不做 / 兼容说明

- 不新增 `MoveTo` 动词：现池 17 条没有用到，`CardEffect` 不扩；`familyOf`/`verbArea`/`onlyPublic` 对现有全部变体穷尽即可。
- 新闻不摆模态窗口；news_013 的公有地拍卖走 P9 既有拍卖台窗口。
- 不改 `news_items.json` 与 `PLAN.md`。
- 不提交 git（P9 与 P11 的改动等你验收后再提）。

## 8. 验收命令

```powershell
npx tsc --noEmit
npx vitest run
npm run build
```

要求：tsc 0 错、vitest 全绿（原 361 + 新增 news）、build 通过。

## 9. 需要你确认的三处

1. **`LandArea` 表示**：选 `'one'|'street'|'whole'|{nearby:number}`（在现有联合上增量扩展），而不是另造一套 `PlotArea`。卡面 JSON 不变。
2. **新闻播报只做顶栏 + 日志 + dump**，不做专属模态；金额/名单全部由 `NewsFired` 重述。
3. **`suspend` 状态放进 `GameSession.suspensions`**（两格固定槽位），不单开资源；后续 P15 存档随 Session 一起走。
