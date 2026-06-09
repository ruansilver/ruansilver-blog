// 每篇展示分析的专属 OG 标题卡。构建期为每篇预渲染 /og/post/<id>.png。
import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { renderCard } from '../../../lib/og/render';

export async function getStaticPaths() {
  const posts = await getCollection('posts', ({ data }) => !data.draft);
  return posts.map((entry) => ({ params: { slug: entry.id }, props: { entry } }));
}

export const GET: APIRoute = async ({ props }) => {
  const { entry } = props as { entry: Awaited<ReturnType<typeof getCollection>>[number] };
  const d = entry.data.date as Date;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const png = await renderCard({
    kicker: `个人数字星球 · ${entry.data.category}`,
    title: entry.data.title,
    meta: `VOL.01 · ${d.getFullYear()}.${mm}`,
  });
  return new Response(new Uint8Array(png), {
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
};
