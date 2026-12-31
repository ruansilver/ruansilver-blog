# ruansilver

阮银的个人数字星球，承载博客长文、随心记录、层级系列、知识星图，以及 Clock、Focus 和 Transfer 三个工具。

- **站点**：Astro 5 纯静态输出
- **内容**：Markdoc + Astro Content Collections
- **后台**：自托管 Sveltia CMS（生产入口 `/admin/`，GitHub OAuth）
- **搜索与分享**：Pagefind；构建期 satori + sharp 生成 OG 图片
- **部署**：Cloudflare Pages，`main` 更新后自动构建

## 项目规范

修改前阅读 [开发规范](docs/开发规范.md)，适用于整个项目的新增和存量代码、接口、配置与资源，跨版本持续生效。开工入口见 [AGENTS.md](AGENTS.md)，存量处置见 [规范审查记录](docs/规范审查记录.md)，云身份见 [资源名称清单](docs/资源名称清单.md)。

## 本地开发

项目固定使用 Node 22；首次或需要重建依赖时使用 lockfile 安装：

```bash
source /home/ruan/.nvm/nvm.sh
nvm use
npm ci
npm run dev
```

站点默认打开 `http://localhost:4321/`。Astro dev 不会为 `public/admin/index.html` 做目录索引，本地后台请使用精确地址：

```text
http://localhost:4321/admin/index.html
```

在 Chrome / Edge 中点击 `Work with Local Repository`，选择本仓库根目录即可做本地字段与写入验证；它会直接修改工作区文件，但不会提交 GitHub。生产后台使用 `https://ruansilver.com/admin/`。

## 构建与验证

```bash
npm run check:content
npm run build
npm run preview

# 验证 Cloudflare Pages 的真实纯静态路由语义
npx wrangler pages dev dist
```

`npm run build` 的第一步固定是内容守卫，随后执行 Astro 构建、Pagefind 索引及 Transfer API 路由清单生成。站点保持 Astro static，无 `_worker.js`；`dist/_routes.json` 仅包含 `/api/transfer` 与 `/api/transfer/*`，顶层 `404.html` 保留。Functions 与独立 DO 的本地验证、配置和云端门槛见 [Transfer 网关](docs/Transfer网关.md)。

### 工具页

[工具描述](src/config/tools.mjs)提供首页两处入口、关于页卡片、页面元数据和 sitemap 排除路径。Clock、Focus、Transfer 继续使用原静态路由和 `noindex, nofollow`，均不进入 RSS、Pagefind 或星图。[构建守卫](scripts/lib/validate-tools.mjs)用现有 Astro 编译器和 esbuild 核对工具页、浏览器依赖与管理员配置。

三个工具各自调用 [registerToolPage](src/lib/tool-page.ts)。控制器收到本次挂载的根节点与 AbortSignal，返回清理函数。软导航真正换页时传入 `leave`。非缓存的页面隐藏传入 `pagehide`。Clock 和 Focus 保留缓存文档中的计时状态，恢复时按时间戳校准。Transfer 声明 `remountOnPageShow`，每次 pagehide 都关闭连接，符合条件的会话保留限时续入资格。pageshow 重新进入大厅或恢复原会话。活动传输是否允许离开、历史面板和房内退出由传输模块判断。直接挂载时传入的 `initialView` 只用于隔离的界面测试。

#### 接入或移除工具

