# P14 — AI 玩家（移植规格，TS 版）

> 参考：`reference/docs/PLAN.md` §四・十五（P14a–P14e）、`reference/game_core/src/ai.rs`、
> `reference/game_core/tests/ai.rs`。
>
> 本文只写**本仓库（TS/ECS 切片）要落什么**。参考实现里那些依赖 TS 尚无模型的窗口
> （`Pending::Build`／`CompanyNotice`／`ServiceNotice`／`BlessBuild`）**不补窗口、只记账**，
> 见第 2 节。百货柜台（`Pending::Shop`）已在后续补上，AI 目前只学会「逛完离开」。

---

## 1. 目标与验收

**一句话**：AI 是一个**会自己发意图的座位**，不是第二套规则 —— 它发的消息与真人点按钮时
发的是同一条，判据只读既有规则层出口。

验收（与 PLAN 同一条，按 TS 现状裁剪）：

1. **1 人类 + 3 AI 可完局**：无头测试里由测试提供一个「替人类座位按按钮」的自动驾驶，
   跑到 `Over`，中途不停摆。
2. **AI 会用卡、会绕路障、会在拍卖里出价、会进魔法屋按性格选、会买地/加盖/理财/押地**。
3. **不阻塞回合机**：`WaitRoll` 的掷骰/停留、`WaitDecision` 的答卷两条出口都有人发；
   `greedy` 对 13 个 `Pending` 变体穷尽作答。
4. **同种子同轨迹**：AI 的随机性只走第 20 条子流 `rng.pickAi()`（`NM_AI` 之外不新增流）。
5. **画面读得出「轮到谁在想」**：HUD 每张电脑卡带 `电脑·性格`，提示行写谁在想。

**不做**：不改 P13 的被动门/魔法屋判据；不新增 `Pending` 变体；不补商业建设/收据窗口。

---

## 2. 与参考实现的有意差异（TS 现状决定）

| 参考 | TS 今天 | P14 的决定 |
|---|---|---|
| `Pending` 17 变体 | **13 变体**：`Buy` `Upgrade` `RentNotice` `Card` `BankTeller` `Shop` `RemoteBuild` `Lottery` `Minigame` `Bail` `Passive` `Auction` `MagicSpell` | `greedy` 对 13 变体穷尽；打分 9 格（见第 5 节） |
| `Pending::Build`（商业设施选型） | **没有**：`offerOwnLand` 对商业地直接返回 false，全仓无 `BuildRequested` | 不做 AI 建设；`Build` 相关表不写（写了就是死代码） |
| `Pending::Shop`（百货买卡） | **已补**：`settleShopLanding` 摆货架、`shopOpSystem` 买卖 | AI 只答「离开」；参考实现的 `shop_table`（会挑一张买）尚未移植 |
| `Pending::CompanyNotice`/`ServiceNotice` | **没有**：公司/服务费直接走门与收据，不挂窗口 | 不做 |
| `Pending::BlessBuild` | **没有**：天使落脚直接 `bless`，不选型 | 不做 |
| `Affair::{Event,Bill}` | TS 多一档 **`Ritual`**（P13 女巫） | `affair_value` 必须表态 `Ritual`（坐牢/住院/停留＝`MAGIC_DAYS`，转向＝0） |
| `CardEffect` 有 `MoveTo` | TS **没有** `MoveTo` | `card_use` 按 TS 的 15 个 `action` 穷尽 |
| `Controller` 必挂、缺省人类 | TS 无 `Controller`；电脑座位由 `src/app/controller.ts` 的 `tickAi` 临时应答 | 新建 `Controller`，`spawnPlayers` 后由 `beginGame` 挂上；`tickAi` 整块删除 |

---

## 3. 新模块 `src/core/game/ai.ts`

### 3.1 座位与先验

