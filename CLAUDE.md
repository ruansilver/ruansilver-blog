# ruansilver · 数字星球 — 开发指南

> Claude（或任何接手者）进入本目录请**先读这一份**。这里是「快速上手 + 红线清单 + 工作流」。
> 完整需求/架构/演进历史见 **`docs/需求文档.md`**（活文档）；后台（发文/改首页）使用见 **`docs/后台上手指南.md`**。

编码、修改接口或创建资源前，必须读取唯一的 [项目开发规范](docs/开发规范.md)。它约束全项目存量与后续所有版本；[规范审查记录](docs/规范审查记录.md)记录整改，[资源名称清单](docs/资源名称清单.md)区分本地声明与实际云实例。

## 1. 编码前先思考

不要假设。不要隐藏困惑。要明确说明权衡。

在实现之前：

- 明确说明你的假设。如果不确定，就提问。
- 如果存在多种理解方式，把它们说出来，不要默默选择其中一种。
- 如果有更简单的做法，要说明。必要时要提出反对意见。
- 如果有不清楚的地方，就停下来。指出困惑点，并提问。

## 2. 简单优先

用能解决问题的最少代码。不要做推测性扩展。

- 不添加用户没有要求的功能。
- 不为一次性代码设计抽象。
- 不增加用户没有要求的“灵活性”或“可配置性”。
- 不为不可能发生的场景编写错误处理。
- 如果写了 200 行代码，但其实 50 行就能解决，应重写并简化。

问自己：“资深工程师会不会觉得这太复杂了？”如果会，就简化。

## 3. 外科手术式修改

只改必须改的地方。只清理你自己造成的问题。

编辑已有代码时：

- 不要“顺手优化”相邻代码、注释或格式。
- 不要重构没有问题的部分。
- 保持和现有代码风格一致，即使你本来会用另一种写法。
- 如果发现无关的废弃代码，可以提出来，但不要删除。

当你的修改制造了孤立代码时：

- 删除因为你的修改而变得无用的 import、变量或函数。
- 不要删除修改前就已经存在的废弃代码，除非用户要求。

检验标准：每一行改动都应该能直接追溯到用户的需求。

## 4. 目标驱动执行

定义成功标准。持续迭代，直到验证通过。

把任务转化为可验证的目标：

- “添加校验” -> “为非法输入编写测试，然后让测试通过”。
- “修复 bug” -> “编写一个能复现该 bug 的测试，然后让测试通过”。
- “重构 X” -> “确保重构前后测试都通过”。

对于多步骤任务，先给出一个简短计划：

```text
1. [步骤] -> 验证：[检查项]
2. [步骤] -> 验证：[检查项]
3. [步骤] -> 验证：[检查项]
```

## 5. 黄金法则

1. 以代码与本机环境为最高真理。任何文档与代码冲突，信代码。
2. 不要预先加载所有文档。只读取与当前任务直接相关的代码、配置和文档。
3. 不要为了展示能力而过度设计。面试包装必须建立在真实代码与真实验证之上。
4. 不要隐藏未验证项。无法运行、无法连接数据库、缺少外部服务时，要明确说明。
5. 不要破坏用户已有工作。遇到无关变更时保留，遇到冲突时先说明再处理。

---

## 6. 项目快照

- **产品**：阮银的个人「数字星球」，包含博客、随心、层级系列、关于、知识星图，以及 Clock / Focus 沉浸式工具和 Transfer 实时传输。
- **线上**：`https://ruansilver.com`；生产后台 `https://ruansilver.com/admin/`；星图 `/star/`；工具页 `/clock/`、`/focus/`。
- **内容规模**：19 篇 posts + 5 篇 notes（以工作区实时内容为准，不把这个数字写进守卫）。
- **仓库**：`github.com/ruansilver/ruansilver`；生产分支 `main`。
- **托管**：Cloudflare Pages 静态页面与限定 `/api/transfer` 范围的 Functions，实时房间、翻译和TURN控制面由独立DO Worker承担。push `main` 后自动构建。GitHub OAuth沿独立的Sveltia OAuth Worker。
- **当前迁移事实**：Keystatic、React、MDX、Cloudflare Astro adapter 已从站点代码与依赖中移除；旧 GitHub App 与 Pages `KEYSTATIC_*` 机密只作为未引用的历史资源保留，未经用户确认不得清理。
- **品牌语言**：杂志 / 编辑设计感 × 电光质感；默认深色；电光青 `#1AE3C9` × 亮黄 `#FFE14D`。

## 7. 技术栈

Astro 5（`output: 'static'`）· Markdoc 正文 · 自托管 Sveltia CMS 0.182.0 静态后台 · GitHub OAuth · Pagefind 中文搜索 · CSS 合成层动效 · 构建期 satori + sharp 生成 OG 图片和背景衍生图 · Cloudflare Pages。

站点的直接生产依赖包括 `astro`、`@astrojs/markdoc`、`@astrojs/rss`、`@astrojs/sitemap`、`pagefind`、`satori`、`sharp`、`hash-wasm`、`markdown-it`、`@speed-highlight/core`。@speed-highlight/core固定2.1.0，用于聊天五语言同步代码着色；hash-wasm固定4.12.0，用于文件增量SHA-256；markdown-it固定15.0.3，用于聊天Markdown展示和翻译代码保护，不加载消息图片或执行HTML。`@noble/hashes`固定2.4.0作为开发依赖承担v1和算法对照。Transfer已具备六人Mesh、v5独立文件目录与按需内容传输、同源Service Worker流式下载、长时续接、管理员翻译和TURN预算保护。文件交付使用file-delivered，仅代表摘要核验后交给浏览器，不代表最终落盘；应用不显示下载成功文字。原生保存模块只作历史对照。Playwright 与 ws 用于开发验证；Wrangler 和 jose 是 Functions/独立 DO 的构建、验证依赖，jose 随服务端 bundle 打包，不进入浏览器。

构建守卫还直接使用 Astro 依赖树中已锁定的三个包。用 `@astrojs/markdown-remark` 读取内容头部和正文，用 `js-yaml` 定位 YAML 字段与列表项，用 `github-slugger` 对齐文章默认标识。`npm run verify:content-guard` 在临时目录验证断图、系列环和正文边界。

## 8. 仓库地图

```text
src/
  pages/              首页、about、star、blog、notes、RSS、OG、404、clock、focus、bg-manifest
  layouts/Base.astro  SEO/OG/JSON-LD 单一来源；主题、搜索、TOC、视频 facade、全局弹层与动效生命周期
  components/         全站组件；immersive/ 为 Clock / Focus 共用设置与背景图库
  content/            posts/ 与 notes/ 的 .mdoc 内容
  content.config.ts   两个内容集合的 frontmatter schema
  data/               home.json、clock-defaults.json、focus-defaults.json
  assets/bg/          后台统一管理的 WebP 背景源图
  assets/og-fonts/    OG 构建期字体，不发送到浏览器
  lib/
    immersive-backgrounds/  背景分析、manifest 与 Astro 图片管线
    immersive-pages/        Clock / Focus 控制器、偏好、图库、Wake Lock、计时与可读性
    wikilinks*.ts            双链 / 反链 / 星图索引
    series*.ts               层级系列建树与取数
    og/render.ts             satori → sharp OG 渲染
  styles/             全站与沉浸页样式
public/
  admin/              Sveltia `index.html`、`config.yml`、本地自托管的 `sveltia-cms.js`
  img/                covers/、notes/、content/ 与头像等 public 图片
scripts/
  check-content.mjs   build 第一步的内容、图片、系列和沉浸配置守卫
  verify/             Playwright / Node 回归脚本；报告写入 gitignored `output/`
docs/                 活需求文档、后台指南、设计原型与历史归档
根配置                astro.config.mjs、markdoc.config.mjs、wrangler.jsonc、package.json、.nvmrc、.gitattributes
```

## 9. ⚠️ 关键红线（没有充分理由别推翻，每条都来自真实回归）

