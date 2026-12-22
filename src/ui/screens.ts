/** 菜单、对局设置、对局 HUD 三个 DOM 屏。 */
import type { VoiceEvent } from '../audio/engine';
import type { AiProfile } from '../core/game/ai';
import type { BuildingKind, TileKind } from '../core/game/board';
import type { ItemKind } from '../core/game/items';
import type { MagicSpell } from '../core/game/magic';
import type { BankOp, CardAim, Decision, PassiveMove, TradeSide } from '../core/game/msgs';
import type { TurnPhaseName } from '../core/game/phase';
import type { GenderName } from '../core/game/player';
import type { StockTrend } from '../core/game/stock';
import { clear, cssColor, el, money } from './dom';
import { createMinigameLayer, type MinigameView } from './minigame';

export interface BoardOption {
  id: string;
  label: string;
  note: string;
}

export interface CharacterOption {
  id: string;
  name: string;
  color: string;
  quote: string;
  gender: GenderName;
  /** 待机横条（8 格）的地址；没有脸的角色为 `null`。 */
  avatar: string | null;
  /** 这个角色当电脑时的先验（`characters.json` 的 `ai`）。 */
  ai: AiProfile;
}

/** 世界地图上的一个落点：`chip` 是头像徽标在图上的像素坐标（1536×768）。 */
export interface MapPin {
  id: string;
  chip: [number, number];
}

export interface SetupResult {
  boardId: string;
  playerCount: number;
  /** 按座位顺序排好的角色 id；第一个是真人。 */
  characterIds: string[];
  /** 开局初始资金。 */
  startCash: number;
}

/** 初始资金档位：5 万 / 10 万 / 20 万 / 30 万。 */
export const START_CASH_OPTIONS = [50_000, 100_000, 200_000, 300_000] as const;

/** 座位数：默认两个，点选坐满后可加座，最多四个。 */
const MIN_SEATS = 2;
const MAX_SEATS = 4;

const PHASE_LABEL: Record<TurnPhaseName, string> = {
  Boot: '启动',
  TurnStart: '回合开始',
  WaitRoll: '等待掷骰',
  Rolling: '掷骰中',
  Walking: '行走中',
  Halted: '受阻',
  Landed: '落格',
  WaitDecision: '待决定',
  Placing: '落定',
  TurnEnd: '回合结束',
  DayEnd: '晚间结算',
  Over: '对局结束',
};

export interface HudPlayer {
  id: number;
  name: string;
  color: string;
  cash: number;
  points: number;
  lands: number;
  /** 银行里的存款（右侧角色栏读它）。 */
  deposit: number;
  /** 现资产：现金 + 存款 − 负债 + 地产折价 + 股票市值（账本同一条式子）。 */
  assets: number;
  current: boolean;
  /** 第一位座位是真人（右侧角色栏在没有「当前」时退回他）。 */
  human: boolean;
  bankrupt: boolean;
  ai: boolean;
  /** 电脑性格（大佬奸/普通人/乖宝宝）；真人或漏挂时为 `null`。 */
  aiLabel: string | null;
  /** 身上的神：「大财神剩 3 天」；没有神时为 `null`。 */
  god: string | null;
  /** 逻辑格号（主环下标）；小地图上的棋子点读它。 */
  tile: number;
  /** 待机横条地址；没有脸的座位为 `null`。 */
  avatar: string | null;
}

/** 右栏小地图的几何：坐标就是棋盘 JSON 的网格坐标（一格 = 一个单位）。 */
export interface HudMap {
  cols: number;
  rows: number;
  /** 主环每格中心，按格号索引。 */
  loop: [number, number][];
  /** 非土地格：中心与类型（着色用）。 */
  marks: { x: number; y: number; kind: TileKind }[];
  /** 地块（左上角 + 边长 + 业主 id）。 */
  lands: { col: number; row: number; size: number; owner: number | null }[];
}

/** 右栏下格（日期那一档）的读数。 */
export interface HudDate {
  text: string;
  weekday: string;
  /** 「开市」/「休市」/「停牌」这一档。 */
  market: string;
  open: boolean;
  /** 灰字那句为什么（悬停可见）。 */
  why: string | null;
}

/** 柜台上的一行地产：已押着的长成「赎回」，没押的「抵押」。 */
export interface BankPlotRow {
  land: number;
  name: string;
  op: 'Take' | 'Redeem';
  amount: number;
  /** 办不了的原因（灰按钮上那句话）；`null` = 可点。 */
  why: string | null;
}

/** 银行四项读数：柜台模态与 ATM 浮层共用。 */
/** 融资的一位候选人：银行保险董事长能从谁的存款里挪钱。 */
export interface FinancingCandidate {
  player: number;
  name: string;
  deposit: number;
}

export interface BankView {
  cash: number;
  deposit: number;
  loan: number;
  maxLoan: number;
  /** 融资债（P10d②）：挪来的他人存款，不占额度、不计息。 */
  financing: number;
  /** 银行储备；只有柜台里（董事长兜底时）才读得到，ATM 浮层不看它。 */
  vault: number;
  /** 董事长本人看到的候选人；不是董事长时为空。 */
  financingCandidates: FinancingCandidate[];
  /** 「暂停放款」还剩几天（0 = 照常营业）；只挡借与人类取款，不挡存/还。 */
  lendingHalted: number;
  /** 「拒绝往来」还剩几天（0 = 正常）；存、取、借、还、融资全停。 */
  rejected: number;
  plots: BankPlotRow[];
}

/** 百货柜台上的一张卡：买（货架）或卖（手里）的价钱与灰按钮理由。 */
export interface ShopRow {
  id: string;
  title: string;
  desc: string;
  price: number;
  why: string | null;
}

export interface ShopView {
  points: number;
  /** 回收价百分比（9 折 = 90）。 */
  buybackPercent: number;
  stock: ShopRow[];
  held: ShopRow[];
  toolStock: ShopRow[];
  toolHeld: ShopRow[];
}

export interface MarketRow {
  id: string;
  name: string;
  price: number;
  held: number;
  /** 公司当月净额（有门面的那几只）；`null` = 这家没账，分红走市场兜底。 */
  net: number | null;
  /** 收盘价历史（旧→新，最多 `maxPriceHistory` 条）；走势图只读这一条。 */
  history: number[];
  /** 涨跌五态（原版 03 §4.5）。 */
  trend: StockTrend;
  suspended: boolean;
  /** 本回合最多还能买多少股（流通池的 10%–29.99%）。 */
  quota: number;
}

export interface MarketView {
  date: string;
  open: boolean;
  why?: string;
  canTrade: boolean;
  rows: MarketRow[];
}

/**
 * 收盘价走势（P17 的 K 线切片）：红涨绿跌，沿用 A 股的读法。
 * 只有一个样本时只画中线，不把「开盘第一天」画成一条假趋势。
 */
function drawSparkline(canvas: HTMLCanvasElement, row: MarketRow): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const padX = 6;
  const padY = 8;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(232, 237, 242, 0.10)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(padX, h / 2);
  ctx.lineTo(w - padX, h / 2);
  ctx.stroke();

  const samples = row.history.length > 0 ? row.history : [row.price];
  if (samples.length < 2) {
    canvas.title = '行情刚开盘：打完一回合才有走势';
    return;
  }
  const lo = Math.min(...samples);
  const hi = Math.max(...samples);
  const span = hi - lo;
  const rising = samples[samples.length - 1]! >= samples[0]!;
  const color = rising ? '#e05252' : '#3fae6a';
  const xOf = (i: number): number => padX + (i / (samples.length - 1)) * (w - padX * 2);
  const yOf = (v: number): number =>
    span <= 0 ? h / 2 : h - padY - ((v - lo) / span) * (h - padY * 2);

  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  samples.forEach((v, i) => {
    if (i === 0) ctx.moveTo(xOf(i), yOf(v));
    else ctx.lineTo(xOf(i), yOf(v));
  });
  ctx.stroke();

  ctx.lineTo(xOf(samples.length - 1), h - padY);
  ctx.lineTo(xOf(0), h - padY);
  ctx.closePath();
  ctx.globalAlpha = 0.12;
  ctx.fillStyle = color;
  ctx.fill();
  ctx.globalAlpha = 1;

  canvas.title = `近 ${samples.length} 期 ${lo.toFixed(2)} – ${hi.toFixed(2)}，现价 ${row.price.toFixed(2)}`;
}

/** 一张卡上的一颗按钮：目标是烤进去的，`why` 非 null 即灰着（理由在 title 里）。 */
export interface HandButton {
  label: string;
  aim: CardAim;
  why: string | null;
  /** 按得动时补的那句读数（今天只有两张神符：请来谁离几步、送走的是哪位）。 */
  hint: string | null;
}

export interface HandRow {
  id: string;
  title: string;
  desc: string;
  /** 「对一名对手」「对一块地」这类人话；被动卡是「被动」。 */
  aim: string;
  passive: boolean;
  buttons: HandButton[];
}

export interface HandView {
  rows: HandRow[];
  note: string;
}

/** 道具浮层的一颗按钮：`why` 非 null 即灰着；`tile`/`steps` 指明这一下要做什么。 */
export interface ItemButton {
  label: string;
  why: string | null;
  /** 放置类道具的目标格。 */
  tile?: number;
  /** 遥控骰子选定的点数。 */
  steps?: number;
}

export interface ItemRow {
  kind: ItemKind;
  title: string;
  desc: string;
  count: number;
  buttons: ItemButton[];
}

export interface ItemView {
  rows: ItemRow[];
  note: string;
}