```ts
export type AiStyle = 'Shark' | 'Plain' | 'Goody';
export const AI_STYLE_LABEL: Record<AiStyle, string>; // 大佬奸 / 普通人 / 乖宝宝

export interface AiProfile {
  buy: number; debt: number; stock: number; build: number; harm: number;
  fumble: number;
  who: AiStyle;
}
export const AI_PROFILES: { SHARK: AiProfile; PLAIN: AiProfile; GOODY: AiProfile; THREE: readonly [AiProfile, AiProfile, AiProfile] };
export const LIQUIDIZE = 0.25;
export const STOCK_APPETITE = 0.60;
export const STOCK_DIP = 0.90;
export const HARM_START = 0.20;

export class Controller {
  constructor(readonly profile: AiProfile | null = null) {}
  isAi(): boolean;
  static human(): Controller;
  static ai(profile: AiProfile): Controller;
}
```

- 三档数值照抄参考：SHARK `0.90/0.80/0.90/0.80/0.90` fumble `0.05`；PLAIN `0.55/0.40/0.40/0.50/0.30` fumble `0.15`；GOODY `0.30/0.10/0.10/0.25/0.05` fumble `0.35`。
- **判据从不读 `who`**：`who` 只上屏（HUD/dump）。`decide` 里没有任何 `switch(profile.who)`。
- `Controller` 是**必挂组件**：`beginGame` 给每个座位挂一份；漏挂按人类处理。

### 3.2 节奏（墙钟，不进快照）

```ts
export class AiCadence { constructor(min=0, max=0); gap(rng: Rng): number; }
export class AiClock { readyAt = 0; }
```

- `gap`：`min<=0 || max<=min` 时**不抽流**，返回 `max(0,min)`；否则 `min + (max-min)*rng.pickAi()`。
- core 默认 `AiCadence(0,0)`（无头测试）；浏览器在 `startGame` 后写 `new AiCadence(0.6, 1.4)`。
- `AiClock` 由 `beginGame` 新建（每局天然归零，TS 每局重建 `App`，不存在跨局残留）。

### 3.3 本回合已经办过的差事

```ts
export class AiErrands {
  banked: { player: Entity; turn: number } | null;
  rebalanced: { player: Entity; turn: number } | null;
  playedCard: { player: Entity; turn: number } | null;
  planted: { player: Entity; turn: number } | null;
}
```

四格都带「谁 + 第几回合」；`beginGame` 新建。`shopped`/`built` 不写（无对应窗口）。

### 3.4 答案形状

```ts
export type AiMove =
  | { kind: 'Decide'; action: Decision }
  | { kind: 'Score'; game: MinigameKind; score: number }
  | { kind: 'Ticket' }
  | { kind: 'Bid'; what: BidMove }
  | { kind: 'Gate'; move: PassiveMove }
  | { kind: 'Teller'; move: TellerMove }
  | { kind: 'Trade'; move: TradeMove }
  | { kind: 'Play'; move: PlayMove }
  | { kind: 'Place'; move: PlaceMove }
  | { kind: 'RemoteBuild'; land: number }
  | { kind: 'Cast'; spell: MagicSpell }
  | { kind: 'Bail'; target: Entity };

export type TellerMove =
  | { kind: 'Idle' }
  | { kind: 'Borrow'; amount: number }
  | { kind: 'Repay'; amount: number }
  | { kind: 'Mortgage'; land: number }
  | { kind: 'Redeem'; land: number };
export type TradeMove = { kind: 'Buy'|'Sell'; stock: string; shares: number };
export type PlayMove = { kind: 'Pass' } | { kind: 'Card'; card: string; aim: CardAim };
export type PlaceMove = { kind: 'Pass' } | { kind: 'Plant'; item: ItemKind; tile: number };
```

### 3.5 不打分的那份答案（穷尽 12 格）

```ts
export function greedy(about: Pending, rules: GameRules): AiMove
```

