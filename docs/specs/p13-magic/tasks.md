# P13 魔法屋 — 任务清单

> 依据：`docs/specs/p13-magic/spec.md`、`reference/game_core/src/magic.rs`、`reference/game_core/tests/magic.rs`。
> 顺序即依赖顺序；每完成一项跑一次 `npx tsc --noEmit`。

## T1 规则层基座

- [x] T1.1 `src/core/game/player.ts`：`GenderName`、`Gender`、`PlayerSetup.gender`、`spawnPlayers` 装配、`defaultSetup` 显式性别。
- [x] T1.2 `src/core/game/msgs.ts`：`MagicOffered/MagicSpellPicked/MagicCast/MagicBlocked` 与 `Msg` 注册。
- [x] T1.3 `src/core/game/pending.ts`：`Pending::MagicSpell(filter)`。
- [x] T1.4 新建 `src/core/game/magic.ts`：11 条件表/文案/权重、12 法术表/文案、`MAGIC_DAYS`、`MagicFilterOverride`、`MagicRitual`。
- [x] T1.5 `magic.ts`：`weightedFilter`、`topBy`、`wealthOf`、`filterTargets`、`drawFilter`。

验收：tsc 通过；现有 406 条测试一条不红（尚未接线）。

## T2 落格与施法

- [x] T2.1 `src/core/game/settle.ts`：`ownedLands`、`bankAllCash`、`upgradeWitch`。
- [x] T2.2 `magic.ts`：`landUnder`、`castStep` 十二分支（八条生效 + 四条归门/抽命运的 warn 守卫）。
- [x] T2.3 `src/core/game/passive.ts`：`Step.Spell/FateDraw`、`Tail.Witch`、`Job.effected/blockedByCard`、`Affair.Ritual`、`affairRow/affairBearer`、`affairOf`、`landNow`、`answerMoves`、`one`、`finish`。
- [x] T2.4 `magic.ts`：`stepsOf`、`finishWitch`、`settleMagicLandingSystem`、`magicSpellSystem`。
- [x] T2.5 `src/core/game/landing.ts`：`decisionSystem` 的 `MagicSpell` 只认 `Acknowledge`。
- [x] T2.6 `src/core/game/world.ts`：资源注册；`settle_magic` 插在 `settle_news` 后、`mark_god_landing` 前；`magic_spell` 插在 `decision` 前。

验收：tsc 通过；测试夹具能踩魔法屋并看到 `MagicSpell` 窗口与 `MagicCast`。

## T3 表现层

- [x] T3.1 `src/ui/screens.ts`：`HudModal.Magic`、`onMagic` 回调、模态渲染（条件 + 12 行法术 + 离开）。
- [x] T3.2 `src/app/controller.ts`：`buildModal` 的 `MagicSpell` 分支、`onMagic` 发送 `MagicSpellPicked`、`MagicOffered/MagicCast/MagicBlocked` 日志。
- [x] T3.3 `src/app/controller.ts`：`RawCharacter/CharacterOption.gender` 与 `pickPlayers` 透传。

验收：浏览器里踩魔法屋能看到条件与 12 道法术，点法术/离开都收窗。

## T4 测试

- [x] T4.1 `tests/magic.test.ts`：表形状（11 条件 / 12 法术 / 权重和 21 / Walker=1 / desc 非空 / 同名检测）。
- [x] T4.2 摇条件：同种子同结果；筛空必重摇且真被走到；648 场抽样 Walker 出现且明显少于 AllGirls 的一半。
- [x] T4.3 11 条筛选：Walker、性别、载具、附身、存款/现金/点券/地块/财富、0 合法、并列取回合序第一、破产不在名单、恶人不在名单。
- [x] T4.4 窗口：条件=草稿；错主语不算回答；离开清草稿且交回合；钉住空名单照开窗、施法落空仍发 `MagicCast([])` 并交回合；施法即收尾。
- [x] T4.5 12 法术正面 + 落空：得卡（专用子流）、加盖（+押着/满级落空）、存现金（+0 落空）、抽命运 3 张（+神明 A/B）、卖卡（+空手落空）、卖道具（+空栏落空）、坐牢/住院 3 天、停留 1 回合、转向、拆除（+空地落空）、拍卖（+押着落空且交回合）。
- [x] T4.6 免疫矩阵：免罪只挡坐牢/住院且吃一张；嫁祸只对这两道；大福神全不挡；大衰神 3 天不加倍；只有持卡者被保护；法事不花施法者一分钱。

验收：`npx vitest run tests/magic.test.ts` 全绿；至少 3 次 red-check（重摇短路 / Ritual 改 Event / 去掉 handed_to_auction）。

## T5 全量验收

- [x] T5.1 `npx tsc --noEmit`。
- [x] T5.2 `npx vitest run`（406 + 新增全绿）。
- [x] T5.3 `npm run build`。
- [x] T5.4 冒烟：浏览器里菜单 → 设置 → HUD 正常开局（无致命错误）；魔法屋四问由自动用例覆盖（落格链接线 / 卖卡到账 / 离开交回合 / 拍卖不推进回合）。

## 不做

- 不做「选条件」两步、不把名单上屏、不接 `NM_MAGIC` 环境变量、不改 JSON、不提交 git。
