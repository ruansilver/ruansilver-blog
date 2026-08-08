# ruansilver · 数字星球 — 开发指南

> Claude（或任何接手者）进入本目录请**先读这一份**。这里是「快速上手 + 红线清单 + 工作流」。
> 完整需求/架构/演进历史见 **`docs/需求文档.md`**（活文档）；后台（发文/改首页）使用见 **`docs/后台上手指南.md`**。

---

## 1. 项目快照

- **是什么**：阮银的个人「**数字星球**」——以创意主页为门面的个人数字花园（博客 + 随心 + 关于 + 星图）。**已上线**。
- **线上**：https://ruansilver.com ｜ 后台 https://ruansilver.com/keystatic ｜ 星图 https://ruansilver.com/star
- **仓库**：github.com/ruansilver/ruansilver（SSH，push `main`）
- **托管**：Cloudflare Pages（项目名 `ruansilver`）；**push `main` → 自动构建部署**（约 1–2 分钟）。自定义域 ruansilver.com。
- **品牌语言**：杂志/编辑设计感 × 电光质感；默认深色；电光蓝绿 `#1AE3C9` × 亮黄 `#FFE14D`。

## 2. 技术栈

Astro 5（`output:'static'`）· **Keystatic** CMS（GitHub 登录后台）· **Markdoc** 正文引擎 · Pagefind 中文搜索 · CSS 合成层动效 · 构建期 **satori + sharp** 生成 OG 分享图 · Cloudflare Pages（站点）+ 适配器（仅 `/keystatic` 函数）。

## 3. 仓库地图

```
src/
  pages/        路由：index, about, star, blog/[...slug], notes/[...slug], blog|notes/index,
                rss.xml.js, og/default.png.ts, og/post/[...slug].png.ts
  layouts/Base.astro   全站 <head>（SEO/OG/JSON-LD 单一来源）+ 全局脚本（主题/搜索/视频facade/TOC/动效）
  components/   Nav, Bg, Cursor, YouTube, Bilibili
  lib/          wikilinks.ts（双链/反链/星图，建表 memo）, wikilinks-util.ts（纯工具，可进 markdoc bundle）,
                og/render.ts（OG 卡渲染：satori→sharp）
  content/      posts/（展示分析·长文 .mdoc）, notes/（随心·图文 .mdoc）
  content.config.ts   两个集合的 frontmatter schema
  data/home.json      首页设置（singleton；头像/用户名/签名/社交/元信息）
  styles/global.css   设计令牌 + 全部样式（含 .astro-code 双主题供色、.embed、.wikilink、OG 无关）
  config/site.ts      站点标题/描述/作者/导航
  assets/og-fonts/    OG 卡字体（Noto Sans SC 700 子集 2.2MB + IBM Plex Mono；仅构建期 fs 读、不发浏览器）
public/img/     covers/<slug>/、notes/<slug>/、content/<slug>/（正文内嵌图）、avatar.jpg
scripts/       check-content.mjs（内容守卫，build 第一步）、verify/（Playwright 验证脚本，产物落 output/ 已 gitignore）
docs/           需求文档.md（活文档）、后台上手指南.md、home-prototype.html（设计原型）、archive/（已被取代的旧稿）
根配置          astro.config.mjs / keystatic.config.ts / markdoc.config.mjs / wrangler.jsonc / tsconfig / package.json / .nvmrc / .gitattributes（锁 LF）
```

## 4. ⚠️ 关键红线（没有充分理由别推翻——每条都踩过坑）

