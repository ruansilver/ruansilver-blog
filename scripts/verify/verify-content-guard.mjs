import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { validateContent } from '../lib/validate-content.mjs';

const cwd = mkdtempSync(join(tmpdir(), 'content-guard-'));
after(() => rmSync(cwd, { recursive: true, force: true }));
const posts = 'src/content/posts/';
const notes = 'src/content/notes/';
for (const dir of [notes, 'public/img']) mkdirSync(join(cwd, dir), { recursive: true });
for (const file of ['public/img/a.jpg', 'public/img/b.jpg', 'public/img/图.jpg', notes + 'local.jpg']) {
  writeFileSync(join(cwd, file), 'exists');
}

const a = posts + 'a.mdoc';
const b = posts + 'b.md';
const album = notes + 'album.mdoc';
const post = (fields, body = '正文') => '---\ntitle: 示例\ndate: 2030-01-01\n' + fields + '\n---\n' + body + '\n';
const note = fields => '---\ntitle: ""\ndate: 2030-01-02\n' + fields + '\n---\n';
const cycle = (file, line, chain) => [file, line, 'series-cycle', '父子环：' + chain];
const missing = (file, line, path) => [file, line, 'missing-image', path];

function check(name, files, expected = []) {
  test(name, () => {
    const inputs = { [a]: post(''), [b]: post(''), [album]: note('images: []'), ...files };
    for (const [file, text] of Object.entries(inputs)) {
      mkdirSync(join(cwd, dirname(file)), { recursive: true });
      writeFileSync(join(cwd, file), text);
    }
    const hits = validateContent(Object.keys(inputs).sort(), cwd);
    for (const [file, text] of Object.entries(inputs)) assert.equal(readFileSync(join(cwd, file), 'utf8'), text);
    assert.deepEqual(hits.map(({ file, line, rule, text }) =>
      [file, line, rule, text.split(' → 找不到 ')[0]]), expected);
  });
}

for (const field of ['parent: b', "parent: 'b'", 'parent: "b"', 'parent: b # 上级', '"parent": "b" # 上级', "'parent': 'b' # 上级"]) {
  check(field, { [a]: post(field), [b]: post('parent: a') }, [
    cycle(a, 4, 'a → b → a'), cycle(b, 4, 'b → a → b'),
  ]);
}
check('BOM、CRLF、块标量和真实 slug', {
  [a]: '\uFEFF' + post('description: |\n  parent: a\n  ---\n"parent": " ROOT " # 上级').replaceAll('\n', '\r\n'),
  [b]: post('slug: root\nparent: a'),
}, [cycle(a, 7, 'a → root → a'), cycle(b, 5, 'root → a → root')]);
check('引号里的井号不是注释', { [a]: post('parent: "b # 说明"'), [b]: post('parent: a') });
check('单向系列与同名说明', { [a]: post('parent: b # 上级'), [b]: post('description: |\n  parent: a', 'parent: a') });
check('字符串 null 是有效标识', { [a]: post('parent: "null"'), [b]: post('slug: "null"\nparent: a') },
  [cycle(a, 4, 'a → null → a'), cycle(b, 5, 'null → a → null')]);

const paths = ['/img/a.jpg', '/img/b.jpg', '/img/a.jpg', '/img/b.jpg', '/img/a.jpg'];
for (const indices of [[0], [2], [4], [3], [0, 2, 3, 4]]) {
  const refs = paths.map((path, i) => indices.includes(i) ? '/img/lost-' + i + '.jpg?v=1#x' : path);
  for (const block of [true, false]) {
    const list = block ? '\n  - ' + refs.join('\n  - ') : ' ' + JSON.stringify(refs);
    check((block ? '块列表 ' : '行内列表 ') + indices, { [album]: note('"images":' + list) },
      indices.map(i => missing(album, block ? i + 5 : 4, refs[i])));
  }
}
check('相册原顺序、中文、相对路径和非本地引用', {
  [album]: note('images: ' + JSON.stringify([
    ...paths, '/img/%E5%9B%BE.jpg?v=1#x', './local.jpg', 'https://example.invalid/img',
    'http://example.invalid/a', '//example.invalid/b', 'data:image/png;base64,AA==', '#id',
  ])),
});
check('跨行列表逐项定位相同的缺图', { [album]: note('images: ["/404.jpg",\n  "/404.jpg"]') },
  [missing(album, 4, '/404.jpg'), missing(album, 5, '/404.jpg')]);
check('空相册和跨集合无关字段', { [a]: post('images: [/gone.jpg]'), [album]: note('images: []\ncover: /gone.jpg') });

