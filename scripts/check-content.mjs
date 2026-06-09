import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join, extname } from 'node:path';

// 内容守卫：拦截「粘贴/转换残留」流入正文渲染。接进 npm run build（见 package.json），
// 发现问题即 exit 1 → 本地构建与 Cloudflare 部署都会失败，坏内容上不了线。
// 只扫 src/content（真正会被 Markdoc 渲染的内容）；代码围栏 ``` ``` 内的行不查（那里反斜杠等可能是有意的）。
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
];

const files = walk(ROOT);
const hits = [];
for (const file of files) {
  let inFence = false;
  readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
    if (/^\s*```/.test(line)) { inFence = !inFence; return; }
    if (inFence) return;
    for (const r of RULES) {
      if (r.test(line)) hits.push({ file, line: i + 1, rule: r.id, text: line.trim().slice(0, 80) });
    }
  });
}

if (hits.length) {
  console.error(`\n✗ 内容守卫：发现 ${hits.length} 处粘贴残留 / 格式问题，已拦截构建。\n`);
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

console.log(`✓ 内容守卫：已扫描 ${files.length} 个内容文件，无粘贴残留 / 格式问题。`);
