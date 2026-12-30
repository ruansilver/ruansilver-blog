# Transfer 受鉴权网关

S017提供鉴权探针；S023增加自动房间与六人成员服务端（创建、入房、名单、改名、退出）。S025/S026接通页面和成员交互，S027提供受鉴权同房定向信令；S028接入原生RTC/DataChannel原文收发、真实逐端状态和接收确认。S029拆分后，S030已验证六人正常Mesh/原文广播和成员替换；S031已拆为S033逐目标故障、S034 ACK身份/待确认、S035精确保护边界，S032拆为S036六人生命周期与S037综合UI/完整合计验收。S043增加[双端RTC文件会话](文件会话与背压.md)；产品文件UI/原生落盘待S044，resume仍未实现。实现路径为根 `functions/api/transfer/[[path]].js` → `server/transfer/gateway.mjs` → 独立 `TransferRoom` DO；独立 Worker 的公网 fetch 一律 404，配置关闭 workers.dev 和 preview URLs，无自定义公开路由。

修改 `functions/api/transfer/`、`server/transfer/` 或独立Worker前读取[项目开发规范](开发规范.md)，名称/绑定对照[资源名称清单](资源名称清单.md)。`http-response.mjs`负责通用JSON响应策略，`access.mjs`负责鉴权和鉴权错误映射。

S040新增独立桌面保存模块与真实原生picker验证，S056已接入产品文件收发和基本操作，S057/S047继续扩展与原生产品验收；生命周期、选择已有文件会立即清空的边界和验证命令见[文件保存验证](文件保存验证.md)。S041已拆为S042[有界文件帧/增量校验](文件协议与校验.md)→S043双端RTC文件会话→S044产品接入/真实落盘；不能把模块或保存夹具当作产品文件传输完成。

## 配置与信任边界

工具用户API在Pages和独立Worker都需配置服务端 `ACCESS_ISSUER`、`ACCESS_AUD`，分别为真实 Access team origin（`https://<team>.cloudflareaccess.com`，不带路径）及该应用 AUD。默认配置未填这些值，API 返回 503。JWKS 只能从配置 issuer 的 `/cdn-cgi/access/certs` 获取；验 RS256 签名、iss/aud/exp/nbf 和非空 sub，不信任邮箱头、成员 ID 或 token 自带的密钥地址。网关丢弃自报内部身份头，DO 再验原始 JWT；不会把身份或 JWT 返回前端、写日志或存储。

本地测试仅在回环请求与回环 HTTP issuer 同时成立时接受隔离 JWKS。测试脚本临时生成私钥、JWT、公钥服务，私钥/JWT 仅在内存；隔离 issuer/AUD 仅写 Git 忽略的 `output/s017-gateway/worker.local.json`，不进入生产配置。没有 skipAuth、浏览器长期密钥或 query token。

## 运行与验证

代码根使用既有 Node 22 和 npm，执行：

```bash
npm ci
npm run build
npm run verify:transfer-gateway
npm run verify:transfer-rooms
npm run verify:transfer-room-browser
npm run verify:transfer-signaling
npm run verify:transfer-rtc
npm run verify:transfer-rtc-mesh
npm run verify:transfer-rtc-faults
npm run verify:transfer-rtc-acks
npm run verify:transfer-rtc-limits
npm run verify:transfer-rtc-lifecycle
npm run verify:transfer-rtc-ui
npm run verify:transfer-file-session
npm run verify:transfer-rtc-observers
npm run verify:transfer-launcher-evidence
npm run verify:transfer
npm run verify:immersive-entry-seo-performance -- --entry-only
```

房间 launcher（含以上全部房间/信令/RTC入口）统一为每次创建独占 `output/transfer-rooms/run-<PID>/`；目录已存在就失败，不复用旧PID结果。启动行 `TRANSFER_RUN` 直接给出launcherPid/outputRoot/reportPath，结束行 `TRANSFER_RESULT` 及同目录 `run-result.json` 给出五个回环端口和本次全部报告的绝对路径、mtimeUtc、sizeBytes。不要猜旧固定目录或把早期失败当完整结果；进入运行时前失败可能只分配JWKS端口。所有阶段错误只输出stage/name；正常运行仍完整等待真实122秒空房TTL，串行组合flags可避免重复启动运行时。持久目录也绑定本次PID，只按本次记录核查和回收。

S054的独立RTC与共享Mesh观察器复用 `transfer-rtc-frame-metadata.mjs`，严格以label+protocol区分文字/文件/其它通道；只解析字符串，文件binary保留大小和方向，故障/文字预算按文字业务过滤。两种初始化脚本各把元数据函数与observer放在同一脚本中，避免依赖独立init script的执行顺序；文字/文件各唯一、可靠有序及权威targetWasMember断言保留。`verify:transfer-rtc-observers` 为确定性API形状夹具，检查跨通道误注入、binary/view/Blob、错误protocol及安全元数据；`verify:transfer-launcher-evidence` 给所有CLI模式明确注入早期断言失败，检查安全失败、PID路径和准确mtime，不冒称实际五端口/产品运行。

实际 `--rtc` 和 `--mesh` 另用生产文件编码器在已建立的产品原生文件DC双向发送过期cancel与无当前transfer的binary/view/Blob，核对可信接收、精确大小、文字计数/消息行不变及健康通道，然后继续原真实文字ACK回归。此为明确注入的原生观察专项，没有发起产品文件offer或保存；S056已接入产品基本收发并验证实际submitted消费；S057扩展产品矩阵、原生授权落盘由S047继续。

依赖已安装时跳过 npm ci。网关脚本启动回环随机端口的 JWKS、`wrangler dev` 独立 Worker、`wrangler pages dev dist`，通过 `--do TRANSFER_ROOM=TransferRoom@<隔离worker名>` 连接真实 workerd。结束关闭全部临时服务和 socket；报告与日志在 `output/s017-gateway/`。此测试无需云登录，不能证明云端 Access 或云 WS101 已通过。

