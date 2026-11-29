/** 游乐场三款小游戏（game_app/src/ui/minigame.rs 的 DOM 版）：规则层只管定价与发窗口。 */
import { ChaCha8 } from '../core/rng';
import { MINIGAME_LABEL } from '../core/game/minigame';
import type { MinigameKind } from '../core/game/rules';
import { clear, el } from './dom';

export interface MinigameView {
  game: MinigameKind;
  /** 布局种子（十进制字符串，模板签名与 JSON 里都不出现 bigint）。 */
  seed: string;
  best: number;
  perfect: number;
  perScore: number;
}

export interface MinigameCallbacks {
  /** 玩完把成绩报给规则层（awarded = true）。 */
  onFinish(score: number): void;
  /** 不玩了 / 空手离开。 */
  onLeave(): void;
}

const PLAY_SECONDS = 25;
const DIG_TREASURES = 6;
const DIG_CHANCES = 8;

export function createMinigameLayer(cb: MinigameCallbacks): {
  root: HTMLElement;
  render(view: MinigameView | null): void;
} {
  const root = el('div', 'minigame-layer hidden');
  const cardEl = el('div', 'minigame-card');
  root.appendChild(cardEl);

  let sig = '';
  let stop: (() => void) | null = null;

  function teardown(): void {
    if (stop) stop();
    stop = null;
    clear(cardEl);
  }

  function render(view: MinigameView | null): void {
    const next = view ? `${view.game}:${view.seed}` : '';
    if (next === sig) return;
    sig = next;
    teardown();
    root.classList.toggle('hidden', view === null);
    if (!view) return;

    const head = el('div', 'minigame-head');
    const titles = el('div');
    titles.appendChild(el('div', 'minigame-title', `${MINIGAME_LABEL[view.game]} · 游乐场`));
    titles.appendChild(el('div', 'minigame-note', `打满 ${view.best} 点券（每分 ${view.perScore}）`));
    head.appendChild(titles);
    const leave = el('button', 'btn minigame-leave', '不玩了');
    leave.addEventListener('click', () => cb.onLeave());
    head.appendChild(leave);
    cardEl.appendChild(head);

    const status = el('div', 'minigame-status');
    const timerEl = el('span', 'mg-timer', '');
    const scoreEl = el('span', 'mg-score', '');
    status.append(timerEl, scoreEl);
    cardEl.appendChild(status);

    const body = el('div', 'minigame-body');
    cardEl.appendChild(body);

    const show = (score: number): void => {
      scoreEl.textContent = `得分 ${score}`;
    };

    if (view.game === 'pop_balloons') {
      stop = playBalloons(body, status, timerEl, show, cardEl, view, cb);
    } else if (view.game === 'catch_treasure') {
      stop = playCatch(body, status, timerEl, show, cardEl, view, cb);
    } else {
      stop = playDig(body, status, timerEl, show, cardEl, view, cb);
    }
  }

  return { root, render };
}

/** 一局结束：成绩页顶掉玩法区，等「收下」把数报上去。 */
function resultPage(
  cardEl: HTMLElement,
  body: HTMLElement,
  status: HTMLElement,
  view: MinigameView,
  score: number,
  cb: MinigameCallbacks,
): void {
  clear(body);
  status.classList.add('hidden');
  const leave = cardEl.querySelector('.minigame-leave');
  leave?.classList.add('hidden');
  const kept = Math.min(score, view.perfect);
  const points = kept * view.perScore;
  const done = el('div', 'minigame-result');
  done.appendChild(el('div', 'minigame-score', `得分 ${score}`));
  done.appendChild(el('div', 'dim', points > 0 ? `换 ${points} 点券` : '这一局没有换成点券'));
  const take = el('button', 'btn primary', '收下');
  take.addEventListener('click', () => cb.onFinish(score));
  done.appendChild(take);
  body.appendChild(done);
}

/** 倒计时：归零时回调；返回停止句柄。 */
function countdown(timerEl: HTMLElement, seconds: number, onEnd: () => void): () => void {
  let left = seconds;
  timerEl.textContent = `剩 ${left} 秒`;
  const timer = setInterval(() => {
    left -= 1;
    timerEl.textContent = `剩 ${Math.max(left, 0)} 秒`;
    if (left <= 0) {
      clearInterval(timer);
      onEnd();
    }
  }, 1000);
  return () => clearInterval(timer);
}

