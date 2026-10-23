// 双链纯工具：被 wikilinks.ts（构建索引）与 markdoc.config.mjs（transform 里解析）共用。
// 不依赖 astro:content，故可被 esbuild 打进 markdoc.config 的 bundle（见 @astrojs/markdoc/load-config）。
// ⚠️ normalizeWikiKey / cleanTarget 必须两侧一致：建表（wikilinks.ts）与查表（markdoc transform）用同一套规整。

export type LinkType = 'post' | 'note';
export interface ResolveHit {
  url: string;
  type: LinkType;
}
export type ResolveMap = Record<string, ResolveHit>;

/** 规整解析键：NFC + 去空白 + 小写（中文不受 toLowerCase 影响）。 */
export function normalizeWikiKey(s: string): string {
  return String(s).normalize('NFC').trim().toLowerCase();
}

/** 把 [[X]] 的 X、或 ./X.md 的 href 规整成可解析目标（去 ./ ../ /、去 .md、去 #锚点/?query）。 */
export function cleanTarget(raw: string): string {
  let t = String(raw).trim();
  if (/\.md($|[#?])/i.test(t) || /^\.{0,2}\//.test(t)) {
    t = t
      .replace(/^\.{0,2}\//, '')
      .replace(/\.md(?=$|[#?])/i, '')
      .replace(/[#?].*$/, '');
  }
  return t;
}

/** 在解析表里查目标：先整体，再退化到末段（应对 redis/redis 这类嵌套路径）。 */
export function resolveFromMap(map: ResolveMap | undefined | null, target: string): ResolveHit | null {
  if (!map || !target) return null;
  const t = cleanTarget(target);
  return map[normalizeWikiKey(t)] ?? map[normalizeWikiKey(t.split('/').pop() || t)] ?? null;
}

/** 单个 href 是否「内部 .md 相对链接」（nodes.link 用）。 */
export function isInternalMd(href: string): boolean {
  return /^\.{0,2}\/[^\s]*\.md([#?].*)?$/i.test(String(href));
}

// 双链语法。group1=目标，group2=可选显示文字。容忍 Keystatic 可能写出的 \[ 转义。
// 以 .source 形式导出，消费侧各自 new RegExp(..., 'g')，避免共享 lastIndex 状态。
export const WIKI_PATTERN = /\\?\[\\?\[\s*([^\]|]+?)\s*(?:\|\s*([^\]]+?)\s*)?\\?\]\\?\]/.source;
// 内部 .md 相对链接的 href 捕获（构建期出链统计用）。
export const MD_HREF_PATTERN = /\]\(\s*(\.{0,2}\/[^)\s]+?\.md)(?:[#?][^)]*)?\s*\)/.source;
