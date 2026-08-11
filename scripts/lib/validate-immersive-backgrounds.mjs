export const IMMERSIVE_BACKGROUND_SOURCE_PREFIX = '/src/assets/bg/';

export const IMMERSIVE_BACKGROUND_FIELDS = Object.freeze([
  Object.freeze({ name: 'clockDefaultBackground', label: 'Clock 默认背景' }),
  Object.freeze({ name: 'focusDefaultBackground', label: 'Focus 默认背景' }),
]);

const issue = (code, message, field) => ({ code, message, ...(field ? { field } : {}) });

/**
 * 校验沉浸页默认背景配置。文件系统信息由调用方以源路径集合传入，便于构建守卫和临时夹具复用。
 */
export function validateImmersiveBackgrounds(config, availableBackgroundPaths = new Set()) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return [issue('invalid-config', '沉浸页配置必须是 JSON 对象。')];
  }

  const expectedNames = new Set(IMMERSIVE_BACKGROUND_FIELDS.map(({ name }) => name));
  const issues = [];

  for (const name of Object.keys(config)) {
    if (!expectedNames.has(name)) {
      issues.push(issue(
        'unknown-field',
        `沉浸页配置包含未支持字段“${name}”；只允许 clockDefaultBackground 和 focusDefaultBackground。`,
        name,
      ));
    }
  }

  for (const { name, label } of IMMERSIVE_BACKGROUND_FIELDS) {
    if (!Object.hasOwn(config, name)) {
      issues.push(issue('missing-field', `沉浸页配置缺少固定字段“${name}”。`, name));
      continue;
    }

    const value = config[name];
    if (typeof value !== 'string') {
      issues.push(issue(
        'invalid-value',
        `“${label}”必须为空字符串或 ${IMMERSIVE_BACKGROUND_SOURCE_PREFIX} 下的 .webp 源路径。`,
        name,
      ));
      continue;
    }
    if (value === '') continue;

    const fileName = value.startsWith(IMMERSIVE_BACKGROUND_SOURCE_PREFIX)
      ? value.slice(IMMERSIVE_BACKGROUND_SOURCE_PREFIX.length)
      : '';
    if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
      issues.push(issue(
        'outside-library',
        `“${label}”路径必须直接位于 ${IMMERSIVE_BACKGROUND_SOURCE_PREFIX}，不能越界或包含子目录：${value}`,
        name,
      ));
      continue;
    }
    if (!fileName.endsWith('.webp')) {
      issues.push(issue('invalid-extension', `“${label}”只允许引用 .webp 文件：${value}`, name));
      continue;
    }
    if (!availableBackgroundPaths.has(value)) {
      issues.push(issue('missing-file', `“${label}”引用的源文件不存在：${value}`, name));
    }
  }

  return issues;
}
