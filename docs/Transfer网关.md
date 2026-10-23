# Transfer 受鉴权网关

S017 提供最小 HTTP/WS 探针，尚无房间、成员、RTC、消息或文件传输。页面保持未连接。实现路径为根 `functions/api/transfer/[[path]].js` → `server/transfer/gateway.mjs` → 独立 `TransferRoom` DO；独立 Worker 的公网 fetch 一律 404，配置关闭 workers.dev 和 preview URLs，无自定义公开路由。

修改 `functions/api/transfer/`、`server/transfer/` 或独立Worker前读取[项目开发规范](开发规范.md)，名称/绑定对照[资源名称清单](资源名称清单.md)。`http-response.mjs`负责通用JSON响应策略，`access.mjs`负责鉴权和鉴权错误映射。

## 配置与信任边界

Pages 和独立 Worker 都需配置服务端 `ACCESS_ISSUER`、`ACCESS_AUD`，分别为真实 Access team origin（`https://<team>.cloudflareaccess.com`，不带路径）及该应用 AUD。默认配置未填这些值，API 返回 503。JWKS 只能从配置 issuer 的 `/cdn-cgi/access/certs` 获取；验 RS256 签名、iss/aud/exp/nbf 和非空 sub，不信任邮箱头、成员 ID 或 token 自带的密钥地址。网关丢弃自报内部身份头，DO 再验原始 JWT；不会把身份或 JWT 返回前端、写日志或存储。

本地测试仅在回环请求与回环 HTTP issuer 同时成立时接受隔离 JWKS。测试脚本临时生成私钥、JWT、公钥服务，私钥/JWT 仅在内存；隔离 issuer/AUD 仅写 Git 忽略的 `output/s017-gateway/worker.local.json`，不进入生产配置。没有 skipAuth、浏览器长期密钥或 query token。

## 运行与验证

代码根使用既有 Node 22 和 npm，执行：

```bash
npm ci
npm run build
npm run verify:transfer-gateway
npm run verify:transfer
npm run verify:immersive-entry-seo-performance -- --entry-only
```

依赖已安装时跳过 npm ci。网关脚本启动回环随机端口的 JWKS、`wrangler dev` 独立 Worker、`wrangler pages dev dist`，通过 `--do TRANSFER_ROOM=TransferRoom@<隔离worker名>` 连接真实 workerd。结束关闭全部临时服务和 socket；报告与日志在 `output/s017-gateway/`。此测试无需云登录，不能证明云端 Access 或云 WS101 已通过。

构建先保留静态 Astro/Pagefind 产物，再生成仅含 API 父/子路径的 `_routes.json`。`functions/` 为根源码，不放入 public，不引入 Astro adapter。Wrangler 单独编译 Functions；DO 的 SQLite migration 仅是待部署声明，本地运行或 dry-run 不代表云端 namespace 已创建。

| 探针 | 行为 |
| --- | --- |
| GET `/api/transfer/probe` | 已验签的最小状态，无房间或成员身份 |
| GET `/api/transfer/ws` | 已验签 WS101，仅接受精确 `{"type":"ping"}`，回复 pong |
| API 父路径及未知子路由 | 先鉴权，再返回 404 |
| 缺 token / 非法 token | 401 |
| 缺配置 / JWKS 故障 / 绑定不可用 | 503 |

跨源 Origin 拒绝，query 拒绝；无 Origin 的受鉴权 CLI 探针允许。

探针限制：总 16 条、每主体 2 条连接；每主体 HTTP/握手每 10 秒 20 次、最多 256 个临时计数项；单 socket 每秒 10 条、文本最多 1024 字节，拒绝二进制与其他消息。连接最长 60 秒且不超过 JWT exp，DO Alarm 按最早到期关闭。在线计数、到期及 WS 消息窗口放 attachment，可用于 Hibernation 恢复；HTTP 计数为内存窗口，重启/休眠后可重置，不能代替正式云层配额。退出关闭 socket，无正文存储；只调度 Alarm，不写聊天、文件或身份记录。这些是探针保护参数，S018 的六人成员与 S007 的长时租期须独立实现。

## 云端门槛与后续接入

先验证受保护隔离 hostname，再部署探针。Access 应保护 `/transfer`、`/transfer/`、API 父/子路径及 WS；使用 hostname/path-based Access。官方 Worker-level Access 当前不支持 WS 升级，不能以此替代真实 101 验证。隔离 Pages 的 pages.dev/preview 及 Worker workers.dev/preview 入口也必须拒绝或关闭；静态博客/admin/真实 404 继续验证。公开静态 `_routes.json` 只决定 Functions 调用范围，不是 Access 保护。

本次未部署云资源，未改生产、DNS、Access、名单、Secret、OAuth、TURN 或计费。当前本地绑定名 `TRANSFER_ROOM` 指向计划中的独立 `ruansilver-transfer-room`；云部署前先创建经审核的隔离 Worker、核实 SQLite/免费账户条件，再配置隔离 Pages 绑定与两端 issuer/AUD，取得受邀测试身份，完成匿名拒绝和授权 WS101。生产自动构建仍为 `npm run build`，不能把本地代码 push main 当作无影响同步。

官方依据：[Pages DO 绑定](https://developers.cloudflare.com/pages/functions/bindings/#durable-objects)、[路由](https://developers.cloudflare.com/pages/functions/routing/)、[JWT 校验](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)、[Access WS 限制](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)、[DO WebSocket](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)。平台说明与账户实测分别记录；S017云门槛证据保留；S019只读列表更新见资源名称清单，列表可读不代表云鉴权/WS门槛已通过。
