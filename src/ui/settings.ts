/** P15c 设置面板：五档行走速度与调试面板开关。 */
import { SPEED_STEPS, type Settings } from '../app/settings';
import { el } from './dom';

export interface SettingsCallbacks {
  onSpeed(seconds: number): void;
  onToggleDebug(): void;
  onClose(): void;
}

export interface SettingsNotice {
  text: string;
  failed: boolean;
}

export function createSettings(
  settings: Settings,
  note: SettingsNotice | null,
  cb: SettingsCallbacks,
): HTMLElement {
  const root = el('div', 'screen menu');
  const panel = el('div', 'setup-panel settings-panel');

  panel.appendChild(el('div', 'panel-title', '设置'));
  panel.appendChild(el('div', 'field-label', '行走速度'));

  const speedRow = el('div', 'count-row speed-row');
  for (const step of SPEED_STEPS) {
    const current = step.seconds === settings.walkStepInterval;
    const btn = el('button', 'count-option', current ? `● ${step.label}` : step.label);
    if (current) btn.classList.add('selected');
    btn.title = step.seconds === 0 ? '落格不等待动画' : `每格 ${step.seconds.toFixed(2)} 秒`;
    btn.addEventListener('click', () => cb.onSpeed(step.seconds));
    speedRow.appendChild(btn);
  }
  panel.appendChild(speedRow);
  panel.appendChild(
    el(
      'div',
      'settings-note',
      settings.walkStepInterval === 0
        ? '瞬间落格 · 下一局开局起生效'
        : `每格 ${settings.walkStepInterval.toFixed(2)} 秒 · 下一局开局起生效`,
    ),
  );

  panel.appendChild(el('div', 'field-label', '调试面板（只读）'));
  const debugRow = el('div', 'settings-row');
  debugRow.appendChild(el('span', 'dim', '对局中显示回合、座次与每人读数'));
  const debugBtn = el('button', settings.debugPanel ? 'btn primary' : 'btn', settings.debugPanel ? '开' : '关');
  debugBtn.addEventListener('click', () => cb.onToggleDebug());
  debugRow.appendChild(debugBtn);
  panel.appendChild(debugRow);
  panel.appendChild(el('div', 'settings-note', '设置只在主菜单打开，下一局开局起按这里的开关显示'));

  if (note) {
    panel.appendChild(el('div', note.failed ? 'settings-status failed' : 'settings-status', note.text));
  }

  const actions = el('div', 'setup-actions');
  const close = el('button', 'btn', '返回');
  close.addEventListener('click', () => cb.onClose());
  actions.appendChild(close);
  panel.appendChild(actions);

  root.appendChild(panel);
  return root;
}
