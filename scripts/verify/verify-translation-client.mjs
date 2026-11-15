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
  const client = createTranslationClient({ ...options, update: (id, display) => events.push({ id, ...display }),
    fetcher: async (url, options) => { calls.push({ url, options }); return await fetcher(url, options); } });
  return { client, events, calls };
}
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

await writeFile(`${out}/report.json`, `${JSON.stringify({ method: 'production-client-bundle-injected-fetch-fixtures', results }, null, 2)}\n`);
console.log(`TRANSLATION_CLIENT_RESULT ${JSON.stringify({ outputRoot: out, checks: results.length, passed: results.filter(({ passed }) => passed).length })}`);
