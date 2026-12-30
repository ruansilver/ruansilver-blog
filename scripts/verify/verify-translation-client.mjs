import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { needsTranslation, protectTranslationText, restoreTranslationText } from '../../src/lib/transfer/translation-text.mjs';
import { parseMessageMarkdown } from '../../src/lib/transfer/message-markdown-parser.mjs';

const bundle = await build({ entryPoints: ['src/lib/transfer/translation-client.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { createTranslationClient } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const out = `output/translation-client/run-${process.pid}`;
await mkdir(out, { recursive: true });
const results = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) { assert.ok(Date.now() < deadline, 'fixture condition timed out'); await tick(); }
}
async function check(name, work) {
  try { await work(); results.push({ name, passed: true }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, passed: false, failure: { name: error.name, message: error.message } }); process.exitCode = 1; console.error(`FAIL ${name} ${error.name}`); }
}
function fixture(fetcher, options = {}) {
  const events = [];
  const calls = [];
  const updates = [];
  const { onUpdate, ...clientOptions } = options;
  const client = createTranslationClient({ ...clientOptions, update: (id, display, task) => {
    events.push({ id, ...display });
    updates.push({ id, display, task });
    onUpdate?.(id, display, task);
  },
    fetcher: async (url, options) => { calls.push({ url, options }); return await fetcher(url, options); } });
  return { client, events, calls, updates };
}

// These requests deliberately ignore AbortSignal. Count their physical lifetime
// separately from client task admission, and settle every held promise in cleanup.
function controlledFetch() {
  const requests = [];
  let unsettled = 0, peakUnsettled = 0;
  const fetcher = (url, options) => new Promise((resolve, reject) => {
    unsettled++;
    peakUnsettled = Math.max(peakUnsettled, unsettled);
    const request = { url, options, body: options.body && JSON.parse(options.body), settled: false,
      resolve(response = standardResponse(url, options)) {
        assert.equal(request.settled, false);
        request.settled = true;
        unsettled--;
        resolve(response);
      },
      reject() {
        assert.equal(request.settled, false);
        request.settled = true;
        unsettled--;
        reject(new Error('Held fetch rejected'));
      },
    };
    requests.push(request);
  });
  return { fetcher, requests, get unsettled() { return unsettled; }, get peakUnsettled() { return peakUnsettled; },
    settle() { for (const request of requests) if (!request.settled) request.resolve(); } };
}
const observations = [];
const terminal = (events) => events.filter((event) => event.state !== 'pending');
const message = (id) => ({ id: String(id), text: '你好，hello world' });
const standardResponse = (url, options, revision = 1) => url.endsWith('/translation')
  ? Response.json({ revision, available: true })
  : Response.json({ revision, text: JSON.parse(options.body).targetLanguage === 'en' ? 'Hello, world' : '你好，世界' });

