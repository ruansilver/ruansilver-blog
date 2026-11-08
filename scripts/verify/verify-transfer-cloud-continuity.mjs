import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeJwt } from 'jose';
import { verifyAccess } from '../../server/transfer/access.mjs';
import { verifyFileProductNativeBrowser } from './transfer-file-product-native-browser.mjs';

const base = 'https://transfer-preview.ruansilver.com';
const issuer = 'https://abci-lab.cloudflareaccess.com';
const audience = 'c5313586e85a26f476c5d85bf1c77c2366ff8242a1baeee4222d8b14431de474';
const out = path.resolve('output/transfer-rooms', `run-${process.pid}`);
await mkdir(out, { recursive: false });
console.log('CLOUD CONTINUITY RUN', out);

process.env.TRANSFER_FILE_MEASUREMENT_BYTES ??= '1073741824';
process.env.TRANSFER_FILE_MEASUREMENT_WRITE_DELAY_MS ??= '1000';
process.env.TRANSFER_FILE_MEASUREMENT_BUDGET_MS ??= '5400000';
process.env.TRANSFER_FILE_MEASUREMENT_TEXT_INTERVAL_MS ??= '10000';
const boundaryObservationMs = Math.max(20000, Number(process.env.TRANSFER_FILE_MEASUREMENT_TEXT_INTERVAL_MS) + 5000);

async function credential(file) {
  const token = (await readFile(file, 'utf8')).trim();
  const verified = await verifyAccess(new Request(base, {
    headers: { 'Cf-Access-Jwt-Assertion': token },
  }), { ACCESS_ISSUER: issuer, ACCESS_AUD: audience });
  const claims = decodeJwt(token);
  assert.equal(claims.sub, verified.sub);
  return { token, claims };
}

const initial = await credential('output/s010/private/access-short-token.txt');
const renewed = await credential('output/s010/private/access-renewed-token.txt');
assert.equal(initial.claims.sub, renewed.claims.sub);
assert.equal(initial.claims.exp - initial.claims.iat, 900);
assert.equal(renewed.claims.exp - renewed.claims.iat, 86400);
assert.ok(initial.claims.exp * 1000 - Date.now() > 420000);
assert.ok(renewed.claims.exp * 1000 - Date.now() > Number(process.env.TRANSFER_FILE_MEASUREMENT_BUDGET_MS));

const clients = [];
const report = {
  base, issuer, audience, startedAtMs: Date.now(),
  authentication: 'Cloudflare-issued application JWTs delivered by the official CLI and verified with the existing origin verifier.',
  updateMethod: 'Replace each owned context application cookie, close its room socket, then observe automatic resume and the later natural lease rotation.',
  subjectSha256: createHash('sha256').update(initial.claims.sub).digest('hex'),
  initial: { iat: initial.claims.iat, exp: initial.claims.exp },
  renewed: { iat: renewed.claims.iat, exp: renewed.claims.exp },
  milestones: [], acceptances: [], errors: [],
};
let nativeOutcome;
const observationLifetime = new AbortController();
const pause = durationMs => delay(durationMs, undefined, { signal: observationLifetime.signal });

async function save() {
  await writeFile(path.join(out, 'cloud-continuity.json'), `${JSON.stringify(report, null, 2)}\n`);
}

function cookie(token) {
  return { name: 'CF_Authorization', value: token, url: `${base}/`, httpOnly: true, secure: true, sameSite: 'Lax' };
}

async function snapshot() {
  return Promise.all(clients.map(async ({ page, clientAlias }) => ({ clientAlias, ...await page.evaluate(() => {
    const state = window.__nativeProduct;
    const baseline = window.__cloudContinuityBaseline;
    const measurement = state.snapshot();
    return {
      atMs: Date.now(), memberId: state.memberId, transferId: state.direction.transferId,
      sameMember: state.memberId === baseline.memberId,
      sameDirection: state.direction === baseline.direction,
      sameTransferId: state.direction.transferId === baseline.transferId,
      samePcs: state.pcs.length === baseline.pcs.length && state.pcs.every((pc, index) => pc === baseline.pcs[index]),
      sameChannels: state.channels.length === baseline.channels.length && state.channels.every((channel, index) => channel === baseline.channels[index]),
      pcsConnected: baseline.pcs.every(pc => pc.connectionState === 'connected'),
      channelsOpen: baseline.channels.every(channel => channel.readyState === 'open'),
      writtenBytes: measurement.direction.writtenBytes,
      actualWrittenBytes: measurement.calls[0]?.actualWrittenBytes ?? null,
      productWrittenBytes: measurement.calls[0]?.productWrittenBytes ?? null,
      activeTextAcknowledged: measurement.text.activeAcknowledged,
      textSent: measurement.text.sent, textAcknowledged: measurement.text.acknowledged,
      socketClosures: window.__cloudSocketObservation.closed,
      socketCloseRequests: window.__cloudSocketObservation.requested,
      socketClosureOverflow: window.__cloudSocketObservation.overflow,
    };
  }) })));
}

