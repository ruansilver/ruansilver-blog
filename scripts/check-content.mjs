import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import {
  IMMERSIVE_BACKGROUND_SOURCE_PREFIX,
  validateImmersiveBackgrounds,
} from './lib/validate-immersive-backgrounds.mjs';
import { TOOL_PAGES } from '../src/config/tools.mjs';
import { validateAdminNavigation } from './lib/validate-admin-navigation.mjs';
import { validateContent } from './lib/validate-content.mjs';
import { checkTools } from './lib/validate-tools.mjs';

// 内容守卫：拦截「粘贴/转换残留」与「断图引用」流入正文渲染。接进 npm run build（见 package.json），
// 发现问题即 exit 1 → 本地构建与 Cloudflare 部署都会失败，坏内容上不了线。
// 只扫 src/content 的 Markdown 与 Markdoc。头部按集合取字段，正文跳过代码围栏。
const ROOT = 'src/content';
const EXTS = new Set(['.md', '.mdoc']);
const IMMERSIVE_BACKGROUND_CONFIG = 'src/data/immersive-pages.json';
const IMMERSIVE_BACKGROUND_DIRECTORY = 'src/assets/bg';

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
  { id: 'frontmatter', desc: '无法解析内容头部，请检查分隔符、引号和字段缩进。' },
  {
    id: 'fence-as-heading',
    desc: '代码围栏被写成了标题（如 `##### ```bash`）→ 会渲染成 h5 标题而非代码块。去掉行首的 # 前缀，用规范的 ```lang 围栏。',
  },
  {
    id: 'missing-image',
    desc: '正文、文章封面或随心相册引用的图片找不到 → 相对路径会让 astro build 直接崩、整站无法部署；/ 开头的绝对路径则会 404 显示破图。请确认图片已上传、路径正确（相对路径按内容文件所在目录解析；/ 开头相对 public/）。本站约定：封面、相册与内嵌图都放 public/img 下、用 / 开头的绝对路径。',
  },
  {
    id: 'series-cycle',
    desc: '系列层级出现父子环（某篇的「上级」链最终又绕回它自己）→ 目录结构自我循环、无法确定根。请修正其中一篇的「上级」。',
  },
  {
    id: 'immersive-background',
    desc: 'Clock / Focus 默认背景必须为空，或指向 src/assets/bg/ 中真实存在的 .webp 源文件；该源路径只作构建期稳定 ID，不可直接用于浏览器请求。',
  },
  { id: 'admin-navigation', desc: '后台导航须对应实际集合、单例和独立设置页，标识、标题及链接必须有效。' },
  { id: 'tool-page', desc: '登记的工具必须对应唯一的静态页面和公开入口。' },
  { id: 'tool-client', desc: '工具脚本必须可在浏览器独立加载，不得引入服务端身份或运行时。' },
  {
    id: 'focus-defaults',
    desc: 'Focus 默认设置字段必须完整，时长 / 预设 / 音色 / 音量 / 可读性须落在前台支持范围内。',
  },
  {
    id: 'clock-defaults',
    desc: 'Clock 默认设置字段必须完整，明暗与蒙层值须落在前台支持范围内。',
  },
];

function immersiveBackgroundIssues() {
  let config;
  try {
    config = JSON.parse(readFileSync(IMMERSIVE_BACKGROUND_CONFIG, 'utf8'));
  } catch (error) {
    return [{
      code: 'invalid-json',
      message: `无法读取或解析 ${IMMERSIVE_BACKGROUND_CONFIG}：${error.message}`,
    }];
  }

  if (!existsSync(IMMERSIVE_BACKGROUND_DIRECTORY)
      || !statSync(IMMERSIVE_BACKGROUND_DIRECTORY).isDirectory()) {
    return [{
      code: 'missing-library',
      message: `背景图库目录不存在：${IMMERSIVE_BACKGROUND_DIRECTORY}`,
    }];
  }

  const availableBackgroundPaths = new Set(
    readdirSync(IMMERSIVE_BACKGROUND_DIRECTORY, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `${IMMERSIVE_BACKGROUND_SOURCE_PREFIX}${entry.name}`),
  );
  return validateImmersiveBackgrounds(config, availableBackgroundPaths);
}

const files = walk(ROOT);
const hits = validateContent(files);

// 默认背景配置与图库源文件必须保持一致；空值合法，非空失效引用会阻断构建。
for (const backgroundIssue of immersiveBackgroundIssues()) {
  hits.push({
    file: IMMERSIVE_BACKGROUND_CONFIG,
    line: 1,
    rule: 'immersive-background',
    text: backgroundIssue.message,
  });
}

try {
  validateAdminNavigation();
} catch (error) {
  hits.push({ file: 'public/admin/admin-nav.js', line: 1, rule: 'admin-navigation', text: error.message });
}

const tools = await checkTools(TOOL_PAGES);
for (const { file, rule, message } of tools.issues) {
  hits.push({ file, line: 1, rule, text: message });
}

if (hits.length) {
  console.error(`\n✗ 内容守卫：发现 ${hits.length} 处内容 / 配置问题，已拦截构建。\n`);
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

console.log(`✓ 内容守卫：已扫描 ${files.length} 个内容文件，无粘贴残留 / 格式 / 断图问题，工具入口、后台导航、浏览器依赖和沉浸页默认配置有效。`);
