import { Markdoc, nodes } from '@astrojs/markdoc/config';
import { isInternalMd, resolveFromMap, WIKI_PATTERN, type ResolveMap } from './wikilinks-util';

function renderWiki(to: string, display: InstanceType<typeof Markdoc.Tag>['children'], map?: ResolveMap) {
  const hit = resolveFromMap(map, to);
  if (hit) {
    return new Markdoc.Tag('a', { class: 'wikilink', 'data-type': hit.type, href: hit.url }, display);
  }
  return new Markdoc.Tag('span', { class: 'wikilink broken', title: `未找到站内链接：${to}` }, display);
}

// 正文渲染与构建索引共用同一组转换，避免分别猜测哪些文字会成为链接。
export const wikiTransforms = {
  tags: {
    // 后台「插入站内链接」写出的标签（key 必须 = 标签名，同 youtube/bilibili）。
    // 无 render、只有 transform → 不进组件映射、不会被当未知元素；直接解析吐 <a>/<span>。
    wikilink: {
      attributes: {
        to: { type: String, required: true },
        label: { type: String, required: false },
      },
      transform(node, config) {
        const to = String(node.attributes?.to ?? '');
        const children = node.transformChildren(config);
        const label = node.attributes?.label;
        const display = children && children.length ? children : [label || to];
        return renderWiki(to, display, config.variables?.wikiResolve);
      },
    },
  },
  nodes: {
    // [[目标]] / [[目标|显示]] 以纯文本进入 AST → 在 text 节点切分并解析。
    text: {
      attributes: nodes.text.attributes,
      transform(node, config) {
        const content = String(node.attributes?.content ?? '');
        if (!content.includes('[[')) return content;
        const re = new RegExp(WIKI_PATTERN, 'g');
        const out = [];
        let last = 0;
        let m;
        while ((m = re.exec(content))) {
          if (m.index > last) out.push(content.slice(last, m.index));
          const to = m[1].trim();
          const label = (m[2] || m[1]).trim();
          out.push(renderWiki(to, [label], config.variables?.wikiResolve));
          last = m.index + m[0].length;
        }
        if (last < content.length) out.push(content.slice(last));
        return out;
      },
    },

    // 内部 .md 相对链接（如 [文字](./Nginx.md)）→ 双链；外链 / #锚点 / 绝对站内链走默认 <a>。
    link: {
      attributes: nodes.link.attributes,
      transform(node, config) {
        const href = String(node.attributes?.href ?? '');
        const children = node.transformChildren(config);
        if (isInternalMd(href)) {
          return renderWiki(href, children, config.variables?.wikiResolve);
        }
        const attrs: Record<string, string> = { href };
        if (node.attributes?.title) attrs.title = node.attributes.title;
        return new Markdoc.Tag('a', attrs, children);
      },
    },
  },
} satisfies NonNullable<Parameters<typeof Markdoc.transform>[1]>;