function assertHealthy(samples) {
  for (const sample of samples) {
    for (const key of ['sameMember', 'sameDirection', 'sameTransferId', 'samePcs', 'sameChannels', 'pcsConnected', 'channelsOpen']) {
      assert.equal(sample[key], true, `${sample.clientAlias} ${key}`);
    }
    assert.equal(sample.socketClosureOverflow, false);
  }
}

async function sampleBoundary(name) {
  const before = await snapshot();
  assertHealthy(before);
  await pause(boundaryObservationMs);
  const after = await snapshot();
  assertHealthy(after);
  for (let index = 0; index < before.length; index++) {
    assert.ok(after[index].writtenBytes > before[index].writtenBytes);
    assert.ok(after[index].writtenBytes < Number(process.env.TRANSFER_FILE_MEASUREMENT_BYTES));
    assert.ok(after[index].activeTextAcknowledged > before[index].activeTextAcknowledged);
    if (before[index].actualWrittenBytes !== null) {
      assert.ok(after[index].actualWrittenBytes > before[index].actualWrittenBytes);
      assert.ok(after[index].productWrittenBytes > before[index].productWrittenBytes);
    }
  }
  report.milestones.push({ name, before, after });
  await save();
  console.log('PASS CLOUD CONTINUITY', name);
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (nativeOutcome) throw new Error(`Native experiment ended before ${label}`);
    assert.ok(Date.now() < deadline, `Timeout waiting for ${label}`);
    await pause(1000);
  }
}

async function hasWrittenProgress({ page }) {
  if (!page) return false;
  try {
    return await page.evaluate(() => Boolean(window.__nativeProduct?.direction?.writtenBytes > 0));
  } catch (error) {
    if (error.message.includes('Execution context was destroyed')) return false;
    throw error;
  }
}

async function observeContinuity() {
  await waitUntil(async () => clients.length === 2 && (await Promise.all(clients.map(hasWrittenProgress))).every(Boolean),
  180000, 'initial written progress');
  for (const { page, clientAlias } of clients) {
    await page.evaluate(() => {
      const state = window.__nativeProduct;
      window.__cloudContinuityBaseline = { memberId: state.memberId, direction: state.direction,
        transferId: state.direction.transferId, pcs: [...state.pcs], channels: [...state.channels] };
    });
    const accepted = report.acceptances.find(entry => entry.clientAlias === clientAlias);
    assert.ok(accepted);
    assert.equal(accepted.authorizationExpiresAtMs, initial.claims.exp * 1000);
  }
  report.activeStartedAtMs = Date.now();
  assert.ok(initial.claims.exp * 1000 - report.activeStartedAtMs > 210000);
  await sampleBoundary('initial-active-transfer');
  await pause(Math.max(0, report.activeStartedAtMs + 120000 - Date.now()));
  report.cookieUpdatedAtMs = Date.now();
  for (const { context, page } of clients) {
    await context.addCookies([cookie(renewed.token)]);
    await page.evaluate(() => {
      const socket = window.__nativeProduct.sockets.findLast(candidate => candidate.readyState === WebSocket.OPEN);
      if (!socket) throw new Error('Room socket missing before credential update');
      socket.close(4000, 'verify-resume-continuity');
    });
  }
  await waitUntil(() => clients.every(({ clientAlias }) => report.acceptances.some(entry =>
    entry.clientAlias === clientAlias && entry.observedAtMs >= report.cookieUpdatedAtMs
    && entry.authorizationExpiresAtMs > initial.claims.exp * 1000)), 60000, 'new credential acceptance');
  const updated = clients.map(({ clientAlias }) => report.acceptances.find(entry =>
    entry.clientAlias === clientAlias && entry.observedAtMs >= report.cookieUpdatedAtMs));
  for (const accepted of updated) {
    assert.ok(Math.abs(accepted.authorizationExpiresAtMs - accepted.observedAtMs - 3600000) < 30000);
  }
  report.originalRenewedLeaseExpiresAtMs = Math.max(...updated.map(entry => entry.authorizationExpiresAtMs));
  await sampleBoundary('real-credential-update-accepted');
  const pending = [
    { name: 'old-cloud-claims-expired', atMs: initial.claims.exp * 1000 },
    { name: 'original-one-hour-lease-expired', atMs: report.originalRenewedLeaseExpiresAtMs },
  ];
  while (pending.length) {
    assert.equal(report.acceptanceOverflow, undefined);
    const samples = await snapshot();
    assertHealthy(samples);
    await appendFile(path.join(out, 'cloud-continuity-progress.jsonl'), `${JSON.stringify({ atMs: Date.now(), samples })}\n`);
    if (Date.now() >= pending[0].atMs) {
      const boundary = pending.shift();
      await sampleBoundary(boundary.name);
    } else await pause(10000);
    if (nativeOutcome) throw new Error('Native experiment completed before continuity boundaries');
  }
  for (const { clientAlias } of clients) {
    const lastSamples = report.milestones.at(-1).after;
    const last = lastSamples.find(sample => sample.clientAlias === clientAlias);
    assert.ok(report.acceptances.some(entry => entry.clientAlias === clientAlias
      && entry.observedAtMs >= report.originalRenewedLeaseExpiresAtMs - 60000
      && entry.observedAtMs <= report.originalRenewedLeaseExpiresAtMs + 60000
      && entry.authorizationExpiresAtMs > report.originalRenewedLeaseExpiresAtMs
      && last.socketCloseRequests.some(requested => requested.code === 1000 && requested.reason === 'signaling-rotation'
        && requested.atMs <= entry.observedAtMs && entry.observedAtMs - requested.atMs < 60000
        && last.socketClosures.some(closed => closed.socketGeneration === requested.socketGeneration
          && (closed.code === 1000 || closed.code === 1011 && closed.reason === 'connection-closed')
          && closed.atMs >= requested.atMs && closed.atMs <= entry.observedAtMs))));
  }
}