| Pending | 答案 |
|---|---|
| `Buy` / `Upgrade` | `Decide('Accept')` |
| `Minigame` | `Score(Math.floor(perfect/2))`（>0，长跑要走到「成绩换点券」） |
| `Lottery` | `Ticket`（长跑要走到奖池进钱） |
| `Auction` | `Bid('Raise')`（`emit` 现金不够时改口 `Withdraw`） |
| `Passive` | `Gate({kind:'Decline'})` |
| `MagicSpell` | `Decide('Acknowledge')`（不施法） |
| `RentNotice` / `Card` / `BankTeller` / `RemoteBuild` / `Bail` | `Decide('Acknowledge')` |

**穷尽匹配只在这里**：`decide` 只显式列出已打分的格子，其余落回 `greedy`。新增 `Pending`
变体时编译器在 `greedy` 里报错，不会静默停摆。

### 3.6 候选表

```ts
export class Candidates {
  add(score: number, mv: AiMove): void;
  hasMove(): boolean;             // 有 >0 分的真动作
  take(fumble: boolean): AiMove | undefined; // 稳定排序；fumble 且有两名取第二名
}
```

纪律：
- **被拒的候选不进表**（付不起、不够格、神挡着），不许写成负分。
- `add` 顺序是 tie-break（JS `Array.sort` 稳定）：格号升序、手牌顺序、座位号升序。
- 只有 `hasMove()` 时才掷 `fumble`（没得办不抽流）。

### 3.7 `AiHand`（读世界、写候选表）

用 `class AiHand { constructor(private readonly w: World) }` 打包世界读取。
核心读数与方法（名字与参考一一对应）：

- `profileOf(player)` / `isAi(player)`：读 `Controller`，查不到＝人类。
- `reserve(subject)`：别人名下最贵一笔租金（`quoted('Rent')` 后）＋ `loanInterest` ＋ 自己押着的地赎回款。
- `safetyLine(profile)`：`round(2000 + 20000*(1-buy)^2)`，再 `scale(base, session.priceIndex)`。
- `keep = max(reserve, safetyLine)`；`canAfford(subject, profile, cost)`：
  现金 ≥ cost 且 现金+存款−cost ≥ keep。
- `rentIfMine` / `rentIfFree`：克隆 `ledger.views()`，改 `owner`/`mortgaged` 后喂同一条
  `calculateRent`，再 `quoted`。
- `target = floor(reserve * (2 - debt))`。
- `landLeft()`：`ledger.views().some(v => v.owner === null)`。
- `marketOpen()`：`marketHaltNow(holidays, session, clock.tick).kind === 'Open'`。
- `foes(subject)`：`ledger.solvent()` 里除自己，按 `PlayerTag.id` 排序。
- `rentSum(payer, owner)`：owner 名下每块地的 `quoted('Rent')` 之和。
- `reachOf` = `Mount.dice() * DIE_FACES`；`headingOf` 缺省 Forward。
- `stepTo` / `ahead` / `hitChance`：与参考同式。

### 3.8 打分表（`decide` 显式列出的 9 格）

1. **`Buy`**（`buyTable`）：`ledger.buyPrice` 有价且 `canAfford` → `Accept` 1 分；基准 `Decline` 0。
2. **`Upgrade`**（`upgradeTable`）：`upgradeUplift`（住宅：`canUpgrade` 全条件；商业无窗口 → 直接
   `undefined`）得 `[cost, uplift]` 且 `canAfford` → 分数 `plotValue(uplift,cost,leverage(build))`；
   基准 `Decline` 0。
3. **`BankTeller`**（`tellerTable`）：基准 `Idle` 0；本回合已办过（`banked`）→ 只剩基准。
   - 缺口 `gap = max(target-cash,0)`，且 `debt >= LIQUIDIZE`：
     `Borrow(min(gap, floor(headroom*debt)))`（需 `bankOpAllowed('Borrow',false,true)`、
       `bankLendingHalted(session)===0`、`loanPlan` 成立）；`Mortgage(pickPawn(gap))`。
   - 余钱 `surplus = max(cash-target,0)`：`Repay(min(surplus,loan))`（分数＝`loanInterest`）；
     每块押着的地 `Redeem`（分数＝`rentIfFree`）。
