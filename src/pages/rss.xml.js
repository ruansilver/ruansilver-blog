import rss from '@astrojs/rss';
import { getCollection } from 'astro:content';

export async function GET(context) {
  const posts = await getCollection('posts', ({ data }) => !data.draft);
  const notes = await getCollection('notes', ({ data }) => !data.draft);
  const items = [
    ...posts.map((p) => ({
      title: p.data.title,
      pubDate: p.data.date,
      description: p.data.description ?? '',
      link: `/blog/${p.id}/`,
    })),
    ...notes.map((n) => ({
      title: n.data.title ?? '随心',
      pubDate: n.data.date,
      description: (n.body ?? '').replace(/[#>*`_\-\[\]!()]/g, '').trim().slice(0, 140),
      link: `/notes/${n.id}/`,
    })),
  ].sort((a, b) => b.pubDate.valueOf() - a.pubDate.valueOf());

  return rss({
    title: 'ruansilver',
    description: '个人数字星球 —— 设计 · 思考 · 记录',
    site: context.site,
    items,
  });
}
