import { config, fields, collection, singleton } from '@keystatic/core';
import { block, inline } from '@keystatic/core/content-components';

// 正文里可「插入」的视频内容块。components 的 key 即 Markdoc 标签名：
// 后台编辑器点「插入 → YouTube / Bilibili」填 ID，存成 {% youtube id="..." /%} / {% bilibili id="..." /%}。
// 渲染端在 markdoc.config.mjs 注册了同名标签 → src/components/{YouTube,Bilibili}.astro。
// （key 必须与 markdoc.config 的标签名一致，否则正文里的标签会被编辑器当作未知标签。）
const embedComponents = {
  youtube: block({
    label: 'YouTube 视频',
    schema: {
      id: fields.text({ label: '视频 ID 或链接', description: '粘贴 YouTube 链接或 11 位视频 ID' }),
      start: fields.text({ label: '起始秒数（可选）' }),
    },
  }),
  bilibili: block({
    label: 'Bilibili 视频',
    schema: {
      id: fields.text({ label: 'BV 号或链接', description: '粘贴 B 站链接或 BV 号' }),
      page: fields.text({ label: '分 P（可选，默认 1）' }),
    },
  }),
  // 站内链接（招牌簇）：从现有博客文章里选，写出 {% wikilink to="slug" label="..." /%}。
  // 链随心、或想随手链可在正文直接打 [[标题]]——渲染端（markdoc.config）两路统一解析。
  // key 必须 = markdoc.config 里的标签名 wikilink。
  wikilink: inline({
    label: '站内链接',
    description: '链接到本站一篇博客文章；链随心或想直接打，可在正文用 [[标题]]',
    schema: {
      to: fields.relationship({ label: '链接到（博客文章）', collection: 'posts' }),
      label: fields.text({ label: '显示文字（可选）' }),
    },
  }),
};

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
        // 层级系列：选一篇作为本篇的「上级」即可把文章挂进系列树；留空=顶层系列根或独立文章。
        // 顶层根那篇本身就是「系列身份」（其标题=系列名、封面=系列封面、正文=总序）。
        parent: fields.relationship({
          label: '上级（留空=顶层系列 / 独立文章）',
          description: '选一篇作为本篇的上级；留空表示这是一个顶层系列根或普通独立文章',
          collection: 'posts',
        }),
        order: fields.integer({ label: '同级排序', description: '同一层级内从小到大排列（封面墙顺序）', defaultValue: 0 }),
        draft: fields.checkbox({ label: '草稿（不发布）', defaultValue: false }),
        content: fields.markdoc({
          label: '正文',
          components: embedComponents,
          // 正文内嵌图：存到 public 下、用 /img 绝对路径引用（与封面一致）。
          // 绝对路径不经 Astro 的 emitOptimizedImages，构建不会因断图而崩（断了只 404，不中止）。
          options: { image: { directory: 'public/img/content', publicPath: '/img/content/' } },
        }),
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
        content: fields.markdoc({
          label: '正文',
          components: embedComponents,
          // 正文内嵌图：存到 public 下、用 /img 绝对路径引用（与封面一致）。
          // 绝对路径不经 Astro 的 emitOptimizedImages，构建不会因断图而崩（断了只 404，不中止）。
          options: { image: { directory: 'public/img/content', publicPath: '/img/content/' } },
        }),
      },
    }),
  },

  singletons: {
    home: singleton({
      label: '首页设置',
      path: 'src/data/home',
      format: { data: 'json' },
      schema: {
        kicker: fields.text({ label: '门楣小字', defaultValue: '个人数字星球 · EST. 2026' }),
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