await check('same-language and protected-only content short-circuit while uppercase prose translates', () => {
  assert.equal(needsTranslation('HELLO WORLD', 'zh'), true);
  assert.equal(needsTranslation('NASA has a launch', 'zh'), true);
  assert.equal(needsTranslation('你好，世界！', 'zh'), false);
  assert.equal(needsTranslation('Hello, world!', 'en'), false);
  for (const text of ['HTTP API JWT WebRTC JavaScript TypeScript iOS', 'fooBar user_id RTX4090 package.json',
    'https://example.com/path?q=1', '```js\nconst value = "$&";\n```', 'npm run build', '💚 12345!?…']) {
    assert.equal(needsTranslation(text, 'zh'), false, text);
  }
});
await check('Chinese prose adapts exposed ASCII punctuation but ignores protected punctuation', () => {
  for (const punctuation of [',', '!', '?', ';', ':']) assert.equal(needsTranslation(`你好${punctuation}世界`, 'zh'), true);
  assert.equal(needsTranslation('你好，世界！', 'zh'), false);
  assert.equal(needsTranslation('你好，`value!?;:,`。', 'zh'), false);
  assert.equal(needsTranslation('你好，https://example.com/path?a=1,b=2!;:。', 'zh'), false);
  assert.equal(needsTranslation('你好，世界。\n```js\nconst value = "!,?:;";\n```', 'zh'), false);
});
await check('protected spans restore literally and reject missing, duplicate or foreign markers', () => {
  const originalMarker = '[RS_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_8]';
  const input = `保留 WebRTC 和 \`$&\`，${originalMarker}，https://example.com。\n\`\`\`js\nconst x = "中文";\n\`\`\``;
  const protectedText = protectTranslationText(input);
  assert.equal(restoreTranslationText(protectedText.text, protectedText), input);
  assert.ok(protectedText.values.some(({ value }) => value === 'WebRTC'));
  assert.ok(protectedText.values.some(({ value }) => value === 'https://example.com'));
  const marker = protectedText.values[0].marker;
  assert.equal(restoreTranslationText(protectedText.text.replace(marker, ''), protectedText), null);
  assert.equal(restoreTranslationText(`${protectedText.text}${marker}`, protectedText), null);
  assert.equal(restoreTranslationText(`${protectedText.text}[RS_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb_9]`, protectedText), null);
});
await check('CommonMark tilde, longer and nested code fences plus variable inline delimiters remain exact', () => {
  for (const code of ['~~~js\nconst text = "中文";\n~~~', '````md\n```\n中文\n```\n````',
    '> ~~~js\n> const text = "中文";\n> ~~~', '- ```js\n  const text = "中文";\n  ```',
    '```js\nconst text = "中文";', '``使用 `中文` 和 $&``',
    ['~~~js', 'const text = "中文";', '~~~'].map((line) => '> '.repeat(20) + line).join('\n')]) {
    const protectedText = protectTranslationText(code);
    assert.equal(restoreTranslationText(protectedText.text, protectedText), code);
    assert.ok(protectedText.values.some(({ value }) => value.includes('中文')), code);
    assert.doesNotMatch(protectedText.text, /中文/);
    assert.equal(needsTranslation(code, 'zh'), false, code);
  }
});
await check('whole inline delimiters protect exact source without absorbing adjacent prose', () => {
  for (const code of ['`a``中文`', '``a`中文``', '`  a``中文  `', '`` a`中文 ``', '`a```中文\r\n下一行`']) {
    const inline = parseMessageMarkdown(code).find(token => token.type === 'inline');
    assert.deepEqual(inline.children.map(token => token.type), ['code_inline']);
    assert.equal(needsTranslation(code, 'en'), false, code);
    const input = '前文 ' + code + ' 后文';
    const protectedText = protectTranslationText(input);
    assert.deepEqual(protectedText.values.map(entry => entry.value), [code]);
    assert.equal(protectedText.text, '前文 ' + protectedText.values[0].marker + ' 后文');
    assert.equal(restoreTranslationText(protectedText.text, protectedText), input);
  }
  for (const input of ['``中文`', '`中文``', '`中文\n\n正文`']) {
    assert.equal(needsTranslation(input, 'en'), true, input);
  }
});
await check('inline code uses parser offsets even after identical titles, escapes and nested line prefixes', () => {
  const code = '`a``中文`';
  const link = '[文](https://example.test "' + code + '")';
  const mixed = link + ' 前文 ' + code + ' 后文';
  const protectedText = protectTranslationText(mixed);
  assert.ok(protectedText.text.endsWith(' 前文 ' + protectedText.values.at(-1).marker + ' 后文'));
  for (const [input, expected] of [
    ['\\`' + code + ' **' + code + '**', [code, code]],
    ['> 前文 `a``中文\r\n> 下一行` 后文', ['`a``中文\r\n> 下一行`']],
    ['前文 `a``中文\nnpm 代码` 后文 https://example.test', ['`a``中文\nnpm 代码`', 'https://example.test']],
    ['![' + code + '](image) 前文 [' + code + '](doc)', [code, code]],
  ]) {
    const result = protectTranslationText(input);
    assert.deepEqual(result.values.map(({ value }) => value), expected);
    assert.equal(restoreTranslationText(result.text, result), input);
  }
});
await check('ordinary and balanced-parenthesis Markdown links keep their closing syntax outside URL placeholders', () => {
  for (const url of ['https://example.test/path', 'https://example.test/path_(value)']) {
    const text = `# 中文标题\n\n- **条目** 和 [普通链接](${url})、\`value\`。`;
    const protectedText = protectTranslationText(text);
    assert.ok(protectedText.values.some(({ value }) => value === url));
    const inline = parseMessageMarkdown(protectedText.text).filter(({ type }) => type === 'inline').flatMap(({ children }) => children);
    assert.ok(inline.some(({ type }) => type === 'link_open'));
    assert.ok(inline.some(({ type }) => type === 'strong_open'));
    const translated = protectedText.text.replace('中文标题', 'Translated heading').replace('条目', 'item').replace('普通链接', 'link');
    const restored = restoreTranslationText(translated, protectedText);
    const tokens = parseMessageMarkdown(restored);
    assert.equal(tokens[0].type, 'heading_open');
    assert.ok(tokens.some(({ type }) => type === 'bullet_list_open'));
    assert.ok(restored.includes(`[link](${url})`));
    assert.equal(text, `# 中文标题\n\n- **条目** 和 [普通链接](${url})、\`value\`。`);
  }
});
await check('an unmatched inline backtick before a fenced block cannot expose its code through overlapping protection ranges', () => {
  const text = '前文 `unclosed\n\n```js\nconst msg = "中文";\n```';
  const protectedText = protectTranslationText(text);
  assert.doesNotMatch(protectedText.text, /中文/);
  assert.ok(protectedText.values.some(({ value }) => value.includes('const msg = "中文";')));
  assert.equal(restoreTranslationText(protectedText.text, protectedText), text);
});
await check('CRLF and CR-only source lines protect code without swallowing the following prose', () => {
  for (const newline of ['\r\n', '\r']) {
    const code = ['~~~js', 'const msg = "中文不能改";', '~~~'].join(newline);
    const text = code + newline + newline + '待翻译正文';
    const protectedText = protectTranslationText(text);
    assert.doesNotMatch(protectedText.text, /中文不能改/);
    assert.match(protectedText.text, /待翻译正文/);
    assert.equal(needsTranslation(text, 'en'), true);
    assert.equal(restoreTranslationText(protectedText.text, protectedText), text);
  }
});
await check('translation sends metadata first, preserves original and uses protected request options', async () => {
  const original = message('one');
  const f = fixture(standardResponse);
  try {
    f.client.setLanguage('zh', [original]);
    await until(() => terminal(f.events).length === 1);
    assert.deepEqual(original, message('one'));
    assert.deepEqual(f.calls.map(({ url }) => url), ['/api/transfer/translation', '/api/transfer/translate']);
    assert.deepEqual(JSON.parse(f.calls[1].options.body), { revision: 1, targetLanguage: 'zh', text: original.text });
    for (const { options } of f.calls) {
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.redirect, 'error');
    }
    assert.deepEqual(terminal(f.events), [{ id: 'one', state: 'translated', text: '你好，世界' }]);
  } finally { f.client.dispose(); }
});
await check('every cache candidate checks metadata and language plus revision separate entries', async () => {
  let revision = 1;
  const f = fixture((url, options) => standardResponse(url, options, revision));
  try {
    f.client.setLanguage('zh', [message('cache')]);
    await until(() => terminal(f.events).length === 1);
    f.client.setLanguage('original');
    f.client.setLanguage('zh', [message('cache')]);
    await until(() => terminal(f.events).length === 2);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translation')).length, 2);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translate')).length, 1);
    f.client.setLanguage('en', [message('cache')]);
    await until(() => terminal(f.events).length === 3);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translate')).length, 2);
    revision = 2;
    f.client.setLanguage('zh', [message('cache')]);
    await until(() => terminal(f.events).length === 4);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translate')).length, 3);
    assert.equal(JSON.parse(f.calls.at(-1).options.body).revision, 2);
  } finally { f.client.dispose(); }
});
await check('two active tasks, one hundred queued and one hundred cached stay bounded', async () => {
  const releases = [];
  let active = 0;
  let peak = 0;
  const f = fixture(async (url, options) => {
    if (url.endsWith('/translation')) {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => releases.push(resolve));
      active--;
    }
    return standardResponse(url, options);
  });
  try {
    f.client.setLanguage('zh', Array.from({ length: 105 }, (_, index) => message(index)));
    assert.equal(f.calls.length, 2);
    assert.equal(terminal(f.events).filter(({ state }) => state === 'failed').length, 3);
    while (terminal(f.events).length < 105) { releases.splice(0).forEach((release) => release()); await tick(); }
    assert.equal(peak, 2);
    assert.equal(terminal(f.events).filter(({ state }) => state === 'translated').length, 102);
    let posts = f.calls.filter(({ url }) => url.endsWith('/translate')).length;
    f.client.enqueue(message(0));
    releases.splice(0).forEach((release) => release());
    await until(() => terminal(f.events).length === 106);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translate')).length, posts + 1);
    posts++;
    f.client.enqueue(message(101));
    releases.splice(0).forEach((release) => release());
    await until(() => terminal(f.events).length === 107);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translate')).length, posts);
  } finally { f.client.dispose(); releases.splice(0).forEach((release) => release()); }
});
await check('duplicate queued messages create one operation', async () => {
  let release;
  const f = fixture(async (url, options) => {
    if (url.endsWith('/translation')) await new Promise((resolve) => { release = resolve; });
    return standardResponse(url, options);
  });
  try {
    f.client.setLanguage('zh');
    f.client.enqueue(message('same'));
    f.client.enqueue(message('same'));
    assert.equal(f.calls.length, 1);
    release();
    await until(() => terminal(f.events).length === 1);
    assert.equal(f.calls.length, 2);
  } finally { f.client.dispose(); release?.(); }
});
await check('original selection aborts outstanding metadata and rejects its late response', async () => {
  let release;
  let cancelled = false;
  const f = fixture(() => new Promise((resolve) => { release = resolve; }));
  try {
    f.client.setLanguage('zh', [message('old')]);
    f.client.setLanguage('original');
    assert.equal(f.calls[0].options.signal.aborted, true);
    release(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
    await tick();
    assert.equal(cancelled, true);
    assert.equal(f.calls.length, 1);
    assert.equal(terminal(f.events).length, 0);
  } finally { f.client.dispose(); }
});
await check('language switch blocks late translated response without resending original', async () => {
  let release;
  const f = fixture(async (url, options) => {
    if (url.endsWith('/translate') && JSON.parse(options.body).targetLanguage === 'zh') {
      return await new Promise((resolve) => { release = resolve; });
    }
    return standardResponse(url, options);
  });
  try {
    f.client.setLanguage('zh', [message('switch')]);
    await until(() => Boolean(release));
    f.client.setLanguage('en', [message('switch')]);
    await until(() => terminal(f.events).length === 1);
    release(Response.json({ revision: 1, text: 'stale fixture output' }));
    await tick();
    assert.deepEqual(terminal(f.events), [{ id: 'switch', state: 'translated', text: 'Hello, world' }]);
    assert.equal(f.calls.length, 4);
  } finally { f.client.dispose(); }
});
await check('room reset clears cache and disposal blocks all new work', async () => {
  const f = fixture(standardResponse);
  f.client.setLanguage('zh', [message('room')]);
  await until(() => terminal(f.events).length === 1);
  f.client.reset();
  f.client.enqueue(message('room'));
  await tick();
  assert.equal(f.calls.length, 2);
  f.client.setLanguage('zh', [message('room')]);
  await until(() => terminal(f.events).length === 2);
  assert.equal(f.calls.length, 4);
  f.client.dispose();
  f.client.setLanguage('zh', [message('room')]);
  f.client.enqueue(message('later'));
  await tick();
  assert.equal(f.calls.length, 4);
});
await check('HTTP failures and 409 fallback once and invalidate prior cache', async () => {
  let deny = false;
  const f = fixture((url, options) => deny && url.endsWith('/translate') ? Response.json({ error: 'fixture' }, { status: 409 }) : standardResponse(url, options));
  try {
    f.client.setLanguage('zh', [message('cached')]);
    await until(() => terminal(f.events).length === 1);
    deny = true;
    f.client.enqueue(message('conflict'));
    await until(() => terminal(f.events).length === 2);
    assert.equal(terminal(f.events)[1].state, 'failed');
    assert.equal(f.calls.length, 4);
    deny = false;
    f.client.enqueue(message('cached'));
    await until(() => terminal(f.events).length === 3);
    assert.equal(f.calls.length, 6);
  } finally { f.client.dispose(); }
  for (const response of [Response.json({ revision: 1, available: false }), Response.json({ error: 'fixture' }, { status: 503 })]) {
    const failed = fixture(() => response);
    try {
      failed.client.setLanguage('zh', [message('unavailable')]);
      await until(() => terminal(failed.events).length === 1);
      assert.equal(terminal(failed.events)[0].state, 'failed');
      assert.equal(failed.calls.length, 1);
    } finally { failed.client.dispose(); }
  }
});
await check('invalid output and mismatched revision use original fallback', async () => {
  for (const value of [null, {}, { revision: 2, text: 'wrong generation' }, { revision: 1, text: '' }, { revision: 1, text: 'x'.repeat(32769) }]) {
    const f = fixture((url) => Response.json(url.endsWith('/translation') ? { revision: 1, available: true } : value));
    try {
      f.client.setLanguage('zh', [message('invalid')]);
      await until(() => terminal(f.events).length === 1);
      assert.equal(terminal(f.events)[0].state, 'failed');
      assert.equal(f.calls.length, 2);
    } finally { f.client.dispose(); }
  }
});
for (const available of [true, false]) {
  for (const oldFirst of [true, false]) {
    await check(`r1 ${available ? 'conflict' : 'success'} ${oldFirst ? 'before' : 'after'} r2 ${available ? 'success' : 'disabled metadata'}`, async () => {
      const held = controlledFetch();
      const f = fixture(held.fetcher);
      const a = { id: 'A', text: '旧消息' }, b = { id: 'B', text: '新消息' };
      const delayed = Promise.withResolvers();
      const requests = held.requests;
      try {
        f.client.setLanguage('en', [a, b]);
        requests[0].resolve();
        await until(() => requests.length === 3);
        assert.equal(requests[2].body.revision, 1);
        // Hold a successful response inside json(), after the server has replied.
        const success = { ok: true, json: () => delayed.promise };
        const completeOld = () => available ? requests[2].resolve(new Response(null, { status: 409 }))
          : delayed.resolve({ revision: 1, text: 'Old' });
        const completeNew = () => available ? delayed.resolve({ revision: 2, text: 'New' })
          : requests[1].resolve(Response.json({ revision: 2, available: false }));
        if (available) {
          requests[1].resolve(Response.json({ revision: 2, available: true }));
          await until(() => requests.length === 4);
          assert.equal(requests[3].body.revision, 2);
          requests[3].resolve(success);
        } else requests[2].resolve(success);
        await tick();
        const [first, second] = oldFirst ? [completeOld, completeNew] : [completeNew, completeOld];
        first();
        await until(() => terminal(f.events).length === 1);
        second();
        await until(() => terminal(f.events).length === 2);
        const old = !available && oldFirst ? { id: 'A', state: 'translated', text: 'Old' } : { id: 'A', state: 'failed' };
        const next = available ? { id: 'B', state: 'translated', text: 'New' } : { id: 'B', state: 'failed' };
        assert.deepEqual(terminal(f.events), oldFirst ? [old, next] : [next, old]);
        assert.equal(requests.length, available ? 4 : 3);

        // Recheck B's cache or challenge the disabled revision with stale metadata.
        f.client.enqueue(available ? b : a);
        requests.at(-1).resolve(Response.json({ revision: available ? 2 : 1, available: true }));
        await tick();
        assert.equal(requests.length, available ? 5 : 4);
        assert.deepEqual(terminal(f.events)[2], available ? next : { id: 'A', state: 'failed' });
        const revision = available ? 2 : 3;
        f.client.enqueue(a, 'en');
        requests.at(-1).resolve(Response.json({ revision, available: true }));
        await until(() => requests.at(-1).body?.revision === revision);
        requests.at(-1).resolve(Response.json({ revision, text: 'Retried' }));
        await until(() => terminal(f.events).length === 4);
        assert.deepEqual(terminal(f.events).at(-1), { id: 'A', state: 'translated', text: 'Retried' });
        observations.push({ name: 'revision-order', available, oldFirst, events: f.events,
          calls: requests.map(({ options, body }) => [options.method, body?.revision]) });
      } finally { f.client.dispose(); delayed.resolve(); held.settle(); await tick(); }
    });
  }
}
await check('a delayed old metadata body cannot roll back revision or start a POST', async () => {
  const body = Promise.withResolvers();
  const f = fixture((url, options) => f.calls.length === 1 ? { ok: true, json: () => body.promise }
    : standardResponse(url, options, 2));
  try {
    f.client.setLanguage('en', [message('old'), message('new')]);
    await until(() => terminal(f.events).length === 1);
    body.resolve({ revision: 1, available: true });
    await until(() => terminal(f.events).length === 2);
    assert.deepEqual(terminal(f.events).map(event => [event.id, event.state]), [['new', 'translated'], ['old', 'failed']]);
    f.client.enqueue(message('new'));
    await until(() => terminal(f.events).length === 3);
    assert.equal(terminal(f.events).at(-1).state, 'translated');
    assert.deepEqual(f.calls.map(call => call.options.method), ['GET', 'GET', 'POST', 'GET']);
  } finally { body.resolve(); f.client.dispose(); }
});
await check('malformed metadata cannot advance revision or displace cached success', async () => {
  let metadata;
  const f = fixture((url, options) => metadata === undefined ? standardResponse(url, options) : Response.json(metadata));
  try {
    for (const invalid of [undefined, null, { revision: 9 }, { revision: 9, available: 'false' },
      { revision: -1, available: true }, { revision: 2.5, available: false }, { revision: 2 ** 53, available: true }]) {
      metadata = invalid;
      f.client.enqueue(message('cached'), 'en');
      await until(() => f.events.at(-1).state !== 'pending');
      assert.equal(f.events.at(-1).state, invalid === undefined ? 'translated' : 'failed');
    }
    metadata = undefined;
    f.client.enqueue(message('cached'), 'en');
    await until(() => f.events.at(-1).state !== 'pending');
    assert.equal(f.events.at(-1).state, 'translated');
    assert.equal(f.calls.filter(({ options }) => options.method === 'POST').length, 1);
  } finally { f.client.dispose(); }
});
await check('newer metadata invalidates an earlier in-flight configuration result', async () => {
  let revision = 1;
  let release;
  const f = fixture(async (url, options) => {
    if (url.endsWith('/translate') && JSON.parse(options.body).text === message('old').text && revision === 1) {
      return await new Promise((resolve) => { release = resolve; });
    }
    return standardResponse(url, options, revision);
  });
  try {
    f.client.setLanguage('zh', [message('old')]);
    await until(() => Boolean(release));
    revision = 2;
    f.client.enqueue({ id: 'new', text: '你好，new generation' });
    await until(() => terminal(f.events).length === 1);
    release(Response.json({ revision: 1, text: 'stale fixture output' }));
    await until(() => terminal(f.events).length === 2);
    assert.deepEqual(terminal(f.events).map(({ id, state }) => ({ id, state })), [{ id: 'new', state: 'translated' }, { id: 'old', state: 'failed' }]);
  } finally { f.client.dispose(); }
});
await check('whole-candidate timeout aborts stuck requests, fails once and releases both task slots', async () => {
  for (const resource of ['/translation', '/translate']) {
    let stalled = 0;
    const signals = [];
    const f = fixture(async (url, options) => {
      if (url.endsWith(resource) && ++stalled <= 2) {
        signals.push(options.signal);
        return await new Promise(() => {});
      }
      return standardResponse(url, options);
    }, { timeoutMs: 20 });
    try {
      f.client.setLanguage('zh', [message('stuck-a'), message('stuck-b'), message('healthy')]);
      await until(() => terminal(f.events).length === 3);
      assert.deepEqual(terminal(f.events).filter(({ state }) => state === 'failed').map(({ id }) => id).sort(), ['stuck-a', 'stuck-b']);
      assert.deepEqual(terminal(f.events).filter(({ state }) => state === 'translated').map(({ id }) => id), ['healthy']);
      assert.equal(signals.length, 2);
      assert.equal(signals.every((signal) => signal.aborted), true);
      assert.equal(f.calls.length, resource === '/translation' ? 4 : 6);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(terminal(f.events).length, 3);
      assert.equal(f.calls.at(-1).options.signal.aborted, false);
    } finally { f.client.dispose(); }
  }
  const cancelled = fixture(async () => await new Promise(() => {}), { timeoutMs: 20 });
  try {
    cancelled.client.setLanguage('zh', [message('old-generation')]);
    cancelled.client.setLanguage('original');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(terminal(cancelled.events).length, 0);
  } finally { cancelled.client.dispose(); }
});

for (const failure of [429, 502, 409, 'unavailable', 'timeout']) {
  await check(`failed ${failure} message re-enters with the exact original and succeeds`, async () => {
    let failing = true;
    const f = fixture(async (url, options) => {
      if (failing && failure === 'unavailable' && url.endsWith('/translation')) return Response.json({ revision: 1, available: false });
      if (failing && url.endsWith('/translate')) {
        if (failure === 'timeout') return await new Promise(() => {});
        return Response.json({ error: 'fixture' }, { status: failure });
      }
      return standardResponse(url, options);
    }, { timeoutMs: failure === 'timeout' ? 20 : 30000 });
    try {
      const original = message('retry');
      f.client.setLanguage('zh', [original]);
      await until(() => terminal(f.events).length === 1);
      assert.equal(terminal(f.events)[0].state, 'failed');
      const before = f.calls.length;
      failing = false;
      f.client.enqueue(original);
      await until(() => terminal(f.events).length === 2);
      assert.equal(f.calls.length, before + 2);
      assert.deepEqual(f.events.map(({ state }) => state), ['pending', 'failed', 'pending', 'translated']);
      assert.deepEqual(JSON.parse(f.calls.at(-1).options.body), { revision: 1, targetLanguage: 'zh', text: original.text });
      assert.deepEqual(original, message('retry'));
    } finally { f.client.dispose(); }
  });
}
await check('repeated failures stay retryable and repeated admission creates one in-flight retry', async () => {
  let posts = 0;
  let release;
  const f = fixture(async (url, options) => {
    if (url.endsWith('/translation')) return standardResponse(url, options);
    posts++;
    if (posts > 1) await new Promise((resolve) => { release = resolve; });
    return posts < 3 ? Response.json({}, { status: 502 }) : standardResponse(url, options);
  });
  try {
    f.client.setLanguage('zh', [message('repeat')]);
    await until(() => terminal(f.events).length === 1);
    for (let attempt = 2; attempt <= 3; attempt++) {
      f.client.enqueue(message('repeat'));
      await until(() => posts === attempt);
      for (let click = 0; click < 3; click++) f.client.enqueue(message('repeat'));
      await tick();
      assert.equal(posts, attempt);
      assert.equal(f.calls.length, attempt * 2);
      assert.equal(f.events.filter(({ state }) => state === 'pending').length, attempt);
      release();
      await until(() => terminal(f.events).length === attempt);
    }
    assert.deepEqual(terminal(f.events).map(({ state }) => state), ['failed', 'failed', 'translated']);
  } finally { f.client.dispose(); release?.(); }
});
await check('a queue-full failure can re-enter when capacity returns without exceeding two active tasks', async () => {
  const releases = [];
  let active = 0, peak = 0;
  const f = fixture(async (url, options) => {
    if (url.endsWith('/translation')) {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => releases.push(resolve));
      active--;
    }
    return standardResponse(url, options);
  });
  try {
    f.client.setLanguage('zh', Array.from({ length: 102 }, (_, index) => message(index)));
    f.client.enqueue(message('overflow'));
    assert.deepEqual(terminal(f.events), [{ id: 'overflow', state: 'failed' }]);
    releases.shift()();
    await until(() => terminal(f.events).length === 2);
    f.client.enqueue(message('overflow'));
    f.client.enqueue(message('overflow'));
    while (terminal(f.events).length < 104) { releases.splice(0).forEach((release) => release()); await tick(); }
    assert.equal(peak, 2);
    assert.deepEqual(f.events.filter(({ id }) => id === 'overflow').map(({ state }) => state), ['failed', 'pending', 'translated']);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translate')).length, 103);
  } finally { f.client.dispose(); releases.splice(0).forEach((release) => release()); }
});
for (const lifecycle of ['language', 'reset', 'dispose']) {
  await check(`a held manual retry cannot fill a stale ${lifecycle} lifecycle`, async () => {
    let posts = 0, release;
    const f = fixture(async (url, options) => {
      if (url.endsWith('/translate')) {
        posts++;
        if (posts === 1) return Response.json({}, { status: 502 });
        if (posts === 2) return await new Promise((resolve) => { release = resolve; });
      }
      return standardResponse(url, options);
    });
    try {
      f.client.setLanguage('zh', [message('lifecycle')]);
      await until(() => terminal(f.events).length === 1);
      f.client.enqueue(message('lifecycle'));
      await until(() => Boolean(release));
      const heldSignal = f.calls.at(-1).options.signal;
      const next = { id: 'lifecycle', text: '新的原文，new original' };
      if (lifecycle === 'language') f.client.setLanguage('en', [next]);
      else if (lifecycle === 'reset') { f.client.reset(); f.client.setLanguage('zh', [next]); }
      else { f.client.dispose(); f.client.setLanguage('en', [next]); f.client.enqueue(next); }
      assert.equal(heldSignal.aborted, true);
      if (lifecycle !== 'dispose') {
        await until(() => terminal(f.events).length === 2);
        assert.deepEqual(JSON.parse(f.calls.at(-1).options.body), { revision: 1, targetLanguage: lifecycle === 'language' ? 'en' : 'zh', text: next.text });
      }
      const snapshot = structuredClone(f.events);
      const calls = f.calls.length;
      release(Response.json({ revision: 1, text: 'stale manual retry' }));
      await tick(); await tick();
      assert.deepEqual(f.events, snapshot);
      assert.equal(f.calls.length, calls);
      assert.equal(posts, lifecycle === 'dispose' ? 2 : 3);
    } finally { f.client.dispose(); release?.(Response.json({ revision: 1, text: 'cleanup' })); }
  });
}

