import { config, fields, collection, singleton } from '@keystatic/core';

export default config({
  // 本地开发用 local（直接写文件，无需登录）；线上用 GitHub 模式（GitHub 账号登录、提交到仓库）。
  storage: process.env.NODE_ENV === 'production'
    ? { kind: 'github', repo: 'ruansilver/ruansilver' }
    : { kind: 'local' },

  ui: {
    brand: { name: 'ruansilver 后台' },
    navigation: {
      内容: ['posts', 'notes'],
      站点: ['home'],
    },
  },

  collections: {
    posts: collection({
      label: '展示分析（博客长文）',
      slugField: 'title',
      path: 'src/content/posts/*',
      format: { contentField: 'content' },
      entryLayout: 'content',
      columns: ['title', 'date'],
      schema: {
        title: fields.slug({
          name: { label: '标题' },
          slug: { label: 'URL 别名（建议英文，作文件名）' },
        }),
        description: fields.text({ label: '摘要', multiline: true }),
        category: fields.text({ label: '分类', defaultValue: '展示分析' }),
        tags: fields.array(fields.text({ label: '标签' }), {
          label: '标签', itemLabel: (p) => p.value || '标签',
        }),
        cover: fields.image({ label: '封面图', directory: 'public/img/covers', publicPath: '/img/covers/' }),
        date: fields.date({ label: '发布日期', defaultValue: { kind: 'today' } }),
        updated: fields.date({ label: '更新日期（可选）' }),
        series: fields.text({ label: '系列（可选）' }),
        draft: fields.checkbox({ label: '草稿（不发布）', defaultValue: false }),
        content: fields.markdoc({ label: '正文' }),
      },
    }),

    notes: collection({
      label: '随心记录（图文动态）',
      slugField: 'slug',
      path: 'src/content/notes/*',
      format: { contentField: 'content' },
      columns: ['slug', 'date'],
      schema: {
        slug: fields.slug({ name: { label: '标识（如 2026-06-06-light）' } }),
        title: fields.text({ label: '标题（可选）' }),
        date: fields.date({ label: '日期', defaultValue: { kind: 'today' } }),
        images: fields.array(
          fields.image({ label: '图片', directory: 'public/img/notes', publicPath: '/img/notes/' }),
          { label: '图片（可多张）', itemLabel: () => '图片' }
        ),
        tags: fields.array(fields.text({ label: '标签' }), {
          label: '标签', itemLabel: (p) => p.value || '标签',
        }),
        draft: fields.checkbox({ label: '草稿', defaultValue: false }),
        content: fields.markdoc({ label: '正文' }),
      },
    }),
  },

  singletons: {
    home: singleton({
      label: '首页设置',
      path: 'src/data/home',
      format: { data: 'json' },
      schema: {
        kicker: fields.text({ label: '门楣小字', defaultValue: '个人数字花园 · EST. 2026' }),
        avatar: fields.image({ label: '头像（顶栏与首页同步）', directory: 'public/img', publicPath: '/img/' }),
        username: fields.text({ label: '用户名（首页大字）', defaultValue: 'ruansilver' }),
        usernameSplit: fields.integer({ label: '强调色起始位（4 = 把 silver 染电光色）', defaultValue: 4 }),
        signature: fields.text({ label: '签名', multiline: true }),
        signatureHighlight: fields.text({ label: '签名高亮词' }),
        socials: fields.array(
          fields.object({
            label: fields.text({ label: '名称' }),
            url: fields.url({ label: '链接' }),
          }),
          { label: '社交链接', itemLabel: (p) => p.fields.label.value || '链接' }
        ),
        meta: fields.object(
          {
            vol: fields.text({ label: 'VOL' }),
            year: fields.text({ label: '年份' }),
            coords: fields.text({ label: '坐标' }),
          },
          { label: '角落元信息' }
        ),
      },
    }),
  },
});
