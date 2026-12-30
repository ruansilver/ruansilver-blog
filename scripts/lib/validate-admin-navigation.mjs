import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { load } from '../../public/admin/js-yaml.js';

const root = 'public/admin/';
const read = name => readFileSync(root + name, 'utf8');

// 运行同一份同步脚本。没有页面插槽时只初始化公开导航，不启动 CMS 或读取登录态。
export function readAdminNavigation(pathname, script = read('admin-nav.js')) {
  const window = { location: { pathname } };
  runInNewContext(script, { window, document: {} }, { filename: 'admin-nav.js' });
  return window.RSAdminNavigation;
}

export function validateAdminNavigation(script = read('admin-nav.js')) {
  const { collections, singletons } = load(read('config.yml'));
  const targets = new Map();
  for (const { name } of collections) targets.set('#/collections/' + name, { id: name });
  for (const { name, label } of singletons) {
    targets.set('#/collections/_singletons/entries/' + name, { title: label });
  }
  for (const file of readdirSync(root).filter(name => name.endsWith('.html'))) {
    const html = read(file);
    const page = html.match(/data-admin-page="([^"]+)"/)?.[1];
    if (!page) continue;
    if (file !== page + '.html' || !html.includes('<script src="/admin/admin-nav.js"></script>')) {
      throw new Error('独立页地址或导航脚本错误：' + file);
    }
    targets.set('/admin/' + page, { id: page, title: html.match(/<title>ruansilver · (.+?)<\/title>/)?.[1] ?? '' });
  }

  for (const path of ['/admin/', '/admin/index.html']) {
    const { items, readWorkbenchRoute } = readAdminNavigation(path, script);
    const ids = new Set();
    const missing = new Set(targets.keys());
    for (const item of items) {
      const { id, hash, page, label, title = label, href } = item;
      const key = hash || '/admin/' + page;
      const target = targets.get(key);
      const expected = hash ? path + hash : key + (path.endsWith('.html') ? '.html' : '');
      if (!id || ids.has(id) || !label?.trim() || !title?.trim() || !target || !missing.delete(key)
          || Boolean(hash) === Boolean(page) || href !== expected
          || (target.id && target.id !== id) || (target.title !== undefined && target.title !== title)
          || (hash && readWorkbenchRoute(hash).item !== item)) {
        throw new Error('后台导航标识、标题或目标错误：' + id + ' → ' + href);
      }
      ids.add(id);
    }
    if (missing.size) throw new Error('后台导航缺少目标：' + [...missing].join('、'));
  }
}
