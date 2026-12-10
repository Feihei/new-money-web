/** 音频总线：BGM 流式播放、SFX 用 WebAudio 合成、语音按事件排队。 */
import { gainOf, type Volumes } from './volumes';

export type SfxKey =
  | 'ui_click'
  | 'ui_hover'
  | 'ui_confirm'
  | 'ui_cancel'
  | 'ui_error'
  | 'dice_roll'
  | 'coin_gain'
  | 'coin_loss'
  | 'land_place'
  | 'item_place'
  | 'card_play'
  | 'fate'
  | 'jail'
  | 'monopoly'
  | 'bankrupt';

export type VoiceEvent =
  | 'enter'
  | 'cash_big_gain'
  | 'cash_big_loss'
  | 'monopoly'
  | 'detained'
  | 'fate_gain'
  | 'fate_loss'
  | 'item_frame'
  | 'item_turn'
  | 'item_stay'
  | 'item_turtle'
  | 'mine'
  | 'framed'
  | 'bankrupt'
  | 'win';

export type EventTrack = 'market' | 'fortune' | 'night' | 'chase' | 'fiesta';

export type BgmScene =
  | { kind: 'none' }
  | { kind: 'menu' }
  | { kind: 'world' }
  | { kind: 'event'; track: EventTrack }
  | { kind: 'win' };

const WORLD_TRACKS: readonly string[] = [
  'bgm_02_town',
  'bgm_05_fiesta',
  'bgm_09_catchy',
  'bgm_10_candy',
  'bgm_11_simple',
];

const EVENT_TRACKS: Record<EventTrack, string> = {
  market: 'bgm_03_market',
  fortune: 'bgm_07_fortune',
  night: 'bgm_06_night',
  chase: 'bgm_08_chase',
  fiesta: 'bgm_05_fiesta',
};

interface VoiceRequest {
  key: string;
  event: VoiceEvent;
  /** 说话的人（场景里的棋子实体）；只给镜头与字幕用，音频本体不读它。 */
  speaker: number | null;
  name: string;
  text: string;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private sfxGain: GainNode | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private levels: Volumes = { bgm: 2, sfx: 3, voice: 4 };
  private unlocked = false;
  private hidden = false;
  private bgm: HTMLAudioElement | null = null;
  private scene: BgmScene = { kind: 'none' };
  private worldIndex = 0;
  private voice: HTMLAudioElement | null = null;
  private voiceQueue: VoiceRequest[] = [];
  private voiceCurrent: VoiceRequest | null = null;
  private voicePlaying = false;
  private missingVoice = new Set<string>();
  private lastSfx = new Map<SfxKey, number>();

  unlock(): void {
    if (this.unlocked) {
      if (this.ctx?.state === 'suspended') void this.ctx.resume();
      this.applyBgm();
      this.pumpVoice();
      return;
    }
    this.unlocked = true;
    try {
      const ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (ctor) {
        this.ctx = new ctor();
        this.sfxGain = this.ctx.createGain();
        this.sfxGain.connect(this.ctx.destination);
        this.applyLevels();
      }
    } catch {
      this.ctx = null;
      this.sfxGain = null;
    }
    this.applyBgm();
    this.pumpVoice();
  }

  setLevels(levels: Volumes): void {
    this.levels = levels;
    this.applyLevels();
  }