function playBalloons(
  body: HTMLElement,
  status: HTMLElement,
  timerEl: HTMLElement,
  show: (score: number) => void,
  cardEl: HTMLElement,
  view: MinigameView,
  cb: MinigameCallbacks,
): () => void {
  const area = el('div', 'arcade-area balloon-area');
  body.appendChild(area);
  let score = 0;
  let over = false;
  show(score);

  const rng = new ChaCha8(BigInt(view.seed) ^ 0x9a1bn);
  const spawn = setInterval(() => {
    if (over) return;
    const balloon = el('button', 'balloon', '🎈');
    balloon.style.left = `${5 + rng.randomRange(0, 85)}%`;
    balloon.style.animationDuration = `${2200 + rng.randomRange(0, 900)}ms`;
    balloon.addEventListener('click', () => {
      if (over) return;
      score += 1;
      balloon.remove();
      show(score);
    });
    balloon.addEventListener('animationend', () => balloon.remove());
    area.appendChild(balloon);
  }, 550);

  const timer = countdown(timerEl, PLAY_SECONDS, () => {
    over = true;
    clearInterval(spawn);
    resultPage(cardEl, body, status, view, score, cb);
  });
  return () => {
    over = true;
    clearInterval(spawn);
    timer();
  };
}

function playCatch(
  body: HTMLElement,
  status: HTMLElement,
  timerEl: HTMLElement,
  show: (score: number) => void,
  cardEl: HTMLElement,
  view: MinigameView,
  cb: MinigameCallbacks,
): () => void {
  const area = el('div', 'arcade-area catch-area');
  body.appendChild(area);
  const basket = el('div', 'basket', '🧺');
  basket.style.left = '50%';
  area.appendChild(basket);

  let score = 0;
  let over = false;
  let basketX = 50;
  show(score);

  const move = (clientX: number): void => {
    const rect = area.getBoundingClientRect();
    if (rect.width <= 0) return;
    basketX = Math.min(95, Math.max(5, ((clientX - rect.left) / rect.width) * 100));
    basket.style.left = `${basketX}%`;
  };
  const onMove = (ev: MouseEvent): void => move(ev.clientX);
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'ArrowLeft') basketX = Math.max(5, basketX - 6);
    else if (ev.key === 'ArrowRight') basketX = Math.min(95, basketX + 6);
    else return;
    basket.style.left = `${basketX}%`;
  };
  area.addEventListener('mousemove', onMove);
  window.addEventListener('keydown', onKey);

  const rng = new ChaCha8(BigInt(view.seed) ^ 0xca7cn);
  const spawn = setInterval(() => {
    if (over) return;
    const treasure = rng.randomRange(0, 9) < 8;
    const item = el('div', `falling ${treasure ? 'treasure' : 'rock'}`, treasure ? '💰' : '🪨');
    const x = 5 + rng.randomRange(0, 85);
    item.style.left = `${x}%`;
    item.style.animationDuration = '2000ms';
    item.addEventListener('animationend', () => {
      item.remove();
      if (over) return;
      if (Math.abs(x - basketX) <= 9) {
        if (treasure) score += 1;
        else score = Math.max(0, score - 1);
        show(score);
      }
    });
    area.appendChild(item);
  }, 700);

  const timer = countdown(timerEl, PLAY_SECONDS, () => {
    over = true;
    clearInterval(spawn);
    resultPage(cardEl, body, status, view, score, cb);
  });
  return () => {
    over = true;
    clearInterval(spawn);
    timer();
    area.removeEventListener('mousemove', onMove);
    window.removeEventListener('keydown', onKey);
  };
}

function playDig(
  body: HTMLElement,
  status: HTMLElement,
  timerEl: HTMLElement,
  show: (score: number) => void,
  cardEl: HTMLElement,
  view: MinigameView,
  cb: MinigameCallbacks,
): () => void {
  // 布局从规则层发下来的种子展开（表现层自己开流，不碰 core 的随机）
  const rng = new ChaCha8(BigInt(view.seed) ^ 0xd16n);
  const cells = [...Array(16).keys()];
  for (let i = cells.length - 1; i >= 1; i--) {
    const j = rng.randomRange(0, i);
    const tmp = cells[i]!;
    cells[i] = cells[j]!;
    cells[j] = tmp;
  }
  const holes = new Set(cells.slice(0, DIG_TREASURES));

  let score = 0;
  let digs = 0;
  let over = false;
  const shown = (): void => {
    timerEl.textContent = `剩 ${DIG_CHANCES - digs} 铲`;
    show(score);
  };
  shown();

  const grid = el('div', 'dig-grid');
  body.appendChild(grid);

  for (let i = 0; i < 16; i++) {
    const btn = el('button', 'dig-cell', '🌨');
    btn.addEventListener('click', () => {
      if (over || btn.dataset['done'] === '1') return;
      btn.dataset['done'] = '1';
      digs += 1;
      const hit = holes.has(i);
      if (hit) score += 1;
      btn.textContent = hit ? '💎' : '🕳';
      btn.classList.add(hit ? 'hit' : 'miss');
      shown();
      if (score === DIG_TREASURES || digs === DIG_CHANCES) {
        over = true;
        resultPage(cardEl, body, status, view, score, cb);
      }
    });
    grid.appendChild(btn);
  }
  return () => {
    over = true;
  };
}
