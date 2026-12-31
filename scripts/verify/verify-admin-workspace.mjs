import assert from 'node:assert/strict';
import fs from 'node:fs';
import { load } from '../../public/admin/js-yaml.js';
import { readAdminNavigation, validateAdminNavigation } from '../lib/validate-admin-navigation.mjs';
import { CLOCK_DEFAULT_FIELDS } from '../lib/validate-clock-defaults.mjs';
import { FOCUS_DEFAULT_FIELDS } from '../lib/validate-focus-defaults.mjs';

const index = fs.readFileSync('public/admin/index.html', 'utf8');
const navigation = fs.readFileSync('public/admin/admin-nav.js', 'utf8');
const tree = fs.readFileSync('public/admin/content-tree.js', 'utf8');
const styles = fs.readFileSync('public/admin/content-tree.css', 'utf8');
const config = fs.readFileSync('public/admin/config.yml', 'utf8');
const headers = fs.readFileSync('public/_headers', 'utf8');

assert.match(index, /data-auto-theming/);
assert.match(index, /data-theme/);
assert.match(index, /id="rs-admin-critical"/);
assert.match(index, /viewport-fit=cover/);
assert.match(index, /safe-area-inset-top/);
assert.match(index, /safe-area-inset-bottom/);
assert.match(index, /\.rs-admin-nav \{ z-index: 40/);
assert.match(index, /\.rs-admin-tree \{ z-index: 35/);
assert.match(index, /@media \(pointer: coarse\) \{[^}]*\.rs-admin-brand \{[^}]*min-height:\s*44px[^}]*\}[^}]*\.rs-admin-link, \.rs-admin-frontdoor \{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/s);
const navScriptAt = index.indexOf('<script src="/admin/admin-nav.js"></script>');
const bodyAt = index.indexOf('<body class="rs-admin-workspace">');
const mountAt = index.indexOf('window.RSAdminNavigation.mountWorkbench()');
const sveltiaAt = index.indexOf('<script src="/admin/sveltia-cms.js"></script>');
const contentTreeAt = index.indexOf('<script type="module" src="/admin/content-tree.js?v=20260828-8"></script>');
assert.ok(navScriptAt > 0 && navScriptAt < bodyAt, 'the shared renderer loads synchronously in the document head');
assert.ok(bodyAt < mountAt && mountAt < sveltiaAt && sveltiaAt < contentTreeAt, 'navigation mounts before Sveltia and content-tree capture the DOM');
assert.doesNotMatch(index, /data-nav-route=/, 'workbench navigation items come from the shared data');
assert.match(index, /content-tree\.css\?v=20260828-9/);
assert.match(index, /content-tree\.js\?v=20260828-8/);
assert.doesNotMatch(index, /id="rs-admin-tools"/);
assert.doesNotMatch(index, /rs-admin-settings/);
assert.match(index, /id="tree-confirm"/);
assert.match(index, /id="tree-toast"/);
assert.match(index, /id="rs-posts-guide"/);
assert.match(index, /id="posts-guide-open-tree"/);
assert.match(index, /id="posts-guide-new"/);
assert.match(index, /id="posts-guide-native"/);
assert.match(index, /id="rs-posts-native-bar"/);
assert.match(index, /id="posts-guide-return"/);
assert.match(index, /prefs\.theme = 'light'/);

assert.match(navigation, /label: '博客'/);
assert.match(navigation, /label: '随心记录'/);
assert.match(navigation, /label: '首页设置'/);
assert.doesNotMatch(navigation, /label: '沉浸页'/);
assert.match(navigation, /label: 'Focus'/);
assert.match(navigation, /label: 'Clock'/);
assert.match(navigation, /label: '翻译设置'/);
assert.match(navigation, /label: 'TURN 流量'/);
assert.match(navigation, /link\.dataset\.navRoute = item\.id/);
assert.match(navigation, /link\.dataset\.adminNav = ''/);
assert.match(navigation, /link\.target = '_self'/);
assert.match(navigation, /function mountWorkbench\(\)/);
assert.match(navigation, /function mountStandalone\(slot\)/);
assert.match(navigation, /workbenchPath/);