4. **`RemoteBuild`**（`remoteBuildTable`）：基准 `Acknowledge` 0；本回合已动土 → 只剩基准。
   董事长（`chairmanOf(ledger, BUILD_STOCK)===subject`）免费双升：`cost=0`、不吃留底；
   其余 `canAfford`。分数 `plotValue(uplift,cost,leverage(build))`。
5. **`Auction`**（`bidTable`）：基准 `Withdraw` 0；必须 `lot.bidder()===subject`。
   `worth = ledger.marketValue(lot.land)`，`ceiling = round(worth*(1+debt))`，
   `needed = lot.nextAmount()`；`needed <= ceiling && canAfford` → `Raise`，分数 `ceiling-needed`。
6. **`Lottery`**（`lotteryTable`）：基准 `Acknowledge` 0；存在空号且 `canAfford(ticketPrice)` →
   `Ticket` 1 分。空号从 `jackpot.lastDraw ?? 1` 起转一圈找，跳过自己持有与他人持有（只算活人）。
7. **`MagicSpell`**（`spellTable`）：盲选，不读 `MagicRitual.draft`。
   `Acknowledge` 0.2；12 道法术按 `blindWeight(spell, harm)`：利己三道 `1-harm`，
   损人四道 `harm`，中性五道 `0.35`。
8. **`Passive`**（`gateTable`）：只在 `gate.asking()?.[0] === subject` 时打分；否则落回 `greedy`。
   - `Ask='Offset'`：`budget = affairValue(subject, affair)`；`Decline` 分数＝
     `shiftable(row) && holdsPassive(subject,'shift') ? budget + shiftWorth : 0`；
     `budget>0` 再加 `Use`（分数 `budget`）。
   - `Ask='Shift'`：`Decline` 0；`harm < HARM_START` → 只剩 0；否则每个对手
     `Shift{to: foe}`，分数 `affairValue(foe, affair)*harm`。
   - `affairValue`：`Bill`→`quoted(charge.kind, who, charge.base)`；
     `Event`→`rentSum(who,who)*turns`；`Ritual`→坐牢/住院/停留 `rentSum*MAGIC_DAYS`，转向 0。
9. **`Bail`**（`bailTable`）：基准 `Acknowledge` 0；`harm >= HARM_START` → 只剩基准。
   遍历 `PlayerTag` 且 `Detention.place===place`、非破产、非自己、点券够 → `Bail(target)` 1 分。
   **恶人不进名单**（无 `PlayerTag`），于是「不保恶人」是名单本身。

未打分的 3 格（`RentNotice`/`Card`/`Minigame`）落回 `greedy`。

### 3.9 回合前四步（`aiRollSystem`）

按序、**一步一帧**，每步各自写 `AiErrands`：

1. **出牌**（`playedCard` 未记）：`cardTable`。
   - `card_use` 穷尽 TS 的 `CardEffect`：`buy_land→Grab`、`land_status→Status`、`detain→Detain`、
     `stay→Stay`、`move_cap→Slow`、`reverse→Turn`，其余（`add_cash`/`deduct_cash`/`auction`/
     `summon_god`/`banish_god`/`levy`/`release`/`suspend`/`damage`）→ `NotYet`。
   - 只认**单效果**卡（`def.effects.length === 1`）。
   - 价格：购地卡＝`plotValue(rentIfMine, price, leverage(buy))`；涨价只盖自己的街（分数
     `rent*build`）；查封只盖别人的（门槛 `HARM_START`，分数 `rent*harm`）；陷害＝对方一轮
     `rentSum*harm`；停留/乌龟/转向按 `landingValue`（TS 无商业建设，`Stay` 恒无候选）。
   - `hasMove()` 才抽 `fumble`；打出 → `emit(Play)`、写标记、**本帧返回**；否则只写标记继续。
