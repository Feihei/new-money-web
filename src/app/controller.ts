/** 对局控制器：把 core 的 ECS 世界、three.js 场景与 DOM HUD 接在同一帧里。 */
import { App } from '../core/ecs/app';
import type { Entity, World } from '../core/ecs/world';
import { AtmAccess } from '../core/game/bank';
import { parseBoard, type BoardDef } from '../core/game/board';
import { dateOf, HolidaySet } from '../core/game/calendar';
import { CardSet, ItemCards, type CardDef } from '../core/game/cards';
import { CompanyLedgers, BUILD_STOCK, chairmanOf } from '../core/game/company';
import { calcMaxLoan, estateValue, mortgageCashout, upgradeDeny, type UpgradeDeny } from '../core/game/economy';
import { effectsSupported, gainCard, Hand, playDeny, playOpener, PLAY_DENY_LABEL } from '../core/game/hand';
import { GOD_LABEL, GOD_EXIT_LABEL, Possession, acquireDeniedWord, banishable, heldGod, nearestGod } from '../core/game/gods';
import { Inventory, ITEM_LABEL, type ItemKind } from '../core/game/items';
import { heldAt, PendingDecision } from '../core/game/landing';
import {
  buyAllowed,
  Jackpot,
  lotteryDenyLabel,
  takenByOther,
} from '../core/game/lottery';
import { haltWhy, marketHaltNow } from '../core/game/market';
import { ArcadeDeal, MINIGAME_LABEL } from '../core/game/minigame';
import { Msg, type BankOp, type CardAim, type Decision, type MortgageOp, type PassiveMove, type TradeSide } from '../core/game/msgs';
import { counterPlots, mortgageDenyLabel, mortgageOpAllowed, readMortgageFacts } from '../core/game/mortgage';
import { occupancyOnTile, OCCUPANCY_LABEL, Occupancy, PLACE_DENY_LABEL, placeDenied, somebodyOnTile } from '../core/game/occupancy';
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
import { phase, setPhase, type TurnPhaseName } from '../core/game/phase';
import {
  Bankrupt,
  Heading,
  LotteryTickets,
  PlayerColor,
  PlayerName,
  PlayerTag,
  Points,
  TokenPosition,
  Wallet,
  type DetentionPlace,
  type GameSetup,
} from '../core/game/player';
import { GameRules } from '../core/game/rules';
import { Ledger } from '../core/game/settle';
import { LAND_STATUS_LABEL, landStatusCell } from '../core/game/status';
import { MarketClock, StockSet } from '../core/game/stock';
import { beginGame, installCore, type GameHandles } from '../core/game/world';
import { BoardScene } from '../render/board-scene';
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
  type HudState,
  type ItemButton,
  type ItemRow,
  type ItemView,
  type LotteryCell,
  type MarketView,
} from '../ui/screens';

interface RawCharacter {
  id: string;
  name: string;
  color: number[];
  quote?: string;
}

interface Tracked {
  type: { name: string };
  cursor: number;
  fn: (msg: unknown) => void;
}

const BOARD_OPTIONS: BoardOption[] = [
  { id: 'prototype', label: '演示盘', note: '8×8 · 6 块地 · 垂直切片' },
  { id: 'taiwan', label: '台湾', note: '100 格 · 16 条街' },
  { id: 'china', label: '中国大陆', note: '140 格 · 20 条街' },
];

/** 道具浮层里那一句说明（与规则层同一份口径，只是换了人话）。 */
const ITEM_DESC: Record<ItemKind, string> = {
  Roadblock: '谁走到就停，不消耗——包括你自己。掷骰前放，放在前方 6 格内。',
  Mine: '踩到的人住院 3 天、载具报废；自己踩也炸。',
  TimeBomb: '拾取后累计走满 38 步爆炸：当格建筑降 1 级，当格所有人住院 5 天。',
  RemoteDice: '掷骰前用一颗，指定本回合走 1..6 格（乌龟仍会夹到 1 格）。',
};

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
  Over: '对局结束',
};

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
  NoGroup: '这块地没有街',
  Monopoly: '要整条街都是你的',
  NotFloor: '先升同街最低的那块',
  ShortOfCash: '现金不够',
};