- **正文用 Markdoc，不引入 MDX**：富文本 / AI 长文不能进入 JSX 解析路径；`@astrojs/markdoc` 当前锁在 Astro 5 兼容线。
- **内容守卫 `scripts/check-content.mjs` 必须是 build 第一步**：它先拦内容断图、伪标题代码围栏、系列环和沉浸配置错误。原 `trailing-backslash` 规则曾误杀合法硬换行，已经移除，不得恢复。
- **正文和内容图片一律使用 `/img/...` 绝对路径**：Sveltia 对应字段写入 `public/img/...`。相对路径会进入 Astro 内容图片优化解析，缺图时可直接让构建崩溃。
- **背景源图只进 `src/assets/bg/*.webp`**：管理员默认值保存 `/src/assets/bg/<file>.webp` 这一稳定源 ID；浏览器 URL 必须由构建期 bg-manifest 映射到 `/_astro/*` 指纹图，禁止前台直接请求 `/src/...`。
- **Sveltia 是静态后台**：`public/admin/index.html` 只加载本地 `sveltia-cms.js`，不依赖 CDN；生产 `/admin/` 通过独立 OAuth Worker 登录。不要把认证重新塞进 Astro API 路由，也不要把 token 登录写成日常流程。
- **后台内容树是静态 Sveltia 工作台导航层**：`public/admin/index.html` + `content-tree.js` 使用 Sveltia 已登录的浏览器状态读取 GitHub，或在本地模式重新选择仓库根目录；移动和排序直接提交到内容仓库，不新增 Astro 鉴权 API、数据库或第二套账号体系。
- **Astro 保持 static，无 adapter 和 `_worker.js`**：2.1 构建在 Pagefind 后生成 API 专用 `dist/_routes.json`，仅 include `/api/transfer` 与 `/api/transfer/*`，其余页面仍为静态。独立 Functions bundle 另由 Wrangler 构建；顶层 `404.html` 必须保留。不要恢复全站 SSR 或把所有路径交给 Functions。
- **弹层打开必须冻结背景动画**：搜索、移动目录、大图查看器和沉浸图库统一用 `html.rs-lock`。全屏半透明 / 毛玻璃层叠常驻动画会逐帧重算并明显卡顿。
- **大图查看器保持 `Base.astro` 的单一委托弹层**：`.prose img` 与 `.shots .ph[data-zoom]` 才可缩放；装饰图、视频封面和带链接图片要排除。缩放 / 平移走 Pointer Events + transform；移动端手势、焦点陷阱、Esc、reduced-motion 与 `rs-lock` 不能退化。
- **搜索与大图回归**：`npm run verify:search-zoom` 在临时副本加入重复图片并构建，用隔离系统 Chrome 检查真实 Pagefind 跳转、相册与正文顺序、键盘和软导航。搜索乱序使用独立的延迟模块。报告写入 `output/playwright/search-zoom.json`。原内容构建上的 `verify:tools`、`verify:zoom` 和 `verify:mnav` 仍要分开运行。
- **主页和沉浸页动效只走 CSS transform / opacity 合成层**：不要恢复 canvas 逐帧重绘；图片背景下必须关闭全站光球动效。
- **Clock / Focus 隐藏时停止非必要工作**：计时以时间戳校准，不能用 `setInterval` 累加；`visibilitychange` 要清理刷新、idle timer 和动画，恢复时按真实时间校正。
- **访客偏好只使用既定 4 键**：`rs-bg-clock`、`rs-bg-focus`、`rs-focus-prefs`、`rs-focus-log`。Clock / Focus 在 `rs-focus-prefs` 内分域，只持久化实际修改过的字段；不要增加平行键或把管理员默认整包固化到访客存储。
- **内容日期与随心摘要**：文章和随心的 YYYY-MM-DD 通过 `formatContentDate` 按 UTC 日历值展示，真实时刻和 Focus 本地日界另算。随心集合把空串标题视为未填，各入口保留原回退。`npm run verify:content-display` 使用独立副本和系统 Chrome，分三批在 UTC、新加坡、洛杉矶构建，核页面、图组、元数据、分享卡像素与 RSS。结果写入 `output/playwright/content-display.json`。
- **双链不靠组件路由**：解析表经 `<Content wikiResolve={idx.map}>` 传入。`markdoc.config.mjs` 与索引共用 `src/lib/wikilinks-markdoc.ts` 的 text / link / wikilink 转换。按文章、随心顺序解析标题或 slug，关系与星图节点按公开路径区分。普通 .md 正文保留 Astro 渲染语义。
- **双链验证**：`npm run verify:wikilinks` 复制源码与依赖到临时目录，四次空输出构建，使用隔离系统 Chrome。正常和减少动态效果场景需能访问 jsDelivr 的 d3-force@3，降级场景只阻断该模块。结果写入 `output/playwright/wikilinks.json`。
- **层级系列由扁平 frontmatter 重建**：`parent` / `order` 是唯一结构来源，URL 保持扁平 `/blog/<id>/`。`getSeriesIndex` 仅生产 memo、dev 实时重建；任一节点都可同时有正文和子节点。
- **Shiki fence 的懒加载 memo Promise**：并发构建时不能改成只 memo 最终值；产物类名是 `.astro-code`，双主题颜色由 `global.css` 接管。
- **Mermaid 保持客户端按需渲染**；Bilibili 保持品牌占位 facade，不能抓取会被防盗链拒绝的封面。
- **随心 URL 取真实 `entry.id`**：frontmatter `slug` 会覆盖文件名，禁止按文件名拼路由。
- **OG 图片只在构建期预渲染**：`src/pages/og/*.png.ts` + `src/lib/og/render.ts` 不得改成运行时处理。
- **TOC 继续客户端生成**：Markdoc render 不返回完整 headings；不要另建一套构建期标题状态。
- **头像不加 grayscale / luminosity 滤镜**：这会把照片变成黑白。

## 10. SEO / 索引边界

- `Base.astro` 是全站 SEO 单一来源：页面只传 props，由它输出 canonical、OG、Twitter Card 与 JSON-LD `@graph`。
- 文章使用 `/og/post/<id>.png`，其他页面使用 `/og/default.png`；两者均为静态构建产物。
- Clock / Focus 必须保持唯一 `noindex, nofollow`，且从 sitemap、RSS、Pagefind 与星图排除。
- `404.astro` 必须保持 `noindex, nofollow`，并生成顶层 `dist/404.html`。

## 11. 开发工作流

```bash
source /home/ruan/.nvm/nvm.sh
nvm use                 # .nvmrc = 22
npm ci                  # 按 lockfile 安装
npm run dev             # http://localhost:4321/

npm run check:content
npm run build           # check-content → astro build → pagefind → API 路由清单；产物 dist/
npm run preview         # Astro 静态 preview
npx wrangler pages dev dist  # 真实 workerd / Cloudflare Pages 路由语义
```