assert.match(styles, /rs-unified-content[^}]*primary-sidebar[^}]*display:\s*none\s*!important/s);
assert.match(styles, /resizable-pane:has\(> \.primary-sidebar\)[^}]*display:\s*none\s*!important/s);
assert.match(styles, /infobar\.info[^}]*display:\s*none\s*!important/s);
assert.match(styles, /toolbar-wrapper[^}]*position:\s*sticky\s*!important/s);
assert.match(styles, /toolbar-wrapper[^}]*display:\s*block\s*!important/s);
assert.match(styles, /sui\.toolbar\.primary[^}]*position:\s*absolute\s*!important/s);
assert.match(styles, /toolbar-wrapper[^}]*position:\s*relative[^}]*z-index:\s*30/s);
assert.match(styles, /toolbar-wrapper\[inert\][^}]*filter:\s*none\s*!important/s);
assert.match(styles, /content-editor[^}]*position:\s*absolute/s);
assert.match(styles, /rs-posts-guide-active[^}]*#page-container[^}]*display:\s*none\s*!important/s);
assert.match(styles, /rs-posts-native-list[^}]*page-root[^}]*padding-bottom:\s*48px\s*!important/s);
assert.match(styles, /Content Preview/);
assert.doesNotMatch(index + tree, /#\/collections\//, '首屏和树不得再维护第二张路由表');
assert.match(tree, /function syncCurrentSelection/);
assert.match(tree, /syncWorkbench\(\)/);
assert.match(tree, /readWorkbenchRoute\(\)/);
validateAdminNavigation();
assert.deepEqual(Array.from(readAdminNavigation('/admin/').items, item => item.id),
  ['posts', 'notes', 'home', 'focus', 'clock', 'translation', 'turn']);
const { singletons } = load(config);
assert.deepEqual(singletons.map(item => item.name), ['home', 'focus_defaults', 'clock_defaults']);
for (const [id, label, fields] of [['focus', 'Focus', FOCUS_DEFAULT_FIELDS], ['clock', 'Clock', CLOCK_DEFAULT_FIELDS]]) {
  const settings = singletons.find(item => item.name === id + '_defaults');
  assert.equal(settings.file, 'src/data/' + id + '-defaults.json');
  assert.equal(settings.format, 'json');
  assert.deepEqual(settings.fields.map(field => field.name).sort(), [...fields].sort());
  assert.deepEqual(settings.fields.find(field => field.name === 'defaultBackground'), {
    label: label + ' 默认背景', name: 'defaultBackground', widget: 'image', required: false, default: '',
    media_folder: '/src/assets/bg', public_folder: '/src/assets/bg',
    media_library: { config: {
      max_file_size: 819200, transformations: { raster_image: { format: 'webp', quality: 85, width: 2560 } },
    } },
  });
}
for (const [from, to] of [
  ["id: 'focus'", "id: 'clock'"],
  ['entries/home', 'entries/home_extra'],
  ["page: 'turn'", "page: 'unknown'"],
  ['Focus 默认设置', 'Focus'],
]) {
  assert.throws(() => validateAdminNavigation(navigation.replace(from, to)), /后台导航/);
}
const { readWorkbenchRoute, postEditorHash, workbenchPath } = readAdminNavigation('/admin/');
assert.equal(workbenchPath, '/admin/');
assert.equal(readAdminNavigation('/admin/translation.html').workbenchPath, '/admin/index.html');
assert.equal(postEditorHash(), '#/collections/posts/new');
assert.equal(readWorkbenchRoute(postEditorHash()).isNew, true);
assert.equal(readWorkbenchRoute(postEditorHash('路径/01')).entryId, '路径/01');
assert.equal(readWorkbenchRoute('#/collections/posts/entries/home?tab=1').item.id, 'posts');
assert.equal(readWorkbenchRoute('#/collections/notes/entries/focus_defaults').item.id, 'notes');
for (const hash of ['#/other/entries/home', '#/collections/posts-extra', '#/collections/notes/entries/%zz',
  '#/collections/_singletons/entries/focus_defaults_bad', '#/collections/_singletons/entries/home/more']) {
  assert.equal(readWorkbenchRoute(hash).item, undefined, hash);
}
assert.match(tree, /scrollIntoView/);
assert.match(tree, /REQUEST_TIMEOUT_MS/);
assert.match(tree, /function scheduleContentTreeLoad/);
assert.match(tree, /function navigateAdmin/);
assert.match(tree, /window\.location\.hash/);
assert.doesNotMatch(tree, /new MutationObserver/);
assert.match(styles, /color-scheme:\s*light/);
assert.match(styles, /safe-area-inset-top/);
assert.match(styles, /safe-area-inset-bottom/);
assert.match(styles, /max-height:\s*40vh/);
assert.match(styles, /\.rs-admin-nav \{ z-index: 40/);
assert.match(styles, /\.rs-admin-tree \{ z-index: 35/);
assert.match(styles, /@media \(pointer: coarse\) \{[^}]*\.rs-admin-brand \{[^}]*min-height:\s*44px[^}]*\}[^}]*\.rs-admin-link, \.rs-admin-frontdoor \{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/s);
assert.match(config, /^theme:\s*light\s*$/m);
assert.match(headers, /\/admin\/\*\s*\n\s*Cache-Control:\s*no-store/);

console.log('后台工作台契约验证通过：同步共享导航加载顺序、DOM消费者、浅色主题、编辑器容器和内容树路由均保留。');
