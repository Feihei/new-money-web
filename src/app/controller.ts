/** 对局控制器：把 core 的 ECS 世界、three.js 场景与 DOM HUD 接在同一帧里。 */
import { AudioEngine, type BgmScene, type VoiceEvent } from '../audio/engine';
import { App } from '../core/ecs/app';
import type { Entity, World } from '../core/ecs/world';
import { AtmAccess } from '../core/game/bank';
import { Auction, BID_DENY_LABEL, OPEN_DENY_LABEL, bidAllowed, canOpen } from '../core/game/auction';
import {
  BUILDING_KINDS,
  FACILITY_LABEL,
  FACILITY_MAX_LEVEL,
  parseBoard,
  type BoardDef,
  type BuildingKind,
} from '../core/game/board';
import { BUILD_DENY_LABEL } from '../core/game/build';
import { dateOf, HolidaySet } from '../core/game/calendar';
import { CardSet, ItemCards, type CardDef } from '../core/game/cards';
import { NewsSet } from '../core/game/news';
import { CompanyLedgers, BUILD_STOCK, FINANCE_STOCK, chairmanOf } from '../core/game/company';
import { estateValue, mortgageCashout, stockTrend, upgradeDeny, upgradeFacilityDeny, type UpgradeDeny } from '../core/game/economy';
import { effectsSupported, gainCard, Hand, playDeny, playOpener, PLAY_DENY_LABEL } from '../core/game/hand';
import { GOD_LABEL, GOD_EXIT_LABEL, Possession, acquireDeniedWord, banishable, heldGod, nearestGod } from '../core/game/gods';
import { Inventory, ITEM_DEFS, ITEM_LABEL, itemDef, ItemSupply, type ItemKind } from '../core/game/items';
import { heldAt, PendingDecision } from '../core/game/landing';
import {
  buyAllowed,
  Jackpot,
  lotteryDenyLabel,
  takenByOther,
} from '../core/game/lottery';
import { haltIsOpen, haltWhy, marketHaltNow } from '../core/game/market';
import { ArcadeDeal, MINIGAME_LABEL } from '../core/game/minigame';
import { Msg, type BankOp, type BidMove, type CardAim, type CashCause, type Decision, type MortgageOp, type NewsFired, type PassiveMove, type TradeSide, type VillainHired, type DepositsRobbed, type PointsStolen, type CardSnatched, type TollExtorted, type ItemThieved, type RentRerouted } from '../core/game/msgs';
import { counterPlots, mortgageDenyLabel, mortgageOpAllowed, readMortgageFacts } from '../core/game/mortgage';
import { occupancyOnTile, OCCUPANCY_LABEL, Occupancy, PLACE_DENY_LABEL, placeDenied, somebodyOnTile } from '../core/game/occupancy';
import {
  MAGIC_FILTER_LABEL,
  MAGIC_SPELLS,
  MAGIC_SPELL_DESC,
  MAGIC_SPELL_LABEL,
  MagicRitual,
  type MagicSpell,
} from '../core/game/magic';
import {
  affairRow,
  askLabel,
  countPassive,
  offsetCardOf,
  PASSIVE_CARD_LABEL,
  PASSIVE_ROW_LABEL,
  PassiveGate,
  stagedAmount,
  shiftCandidates,
} from '../core/game/passive';
import { AiCadence, AI_PROFILES, AI_STYLE_LABEL, Controller, type AiProfile } from '../core/game/ai';
import { phase, setPhase, type TurnPhaseName } from '../core/game/phase';
import { GameSession } from '../core/game/session';
import {
  Bankrupt,
  Detention,
  Heading,
  LotteryTickets,
  PlayerColor,
  PlayerName,
  PlayerTag,
  Points,
  TokenPosition,
  Villain,
  VILLAIN_LABEL,
  Wallet,
  type DetentionPlace,
  type GameSetup,
} from '../core/game/player';
import { Rng } from '../core/rng';
import { GameRules } from '../core/game/rules';
import { resumeGame } from '../core/game/resume';
import { Ledger } from '../core/game/settle';
import { canSave, captureSnapshot, SAVE_DENY_LABEL } from '../core/game/snapshot';
import { buyback, SHOP_DENY_LABEL, SHOP_TOOL_DENY_LABEL, shopOpAllowed, ShopStock, shopToolOpAllowed } from '../core/game/shop';
import { LAND_STATUS_LABEL, landStatusCell } from '../core/game/status';
import { MarketClock, PriceHistory, StockId, StockSet, StockState } from '../core/game/stock';
import { beginGame, installCore, type GameHandles } from '../core/game/world';
import { PerformanceHold } from '../core/game/turn';
import { readSave, writeSave } from './save';
import { applyQuerySettings, applyWalkSpeed, loadSettings, saveSettings, type Settings } from './settings';
import { BoardScene, type SceneOccupancyState, type ScenePlayerState } from '../render/board-scene';
import { loadActors, loadBoardArt, spriteKeyOf, spriteUrl } from '../render/assets';
import { loadBuildingModels } from '../render/buildings';
import { clear, cssColor, el, money } from '../ui/dom';
import type { MinigameView } from '../ui/minigame';
import {
  createHud,
  createMenu,
  createSetup,
  levelLabel,
  type BankView,
  type BoardOption,
  type CharacterOption,
  type HandButton,
  type HandRow,
  type HandView,
  type HudModal,
  type HudMap,
  type HudPlayer,
  type HudState,
  type ItemButton,
  type ItemRow,
  type ItemView,
  type LotteryCell,
  type MapPin,
  type MarketView,
  type ShopRow,
  type ShopView,
} from '../ui/screens';
import { createSettings } from '../ui/settings';

interface RawCharacter {
  id: string;
  name: string;
  color: number[];
  quote?: string;
  gender?: 'Male' | 'Female';
  ai?: {
    buy?: number;
    debt?: number;
    stock?: number;
    build?: number;
    harm?: number;
    fumble?: number;
    who?: string;
  };
}

interface Tracked {
  type: { name: string };
  cursor: number;
  fn: (msg: unknown) => void;
}

const BOARD_OPTIONS: BoardOption[] = [
  { id: 'shanghai', label: '上海', note: '48 格 · 8 条街 · 斜街自由转折 · 外滩与陆家嘴' },
  { id: 'fogport', label: '雾港', note: '48 格 · 8 条街 · 斜街自由转折 · 虚构港城' },
];

/** 道具浮层里那一句说明（直接读道具表，与商店同一份文案）。 */
const ITEM_DESC = Object.fromEntries(ITEM_DEFS.map((d) => [d.kind, d.desc])) as Record<ItemKind, string>;

const PHASE_HINT: Record<TurnPhaseName, string> = {
  Boot: '',
  TurnStart: '回合结算…',
  WaitRoll: '',
  Rolling: '掷骰中 · 点击画面跳过',
  Walking: '行走中…',
  Halted: '受阻…',
  Landed: '结算中…',
  WaitDecision: '',
  Placing: '落地中 · 点击画面跳过',
  TurnEnd: '回合结算…',
  DayEnd: '晚间结算…',
  Over: '对局结束',
};

/** 右侧日期格：1 = 周一 … 7 = 周日。 */
const WEEKDAYS: readonly string[] = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const ROLL_LABEL: Record<TurnPhaseName, string> = {
  Boot: '掷骰',
  TurnStart: '结算中…',
  WaitRoll: '掷骰',
  Rolling: '掷骰中…',
  Walking: '行走中…',
  Halted: '受阻…',
  Landed: '结算中…',
  WaitDecision: '结算中…',
  Placing: '落定中…',
  TurnEnd: '结算中…',
  DayEnd: '结算中…',
  Over: '对局结束',
};

const BANK_OP_LABEL: Record<BankOp, string> = {
  Deposit: '存款',
  Withdraw: '取款',
  Borrow: '借款',
  Repay: '还款',
};

const PLACE_LABEL: Record<DetentionPlace, string> = {
  Jail: '监狱',
  Hospital: '医院',
  Away: '国外',
};

const UPGRADE_DENY_LABEL: Record<UpgradeDeny, string> = {
  NotOwner: '不是你的地',
  Mortgaged: '押着的地不能加盖',
  Maxed: '已到最高级',
  Sealed: '查封中不能加盖',
  AlreadyUpgraded: '本次停留已加盖',
  ShortOfCash: '现金不够',
};

/** 卡面目标种类的人话；被动卡没有「用」这半步，所以它那一格另写。 */
const AIM_TEXT: Record<CardDef['target'], string> = {
  self: '对自己',
  player: '对一名对手',
  anybody: '对一个人',
  land: '对一块地',
  foot_land: '对脚下地块',
  foot_pair: '对另一块同类地',
  monster: '对一块他人有建筑的地',
  demolish: '对一块地或路面道具',
  steal: '对一名玩家并点选卡/道具',
  stock: '对一支股票',
};

const SAMPLE_CARDS = [
  'item_frame',
  'item_insulate',
  'item_hike',
  'item_seal',
  'item_free',
  'item_grab',
  'item_turn',
  'item_stay',
  'item_turtle',
  'item_summon',
  'item_banish',
  'item_auction',
  'item_shift',
];

const CARD_VOICE: Readonly<Partial<Record<string, VoiceEvent>>> = {
  item_frame: 'item_frame',
  item_turn: 'item_turn',
  item_stay: 'item_stay',
  item_turtle: 'item_turtle',
};

export class GameController {
  private app: App | undefined;
  private world: World | undefined;
  private board: BoardDef | undefined;
  private handles: GameHandles | undefined;
  private human: Entity | undefined;
  private hud: ReturnType<typeof createHud> | undefined;
  /** 右栏小地图：几何只在换盘时算一次，业主变了才重建（逐帧只挪棋子点）。 */
  private miniMapCache: { sig: string; map: HudMap } | undefined;
  private readonly tooltip: HTMLElement;
  private visualTiles = new Map<Entity, number>();
  private log: string[] = [];
  private lastDice: { faces: number[]; steps: number } | null = null;
  /** 本帧攒下的飘字；等场景同步完再投影到棋子上，免得用上一帧的镜头。 */
  private pendingFloats: { player: Entity; text: string; kind: 'gain' | 'loss' | 'points' }[] = [];
  private winner: Entity | null | undefined;
  private lastBoardId = 'shanghai';
  private lastCount = 2;
  private lastRoster: string[] = [];
  private lastStartCash = 200_000;
  private characters: CharacterOption[] = [];
  private charactersLoaded = false;
  private mapPins: readonly MapPin[] = [];
  private dialogue: Record<string, Record<string, string>> = {};
  private stockSet: StockSet | undefined;
  private holidaySet: HolidaySet | undefined;
  private fateCards: CardSet | undefined;
  private newsSet: NewsSet | undefined;  private itemCards: CardSet | undefined;
  private settings: Settings;
  private settingsNote: { text: string; failed: boolean } | null = null;

  private readonly audio = new AudioEngine();
  private readonly voicedEnter = new Set<Entity>();
  private readonly lastCashVoice = new Map<Entity, number>();

  private readonly tracked: Tracked[] = [];

