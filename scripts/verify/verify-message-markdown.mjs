import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const out = `output/transfer-markdown/run-${process.pid}`;
await mkdir(out, { recursive: true });
const bundle = await build({ stdin: { contents: `export { renderMessageMarkdown } from './src/lib/transfer/message-markdown.ts';
export { renderMessages, renderTransferView } from './src/lib/transfer/transfer-view.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'browser', minify: true });
const broken = await build({ entryPoints: ['src/lib/transfer/message-markdown.ts'], bundle: true, write: false, format: 'esm', platform: 'browser',
  plugins: [{ name: 'controlled-parser-failure', setup(build) {
    build.onResolve({ filter: /^markdown-it$/ }, () => ({ path: 'parser-failure', namespace: 'fixture' }));
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export default class {
      parse() { window.__parseFailures = (window.__parseFailures || 0) + 1; throw new Error('controlled parse failure'); }
    }` }));
  } }] });
const moduleUrl = (result) => 'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64');
const report = { checks: [], resourceSamples: [], bundle: { bytes: bundle.outputFiles[0].contents.length,
  gzipBytes: gzipSync(bundle.outputFiles[0].contents).length, boundary: 'minified isolated renderer + Transfer view, not an Astro asset delta' } };
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
const context = await browser.newContext();
const page = await context.newPage();
const requests = [], pageErrors = [];
await context.route(/^https?:/, async (route) => { requests.push(route.request().url()); await route.abort(); });
page.on('pageerror', (error) => pageErrors.push(error.message));
await page.setContent('<main id="root"></main>');
await page.evaluate(async ({ normal, broken }) => {
  window.api = await import(normal); window.brokenApi = await import(broken);
  window.render = (text) => { const root = document.getElementById('root'); api.renderMessageMarkdown(root, text); return root; };
}, { normal: moduleUrl(bundle), broken: moduleUrl(broken) });
const check = async (name, work) => { await work(); report.checks.push(name); console.log(`PASS ${name}`); };