- **本地 Sveltia**：Astro dev 下使用 `http://localhost:4321/admin/index.html`，Chrome / Edge 点击 `Work with Local Repository` 后选择仓库根目录。`/admin/` 在 Astro dev 下会进入站点 404；生产和 Pages / workerd 才使用 `/admin/`。
- **专项验证**：`package.json` 的 `verify:*` 覆盖 Clock、Focus、沉浸偏好、背景 manifest / 图库、性能、Zoom 与移动导航。浏览器脚本需要已有 `dist/` 时，不得用旧产物冒充本轮结果。
- **Transfer文件验收**：当前v5完整页面正常路径用`verify:transfer-file-catalog-product`，覆盖2/33/40目录、选择前零内容资源、双向默认SW及独立SHA、关闭行的在途清理保护。多目标动作使用`verify:transfer-file-catalog-product-actions`，通过四个独立系统Chrome验证逐端通知取消/重试/撤销、发送及接收活动取消、写入失败隔离、本地/整源关闭和冻结目标；ACK及writer时序故障为显式API边界注入，正常交付仍走真实默认SW和独立SHA。`verify:transfer-file-view`现通过真实v5 sender/receiver和受控room/RTC/下载准备边界验证目录→显式请求→进度、再次选择归零及旧transfer隔离；路径/能力刷新只复用已有进度采样，无新增进度计时器，不作为原生传输或落盘证据。`verify:transfer-file-product`（别名`verify:transfer-file-product-download`）按当前v5验证完整三policy、全部动作、四恢复、固定v2/v3混版及28活动；`node scripts/verify/verify-transfer-rooms.mjs --file-product-download-policies`仅验证当前v5默认16MiB、询问保存262145字节、取消询问1字节三个策略，使用隔离系统Chrome、真实GTK对话框、系统磁盘大小/SHA及逐条文字ACK。目录通知必须零提前内容资源，显式选择才关联精确request/transfer；浏览器取消与应用已交付分别记录。该子集不会执行重试/超时/源关闭、四恢复模块、固定v2/v3混版和完整28活动，不代表完整入口通过；`--file-product-download-actions`是另一独立子集：默认首次保存、再次接收、本地暂不接收后可信键盘接收、真实writer.write一次失败及清理后重试，验证4份系统文件大小/SHA、完整源/意图/请求/传输身份、行/时间与其他源隔离。写失败准确本地原因与远端通用失败分开记录，观察真实writer.closed/releaseLock及SW remove；不把console日志次数当故障次数。该入口与完整及policies入口互斥，不覆盖剩余超时/取消/准入/源关闭、四恢复模块、混版或完整活动；新增`--file-product-download-timeouts`独立子集会先复验上述三动作，再验证两类真实15秒超时及可信重试，合计6份系统文件大小/SHA。等待超时通过一次sender.requested应用响应门控保留合法请求接收与完整取消帧；准备超时通过一次SW register调用门控保留真实stream/writer和offer，按download-stream-register归因。两者均检查零内容、准确提示、真实writer.closed/releaseLock及remove、预算/保护释放、行与其他源隔离；不修改产品定时器。它与完整/actions/policies互斥，默认完整入口仍保留等待取消/迟到导航、准入、源关闭、四恢复、混版与活动门槛；两个产品入口在每个实际产品页导航前安装共享的被动Page下载事件观察，下载列表通过userGesture:false读取；不调用Browser/Page.setDownloadBehavior。观察器不拥有浏览器或display，CDP会话随页面关闭。活动保护的`--file-activity-lifecycle`已迁移七个生命周期/导航模式，受控sink/Wake Lock验证准备、写入、清理和原生导航。`--file-activity-sources`已迁移五个源/按钮隔离模式，可与`--file-activity-lifecycle`合跑十二模式；历史`--file-activity-s066`仅选择三个button模式，不代表本版S066全覆盖。`--file-activity-requests-basic`覆盖八个v5基础请求/准备/移交模式，可与前述十二模式组合；`--file-activity-requests-replacement`覆盖四个未移交请求的目录替换、原生换代及新房成功/失败隔离模式，四入口可合跑24模式；`--file-activity-requests-async`覆盖旧accept观察、旧cleanup成功/失败观察及首次/再次/重试选择同步失败四模式；默认`--file-activity`运行完整28模式。旧观察故障和真实native abort拒绝分别记账，真实清理失败仍封准入并保留预算。受控未移交sink.abort失败保留责任，不能把零原生payload预算解释成清理成功；`node scripts/verify/verify-transfer-rooms.mjs --file-download-diagnosis`已按v5目录→显式请求→内容传输观察，保留两独立Chrome/profile的九场直接/SPA/reload/冷启动/重入/双向真实磁盘摘要诊断；`--file-download-hints`已迁移v5十类故障的首次/再次20模式，按目录、显式意图/请求、实际transfer和清理分别观察；浏览器API/预算故障注入与Playwright捕获摘要不替代独立系统Chrome默认保存验收。`--file-channel-hints`已迁移v5八类通道原因、未选目录零提前资源、逐目标隔离及新房恢复；S077修复目录回收先于能力回调导致文件行丢失具体原因，`--file-channel-active`验证已移交真实默认SW下载的五类通道中断、实际file-accept发送异常、原生writer结算门控下的清理保护及新房恢复（S080）；与`--file-channel-hints`必须分别运行。`--file-channel-waiting`验证真实SW准备尚未移交时的等待请求中断与实际request发送异常，保留槽位/请求活动/离开保护直到原生writer清理结算；同步发送失败只保留意图，未发布sent的request身份由发送边界观察。新增`--file-channel-generation`验证同房source真实reload后的native generation替换：旧真实SW准备/清理pending封住同member新选择，成功结算后默认SW大小/SHA恢复，真实releaseLock调用前注入失败则保留旧记录/槽/保护和准入屏障，旧原生send及consumed回调重复观察不改新源。新增`--file-channel-room`验证旧真实SW准备和原receiver.dispose仍pending时挂载新房：新可信下载使用另一个空闲槽，旧成功回收、旧releaseLock失败保留failed记录/拒绝dispose/占用槽，均不改新owner的交付、提示和再次接收；保留原consumed/send闭包，不向新通道伪造旧帧。五个channel入口互斥并须独立运行；共同观察器只注入只读计数和平台操作门控，换代与换房共用可信下载/身份/文字回执检查。新增独立 `--file-product-download-cancellation` 子集复用三动作，再验证两种合法等待取消和迟到旧200导航：请求先到、仅门控sender响应，完整cancel与真实writer/SW清理、旧导航ERR_ABORTED后下一可信重试仍完成系统文件SHA。与完整/actions/policies/timeouts互斥；迟到导航目的已从旧source-close第13轮迁入，但13轮源关闭门槛仍保留。新增独立 `--file-product-download-admission` 子集先复验三动作，再验证真实目录选择后的本地准入、远端busy及单次offer元数据变更。用一次真实切片读取的结果门控保留发送清理责任；忙时第二项的可信选择创建queued意图，owner重复选择幂等，取消等待仍无新增准备/请求/传输；接收活动取消释放本地责任后，新的可信重试才实际收到远端busy。释放原读取后可信重试完成系统SHA。错误offer被declined但原请求仍等待，真实15秒超时后重试恢复；不将该结果误写成目录永久失效。逐次token、writer、预算/保护和取消iframe撤销分别检查，成功导航按产品保留。与完整及其他四子集互斥，共14检查/6系统文件SHA/2文字ACK；不覆盖源关闭、四恢复或混版。新增独立 `--file-product-download-source-closure` 子集先复验三动作，再做13轮关闭/重新选入/可信接收：精确close与add ACK、目录/File释放、旧交付行保留、完整新身份、系统文件SHA、writer/单iframe复用和逐轮双向文字ACK。一次原始close发送门控覆盖合法目录尚存时的真实unavailable请求拒绝，归还原close后核回收；该门控与正常关闭后本地零准入分别记账。与完整及其他五子集互斥，四恢复/固定v2/v3/28活动仍保留完整入口。新增独立 `--file-product-download-generation` 子集先复验三动作，再验证真实文件通道关闭、同成员刷新和退出后新成员重入。每次恢复先核新目录/ACK及零提前内容，首次与再次可信接收分别核完整请求身份、真实file-delivered、系统文件大小/SHA及writer/槽清理；原生generation与成员身份分别核对，关闭的旧channel实际send失败，全部旧交付行/时间保留。真实成员离开提示优先于通用源失效回退；通道关闭仍保留本地File供显式操作，刷新新页面无自动重发，退出dispose释放旧源。该入口与完整及其他六子集互斥，默认完整链仍保留全部四恢复和后续门槛。新增独立 `--file-product-download-source-read` 子集先复验三动作，再对真实保留File的一次slice.arrayBuffer注入NotReadableError：验证offset、零payload、本地逐目标原因、远端通用失败及真实writer.closed/releaseLock/SW remove。发送者重新通知必须先close/ACK再新add/ACK，新接收行选择前无内容；首次可信接收及再次键盘接收分别完成系统大小/SHA，旧失败行/时间/身份与其他源保持。该入口与完整及其他七子集互斥，共13检查/6系统SHA/8精确文字ACK；sender错误按v5 target读取，动态RTC路径提示与持久交付状态分别观察。新增独立 `--file-product-download-receive` 子集先复验三动作，再验证一次合法file-end摘要改动和新目录首次接收的writer.close一次拒绝：完整v5请求、全部原生字节、准确本地阶段/远端通用失败、无file-delivered、真实writer.closed/releaseLock及SW remove；两场均通过可信重试完成新的intent/request/transfer/token和系统SHA，历史行/时间与其他源保持，逐条双向文字ACK。浏览器终态和实际文件与应用交付分开记录。该入口与完整及原八子集互斥，14检查/6系统SHA/10精确文字ACK；不覆盖交付确认/EOF、混版或完整活动。新增独立 `--file-product-download-delivery` 子集先复验三动作，再验证真实writer关闭后确认发送的单次OperationError与InvalidStateError，以及真实SW reader.read返回done=true后的单次DataError。OperationError仅重发原确认帧，InvalidStateError关闭原文件通道并保留本地receive-transfer诊断和逐端通道提示；EOF的页面交付、浏览器终态与物理目标独立记账。各场后续可信接收、真实reload同member新generation及新add/ACK后的首次/再次完整请求均核系统SHA；writer.closed/releaseLock/SW remove、预算/保护、历史行/时间及双向本条文字ACK分别核对。与完整及原九子集互斥，不覆盖固定混版或完整28活动。新增独立 `--file-product-download-mixed` 子集复用完整链的固定v2/v3验收：逐份Git历史输入和编译图SHA、实际加载脚本SHA、真实UUID双角色、双端hello/关闭、双方原生UI提示与草稿保留；每次连接各方向两条文字按完整消息ID、原生text/ACK序号、同一通道和对应DOM逐条确认。文件读取/内容帧/字节、stream/writer、picker、SW注册、iframe、object URL和浏览器下载均须为零。关闭竞态保留，未收到双方hello的连接不计入双角色门槛；旧端沿其真实通用提示，不声称旧版具备新错误分类。该子集与完整及其他十子集互斥，不执行policy/恢复/活动；完整入口保留所有原调用。旧文字夹具由2.4 S076继续迁移；完整异常/生命周期/UI和固定v4双角色分别由S056/S049核销。`verify:transfer-file-save`只验证保留的原生保存模块。旧`verify:transfer-file-product-native*`和直接`--file-product`夹具仍针对v2/picker，只供对应历史checkpoint复现，不是当前产品验收入口。
- `--file-protection`沿原生 picker 与 `saved`状态验证，历史代码checkpoint为`6c5069dd2bd019a7b64afe02adb41fbf2e321663`。`--product-bootstrap`及复用其构建器的measurement入口沿v2原生保存，六源码SHA与57接点匹配`faeca6ddc0dcdf88efa6afa650938d92ff3e7e4c`。在对应历史checkout构建后，运行`node scripts/verify/verify-transfer-rooms.mjs --file-protection`或`--product-bootstrap`复现。当前v5正常入口已验证关闭接收行后保留在途写入保护；fileActivity的十二个生命周期/源/按钮场景和八个基础请求场景已迁移到v5；四个未移交请求替换/新房场景已由S069迁移；四个旧异步结果/同步选择失败场景已由S070迁移，并补齐完整28模式。S065/S066/S068/S069/S070证明受控sink下的活动、导航、重试、请求清理及代际隔离，完整故障和生命周期矩阵归S056。
- **本机代理**：验证 loopback 的 curl 统一加 `--noproxy '*'`；浏览器夹具保留仓库脚本中的 proxy bypass 参数。
- **Transfer完整桌面交互**：`verify:transfer-file-catalog-product-desktop-ui`使用三独立系统Chrome、真实Pages/DO/RTC/default SW和真实文字两目标ACK/read，验证文件原生details与回执popover的鼠标、实际Tab/Enter/Esc、切换真实tab后的隐藏关闭，以及逐目标取消/重新通知、接收取消/键盘重试、关闭行焦点和其他消息节点。两主题五宽度20图与两份系统文件SHA；唯一API门控为实际SW consumed回调，产品时限不变。该入口与其他catalog模式互斥，原生模拟触屏和历史进度/read更新另验。
- **跨设备浏览器测试**：已验证的局域网Ubuntu SSH、桌面Chrome及公网Access边界见 [Transfer测试设备](docs/Transfer测试设备.md)。设备登录与产品收发分别验收，凭据不写入仓库。
- **Transfer 网关**：运行契约见 `docs/Transfer网关.md`，发布和故障操作见 `docs/运维发布.md`。Functions→独立TransferRoom DO，页面与API分别执行Access/GitHub权限校验。M08已完成本机双端20GB、一发五收各20GB、完整60分钟soak及实际服务回归。preview云资源已接通，正式生产状态以资源清单的最新日期为准。
- **发版**：按当前版本协议先形成本地代码checkpoint、fetch远端并核CMS内容，以普通merge保留提交历史，可快进则快进。冲突结合远端后台内容处理，按实际diff重跑守卫、构建及回归。精确发布包、生产配置和main push范围取得对应批准后执行生产发布，记录实际commit、Pages deployment和Worker version。
- **外部资源边界**：不得擅自部署 OAuth Worker、修改线上机密、删除旧 GitHub App / OAuth App 或触发生产发布。

### Transfer稳定状态UI验证

`npm run verify:transfer-file-catalog-product-ui`使用三个独立系统Chrome/profile和真实Pages/DO、v5目录、默认SW，验证一发两收的通知/本地暂不接收/浏览器交付差异，以及两次可信下载的系统文件大小与SHA。真实短文字、Markdown与文件交错，核对逐消息ACK/read、其他行/时间节点和发送详情焦点；两主题×320/359/360/640/1280共30张用途图附DOM几何、身份和44px控件断言。观察后台下载页用100ms轮询，不依赖隐藏页动画帧。它与catalog正常、before及actions模式互斥；不覆盖准备/传输/故障/清理中间态、完整触屏交互或真机IME，这些继续按当前版本后续步骤验收。

### 翻译管理身份

`/admin/translation.html`复用同源内容后台的GitHub登录，与内容树共用 `public/admin/github-auth.js`。管理请求携带现有token，由私有DO一次查询固定本站仓库并要求 `permissions.push === true`。管理授权沿GitHub仓库写权限维护。工具用户的房间/WS/翻译API继续使用Cloudflare Access，根密钥继续为 `TRANSLATION_KEYRING`。详细路径、云保护匹配与测试边界见 `docs/Transfer网关.md`。

