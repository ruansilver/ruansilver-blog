import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import WebSocket from 'ws';
import { verifyAccess } from '../../server/transfer/access.mjs';
import { transferGateway } from '../../server/transfer/gateway.mjs';

const out = path.resolve('output/s017-gateway');
await mkdir(out, { recursive: true });
const results = [];
const processes = [];
const sockets = new Set();
const report = { results, cloud: { status: 'not-verified', reason: 'Local suite does not exercise Cloudflare Access or a cloud deployment.' } };
const event = (target, name, timeout = 10000) => once(target, name, { signal: AbortSignal.timeout(timeout) });
const check = async (name, work) => {
  await work();
  results.push({ name, passed: true });
  console.log(`PASS ${name}`);
};
const keys = await generateKeyPair('RS256', { extractable: true });
const other = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(keys.publicKey), kid: 's017-fixture', alg: 'RS256', use: 'sig' };
let jwksStatus = 200;
let jwksBody = { keys: [jwk] };
const jwks = createServer((request, response) => {
  response.writeHead(jwksStatus, { 'content-type': 'application/json' });
  response.end(JSON.stringify(jwksBody));
});
await new Promise((resolve) => jwks.listen(0, '127.0.0.1', resolve));
const issuer = `http://127.0.0.1:${jwks.address().port}`;
const env = { ACCESS_ISSUER: issuer, ACCESS_AUD: 's017-isolated-fixture' };
const signed = (claims = {}, options = {}) => new SignJWT({
  iss: issuer, aud: env.ACCESS_AUD, sub: 'fixture-a', exp: Math.floor(Date.now() / 1000) + 300, ...claims,
}).setProtectedHeader({ alg: 'RS256', kid: 's017-fixture', ...options.header }).sign(options.key ?? keys.privateKey);
const request = (token, url = 'http://127.0.0.1/api/transfer/probe', extra = {}) => new Request(url, {
  headers: { ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}), ...extra },
});
async function denied(token, status, config = env, url) {
  await assert.rejects(verifyAccess(request(token, url), config), (error) => error.status === status);
}
const freePort = async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
};
function start(name, args) {
  const child = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', BROWSER: 'none' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (data) => { log += data; });
  child.stderr.on('data', (data) => { log += data; });
  processes.push({ child, name, log: () => log });
  return child;
}
async function ready(url, child) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Runtime exited before ready (${child.exitCode})`);
    try { await fetch(url, { signal: AbortSignal.timeout(1000) }); return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Runtime readiness timeout');
}
function connect(base, token, extra = {}) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.terminate(); reject(new Error('WebSocket first-frame timeout')); }, 10000);
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/transfer/ws`, {
      headers: { ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}), ...extra }, handshakeTimeout: 10000,
    });
    sockets.add(socket);
    socket.on('error', () => { clearTimeout(timeout); reject(new Error('WebSocket connection failed')); });
    socket.on('close', () => sockets.delete(socket));
    socket.on('unexpected-response', (_, response) => { clearTimeout(timeout); response.resume(); resolve({ status: response.statusCode }); socket.terminate(); });
    socket.once('message', (data) => { clearTimeout(timeout); resolve({ status: 101, socket, message: JSON.parse(data.toString()) }); });
  });
}
async function waitForCount(base, token, count) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const response = await fetch(`${base}/api/transfer/probe`, { headers: { 'Cf-Access-Jwt-Assertion': token } });
    if (response.ok && (await response.json()).connections === count) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Connection cleanup did not reach ${count}`);
}

try {
  const token = await signed();
  await check('missing production configuration fails closed', () => denied(token, 503, {}));
  await check('local fixture issuer rejected on public origin', () => denied(token, 503, env, 'https://ruansilver.com/api/transfer/probe'));
  await check('missing token and self-reported identity rejected', () => denied(null, 401));
  await check('JWKS outage fails closed', async () => { jwksStatus = 503; await denied(token, 503); jwksStatus = 200; });
  await check('invalid JWKS fails closed', async () => { jwksBody = { bad: true }; await denied(token, 503); jwksBody = { keys: [jwk] }; });
  await check('real RS256 signature and trusted identity', async () => assert.equal((await verifyAccess(request(token), env)).sub, 'fixture-a'));
  for (const [name, claims] of [
    ['wrong issuer', { iss: 'https://untrusted.invalid' }], ['wrong audience', { aud: 'wrong' }],
    ['expired', { exp: Math.floor(Date.now() / 1000) - 1 }], ['empty subject', { sub: '' }],
    ['blank subject', { sub: '   ' }], ['missing expiry', { exp: undefined }],
    ['future nbf', { nbf: Math.floor(Date.now() / 1000) + 300 }],
  ]) await check(name, async () => denied(await signed(claims), 401));
  await check('malformed JWT is unauthorized, separate from JWKS failure', async () => denied('not-a-signed-jwt', 401));
  await check('forged signature', async () => denied(await signed({}, { key: other.privateKey }), 401));
  await check('unknown signing key', async () => denied(await signed({}, { header: { kid: 'unknown' } }), 401));
  await check('JWT cannot select remote key URL', async () => denied(await signed({}, { header: { jku: 'https://untrusted.invalid/keys' } }), 401));
  await check('algorithm confusion and oversized token', async () => {
    const hs = await new SignJWT({ sub: 'fixture-a' }).setProtectedHeader({ alg: 'HS256', kid: 's017-fixture' }).sign(new Uint8Array(32));
    await denied(hs, 401); await denied('a'.repeat(8193), 401);
  });
  await check('missing DO binding fails closed', async () => assert.equal((await transferGateway(request(token), env)).status, 503));

  const workerPort = await freePort();
  const pagesPort = await freePort();
  const workerInspector = await freePort();
  const pagesInspector = await freePort();
  const name = `s017-probe-${process.pid}`;
  const config = JSON.parse(await readFile('workers/transfer-room/wrangler.jsonc', 'utf8'));
  config.name = name;
  config.main = path.resolve('workers/transfer-room/index.mjs');
  config.vars = env;
  const configPath = path.join(out, 'worker.local.json');
  await writeFile(configPath, JSON.stringify(config));
  const worker = start('worker', ['dev', '--config', configPath, '--ip', '127.0.0.1', '--port', String(workerPort), '--inspector-port', String(workerInspector), '--persist-to', path.join(out, 'worker-state')]);
  const workerBase = `http://127.0.0.1:${workerPort}`;
  await ready(workerBase, worker);
  const pages = start('pages', ['pages', 'dev', 'dist', '--ip', '127.0.0.1', '--port', String(pagesPort), '--inspector-port', String(pagesInspector), '--do', `TRANSFER_ROOM=TransferRoom@${name}`, '--binding', `ACCESS_ISSUER=${issuer}`, '--binding', `ACCESS_AUD=${env.ACCESS_AUD}`, '--persist-to', path.join(out, 'pages-state')]);
  const base = `http://127.0.0.1:${pagesPort}`;
  await ready(base, pages);
  const headers = { 'Cf-Access-Jwt-Assertion': token };
  await check('real Pages to DO HTTP binding', async () => {
    const response = await fetch(`${base}/api/transfer/probe`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { service: 'transfer-probe', authenticated: true, connections: 0 });
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });
  await check('real runtime anonymous/forged HTTP and WS denied', async () => {
    assert.equal((await fetch(`${base}/api/transfer/probe`, { headers: { 'X-Transfer-Subject': 'forged' } })).status, 401);
    const forged = await signed({}, { key: other.privateKey });
    assert.equal((await fetch(`${base}/api/transfer/probe`, { headers: { 'Cf-Access-Jwt-Assertion': forged } })).status, 401);
    assert.equal((await connect(base)).status, 401);
    assert.equal((await connect(base, forged)).status, 401);
  });
  await check('API parent and descendants use authenticated Functions', async () => {
    for (const route of ['/api/transfer', '/api/transfer/', '/api/transfer/unknown']) {
      assert.equal((await fetch(`${base}${route}`)).status, 401);
      assert.equal((await fetch(`${base}${route}`, { headers })).status, 404);
    }
  });
  await check('public Worker cannot proxy forged or valid identities', async () => {
    assert.equal((await fetch(`${workerBase}/api/transfer/probe`, { headers: { ...headers, 'X-Transfer-Subject': 'forged' } })).status, 404);
    assert.equal((await connect(workerBase, token, { 'X-Transfer-Subject': 'forged' })).status, 404);
  });
  await check('cross-origin websocket and token query rejected', async () => {
    assert.equal((await connect(base, token, { Origin: 'https://untrusted.invalid' })).status, 403);
    assert.equal((await fetch(`${base}/api/transfer/ws?token=fixture`, { headers })).status, 400);
  });
  await check('static blog/admin/transfer and real 404 preserved', async () => {
    for (const route of ['/', '/about/', '/transfer', '/transfer/', '/admin/', '/admin/config.yml', '/clock/', '/focus/', '/rss.xml', '/pagefind/pagefind.js']) {
      assert.equal((await fetch(`${base}${route}`)).status, 200, route);
    }
    const notFound = await readFile('dist/404.html', 'utf8');
    for (const route of ['/s017-unknown', '/api/transfer-other', '/api/keystatic']) {
      const response = await fetch(`${base}${route}`);
      assert.equal(response.status, 404, route);
      assert.equal(await response.text(), notFound);
    }
  });
  await check('real authorized websocket 101, ping/pong, release', async () => {
    const connected = await connect(base, token, { Origin: base });
    assert.equal(connected.status, 101);
    assert.deepEqual(connected.message, { type: 'probe-ready' });
    const pong = event(connected.socket, 'message');
    connected.socket.send('{"type":"ping"}');
    assert.equal((await pong)[0].toString(), '{"type":"pong"}');
    connected.socket.close(1000);
    await event(connected.socket, 'close');
    await waitForCount(base, token, 0);
  });
  await check('per-subject connection cap and release', async () => {
    const attempts = await Promise.all(Array.from({ length: 3 }, () => connect(base, token)));
    assert.equal(attempts.filter((result) => result.status === 429).length, 1);
    const [a, b] = attempts.filter((result) => result.status === 101);
    assert.ok(a && b);
    a.socket.close(); b.socket.close();
    await Promise.all([event(a.socket, 'close'), event(b.socket, 'close')]);
    await waitForCount(base, await signed({ sub: 'fixture-observer' }), 0);
  });
  await check('bounded text/binary/unsupported payload and frequency', async () => {
    for (const [sub, message, code] of [
      ['size', 'x'.repeat(1025), 1009], ['binary', Buffer.from([1]), 1003], ['unsupported', '{"type":"file"}', 1008],
    ]) {
      const { socket } = await connect(base, await signed({ sub }));
      const closed = event(socket, 'close'); socket.send(message);
      assert.equal((await closed)[0], code);
      console.log(`PASS payload policy ${sub}`);
    }
    const { socket } = await connect(base, await signed({ sub: 'frequency' }));
    const closed = event(socket, 'close');
    const started = Date.now(); let replies = 0;
    socket.on('message', () => { replies++; report.frequency = { replies, elapsedMs: Date.now() - started }; });
    for (let i = 0; i < 100; i++) socket.send('{"type":"ping"}');
    assert.equal((await closed)[0], 1008);
  });
  await check('total probe connection cap', async () => {
    const attempts = await Promise.all(Array.from({ length: 17 }, async (_, i) => connect(base, await signed({ sub: `cap-${i}` }))));
    assert.equal(attempts.filter((result) => result.status === 101).length, 16);
    assert.equal(attempts.filter((result) => result.status === 429).length, 1);
    const opened = attempts.filter((result) => result.socket).map((result) => result.socket);
    await Promise.all(opened.map(async (socket) => { const closed = event(socket, 'close'); socket.close(); await closed; }));
    await waitForCount(base, await signed({ sub: 'after-cap' }), 0);
  });
  await check('HTTP request frequency limited', async () => {
    const rateHeaders = { 'Cf-Access-Jwt-Assertion': await signed({ sub: 'http-rate' }) };
    const started = Date.now();
    const statuses = await Promise.all(Array.from({ length: 21 }, async () => (await fetch(`${base}/api/transfer/probe`, { headers: rateHeaders })).status));
    report.httpFrequency = { elapsedMs: Date.now() - started, statuses };
    assert.equal(statuses.filter((status) => status === 200).length, 20);
    assert.equal(statuses.filter((status) => status === 429).length, 1);
  });
  await check('concurrent different expiries closed in order by DO alarm', async () => {
    const now = Math.floor(Date.now() / 1000);
    const [early, late] = await Promise.all([
      connect(base, await signed({ sub: 'alarm-early', exp: now + 12 })),
      connect(base, await signed({ sub: 'alarm-late', exp: now + 35 })),
    ]);
    assert.equal(early.status, 101); assert.equal(late.status, 101);
    report.alarm = { issuedAt: now * 1000, acceptedAt: Date.now() };
    early.socket.on('close', (code) => { report.alarm.early = { code, receivedAt: Date.now() }; });
    late.socket.on('close', (code) => { report.alarm.late = { code, receivedAt: Date.now() }; });
    const earlyClosed = event(early.socket, 'close', 40000); const lateClosed = event(late.socket, 'close', 45000);
    assert.equal((await earlyClosed)[0], 1008);
    assert.equal(late.socket.readyState, WebSocket.OPEN);
    const pong = event(late.socket, 'message'); late.socket.send('{"type":"ping"}');
    assert.equal((await pong)[0].toString(), '{"type":"pong"}');
    assert.equal((await lateClosed)[0], 1008);
    await waitForCount(base, await signed({ sub: 'alarm-observer' }), 0);
  });
  await check('unavailable DO runtime fails closed', async () => {
    process.kill(-worker.pid, 'SIGTERM');
    await event(worker, 'exit');
    const response = await fetch(`${base}/api/transfer/probe`, { headers, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 503);
  });
  report.passed = true;
} catch (error) {
  report.passed = false;
  // Assertions never contain tokens; do not dump requests or signed fixtures.
  report.failure = { name: error.name, message: error.message, stack: error.stack };
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const socket of sockets) socket.terminate();
  for (const { child } of processes) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
  await Promise.all(processes.map(({ child }) => child.exitCode === null ? once(child, 'exit') : undefined));
  for (const item of processes) await writeFile(path.join(out, `${item.name}.log`), item.log());
  await new Promise((resolve) => jwks.close(resolve));
  await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}
