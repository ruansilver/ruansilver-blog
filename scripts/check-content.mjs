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
    id: 'trailing-backslash',
    desc: '行尾有反斜杠 \\ → 粘贴/转换工具常拿它当换行，但 Markdoc 会渲染成字面 \\。删掉行尾的 \\ 即可。',
    test: (line) => {
      const m = line.match(/\\+$/);
      return !!m && m[0].length % 2 === 1; // 奇数个尾随反斜杠才算（\\ 转义的字面反斜杠不算）
    },
  },
  {
    id: 'missing-image',
    desc: '正文/封面引用的图片找不到 → 相对路径会让 astro build 直接崩、整站无法部署；/ 开头的绝对路径则会 404 显示破图。请确认图片已上传、路径正确（相对路径相对 .mdoc 解析；/ 开头相对 public/）。本站约定：封面与内嵌图都放 public/img 下、用 / 开头的绝对路径。',
    test: null, // 非行正则：见下方 missingImages()
  },
];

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
    const candidate = src.startsWith('/') ? join('public', src.slice(1)) : join(dirname(file), src);
    if (!existsSync(candidate)) out.push({ src: raw, candidate });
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
