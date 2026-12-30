import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  TranslationFailure, normalizeTranslationBaseUrl, readTranslationJson, readTranslationKeyring,
  sealTranslationKey, openTranslationKey, requireTranslationAdmin,
} from '../../server/transfer/translation-contract.mjs';
import { callTranslationUpstream } from '../../server/transfer/translation-upstream.mjs';

// All credentials and transports in this suite are isolated fixtures.
const results = [];
const out = `output/translation-contract/run-${process.pid}`;
await mkdir(out, { recursive: true });
const encode = (value) => new TextEncoder().encode(value);
const jsonRequest = (body, options = {}) => new Request('https://site.example.com/api/transfer/translation', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body, ...options,
});
const errorIs = (status, code) => (error) => error instanceof TranslationFailure && error.status === status && error.code === code;
async function check(name, work) {
  try {
    await work();
    results.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, passed: false, failure: { name: error.name, message: error.message } });
    console.error(`FAIL ${name} ${error.name}`);
    process.exitCode = 1;
  }
}

await check('base URL adds one version and preserves proxy path', () => {
  for (const [input, expected] of [
    ['https://api.example.com', 'https://api.example.com/v1'],
    ['https://api.example.com/', 'https://api.example.com/v1'],
    ['https://api.example.com/v1/', 'https://api.example.com/v1'],
    ['https://API.EXAMPLE.COM:443/proxy/compatible/v1/', 'https://api.example.com/proxy/compatible/v1'],
    ['https://api.example.com/proxy', 'https://api.example.com/proxy/v1'],
  ]) assert.equal(normalizeTranslationBaseUrl(input), expected);
});
await check('both input and serialized base URL fit 2048 characters and round-trip', () => {
  const root = 'https://api.example.com/';
  const exact = root + 'a'.repeat(2021);
  for (const input of [exact, root + '中'.repeat(224) + 'a'.repeat(5)]) {
    const canonical = normalizeTranslationBaseUrl(input);
    assert.equal(canonical.length, 2048);
    assert.equal(normalizeTranslationBaseUrl(canonical), canonical);
    assert.throws(() => normalizeTranslationBaseUrl(input + 'a'), errorIs(400, 'translation-base-url-invalid'));
  }
  // Trimming trailing slashes would turn an overlong original into a valid short URL.
  assert.throws(() => normalizeTranslationBaseUrl(root + '/'.repeat(2025)), errorIs(400, 'translation-base-url-invalid'));
});
await check('base URL rejects unsafe host, credentials, query and resource paths', () => {
  for (const input of [undefined, '', 'http://api.example.com', 'https://localhost', 'https://a.localhost',
    'https://api.local', 'https://api.internal', 'https://127.0.0.1', 'https://2130706433', 'https://0x7f000001',
    'https://[::1]', 'https://[2001:db8::1]', 'https://api.example.com.', 'https://api.example.com?x=1',
    'https://api.example.com?', 'https://api.example.com#', 'https://api.example.com#x',
    'https://user:password@api.example.com', 'https://@api.example.com', 'https://api.example.com/v2',
    'https://api.example.com/proxy/v3/root', 'https://api.example.com/v1/models/',
    'https://api.example.com/v1/chat/completions', 'https://api.example.com\\proxy',
    'https://api.example.com/\nproxy',
  ]) assert.throws(() => normalizeTranslationBaseUrl(input), errorIs(400, 'translation-base-url-invalid'));
});
const adminRequest = (authorization = 'Bearer github-writer-fixture', options = {}) => new Request(
  'https://site.example.com/api/transfer/admin/translation', {
    headers: authorization ? { Authorization: authorization } : {}, ...options,
  });
