import {
  readPreferenceRaw,
  removePreferenceRaw,
  type PreferenceStorage,
  writePreferenceRaw,
} from './local-preference-store.ts';
export type { PreferenceStorage } from './local-preference-store.ts';
import {
  isFocusSoundName, clampFocusVolume, type FocusSoundName,
  FOCUS_DURATION_MINUTES_MAX,
  FOCUS_DURATION_MINUTES_MIN,
  normalizeFocusPresetMinutes,
} from './focus-rules.ts';

export const IMMERSIVE_PREFERENCE_VERSION = 1 as const;
export const IMMERSIVE_PREFERENCES_KEY = 'rs-focus-prefs';
export const CLOCK_BACKGROUND_KEY = 'rs-bg-clock';
export const FOCUS_BACKGROUND_KEY = 'rs-bg-focus';
export const FOCUS_LOG_KEY = 'rs-focus-log';
export const BACKGROUND_PREFERENCE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type PreferenceTone = 'auto' | 'light' | 'dark';

export interface ClockPreferences {
  showSeconds: boolean;
  solidBackground: boolean;
  customCursor: boolean;
  textTone: PreferenceTone;
  overlayPercent: number | null;
  wakeLock: boolean;
}

export interface FocusPreferences {
  durationMinutes: number;
  presetMinutes: number[];
  sound: FocusSoundName;
  soundEnabled: boolean;
  volume: number;
  showSeconds: boolean;
  autoHideControls: boolean;
  breathingEnabled: boolean;
  solidBackground: boolean;
  customCursor: boolean;
  textTone: PreferenceTone;
  overlayPercent: number | null;
  wakeLock: boolean;
}

export interface ImmersivePreferences {
  version: typeof IMMERSIVE_PREFERENCE_VERSION;
  clock: ClockPreferences;
  focus: FocusPreferences;
}

export interface ImmersivePreferenceDefaults {
  clock: ClockPreferences;
  focus: FocusPreferences;
}

export interface BackgroundPreference {
  version: typeof IMMERSIVE_PREFERENCE_VERSION;
  id: string;
  savedAt: number;
}

export interface FocusLogEntry {
  startedAt: number;
  seconds: number;
}