await check('cancelled error-body callbacks cannot invalidate a current cached configuration', async () => {
  let f, denied = false;
  f = fixture((url, options) => {
    if (denied && url.endsWith('/translate')) {
      return new Response(new ReadableStream({ cancel() { f.client.cancelMessage('denied'); } }), { status: 409 });
    }
    return standardResponse(url, options);
  });
  try {
    f.client.enqueue(message('cached-body'), 'en');
    await until(() => terminal(f.events).length === 1);
    denied = true;
    f.client.enqueue(message('denied'), 'zh');
    await until(() => f.calls.length === 4);
    await tick(); await tick();
    denied = false;
    f.client.enqueue(message('cached-body'), 'en');
    await until(() => terminal(f.events).length === 2);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translate')).length, 2, 'cancelled 409 must retain prior cache');
  } finally { f.client.dispose(); }
});
await check('replacement snapshots caller text before synchronous abort callbacks mutate it', async () => {
  const held = controlledFetch();
  const replacement = message('mutable');
  const expectedText = replacement.text;
  const f = fixture((url, options) => {
    if (!held.requests.length) options.signal.addEventListener('abort', () => { replacement.text = '同步回调篡改了原文'; }, { once: true });
    return held.fetcher(url, options);
  });
  try {
    f.client.enqueue(message('mutable'), 'zh');
    f.client.enqueue(replacement, 'en');
    assert.equal(held.requests.length, 2);
    held.requests[1].resolve();
    await until(() => held.requests.length === 3);
    assert.equal(held.requests[2].body.text, expectedText);
    held.requests[2].resolve();
    await until(() => terminal(f.events).length === 1);
  } finally { f.client.dispose(); held.settle(); await tick(); }
});