  constructor(
    private readonly scene: BoardScene,
    private readonly root: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
  ) {
    this.tooltip = el('div', 'tooltip hidden');
    document.body.appendChild(this.tooltip);
    const search = typeof location === 'undefined' ? '' : location.search;
    this.settings = applyQuerySettings(loadSettings(), search);
    this.audio.setLevels(this.settings.volumes);
    const unlock = () => this.audio.unlock();
    window.addEventListener('pointerdown', unlock, true);
    window.addEventListener('keydown', unlock, true);
    window.addEventListener('pointerover', (ev) => {
      const btn = (ev.target as HTMLElement | null)?.closest?.('button') as HTMLButtonElement | null;
      if (btn && !btn.disabled) this.audio.playSfx('ui_hover');
    });
    document.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement | null)?.closest?.('button') as HTMLButtonElement | null;
      if (!btn) return;
      const text = btn.textContent ?? '';
      if (/取消|返回|放弃|关闭/.test(text)) this.audio.playSfx('ui_cancel');
      else if (btn.classList.contains('primary') || /确认|买|开始|收下|^是$/.test(text)) {
        this.audio.playSfx('ui_confirm');
      } else this.audio.playSfx('ui_click');
    });
    // 单击/空格：打断台词并跳过过场拍子，直接推进到下一步。捕获阶段先跑，
    // 这样同一次点击里的按钮动作不会被残留的台词闸挡下一帧。
    document.addEventListener('click', () => this.skipNow(), true);
    window.addEventListener('keydown', (ev) => {
      if (ev.code !== 'Space' || ev.repeat) return;
      const target = ev.target as HTMLElement | null;
      // 焦点在按钮上时让空格照常触发按钮；那次 click 一样会走上面的捕获监听。
      if (target?.closest?.('button')) return;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (this.skipNow()) ev.preventDefault();
    });
    document.addEventListener('visibilitychange', () => this.audio.setHidden(document.hidden));
    // 棋盘不铺常驻文字：按住格子显示信息，松开或按别处就收走。
    canvas.addEventListener('pointerdown', (ev) => this.onCanvasPick(ev));
    const hideTooltip = (): void => this.tooltip.classList.add('hidden');
    window.addEventListener('pointerup', hideTooltip);
    window.addEventListener('pointercancel', hideTooltip);
    document.addEventListener(
      'pointerdown',
      (ev) => {
        if (!(ev.target instanceof Node) || !this.canvas.contains(ev.target)) {
          hideTooltip();
        }
      },
      true,
    );
    this.trackMessages();
    if (import.meta.env.DEV) {
      // 冒烟用的开发入口（对应 Rust 侧的 NM_* 旋钮）：把当前玩家挪到某一格并按落格结算。
      Object.assign(window, {
        __nm: {
          controller: this,
          forceLand: (tile: number) => this.devForceLand(tile),
          giveCard: (id: string) => this.devGiveCard(id),
          forceOver: () => this.devForceOver(),
          giveSample: () => {
            for (const id of SAMPLE_CARDS) this.devGiveCard(id);
          },
        },
      });
    }
  }

  private devForceLand(tile: number): void {
    const world = this.world;
    const current = this.handles?.order.current();
    if (!world || current === undefined) return;
    const pos = world.get(current, TokenPosition);
    if (!pos) return;
    pos.tile = tile;
    world.send(Msg.TileStepped, { player: current, tile });
    setPhase(world, 'Landed');
  }

  /** 开发口：把其余座位标破产并推进到 Over，给结算画面一个不靠打完一局的入口。 */
  private devForceOver(): void {
    const world = this.world;
    const handles = this.handles;
    if (!world || !handles) return;
    const winner = this.human ?? handles.players[0];
    for (const p of handles.players) {
      if (p !== winner) world.set(p, new Bankrupt());
    }
    this.winner = winner ?? null;
    setPhase(world, 'Over');
    this.pushLog('开发口：直接进入结算画面');
  }

  private devGiveCard(id: string): void {
    const world = this.world;
    const human = this.human;
    if (!world || human === undefined) return;
    gainCard(world, human, id);
  }

  showMenu(notice?: string): void {
    this.stopGame();
    const saved = readSave();
    this.mount(
      createMenu(
        () => void this.showSetup(),
        () => void this.loadGame(),
        saved.why,
        notice,
        () => this.showSettings(),
      ),
    );
  }

  private mountLoading(text: string): void {
    const loading = el('div', 'screen menu');
    const card = el('div', 'menu-card');
    card.appendChild(el('div', 'menu-title', text));
    loading.appendChild(card);
    this.mount(loading);
  }

  private async loadBoard(boardId: string): Promise<BoardDef> {
    const raw = await fetchJson<unknown>(`/assets/data/boards/${boardId}.json`);
    const board = parseBoard(JSON.stringify(raw));
    const errors = board.validate();
    if (errors.length > 0) throw new Error(errors.slice(0, 3).join('；'));
    return board;
  }

  private showSettings(): void {
    this.stopGame();
    this.renderSettings();
  }

  private renderSettings(): void {
    this.mount(
      createSettings(this.settings, this.settingsNote, {
        onSpeed: (seconds) => {
          this.settings = { ...this.settings, walkStepInterval: seconds };
          this.persistSettings();
          this.renderSettings();
        },
        onVolume: (bus, level) => {
          this.settings = { ...this.settings, volumes: { ...this.settings.volumes, [bus]: level } };
          this.audio.setLevels(this.settings.volumes);
          this.persistSettings();
          this.renderSettings();
        },
        onToggleDebug: () => {
          this.settings = { ...this.settings, debugPanel: !this.settings.debugPanel };
          this.persistSettings();
          this.renderSettings();
        },
        onSidePanel: (panel) => {
          this.settings = { ...this.settings, sidePanel: panel };
          this.persistSettings();
          this.renderSettings();
        },
        onClose: () => {
          this.settingsNote = null;
          this.showMenu();
        },
      }),
    );
  }

  private persistSettings(): void {
    try {
      saveSettings(this.settings);
      this.settingsNote = { text: '已保存，下次打开仍然有效', failed: false };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.settingsNote = { text: `保存失败：${text}`, failed: true };
    }
  }

  /** 菜单「继续游戏」：整条读档失败都回到主菜单，并把原因写在那儿。 */
  private async loadGame(): Promise<void> {
    const saved = readSave();
    if (!saved.file) {
      this.showMenu(saved.why);
      return;
    }
    const file = saved.file;
    const label = BOARD_OPTIONS.find((b) => b.id === file.boardId)?.label ?? file.boardId;
    this.mountLoading(`读档 · ${label}…`);
    try {
      const board = await this.loadBoard(file.boardId);
      await this.loadMarketData();
      this.stopGame();
      const app = new App();
      installCore(app);
      const handles = resumeGame(
        app.world,
        {
          board,
          stocks: this.stockSet,
          holidays: this.holidaySet,
          fateCards: this.fateCards,
          itemCards: this.itemCards,
          news: this.newsSet,
        },
        file.snapshot,
      );
      await this.enterGame(
        app,
        board,
        file.boardId,
        file.playerCount,
        handles,
        `读取存档「${label}」· 第 ${file.snapshot.session.turnCount + 1} 回合`,
      );
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      console.error(err);
      this.showMenu(`读档失败：${text}`);
    }
  }

  private async showSetup(): Promise<void> {
    this.stopGame();
    this.mountLoading('载入数据…');

    let error = '';
    if (!this.charactersLoaded) {
      try {
        const raw = await fetchJson<RawCharacter[]>('/assets/data/characters.json');
        this.characters = raw.map((c) => ({
          id: c.id,
          name: c.name,
          color: cssColor(c.color.map((v) => v / 255)),
          quote: c.quote ?? '',
          gender: c.gender === 'Male' ? 'Male' : 'Female',
          avatar: spriteKeyOf(c.name) ? spriteUrl(spriteKeyOf(c.name)!) : null,
          ai: aiProfileOf(c.ai),
        }));
        this.charactersLoaded = true;
      } catch (err) {
        error = `角色表载入失败：${String(err)}`;
        this.characters = [];
      }
    }

    if (!this.mapPins.length) {
      try {
        const raw = await fetchJson<{ pins: MapPin[] }>('/assets/data/world_map_pins.json');
        this.mapPins = raw.pins;
      } catch {
        this.mapPins = [];
      }
    }

    const setup = createSetup(
      BOARD_OPTIONS,
      this.characters,
      (result) =>
        void this.startGame(
          result.boardId,
          result.playerCount,
          result.characterIds,
          setup,
          result.startCash,
        ),
      () => this.showMenu(),
      this.mapPins,
    );
    if (error) setup.setError(error);
    this.mount(setup.root);
    this.activeSetup = setup;
  }

  private activeSetup: ReturnType<typeof createSetup> | undefined;

  /** 股票表与节假日表各只取一次；失败时把原因抛给开局提示。 */
  private async loadMarketData(): Promise<void> {
    if (this.stockSet === undefined) {
      const raw = await fetchJson<unknown>('/assets/data/stocks/stocks.json');
      const set = StockSet.fromJson(raw);
      const errs = set.validate();
      if (errs.length > 0) throw new Error(`股票表校验失败：${errs.slice(0, 3).join('；')}`);
      this.stockSet = set;
    }
    if (this.holidaySet === undefined) {
      const raw = await fetchJson<unknown>('/assets/data/calendar/holidays.json');
      const set = HolidaySet.fromJson(raw);
      const errs = set.validate();
      if (errs.length > 0) throw new Error(`节假日表校验失败：${errs.slice(0, 3).join('；')}`);
      this.holidaySet = set;
    }
    if (this.fateCards === undefined) {
      const raw = await fetchJson<unknown>('/assets/data/cards/fate_cards.json');
      const set = CardSet.fromJson(raw);
      const errs = set.validate();
      if (errs.length > 0) throw new Error(`命运卡校验失败：${errs.slice(0, 3).join('；')}`);
      this.fateCards = set;
    }
    if (this.itemCards === undefined) {
      const raw = await fetchJson<unknown>('/assets/data/cards/item_cards.json');
      const set = CardSet.fromJson(raw);
      const errs = set.validate();
      if (errs.length > 0) throw new Error(`道具卡校验失败：${errs.slice(0, 3).join('；')}`);
      this.itemCards = set;
    }
    if (this.newsSet === undefined) {
      const raw = await fetchJson<unknown>('/assets/data/news/news_items.json');
      const set = NewsSet.fromJson(raw);
      const errs = set.validate();
      if (errs.length > 0) throw new Error(`新闻池校验失败：${errs.slice(0, 3).join('；')}`);
      this.newsSet = set;
    }
    if (Object.keys(this.dialogue).length === 0) {
      try {
        this.dialogue = await fetchJson<Record<string, Record<string, string>>>(
          '/assets/data/dialogue.json',
        );
      } catch {
        this.dialogue = {};
      }
    }
  }

  private async startGame(
    boardId: string,
    playerCount: number,
    characterIds?: readonly string[],
    setupUi?: ReturnType<typeof createSetup>,
    startCash?: number,
  ): Promise<void> {
    const ui = setupUi ?? this.activeSetup;
    ui?.setBusy(true);
    try {
      const board = await this.loadBoard(boardId);
      if (this.characters.length === 0) throw new Error('没有可用角色');
      await this.loadMarketData();

      this.stopGame();
      const app = new App();
      installCore(app);
      const roster = characterIds && characterIds.length > 0 ? characterIds : this.lastRoster;
      const picked = pickPlayers(this.characters, playerCount, roster);
      this.lastRoster = picked.ids;
      const cash = startCash ?? this.lastStartCash;
      this.lastStartCash = cash;
      const setup: GameSetup = { players: picked.players };
      const handles = beginGame(app.world, {
        board,
        seed: randomSeed(),
        setup,
        startCash: cash,
        rules: new GameRules(),
        stocks: this.stockSet,
        holidays: this.holidaySet,
        fateCards: this.fateCards,
        itemCards: this.itemCards,
        news: this.newsSet,
      });

      const label = BOARD_OPTIONS.find((b) => b.id === boardId)?.label ?? board.name;
      await this.enterGame(app, board, boardId, playerCount, handles, `进入「${label}」· ${playerCount} 人对局`);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      ui?.setError(`开局失败：${text}`);
      console.error(err);
    } finally {
      ui?.setBusy(false);
    }
  }

  /** 新局与读档共用的一段：接好场景、HUD 与控制器指针。 */
  private async enterGame(
    app: App,
    board: BoardDef,
    boardId: string,
    playerCount: number,
    handles: GameHandles,
    firstLine: string,
  ): Promise<void> {
    this.app = app;
    this.world = app.world;
    // AI 的墙钟节奏只在这里给：core 默认 0（无头测试即时）
    app.world.setRes(new AiCadence(0.6, 1.4));
    this.board = board;
    this.handles = handles;
    this.human = handles.players[0];
    this.lastBoardId = boardId;
    this.lastCount = playerCount;
    this.lastStartCash = handles.rules.startCash;
    this.visualTiles = new Map(handles.players.map((p) => [p, app.world.get(p, TokenPosition)?.tile ?? 0]));
    this.log = [firstLine];
    this.lastDice = null;
    this.winner = undefined;
    this.voicedEnter.clear();
    this.lastCashVoice.clear();

    const names = handles.players.map((p) => app.world.get(p, PlayerName)?.name ?? '');
    const [art, , buildings] = await Promise.all([
      loadBoardArt(),
      loadActors(names),
      loadBuildingModels(),
    ]);
    this.scene.build(board, art, buildings);
    this.miniMapCache = undefined;
    const hud = createHud({
      onRoll: () => this.requestRoll(),
      onAnswer: (action) => this.answer(action),
      onBankOp: (op, amount) => this.bankOp(op, amount),
      onFinancing: (ofPlayer, amount) => this.finance(ofPlayer, amount),
      onShopOp: (card, side) => this.shopOp(card, side),
      onShopToolOp: (item, side) => this.shopToolOp(item, side),
      onMortgage: (land, op) => this.mortgage(land, op),
      onBail: (target) => this.bail(target),
      onBuyTicket: (number) => this.buyTicket(number),
      onRemoteUpgrade: (land) => this.remoteUpgrade(land),
      onBuild: (kind) => this.buildFacility(kind),
      onMinigameResult: (score) => this.finishMinigame(score),
      onPlayCard: (card, aim) => this.playCard(card, aim),
      onPlaceItem: (kind, tile) => this.placeItem(kind, tile),
      onRemoteDice: (steps) => this.remoteDice(steps),
      onPassive: (move) => this.passiveAnswer(move),
      onAuction: (move) => this.auction(move),
      onMagic: (spell) => this.magicSpell(spell),
      onTrade: (stock, side, shares) => this.trade(stock, side, shares),
      onSave: () => this.saveNow(),
      onRestart: () => void this.startGame(this.lastBoardId, this.lastCount),
      onMenu: () => this.showMenu(),
    });
    this.hud = hud;
    this.mount(hud.root);
    this.activeSetup = undefined;
  }

  /** 顶栏「保存」：只在 `canSave` 放行时写盘；成功也只是一条流水，不做模态。 */
  private saveNow(): void {
    const world = this.world;
    if (!world) return;
    const deny = canSave(world);
    if (deny !== undefined) {
      this.pushLog(`现在不能存：${SAVE_DENY_LABEL[deny]}`);
      return;
    }
    try {
      const snapshot = captureSnapshot(world);
      writeSave({
        version: snapshot.version,
        boardId: this.lastBoardId,
        playerCount: this.lastCount,
        snapshot,
      });
      this.pushLog(`已保存 · 第 ${snapshot.session.turnCount + 1} 回合`);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.pushLog(`保存失败：${text}`);
    }
  }

  private stopGame(): void {
    this.app = undefined;
    this.world = undefined;
    this.board = undefined;
    this.handles = undefined;
    this.hud = undefined;
    this.human = undefined;
    this.miniMapCache = undefined;
    this.visualTiles.clear();
    this.pendingFloats = [];
    this.scene.clearBoard();
    this.tooltip.classList.add('hidden');
  }

  private mount(node: HTMLElement): void {
    clear(this.root);
    this.root.appendChild(node);
  }

  frame(dt: number): void {
    const app = this.app;
    const world = this.world;
    if (app && world) {
      const rules = world.tryRes(GameRules);
      if (rules) applyWalkSpeed(rules, this.settings);
      // 台词闸（对齐 Bevy 的 PerformanceHold）：队列里还有台词要念，本帧不推进回合机。
      const hold = world.tryRes(PerformanceHold);
      if (hold) hold.value = this.audio.voicePending;
      app.update(dt);
      this.collectMessages();
      const speaking = this.audio.speaking;
      this.scene.sync(
        this.landStates(),
        this.playerStates(),
        Math.min(dt, 0.05),
        speaking?.speaker ?? undefined,
      );
      this.scene.syncOccupancy(this.occupancyStates());
      this.publishFloats();
      const hud = this.hud;
      if (hud) hud.update(this.hudState());
    }
    this.audio.setScene(this.audioScene());
    this.scene.render();
  }

  private publishFloats(): void {
    if (this.pendingFloats.length === 0) return;
    const pending = this.pendingFloats;
    this.pendingFloats = [];
    const hud = this.hud;
    if (!hud) return;
    for (const f of pending) {
      // 场景里的棋子按实体号索引（不是座位号）。
      const at = this.scene.tokenScreen(f.player);
      if (at) hud.float(f.text, at, f.kind);
    }
  }

  private audioScene(): BgmScene {
    const world = this.world;
    if (!world) return { kind: 'menu' };
    if (this.winner !== undefined) return { kind: 'win' };
    const kind = world.res(PendingDecision).active()?.[1].kind;
    switch (kind) {
      case 'BankTeller':
      case 'Shop':
        return { kind: 'event', track: 'market' };
      case 'Lottery':
        return { kind: 'event', track: 'fortune' };
      case 'Minigame':
        return { kind: 'event', track: 'fiesta' };
      case 'Auction':
        return { kind: 'event', track: 'chase' };
      case 'MagicSpell':
        return { kind: 'event', track: 'night' };
      default:
        return { kind: 'world' };
    }
  }

  private voiceIdOf(e: Entity | undefined): string | null {
    if (e === undefined) return null;
    const name = this.nameOf(e);
    return this.characters.find((c) => c.name === name)?.id ?? null;
  }

  private voiceOfPlayer(e: Entity | undefined, event: VoiceEvent): void {
    const id = this.voiceIdOf(e);
    const line = id === null ? undefined : this.dialogue[id]?.[event];
    this.audio.say(id, event, e ?? null, e === undefined ? '' : this.nameOf(e), line ?? '');
  }

  private requestRoll(): void {
    if (!this.world || this.human === undefined) return;
    if (phase(this.world) !== 'WaitRoll') return;
    this.world.send(Msg.RequestRoll, { player: this.human, dice: 0 });
  }

  private answer(action: Decision): void {
    const world = this.world;
    if (!world) return;
    const active = world.res(PendingDecision).active();
    if (!active) return;
    const [asked] = active;
    if (asked !== this.human) return;
    world.send(Msg.DecisionChosen, { player: asked, action });
  }

  /** 真人在拍卖台的一次动作：加价与放弃都走同一条意图消息（金额由规则层算）。 */
  private auction(move: BidMove): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    const active = world.res(PendingDecision).active();
    if (!active || active[0] !== this.human || active[1].kind !== 'Auction') return;
    world.send(Msg.AuctionMove, { player: this.human, what: move });
  }

  /** 真人在魔法屋点了一道法术：只发意图，名单在规则层的草稿里（面板看不见）。 */
  private magicSpell(spell: MagicSpell): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    const active = world.res(PendingDecision).active();
    if (!active || active[0] !== this.human || active[1].kind !== 'MagicSpell') return;
    world.send(Msg.MagicSpellPicked, { player: this.human, spell });
  }

  private bankOp(op: BankOp, amount: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.BankOpRequested, { player: this.human, op, amount });
  }

  private finance(ofPlayer: Entity, amount: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.FinancingDrawRequested, { player: this.human, ofPlayer, amount });
  }

  private shopOp(card: string, side: TradeSide): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.ShopOpRequested, { player: this.human, side, card });
  }

  private shopToolOp(item: ItemKind, side: TradeSide): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.ShopToolOpRequested, { player: this.human, side, item });
  }

  private bail(target: Entity): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.BailRequested, { player: this.human, target });
  }

  private mortgage(land: number, op: MortgageOp): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.MortgageRequested, { player: this.human, land, op });
  }

  private buyTicket(number: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.BuyTicketRequested, { player: this.human, number });
  }

  private remoteUpgrade(land: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    const active = world.res(PendingDecision).active();
    if (!active || active[0] !== this.human || active[1].kind !== 'RemoteBuild') return;
    world.send(Msg.RemoteUpgradeRequested, { player: this.human, land });
  }

  /** 建设窗口里点了一类设施：只发意图，扣款与判据都在账本那一侧。 */
  private buildFacility(kind: BuildingKind): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    const active = world.res(PendingDecision).active();
    if (!active || active[0] !== this.human) return;
    const about = active[1];
    if (about.kind !== 'Build' && about.kind !== 'BlessBuild') return;
    world.send(Msg.BuildRequested, { player: this.human, land: about.land, kind });
  }

  private finishMinigame(score: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    const active = world.res(PendingDecision).active();
    if (!active || active[0] !== this.human || active[1].kind !== 'Minigame') return;
    world.send(Msg.MinigameResult, { player: this.human, game: active[1].game, score, awarded: true });
  }

  private trade(stock: string, side: TradeSide, shares: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.StockTradeRequested, { player: this.human, stock, side, shares });
  }

  private playCard(card: string, aim: CardAim): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.PlayCardRequested, { player: this.human, card, aim });
  }

  private placeItem(item: ItemKind, tile: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    if (phase(world) !== 'WaitRoll') return;
    world.send(Msg.PlaceItemRequested, { player: this.human, item, tile });
  }

  private remoteDice(steps: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    if (phase(world) !== 'WaitRoll') return;
    world.send(Msg.RequestRemoteDice, { player: this.human, steps });
  }

  private passiveAnswer(move: PassiveMove): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    const asking = world.res(PassiveGate).asking();
    if (!asking || asking[0] !== this.human) return;
    world.send(Msg.PassiveAnswered, { player: this.human, move });
  }

  /** 单击/空格：打断整条台词，并跳过当前过场拍子（掷骰停留 / 落子停面）。返回是否真跳了什么。 */
  private skipNow(): boolean {
    let skipped = false;
    if (this.audio.voicePending) {
      this.audio.skipAllVoice();
      skipped = true;
    }
    const world = this.world;
    const handles = this.handles;
    if (!world || !handles) return skipped;
    const ph = phase(world);
    const current = handles.order.current();
    if ((ph === 'Rolling' || ph === 'Placing') && current !== undefined) {
      world.send(Msg.RequestSkip, { player: current });
      skipped = true;
    }
    return skipped;
  }

  private onCanvasPick(ev: PointerEvent): void {
    if (!this.app || !this.board || ev.button !== 0) return;
    const info = this.scene.pickAt(ev.clientX, ev.clientY);
    if (!info) {
      this.tooltip.classList.add('hidden');
      return;
    }
    clear(this.tooltip);
    this.tooltip.appendChild(el('div', 'tt-title', info.title));
    for (const line of info.lines) this.tooltip.appendChild(el('div', 'tt-line', line));
    if (info.landId !== undefined) {
      const ledger = this.world?.res(Ledger);
      const view = ledger?.view(info.landId);
      if (ledger && view) {
        const ownerEntity = view.owner === null ? undefined : ledger.holder(view.owner);
        const owner = view.owner === null ? '无主' : nameOfEntity(ownerEntity, this.world);
        this.tooltip.appendChild(el('div', 'tt-line', `归属：${owner} · ${levelLabel(view.level)}`));
        const land = this.board?.land(info.landId);
        if (land) {
          const facility = ledger.facilityOf(info.landId);
          let statusLine: string;
          if (land.landType === 'commercial') {
            statusLine = facility === undefined ? '空商业地：可建设施' : `设施：${FACILITY_LABEL[facility]}`;
          } else if (view.owner === null) {
            statusLine = '空住宅地：买下后可加盖';
          } else {
            const myId = this.human !== undefined ? ledger.idOf(this.human) : undefined;
            const rules = this.world?.tryRes(GameRules);
            if (this.human !== undefined && myId !== undefined && view.owner === myId && rules) {
              const cost = ledger.quoted({ kind: 'Upgrade', land: info.landId }, this.human, land.upgradeCost);
              const deny = upgradeDeny(view, myId, cost, ledger.balance(this.human), rules, {
                upgradedThisStay: ledger.paidUpgradedInStay(this.human),
              });
              statusLine =
                deny === undefined ? `可加盖 · 费用 ${money(cost)}` : `暂不能加盖：${UPGRADE_DENY_LABEL[deny]}`;
            } else {
              statusLine = '住宅地：业主可加盖';
            }
          }
          this.tooltip.appendChild(el('div', 'tt-line', statusLine));
        }
        this.tooltip.appendChild(el('div', 'tt-line', `当前租金：${money(ledger.rentOf(info.landId))}`));
        const cell = this.world ? landStatusCell(this.world, info.landId) : undefined;
        if (cell) {
          this.tooltip.appendChild(
            el('div', 'tt-line', `${LAND_STATUS_LABEL[cell.status]} · 剩 ${cell.daysLeft} 天`),
          );
        }
      }
    }
    this.tooltip.classList.remove('hidden');
    const pad = 14;
    const width = this.tooltip.offsetWidth;
    const height = this.tooltip.offsetHeight;
    const x = Math.min(ev.clientX + pad, window.innerWidth - width - pad);
    const y = Math.min(ev.clientY + pad, window.innerHeight - height - pad);
    this.tooltip.style.left = `${x}px`;
    this.tooltip.style.top = `${y}px`;
  }

  private landStates(): {
    id: number;
    ownerColor: string | null;
    level: number;
    landType: string;
    propKey: string | null;
    facility: BuildingKind | null;
  }[] {
    const world = this.world;
    const board = this.board;
    if (!world || !board) return [];
    const ledger = world.res(Ledger);
    return board.lands.map((land) => {
      const view = ledger.view(land.id);
      const owner = view?.owner ?? null;
      const holder = owner === null ? undefined : ledger.holder(owner);
      const ownerName = holder === undefined ? '' : (world.get(holder, PlayerName)?.name ?? '');
      return {
        id: land.id,
        ownerColor: holder === undefined ? null : playerCssColor(world, holder),
        level: view?.level ?? 0,
        landType: land.landType,
        propKey: owner === null ? null : spriteKeyOf(ownerName),
        facility: ledger.facilityOf(land.id) ?? null,
      };
    });
  }

  /** 被关着的人眼睛站在死胡同尽端（建筑那儿）；逻辑上的 `TokenPosition` 仍是接入点，
   *  放出来就从接入点沿环线继续走。`Away`（出国）不在地图上，回退到接入点。 */
  private restOf(world: World, entity: Entity): { col: number; row: number } | undefined {
    const held = world.get(entity, Detention);
    if (!held) return undefined;
    const branch =
      held.place === 'Jail' ? 'jail' : held.place === 'Hospital' ? 'hospital' : undefined;
    const end = branch ? this.board?.branchEnd(branch) : undefined;
    return end ? { col: end.col, row: end.row } : undefined;
  }

  private playerStates(): ScenePlayerState[] {
    const world = this.world;
    const handles = this.handles;
    if (!world || !handles) return [];
    const current = handles.order.current();
    return handles.players
      .map((p) => {
        const color = world.get(p, PlayerColor);
        return {
          id: p,
          tile: this.visualTiles.get(p) ?? world.get(p, TokenPosition)?.tile ?? 0,
          rest: this.restOf(world, p),
          color: color ? cssColor(color.rgb) : '#ffffff',
          current: p === current,
          name: world.get(p, PlayerName)?.name ?? '',
        };
      })
      .concat(
        // 恶人是环上的第二种棋子：笼里也看得见，保释后才移动
        world.q1(Villain).map(([p]) => {
          const color = world.get(p, PlayerColor);
          return {
            id: p,
            tile: world.get(p, TokenPosition)?.tile ?? 0,
            rest: this.restOf(world, p),
            color: color ? cssColor(color.rgb) : '#cccccc',
            current: p === current,
            name: world.get(p, PlayerName)?.name ?? '',
          };
        }),
      );
  }

  /** 路面放置物（三维盘上的小图标）；宝箱拾取后自然消失。 */
  private occupancyStates(): SceneOccupancyState[] {
    const world = this.world;
    if (!world) return [];
    const out: SceneOccupancyState[] = [];
    for (const [, occ] of world.q1(Occupancy)) {
      const label = occ.kind === 'God' && occ.god !== undefined ? GOD_LABEL[occ.god] : OCCUPANCY_LABEL[occ.kind];
      if (occ.at.kind === 'OnTile') {
        out.push({ at: { kind: 'tile', tile: occ.at.tile }, kind: occ.kind, god: occ.god, label });
      } else {
        out.push({ at: { kind: 'carried', by: occ.at.by }, kind: occ.kind, label });
      }
    }
    return out;
  }

  /** 调试面板的只读行：与 `hudState` 同一帧读世界，不另存影子。 */
  private debugLines(world: World, handles: GameHandles): string[] {
    const current = handles.order.current();
    const seats = handles.order.order
      .map((e, i) => `${i === handles.order.cursor ? '▶' : ''}${nameOfEntity(e, world)}`)
      .join(' · ');
    const pending = world.res(PendingDecision).active();
    const lines = [
      `相位 ${phase(world)} · 回合 ${handles.session.turnCount + 1} · 物价 ${handles.session.priceIndex.toFixed(4)}`,
      `当前 ${current === undefined ? '—' : nameOfEntity(current, world)} · 座次 ${seats}`,
      `待决 ${pending ? pending[1].kind : '—'} · 门 ${world.res(PassiveGate).queue.length} · 拍卖 ${world.res(Auction).lot ? '进行中' : '—'}`,
    ];
    for (const p of handles.players) {
      const id = world.get(p, PlayerTag)?.id ?? -1;
      const name = world.get(p, PlayerName)?.name ?? `玩家 ${id}`;
      const cash = world.get(p, Wallet)?.cash ?? 0;
      const points = world.get(p, Points)?.points ?? 0;
      const tile = world.get(p, TokenPosition)?.tile ?? -1;
      const flags = [
        world.has(p, Bankrupt) ? '破产' : '',
        world.get(p, Detention) ? '拘留' : '',
        world.get(p, Possession) ? '附身' : '',
      ]
        .filter(Boolean)
        .join(' ');
      lines.push(`P${id} ${name} $${cash} 点${points} @${tile}${flags ? ` ${flags}` : ''}`);
    }
    const rng = world.tryRes(Rng);
    if (rng) {
      const at = rng.positions();
      lines.push(`RNG 骰${at.dice} 卡${at.cards} 神${at.god} AI${at.ai}`);
    }
    return lines;
  }

  private hudState(): HudState {    const world = this.world;
    const board = this.board;
    const handles = this.handles;
    if (!world || !board || !handles) throw new Error('no game');
    const ledger = world.res(Ledger);
    const current = handles.order.current();
    const ph = phase(world);
    const humanTurn = current !== undefined && current === this.human;
    const canRoll = ph === 'WaitRoll' && humanTurn;

    const players = handles.players.map((p) => {
      const tag = world.get(p, PlayerTag);
      const id = tag?.id ?? -1;
      const color = world.get(p, PlayerColor);
      const held = world.get(p, Possession);
      const controller = world.get(p, Controller);
      const name = world.get(p, PlayerName)?.name ?? `玩家 ${id}`;
      const key = spriteKeyOf(name);
      return {
        id,
        name,
        color: color ? cssColor(color.rgb) : '#ffffff',
        cash: world.get(p, Wallet)?.cash ?? 0,
        points: world.get(p, Points)?.points ?? 0,
        lands: board.lands.filter((l) => ledger.view(l.id)?.owner === id).length,
        deposit: ledger.bankOf(p).deposit,
        assets: ledger.assetsOf(p),
        current: p === current,
        human: p === this.human,
        bankrupt: world.has(p, Bankrupt),
        ai: controller?.isAi() ?? false,
        aiLabel: controller?.profile ? AI_STYLE_LABEL[controller.profile.who] : null,
        god: held ? `${GOD_LABEL[held.god]}剩${held.daysLeft}天` : null,
        tile: world.get(p, TokenPosition)?.tile ?? 0,
        avatar: key ? spriteUrl(key) : null,
      };
    });

    let hint = PHASE_HINT[ph];
    if (ph === 'WaitRoll') {
      hint = humanTurn ? '轮到你了：点「掷骰」' : `${nameOfEntity(current, world)}（电脑）正在行动…`;
    } else if (ph === 'WaitDecision' && !humanTurn) {
      const controller = current === undefined ? undefined : world.get(current, Controller);
      const label = controller?.profile ? AI_STYLE_LABEL[controller.profile.who] : '电脑';
      hint = `${nameOfEntity(current, world)}（电脑·${label}）正在想…`;
    } else if (ph === 'WaitDecision' && humanTurn) {
      hint = '请作出选择';
    }

    const modal = this.buildModal();
    const saveDeny = canSave(world);
    const clock = world.res(MarketClock);
    const day = dateOf(clock.tick, handles.session.epoch);
    const winnerId =
      this.winner === undefined || this.winner === null
        ? null
        : world.get(this.winner, PlayerTag)?.id ?? null;
    const halt = marketHaltNow(world.res(HolidaySet), handles.session, clock.tick);
    const saying = this.audio.speaking;
    return {
      turn: handles.session.turnCount,
      phase: ph,
      priceIndex: handles.session.priceIndex,
      players,
      lower: this.settings.sidePanel,
      date: {
        text: `${day.year} 年 ${day.month} 月 ${day.day} 日`,
        weekday: WEEKDAYS[day.weekday() - 1] ?? '',
        market: haltIsOpen(halt) ? '开市' : halt.kind === 'News' ? '停牌' : '休市',
        open: haltIsOpen(halt),
        why: haltWhy(halt) ?? null,
      },
      map: this.minimapView(ledger),
      canRoll,
      rollLabel: ROLL_LABEL[ph],
      hint,
      dice: this.lastDice,
      log: this.log.slice(-9),
      modal,
      atm: modal?.kind === 'Bank' ? null : this.atmView(),
      market: this.marketView(),
      hand: this.handView(),
      items: this.itemView(),
      arcade: this.arcadeView(),
      saveWhy: saveDeny === undefined ? null : SAVE_DENY_LABEL[saveDeny],
      debug: this.settings.debugPanel ? this.debugLines(world, handles) : null,
      over:
        ph === 'Over'
          ? {
              winner: this.winnerName(),
              winnerId,
              rows: [...players].sort((a, b) => {
                const tier = (p: HudPlayer): number => (p.id === winnerId ? 0 : p.bankrupt ? 2 : 1);
                return tier(a) - tier(b) || b.assets - a.assets;
              }),
              turn: handles.session.turnCount,
              date: `${day.year} 年 ${day.month} 月 ${day.day} 日 · ${WEEKDAYS[day.weekday() - 1] ?? ''}`,
              priceIndex: handles.session.priceIndex,
            }
          : null,
      caption:
        saying !== null && saying.text !== ''
          ? {
              name: saying.name,
              line: saying.text,
              event: saying.event,
              at: saying.speaker !== null ? this.scene.tokenScreen(saying.speaker) : null,
            }
          : null,
    };
  }

  /** 真人踩到游乐场：整屏小游戏接管；其余时候（含电脑在玩）为 `null`。 */
  private arcadeView(): MinigameView | null {
    const world = this.world;
    if (!world || this.human === undefined) return null;
    if (phase(world) !== 'WaitDecision') return null;
    const active = world.res(PendingDecision).active();
    if (!active || active[0] !== this.human) return null;
    const about = active[1];
    if (about.kind !== 'Minigame') return null;
    const payout = world.res(GameRules).payoutOf(about.game);
    return {
      game: about.game,
      seed: world.res(ArcadeDeal).seed.toString(),
      best: payout.perScore * payout.perfect,
      perfect: payout.perfect,
      perScore: payout.perScore,
    };
  }

  /** 真人手里有 ATM 卡时的浮层读数（柜台开着时由模态接管）。 */
  private atmView(): BankView | null {
    const world = this.world;
    if (!world || this.human === undefined) return null;
    const ph = phase(world);
    if (ph === 'Boot' || ph === 'Over') return null;
    if (!world.res(AtmAccess).allows(this.human)) return null;
    return this.bankView(this.human);
  }

  private bankView(player: Entity, atCounter = false): BankView {
    const world = this.world!;
    const board = this.board!;
    const ledger = world.res(Ledger);
    const bank = ledger.bankOf(player);
    const rules = world.res(GameRules);
    const maxLoan = ledger.loanLimit(player);
    const plots = counterPlots(ledger, player).map(({ land, view }) => {
      const op: MortgageOp = view.mortgaged ? 'Redeem' : 'Take';
      const facts = readMortgageFacts(ledger, player, land, atCounter);
      const deny = mortgageOpAllowed(op, facts);
      return {
        land,
        name: board.land(land)?.name ?? `#${land}`,
        op,
        amount:
          op === 'Take' ? mortgageCashout(board, view, rules) : (ledger.redeemCostOf(land) ?? 0),
        why: deny === undefined ? null : mortgageDenyLabel(deny),
      };
    });
    const isChairman = chairmanOf(ledger, FINANCE_STOCK) === player;
    const financingCandidates =
      atCounter && isChairman && !ledger.bankRejected(player)
        ? ledger
            .solvent()
            .filter(([p]) => p !== player)
            .map(([p]) => ({
              player: p,
              name: this.nameOf(p),
              deposit: ledger.bankOf(p).deposit,
            }))
        : [];
    return {
      cash: ledger.balance(player),
      deposit: bank.deposit,
      loan: bank.loan,
      financing: bank.financing,
      vault: world.res(GameSession).bankVault,
      financingCandidates,
      maxLoan,
      lendingHalted: ledger.lendingHaltedDays(player),
      rejected: ledger.bankRejectDays(player),
      plots,
    };
  }

  /** 百货柜台：货架与手牌各一列，灰按钮的理由与规则层同一张表。 */
  private shopView(asked: Entity): ShopView {
    const world = this.world!;
    const rules = world.res(GameRules);
    const set = world.res(ItemCards).set;
    const shelf = world.res(ShopStock);
    const ledger = world.res(Ledger);
    const hand = world.get(asked, Hand);
    const inventory = world.get(asked, Inventory);
    const supply = world.res(ItemSupply);
    const points = ledger.points(asked);
    const rowOf = (id: string, side: TradeSide): ShopRow | null => {
      const def = set.find(id);
      if (!def) return null;
      const price =
        side === 'Buy' ? def.costPoints : buyback(def.costPoints, rules.shopBuyback);
      const deny = shopOpAllowed(
        side,
        true,
        def.costPoints,
        shelf.stocks(id),
        hand?.holds(id) ?? false,
        points,
        (hand?.len() ?? 0) >= rules.handLimit,
      );
      return {
        id,
        title: def.title,
        desc: def.desc,
        price,
        why: deny === undefined ? null : SHOP_DENY_LABEL[deny],
      };
    };
    const toolRow = (kind: ItemKind, side: TradeSide): ShopRow => {
      const def = itemDef(kind);
      const price = side === 'Buy' ? def.price : buyback(def.price, rules.shopBuyback);
      const inStock = shelf.stocksTool(kind) && supply.canTake(kind);
      const deny = shopToolOpAllowed(
        side,
        true,
        def.price,
        inStock,
        inventory?.count(kind) ?? 0,
        points,
      );
      return {
        id: kind,
        title: def.label,
        desc: def.desc,
        price,
        why: deny === undefined ? null : SHOP_TOOL_DENY_LABEL[deny],
      };
    };
    return {
      points,
      buybackPercent: rules.shopBuyback,
      stock: shelf.slots
        .map((id) => rowOf(id, 'Buy'))
        .filter((row): row is ShopRow => row !== null),
      held: (hand?.cards ?? [])
        .map((id) => rowOf(id, 'Sell'))
        .filter((row): row is ShopRow => row !== null),
      toolStock: shelf.tools.map((kind) => toolRow(kind, 'Buy')),
      toolHeld: (inventory?.entries() ?? []).map(([kind]) => toolRow(kind, 'Sell')),
    };
  }

  /** 真人的手牌浮层：每张卡一行，按钮上的目标烤进去（与规则层读同一句判据）。 */
  private handView(): HandView | null {
    const world = this.world;
    const board = this.board;
    const human = this.human;
    if (!world || !board || human === undefined) return null;
    const ph = phase(world);
    if (ph === 'Boot' || ph === 'Over') return null;
    const hand = world.get(human, Hand);
    if (!hand) return null;
    const ledger = world.res(Ledger);
    const set = world.res(ItemCards).set;
    const players = this.handles?.players ?? [];
    const alive = players.filter((p) => !world.has(p, Bankrupt));
    const others = alive.filter((p) => p !== human);

    const allLands: { land: number; label: string }[] = [];
    for (const l of board.lands) {
      const owner = ledger.ownerOf(l.id);
      const label = owner !== undefined ? `${this.nameOf(owner)}的${l.name}` : l.name;
      allLands.push({ land: l.id, label });
    }
    const footLand = (() => {
      const pos = world.get(human, TokenPosition);
      return pos ? board.landForTile(pos.tile) : undefined;
    })();

    const whyOf = (card: string, aim: CardAim): string | null => {
      const deny = playDeny(world, human, card, aim);
      if (deny === undefined) return null;
      // 拍卖卡灰着时念具体原因（无主 / 抵押 / 查封 / 没有别人），比「开不了拍卖」有用
      if (deny === 'AuctionDenied' && aim?.kind === 'Land') {
        const def = set.find(card);
        if (def?.effects.some((e) => e.action === 'auction')) {
          const denied = canOpen(ledger, aim.land, { kind: 'Card', founder: human });
          if (denied !== undefined) return OPEN_DENY_LABEL[denied];
        }
      }
      return PLAY_DENY_LABEL[deny];
    };

    const held = heldGod(world, human);
    const denied = ledger.deniedGod(human);
    const deniedWord = denied !== undefined ? acquireDeniedWord(denied) : null;

    // 两张神符按得动时补的那句读数：请神符「请来谁、离几步」，送神符「送走的是哪位」。
    // 判据与规则层同一句（`nearestGod`／`banishable`），灰着时没有读数可报
    const charmHint = (def: CardDef): string | null => {
      for (const effect of def.effects) {
        if (effect.action === 'banish_god') {
          if (held !== undefined && banishable(held)) return `送走的是${GOD_LABEL[held]}`;
        } else if (effect.action === 'summon_god') {
          const found = nearestGod(world, human);
          if (found !== undefined) return `最近那位是${GOD_LABEL[found.god]}，离 ${found.steps} 步`;
        }
      }
      return null;
    };

    const rows: HandRow[] = [];
    for (const id of hand.cards) {
      const def = set.find(id);
      if (!def) continue;
      const buttons: HandButton[] = [];
      const hint = charmHint(def);
      const push = (label: string, aim: CardAim): void => {
        const why = whyOf(id, aim);
        buttons.push({ label, aim, why, hint: why === null ? hint : null });
      };
      const gray = (label: string, why: string): void => {
        buttons.push({ label, aim: null, why, hint: null });
      };
      if (!def.passive) {
        if (!effectsSupported(def)) {
          gray('用', PLAY_DENY_LABEL.Unsupported);
        } else if (def.target === 'self') {
          push('用', null);
        } else if (def.target === 'player') {
          for (const p of others) push(`→ ${this.nameOf(p)}`, { kind: 'Player', player: p });
          if (buttons.length === 0) gray('用', '场上没有别的人了');
        } else if (def.target === 'anybody') {
          for (const p of alive) push(`→ ${this.nameOf(p)}`, { kind: 'Player', player: p });
          if (buttons.length === 0) gray('用', '现在没有可行动的人');
        } else if (def.target === 'land') {
          for (const pick of allLands) push(`→ ${pick.label}`, { kind: 'Land', land: pick.land });
        } else if (def.target === 'foot_land') {
          if (!footLand) {
            gray('用', '脚下不是地块');
          } else {
            const isRebuild = def.effects.some((e) => e.action === 'rebuild');
            const view = ledger.view(footLand.id);
            if (isRebuild && view && footLand.landType === 'commercial') {
              for (const kind of BUILDING_KINDS) {
                push(`改为${FACILITY_LABEL[kind]}`, { kind: 'Land', land: footLand.id, building: kind });
              }
            } else {
              push('用', null);
            }
          }
        } else if (def.target === 'foot_pair') {
          if (!footLand) {
            gray('用', '脚下不是地块');
          } else {
            const commercial = footLand.landType === 'commercial';
            for (const l of board.lands) {
              if (l.id === footLand.id) continue;
              if ((l.landType === 'commercial') !== commercial) continue;
              const owner = ledger.ownerOf(l.id);
              const label = owner !== undefined ? `${this.nameOf(owner)}的${l.name}` : l.name;
              push(`→ ${label}`, { kind: 'Land', land: l.id });
            }
            if (buttons.length === 0) gray('用', '没有另一块同类地');
          }
        } else if (def.target === 'monster') {
          const me = ledger.idOf(human);
          for (const l of board.lands) {
            const view = ledger.view(l.id);
            if (!view || view.owner === me || !ledger.hasBuilding(l.id)) continue;
            const owner = ledger.ownerOf(l.id);
            const label = owner !== undefined ? `${this.nameOf(owner)}的${l.name}` : l.name;
            push(`→ ${label}`, { kind: 'Land', land: l.id });
          }
          if (buttons.length === 0) gray('用', '没有别人有建筑的地');
        } else if (def.target === 'demolish') {
          const me = ledger.idOf(human);
          for (const l of board.lands) {
            const view = ledger.view(l.id);
            if (!view || view.owner === me || !ledger.hasBuilding(l.id)) continue;
            push(`→ ${l.name}`, { kind: 'Land', land: l.id });
          }
          for (const [, occ] of world.q1(Occupancy)) {
            if (occ.at.kind !== 'OnTile') continue;
            if (occ.kind !== 'Roadblock' && occ.kind !== 'Mine' && occ.kind !== 'TimeBomb') continue;
            push(`→ 拆${OCCUPANCY_LABEL[occ.kind]} ${occ.at.tile}`, { kind: 'Tile', tile: occ.at.tile });
          }
          if (buttons.length === 0) gray('用', '没有可拆的目标');
        } else if (def.target === 'steal') {
          for (const p of others) {
            const targetHand = world.get(p, Hand);
            for (const cardId of targetHand?.cards ?? []) {
              const cardDef = set.find(cardId);
              if (!cardDef) continue;
              push(`→ ${this.nameOf(p)} 的 ${cardDef.title}`, {
                kind: 'Player',
                player: p,
                steal: { card: cardId },
              });
            }
            const inv = world.get(p, Inventory);
            for (const [kind, n] of inv?.entries() ?? []) {
              push(`→ ${this.nameOf(p)} 的 ${ITEM_LABEL[kind]}×${n}`, {
                kind: 'Player',
                player: p,
                steal: { item: kind },
              });
            }
          }
          if (buttons.length === 0) gray('用', '别人手里没有可抢的');
        } else if (def.target === 'stock') {
          const stockSet = world.res(StockSet);
          for (const stock of stockSet.stocks) {
            push(`→ ${stock.name} ${money(ledger.stockPrice(stock.id))}`, { kind: 'Stock', stock: stock.id });
          }
        } else {
          const never: never = def.target;
          throw new Error(`unknown card target ${String(never)}`);
        }
      }
      rows.push({
        id,
        title: def.title,
        desc: def.desc,
        aim: def.passive ? '被动' : AIM_TEXT[def.target],
        passive: def.passive !== null,
        buttons,
      });
    }

    const note =
      rows.length === 0
        ? '手里还没有卡（走到百货公司用点券买几张）'
        : playOpener(world) === human
          ? ''
          : PLAY_DENY_LABEL.WindowClosed;
    return { rows, note };
  }

  /** 真人的道具浮层：放置类道具给前方 6 格，遥控骰子给 1..6 点；灰态与规则层同一句话。 */
  private itemView(): ItemView | null {
    const world = this.world;
    const board = this.board;
    const human = this.human;
    if (!world || !board || human === undefined) return null;
    const ph = phase(world);
    if (ph === 'Boot' || ph === 'Over') return null;
    const inventory = world.get(human, Inventory);
    if (!inventory) return null;
    const active = world.res(PendingDecision).active();
    const ready = ph === 'WaitRoll' && this.handles?.order.current() === human && active === undefined;
    const start = world.get(human, TokenPosition)?.tile ?? 0;
    const sign = (world.get(human, Heading)?.value ?? 'Forward') === 'Backward' ? -1 : 1;

    const rows: ItemRow[] = [];
    for (const [kind, count] of inventory.entries()) {
      const buttons: ItemButton[] = [];
      if (kind === 'RemoteDice') {
        if (!ready) {
          buttons.push({ label: '用', why: PLACE_DENY_LABEL.NotNow });
        } else {
          for (let steps = 1; steps <= 6; steps++) buttons.push({ label: `${steps} 点`, why: null, steps });
        }
      } else if (placeDenied(kind, count, true, false, false) === 'NotPlaceable') {
        buttons.push({ label: '用', why: '这个道具暂时只能在商店变卖' });
      } else if (!ready) {
        buttons.push({ label: '放', why: PLACE_DENY_LABEL.NotNow });
      } else {
        for (let ahead = 1; ahead <= 6; ahead++) {
          const tile = board.wrapped(start + sign * ahead);
          const deny = placeDenied(
            kind,
            count,
            true,
            occupancyOnTile(world, tile) !== undefined,
            somebodyOnTile(world, tile),
          );
          buttons.push({
            label: board.tile(tile)?.name ?? `格 ${tile}`,
            tile,
            why: deny === undefined ? null : PLACE_DENY_LABEL[deny],
          });
        }
      }
      rows.push({ kind, title: ITEM_LABEL[kind], desc: ITEM_DESC[kind], count, buttons });
    }

    const note =
      rows.length === 0
        ? '身上没有道具：开局送一套基础道具，宝箱与商店还能补货'
        : '掷骰前可用；可放置的道具放在你前方 6 格内，一格只能放一件';
    return { rows, note };
  }

  private marketView(): MarketView | null {    const world = this.world;
    const handles = this.handles;
    if (!world || !handles || this.human === undefined) return null;
    const set = world.res(StockSet);
    if (set.stocks.length === 0) return null;
    const clock = world.res(MarketClock);
    const halt = marketHaltNow(world.res(HolidaySet), handles.session, clock.tick);
    const ledger = world.res(Ledger);
    const humanTurn = handles.order.current() === this.human;
    const canTrade = phase(world) === 'WaitRoll' && humanTurn && halt.kind === 'Open';
    const held = new Map(ledger.holdingsOf(this.human));
    const ledgers = world.res(CompanyLedgers);
    const histories = new Map<string, number[]>();
    const states = new Map<string, StockState>();
    for (const [e, id] of world.q1(StockId)) {
      const history = world.get(e, PriceHistory);
      if (history) histories.set(id.value, [...history.prices]);
      const state = world.get(e, StockState);
      if (state) states.set(id.value, state);
    }
    const rows = set.stocks.map((def) => {
      const price = ledger.stockPrice(def.id);
      const state = states.get(def.id);
      return {
        id: def.id,
        name: def.name,
        price,
        held: held.get(def.id) ?? 0,
        net: ledgers.find(def.id)?.net() ?? null,
        history: histories.get(def.id) ?? [],
        trend: state ? stockTrend(state.prevClose, price) : ('Flat' as const),
        suspended: (state?.suspendDays ?? 0) !== 0,
        quota: state?.turnQuota ?? 0,
      };
    });
    return {
      date: dateOf(clock.tick, handles.session.epoch).toString(),
      open: halt.kind === 'Open',
      why: haltWhy(halt),
      canTrade,
      rows,
    };
  }

  /** 右栏小地图：主环折线 + 非土地格 + 地块归属（业主没变就复用上一份）。 */
  private minimapView(ledger: Ledger): HudMap | null {
    const board = this.board;
    if (!board) return null;
    let sig = '';
    const owners = board.lands.map((l) => {
      const owner = ledger.view(l.id)?.owner ?? null;
      sig += owner === null ? '-.' : `${owner}.`;
      return owner;
    });
    if (this.miniMapCache?.sig === sig) return this.miniMapCache.map;
    const map: HudMap = {
      cols: board.gridCols,
      rows: board.gridRows,
      loop: board.tiles.map((t): [number, number] => [t.col + 0.5, t.row + 0.5]),
      marks: board.tiles
        .filter((t) => t.kind !== 'property' && t.kind !== 'road')
        .map((t) => ({ x: t.col + 0.5, y: t.row + 0.5, kind: t.kind })),
      lands: board.lands.map((l, i) => ({ col: l.col, row: l.row, size: l.size, owner: owners[i] ?? null })),
    };
    this.miniMapCache = { sig, map };
    return map;
  }

  private buildModal(): HudModal | null {
    const world = this.world;
    const board = this.board;
    if (!world || !board || this.human === undefined) return null;
    if (phase(world) !== 'WaitDecision') return null;
    const active = world.res(PendingDecision).active();
    if (!active || active[0] !== this.human) return null;
    const [asked, about] = active;
    const ledger = world.res(Ledger);
    const cash = ledger.balance(asked);

    if (about.kind === 'MagicSpell') {
      return {
        kind: 'Magic',
        condition: MAGIC_FILTER_LABEL[about.filter],
        spells: MAGIC_SPELLS.map((spell) => ({
          spell,
          label: MAGIC_SPELL_LABEL[spell],
          desc: MAGIC_SPELL_DESC[spell],
        })),
      };
    }

    if (about.kind === 'Auction') {
      const auction = world.res(Auction);
      const lot = auction.lot;
      if (!lot) return null;
      const by = lot.by();
      const needed = lot.nextAmount();
      const why = bidAllowed({
        atLot: true,
        yours: lot.bidder() === asked,
        deniedByGod: ledger.deniedGod(asked) !== undefined,
        cash,
        needed,
      });
      // 「已放弃」= 开局有资格、现在不在名单上的人（大衰神那位仍留在名单里，面板不该把他算成放弃）
      const out: string[] = [];
      for (const p of this.handles?.players ?? []) {
        if (world.has(p, Bankrupt) || ledger.detained(p)) continue;
        if (by !== undefined && p === by) continue;
        if (lot.pool.includes(p)) continue;
        out.push(this.nameOf(p));
      }
      return {
        kind: 'Auction',
        land: this.landName(lot.land),
        opening: lot.opening,
        step: lot.step,
        high: lot.high,
        leader: lot.leader === null ? null : this.nameOf(lot.leader),
        by:
          by !== undefined
            ? `${this.nameOf(by)} 开槌`
            : lot.gavel.kind === 'Liquidation'
              ? '破产变卖（所得归银行）'
              : '政府挂牌（所得归银行）',
        seller: lot.seller === undefined ? null : this.nameOf(lot.seller),
        fighting: lot.pool.map((p) => this.nameOf(p)),
        out,
        queued: auction.standby.length + auction.liquidation.length + (auction.requested ? 1 : 0),
        needed,
        cash,
        why: why === undefined ? null : BID_DENY_LABEL[why],
      };
    }

    if (about.kind === 'Buy') {
      const view = ledger.view(about.land);
      const land = board.land(about.land);
      if (!view || !land) return null;
      const price = ledger.quoted(
        { kind: 'BuyLand', land: about.land },
        asked,
        estateValue(board, view),
      );
      return { kind: 'Buy', land: land.name, price, cash };
    }
    if (about.kind === 'Upgrade') {
      const view = ledger.view(about.land);
      const land = board.land(about.land);
      if (!view || !land) return null;
      const cost = ledger.quoted({ kind: 'Upgrade', land: about.land }, asked, land.upgradeCost);
      return { kind: 'Upgrade', land: land.name, level: view.level, cost, cash };
    }
    if (about.kind === 'Build' || about.kind === 'BlessBuild') {
      const land = board.land(about.land);
      if (!land) return null;
      const bless = about.kind === 'BlessBuild';
      const rows = BUILDING_KINDS.map((kind) => {
        if (bless) {
          const deny = ledger.blessProbe(about.land, kind);
          return { kind, label: FACILITY_LABEL[kind], cost: 0, why: deny === undefined ? null : BUILD_DENY_LABEL[deny] };
        }
        const probe = ledger.buildProbe(asked, about.land, kind);
        const cost = ledger.quoted({ kind: 'Build', land: about.land }, asked, land.upgradeCost);
        return {
          kind,
          label: FACILITY_LABEL[kind],
          cost,
          why: 'deny' in probe ? BUILD_DENY_LABEL[probe.deny] : null,
        };
      });
      return { kind: 'Build', land: land.name, bless, cash, rows };
    }
    if (about.kind === 'RentNotice') {
      const land = board.land(about.land);
      if (!land) return null;
      const owner = ledger.view(about.land)?.owner ?? null;
      const ownerEntity = owner === null ? undefined : ledger.holder(owner);
      return {
        kind: 'Rent',
        land: land.name,
        payer: world.get(asked, PlayerName)?.name ?? '你',
        owner: nameOfEntity(ownerEntity, world),
        amount: about.paid,
      };
    }
    if (about.kind === 'BankTeller') {
      return { kind: 'Bank', bank: this.bankView(asked, true) };
    }
    if (about.kind === 'Shop') {
      return { kind: 'Shop', shop: this.shopView(asked) };
    }
    if (about.kind === 'RemoteBuild') {
      const pid = ledger.idOf(asked);
      const views = ledger.views();
      const chairman = chairmanOf(ledger, BUILD_STOCK) === asked;
      const rules = world.res(GameRules);
      const rows: { land: number; name: string; level: number; cost: number; why: string | null }[] = [];
      for (const l of board.lands) {
        const view = views.find((v) => v.id === l.id);
        if (!view || pid === undefined || view.owner !== pid) continue;
        if (l.landType === 'commercial') {
          // 空商业地不在这里建：立设施得先站上去（那是建设窗口）
          const facility = ledger.facilityOf(l.id);
          if (facility === undefined) continue;
          const cap = FACILITY_MAX_LEVEL[facility];
          const cost = chairman
            ? 0
            : ledger.quoted({ kind: 'Upgrade', land: l.id }, asked, l.upgradeCost);
          const deny = upgradeFacilityDeny(view, pid, cost, cash, cap, {
            upgradedThisStay: !chairman && ledger.paidUpgradedInStay(asked),
          });
          rows.push({
            land: l.id,
            name: `${l.name}·${FACILITY_LABEL[facility]}`,
            level: view.level,
            cost,
            why: deny === undefined ? null : UPGRADE_DENY_LABEL[deny],
          });
          continue;
        }
        const cost = chairman
          ? 0
          : ledger.quoted({ kind: 'Upgrade', land: l.id }, asked, l.upgradeCost);
        const deny = upgradeDeny(view, pid, cost, cash, rules, {
          upgradedThisStay: !chairman && ledger.paidUpgradedInStay(asked),
        });
        rows.push({
          land: l.id,
          name: l.name,
          level: view.level,
          cost,
          why: deny === undefined ? null : UPGRADE_DENY_LABEL[deny],
        });
      }
      return { kind: 'RemoteBuild', cash, chairman, rows };
    }
    if (about.kind === 'Lottery') {
      const rules = world.res(GameRules);
      const tickets = world.get(asked, LotteryTickets);
      const jackpot = world.res(Jackpot);
      const rows: LotteryCell[] = [];
      for (let n = 1; n <= rules.lotteryNumbers; n++) {
        const mine = tickets?.holds(n) ?? false;
        const deny = buyAllowed(
          true,
          n,
          rules.lotteryNumbers,
          mine,
          !mine && takenByOther(world, ledger, asked, n),
          cash,
          rules.ticketPrice,
        );
        rows.push({ number: n, mine, why: deny === undefined ? null : lotteryDenyLabel(deny) });
      }
      return {
        kind: 'Lottery',
        pot: jackpot.pot,
        lastDraw: jackpot.lastDraw,
        price: rules.ticketPrice,
        cash,
        rows,
      };
    }
    if (about.kind === 'Bail') {
      const points = ledger.points(asked);
      return {
        kind: 'Bail' as const,
        place: PLACE_LABEL[about.place],
        cost: Math.min(world.res(GameRules).bailPoints, world.res(GameRules).villainBailPoints),
        points,
        targets: heldAt(world, about.place).map((target) => ({
          player: target,
          name: this.nameOf(target),
          cost: world.has(target, Villain)
            ? world.res(GameRules).villainBailPoints
            : world.res(GameRules).bailPoints,
        })),
      };
    }
    if (about.kind === 'Passive') {
      const gate = world.res(PassiveGate);
      const asking = gate.asking();
      if (!asking) return null;
      const [, ask, row] = asking;
      const card = ask === 'Offset' ? offsetCardOf(row) : null;
      const aff = gate.affair();
      return {
        kind: 'Passive',
        title: askLabel(ask, card),
        row: PASSIVE_ROW_LABEL[row],
        card: card === null ? null : PASSIVE_CARD_LABEL[card],
        amount: aff && aff.kind === 'Bill' ? stagedAmount(world, aff.charge) : 0,
        targets:
          ask === 'Shift'
            ? shiftCandidates(world, asked).map((p) => ({ player: p, name: this.nameOf(p) }))
            : [],
      };
    }
    // 游乐场由整屏小游戏接管（`arcadeView`），不弹模态
    if (about.kind === 'Minigame') return null;
    if (about.kind === 'Card' && about.card) {
      return { kind: 'Card', text: `${about.card.title}：${about.card.desc}`, card: about.card.id };
    }
    return { kind: 'Card', text: '落格结算完成', card: null };
  }

  private winnerName(): string | null {
    if (this.winner === undefined || this.winner === null) return null;
    return this.world?.get(this.winner, PlayerName)?.name ?? null;
  }

  private trackMessages(): void {
    const add = <T>(type: { name: string }, fn: (msg: T) => void): void => {
      this.tracked.push({ type: type as { name: string }, cursor: 0, fn: fn as (msg: unknown) => void });
    };
    add(Msg.TurnStarted, (m: { player: Entity }) => {
      this.pushLog(`轮到 ${this.nameOf(m.player)}`);
      if (!this.voicedEnter.has(m.player)) {
        this.voicedEnter.add(m.player);
        this.voiceOfPlayer(m.player, 'enter');
      }
    });
    add(Msg.DiceRolled, (m: { player: Entity; dice: number; faces: number[]; steps: number }) => {
      this.lastDice = { faces: m.faces.slice(0, m.dice), steps: m.steps };
      this.pushLog(`${this.nameOf(m.player)} 掷出 ${m.faces.slice(0, m.dice).join(' + ')} = ${m.steps}`);
      this.audio.playSfx('dice_roll');
    });
    add(Msg.CashChanged, (m: { player: Entity; delta: number; balance: number; cause?: CashCause }) => {
      if (m.delta !== 0) {
        this.pendingFloats.push({
          player: m.player,
          text: `${m.delta > 0 ? '+' : '-'}${money(Math.abs(m.delta))}`,
          kind: m.delta > 0 ? 'gain' : 'loss',
        });
      }
      if (m.delta > 0) this.audio.playSfx('coin_gain');
      else if (m.delta < 0) this.audio.playSfx('coin_loss');
      // 买地／加盖／建设是把现金换成资产，不是亏损，不触发大额损失台词
      if (m.delta < 0 && m.cause !== undefined) return;
      const price = this.world?.tryRes(GameSession)?.priceIndex ?? 1;
      if (Math.abs(m.delta) < 2000 * price) return;
      const now = Date.now();
      if (now - (this.lastCashVoice.get(m.player) ?? 0) < 6000) return;
      this.lastCashVoice.set(m.player, now);
      this.voiceOfPlayer(m.player, m.delta > 0 ? 'cash_big_gain' : 'cash_big_loss');
    });
    add(Msg.TileStepped, (m: { player: Entity; tile: number }) => this.visualTiles.set(m.player, m.tile));
    add(Msg.PlayerArrived, (m: { player: Entity; to: number }) => this.visualTiles.set(m.player, m.to));
    add(Msg.LandBought, (m: { player: Entity; land: number; price: number }) => {
      this.pushLog(`${this.nameOf(m.player)} 买下「${this.landName(m.land)}」${money(m.price)}`);
      this.audio.playSfx('land_place');
    });
    add(Msg.LandUpgraded, (m: { player: Entity; land: number; newLevel: number }) => {
      this.pushLog(`${this.nameOf(m.player)} 加盖「${this.landName(m.land)}」→ ${levelLabel(m.newLevel)}`);
      this.audio.playSfx('land_place');
    });
    add(Msg.UpgradeBlocked, (m: { player: Entity; land: number; reason: UpgradeDeny }) => {
      if (m.player !== this.human) return;
      this.pushLog(`暂不能加盖「${this.landName(m.land)}」：${UPGRADE_DENY_LABEL[m.reason]}`);
    });
    add(Msg.RentDue, (m: { payer: Entity; owner: Entity; land: number; amount: number }) =>
      this.pushLog(`${this.nameOf(m.payer)} 付给 ${this.nameOf(m.owner)} 租金 ${money(m.amount)}`),
    );
    add(Msg.LandTaken, (m: { player: Entity; land: number; from: Entity | null }) =>
      this.pushLog(
        m.from === null
          ? `${this.nameOf(m.player)} 拿下无主的「${this.landName(m.land)}」`
          : `${this.nameOf(m.player)} 从 ${this.nameOf(m.from)} 手里拿走「${this.landName(m.land)}」`,
      ),
    );
    add(Msg.LandBlessed, (m: { player: Entity; land: number; newLevel: number; kind?: BuildingKind | null }) =>
      this.pushLog(
        m.kind
          ? `天使赐福：${this.nameOf(m.player)} 在「${this.landName(m.land)}」立起「${FACILITY_LABEL[m.kind]}」`
          : `天使让「${this.landName(m.land)}」长了一层 → ${levelLabel(m.newLevel)}`,
      ),
    );
    add(Msg.FacilityBuilt, (m: { player: Entity; land: number; kind: BuildingKind; cost: number }) => {
      this.pushLog(`${this.nameOf(m.player)} 在「${this.landName(m.land)}」建起「${FACILITY_LABEL[m.kind]}」${money(m.cost)}`);
      this.audio.playSfx('land_place');
    });
    add(Msg.LandBlighted, (m: { player: Entity; land: number; oldLevel: number; newLevel: number }) =>
      this.pushLog(
        `恶魔让「${this.landName(m.land)}」塌了一层 ${levelLabel(m.oldLevel)} → ${levelLabel(m.newLevel)}`,
      ),
    );
    add(
      Msg.ServiceCharged,
      (m: { player: Entity; payee: Entity | null; label: string; amount: number; stayDays: number }) => {
        if (m.payee === null && m.amount === 0 && m.stayDays === 0) {
          this.pushLog(`${this.nameOf(m.player)} 是「${m.label}」的董事长，免单`);
        } else if (m.stayDays > 0) {
          this.pushLog(`${this.nameOf(m.player)} 在「${m.label}」付了 ${money(m.amount)}（住 ${m.stayDays} 天）`);
        } else {
          this.pushLog(`${this.nameOf(m.player)} 在「${m.label}」付了 ${money(m.amount)}`);
        }
      },
    );
    add(Msg.InsuranceBought, (m: { player: Entity; stock: string; days: number; premium: number }) =>
      this.pushLog(
        `${this.nameOf(m.player)} 向「${this.stockName(m.stock)}」投保 ${m.days} 天，保费 ${money(m.premium)}`,
      ),
    );
    add(Msg.IndemnityPaid, (m: { player: Entity; stock: string; days: number; amount: number }) =>
      this.pushLog(
        `${this.nameOf(m.player)} 获「${this.stockName(m.stock)}」保险赔付 ${money(m.amount)}（${m.days} 天）`,
      ),
    );
    add(
      Msg.CompanyPayout,
      (m: { stock: string; player: Entity; shares: number; perShare: number; profit: number }) => {
        const amount = m.perShare * m.shares;
        this.pushLog(
          m.profit >= 0
            ? `「${this.stockName(m.stock)}」分红：${this.nameOf(m.player)} 持 ${m.shares} 股得 ${money(amount)}`
            : `「${this.stockName(m.stock)}」亏损 ${money(-m.profit)}：${this.nameOf(m.player)} 持 ${m.shares} 股摊 ${money(-amount)}`,
        );
      },
    );
    add(Msg.RemoteBuildOffered, (m: { player: Entity; label: string }) =>
      this.pushLog(`${this.nameOf(m.player)} 走进「${m.label}」的升级柜台`),
    );
    add(Msg.PlayerBankrupt, (m: { player: Entity }) => {
      this.pushLog(`${this.nameOf(m.player)} 破产出局`);
      this.audio.playSfx('bankrupt');
      this.voiceOfPlayer(m.player, 'bankrupt');
    });
    add(Msg.GameOver, (m: { winner: Entity | null }) => {
      this.winner = m.winner;
      this.pushLog(`对局结束：${m.winner === null ? '无人' : this.nameOf(m.winner)} 获胜`);
      if (m.winner !== null) this.voiceOfPlayer(m.winner, 'win');
    });
    add(Msg.StaySkipped, (m: { player: Entity; turnsLeft: number }) =>
      this.pushLog(`${this.nameOf(m.player)} 停留（剩 ${m.turnsLeft} 回合）`),
    );
    add(Msg.GodAppeared, (m: { god: keyof typeof GOD_LABEL; tile: number }) =>
      this.pushLog(
        `${GOD_LABEL[m.god]}出现在 ${this.board?.tile(m.tile)?.name ?? `格 ${m.tile}`}`,
      ),
    );
    add(Msg.GodPossessed, (m: { player: Entity; god: keyof typeof GOD_LABEL; days: number }) =>
      this.pushLog(`${this.nameOf(m.player)} 被${GOD_LABEL[m.god]}附身（${m.days} 天）`),
    );
    add(Msg.GodLeft, (m: { player: Entity; god: keyof typeof GOD_LABEL; reason: keyof typeof GOD_EXIT_LABEL }) =>
      this.pushLog(`${GOD_LABEL[m.god]}离开 ${this.nameOf(m.player)}（${GOD_EXIT_LABEL[m.reason]}）`),
    );
    add(Msg.GodDeed, (m: { player: Entity; god: keyof typeof GOD_LABEL; cash: number; cards: { title: string }[] }) => {
      const parts: string[] = [];
      if (m.cash > 0) parts.push(`得 ${money(m.cash)}`);
      else if (m.cash < 0) parts.push(`被拿走 ${money(-m.cash)}`);
      if (m.cards.length > 0) parts.push(`收到「${m.cards.map((c) => c.title).join('」「')}」`);
      this.pushLog(`${GOD_LABEL[m.god]}显灵：${this.nameOf(m.player)} ${parts.join('，')}`);
    });
    add(Msg.DetentionSkipped, (m: { player: Entity; place: string }) =>
      this.pushLog(`${this.nameOf(m.player)} 被拘留（${m.place}）`),
    );
    add(Msg.BankVisited, (m: { player: Entity }) =>
      this.pushLog(`${this.nameOf(m.player)} 走进银行柜台`),
    );
    add(Msg.BankOpDone, (m: { player: Entity; op: BankOp; amount: number }) =>
      this.pushLog(`${this.nameOf(m.player)} ${BANK_OP_LABEL[m.op]} ${money(m.amount)}`),
    );
    add(Msg.FinancingDrawn, (m: { chairman: Entity; amount: number }) =>
      this.pushLog(`${this.nameOf(m.chairman)} 挪用银行保险 ${money(m.amount)}（记融资债，不计息）`),
    );
    add(Msg.FinancingRecalled, (m: { player: Entity; amount: number }) =>
      this.pushLog(`${this.nameOf(m.player)} 卸任「银行保险」董事长，融资债清算 ${money(m.amount)}`),
    );
    add(Msg.GiftsGiven, (m: { year: number; gifts: { player: Entity; card: { title: string } }[] }) =>
      this.pushLog(
        m.gifts.length === 0
          ? `${m.year} 年圣诞礼物：没有人收到`
          : `${m.year} 年圣诞礼物：${m.gifts
              .map((g) => `${this.nameOf(g.player)} ←「${g.card.title}」`)
              .join('、')}`,
      ),
    );
    add(Msg.RedEnvelope, (m: { player: Entity; amount: number }) =>
      this.pushLog(`春节红包：${this.nameOf(m.player)} 抽到 ${money(m.amount)}`),
    );
    add(Msg.ShopOpDone, (m: { player: Entity; side: TradeSide; card: { title: string }; points: number }) =>
      this.pushLog(
        `${this.nameOf(m.player)} ${m.side === 'Buy' ? '买下' : '卖出'}「${m.card.title}」${m.points} 点券`,
      ),
    );
    add(Msg.ShopToolOpDone, (m: { player: Entity; side: TradeSide; item: ItemKind; points: number }) =>
      this.pushLog(
        `${this.nameOf(m.player)} ${m.side === 'Buy' ? '买下' : '卖出'}「${ITEM_LABEL[m.item]}」${m.points} 点券`,
      ),
    );
    add(Msg.ChairmanTook, (m: { player: Entity; stock: string; item: string }) =>
      this.pushLog(
        `${this.nameOf(m.player)} 是「${this.stockName(m.stock)}」的董事长，在百货白拿「${m.item}」`,
      ),
    );
    add(Msg.MortgageDone, (m: { player: Entity; op: MortgageOp; land: number; amount: number }) =>
      this.pushLog(
        m.op === 'Take'
          ? `${this.nameOf(m.player)} 抵押「${this.landName(m.land)}」换到 ${money(m.amount)}`
          : `${this.nameOf(m.player)} 赎回「${this.landName(m.land)}」付 ${money(m.amount)}`,
      ),
    );
    add(Msg.LotteryBought, (m: { player: Entity; number: number; price: number }) =>
      this.pushLog(`${this.nameOf(m.player)} 买下 ${m.number} 号彩票 ${money(m.price)}`),
    );
    add(Msg.LotteryDrawn, (m: { number: number; winner: Entity | null; pot: number }) =>
      this.pushLog(
        m.winner === null
          ? `乐透开出 ${m.number} 号：没人猜中，${money(m.pot)} 留到下月`
          : `乐透开出 ${m.number} 号：${this.nameOf(m.winner)} 独得 ${money(m.pot)}`,
      ),
    );
    add(
      Msg.MinigameScore,
      (m: { player: Entity; game: keyof typeof MINIGAME_LABEL; score: number; points: number; awarded: boolean }) =>
        this.pushLog(
          `${this.nameOf(m.player)} ${MINIGAME_LABEL[m.game]} 得 ${m.score} 分${m.awarded ? ` → ${m.points} 点券` : '（练习局，不计点券）'}`,
        ),
    );
    add(Msg.StockTraded, (m: { player: Entity; stock: string; shares: number; price: number; side: TradeSide }) =>
      this.pushLog(
        `${this.nameOf(m.player)} ${m.side === 'Buy' ? '买入' : '卖出'} ${this.stockName(m.stock)} ${m.shares} 股 @ ${m.price.toFixed(2)}`,
      ),
    );
    add(Msg.StockVisited, (m: { player: Entity }) =>
      this.pushLog(`${this.nameOf(m.player)} 路过证券交易所`),
    );
    add(Msg.PointsChanged, (m: { player: Entity; delta: number; balance: number }) => {
      if (m.delta !== 0) {
        this.pendingFloats.push({
          player: m.player,
          text: `${m.delta > 0 ? '+' : ''}${m.delta} 点券`,
          kind: 'points',
        });
      }
      this.pushLog(
        `${this.nameOf(m.player)} 点券 ${m.delta >= 0 ? '+' : ''}${m.delta}（共 ${m.balance}）`,
      );
    });
    add(Msg.CardDrawn, (m: { player: Entity; card: { id: string; title: string; desc: string } }) => {
      this.pushLog(`${this.nameOf(m.player)} 抽到「${m.card.title}」— ${m.card.desc}`);
      this.audio.playSfx('fate');
    });
    add(Msg.CardGained, (m: { player: Entity; card: { title: string }; pushedOut: { title: string } | null }) =>
      this.pushLog(
        `${this.nameOf(m.player)} 拿到「${m.card.title}」${m.pushedOut ? `（挤掉「${m.pushedOut.title}」）` : ''}`,
      ),
    );
    add(Msg.CardLost, (m: { player: Entity; card: { title: string }; by: keyof typeof GOD_LABEL }) =>
      this.pushLog(`${GOD_LABEL[m.by]}弄走了 ${this.nameOf(m.player)} 的「${m.card.title}」`),
    );
    add(Msg.CardPlayed, (m: { player: Entity; victim: Entity; card: { id: string; title: string } }) => {
      this.pushLog(
        m.player === m.victim
          ? `${this.nameOf(m.player)} 使用了「${m.card.title}」`
          : `${this.nameOf(m.player)} 对 ${this.nameOf(m.victim)} 使用了「${m.card.title}」`,
      );
      this.audio.playSfx('card_play');
      const event = CARD_VOICE[m.card.id];
      if (event) this.voiceOfPlayer(m.player, event);
      if (m.card.id === 'item_frame' && m.victim !== m.player) {
        this.voiceOfPlayer(m.victim, 'framed');
      }
    });
    add(Msg.ItemPlaced, (m: { player: Entity; item: ItemKind; tile: number }) => {
      this.audio.playSfx('item_place');
      if (m.item === 'Mine') this.voiceOfPlayer(m.player, 'mine');
    });
    add(
      Msg.AuctionStarted,
      (m: { land: number; by: Entity | null; opening: number; bidders: number }) =>
        this.pushLog(
          `${m.by === null ? '破产变卖' : `${this.nameOf(m.by)} 开槌`}「${this.landName(m.land)}」：起拍 ${money(m.opening)} · ${m.bidders} 人竞价`,
        ),
    );
    add(Msg.BidPlaced, (m: { player: Entity; land: number; amount: number }) =>
      this.pushLog(`${this.nameOf(m.player)} 出价 ${money(m.amount)}「${this.landName(m.land)}」`),
    );
    add(Msg.BidWithdrawn, (m: { player: Entity; land: number }) =>
      this.pushLog(`${this.nameOf(m.player)} 放弃「${this.landName(m.land)}」`),
    );
    add(
      Msg.AuctionWon,
      (m: { player: Entity; land: number; price: number; by: Entity | null }) =>
        this.pushLog(
          `${this.nameOf(m.player)} 以 ${money(m.price)} 拍得「${this.landName(m.land)}」${m.by === null ? '（款项归银行）' : `（款项归 ${this.nameOf(m.by)}）`}`,
        ),
    );
    add(Msg.AuctionFailed, (m: { land: number; price: number }) =>
      this.pushLog(`「${this.landName(m.land)}」流标（起拍 ${money(m.price)}）`),
    );
    add(
      Msg.MagicOffered,
      (m: { player: Entity }) => {
        // 条件在草稿里；这一刻窗口刚挂上，清单与窗口同生同灭
        const filter = this.world?.res(MagicRitual).draft?.[0];
        this.pushLog(
          `${this.nameOf(m.player)} 走进魔法屋${filter ? `：女巫摇出的条件「${MAGIC_FILTER_LABEL[filter]}」` : ''}`,
        );
      },
    );
    add(
      Msg.MagicCast,
      (m: { player: Entity; spell: MagicSpell; targets: Entity[] }) =>
        this.pushLog(
          m.targets.length === 0
            ? `女巫的「${MAGIC_SPELL_LABEL[m.spell]}」落了空`
            : `女巫的「${MAGIC_SPELL_LABEL[m.spell]}」落到 ${m.targets.map((e) => this.nameOf(e)).join('、')}`,
        ),
    );
    add(
      Msg.MagicBlocked,
      (m: { player: Entity; spell: MagicSpell; victim: Entity }) =>
        this.pushLog(
          `${this.nameOf(m.victim)} 用卡挡住了女巫的「${MAGIC_SPELL_LABEL[m.spell]}」`,
        ),
    );
    add(
      Msg.PassiveUsed,
      (m: { player: Entity; card: { title: string }; event: keyof typeof PASSIVE_ROW_LABEL; saved: number }) =>
        this.pushLog(
          `${this.nameOf(m.player)} 用「${m.card.title}」挡下了「${PASSIVE_ROW_LABEL[m.event]}」${m.saved > 0 ? `（省 ${money(m.saved)}）` : ''}`,
        ),
    );
    add(
      Msg.BlameShifted,
      (m: { from: Entity; to: Entity; event: keyof typeof PASSIVE_ROW_LABEL }) =>
        this.pushLog(
          `${this.nameOf(m.from)} 把「${PASSIVE_ROW_LABEL[m.event]}」嫁祸给 ${this.nameOf(m.to)}`,
        ),
    );
    add(Msg.PlayerDetained, (m: { player: Entity; place: DetentionPlace; junction: number }) => {
      // 逻辑位置落回接入点（放出来从环线接着走），眼睛在 restOf 里改站到支线尽端
      this.visualTiles.set(m.player, m.junction);
      this.pushLog(`${this.nameOf(m.player)} 被送进${PLACE_LABEL[m.place]}`);
      this.audio.playSfx('jail');
      this.voiceOfPlayer(m.player, 'detained');
    });
    add(Msg.DetentionLifted, (m: { player: Entity; place: DetentionPlace; junction: number }) => {
      // 期满出来：从支线尽端滑回接入点，之后照常在环线上走
      this.visualTiles.set(m.player, m.junction);
    });
    add(
      Msg.PlayerBailed,
      (m: { player: Entity; by: Entity; place: DetentionPlace; points: number; junction: number }) => {
        // 保释与期满同一个出口：视觉上从支线尽端回接入点
        this.visualTiles.set(m.player, m.junction);
        this.pushLog(
          `${this.nameOf(m.by)} 花 ${m.points} 点券从${PLACE_LABEL[m.place]}保释了 ${this.nameOf(m.player)}`,
        );
      },
    );
    add(Msg.NewsFired, (m: NewsFired) => this.pushLog(this.newsHeadline(m)));

    add(Msg.VillainHired, (m: VillainHired) =>
      this.pushLog(
        `${this.nameOf(m.employer)} 保释了「${VILLAIN_LABEL[m.kind]}」，他从此跟着走`,
      ),
    );
    add(Msg.DepositsRobbed, (m: DepositsRobbed) =>
      this.pushLog(`「强盗」扫走全场存款 ${money(m.total)}（${m.victims.length} 人）`),
    );
    add(Msg.PointsStolen, (m: PointsStolen) =>
      this.pushLog(
        `「小偷」偷走 ${m.victims.length} 人的 ${m.total} 点券，全数交给 ${this.nameOf(m.employer)}`,
      ),
    );
    add(Msg.CardSnatched, (m: CardSnatched) =>
      this.pushLog(
        `「强盗」擦过 ${this.nameOf(m.victim)}，抢走「${m.card.title}」交给 ${this.nameOf(m.employer)}`,
      ),
    );
    add(Msg.TollExtorted, (m: TollExtorted) =>
      this.pushLog(
        `「流氓」向 ${this.nameOf(m.owner)} 勒索「${this.landName(m.land)}」地价 ${money(m.amount)}`,
      ),
    );
    add(Msg.ItemThieved, (m: ItemThieved) =>
      this.pushLog(`「小偷」在 ${m.tile} 格搬走了「${ITEM_LABEL[m.item]}」`),
    );
    add(Msg.RentRerouted, (m: RentRerouted) =>
      this.pushLog(
        `「间谍」把这笔租改付给 ${this.nameOf(m.employer)}（「${this.landName(m.land)}」${money(m.amount)}）`,
      ),
    );
  }

  /** 一条新闻的招牌话：0 人 / 1 人 / 全场 / 地块 / 机构五种形状。 */
  private newsHeadline(m: NewsFired): string {
    const title = m.news.title;
    const aud = m.news.audience;
    switch (aud.kind) {
      case 'People': {
        const names = aud.players.map((p) => this.nameOf(p));
        if (names.length === 0) return `号外「${title}」：场上没有可点名的人`;
        if (names.length === 1) return `号外「${title}」：点到 1 个人（${names[0]}）`;
        return `号外「${title}」：全场 ${names.length} 人各挨了一下 —— ${names.join('、')}`;
      }
      case 'Ground': {
        const at = aud.center === null ? null : this.landName(aud.center);
        if (at === null) return `号外「${title}」：这一带没有地可打`;
        if (aud.lands.length === 0) return `号外「${title}」：${at} 一带没有地`;
        const lands = aud.lands.map((l) => this.landName(l)).join('、');
        return `号外「${title}」：${at} 一带 ${aud.lands.length} 块 —— ${lands} 夷为平地 ${aud.hit} 块（土地收回 ${aud.seized} 块）`;
      }
      case 'Institution': {
        const label = aud.what === 'Bank' ? '银行' : '股市';
        const verb = aud.what === 'Bank' ? '停止放款' : '停牌';
        return `号外「${title}」：${label} ${verb} ${aud.days} 天`;
      }
      default: {
        const never: never = aud;
        throw new Error(`unknown news audience ${JSON.stringify(never)}`);
      }
    }
  }

  private collectMessages(): void {
    const world = this.world;
    if (!world) return;
    for (const t of this.tracked) {
      const [msgs, next] = world.messages.read(t.type as never, t.cursor);
      t.cursor = next;
      for (const msg of msgs) t.fn(msg);
    }
  }

  private pushLog(line: string): void {
    this.log.push(line);
    if (this.log.length > 40) this.log = this.log.slice(-20);
  }

  private nameOf(e: Entity | undefined): string {
    if (e === undefined || !this.world) return '未知';
    return this.world.get(e, PlayerName)?.name ?? `#${e}`;
  }

  private landName(id: number): string {
    return this.board?.land(id)?.name ?? `地块 ${id}`;
  }

  private stockName(id: string): string {
    const world = this.world;
    if (!world) return id;
    return world.res(StockSet).find(id)?.name ?? id;
  }
}

