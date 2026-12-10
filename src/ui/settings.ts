/** P15c 设置面板：五档行走速度、三条音量总线、右栏下格与调试面板开关。 */
import { SPEED_STEPS, type Settings, type SidePanel } from '../app/settings';
import { VOLUME_LABELS, type VolumeBus } from '../audio/volumes';
import { el } from './dom';

export interface SettingsCallbacks {
  onSpeed(seconds: number): void;
  onVolume(bus: VolumeBus, level: number): void;
  onSidePanel(panel: SidePanel): void;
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

  const volumeRows: readonly { bus: VolumeBus; label: string }[] = [
    { bus: 'bgm', label: '背景音乐' },
    { bus: 'sfx', label: '音效' },
    { bus: 'voice', label: '语音' },
  ];
  for (const row of volumeRows) {
    panel.appendChild(el('div', 'field-label', row.label));
    const volumeRow = el('div', 'count-row speed-row');
    VOLUME_LABELS.forEach((label, level) => {
      const current = settings.volumes[row.bus] === level;
      const btn = el('button', 'count-option', current ? `● ${label}` : label);
      if (current) btn.classList.add('selected');
      btn.addEventListener('click', () => cb.onVolume(row.bus, level));
      volumeRow.appendChild(btn);
    });
    panel.appendChild(volumeRow);
  }

  panel.appendChild(el('div', 'field-label', '对局右栏'));
  const sideRow = el('div', 'count-row speed-row');
  const sideOptions: readonly { value: SidePanel; label: string; title: string }[] = [
    { value: 'map', label: '小地图', title: '棋盘环线与四人的位置' },
    { value: 'date', label: '日期', title: '今天几月几号、星期与股市开休' },
  ];
  for (const opt of sideOptions) {
    const current = settings.sidePanel === opt.value;
    const btn = el('button', 'count-option', current ? `● ${opt.label}` : opt.label);
    if (current) btn.classList.add('selected');
    btn.title = opt.title;
    btn.addEventListener('click', () => cb.onSidePanel(opt.value));
    sideRow.appendChild(btn);
  }
  panel.appendChild(sideRow);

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
