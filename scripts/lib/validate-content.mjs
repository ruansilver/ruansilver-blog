import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { Markdoc } from '@astrojs/markdoc/config';
import MarkdownIt from 'markdown-it';
import { slug } from 'github-slugger';
import { load } from 'js-yaml';

// 值和正文边界只取 Astro 的解析结果。仅在报错时让同版 YAML 解析器标出键和列表项的行号。
// rawFrontmatter 包含开头分隔符后的换行。映射的直接子节点按键、值交替，不能在摘要中搜字段名。
function yamlLocations(raw, firstLine) {
  const stack = [];
  let root;
  load(raw, {
    listener(event, state) {
      if (event === 'open') {
        stack.push({ line: firstLine + state.line, children: [] });
      } else {
        const node = stack.pop();
        node.value = state.result;
        if (stack.length) stack.at(-1).children.push(node);
        else root = node;
      }
    },
  });
  const locations = new Map();
  // 流式根映射外还有一层文档节点。
  const pairs = root.children.length === 1 ? root.children[0].children : root.children;
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const key = pairs[i];
    locations.set(key.value, { line: key.line, items: pairs[i + 1].children });
  }
  return locations;
}

function readContent(source, firstLine) {
  const { frontmatter, rawFrontmatter, content } = parseFrontmatter(source, { frontmatter: 'empty-with-lines' });
  let locations;
  function fieldLine(key, index) {
    if (!rawFrontmatter || source.trimStart().startsWith('+++')) return firstLine;
    locations ??= yamlLocations(rawFrontmatter, firstLine);
    const field = locations.get(key);
    return field?.items[index]?.line ?? field?.line ?? firstLine;
  }
  return { frontmatter, content, fieldLine };
}

// 对齐 posts 的 Astro glob 默认 ID，以及 series-util.ts 的精确匹配和大小写容错。
function postId(path, data) {
  if (typeof data.slug === 'string' && data.slug) return data.slug;
  return path.slice('src/content/posts/'.length).replace(/\.(md|mdoc)$/, '')
    .split('/').map(segment => slug(segment)).join('/').replace(/\/index$/, '');
}

function seriesCycles(posts) {
  const normalized = new Map();
  for (const id of posts.keys()) normalized.set(id.trim().toLowerCase(), id);
  const hits = [];
  for (const [id, post] of posts) {
    const seen = new Set([id]);
    let parent = post.parent;
    while (typeof parent === 'string' && parent) {
      const next = posts.has(parent) ? parent : normalized.get(parent.trim().toLowerCase());
      if (!next) break;
      if (seen.has(next)) {
        // 只定位环上的上级字段，跳过从环外指向它的文章。
        if (next === id) hits.push({
          file: post.file, line: post.fieldLine('parent'), rule: 'series-cycle',
          text: '父子环：' + [...seen, id].join(' → '),
        });
        break;
      }
      seen.add(next);
      parent = posts.get(next).parent;
    }
  }
  return hits;
}

function missingImage(root, file, raw) {
  if (typeof raw !== 'string' || /^(?:https?:)?\/\//.test(raw) || raw.startsWith('data:')) return;
  const src = raw.split(/[?#]/, 1)[0];
  if (!src) return;
  // CMS 有时写入编码后的中文路径，磁盘上可能是原字符，也可能保留编码。
  let decoded = src;
  try { decoded = decodeURIComponent(src); } catch { /* 非法编码按原路径检查 */ }
  const candidate = path => path.startsWith('/') ? join('public', path.slice(1)) : join(dirname(file), path);
  if (!existsSync(join(root, candidate(decoded))) && !existsSync(join(root, candidate(src)))) {
    return raw + ' → 找不到 ' + candidate(decoded);
  }
}

const markdoc = new Markdoc.Tokenizer({ allowComments: true });
const markdown = new MarkdownIt('commonmark');

// 缩进代码、列表和引用内的围栏不能靠切换一个开关判断。Markdoc 默认还会渲染缩进的图片。
function codeLines(file, content) {
  const tokens = file.endsWith('.mdoc') ? markdoc.tokenize(content) : markdown.parse(content, {});
  const lines = new Set();
  for (const token of tokens) {
    if (token.type !== 'fence' && token.type !== 'code_block') continue;
    const [start, end] = token.map;
    for (let i = start; i < end; i++) lines.add(i);
  }
  return lines;
}

export function validateContent(files, root = '.') {
  const hits = [];
  const posts = new Map();
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8');
    const firstLine = source.match(/^\s*/)[0].split('\n').length;
    let parsed;
    try {
      parsed = readContent(source, firstLine);
    } catch (error) {
      hits.push({ file, line: firstLine + (error.mark?.line ?? 0), rule: 'frontmatter', text: error.reason ?? error.message });
      continue;
    }
    const { frontmatter: data, content, fieldLine } = parsed;
    const path = file.replaceAll('\\', '/');
    function checkImage(raw, lineOrField, index) {
      const text = missingImage(root, file, raw);
      if (!text) return;
      const line = typeof lineOrField === 'number' ? lineOrField : fieldLine(lineOrField, index);
      hits.push({ file, line, rule: 'missing-image', text });
    }
    if (path.startsWith('src/content/posts/')) {
      posts.set(postId(path, data), { file, parent: data.parent, fieldLine });
      checkImage(data.cover, 'cover');
    } else if (path.startsWith('src/content/notes/') && Array.isArray(data.images)) {
      data.images.forEach((src, i) => checkImage(src, 'images', i));
    }

    const examples = codeLines(file, content);
    content.split(/\r?\n/).forEach((line, i) => {
      if (examples.has(i)) return;
      if (/^#{1,6}[ \t]*```/.test(line)) {
        hits.push({ file, line: i + 1, rule: 'fence-as-heading', text: line.trim().slice(0, 80) });
      }
      for (const match of line.matchAll(/!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))/g)) {
        checkImage(match[1] ?? match[2], i + 1);
      }
    });
  }
  return hits.concat(seriesCycles(posts));
}
