export const FOCUS_SOUND_OPTIONS = Object.freeze([
  Object.freeze({ value: 'glass', label: '玻璃轻响' }),
  Object.freeze({ value: 'droplet', label: '水滴双音' }),
  Object.freeze({ value: 'soft-gong', label: '柔和余韵' }),
] as const);

export type FocusSoundName = (typeof FOCUS_SOUND_OPTIONS)[number]['value'];

interface AudioParamLike {
  value: number;
  cancelScheduledValues: (startTime: number) => void;
  setValueAtTime: (value: number, startTime: number) => void;
  linearRampToValueAtTime: (value: number, endTime: number) => void;
  exponentialRampToValueAtTime: (value: number, endTime: number) => void;
}

interface AudioNodeLike {
  connect: (destination: AudioNodeLike) => AudioNodeLike | void;
}

interface OscillatorLike extends AudioNodeLike {
  type: OscillatorType;
  frequency: AudioParamLike;
  start: (when?: number) => void;
  stop: (when?: number) => void;
}

interface GainLike extends AudioNodeLike {
  gain: AudioParamLike;
}

export interface FocusAudioContextLike {
  currentTime: number;
  destination: AudioNodeLike;
  state: string;
  createOscillator: () => OscillatorLike;
  createGain: () => GainLike;
  resume: () => Promise<void>;
  close?: () => Promise<void>;
}

export type FocusAudioContextFactory = () => FocusAudioContextLike;

type Tone = {
  frequency: number;
  offset: number;
  duration: number;
  peak: number;
  oscillator: OscillatorType;
};

const SOUND_TONES: Readonly<Record<FocusSoundName, readonly Tone[]>> = Object.freeze({
  glass: Object.freeze([
    Object.freeze({ frequency: 880, offset: 0, duration: 0.48, peak: 0.18, oscillator: 'sine' }),
    Object.freeze({ frequency: 1320, offset: 0.09, duration: 0.58, peak: 0.12, oscillator: 'sine' }),
  ]),
  droplet: Object.freeze([
    Object.freeze({ frequency: 659.25, offset: 0, duration: 0.24, peak: 0.15, oscillator: 'sine' }),
    Object.freeze({ frequency: 987.77, offset: 0.22, duration: 0.34, peak: 0.13, oscillator: 'sine' }),
  ]),
  'soft-gong': Object.freeze([
    Object.freeze({ frequency: 440, offset: 0, duration: 0.9, peak: 0.13, oscillator: 'triangle' }),
    Object.freeze({ frequency: 660, offset: 0.04, duration: 1.05, peak: 0.07, oscillator: 'sine' }),
  ]),
});

function browserAudioContextFactory(): FocusAudioContextLike {
  const AudioContextConstructor = window.AudioContext
    ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextConstructor) throw new Error('Web Audio unavailable');
  return new AudioContextConstructor() as unknown as FocusAudioContextLike;
}

export function isFocusSoundName(value: unknown): value is FocusSoundName {
  return FOCUS_SOUND_OPTIONS.some((option) => option.value === value);
}

export function clampFocusVolume(value: unknown, fallback = 0.35): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : fallback;
}

export class FocusAudioController {
  private context: FocusAudioContextLike | null = null;
  private unlocking: Promise<boolean> | null = null;
  private destroyed = false;
  private readonly createContext: FocusAudioContextFactory;

  constructor(createContext: FocusAudioContextFactory = browserAudioContextFactory) {
    this.createContext = createContext;
  }

  async unlock(): Promise<boolean> {
    if (this.destroyed) return false;
    if (this.context?.state === 'running') return true;
    if (this.unlocking) return this.unlocking;
    this.unlocking = (async () => {
      try {
        this.context ??= this.createContext();
        if (this.context.state !== 'running') await this.context.resume();
        return this.context.state === 'running';
      } catch {
        return false;
      } finally {
        this.unlocking = null;
      }
    })();
    return this.unlocking;
  }

  async play(sound: FocusSoundName, volume: number): Promise<boolean> {
    if (!await this.unlock()) return false;
    const context = this.context;
    if (!context || this.destroyed) return false;
    try {
      const safeVolume = clampFocusVolume(volume);
      const startAt = context.currentTime + 0.015;
      for (const tone of SOUND_TONES[sound]) {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const toneStart = startAt + tone.offset;
        const toneEnd = toneStart + tone.duration;
        oscillator.type = tone.oscillator;
        oscillator.frequency.setValueAtTime(tone.frequency, toneStart);
        gain.gain.cancelScheduledValues(toneStart);
        gain.gain.setValueAtTime(0.0001, toneStart);
        gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, tone.peak * safeVolume), toneStart + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, toneEnd);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(toneStart);
        oscillator.stop(toneEnd + 0.02);
      }
      return true;
    } catch {
      return false;
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    const context = this.context;
    this.context = null;
    if (context?.close) {
      try { await context.close(); } catch {}
    }
  }
}