### 开发测试模型服务

本项目后续需要真实模型的开发与测试，默认读取代码仓的 `.local/dev-model-service.json`。该文件保存 `baseUrl`、`apiKey`、`model` 三个连接字段，目录权限为0700，文件权限为0600，并由Git忽略。

| 项目 | 留存信息 |
| --- | --- |
| 协议 | OpenAI兼容的models/chat接口 |
| 已验证Base URL | `https://api.ruansilver.com/v1` |
| 推荐模型 | `deepseek-v4.1-flash` |
| 可选思维深度 | 用户提供的 `low`、`high`、`max`，后续专项试验按用途显式选择 |
| API Key | 从上述私密文件读取 |

显式模型验收入口已默认读取该文件，路径锚定代码仓。`TRANSFER_TRANSLATION_PROVIDER_FILE`可覆盖为其他私密连接。正式翻译请求当前使用上游默认思维设置，三字段连接格式沿服务端配置契约保存，思维档说明由本节维护。

```bash
node scripts/verify/verify-translation-provider.mjs --quality-only zh-en
```

原生文件与真实模型共存验证通过显式 `TRANSFER_TRANSLATION_PROVIDER_FILE=.local/dev-model-service.json` 开启。后续会话需要模型连接时先读取此私密文件，旧 `output/s063/private/live-provider.json` 保留为既有验收记录的兼容输入。

## 12. 内容、后台与沉浸配置

- `posts`：展示分析 / 博客长文，字段以 `src/content.config.ts` 与 `public/admin/config.yml` 为准；支持 `parent` / `order` 组成层级系列。
- `public/admin/index.html`：统一博客内容工作台；左侧内容树负责导航和拖动，右侧 Sveltia 负责编辑；每个节点仍然是可编辑文章。
- `notes`：随心记录，frontmatter `slug` 定 URL，支持多图；标题和正文可以为空。
- 首页单例：`src/data/home.json`。
- `npm run verify:home-settings` 复用日期与随心样本，在独立副本依次测试三段刊眉、单段、窄屏长文与原始配置。核对加载层、角标、目录、软导航和两种分享卡。坐标仅在首页右下角展示，文章分享卡仍按发文年月。报告写入 `output/playwright/home-settings.json`。
- 后台顶栏的 Clock 与 Focus 分别编辑 `src/data/clock-defaults.json` 与 `src/data/focus-defaults.json`。各自的 `defaultBackground` 为源 ID 或空串。两页共用 `src/assets/bg/`，后台转为 WebP，最大宽度 2560px，文件上限 800 KiB。访客本地选择优先，30 天过期或源图删除后回落。
- 3.2 上线前提醒站长先发布或清理未发布的旧本地草稿。后台 `config.yml` 结构变更会更新 Sveltia 配置摘要，旧浏览器备份可能失效。
- 图片落点：封面 `public/img/covers/<slug>/`，随心图 `public/img/notes/<slug>/`，正文图 `public/img/content/<slug>/`，沉浸背景 `src/assets/bg/`。
- Sveltia 正文同时提供 raw / rich text。自定义 Markdoc 视频和高级语法使用 raw 模式，不能假设存在旧后台的图形化插入块。

## 13. 文档分工

| 文档 | 角色 |
|---|---|
| `CLAUDE.md` | 开发者快速上手、当前架构、红线和发布工作流 |
| `docs/开发规范.md` | 全项目、跨版本的命名与职责/复用唯一规范 |
| `docs/资源名称清单.md` | 资源身份、用途与核验状态 |
| `docs/规范审查记录.md` | 存量分类审查与具体处置 |
| `README.md` | 仓库门面、本地运行与目录索引 |
| `docs/后台上手指南.md` | 日常 Sveltia 发文、配置、图片与故障恢复 |
| `docs/运维发布.md` | 2.1生产发布、回滚、轮换、停用与故障操作 |
| `docs/第三方软件与字体.md` | 精确依赖版本、分发归属、字体OFL及复用候选处置 |
| `docs/需求文档.md` | 活需求、历史架构与每轮实现记录；旧实现必须保留时代边界 |
| `docs/archive/需求整理.md` | 已被活需求文档取代的原始想法，只留档 |
| `docs/home-prototype.html` | 首页高保真设计参照 |

## 14. 工作习惯（用户偏好）

- 中文沟通，自顶向下说明目的与方向；不让用户在可由代码事实推断的实现细节上反复选择。
- 分阶段交付，每步多层验证；对外 push、部署和云端变更前必须先让用户过目确认。
- 保持杂志 / 编辑感 × 电光的设计方向，但可维护性、性能与可访问性优先于装饰。

### Transfer中间状态UI验证

`npm run verify:transfer-file-catalog-product-progress-ui`复用catalog launcher、三独立系统Chrome和默认SW，逐主题/宽度建立独立真实意图，验证等待请求、下载准备、非零进度传输及最终交付。实际请求响应、consumed回调和第二次原生writer.write结算门控保持原产品时限；暂存并原样释放真实text-read帧验证已读更新，另一端独立完成，20份系统文件大小/SHA及60张两主题五宽度用途图核精确身份、逐端按钮、节点/时间/焦点/底部跟随。历史阅读锚点继续归完整交互验收。与其他catalog模式互斥；故障/清理、完整键盘/触屏和实机验收仍为单独范围。

### Transfer写失败与逐端恢复UI验证

`npm run verify:transfer-file-catalog-product-failure-ui`使用三独立系统Chrome/default SW，真实writer.write边界一次QuotaExceededError，观察writer.closed/releaseLock与SW remove、准确本地提示及远端通用结果、另一已交付目标和未选源隔离。失败状态在两主题五宽度逐端截图，发送者只重新通知失败目标，接收端可信操作恢复并核两份系统文件SHA；旧失败行保留原错误及旧源失效提示。新增展示反例覆盖清理状态重排按钮后的焦点保持。此入口与其他catalog模式互斥；cleanup pending/failed、完整键盘触屏、非following阅读及真机另行验收。

### Transfer清理等待与恢复UI验证

`npm run verify:transfer-file-catalog-product-cleanup-ui`使用三个独立系统Chrome/default SW，暂存真实consumed回调，在已关联transfer但尚未file-accept时可信取消接收；实际writer.closed已结算，观察门控保留pending。两主题五宽度30张用途图分别核槽/预算/保护、封准入、44px目标及焦点/节点/时间/底部跟随。另一端在pending期间完成系统SHA，释放清理及迟到回调后可信重试完成第二份系统SHA。共享writer门控支持创建前幂等释放；关闭Chrome不替代产品资源回收。与其他catalog模式互斥，清理失败/双错误及完整交互仍独立验收。

### Transfer清理失败完整UI验证

`npm run verify:transfer-file-catalog-product-cleanup-failed-ui`在真实默认SW下载准备中可信取消，并在实际writer.closed结算后注入原releaseLock调用前的SecurityError；`npm run verify:transfer-file-catalog-product-dual-errors`则验证一次writer.write QuotaExceededError与该清理错误同时出现。两入口互斥，均使用三独立系统Chrome/profile、真实Pages/DO/RTC，每次33检查、两主题五宽度30截图和另一接收端1份系统文件SHA。取消保留cancelled及准备/清理聚合责任；双错误保留receive-write原错误和独立清理诊断。矩阵检查真实逐端提示、按钮、长名、44px目标、焦点/节点/时间和底部跟随；随后第三端已有及新通知均不得突破失败端的全局准入屏障。失败预算/忙槽退房后仍有保留，关闭Chrome仅为测试收尾。历史阅读、完整键盘/触屏及真机边界继续单独验证。

### Transfer原生模拟触屏验证

`npm run verify:transfer-file-catalog-product-touch-ui`使用三个独立系统Chrome/default context、真实Pages/DO/RTC/default SW，直接在原页面启用CDP原生触点。专用Xephyr的系统鼠标停在浏览器工具栏外侧，保留全部输入观察；两接收端零鼠标移动，真实tap不授予read，touchmove同步捕获已收序号，随后在100ms合并窗口内到达的文字须等下一次活动。文件details、回执固定/再tap/内容/外部关闭、逐端取消/重试与关闭焦点共48检查，两主题五宽度20图、两份系统文件SHA。只门控实际consumed回调以覆盖准备取消，不暂存text-read或改owner状态。与其他catalog模式互斥；这是桌面Chrome原生触屏模拟，Android硬件、短屏/IME和历史阅读更新另行验收。

### Transfer授权时序取证

`verify:transfer-rtc-lifecycle`保留完整14项六人原生生命周期检查，现使用完整当前页面源码的测试构建，在room-session加入只读截止、timer、fail、dispose和HTTP诊断观察；原生join/resume/close同时记录连接身份、可信事件和wall/performance/document.timeline。授权场景每200ms采样host与六页时钟；同一原JWT在到期后复查401，仅记录时间和判定，不归档凭据。测试构建SHA与全部输入、每页加载次数进入报告；没有改生产代码或主机时钟，HTTP返回缺少精确DO时间时不能据此推算服务时钟偏差。

`node scripts/verify/verify-room-session.mjs --authorization-clock-boundary`单独运行wall回拨与定时器走时分离的VM边界；默认入口同时运行原51项和8项授权检查。授权timer每次唤醒复核已接受的wall截止，未到期只重排自身，不重复信令轮换；已销毁或被替换的timer回调不得更新当前owner。覆盖0/793/2000ms及重复回拨、截止前1ms、到期一次失效、重排后dispose、新accepted截止及旧owner隔离、HTTP401/403立即拒绝。该确定性修复不证明S057历史提前失效的具体诱因；服务JWT/lease与原恢复预算保持。

### Transfer历史阅读更新验证

