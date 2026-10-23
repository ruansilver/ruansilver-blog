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