await check('original mode supports independent self EN and peer Chinese task snapshots', async () => {
  const held = controlledFetch();
  const f = fixture(held.fetcher);
  try {
    const self = { id: 'self', text: '这是本人原文' };
    const peer = { id: 'peer', text: 'This is peer prose' };
    const selfTask = f.client.enqueue(self, 'en');
    const peerTask = f.client.enqueue(peer, 'zh');
    assert.equal(held.requests.length, 2);
    assert.equal(Object.isFrozen(selfTask), true);
    assert.equal(Object.isFrozen(peerTask), true);
    assert.equal(f.client.enqueue(message('global-original')), undefined);
    held.settle();
    await until(() => held.requests.length === 4);
    assert.deepEqual(held.requests.slice(2).map(({ body }) => body), [
      { revision: 1, targetLanguage: 'en', text: self.text },
      { revision: 1, targetLanguage: 'zh', text: peer.text },
    ]);
    held.settle();
    await until(() => terminal(f.events).length === 2);
    assert.deepEqual(f.updates.map(({ task }) => task), [selfTask, peerTask, selfTask, peerTask]);
    assert.equal(f.client.enqueue(message('still-original')), undefined);
    assert.equal(held.requests.length, 4);
  } finally { f.client.dispose(); held.settle(); await tick(); }
});
for (const stage of ['metadata', 'post']) {
  for (const late of ['success', 'failure', '409', 'rejection']) {
    await check(`replacing active ${stage} isolates late ${late}, finally and same-target deduplication`, async () => {
      const held = controlledFetch();
      const f = fixture(held.fetcher);
      try {
        f.client.enqueue(message('changed'), 'zh');
        f.client.enqueue(message('untouched'), 'zh');
        let old = held.requests[0];
        if (stage === 'post') {
          old.resolve();
          await until(() => held.requests.length === 3);
          old = held.requests[2];
        }
        const replacement = f.client.enqueue(message('changed'), 'en');
        const newMetadata = held.requests.at(-1);
        assert.notEqual(newMetadata, old);
        assert.equal(old.options.signal.aborted, true);
        assert.equal(held.requests[1].options.signal.aborted, false);
        let bodyCancelled = false;
        if (late === 'rejection') old.reject();
        else old.resolve(new Response(new ReadableStream({ cancel() { bodyCancelled = true; } }), {
          status: late === 'failure' ? 502 : late === '409' ? 409 : 200,
        }));
        await tick(); await tick();
        if (late !== 'rejection') assert.equal(bodyCancelled, true);
        const callCount = held.requests.length;
        assert.equal(f.client.enqueue(message('changed'), 'en'), replacement);
        assert.equal(held.requests.length, callCount, 'old finally must retain new pending identity');
        held.requests[1].resolve();
        newMetadata.resolve();
        await until(() => held.requests.length === callCount + 2);
        assert.deepEqual(held.requests.slice(-2).map(({ body }) => [body.text, body.targetLanguage]), [
          [message('untouched').text, 'zh'], [message('changed').text, 'en'],
        ]);
        held.settle();
        await until(() => terminal(f.events).length === 2);
        assert.deepEqual(terminal(f.events), [
          { id: 'untouched', state: 'translated', text: '你好，世界' },
          { id: 'changed', state: 'translated', text: 'Hello, world' },
        ]);
      } finally { f.client.dispose(); held.settle(); await tick(); }
    });
  }
}
await check('queued replacement, queued cancellation and immutable source snapshots preserve other tasks', async () => {
  const held = controlledFetch();
  const f = fixture(held.fetcher);
  try {
    f.client.enqueue(message('active-a'), 'zh');
    f.client.enqueue(message('active-b'), 'zh');
    const source = { id: 'queued', text: '排队时的准确原文' };
    f.client.enqueue(source, 'zh');
    const task = f.client.enqueue(source, 'en');
    source.text = '入队后调用者修改';
    f.client.enqueue(message('cancelled-queue'), 'en');
    f.client.cancelMessage('cancelled-queue');
    assert.equal(held.requests.length, 2);
    await until(() => { held.settle(); return terminal(f.events).length === 3; });
    assert.equal(held.requests.length, 6);
    assert.deepEqual(held.requests.filter(({ body }) => body).at(-1).body,
      { revision: 1, targetLanguage: 'en', text: task.text });
    assert.equal(task.text, '排队时的准确原文');
    assert.equal(f.events.some(({ id, state }) => id === 'cancelled-queue' && state !== 'pending'), false);
    assert.equal(held.requests.every(({ options }) => !options.signal.aborted), true);
  } finally { f.client.dispose(); held.settle(); await tick(); }
});
for (const stage of ['active', 'queued']) {
  for (const next of ['original', 'same-language', 'protected-only']) {
    await check(`${next} selection revokes an older ${stage} translation without inventing a result`, async () => {
      const held = controlledFetch();
      const f = fixture(held.fetcher);
      try {
        if (stage === 'queued') {
          f.client.enqueue(message('block-a'), 'zh');
          f.client.enqueue(message('block-b'), 'zh');
        }
        const source = { id: 'skip', text: '纯中文原文' };
        f.client.enqueue(source, 'en');
        const old = stage === 'active' ? held.requests[0] : null;
        const skipped = f.client.enqueue(next === 'protected-only'
          ? { id: 'skip', text: '```js\nconst value = "中文";\n```' } : source, next === 'original' ? 'original' : next === 'same-language' ? 'zh' : 'en');
        assert.equal(skipped, undefined);
        if (old) assert.equal(old.options.signal.aborted, true);
        await until(() => { held.settle(); return stage === 'active' || terminal(f.events).length === 2; });
        await tick(); await tick();
        assert.equal(f.events.some(({ id, state }) => id === 'skip' && state !== 'pending'), false);
        assert.equal(held.requests.some(({ body }) => body?.text === source.text), false);
        assert.equal(held.requests.length, stage === 'active' ? 1 : 4);
      } finally { f.client.dispose(); held.settle(); await tick(); }
    });
  }
}
await check('full-queue active replacement frees a logical slot while ignored aborts remain physically pending', async () => {
  const held = controlledFetch();
  const f = fixture(held.fetcher);
  try {
    f.client.setLanguage('zh', Array.from({ length: 102 }, (_, index) => message(index)));
    assert.equal(held.unsettled, 2);
    f.client.enqueue(message(0), 'en');
    assert.equal(held.requests[0].options.signal.aborted, true);
    assert.equal(held.unsettled, 3, 'abort-ignoring fetch is still physically unresolved');
    assert.equal(terminal(f.events).length, 0, 'replacement must use the released active capacity');
    f.client.enqueue(message('overflow'), 'en');
    assert.deepEqual(terminal(f.events), [{ id: 'overflow', state: 'failed' }]);
    f.client.cancelMessage('1');
    assert.equal(held.unsettled, 4);
    const snapshot = { logicalActiveLimit: 2, physicalUnsettledAfterTwoCancellations: held.unsettled };
    await until(() => { held.settle(); return terminal(f.events).length === 102; });
    assert.equal(terminal(f.events).filter(({ state }) => state === 'translated').length, 101);
    f.client.enqueue(message('overflow'), 'en');
    await until(() => { held.settle(); return terminal(f.events).length === 103; });
    await tick();
    assert.equal(held.unsettled, 0);
    observations.push({ name: 'logical-versus-physical-cancellation', ...snapshot,
      physicalPeakIncludingLateOldFetches: held.peakUnsettled, physicalUnsettledAfterCleanup: held.unsettled });
  } finally { f.client.dispose(); held.settle(); await tick(); }
});
await check('same id with new original uses a separate bounded cache candidate', async () => {
  const f = fixture(standardResponse);
  try {
    const source = { id: 'content-cache', text: '第一版原文' };
    f.client.enqueue(source, 'en');
    await until(() => terminal(f.events).length === 1);
    f.client.enqueue({ ...source, text: '第二版原文' }, 'en');
    await until(() => terminal(f.events).length === 2);
    assert.equal(f.calls.length, 4);
    f.client.enqueue(source, 'en');
    await until(() => terminal(f.events).length === 3);
    assert.equal(f.calls.length, 5, 'exact original may reuse its own cache after fresh metadata');
    assert.equal(f.calls[3].options.body.includes('第二版原文'), true);
    for (let index = 0; index < 101; index++) {
      f.client.enqueue({ id: source.id, text: `独立原文第${index}版` }, 'en');
      await until(() => terminal(f.events).length === index + 4);
    }
    const posts = f.calls.filter(({ url }) => url.endsWith('/translate')).length;
    f.client.enqueue(source, 'en');
    await until(() => terminal(f.events).length === 105);
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/translate')).length, posts + 1, 'one id cannot retain unlimited original variants');
  } finally { f.client.dispose(); }
});
for (const stage of ['metadata', 'post']) {
  await check(`cancelling held ${stage} JSON releases its task and cancels the obtained body`, async () => {
    let releaseJson, bodyCancelled = false;
    const f = fixture((url, options) => {
      if (!releaseJson && url.endsWith(stage === 'metadata' ? '/translation' : '/translate')) {
        return { ok: true, body: new ReadableStream({ cancel() { bodyCancelled = true; } }),
          json: () => new Promise((resolve) => { releaseJson = resolve; }) };
      }
      return standardResponse(url, options);
    });
    try {
      f.client.enqueue(message('json'), 'zh');
      await until(() => Boolean(releaseJson));
      f.client.enqueue(message('json'), 'en');
      await until(() => terminal(f.events).length === 1);
      assert.equal(bodyCancelled, true);
      const snapshot = structuredClone(f.events);
      releaseJson(stage === 'metadata' ? { available: true, revision: 99 } : { revision: 1, text: 'late old JSON' });
      await tick(); await tick();
      assert.deepEqual(f.events, snapshot);
      const calls = f.calls.length;
      f.client.enqueue(message('json'), 'en');
      await until(() => terminal(f.events).length === 2);
      assert.equal(f.calls.length, calls + 1, 'late metadata must not poison the current revision cache');
    } finally { f.client.dispose(); releaseJson?.({ revision: 1, available: true, text: 'cleanup' }); }
  });
}
for (const lifecycle of ['language', 'reset', 'dispose']) {
  await check(`synchronous pending update ${lifecycle} stops the older global batch`, async () => {
    let f, redirected = false;
    f = fixture(standardResponse, { onUpdate(id, display) {
      if (id !== 'old-first' || display.state !== 'pending' || redirected) return;
      redirected = true;
      if (lifecycle === 'language') f.client.setLanguage('en', [message('new-choice')]);
      else f.client[lifecycle]();
    } });
    try {
      f.client.setLanguage('zh', [message('old-first'), message('old-second')]);
      if (lifecycle === 'language') await until(() => terminal(f.events).length === 1);
      await tick(); await tick();
      assert.equal(f.events.some(({ id }) => id === 'old-second'), false);
      assert.equal(f.calls.length, lifecycle === 'language' ? 2 : 0);
      assert.equal(terminal(f.events).some(({ id }) => id === 'old-first'), false);
    } finally { f.client.dispose(); }
  });
}
for (const terminalState of ['translated', 'failed', 'timeout']) {
  await check(`synchronous ${terminalState} update may start a fresh same-target retry`, async () => {
    let f, posts = 0, retried = false, releaseTimeout;
    f = fixture((url, options) => {
      if (url.endsWith('/translate') && ++posts === 1 && terminalState !== 'translated') {
        return terminalState === 'timeout' ? new Promise((resolve) => { releaseTimeout = resolve; }) : Response.json({}, { status: 502 });
      }
      return standardResponse(url, options);
    }, { timeoutMs: terminalState === 'timeout' ? 20 : 30000, onUpdate(id, display) {
      if (display.state !== 'pending' && !retried) {
        retried = true;
        f.client.enqueue(message(id), 'en');
      }
    } });
    try {
      f.client.enqueue(message('reentrant-terminal'), 'en');
      await until(() => terminal(f.events).length === 2);
      assert.equal(terminal(f.events).at(-1).state, 'translated');
      assert.equal(posts, terminalState === 'translated' ? 1 : 2);
      assert.deepEqual(f.events.map(({ state }) => state), ['pending', terminalState === 'translated' ? 'translated' : 'failed', 'pending', 'translated']);
    } finally { f.client.dispose(); releaseTimeout?.(Response.json({ revision: 1, text: 'late timeout cleanup' })); await tick(); }
  });
}
await check('an abort callback supersedes an outer global language change and its batch', async () => {
  const held = controlledFetch();
  let f, redirected = false;
  f = fixture((url, options) => {
    if (!redirected) options.signal.addEventListener('abort', () => {
      if (redirected) return;
      redirected = true;
      f.client.setLanguage('en', [message('abort-new')]);
    }, { once: true });
    return held.fetcher(url, options);
  });
  try {
    f.client.enqueue(message('abort-old'), 'zh');
    f.client.setLanguage('zh', [message('outer-stale')]);
    assert.equal(f.events.some(({ id }) => id === 'outer-stale'), false);
    f.client.enqueue(message('implicit-new'));
    await until(() => { held.settle(); return terminal(f.events).length === 2; });
    assert.equal(held.requests.filter(({ body }) => body).every(({ body }) => body.targetLanguage === 'en'), true);
  } finally { f.client.dispose(); held.settle(); await tick(); }
});
await check('per-message cancel lets its abort callback install a replacement without disturbing peers', async () => {
  const held = controlledFetch();
  let f;
  f = fixture((url, options) => {
    if (!held.requests.length) options.signal.addEventListener('abort', () => f.client.enqueue(message('abort-one'), 'en'), { once: true });
    return held.fetcher(url, options);
  });
  try {
    f.client.enqueue(message('abort-one'), 'zh');
    f.client.enqueue(message('peer-kept'), 'zh');
    f.client.cancelMessage('abort-one');
    assert.equal(held.requests[1].options.signal.aborted, false);
    assert.equal(held.requests.length, 3);
    await until(() => { held.settle(); return terminal(f.events).length === 2; });
    assert.equal(f.updates.filter(({ id, display }) => id === 'abort-one' && display.state === 'translated')[0].task.targetLanguage, 'en');
  } finally { f.client.dispose(); held.settle(); await tick(); }
});

