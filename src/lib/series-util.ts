// 层级系列（「数字书架」）——纯逻辑层：不碰 astro:content，输入一组扁平条目、输出一棵可查询的系列树。
// 与 src/lib/wikilinks-util.ts 同源思路：把可单测的纯函数从取数副作用里剥离。取数薄层见 series.ts。
//
// 心智模型 = 分支包（Hugo branch bundle / Notion 页面）：任一节点 = 自己的正文 + 它子项的封面墙。
//   · 无 parent、无 child → 普通独立博客（与改造前完全一致，向后兼容）
//   · 无 parent、有 child → 系列根（顶层封面入口；这一篇本身即「系列身份」）
//   · 有 parent、有 child → 章（自己有引言正文 + 列出子节封面）
//   · 有 parent、无 child → 叶子文档（纯正文）
// URL 一律保持扁平 /blog/<id>/（不迁移既有链接/SEO）；层级只体现在面包屑与封面流。

export interface RawSeriesEntry {
  id: string; // 内容层 id（= 文件名 slug），即 URL 段
  title: string;
  cover: string | null;
  description: string | null;
  date: Date;
  parent: string | null; // Keystatic relationship 存的目标 slug（= 目标 id），空=顶层
  order: number | null | undefined;
}

export interface SeriesNode {
  id: string;
  url: string; // /blog/<id>/
  title: string;
  cover: string | null;
  description: string | null;
  date: Date;
  parentId: string | null; // 已解析、已校验（指向真实存在条目、无环）；空=顶层
  order: number;
  childIds: string[]; // 已按 order→date→id 排序
}

export interface SeriesIndex {
  nodes: Map<string, SeriesNode>;
  get(id: string): SeriesNode | null;
  children(id: string): SeriesNode[];
  ancestors(id: string): SeriesNode[]; // 根…父（不含自身），自顶向下
  breadcrumb(id: string): SeriesNode[]; // ancestors + 自身
  siblings(id: string): SeriesNode[]; // 含自身，按同级顺序
  prevNext(id: string): { prev: SeriesNode | null; next: SeriesNode | null }; // 限本树内的顺读序
  rootOf(id: string): SeriesNode | null; // 所在树的顶层根（独立文章 = 自身）
  depthOf(id: string): number; // 0 = 顶层
  isSeriesRoot(id: string): boolean; // 无父且有子
  isStandalone(id: string): boolean; // 无父且无子
  isChild(id: string): boolean; // 有父（=被某系列收纳）
  descendantCount(id: string): number; // 后代总数（用于「系列 · N 篇」角标）
  topLevelEntries(): SeriesNode[]; // 系列根 + 独立文章，按日期倒序（供列表页）
  readingOrder(rootId: string): SeriesNode[]; // 某树的深度优先先序展开（顺读序）
}

const norm = (s: string) => s.trim().toLowerCase();

