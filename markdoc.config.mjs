import { Markdoc, defineMarkdocConfig, component, nodes } from '@astrojs/markdoc/config';

// 正文增强（Phase 2 · 纯静态簇）。@astrojs/markdoc 会自动加载本文件。
//  · 视频嵌入简写： {% youtube id="..." start="90" /%}  /  {% bilibili id="BV..." page="1" /%}
//  · Mermaid：把 language=mermaid 的代码围栏输出成 <pre class="mermaid">，交给客户端脚本渲染（见 Base.astro）。
//    正文走 Markdoc、不经过 rehype；构建期渲染要 Playwright/Chromium，在 Cloudflare Pages 的 CI 镜像里不可靠 → 选客户端渲染。
//
// 注意：runtime 用 mergeConfig 对 nodes 做「浅合并」（{ ...默认, ...本文件 }），所以这里只覆盖 fence，
// heading（TOC 锚点 id）等默认节点都会保留，不会破坏目录。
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
          // 客户端脚本（Base.astro）会找到 pre.mermaid 并渲染；data-pagefind-ignore 避免图源被搜索索引。
          return new Markdoc.Tag('pre', { class: 'mermaid', 'data-pagefind-ignore': 'true' }, [content]);
        }

        if (typeof nodes.fence.transform === 'function') {
          return nodes.fence.transform(node, config);
        }
        // 理论兜底：等价于默认代码块
        const codeAttrs = language ? { class: `language-${language}`, 'data-language': language } : {};
        return new Markdoc.Tag('pre', {}, [new Markdoc.Tag('code', codeAttrs, [content])]);
      },
    },
  },
});