for (const lifecycle of ['reset', 'dispose']) {
  await check(`explicit original-mode tasks and their queue cannot cross ${lifecycle}`, async () => {
    const held = controlledFetch();
    const f = fixture(held.fetcher);
    try {
      f.client.enqueue(message('one'), 'en');
      f.client.enqueue(message('two'), 'zh');
      f.client.enqueue(message('queued'), 'en');
      f.client[lifecycle]();
      assert.equal(held.requests.every(({ options }) => options.signal.aborted), true);
      if (lifecycle === 'reset') f.client.enqueue({ id: 'one', text: '重入后的新原文' }, 'en');
      else f.client.enqueue(message('after-dispose'), 'en');
      await until(() => { held.settle(); return lifecycle === 'dispose' || terminal(f.events).length === 1; });
      await tick(); await tick();
      assert.equal(terminal(f.events).length, lifecycle === 'reset' ? 1 : 0);
      assert.equal(held.requests.length, lifecycle === 'reset' ? 4 : 2);
      assert.equal(held.unsettled, 0);
      assert.equal(f.events.some(({ id, state }) => id === 'queued' && state !== 'pending'), false);
    } finally { f.client.dispose(); held.settle(); await tick(); }
  });
}
await check('a synchronous fetch callback may cancel its current task and immediately fill the released slot', async () => {
  let f, cancelled = false;
  const held = controlledFetch();
  f = fixture((url, options) => {
    const response = held.fetcher(url, options);
    if (!cancelled) {
      cancelled = true;
      f.client.cancelMessage('fetch-old');
      f.client.enqueue(message('fetch-new'), 'en');
    }
    return response;
  });
  try {
    f.client.enqueue(message('fetch-old'), 'zh');
    assert.equal(held.requests.length, 2);
    assert.equal(held.requests[0].options.signal.aborted, true);
    await until(() => { held.settle(); return terminal(f.events).length === 1; });
    assert.equal(terminal(f.events)[0].id, 'fetch-new');
    assert.equal(held.unsettled, 0);
  } finally { f.client.dispose(); held.settle(); await tick(); }
});

await writeFile(`${out}/report.json`, `${JSON.stringify({ method: 'production-client-bundle-injected-fetch-fixtures', results, observations }, null, 2)}\n`);
console.log(`TRANSLATION_CLIENT_RESULT ${JSON.stringify({ outputRoot: out, checks: results.length, passed: results.filter(({ passed }) => passed).length })}`);