2. **埋物**（`planted` 未记）：`plantTable`，基准 `Pass` 0；`harm < HARM_START` → 只剩基准。
   地雷分数 `rentSum*harm*MINE_HOSPITAL_DAYS`；路障分数 `tollAt(foe,tile)*harm`；
   两者都乘 `hitChance(reach,d)`。闸门：`placeDenied(...)===undefined` 且 `!inMyWay(...)`。
   每件道具只把最好的一格放进表；放 → 本帧返回。
3. **理财**（`rebalanced` 未记）：`treasury`：
   - 休市 → `null`；现金 < `target`：`debt < LIQUIDIZE` → `null`，否则 `sellPlan(缺口)`；
   - 否则 `spare = cash-target-reserve`，`spare>0 && stock>=STOCK_APPETITE && !landLeft()`
     → `buyPlan(spare)`（只接现价/均价 ≤ `STOCK_DIP` 的，按 id tie-break）。
   - 有动作且没手滑 → `emit(Trade)`、写标记、返回；否则写标记继续。
4. **掷骰**：`pace.charge()`；有 `StaySentence` → `RequestStay`，否则
   `RequestRoll{dice:0}`。

**前置闸门**（每一步之前）：`pending.active()` 非空 → 不动（拍卖会换人问）；当前座位不是 AI → 不动；
`held`（`Time.elapsed < AiClock.readyAt`）→ 不动。

### 3.10 答窗口（`aiAnswerSystem`）

- `pending.active()` 取 `[subject, about]`；`profileOf(subject) === null` → 不动（**人类座位不答**）。
- `held` → 不动。
- `about.kind==='Passive'` 且 `gate.asking()?.[0] !== subject` → 不动（门与窗口不同步的那一帧）。
- `pace.charge()`；`fumble = rng.pickAi() < profile.fumble`；`decide`；`emit`。
- `emit` 把 `AiMove` 落成对应 `Msg`（对照表见第 3.4 节与 `msgs.ts`），返回是否发出：
  - `Ticket`：先发 `BuyTicketRequested`（有号时），再发 `DecisionChosen('Acknowledge')` 关窗。
  - `Teller`：`Idle` 只发 `Acknowledge`；其余发业务消息并写 `banked`（下一帧再关窗）。
  - `Bid`：主语取拍卖机 `lot.bidder()`；不一致 → 不发、返回 false；`Raise` 但现金 < `needed` → 改发 `Withdraw`。
  - `Pass` 型 `Play`/`Place`：不发消息、不写标记、返回 false（下一帧重算）。

---

## 4. 接线

### 4.1 `src/core/game/player.ts`

- `PlayerSetup` 增加 `controller?: Controller`（`import type`，运行期不引入循环依赖）。
- `spawnPlayers` **不挂** `Controller`；由 `beginGame` 统一挂（见 4.2）。

### 4.2 `src/core/game/world.ts`

- `beginGame`：
  - 资源：`new AiCadence()`、`new AiClock()`、`new AiErrands()`。
  - 装配完成、拿到 `players` 后：
    ```ts
    setup.players.forEach((p, i) => world.set(players[i]!, p.controller ?? Controller.human()));
    ```
- `installCore` 新增 `PreUpdate`：
    ```ts
    app.addSystems('PreUpdate',
      sys('ai_roll', aiRollSystem)
        .runIf(inState(TurnPhase, 'WaitRoll')).runIf(notPaused).runIf(notHeld),
      sys('ai_answer', aiAnswerSystem)
        .runIf(inState(TurnPhase, 'WaitDecision')).runIf(notPaused),
    );
    ```
  - 注册在 `PreUpdate` 的理由：消息写在世界 `Update` 之前、且在状态转移之前读到的相位与
    Bevy 的 `PreUpdate` 同形；同一帧的消息在 `Update` 里可读，先后不靠调度运气。

### 4.3 `src/app/controller.ts`（表现层瘦身）

- **删除** `tickAi` 与 `aiKey/aiTimer/aiFired` 三格及 `frame()` 里的调用。
- `pickPlayers`：第一位 `Controller.human()`，其余按 `AI_PROFILES.THREE[(i-1)%3]` 填
  `controller: Controller.ai(profile)`。