function aiProfileOf(raw: RawCharacter['ai']): AiProfile {
  if (!raw) return AI_PROFILES.PLAIN;
  const unit = (n: number | undefined, fallback: number): number =>
    typeof n === 'number' && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
  const base = AI_PROFILES.PLAIN;
  const who = raw.who === 'Shark' || raw.who === 'Goody' ? raw.who : 'Plain';
  return {
    buy: unit(raw.buy, base.buy),
    debt: unit(raw.debt, base.debt),
    stock: unit(raw.stock, base.stock),
    build: unit(raw.build, base.build),
    harm: unit(raw.harm, base.harm),
    fumble: unit(raw.fumble, base.fumble),
    who,
  };
}

function pickPlayers(
  characters: readonly CharacterOption[],
  count: number,
  preferred: readonly string[] = [],
): { players: GameSetup['players']; ids: string[] } {
  const byId = new Map(characters.map((c) => [c.id, c]));
  const chosen: CharacterOption[] = [];
  for (const id of preferred) {
    const c = byId.get(id);
    if (c && !chosen.includes(c)) chosen.push(c);
  }
  for (const c of characters) {
    if (chosen.length >= count) break;
    if (!chosen.includes(c)) chosen.push(c);
  }

  const out: GameSetup['players'] = [];
  for (let i = 0; i < count; i++) {
    const c = chosen[i % Math.max(1, chosen.length)] ?? { name: `玩家 ${i + 1}`, color: '#ffffff', gender: 'Male' as const, ai: AI_PROFILES.PLAIN };
    out.push({
      name: c.name,
      color: parseCss(c.color),
      gender: c.gender ?? 'Male',
      controller: i === 0 ? Controller.human() : Controller.ai(c.ai),
    });
  }
  return { players: out, ids: chosen.map((c) => c.id) };
}

function parseCss(color: string): [number, number, number] {
  const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(color);
  if (!m) return [1, 1, 1];
  return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
}

function randomSeed(): bigint {
  const hi = BigInt(Math.floor(Math.random() * 2 ** 26));
  const lo = BigInt(Math.floor(Math.random() * 2 ** 26));
  return (hi << 26n) ^ lo;
}

async function fetchJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
  return (await res.json()) as T;
}

function nameOfEntity(e: Entity | undefined, world: World | undefined): string {
  if (e === undefined || !world) return '无主';
  return world.get(e, PlayerName)?.name ?? `#${e}`;
}

function playerCssColor(world: World, e: Entity | undefined): string | null {
  if (e === undefined) return null;
  const color = world.get(e, PlayerColor);
  return color ? cssColor(color.rgb) : null;
}