`npm run verify:transfer-file-catalog-product-history-ui`使用三个独立系统Chrome/default context、真实Pages/DO/RTC及默认SW。真实滚轮建立非following位置，暂存后原样发送实际text-read，并在第二/第三笔原生write完成后分别门控返回，观察非零进度及最终交付；不修改产品时限。两主题五宽度分别检查历史scrollTop±1px、另一端following底距±1px、原消息/时间/内容/控制节点、可用控件焦点和打开面板。快照期间禁止额外点击、按键和滚轮；真实文字及ACK/read按通道实例索引与序号对应，原生channel ID不能单独区分多个peer。30张用途图和20份系统文件大小/SHA，不替代Android硬件、短屏IME或跨机验证。该入口与其他catalog模式互斥。

### Transfer完整v4混版验证

`npm run verify:transfer-file-v4-product`独立运行完整当前页面对固定`6fd70186e632b76315c05ef6310878578d1d96a7`完整v4脚本图。每次自然连接使用两个独立headless系统Chrome/profile，经真实签名JWT/Pages/DO和页面创建/加入；最多16次取得新端initiator/responder，两端真实hello均到达才计入角色门槛，关闭竞态全部留证。当前静态页面壳/CSS明确另记，不宣称整站历史复原。可信附件入口选择两份同名磁盘文件，两次发送后核相同File身份/源ID/草稿及真实双方提示；零内容帧/读取/hash/sink/stream/writer/iframe/下载，控制预算退出后归零。每方向两条文字在同一原生PC/DC上逐消息核ACK、互动前未读、真实鼠标活动后read及后来消息独立截点。双端UI退出、浏览器/profile和本次launcher服务/state分别清理；新flag与所有其他参数互斥，不替代同版SW、队列、跨机、个人profile或TURN验收。原`--file-catalog-mixed`继续表示新模块对旧完整v4；`--file-product-download-mixed`仍只验证固定v2/v3。


### Transfer队列下载策略探针

`npm run verify:transfer-file-queue-policy-probe`独占运行当前完整产品、真实Pages/DO/RTC和独立系统Chrome。先用真实writer边界复现同发送者第二份不可选择；再用明确的测试调度探针在可信选择18秒后调用原receiver/select，等待期间无prepare/request/iframe。探针不是生产队列。每个profile从未调用Browser/Page.setDownloadBehavior，期间只读CDP明确userGesture:false，系统下载由chrome://downloads及物理文件SHA观察。

默认连续三份延后调用会出现Chrome多文件许可：应用三份delivered不代表三份落盘。另以每份就绪再可信点击验证正常连续下载，并验证过期激活后的真实GTK保存/取消；保存位置策略与多下载许可独立。页面、Chrome/profile与独占display分别收尾。旧catalog/product-download验证入口中的Browser.setDownloadBehavior(default)会安装DevTools下载delegate，因此旧结果仅证明其记录的产品链路/系统文件与保存对话框，不证明原生多文件许可；迁移范围由2.4 S127承接。

### Transfer接收队列所有者与展示

`verify:transfer-file-receiver`现验证receiver的本地queued/ready意图：40份乱序选择、重复幂等、零提前准备/请求/计时器、真实清理后就绪以及新select才开始；原生模块仍使用受控增量sink，不证明浏览器下载许可。`verify:transfer-file-receiver-cleanup`的八场现扩为48项多等待验证，每场原代际三项等待、新代际四项及另一member两项等待，旧writer或迟到sink仍占实际准入，成功只使队首ready、失败全局封准入且等待仍可撤销。`verify:transfer-file-catalog-view`覆盖两状态的准确文案和取消/继续动作，等待不显示传输中、字节进度或前台要求。

当前2.4 S133已接入完整controller：同发送者的后项可选择进入receiver本地队列，轮到后显示继续下载，新的可信点击才开始真实下载。纯等待保留离开保护，但不请求Wake Lock；能力、源/成员失效和全局清理失败仍封实际选择。S130～S132已完成owner原生矩阵；S134询问保存/取消、S135全部提交、多端行为与S136完整队列故障/UI/导航仍继续，S127迁移旧DevTools下载delegate观察。S124 queue-policy-probe的“旧receiver必须busy”是`ce95ade4daec2d43d00fdaefce23ee6f4db02b12`历史基线，不能用它验收当前队列，也不能删弱断言求通过。

`npm run verify:transfer-file-receiver-queue`增加独立的40份原生队列验收：三隔离Chrome context/真实v5 RTC，首份受控sink的实际write和取消清理保持挂起，39份乱序/重复选择无提前准备/请求/计时器/预算。queued与ready分别采样超过15秒真实wall/monotonic时间，另一member与另一接收端仍独立交付；队首/中间撤销、本地/远端关闭、重选、再次下载和暂不接收后选择逐项核身份、原生请求/offer/delivered帧及独立Node SHA。全部本地意图在dispose前显式交付或撤销。本入口是owner层API操作与受控增量sink，不能替代S126完整产品、可信ready点击、默认SW和系统下载许可；S131批量失效/旧回调与S132多项故障组合另行验收。


### Transfer批量等待失效验证

`npm run verify:transfer-file-receiver-invalidation`在三隔离Chrome context/真实v5 RTC上运行removeMember、原生文件通道stopped、同room/member的members重建及receiver.dispose各自queued/ready八场。每场四项主等待和另一member两项等待，changed重入时全批已失效，dispose同步清空等待且抑制publish；旧write/abort门控保留真实Promise与精确预算，另一member/接收端独立交付。重新提交相同sourceId的新File需新generation和真实目录ACK，旧close/requestChanged/transfer/cancel/stopped直接API注入不得改变新queued、ready或活动记录；真实旧channel close与closed-send拒绝单独留证。新选择均显式继续，按完整request/offer/delivered身份及独立Node SHA、精确text ACK/read核验，产品资源释放后才销毁context。该入口复用正常40队列的交付/回执检查，不覆盖默认SW/系统保存/可信ready点击或多项清理失败组合。

### Transfer多项等待清理验证

`npm run verify:transfer-file-receiver-cleanup`保留opening/write/abort/unhanded×成功/失败八场，完整比较多项source/metadata/intent、原生generation、request/offer/delivered及资源。换代后零提前sink/计时器/AbortController/帧，清理成功精确释放reservation，所有等待逐项显式继续或撤销；清理失败的同步cleanupError回调内拒绝两member的新选择，已有另一member传输仍完成。受控sink独立SHA与精确文字ACK/read沿共享检查，旧回调分别在queued/ready/活动阶段重复注入。原Promise、failed记录与预算持续保留；旧RTC transfer结算后查询回收，后来cancel的no-op不能覆盖原拒绝。unhanded只保留receiver失败责任和零payload预算，不能冒称RTC失败屏障。

`verify:transfer-file-receiver`另有真实v5 session边界的多等待双错误反例：一次write的QuotaExceededError/receive-write与abort的SecurityError分别保留；旧peer停止自动撤销其等待，另一peer的ready/后项可在同步错误回调撤销。独立bundle资源池保留失败reservation到结束，dispose拒绝有明确断言，未将隔离销毁当产品清理。受控增量sink及API选择仍不代表完整页面、可信ready点击、默认SW、浏览器下载许可或实际OS保存；这些由S126/S127承接。

### Transfer完整产品正常队列

`npm run verify:transfer-file-queue-product`独占运行完整当前页面、真实本地Pages/DO/RTC/default SW和三个独立系统Chrome/default context。未调用下载行为设置、cancelDownload或acceptDownloads；只读chrome://downloads与物理SHA观察原生delegate。首份实际writer.write结算门控下，可信乱序选后项、取消/重选，queued和ready各真实超过15秒且无输入、prepare/request/token/iframe/额外预算。保留完整源/intent/双generation及原生request/offer/delivered身份；队首撤销后下一项就绪，每项新的可信继续沿同一intent启动。三份同发送者、另一接收端和另一member共5份系统大小/SHA，6对逐消息ACK/read；全部意图显式交付/撤销后保护和实际payload资源回收。纯等待只检查controller的Wake Lock意图，不宣称物理屏幕锁实测。

此入口不替代询问保存/取消、2/33/40和全部提交入口、清理故障/换代/导航、两主题五宽度、跨机或TURN。`--file-activity`的受控下载夹具现复用真实错误名、阶段分类与写入上限；完整28模式保留原Promise、预算、双错误及导航检查。同房目录替换和原生换代时，新源可登记queued，旧清理完成后仅ready，新的可信继续点击才启动；清理失败仍封实际准入。该矩阵使用受控sink/Wake Lock，不替代默认SW、系统文件或物理屏幕锁验证。

### Transfer队列询问保存与系统取消

`verify:transfer-file-queue-product-prompt-save`和`verify:transfer-file-queue-product-prompt-cancel`分别独占运行三个全新系统Chrome/profile、真实Pages/DO/RTC/default SW，在主接收端启动前设置询问保存位置。复用正常队列、实际write结算门控、可信选择/取消等待/继续和原生GTK助手；每轮queued/ready均超过15秒，其他member及接收端独立完成。应用两端delivered/cleanup与系统保存结果分账，保存仍核物理大小/SHA；取消在应用交付后操作真实GTK，原交付和其他意图不变，后项再等待超过15秒后以新可信点击保存。

Chrome会从下载列表省略未确定目标路径就取消的项，因此该项结合真实GTK取消、被动`Page.downloadProgress`终态及目标不存在核验；Page通知仅观察终态，不证明下载许可或落盘。全链不调用下载行为设置、cancelDownload或acceptDownloads。GTK目标和用途图沿本run的`file-product-native`守卫；默认队列入口仍须独立回归。这两个策略不覆盖S135全部提交、S136完整故障/UI、S127旧观察迁移或跨机/TURN。

### Transfer批量目录与同名文件验证

`npm run verify:transfer-file-batch-product`独占运行2/33/40三场完整页面、真实本地Pages/DO/RTC/default SW；每场两个全新系统Chrome/default context，原生下载delegate且只读CDP明确userGesture:false。不同目录下的同名物理文件经可信附件按钮及filechooser.setFiles一次选入；记录真实change、File WeakMap身份/大小、sourceId及逐源add/ACK，不把API选文件描述为实体OS对话框操作。选前零读取/hash/sink/iframe/payload，全部目录可见；先选末项而首项仍idle，随后不同内容、空文件及再次下载共11份系统大小/SHA，六条精确双向文字ACK/read。关闭全部源后退出，再回收Chrome/profile及独占display。

