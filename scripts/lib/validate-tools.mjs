import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parse } from '@astrojs/compiler';
import { build } from 'esbuild';
import { validateClockDefaults } from './validate-clock-defaults.mjs';
import { validateFocusDefaults } from './validate-focus-defaults.mjs';
import { IMMERSIVE_BACKGROUND_SOURCE_PREFIX } from './validate-immersive-backgrounds.mjs';

const REGISTRY = 'src/config/tools.mjs';
const PAGES = 'src/pages';
const BACKGROUND_DIRECTORY = 'src/assets/bg';
const DEFAULTS = new Map([['clock', validateClockDefaults], ['focus', validateFocusDefaults]]);

export function readBackgroundPaths(directory = BACKGROUND_DIRECTORY) {
  return new Set(readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => IMMERSIVE_BACKGROUND_SOURCE_PREFIX + entry.name));
}

export function validateToolPages(tools, routes) {
  const issues = [];
  const ids = new Set();
  const paths = new Set();
  const issue = (message) => issues.push({ file: REGISTRY, rule: 'tool-page', message });
  if (!Array.isArray(tools) || tools.length === 0) {
    issue('请登记现有工具。');
    return issues;
  }
  for (const tool of tools) {
    const { id, path } = tool ?? {};
    if (typeof id !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || ids.has(id)) {
      issue('工具标识无效或重复：' + id);
      continue;
    }
    if (path !== '/' + id + '/' || paths.has(path) || routes.get(id) !== path) {
      issue('工具路径无效、重复或找不到对应页面：' + path);
    }
    ids.add(id);
    paths.add(path);
    if (tool.noindex !== true) issue('工具必须排除索引：' + id);
    for (const field of ['title', 'description', 'display', 'caption']) {
      if (typeof tool[field] !== 'string' || !tool[field].trim()) issue(id + ' 缺少 ' + field);
    }
  }
  for (const id of routes.keys()) if (!ids.has(id)) issue('页面未登记：' + id);
  return issues;
}

// 从页面实际脚本解析静态和动态依赖，包括间接导入。前置脚本与浏览器脚本分开检查。
export async function toolClientInputs(file, source) {
  const { metafile } = await build({
    stdin: { sourcefile: basename(file), contents: source, resolveDir: dirname(file), loader: 'ts' },
    bundle: true, platform: 'browser', format: 'esm', metafile: true, write: false, logLevel: 'silent',
  });
  const inputs = Object.keys(metafile.inputs).map(path => path.replaceAll('\\', '/'));
  for (const path of inputs) {
    if (/^(?:server|functions|workers|scripts|\.\.)\/|^node_modules\/(?:jose|wrangler)\//.test(path)) {
      throw new Error('工具客户端引入服务端依赖：' + path);
    }
  }
  return inputs;
}

export async function checkTools(tools) {
  const issues = [];
  const routes = new Map();
  const clients = new Map();
  for (const name of readdirSync(PAGES).filter(name => name.endsWith('.astro'))) {
    const file = join(PAGES, name);
    const { ast } = await parse(readFileSync(file, 'utf8'));
    const layout = ast.children.find(node => node.name === 'Base');
    const root = layout?.children.find(node => node.name === 'main');
    const app = root?.attributes.find(attr => attr.name === 'id')?.value;
    if (!app?.endsWith('-app')) continue;
    const id = app.slice(0, -4);
    const route = '/' + name.slice(0, -'.astro'.length) + '/';
    const props = layout.attributes.filter(attr => attr.kind === 'spread');
    const scripts = layout.children.filter(node => node.name === 'script');
    if (routes.has(id) || props.length !== 1 || props[0].name.replace(/\s/g, '').replaceAll('"', "'") !== "getToolPage('" + id + "')"
        || layout.attributes.some(attr => ['title', 'path', 'description', 'noindex'].includes(attr.name))
        || !scripts.length) {
      issues.push({ file, rule: 'tool-page', message: '请核对工具根节点、Base 页面描述与脚本入口。' });
    }
    routes.set(id, route);
    const inputs = new Set();
    clients.set(id, inputs);
    for (const script of scripts) {
      try {
        const source = script.children.map(child => child.value).join('');
        for (const path of await toolClientInputs(file, source)) {
          if (path.endsWith('-controller.ts') && !path.endsWith('/' + id + '-controller.ts')) {
            throw new Error('工具入口引入其他控制器：' + path);
          }
          inputs.add(path);
        }
      } catch (error) {
        issues.push({ file, rule: 'tool-client', message: error.message });
      }
    }
  }
  issues.push(...validateToolPages(tools, routes));
  // 即使两页均留空，图库本身也必须存在。
  let backgroundPaths;
  try {
    backgroundPaths = readBackgroundPaths();
  } catch (error) {
    issues.push({ file: BACKGROUND_DIRECTORY, rule: 'immersive-background', code: 'missing-library',
      message: '背景图库目录不存在或无法读取：' + error.message });
  }
  for (const [id, validate] of DEFAULTS) {
    const file = 'src/data/' + id + '-defaults.json';
    const rule = id + '-defaults';
    try {
      for (const issue of validate(JSON.parse(readFileSync(file, 'utf8')), backgroundPaths)) {
        issues.push({ file, rule: issue.field === 'defaultBackground' ? 'immersive-background' : rule, ...issue });
      }
    } catch (error) {
      issues.push({ file, rule, code: 'invalid-json', message: '无法读取或解析默认设置：' + error.message });
    }
  }
  return { issues, clients };
}
