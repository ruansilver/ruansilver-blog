import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const out = `output/transfer-markdown/run-${process.pid}`;
await mkdir(out, { recursive: true });
const bundle = await build({ stdin: { contents: `export { renderMessageMarkdown, getMessageCode, getMessageClipboardContent } from './src/lib/transfer/message-markdown.ts';
export { hasMessageContent } from './src/lib/transfer/message-markdown-parser.mjs';
export { renderMessages, renderTransferView, updateFileMessage, updateRoomMembers } from './src/lib/transfer/transfer-view.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'browser', minify: true });
const broken = await build({ stdin: { contents: `export { renderMessageMarkdown, getMessageCode, getMessageClipboardContent } from './src/lib/transfer/message-markdown.ts';
export { hasMessageContent } from './src/lib/transfer/message-markdown-parser.mjs';`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser',
  plugins: [{ name: 'controlled-parser-failure', setup(build) {
    build.onResolve({ filter: /^markdown-it$/ }, () => ({ path: 'parser-failure', namespace: 'fixture' }));
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export default class {
      inline = { State: class {} };
      parse(source) { if (source === 'controlled-unknown') return [{ type: 'future_token', nesting: 0, content: '' }]; window.__parseFailures = (window.__parseFailures || 0) + 1; throw new Error('controlled parse failure'); }
    }` }));
  } }] });
