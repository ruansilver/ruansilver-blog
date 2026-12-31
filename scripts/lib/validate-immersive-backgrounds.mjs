export const IMMERSIVE_BACKGROUND_SOURCE_PREFIX = '/src/assets/bg/';

// 两份默认设置各自检查字段是否齐全，这里只校验单张图的源 ID。
export function validateDefaultBackground(value, availableBackgroundPaths) {
  const issue = (code, message) => [{ code, message, field: 'defaultBackground' }];
  if (typeof value !== 'string') {
    return issue('invalid-value', '默认背景必须为空字符串或图库内的 .webp 源路径。');
  }
  if (value === '') return [];

  const fileName = value.startsWith(IMMERSIVE_BACKGROUND_SOURCE_PREFIX)
    ? value.slice(IMMERSIVE_BACKGROUND_SOURCE_PREFIX.length)
    : '';
  if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
    return issue('outside-library', '默认背景必须直接位于 ' + IMMERSIVE_BACKGROUND_SOURCE_PREFIX + '，不能越界或包含子目录：' + value);
  }
  if (!fileName.endsWith('.webp')) {
    return issue('invalid-extension', '默认背景只允许引用 .webp 文件：' + value);
  }
  if (!availableBackgroundPaths?.has(value)) {
    return issue('missing-file', '默认背景引用的源文件不存在：' + value);
  }
  return [];
}
