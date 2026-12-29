// 仅含公开的构建数据，数组顺序就是首页和关于页的展示顺序。
export const TOOL_PAGES = [
  {
    id: 'clock', path: '/clock/', title: 'Clock', noindex: true,
    description: '沉浸式全屏时钟', display: '24H', caption: '24 小时沉浸时钟',
  },
  {
    id: 'focus', path: '/focus/', title: 'Focus', noindex: true,
    description: '沉浸式纯专注倒计时', display: '25′', caption: '沉浸专注倒计时',
  },
  {
    id: 'transfer', path: '/transfer/', title: 'Transfer', noindex: true,
    description: '临时房间内的文字与文件传输工具', display: 'A ↔ B', caption: '临时房间 · 文字与文件',
  },
];

/** @param {string} id */
export function getToolPage(id) {
  const page = TOOL_PAGES.find(tool => tool.id === id);
  if (!page) throw new Error('工具未登记：' + id);
  const { title, path, description, noindex } = page;
  return { title, path, description, noindex };
}
