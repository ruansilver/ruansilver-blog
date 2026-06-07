---
title: 为什么我把博客做成一座花园
description: 不是按时间排列的文章流，而是一座会生长、彼此链接的花园。
category: 随笔
tags: [数字花园, 写作]
date: 2026-06-05
---

很多博客是「时间的河」——新文章把旧文章冲到下游，沉底、被遗忘。我想要的更像一座**花园**：想法是植物，彼此用链接缠绕生长，常修常新。

## 河流 vs 花园

时间流适合「发生了什么」，花园适合「我在想什么」。后者不该被时间埋没。

> 把博客当花园，意味着允许文章「未完成」，允许它们随时间被重写。

## 它需要哪些能力

| 能力 | 为什么 |
| --- | --- |
| 站内双链 | 让想法彼此连接 |
| 反向链接 | 看到「谁引用了我」 |
| 索引页 | 把一组文章组织成专题 |

## 一段代码也无妨

```ts
const garden = notes.filter((n) => n.links.length > 0);
```

## 视频也能嵌

<div class="embed"><iframe src="https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ" title="示例视频" loading="lazy" allowfullscreen></iframe></div>

（B 站同理，用 `player.bilibili.com/player.html` 的嵌入地址即可——正式版我会做成更顺手的简写组件。）
