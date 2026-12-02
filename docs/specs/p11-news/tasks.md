# P11 新闻系统 — 任务清单

> 依据：`docs/specs/p11-news/spec.md` 与 `reference/docs/PLAN.md#L864-L1000`。
> 顺序即依赖顺序；每完成一项跑一次 `npx tsc --noEmit`，全部完成后跑全量测试与 build。

## T1 数据与状态基座

- [x] T1.1 `src/core/game/session.ts`：新增 `Institution`、`Suspensions`（两格、取大、age），`GameSession.lastNews` / `suspensions`。
- [x] T1.2 `src/core/game/cards.ts`：扩 `LandArea`（含 `{nearby}`）、`price_drop`、四个新效果接口与解析/校验；`CardAuction.area` 缺省 `'one'`；`suspend` 拒收于卡池。
- [x] T1.3 `src/core/game/land.ts`：`nearbyLands` + `areaOfLands` 的 `nearby` 分支。
- [x] T1.4 `src/core/game/damage.ts`：确认 `LandDamage` 可直接用于 `CardDamage`（无需改动或仅补导出）。

验收：tsc 通过；现有 361 条测试一条不红（新类型未接线，行为不变）。

## T2 新闻规则层

- [x] T2.1 新建 `src/core/game/news.ts`：`NewsId/PlayerPick/FieldFilter/NewsScope/NewsDef/NewsSet`、`familyOf`、`mismatch`、`validate`、`newsOf/findId`、`rollSpan`、`draw`。
- [x] T2.2 `news.ts`：`people`、`groundAnchor`、`verbArea`、`onlyPublic`、`touched`。
- [x] T2.3 `news.ts`：`fireNews` 三条作用域路径 + `settleNewsLandingSystem`。
- [x] T2.4 `src/core/game/settle.ts`：`held`、`landCountOf`、`landValueOf`、`publicLands`。
- [x] T2.5 `src/core/game/msgs.ts`：`NewsAudience`、`NewsFired` 与 `Msg.NewsFired`（处理与 `NewsScope` 的类型循环：优先仅 `import type`，否则把 `NewsScope` 移到 msgs）。

验收：tsc 通过；news 纯函数可在测试里 import。

## T3 效果执行与接线

- [x] T3.1 `src/core/game/passive.ts`：`Tail.News`、`finish` 的 News 收尾（一次广播一条 `NewsFired`）、`applyOne` 的 `release/suspend/damage`、`affairOf` 的 `levy`（基数现读、0 元也成账）。
- [x] T3.2 `src/core/game/charge.ts`：确认/补 `ChargeKind 'Levy'`，且 `scalesWithPrice` 对这一族为 `false`（税额不随物价二次缩放）。
- [x] T3.3 `src/core/game/auction.ts`：`Gavel.Public` 的公有地排队（第一块 `requested`、其余 `standby`）；散场回阶段 `Card→WaitRoll / Liquidation|Public→TurnEnd` 穷尽。
- [x] T3.4 `src/core/game/market.ts`：`marketHaltNow` 读 `suspensions`；新增 `ageSuspensionsSystem`。
- [x] T3.5 `src/core/game/bank.ts`：停贷只挡 `Borrow`；暴露 `bankLendingHalted`。
- [x] T3.6 `src/core/game/world.ts`：`GameConfig.news`、`setRes(NewsSet)`、`settle_news` 插在 `close_landing` 前、`age_suspensions` 排在行情 tick 后。

验收：tsc 通过；用开发夹具可踩新闻格并看到 `NewsFired` 落地（先不接 UI）。

## T4 测试

- [x] T4.1 `tests/news.test.ts`：纯函数 17 组（池校验、配对表、三表一致性、抽取算法）。
- [x] T4.2 `tests/news.test.ts`：集成——补贴 / richest / random_other / landlord。
- [x] T4.3 `tests/news.test.ts`：集成——on_foot/riding / detained+release。
- [x] T4.4 `tests/news.test.ts`：集成——around 锚点 / damage 清单与夺地 / land_status 到期 / levy 不二次缩放。
- [x] T4.5 `tests/news.test.ts`：集成——公有地拍卖只拍无主、钱离开牌桌；股市停牌挡下单且冻行情、银行停贷只挡借。

验收：`npx vitest run tests/news.test.ts` 全绿；red-check 至少做三次（摘 mismatch、摘 lastNews 规避、摘 seized 计数），确认分别只红对应用例。

## T5 表现层

- [x] T5.1 `src/app/controller.ts`：消费 `Msg.NewsFired`；`newsHeadline` 五种形状（0/1/N 人、地档、机构）。
- [x] T5.2 `src/app/controller.ts`：证券浮层签名带停牌天数；银行柜台 `Borrow` 灰按钮 + 文案。
- [x] T5.3 web 暂无 dump 面板，本条不适用（播报统一走日志/顶栏）。
- [x] T5.4 `src/ui/screens.ts`：新闻中心格名与天青色；顶栏读同一句 `newsHeadline`。

验收：在浏览器里踩到新闻中心能看见一句号外；停牌时证券下单全灰、银行借款灰；无新闻模态。

## T6 全量验收

- [x] T6.1 `npx tsc --noEmit`。
- [x] T6.2 `npx vitest run`（361 + 新增全绿）。
- [x] T6.3 `npm run build`。
- [x] T6.4 人工冒烟四条：补贴（全场同额）、点名（播报者不动）、天灾（地块行变化）、停牌（按钮灰）。

## 不做

- 不新增 `MoveTo`；不改 `news_items.json`；不提交 git；不做新闻专属模态。
