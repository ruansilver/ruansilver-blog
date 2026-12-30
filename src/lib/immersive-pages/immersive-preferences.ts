import { hasPendingPreference, readPreferenceState, type PreferenceStorage } from './local-preference-store.ts';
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

function fields(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

type Mode = 'clock' | 'focus';

function syncPreferences(storage?: PreferenceStorage | null, change?: { mode: Mode; patch: Record<string, unknown> }) {
  const state = readPreferenceState(IMMERSIVE_PREFERENCES_KEY, storage);
  const stored = parseStoredFields(state.stored);
  if (!change && !state.pending) return stored;
  const changes = parseStoredFields(state.pending ?? null);
  changes.version = stored.version = IMMERSIVE_PREFERENCE_VERSION;
  if (change) changes[change.mode] = { ...fields(changes[change.mode]), ...change.patch };
  for (const mode of ['clock', 'focus'] as const) {
    if (changes[mode]) stored[mode] = { ...fields(stored[mode]), ...fields(changes[mode]) };
  }
  const saved = state.save(JSON.stringify(stored), JSON.stringify(changes));
  if (change && saved) retryOtherPreferences(IMMERSIVE_PREFERENCES_KEY, Date.now(), storage);
  return stored;
}

// 暂存的字段只来自此次 patch，不能把上次读取的整页设置带回去。
function pagePreferences<T extends ClockPreferences | FocusPreferences>(
  mode: Mode,
  defaults: T,
  normalize: (value: unknown, fallback: T) => T,
  storage?: PreferenceStorage | null,
) {
  const preferences = normalize(syncPreferences(storage)[mode], defaults);
  function persist(patch: Partial<T>): void {
    const normalized = normalize(patch, defaults);
    const selected = Object.entries(normalized).filter(([key]) => Object.hasOwn(patch, key));
    syncPreferences(storage, { mode, patch: Object.fromEntries(selected) });
  }
  return { preferences, persist };
}

export function clockPreferences(defaults: ClockPreferences, storage?: PreferenceStorage | null) {
  return pagePreferences('clock', defaults, normalizeClockPreferences, storage);
}

export function focusPreferences(defaults: FocusPreferences, storage?: PreferenceStorage | null) {
  return pagePreferences('focus', defaults, normalizeFocusPreferences, storage);
}

type BackgroundKey = typeof CLOCK_BACKGROUND_KEY | typeof FOCUS_BACKGROUND_KEY;

function parseBackground(raw: string | null, now: number): BackgroundPreference | null {
  const { id, savedAt } = parseStoredFields(raw);
  if (typeof id !== 'string' || !/^\/src\/assets\/bg\/[^/\\]+\.webp$/.test(id)
      || typeof savedAt !== 'number' || !Number.isFinite(savedAt)
      || savedAt > now || now - savedAt > BACKGROUND_PREFERENCE_TTL_MS) return null;
  return { version: IMMERSIVE_PREFERENCE_VERSION, id, savedAt };
}

export function readBackgroundPreference(
  key: BackgroundKey,
  now = Date.now(),
  storage?: PreferenceStorage | null,
): BackgroundPreference | null {
  const state = readPreferenceState(key, storage);
  const current = parseBackground(state.stored, now);
  const { clearedAt } = parseStoredFields(state.pending ?? null);
  if (typeof clearedAt === 'number' && (!current || clearedAt >= current.savedAt)) {
    state.save(null, state.pending);
    return null;
  }
  const pending = parseBackground(state.pending ?? null, now);
  if (state.pending && pending && (!current || pending.savedAt >= current.savedAt)) {
    state.save(state.pending, state.pending);
    return pending;
  }
  if (state.pending || (!current && state.stored !== null)) state.save(current ? state.stored : null);
  return current;
}

export function saveBackgroundPreference(
  key: BackgroundKey,
  id: string,
  now = Date.now(),
  storage?: PreferenceStorage | null,
): boolean {
  const value = JSON.stringify({ version: IMMERSIVE_PREFERENCE_VERSION, id, savedAt: now });
  if (!parseBackground(value, now)) {
    clearBackgroundPreference(key, storage);
    return false;
  }
  const saved = readPreferenceState(key, storage).save(value, value);
  if (saved) retryOtherPreferences(key, now, storage);
  return saved;
}

export function clearBackgroundPreference(key: BackgroundKey, storage?: PreferenceStorage | null): void {
  const now = Date.now();
  const removal = JSON.stringify({ version: IMMERSIVE_PREFERENCE_VERSION, clearedAt: now });
  if (readPreferenceState(key, storage).save(null, removal)) retryOtherPreferences(key, now, storage);
}

function localDayStart(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function normalizeFocusLog(entries: unknown[], now: number): StoredFocusLog {
  const today = localDayStart(now);
  const seen = new Set<string>();
  const result: FocusLogEntry[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.startedAt === 'object' || typeof entry.seconds === 'object') continue;
    const startedAt = Number(entry.startedAt);
    const seconds = Number(entry.seconds);
    if (!Number.isFinite(startedAt) || startedAt < today || startedAt > now
        || !Number.isInteger(seconds) || seconds <= 0 || seconds > FOCUS_DURATION_MINUTES_MAX * 60) continue;
    const key = startedAt + '/' + seconds;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ startedAt, seconds });
  }
  return { version: IMMERSIVE_PREFERENCE_VERSION, entries: result.sort((a, b) => a.startedAt - b.startedAt) };
}

export function parseFocusLog(raw: string | null, now = Date.now()): StoredFocusLog {
  const { entries } = parseStoredFields(raw);
  return normalizeFocusLog(Array.isArray(entries) ? entries : [], now);
}

// 只提交当前会话新增的时段。短重置也要重读最新日志，重试先前拒写的增量。
export function commitFocusEntries(
  entries: FocusLogEntry[],
  now = Date.now(),
  storage?: PreferenceStorage | null,
): StoredFocusLog {
  const state = readPreferenceState(FOCUS_LOG_KEY, storage);
  const stored = parseFocusLog(state.stored, now);
  const pending = parseFocusLog(state.pending ?? null, now);
  const changes = normalizeFocusLog([...pending.entries, ...entries], now);
  const log = normalizeFocusLog([...stored.entries, ...changes.entries], now);
  const value = !log.entries.length && state.stored === null ? null : JSON.stringify(log);
  const saved = state.save(value, changes.entries.length ? JSON.stringify(changes) : undefined);
  if (saved && entries.length) retryOtherPreferences(FOCUS_LOG_KEY, now, storage);
  return log;
}

export function readFocusLog(now = Date.now(), storage?: PreferenceStorage | null): StoredFocusLog {
  return commitFocusEntries([], now, storage);
}

// 任一键恢复保存时，按各键原有的过期和合并规则重试其余修改。
function retryOtherPreferences(savedKey: string, now: number, storage?: PreferenceStorage | null): void {
  if (savedKey !== IMMERSIVE_PREFERENCES_KEY && hasPendingPreference(IMMERSIVE_PREFERENCES_KEY)) syncPreferences(storage);
  if (savedKey !== FOCUS_LOG_KEY && hasPendingPreference(FOCUS_LOG_KEY)) readFocusLog(now, storage);
  for (const key of [CLOCK_BACKGROUND_KEY, FOCUS_BACKGROUND_KEY] as const) {
    if (key !== savedKey && hasPendingPreference(key)) readBackgroundPreference(key, now, storage);
  }
}
