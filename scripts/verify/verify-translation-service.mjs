import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createTranslationClient } from '../../src/lib/transfer/translation-client.ts';
import { TranslationService } from '../../workers/transfer-room/translation.mjs';
import { transferGateway } from '../../server/transfer/gateway.mjs';

// These fixtures exercise the translation service's own authorization, persisted
// settings and attempt accounting. Real workerd routing is a separate check.
const outputDirectory = 'output/s064';
const results = [];
const fixtureApiKey = 's064-isolated-upstream-key';
const secondApiKey = 's064-isolated-replacement-key';
const secrets = [fixtureApiKey, secondApiKey];
const keys = await generateKeyPair('RS256', { extractable: true });
const forgedKeys = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(keys.publicKey), kid: 's064-service-fixture', alg: 'RS256', use: 'sig' };
const jwksServer = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
const issuer = `http://127.0.0.1:${jwksServer.address().port}`;
const environment = {
  ACCESS_ISSUER: issuer,
  ACCESS_AUD: 's064-service-fixture',
  TRANSLATION_KEYRING: JSON.stringify({ active: 'v1', keys: { v1: Buffer.alloc(32, 17).toString('base64') } }),
};
const sign = (subject, signingKey = keys.privateKey, claims = {}) => new SignJWT({
  iss: issuer, aud: environment.ACCESS_AUD, sub: subject,
  exp: Math.floor(Date.now() / 1000) + 600, ...claims,
}).setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).sign(signingKey);
const tokens = { admin: await sign('admin'), member: await sign('member'), forged: await sign('admin', forgedKeys.privateKey) };
secrets.push(...Object.values(tokens));
const cleanMessage = (message) => secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted-fixture]'), String(message));
const check = async (name, work) => {
  try {
    await work();
    results.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, passed: false, error: cleanMessage(error.message) });
    console.log(`FAIL ${name} ${cleanMessage(error.message)}`);
  }
};
const deferred = () => {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
};

async function until(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'translation client fixture timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function createMemoryStorage() {
  const records = new Map();
  let transactionTail = Promise.resolve();
  const storage = {
    async get(name) { return structuredClone(records.get(name)); },
    async put(name, value) { records.set(name, structuredClone(value)); },
    async delete(name) { return records.delete(name); },
    async transaction(work) {
      const previous = transactionTail;
      const completion = deferred();
      transactionTail = completion.promise;
      await previous;
      const snapshot = structuredClone(records);
      try { return await work(storage); }
      catch (error) {
        records.clear();
        for (const [name, value] of snapshot) records.set(name, value);
        throw error;
      } finally { completion.resolve(); }
    },
  };
  return { storage, records };
}

