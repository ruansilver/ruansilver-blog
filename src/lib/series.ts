import { getCollection } from 'astro:content';
import { buildSeriesIndex, type SeriesIndex, type SeriesNode } from './series-util';

// 层级系列（「数字书架」）——取数薄层：从 posts 集合拉条目、喂给纯逻辑层 buildSeriesIndex，构建期 memo。
// 设计与 src/lib/wikilinks.ts 一致：构建期完成、memo「promise」防竞态、零运行时函数。树逻辑见 series-util.ts。

let cached: Promise<SeriesIndex> | null = null;

/** 构建期一次性建好系列树并缓存（构建是单进程，memo 一次即可）。
 *  dev 下不 memo：每次重建，确保后台新增/改动的文章即时反映（小站重建开销可忽略）。 */
export function getSeriesIndex(): Promise<SeriesIndex> {
  if (import.meta.env.PROD) {
    if (!cached) cached = build();
    return cached;
  }
  return build();
}

async function build(): Promise<SeriesIndex> {
  const raw = await getCollection('posts', ({ data }) => !data.draft);
  return buildSeriesIndex(
    raw.map((e) => ({
      id: e.id,
      title: e.data.title || e.id,
      cover: e.data.cover ?? null,
      description: e.data.description ?? null,
      date: e.data.date,
      parent: e.data.parent ?? null,
      order: e.data.order ?? null,
    }))
  );
}

export type { SeriesIndex, SeriesNode };
