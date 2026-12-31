// 每篇展示分析的专属 OG 标题卡。构建期为每篇预渲染 /og/post/<id>.png。
import type { APIRoute } from 'astro';
import { getCollection, type CollectionEntry } from 'astro:content';
import { formatContentDate } from '../../../lib/content-date';
import { renderCard } from '../../../lib/og/render';

export async function getStaticPaths() {
  const posts = await getCollection('posts', ({ data }) => !data.draft);
  return posts.map((entry) => ({ params: { slug: entry.id }, props: { entry } }));
}

export const GET: APIRoute = async ({ props }) => {
  const { entry } = props as { entry: CollectionEntry<'posts'> };
  const png = await renderCard({
    kicker: `个人数字星球 · ${entry.data.category}`,
    title: entry.data.title,
    meta: `VOL.01 · ${formatContentDate(entry.data.date, 'YYYY.MM')}`,
  });
  return new Response(new Uint8Array(png), {
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
};