const cover = "cover: '/img/a.jpg'";
const summary = 'description: |-\n  cover: 只是字段说明\n  ![](/example.jpg)\n  ---';
const example = 'cover: 只是字段说明';
const fenced = '~~~yaml\n' + example + '\n![](/example.jpg)\n~~~';
check('多行摘要', { [a]: post(cover + '\n' + summary) });
check('正文说明和合法硬换行', { [a]: post(cover, example + '\\\n下一行') });
check('代码围栏', { [a]: post(cover, '```yaml\n' + example + '\n![](/example.jpg)\n```') });
check('真实封面', { [a]: post('cover: /gone.jpg') }, [missing(a, 4, '/gone.jpg')]);
check('真实正文图片', { [b]: post(cover, '![](/gone.jpg)') }, [missing(b, 6, '/gone.jpg')]);
check('伪标题围栏', { [b]: post(cover, '##### ```js') }, [[b, 6, 'fence-as-heading', '##### ```js']]);
const mixed = post('"parent": b # 上级\n' + summary + '\n"cover": "/img/a.jpg" # 封面', example + '\n' + fenced);
check('混合合法输入', { [a]: mixed, [album]: note('images: [/img/a.jpg, /img/b.jpg, /img/a.jpg]') });
check('混合错误只报告真实引用和环', {
  [a]: mixed.replace('/img/a.jpg', '/cover.jpg') + '![](/body.jpg)\n',
  [b]: post('parent: a'),
  [album]: note('images:\n  - /img/a.jpg\n  - /lost.jpg\n  - /img/a.jpg'),
}, [
  missing(album, 6, '/lost.jpg'), missing(a, 9, '/cover.jpg'), missing(a, 16, '/body.jpg'),
  cycle(a, 4, 'a → b → a'), cycle(b, 4, 'b → a → b'),
]);

const nested = posts + 'My Series/index.md';
check('子目录 index、链外文章和大小写', {
  [a]: post("parent: 'My-Series'"), [nested]: post('parent: a'), [b]: post('parent: a'),
}, [cycle(nested, 4, 'my-series → a → my-series'), cycle(a, 4, 'a → my-series → a')]);
check('自环', { [a]: post('parent: a # 自身') }, [cycle(a, 4, 'a → a')]);
check('空上级和空封面', { [a]: post('parent: ~\ncover: null'), [b]: post('parent: ""\ncover: ""') });
check('前置空行、转义键和嵌套字段', {
  [b]: '\n' + post('other:\n  cover: /nested.jpg\n"cov\\u0065r": /real.jpg # 注释'),
}, [missing(b, 7, '/real.jpg')]);
check('根映射和带注释的跨行数组', {
  [album]: '---\n{date: 2030-01-02, "images": ["/img/a.jpg", # 一\n  "/lost.jpg"]}\n---\n',
}, [missing(album, 3, '/lost.jpg')]);
check('错误 YAML 保留文件和行号', { [a]: post('parent: a\nparent: b') },
  [[a, 5, 'frontmatter', 'duplicated mapping key']]);
check('头部外的相册说明和真实随心正文图片', {
  [album]: note('images: []') + 'images: [/example.jpg]\n![说明](</图 片.jpg> "图")\n',
}, [missing(album, 7, '/图 片.jpg')]);
check('较短围栏不能结束较长围栏', {
  [a]: post(cover, '````md\n```\n![](/example.jpg)\n````\n![](/lost.jpg)'),
}, [missing(a, 10, '/lost.jpg')]);
check('空标题纯图随心 A、B、A', { [album]: note('images: [/img/a.jpg, /img/b.jpg, /img/a.jpg]') });

for (const file of [a, b]) {
  check(file + ' 缩进波浪号不会吞掉后文', {
    [file]: post(cover, '说明\n\n    ~~~\n\n![](/lost.jpg)'),
  }, [missing(file, 10, '/lost.jpg')]);
  check(file + ' 引用与列表内的围栏', {
    [file]: post(cover, '> ~~~\n> ![](/example.jpg)\n> ~~~\n\n- 说明\n\n    ```\n    ![](/example.jpg)\n    ```\n\n![](/lost.jpg)'),
  }, [missing(file, 16, '/lost.jpg')]);
}
check('相同缩进在 Markdown 为代码，在 Markdoc 仍为图片', {
  [a]: post(cover, '说明\n\n    ![](/lost.jpg)'), [b]: post(cover, '说明\n\n    ![](/example.jpg)'),
}, [missing(a, 8, '/lost.jpg')]);
