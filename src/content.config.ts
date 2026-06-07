import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

// 容忍 CMS 生成的空值（null / 空串）
const optDate = z.preprocess((v) => (v ? v : undefined), z.coerce.date().optional());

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