- `startGame` 在 `beginGame` 之后：`app.world.setRes(new AiCadence(0.6, 1.4))`。
- `hudState`：
  - `ai: controllerOf(p).isAi()`（不再用 `p !== this.human`）。
  - 新增 `aiLabel: controller.profile ? AI_STYLE_LABEL[controller.profile.who] : null`。
  - 提示行：`WaitDecision` 且非人类 → `${名字}正在想…`；`WaitRoll` 且非人类 →
    `${名字}（电脑·${label}）正在行动…`。

### 4.4 `src/ui/screens.ts`

- `HudPlayer` 增加 `aiLabel: string | null`。
- 玩家卡上的 AI 角标文案：`aiLabel ? '电脑·'+aiLabel : 'AI'`（仅 `p.ai` 时显示）。

---

## 5. 测试 `tests/ai.test.ts`

用 `prototype` 盘、`GameRules.instant()`、固定种子；不依赖表现层。

1. `greedy` 穷尽 13 变体：`Minigame` 的 `Score>0` 且 `= floor(perfect/2)`；`Auction` 是 `Raise`；
   `Passive` 是 `Decline`；`Lottery` 是 `Ticket`；`Buy` 是 `Accept`；`MagicSpell`/`Shop` 是 `Acknowledge`。
2. 三档预设：`buy/debt/stock/build/harm` 严格递减，`fumble` 严格递增；全部落在 0..=1。
3. 候选表：5 分赢 1 分；`fumble` 取第二名；只有一条时不越界；同分按加入顺序。
4. `leverage(0)=4`、`leverage(1)=28`；回本时 `plotValue` 为 0、贵一倍为负、街租叠加为正。
5. **1 人类 + 3 AI 完局**：测试注册一个「替人类座位按按钮」的 `PreUpdate` system
   （`WaitRoll` 发 `RequestRoll`；`WaitDecision` 按窗口种类发 `Accept/Acknowledge`；
   `Passive` 发 `Decline`；`Auction` 发 `Withdraw`；`Minigame` 报 0 分；`Bail` 发 `Acknowledge`），
   然后循环 `app.update()` 直至 `phase === 'Over'`（上限 20,000 帧）。断言：到 `Over`、回合数 > 50。
6. **AI 真的买地/加盖**：跑 300 帧后，`ledger.views()` 中至少一块地的主人不是人类；
   最好至少一块 `level > 0`。
7. **座位组件**：每个 `players[i]` 都有 `Controller`，且档位与 setup 一致。
8. **核心不替人类座位答题**：把窗口挂给人类座位，跑 30 帧，窗口仍在（没人答）；
   同一窗口挂给 AI 座位，跑 30 帧后被答掉。这是「同一窗口两份回答」的守门用例。
9. **不动别人的随机数**：全 AI 局跑 N 帧，`rng.positions().cards` 为 0；
   且 `rng.positions().ai > 0`（只有 AI 流被消费）。

---

## 6. red-check（实现后逐条做，记录在 tasks.md）

1. 删掉 `aiAnswerSystem` 里的 `profileOf(subject)===null` 早退 → 测试 8 红。
2. 删掉 `plantTable`/`cardTable` 的 `HARM_START` 门槛 → 加一条「乖宝宝不出牌/不埋物」用例后
   该用例红（本阶段补进测试 2 或另立）。
3. 把 `bidTable` 的 `ceiling` 改成无穷 → 拍卖用例红（AI 把现金全喊进去）。
4. 删掉 `aiRollSystem` 的 `StaySentence` 分支 → 长跑在第一个被停留的 AI 上停摆（测试 5 红）。

---

## 7. 验收命令

```bash
npx tsc --noEmit
npx vitest run
npm run build
```

三个全绿 + 浏览器开局（1 人类 + 3 AI）冒烟：能掷骰、能看到电脑思考后行动、日志出现买地/加盖/出牌。