本入口与其他验证参数互斥，复用正常队列的只读输入/文字观察。正常队列须独立回归；三入口、追加/重复/文字附件、未接管草稿以及多端冻结目标/慢失败端仍由2.4 S139/S140承接，完整队列UI/清理与旧下载delegate迁移仍S136/S127。没有修改生产逻辑或放宽产品时限。

### Transfer三种附件入口验证

`npm run verify:transfer-file-input-product`复用批量产品夹具，独占运行文件选择、paste、drop三场；每场两个全新系统Chrome/default context、真实本地Pages/DO/RTC/default SW，三份同名独立File一次提交，记录逐对象/sourceId和精确add/ACK，目录阶段零提前读取/hash/sink/iframe/payload。先接收末项而首项仍idle，多块/空文件/再次下载共12份系统大小/SHA，6条双向精确文字ACK/read；原2/33/40批量和正常队列入口独立回归。

文件选择沿可信附件按钮及filechooser.setFiles物理路径，change可信且input随后清空，不称实体OS选择。paste/drop用原物理夹具字节构造DataTransfer，经CDP userGesture:false派发实际页面事件，isTrusted:false与preventDefault留证；drop的dragenter/dragover遮罩出现、drop后消失及相同File身份均检查。这只证明页面事件接线，不是系统剪贴板或实体拖放。接收/再次下载始终使用新的可信点击；不设置下载行为、不调用owner选择、不改产品时限。全部File源显式关闭后退房，再回收Chrome/profile/display。

此入口承担2.4 S141；S139已拆为S141入口、S142追加重复、S143文字附件同次提交与未接管草稿。多端冻结/慢失败仍S140、完整队列UI/清理仍S136、旧下载delegate迁移仍S127。

### Transfer同房分批追加与重复提交验证

`npm run verify:transfer-file-append-product`复用批量产品夹具，两个独立系统Chrome/default context在同一房间连续三批、每批三份同名物理File。各批提交与空草稿重复操作都用连续六次可信Enter，观察key/code/目标/时间及输入长度；九源逐项只有一次add/ACK，旧源、旧intent/request/transfer和已交付目标不变，新批目录阶段没有额外读取/hash/sink/iframe/request。每批只可信接收末项，首批未选源一直保留，三份原生系统文件大小/SHA核验。双向文字各一条连续Enter，按各端原channel索引与sequence核唯一text/ACK/read；合计78次可信Enter，空内容时发送按钮保持disabled。

全部源显式关闭并退房清空产品责任后再收Chrome/profile/display；原三入口、2/33/40批量、正常队列各自回归。此模式与其他CLI参数互斥，沿可信附件按钮＋filechooser.setFiles磁盘路径边界；不修改生产时限、下载许可或调用owner提交。文字附件同交和无效元数据保留归S143，多端冻结/慢失败归S140，完整队列UI及旧delegate迁移继续沿原步骤。

### Transfer文字附件同次提交验证

`npm run verify:transfer-file-composer-product`复用批量launcher、两独立系统Chrome/default context及真实本地Pages/DO/RTC/default SW，同房两个方向分别用一次可信发送按钮/Enter提交文字与三份真实同名File。测试构建只读记录提交前文字/对象身份/sourceId和真实sender.submit返回；逐源add/ACK、双端行、空草稿及目录阶段零提前内容资源。文字按本次原消息ID、各端原channel/sequence检查唯一text/ACK/read和可信鼠标活动，不把后来纯文字计入同交。每方向先接收末项、再接收空文件，另一项保持未选；四份系统大小/SHA、旧交付身份保持和全部源显式关闭后退房回收均检查。

共享文字回执与下载断言在`transfer-file-product-receipts.mjs`，输入/只读观察仍在`transfer-file-product-inputs.mjs`，浏览器/display生命周期仍由原批量入口拥有。三入口、2/33/40批量、同房追加与正常队列须独立回归。原生delegate没有下载行为设置，文件选择为可信按钮＋filechooser物理路径，不是实体OS选文件操作。该模式只验全有效同交；无效metadata保留、重复隔离和删除恢复沿2.4 S145，多端/UI/旧delegate迁移沿S140/S136/S127。

### Transfer未接管附件草稿验证

`npm run verify:transfer-file-retained-product`复用批量launcher，在paste/drop两场分别使用两个全新系统Chrome/default context、真实本地Pages/DO/RTC/default SW和原生下载delegate。以原磁盘字节构造真实File，明确通过API覆盖一项文件名，使其UTF-8超过1024字节，保留isTrusted:false、userGesture:false、preventDefault及drop遮罩证据。一次可信提交的真实sender结果须仅接管有效项；问题项保留原File/sourceId、准确提示和可用发送/移除按钮，sender及fileSources不持有该源，远端无其目录/请求/offer。

已有一份交付和一份未选源时，三次可信按钮/Enter重交只保留问题草稿，旧target/intent/request/transfer、帧、文字和系统文件均不变。真实移除后新有效批与文字同交恢复，六份系统文件大小/SHA、四条本次文字的精确ACK/read、全部选择终结及源关闭/退房回收分别核对。引用释放不等于GC。全有效同交、三入口、批量、追加和正常队列保持独立回归；多端冻结/慢失败、完整队列UI和旧delegate迁移仍沿2.4 S140/S136/S127。


### Transfer多端慢通知与写入隔离

`npm run verify:transfer-file-multi-product`复用批量launcher，三个独立全新系统Chrome/default context、真实Pages/DO/RTC/default SW与原生delegate，一次可信提交文字和四份同名物理File。暂存一个真实目录ACK，健康端全部目录可见并完成系统SHA；按原通道原帧释放后慢端按原顺序继续，原30秒时限保持。一次真实writer.write结算门控期间，健康端同源交付及原文字逐目标ACK/read独立推进；慢端保留活动、预算、保护和本地queued，释放后ready必须新可信点击，五份磁盘大小/SHA及未选源零请求/下载分别验证。

多端回执沿只读原生peer→channel索引、connectionId/generation绑定，逐目标核唯一text/ACK/read及原消息ID；不以一份广播ACK代替其他端。下载助手显式from/to和每页实测预算，两端原默认断言保留。File选择沿可信按钮＋filechooser物理路径，门控为明确API边界，不制造用户激活或设置下载行为。全部源关闭/意图终结及退房资源回收先于Chrome/profile/display回收。原队列、批量、三入口、追加、同交和retained各自回归；四端故障重试/后来成员冻结归S147，完整UI及旧delegate迁移仍S136/S127。

### Transfer四端失败重试与后来成员

`npm run verify:transfer-file-retry-product`复用批量launcher，四个独立全新系统Chrome/default context、真实Pages/DO/RTC/default SW和原生下载delegate。前三端先同交文字与两份同名物理File，一端实际writer.write一次QuotaExceededError并完成原生清理，健康端完成系统SHA，之后第四端才入房。核旧targets冻结、后来成员无旧目录/帧/内容；可信逐目标重新通知必须依次close/ACK、新add/ACK，新sourceSequence及新intent/request/transfer/token恢复失败端，健康端完整状态和物理文件不变。旧owner清理释放，旧消息行保留失败提示。

新批同交文字并纳入三个接收者，每端新可信接收；合计五份物理大小/SHA和五对原消息逐目标ACK/read。每页预算加入前后实测，完整快照在原生路径采样完成后比较。失败下载以被动Page终态、下载列表和空物理目录分别核对；不调用下载行为设置或cancelDownload。共享下载断言按所点击行的完整源身份和点击前token集合识别本次尝试，原正常断言保持。全部源/意图与页面责任先清，再回收浏览器/profile/display；原multi、批量、三入口、追加、同交、retained及正常队列各自回归。两主题完整队列UI、旧下载delegate迁移、跨机及实际TURN仍沿S136/S127/S011。


### Transfer等待队列取消关闭与队首交接

`npm run verify:transfer-file-queue-actions-product`复用批量入口的三独立系统Chrome/default context、真实Pages/DO/RTC/default SW及原生下载delegate。八份主来源与另一member一份附件，实际首write结算门控下核queued队首/中间项取消、重选和局部关闭；真实交付后核ready关闭/取消、队尾重选、仅下一有效项ready及新可信继续。等待动作逐项对照完整源/intent、实际帧、sink/token/slot/iframe/预算；最后等待取消解除保护，未选和仅等待文件无内容读取。另一接收端、另一发送者独立完成，共5系统SHA与两条广播逐目标ACK/read，所选意图及源责任在关浏览器前结算。

该入口独占运行；只读CDP `userGesture:false`，所有队列动作可信点击，附件为filechooser物理路径，不称实体OS选择。实际write结算门控复用多端场景，未改时限/owner/下载行为。覆盖纯等待撤销与交接；活动取消、换代、清理pending/failed/双错误、导航保护和两主题五宽度完整UI仍由对应步骤验证。

### Transfer接收端活动取消与队列交接

`npm run verify:transfer-file-queue-cancellation-product`复用queue-actions的可信提交、逐源操作、物理SHA与清理助手，沿batch launcher的三个独立系统Chrome/default context、真实Pages/DO/RTC/default SW和原生delegate。实际write结算门控下，主活动＋三queued经可信取消；原cancel/request/transfer完整身份、真实writer.closed AbortError、SW remove和iframe撤销分别观察。未结算仍占原槽/预算，另一member及同源另一接收者独立交付，原消息逐目标ACK/read保持。原write结算/清理成功后仅下一项ready，新可信继续和取消项显式重试共4系统大小/SHA；其余等待撤销、未选零内容，成功目标不重传。被动Page终态与chrome://downloads记录取消，物理目录不留取消项或临时文件。

所有产品动作仍经可信UI，API门控只延迟原write结果；writer清理观察不改其Promise结果。默认等待动作和其余共享入口独立回归，页面责任先回收再关闭浏览器；不设置下载行为、不改时限、不声称实体OS选文件或GC。源关闭见本页对应入口；换代/跨新房、清理失败、全导航/完整UI及旧delegate迁移沿2.4后续步骤；发送端逐目标取消见下一节。