- **正文用 Markdoc 不是 MDX**：MDX 把粘贴的富文本/AI 长文当 JSX 解析会崩。`@astrojs/markdoc` 锁 `<1`（1.x 需 Astro 6）。
- **Cloudflare 适配器仅构建期启用**（`astro.config` 里 `process.argv.includes('build')`）：dev 保持纯 Node，否则 Keystatic 本地模式 fs 失效。
- **React19 → `server.edge`**：构建时 vite alias `react-dom/server`→`react-dom/server.edge`（workerd 无 MessageChannel）。
- **`_routes.json` 必须排除 `/pagefind/*`**（适配器 `routes.extend.exclude`）：Pagefind 在 astro build 之后才写入，否则线上 404。`/og/*`、`/star` 等**预渲染**路由适配器会自动排除。
- **双链不靠组件路由**：解析表经 `<Content wikiResolve={idx.map}>` 作 Markdoc 变量传入；`markdoc.config` 的 `nodes.text/link` + `tags.wikilink` 三处查表直接吐 `<a>/<span>`。
- **Shiki 高亮**：`markdoc.config` 的 `fence` 委托 `@astrojs/markdoc/shiki`；懒加载 **memo「promise」**防竞态；产物类名是 **`.astro-code`**（不是 .shiki）；`defaultColor:false` 由 global.css 供色。
- **Mermaid = 客户端渲染**（别改构建期）：`fence` language=mermaid → `<pre class="mermaid">`，Base.astro 懒加载 mermaid。
- **Bilibili 封面**有防盗链 → 用电光品牌占位卡，别硬拉会 403 的图。
- **内容守卫 `scripts/check-content.mjs` 是 build 第一步，别摘掉**。2 条规则：`fence-as-heading`、`missing-image`（断图）。围栏内不查。⚠️ 原第 3 条 `trailing-backslash` 已删——**实测 Markdoc 把行尾 `\` 正确渲染成 `<br>`（硬换行，等价行尾两空格），那条规则在误杀 Keystatic 编辑器合法的换行序列化、让正常发文构建失败**。别加回来。
- **随心 URL = frontmatter `slug` 覆盖文件名**：一律用 `getCollection` 的真实 `entry.id` 拼 URL，别按文件名臆测。
- **OG 分享图构建期生成、预渲染静态、绝不进 workerd**：`src/pages/og/*.png.ts` + `src/lib/og/render.ts`（satori→sharp）。别加 `prerender=false`。
- **正文内嵌图必须走 `/img/...` 绝对路径**：`keystatic.config` 的 markdoc 字段已配 `options.image`（`public/img/content` + `/img/content/`）。**相对路径会让 astro build 在图片优化阶段崩**（封面/正文图都用 public 绝对路径就安全）。
- **大图查看器（lightbox）= 委托点击 + `Base.astro` 单一弹层**：可缩放图＝`.prose img`（按整篇 `.prose` 分组翻页）+ `.shots .ph[data-zoom]`（按相册分组）；装饰性 `.ph`（头像 / about 渐变块）**别加 `data-zoom`**，视频封面 `.embed`、带链接的图自动排除。逻辑全在 `Base.astro` 委托脚本 + `global.css` 的 `.rs-zoom*`，同搜索弹层范式（`rs-lock` 锁滚动、跨 View Transitions 存活、键盘 Esc/←→/Tab 陷阱）。别改成「每图组件路由」。
  - **v2（缩放/平移 + 性能 + 极简控件）**：① **打开即冻结背景**——`loop()` 见 `html.rs-lock` 直接 `return`、CSS 暂停 `.orb/.ring1` 等动画，**否则全屏 `backdrop-filter` 毛玻璃会对身后常驻动画逐帧重算 = 卡顿（踩过）**；改背景动画/视差时别破坏这条。② **缩放/平移走统一 Pointer Events**（`zoomBind`，`transform` 合成层）：桌面滚轮/双击/拖拽，移动端双指捏合/双击/单指平移、1× 横滑翻页、下滑关闭；图与 `.rs-zoom-frame` 必须 `touch-action:none`。③ **左右箭头**：移动端 `@media(pointer:coarse)` 直接 `display:none`（滑屏翻页），桌面鼠标静止 2.2s 加 `.rs-zoom-idle` 淡出（`fine` 才启用），× 始终在。④ **点图不再关闭**（让位手势）——关闭靠 ×/Esc/点背景(`.rs-zoom-backdrop[data-zoom-close]`)/移动端下滑；故 `.rs-zoom-stage` **已去掉 `data-zoom-close`**，别加回。验证脚本：`npm run verify:zoom`（`scripts/verify/verify-zoom.mjs`，需先 `npm run build`）。
- **头像不要加 grayscale/luminosity 滤镜**（会把照片变黑白）。
- **主页动效用 CSS transform 合成层，不用 canvas 每帧重绘**（canvas 在用户机只有 9–20fps）。
- **TOC 客户端生成**（Markdoc 的 render 不返回 headings）。
- **层级系列「数字书架」= 构建期重建树，不靠嵌套目录**：`src/lib/series.ts`（取数薄层）+ `series-util.ts`（纯逻辑建树，可单测）由 posts 的 `parent`/`order` 指针重建，同 wikilinks 范式（构建期、零运行时、含环检测自愈）。`getSeriesIndex` **仅生产 memo、dev 每次重建**（后台增删章节即时可见）。URL **保持扁平 `/blog/<id>/` 不迁移**（改 URL 会断现有链接/SEO 且牵动多处硬编码）。模型＝分支包：**任一节点「既可有正文、又可有子节点」**，`body` 空＝纯文件夹。`[...slug].astro` 一套布局通吃根/章/节。

## 5. SEO / OG（最近一轮，v1.14）

- `Base.astro` = 全站 SEO 单一来源：Props `image/ogType/articleType/publishedTime/modifiedTime/tags/section/breadcrumbs/noindex` → 输出 OG + Twitter card + JSON-LD `@graph`（Person+WebSite 恒定；文章 BlogPosting、随心 SocialMediaPosting；深页 BreadcrumbList）。各页只传数据。
- OG 卡 = 编辑刊头版式（四角裁切角标 + 青门楣 + 巨号标题 + 黄扫线 + 头像 + VOL）。文章用专属标题卡 `/og/post/<id>.png`，其余用 `/og/default.png`。

## 6. 开发工作流

```bash
npm install
npm run dev        # http://localhost:4321（含本地 /keystatic，local 模式直接写文件）
npm run build      # check-content → astro build → pagefind，产物 dist/
npm run check:content   # 单独跑内容守卫
npx wrangler pages dev dist   # 真实 workerd 验证静态路由（/pagefind /og /star 等）
```

- **发版**：改完 → `git pull --rebase origin main`（后台可能已发文，落在远程 main）→ `git push origin main` → CF 自动部署 → 线上验证。
- **本地验证踩坑**：本机系统 HTTP 代理会把 `127.0.0.1`/线上各路径都回成首页 → curl 加 `--noproxy '*'`；Git-Bash 会把含 `/` 的 URL 污染成 `D:/env/PortableGit/...`，**验证线上优先用 PowerShell `Invoke-WebRequest`**。
- **CF Pages 运行时机密**（生产必须有，否则 `/api/keystatic` 500）：`KEYSTATIC_GITHUB_CLIENT_ID`、`KEYSTATIC_GITHUB_CLIENT_SECRET`、`KEYSTATIC_SECRET`。GitHub App 名=slug=`ruansilver`。
- **提交署名**：`Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`

## 7. 内容与图片约定

- **两个集合**：`posts`（展示分析，必填 title/cover/date；TOC）、`notes`（随心，可无标题，多图 `images[]`，frontmatter `slug` 定 URL）。schema 见 `src/content.config.ts`。
- **层级系列**：`posts` 的 `parent`（上级 slug＝其 id，空=顶层）+ `order`（同级排序）把多篇组成「书/章/节」树；详情页对任意节点渲染「正文 + 子封面墙」、列表页折叠成单卡、星图加父子结构边、RSS 排除纯文件夹节点。守卫 `series-cycle` 拦父子环。后台用法见 `docs/后台上手指南.md` §2.1。
- **图片落点**：封面 `public/img/covers/<slug>/`；随心图 `public/img/notes/<slug>/`；正文内嵌图 `public/img/content/<slug>/`。**全部用 `/img/...` 绝对路径引用**（Keystatic 已按此配置）。
- **后台插入块**：视频 `{% youtube %}`/`{% bilibili %}`、站内链接 `{% wikilink %}`——Keystatic `content-components` 的 key 必须 = `markdoc.config` 的标签名。

## 8. 文档分工

| 文档 | 角色 |
|---|---|
| **CLAUDE.md**（本文件） | 开发者快速上手 + 红线 + 工作流（进目录先读） |
| **docs/需求文档.md** | 活文档：完整需求/架构/分阶段进度/每轮实现记录（§10–13）。重大改动后更新 |
| **docs/后台上手指南.md** | 给阮银的后台使用说明（发文/换头像/插视频/双链/分享卡）。随 keystatic 字段变化更新 |
| **README.md** | 仓库门面（简介 + 本地开发） |
| **docs/archive/需求整理.md** | 最初的原始想法草稿（已被需求文档取代，仅留档） |
| **docs/home-prototype.html** | 主页高保真设计原型（设计参照） |

## 9. 工作习惯（用户偏好）

- 用**中文**沟通。**自顶向下**：先定目的/方向，低层实现你给推荐、别让用户纠结。
- **分阶段交付、每步多层验证**；**对外（push 上线）前先过目确认**。
- 设计先行（杂志/编辑感 × 电光）。
