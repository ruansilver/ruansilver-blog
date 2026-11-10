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

const claimsOnly = process.argv.includes('--claims-only');
assert.ok(process.argv.slice(2).every(argument => argument === '--claims-only'), 'Unsupported continuity argument');
process.env.TRANSFER_FILE_MEASUREMENT_BYTES ??= claimsOnly ? '268435456' : '1073741824';
process.env.TRANSFER_FILE_MEASUREMENT_WRITE_DELAY_MS ??= '1000';
process.env.TRANSFER_FILE_MEASUREMENT_BUDGET_MS ??= claimsOnly ? '1500000' : '5400000';
process.env.TRANSFER_FILE_MEASUREMENT_TEXT_INTERVAL_MS ??= '10000';
const expectedInitialLifetimeSeconds = Number(process.env.TRANSFER_CLOUD_INITIAL_LIFETIME_SECONDS ?? 900);
const skipClaimsBoundary = process.env.TRANSFER_CLOUD_SKIP_CLAIMS_BOUNDARY === '1';
assert.ok(!claimsOnly || !skipClaimsBoundary, 'Claims-only mode must observe the old claims boundary');
assert.ok(skipClaimsBoundary || expectedInitialLifetimeSeconds === 900, 'Claims verification requires a 15-minute initial credential');
const maxContinuityEvents = 256;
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
const credentialsDiffer = initial.token !== renewed.token;
assert.equal(initial.claims.sub, renewed.claims.sub);
if (!skipClaimsBoundary) {
  assert.ok(credentialsDiffer, 'Distinct application credentials required');
  assert.ok(renewed.claims.exp > initial.claims.exp, 'Replacement credential must expire later');
}
assert.equal(initial.claims.exp - initial.claims.iat, expectedInitialLifetimeSeconds);
assert.equal(renewed.claims.exp - renewed.claims.iat, 86400);
assert.ok(initial.claims.exp * 1000 - Date.now() > 420000);
assert.ok(renewed.claims.exp * 1000 - Date.now() > Number(process.env.TRANSFER_FILE_MEASUREMENT_BUDGET_MS));
if (claimsOnly) {
  const minimumWriteDelayMs = Math.ceil(Number(process.env.TRANSFER_FILE_MEASUREMENT_BYTES) / 262144)
    * Number(process.env.TRANSFER_FILE_MEASUREMENT_WRITE_DELAY_MS);
  assert.ok(minimumWriteDelayMs > initial.claims.exp * 1000 - Date.now() + boundaryObservationMs + 30000,
    'The active file must span the old claims expiry and progress observation');
}