function createFixture(options = {}) {
  const memory = options.memory ?? createMemoryStorage();
  const calls = [];
  let nowMs = Date.parse('2026-11-07T15:59:50Z');
  let upstream = options.upstream ?? (() => Response.json({ choices: [{ message: { content: 'Hello, world!' }, finish_reason: 'stop' }] }));
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/models')) {
      return Response.json(Object.hasOwn(options, 'modelsPayload') ? options.modelsPayload
        : { data: [{ id: 'fixture-model' }, { id: 'second-model' }, { id: 'fixture-model' }] });
    }
    return upstream(url, init);
  };
  const ctx = { storage: memory.storage, blockConcurrencyWhile: (work) => work() };
  const env = { ...environment, ...options.env };
  const githubCalls = [];
  const githubFetcher = async (url, init) => {
    githubCalls.push({ url, authorization: init.headers.Authorization });
    assert.equal(url, 'https://api.github.com/repos/ruansilver/ruansilver');
    if (options.githubFetcher) return options.githubFetcher(url, init);
    if (init.headers.Authorization === `Bearer ${tokens.admin}`) return Response.json({ permissions: { push: true } });
    if (init.headers.Authorization === `Bearer ${tokens.member}`) return Response.json({ permissions: { push: false } });
    return Response.json({}, { status: 401 });
  };
  const service = new TranslationService(ctx, env, { fetcher, githubFetcher, now: () => nowMs });
  const invoke = async (pathname, { method = 'GET', body, token = tokens.admin, headers = {}, signal } = {}) => {
    const isAdmin = ['/api/transfer/admin/translation', '/api/transfer/admin/translation/models'].includes(pathname.split('?')[0]);
    const credential = isAdmin ? { Authorization: `Bearer ${token}` } : { 'Cf-Access-Jwt-Assertion': token };
    const requestHeaders = new Headers({ ...(token ? credential : {}), ...headers });
    if (method !== 'GET') requestHeaders.set('Origin', 'http://127.0.0.1');
    if (body !== undefined && !requestHeaders.has('Content-Type')) requestHeaders.set('Content-Type', 'application/json');
    const request = new Request(`http://127.0.0.1${pathname}`, {
      method, headers: requestHeaders, signal,
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return service.fetch(request);
  };
  const configPath = '/api/transfer/admin/translation';
  const getConfig = async () => {
    const response = await invoke(configPath);
    assert.equal(response.status, 200);
    return response.json();
  };
  const save = async (changes = {}) => {
    const current = await getConfig();
    return invoke(configPath, { method: 'PUT', body: {
      revision: current.revision, baseUrl: current.baseUrl || 'https://models.example.com/proxy/v1',
      model: current.model || 'fixture-model', dailyLimit: current.dailyLimit, minuteLimit: current.minuteLimit,
      ...(!current.hasApiKey ? { apiKey: fixtureApiKey } : {}), ...changes,
    } });
  };
  const translate = async (body = {}, options = {}) => {
    const current = await getConfig();
    return invoke('/api/transfer/translate', { method: 'POST', token: tokens.member,
      body: { revision: current.revision, targetLanguage: 'en', text: '你好，世界！', ...body }, ...options });
  };
  return { memory, calls, githubCalls, service, invoke, getConfig, save, translate,
    setNow(value) { nowMs = value; }, setUpstream(value) { upstream = value; } };
}

try {
  await check('initial settings are empty and public metadata is redacted', async () => {
    const fixture = createFixture();
    const config = await fixture.getConfig();
    assert.equal(config.revision, 0);
    assert.equal(config.baseUrl, '');
    assert.equal(config.model, '');
    assert.equal(config.hasApiKey, false);
    assert.equal(config.dailyLimit, 1000);
    assert.equal(config.minuteLimit, 20);
    const response = await fixture.invoke('/api/transfer/translation', { token: tokens.member });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { revision: 0, available: false });
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });

  for (const [name, token, status] of [['anonymous', null, 401], ['ordinary member', tokens.member, 403], ['forged signature', tokens.forged, 401]]) {
    await check(`${name} cannot access administrator settings`, async () => {
      const fixture = createFixture();
      assert.equal((await fixture.invoke('/api/transfer/admin/translation', { token })).status, status);
      assert.equal((await fixture.invoke('/api/transfer/admin/translation/models', { token, method: 'POST', body: { revision: 0 } })).status, status);
      assert.equal(fixture.memory.records.size, 0);
    });
  }
  await check('GitHub permission service fails closed without a separate administrator list', async () => {
    const fixture = createFixture({ githubFetcher: async () => Response.json({}, { status: 503 }) });
    assert.equal((await fixture.invoke('/api/transfer/admin/translation')).status, 503);
  });
  await check('GitHub-only management queries permissions once and Access-only management is denied', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.invoke('/api/transfer/admin/translation')).status, 200);
    assert.equal(fixture.githubCalls.length, 1);
    const response = await fixture.service.fetch(new Request('http://127.0.0.1/api/transfer/admin/translation', {
      headers: { 'Cf-Access-Jwt-Assertion': tokens.admin, 'X-Translation-Admin': 'admin' },
    }));
    assert.equal(response.status, 401);
    assert.equal(fixture.githubCalls.length, 1);
    assert.equal((await fixture.invoke('/api/transfer/translation', { token: null,
      headers: { Authorization: `Bearer ${tokens.admin}` } })).status, 401);
  });
  await check('gateway and service together make one GitHub lookup and keep exact management routing', async () => {
    const fixture = createFixture();
    const env = { TRANSFER_ROOM: {
      idFromName(name) { assert.equal(name, 'translation-settings'); return name; },
      get() { return { fetch: (request) => fixture.service.fetch(request) }; },
    } };
    const request = new Request('http://127.0.0.1/api/transfer/admin/translation', {
      headers: { Authorization: `Bearer ${tokens.admin}`, 'X-Translation-Admin': 'untrusted' },
    });
    assert.equal((await transferGateway(request, env)).status, 200);
    assert.equal(fixture.githubCalls.length, 1);
    for (const pathname of ['/api/transfer/admin/translation/extra', '/api/transfer/admin/translation/', '/api/transfer/translation']) {
      const response = await transferGateway(new Request(`http://127.0.0.1${pathname}`, {
        headers: { Authorization: `Bearer ${tokens.admin}` },
      }), environment);
      assert.equal(response.status, 401);
    }
    assert.equal(fixture.githubCalls.length, 1);
  });
  await check('public metadata and translation require signed Access identity', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.invoke('/api/transfer/translation', { token: null })).status, 401);
    assert.equal((await fixture.invoke('/api/transfer/translate', { token: null, method: 'POST', body: {} })).status, 401);
  });
  await check('query strings unknown routes and unsupported methods are rejected', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.invoke('/api/transfer/admin/translation?token=bad')).status, 400);
    assert.equal((await fixture.invoke('/api/transfer/admin/translation/unknown')).status, 404);
    assert.equal((await fixture.invoke('/api/transfer/admin/translation', { method: 'POST', body: {} })).status, 405);
    assert.equal((await fixture.invoke('/api/transfer/translate')).status, 405);
  });
  await check('cross-origin mutation and spoofed administrator header are rejected', async () => {
    const fixture = createFixture();
    const request = new Request('http://127.0.0.1/api/transfer/admin/translation', {
      method: 'PUT', headers: { Authorization: `Bearer ${tokens.admin}`, Origin: 'https://untrusted.example', 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal((await fixture.service.fetch(request)).status, 403);
    assert.equal((await fixture.invoke('/api/transfer/admin/translation', { token: tokens.member, headers: { 'X-Translation-Admin': 'admin' } })).status, 403);
    assert.equal((await fixture.invoke('/api/transfer/admin/translation', { token: tokens.member, method: 'PUT', body: {} })).status, 403);
    const missingOrigin = new Request('http://127.0.0.1/api/transfer/admin/translation', {
      method: 'PUT', headers: { Authorization: `Bearer ${tokens.admin}`, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal((await fixture.service.fetch(missingOrigin)).status, 403);
  });
  await check('first save encrypts a connection key and revision survives service recreation', async () => {
    const fixture = createFixture();
    const response = await fixture.save();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.revision, 1);
    assert.equal(body.hasApiKey, true);
    assert.equal(JSON.stringify(body).includes(fixtureApiKey), false);
    assert.equal(JSON.stringify([...fixture.memory.records]).includes(fixtureApiKey), false);
    const recreated = createFixture({ memory: fixture.memory });
    assert.equal((await recreated.getConfig()).revision, 1);
    assert.equal((await recreated.translate()).status, 200);
    assert.equal(recreated.calls[0].init.headers.get?.('Authorization') ?? recreated.calls[0].init.headers.Authorization, `Bearer ${fixtureApiKey}`);
  });
  await check('ordinary public metadata exposes availability without model or endpoint', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    const response = await fixture.invoke('/api/transfer/translation', { token: tokens.member });
    assert.deepEqual(await response.json(), { revision: 1, available: true });
  });
  await check('root-key rotation decrypts the old envelope and reseals on the next save', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    const rotated = createFixture({ memory: fixture.memory, env: { TRANSLATION_KEYRING: JSON.stringify({
      active: 'v2', keys: { v1: Buffer.alloc(32, 17).toString('base64'), v2: Buffer.alloc(32, 23).toString('base64') },
    }) } });
    assert.equal((await rotated.translate()).status, 200);
    assert.equal((await rotated.save({ model: 'second-model' })).status, 200);
    assert.equal(fixture.memory.records.get('translation-settings').key.keyId, 'v2');
    const retired = createFixture({ memory: fixture.memory, env: { TRANSLATION_KEYRING: JSON.stringify({
      active: 'v2', keys: { v2: Buffer.alloc(32, 23).toString('base64') },
    }) } });
    assert.equal((await retired.translate()).status, 200);
  });
  await check('missing decryption material fails closed before an upstream attempt', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    const missingKey = createFixture({ memory: fixture.memory, env: { TRANSLATION_KEYRING: JSON.stringify({
      active: 'v2', keys: { v2: Buffer.alloc(32, 23).toString('base64') },
    }) } });
    assert.equal((await missingKey.translate()).status, 503);
    assert.equal(missingKey.calls.length, 0);
    assert.equal((await missingKey.getConfig()).usage.attempts, 0);
  });
  await check('connection-only save permits an empty model', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save({ model: '' })).status, 200);
    const response = await fixture.invoke('/api/transfer/translation', { token: tokens.member });
    assert.deepEqual(await response.json(), { revision: 1, available: false });
    assert.equal((await fixture.translate()).status, 503);
    assert.equal(fixture.calls.length, 0);
  });
  const root = 'https://api.example.com';
  const exact = root + '/' + 'a'.repeat(2021);
  const models = (fixture, revision) => fixture.invoke('/api/transfer/admin/translation/models', { method: 'POST', body: { revision } });
  const metadata = async (fixture) => (await fixture.invoke('/api/transfer/translation', { token: tokens.member })).json();
  await check('invalid legacy address can be repaired without charging attempts or reusing its key', async () => {
    const initial = createFixture();
    assert.equal((await initial.save()).status, 200);
    const record = initial.memory.records.get('translation-settings');
    record.baseUrl = exact + 'a/v1';
    const fixture = createFixture({ memory: initial.memory });
    const old = await fixture.getConfig();
    assert.equal(old.baseUrl.length, 2049);
    assert.equal(old.hasApiKey, true);
    assert.equal(Object.hasOwn(old, 'key'), false);
    assert.deepEqual(await metadata(fixture), { revision: 1, available: false });
    assert.equal((await models(fixture, 1)).status, 503);
    assert.equal((await fixture.translate()).status, 503);
    assert.equal(fixture.calls.length, 0);
    assert.equal((await fixture.getConfig()).usage.attempts, 0);
    assert.equal((await fixture.save({ baseUrl: exact })).status, 400);
    assert.equal((await fixture.save({ revision: 0, baseUrl: exact, apiKey: secondApiKey })).status, 409);
    assert.deepEqual(await fixture.getConfig(), old);
    const saved = await fixture.save({ baseUrl: exact, apiKey: secondApiKey });
    assert.equal(saved.status, 200);
    const rebuilt = createFixture({ memory: fixture.memory });
    const current = await rebuilt.getConfig();
    assert.deepEqual(await saved.json(), current);
    assert.equal(current.baseUrl, exact + '/v1');
    assert.deepEqual(await metadata(rebuilt), { revision: 2, available: true });
    assert.equal((await models(rebuilt, 1)).status, 409);
    assert.equal((await models(rebuilt, 2)).status, 200);
    assert.equal((await rebuilt.translate()).status, 200);
    assert.deepEqual(rebuilt.calls.map(call => call.url), [exact + '/v1/models', exact + '/v1/chat/completions']);
    assert.ok(rebuilt.calls.every(call => call.init.headers.Authorization === 'Bearer ' + secondApiKey));
    assert.equal((await rebuilt.save({ baseUrl: exact, dailyLimit: 321 })).status, 200);
    assert.equal((await rebuilt.getConfig()).usage.attempts, 2);
    assert.deepEqual(await metadata(rebuilt), { revision: 3, available: true });
  });
  await check('overlong original, appended version and encoded path preserve the stored record', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save({ baseUrl: root })).status, 200);
    const snapshot = structuredClone(fixture.memory.records);
    for (const baseUrl of [root + '/'.repeat(2026), exact + 'a', root + '/' + '中'.repeat(225)]) {
      const response = await fixture.save({ baseUrl, apiKey: secondApiKey, model: 'replacement' });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'translation-base-url-invalid' });
      assert.ok(isDeepStrictEqual(fixture.memory.records, snapshot));
      assert.deepEqual(await metadata(fixture), { revision: 1, available: true });
    }
  });
  await check('root and proxy spellings retain one connection, revisions and model availability stay in sync', async () => {
    for (const prefix of [root, root + '/proxy']) {
      const fixture = createFixture();
      assert.equal((await fixture.save({ baseUrl: prefix })).status, 200);
      let revision = 1;
      for (const suffix of ['', '/v1', '/v1/']) {
        const response = await fixture.save({ baseUrl: prefix + suffix, model: 'second-model', dailyLimit: 321 });
        assert.equal(response.status, 200);
        const saved = await response.json();
        assert.equal(saved.baseUrl, prefix + '/v1');
        assert.equal(saved.revision, ++revision);
        assert.equal((await models(fixture, revision)).status, 200);
        assert.equal(fixture.calls.at(-1).url, prefix + '/v1/models');
        assert.ok(fixture.calls.at(-1).init.headers.Authorization === 'Bearer ' + fixtureApiKey);
      }
      assert.equal((await fixture.save({ baseUrl: prefix + '/different' })).status, 400);
      assert.equal((await fixture.save({ baseUrl: prefix, model: '' })).status, 200);
      assert.deepEqual(await metadata(fixture), { revision: revision + 1, available: false });
      assert.equal((await fixture.translate({ revision })).status, 409);
      assert.equal((await fixture.translate()).status, 503);
      assert.equal((await models(fixture, revision + 1)).status, 200);
      assert.equal((await fixture.getConfig()).usage.attempts, 4);
    }
  });
  await check('key retention is allowed only for the same normalized endpoint', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    assert.equal((await fixture.save({ model: 'second-model' })).status, 200);
    assert.equal((await fixture.translate()).status, 200);
    assert.equal(JSON.parse(fixture.calls.at(-1).init.body).model, 'second-model');
    assert.equal((await fixture.save({ baseUrl: 'https://other.example.com/v1' })).status, 400);
    assert.equal((await fixture.getConfig()).revision, 2);
    assert.equal((await fixture.save({ baseUrl: 'https://other.example.com/v1', apiKey: secondApiKey })).status, 200);
    assert.equal((await fixture.translate()).status, 200);
    assert.equal(fixture.calls.at(-1).url, 'https://other.example.com/v1/chat/completions');
  });
  await check('concurrent optimistic saves commit exactly one new revision', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    const responses = await Promise.all([fixture.save({ model: 'choice-a' }), fixture.save({ model: 'choice-b' })]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    assert.equal((await fixture.getConfig()).revision, 2);
  });
  await check('unknown setting fields invalid limits empty key and malformed JSON are rejected', async () => {
    const fixture = createFixture();
    for (const changes of [{ unsupported: true }, { dailyLimit: 0 }, { minuteLimit: 601 }, { apiKey: '' }, { model: 'x'.repeat(257) }]) {
      assert.equal((await fixture.save(changes)).status, 400);
    }
    const malformed = await fixture.invoke('/api/transfer/admin/translation', { method: 'PUT', body: '{' });
    assert.equal(malformed.status, 400);
    const oversized = await fixture.invoke('/api/transfer/admin/translation', { method: 'PUT', body: { junk: 'x'.repeat(17000) } });
    assert.equal(oversized.status, 413);
    assert.equal(fixture.memory.records.size, 0);
  });
  await check('model discovery uses the saved connection and removes duplicate IDs', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    const response = await fixture.invoke('/api/transfer/admin/translation/models', { method: 'POST', body: { revision: 1 } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { revision: 1, models: ['fixture-model', 'second-model'] });
    assert.equal(fixture.calls[0].url, 'https://models.example.com/proxy/v1/models');
    assert.equal((await fixture.getConfig()).usage.attempts, 1);
    const stale = await fixture.invoke('/api/transfer/admin/translation/models', { method: 'POST', body: { revision: 0 } });
    assert.equal(stale.status, 409);
    assert.equal(fixture.calls.length, 1);
  });
  await check('JSON null model response is a counted invalid upstream result', async () => {
    const fixture = createFixture({ modelsPayload: null });
    assert.equal((await fixture.save()).status, 200);
    const response = await fixture.invoke('/api/transfer/admin/translation/models', { method: 'POST', body: { revision: 1 } });
    assert.equal(response.status, 502);
    assert.equal(fixture.calls.length, 1);
    assert.equal((await fixture.getConfig()).usage.attempts, 1);
  });
  await check('translation reads the saved model and consumes one upstream attempt', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    const response = await fixture.translate();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { revision: 1, text: 'Hello, world!' });
    assert.equal(fixture.calls.length, 1);
    const body = JSON.parse(fixture.calls[0].init.body);
    assert.equal(body.model, 'fixture-model');
    assert.equal(body.stream, false);
    assert.equal(body.messages.at(-1).content.includes('你好'), true);
    assert.equal((await fixture.getConfig()).usage.attempts, 1);
    const persisted = JSON.stringify([...fixture.memory.records]);
    assert.equal(persisted.includes('你好，世界！'), false);
    assert.equal(persisted.includes('Hello, world!'), false);
  });
  await check('Markdown structure guidance and protected code/link spans survive the service round trip', async () => {
    const text = '# 中文标题\n\n- **条目** 和 [普通链接](https://example.test/path_(value))\n\n~~~~js\nconst text = "中文不能改";\n~~~~';
    const fixture = createFixture({ upstream: (url, init) => {
      const body = JSON.parse(init.body);
      assert.match(body.messages[0].content, /Preserve Markdown structure/);
      const source = body.messages.at(-1).content;
      assert.doesNotMatch(source, /中文不能改/);
      assert.match(source, /\[普通链接\]\(\[RS_[a-f\d]{32}_\d+\]\)/);
      return Response.json({ choices: [{ message: { content: source.replace('中文标题', 'Translated heading').replace('条目', 'item').replace('普通链接', 'link') }, finish_reason: 'stop' }] });
    } });
    assert.equal((await fixture.save()).status, 200);
    const response = await fixture.translate({ text }); assert.equal(response.status, 200);
    assert.equal((await response.json()).text, text.replace('中文标题', 'Translated heading').replace('条目', 'item').replace('普通链接', 'link'));
    assert.equal((await fixture.getConfig()).usage.attempts, 1);
  });
  await check('automatic and single translation skip pure inline code and charge only for mixed prose', async () => {
    const fixture = createFixture({ upstream: (url, init) => {
      const input = JSON.parse(init.body).messages.at(-1).content;
      assert.match(input, /^前文 \[RS_[a-f\d]{32}_0\] 后文$/);
      return Response.json({ choices: [{ message: { content: input.replace('前文', 'Before').replace('后文', 'After') } }] });
    } });
    assert.equal((await fixture.save()).status, 200);
    let attempts = 0;
    for (const code of ['`a``中文`', '``a`中文``', '`  a``中文  `', '``  a`中文  ``']) {
      for (const automatic of [true, false]) {
        const methods = [], events = [];
        const client = createTranslationClient({
          fetcher: (path, init) => {
            methods.push(init.method);
            return fixture.invoke(path, { ...init, token: tokens.member });
          },
          update: (id, display) => events.push({ id, ...display }),
        });
        const send = text => automatic ? client.setLanguage('en', [{ id: 'sample', text }])
          : client.enqueue({ id: 'sample', text }, 'en');
        try {
          assert.equal(send(code), undefined);
          assert.deepEqual(events, []);
          assert.deepEqual(methods, []);
          assert.equal((await fixture.getConfig()).usage.attempts, attempts);
          send('前文 ' + code + ' 后文');
          await until(() => events.length === 2);
          assert.deepEqual(methods, ['GET', 'POST']);
          assert.deepEqual(events, [{ id: 'sample', state: 'pending' },
            { id: 'sample', state: 'translated', text: 'Before ' + code + ' After' }]);
          assert.equal((await fixture.getConfig()).usage.attempts, ++attempts);
          assert.equal(fixture.calls.length, attempts);
        } finally { client.dispose(); }
      }
    }
  });
  for (const disable of [false, true]) {
    await check(`parallel client and service isolate the old ${disable ? 'delayed response after disable' : 'conflict after model change'}`, async () => {
      const releaseOld = deferred(), releaseNew = deferred();
      const fixture = createFixture({ upstream: async (url, init) => {
        const old = JSON.parse(init.body).model === 'fixture-model';
        if (!disable) await (old ? releaseOld : releaseNew).promise;
        return Response.json({ choices: [{ message: { content: old ? 'Old' : 'New' } }] });
      } });
      const events = [], statuses = [];
      const client = createTranslationClient({
        fetcher: async (path, init) => {
          const response = await fixture.invoke(path, { ...init, token: tokens.member });
          if (init.method === 'POST') {
            statuses.push(response.status);
            if (disable && statuses.length === 1) await releaseOld.promise;
          }
          return response;
        },
        update: (id, display) => { if (display.state !== 'pending') events.push({ id, ...display }); },
      });
      try {
        assert.equal((await fixture.save({ baseUrl: root })).status, 200);
        client.enqueue({ id: 'A', text: '旧消息' }, 'en');
        await until(() => disable ? statuses.length === 1 : fixture.calls.length === 1);
        assert.equal((await fixture.save({ baseUrl: exact + 'a', apiKey: secondApiKey })).status, 400);
        assert.deepEqual(await metadata(fixture), { revision: 1, available: true });
        const saved = await fixture.save({ baseUrl: root + '/v1/', model: disable ? '' : 'second-model' });
        assert.equal((await saved.json()).revision, 2);
        assert.deepEqual(await metadata(fixture), { revision: 2, available: !disable });
        const b = { id: 'B', text: '新消息' };
        client.enqueue(b, 'en');
        await until(() => disable ? events.length === 1 : fixture.calls.length === 2);
        releaseOld.resolve();
        await until(() => events.some(event => event.id === 'A'));
        releaseNew.resolve();
        await until(() => events.length === 2);
        assert.deepEqual(events.find(event => event.id === 'A'), { id: 'A', state: 'failed' });
        assert.deepEqual(events.find(event => event.id === 'B'), disable ? { id: 'B', state: 'failed' }
          : { id: 'B', state: 'translated', text: 'New' });
        assert.deepEqual(statuses, disable ? [200] : [409, 200]);
        if (disable) assert.equal((await (await fixture.save({ model: 'second-model' })).json()).revision, 3);
        client.enqueue(b, 'en');
        await until(() => events.length === 3);
        assert.deepEqual(events.at(-1), { id: 'B', state: 'translated', text: 'New' });
        assert.equal((await fixture.getConfig()).usage.attempts, 2);
        assert.equal(fixture.calls.length, 2);
        assert.equal(fixture.service.pending, 0);
      } finally { releaseOld.resolve(); releaseNew.resolve(); client.dispose(); }
    });
  }
  await check('invalid language oversized text and client-supplied model are rejected before attempts', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    for (const body of [{ targetLanguage: 'fr' }, { text: 'a'.repeat(8193) }, { text: '你'.repeat(2800) }, { model: 'injected' }, { text: '' }]) {
      assert.equal((await fixture.translate(body)).status, 400);
    }
    assert.equal(fixture.calls.length, 0);
    assert.equal((await fixture.getConfig()).usage.attempts, 0);
  });
  await check('a valid 8KiB original survives JSON escaping beyond a 16KiB body', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    const text = '"'.repeat(8192);
    assert.equal(Buffer.byteLength(text), 8192);
    assert.ok(Buffer.byteLength(JSON.stringify({ revision: 1, targetLanguage: 'en', text })) > 16384);
    assert.equal((await fixture.translate({ text })).status, 200);
    assert.equal(fixture.calls.length, 1);
    assert.equal((await fixture.getConfig()).usage.attempts, 1);
  });
  await check('stale translation revisions are rejected without sending', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    assert.equal((await fixture.translate({ revision: 0 })).status, 409);
    assert.equal(fixture.calls.length, 0);
    assert.equal((await fixture.getConfig()).usage.attempts, 0);
  });
  await check('an in-flight old-model result is discarded after configuration changes', async () => {
    const started = deferred();
    const release = deferred();
    const fixture = createFixture({ upstream: async () => { started.resolve(); await release.promise; return Response.json({ choices: [{ message: { content: 'old model result' }, finish_reason: 'stop' }] }); } });
    assert.equal((await fixture.save()).status, 200);
    const pending = fixture.translate();
    await started.promise;
    assert.equal((await fixture.save({ model: 'second-model' })).status, 200);
    release.resolve();
    assert.equal((await pending).status, 409);
    assert.equal((await fixture.getConfig()).usage.attempts, 1);
  });
  await check('daily attempts are atomic under concurrency and survive model changes', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save({ dailyLimit: 1 })).status, 200);
    const responses = await Promise.all([fixture.translate(), fixture.translate()]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 429]);
    assert.equal(fixture.calls.length, 1);
    assert.equal((await fixture.save({ model: 'second-model' })).status, 200);
    assert.equal((await fixture.translate()).status, 429);
    assert.equal((await fixture.getConfig()).usage.attempts, 1);
  });
  await check('a pending attempt reserves the last daily slot', async () => {
    const started = deferred();
    const release = deferred();
    const fixture = createFixture({ upstream: async () => { started.resolve(); await release.promise; return Response.json({ choices: [{ message: { content: 'Hello!' }, finish_reason: 'stop' }] }); } });
    assert.equal((await fixture.save({ dailyLimit: 1 })).status, 200);
    const pending = fixture.translate();
    await started.promise;
    assert.equal((await fixture.translate()).status, 429);
    release.resolve();
    assert.equal((await pending).status, 200);
    assert.equal(fixture.calls.length, 1);
  });
  await check('six upstream slots bound concurrency and release after settlement', async () => {
    const allStarted = deferred();
    const release = deferred();
    let started = 0;
    const fixture = createFixture({ upstream: async () => {
      if (++started === 6) allStarted.resolve();
      await release.promise;
      return Response.json({ choices: [{ message: { content: 'Hello!' }, finish_reason: 'stop' }] });
    } });
    assert.equal((await fixture.save()).status, 200);
    const pending = Array.from({ length: 6 }, () => fixture.translate());
    await allStarted.promise;
    try {
      assert.equal((await fixture.translate()).status, 503);
      assert.equal((await fixture.getConfig()).usage.attempts, 6);
    } finally { release.resolve(); }
    assert.equal((await Promise.all(pending)).every(({ status }) => status === 200), true);
    assert.equal((await fixture.translate()).status, 200);
    assert.equal(fixture.calls.length, 7);
  });
  await check('daily quota resets at Singapore midnight without a settings write', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save({ dailyLimit: 1 })).status, 200);
    assert.equal((await fixture.translate()).status, 200);
    assert.equal((await fixture.translate()).status, 429);
    const previousDay = (await fixture.getConfig()).usage.day;
    fixture.setNow(Date.parse('2026-11-07T16:00:00Z'));
    assert.equal((await fixture.translate()).status, 200);
    const config = await fixture.getConfig();
    assert.equal(config.usage.attempts, 1);
    assert.notEqual(config.usage.day, previousDay);
  });
  await check('minute quota blocks excess attempts and resets in the next minute', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save({ minuteLimit: 1 })).status, 200);
    assert.equal((await fixture.translate()).status, 200);
    assert.equal((await fixture.translate()).status, 429);
    fixture.setNow(Date.parse('2026-11-07T16:01:00Z'));
    assert.equal((await fixture.translate()).status, 200);
    assert.equal(fixture.calls.length, 2);
  });
  for (const [status, expected] of [[429, 429], [401, 502], [403, 502], [500, 502]]) {
    await check(`upstream HTTP ${status} is counted once and returned without sensitive details`, async () => {
      const fixture = createFixture({ upstream: () => new Response(fixtureApiKey, { status }) });
      assert.equal((await fixture.save()).status, 200);
      const response = await fixture.translate();
      assert.equal(response.status, expected);
      assert.equal((await response.text()).includes(fixtureApiKey), false);
      assert.equal(fixture.calls.length, 1);
      assert.equal((await fixture.getConfig()).usage.attempts, 1);
    });
  }
  for (const [name, payload] of [
    ['missing choices', {}], ['empty content', { choices: [{ message: { content: '' } }] }],
    ['non-string content', { choices: [{ message: { content: [] } }] }],
    ['truncated completion', { choices: [{ message: { content: 'incomplete' }, finish_reason: 'length' }] }],
  ]) {
    await check(`invalid output ${name} fails safely after one attempt`, async () => {
      const fixture = createFixture({ upstream: () => Response.json(payload) });
      assert.equal((await fixture.save()).status, 200);
      assert.equal((await fixture.translate()).status, 502);
      assert.equal(fixture.calls.length, 1);
      assert.equal((await fixture.getConfig()).usage.attempts, 1);
    });
  }
  await check('cancellation before sending leaves quota and upstream untouched', async () => {
    const fixture = createFixture();
    assert.equal((await fixture.save()).status, 200);
    const controller = new AbortController();
    controller.abort();
    assert.equal((await fixture.translate({}, { signal: controller.signal })).status, 499);
    assert.equal(fixture.calls.length, 0);
    assert.equal((await fixture.getConfig()).usage.attempts, 0);
  });
  await check('cancellation after sending retains its attempt and does not retry', async () => {
    const started = deferred();
    const fixture = createFixture({ upstream: (url, init) => new Promise((resolve, reject) => {
      started.resolve();
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }) });
    assert.equal((await fixture.save()).status, 200);
    const controller = new AbortController();
    const pending = fixture.translate({}, { signal: controller.signal });
    await started.promise;
    controller.abort();
    assert.equal((await pending).status, 499);
    assert.equal(fixture.calls.length, 1);
    assert.equal((await fixture.getConfig()).usage.attempts, 1);
  });
} finally {
  await new Promise((resolve) => jwksServer.close(resolve));
  const report = { scope: 'real signed Access for tools; isolated GitHub repository permission responses for management; service module, serialized memory storage and model fixtures', results,
    passed: results.filter(({ passed }) => passed).length, failed: results.filter(({ passed }) => !passed).length };
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(`${outputDirectory}/service-report.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`${report.passed}/${results.length} service checks passed`);
  if (report.failed) process.exitCode = 1;
}
