import rss from '@astrojs/rss';
import { getCollection } from 'astro:content';
import { getSeriesIndex } from '../lib/series';

export async function GET(context) {
  const sx = await getSeriesIndex();
  const posts = await getCollection('posts', ({ data }) => !data.draft);
  const notes = await getCollection('notes', ({ data }) => !data.draft);
  const items = [
    ...posts
      // 排除「纯文件夹」节点（无正文且有子节点）：它们只是目录索引、无内容可读
      .filter((p) => (p.body ?? '').trim().length > 0 || sx.children(p.id).length === 0)
      .map((p) => {
        const root = sx.rootOf(p.id);
        // 系列内的子文章：标题加书名前缀，扁平 feed 里也有上下文
        const title = root && root.id !== p.id ? `${root.title} · ${p.data.title}` : p.data.title;
        return {
          title,
          pubDate: p.data.date,
          description: p.data.description ?? '',
          link: `/blog/${p.id}/`,
        };
      }),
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
    stylesheet: '/rss/styles.xsl',
    items,
  });
}