export interface StoredFocusLog {
  version: typeof IMMERSIVE_PREFERENCE_VERSION;
  entries: FocusLogEntry[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

function safeTone(value: unknown, fallback: PreferenceTone): PreferenceTone {
  return value === 'light' || value === 'dark' || value === 'auto' ? value : fallback;
}

export function normalizeOverlayPercent(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  if (Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 60) return Number(value);
  return fallback;
}

function normalizeDuration(value: unknown, fallback: number): number {
  if (!Number.isInteger(value)) return fallback;
  return Number(value) >= FOCUS_DURATION_MINUTES_MIN && Number(value) <= FOCUS_DURATION_MINUTES_MAX
    ? Number(value)
    : fallback;
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizeClockPreferences(
  value: unknown,
  fallback: ClockPreferences,
): ClockPreferences {
  if (!isRecord(value)) return { ...fallback };
  return {
    showSeconds: normalizeBoolean(value.showSeconds, fallback.showSeconds),
    solidBackground: normalizeBoolean(value.solidBackground, fallback.solidBackground),
    customCursor: normalizeBoolean(value.customCursor, fallback.customCursor),
    textTone: safeTone(value.textTone, fallback.textTone),
    overlayPercent: normalizeOverlayPercent(value.overlayPercent, fallback.overlayPercent),
    wakeLock: normalizeBoolean(value.wakeLock, fallback.wakeLock),
  };
}

export function normalizeFocusPreferences(
  value: unknown,
  fallback: FocusPreferences,
): FocusPreferences {
  if (!isRecord(value)) return { ...fallback, presetMinutes: [...fallback.presetMinutes] };
  const presets = normalizeFocusPresetMinutes(Array.isArray(value.presetMinutes) ? value.presetMinutes : []);
  return {
    durationMinutes: normalizeDuration(value.durationMinutes, fallback.durationMinutes),
    presetMinutes: presets ?? [...fallback.presetMinutes],
    sound: isFocusSoundName(value.sound) ? value.sound : fallback.sound,
    soundEnabled: normalizeBoolean(value.soundEnabled, fallback.soundEnabled),
    volume: typeof value.volume === 'number' && Number.isFinite(value.volume)
      ? clampFocusVolume(value.volume, fallback.volume)
      : fallback.volume,
    showSeconds: normalizeBoolean(value.showSeconds, fallback.showSeconds),
    autoHideControls: normalizeBoolean(value.autoHideControls, fallback.autoHideControls),
    breathingEnabled: normalizeBoolean(value.breathingEnabled, fallback.breathingEnabled),
    solidBackground: normalizeBoolean(value.solidBackground, fallback.solidBackground),
    customCursor: normalizeBoolean(value.customCursor, fallback.customCursor),
    textTone: safeTone(value.textTone, fallback.textTone),
    overlayPercent: normalizeOverlayPercent(value.overlayPercent, fallback.overlayPercent),
    wakeLock: normalizeBoolean(value.wakeLock, fallback.wakeLock),
  };
}

function parseStoredFields(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (isRecord(parsed) && parsed.version === IMMERSIVE_PREFERENCE_VERSION) return parsed;
  } catch {
    // 旧版本或损坏数据使用页面默认设置。
  }
  return {};
}

export function parseImmersivePreferences(
  raw: string | null,
  defaults: ImmersivePreferenceDefaults,
): ImmersivePreferences {
  const stored = parseStoredFields(raw);
  return {
    version: IMMERSIVE_PREFERENCE_VERSION,
    clock: normalizeClockPreferences(stored.clock, defaults.clock),
    focus: normalizeFocusPreferences(stored.focus, defaults.focus),
  };
}

// 页面只解释自己的字段。每次修改重新读取存储，保留另一个工具及已有访客设置。
function pagePreferences<T extends ClockPreferences | FocusPreferences>(
  mode: 'clock' | 'focus',
  defaults: T,
  normalize: (value: unknown, fallback: T) => T,
  storage?: PreferenceStorage | null,
) {
  const read = () => parseStoredFields(readPreferenceRaw(IMMERSIVE_PREFERENCES_KEY, storage));
  const preferences = normalize(read()[mode], defaults);
  function persist(patch: Partial<T>): void {
    const stored = read();
    const previous = stored[mode];
    const fields = { ...(isRecord(previous) ? previous : {}), ...patch };
    const normalized = normalize(fields, defaults);
    const selected = Object.entries(normalized).filter(([key]) => Object.hasOwn(fields, key));
    stored.version = IMMERSIVE_PREFERENCE_VERSION;
    stored[mode] = Object.fromEntries(selected);
    writePreferenceRaw(IMMERSIVE_PREFERENCES_KEY, JSON.stringify(stored), storage);
  }
  return { preferences, persist };
}

export function clockPreferences(defaults: ClockPreferences, storage?: PreferenceStorage | null) {
  return pagePreferences('clock', defaults, normalizeClockPreferences, storage);
}

export function focusPreferences(defaults: FocusPreferences, storage?: PreferenceStorage | null) {
  return pagePreferences('focus', defaults, normalizeFocusPreferences, storage);
}

export function readBackgroundPreference(
  key: typeof CLOCK_BACKGROUND_KEY | typeof FOCUS_BACKGROUND_KEY,
  now = Date.now(),
  storage?: PreferenceStorage | null,
): BackgroundPreference | null {
  const raw = readPreferenceRaw(key, storage);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const valid = isRecord(parsed)
      && parsed.version === IMMERSIVE_PREFERENCE_VERSION
      && typeof parsed.id === 'string'
      && /^\/src\/assets\/bg\/[^/\\]+\.webp$/.test(parsed.id)
      && Number.isFinite(parsed.savedAt)
      && Number(parsed.savedAt) <= now
      && now - Number(parsed.savedAt) <= BACKGROUND_PREFERENCE_TTL_MS;
    if (!valid) {
      removePreferenceRaw(key, storage);
      return null;
    }
    return { version: IMMERSIVE_PREFERENCE_VERSION, id: parsed.id as string, savedAt: Number(parsed.savedAt) };
  } catch {
    removePreferenceRaw(key, storage);
    return null;
  }
}

export function saveBackgroundPreference(
  key: typeof CLOCK_BACKGROUND_KEY | typeof FOCUS_BACKGROUND_KEY,
  id: string,
  now = Date.now(),
  storage?: PreferenceStorage | null,
): boolean {
  if (!/^\/src\/assets\/bg\/[^/\\]+\.webp$/.test(id) || !Number.isFinite(now)) {
    removePreferenceRaw(key, storage);
    return false;
  }
  return writePreferenceRaw(key, JSON.stringify({ version: IMMERSIVE_PREFERENCE_VERSION, id, savedAt: now }), storage);
}

export function clearBackgroundPreference(
  key: typeof CLOCK_BACKGROUND_KEY | typeof FOCUS_BACKGROUND_KEY,
  storage?: PreferenceStorage | null,
): void {
  removePreferenceRaw(key, storage);
}

function localDayStart(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function parseFocusLog(raw: string | null, now = Date.now()): StoredFocusLog {
  const today = localDayStart(now);
  const fallback: StoredFocusLog = { version: IMMERSIVE_PREFERENCE_VERSION, entries: [] };
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== IMMERSIVE_PREFERENCE_VERSION || !Array.isArray(parsed.entries)) return fallback;
    const entries = parsed.entries
      .filter((entry): entry is Record<string, unknown> => isRecord(entry))
      .map((entry) => ({ startedAt: Number(entry.startedAt), seconds: Number(entry.seconds) }))
      .filter(({ startedAt, seconds }) => (
        Number.isFinite(startedAt)
        && Number.isInteger(seconds)
        && seconds > 0
        && seconds <= FOCUS_DURATION_MINUTES_MAX * 60
        && startedAt >= today
        && startedAt <= now
      ))
      .sort((a, b) => a.startedAt - b.startedAt)
      .filter((entry, index, entries) => (
        entries.findIndex((candidate) => (
          candidate.startedAt === entry.startedAt && candidate.seconds === entry.seconds
        )) === index
      ));
    return { version: IMMERSIVE_PREFERENCE_VERSION, entries };
  } catch {
    return fallback;
  }
}

export function readFocusLog(now = Date.now(), storage?: PreferenceStorage | null): StoredFocusLog {
  const parsed = parseFocusLog(readPreferenceRaw(FOCUS_LOG_KEY, storage), now);
  writePreferenceRaw(FOCUS_LOG_KEY, JSON.stringify(parsed), storage);
  return parsed;
}

export function saveFocusLog(log: StoredFocusLog, now = Date.now(), storage?: PreferenceStorage | null): boolean {
  const cleaned = parseFocusLog(JSON.stringify(log), now);
  return writePreferenceRaw(FOCUS_LOG_KEY, JSON.stringify(cleaned), storage);
}