`verify:transfer-rtc-ui`（`--rtc-ui`）将真实六人综合UI与替换新人主动广播报告保存到 `output/transfer-rooms/run-<PID>/`。本人行显示“本机”，其他成员按实际通道状态显示；聊天网格使用可收缩列，避免320宽输入区撑出视口。检查菜单/昵称编辑/焦点/滚动、390和320宽两主题、合法长昵称逐端结果及新人五收五ACK；模拟visualViewport与真实原生流量分列，ACK gate只暂缓实际send。失败报告仅stage/name及资源/帧元数据，截图为合成测试内容；不代表真机键盘、文件或云接入。

`verify:transfer-rtc-lifecycle`（房间 launcher 的 `--rtc-lifecycle`）在 `output/transfer-rooms/run-<PID>/` 保存六人生命周期报告：首次协商原生结果的定向方法 gate、真实签名 JWT 到期、实际 Astro 软导航/reload、明确标注的合成 pagehide/pageshow、幸存对象保持与末人退出旧码失效。gate 不替代原生 API，释放后等待实际 settle；SDP 仅内存，报告区分 native 流量与合成事件；合成场景先等当前文档的真实 pageshow，避免混入 reload 尚未结束的系统事件。reload 记录真实 pagehide 时旧 realm 的 PC 关闭及 DC 关闭发起状态，并另查幸存端关闭；不声称真实 bfcache/真机前后台。S032 已拆为 S036 生命周期和 S037 综合 UI/完整合计验收；后者完成前不细化文件步骤。

构建先保留静态 Astro/Pagefind 产物，再生成仅含 API 父/子路径的 `_routes.json`。`functions/` 为根源码，不放入 public，不引入 Astro adapter。Wrangler 单独编译 Functions；DO 的 SQLite migration 仅是待部署声明，本地运行或 dry-run 不代表云端 namespace 已创建。

| 探针 | 行为 |
| --- | --- |
| GET `/api/transfer/probe` | 已验签的最小状态，无房间或成员身份 |
| GET `/api/transfer/ws` | 已验签 WS101，仅接受精确 `{"type":"ping"}`，回复 pong |
| API 父路径及未知子路由 | 先验证工具Access，再返回404 |
| 缺 token / 非法 token | 401 |
| 缺配置 / JWKS 故障 / 绑定不可用 | 503 |

跨源 Origin 拒绝，query 拒绝；无 Origin 的受鉴权 CLI 探针允许。

探针限制：总 16 条、每主体 2 条连接；每主体 HTTP/握手每 10 秒 20 次、最多 256 个临时计数项；单 socket 每秒 10 条、文本最多 1024 字节，拒绝二进制与其他消息。连接最长 60 秒且不超过 JWT exp，DO Alarm 按最早到期关闭。在线计数、到期及 WS 消息窗口放 attachment，可用于 Hibernation 恢复；HTTP 计数为内存窗口，重启/休眠后可重置，不能代替正式云层配额。退出关闭 socket，无正文存储；只调度 Alarm，不写聊天、文件或身份记录。这些是探针保护参数，与下述房间规则分别执行；S007的长时续接仍未实现。

## 云端门槛与后续接入

先验证受保护隔离 hostname，再部署探针。Access 应保护 `/transfer`、`/transfer/`、API 父/子路径及 WS；使用 hostname/path-based Access。官方 Worker-level Access 当前不支持 WS 升级，不能以此替代真实 101 验证。隔离 Pages 的 pages.dev/preview 及 Worker workers.dev/preview 入口也必须拒绝或关闭；静态博客/admin/真实 404 继续验证。公开静态 `_routes.json` 只决定 Functions 调用范围，不是 Access 保护。

本次未部署云资源，未改生产、DNS、Access、名单、Secret、OAuth、TURN 或计费。当前本地绑定名 `TRANSFER_ROOM` 指向计划中的独立 `ruansilver-transfer-room`；云部署前先创建经审核的隔离 Worker、核实 SQLite/免费账户条件，再配置隔离 Pages 绑定与两端 issuer/AUD，取得受邀测试身份，完成匿名拒绝和授权 WS101。生产自动构建仍为 `npm run build`，不能把本地代码 push main 当作无影响同步。