const clients = [];
const report = {
  base, issuer, audience, startedAtMs: Date.now(),
  driverSha256: createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex'),
  mode: claimsOnly ? 'claims-only' : skipClaimsBoundary ? 'original-lease-only' : 'claims-and-original-lease',
  expectedInitialLifetimeSeconds, skipClaimsBoundary, credentialsDiffer,
  scope: { oldClaimsExpiry: !skipClaimsBoundary, originalLeaseDeadline: !claimsOnly,
    timerCausedSocketRotation: false },
  authentication: 'Cloudflare-issued application JWTs delivered by the official CLI and verified with the existing origin verifier.',
  updateMethod: 'Install the replacement application cookie in each owned context, close its room socket, then observe protected automatic resume and the selected deadline boundaries.',
  subjectSha256: createHash('sha256').update(initial.claims.sub).digest('hex'),
  initial: { iat: initial.claims.iat, exp: initial.claims.exp, lifetimeSeconds: initial.claims.exp - initial.claims.iat },
  renewed: { iat: renewed.claims.iat, exp: renewed.claims.exp, lifetimeSeconds: renewed.claims.exp - renewed.claims.iat },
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
    const expectedAuthorizationExpiresAtMs = Math.min(initial.claims.exp * 1000, accepted.observedAtMs + 3600000);
    assert.ok(Math.abs(accepted.authorizationExpiresAtMs - expectedAuthorizationExpiresAtMs) < 30000);
  }
  report.activeStartedAtMs = Date.now();
  assert.ok(initial.claims.exp * 1000 - report.activeStartedAtMs > 210000);
  await sampleBoundary('initial-active-transfer');
  const initialLeaseExpiresAtMs = Math.max(...clients.map(({ clientAlias }) => Math.max(...report.acceptances
    .filter(entry => entry.clientAlias === clientAlias && entry.type === 'join-accepted')
    .map(entry => entry.authorizationExpiresAtMs))));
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
    && entry.authorizationExpiresAtMs > initialLeaseExpiresAtMs)), 60000, 'new credential acceptance');
  const updated = clients.map(({ clientAlias }) => report.acceptances.find(entry =>
    entry.clientAlias === clientAlias && entry.observedAtMs >= report.cookieUpdatedAtMs
      && entry.authorizationExpiresAtMs > initialLeaseExpiresAtMs));
  for (const accepted of updated) {
    assert.ok(Math.abs(accepted.authorizationExpiresAtMs - accepted.observedAtMs - 3600000) < 30000);
  }
  report.originalRenewedLeaseExpiresAtMs = Math.max(...updated.map(entry => entry.authorizationExpiresAtMs));
  await sampleBoundary(credentialsDiffer ? 'distinct-credential-accepted' : 'same-credential-resume-accepted');
  const pending = [
    ...(skipClaimsBoundary ? [] : [{ name: 'old-cloud-claims-expired', atMs: initial.claims.exp * 1000 }]),
    ...(claimsOnly ? [] : [{ name: 'original-one-hour-lease-expired', atMs: report.originalRenewedLeaseExpiresAtMs }]),
  ];
  while (pending.length) {
    assert.equal(report.acceptanceOverflow, undefined);
    const samples = await snapshot();
    assertHealthy(samples);
    await appendFile(path.join(out, 'cloud-continuity-progress.jsonl'), `${JSON.stringify({ atMs: Date.now(), samples })}\n`);
    if (Date.now() >= pending[0].atMs) {
      const boundary = pending.shift();
      await sampleBoundary(boundary.name);
      if (boundary.name === 'old-cloud-claims-expired') {
        report.claimsHttpComparison = {};
        for (const [name, token] of [['renewed', renewed.token], ['expiredInitial', initial.token]]) {
          const response = await fetch(`${base}/api/transfer/probe`, {
            headers: { Cookie: `CF_Authorization=${token}`, 'User-Agent': 'ruansilver-S010-cloud-acceptance/1.0' },
            redirect: 'manual', signal: AbortSignal.timeout(20000),
          });
          const redirectOrigin = response.headers.has('Location')
            ? new URL(response.headers.get('Location'), base).origin : null;
          report.claimsHttpComparison[name] = { observedAtMs: Date.now(), status: response.status, redirectOrigin };
          await response.body?.cancel();
        }
        assert.equal(report.claimsHttpComparison.renewed.status, 200);
        const expired = report.claimsHttpComparison.expiredInitial;
        assert.ok([302, 401, 403].includes(expired.status), 'Expired initial credential must be rejected');
        if (expired.status === 302) assert.equal(expired.redirectOrigin, issuer);
      }
    } else await pause(10000);
    if (pending.length && nativeOutcome) throw new Error('Native experiment completed before continuity boundaries');
  }
  if (!claimsOnly) {
    const postLeaseDeadlineMs = report.originalRenewedLeaseExpiresAtMs + 180000;
    await waitUntil(() => clients.every(({ clientAlias }) => report.acceptances.some(entry =>
      entry.clientAlias === clientAlias
        && entry.observedAtMs >= report.originalRenewedLeaseExpiresAtMs
        && entry.observedAtMs <= postLeaseDeadlineMs
        && entry.authorizationExpiresAtMs > report.originalRenewedLeaseExpiresAtMs)), 240000, 'automatic resume after the original lease deadline');
  }
  report.finalSamples = await snapshot();
  assertHealthy(report.finalSamples);
}

const nativePromise = verifyFileProductNativeBrowser({ base, signed: async () => initial.token, out,
  scenario: 'v2-measurement', allowAuthorizationRefresh: true,
  configureContext: async (context, { clientAlias }) => {
    await context.setExtraHTTPHeaders({});
    await context.addCookies([cookie(initial.token)]);
    await context.addInitScript(() => {
      const eventLimit = 256;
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
            if (observation.closed.length >= eventLimit) { observation.overflow = true; return; }
            observation.closed.push({ socketGeneration, atMs: Date.now(), code: event.code, reason: event.reason });
          });
        }
        close(code, reason) {
          if (observation.requested.length >= eventLimit) observation.overflow = true;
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
          if (report.acceptances.length >= maxContinuityEvents) { report.acceptanceOverflow = true; return; }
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
