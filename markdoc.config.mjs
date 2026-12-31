import { Markdoc, defineMarkdocConfig, component, nodes } from '@astrojs/markdoc/config';
import shiki from '@astrojs/markdoc/shiki';
import { wikiTransforms } from './src/lib/wikilinks-markdoc';

// 正文增强。@astrojs/markdoc 会自动加载本文件（esbuild 打包，故可 import 上面的纯工具）。
//  · 视频简写： {% youtube id="..." start="90" /%}  /  {% bilibili id="BV..." page="1" /%}
//  · Mermaid：language=mermaid 的围栏 → <pre class="mermaid">，客户端脚本渲染（见 Base.astro）。
//  · 代码高亮：其余围栏委托 @astrojs/markdoc/shiki（双主题，跟随 data-theme；见 getShikiFence）。
//  · 双链（招牌簇）：[[目标]] / [[目标|显示]]（nodes.text）、内部 ./X.md（nodes.link）、
//    后台「插入站内链接」写出的 {% wikilink %}（tags.wikilink）—— 三路都在 transform 里直接吐 <a>/<span>。
//
// 为何不走「自定义标签 → 组件」：@astrojs/markdoc 只为「源码中以 {% %} 语法出现」的标签建立组件映射
// （content-entry-type 的 getUsedTags 扫描 AST），程序化 new Tag('wikilink') 不在其中，会被当未知元素吐出。
// 解法：解析表 wikiResolve 作为变量经 <Content wikiResolve={...}> 传入（runtime 把 props 并入 config.variables），
// 各 transform 直接查表并产出原生 <a>/<span>，不依赖组件路由。getHeadings 阶段无变量 → 显示为未解析，无碍（输出仅用于取标题文本）。
//
// 注意：runtime 对 nodes 做浅合并（{ ...默认, ...本文件 }），故只覆盖 fence/text/link，heading（TOC 锚点）等默认节点保留。

// 代码高亮：@astrojs/markdoc/shiki 是公开扩展（exports map 有 ./shiki），其 fence transform 为「异步」。
// 我们不走 extends（避免与下面对 fence 的覆盖争合并优先级），而是懒加载它的 fence transform，
// 在自己的 fence 里：mermaid 分支照旧 → 其余语言委托给 shiki。defaultColor:false 出双主题 CSS 变量，
// 由 global.css 的 .astro-code 规则（默认深色，data-theme=light 切浅色）跟随站点明暗。未知语言等异常 → 兜底纯 <pre><code>。
let _shikiFencePromise = null;
function getShikiFence() {
  // memo「promise」而非结果值：fence transform 可并发，若 memo 结果值会有竞态
  // （多个并发调用都在首个 await 完成前看到 null → 各自 new 一个 highlighter）。memo promise 则只创建一次。
  if (!_shikiFencePromise) {
    _shikiFencePromise = shiki({
      themes: { light: 'github-light', dark: 'github-dark-default' },
      wrap: true,
      defaultColor: false,
    }).then((cfg) => cfg.nodes.fence);
  }
  return _shikiFencePromise;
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
    ...wikiTransforms.tags,
  },
  nodes: {
    // mermaid 围栏 → 客户端渲染占位；其余代码块 → 委托 Shiki 高亮（异步）。
    fence: {
      attributes: nodes.fence.attributes,
      async transform(node, config) {
        const language =
          typeof node.attributes?.language === 'string' ? node.attributes.language.trim() : '';
        const content = String(node.attributes?.content ?? '');

        if (language === 'mermaid') {
          return new Markdoc.Tag('pre', { class: 'mermaid', 'data-pagefind-ignore': 'true' }, [content]);
        }

        // 委托官方 Shiki 扩展的 fence transform（只读 node.attributes）。
        // 未知语言 / 高亮异常 → 退回纯 <pre><code>，不致命。
        try {
          const shikiFence = await getShikiFence();
          return await shikiFence.transform(node, config);
        } catch (e) {
          const codeAttrs = language ? { class: `language-${language}`, 'data-language': language } : {};
          return new Markdoc.Tag('pre', {}, [new Markdoc.Tag('code', codeAttrs, [content])]);
        }
      },
    },

    ...wikiTransforms.nodes,
  },
});