### Transfer发送端逐目标活动取消

`npm run verify:transfer-file-queue-sender-cancellation-product`沿原生batch launcher和三个独立系统Chrome，复用接收活动取消的实际write结算门控、三份本地等待及default SW。发送者展开准确源的接收详情，只点击指定member的“取消传输”；分别核发送和接收页唯一cancel、原source/request/transfer与双方generation，目录closure保持none。发送侧清理可先完成，接收侧仍须保留原预算/槽/保护至真实writer清理成功，才让原队首ready；可信继续和取消项重选共4份系统SHA，健康端原记录/token/物理文件保持，另一member独立交付及原消息逐目标ACK/read通过后才计验收。

`verify:transfer-file-queue-cancellation-product`仍独立验证接收取消。两入口均用被动Page事件、chrome://downloads与物理目录核取消终态，页面责任先于Chrome/profile/display回收；不设置下载行为或改变产品时限。源关闭见本页对应入口；换代、跨房、清理失败和完整UI沿后续步骤。


### Transfer活动源与等待源关闭

`npm run verify:transfer-file-queue-source-close-product`独占使用三独立系统Chrome/default context、真实Pages/DO/RTC/default SW和原生下载delegate。主活动及三queued下可信发送端关闭活动源，一笔真实close ACK暂存并在原通道原样释放；立即File释放、各目标准确close/ACK、sender.get/size/activeCount回收与接收writer仍pending分别核验。queued源关闭仅撤销对应等待，实际write结算后仅下一有效项ready，再关闭ready源只提升后项，新可信继续沿原intent完成系统SHA。

健康端原交付历史、请求/transfer/token和物理文件保持但已关闭源不可再次下载；同批另一源与另一member在pending期间独立交付。共4份系统大小/SHA和逐目标文字ACK/read；被动Page取消终态、下载列表和磁盘残留分账。收尾直接检查所有sender/receiver责任后再退出页面及Chrome，不以行消失代替owner释放。真实API门控不改产品时限，可信filechooser物理路径不等于实体OS选择；同房换代、跨房、清理失败、全导航及完整UI仍按各自步骤验收。

队列动作/取消/源关闭用途图复用已有产品截图的CDP当前视口方式，保留双RAF、截图前后目标完整可见性和PNG像素尺寸检查。逐图记录字体加载状态；实际回退字形与Web字体分别呈现，不把远程字体网络结算作为活动测试门槛，不修改字体响应、下载许可或产品时限。原PNG与人工审阅证据保留，完整字体/布局矩阵仍单独验证。

### Transfer 同房刷新与旧队列隔离

`npm run verify:transfer-file-queue-generation-product` 使用三个独立系统 Chrome 默认上下文、真实本地 Pages、DO、RTC、默认 SW 和 Chrome 原生下载。源页两次真实刷新都核对原房间和 member、DO resume、新 RTC 代际及每个 peer 双向 file-hello。存活接收页保有原接收器对象。第一次刷新时有实际写入及三份等待，第二次刷新时有一个 ready 和一个 queued。旧等待全部撤销，旧活动保留原清理责任，新代际可信选项可入队，只有实际清理释放预算后才提升队首。

原 SW consumed 回调先原样转发，再在新队列、就绪和交付三个阶段重放。旧请求闭包只尝试原生已关闭的旧通道。逐目标文字 ACK/read、Chrome 下载终态及四份系统文件大小和 SHA-256 分别核验。另一成员保有原活动并在旧清理期间独立完成；健康端历史交付保持原身份及磁盘内容。文件选择使用可信按钮和 filechooser 物理路径。跨房责任及导航、字体与外部网络矩阵见后续步骤。

### Transfer 跨房间的文件队列

`npm run verify:transfer-file-queue-room-product` 使用三个独立系统 Chrome 的默认上下文。接收页通过顶部按钮一次退出旧房，在同一文档创建新房，另外两页通过房间码加入。验证保留原接收写入与处置 Promise，记录旧房等待撤销、原生通道关闭及每个房间的真实成员和目录。新房占用独立下载槽后按选择顺序排队。释放旧写入时，测试逐项核对新队列、页面预算、下载槽和提示，再通过可信点击继续新下载。

成功下载按浏览器记录、物理文件大小和 SHA-256 验收，取消按原 token 与 Chrome 终态验收。文字在各自房间按目标成员和原通道核对 ACK/read。每个 RTC 会话从头分配连接序号，跨房识别使用实际 owner、房间成员、RTC 代际和原生通道。测试在结束 Chrome 前核对两代 sender、receiver、RTC 处置和页面资源。

### Transfer 多文件等待时的下载清理

`npm run verify:transfer-file-queue-cleanup-product` 分别启动两个三端 Chrome 房间。一个房间在等待默认 SW 的消费回调时取消接收，另一个房间在 writer 写入时报错。两个场景都让 writer.closed 先结算，再在 releaseLock 调用处注入独立异常。验证记录同一传输的清理 Promise、文件行提示、下载槽和退出后的实际预留字节。

同一来源有三个等待项，另一来源保有 ready 和 queued 两项。故障页上的继续下载和新目录接收都会禁用，用户仍可逐个取消已有等待。已交付目标通过下载 token、磁盘大小和 SHA-256 复核，故障后的文字按各目标的原通道核对 ACK/read。清理成功后由队首继续下载的对照入口是 `npm run verify:transfer-file-queue-cancellation-product`。

### Transfer 文件队列的房内退出

`npm run verify:transfer-file-queue-exit-product` 依次启动七个三端房间。前四场覆盖纯等待、取消接收后清理挂起、下载准备未移交和真实请求等待；另三场复用活动换房及两种清理失败。当前页面严格通过最右侧退出按钮的一次可信点击回大厅，断言零应用确认、零原生确认和唯一 leave，核对成员离开与原通道关闭。纯等待场还验证发送者已有成功目标且原生目录关闭 ACK 未返回时退出，成功目标的记录/token/磁盘保持，留房成员继续传文件和文字。

单跑前四场可用 `node scripts/verify/verify-transfer-rooms.mjs --file-queue-exit-product`。接收者从大厅重新加入原房间，取得新成员身份。旧 SW 消费回调和旧写入结算时，脚本会检查新队列、页面提示和物理文件摘要。清理失败场的报告保存退出后仍占用的下载槽、字节数和原处置异常。

### Transfer 接收者刷新与同房恢复

`npm run verify:transfer-file-queue-reload-product` 在五个三端房间验证接收者刷新页面。系统 Chrome 依次取消和确认原生刷新提示。每场记录旧页面的 `pagehide`、成员恢复信令、两个对端的原生通道及新文件握手。纯等待场还核对 ready 队首和 queued 后项。传输中、清理挂起和两种清理失败场分别记录原 writer、处置 Promise、占用的槽与字节。

刷新前的下载按 token 对应 Chrome 终态，并核对重新选择前的磁盘目录。发送者从同一路径再次选择文件，接收者点击接收后核对实际文件大小和 SHA-256。两批文字均核对每个目标的 ACK 和已读回执。

### Transfer 文件队列的站内导航

`npm run verify:transfer-file-queue-navigation-product` 在十个独立的三端 Chrome 房间验证两种离开方式。接收者点击站点首页链接，或遍历到入房前访问的首页历史项。每种方式都覆盖纯等待、实际写入、清理挂起、取消后清理失败、写入及清理双重失败。每场先操作同 URL 的房间面板及页内锚点，再分别取消和接受跨页确认。

测试用 `astro:before-swap`、`performance.timeOrigin`、原生对话框、房间信令及对端通道核对实际离开。接收者在同一文档重新入房后，旧 SW 回调和写入结算分别与新队列比对。报告保存原处置 Promise、占用的槽和字节、逐目标文字 ACK/read，以及与 Chrome 下载记录对应的磁盘文件摘要。

### Transfer 等待队列与字体切换

`npm run verify:transfer-file-queue-wait-ui-product` 在三个系统 Chrome 的本地房间中发送文字和三个长文件名附件。接收者先选择全部文件，待第一份交付后保留 ready 队首和 queued 后项。在原字体样式表返回前后，各采集深浅主题的 320、359、360、640、1280px 视口，并记录正文、文件名前后段和房间码实际使用的字体。运行此入口需能访问站点配置的 Google Fonts。

报告 `file-queue-wait-ui-product/report.json` 将每张原图和行、意图、按钮命中、焦点、几何数据对应起来。接收者逐项点击继续后，脚本核对原生下载终态、磁盘大小和 SHA-256。两名接收者的文字回执按各自通道核验。

### Transfer 队列写入和清理画面

在代码仓运行 `npm run verify:transfer-file-queue-state-ui-product`。深浅主题各验 320、359、360、640、1280px。每个视口启动三个独立的三成员房间，分别操作正常取消、取消后清理失败和写入及清理双重失败。接收页和发送页在原写入或清理结算前保留一条文字消息的阅读位置和焦点。

`file-queue-state-ui-product/report.json` 按房间记录源、意图、原下载 token、槽和预算、文字回执及物理文件 SHA-256。每张图记录实测字体、文件行、控件边界和命中点。本入口固定系统回退字体，字体切换由等待队列入口验证。

### Transfer 连续批量周转

`npm run verify:transfer-file-turnover-product` 在同一组三个独立系统 Chrome 默认上下文中连续运行八批，首批40个主来源，后七批各8个主来源，每批另含一名成员的独立来源。共104个源、41次真实默认 SW 下载，通过 Chrome 原生下载记录及物理大小、SHA-256核验。每轮可信乱序选择、queued/ready取消关闭、继续和再次下载；中段一次实际 writer.write 失败后显式重试，随后继续完整正常批次。

正常轮次保持文档、sender/receiver/RTC及原生peer身份。第四轮后源页真实刷新并恢复同一成员，第六轮后三页在同一文档退出并加入新房；两次迁移后各继续正常周转，原 SW 消费回调与原已关闭通道的发送闭包分开重放。逐源、逐目标add/close及精确ACK、逐消息逐peer ACK/read、所有register/remove token、实际槽、源引用、owner记录、目录和活动预算逐轮对账。退房前各回控制基线，最终原owner的处置完成、预算和忙槽归零后才关闭Chrome。

