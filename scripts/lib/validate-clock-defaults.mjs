import { validateDefaultBackground } from './validate-immersive-backgrounds.mjs';

export const CLOCK_DEFAULT_FIELDS = Object.freeze([
  'defaultBackground',
  'showSeconds',
  'textTone',
  'overlayMode',
  'overlayPercent',
  'solidBackground',
]);

const TONES = new Set(['auto', 'light', 'dark']);
const OVERLAY_MODES = new Set(['auto', 'manual']);

const issue = (code, message, field) => ({ code, message, ...(field ? { field } : {}) });

export function validateClockDefaults(config, availableBackgroundPaths) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return [issue('invalid-config', 'Clock 默认设置必须是 JSON 对象。')];
  }
  const issues = [];
  const expected = new Set(CLOCK_DEFAULT_FIELDS);
  for (const field of Object.keys(config)) {
    if (!expected.has(field)) issues.push(issue('unknown-field', `Clock 默认设置包含未支持字段“${field}”。`, field));
  }
  for (const field of CLOCK_DEFAULT_FIELDS) {
    if (!Object.hasOwn(config, field)) issues.push(issue('missing-field', `Clock 默认设置缺少固定字段“${field}”。`, field));
  }
  if (Object.hasOwn(config, 'defaultBackground')) {
    issues.push(...validateDefaultBackground(config.defaultBackground, availableBackgroundPaths));
  }
  for (const field of ['showSeconds', 'solidBackground']) {
    if (Object.hasOwn(config, field) && typeof config[field] !== 'boolean') {
      issues.push(issue('invalid-boolean', `“${field}”必须是布尔值。`, field));
    }
  }
  if (Object.hasOwn(config, 'textTone') && !TONES.has(config.textTone)) {
    issues.push(issue('invalid-tone', '“文字明暗”必须是 auto、light、dark 之一。', 'textTone'));
  }
  if (Object.hasOwn(config, 'overlayMode') && !OVERLAY_MODES.has(config.overlayMode)) {
    issues.push(issue('invalid-overlay-mode', '“蒙层模式”必须是 auto 或 manual。', 'overlayMode'));
  }
  if (Object.hasOwn(config, 'overlayPercent')
      && (!Number.isInteger(config.overlayPercent) || config.overlayPercent < 0 || config.overlayPercent > 60)) {
    issues.push(issue('invalid-overlay-percent', '“蒙层强度”必须是 0–60 的整数百分比。', 'overlayPercent'));
  }
  return issues;
}