export type HudModal =
  | { kind: 'Buy'; land: string; price: number; cash: number }
  | { kind: 'Upgrade'; land: string; level: number; cost: number; cash: number }
  | {
      kind: 'Build';
      land: string;
      /** 天使的免费选型：钱一分不动，也不看现金。 */
      bless: boolean;
      cash: number;
      rows: BuildFacilityRow[];
    }
  | { kind: 'Rent'; payer: string; owner: string; land: string; amount: number }
  | { kind: 'Bank'; bank: BankView }
  | { kind: 'Shop'; shop: ShopView }
  | {
      kind: 'RemoteBuild';
      cash: number;
      chairman: boolean;
      rows: RemoteBuildRow[];
    }
  | {
      kind: 'Bail';
      place: string;
      /** 窗口里的最低价（恶人与玩家两个价目）；每一颗按钮自带自己的价。 */
      cost: number;
      points: number;
      targets: { player: number; name: string; cost: number }[];
    }
  | { kind: 'Lottery'; pot: number; lastDraw: number | null; price: number; cash: number; rows: LotteryCell[] }
  | { kind: 'Card'; text: string; card: string | null }
  | {
      kind: 'Passive';
      title: string;
      row: string;
      card: string | null;
      amount: number;
      targets: { player: number; name: string }[];
    }
  | {
      kind: 'Auction';
      land: string;
      opening: number;
      step: number;
      high: number;
      leader: string | null;
      /** 「谁开的槌」那一句；清算场没有开槌的人。 */
      by: string;
      /** 原来在谁手里；`null` = 无主地（破产变卖）。 */
      seller: string | null;
      /** 还留在名单上的人（按座位序）。 */
      fighting: string[];
      /** 已经退出的人。 */
      out: string[];
      /** 队列里还排着几块。 */
      queued: number;
      /** 下一档要多少。 */
      needed: number;
      cash: number;
      /** 加不了价的原因（按钮灰着时念它）。 */
      why: string | null;
    }
  | {
      kind: 'Magic';
      /** 女巫摇出来的那一个对象组（玩家看得见组别，看不见名单）。 */
      condition: string;
      spells: { spell: MagicSpell; label: string; desc: string }[];
    };

/** 号码阵里的一格：`why` 非 null 即灰着（自己买过的也灰，但带 ✓）。 */
export interface LotteryCell {
  number: number;
  mine: boolean;
  why: string | null;
}

/** 远程加盖台的一行：`why` 非 null 即灰着（理由在 title 里）。 */
export interface RemoteBuildRow {
  land: number;
  name: string;
  level: number;
  cost: number;
  why: string | null;
}

/** 建设窗口里的一类设施：`why` 非 null 即灰着（理由在 title 里）。 */
export interface BuildFacilityRow {
  kind: BuildingKind;
  label: string;
  cost: number;
  why: string | null;
}

/** 结算画面：名次已排好（冠军、存活）、破产垫底；`winnerId` 用来高亮那一行。 */
export interface OverView {
  winner: string | null;
  winnerId: number | null;
  rows: HudPlayer[];
  /** 打完的回合数（显示时 +1）。 */
  turn: number;
  date: string | null;
  priceIndex: number;
}

export interface HudState {
  turn: number;
  phase: TurnPhaseName;
  priceIndex: number;
  players: HudPlayer[];
  /** 右栏下格由设置挑：小地图还是日期。 */
  lower: 'date' | 'map';
  date: HudDate | null;
  map: HudMap | null;
  canRoll: boolean;
  rollLabel: string;
  hint: string;
  dice: { faces: number[]; steps: number } | null;
  log: string[];
  modal: HudModal | null;
  /** 真人手里有 ATM 卡时的浮层读数；柜台开着时为 `null`（同一批操作在模态里）。 */
  atm: BankView | null;
  market: MarketView | null;
  /** 真人的手牌浮层；不在对局里时为 `null`。 */
  hand: HandView | null;
  /** 真人的道具浮层（路障/地雷/炸弹/遥控骰子）；不在对局里时为 `null`。 */
  items: ItemView | null;
  /** 真人踩到游乐场、轮到他玩时的整屏小游戏；其余时候 `null`。 */
  arcade: MinigameView | null;
  /** 此刻存不了的那句为什么；`null` = 存档按钮亮着。 */
  saveWhy: string | null;
  /** 调试面板的只读行；`null` = 关着。 */
  debug: string[] | null;
  over: OverView | null;
  /** 正在说的那句台词（角色语音的字幕）；没有就是 `null`。 */
  caption: CaptionView | null;
}

export interface CaptionView {
  name: string;
  line: string;
  event: VoiceEvent;
  /** 说话棋子的屏幕占位框（CSS 像素，x/y 是头顶中心）；没有棋子时为 `null`。 */
  at: { x: number; y: number; width: number; height: number } | null;
}

/** 台词气泡的配图：按语音事件给一句情绪，让气泡不只是一行字。 */
const VOICE_EMOJI: Record<VoiceEvent, string> = {
  enter: '👋',
  cash_big_gain: '🤑💰',
  cash_big_loss: '💸😱',
  monopoly: '👑🏠',
  detained: '🏥😵',
  fate_gain: '🍀✨',
  fate_loss: '⚡💥',
  item_frame: '🃏🎯',
  item_turn: '🔄',
  item_stay: '✋',
  item_turtle: '🐢',
  mine: '💣💥',
  framed: '🚓😤',
  bankrupt: '📉💔',
  win: '🏆🎉',
};

export interface HudCallbacks {
  onRoll(): void;
  onAnswer(action: Decision): void;
  onBankOp(op: BankOp, amount: number): void;
  /** 银行保险的董事长从某位储户的存款里挪一笔（P10d②）。 */
  onFinancing(ofPlayer: number, amount: number): void;
  onShopOp(card: string, side: TradeSide): void;
  onShopToolOp(item: ItemKind, side: TradeSide): void;
  onMortgage(land: number, op: 'Take' | 'Redeem'): void;
  onBail(target: number): void;
  onBuyTicket(number: number): void;
  onRemoteUpgrade(land: number): void;
  onBuild(kind: BuildingKind): void;
  onMinigameResult(score: number): void;
  onPlayCard(card: string, aim: CardAim): void;
  onPlaceItem(kind: ItemKind, tile: number): void;
  onRemoteDice(steps: number): void;
  onPassive(move: PassiveMove): void;
  onAuction(move: 'Raise' | 'Withdraw'): void;
  onMagic(spell: MagicSpell): void;
  onTrade(stock: string, side: TradeSide, shares: number): void;
  onSave(): void;
  onRestart(): void;
  onMenu(): void;
}

export function createMenu(
  onNew: () => void,
  onContinue?: () => void,
  continueWhy?: string,
  notice?: string,
  onSettings?: () => void,
): HTMLElement {
  const root = el('div', 'screen menu');
  const card = el('div', 'menu-card');
  const logo = el('img', 'menu-logo');
  logo.src = '/assets/ui/logo_title.png';
  logo.alt = '暴富';
  const title = el('div', 'menu-title', '暴富');
  logo.addEventListener('load', () => title.classList.add('art-hidden'));
  logo.addEventListener('error', () => logo.remove());
  card.append(logo, title);
  if (notice) card.appendChild(el('div', 'menu-note', notice));

  const start = el('button', 'btn primary big', '新游戏');
  start.addEventListener('click', onNew);
  card.appendChild(start);

  const cont = el('button', 'btn big', '继续游戏');
  if (onContinue && !continueWhy) cont.addEventListener('click', onContinue);
  else cont.disabled = true;
  cont.title = continueWhy ?? '从本机存档继续';
  card.appendChild(cont);

  const settings = el('button', 'btn big', '设置');
  if (onSettings) settings.addEventListener('click', onSettings);
  else settings.disabled = true;
  card.appendChild(settings);

  root.appendChild(card);
  return root;
}