脚本只读观察使用CDP userGesture:false，文件选择沿可信按钮和filechooser物理路径，不设置下载行为或改变产品时限。下载池优先复用空闲槽，报告实际槽索引及复用次数，不把超过六次下载写成六个槽都被分配。八轮是测试样本，不是产品容量或时长承诺；故意清理失败沿独立queue-cleanup入口保留失败责任，不套用正常归零判据。


### Transfer 顶部直接退出与当前验证入口

房间最右侧独立退出按钮始终直接停止当前房间并回大厅；刷新、关闭及站内导航仍按活动状态保护。语言在320/359px保留独立入口，分享、成员和消息更多继续可用。退出前解除当前引用与操作代际，旧 sender/receiver/RTC 的异步处置各自观察；大厅不等于清理成功，pending 保留槽/预算，failed 保留失败屏障。

`node scripts/verify/verify-transfer.mjs --header-only` 验证两主题320/359/360/640px等十尺寸、六成员与长头部、44px命中和最右分隔、语言跨宽度、hover/焦点tooltip、鼠标/Tab/Enter/Space/原生触屏模拟的一次退出。默认 `npm run verify:transfer` 同时回归分享、消息操作、历史及弹层；真实成员消费者用 `--browser` 和 `--rtc-ui`。

共用 `exitTransferRoom` 只接受当前头部；固定 v2/v3/v4 产品页显式使用 `exitHistoricalTransferRoom`，没有按页面失败回退的兼容分支。旧 `--file-protection` picker函数在启动Chrome前拒绝当前v5输入（外层launcher可能已启动本地Pages/DO）；当前桌面退出、刷新、导航以queue产品入口验收。

`node scripts/verify/verify-transfer-exit-android.mjs --preflight` 只读取指定ADB设备的连接、系统和Chrome版本；默认运行在无设备时先失败，不启动后端或桌面替代。连接后默认使用ADB实际tap和按键，验证v5闲置、文字草稿、未选目录、ready/queued、实际write、取消后清理挂起、未移交准备、request等待和清理失败九种顶部直接退出。每场记录单次可信点击、唯一leave、零应用/原生确认，以及原sender/receiver/RTC处置Promise、同步撤销等待和pending/failed预算；`--mode=<场景>`可单跑。

`--desktop-check` 仅验证同一场景代码和观察层，使用独立系统Chrome及鼠标，报告明确为桌面对照。`verify-android-exit-observation.mjs` 单独验证Android实例send绑定后的leave计数及子进程最终失败传播。驱动的标签、ADB映射和方向/输入法恢复错误会使验证失败；进程退出0本身不算收尾成功。九场不证明系统下载落盘、发送侧或双错误退出、退出重入后的迟到回调、短屏/IME及已读触屏负例；这些连同分享/已读入口仍须按2.4 S011在真机完成。

当前 `--file-activity` 为35模式（原28加7类直接退出），其中 `--file-activity-lifecycle` 为14模式。旧章节的28项计数记录扩展前范围；sink I/O/Wake Lock受控，真实默认SW与物理文件仍由产品入口验证。


### Transfer 跨机候选与真实中继验证

`TRANSFER_CROSS_DEVICE_CONFIG=<本轮本地配置路径> node scripts/verify/verify-transfer-rooms.mjs --cross-device-product` 复用本地 Pages/DO 后端，并通过已授权 SSH 转发访问两台 Ubuntu 的系统 Chrome。配置含现有 SSH control socket、设备 host/port/username、已附加的 loopback browser WebSocket，以及明确的 `natural`/`relay` 模式；不包含密码或 Access Cookie。连接恢复与本轮脚本见独立资料仓 `2.4/evidence/S011/remote/`，原生 Chrome 确认仍由用户完成。常用 profile 只新开本任务页，页面级注入观测和本地测试 JWT；不改整个 context 的 headers/cookies 或下载设置。

自然路径与测试强制 relay 分账，实际中继凭据沿既有 `.local/cloudflare-turn.json`，只在内存使用并在收尾申请撤销。原生 getStats 核两端 selected candidate pair、protocol/relayProtocol及收发字节增长。34项目录、双向PDF/零字节/小文件/多块、重复下载、逐条文字ACK/read、真实刷新与退出重入分别记录。默认SW的源/意图/request/transfer/token沿现有产品断言，远端文件通过SSH独立大小/SHA核对；真实网络的应用交付观察最多180秒，只改变验证等待，不更改产品时限。

此入口验证本地最终候选及供应商真实数据路径；测试TURN端点不代表生产预算准入，线上Access与部署身份需另取证。物理输入/下载由报告明确列出，结束后逐文件复核再清理；常用Chrome连接只断开调试transport，不关闭浏览器。所有清理失败传播到外层失败。该入口不替代Android硬件验收，也不授予push、部署或云端配置变更。

配置增加 `"scenario":"isolation","modes":["natural"]` 时，同一入口验证两台物理 Ubuntu 上的三个成员：本机发送者、远端健康接收者和第二个独立本机 Chrome 的慢端/失败端。四份同名独立 File 一次提交；一个真实目录 ACK 暂存期间远端仍完成下载，原写入结算等待期间另一文件进入本地队列，就绪后新点击才继续。一次原生 writer 调用失败后，只重试失败目标，核 close/ACK/add/ACK、新身份和健康端不重发。五份物理摘要、四条广播的八份逐目标 ACK/read、三个原 owner 处置和同文档重入分别验收。

这些慢/失败条件来自明确的 API 边界控制，不代表自然网络故障；后端仍是本地 Pages/DO，自然直连不能替代生产三人或 TURN 压力验证。截图沿用户实际缩放，使用 `visualViewport` 小数尺寸核物理 PNG，保持截图前后视口一致；100%和90%桌面对照不外推为 Android 输入法或缩放验收。物理文件仍由调用方按报告的准确路径、大小与 SHA 二次核对后清理。


### Transfer Android 最终候选与短横屏

`node scripts/verify/verify-transfer-exit-android-extra.mjs <输出目录>`补文件草稿、Android发送中、写入与清理双错误、退出重入后旧写入/consumed结果隔离。默认CDP路径选入只是自动化对照；`TRANSFER_ANDROID_NATIVE_PICKER=1`等待实际系统选择器回传两份本轮文件，180秒只属验证等待。目录可见、File元数据或file-delivered均不证明物理读取/保存；重入场接收前核精确文件名前缀无预存，交付后关联source/intent/request/transfer/token与设备大小/SHA，清理前再次核对。系统选择未回传时保留失败，不能自动改成合成File。

`verify-transfer-text-read-multi-android.mjs <输出目录>`启用本机两个独立桌面context与实体Android三个成员，逐消息及冻结目标身份核ACK、静止/tap负例、滑动时间截点和部分/全部已读。离场后的原关闭channel发送尝试只证明原生关闭屏障，不证明迟到帧进入新产品处理器。原单端`verify-transfer-text-read-android.mjs`另验原生回执点击与横屏弹层；触点前等待真实几何稳定，滚入使用instant防止读取旧坐标。

`verify-transfer-ui-android.mjs <输出目录> --mode=ime|panels|protection|share --theme=dark|light`用ADB验证当前面板、原生Back、输入法和活动保护；刷新发起/浏览器确认取消由CDP控制并分账。中文IME坐标文件仅用于已审设备布局，显式switchLanguage会核实际候选并恢复原英文模式。导航前检查Chrome原生下载横幅自然退去，DOM命中不能证明没有原生遮挡；原生分享没有选择器、或系统键盘占满页面时准确保留未通过范围，不改产品时限。

分享验证同时识别系统Chooser与Chrome原生分享sheet。后者要求当前Chrome Activity内的可见bottom_sheet、share_sheet_layout及预览视图，并绑定原生share调用的pending状态、用户激活与当前房间URL；只看到Chrome窗口不算通过。报告保存原生视图证据和PNG，实体Back须令原调用以AbortError结束并保留房间。本地loopback验收不外推为生产HTTPS验收。

短横屏把“回到最新”与消息流安排在同一行的独立两列，保留完整44px回执命中与输入区。`verify-transfer-short-landscape.mjs <输出目录>`在780×276、640×320和两主题检查历史回执、最新按钮、草稿/提示及真实命中；它是桌面coarse夹具，真机仍须上述入口。观测版Android驱动只在加载测试脚本时ignoreCache刷新并核__catalogOwner已就绪，记录实际观测响应SHA，不改变生产缓存策略。


极小可视区输入：触屏输入行保持焦点且可见高度至少44px、常规房间布局空间不足时，控制器启用临时输入优先布局，输入与发送保持44px。消息节点和原阅读状态继续保留；原生Back收键盘扩大视口或焦点离开输入行后恢复头部、消息区和提示。极小视口期间顶部退出暂隐，恢复后仍一次直接退出；小于44px的系统可视空间不能完整容纳控件，不将原搜狗16px条件标为已修。

`verify-transfer-short-landscape.mjs`除原四场短横屏外，增加两主题49.333px/120px可视区与offset对照，核三点真实DOM命中、祖先裁剪交集、一次可信Send、草稿/原节点、期间到达新消息的未读提示与历史位置，以及blur/缩放/卸载恢复。它仍是受控桌面coarse/VisualViewport夹具，不能替代Android；2.4 S011实体已在临时density360的停靠IME49.333px下完成真实中文、换行、键盘开启时一次发送及精确目标ACK，测试后恢复默认480与原停靠英文模式。原480停靠16px的环境限制单独保留。

上述可视区对照现同时覆盖1040×396横屏与390×844竖屏，合计12场。竖屏在靠近底部但未进入自动跟随的历史位置进入compact，收到新消息后核原位置、following=false和unread=true，覆盖latest独占一行的布局；隐藏期间消息流高度变化不等于阅读位置丢失。恢复检查使用各自正常可视高度，截图名称包含布局尺寸。