await check('administrator reuses fixed repository write permission with one GitHub request', async () => {
  const calls = [];
  await requireTranslationAdmin(adminRequest(), async (url, init) => {
    calls.push({ url, init });
    return Response.json({ permissions: { push: true } });
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/ruansilver/ruansilver');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer github-writer-fixture');
  assert.equal(calls[0].init.redirect, 'manual');
});
await check('administrator requires Bearer and strict authenticated repository write permission', async () => {
  for (const authorization of [null, '', 'Basic fixture', 'Bearer', 'Bearer two tokens', 'Bearer ' + 'x'.repeat(4097)]) {
    await assert.rejects(requireTranslationAdmin(adminRequest(authorization), () => {
      throw new Error('missing credentials must not reach GitHub');
    }), errorIs(401, 'github-auth-required'));
  }
  for (const repository of [{}, { permissions: {} }, { permissions: { push: false } }, { permissions: { push: 'true' } }]) {
    await assert.rejects(requireTranslationAdmin(adminRequest(), async () => Response.json(repository)),
      errorIs(403, 'translation-admin-required'));
  }
});
await check('GitHub credential denial and unavailable permission service remain distinct', async () => {
  for (const [status, headers, expectedStatus, code] of [
    [401, {}, 401, 'github-auth-invalid'],
    [403, {}, 403, 'translation-admin-required'],
    [404, {}, 403, 'translation-admin-required'],
    [403, { 'X-RateLimit-Remaining': '0' }, 503, 'github-permissions-unavailable'],
    [403, { 'Retry-After': '60' }, 503, 'github-permissions-unavailable'],
    [429, {}, 503, 'github-permissions-unavailable'],
    [500, {}, 503, 'github-permissions-unavailable'],
    [302, { Location: 'https://untrusted.example' }, 503, 'github-permissions-unavailable'],
  ]) {
    await assert.rejects(requireTranslationAdmin(adminRequest(), async () => new Response('{}', { status, headers })),
      errorIs(expectedStatus, code));
  }
  for (const response of [new Response('not-json'), Response.json({ junk: 'x'.repeat(65536) })]) {
    await assert.rejects(requireTranslationAdmin(adminRequest(), async () => response),
      errorIs(503, 'github-permissions-unavailable'));
  }
  await assert.rejects(requireTranslationAdmin(adminRequest(), async () => { throw new Error('fixture network'); }),
    errorIs(503, 'github-permissions-unavailable'));
});
await check('GitHub permission lookup follows cancellation and has a finite request deadline', async () => {
  const controller = new AbortController();
  let called = false;
  const lookup = requireTranslationAdmin(adminRequest(undefined, { signal: controller.signal }), async (_, init) => {
    called = true;
    return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  });
  controller.abort();
  await assert.rejects(lookup, errorIs(503, 'github-permissions-unavailable'));
  assert.equal(called, true);
  const started = performance.now();
  await assert.rejects(requireTranslationAdmin(adminRequest(), async (_, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('deadline')), { once: true });
  })), errorIs(503, 'github-permissions-unavailable'));
  assert.ok(performance.now() - started >= 4900);
});
await check('JSON reader checks content type and object-only JSON', async () => {
  assert.deepEqual(await readTranslationJson(jsonRequest('{"text":"中文"}')), { text: '中文' });
  assert.deepEqual(await readTranslationJson(jsonRequest('{}', { headers: { 'Content-Type': 'Application/JSON; charset=utf-8' } })), {});
  for (const body of ['null', '[]', '1', '"text"', '{bad', '']) {
    await assert.rejects(readTranslationJson(jsonRequest(body)), errorIs(400, 'translation-request-invalid'));
  }
  await assert.rejects(readTranslationJson(jsonRequest('{}', { headers: { 'Content-Type': 'text/plain' } })),
    errorIs(415, 'translation-content-type-invalid'));
  await assert.rejects(readTranslationJson(jsonRequest(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]))),
    errorIs(400, 'translation-request-invalid'));
});
await check('JSON byte boundary and split UTF-8 remain exact', async () => {
  const data = encode('{"text":"中"}');
  const stream = () => new ReadableStream({ start(controller) {
    for (const byte of data) controller.enqueue(new Uint8Array([byte]));
    controller.close();
  } });
  assert.deepEqual(await readTranslationJson(jsonRequest(stream(), { duplex: 'half' }), data.length), { text: '中' });
  await assert.rejects(readTranslationJson(jsonRequest(stream(), { duplex: 'half' }), data.length - 1),
    errorIs(413, 'translation-request-too-large'));
  await assert.rejects(readTranslationJson(jsonRequest('{"text":"' + 'x'.repeat(16384) + '"}')),
    errorIs(413, 'translation-request-too-large'));
});
await check('JSON read error and whole-read deadline cancel streams', async () => {
  await assert.rejects(readTranslationJson(jsonRequest(new ReadableStream({ start(controller) { controller.error(new Error('fixture')); } }),
    { duplex: 'half' })), errorIs(400, 'translation-request-invalid'));
  let cancelled = false;
  const stream = new ReadableStream({ start(controller) { controller.enqueue(encode('{')); }, cancel() { cancelled = true; } });
  const started = performance.now();
  await assert.rejects(readTranslationJson(jsonRequest(stream, { duplex: 'half' })), errorIs(400, 'translation-request-invalid'));
  assert.ok(performance.now() - started >= 900);
  assert.equal(cancelled, true);
});

