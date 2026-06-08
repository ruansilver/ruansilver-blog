import { Markdoc, defineMarkdocConfig, component, nodes } from '@astrojs/markdoc/config';
import { isInternalMd, resolveFromMap, WIKI_PATTERN } from './src/lib/wikilinks-util';

// 正文增强。@astrojs/markdoc 会自动加载本文件（esbuild 打包，故可 import 上面的纯工具）。
//  · 视频简写： {% youtube id="..." start="90" /%}  /  {% bilibili id="BV..." page="1" /%}
//  · Mermaid：language=mermaid 的围栏 → <pre class="mermaid">，客户端脚本渲染（见 Base.astro）。
//  · 双链（招牌簇）：[[目标]] / [[目标|显示]]（nodes.text）、内部 ./X.md（nodes.link）、
//    后台「插入站内链接」写出的 {% wikilink %}（tags.wikilink）—— 三路都在 transform 里直接吐 <a>/<span>。
//
// 为何不走「自定义标签 → 组件」：@astrojs/markdoc 只为「源码中以 {% %} 语法出现」的标签建立组件映射
// （content-entry-type 的 getUsedTags 扫描 AST），程序化 new Tag('wikilink') 不在其中，会被当未知元素吐出。
// 解法：解析表 wikiResolve 作为变量经 <Content wikiResolve={...}> 传入（runtime 把 props 并入 config.variables），
// 各 transform 直接查表并产出原生 <a>/<span>，不依赖组件路由。getHeadings 阶段无变量 → 显示为未解析，无碍（输出仅用于取标题文本）。
//
// 注意：runtime 对 nodes 做浅合并（{ ...默认, ...本文件 }），故只覆盖 fence/text/link，heading（TOC 锚点）等默认节点保留。

function renderWiki(to, display, variables) {
  const hit = resolveFromMap(variables?.wikiResolve, to);
  if (hit) {
    return new Markdoc.Tag('a', { class: 'wikilink', 'data-type': hit.type, href: hit.url }, display);
  }
  return new Markdoc.Tag('span', { class: 'wikilink broken', title: `未找到站内链接：${to}` }, display);
}

export default defineMarkdocConfig({
  tags: {
    youtube: {
      render: component('./src/components/YouTube.astro'),
      selfClosing: true,
      attributes: {
        id: { type: String, required: true },
        start: { type: String, required: false },
      },
    },
    bilibili: {
      render: component('./src/components/Bilibili.astro'),
      selfClosing: true,
      attributes: {
        id: { type: String, required: true },
        page: { type: String, required: false },
      },
    },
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
        return renderWiki(to, display, config.variables);
      },
    },
  },
  nodes: {
    // 仅特殊处理 mermaid 围栏；其余代码块委托默认渲染，保持现有行为不变。
    fence: {
      attributes: nodes.fence.attributes,
      transform(node, config) {
        const language =
          typeof node.attributes?.language === 'string' ? node.attributes.language.trim() : '';
        const content = String(node.attributes?.content ?? '');

        if (language === 'mermaid') {
          return new Markdoc.Tag('pre', { class: 'mermaid', 'data-pagefind-ignore': 'true' }, [content]);
        }

        if (typeof nodes.fence.transform === 'function') {
          return nodes.fence.transform(node, config);
        }
        const codeAttrs = language ? { class: `language-${language}`, 'data-language': language } : {};
        return new Markdoc.Tag('pre', {}, [new Markdoc.Tag('code', codeAttrs, [content])]);
      },
    },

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
          out.push(renderWiki(to, [label], config.variables));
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
          return renderWiki(href, children, config.variables);
        }
        const attrs = { href };
        if (node.attributes?.title) attrs.title = node.attributes.title;
        return new Markdoc.Tag('a', attrs, children);
      },
    },
  },
});
