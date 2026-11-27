# Transfer 测试设备记忆

本页记录可恢复的设备入口及已验证能力；每次实际使用前重新确认连接、桌面会话和浏览器版本。验证结果归各版本开发资料，不把设备可登录视为产品收发通过。

## 局域网 Ubuntu 桌面：ruan-CQUPT

2026-11-27（Asia/Singapore），用户在2.4 S002诊断中提供并授权检查、通过SSH启动另一台设备的浏览器，以便跨设备走公网复现；同时要求保留后续可用的仓库记忆。

| 项目 | 已验证事实 |
| --- | --- |
| SSH入口 | `ssh -p 33445 ruan@10.42.0.1`；33445提供OpenSSH，不是HTTP网页端口 |
| 主机 | `ruan-CQUPT`，Ubuntu 24.04.5 LTS，内核 `7.0.0-30-generic`，x86_64 |
| 用户与权限 | `ruan`，uid/gid 1000；属于sudo组，`sudo -n true`本次退出0。不能将本次可用性推为永久免密配置 |
| 认证 | 现有默认SSH密钥的BatchMode登录被拒绝；使用本次用户提供的密码已登录成功。密码不保存在本页、版本证据或仓库文件中；未来使用已有可用认证或向用户索取 |
| 主机密钥 | 本机已有known_hosts，`StrictHostKeyChecking=yes`校验通过；未关闭校验、未更换远端SSH配置 |
| 桌面会话 | 本次seat0会话2，X11，DISPLAY `:0`；XAUTHORITY `/run/user/1000/gdm/Xauthority`。使用前从gnome-shell的进程环境重新确认，不把SSH空DISPLAY当作无桌面 |
| 浏览器 | `/usr/bin/google-chrome`，本次 `158.0.8127.36`；Xephyr和xwininfo已有。没有安装、升级浏览器或系统包 |
| 本机到远端网络 | 本次本机 `10.42.0.50`经 `wlx6c1ff78b38f8`直达 `10.42.0.1`；IP和网卡名是当时环境事实 |
| 公网站点 | 远端可达 `https://ruansilver.com/transfer/`；匿名访问302到Cloudflare Access。用户完成独立测试Chrome的Access登录后，已实际创建/加入公网房间并做跨机文字/文件测试 |
| 验证边界 | 已验证跨机双向小文件、实际目标SHA、首页入口反例；具体结果与资源指纹只在2.4 S002证据维护。ICE采样为host/prflx UDP直连，没有relay；不等于TURN中继验收或整套生产部署commit核验 |

使用独立测试profile，远程调试绑定loopback；需要从本机控制时通过SSH本地转发访问。只清理本次拥有的PID/profile，保留用户原有Chrome和桌面状态。网站Access登录与SSH管理员权限是两个独立入口，不修改Access规则来绕过验证。

公网域名只说明站点入口经过公网；文件内容可能走局域网WebRTC直连。若验证要求公网中继，必须记录实际ICE候选/连接路径，不能把访问公网站点直接记为TURN通过。

本次完整诊断及远端临时资源状态见资料仓 `2.4/evidence/S002/` 与 `2.4/当前状态.md`。测试结束已清理自有远端Chrome、profile、下载文件及SSH转发；未保留Access登录态。该设备可以在S003/S011用于跨设备回归；仍以当轮实际授权和验收范围为准。