const nativePromise = verifyFileProductNativeBrowser({ base, signed: async () => initial.token, out,
  scenario: 'v2-measurement', allowAuthorizationRefresh: true,
  configureContext: async (context, { clientAlias }) => {
    await context.setExtraHTTPHeaders({});
    await context.addCookies([cookie(initial.token)]);
    await context.addInitScript(() => {
      const observation = window.__cloudSocketObservation = { closed: [], requested: [], overflow: false };
      const NativeWebSocket = window.WebSocket;
      let generation = 0;
      const generations = new WeakMap();
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          super(...args);
          const socketGeneration = ++generation;
          generations.set(this, socketGeneration);
          this.addEventListener('close', event => {
            if (observation.closed.length >= 32) { observation.overflow = true; return; }
            observation.closed.push({ socketGeneration, atMs: Date.now(), code: event.code, reason: event.reason });
          });
        }
        close(code, reason) {
          if (observation.requested.length >= 32) observation.overflow = true;
          else observation.requested.push({ socketGeneration: generations.get(this), atMs: Date.now(), code, reason });
          return super.close(code, reason);
        }
      };
    });
    const client = { context, clientAlias, page: null, socketGeneration: 0 };
    clients.push(client);
    context.on('page', page => {
      client.page = page;
      page.on('websocket', socket => {
        const socketGeneration = ++client.socketGeneration;
        socket.on('framereceived', ({ payload }) => {
          let frame;
          try { frame = JSON.parse(String(payload)); } catch { return; }
          if (!['join-accepted', 'resume-accepted'].includes(frame.type)) return;
          if (report.acceptances.length >= 32) { report.acceptanceOverflow = true; return; }
          report.acceptances.push({ clientAlias, socketGeneration, type: frame.type, memberId: frame.memberId,
            rtcGeneration: frame.members?.find(member => member.memberId === frame.memberId)?.rtcGeneration ?? null,
            authorizationExpiresAtMs: frame.authorizationExpiresAtMs, observedAtMs: Date.now() });
        });
      });
    });
  },
}).then(result => { nativeOutcome = { passed: true, result }; return result; }, error => {
  nativeOutcome = { passed: false, error: error.message }; throw error;
});

const observationPromise = observeContinuity();
try {
  const [native] = await Promise.all([nativePromise, observationPromise]);
  assert.equal(report.acceptanceOverflow, undefined);
  report.native = native;
  report.passed = true;
} catch (error) {
  observationLifetime.abort();
  report.passed = false;
  report.errors.push({ name: error.name, message: error.message });
  for (const { context } of clients) await context.close().catch(() => {});
  await Promise.allSettled([nativePromise, observationPromise]);
  process.exitCode = 1;
} finally {
  observationLifetime.abort();
  report.completedAtMs = Date.now();
  await save();
}
console.log('CLOUD CONTINUITY RESULT', JSON.stringify({ passed: report.passed, out, milestones: report.milestones.length }));