  setScene(scene: BgmScene): void {
    if (sameScene(this.scene, scene)) return;
    const wasWorld = this.scene.kind === 'world';
    this.scene = scene;
    if (scene.kind === 'world' && !wasWorld) this.worldIndex = 0;
    this.applyBgm();
  }

  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    this.applyBgm();
  }

  get voiceBusy(): boolean {
    return this.voicePlaying;
  }

  /** 台词队列里还有东西要念（正在念的 + 排队的）：表现层拿它按回合机。 */
  get voicePending(): boolean {
    // 还没解锁就没人念得出声，此时按闸只会让回合机永远停住。
    return this.unlocked && (this.voicePlaying || this.voiceQueue.length > 0);
  }

  /** 此刻正在念的那一句；字幕与镜头焦点都读它，念完立刻为 null。 */
  get speaking(): { speaker: number | null; name: string; text: string } | null {
    const line = this.voiceCurrent;
    if (!line) return null;
    return { speaker: line.speaker, name: line.name, text: line.text };
  }

  playSfx(key: SfxKey): void {
    if (!this.unlocked) this.unlock();
    const ctx = this.ctx;
    const out = this.sfxGain;
    if (!ctx || !out) return;
    if (ctx.state === 'suspended') void ctx.resume();
    const now = typeof performance === 'undefined' ? Date.now() : performance.now();
    const last = this.lastSfx.get(key) ?? -1000;
    if (now - last < 45) return;
    this.lastSfx.set(key, now);
    this.renderSfx(key, ctx, out);
  }

  say(
    key: string | null | undefined,
    event: VoiceEvent,
    speaker: number | null = null,
    name = '',
    text = '',
  ): void {
    if (!key) return;
    const full = `${key}/${event}`;
    if (this.missingVoice.has(full)) return;
    if (this.voiceQueue.length >= 8) return;
    this.voiceQueue.push({ key, event, speaker, name, text });
    this.pumpVoice();
  }

  /** 单击打断当前这一条；队列里排着的下一句接着放。 */
  skipVoice(): void {
    if (!this.voicePlaying) return;
    const el = this.voice;
    if (el) {
      el.onended = null;
      el.onerror = null;
      el.pause();
    }
    this.voicePlaying = false;
    this.voiceCurrent = null;
    this.pumpVoice();
  }

  private pumpVoice(): void {
    if (this.voicePlaying || !this.unlocked) return;
    const next = this.voiceQueue.shift();
    if (!next) {
      this.voiceCurrent = null;
      return;
    }
    this.voicePlaying = true;
    this.voiceCurrent = next;
    const el = this.voice ?? new Audio();
    this.voice = el;
    el.onended = null;
    el.onerror = null;
    el.src = `/assets/audio/voice/${next.key}/${next.event}.ogg`;
    el.volume = gainOf(this.levels.voice);
    el.onended = () => {
      this.voicePlaying = false;
      this.voiceCurrent = null;
      this.pumpVoice();
    };
    el.onerror = () => {
      this.missingVoice.add(`${next.key}/${next.event}`);
      this.voicePlaying = false;
      this.voiceCurrent = null;
      this.pumpVoice();
    };
    void el.play().catch(() => {
      // 起播被拒（自动播放策略）不能让队列把回合机闸死：跳过这一条，接着试下一条。
      this.voicePlaying = false;
      this.voiceCurrent = null;
      this.pumpVoice();
    });
  }

  private applyLevels(): void {
    if (this.sfxGain && this.ctx) {
      this.sfxGain.gain.setValueAtTime(gainOf(this.levels.sfx), this.ctx.currentTime);
    }
    if (this.bgm) this.bgm.volume = gainOf(this.levels.bgm);
    if (this.voice) this.voice.volume = gainOf(this.levels.voice);
  }

  private trackName(): string | null {
    switch (this.scene.kind) {
      case 'none':
        return null;
      case 'menu':
        return 'bgm_01_menu';
      case 'win':
        return 'bgm_04_win';
      case 'event':
        return EVENT_TRACKS[this.scene.track];
      case 'world':
        return WORLD_TRACKS[this.worldIndex % WORLD_TRACKS.length]!;
    }
  }

  private applyBgm(): void {
    const track = this.trackName();
    if (!track || !this.unlocked || this.hidden) {
      this.bgm?.pause();
      return;
    }
    let el = this.bgm;
    if (!el) {
      el = new Audio();
      el.preload = 'auto';
      el.addEventListener('ended', () => this.onBgmEnded());
      this.bgm = el;
    }
    el.loop = this.scene.kind !== 'world';
    const src = `/assets/audio/bgm/${track}.ogg`;
    if (!el.src.endsWith(`${track}.ogg`)) {
      el.src = src;
      el.currentTime = 0;
      el.load();
    }
    el.volume = gainOf(this.levels.bgm);
    if (el.paused) void el.play().catch(() => {});
  }

  private onBgmEnded(): void {
    if (this.scene.kind !== 'world') return;
    this.worldIndex = (this.worldIndex + 1) % WORLD_TRACKS.length;
    this.applyBgm();
  }

  private noiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuf) return this.noiseBuf;
    const len = Math.floor(ctx.sampleRate);
    const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuf = buffer;
    return buffer;
  }

  private tone(
    ctx: AudioContext,
    out: GainNode,
    type: OscillatorType,
    from: number,
    to: number,
    dur: number,
    peak: number,
    delay = 0,
  ): void {
    const start = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(1, from), start);
    if (to !== from) osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), start + dur);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak), start + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    osc.connect(gain).connect(out);
    osc.start(start);
    osc.stop(start + dur + 0.02);
  }

  private noise(
    ctx: AudioContext,
    out: GainNode,
    dur: number,
    peak: number,
    filterType: BiquadFilterType,
    freq: number,
    q: number,
    delay = 0,
  ): void {
    const start = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer(ctx);
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.value = freq;
    filter.Q.value = q;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak), start + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    src.connect(filter).connect(gain).connect(out);
    src.start(start);
    src.stop(start + dur + 0.02);
  }

  private renderSfx(key: SfxKey, ctx: AudioContext, out: GainNode): void {
    switch (key) {
      case 'ui_click':
        this.tone(ctx, out, 'square', 900, 680, 0.05, 0.08);
        break;
      case 'ui_hover':
        this.tone(ctx, out, 'sine', 1400, 1400, 0.025, 0.035);
        break;
      case 'ui_confirm':
        this.tone(ctx, out, 'sine', 660, 660, 0.09, 0.12);
        this.tone(ctx, out, 'sine', 990, 990, 0.12, 0.1, 0.06);
        break;
      case 'ui_cancel':
        this.tone(ctx, out, 'triangle', 520, 330, 0.12, 0.1);
        break;
      case 'ui_error':
        this.tone(ctx, out, 'square', 200, 200, 0.08, 0.1);
        this.tone(ctx, out, 'square', 150, 150, 0.12, 0.09, 0.09);
        break;
      case 'dice_roll':
        this.noise(ctx, out, 0.35, 0.13, 'bandpass', 1300, 1.2);
        for (let i = 0; i < 5; i++) {
          this.tone(ctx, out, 'square', 180 + i * 20, 120, 0.03, 0.05, 0.04 + i * 0.055);
        }
        break;
      case 'coin_gain':
        this.tone(ctx, out, 'sine', 1318, 1318, 0.07, 0.09);
        this.tone(ctx, out, 'sine', 1760, 1760, 0.1, 0.08, 0.06);
        break;
      case 'coin_loss':
        this.tone(ctx, out, 'triangle', 520, 260, 0.18, 0.1);
        break;
      case 'land_place':
        this.tone(ctx, out, 'sine', 140, 60, 0.22, 0.2);
        this.noise(ctx, out, 0.1, 0.1, 'lowpass', 420, 0.8);
        break;
      case 'item_place':
        this.tone(ctx, out, 'sine', 880, 880, 0.06, 0.08);
        this.tone(ctx, out, 'square', 1320, 1320, 0.05, 0.05, 0.05);
        break;
      case 'card_play':
        this.noise(ctx, out, 0.18, 0.12, 'highpass', 2000, 0.7);
        break;
      case 'fate':
        [523, 659, 784, 1046].forEach((f, i) => this.tone(ctx, out, 'triangle', f, f, 0.12, 0.07, i * 0.07));
        break;
      case 'jail':
        this.tone(ctx, out, 'square', 110, 90, 0.35, 0.1);
        this.tone(ctx, out, 'square', 73, 60, 0.4, 0.08, 0.12);
        break;
      case 'monopoly':
        [440, 554, 659, 880].forEach((f, i) => this.tone(ctx, out, 'sine', f, f, 0.1, 0.09, i * 0.08));
        break;
      case 'bankrupt':
        this.tone(ctx, out, 'sawtooth', 300, 70, 0.7, 0.14);
        this.noise(ctx, out, 0.5, 0.08, 'lowpass', 300, 0.6, 0.1);
        break;
    }
  }
}

function sameScene(a: BgmScene, b: BgmScene): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind !== 'event' || b.kind !== 'event' || a.track === b.track;
}