1. 在 [TOOL_PAGES](src/config/tools.mjs) 追加唯一的小写 `id`，多词用短横线分隔，路径必须是 `/<id>/`。填全 `title`、`description`、`display`、`caption`，保持 `noindex: true`。首页两处、关于页、sitemap 和公共布局无需另加分支。
2. 建立 `src/pages/<id>.astro`，静态引入 Base 和 getToolPage。使用 `<Base {...getToolPage('实际标识')}>` 和直接子元素 `<main id="实际标识-app">` 提供无脚本首屏。需要特殊视口时传入完整的 `viewport`。页面内的模块脚本只导入本页控制器和公共入口，用同一根 ID 调用 `registerToolPage`。
3. 控制器放在 `src/lib/<id>/<id>-controller.ts`。用传入的 signal 绑定监听，清理函数释放定时器、观察器和设备资源，异步完成后检查 signal 与当前操作归属。让纯规则独立于 DOM。浏览器端禁止引入其他工具控制器、服务端、Node、Worker 绑定及验证脚本。确需管理员默认值才加数据、字段和对应守卫。
4. 在独立副本执行 `npm run check:content`、`npm run build`、`npm run verify:tools`。沿用 Clock、Focus、Transfer 顺序对照，检查新页入口、首次和重复进入、返回后资源释放、索引排除与按页加载。删除本模块和登记项后从空输出重新构建，确认原路径、链接、脚本和索引都没有残留。正式改变工具清单时，另核对沉浸页 SEO 专项的站点清单断言。

`verify:tools` 用独立系统 Chrome 检查静态首屏、脚本加载、链接和历史往返、延迟请求以及内容搜索。报告见 `output/playwright/` 下的 `tool-inputs.json` 和 `tool-navigation.json`。防息屏请求和缓存事件使用模拟。真实后台与一小时资源检查另用 `npm run verify:immersive-entry-seo-performance -- --owned-chrome`，在 Linux 上需要可用的 X11 显示和 Xephyr。

### 静态后台导航

[admin-nav.js](public/admin/admin-nav.js) 同步加载。工作台首屏和内容树都使用同一个 hash 解析器。菜单短名用 `label`，需要区别的标题用 `title`。已有集合和单例以 [CMS 配置](public/admin/config.yml) 为准，独立页的 `page` 对应文件名和 `data-admin-page`。直开源文件用 .html，Pages 用目录或无扩展名地址。保持原 OAuth、自托管 CMS 与 GitHub 登录边界。

后台顶栏的 **Clock** 和 **Focus** 分别管理各自的默认背景与参数。两页共用 `src/assets/bg/`，图片按最大宽度 2560px、单张上限 800 KiB 转存为 WebP。3.2 上线前请先发布或清理浏览器中的旧本地草稿，`config.yml` 变更会更新 Sveltia 配置摘要，旧备份可能失效。

Sveltia 0.182.0 在两个单例间直接切换时可能只更新标题，编辑区为空。`admin-nav.js` 在工作台内先通过单例集合路由退出旧表单，再让原导航打开目标，不增加历史记录。升级 CMS 时复测首页设置、Focus、Clock 连续切换及前进后退，确认上游修复后可移除这段兼容处理。

构建后运行 `npm run verify:admin-workspace` 与 `node "scripts/verify/verify-admin-navigation.mjs"`。后者在隔离的内存仓核对两种地址、首屏与实际编辑目标、移动菜单及独立页返回，报告在 `output/playwright/admin-navigation.json`。涉及写作和内容树的回归另跑 `verify:admin-writing`、`verify:content-tree` 与 `verify:content-sync`，保存测试只用模拟数据。

## 目录索引

- `src/content/posts/`：展示分析 / 博客长文
- `src/content/notes/`：随心记录 / 图文动态
- `src/assets/bg/`：Clock 与 Focus 共用的 WebP 背景源图
- `src/data/home.json`：首页设置
- `src/data/clock-defaults.json`、`src/data/focus-defaults.json`：各页管理员默认设置，含 `defaultBackground`
- `public/admin/`：自托管 Sveltia CMS 与配置
- `scripts/check-content.mjs`：构建第一步的内容与配置守卫
- `scripts/verify/`：浏览器和静态契约回归

完整开发约束见 [CLAUDE.md](CLAUDE.md)，日常后台操作见 [docs/后台上手指南.md](docs/后台上手指南.md)，需求与演进记录见 [docs/需求文档.md](docs/需求文档.md)。