官方依据：[Pages DO 绑定](https://developers.cloudflare.com/pages/functions/bindings/#durable-objects)、[路由](https://developers.cloudflare.com/pages/functions/routing/)、[JWT 校验](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)、[Access WS 限制](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)、[DO WebSocket](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)。平台说明与账户实测分别记录；S017云门槛证据保留；S019只读列表更新见资源名称清单，列表可读不代表云鉴权/WS门槛已通过。

## 房间服务端契约（S023；S025页面接入）

| 路径/事件 | 约束和结果 |
| --- | --- |
| POST /api/transfer/rooms | 不带body/query；服务端分配Room-十二位数字，201仅返回roomCode。私有allocator最多六次碰撞重试；客户端不能指定创建码 |
| GET /api/transfer/rooms/<code>/ws | 受保护WS；前缀大小写不敏感、可只用十二位数字，规范输出Room-；不存在/失效410，非WS426 |
| join-required → {type:"join"} | 握手后仅pending，不是成员；5秒内首包join，最多12个pending，首包和成员控制帧≤1024字节；joined专用RTC信令例外见下文 |
| join-accepted | roomCode、服务端memberId/displayName、含自身的members；每个成员有memberId/displayName/label，最多六个socket会话，同Access主体多标签各占一位 |
| peer-list | 权威全量members快照；入房/改名/退出时发送，重名label附当前成员互异的ID短后缀 |
| rename | 只接受type/displayName，NFC规范化、去首尾空白、1～24个Unicode码点，拒绝控制/格式字符。显示名作为文本数据，消费者必须textContent渲染 |
| leave / left | 实际连接本人退出，先撤销成员再关闭；基础断线也释放，不实现跨socket恢复 |
| ping / pong | 经过权限到期检查；WS打开/入房均不能解释为RTC连通 |
| error | room-full、already-joined、invalid-display-name、unsupported-message等；memberId/senderId等客户端身份选择字段不改变权威状态 |

命名/职责：gateway只处理鉴权、Origin/方法/路径/空body及namespace映射；src/lib/transfer/room-code.mjs是浏览器/服务端共享的码规范化唯一实现，server/transfer/room-code.mjs只重导出解析并负责随机生成；request-body复用网关/DO的有界空流读取（workerd空POST可能有非null空流）；RoomMembership负责分配/房间与成员生命周期；TransferProbe提取原探针实现，TransferRoom保持既有导出和v1迁移身份，仅按用途分派，不新增空框架或云资源。既有probe HTTP/WS契约不变。

逻辑namespace名字：room-allocator和room:<Room-十二位数字>；均属于已有TRANSFER_ROOM绑定，不是新Worker/DO class或迁移。内部/internal/transfer/rooms/<code>只由allocator经私有绑定调用，公网Worker/gateway不暴露初始化入口，两端仍复验原JWT。

限控：allocator持久固定60秒窗口，总60次、每主体6次创建；主体仅存SHA-256摘要计数，窗口到期deleteAll，主体数受总计数限制。房间握手每主体10秒30次、最多64临时主体桶（内存，休眠后可重置）；每socket成员控制每秒10帧，pending总量12；joined信令独立计量见下文。它们是本地服务端防护，不能冒充Cloudflare预算/账户额度或全云接入验收。

生命周期：新建且未join房间120秒清理；首次join后不受旧空房TTL影响，也不按聊天静默失效。成员有效期取JWT exp和入房握手后一小时的较早值，消息与Alarm均检查。基础关闭即释放，末人退出关闭pending、deleteAlarm/deleteAll；S007仍须实现resume哈希/保留位/轮换与旧socket竞态，当前不承诺长时续接。元数据仅room marker、创建额度及活socket附件；不存JWT/邮箱/正文/文件/译文。Alarm可能延迟，路径读取也校验到期；选用Hibernation API不等于已强制观测生产休眠。

活跃码冲突不会覆盖原房间，旧码join从不创建。完全删除marker后随机将来重新抽中某个旧十二位数字仅有概率保证；不保留永久墓碑，不宣称数学上永不复用。

验证脚本保存真实Pages→DO/JWT/WS证据（并发六人容量、身份、跨房、限控、真实时间到期和空房TTL），另将碰撞/最后发送失败等难以通过网络强制触发的分支标记为Node定点夹具。S025新增产品真实浏览器创建/凭码/分享/退出、ack前等待与基本取消验证；S026补齐实际六浏览器、改名/DOM文本安全与软导航等竞态验收；云端Access/保护域/绑定/WS101和费用门槛保持未通过。


## 页面会话与失败分类（S025）
控制器协调页面状态与操作世代，room-session.ts负责一个可取消会话的fetch/WS/有限超时和关闭责任，视图把权威成员映射为展示字段。生产只有join-accepted进入chat；peer-list局部更新名单，保留草稿/附件/焦点/菜单。没有RTC时，单人等待成员加入，多人等待连通；WS101与普通HTTP诊断均不是入房证明。

浏览器WebSocket error不会提供握手HTTP状态（[WHATWG](https://websockets.spec.whatwg.org/#feedback-from-the-protocol)）。失败后普通同源GET既有/ws路径，带相同Access保护：401+已知Access错误映射授权过期，410+room-expired映射失效，503/429/426/网络失败/HTML/未知结果映射暂时不可用；满员只由房间WS业务错误确认。查询发生在socket/pending创建前，不占名额、不续空房TTL、不初始化旧码，也不返回成员或身份；426仅表示查询当时仍存在，不能保证下一次加入。

426应用响应补Upgrade: websocket；本地真实Pages→DO路径的外部HTTP响应未保留该头，浏览器和普通网络客户端均读到null，应用级Node夹具可读到websocket。分类不依赖此头，不把本地观测当作云端HTTP行为保证。云端Access可能在应用前跳转，前端不跟随诊断/创建重定向，不保证未经验证的云环境都能直接返回本地JSON错误。

退出/取消/卸载先撤销回调、abort请求，再尝试leave并关闭socket。迟到201不会继续开WS，留下的新空房由服务端有限TTL清理；不自动重连或实现resume。S025时消息/附件均不可用，文字由S028接通，S048把附件改为[实际File草稿](附件草稿.md)与独立源身份，S056已通过dispatch接统一提交、聚合逐端文件行与真实保存操作；只按片读取当前传输源，不存浏览器JWT。verify:transfer-room-browser复用真实JWT/JWKS及独立Pages/DO启动方式，并随后运行原16组房间回归；withheld ack和503为明确标注的网络控制观察，主创建/加入/退出使用实际服务。


## 本人改名与完整本地浏览器验收（S026）

S026时room-session只暴露dispose/rename专用操作；S027增加下述信令操作，rename仅发送type/displayName。同一会话至多一个待确认改名，页面禁用本次表单，服务peer-list中本人的NFC/trim后名字与请求目标一致才结束编辑；invalid-display-name只在表单反馈。提交前取消/Esc不发送请求并恢复焦点，关闭弹窗后的旧异步结果不能删除后来打开的编辑表单。名单继续采用textContent和memberId局部更新，不清理草稿、附件或菜单。

改名等待5秒。现有契约没有请求编号，超时后仍接收权威名单，但本会话不再发送改名，提示重新入房后重试，防止迟到错误误结算下一命令。断线诊断/取消/卸载会清除改名计时器并结算等待。此处不增加resume、自动重连或新WS字段。

verify:transfer-room-browser保留原11组产品检查，增加六个独立BrowserContext的一致名单、并发第七人拒绝/最后空位争抢、跨房/同名/Unicode/字面HTML、真实复制和受限手工回退，以及实际Astro软导航后名额释放。原生WebSocket的迟到101由隔离回环原始HTTP代理暂缓实际Pages响应，确认浏览器仍为CONNECTING后取消/导航；真实201、join ack和改名超时/异常使用明确标注的网络控制。pagehide/pageshow是合成生命周期事件，与实际软导航证据分开。随后仍跑原16组服务端回归；具体通过数量与证据在版本S026资料，不把本地结果当作云端、真机、RTC或强制休眠验证。


## 定向RTC信令（S027）

仅已有joined socket可发送`rtc-signal`。入站精确字段为`type`、`targetMemberId`及以下两者之一；不接受来源/房码/正文/文件/ACK/进度/取消等额外字段。目标限定本DO内仍有效的其他joined成员；来源只取当前socket附件的memberId。转发只带`type:rtc-signal`、`fromMemberId`与原负载；只送目标，不广播、不缓存、不补发。

- `description:{type:"offer"|"answer",sdp:string}`：UTF-8最多16KiB，SDP为v=0、可打印行且恰好一个application数据通道m段，不接受音视频段。这里只验证有界的数据通道信令形状；最终SDP语义仍由RTCPeerConnection验证。
- `candidate:RTCIceCandidateInit|null`：精确candidate/sdpMid/sdpMLineIndex/usernameFragment字段；candidate字符串最多2048字节、单行ICE形状，mid/ufrag最多256个ASCII字符，index为0～65535整数。null/空candidate允许结束候选；可选mid/index未给时最终由RTC层判断合法性，不把封闭字段形状视为addIceCandidate必然成功。

入帧先以24KiB绝对上限拒绝再解析；成员控制仍最多1024字节/每秒10帧。每socket信令独立固定窗口：每秒64帧和256KiB、每60秒256帧和1MiB；非法信令尝试也计数。超限1008/signal-rate-limited关闭并释放，二进制或绝对过大1008/invalid-message；保留pending/lease/Alarm规则，不因信令续租。有限计数写附件供重建，SDP/ICE不写附件、storage或日志。固定窗口边界允许相邻窗口突发；这些是应用本地防护，不是云账户预算。

`rtc-signal-error`只返回`targetMemberId`（合法UUID或null）和`error:invalid-signal|target-unavailable`，不回显负载，也不提供跨房身份信息。自身/未知/跨房/离开/过期目标统一unavailable。目标send失败撤销目标并向幸存者广播名单，源不因目标故障被移除；错误回包自身失败也撤销该连接并刷新名单。没有送达回执或服务端重试。

共享验证唯一实现为`src/lib/transfer/rtc-signal.mjs`，供DO与浏览器复用；没有Node/Cloudflare依赖。RoomSession增加`sendSignal(targetMemberId,payload):boolean`及可选signal/signalFailed回调。发送前检查当前权威名单、会话和有界WS发送队列（bufferedAmount大于256KiB则拒绝），boolean仅表示本地已交给WS。收到已离开/自身/非法来源信令忽略，dispose撤销监听/名单；不自动重连。专属信令错误和普通unsupported-message不会结算改名，invalid-display-name才影响该操作。S027时controller/view不调用信令，S028接入方式见下节。

`verify:transfer-signaling`复用真实JWT/JWKS→Pages→DO，附带原房间回归；真实Chrome五条RTCPeerConnection仅产生SDP/ICE并计量字节/突发，原生WS通过生产RoomSession进行信令。边界扩大SDP、强制send失败/附件重建/分钟预算、合成迟到MessageEvent分别标为夹具；无产品DataChannel/公网/强制生产休眠结论。精确测量/验证记录归版本S027证据。后续RTC消费者须捕获SDP/ICE处理错误、处理协商碰撞与候选先后，并将新连接资源接入既有清理责任。

## 原生RTC与原文（S028）

`rtc-session.ts`拥有每对连接、通道、有限信令/ICE队列及确认计时器；controller协调权威名单、UI草稿/附件与mount→cleanup；view只展示文本。每对权威UUID较小者唯一发offer并创建`transfer-text-v1`可靠有序通道，另一端只answer/接通道。S043由同一offer端同时预建独立transfer-file-v1可靠有序通道，按label/protocol保证两者各唯一；文件故障不取消文字保护。固定双通道没有双方重协商，不使用半套perfect negotiation；未来动态通道/ICE restart需要重新审视此契约。每对串行至多64个待处理信令，远端SDP前至多64个ICE；角色不符、重复SDP、原生API异常或30秒未连通只关闭该对。没有自动重建、STUN/TURN服务或云端可靠性声明。

只有DataChannel open且PC connected才计连通；名单/改名保持状态。单人等待成员，部分通道连通显示partial，断开/失败不会清房。离开、授权失败、软导航/pagehide关闭所有PC/DC、撤销事件/候选/计时器，旧异步不发送、不回写。S007仍须实现健康RTC跨WS轮换和续接。

文字帧精确为`{type:"text",sequence,text}`，确认帧为`{type:"text-ack",sequence}`。来源从绑定peer取得，消息ID为`memberId:sequence`；同来源有序，序号允许空洞，新成员不补历史，重复/倒退不重复显示。未知字段（含自报senderId）拒绝。原文保持空白/Unicode，不转换HTML，textContent展示。原文最多8KiB UTF-8，wire最多52KiB（覆盖JSON转义），还检查协商maxMessageSize；发送队列256KiB，无应用正文重试队列。每peer接收固定秒窗128帧/256KiB、最多32条待确认广播。这些文本保护不限制未来文件大小。

发送目标取当时所有权威其他成员，逐端显示未发送/等待确认/已确认接收/未确认接收；ACK代表接收应用接受，不代表已读。10秒未确认或端点离开/关闭转未确认。至少一端排队才写本地消息并清空文字；完全失败保留草稿，部分成功不自动重发。S056起附件独立提交；只有实际successful offer的submitted才消费草稿，完全未提交保留，文字busy不代表文件busy。所有正文/ACK只走DataChannel和当前页内存/DOM，不进入信令、日志或持久化。显示语言仅影响接收端，发送原文保持独立。M06翻译配置与接入见本文末节。

`verify:transfer-rtc`在实际JWT/JWKS→Pages→DO上运行两个独立BrowserContext的产品原生RTC和双向文字，并用第三端观察部分故障；故意拦ACK、重排ICE、发送异常/坏帧及迟到Promise分别标记。原产品26组和信令9组的旧“无RTC”消费者同步更新；六人正常广播由S030补证，完整故障与生命周期矩阵由S033/S034/S035及S032继续承接，本地直连不代表受限公网/中继/真机通过。可一次复用运行时运行`npm run verify:transfer-rooms -- --browser --rtc --signaling`。


## 六人正常Mesh验证（S030）

`verify:transfer-rtc-mesh`复用真实RS256/JWKS→Pages→独立DO，在六个独立BrowserContext分别完成顺序入房、五人并发加入两种场景；核对每端五条活PC、各一文字/文件DC、十五对连接、UUID唯一offer/answer角色。每场景六个来源轮流及并发发送，原文/权威messageId/来源内顺序与每目标ACK均核对；另验证同名改名、满员拒绝、成员替换后的无历史和幸存连接对象保持、跨房隔离及退出清理。

独立观察器在测试Context临时包装native API，以权威信令关联remoteMemberId→PC→DC，调用原生方法，不伪造连通/ACK。SDP仅内存匹配，报告只保留ID、序号、大小、时刻、角色和状态；失败不输出正文assert diff。输出为`output/transfer-rooms/run-<PID>/`，可用`npm run verify:transfer-rooms -- --mesh --rtc`联合运行原双端回归和房间检查；原`--rtc`入口保留。配额检查在全新运行时首次创建时执行并记录小于60秒的批次耗时，以保证六次成功/一次限流的同窗口前提；不把跨固定窗的合法新配额误判为超发。

S030是本地正常通信证据；S031已拆为S033逐目标注入故障、S034 ACK等待/身份及S035精确限额边界，S032负责六人复杂生命周期、综合交互和原S004/S029合计验收。云端Access/绑定/WS101、中继、真机跨网络与20GB、性能/soak仍由原步骤补齐。


## 六人逐目标故障验证（S033）

`verify:transfer-rtc-faults`（或`verify:transfer-rooms -- --faults`）在独立的`output/transfer-rooms/run-<PID>/`运行六人故障矩阵，可与`--mesh --rtc`共用实际受鉴权运行时。每场景先核对六个独立Context、十五对原生连接和三十端侧PC/DC，再按权威remoteMemberId定位当前活对象。共享观察器在`transfer-rtc-mesh-observer.mjs`，正常入口保持；非JSON与未知帧仅记录类型/大小，观察失败不替代原生方法的结果。发送尝试、故意丢ACK/抛错、实际native发送和API拒绝分别记录，不输出正文/SDP/ICE/凭据。

覆盖首次协商的形状合法坏SDP（去除ICE必需属性，经真实服务转发后由native拒绝）、形状合法但native拒绝的ICE、关闭一个DC、定向背压/协商尺寸getter、定向send异常及ACK丢失；另用非JSON/未知帧检查观察器不会替产品制造异常。坏SDP通过旧目标退出和新ID补位进入首次协商；其它破坏场景各自重建六人，不假定failed同ID自动恢复。

验证四个健康目标精确原文/身份和逐端ACK，反向发送持续正常，故障对之外十四对的原PC/DC引用保持；可逆注入恢复后只有新提交向五端发送，旧消息不自动重发。五目标均被尺寸getter拒绝时草稿和附件保留，无本地成功消息或native发送；恢复后的明确提交才一发五收。ACK丢失等待十秒后仍显示未确认，ACK不代表已读。该本地矩阵不完成S034的ACK身份/32条待确认、S035精确上下限或S032生命周期/综合UI，更不代替云保护、中继与真机验收。

## ACK身份与待确认验证（S034）

`verify:transfer-rtc-acks`（或`verify:transfer-rooms -- --acks`）输出到`output/transfer-rooms/run-<PID>/`，复用真实验签、Pages→DO和原生RTC。三组场景各从六个独立Context与每端五个活连接开始；改名/同名/退出/同名新人、等待期间换人、十秒超时、不同peer或sequence的合成ACK与迟到ACK分别观察。合成native ACK和旧关闭通道的DOM事件明确标记，报告只保留ID、序号、字节、时刻和状态。

已确认和等待中的旧消息都按原memberId刷新结果标签。控制器保存RTC提供的最新TextSend快照，名单变化先由RTC结算离开目标，再局部刷新结果；离开目标沿用ID末8位回退，同名新人不能继承旧目标。消息节点、草稿、附件、焦点和滚动在名单变化时保持，快照随房间视图结束清理。ACK绑定peer.id/sequence、十秒结算和保护参数均未改。

容量场景定向丢一个接收者的ACK，在首条十秒前同时建立32条待确认，健康四端均确认。第33次返回busy，保留精确草稿/附件且五对均无新native text；一个有效ACK释放一槽后可显式发送下一条，busy不消耗序号。逐目标/序号检查没有自动重发，退出前核验仍在等待且退出结算早于自然超时；全部原生PC/DC在Context关闭前检查回收。S035仍负责精确保护边界，S032仍负责完整生命周期、综合UI及原合计验收；本地证据不替代云端、中继或真机验收。

## 精确保护边界验证（S035）

`verify:transfer-rtc-limits`（或 `verify:transfer-rooms -- --limits`）使用独立 `output/transfer-rooms/run-<PID>/`。每个原生场景从六个独立Context、三十端侧活PC/DC开始，覆盖8KiB原文、JSON转义、逐目标协商尺寸/发送缓冲，以及52KiB单帧、每peer秒窗128帧/256KiB。getter注入只证明guard及其后的native发送；对抗帧通过实际DC发送，以可信原生事件和实际接收时刻检查精确窗口，不伪造连通或ACK。正常8KiB原文的最坏JSON转义仍低于52KiB，正常发送wire超限分支据此记录不可达，不以原文超限冒充。

早到ICE缓存与含在途项的处理队列分别验证64允许/65拒绝：stripTypeScriptTypes直接导入当前生产模块，在独立Context保留原生PC，仅为处理队列悬停已完成native setRemoteDescription的方法Promise。逐项排空后缓存64个真实候选的重复输入，随后合法SDP须令64次native addIceCandidate成功；它不表示64个不同网络地址。夹具不经服务，服务预算保持开启，不能把夹具结论称作真实WS突发验收。报告只保留ID、序号、字节、时刻与状态，资源在Context销毁前检查closed；S032生命周期和原合计验收仍单独执行。


## S056产品文件基本闭环

运行前先build，再用npm run verify:transfer-file-product（launcher --file-product）。真实签名JWT/JWKS、Pages、独立DO和实际产品双浏览器使用原生RTC；仅picker/handle被明确注入，测试句柄写本次PID目录小样本，host独立复读摘要。覆盖多块/反向零字节与双方saved、文字ACK、拒绝新ID重试/忙碌反馈、queued源保持草稿及移除撤销、取消关闭、缺保存能力和退出。点击栈探针包住产品的同步click listener，不能用捕获listener后排microtask的标记推断冒泡阶段。

旧文字/成员回归需要断言附件保留时，使用transfer-file-test-helpers.mjs明确给文件DC单独注入高bufferedAmount（含未来替换通道），原文字getter/故障/预算/ACK不变；ACK32文字busy不能代替文件准入事实。room/rtc另验证真实submitted消费，所有文件binary观察仍按双通道身份筛选。S057保留完整产品尺寸/故障/gate/UI及容量/新人合计，S047保留原生GTK授权与host源目标hash，S039保留慢sink/总内存/原S005合计。


### S058 产品双向尺寸与提交独立性

`verify:transfer-file-product` 继续使用实际JWT/JWKS→Pages→独立DO→产品原生RTC，保存picker/handle仍为明确注入。产品专用被动探针只保留transferId、实际offer.chunkBytes、大小/偏移/累计ACK和摘要；两方向各测0/1/块前/等于块/块后/多块，并由host独立复读测试文件。双方写入gate同时held，分别释放，核对另一方向保存及文字原文/真实ACK；gate不代表原生磁盘阻塞。

文字独立性检查明确丢弃32个实际ACK，在原10秒窗口内证明文字busy但File仍offer/消费/保存，然后通过同一原生通道显式重放这些ACK序列；后续保留文字的ACK为正常接收方自动生成。反向检查仅临时改文件DC的bufferedAmount getter，文字仍成功，原File草稿无读取/无offer；恢复getter后用文字往返作观察屏障，再显式重交，WeakMap身份探针验证仍读取原选中File。恢复条件本身不触发自动重发。

S057已拆为S058～S062；多目标/容量、代表故障、started生命周期及完整UI合计由S059～S062继续，S047原生GTK与实际产品host源目标hash、S039完整故障/慢sink/总内存及20GB/移动/云门槛保持。本套件小样本、注入保存及gate不作为这些项目的验收结论。

### S059 产品容量、多目标和身份验证

提交提示区分有 queued 目标的已准入附件、真正因32源容量未准入的附件，以及同步 offer 失败后尚在清理的保留附件；排队与容量拒绝可同时提示。终态记录仍持源并占容量，关闭记录后保留草稿需显式发送。

`verify:transfer-file-product` 增加独立32源场景，首份保存后自动推进，其余31份拒绝；保留全部原 sourceId 核对恰好32次 offer。第33个实际 File 在混合排队和全部终态两阶段均保留且不读取，关闭一条终态记录后显式提交才读取原 File 并保存。三端代表检查以权威 memberId/transferId 证明部分保存、非终态进度、拒绝/取消后的显式重试只重发未保存者，保留主行/details/目标节点；两份同名不同内容独立核对 sink 和摘要，同昵称替换成员不继承旧责任，也不接历史 offer。

picker 探针按实际点击行的 transferId 关联 sink，逐目标 saved 与聚合 saved 分开核验；报告仅保存安全元数据。保存 I/O 和 write gate 仍明确注入，这些三端检查不代替S006六人文件矩阵。S060代表故障、S061 started清理、S062完整UI/原父DoD合计仍待执行。

## M06 管理员翻译配置

后台入口为 `/admin/translation.html`，从现有桌面/移动后台导航进入，复用同源Sveltia内容工作台的GitHub登录。内容树与翻译设置共用 `public/admin/github-auth.js` 读取既有 `sveltia-cms.user`，每个管理请求携带同一Bearer。

管理GET/PUT `/api/transfer/admin/translation`与POST同路径`/models`由网关精确分流到私有DO，DO每次只向固定 `https://api.github.com/repos/ruansilver/ruansilver` 查询一次，并严格要求GitHub响应的 `permissions.push === true`。当前规则沿用本站仓库写权限，无单独管理员邮箱、Access sub或GitHub用户ID名单。GitHub权限错误、限流、超时和无效响应均失败关闭。GitHub权限查询不进入模型计次，不持久化token。

独立Worker的 `TRANSLATION_KEYRING` 使用Worker secret，JSON结构为active版本名与keys字典，各版本值为随机32字节的base64。示意结构为 `{"active":"v1","keys":{"v1":"<32-byte-base64>"}}`，占位符须替换成安全生成的根密钥。Key明文与真实secret值只经受保护的运维渠道输入。

根密钥轮换依次增加新版本并指定active、暂保留旧版本，管理员重读并保存配置以重封密文，确认保存和实际调用使用新版本后再移除旧版。过早移除旧版会失败关闭。上游Base URL、API Key、当前模型与日/分钟上限通过页面保存，无需改代码或构建。更换地址须同时提交新Key，同一规范地址可省略Key保留。读响应仅有hasApiKey，保存后密码框清空。

Base URL 支持公共 HTTPS 根、末尾 /v1 及代理子路径。管理页与服务端共用 `public/admin/translation-base-url.js`，去除尾斜杠、补齐 /v1 后按规范地址比较。输入和最终序列化地址各限 2048 个字符，超限不截断、不保存、不更新 revision。若旧配置中的地址无效，管理员仍可加载并修正，保存时需输入新 Key。修正前普通用户看到原 revision 和不可用状态，模型列表与翻译均不计次、不发起上游请求。

列表从已保存连接的models读取，必要时手填模型ID并保存。列表成功、模型可调用和质量分别验收。配置通过revision原子比较保存，多管理员冲突须重新加载。调用无自动重试，上游重定向以manual接收后拒绝，Bearer不会转发到重定向目标。

新增API均在现有 `/api/transfer/*` Functions范围。管理员GET/PUT `/api/transfer/admin/translation` 与POST同路径 `/models`，普通GET `/api/transfer/translation` 只读配置代际/可用标志，POST `/api/transfer/translate` 只收语言、原文及revision。管理路径在DO验证GitHub仓库写权限，普通可用性/翻译路径在网关和DO验证工具用户Access。写入要求同源Origin及有界JSON。工具Access身份无法单独读写管理配置。

默认日1000/分钟20，上限按Asia/Singapore自然日和整分钟共享计数，管理员可维护日1～100000/分钟1～600。models与chat每次准入在调用前事务计次，失败、超时、已准入取消均保留，配置变更不清零计数。最多6个上游进行中调用，20秒整体期限、1MiB响应上限。无聊天/译文持久化，浏览器页内缓存有界，换语言/房间/卸载取消旧操作，翻译失败继续显示原文。

浏览器每次翻译前先读取配置。合法的新 revision 即使已停用，也会淘汰旧缓存并阻止旧响应回填。只有当前版本、当前批次的翻译 POST 返回 409 才会清空缓存。已经显示的译文保留到用户切换语言或重新翻译。失败可手动重试，每次重试重新检查配置。

自动翻译和单条翻译按聊天 Markdown 的代码范围跳过纯代码，不发起配置查询或翻译。混排消息的 POST 仍带完整原文。服务端将代码等受保护片段替换成占位符，模型只接收处理后的文本。恢复时从原文取回定界符、空格和换行。占位符缺失或重复时翻译失败。

本地专项入口为 `node scripts/verify/verify-translation-contract.mjs`、`verify-translation-service.mjs`、`verify-translation-runtime.mjs` 和 `verify-translation-admin.mjs`，在Node22运行。夹具与真实上游结果分列，实际服务与云端保护验收见当前2.1阶段证据。


### 管理路径与云保护匹配

云端Access按工具页面与工具用户API范围配置。管理页及精确管理API需要能使用GitHub凭据到达应用校验，整个hostname或整个/api/transfer/*一律要求邮箱OTP的策略须按管理路径重新核对。替代域亦按同一规则验证。

复用登录以同源页面为前提。隔离预览域使用该origin的CMS登录状态或显式隔离测试凭据。开发验证中的GitHub权限响应夹具与真实GitHub登录验收分列，M07继续负责实际云接入。


## Cloudflare Realtime TURN与额度保护

2026-11-12接入实现沿现有Functions→私有TransferRoom DO。`turn-budget`逻辑实例持久化账号用量、预算保护、签发限频和有效凭据，自己的alarm每分钟采集，独立于房间清理。管理页为`/admin/turn.html`，沿内容后台GitHub登录及固定本站仓库写权限。

### 服务端配置

| 配置名 | 用途 |
| --- | --- |
| CF_ACCOUNT_ID | 当前Cloudflare账号ID |
| CF_TURN_KEY_ID | 本站专用TURN Key ID |
| CF_TURN_API_TOKEN | 此TURN Key的签发及撤销令牌，存Worker Secret |
| CF_ANALYTICS_API_TOKEN | 本账号Account Analytics Read令牌，存Worker Secret |
| CF_BILLING_API_TOKEN | 本账号Billing Read令牌，存Worker Secret，可与监控令牌共用同一只读凭据 |
| CF_REALTIME_SUBSCRIPTION_ID | 可选，精确匹配Realtime订阅；初期无账单行时使用账期信息保守确定窗口 |

本机私密连接位置为`.local/cloudflare-turn.json`，文件0600、目录0700，已有独立Git忽略规则。真实令牌在Cloudflare创建并验证后保存。浏览器获得有期限的标准iceServers，长期令牌由独立Worker使用。

### 实际接口

- `POST /api/transfer/turn/credentials`接收`{roomCode,memberId,rtcGeneration}`，验证Access及房间成员。成功201返回`{available,iceServers,expiresAtMs,refreshAfterMs}`，时间单位均为毫秒，refreshAfterMs为相对收到结果后的续签延迟。
- `GET /api/transfer/admin/turn`返回settings、configured、usage、protection和billing，缺失用量为null。
- `POST /api/transfer/admin/turn/refresh`主动采集官方数据。
- `PUT /api/transfer/admin/turn/settings`接收revision、enabled、warningPercent、stopPercent和credentialTtlSeconds，revision冲突返回409。

管理员接口沿GitHub权限，普通凭据接口沿Access。写请求要求同源Origin。私有房间授权路径由DO内部使用，网关公开路由只接受上述明确定义路径。

### 默认保护与续签

默认80%预警、90%停签、凭据300秒。这些是工程默认值。后台可设置50～90%的预警、比预警更高且最多95%的停签、60～600秒TTL。服务端还按统计峰值、有效凭据剩余寿命和最多五个peer的流量估计预留余量，实际保护可能更早触发。100Mbps投影属于工程假设，官方公平使用提示不足以构成严格速率上限。

用量由账号全部TURN Key的官方出站数据、本站Key数据及每日Realtime账务组成。同一账期中，只用已结束且包含TURN的账务行抵扣该行完整覆盖的历史TURN分片。先处理最早结束的账务行，按时间顺序匹配分片，每次取行和分片剩余字节数的较小值，两边同时扣减。部分覆盖、进行中以及明确属于SFU或MoQ的用量仍计入总额，不能借用其他时段的抵扣量。

账号账期由API信息推导，按周期保留用量高水位和停签状态，新的已核周期释放上期保护。统计失败或过期会暂停签发/续签并撤销登记的活跃凭据，失败记录保留供alarm重试。当前最多24个有效凭据，撤销以有界集合并发处理。

暂时失去WS的保留成员，可在当前Access、原成员授权和120秒恢复宽限的交集内续签。退出、替换、旧RTC代际和过期继续拒绝。客户端按成员共享短期凭据，保留现有PC配置，relay路径按固定发起端执行ICE restart。已送出的offer重发同一SDP，接收端幂等重发缓存answer。WS恢复时立即重试失败凭据，健康凭据继续复用。

官方统计存在延迟，账务按日更新，凭据可重复使用且撤销传播需要实际验证，应用层保护仍有超额风险。[TURN Analytics](https://developers.cloudflare.com/realtime/turn/analytics/)、[凭据文档](https://developers.cloudflare.com/realtime/turn/generate-credentials/)、[FAQ](https://developers.cloudflare.com/realtime/turn/faq/)

管理接口的 `billing.coverageIntervals` 仍展示合并后的区间，逐行数量只在服务端缓存。新快照的 `usage.deduplicatedTurnBytes` 表示本次核算实际抵扣的字节数，最终共享估算仍受同周期高水位约束。旧快照缺少该字段时暂停签发，首次同步或签发检查重新核算。旧账务缓存缺少逐行数量时重读账务。后台自动读取恢复后撤销上次读取错误，保留当前保护原因、未提交的编辑及待确认的保存状态。版本冲突或保存结果未知时须显式重新加载。

### 验证入口

`npm run verify:turn`依次运行服务、客户端、Chrome原生协商与后台检查。原生脚本使用本机host路径和显式relay统计分类注入，包含1MiB File、延迟测试sink、续签、信令恢复及独立hash。Cloudflare真实allocation、跨凭据原有效期和官方账务字段需独立联调。当前云激活及本地验收恢复位置见资料仓S011的20261112-cloudflare-feasibility。


### 实际服务边界与应用侧主动保护

2026-11-12真实实验中，请求TTL60的原凭据在响应70秒后仍可建立新中继数据通道，原连接到约129秒仍转发。账号/Key聚合同期仍记录流量，username维度为零。撤销204后5～50秒也仍可创建不同分配。最终日更账务收费未知。此处按S011-D07记录当前证据，应用请求期限与撤销受理均缺少即时账务截断保证。

expiresAtMs表达本次服务端批准的应用使用期限。更新后的网页收到明确保护时关闭选中relay或无法确认路径的连接，普通临时网络/上游/限频失败可在已获期限内重试，到期仍未续签则停用中继，已确认直连保持。正在经中继传输的文件可能因此失败，旧页面需刷新以加载保护。选中candidate pair变化和晚getStats结果按peer/租约版本隔离，检查最长2秒，缺事件支持时仅保护态有界重查。

服务端204标记revocationRequestedAtMs，登记/槽位/安全余量按本地登记期限继续保留，后台显示revocationAccepted。此计数表达本地登记状态，供应商实际连接仍需分开判断。服务端预算锁存、客户端主动关闭及安全余量共同降低费用风险，绕过网页复用凭据的客户端与最终账务仍缺少硬上限保证。

实际产品TLS入口的控制实测中，持续软503到应用期限后4ms关闭PC/DC，明确budget保护后5ms关闭；文件failed、后续native send停止，保护提示持续显示。正常UDP/TLS、文件hash、续签恢复和已知host保持另有独立验证。最终npm run verify:turn为43服务、38客户端、13原生及23管理员检查，共117项。云端真实Access→房间→签发与逐端文字确认、管理员保存/恢复及匿名/无效Bearer拒绝也已通过，完整证据见资料仓本轮verified及README。

2026-11-12最终授权复核补强签发期间的成员期限收缩。生成凭据后再次读取房间授权，向网页返回的应用期限取原请求期限、当前Access期限及最新成员期限交集，刷新延迟和同成员限频窗口同步收紧。生成耗时已耗尽期限或剩余不超过1000毫秒时返回turn-authorization-expiring，未返回凭据沿原撤销流程处理。持久计量预留保留原供应商请求期限及余量。新增三组回归后服务46项，结合未变客户端38、原生13、管理员23共120项。

2026-11-12最终联调发现，浏览器原8秒等待会早于供应商10秒请求上限中止，工具随后得到的201也可能无法进入网页租约。客户端现等待最多15秒，涵盖已复现的9秒成功响应及复验返回余量。服务端刷新和队列仍可能延长总耗时，客户端到期保护独立执行。临时续签失败会按剩余应用期限的一半安排重试，最小1秒、最多原30秒，明确保护状态保持原探测间隔。最新服务46、客户端40、Chrome原生13和管理员23项合计122项通过。实际ICE断线仍沿现有文件失败与清理合同处理，重试使用新传输。

## 2.2 六位房间码合同

2.2 本地实现将房间码统一为六位纯数字字符串（包含 `000000`），不带 `Room-`；展示、分享、WS、续接和 TURN 使用同一码。旧十二位码有无前缀均失效，不截短或映射；新版页面提示重新创建或使用新码加入，网关对旧 WS 路径返回 410，使旧页面再次连接可进入既有失效恢复入口。已建立的旧 WS/RTC 不会仅因格式规则变更而主动断开，DO 类名、迁移身份和生命周期保留。以上是本地版本合同，不表示已生产发布；本文件前述 2.1 码格式记述保留为历史边界。
