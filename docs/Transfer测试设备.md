# Transfer 测试设备记忆

本页记录可恢复的设备入口及已验证能力；每次实际使用前重新确认连接、桌面会话和浏览器版本。验证结果归各版本开发资料，不把设备可登录视为产品收发通过。

## 局域网 Ubuntu 桌面：ruan-CQUPT

2026-11-27（Asia/Singapore），用户在2.4 S002诊断中提供并授权检查、通过SSH启动另一台设备的浏览器，以便跨设备走公网复现；同时要求保留后续可用的仓库记忆。

| 项目 | 已验证事实 |
| --- | --- |
| SSH入口 | `ssh -p 33445 ruan@10.42.0.1`；33445提供OpenSSH，不是HTTP网页端口 |
| 主机 | `ruan-CQUPT`，Ubuntu 24.04.5 LTS，内核 `7.0.0-30-generic`，x86_64 |
| 用户与权限 | `ruan`，uid/gid 1000；属于sudo组，`sudo -n true`本次退出0。不能将本次可用性推为永久免密配置 |
| 认证 | 现有默认SSH密钥的BatchMode登录被拒绝；用户提供的密码已登录成功。按用户2026-11-27明确授权，账号密码保存在代码仓Git忽略的 `.local/transfer-test-device.json`，后续优先读取该文件，不重复向用户索取；仅缺失或认证失效时再确认 |
| 主机密钥 | 本机已有known_hosts，`StrictHostKeyChecking=yes`校验通过；未关闭校验、未更换远端SSH配置 |
| 桌面会话 | 本次seat0会话2，X11，DISPLAY `:0`；XAUTHORITY `/run/user/1000/gdm/Xauthority`。使用前从gnome-shell的进程环境重新确认，不把SSH空DISPLAY当作无桌面 |
| 浏览器 | `/usr/bin/google-chrome`，本次 `158.0.8127.36`；Xephyr和xwininfo已有。没有安装、升级浏览器或系统包 |
| 本机到远端网络 | 本次本机 `10.42.0.50`经 `wlx6c1ff78b38f8`直达 `10.42.0.1`；IP和网卡名是当时环境事实 |
| 公网站点 | 远端可达 `https://ruansilver.com/transfer/`；匿名访问302到Cloudflare Access。用户完成独立测试Chrome的Access登录后，已实际创建/加入公网房间并做跨机文字/文件测试 |
| 验证边界 | 已验证跨机双向小文件、实际目标SHA、首页入口反例；具体结果与资源指纹只在2.4 S002证据维护。ICE采样为host/prflx UDP直连，没有relay；不等于TURN中继验收或整套生产部署commit核验 |

浏览器/profile选择按下文用户最新偏好执行；远程调试使用loopback及SSH本地转发。只清理本次拥有的资源，保留用户原有Chrome和桌面状态。网站Access登录与SSH管理员权限是两个独立入口，不修改Access规则来绕过验证。

本地连接资料绝对路径：`/mnt/ext_drive/workspace/Your workspace/ruan-blog/ruansilver/.local/transfer-test-device.json`，JSON字段为 `host`、`port`、`username`、`password`。目录权限0700、文件权限0600；`.gitignore`显式忽略该文件，凭据文件不得强制暂存或提交。读取后将密码送入SSH认证输入，不拼入命令行、不回显到终端报告；文档和版本证据只记录此路径及验证状态。此持久保存已获用户明确授权，无需每次联调再次征求同一许可；不包含网站Access Cookie。

公网域名只说明站点入口经过公网；文件内容可能走局域网WebRTC直连。若验证要求公网中继，必须记录实际ICE候选/连接路径，不能把访问公网站点直接记为TURN通过。

本次完整诊断及远端临时资源状态见资料仓 `2.4/evidence/S002/` 与 `2.4/当前状态.md`。测试结束已清理自有远端Chrome、profile、下载文件及SSH转发；未保留Access登录态。该设备可以在S003/S011用于跨设备回归；仍以当轮实际授权和验收范围为准。

## 常用Chrome登录态复用（2026-11-27追加偏好）

用户明确希望后续联调优先使用远端常用Chrome账户/现有登录态，以减少反复Cloudflare Access认证。此偏好替代“每轮默认新建并删除远端测试profile”的工作方式，不改变之前S002的实际取证记录。

优先附加到远端已经运行的常用Chrome，在其现有context中新开本任务Transfer标签。复用的是该profile的既有网站会话；单纯在新profile登录同一个Google账号不能作为已有Access登录态的证明。保留常用浏览器、profile及站点会话，结束时只关闭本任务创建的标签和SSH转发，不清理常用profile，不结束用户Chrome进程。

本轮只读核验：常用数据根为 `/home/ruan/.config/google-chrome`；`Local State`的last_used为 `Default`，另有Profile 1、Profile 2、Profile 5，但未读取账号或网站Cookie内容。数据根已有 `DevToolsActivePort`；常用Chrome主进程无额外测试user-data-dir，已启动的临时测试Chrome不再存在。

连接步骤：

1. 使用已授权SSH登录，读取该数据根的 `DevToolsActivePort`。第一行为远端loopback端口，第二行为browser WebSocket路径。每次读取最新值，不固化端口或browser UUID。
2. 建立SSH本地转发到远端该loopback端口，直接使用 `ws://127.0.0.1:<本地转发端口><第二行路径>` 附加。此次入口的HTTP `/json/version` 返回404，但WebSocket可建立连接，不据HTTP结果认定Chrome不支持附加。
3. 如Chrome显示远程调试/共享浏览器确认，由用户在Chrome确认。若入口未开启，可由用户在 `chrome://inspect/#remote-debugging` 启用；不重启常用浏览器或替用户绕过其授权提示。
4. 在已附加context中新开Transfer页，检查实际页面是否已进入应用。若仍在Access登录页，只补网站要求的认证；不把“已附加”当成“已登录”。多profile无法确定时核对实际选中的profile，再向用户确认，不能依据last_used推断当前已登录账号。
5. 不导出常用profile的整套Cookie或复制数据根。远程控制只操作本任务标签；清理只针对新建标签、自己建立的SSH连接及任务产物。基于现有浏览器的连接关闭须是断开调试客户端，不能发送 `Browser.close` 结束用户Chrome。

本轮结果：SSH与原Chrome的WebSocket连接已建立；Playwright附加在120秒内未完成，尚未确认Chrome端授权，也尚未取得常用profile的Access复用结果。已请求用户在远端允许，不能将此写成登录态复用已成功。后续用户确认后按上述入口继续验证。

只有用例确实需要干净环境时才另建临时profile，并明确它的隔离目的。若现有Chrome附加不适用，可与用户选用固定、持久的联调profile，首次完成Access认证后保留；不能自行退回每轮删profile并重复要求登录。Access会话仍受服务端有效期和撤销约束，不承诺永久免认证，不为此修改Access策略。
