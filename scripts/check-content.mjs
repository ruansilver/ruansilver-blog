import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';

// 内容守卫：拦截「粘贴/转换残留」与「断图引用」流入正文渲染。接进 npm run build（见 package.json），
// 发现问题即 exit 1 → 本地构建与 Cloudflare 部署都会失败，坏内容上不了线。
// 只扫 src/content（真正会被 Markdoc 渲染的内容）；代码围栏 ``` ``` 内的行不查（那里反斜杠/示例图等可能是有意的）。
const ROOT = 'src/content';
const EXTS = new Set(['.md', '.mdoc']);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (EXTS.has(extname(name))) out.push(p);
  }
  return out;
}

// 行级正则规则（test 为 null 的规则不在行循环里跑，只用于错误说明，单独检测）
const RULES = [
  {
    id: 'fence-as-heading',
    desc: '代码围栏被写成了标题（如 `##### ```bash`）→ 会渲染成 h5 标题而非代码块。去掉行首的 # 前缀，用规范的 ```lang 围栏。',
    test: (line) => /^#{1,6}[ \t]*```/.test(line),
  },
  {
    id: 'missing-image',
    desc: '正文/封面引用的图片找不到 → 相对路径会让 astro build 直接崩、整站无法部署；/ 开头的绝对路径则会 404 显示破图。请确认图片已上传、路径正确（相对路径相对 .mdoc 解析；/ 开头相对 public/）。本站约定：封面与内嵌图都放 public/img 下、用 / 开头的绝对路径。',
    test: null, // 非行正则：见下方 missingImages()
  },
  {
    id: 'series-cycle',
    desc: '系列层级出现父子环（某篇的「上级」链最终又绕回它自己）→ 目录结构自我循环、无法确定根。请修正其中一篇的「上级」。',
    test: null, // 非行正则：见下方 seriesCycles()
  },
];

// 系列父子环检测：posts 的 parent 指针（后台「上级」字段，存目标 slug=文件名）不能成环。
// 构建期 src/lib/series.ts 虽会自愈打断、不致命，但环本身是作者错误，这里提前拦下、报清楚。
function seriesParentMap(files) {
  const map = new Map(); // slug -> { parent, file, line }
  for (const file of files) {
    if (!file.replace(/\\/g, '/').includes('src/content/posts/')) continue;
    const txt = readFileSync(file, 'utf8');
    if (!txt.startsWith('---')) continue;
    const end = txt.indexOf('\n---', 3);
    const fm = end > 0 ? txt.slice(3, end) : '';
    let parent = null, line = 0;
    fm.split(/\r?\n/).forEach((l, i) => {
      const m = l.match(/^parent:\s*(.*)$/);
      if (m) {
        const v = m[1].trim().replace(/^["']|["']$/g, '').trim();
        if (v && v !== 'null' && v !== '~') { parent = v.toLowerCase(); line = i + 2; } // +2：跳过开头 ---
      }
    });
    const slug = file.split(/[\\/]/).pop().replace(/\.(md|mdoc)$/i, '').toLowerCase();
    map.set(slug, { parent, file, line });
  }
  return map;
}
function seriesCycles(files) {
  const map = seriesParentMap(files);
  const out = [];
  for (const [slug, info] of map) {
    if (!info.parent) continue;
    const seen = new Set([slug]);
    const chain = [slug];
    let cur = info.parent;
    while (cur) {
      chain.push(cur);
      if (seen.has(cur)) { out.push({ file: info.file, line: info.line || 1, chain }); break; }
      seen.add(cur);
      cur = map.get(cur)?.parent ?? null;
    }
  }
  return out;
}

// 从一行抽出图片引用（markdown ![](src) 与 frontmatter cover:），返回解析不到的 { src, candidate }
function missingImages(line, file) {
  const refs = [];
  const imgRe = /!\[[^\]]*\]\(\s*([^)\s]+)/g;
  let m;
  while ((m = imgRe.exec(line))) refs.push(m[1]);
  const cov = line.match(/^\s*cover:\s*["']?([^"'\s]+)/);
  if (cov) refs.push(cov[1]);

  const out = [];
  for (const raw of refs) {
    if (/^(https?:)?\/\//.test(raw) || raw.startsWith('data:') || raw.startsWith('#')) continue; // 外链 / 协议相对 / 内联
    const src = raw.split('?')[0].split('#')[0];
    if (!src) continue;
    // Keystatic 对非 ASCII 文件名（中文图名）做百分号编码写进正文，磁盘上却是原始字符；
    // 浏览器请求时会自动解码命中。检查存在性前先解码，否则会误把合法中文名图当断图、拦死构建。
    let decoded = src;
    try { decoded = decodeURIComponent(src); } catch { /* 保留原值（malformed 编码）*/ }
    const toCandidate = (s) => (s.startsWith('/') ? join('public', s.slice(1)) : join(dirname(file), s));
    // 解码后与原样任一命中即视为存在（ASCII 名不受影响，中文编码名现在能正确解析）
    if (!existsSync(toCandidate(decoded)) && !existsSync(toCandidate(src))) {
      out.push({ src: raw, candidate: toCandidate(decoded) });
    }
  }
  return out;
}

const files = walk(ROOT);
const hits = [];
for (const file of files) {
  let inFence = false;
  readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
    if (/^\s*```/.test(line)) { inFence = !inFence; return; }
    if (inFence) return;
    for (const r of RULES) {
      if (r.test && r.test(line)) hits.push({ file, line: i + 1, rule: r.id, text: line.trim().slice(0, 80) });
    }
    for (const mi of missingImages(line, file)) {
      hits.push({ file, line: i + 1, rule: 'missing-image', text: `${mi.src} → 找不到 ${mi.candidate}` });
    }
  });
}

// 跨文件检测：系列父子环
for (const c of seriesCycles(files)) {
  hits.push({ file: c.file, line: c.line, rule: 'series-cycle', text: `父子环：${c.chain.join(' → ')}` });
}

if (hits.length) {
  console.error(`\n✗ 内容守卫：发现 ${hits.length} 处粘贴残留 / 格式 / 断图问题，已拦截构建。\n`);
  const byFile = {};
  for (const h of hits) (byFile[h.file] = byFile[h.file] || []).push(h);
  for (const file of Object.keys(byFile)) {
    console.error(`  ${file}`);
    for (const h of byFile[file]) console.error(`    L${h.line}  [${h.rule}]  ${h.text}`);
  }
  console.error('\n  规则说明：');
  for (const r of RULES) console.error(`    · ${r.id}：${r.desc}`);
  console.error('');
  process.exit(1);
}

console.log(`✓ 内容守卫：已扫描 ${files.length} 个内容文件，无粘贴残留 / 格式 / 断图问题。`);
