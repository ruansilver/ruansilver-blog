import { validateDefaultBackground } from './validate-immersive-backgrounds.mjs';
import { FOCUS_DURATION_MINUTES_MIN, FOCUS_DURATION_MINUTES_MAX, FOCUS_PRESET_COUNT_MAX, FOCUS_SOUND_NAMES } from '../../src/lib/immersive-pages/focus-rules.ts';
export { FOCUS_DURATION_MINUTES_MIN, FOCUS_DURATION_MINUTES_MAX, FOCUS_PRESET_COUNT_MAX, FOCUS_SOUND_NAMES } from '../../src/lib/immersive-pages/focus-rules.ts';

export const FOCUS_DEFAULT_FIELDS = Object.freeze([
  'defaultBackground',
  'durationMinutes',
  'presetMinutes',
  'sound',
  'soundEnabled',
  'volume',
  'showSeconds',
  'autoHideControls',
  'breathingEnabled',
  'textTone',
  'overlayMode',
  'overlayPercent',
  'solidBackground',
]);

const TONES = new Set(['auto', 'light', 'dark']);
const OVERLAY_MODES = new Set(['auto', 'manual']);

const issue = (code, message, field) => ({ code, message, ...(field ? { field } : {}) });

function validateDuration(value, field, label) {
  if (!Number.isInteger(value)
      || value < FOCUS_DURATION_MINUTES_MIN
      || value > FOCUS_DURATION_MINUTES_MAX) {
    return issue(
      'invalid-duration',
      `“${label}”必须是 ${FOCUS_DURATION_MINUTES_MIN}–${FOCUS_DURATION_MINUTES_MAX} 的整数分钟。`,
      field,
    );
  }
  return null;
}

/**
 * 校验 Focus 管理员默认值。函数不读取文件系统，供构建守卫与临时夹具共用。
 */
export function validateFocusDefaults(config, availableBackgroundPaths) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return [issue('invalid-config', 'Focus 默认设置必须是 JSON 对象。')];
  }

  const issues = [];
  const expectedFields = new Set(FOCUS_DEFAULT_FIELDS);
  for (const field of Object.keys(config)) {
    if (!expectedFields.has(field)) {
      issues.push(issue('unknown-field', `Focus 默认设置包含未支持字段“${field}”。`, field));
    }
  }
  for (const field of FOCUS_DEFAULT_FIELDS) {
    if (!Object.hasOwn(config, field)) {
      issues.push(issue('missing-field', `Focus 默认设置缺少固定字段“${field}”。`, field));
    }
  }

  if (Object.hasOwn(config, 'defaultBackground')) {
    issues.push(...validateDefaultBackground(config.defaultBackground, availableBackgroundPaths));
  }
  if (Object.hasOwn(config, 'durationMinutes')) {
    const durationIssue = validateDuration(config.durationMinutes, 'durationMinutes', '当前时长');
    if (durationIssue) issues.push(durationIssue);
  }

  if (Object.hasOwn(config, 'presetMinutes')) {
    if (!Array.isArray(config.presetMinutes)
        || config.presetMinutes.length === 0
        || config.presetMinutes.length > FOCUS_PRESET_COUNT_MAX) {
      issues.push(issue(
        'invalid-presets',
        `“常用时长预设”必须包含 1–${FOCUS_PRESET_COUNT_MAX} 个整数分钟。`,
        'presetMinutes',
      ));
    } else {
      const seen = new Set();
      let previous = -Infinity;
      for (const [index, value] of config.presetMinutes.entries()) {
        const presetIssue = validateDuration(value, 'presetMinutes', `第 ${index + 1} 个预设`);
        if (presetIssue) issues.push(presetIssue);
        if (seen.has(value)) {
          issues.push(issue('duplicate-preset', `“常用时长预设”不能重复：${value}。`, 'presetMinutes'));
        }
        if (value <= previous) {
          issues.push(issue('unsorted-presets', '“常用时长预设”必须按从小到大排列。', 'presetMinutes'));
        }
        seen.add(value);
        previous = value;
      }
    }
  }

  if (Object.hasOwn(config, 'sound') && !FOCUS_SOUND_NAMES.includes(config.sound)) {
    issues.push(issue(
      'invalid-sound',
      `“提示音音色”必须是 ${FOCUS_SOUND_NAMES.join('、')} 之一。`,
      'sound',
    ));
  }

  if (Object.hasOwn(config, 'volume')
      && (typeof config.volume !== 'number'
        || !Number.isFinite(config.volume)
        || config.volume < 0
        || config.volume > 1)) {
    issues.push(issue('invalid-volume', '“提示音音量”必须是 0–1 的有限数字。', 'volume'));
  }

  for (const field of ['soundEnabled', 'showSeconds', 'autoHideControls', 'breathingEnabled', 'solidBackground']) {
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
