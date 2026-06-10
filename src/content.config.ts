import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

// 容忍 CMS 生成的空值（null / 空串）
const optDate = z.preprocess((v) => (v ? v : undefined), z.coerce.date().optional());
// 数字字段容错：空串/null → undefined，再 coerce（Keystatic 清空 integer 会写 null）
const optNum = z.preprocess((v) => (v === '' || v == null ? undefined : v), z.coerce.number().optional());

// 展示分析：深度长文（封面 + 配图 + 目录）
const posts = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdoc}', base: './src/content/posts' }),
  schema: z.object({
    title: z.string(),
    description: z.string().optional().nullable(),
    cover: z.string().optional().nullable(),
    category: z.string().default('展示分析'),
    tags: z.array(z.string()).default([]),
    date: z.coerce.date(),
    updated: optDate,
    series: z.string().optional().nullable(),
    // 层级系列（「数字书架」）：parent 指向上级文章的 slug（= 该条目 id），空=顶层系列/独立文章；
    // order 决定同级封面墙的先后。树在构建期由 src/lib/series.ts 从这两个指针重建（含环检测）。
    parent: z.string().optional().nullable(),
    order: optNum,
    draft: z.boolean().default(false),
  }),
});

// 随心记录：朋友圈 / 微博式图文动态（可无标题、可多图）
const notes = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdoc}', base: './src/content/notes' }),
  schema: z.object({
    title: z.string().optional().nullable(),
    images: z.array(z.string()).default([]),
    tags: z.array(z.string()).default([]),
    date: z.coerce.date(),
    draft: z.boolean().default(false),
  }),
});

export const collections = { posts, notes };
