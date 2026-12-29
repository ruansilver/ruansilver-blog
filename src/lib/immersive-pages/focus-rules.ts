// Shared by the build guard and browser modules; no runtime side effects.
export const FOCUS_DURATION_MINUTES_MIN = 1;
export const FOCUS_DURATION_MINUTES_MAX = 720;
export const FOCUS_PRESET_COUNT_MAX = 8;

export const FOCUS_SOUND_OPTIONS = Object.freeze([
  Object.freeze({ value: 'glass', label: '玻璃轻响' }),
  Object.freeze({ value: 'droplet', label: '水滴双音' }),
  Object.freeze({ value: 'soft-gong', label: '柔和余韵' }),
] as const);

export const FOCUS_SOUND_NAMES = Object.freeze(FOCUS_SOUND_OPTIONS.map(({ value }) => value));

export type FocusSoundName = (typeof FOCUS_SOUND_OPTIONS)[number]['value'];

export function isFocusSoundName(value: unknown): value is FocusSoundName {
  return FOCUS_SOUND_OPTIONS.some((option) => option.value === value);
}

export function clampFocusVolume(value: unknown, fallback = 0.35): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : fallback;
}

export function normalizeFocusPresetMinutes(values: readonly unknown[]): number[] | null {
  if (!Array.isArray(values) || values.length === 0 || values.length > FOCUS_PRESET_COUNT_MAX) {
    return null;
  }
  const parsed = values.map((value) => Number(value));
  if (parsed.some((value) => (
    !Number.isInteger(value)
    || value < FOCUS_DURATION_MINUTES_MIN
    || value > FOCUS_DURATION_MINUTES_MAX
  ))) return null;
  if (new Set(parsed).size !== parsed.length) return null;
  return [...parsed].sort((first, second) => first - second);
}