export function createSetup(
  boards: readonly BoardOption[],
  characters: readonly CharacterOption[],
  onStart: (result: SetupResult) => void,
  onBack: () => void,
  pins: readonly MapPin[] = [],
): { root: HTMLElement; setBusy(busy: boolean): void; setError(text: string): void } {
  let boardId = boards[0]?.id ?? 'shanghai';
  let startCash: number = START_CASH_OPTIONS[2];
  /** 按顺序排好的座位：`null` 是空座。座位 0 永远是真人，后面是电脑 AI。 */
  const seats: (string | null)[] = [null, null];

  const root = el('div', 'screen setup');
  const panel = el('div', 'setup-panel');

  const map = el('div', 'setup-map');
  const mapImg = el('img', 'setup-map-img');
  mapImg.src = '/assets/ui/world_map.png';
  mapImg.alt = '';
  mapImg.addEventListener('error', () => mapImg.remove());
  map.appendChild(mapImg);
  const pinLayer = el('div', 'setup-pins');
  map.appendChild(pinLayer);

  // 已选座位浮在地图底部，不单独占一行
  const seatsBar = el('div', 'setup-seats');
  const seatRow = el('div', 'roster');
  seatsBar.appendChild(seatRow);
  const seatHint = el('div', 'seat-hint');
  seatsBar.appendChild(seatHint);
  map.appendChild(seatsBar);
  panel.appendChild(map);

  const options = el('div', 'setup-options');

  const boardGroup = el('div', 'setup-group');
  boardGroup.appendChild(el('div', 'field-label', '地图'));
  const boardRow = el('div', 'board-row');
  const boardButtons = boards.map((b) => {
    const btn = el('button', 'board-option');
    btn.appendChild(el('div', 'board-name', b.label));
    btn.appendChild(el('div', 'board-note', b.note));
    btn.addEventListener('click', () => {
      boardId = b.id;
      refresh();
    });
    boardRow.appendChild(btn);
    return { btn, id: b.id };
  });
  boardGroup.appendChild(boardRow);
  options.appendChild(boardGroup);

  const cashGroup = el('div', 'setup-group');
  cashGroup.appendChild(el('div', 'field-label', '初始资金（现金/存款各半）'));
  const cashRow = el('div', 'count-row');
  const cashButtons = START_CASH_OPTIONS.map((value) => {
    const btn = el('button', 'count-option', `${value / 10_000} 万`);
    btn.addEventListener('click', () => {
      startCash = value;
      refresh();
    });
    cashRow.appendChild(btn);
    return { btn, value };
  });
  cashGroup.appendChild(cashRow);
  options.appendChild(cashGroup);
  panel.appendChild(options);

  const footer = el('div', 'setup-footer');
  const error = el('div', 'setup-error');
  const actions = el('div', 'setup-actions');
  const back = el('button', 'btn', '返回');
  back.addEventListener('click', onBack);
  const start = el('button', 'btn primary', '开始对局');
  start.addEventListener('click', () =>
    onStart({ boardId, playerCount: seats.length, characterIds: filledSeats(), startCash }),
  );
  actions.append(back, start);
  footer.append(error, actions);
  panel.appendChild(footer);
  root.appendChild(panel);

  function filledSeats(): string[] {
    return seats.filter((id): id is string => id !== null);
  }

  /** 点地图上的角色：空座优先，坐满就加一座（最多 4 人），4 座全满时替换最后一座。再点已入座角色＝移出。 */
  function assign(id: string): void {
    const at = seats.indexOf(id);
    if (at >= 0) {
      removeSeat(at);
      refresh();
      return;
    }
    const empty = seats.indexOf(null);
    if (empty >= 0) seats[empty] = id;
    else if (seats.length < MAX_SEATS) seats.push(id);
    else seats[seats.length - 1] = id;
    refresh();
  }

  /** 删除座位：只有两个座位时只清空，3 人以上直接减少人数。 */
  function removeSeat(index: number): void {
    if (seats.length > MIN_SEATS) seats.splice(index, 1);
    else seats[index] = null;
  }

  function moveSeat(index: number, delta: -1 | 1): void {
    const to = index + delta;
    if (to < 0 || to >= seats.length) return;
    const tmp = seats[to] ?? null;
    seats[to] = seats[index] ?? null;
    seats[index] = tmp;
    refresh();
  }

  function seatChar(id: string | null | undefined): CharacterOption | undefined {
    return id == null ? undefined : characters.find((c) => c.id === id);
  }

  function refresh(): void {
    for (const { btn, id } of boardButtons) btn.classList.toggle('selected', id === boardId);
    for (const { btn, value } of cashButtons) btn.classList.toggle('selected', value === startCash);

    clear(pinLayer);
    for (const c of characters) {
      const pin = pins.find((p) => p.id === c.id);
      if (!pin) continue;
      const chip = el('div', seats.includes(c.id) ? 'map-pin on' : 'map-pin');
      chip.style.left = `${(pin.chip[0] / 1536) * 100}%`;
      chip.style.top = `${(pin.chip[1] / 768) * 100}%`;
      chip.style.borderColor = c.color;
      chip.appendChild(avatarNode(c));
      chip.appendChild(el('span', 'map-pin-name', c.name));
      chip.title = `${c.name} · ${c.quote}`;
      chip.addEventListener('click', () => assign(c.id));
      pinLayer.appendChild(chip);
    }

    clear(seatRow);
    seats.forEach((id, i) => {
      const c = seatChar(id);
      const chip = el('div', c ? 'roster-chip seat' : 'roster-chip seat empty');
      if (c) {
        chip.appendChild(avatarNode(c));
        const dot = el('span', 'dot');
        dot.style.background = c.color;
        chip.appendChild(dot);
        chip.appendChild(el('span', 'roster-name', `${i + 1}. ${c.name}`));
        chip.appendChild(el('span', 'roster-tag', i === 0 ? '玩家' : '电脑 AI'));

        const up = el('button', 'seat-move', '↑');
        up.type = 'button';
        up.title = '前移一位';
        up.disabled = i === 0;
        up.addEventListener('click', (ev) => {
          ev.stopPropagation();
          moveSeat(i, -1);
        });
        const down = el('button', 'seat-move', '↓');
        down.type = 'button';
        down.title = '后移一位';
        down.disabled = i === seats.length - 1;
        down.addEventListener('click', (ev) => {
          ev.stopPropagation();
          moveSeat(i, 1);
        });

        const clearBtn = el('button', 'seat-clear', '×');
        clearBtn.type = 'button';
        clearBtn.title = seats.length > MIN_SEATS ? '删除这个座位' : '清空这个座位';
        clearBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          removeSeat(i);
          refresh();
        });
        chip.append(up, down, clearBtn);
      } else {
        chip.appendChild(el('span', 'roster-tag', `${i + 1}. 空座`));
      }
      seatRow.appendChild(chip);
    });

    const missing = seats.filter((s) => s === null).length;
    seatHint.textContent =
      missing > 0
        ? `点地图角色入座（第 1 座为玩家，其余为电脑 AI）· 还差 ${missing} 位`
        : seats.length < MAX_SEATS
          ? `已满 ${seats.length} 人，再点角色加座 · 可 ↑↓ 排序或 × 删除`
          : `${MAX_SEATS} 座已满，点新角色替换最后一座 · 可 ↑↓ 排序或 × 删除`;

    start.disabled = missing > 0 || characters.length === 0;
  }

  refresh();

  return {
    root,
    setBusy(busy: boolean) {
      start.disabled = busy || seats.some((s) => s === null) || characters.length === 0;
      start.textContent = busy ? '载入中…' : '开始对局';
    },
    setError(text: string) {
      error.textContent = text;
    },
  };
}