const keyA = btoa(String.fromCharCode(...new Uint8Array(32).fill(17)));
const keyB = btoa(String.fromCharCode(...new Uint8Array(32).fill(29)));
const keyring = (active, keys) => ({ TRANSLATION_KEYRING: JSON.stringify({ active, keys }) });
const originalEnv = keyring('first', { first: keyA });
const rotatedEnv = keyring('second', { first: keyA, second: keyB });
await check('keyring fails closed for malformed or non-256-bit keys', () => {
  assert.equal(readTranslationKeyring(originalEnv).active, 'first');
  for (const value of [undefined, '', '{}', 'null', '{"active":"first","keys":{}}',
    JSON.stringify({ active: 'first', keys: { first: btoa('short') } }),
    JSON.stringify({ active: 'first', keys: { first: keyA.replace(/=$/u, '') } }),
    JSON.stringify({ active: 'first', keys: { first: keyA, invalid: 'not-base64' } }),
  ]) assert.throws(() => readTranslationKeyring({ TRANSLATION_KEYRING: value }), errorIs(503, 'translation-key-unavailable'));
});
await check('AES-GCM envelopes randomize IV and survive retained-key rotation', async () => {
  const first = await sealTranslationKey('fixture-upstream-key', 7, originalEnv);
  const second = await sealTranslationKey('fixture-upstream-key', 7, originalEnv);
  assert.deepEqual(Object.keys(first).sort(), ['ciphertext', 'iv', 'keyId']);
  assert.equal(atob(first.iv).length, 12);
  assert.notEqual(first.iv, second.iv);
  assert.equal(JSON.stringify(first).includes('fixture-upstream-key'), false);
  assert.equal(await openTranslationKey(first, 7, originalEnv), 'fixture-upstream-key');
  assert.equal(await openTranslationKey(first, 7, rotatedEnv), 'fixture-upstream-key');
  const rotated = await sealTranslationKey('fixture-new-key', 'next-revision', rotatedEnv);
  assert.equal(rotated.keyId, 'second');
  assert.equal(await openTranslationKey(rotated, 'next-revision', rotatedEnv), 'fixture-new-key');
  await assert.rejects(openTranslationKey(rotated, 'next-revision', originalEnv), errorIs(503, 'translation-key-unavailable'));
});
await check('AES-GCM rejects revision, tag, IV and key substitutions', async () => {
  const envelope = await sealTranslationKey('fixture-upstream-key', 'revision-a', originalEnv);
  await assert.rejects(openTranslationKey(envelope, 'revision-b', originalEnv), errorIs(503, 'translation-key-unavailable'));
  for (const replacement of [
    { ciphertext: `${envelope.ciphertext[0] === 'A' ? 'B' : 'A'}${envelope.ciphertext.slice(1)}` },
    { iv: btoa('short') }, { iv: btoa(String.fromCharCode(...new Uint8Array(12))) },
    { keyId: 'missing' }, { ciphertext: 'not-base64' },
  ]) await assert.rejects(openTranslationKey({ ...envelope, ...replacement }, 'revision-a', rotatedEnv), errorIs(503, 'translation-key-unavailable'));
  await assert.rejects(openTranslationKey(envelope, 'revision-a', keyring('first', { first: keyB })), errorIs(503, 'translation-key-unavailable'));
});

