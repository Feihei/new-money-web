# P14 任务清单（AI 玩家）

> 规格：`docs/specs/p14-ai/spec.md`。每完成一条勾选，并在末尾记一句「做出来的样子」。

## T1 基座：`src/core/game/ai.ts`

- [x] `AiStyle` / `AI_STYLE_LABEL` / `AiProfile` / `AI_PROFILES` / 四个门槛常量
- [x] `Controller`（必挂，`null`＝人类）；`AiCadence`、`AiClock`、`AiErrands`
- [x] `AiMove` / `TellerMove` / `TradeMove` / `PlayMove` / `PlaceMove`
- [x] `greedy`：12 个 `Pending` 变体穷尽
- [x] `Candidates`：稳定排序、`hasMove`、`take(fumble)` 取第二名
- [x] `leverage` / `plotValue` / `hitChance` / `itemUse` / `cardUse`（两张穷尽表）

## T2 读数与打分表

- [x] `AiHand`：`reserve` / `safetyLine` / `keep` / `canAfford` / `target` / `rentIfMine` / `rentIfFree`
- [x] `buyTable`、`upgradeTable`（`upgradeUplift`）
- [x] `tellerTable`（借/还/押/赎 + `pickPawn`）
- [x] `remoteBuildTable`（董事长免费）
- [x] `bidTable`（上限＝账面×(1+debt)）
- [x] `lotteryTable`（第一个空号）
- [x] `spellTable`（盲选，12 道权重）
- [x] `gateTable`（`affairValue` 含 `Ritual`）
- [x] `bailTable`（只挑玩家、不挑恶人；大佬奸不保释）

## T3 回合前四步与两条 system

- [x] `cardTable`（购地/涨价/查封/陷害；`harm` 门槛与乘数）
- [x] `plantTable`（地雷/路障；不放自己这一掷走得到的地方）
- [x] `treasury`（卖一只补水位 / 买一只跌下去的）
- [x] `decide` 兜底 `greedy`；`emit` 把 `AiMove` 落成消息
- [x] `aiRollSystem`（出牌→埋物→理财→掷骰/停留，一步一帧）
- [x] `aiAnswerSystem`（人类座位早退、被动门同步早退）

## T4 接线

- [x] `player.ts`：`PlayerSetup.controller?`（type-only import）
- [x] `world.ts`：三个资源 + `beginGame` 给每个座位挂 `Controller` + `PreUpdate` 两条 system
- [x] `controller.ts`：删 `tickAi`；`pickPlayers` 填三档；写 `AiCadence(0.6,1.4)`；HUD 读 `Controller`
- [x] `screens.ts`：`HudPlayer.aiLabel` + 「电脑·性格」角标 + 「谁在想」提示

## T5 测试与验收

- [x] `tests/ai.test.ts` 十一条（规格九条 + 保释门槛 + 停留句两条，见落地记录）
- [x] `npx tsc --noEmit` 通过
- [x] `npx vitest run` 全量绿（**462** 条：P1–P13 的 449 不回归 + P14 的 11 + 拍卖队列的 2 条回归）
- [x] `npm run build` 通过
- [x] red-check 四条逐条做完并恢复
- [x] 浏览器开局冒烟：1 人类 + 3 AI，「电脑·大佬奸/普通人/乖宝宝」角标，AI 自动掷骰并推进到第 4 回合

## 落地记录

### 与规格的偏差

1. **`AiErrands` 多一格 `built`**。规格 3.3 只列四格，但 `Pending::RemoteBuild` 在 TS 真实存在：
   不记这一格，窗口每帧都会被再答一次，一块地能在一次访问里被连升到顶 ——「一次动作只做一件」
   就不再成立。实测这条不是理论问题：不记 `built` 时远程建设会连升。
2. **`Pending` 是 12 变体而不是参考的 17**。TS 没有 `Build`／`Shop`／`CompanyNotice`／
   `ServiceNotice`／`BlessBuild` 这些窗口，对应的表一条都没写（写了就是死代码）。
   `greedy` 仍对存在的 12 格穷尽，新增变体时编译器会在 `greedy` 里响。
3. **`affairValue` 必须表态 `Affair::Ritual`**（P13 女巫）：坐牢/住院/停留按 `MAGIC_DAYS` 折租，
   转向 0。参考实现里没有这一档是因为它写在 P13 之前。

### 长跑挖出来的两个真实停摆（都已修，且各有用例）

1. **拍卖台空转留下的 `WaitDecision`**：`closeLandingSystem` 因为 `auction.holdsTurn()` 把回合
   停在 `WaitDecision`，而队列被「开不成的地」掏空时没人落槌、`auction.resume` 也就没人写 →
   回合永远停住。修法是**让机器自己把回合交回去**：`nextLot` 记下最后一块被跳过的来路，
   落槌与整队开不成这两条出口都写 `resume`（`Card → WaitRoll`，`Liquidation/Public → TurnEnd`）；
   `settleAuction` 的「彻底空了」也把 `requested` 算进队列。`closeLandingSystem` 因此只保留
   「别抢在拍卖台前面收摊」这一句，不再持 `parkedForLanding` 标记 —— 练习局那种故意停在
   `WaitDecision` 的状态本来就不经过这条出口（`tests/minigame.test.ts` 守着），
   `tests/auction.test.ts` 新增的两条用例守着「整队开不成也交回回合」。
2. **反向走 + 恶犬蹲在医院路口 = 无限咬回去**。根因不是反向：恶犬是 `Pass` 触发，咬完还留在
   原地，而 `detain(Hospital)` 把玩家送回同一个主环路口 —— 只要狗在行进方向上，它就是
   一堵不会消失的墙（出院 → 原方向再咬）。**12-02 定案：A. 咬完即走** —— `walk.ts` 在恶犬
   触发时一律 despawn（有车撞飞；步行被咬后也离开），与地雷同型，不新增状态、不影响 P15 存档。
   `tests/occupancy.test.ts` 的「狗还在」断言改成「狗已离开」；`tests/ai.test.ts` 长跑夹具
   不再清狗，种子 7 跑到 343 回合正常终局。⚠️ 参考 Bevy 实现里
   `a_dog_bites_a_walker_..._stays_on_the_road` 是旧口径，同步到 Bevy 版时一并改成「咬完离开」。

### red-check（四条，均先红后绿）

1. 删掉 `aiAnswerSystem` 的「人类座位早退」（改成 null 当普通人）→「同一窗口」用红。
   顺带把那条用例从「冻钟」改成「只有人类座位的局」—— 原来靠 `AiClock` 冻住，删早退也测不出来，
   是假绿。
2. 删掉 `bailTable` 的 `harm >= HARM_START` 门槛 →「大佬奸不保释人」用红（会把目标从监狱里捞出来）。
3. 删掉 `aiRollSystem` 的 `StaySentence` 分支 → 新增的「被停留的 AI 发的是停留」用红。
   （只有长跑测不出来：种子 7 的 412 回合里没有 AI 吃到停留句。）
4. 把 `Candidates.take` 的 `fumble` 分支改成永远取第一名 →「候选表」用红。

### 验收

- `npx tsc --noEmit`：通过
- `npx vitest run`：25 个文件、**462 条**全绿
- `npm run build`：通过（755 kB chunk，只有既有的体积警告）
- 浏览器：`npm run dev` 后 4 人对局，姬百年（真人）+ 莱息（电脑·大佬奸）+ 玛租（电脑·普通人）+
  贺兰山（电脑·乖宝宝）；真人掷骰后不再点任何按钮，AI 依次自动掷骰，10 秒推进到第 4 回合。
