import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import WebSocket from 'ws';
import { processIdentity } from './transfer-process-sampler-client.mjs';

// Exercise production Pages -> private DO routing and persisted configuration.
// External models/chat compatibility is covered by the explicitly separate
// upstream tests. This launcher never contacts a real model endpoint.
const outputDirectory = path.resolve('output/s064', `runtime-${process.pid}`);
await mkdir(outputDirectory, { recursive: false });
const stateDirectories = ['worker-state', 'pages-state'].map((name) => path.join(outputDirectory, name));
for (const directory of stateDirectories) await mkdir(directory);
const results = [];
const processes = [];
const sockets = new Set();
const ports = [];
const fixtureApiKey = 's064-runtime-isolated-key';
const replacementApiKey = 's064-runtime-isolated-replacement';
const rootKey = Buffer.alloc(32, 31).toString('base64');
const redactions = [fixtureApiKey, replacementApiKey, rootKey];
const report = { scope: 'local real workerd/Pages; signed tool JWT; production gateway/DO with isolated GitHub permission responses; no external model request',
  results, resources: { outputDirectory, stateDirectories, ports, processes: [] } };
const clean = (value) => redactions.reduce((text, secret) => text.replaceAll(secret, '[redacted-fixture]'), String(value));
const event = (target, name, timeoutMs = 10000) => once(target, name, { signal: AbortSignal.timeout(timeoutMs) });
let stage = 'setup';
const check = async (name, work) => {
  stage = name;
  await work();
  results.push({ name, passed: true });
  console.log(`PASS ${name}`);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  ports.push(port);
  return port;
};
const keys = await generateKeyPair('RS256', { extractable: true });
const forgedKeys = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(keys.publicKey), kid: 's064-runtime-fixture', alg: 'RS256', use: 'sig' };
const jwksServer = createServer((request, response) => {
  report.jwksRequests = (report.jwksRequests ?? 0) + 1;
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
ports.push(jwksServer.address().port);
const issuer = `http://127.0.0.1:${jwksServer.address().port}`;
const audience = 's064-runtime-fixture';
const sign = async (subject, key = keys.privateKey) => {
  const token = await new SignJWT({ iss: issuer, aud: audience, sub: subject, exp: Math.floor(Date.now() / 1000) + 900 })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).sign(key);
  redactions.push(token);
  return token;
};
const adminToken = await sign('admin');
const memberToken = await sign('member');
const forgedToken = await sign('admin', forgedKeys.privateKey);
const workerName = `s064-translation-${process.pid}`;
const workerConfigPath = path.join(outputDirectory, 'worker.local.json');
const upstreamFixturePath = path.join(outputDirectory, 'worker-upstream-fixture.mjs');
const env = { ACCESS_ISSUER: issuer, ACCESS_AUD: audience,
  TRANSLATION_KEYRING: JSON.stringify({ active: 'fixture-v1', keys: { 'fixture-v1': rootKey } }) };
const workerConfig = JSON.parse(await readFile('workers/transfer-room/wrangler.jsonc', 'utf8'));
workerConfig.name = workerName;
const githubFixturePath = path.join(outputDirectory, 'worker-github-fixture.mjs');
const productionModulePath = JSON.stringify(path.resolve('workers/transfer-room/index.mjs'));
await writeFile(githubFixturePath, `import { TransferRoom as ProductionTransferRoom } from ${productionModulePath};
export { default } from ${productionModulePath};
export class TransferRoom extends ProductionTransferRoom {
  constructor(ctx, env) {
    super(ctx, env);
    this.translation.githubFetcher = async (url, init) => {
      if (url !== 'https://api.github.com/repos/ruansilver/ruansilver') throw new Error('unexpected GitHub URL');
      if (init.headers.Authorization === ${JSON.stringify(`Bearer ${adminToken}`)}) return Response.json({ permissions: { push: true } });
      if (init.headers.Authorization === ${JSON.stringify(`Bearer ${memberToken}`)}) return Response.json({ permissions: { push: false } });
      return Response.json({}, { status: 401 });
    };
  }
}
`);
workerConfig.main = githubFixturePath;
workerConfig.vars = env;
await writeFile(workerConfigPath, JSON.stringify(workerConfig));

function start(name, args) {
  const child = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', BROWSER: 'none' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (data) => { log += data; });
  child.stderr.on('data', (data) => { log += data; });
  const item = { child, name, log: () => clean(log), identity: processIdentity(child.pid, name), stopped: false };
  processes.push(item);
  return item;
}
async function ready(url, runtime) {
  const deadlineAtMs = Date.now() + 45000;
  while (Date.now() < deadlineAtMs) {
    if (runtime.child.exitCode !== null || runtime.child.signalCode !== null) throw new Error(`Runtime ${runtime.name} exited before ready`);
    try { await fetch(url, { signal: AbortSignal.timeout(1000) }); return; } catch {}
    await wait(200);
  }
  throw new Error(`Runtime ${runtime.name} readiness timed out`);
}
async function stop(runtime) {
  if (!runtime || runtime.stopped) return;
  const exited = runtime.child.exitCode !== null || runtime.child.signalCode !== null ? Promise.resolve() : event(runtime.child, 'exit', 15000);
  try { process.kill(-runtime.child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  try { await exited; }
  catch (error) {
    try { process.kill(-runtime.child.pid, 'SIGKILL'); } catch {}
    await event(runtime.child, 'exit', 5000);
    throw error;
  }
  runtime.stopped = true;
  const identity = await runtime.identity;
  const current = await processIdentity(runtime.child.pid, runtime.name);
  assert.equal(current?.startTicks === identity?.startTicks, false, 'owned runtime root still exists after wait');
  report.resources.processes.push({ ...identity, exitCode: runtime.child.exitCode, signal: runtime.child.signalCode, exited: true });
}
async function startPair(suffix, runtimePorts) {
  const [workerPort, pagesPort, workerInspectorPort, pagesInspectorPort] = runtimePorts;
  const worker = start(`worker-${suffix}`, ['dev', '--local', '--config', workerConfigPath, '--ip', '127.0.0.1',
    '--port', String(workerPort), '--inspector-port', String(workerInspectorPort), '--persist-to', stateDirectories[0]]);
  const workerBase = `http://127.0.0.1:${workerPort}`;
  await ready(workerBase, worker);
  const pages = start(`pages-${suffix}`, ['pages', 'dev', 'dist', '--ip', '127.0.0.1', '--port', String(pagesPort),
    '--inspector-port', String(pagesInspectorPort), '--do', `TRANSFER_ROOM=TransferRoom@${workerName}`,
    '--binding', `ACCESS_ISSUER=${issuer}`, '--binding', `ACCESS_AUD=${audience}`, '--persist-to', stateDirectories[1]]);
  const base = `http://127.0.0.1:${pagesPort}`;
  await ready(base, pages);
  return { worker, pages, workerBase, base };
}
function request(base, pathname, { token = adminToken, method = 'GET', body, origin = base, signal } = {}) {
  const isAdmin = ['/api/transfer/admin/translation', '/api/transfer/admin/translation/models'].includes(pathname.split('?')[0]);
  const credential = isAdmin ? { Authorization: `Bearer ${token}` } : { 'Cf-Access-Jwt-Assertion': token };
  const headers = new Headers(token ? credential : {});
  if (origin !== null) headers.set('Origin', origin);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(`${base}${pathname}`, { method, headers, signal: signal ?? AbortSignal.timeout(10000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function joinAndLeave(base, roomCode) {
  const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/transfer/rooms/${roomCode}/ws`, {
    headers: { 'Cf-Access-Jwt-Assertion': memberToken, Origin: base }, handshakeTimeout: 10000,
  });
  sockets.add(socket);
  const messages = [];
  socket.on('message', (data) => { messages.push(JSON.parse(data.toString())); });
  socket.on('error', () => {});
  const frame = async (type) => {
    const deadlineAtMs = Date.now() + 10000;
    while (Date.now() < deadlineAtMs) {
      const index = messages.findIndex((message) => message.type === type);
      if (index !== -1) return messages.splice(index, 1)[0];
      if (socket.readyState === WebSocket.CLOSED) throw new Error(`Room socket closed before ${type}`);
      await wait(20);
    }
    throw new Error(`Room frame ${type} timed out`);
  };
  await frame('join-required');
  socket.send(JSON.stringify({ type: 'join' }));
  await frame('join-accepted');
  const closed = event(socket, 'close');
  socket.send(JSON.stringify({ type: 'leave' }));
  await closed;
  sockets.delete(socket);
}
function closedPort(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (closed) => { socket.destroy(); resolve({ port, closed }); };
    socket.once('connect', () => finish(false));
    socket.once('error', () => finish(true));
    socket.setTimeout(500, () => finish(false));
  });
}
function auditState() {
  const code = String.raw`
import hashlib, json, sqlite3, sys
from pathlib import Path
states=[]
for directory_name in sys.argv[1:]:
 directory=Path(directory_name).resolve()
 databases=[]
 for file in sorted(directory.rglob('*.sqlite')):
  tables=[]
  with sqlite3.connect(file.as_uri()+'?mode=ro',uri=True) as connection:
   for (table,) in connection.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
    quoted='"'+table.replace('"','""')+'"'
    rows=connection.execute('SELECT COUNT(*) FROM '+quoted).fetchone()[0]
    tables.append({'table':table,'rows':rows,'isKv': 'KV' in table.upper()})
  data=file.read_bytes()
  databases.append({'path':str(file),'sizeBytes':len(data),'sha256':hashlib.sha256(data).hexdigest(),'tables':tables})
 states.append({'path':str(directory),'databases':databases})
print(json.dumps(states))
`;
  return JSON.parse(execFileSync('python3', ['-c', code, ...stateDirectories], { encoding: 'utf8' }));
}

try {
  assert.ok((await readFile('dist/admin/translation.html', 'utf8')).includes('translation'), 'current translation static build is required');
  const runtimePorts = await Promise.all(Array.from({ length: 4 }, freePort));
  let pair = await startPair('initial', runtimePorts);
  const settingsPath = '/api/transfer/admin/translation';
  const boundary = 'https://api.example.com/' + 'a'.repeat(2021);
  const getSettings = async () => {
    const response = await request(pair.base, settingsPath);
    const body = await response.json();
    assert.equal(response.status, 200, `settings status ${response.status}, category ${body.error ?? 'none'}`);
    return body;
  };
  const save = (revision, changes = {}) => request(pair.base, settingsPath, { method: 'PUT', body: {
    revision, baseUrl: 'https://fixture.example.com/proxy/v1', apiKey: fixtureApiKey,
    model: 'fixture-model', dailyLimit: 1000, minuteLimit: 20, ...changes,
  } });
  await check('real Pages to private translation DO accepts GitHub Bearer without Access JWT', async () => {
    const settings = await getSettings();
    assert.equal(settings.revision, 0);
    assert.equal(settings.hasApiKey, false);
    assert.equal((await request(pair.base, settingsPath, { token: null })).status, 401);
    assert.equal((await request(pair.base, settingsPath, { token: memberToken })).status, 403);
    assert.equal((await request(pair.base, settingsPath, { token: forgedToken })).status, 401);
    const oldAccessOnly = await fetch(`${pair.base}${settingsPath}`, {
      headers: { 'Cf-Access-Jwt-Assertion': adminToken },
    });
    assert.equal(oldAccessOnly.status, 401);
    for (const pathname of ['/api/transfer/translation', '/api/transfer/admin/translation/extra']) {
      const githubOnly = await fetch(`${pair.base}${pathname}`, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.equal(githubOnly.status, 401);
    }
  });
  await check('saved connection is immediately re-readable without plaintext key', async () => {
    const response = await save(0);
    assert.equal(response.status, 200);
    const serialized = await response.text();
    assert.equal(serialized.includes(fixtureApiKey), false);
    const settings = await getSettings();
    assert.equal(settings.revision, 1);
    assert.equal(settings.hasApiKey, true);
    assert.equal(settings.model, 'fixture-model');
    assert.equal(settings.baseUrl, 'https://fixture.example.com/proxy/v1');
  });
  await check('ordinary users cannot mutate settings and public metadata is limited', async () => {
    assert.equal((await request(pair.base, settingsPath, { token: memberToken, method: 'PUT', body: {} })).status, 403);
    assert.equal((await request(pair.base, `${settingsPath}/models`, { token: memberToken, method: 'POST', body: { revision: 1 } })).status, 403);
    const response = await request(pair.base, '/api/transfer/translation', { token: memberToken });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { revision: 1, available: true });
  });
  await check('Origin query and optimistic revision checks survive gateway forwarding', async () => {
    assert.equal((await request(pair.base, settingsPath, { method: 'PUT', body: {}, origin: 'https://untrusted.example.com' })).status, 403);
    assert.equal((await request(pair.base, settingsPath, { method: 'PUT', body: {}, origin: null })).status, 403);
    assert.equal((await request(pair.base, `${settingsPath}?token=forbidden`)).status, 400);
    const responses = await Promise.all([save(1, { model: 'choice-a' }), save(1, { model: 'choice-b' })]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    assert.equal((await getSettings()).revision, 2);
  });
  await check('runtime connection and key replacement changes the saved generation', async () => {
    for (const baseUrl of [boundary + 'a', 'https://api.example.com/' + '中'.repeat(225)]) {
      const response = await save(2, { baseUrl, apiKey: replacementApiKey });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'translation-base-url-invalid' });
    }
    assert.equal((await save(2, { baseUrl: boundary, apiKey: replacementApiKey, model: 'replacement-model' })).status, 200);
    const settings = await getSettings();
    assert.equal(settings.revision, 3);
    assert.equal(settings.baseUrl, boundary + '/v1');
    assert.equal(settings.model, 'replacement-model');
    assert.equal(JSON.stringify(settings).includes(replacementApiKey), false);
  });
  await check('direct Worker entry remains closed and static routing stays intact', async () => {
    for (const route of [settingsPath, '/api/transfer/translation', '/api/transfer/rooms']) {
      assert.equal((await request(pair.workerBase, route)).status, 404);
    }
    for (const route of ['/', '/transfer/', '/admin/', '/admin/translation.html', '/admin/translation.js', '/admin/translation-base-url.js', '/admin/translation.css', '/admin/github-auth.js']) {
      assert.equal((await fetch(`${pair.base}${route}`)).status, 200, route);
    }
    const unknown = await fetch(`${pair.base}/s064-unknown-static-path`);
    assert.equal(unknown.status, 404);
    assert.equal(await unknown.text(), await readFile('dist/404.html', 'utf8'));
  });
  await check('room creation explicit leave and destruction preserve the translation namespace', async () => {
    const response = await request(pair.base, '/api/transfer/rooms', { token: memberToken, method: 'POST' });
    assert.equal(response.status, 201);
    const { roomCode } = await response.json();
    await joinAndLeave(pair.base, roomCode);
    const deadlineAtMs = Date.now() + 5000;
    let status;
    do {
      status = (await request(pair.base, `/api/transfer/rooms/${roomCode}/ws`, { token: memberToken })).status;
      if (status === 410) break;
      await wait(50);
    } while (Date.now() < deadlineAtMs);
    assert.equal(status, 410);
    assert.equal((await getSettings()).revision, 3);
    report.roomLifecycle = { joined: true, explicitLeave: true, destroyed: true, configurationRevisionAfterDestroy: 3 };
  });
  await check('persisted ciphertext survives a full local Worker and Pages restart', async () => {
    await stop(pair.pages);
    await stop(pair.worker);
    pair = await startPair('restart', runtimePorts);
    const settings = await getSettings();
    assert.equal(settings.revision, 3);
    assert.equal(settings.baseUrl, boundary + '/v1');
    assert.equal(settings.hasApiKey, true);
    assert.equal((await save(3, { baseUrl: boundary, apiKey: undefined, model: 'after-restart' })).status, 200);
    assert.equal((await getSettings()).revision, 4);
    report.restart = { persistedRevision: 3, decryptAndResealRevision: 4 };
  });
  await check('client-cancelled Pages POST attempts retain quota and release within the hard deadline', async () => {
    await stop(pair.pages);
    await stop(pair.worker);
    const productionModule = JSON.stringify(githubFixturePath);
    await writeFile(upstreamFixturePath, `import { TransferRoom as ProductionTransferRoom } from ${productionModule};
export { default } from ${productionModule};
export class TransferRoom extends ProductionTransferRoom {
  constructor(ctx, env) {
    super(ctx, env);
    this.translation.fetcher = async (url, init) => {
      if (url === ${JSON.stringify(boundary + '/v1/models')}) return Response.json({ data: [{ id: 'after-restart' }] });
      if (url !== ${JSON.stringify(boundary + '/v1/chat/completions')}) throw new Error('unexpected translation URL');
      const text = JSON.parse(init.body).messages.at(-1).content;
      if (text !== 'cancel-runtime') return Response.json({ choices: [{ message: { content: 'Hello!' }, finish_reason: 'stop' }] });
      return new Promise((resolve, reject) => {
        if (init.signal.aborted) reject(init.signal.reason);
        else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    };
  }
}
`);
    workerConfig.main = upstreamFixturePath;
    await writeFile(workerConfigPath, JSON.stringify(workerConfig));
    pair = await startPair('cancellation-fixture', runtimePorts);
    const controllers = Array.from({ length: 6 }, () => new AbortController());
    const pending = controllers.map((controller) => request(pair.base, '/api/transfer/translate', {
      token: memberToken, method: 'POST', signal: controller.signal,
      body: { revision: 4, targetLanguage: 'en', text: 'cancel-runtime' },
    }).then((response) => ({ status: response.status }), (error) => ({ errorName: error.name })));
    try {
      const startedDeadlineAtMs = Date.now() + 5000;
      let attempts;
      do {
        attempts = (await getSettings()).usage.attempts;
        if (attempts === 6) break;
        await wait(25);
      } while (Date.now() < startedDeadlineAtMs);
      assert.equal(attempts, 6);
      const abortedAtMs = Date.now();
      controllers.forEach((controller) => controller.abort());
      assert.equal((await Promise.all(pending)).every(({ errorName }) => errorName === 'AbortError'), true);
      let response;
      const releaseDeadlineAtMs = Date.now() + 23000;
      do {
        response = await request(pair.base, '/api/transfer/translate', { token: memberToken, method: 'POST',
          body: { revision: 4, targetLanguage: 'en', text: 'healthy-runtime' } });
        if (response.status !== 503) break;
        await response.arrayBuffer();
        await wait(250);
      } while (Date.now() < releaseDeadlineAtMs);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { revision: 4, text: 'Hello!' });
      assert.equal((await getSettings()).usage.attempts, 7);
      const healthyReturnedAfterAbortMs = Date.now() - abortedAtMs;
      report.cancellation = { injectedLayer: 'fetcher on subclass of production TransferRoom in a separate local runtime',
        blockedRequests: 6, finalAttempts: 7, healthyReturnedAfterAbortMs,
        productionUpstreamTimeoutMs: 20000, releasedBeforeTimeout: healthyReturnedAfterAbortMs < 19000,
        knownLimit: healthyReturnedAfterAbortMs < 19000 ? null
          : 'Local Wrangler/Miniflare HTTP client disconnect did not reach Worker Request.signal. The 20-second upstream deadline released the slots. Cloud disconnect propagation remains unverified.',
        diagnosticPath: 'output/s064/request-signal-diagnostic.json',
        originalFiveSecondFailurePath: 'output/s064/runtime-334830/report.json' };
    } finally {
      controllers.forEach((controller) => controller.abort());
      await Promise.all(pending);
    }
  });
  await check('the boundary connection lists models after restart and clearing the model publishes a disabled revision', async () => {
    const response = await request(pair.base, settingsPath + '/models', { method: 'POST', body: { revision: 4 } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { revision: 4, models: ['after-restart'] });
    assert.equal((await save(4, { baseUrl: boundary, model: '', apiKey: undefined })).status, 200);
    const metadata = await request(pair.base, '/api/transfer/translation', { token: memberToken });
    assert.deepEqual(await metadata.json(), { revision: 5, available: false });
    assert.equal((await getSettings()).usage.attempts, 8);
  });
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = { stage, name: error.name, message: clean(error.message) };
  console.error(`Translation runtime failed at ${stage} (${error.name})`);
  process.exitCode = 1;
} finally {
  for (const socket of sockets) socket.terminate();
  const cleanupErrors = [];
  for (const item of [...processes].reverse()) {
    try { await stop(item); } catch (error) { cleanupErrors.push({ stage: item.name, message: clean(error.message) }); }
    await writeFile(path.join(outputDirectory, `${item.name}.log`), item.log());
  }
  await new Promise((resolve) => jwksServer.close(resolve));
  report.resources.portChecks = await Promise.all(ports.map(closedPort));
  try {
    report.resources.states = auditState();
    await writeFile(path.join(outputDirectory, 'state-before-delete.json'), `${JSON.stringify(report.resources.states, null, 2)}\n`);
    for (const directory of stateDirectories) await rm(directory, { recursive: true });
    report.resources.stateRemoved = true;
  } catch (error) { cleanupErrors.push({ stage: 'state-audit', message: clean(error.message) }); }
  await rm(workerConfigPath, { force: true });
  await rm(upstreamFixturePath, { force: true });
  report.resources.cleanupErrors = cleanupErrors;
  report.resources.closed = cleanupErrors.length === 0 && report.resources.portChecks.every(({ closed }) => closed);
  if (!report.resources.closed) { report.passed = false; process.exitCode = 1; }
  await writeFile(path.join(outputDirectory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`TRANSLATION_RUNTIME_RESULT ${JSON.stringify({ passed: report.passed, checks: results.length, reportPath: path.join(outputDirectory, 'report.json'), resourcesClosed: report.resources.closed })}`);
}