/** 卡面目标种类的人话；被动卡没有「用」这半步，所以它那一格另写。 */
const AIM_TEXT: Record<CardDef['target'], string> = {
  self: '对自己',
  player: '对一名对手',
  anybody: '对一个人',
  land: '对一块地',
  unowned_land: '对一块无主地',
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

export class GameController {
  private app: App | undefined;
  private world: World | undefined;
  private board: BoardDef | undefined;
  private handles: GameHandles | undefined;
  private human: Entity | undefined;
  private hud: ReturnType<typeof createHud> | undefined;
  private readonly tooltip: HTMLElement;
  private visualTiles = new Map<Entity, number>();
  private log: string[] = [];
  private lastDice: { faces: number[]; steps: number } | null = null;
  private winner: Entity | null | undefined;
  private lastBoardId = 'prototype';
  private lastCount = 2;
  private characters: CharacterOption[] = [];
  private charactersLoaded = false;
  private stockSet: StockSet | undefined;
  private holidaySet: HolidaySet | undefined;
  private fateCards: CardSet | undefined;
  private itemCards: CardSet | undefined;

  private aiKey = '';
  private aiTimer = 0;
  private aiFired = false;

  private readonly tracked: Tracked[] = [];

  constructor(
    private readonly scene: BoardScene,
    private readonly root: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
  ) {
    this.tooltip = el('div', 'tooltip hidden');
    document.body.appendChild(this.tooltip);
    canvas.addEventListener('pointermove', (ev) => this.onPointerMove(ev));
    canvas.addEventListener('pointerleave', () => this.tooltip.classList.add('hidden'));
    canvas.addEventListener('click', () => this.onCanvasClick());
    this.trackMessages();
    if (import.meta.env.DEV) {
      // 冒烟用的开发入口（对应 Rust 侧的 NM_* 旋钮）：把当前玩家挪到某一格并按落格结算。
      Object.assign(window, {
        __nm: {
          controller: this,
          forceLand: (tile: number) => this.devForceLand(tile),
          giveCard: (id: string) => this.devGiveCard(id),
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

  private devGiveCard(id: string): void {
    const world = this.world;
    const human = this.human;
    if (!world || human === undefined) return;
    gainCard(world, human, id);
  }

  showMenu(): void {
    this.stopGame();
    this.mount(createMenu(() => void this.showSetup()));
  }

  private async showSetup(): Promise<void> {
    this.stopGame();
    const loading = el('div', 'screen menu');
    const card = el('div', 'menu-card');
    card.appendChild(el('div', 'menu-title', '载入数据…'));
    loading.appendChild(card);
    this.mount(loading);

    let error = '';
    if (!this.charactersLoaded) {
      try {
        const raw = await fetchJson<RawCharacter[]>('/assets/data/characters.json');
        this.characters = raw.map((c) => ({
          name: c.name,
          color: cssColor(c.color.map((v) => v / 255)),
          quote: c.quote ?? '',
        }));
        this.charactersLoaded = true;
      } catch (err) {
        error = `角色表载入失败：${String(err)}`;
        this.characters = [];
      }
    }

    const setup = createSetup(
      BOARD_OPTIONS,
      this.characters,
      (result) => void this.startGame(result.boardId, result.playerCount, setup),
      () => this.showMenu(),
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
  }

  private async startGame(boardId: string, playerCount: number, setupUi?: ReturnType<typeof createSetup>): Promise<void> {
    const ui = setupUi ?? this.activeSetup;
    ui?.setBusy(true);
    try {
      const raw = await fetchJson<unknown>(`/assets/data/boards/${boardId}.json`);
      const board = parseBoard(JSON.stringify(raw));
      const errors = board.validate();
      if (errors.length > 0) throw new Error(errors.slice(0, 3).join('；'));
      if (this.characters.length === 0) throw new Error('没有可用角色');
      await this.loadMarketData();

      this.stopGame();
      const app = new App();
      installCore(app);
      const players = pickPlayers(this.characters, playerCount);
      const setup: GameSetup = { players };
      const handles = beginGame(app.world, {
        board,
        seed: randomSeed(),
        setup,
        rules: new GameRules(),
        stocks: this.stockSet,
        holidays: this.holidaySet,
        fateCards: this.fateCards,
        itemCards: this.itemCards,
      });

      this.app = app;
      this.world = app.world;
      this.board = board;
      this.handles = handles;
      this.human = handles.players[0];
      this.lastBoardId = boardId;
      this.lastCount = playerCount;
      this.visualTiles = new Map(handles.players.map((p) => [p, app.world.get(p, TokenPosition)?.tile ?? 0]));
      const label = BOARD_OPTIONS.find((b) => b.id === boardId)?.label ?? board.name;
      this.log = [`进入「${label}」· ${playerCount} 人对局`];
      this.lastDice = null;
      this.winner = undefined;

      this.scene.build(board);
      const hud = createHud({
        onRoll: () => this.requestRoll(),
        onAnswer: (action) => this.answer(action),
        onBankOp: (op, amount) => this.bankOp(op, amount),
        onMortgage: (land, op) => this.mortgage(land, op),
        onBail: (target) => this.bail(target),
        onBuyTicket: (number) => this.buyTicket(number),
        onRemoteUpgrade: (land) => this.remoteUpgrade(land),
        onMinigameResult: (score) => this.finishMinigame(score),
        onPlayCard: (card, aim) => this.playCard(card, aim),
        onPlaceItem: (kind, tile) => this.placeItem(kind, tile),
        onRemoteDice: (steps) => this.remoteDice(steps),
        onPassive: (move) => this.passiveAnswer(move),
        onTrade: (stock, side, shares) => this.trade(stock, side, shares),
        onRestart: () => void this.startGame(this.lastBoardId, this.lastCount),
        onMenu: () => this.showMenu(),
      });
      this.hud = hud;
      this.mount(hud.root);
      this.activeSetup = undefined;
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      ui?.setError(`开局失败：${text}`);
      console.error(err);
    } finally {
      ui?.setBusy(false);
    }
  }

  private stopGame(): void {
    this.app = undefined;
    this.world = undefined;
    this.board = undefined;
    this.handles = undefined;
    this.hud = undefined;
    this.human = undefined;
    this.visualTiles.clear();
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
      this.tickAi(dt);
      app.update(dt);
      this.collectMessages();
      this.scene.sync(this.landStates(), this.playerStates(), Math.min(dt, 0.05));
      this.scene.syncOccupancy(this.occupancyStates());
      const hud = this.hud;
      if (hud) hud.update(this.hudState());
    }
    this.scene.render();
  }

  private tickAi(dt: number): void {
    const world = this.world;
    const handles = this.handles;
    if (!world || !handles || this.human === undefined) return;
    const ph = phase(world);
    const current = handles.order.current();
    let key = '';
    let delay = 0.7;
    let action: (() => void) | null = null;

    if (ph === 'WaitRoll' && current !== undefined && current !== this.human) {
      key = `roll:${handles.session.turnCount}:${current}`;
      action = () => world.send(Msg.RequestRoll, { player: current, dice: 0 });
    } else if (ph === 'WaitDecision') {
      const pending = world.res(PendingDecision).active();
      if (pending && pending[0] !== this.human) {
        const [asked, about] = pending;
        key = `dec:${handles.session.turnCount}:${asked}:${about.kind}`;
        delay = 0.55;
        const ledger = world.res(Ledger);
        if (about.kind === 'Passive') {
          // 电脑的手牌永远「能挡就挡」；嫁祸要挑人，它没这份判断力，算了
          const asking = world.res(PassiveGate).asking();
          if (asking) {
            const [, ask, row] = asking;
            key = `pas:${handles.session.turnCount}:${asked}:${ask}:${row}`;
            action = () =>
              world.send(Msg.PassiveAnswered, {
                player: asked,
                move: ask === 'Offset' ? { kind: 'Use' } : { kind: 'Decline' },
              });
          }
        } else if (about.kind === 'Buy') {
          const buy = ledger.buyPrice(asked, about.land);
          action = () => world.send(Msg.DecisionChosen, { player: asked, action: buy === undefined ? 'Decline' : 'Accept' });
        } else if (about.kind === 'Upgrade') {
          const def = this.board?.land(about.land);
          const cost = def ? ledger.quoted({ kind: 'Upgrade', land: about.land }, asked, def.upgradeCost) : Infinity;
          const ok = cost <= ledger.balance(asked) * 0.4;
          action = () => world.send(Msg.DecisionChosen, { player: asked, action: ok ? 'Accept' : 'Decline' });
        } else if (about.kind === 'Minigame') {
          // 电脑不真玩：报一个「打一半」的成绩（与 Bevy 版 autopilot 同一口径）
          const half = Math.floor(world.res(GameRules).payoutOf(about.game).perfect / 2);
          action = () => world.send(Msg.MinigameResult, { player: asked, game: about.game, score: half, awarded: true });
        } else {
          action = () => world.send(Msg.DecisionChosen, { player: asked, action: 'Acknowledge' });
        }
      }
    }

    if (!action) {
      this.aiKey = '';
      this.aiTimer = 0;
      this.aiFired = false;
      return;
    }
    if (this.aiKey !== key) {
      this.aiKey = key;
      this.aiTimer = 0;
      this.aiFired = false;
    }
    this.aiTimer += dt;
    if (!this.aiFired && this.aiTimer >= delay) {
      this.aiFired = true;
      action();
    }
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

  private bankOp(op: BankOp, amount: number): void {
    const world = this.world;
    if (!world || this.human === undefined) return;
    world.send(Msg.BankOpRequested, { player: this.human, op, amount });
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

  private onCanvasClick(): void {
    const world = this.world;
    const handles = this.handles;
    if (!world || !handles) return;
    const ph = phase(world);
    const current = handles.order.current();
    if ((ph === 'Rolling' || ph === 'Placing') && current !== undefined) {
      world.send(Msg.RequestSkip, { player: current });
    }
  }

  private onPointerMove(ev: PointerEvent): void {
    if (!this.app || !this.board) {
      this.tooltip.classList.add('hidden');
      return;
    }
    const info = this.scene.updateHover(ev.clientX, ev.clientY);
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

  private landStates(): { id: number; ownerColor: string | null; level: number; landType: string }[] {
    const world = this.world;
    const board = this.board;
    if (!world || !board) return [];
    const ledger = world.res(Ledger);
    return board.lands.map((land) => {
      const view = ledger.view(land.id);
      const owner = view?.owner ?? null;
      return {
        id: land.id,
        ownerColor: owner === null ? null : playerCssColor(world, ledger.holder(owner)),
        level: view?.level ?? 0,
        landType: land.landType,
      };
    });
  }

  private playerStates(): { id: number; tile: number; color: string; current: boolean }[] {
    const world = this.world;
    const handles = this.handles;
    if (!world || !handles) return [];
    const current = handles.order.current();
    return handles.players.map((p) => {
      const color = world.get(p, PlayerColor);
      return {
        id: p,
        tile: this.visualTiles.get(p) ?? world.get(p, TokenPosition)?.tile ?? 0,
        color: color ? cssColor(color.rgb) : '#ffffff',
        current: p === current,
      };
    });
  }

  /** 路面放置物（三维盘上的小图标）；宝箱拾取后自然消失。 */
  private occupancyStates(): { tile: number; kind: string; label: string }[] {
    const world = this.world;
    if (!world) return [];
    const out: { tile: number; kind: string; label: string }[] = [];
    for (const [, occ] of world.q1(Occupancy)) {
      const tile = occ.tile();
      if (tile === undefined) continue;
      const label = occ.kind === 'God' && occ.god !== undefined ? GOD_LABEL[occ.god] : OCCUPANCY_LABEL[occ.kind];
      out.push({ tile, kind: occ.kind, label });
    }
    return out;
  }

  private hudState(): HudState {
    const world = this.world;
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
      return {
        id,
        name: world.get(p, PlayerName)?.name ?? `玩家 ${id}`,
        color: color ? cssColor(color.rgb) : '#ffffff',
        cash: world.get(p, Wallet)?.cash ?? 0,
        points: world.get(p, Points)?.points ?? 0,
        lands: board.lands.filter((l) => ledger.view(l.id)?.owner === id).length,
        current: p === current,
        bankrupt: world.has(p, Bankrupt),
        ai: p !== this.human,
        god: held ? `${GOD_LABEL[held.god]}剩${held.daysLeft}天` : null,
      };
    });

    let hint = PHASE_HINT[ph];
    if (ph === 'WaitRoll') {
      hint = humanTurn ? '轮到你了：点「掷骰」' : `${nameOfEntity(current, world)} 正在行动…`;
    } else if (ph === 'WaitDecision' && !humanTurn) {
      hint = '等待电脑决策…';
    } else if (ph === 'WaitDecision' && humanTurn) {
      hint = '请作出选择';
    }

    const modal = this.buildModal();
    return {
      turn: handles.session.turnCount,
      phase: ph,
      priceIndex: handles.session.priceIndex,
      players,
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
      over: ph === 'Over' ? { winner: this.winnerName() } : null,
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
    const pid = ledger.idOf(player) ?? -1;
    const rules = world.res(GameRules);
    const maxLoan = calcMaxLoan(board, ledger.views(), pid, rules);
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
    return { cash: ledger.balance(player), deposit: bank.deposit, loan: bank.loan, maxLoan, plots };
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

    const owned: { land: number; label: string }[] = [];
    const parcels: { land: number; label: string }[] = [];
    for (const l of board.lands) {
      const owner = ledger.ownerOf(l.id);
      if (owner !== undefined) owned.push({ land: l.id, label: `${this.nameOf(owner)}的${l.name}` });
      const price = ledger.buyPrice(human, l.id);
      if (price !== undefined) parcels.push({ land: l.id, label: `${l.name} ${money(price)}` });
    }

    const whyOf = (card: string, aim: CardAim): string | null => {
      const deny = playDeny(world, human, card, aim);
      return deny === undefined ? null : PLAY_DENY_LABEL[deny];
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
          for (const pick of owned) push(`→ ${pick.label}`, { kind: 'Land', land: pick.land });
          if (buttons.length === 0) gray('用', '还没有人有地');
        } else if (def.target === 'unowned_land') {
          for (const pick of parcels) push(`→ ${pick.label}`, { kind: 'Land', land: pick.land });
          // 「买不下来」有两个来源：钱不够，与身上那位衰神／死神让整族事办不成。
          // 对附身的人念「没有买得起的无主地」是句假话 —— 地是无主的、钱也够
          if (buttons.length === 0) gray('用', deniedWord ?? '没有买得起的无主地');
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
        ? '手里还没有卡（百货公司还没接上）'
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
        ? '身上没有道具：开局送一个路障，宝箱里能开出更多'
        : '放在你前方 6 格内；一格只能放一件';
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
    const rows = set.stocks.map((def) => ({
      id: def.id,
      name: def.name,
      price: ledger.stockPrice(def.id),
      held: held.get(def.id) ?? 0,
      net: ledgers.find(def.id)?.net() ?? null,
    }));
    return {
      date: dateOf(clock.tick, handles.session.epoch).toString(),
      open: halt.kind === 'Open',
      why: haltWhy(halt),
      canTrade,
      rows,
    };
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
    if (about.kind === 'RemoteBuild') {
      const pid = ledger.idOf(asked);
      const views = ledger.views();
      const chairman = chairmanOf(ledger, BUILD_STOCK) === asked;
      const rules = world.res(GameRules);
      const rows: { land: number; name: string; level: number; cost: number; why: string | null }[] = [];
      for (const l of board.lands) {
        const view = views.find((v) => v.id === l.id);
        if (!view || pid === undefined || view.owner !== pid) continue;
        if (l.landType === 'commercial') continue;
        const cost = chairman
          ? 0
          : ledger.quoted({ kind: 'Upgrade', land: l.id }, asked, l.upgradeCost);
        const deny = upgradeDeny(view, pid, views, cost, cash, rules);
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
        kind: 'Bail',
        place: PLACE_LABEL[about.place],
        cost: world.res(GameRules).bailPoints,
        points,
        targets: heldAt(world, about.place).map((target) => ({
          player: target,
          name: this.nameOf(target),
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
      return { kind: 'Card', text: `${about.card.title}：${about.card.desc}` };
    }
    return { kind: 'Card', text: '落格结算完成' };
  }

  private winnerName(): string | null {
    if (this.winner === undefined || this.winner === null) return null;
    return this.world?.get(this.winner, PlayerName)?.name ?? null;
  }

  private trackMessages(): void {
    const add = <T>(type: { name: string }, fn: (msg: T) => void): void => {
      this.tracked.push({ type: type as { name: string }, cursor: 0, fn: fn as (msg: unknown) => void });
    };
    add(Msg.TurnStarted, (m: { player: Entity }) => this.pushLog(`轮到 ${this.nameOf(m.player)}`));
    add(Msg.DiceRolled, (m: { player: Entity; dice: number; faces: number[]; steps: number }) => {
      this.lastDice = { faces: m.faces.slice(0, m.dice), steps: m.steps };
      this.pushLog(`${this.nameOf(m.player)} 掷出 ${m.faces.slice(0, m.dice).join(' + ')} = ${m.steps}`);
    });
    add(Msg.TileStepped, (m: { player: Entity; tile: number }) => this.visualTiles.set(m.player, m.tile));
    add(Msg.PlayerArrived, (m: { player: Entity; to: number }) => this.visualTiles.set(m.player, m.to));
    add(Msg.LandBought, (m: { player: Entity; land: number; price: number }) =>
      this.pushLog(`${this.nameOf(m.player)} 买下「${this.landName(m.land)}」${money(m.price)}`),
    );
    add(Msg.LandUpgraded, (m: { player: Entity; land: number; newLevel: number }) =>
      this.pushLog(`${this.nameOf(m.player)} 加盖「${this.landName(m.land)}」→ ${levelLabel(m.newLevel)}`),
    );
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
    add(Msg.LandBlessed, (m: { player: Entity; land: number; newLevel: number }) =>
      this.pushLog(`天使让「${this.landName(m.land)}」长了一层 → ${levelLabel(m.newLevel)}`),
    );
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
    add(Msg.PlayerBankrupt, (m: { player: Entity }) => this.pushLog(`${this.nameOf(m.player)} 破产出局`));
    add(Msg.GameOver, (m: { winner: Entity | null }) => {
      this.winner = m.winner;
      this.pushLog(`对局结束：${m.winner === null ? '无人' : this.nameOf(m.winner)} 获胜`);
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
    add(Msg.PointsChanged, (m: { player: Entity; delta: number; balance: number }) =>
      this.pushLog(
        `${this.nameOf(m.player)} 点券 ${m.delta >= 0 ? '+' : ''}${m.delta}（共 ${m.balance}）`,
      ),
    );
    add(Msg.CardDrawn, (m: { player: Entity; card: { id: string; title: string; desc: string } }) =>
      this.pushLog(`${this.nameOf(m.player)} 抽到「${m.card.title}」— ${m.card.desc}`),
    );
    add(Msg.CardGained, (m: { player: Entity; card: { title: string }; pushedOut: { title: string } | null }) =>
      this.pushLog(
        `${this.nameOf(m.player)} 拿到「${m.card.title}」${m.pushedOut ? `（挤掉「${m.pushedOut.title}」）` : ''}`,
      ),
    );
    add(Msg.CardLost, (m: { player: Entity; card: { title: string }; by: keyof typeof GOD_LABEL }) =>
      this.pushLog(`${GOD_LABEL[m.by]}弄走了 ${this.nameOf(m.player)} 的「${m.card.title}」`),
    );
    add(Msg.CardPlayed, (m: { player: Entity; victim: Entity; card: { title: string } }) =>
      this.pushLog(
        m.player === m.victim
          ? `${this.nameOf(m.player)} 使用了「${m.card.title}」`
          : `${this.nameOf(m.player)} 对 ${this.nameOf(m.victim)} 使用了「${m.card.title}」`,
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
    add(Msg.PlayerDetained, (m: { player: Entity; place: DetentionPlace }) =>
      this.pushLog(`${this.nameOf(m.player)} 被送进${PLACE_LABEL[m.place]}`),
    );
    add(Msg.PlayerBailed, (m: { player: Entity; by: Entity; place: DetentionPlace; points: number }) =>
      this.pushLog(
        `${this.nameOf(m.by)} 花 ${m.points} 点券从${PLACE_LABEL[m.place]}保释了 ${this.nameOf(m.player)}`,
      ),
    );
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

function pickPlayers(characters: readonly CharacterOption[], count: number): GameSetup['players'] {
  const picks = characters.length > 0 ? characters.slice(0, Math.min(count, characters.length)) : [];
  const out: GameSetup['players'] = [];
  for (let i = 0; i < count; i++) {
    const c = picks[i % Math.max(1, picks.length)] ?? { name: `玩家 ${i + 1}`, color: '#ffffff' };
    out.push({ name: c.name, color: parseCss(c.color), ai: i > 0 });
  }
  return out;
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