const config = { baseUrl: 'https://api.example.com/proxy/v1' };
await check('upstream uses exact endpoint, bearer, method and manual redirect rejection', async () => {
  const calls = [];
  const fetcher = async (url, options) => { calls.push({ url, options }); return Response.json({ fixture: true }); };
  assert.deepEqual(await callTranslationUpstream(config, 'fixture-key', 'models', undefined, { fetcher }), { fixture: true });
  await callTranslationUpstream(config, 'fixture-key', 'chat/completions', { model: 'fixture-model' }, { fetcher });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.example.com/proxy/v1/models');
  assert.equal(calls[1].url, 'https://api.example.com/proxy/v1/chat/completions');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.body, undefined);
  assert.equal(calls[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].options.body), { model: 'fixture-model' });
  for (const { options } of calls) {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
  }
  await assert.rejects(callTranslationUpstream(config, 'fixture-key', 'other', null, { fetcher }), errorIs(400, 'translation-request-invalid'));
  assert.equal(calls.length, 2);
});
await check('upstream maps errors once without body, URL or headers disclosure', async () => {
  for (const [status, mappedStatus, code] of [[429, 429, 'translation-rate-limited'], [401, 502, 'translation-upstream-denied'],
    [403, 502, 'translation-upstream-denied'], [500, 502, 'translation-upstream-unavailable'], [302, 502, 'translation-upstream-unavailable']]) {
    let calls = 0;
    await assert.rejects(callTranslationUpstream(config, 'fixture-key', 'models', null, { fetcher: async () => {
      calls++;
      return new Response('fixture-private-upstream-error', { status, headers: { Location: 'https://private.example.com', 'X-Private': 'fixture' } });
    } }), errorIs(mappedStatus, code));
    assert.equal(calls, 1);
  }
  await assert.rejects(callTranslationUpstream(config, 'fixture-key', 'models', null,
    { fetcher: async () => { throw new Error('fixture-private-network-error'); } }), errorIs(502, 'translation-upstream-unavailable'));
});
await check('upstream JSON is bounded at one MiB and parses split bytes', async () => {
  const exact = JSON.stringify({ text: 'x'.repeat(1024 * 1024 - 11) });
  assert.equal(encode(exact).length, 1024 * 1024);
  const value = await callTranslationUpstream(config, 'fixture-key', 'models', null, { fetcher: async () => new Response(exact) });
  assert.equal(value.text.length, 1024 * 1024 - 11);
  for (const body of [`${exact} `, 'not-json', new Uint8Array([0xff])]) {
    await assert.rejects(callTranslationUpstream(config, 'fixture-key', 'models', null, { fetcher: async () => new Response(body) }),
      errorIs(502, 'translation-upstream-invalid'));
  }
  const body = encode('{"text":"中文"}');
  const response = new Response(new ReadableStream({ start(controller) {
    for (const byte of body) controller.enqueue(new Uint8Array([byte]));
    controller.close();
  } }));
  assert.deepEqual(await callTranslationUpstream(config, 'fixture-key', 'models', null, { fetcher: async () => response }), { text: '中文' });
});
await check('upstream deadline covers fetch and streaming response body', async () => {
  let requestSignal;
  await assert.rejects(callTranslationUpstream(config, 'fixture-key', 'models', null, { timeoutMs: 20,
    fetcher: async (_, options) => { requestSignal = options.signal; return await new Promise(() => {}); } }), errorIs(504, 'translation-timeout'));
  assert.equal(requestSignal.aborted, true);
  let cancelled = false;
  await assert.rejects(callTranslationUpstream(config, 'fixture-key', 'models', null, { timeoutMs: 20,
    fetcher: async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(encode('{')); }, cancel() { cancelled = true; } })) }),
  errorIs(504, 'translation-timeout'));
  assert.equal(cancelled, true);
});
await check('upstream caller cancellation is immediate and cancels response body', async () => {
  const early = new AbortController();
  early.abort();
  let calls = 0;
  await assert.rejects(callTranslationUpstream(config, 'fixture-key', 'models', null, { signal: early.signal,
    fetcher: async () => { calls++; return Response.json({}); } }), errorIs(499, 'translation-cancelled'));
  assert.equal(calls, 0);
  const caller = new AbortController();
  let cancelled = false;
  const operation = callTranslationUpstream(config, 'fixture-key', 'models', null, { signal: caller.signal,
    fetcher: async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encode('{'));
      queueMicrotask(() => caller.abort());
    }, cancel() { cancelled = true; } })) });
  await assert.rejects(operation, errorIs(499, 'translation-cancelled'));
  assert.equal(cancelled, true);
});
await check('late fetch result after cancellation releases its unread response', async () => {
  const caller = new AbortController();
  let releaseFetch;
  let cancelled = false;
  const operation = callTranslationUpstream(config, 'fixture-key', 'models', null, { signal: caller.signal,
    fetcher: () => new Promise((resolve) => { releaseFetch = resolve; }) });
  caller.abort();
  await assert.rejects(operation, errorIs(499, 'translation-cancelled'));
  releaseFetch(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, true);
});

await writeFile(`${out}/report.json`, `${JSON.stringify({ method: 'production-modules-isolated-key-and-fetch-fixtures', results }, null, 2)}\n`);
console.log(`TRANSLATION_CONTRACT_RESULT ${JSON.stringify({ outputRoot: out, checks: results.length, passed: results.filter((result) => result.passed).length })}`);