try {
  await check('ordinary text retains exact Unicode, line breaks and pasted whitespace', async () => {
    for (const text of ['你好，文件在这里。', '  exact original 🌏\n  ', '第一行\n第二行', '<img src=x onerror="window.unsafe=true">']) {
      assert.equal(await page.evaluate((text) => render(text).textContent, text), text);
    }
  });
  await check('paragraphs, six heading levels, nested lists, emphasis, inline code and fences have semantic elements', async () => {
    const source = '# 一级\n\n## 二级\n\n### 三级\n\n#### 四级\n\n##### 五级\n\n###### 六级\n\n第一段。\n\n第二段 **重点** 和 *强调*、`value`。\n\n- 第一项\n  - 子项\n\n3. 第三项\n4. 第四项\n\n```js\nconst value = "<&>";\n```';
    const result = await page.evaluate((source) => {
      const root = render(source);
      return { headings: root.querySelectorAll('h1,h2,h3,h4,h5,h6').length, paragraphs: root.querySelectorAll('p').length,
        nested: root.querySelector('ul ul li')?.textContent, start: root.querySelector('ol')?.start,
        strong: root.querySelector('strong')?.textContent, em: root.querySelector('em')?.textContent,
        inline: root.querySelector('p code')?.textContent, code: root.querySelector('pre code')?.textContent };
    }, source);
    assert.deepEqual(result, { headings: 6, paragraphs: 2, nested: '子项', start: 3, strong: '重点', em: '强调', inline: 'value', code: 'const value = "<&>";\n' });
  });
  await check('only absolute web and email links receive fixed safe attributes', async () => {
    const links = await page.evaluate(() => {
      const root = render('[web](https://example.test/a?q=1&b=2) [http](http://example.test/) [mail](mailto:hello@example.test) [relative](/transfer/) [protocol](//example.test) [fragment](#x) [bad](javascript:alert%281%29) [data](data:text/html,test) [file](file:///tmp/x)');
      return [...root.querySelectorAll('a')].map((a) => ({ href: a.href, target: a.target, rel: a.rel, policy: a.referrerPolicy }));
    });
    assert.equal(links.length, 3);
    assert.deepEqual(links.map(({ href }) => href), ['https://example.test/a?q=1&b=2', 'http://example.test/', 'mailto:hello@example.test']);
    for (const link of links) { assert.equal(link.rel, 'noopener noreferrer nofollow'); assert.equal(link.policy, 'no-referrer'); }
    assert.deepEqual(links.map(({ target }) => target), ['_blank', '_blank', '']);
  });
  await check('HTML, dangerous schemes and remote images cannot create active DOM or requests', async () => {
    const result = await page.evaluate(() => {
      const root = render('<script>window.unsafe=true</script>\n<img src="https://remote.example.test/x" onerror="window.unsafe=true">\n<iframe src="https://remote.example.test/y"></iframe>\n\n![远程图](https://remote.example.test/image.png) ![内嵌](data:image/png;base64,AAAA) [encoded](java&#x73;cript:alert%281%29)');
      return { active: root.querySelectorAll('script,img,iframe,style,object,embed,video,audio,svg,math').length,
        unsafe: Boolean(window.unsafe), text: root.textContent, links: [...root.querySelectorAll('a')].map((a) => a.href) };
    });
    assert.equal(result.active, 0); assert.equal(result.unsafe, false); assert.deepEqual(result.links, []);
    assert.ok(result.text.includes('远程图')); assert.ok(result.text.includes('<script>'));
    assert.deepEqual(requests, []);
  });
  await check('unclosed and longer/tilde fences stay local to their message', async () => {
    assert.equal(await page.evaluate(() => render('```js\n未闭合 <img src=x>').querySelector('pre code')?.textContent), '未闭合 <img src=x>');
    assert.equal(await page.evaluate(() => render('````md\n```\n中文\n```\n````').querySelector('pre code')?.textContent), '```\n中文\n```\n');
    assert.equal(await page.evaluate(() => render('~~~js\nconst x = 1;\n~~~').querySelector('pre code')?.textContent), 'const x = 1;\n');
    assert.equal(await page.evaluate(() => render('# 下一条').querySelector('h1')?.textContent), '下一条');
  });
  await check('a controlled parser exception falls back to the exact source and is not retried on unrelated renders', async () => {
    const text = '# 故障回落\n\n<img src=x onerror="window.unsafe=true">';
    const result = await page.evaluate((text) => {
      const root = document.createElement('div'); brokenApi.renderMessageMarkdown(root, text);
      const child = root.firstChild; brokenApi.renderMessageMarkdown(root, text);
      return { source: root.textContent, active: root.querySelectorAll('img,h1').length, same: child === root.firstChild, failures: window.__parseFailures };
    }, text);
    assert.deepEqual(result, { source: text, active: 0, same: true, failures: 1 });
  });
  await check('8KiB originals and 32KiB translations, deep nesting and token-heavy inputs stay bounded and readable', async () => {
    const samples = ['界'.repeat(2730) + 'ab', '界'.repeat(10922) + 'ab', '> '.repeat(3000) + '深层',
      '*a* '.repeat(8000), '[label](https://example.test/) '.repeat(1000), '```js\n' + 'x'.repeat(32750) + '\n```'];
    for (const source of samples) {
      const sample = await page.evaluate((source) => {
        const start = performance.now(), root = render(source);
        return { bytes: new TextEncoder().encode(source).length, ms: performance.now() - start,
          nodes: root.querySelectorAll('*').length, visible: Boolean(root.textContent), fallback: root.textContent === source };
      }, source);
      assert.ok(sample.visible); assert.ok(sample.nodes <= 8192); assert.ok(sample.ms < 2000); report.resourceSamples.push(sample);
    }
    assert.equal(report.resourceSamples[0].bytes, 8192); assert.equal(report.resourceSamples[1].bytes, 32768);
    assert.equal(report.resourceSamples[3].fallback, true);
    const overLimit = 'x'.repeat(32769);
    assert.equal(await page.evaluate((source) => render(source).textContent, overLimit), overLimit);
  });
  await check('row updates reuse body/original nodes and links, preserve expanded details and recover removed link focus', async () => {
    const result = await page.evaluate(() => {
      const root = document.getElementById('root');
      const chat = { screen: 'chat', roomCode: '000000', selfId: 'self', connection: 'connected',
        members: [{ id: 'self', name: '我', connection: 'connected' }, { id: 'peer', name: '对端', connection: 'connected' }],
        messages: [{ id: 'one', senderId: 'peer', senderName: '对端', text: '# 原文\n\n[链接](https://example.test/)',
          translation: { state: 'translated', text: '# Translated\n\n[link](https://example.test/)' } }] };
      api.renderTransferView(root, chat);
      const row = root.querySelector('article'), body = row.querySelector(':scope > .transfer-message-text'), child = body.firstChild;
      const details = row.querySelector('details'), original = details.querySelector('.transfer-message-text').firstChild;
      details.open = true; const link = body.querySelector('a'); link.focus();
      for (let i = 0; i < 100; i++) api.renderMessages(root, chat);
      const stable = body.firstChild === child && details.querySelector('.transfer-message-text').firstChild === original
        && details.open && document.activeElement === link;
      chat.messages[0].translation = { state: 'pending' }; api.renderMessages(root, chat);
      return { stable, row: root.querySelector('article') === row, focus: document.activeElement === row,
        heading: row.querySelector('h1')?.textContent, originals: row.querySelectorAll('details').length };
    });
    assert.deepEqual(result, { stable: true, row: true, focus: true, heading: '原文', originals: 0 });
  });
  await check('continuous messages stay independent and their DOM can be removed', async () => {
    const result = await page.evaluate(() => {
      const start = performance.now(), parent = document.createElement('section');
      for (let i = 0; i < 200; i++) { const row = document.createElement('div'); parent.append(row); api.renderMessageMarkdown(row, `# 消息 ${i}\n\n- **条目**\n\n\`\`\`js\nconst n = ${i};\n\`\`\``); }
      const headings = parent.querySelectorAll('h1').length, last = parent.lastChild.querySelector('h1').textContent;
      parent.replaceChildren();
      return { headings, last, remaining: parent.childElementCount, ms: performance.now() - start };
    });
    assert.equal(result.headings, 200); assert.equal(result.last, '消息 199'); assert.equal(result.remaining, 0);
    report.continuousMessages = result;
  });
  assert.deepEqual(pageErrors, []); report.pageErrors = pageErrors; report.remoteRequests = requests;
} catch (error) { report.failure = { name: error.name, message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error); }
finally {
  await context.close(); await browser.close(); report.completedAt = new Date().toISOString();
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2) + '\n'); console.log(out);
}
