import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { TOOL_PAGES, getToolPage } from '../../src/config/tools.mjs';
import { checkTools, readBackgroundPaths, toolClientInputs, validateToolPages } from '../lib/validate-tools.mjs';
import { validateClockDefaults } from '../lib/validate-clock-defaults.mjs';
import { validateFocusDefaults } from '../lib/validate-focus-defaults.mjs';

const routes = new Map(TOOL_PAGES.map(({ id, path }) => [id, path]));
const { issues, clients } = await checkTools(TOOL_PAGES);
assert.deepEqual(issues, []);
assert.deepEqual(TOOL_PAGES.slice(0, 3).map(({ title, path }) => [title, path]), [
  ['Clock', '/clock/'], ['Focus', '/focus/'], ['Transfer', '/transfer/'],
]);
const [clock, focus, ...others] = TOOL_PAGES;
for (const [problem, tools] of [
  ['重复标识', [clock, ...TOOL_PAGES]],
  ['遗漏页面', [focus, ...others]],
  ['路径冲突', [{ ...clock, path: focus.path }, focus, ...others]],
  ['外部路径', [{ ...clock, path: '//example.invalid/' }, focus, ...others]],
  ['空白导航', [{ ...clock, title: ' ' }, focus, ...others]],
  ['允许索引', [{ ...clock, noindex: false }, focus, ...others]],
  ['导航无目标', [...TOOL_PAGES, { ...clock, id: 'missing', path: '/missing/' }]],
]) {
  assert.ok(validateToolPages(tools, routes).length > 0, problem);
}
assert.throws(() => getToolPage('missing'), /未登记/);

const backgroundPaths = readBackgroundPaths();
for (const [id, validate, invalid, code] of [
  ['clock', validateClockDefaults, { overlayPercent: 61 }, 'invalid-overlay-percent'],
  ['focus', validateFocusDefaults, { durationMinutes: 0 }, 'invalid-duration'],
]) {
  const defaults = JSON.parse(await readFile('src/data/' + id + '-defaults.json', 'utf8'));
  assert.deepEqual(validate(defaults, backgroundPaths), []);
  assert.deepEqual(validate({ ...defaults, ...invalid }, backgroundPaths).map(issue => issue.code), [code]);
}

for (const [source, failure] of [
  ["import '../../server/transfer/access.mjs'", /服务端依赖/],
  ["void import('../../server/transfer/http-response.mjs')", /服务端依赖/],
  ["import 'node:fs'", /node:fs/],
  ["import 'cloudflare:workers'", /cloudflare:workers/],
]) {
  await assert.rejects(toolClientInputs('src/pages/clock.astro', source), failure);
}
const inputs = Object.fromEntries([...clients].map(([id, values]) => [
  id, [...values].filter(file => file.startsWith('src/')).sort(),
]));
for (const id of ['clock', 'focus', 'transfer']) {
  assert.ok(inputs[id].includes('src/lib/tool-page.ts'));
  assert.deepEqual(inputs[id].filter(file => file.endsWith('-controller.ts')).map(file => file.split('/').at(-1)),
    [id + '-controller.ts']);
}
for (const id of ['clock', 'focus']) {
  assert.ok(inputs[id].includes('src/lib/immersive-pages/immersive-controls.ts'));
  assert.ok(inputs[id].every(path => !path.includes('/transfer/')));
}
assert.ok(inputs.clock.every(path => !/\/focus-(?:audio|timer|stats)\.ts$/.test(path)));
assert.ok(inputs.focus.every(path => !path.endsWith('/clock-time.ts')));
await mkdir('output/playwright', { recursive: true });
await writeFile('output/playwright/tool-inputs.json', JSON.stringify(inputs, null, 2) + '\n');
console.log('PASS — 工具描述与文件路由、配置、服务端反例和实际客户端依赖');