export function createHud(cb: HudCallbacks): {
  root: HTMLElement;
  update(state: HudState): void;
  float(text: string, at: { x: number; y: number }, kind: 'gain' | 'loss' | 'points'): void;
} {
  const root = el('div', 'hud');

  const topbar = el('div', 'topbar');
  const iconMenu = el('div', 'icon-menu');
  const marketBtn = iconButton('market', '股市');
  const handBtn = iconButton('hand', '手牌');
  const itemBtn = iconButton('item', '道具');
  const saveBtn = iconButton('save', '存盘');
  saveBtn.addEventListener('click', () => cb.onSave());
  iconMenu.append(marketBtn, handBtn, itemBtn, saveBtn);
  const turnChip = el('div', 'chip', '第 1 回合');
  const phaseChip = el('div', 'chip dim-chip', '启动');
  const indexChip = el('div', 'chip dim-chip', '物价 1.000');
  const statusRow = el('div', 'status-row');
  statusRow.append(turnChip, phaseChip, indexChip);
  topbar.append(iconMenu, statusRow);
  root.appendChild(topbar);

  // ---- 右侧栏：上方当前角色数据，下方日期 / 小地图（设置里挑） ----
  const side = el('div', 'hud-side');
  const charCell = el('div', 'hud-cell char-cell');
  const charHead = el('div', 'char-head');
  const charAvatar = el('span', 'char-avatar');
  const charWho = el('div', 'char-who');
  const charName = el('span', 'char-name', '—');
  const charSub = el('span', 'char-sub', '');
  charWho.append(charName, charSub);
  charHead.append(charAvatar, charWho);
  const charFigures = el('div', 'char-figures');
  const cashValue = figureNode(charFigures, '现金', 'cash');
  const depositValue = figureNode(charFigures, '存款', 'deposit');
  const assetsValue = figureNode(charFigures, '总资产', 'assets');
  const pointsValue = figureNode(charFigures, '点券', 'points');
  const charFoot = el('div', 'char-foot');
  const charLands = el('span', 'char-lands', '');
  const charPlace = el('span', 'char-place', '');
  charFoot.append(charLands, charPlace);
  charCell.append(charHead, charFigures, charFoot);
  side.appendChild(charCell);

  const lowerCell = el('div', 'hud-cell lower-cell');
  const lowerHead = el('div', 'lower-head');
  const lowerTitle = el('span', 'lower-title', '小地图');
  const lowerDate = el('span', 'lower-date', '');
  lowerHead.append(lowerTitle, lowerDate);
  const mapWrap = el('div', 'minimap-wrap');
  const dateWrap = el('div', 'date-view hidden');
  const dateBig = el('div', 'date-big', '');
  const dateSub = el('div', 'date-sub', '');
  const dateBadges = el('div', 'date-badges');
  const marketBadge = el('span', 'date-badge', '');
  const indexBadge = el('span', 'date-badge', '');
  dateBadges.append(marketBadge, indexBadge);
  dateWrap.append(dateBig, dateSub, dateBadges);
  lowerCell.append(lowerHead, mapWrap, dateWrap);
  side.appendChild(lowerCell);
  root.appendChild(side);

  const logBox = el('div', 'log-box');
  root.appendChild(logBox);

  const debugBox = el('div', 'debug-panel hidden');
  root.appendChild(debugBox);
  let debugSig: string | null = null;

  const toolbar = el('div', 'toolbar');
  const diceBox = el('div', 'dice-box', '—');
  const hint = el('div', 'hint');
  const rollBtn = el('button', 'btn primary roll-btn', '掷骰');
  rollBtn.addEventListener('click', () => cb.onRoll());
  toolbar.append(diceBox, rollBtn, hint);
  root.appendChild(toolbar);

  const captionBox = el('div', 'caption-box hidden');
  const captionTail = el('span', 'caption-tail');
  const captionHead = el('div', 'caption-head');
  const captionEmoji = el('span', 'caption-emoji');
  const captionName = el('span', 'caption-name');
  captionHead.append(captionEmoji, captionName);
  const captionLine = el('div', 'caption-line');
  captionBox.append(captionTail, captionHead, captionLine);
  let captionSig = '';

  // ---- 证券（常驻浮层）----
  let marketOpen = true;
  let marketSig = '';
  let lastMarket: MarketView | null = null;
  const marketPanel = el('div', 'side-panel market-panel hidden');
  const marketHead = el('div', 'panel-head');
  marketHead.appendChild(el('span', 'panel-name', '证券市场'));
  const marketDate = el('span', 'panel-sub', '');
  const marketClose = el('button', 'panel-x', '×');
  marketClose.title = '收起';
  marketHead.append(marketDate, marketClose);
  marketPanel.appendChild(marketHead);
  const marketRows = el('div', 'market-rows');
  marketPanel.appendChild(marketRows);
  const marketNote = el('div', 'panel-note', '');
  marketPanel.appendChild(marketNote);
  const marketFoot = el('div', 'panel-foot');
  marketFoot.appendChild(el('span', 'dim', '股数'));
  const sharesInput = el('input', 'num-input');
  sharesInput.type = 'number';
  sharesInput.min = '1';
  sharesInput.value = '10';
  marketFoot.appendChild(sharesInput);
  marketPanel.appendChild(marketFoot);
  root.appendChild(marketPanel);

  const sharesWanted = (): number => Math.max(1, amountOf(sharesInput) || 10);

  marketBtn.addEventListener('click', () => {
    marketOpen = !marketOpen;
    marketPanel.classList.toggle('hidden', !(lastMarket && marketOpen));
  });
  marketClose.addEventListener('click', () => {
    marketOpen = false;
    marketPanel.classList.add('hidden');
  });

  function renderMarket(view: MarketView | null): void {
    lastMarket = view;
    marketPanel.classList.toggle('hidden', !(view && marketOpen));
    if (!view) return;
    const sig = JSON.stringify(view);
    if (sig === marketSig) return;
    marketSig = sig;
    marketDate.textContent = view.date;
    clear(marketRows);
    for (const row of view.rows) {
      const box = el('div', 'market-row');
      const line = el('div', 'market-line');
      line.appendChild(el('span', 'market-name', row.name));
      line.appendChild(el('span', 'market-price', row.price.toFixed(2)));
      if (row.net !== null) {
        line.appendChild(
          el('span', 'market-net', `本月 ${row.net >= 0 ? '+' : '-'}${money(Math.abs(row.net))}`),
        );
      }
      line.appendChild(el('span', 'market-held', `持 ${row.held}`));
      const buy = el('button', 'btn tiny', '买');
      buy.disabled = !view.canTrade || row.price <= 0 || row.suspended || row.trend === 'LimitUp';
      buy.title = row.suspended
        ? '停牌中'
        : row.trend === 'LimitUp'
          ? '涨停无法买入'
          : `本回合最多可买 ${row.quota} 股`;
      buy.addEventListener('click', () => cb.onTrade(row.id, 'Buy', sharesWanted()));
      const sell = el('button', 'btn tiny', '卖');
      sell.disabled = !view.canTrade || row.held <= 0 || row.suspended || row.trend === 'LimitDown';
      sell.title = row.suspended ? '停牌中' : row.trend === 'LimitDown' ? '跌停无法卖出' : '';
      sell.addEventListener('click', () => cb.onTrade(row.id, 'Sell', sharesWanted()));
      line.append(buy, sell);
      box.appendChild(line);

      const spark = el('canvas', 'market-spark');
      // 2 倍内部分辨率，CSS 再缩到 100% 宽 × 28px 高，线条在高分屏上不糊
      spark.width = 536;
      spark.height = 56;
      drawSparkline(spark, row);
      box.appendChild(spark);
      marketRows.appendChild(box);
    }
    marketNote.textContent = view.why ?? (view.canTrade ? '' : '只能在自己掷骰前交易');
  }

  // ---- 手牌（常驻浮层，与 ATM/证券同一类）----
  let handOpen = false;
  let handSig = '';
  let handView: HandView | null = null;
  const handPanel = el('div', 'side-panel hand-panel hidden');
  const handHead = el('div', 'panel-head');
  handHead.appendChild(el('span', 'panel-name', '手牌'));
  const handSub = el('span', 'panel-sub', '');
  const handClose = el('button', 'panel-x', '×');
  handClose.title = '收起';
  handHead.append(handSub, handClose);
  handPanel.appendChild(handHead);
  const handRows = el('div', 'hand-rows');
  handPanel.appendChild(handRows);
  const handNote = el('div', 'panel-note', '');
  handPanel.appendChild(handNote);
  root.appendChild(handPanel);

  handBtn.addEventListener('click', () => {
    handOpen = !handOpen;
    handPanel.classList.toggle('hidden', !(handView && handOpen));
  });
  handClose.addEventListener('click', () => {
    handOpen = false;
    handPanel.classList.add('hidden');
  });

  function renderHand(view: HandView | null): void {
    handView = view;
    handPanel.classList.toggle('hidden', !(view && handOpen));
    if (!view) return;
    const sig = JSON.stringify(view);
    if (sig === handSig) return;
    handSig = sig;
    handSub.textContent = view.rows.length === 0 ? '' : `${view.rows.length} 张`;
    clear(handRows);
    for (const row of view.rows) {
      const box = el('div', 'hand-row');
      const face = el('img', 'card-thumb');
      face.src = `/assets/cards/${row.id}.png`;
      face.alt = '';
      face.addEventListener('error', () => face.remove());
      const body = el('div', 'hand-body');
      const head = el('div', 'hand-title-row');
      head.appendChild(el('span', 'hand-title', row.title));
      head.appendChild(el('span', 'hand-aim', row.aim));
      body.appendChild(head);
      body.appendChild(el('div', 'hand-desc', row.desc));
      const ops = el('div', 'hand-ops');
      for (const b of row.buttons) {
        const btn = el('button', 'btn tiny', b.label);
        btn.disabled = b.why !== null;
        if (b.why) btn.title = b.why;
        btn.addEventListener('click', () => cb.onPlayCard(row.id, b.aim));
        ops.appendChild(btn);
        if (b.hint) ops.appendChild(el('span', 'hand-hint', b.hint));
      }
      body.appendChild(ops);
      box.append(face, body);
      handRows.appendChild(box);
    }
    handNote.textContent = view.note;
  }

  // ---- 道具（常驻浮层：放置物与遥控骰子）----
  let itemOpen = false;
  let itemSig = '';
  let itemView: ItemView | null = null;
  const itemPanel = el('div', 'side-panel hand-panel item-panel hidden');
  const itemHead = el('div', 'panel-head');
  itemHead.appendChild(el('span', 'panel-name', '道具'));
  const itemSub = el('span', 'panel-sub', '');
  const itemClose = el('button', 'panel-x', '×');
  itemClose.title = '收起';
  itemHead.append(itemSub, itemClose);
  itemPanel.appendChild(itemHead);
  const itemRows = el('div', 'hand-rows');
  itemPanel.appendChild(itemRows);
  const itemNote = el('div', 'panel-note', '');
  itemPanel.appendChild(itemNote);
  root.appendChild(itemPanel);

  itemBtn.addEventListener('click', () => {
    itemOpen = !itemOpen;
    itemPanel.classList.toggle('hidden', !(itemView && itemOpen));
  });
  itemClose.addEventListener('click', () => {
    itemOpen = false;
    itemPanel.classList.add('hidden');
  });

  function renderItems(view: ItemView | null): void {
    itemView = view;
    itemPanel.classList.toggle('hidden', !(view && itemOpen));
    if (!view) return;
    const sig = JSON.stringify(view);
    if (sig === itemSig) return;
    itemSig = sig;
    itemSub.textContent = view.rows.length === 0 ? '' : `${view.rows.length} 种`;
    clear(itemRows);
    for (const row of view.rows) {
      const box = el('div', 'hand-row');
      const head = el('div', 'hand-title-row');
      head.appendChild(el('span', 'hand-title', `${row.title} ×${row.count}`));
      box.appendChild(head);
      box.appendChild(el('div', 'hand-desc', row.desc));
      const ops = el('div', 'hand-ops');
      for (const b of row.buttons) {
        const btn = el('button', 'btn tiny', b.label);
        btn.disabled = b.why !== null;
        if (b.why) btn.title = b.why;
        if (b.steps !== undefined) btn.addEventListener('click', () => cb.onRemoteDice(b.steps!));
        else if (b.tile !== undefined) btn.addEventListener('click', () => cb.onPlaceItem(row.kind, b.tile!));
        ops.appendChild(btn);
      }
      box.appendChild(ops);
      itemRows.appendChild(box);
    }
    itemNote.textContent = view.note;
  }

  // ---- ATM（路过银行格后出现）----
  let atmSig = '';
  let atmView: BankView | null = null;
  const atmPanel = el('div', 'side-panel atm-panel hidden');
  const atmHead = el('div', 'panel-head');
  atmHead.appendChild(el('span', 'panel-name', 'ATM'));
  atmHead.appendChild(el('span', 'panel-sub', '路过银行格可存可取'));
  atmPanel.appendChild(atmHead);
  const atmFigures = el('div', 'atm-figures');
  atmPanel.appendChild(atmFigures);
  const atmFoot = el('div', 'panel-foot');
  const atmInput = el('input', 'num-input');
  atmInput.type = 'number';
  atmInput.min = '1';
  atmInput.value = '2000';
  const atmDeposit = el('button', 'btn small', '存款');
  const atmWithdraw = el('button', 'btn small', '取款');
  atmFoot.append(atmInput, atmDeposit, atmWithdraw);
  atmPanel.appendChild(atmFoot);
  root.appendChild(atmPanel);

  function refreshAtmButtons(): void {
    const view = atmView;
    if (!view) return;
    const n = amountOf(atmInput);
    const rejected = view.rejected > 0;
    const halt = view.lendingHalted > 0;
    atmDeposit.disabled = rejected || n <= 0 || n > view.cash;
    atmDeposit.title = rejected ? `银行拒绝往来（剩 ${view.rejected} 天）` : '';
    atmWithdraw.disabled = rejected || halt || n <= 0 || n > view.deposit;
    atmWithdraw.title = rejected
      ? `银行拒绝往来（剩 ${view.rejected} 天）`
      : halt
        ? `暂停放款（剩 ${view.lendingHalted} 天），只能存款`
        : '';
  }

  atmInput.addEventListener('input', refreshAtmButtons);
  atmDeposit.addEventListener('click', () => cb.onBankOp('Deposit', amountOf(atmInput)));
  atmWithdraw.addEventListener('click', () => cb.onBankOp('Withdraw', amountOf(atmInput)));

  function renderAtm(view: BankView | null): void {
    atmView = view;
    atmPanel.classList.toggle('hidden', view === null);
    if (!view) return;
    const sig = `${view.cash}:${view.deposit}:${view.rejected}:${view.lendingHalted}`;
    if (sig === atmSig) return;
    atmSig = sig;
    clear(atmFigures);
    atmFigures.appendChild(row('现金', money(view.cash)));
    atmFigures.appendChild(row('存款', money(view.deposit)));
    refreshAtmButtons();
  }

  // 飘字层压在地块与角色之上、模态与结算之下：金额变化要出现在棋子头顶。
  const floatLayer = el('div', 'float-layer');
  root.appendChild(floatLayer);
  let floatSeq = 0;
  const float = (text: string, at: { x: number; y: number }, kind: 'gain' | 'loss' | 'points'): void => {
    while (floatLayer.childElementCount >= 24) floatLayer.firstElementChild?.remove();
    const node = el('div', `hud-float ${kind}`, text);
    node.style.left = `${at.x + ((floatSeq++ % 3) - 1) * 18}px`;
    node.style.top = `${at.y}px`;
    node.addEventListener('animationend', () => node.remove());
    floatLayer.appendChild(node);
  };

  // 台词气泡压在浮层与飘字之上、模态与结算之下。
  root.appendChild(captionBox);

  // 把气泡摆在说话棋子的侧面（避开棋子与浮层）：优先右侧，其次左侧，
  // 两侧都放不下就挪到头顶上方/脚下方，纵向夹在顶栏与工具栏之间。
  const placeCaption = (at: CaptionView['at']): void => {
    const w = root.clientWidth || window.innerWidth;
    const h = root.clientHeight || window.innerHeight;
    const bw = captionBox.offsetWidth;
    const bh = captionBox.offsetHeight;
    if (!at) {
      captionBox.classList.add('docked');
      captionBox.classList.remove('tail-left', 'tail-right', 'tail-bottom', 'tail-top', 'no-tail');
      captionBox.style.left = `${Math.round((w - bw) / 2)}px`;
      captionBox.style.top = `${Math.round(h - 104 - bh)}px`;
      return;
    }
    captionBox.classList.remove(
      'docked',
      'tail-left',
      'tail-right',
      'tail-bottom',
      'tail-top',
      'no-tail',
    );
    const gap = 16;
    const halfW = at.width / 2;
    const leftLimit = 10;
    const marketRect = marketPanel.classList.contains('hidden')
      ? null
      : marketPanel.getBoundingClientRect();
    const rightLimit =
      marketRect && marketRect.width > 0 ? marketRect.left - 10 : w - 320;
    const topLimit = 78;
    const bottomLimit = h - 100;
    const rightLeft = at.x + halfW + gap;
    const leftLeft = at.x - halfW - gap - bw;
    const fitsRight = rightLeft >= leftLimit && rightLeft + bw <= rightLimit;
    const fitsLeft = leftLeft >= leftLimit && leftLeft + bw <= rightLimit;

    if (!fitsRight && !fitsLeft) {
      const aboveTop = at.y - gap - bh;
      const belowTop = at.y + at.height + gap;
      const canAbove = aboveTop >= topLimit;
      const canBelow = belowTop + bh <= bottomLimit;
      if (canAbove || canBelow) {
        const above = canAbove;
        const top = above ? aboveTop : belowTop;
        const left = Math.max(leftLimit, Math.min(rightLimit - bw, at.x - bw / 2));
        const rawTailX = at.x - left;
        const tailOnTarget = rawTailX >= 18 && rawTailX <= bw - 18;
        const tailX = Math.max(18, Math.min(bw - 18, rawTailX));
        if (tailOnTarget) captionBox.classList.add(above ? 'tail-bottom' : 'tail-top');
        else captionBox.classList.add('no-tail');
        captionBox.style.setProperty('--tail-x', `${Math.round(tailX)}px`);
        captionBox.style.left = `${Math.round(left)}px`;
        captionBox.style.top = `${Math.round(top)}px`;
        return;
      }
    }

    let tailSide: 'left' | 'right';
    let left: number;
    if (fitsRight) {
      tailSide = 'left';
      left = rightLeft;
    } else if (fitsLeft) {
      tailSide = 'right';
      left = leftLeft;
    } else if (rightLimit - (at.x + halfW) >= at.x - halfW - leftLimit) {
      tailSide = 'left';
      left = Math.max(leftLimit, rightLimit - bw);
    } else {
      tailSide = 'right';
      left = leftLimit;
    }
    const headY = at.y + at.height * 0.3;
    let top = headY - bh / 2;
    top = Math.max(topLimit, Math.min(bottomLimit - bh, top));
    const tailY = Math.max(18, Math.min(bh - 18, headY - top));
    captionBox.classList.add(`tail-${tailSide}`);
    captionBox.style.setProperty('--tail-y', `${Math.round(tailY)}px`);
    captionBox.style.left = `${Math.round(left)}px`;
    captionBox.style.top = `${Math.round(top)}px`;
  };

  const modalLayer = el('div', 'modal-layer');
  root.appendChild(modalLayer);

  const arcade = createMinigameLayer({
    onFinish: (score) => cb.onMinigameResult(score),
    onLeave: () => cb.onAnswer('Acknowledge'),
  });
  root.appendChild(arcade.root);

  const overLayer = el('div', 'over-layer hidden');
  root.appendChild(overLayer);

  let charSig = '';
  let logSig = '';
  let modalSig = '';
  let overSig = '';
  let bankAmount = 5000;
  let lastMap: HudMap | null = null;
  let dotsSig = '';
  const mapDots = new Map<number, SVGCircleElement>();

  /** 右栏跟着「当前行动的那位」走；没人轮到时退回真人。 */
  function focusOf(players: HudPlayer[]): HudPlayer | null {
    return players.find((p) => p.current) ?? players.find((p) => p.human) ?? players[0] ?? null;
  }

  function updateChar(p: HudPlayer | null): void {
    if (!p) {
      charName.textContent = '—';
      charSub.textContent = '';
      return;
    }
    const sub = p.bankrupt ? '已破产' : p.ai ? (p.aiLabel ? `电脑·${p.aiLabel}` : '电脑') : '你';
    const sig = `${p.id}:${p.name}:${p.cash}:${p.deposit}:${p.assets}:${p.points}:${p.lands}:${p.bankrupt}:${p.god}`;
    if (sig === charSig) return;
    charSig = sig;
    if (charAvatar.dataset.who !== p.name) {
      charAvatar.dataset.who = p.name;
      charAvatar.style.borderColor = p.color;
      charAvatar.style.backgroundImage = p.avatar ? `url("${p.avatar}")` : '';
    }
    charName.textContent = p.name;
    charSub.textContent = p.god ? `${sub} · ${p.god}` : sub;
    cashValue.textContent = money(p.cash);
    depositValue.textContent = money(p.deposit);
    assetsValue.textContent = money(p.assets);
    pointsValue.textContent = String(p.points);
    charLands.textContent = `地产 ${p.lands} 块`;
    charPlace.textContent = p.current ? (p.human ? '轮到你' : '正在行动') : '';
  }

  /** 小地图只在几何或名单变化时重建；棋子点每帧挪。 */
  function paintMap(map: HudMap | null, players: HudPlayer[]): void {
    const roster = players.map((p) => `${p.id}:${p.avatar ?? ''}`).join(',');
    if (map === lastMap && roster === dotsSig) {
      placeDots(players);
      return;
    }
    lastMap = map;
    dotsSig = roster;
    clear(mapWrap);
    mapDots.clear();
    if (!map) return;
    const svg = svgElement('svg', {
      class: 'minimap',
      viewBox: `0 0 ${map.cols} ${map.rows}`,
      preserveAspectRatio: 'xMidYMid meet',
    });
    for (const l of map.lands) {
      const rect = svgElement('rect', {
        x: String(l.col),
        y: String(l.row),
        width: String(l.size),
        height: String(l.size),
        rx: '0.15',
        class: 'mm-land',
      });
      if (l.owner !== null) {
        const owner = players.find((p) => p.id === l.owner);
        rect.style.fill = owner ? owner.color : 'rgba(232, 237, 242, 0.5)';
        rect.style.fillOpacity = '0.45';
      }
      svg.appendChild(rect);
    }
    if (map.loop.length > 0) {
      const d = `${map.loop.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join(' ')} Z`;
      svg.appendChild(svgElement('path', { d, class: 'mm-loop' }));
    }
    for (const m of map.marks) {
      const dot = svgElement('circle', { cx: String(m.x), cy: String(m.y), r: '0.42', class: 'mm-mark' });
      dot.style.fill = TILE_MARK_COLOR[m.kind] ?? 'rgba(232, 237, 242, 0.5)';
      svg.appendChild(dot);
    }
    for (const p of players) {
      const dot = svgElement('circle', { r: '0.85', class: p.current ? 'mm-dot current' : 'mm-dot' });
      dot.style.fill = p.color;
      svg.appendChild(dot);
      mapDots.set(p.id, dot);
    }
    mapWrap.appendChild(svg);
    placeDots(players);
  }

  function placeDots(players: HudPlayer[]): void {
    const map = lastMap;
    if (!map) return;
    const n = Math.max(players.length, 1);
    players.forEach((p, i) => {
      const dot = mapDots.get(p.id);
      if (!dot) return;
      const at = map.loop[p.tile] ?? map.loop[0];
      if (!at) return;
      const angle = (i / n) * Math.PI * 2;
      const spread = players.length > 1 ? 0.42 : 0;
      dot.setAttribute('cx', String(at[0] + Math.cos(angle) * spread));
      dot.setAttribute('cy', String(at[1] + Math.sin(angle) * spread));
      dot.classList.toggle('current', p.current);
    });
  }

  function renderModal(modal: HudModal | null): void {
    clear(modalLayer);
    modalLayer.classList.toggle('open', modal !== null);
    modalLayer.dataset.scene = modal === null ? '' : sceneOf(modal);
    if (!modal) return;
    const cardEl = el('div', 'modal-card');
    if (modal.kind === 'Buy') {
      cardEl.appendChild(el('div', 'modal-title', '是否购买此地？'));
      cardEl.appendChild(el('div', 'modal-land', modal.land));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('地价', money(modal.price)));
      rows.appendChild(row('你的现金', money(modal.cash)));
      cardEl.appendChild(rows);
      const actions = el('div', 'modal-actions');
      const buy = el('button', 'btn primary', '买下');
      buy.disabled = modal.cash < modal.price;
      buy.addEventListener('click', () => cb.onAnswer('Accept'));
      const skip = el('button', 'btn', '放弃');
      skip.addEventListener('click', () => cb.onAnswer('Decline'));
      actions.append(buy, skip);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Upgrade') {
      cardEl.appendChild(el('div', 'modal-title', '是否加盖？'));
      cardEl.appendChild(el('div', 'modal-land', modal.land));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('当前', levelLabel(modal.level)));
      rows.appendChild(row('加盖费用', money(modal.cost)));
      rows.appendChild(row('你的现金', money(modal.cash)));
      cardEl.appendChild(rows);
      const actions = el('div', 'modal-actions');
      const up = el('button', 'btn primary', '加盖');
      up.disabled = modal.cash < modal.cost;
      up.addEventListener('click', () => cb.onAnswer('Accept'));
      const skip = el('button', 'btn', '跳过');
      skip.addEventListener('click', () => cb.onAnswer('Decline'));
      actions.append(up, skip);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Build') {
      cardEl.appendChild(el('div', 'modal-title', modal.bless ? '天使赐福 · 免费立一座' : '建造设施'));
      cardEl.appendChild(el('div', 'modal-land', modal.land));
      const rows = el('div', 'modal-rows');
      if (!modal.bless) rows.appendChild(row('你的现金', money(modal.cash)));
      cardEl.appendChild(rows);
      const ops = el('div', 'modal-ops');
      for (const r of modal.rows) {
        const price = modal.bless ? '免费' : money(r.cost);
        const btn = el('button', 'btn small', `${r.label} · ${price}`);
        btn.disabled = r.why !== null;
        if (r.why) btn.title = r.why;
        btn.addEventListener('click', () => cb.onBuild(r.kind));
        ops.appendChild(btn);
      }
      cardEl.appendChild(ops);
      const actions = el('div', 'modal-actions');
      const done = el('button', 'btn primary', modal.bless ? '先不立' : '建好了');
      done.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(done);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Rent') {
      cardEl.appendChild(el('div', 'modal-title', '支付租金'));
      cardEl.appendChild(el('div', 'modal-land', modal.land));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('付给', modal.owner));
      rows.appendChild(row('租金', money(modal.amount)));
      cardEl.appendChild(rows);
      const actions = el('div', 'modal-actions');
      const ok = el('button', 'btn primary', '知道了');
      ok.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(ok);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Passive') {
      cardEl.appendChild(el('div', 'modal-title', modal.title));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('这一件', modal.row));
      if (modal.amount > 0) rows.appendChild(row('这一笔', money(modal.amount)));
      if (modal.card !== null) rows.appendChild(row('手上', `「${modal.card}」`));
      cardEl.appendChild(rows);
      const actions = el('div', 'modal-actions');
      if (modal.targets.length > 0) {
        const wrap = el('div', 'modal-ops');
        for (const t of modal.targets) {
          const btn = el('button', 'btn small', `嫁祸 ${t.name}`);
          btn.addEventListener('click', () => cb.onPassive({ kind: 'Shift', to: t.player }));
          wrap.appendChild(btn);
        }
        cardEl.appendChild(wrap);
      } else if (modal.card !== null) {
        const use = el('button', 'btn primary', `用「${modal.card}」`);
        use.addEventListener('click', () => cb.onPassive({ kind: 'Use' }));
        actions.appendChild(use);
      }
      const pass = el('button', 'btn', '算了');
      pass.addEventListener('click', () => cb.onPassive({ kind: 'Decline' }));
      actions.appendChild(pass);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Auction') {
      cardEl.appendChild(el('div', 'modal-title', `拍卖 · ${modal.land}`));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('来路', modal.by));
      if (modal.seller !== null) rows.appendChild(row('原主', modal.seller));
      rows.appendChild(row('起拍', money(modal.opening)));
      rows.appendChild(row('当前价', modal.leader === null ? '还没人出价' : money(modal.high)));
      rows.appendChild(
        row('领先', modal.leader === null ? '—' : modal.leader),
      );
      rows.appendChild(row('还在争', modal.fighting.join('、') || '—'));
      if (modal.out.length > 0) rows.appendChild(row('已放弃', modal.out.join('、')));
      if (modal.queued > 0) rows.appendChild(row('后面还排着', `${modal.queued} 块`));
      rows.appendChild(row('你的现金', money(modal.cash)));
      cardEl.appendChild(rows);
      const actions = el('div', 'modal-actions');
      const raise = el('button', 'btn primary', `加到 ${money(modal.needed)}`);
      raise.disabled = modal.why !== null;
      if (modal.why !== null) raise.title = modal.why;
      raise.addEventListener('click', () => cb.onAuction('Raise'));
      const pass = el('button', 'btn', '放弃');
      pass.addEventListener('click', () => cb.onAuction('Withdraw'));
      actions.append(raise, pass);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Magic') {
      cardEl.appendChild(el('div', 'modal-title', '魔法屋'));
      cardEl.appendChild(el('div', 'modal-sub', `女巫摇出的对象：「${modal.condition}」`));
      const rows = el('div', 'modal-rows');
      for (const spell of modal.spells) {
        const line = el('div', 'modal-row');
        const btn = el('button', 'btn small magic-spell', spell.label);
        btn.title = spell.desc;
        btn.addEventListener('click', () => cb.onMagic(spell.spell));
        line.appendChild(btn);
        line.appendChild(el('span', 'row-label', spell.desc));
        rows.appendChild(line);
      }
      cardEl.appendChild(rows);
      cardEl.appendChild(el('div', 'modal-sub', '她没说筛出了谁 —— 名单里也可能有你自己'));
      const actions = el('div', 'modal-actions');
      const done = el('button', 'btn primary', '离开');
      done.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(done);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Bail') {
      cardEl.appendChild(el('div', 'modal-title', `保释 · ${modal.place}`));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('保释费', `${modal.cost} 点券起`));
      rows.appendChild(row('你的点券', String(modal.points)));
      cardEl.appendChild(rows);
      const targets = el('div', 'modal-ops');
      for (const t of modal.targets) {
        const btn = el('button', 'btn small', `保释 ${t.name}（${t.cost} 点）`);
        btn.disabled = modal.points < t.cost;
        if (btn.disabled) btn.title = '点券不够';
        btn.addEventListener('click', () => cb.onBail(t.player));
        targets.appendChild(btn);
      }
      cardEl.appendChild(targets);
      const actions = el('div', 'modal-actions');
      const done = el('button', 'btn primary', '离开');
      done.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(done);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Lottery') {
      cardEl.appendChild(el('div', 'modal-title', '彩票中心'));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('奖池', money(modal.pot)));
      rows.appendChild(row('上期号码', modal.lastDraw === null ? '还没开过' : `${modal.lastDraw} 号`));
      rows.appendChild(row('一注', money(modal.price)));
      rows.appendChild(row('你的现金', money(modal.cash)));
      const mine = modal.rows.filter((c) => c.mine).map((c) => c.number);
      rows.appendChild(row('你的号', mine.length === 0 ? '还没买' : mine.join('、')));
      cardEl.appendChild(rows);
      const grid = el('div', 'lottery-grid');
      for (const cell of modal.rows) {
        const btn = el('button', 'btn tiny lottery-cell', cell.mine ? `✓${cell.number}` : String(cell.number));
        btn.disabled = cell.mine || cell.why !== null;
        if (cell.why) btn.title = cell.why;
        btn.addEventListener('click', () => cb.onBuyTicket(cell.number));
        grid.appendChild(btn);
      }
      cardEl.appendChild(grid);
      cardEl.appendChild(el('div', 'modal-sub', '独占号码：一个号被一人买走，别人就买不了；开出即一期结算'));
      const actions = el('div', 'modal-actions');
      const done = el('button', 'btn primary', '离开');
      done.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(done);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Bank') {
      const bank = modal.bank;
      cardEl.appendChild(el('div', 'modal-title', '银行柜台'));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('你的现金', money(bank.cash)));
      rows.appendChild(row('存款', money(bank.deposit)));
      rows.appendChild(row('贷款', money(bank.loan)));
      // 融资债与贷款分家：不占额度、不计息，挪用与兜底都记它
      rows.appendChild(row('融资债', money(bank.financing)));
      if (bank.rejected > 0) {
        rows.appendChild(row('拒绝往来', `剩 ${bank.rejected} 天（存取借还全停）`));
      }
      rows.appendChild(
        row(
          bank.lendingHalted > 0 ? '暂停放款' : '还可借',
          bank.lendingHalted > 0
            ? `暂停放款（剩 ${bank.lendingHalted} 天）`
            : money(Math.max(bank.maxLoan - bank.loan, 0)),
        ),
      );
      cardEl.appendChild(rows);
      const amountRow = el('div', 'modal-amount');
      amountRow.appendChild(el('span', 'row-label', '金额'));
      const input = el('input', 'num-input');
      input.type = 'number';
      input.min = '1';
      input.value = String(bankAmount);
      amountRow.appendChild(input);
      cardEl.appendChild(amountRow);
      const opsWrap = el('div', 'modal-ops');
      cardEl.appendChild(opsWrap);
      const ops: HTMLButtonElement[] = [];
      const addOp = (op: BankOp, label: string): void => {
        const btn = el('button', 'btn small', label);
        btn.addEventListener('click', () => cb.onBankOp(op, amountOf(input)));
        ops.push(btn);
        opsWrap.appendChild(btn);
      };
      addOp('Deposit', '存款');
      addOp('Withdraw', '取款');
      addOp('Borrow', '借款');
      addOp('Repay', '还款');
      const refresh = (): void => {
        const n = amountOf(input);
        const rejected = bank.rejected > 0;
        const halt = bank.lendingHalted > 0;
        const rejectWhy = `银行拒绝往来（剩 ${bank.rejected} 天）`;
        const haltWhy = `暂停放款（剩 ${bank.lendingHalted} 天）`;
        ops[0]!.disabled = rejected || n <= 0 || n > bank.cash;
        ops[0]!.title = rejected ? rejectWhy : '';
        ops[1]!.disabled = rejected || halt || n <= 0 || n > bank.deposit;
        ops[1]!.title = rejected ? rejectWhy : halt ? `${haltWhy}，只能存款` : '';
        ops[2]!.disabled = rejected || halt || n <= 0 || bank.loan + n > bank.maxLoan;
        ops[2]!.title = rejected ? rejectWhy : halt ? haltWhy : '';
        ops[3]!.disabled = rejected || n <= 0 || bank.loan <= 0 || n > bank.cash + bank.deposit;
        ops[3]!.title = rejected ? rejectWhy : '';
      };
      input.addEventListener('input', () => {
        bankAmount = amountOf(input);
        refresh();
      });
      refresh();
      // 融资（P10d②）：只有银行保险的董事长看得见这一节。整节只在有候选时出现 ——
      // 空着的一节读起来像坏了
      if (bank.financingCandidates.length > 0) {
        cardEl.appendChild(el('div', 'modal-sub', `融资（挪用储户存款，不计息）· 储备 ${money(bank.vault)}`));
        const fins = el('div', 'modal-ops');
        for (const c of bank.financingCandidates) {
          const btn = el('button', 'btn small', `从 ${c.name} 挪（存 ${money(c.deposit)}）`);
          const banned = bank.rejected > 0 || bank.lendingHalted > 0;
          btn.disabled = banned || c.deposit <= 0;
          if (btn.disabled) {
            btn.title =
              bank.rejected > 0
                ? `银行拒绝往来（剩 ${bank.rejected} 天）`
                : bank.lendingHalted > 0
                  ? `暂停放款（剩 ${bank.lendingHalted} 天）`
                  : '这位储户没有存款';
          }
          btn.addEventListener('click', () => cb.onFinancing(c.player, amountOf(input)));
          fins.appendChild(btn);
        }
        cardEl.appendChild(fins);
      }
      if (bank.plots.length === 0) {
        cardEl.appendChild(el('div', 'modal-sub', '你的地产：名下没有地块'));
      } else {
        cardEl.appendChild(el('div', 'modal-sub', '你的地产'));
        const plotRow = el('div', 'modal-ops');
        for (const p of bank.plots) {
          const btn = el(
            'button',
            'btn small',
            `${p.op === 'Take' ? '抵押' : '赎回'} ${p.name} ${money(p.amount)}`,
          );
          btn.disabled = p.why !== null;
          if (p.why) btn.title = p.why;
          btn.addEventListener('click', () => cb.onMortgage(p.land, p.op));
          plotRow.appendChild(btn);
        }
        cardEl.appendChild(plotRow);
      }
      const actions = el('div', 'modal-actions');
      const done = el('button', 'btn primary', '办完');
      done.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(done);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'Shop') {
      const shop = modal.shop;
      cardEl.appendChild(el('div', 'modal-title', '百货公司'));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('你的点券', String(shop.points)));
      rows.appendChild(row('回收价', `${shop.buybackPercent}%`));
      cardEl.appendChild(rows);

      const section = (
        title: string,
        list: ShopRow[],
        side: TradeSide,
        empty: string,
        onOp: (id: string, side: TradeSide) => void,
      ): void => {
        cardEl.appendChild(el('div', 'modal-sub', title));
        if (list.length === 0) {
          cardEl.appendChild(el('div', 'modal-sub', empty));
          return;
        }
        const wrap = el('div', 'shop-list');
        for (const it of list) {
          const box = el('div', 'shop-item');
          const info = el('div', 'shop-info');
          const name = el('div', 'shop-name');
          name.append(el('span', '', it.title), el('span', 'shop-price', `${it.price} 点券`));
          info.append(name, el('div', 'shop-desc', it.desc));
          const btn = el('button', 'btn small', side === 'Buy' ? '买' : '卖');
          btn.disabled = it.why !== null;
          if (it.why) btn.title = it.why;
          btn.addEventListener('click', () => onOp(it.id, side));
          box.append(info, btn);
          wrap.appendChild(box);
        }
        cardEl.appendChild(wrap);
      };

      section('卡片货架', shop.stock, 'Buy', '货架被买空了', cb.onShopOp);
      section('手里可以卖的卡', shop.held, 'Sell', '手里没有能卖的卡', cb.onShopOp);
      section('道具货架', shop.toolStock, 'Buy', '道具货架被买空了', (id, side) =>
        cb.onShopToolOp(id as ItemKind, side),
      );
      section('手里可以卖的道具', shop.toolHeld, 'Sell', '手里没有能卖的道具', (id, side) =>
        cb.onShopToolOp(id as ItemKind, side),
      );

      const actions = el('div', 'modal-actions');
      const done = el('button', 'btn primary', '离开');
      done.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(done);
      cardEl.appendChild(actions);
    } else if (modal.kind === 'RemoteBuild') {
      cardEl.appendChild(el('div', 'modal-title', '日产建设 · 远程加盖'));
      const rows = el('div', 'modal-rows');
      rows.appendChild(row('你的现金', money(modal.cash)));
      if (modal.chairman) rows.appendChild(row('董事长特权', '免价 · 一次两层'));
      cardEl.appendChild(rows);
      const ops = el('div', 'modal-ops');
      if (modal.rows.length === 0) {
        ops.appendChild(el('div', 'modal-sub', '名下还没有能加盖的地块'));
      }
      for (const r of modal.rows) {
        const price = modal.chairman ? '免费两层' : money(r.cost);
        const btn = el('button', 'btn small', `${r.name} ${levelLabel(r.level)} → ${price}`);
        btn.disabled = r.why !== null;
        if (r.why) btn.title = r.why;
        btn.addEventListener('click', () => cb.onRemoteUpgrade(r.land));
        ops.appendChild(btn);
      }
      cardEl.appendChild(ops);
      const actions = el('div', 'modal-actions');
      const done = el('button', 'btn primary', '先不建');
      done.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(done);
      cardEl.appendChild(actions);
    } else {
      cardEl.classList.add('card-modal');
      if (modal.card) {
        const face = el('img', 'card-face');
        face.src = `/assets/cards/${modal.card}.png`;
        face.alt = '';
        face.addEventListener('error', () => face.remove());
        cardEl.appendChild(face);
      }
      cardEl.appendChild(el('div', 'modal-title', '通知'));
      cardEl.appendChild(el('div', 'modal-land', modal.text));
      const actions = el('div', 'modal-actions');
      const ok = el('button', 'btn primary', '知道了');
      ok.addEventListener('click', () => cb.onAnswer('Acknowledge'));
      actions.appendChild(ok);
      cardEl.appendChild(actions);
    }
    modalLayer.appendChild(cardEl);
  }

  function renderOver(over: OverView | null): void {
    clear(overLayer);
    overLayer.classList.toggle('hidden', over === null);
    if (!over) return;
    const cardEl = el('div', 'over-card');

    const head = el('div', 'over-head');
    head.appendChild(el('div', 'over-title', '对局结算'));
    const meta = [`第 ${over.turn + 1} 回合`];
    if (over.date) meta.push(over.date);
    meta.push(`${over.rows.length} 人对局`, `物价 ${over.priceIndex.toFixed(3)}`);
    head.appendChild(el('div', 'over-sub', meta.join(' · ')));
    cardEl.appendChild(head);

    const banner = el('div', 'over-winner');
    banner.appendChild(el('div', 'over-crown', over.winner ? '冠军' : '对局结束'));
    const nameEl = el('div', 'over-winner-name', nz(over.winner, '无人胜出'));
    const winnerRow = over.rows.find((p) => p.id === over.winnerId);
    if (winnerRow) nameEl.style.color = winnerRow.color;
    banner.appendChild(nameEl);
    banner.appendChild(
      el('div', 'over-winner-sub', over.winner ? '成为最后的赢家' : '全员破产，无人胜出'),
    );
    cardEl.appendChild(banner);

    const table = el('div', 'over-table');
    const header = el('div', 'over-row over-row-head');
    for (const label of ['名次', '玩家', '总资产', '现金', '存款', '地产', '点券']) {
      header.appendChild(el('span', 'over-cell', label));
    }
    table.appendChild(header);

    over.rows.forEach((p, i) => {
      const row = el('div', 'over-row');
      if (p.id === over.winnerId) row.classList.add('champion');
      if (p.human) row.classList.add('human');
      if (p.bankrupt) row.classList.add('out');
      row.appendChild(el('span', 'over-cell over-rank', String(i + 1)));
      const who = el('span', 'over-cell over-who');
      const dot = el('span', 'over-dot');
      dot.style.background = p.color;
      who.appendChild(dot);
      who.appendChild(el('span', 'over-name', p.name));
      if (p.id === over.winnerId) who.appendChild(el('span', 'over-tag win', '冠军'));
      if (p.human) who.appendChild(el('span', 'over-tag', '你'));
      else if (p.ai) who.appendChild(el('span', 'over-tag', p.aiLabel ? `电脑·${p.aiLabel}` : '电脑'));
      if (p.bankrupt) who.appendChild(el('span', 'over-tag bad', '破产'));
      row.appendChild(who);
      row.appendChild(el('span', 'over-cell over-num', money(p.assets)));
      row.appendChild(el('span', 'over-cell over-num', money(p.cash)));
      row.appendChild(el('span', 'over-cell over-num', money(p.deposit)));
      row.appendChild(el('span', 'over-cell over-num', String(p.lands)));
      row.appendChild(el('span', 'over-cell over-num', String(p.points)));
      table.appendChild(row);
    });
    cardEl.appendChild(table);

    const actions = el('div', 'modal-actions over-actions');
    const again = el('button', 'btn primary', '再来一局');
    again.addEventListener('click', () => cb.onRestart());
    const menu = el('button', 'btn', '回主菜单');
    menu.addEventListener('click', () => cb.onMenu());
    actions.append(again, menu);
    cardEl.appendChild(actions);
    overLayer.appendChild(cardEl);
  }

  function update(state: HudState): void {
    turnChip.textContent = `第 ${state.turn + 1} 回合`;
    phaseChip.textContent = PHASE_LABEL[state.phase] ?? state.phase;
    indexChip.textContent = `物价 ${state.priceIndex.toFixed(3)}`;
    saveBtn.disabled = state.saveWhy !== null;
    saveBtn.title = state.saveWhy ?? '保存到本机（单槽位）';

    updateChar(focusOf(state.players));

    lowerCell.dataset.mode = state.lower;
    mapWrap.classList.toggle('hidden', state.lower !== 'map');
    dateWrap.classList.toggle('hidden', state.lower !== 'date');
    lowerTitle.textContent = state.lower === 'map' ? '小地图' : '今日';
    lowerDate.textContent = state.date ? `${state.date.text} ${state.date.weekday}` : '';
    if (state.date) {
      dateBig.textContent = state.date.text;
      dateSub.textContent = `${state.date.weekday} · 第 ${state.turn + 1} 回合`;
      marketBadge.textContent = state.date.market;
      marketBadge.classList.toggle('open', state.date.open);
      marketBadge.classList.toggle('halt', !state.date.open);
      marketBadge.title = state.date.why ?? '股市照常受理';
      indexBadge.textContent = `物价 ${state.priceIndex.toFixed(3)}`;
    }
    paintMap(state.map, state.players);

    const logJoined = state.log.join('\n');
    if (logJoined !== logSig) {
      logSig = logJoined;
      clear(logBox);
      for (const line of [...state.log].reverse()) logBox.appendChild(el('div', 'log-line', line));
    }

    diceBox.textContent = state.dice
      ? `${state.dice.faces.slice(0, state.dice.faces.length).join(' + ')} = ${state.dice.steps}`
      : '—';
    rollBtn.disabled = !state.canRoll;
    rollBtn.textContent = state.rollLabel;
    hint.textContent = state.hint;

    const cap = state.caption;
    captionBox.classList.toggle('hidden', cap === null);
    if (cap) {
      const csig = `${cap.name}\u0000${cap.line}\u0000${cap.event}`;
      if (csig !== captionSig) {
        captionSig = csig;
        captionEmoji.textContent = VOICE_EMOJI[cap.event] ?? '💬';
        captionName.textContent = cap.name;
        captionLine.textContent = cap.line;
      }
      placeCaption(cap.at);
    }

    const msig = state.modal ? JSON.stringify(state.modal) : '';
    if (msig !== modalSig) {
      modalSig = msig;
      renderModal(state.modal);
    }
    const osig = state.over ? JSON.stringify(state.over) : '';
    if (osig !== overSig) {
      overSig = osig;
      renderOver(state.over);
    }

    const dsig = state.debug ? state.debug.join('\n') : null;
    if (dsig !== debugSig) {
      debugSig = dsig;
      debugBox.classList.toggle('hidden', dsig === null);
      clear(debugBox);
      if (state.debug) {
        debugBox.appendChild(el('div', 'debug-head', '调试面板'));
        for (const line of state.debug) debugBox.appendChild(el('div', 'debug-line', line));
      }
    }

    renderMarket(state.market);
    renderHand(state.hand);
    renderItems(state.items);
    renderAtm(state.atm);
    arcade.render(state.arcade);
  }

  return { root, update, float };
}