const brokenHighlight = await build({ entryPoints: ['src/lib/transfer/message-markdown.ts'], bundle: true, write: false, format: 'esm', platform: 'browser',
  plugins: [{ name: 'controlled-tokenizer-failure', setup(builder) {
    builder.onResolve({ filter: /^@speed-highlight\/core\/tokenize$/ }, () => ({ path: 'tokenizer-failure', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export function tokenizeWith(source, grammar, onToken) {
      onToken(source.slice(0, 1), 'kwd');
      if (!source.startsWith('mismatch')) throw new Error('controlled tokenizer failure');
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
await page.evaluate(async ({ normal, broken, brokenHighlight }) => {
  window.api = await import(normal); window.brokenApi = await import(broken); window.brokenHighlightApi = await import(brokenHighlight);
  window.render = (text) => { const root = document.getElementById('root'); api.renderMessageMarkdown(root, text); return root; };
}, { normal: moduleUrl(bundle), broken: moduleUrl(broken), brokenHighlight: moduleUrl(brokenHighlight) });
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
  await check('visible-content filtering shares CommonMark leaves and preserves fallback inputs', async () => {
    const result = await page.evaluate(() => ({
      empty: ['', ' \n\t', '\u3000', '```js\n\n```', '~~~py\n  \n~~~', '```js', '[](/x)', '![](/x)', '[x]: https://example.test'].map(api.hasMessageContent),
      visible: ['```js\n0\n```', '```py\n未闭合 🌏', '**正文**', '---', '[文字](/x)', '> '.repeat(3000) + '深层', 'x'.repeat(32769)].map(api.hasMessageContent),
    }));
    assert.ok(result.empty.every(value => value === false)); assert.ok(result.visible.every(Boolean));
    assert.equal(await page.evaluate(() => brokenApi.hasMessageContent('parser failed')), true);
    assert.equal(await page.evaluate(() => brokenApi.hasMessageContent('controlled-unknown')), true);
    report.contentFiltering = result;
  });
  await check('five languages, aliases and safe headers preserve code text with fixed spans', async () => {
    const samples = [
      ['js', '// TODO 注释\nconst value = `<img src=x> ${1 + 2}`;\nconst regex = /<unsafe>/g;\n'],
      ['typescript', 'interface Item { name: string; active: boolean }\nconst item: Item = { name: "<script>", active: true };\n'],
      ['json', '{"tag":"<img>","ok":true,"count":2,"nil":null}\n'],
      ['shell', '# TODO 注释\nexport VALUE="<svg>"\necho "$VALUE"\n'],
      ['python', '# TODO 注释\nvalue = {"ready": True}\nprint(f"{1 + len(value)}")\n'],
    ];
    for (const [language, code] of samples) {
      const observation = await page.evaluate(({ language, code }) => {
        const root = render('```' + language + ' ignored-info\n' + code + '```');
        return { code: root.querySelector('pre code').textContent, language: root.querySelector('[data-code-language]').dataset.codeLanguage,
          label: root.querySelector('.transfer-code-language').textContent, numberTexts: [...root.querySelectorAll('.transfer-syntax-number')].map(node => node.textContent),
          functionTexts: [...root.querySelectorAll('.transfer-syntax-function')].map(node => node.textContent), classes: [...root.querySelectorAll('code span')].map(node => node.className),
          tags: [...root.querySelector('code').querySelectorAll('*')].map(node => node.tagName), active: root.querySelectorAll('img,script,svg,[onclick]').length };
      }, { language, code });
      assert.equal(observation.code, code); assert.equal(observation.language, language); assert.equal(observation.active, 0);
      assert.ok(observation.classes.length > 0 && observation.classes.every(name => /^transfer-syntax-(keyword|string|number|comment|function)$/.test(name)));
      if (language === 'python') { assert.ok(observation.numberTexts.includes('1')); assert.ok(observation.functionTexts.includes('len')); }
      assert.ok(observation.tags.every(tag => tag === 'SPAN')); (report.highlightSamples ??= []).push(observation);
    }
    for (const language of ['javascript', 'JS', 'ts', 'sh', 'bash', 'py']) {
      assert.ok(await page.evaluate(language => render('```' + language + '\nconst n = 1;\n```').querySelectorAll('code span').length, language));
    }
    for (const language of ['', 'unknown', '<img']) {
      const observation = await page.evaluate(language => { const root = render('```' + language + '\n<svg>\n```');
        return { text: root.querySelector('code').textContent, spans: root.querySelectorAll('code span').length, active: root.querySelectorAll('img,svg').length }; }, language);
      assert.deepEqual(observation, { text: '<svg>\n', spans: 0, active: 0 });
    }
    // CommonMark normalizes CRLF/NUL before tokenization. Token text is preserved exactly.
    assert.equal(await page.evaluate(() => render('```js\r\nconst 名 = "🌏\u0000";\r\n```').querySelector('code').textContent), 'const 名 = "🌏\ufffd";\n');
  });
  await check('token exceptions, mismatches, node limits and long lines fall back to complete code', async () => {
    for (const code of ['const value = 1;\n', 'mismatch value\n']) {
      const result = await page.evaluate(code => { const root = document.createElement('div');
        brokenHighlightApi.renderMessageMarkdown(root, '```js\n' + code + '```');
        return { text: root.querySelector('code').textContent, spans: root.querySelectorAll('code span').length }; }, code);
      assert.deepEqual(result, { text: code, spans: 0 });
    }
    for (const code of [('1+'.repeat(500) + '\n').repeat(6), 'x'.repeat(32750) + '\n', 'x'.repeat(2049) + '\n', '// a\n'.repeat(1700)]) {
      const result = await page.evaluate(code => { const started = performance.now(), root = render('```js\n' + code + '```');
        return { text: root.querySelector('code').textContent, spans: root.querySelectorAll('code span').length,
          nodes: root.querySelectorAll('*').length, ms: performance.now() - started }; }, code);
      assert.equal(result.text, code); assert.equal(result.spans, 0); assert.ok(result.nodes <= 8192); assert.ok(result.ms < 2000);
      (report.highlightFallbacks ??= []).push({ chars: code.length, nodes: result.nodes, ms: result.ms });
    }
  });
  await check('code copy sources follow exact safe token content, independent blocks and stable rendering', async () => {
    const samples = [
      ['```js\nconst 名 = "🌏<&>";\n```', 'const 名 = "🌏<&>";\n'],
      ['```py\nprint("无尾换行")', 'print("无尾换行")'],
      ['    indented code\n', 'indented code\n'],
      ['~~~json\n{"ok":true}\n~~~', '{"ok":true}\n'],
      ['```sh\r\necho hi\r\n```', 'echo hi\n'],
    ];
    for (const [source, text] of samples) {
      const result = await page.evaluate(({ source }) => {
        const root = render(source), block = root.querySelector('.transfer-code');
        const button = block.querySelector('[data-action="copy-message-code"]');
        const text = api.getMessageCode(block);
        api.renderMessageMarkdown(root, source);
        return { text, stable: root.querySelector('button') === button, name: button.getAttribute('aria-label'),
          controls: block.querySelectorAll('button').length, safe: block.querySelectorAll('img,script').length };
      }, { source });
      assert.deepEqual(result, { text, stable: true, name: '复制代码', controls: 1, safe: 0 });
    }
    const result = await page.evaluate(() => {
      const root = render('```js\nfirst\n```\n\n```py\nsecond');
      const blocks = [...root.querySelectorAll('.transfer-code')];
      const texts = blocks.map(api.getMessageCode);
      api.renderMessageMarkdown(root, '# replaced');
      const fallback = document.createElement('div');
      brokenApi.renderMessageMarkdown(fallback, '```js\nfailed parser\n```');
      return { texts, detached: blocks.every(block => !block.isConnected), removed: root.querySelectorAll('button').length,
        fallbackControls: fallback.querySelectorAll('button').length, unknown: api.getMessageCode(document.createElement('div')) };
    });
    assert.deepEqual(result, { texts: ['first\n', 'second'], detached: true, removed: 0, fallbackControls: 0, unknown: undefined });
  });
  await check('whole-message clipboard material shares safe semantics, neutral styles and exact source fallback with stable caches', async () => {
    const source = '# 标题🌏\n\n  **重点** 和 *强调*、`inline`。\n第二行\n\n3. 第三项\n4. 第四项\n\n> 引用\n\n[web](https://example.test/a?q=1&b=2) ![远程图](https://remote.example.test/img) [bad](javascript:alert%281%29)\n\n'
      + ['js', 'ts', 'json', 'sh', 'py'].map(lang => '```' + lang + '\nconst 名 = "<&>🌏";\n```').join('\n\n');
    const result = await page.evaluate(source => {
      const root = render(source), before = root.firstChild, payload = api.getMessageClipboardContent(root);
      const html = document.createElement('div'); html.innerHTML = payload.html;
      api.renderMessageMarkdown(root, source);
      return { text: payload.text, html: payload.html, stable: before === root.firstChild && payload === api.getMessageClipboardContent(root),
        frozen: Object.isFrozen(payload), code: [...html.querySelectorAll('pre code')].map(node => node.textContent),
        pre: [...html.querySelectorAll('pre')].map(node => ({ background: node.style.backgroundColor, color: node.style.color, font: node.style.fontFamily })),
        headings: html.querySelectorAll('h1').length, strong: html.querySelector('strong').textContent, em: html.querySelector('em').textContent,
        list: html.querySelector('ol').start, quote: html.querySelector('blockquote').textContent, links: [...html.querySelectorAll('a')].map(a => a.href),
        active: html.querySelectorAll('button,img,script,svg,iframe,style,span,[class],[data-action],[tabindex]').length,
        whitespace: [...html.querySelectorAll('p,li')].every(node => node.style.whiteSpace === 'pre-wrap') };
    }, source);
    assert.equal(result.text, source); assert.ok(result.stable && result.frozen && result.whitespace);
    assert.equal(result.headings, 1); assert.equal(result.strong, '重点'); assert.equal(result.em, '强调'); assert.equal(result.list, 3);
    assert.ok(result.quote.includes('引用')); assert.deepEqual(result.links, ['https://example.test/a?q=1&b=2']); assert.equal(result.active, 0);
    assert.deepEqual(result.code, Array(5).fill('const 名 = "<&>🌏";\n'));
    assert.ok(result.pre.every(pre => pre.background === 'rgb(246, 248, 250)' && pre.color === 'rgb(31, 35, 40)' && pre.font.includes('monospace')));
    assert.ok(!/transfer-|var\(|#F0F2EE|复制代码/.test(result.html));
    const fallbacks = ['# 超预算\n' + '界'.repeat(12000), '> '.repeat(30) + '嵌套', '*a* '.repeat(8000), '<script>x</script>'];
    for (const text of fallbacks) {
      const result = await page.evaluate(text => { const root = render(text), payload = api.getMessageClipboardContent(root), html = document.createElement('div');
        html.innerHTML = payload.html; return { text: payload.text, displayed: root.textContent, exported: html.textContent, active: html.querySelectorAll('script,img').length }; }, text);
      assert.equal(result.text, text); assert.equal(result.displayed, text); assert.equal(result.exported, text); assert.equal(result.active, 0);
    }
    const whitespace = await page.evaluate(() => { const text = '  普通🌏\n  尾部  ', root = render(text), payload = api.getMessageClipboardContent(root), html = document.createElement('div');
      html.innerHTML = payload.html; return { text: payload.text, displayed: root.textContent, exported: html.textContent }; });
    assert.equal(whitespace.text, '  普通🌏\n  尾部  '); assert.equal(whitespace.exported, whitespace.displayed);
    for (const text of ['# controlled failure\n<script>x</script>', 'controlled-unknown']) {
      const result = await page.evaluate(text => { const root = document.createElement('div'); brokenApi.renderMessageMarkdown(root, text);
        const payload = brokenApi.getMessageClipboardContent(root), html = document.createElement('div'); html.innerHTML = payload.html;
        return { text: payload.text, exported: html.textContent, active: html.querySelectorAll('script,h1').length }; }, text);
      assert.deepEqual(result, { text, exported: text, active: 0 });
    }
    report.clipboardMaterial = result;
  });
  await check('grouping uses stable IDs, adjacent local times and visible rows across deletion and updates', async () => {
    const result = await page.evaluate(() => {
      const root = document.getElementById('root'), base = 1700000000000;
      const message = (id, senderId, offset, text = id) => ({ id, senderId, senderName: '同名', displayedAtMs: base + offset, text });
      const chat = { screen: 'chat', roomCode: '001234', selfId: 'self', connection: 'connected',
        members: ['self', 'one', 'two'].map(id => ({ id, name: '同名', connection: 'connected' })), messages: [
          message('a', 'one', 0), message('empty', 'one', 1, '```js\n\n```'), message('b', 'one', 299999), message('c', 'one', 599998),
          message('boundary', 'one', 899998), message('over', 'one', 1199999), message('same-name', 'two', 1200000),
          { ...message('system', 'two', 1200001), text: undefined, system: 'joined' }, message('after-system', 'two', 1200002),
          message('own', 'self', 1200003), message('own-again', 'self', 1200004), message('backward', 'self', 1200000),
          { id: 'legacy', senderId: 'one', senderName: '同名', text: 'legacy' },
          { ...message('file', 'one', 1200005, '```js\n```'), file: { name: 'only.txt', size: 10, phase: 'transferring', progress: 1 } },
          { ...message('status', 'one', 1200006, ''), delivery: '等待确认' },
        ] };
      api.renderTransferView(root, chat);
      const rows = [...root.querySelectorAll('[data-message-id]')];
      const groups = Object.fromEntries(rows.filter(row => !row.classList.contains('transfer-system-message')).map(row => [row.dataset.messageId, row.dataset.groupStart]));
      const legacyAt = chat.messages.find(message => message.id === 'legacy').displayedAtMs;
      const own = root.querySelector('[data-message-id="own"]');
      const ownHidden = own.querySelector('.transfer-sender').hidden && own.querySelector('.transfer-message-avatar').hidden;
      const text = root.querySelector('[data-message-id="b"] .transfer-message-text').firstChild;
      const range = document.createRange(); range.selectNodeContents(text); getSelection().removeAllRanges(); getSelection().addRange(range);
      chat.members[1].name = '改名';
      for (let i = 0; i < 100; i++) {
        chat.messages.find(message => message.id === 'file').file.progress = i;
        api.updateFileMessage(root, chat.messages.find(message => message.id === 'file'));
        api.updateRoomMembers(root, chat); api.renderMessages(root, chat);
      }
      const stable = root.querySelector('[data-message-id="b"] .transfer-message-text').firstChild === text && getSelection().toString() === 'b'
        && chat.messages.find(message => message.id === 'legacy').displayedAtMs === legacyAt;
      chat.messages = chat.messages.filter(message => !['a', 'empty'].includes(message.id)); api.renderMessages(root, chat);
      return { groups, ownHidden, stable, afterDelete: root.querySelector('[data-message-id="b"]').dataset.groupStart,
        sameBody: root.querySelector('[data-message-id="b"] .transfer-message-text').firstChild === text,
        fileBody: root.querySelector('[data-message-id="file"] > .transfer-message-text') === null,
        status: root.querySelector('[data-message-id="status"] [data-message-delivery]').textContent,
        time: root.querySelector('time').textContent, system: root.querySelector('[data-system-id="system"]').textContent };
    });
    assert.deepEqual(result.groups, { a: 'true', b: 'false', c: 'false', boundary: 'true', over: 'true', 'same-name': 'true',
      'after-system': 'true', own: 'true', 'own-again': 'false', backward: 'true', legacy: 'true', file: 'true', status: 'false' });
    assert.equal(result.ownHidden, true); assert.equal(result.stable, true); assert.equal(result.afterDelete, 'true'); assert.equal(result.sameBody, true);
    assert.equal(result.fileBody, true); assert.equal(result.status, '等待确认'); assert.match(result.time, /^\d{2}:\d{2}$/);
    assert.equal(result.system, '同名 加入了房间'); report.grouping = result;
  });
  assert.deepEqual(pageErrors, []); report.pageErrors = pageErrors; report.remoteRequests = requests;
} catch (error) { report.failure = { name: error.name, message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error); }
finally {
  await context.close(); await browser.close(); report.completedAt = new Date().toISOString();
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2) + '\n'); console.log(out);
}
