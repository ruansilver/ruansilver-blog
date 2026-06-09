# ruansilver

阮银的个人数字星球 —— 设计 · 思考 · 记录。

- **框架**：Astro 5（以静态为主）
- **后台**：Keystatic（`/keystatic`，本地模式；部署后切 GitHub 登录）
- **正文引擎**：Markdoc
- **部署**：Cloudflare Pages + 域名 ruansilver.com

## 本地开发

```bash
npm install
npm run dev      # 站点 + /keystatic 可视化后台（http://localhost:4321）
npm run build    # 生成 dist/（纯静态产物）
```

- 内容：`src/content/posts/`（展示分析·长文）、`src/content/notes/`（随心·图文动态）
- 首页设置（头像/用户名/签名/社交）：`src/data/home.json`
- 设计系统：`src/styles/global.css`

需求与设计记录见 `docs/需求文档.md`；**开发上手、目录地图与「别推翻」红线见 `CLAUDE.md`**；后台使用见 `docs/后台上手指南.md`。
