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

Clock 和 Focus 的页面脚本各自调用 [registerToolPage](src/lib/tool-page.ts)。控制器只持有本次挂载的根节点和 AbortSignal，返回清理函数。离开时释放定时器、监听、弹层和设备资源。缓存中的文档保留计时状态，恢复时按时间戳校准。Transfer 的离房和页面隐藏仍由传输模块区分。

`npm run build` 后运行 `npm run verify:tools`，查看 `output/playwright/tool-inputs.json` 和 `tool-navigation.json`。该入口用独立系统 Chrome 验证静态首屏、脚本加载、链接和历史往返、延迟请求以及内容搜索。防息屏请求和缓存事件使用模拟。真实后台与一小时资源检查另用 `npm run verify:immersive-entry-seo-performance -- --owned-chrome`，在 Linux 上需要可用的 X11 显示和 Xephyr。

## 目录索引

- `src/content/posts/`：展示分析 / 博客长文
- `src/content/notes/`：随心记录 / 图文动态
- `src/assets/bg/`：Clock 与 Focus 共用的 WebP 背景源图
- `src/data/home.json`：首页设置
- `src/data/immersive-pages.json`：两页管理员默认背景
- `src/data/clock-defaults.json`、`focus-defaults.json`：管理员默认设置
- `public/admin/`：自托管 Sveltia CMS 与配置
- `scripts/check-content.mjs`：构建第一步的内容与配置守卫
- `scripts/verify/`：浏览器和静态契约回归

完整开发约束见 [CLAUDE.md](CLAUDE.md)，日常后台操作见 [docs/后台上手指南.md](docs/后台上手指南.md)，需求与演进记录见 [docs/需求文档.md](docs/需求文档.md)。
