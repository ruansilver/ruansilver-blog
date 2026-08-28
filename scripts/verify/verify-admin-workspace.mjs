import assert from 'node:assert/strict';
import fs from 'node:fs';

const index = fs.readFileSync('public/admin/index.html', 'utf8');
const tree = fs.readFileSync('public/admin/content-tree.js', 'utf8');
const styles = fs.readFileSync('public/admin/content-tree.css', 'utf8');
const config = fs.readFileSync('public/admin/config.yml', 'utf8');
const headers = fs.readFileSync('public/_headers', 'utf8');

assert.match(index, /data-auto-theming/);
assert.match(index, /data-theme/);
assert.match(index, /id="rs-admin-critical"/);
assert.match(index, /content-tree\.css\?v=20260828-2/);
assert.match(index, /content-tree\.js\?v=20260828-2/);
assert.match(index, /data-nav-route="home"/);
assert.match(index, /collections\/_singletons\/entries\/home/);
assert.match(index, /collections\/notes/);
assert.match(index, /id="tree-confirm"/);
assert.match(index, /id="tree-toast"/);
assert.match(index, /prefs\.theme = 'light'/);
assert.match(styles, /content-editor[^}]*position:\s*absolute/s);
assert.match(styles, /Content Preview/);
assert.match(tree, /function entryIdFromHash/);
assert.match(tree, /function syncCurrentSelection/);
assert.match(tree, /function syncAdminNavigation/);
assert.match(tree, /adminRouteFromHash/);
assert.match(tree, /scrollIntoView/);
assert.match(tree, /REQUEST_TIMEOUT_MS/);
assert.match(tree, /function scheduleContentTreeLoad/);
assert.doesNotMatch(tree, /new MutationObserver/);
assert.match(styles, /color-scheme:\s*light/);
assert.match(config, /^theme:\s*light\s*$/m);
assert.match(headers, /\/admin\/\*\s*\n\s*Cache-Control:\s*no-store/);

console.log('后台工作台契约验证通过：浅色主题、编辑器容器、预览约束、路由选中态和加载超时均已接入。');
