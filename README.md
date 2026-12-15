# 暴富 (new-money) · Web 版

《暴富》是大富翁 4 风格的模拟经营棋类游戏：在环形棋盘上掷骰移动，靠买地升级、股票、银行与随机事件积累财富，直到对手破产。本仓库是它的 Web 实现：**规则层纯 TypeScript（自研极简 ECS）＋ three.js 表现层 ＋ DOM 界面**，一套规则同时跑真人对局、无头测试与电脑玩家。

与 Bevy 主线（`new-money-bevy`）的关系：棋盘、卡牌、股票、日历、新闻、角色等**数据文件是同一份**；随机数的语义（ChaCha8、`seed_from_u64`、`random_range`）与 Rust 侧**逐位对拍**（`tests/rng.parity.test.ts`）。开发与测试都不依赖 Rust，只有重新生成随机样本时才需要 `tools/oracle-rng`。

## 快速开始

环境：Node.js `^20.19.0` 或 `>=22.12.0`（Vite 8 的要求）。

```bash
npm install
npm run dev        # 开发服务器，钉在 http://localhost:5199
npm test           # vitest 规则层测试
npm run typecheck  # tsc --noEmit
npm run build      # typecheck + vite build，产物在 dist/
npm run preview    # 预览构建产物
```

开发口钉在 **5199** 并开了 `strictPort`，避免和本机另一个项目的 5173 静默撞号。

## 怎么玩

主菜单 →「新游戏」进入对局设置：选棋盘（上海 / 雾港）、逐个座位点选角色（1 名真人 + 2–3 名电脑，电脑性格读 `characters.json` 自带的 `ai`），然后开始。掷骰、买地、加盖、收租、抵押赎回、存取与借贷、股票下单、出牌与用道具都在顶栏与浮层里完成。

规则层已经落地的内容（P1–P16，外加 P17 的股市走势图、对局结算画面与棋子飘字）：点券与点券格、命运 / 道具 / 被动三类手牌、百货公司买卖道具卡（含董事长白拿）、拘留与保释、道具与路面放置物、十二位神明、游乐场三款小游戏、乐透、拍卖与破产变卖、商业设施与公司真账分红、新闻、四大恶人、魔法屋、电脑 AI、单槽位存档、玩家设置、BGM / 音效 / 语音三条音频总线、证券市场每只股票的收盘价走势，以及角色立牌、纸卡棋盘、建筑模型等本地素材接入。

- 存档与设置都在浏览器 `localStorage`（单槽位）。刷新后主菜单可「继续游戏」。
- 浏览器要求一次点击后才允许播放声音；素材缺失时场景会静默回落到程序化几何。

## 目录结构

```
src/core/          规则层：ECS、回合机、经济与全部玩法系统；不碰 three.js / DOM
src/core/ecs/      极简 ECS：World、消息、状态与 App 调度
src/render/        three.js 场景：棋盘、建筑、棋子与立牌，只读 core 的世界
src/ui/            DOM 界面：主菜单、对局设置、HUD、模态、小游戏、设置
src/app/           接线层：controller 把三层接到同一帧，外加存档与设置
src/audio/         三条音频总线：BGM / 音效 / 语音
public/assets/data/  棋盘、卡牌、股票、日历、新闻、角色 JSON（入库）
public/assets/       美术 PNG / 音频 OGG / 模型 GLB（不入库，缺了自动降级）
tests/               vitest 测试，以规则层为主
tools/oracle-rng/    Rust 随机样本生成器，喂给 tests/fixtures/rng_samples.json
docs/specs/          P11 新闻 / P13 魔法屋 / P14 AI 的实现规格与任务清单
```

## 架构与约束

- **单向依赖**：`core` 不引用 `three`、DOM 或任何浏览器 API；`render` / `ui` 只读 core 的世界、只发消息，**从不推进回合**。棋子位置、计时器、两套账（现金与点券）等真相全部在规则层。
- **穷尽表代替散落的 `if`**：落格分派、纸牌效果、道具触发、AI 应答等关键分叉都是 `switch` + `never` 检查，新增类型漏写分支会直接编译失败。
- **同种子同轨迹**：所有随机都走命名子流（骰子、牌堆、行情、开奖、AI 等），改动随机算法必须重跑对拍样本。
- **数据驱动**：棋盘拓扑、卡面、股票、节假日、新闻池、角色与对局锚点都在 `public/assets/data/`，改 JSON 不必重编译。

## 开发入口

URL 查询串可以覆盖设置（不影响存档）：

- `?debug=1` / `?debug=0`：强制开关只读调试面板；
- `?speed=<秒>`：行走速度，取 `0` / `0.08` / `0.18` / `0.3` / `0.45`；
- `?bgm=` / `?sfx=` / `?voice=`：音量档 `0–4`。

开发构建（`npm run dev`）额外暴露两个只读/冒烟把手：

- `window.__nmScene`：检查 three.js 场景实际挂上了哪些素材；
- `window.__nm.forceLand(tile)`：把当前玩家挪到某格并按落格结算；`giveCard(id)` / `giveSample()`：发指定的或一整套道具卡。

## 素材与数据

`public/assets/data/` 下的 JSON 入库，克隆后即可运行。美术与音频（`*.png`、`*.webp`、`*.ogg`、`*.glb`）按约定**不入库**：二进制没法 diff，而且还在迭代。缺文件不是错误——渲染层会退回程序化几何，音频总线静默。

需要完整画面时，从 Bevy 主线 `assets/` 的对应目录（`sprite` / `cards` / `prop` / `model` / `textures` / `ui` / `audio`）拷到 `public/assets/`；`public/assets/pieces/`（神明与路面放置物的立牌）是本仓库独有的素材。

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/specs/p11-news/`](./docs/specs/p11-news/) | 新闻中心：作用域、停摆、公有地拍卖的实现规格与任务清单 |
| [`docs/specs/p13-magic/`](./docs/specs/p13-magic/) | 魔法屋：11 条筛选条件、12 道法术与被动门 |
| [`docs/specs/p14-ai/`](./docs/specs/p14-ai/) | 电脑 AI：12 个待决变体的贪心应答与打分表 |

规格里引用的 `reference/`（Rust 参考实现）已从本仓库移除，只作为历史出处保留在文字中；以 `src/core/` 的现状为准。
