import { readFileSync } from 'node:fs';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { Markdoc } from '@astrojs/markdoc/config';
import { getCollection } from 'astro:content';
import type { SeriesIndex } from './series-util';
import { wikiTransforms } from './wikilinks-markdoc';
import { normalizeWikiKey, resolveFromMap, type LinkType, type ResolveMap } from './wikilinks-util';

export interface WikiEntry {
  id: string; // 集合内的真实 slug，供作者查找
  url: string; // 跨集合身份，/blog/<id>/ 或 /notes/<id>/
  title: string;
  type: LinkType;
  filePath?: string;
}

export interface GraphNode {
  id: string; // 与端点同用公开路径
  url: string;
  title: string;
  type: LinkType;
  degree: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind?: 'series';
}

export interface WikiIndex {
  entries: WikiEntry[];
  map: ResolveMap;
  resolve(target: string): WikiEntry | null;
  outlinks(url: string): WikiEntry[];
  backlinks(url: string): WikiEntry[];
  graph(series: SeriesIndex): { nodes: GraphNode[]; edges: GraphEdge[] };
}

let cached: Promise<WikiIndex> | null = null;

export function getWikiIndex(): Promise<WikiIndex> {
  if (!import.meta.env.PROD) return build();
  return cached ??= build();
}

const tokenizer = new Markdoc.Tokenizer({ allowComments: true });

function bodyLinks(entry: WikiEntry, map: ResolveMap) {
  const urls = new Set<string>();
  // 普通 .md 由 Astro 渲染，正文没有 Markdoc 的站内链接转换。
  if (!entry.filePath?.endsWith('.mdoc')) return urls;

  // 对齐 @astrojs/markdoc 的渲染输入。集合 body 已被 trim，可能改变首行缩进。
  const source = readFileSync(entry.filePath, 'utf8');
  const { content } = parseFrontmatter(source, { frontmatter: 'empty-with-lines' });
  const tree = Markdoc.transform(Markdoc.parse(tokenizer.tokenize(content)), {
    tags: wikiTransforms.tags,
    nodes: { ...wikiTransforms.nodes, fence: { transform: () => [] } },
    variables: { wikiResolve: map },
  });

  // 只取转换后保留的双链，忽略失效 span、代码与条件隐藏的分支。
  function visit(node: unknown) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!Markdoc.Tag.isTag(node)) return;
    const { href, class: className } = node.attributes;
    if (node.name === 'a' && className === 'wikilink' && href !== entry.url) urls.add(href);
    node.children.forEach(visit);
  }
  visit(tree);
  return urls;
}

async function build(): Promise<WikiIndex> {
  const [rawPosts, rawNotes] = await Promise.all([
    getCollection('posts', ({ data }) => !data.draft),
    getCollection('notes', ({ data }) => !data.draft),
  ]);

  const entries: WikiEntry[] = [
    ...rawPosts.map((e) => ({
      id: e.id,
      url: `/blog/${e.id}/`,
      title: e.data.title || e.id,
      type: 'post' as const,
      filePath: e.filePath,
    })),
    ...rawNotes.map((e) => ({
      id: e.id,
      url: `/notes/${e.id}/`,
      title: e.data.title || e.id,
      type: 'note' as const,
      filePath: e.filePath,
    })),
  ];

  // 查找词仍按文章、随心先到先得。正文与索引查询同一张解析表。
  const byUrl = new Map(entries.map((e) => [e.url, e]));
  const map: ResolveMap = Object.create(null);
  for (const e of entries) {
    for (const key of [e.id, e.title, e.id.split('/').pop()]) {
      const normalized = normalizeWikiKey(key ?? '');
      if (normalized) map[normalized] ??= { url: e.url, type: e.type };
    }
  }
  const resolve = (target: string) => {
    const hit = resolveFromMap(map, target);
    return hit ? byUrl.get(hit.url) ?? null : null;
  };

  const forward = new Map<string, WikiEntry[]>();
  const backward = new Map<string, WikiEntry[]>();
  for (const entry of entries) {
    const targets: WikiEntry[] = [];
    for (const url of bodyLinks(entry, map)) {
      const target = byUrl.get(url);
      if (!target) continue;
      targets.push(target);
      if (!backward.has(url)) backward.set(url, []);
      backward.get(url)!.push(entry);
    }
    forward.set(entry.url, targets);
  }

  const outlinks = (url: string) => forward.get(url) ?? [];
  const backlinks = (url: string) => backward.get(url) ?? [];

  // 星图才合并系列关系。正文先加入，双向或与系列重合的无向边只计一次。
  const graph = (series: SeriesIndex) => {
    const seen = new Set<string>();
    const edges: GraphEdge[] = [];
    const degree = new Map<string, number>();
    function addEdge(edge: GraphEdge) {
      const { source, target } = edge;
      const key = source < target ? `${source}\0${target}` : `${target}\0${source}`;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push(edge);
      for (const url of [source, target]) degree.set(url, (degree.get(url) ?? 0) + 1);
    }
    for (const [source, targets] of forward) {
      for (const target of targets) addEdge({ source, target: target.url });
    }
    for (const node of series.nodes.values()) {
      const parent = node.parentId && series.get(node.parentId);
      if (parent) addEdge({ source: parent.url, target: node.url, kind: 'series' });
    }
    const nodes = entries.map(({ url, title, type }) => ({
      id: url, url, title, type, degree: degree.get(url) ?? 0,
    }));
    return { nodes, edges };
  };

  return { entries, map, resolve, outlinks, backlinks, graph };
}