const SVG_NS = 'http://www.w3.org/2000/svg';

type IconKind = 'market' | 'hand' | 'item' | 'save';

const ICON_PATHS: Record<IconKind, readonly string[]> = {
  market: ['M3 20h18', 'M6 20v-5', 'M11 20V9', 'M16 20v-7', 'M21 20V4'],
  hand: [
    'M6 3h8l4 4v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z',
    'M13 3v5h5',
    'M7.5 12h6',
    'M7.5 15.5h4',
  ],
  item: [
    'M4 8h16a1 1 0 0 1 1 1v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a1 1 0 0 1 1-1Z',
    'M9 8V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2',
    'M3 13h18',
  ],
  save: ['M5 3h11l3 3v15H5Z', 'M8 3v5h6V3', 'M8 21v-7h8v7'],
};

function iconButton(kind: IconKind, label: string): HTMLButtonElement {
  const btn = el('button', 'icon-btn');
  const svg = svgElement('svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.7',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  for (const d of ICON_PATHS[kind]) svg.appendChild(svgElement('path', { d }));
  btn.append(svg, el('span', 'icon-label', label));
  btn.title = label;
  return btn;
}

/** 右栏一行读数：返回那个随帧改字的 span。 */
function figureNode(parent: HTMLElement, label: string, tone: string): HTMLElement {
  const box = el('div', 'fig');
  box.appendChild(el('span', 'fig-label', label));
  const value = el('span', `fig-value ${tone}`);
  box.appendChild(value);
  parent.appendChild(box);
  return value;
}

function svgElement<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

/** 小地图上非土地格的颜色（与场景里的圆盘图标大致同色系）。 */
const TILE_MARK_COLOR: Record<string, string> = {
  bank: '#e0b53f',
  stock: '#58b58a',
  fate: '#a980e8',
  card: '#5aa7e8',
  coupon: '#e8d45a',
  shop: '#6fc48a',
  arcade: '#e8994f',
  lottery: '#e86f9c',
  magic: '#b07ce0',
  news: '#d8c27a',
  company: '#54b8b0',
  jail: '#d06a6a',
  hospital: '#d08a8a',
  god_deity: '#c8a0f0',
  transport: '#8fa0ad',
  neutral: '#8b98a4',
};

function row(label: string, value: string): HTMLElement {
  const r = el('div', 'modal-row');
  r.appendChild(el('span', 'row-label', label));
  r.appendChild(el('span', 'row-value', value));
  return r;
}

/** 模态背后的地点底图键；没有对应素材的模态返回空串（保持素色遮罩）。 */
function sceneOf(modal: HudModal): string {
  switch (modal.kind) {
    case 'Bank':
      return 'bank';
    case 'Lottery':
    case 'Auction':
    case 'Shop':
      return 'shop';
    case 'Bail':
      return modal.place === '医院' ? 'hospital' : modal.place === '国外' ? 'travel' : 'jail';
    default:
      return '';
  }
}

function nz(text: string | null, fallback: string): string {
  return text ?? fallback;
}

/** 头像：待机横条的第一格（8 格铺满一条，按背景缩放取最左一格）。 */
function avatarNode(c: CharacterOption): HTMLElement {
  const node = el('span', 'avatar');
  node.style.borderColor = c.color;
  if (c.avatar) {
    node.style.backgroundImage = `url("${c.avatar}")`;
    node.style.backgroundSize = '800% 100%';
    node.style.backgroundPosition = '0% 0%';
  }
  return node;
}

/** 金额输入框读一个正整数；空、NaN、非正一律当 0（按钮随之灰掉）。 */
function amountOf(input: HTMLInputElement): number {
  const n = Number.parseInt(input.value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function levelLabel(level: number): string {
  return level <= 0 ? '空地' : `建筑 Lv${level}`;
}

export function colorOf(rgb: readonly number[]): string {
  return cssColor(rgb);
}