/** 由扁平条目重建系列树（含 parent 解析、环检测、同级排序）。纯函数、可单测。 */
export function buildSeriesIndex(entries: RawSeriesEntry[]): SeriesIndex {
  const nodes = new Map<string, SeriesNode>();
  const byNorm = new Map<string, string>(); // 归一化 id → 真实 id（容忍大小写差异）
  const rawParentOf = new Map<string, string | null>();

  for (const e of entries) {
    nodes.set(e.id, {
      id: e.id,
      url: `/blog/${e.id}/`,
      title: e.title || e.id,
      cover: e.cover ?? null,
      description: e.description ?? null,
      date: e.date,
      parentId: null, // 下一轮解析
      order: typeof e.order === 'number' ? e.order : 0,
      childIds: [],
    });
    byNorm.set(norm(e.id), e.id);
    rawParentOf.set(e.id, e.parent ?? null);
  }

  // 解析 parent：指向不存在/草稿（不在集合内）/自身的一律视为无效（降级为顶层），并告警。
  const resolveParent = (rawId: string): string | null => {
    const p = rawParentOf.get(rawId);
    if (!p) return null;
    const hit = nodes.has(p) ? p : byNorm.get(norm(p)) ?? null;
    if (!hit) {
      console.warn(`[series] 文章 "${rawId}" 的上级 "${p}" 不存在（或为草稿），按顶层处理`);
      return null;
    }
    if (hit === rawId) {
      console.warn(`[series] 文章 "${rawId}" 的上级指向自身，按顶层处理`);
      return null;
    }
    return hit;
  };
  for (const n of nodes.values()) n.parentId = resolveParent(n.id);

  // 环检测：沿 parent 链上溯，若回到自身则打断该节点的 parent（降级为顶层）并告警。
  for (const n of nodes.values()) {
    const seen = new Set<string>([n.id]);
    let cur = n.parentId;
    while (cur) {
      if (seen.has(cur)) {
        console.warn(`[series] 检测到父子环：${[...seen, cur].join(' → ')}，已打断 "${n.id}" 的上级`);
        n.parentId = null;
        break;
      }
      seen.add(cur);
      cur = nodes.get(cur)?.parentId ?? null;
    }
  }

  // 挂子并排序（order 升序 → date 升序 → id，稳定可预期）。
  for (const n of nodes.values()) {
    if (n.parentId) nodes.get(n.parentId)!.childIds.push(n.id);
  }
  for (const n of nodes.values()) {
    n.childIds.sort((a, b) => {
      const na = nodes.get(a)!;
      const nb = nodes.get(b)!;
      return (
        na.order - nb.order ||
        na.date.valueOf() - nb.date.valueOf() ||
        (na.id < nb.id ? -1 : na.id > nb.id ? 1 : 0)
      );
    });
  }

  const get = (id: string) => nodes.get(id) ?? null;
  const children = (id: string) =>
    (nodes.get(id)?.childIds ?? []).map((c) => nodes.get(c)!).filter(Boolean);

  const ancestors = (id: string): SeriesNode[] => {
    const chain: SeriesNode[] = [];
    const seen = new Set<string>([id]);
    let cur = nodes.get(id)?.parentId ?? null;
    while (cur && !seen.has(cur)) {
      const node = nodes.get(cur);
      if (!node) break;
      chain.push(node);
      seen.add(cur);
      cur = node.parentId;
    }
    return chain.reverse(); // 根…父
  };

  const breadcrumb = (id: string): SeriesNode[] => {
    const self = nodes.get(id);
    return self ? [...ancestors(id), self] : [];
  };

  const rootOf = (id: string): SeriesNode | null => {
    const anc = ancestors(id);
    return anc.length ? anc[0] : nodes.get(id) ?? null;
  };

  const depthOf = (id: string) => ancestors(id).length;

  const isSeriesRoot = (id: string) => {
    const n = nodes.get(id);
    return !!n && !n.parentId && n.childIds.length > 0;
  };
  const isStandalone = (id: string) => {
    const n = nodes.get(id);
    return !!n && !n.parentId && n.childIds.length === 0;
  };
  const isChild = (id: string) => !!nodes.get(id)?.parentId;

  const readingOrder = (rootId: string): SeriesNode[] => {
    const out: SeriesNode[] = [];
    const guard = new Set<string>();
    const visit = (cur: string) => {
      const n = nodes.get(cur);
      if (!n || guard.has(cur)) return;
      guard.add(cur);
      out.push(n);
      for (const c of n.childIds) visit(c);
    };
    visit(rootId);
    return out;
  };

  const descendantCount = (id: string) => Math.max(0, readingOrder(id).length - 1);

  function topLevelEntries(): SeriesNode[] {
    return [...nodes.values()]
      .filter((n) => !n.parentId)
      .sort((a, b) => b.date.valueOf() - a.date.valueOf());
  }

  const siblings = (id: string): SeriesNode[] => {
    const n = nodes.get(id);
    if (!n) return [];
    if (n.parentId) return children(n.parentId);
    return topLevelEntries(); // 顶层：与其它顶层条目同级
  };

  const prevNext = (id: string) => {
    const root = rootOf(id);
    if (!root) return { prev: null, next: null };
    const seq = readingOrder(root.id);
    const i = seq.findIndex((n) => n.id === id);
    if (i < 0) return { prev: null, next: null };
    return { prev: i > 0 ? seq[i - 1] : null, next: i < seq.length - 1 ? seq[i + 1] : null };
  };

  return {
    nodes,
    get,
    children,
    ancestors,
    breadcrumb,
    siblings,
    prevNext,
    rootOf,
    depthOf,
    isSeriesRoot,
    isStandalone,
    isChild,
    descendantCount,
    topLevelEntries,
    readingOrder,
  };
}
