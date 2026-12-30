import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { TurnService } from '../../workers/transfer-room/turn.mjs';
import { RoomMembership } from '../../workers/transfer-room/room-membership.mjs';
import { transferGateway } from '../../server/transfer/gateway.mjs';
import { TURN_QUOTA_BYTES, readTurnSettings } from '../../server/transfer/turn-contract.mjs';
import { readTurnBilling, readTurnAnalyticsLimits, turnUsageSlices } from '../../server/transfer/turn-cloudflare.mjs';

const results = [];
const keypair = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...await exportJWK(keypair.publicKey), kid: 'turn-fixture', alg: 'RS256', use: 'sig' };
const server = createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const issuer = `http://127.0.0.1:${server.address().port}`;
const token = await new SignJWT({ sub: 'turn-fixture-member' }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
  .setIssuer(issuer).setAudience('turn-test').setExpirationTime(Math.floor(Date.now() / 1000) + 3600).sign(keypair.privateKey);
const fixtureNow = Date.now();
const anchor = new Date(fixtureNow);
anchor.setUTCDate(7);
anchor.setUTCHours(0, 0, 0, 0);
if (anchor.getTime() > fixtureNow) anchor.setUTCMonth(anchor.getUTCMonth() - 1);
const member = { roomCode: '000000', memberId: '16f64e00-e288-4805-947b-886c89ff3b95',
  rtcGeneration: 'e6889cda-bae5-497f-b069-8abd16ae069f' };

function memory() {
  const data = new Map();
  const storage = {
    async get(key) { return structuredClone(data.get(key)); },
    async put(key, value) { data.set(key, structuredClone(value)); },
    async delete(key) { return data.delete(key); },
    async setAlarm(time) { data.set('alarm', time); },
    async getAlarm() { return data.get('alarm') ?? null; },
    async transaction(work) {
      const snapshot = structuredClone(data);
      try { return await work(storage); }
      catch (error) { data.clear(); for (const [key, value] of snapshot) data.set(key, value); throw error; }
    },
  };
  return { storage, data };
}

function fixture(options = {}) {
  const ctx = memory();
  let now = options.nowMs ?? fixtureNow;
  let generated = 0;
  let revoked = 0;
  let totalBytes = options.totalBytes ?? 0;
  let sfuBytes = options.sfuBytes ?? 0;
  let revokeFails = options.revokeFails ?? false;
  let failAnalytics = false;
  const calls = [];
  const env = { ACCESS_ISSUER: issuer, ACCESS_AUD: 'turn-test', CF_ACCOUNT_ID: 'a'.repeat(32),
    CF_TURN_KEY_ID: 'b'.repeat(32), CF_TURN_API_TOKEN: 'isolated-turn-secret',
    CF_ANALYTICS_API_TOKEN: 'isolated-analytics-secret', CF_BILLING_API_TOKEN: 'isolated-billing-secret',
    CF_REALTIME_SUBSCRIPTION_ID: 'realtime-fixture',
    TRANSFER_ROOM: { idFromName: (name) => { assert.equal(name, `room:${member.roomCode}`); return name; }, get: () => ({ fetch: async () =>
      options.memberDenied ? Response.json({}, { status: 403 }) : Response.json({ authorized: true,
        expiresAtMs: options.memberExpiresAtMs ? options.memberExpiresAtMs() : fixtureNow + 3600000 }) }) },
  };
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    if (String(url).endsWith('/billable-usage/info')) return Response.json({ success: true,
      result: { covered: true, subscriptions: [{ id: 'realtime-fixture', billing_cycle_anchor_timestamp: new Date(options.cycleStartAtMs ?? anchor).toISOString() }] } });
    if (String(url).endsWith('/billable-usage')) return Response.json({ success: true, result: options.billingRows ?? [] });
    if (String(url).endsWith('/graphql')) {
      const query = JSON.parse(init.body).query;
      if (failAnalytics) return Response.json({ data: { viewer: { accounts: [] } }, errors: [{ message: 'isolated fixture' }] });
      if (query.includes('settings{')) return Response.json({ data: { viewer: { accounts: [{ settings: {
        callsTurnUsageAdaptiveGroups: { enabled: true, maxDuration: 86400, notOlderThan: 35 * 86400, maxPageSize: 10000 },
        callsUsageAdaptiveGroups: options.sfuLimits ?? { enabled: true, maxDuration: 86400, notOlderThan: 35 * 86400, maxPageSize: 10000 },
      } }] } }, errors: null });
      const isCurrent = query.includes(new Date(now).toISOString());
      const startAtMs = Date.parse(JSON.parse(query.match(/datetime_geq:("[^"]+")/)[1]));
      const endAtMs = Date.parse(JSON.parse(query.match(/datetime_lt:("[^"]+")/)[1]));
      const bytes = options.sliceUsage ? options.sliceUsage(startAtMs, endAtMs) : isCurrent ? totalBytes : 0;
      return Response.json({ data: { viewer: { accounts: [{
        total: [{ sum: { egressBytes: bytes, ingressBytes: bytes / 2 } }],
        site: [{ sum: { egressBytes: bytes / 2, ingressBytes: bytes / 4 } }],
        sfu: Object.hasOwn(options, 'sfuPayload') ? options.sfuPayload
          : [{ sum: { egressBytes: isCurrent ? sfuBytes : 0, ingressBytes: isCurrent ? sfuBytes / 2 : 0 } }],
      }] } }, errors: null });
    }
    if (String(url).endsWith('/revoke')) {
      revoked++;
      if (options.revoke) await options.revoke(init.signal);
      return new Response(null, { status: revokeFails ? 503 : 204 });
    }
    if (String(url).endsWith('/generate-ice-servers')) {
      generated++;
      if (options.generate) await options.generate();
      if (options.generateFails) throw new Error('isolated timeout');
      return Response.json({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] },
        { urls: ['turn:turn.cloudflare.com:443?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
          username: `isolated-user-${generated}`, credential: 'isolated-short-secret' }] }, { status: 201 });
    }
    throw new Error('unexpected fixture URL');
  };
  const githubFetcher = async (url, init) => init.headers.Authorization === 'Bearer fixture-admin'
    ? Response.json({ permissions: { push: true } }) : Response.json({ permissions: { push: false } });
  const service = new TurnService(ctx, env, { fetcher, githubFetcher, now: () => now });
  const request = (path, method = 'GET', body, extraHeaders = {}) => new Request(`http://127.0.0.1${path}`, {
    method, headers: { ...(path.includes('/admin/') ? { Authorization: 'Bearer fixture-admin' } : { 'Cf-Access-Jwt-Assertion': token }),
      ...(method === 'GET' ? {} : { Origin: 'http://127.0.0.1' }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ctx, env, service, calls, fetcher, request,
    refresh: () => service.fetch(request('/api/transfer/admin/turn/refresh', 'POST')),
    credentials: (value = member) => service.fetch(request('/api/transfer/turn/credentials', 'POST', value)),
    advance: (ms) => { now += ms; }, setBytes: (value) => { totalBytes = value; },
    setSfuBytes: (value) => { sfuBytes = value; },
    setRevokeFails: (value) => { revokeFails = value; },
    failAnalytics: () => { failAnalytics = true; }, generated: () => generated, revoked: () => revoked };
}

async function check(name, test) {
  try { await test(); results.push({ name, passed: true }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, passed: false }); console.error(`FAIL ${name}`, error.stack); }
}

try {
  await check('six-digit TURN member preserves leading zeros and rejects old/noncanonical codes', async () => {
    for (const code of ['123456789012', 'Room-123456789012', 'Room-000000', null, 0, ' 000000 ', '00000']) {
      const f = fixture(); assert.equal((await f.credentials({ ...member, roomCode: code })).status, 400);
      assert.equal(f.generated(), 0);
    }
    const f = fixture(); assert.equal((await f.credentials()).status, 201);
  });
  await check('new subscription without daily rows can collect verified TURN usage', async () => {
    const f = fixture({ totalBytes: 2e9 });
    const response = await f.refresh();
    assert.equal(response.status, 200);
    const value = await response.json();
    assert.equal(value.usage.accountEgressBytes, 2e9);
    assert.equal(value.usage.siteEgressBytes, 1e9);
    assert.equal(value.usage.accountIngressBytes, 1e9);
    assert.equal(value.billing.sharedUsageKnown, false);
    assert.equal(value.protection.state, 'active');
    assert.ok(f.ctx.data.get('alarm') > fixtureNow);
  });
  await check('Access-verified member receives only short credentials', async () => {
    const f = fixture();
    const response = await f.credentials();
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.available, true);
    assert.ok(body.refreshAfterMs >= 1000 && body.refreshAfterMs < body.expiresAtMs - fixtureNow);
    assert.equal(f.generated(), 1);
    const status = JSON.stringify(await f.service.status());
    for (const secret of [f.env.CF_TURN_API_TOKEN, f.env.CF_ANALYTICS_API_TOKEN, 'isolated-short-secret', 'isolated-user-1']) {
      assert.equal(status.includes(secret), false);
    }
    assert.equal(f.ctx.data.get('turn-credentials')[0].username, 'isolated-user-1');
  });
  await check('issuance persists only scoped subject digests and preserves the twelve-per-minute limit', async () => {
    const f = fixture();
    for (let index = 0; index < 12; index++) {
      assert.equal((await f.credentials({ ...member, memberId: crypto.randomUUID() })).status, 201);
    }
    assert.equal((await f.credentials({ ...member, memberId: crypto.randomUUID() })).status, 429);
    const budget = f.ctx.data.get('turn-issuance-window');
    assert.equal(budget.count, 12);
    assert.equal(JSON.stringify(budget).includes('turn-fixture-member'), false);
    assert.equal(Object.keys(budget.subjects).length, 1);
    assert.match(Object.keys(budget.subjects)[0], /^sha256:[a-f0-9]{64}$/);
    assert.equal(f.generated(), 12);
  });
  await check('legacy raw subjects migrate within their current minute without resetting limits', async () => {
    const f = fixture();
    f.ctx.data.set('turn-issuance-window', { minute: Math.floor(fixtureNow / 60000), count: 11,
      subjects: { 'subject:turn-fixture-member': 11 } });
    assert.equal((await f.credentials()).status, 201);
    assert.equal((await f.credentials({ ...member, memberId: crypto.randomUUID() })).status, 429);
    const budget = f.ctx.data.get('turn-issuance-window');
    assert.equal(budget.count, 12);
    assert.deepEqual(Object.values(budget.subjects), [12]);
    assert.equal(JSON.stringify(budget).includes('turn-fixture-member'), false);
  });
  await check('expired issuance subjects are cleared after restart even without provider configuration or analytics', async () => {
    for (const failure of ['none', 'configuration', 'analytics']) {
      const f = fixture();
      f.ctx.data.set('turn-issuance-window', { minute: Math.floor(fixtureNow / 60000), count: 1,
        subjects: { 'subject:turn-fixture-member': 1 } });
      f.advance(120001);
      if (failure === 'configuration') delete f.env.CF_TURN_API_TOKEN;
      if (failure === 'analytics') f.failAnalytics();
      const service = new TurnService(f.ctx, f.env, { fetcher: f.fetcher, now: () => fixtureNow + 120001 });
      await service.alarm();
      assert.equal(f.ctx.data.has('turn-issuance-window'), false);
    }
  });
  await check('missing identity and foreign room members cannot issue', async () => {
    const f = fixture({ memberDenied: true });
    assert.equal((await f.credentials()).status, 403);
    const request = f.request('/api/transfer/turn/credentials', 'POST', member);
    request.headers.delete('Cf-Access-Jwt-Assertion');
    assert.equal((await f.service.fetch(request)).status, 401);
    assert.equal(f.generated(), 0);
  });
  await check('warning and stop thresholds govern issuance and revoke active credentials', async () => {
    const f = fixture({ totalBytes: 8.2e11 });
    await f.refresh();
    assert.equal((await f.service.status()).protection.state, 'warning');
    assert.equal((await f.credentials()).status, 201);
    f.setBytes(9.1e11); f.advance(60000);
    await f.refresh();
    assert.equal((await f.service.status()).protection.state, 'stopped');
    assert.equal((await f.credentials()).status, 503);
    assert.equal(f.revoked(), 1);
  });
  await check('same-cycle lower corrections preserve high-water and stopped latch', async () => {
    const f = fixture({ totalBytes: 9.1e11 });
    await f.refresh(); f.setBytes(0); f.advance(60000); await f.refresh();
    const value = await f.service.status();
    assert.ok(value.usage.sharedEgressBytes >= 9.1e11);
    assert.equal(value.protection.state, 'stopped');
  });
  await check('GraphQL errors fail closed and revoke an existing allocation credential', async () => {
    const f = fixture();
    await f.credentials(); f.failAnalytics(); f.advance(60000); await f.refresh();
    const status = await f.service.status();
    assert.equal(status.protection.state, 'unavailable');
    assert.equal(status.protection.lastError, 'turn-analytics-unavailable');
    assert.equal((await f.credentials()).status, 503);
    assert.equal(f.revoked(), 1);
  });
  await check('stale persisted snapshots fail closed after hibernation', async () => {
    const f = fixture(); await f.refresh(); f.advance(151000);
    assert.equal((await f.service.status()).protection.reason, 'turn-usage-stale');
  });
  await check('concurrent member retries reserve once and rate limit the duplicate', async () => {
    const f = fixture();
    const responses = await Promise.all([f.credentials(), f.credentials()]);
    assert.deepEqual(responses.map((item) => item.status).sort(), [201, 429]);
    assert.equal(f.generated(), 1);
    assert.equal(f.ctx.data.get('turn-credentials').length, 1);
  });
  await check('uncertain upstream generation retains a durable bounded reservation', async () => {
    const f = fixture({ generateFails: true });
    assert.equal((await f.credentials()).status, 503);
    assert.equal(f.ctx.data.get('turn-credentials').length, 1);
    f.advance(320000);
    assert.equal((await f.service.liveCredentials()).length, 0);
  });
  await check('short remaining authorization permits healthy renewal at the advertised refresh window', async () => {
    for (const seconds of [30, 35, 45, 49]) {
      let memberExpiry = fixtureNow + seconds * 1000;
      const f = fixture({ memberExpiresAtMs: () => memberExpiry });
      const response = await f.credentials(); assert.equal(response.status, 201);
      const credential = await response.json();
      assert.equal((await f.credentials()).status, 429);
      f.advance(credential.refreshAfterMs);
      memberExpiry = fixtureNow + 3600000;
      assert.equal((await f.credentials()).status, 201, `renewal with original ${seconds}s lease`);
    }
  });
  await check('issuance follows a shorter rechecked member lease and keeps its refresh window usable', async () => {
    for (const remainingMs of [120000, 45000, 15000]) {
      let memberExpiry = fixtureNow + 3600000;
      const f = fixture({ memberExpiresAtMs: () => memberExpiry,
        generate: () => { memberExpiry = fixtureNow + remainingMs; } });
      const response = await f.credentials();
      assert.equal(response.status, 201);
      const credential = await response.json();
      assert.equal(credential.expiresAtMs, memberExpiry);
      assert.ok(credential.refreshAfterMs >= 1000 && credential.refreshAfterMs < remainingMs);
      const [reservation] = f.ctx.data.get('turn-credentials');
      assert.equal(reservation.expiresAtMs, fixtureNow + 310000);
      assert.ok(reservation.throttleUntilAtMs <= fixtureNow + credential.refreshAfterMs);
      f.advance(credential.refreshAfterMs);
      memberExpiry = fixtureNow + 3600000;
      assert.equal((await f.credentials()).status, 201);
    }
  });
  await check('issuance revokes an unreturned credential when rechecked authorization cannot be refreshed', async () => {
    for (const remainingMs of [1000, 0]) {
      let memberExpiry = fixtureNow + 3600000;
      const f = fixture({ memberExpiresAtMs: () => memberExpiry,
        generate: () => { memberExpiry = fixtureNow + remainingMs; } });
      const response = await f.credentials();
      assert.equal(response.status, 503);
      assert.equal((await response.json()).error, 'turn-authorization-expiring');
      assert.equal(f.revoked(), 1);
      const [reservation] = f.ctx.data.get('turn-credentials');
      assert.equal(reservation.expiresAtMs, fixtureNow + 310000);
      assert.equal(reservation.revocationRequestedAtMs, fixtureNow);
    }
  });
  await check('generation latency cannot return an already exhausted application lease', async () => {
    let memberExpiry = fixtureNow + 30000;
    let f;
    f = fixture({ memberExpiresAtMs: () => memberExpiry, generate: () => {
      f.advance(30000);
      memberExpiry = fixtureNow + 3600000;
    } });
    const response = await f.credentials();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'turn-authorization-expiring');
    assert.equal(f.revoked(), 1);
    assert.equal(f.ctx.data.get('turn-credentials')[0].expiresAtMs, fixtureNow + 40000);
  });
  await check('a new verified RTC generation can acquire its own initial credential immediately', async () => {
    const f = fixture(); assert.equal((await f.credentials()).status, 201);
    assert.equal((await f.credentials({ ...member, rtcGeneration: crypto.randomUUID() })).status, 201);
    assert.equal(f.generated(), 2);
  });
  await check('revocation errors persist credentials for a later alarm retry', async () => {
    const f = fixture({ revokeFails: true }); await f.credentials();
    const settings = (await f.service.status()).settings;
    const response = await f.service.fetch(f.request('/api/transfer/admin/turn/settings', 'PUT', { ...settings, enabled: false }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).protection.state, 'disabled');
    assert.equal(f.ctx.data.get('turn-credentials').length, 1);
    const before = f.revoked(); await f.service.alarm(); assert.ok(f.revoked() > before);
  });
  await check('accepted revocations retain possible validity, counts and reserve until expiry', async () => {
    const f = fixture(); await f.refresh();
    f.ctx.data.set('turn-credentials', Array.from({ length: 6 }, (_, index) => ({
      id: String(index), username: `isolated-user-${index}`, createdAtMs: fixtureNow,
      expiresAtMs: fixtureNow + 300000,
    })));
    const before = await f.service.status();
    const settings = before.settings;
    const response = await f.service.fetch(f.request('/api/transfer/admin/turn/settings', 'PUT', { ...settings, enabled: false }));
    assert.equal(response.status, 200);
    const disabled = await response.json();
    assert.equal(disabled.protection.activeCredentials, 6);
    assert.equal(disabled.protection.revocationAccepted, 6);
    assert.equal(disabled.protection.reservedBytes, before.protection.reservedBytes);
    assert.ok(disabled.protection.reservedBytes > 100e9);
    assert.equal(f.revoked(), 6);
    await f.service.alarm();
    assert.equal(f.revoked(), 6);
    f.advance(299999);
    assert.equal((await f.service.status()).protection.activeCredentials, 6);
    f.advance(1);
    const expired = await f.service.status();
    assert.equal(expired.protection.activeCredentials, 0);
    assert.equal(expired.protection.revocationAccepted, 0);
    assert.equal(f.ctx.data.get('turn-credentials').length, 0);
  });
  await check('failed revocations retry until accepted and then wait for original expiry', async () => {
    const f = fixture({ revokeFails: true }); await f.credentials();
    const settings = (await f.service.status()).settings;
    await f.service.fetch(f.request('/api/transfer/admin/turn/settings', 'PUT', { ...settings, enabled: false }));
    assert.equal((await f.service.status()).protection.revocationAccepted, 0);
    const attempts = f.revoked();
    f.setRevokeFails(false); await f.service.alarm();
    const accepted = await f.service.status();
    assert.equal(accepted.protection.activeCredentials, 1);
    assert.equal(accepted.protection.revocationAccepted, 1);
    assert.ok(f.revoked() > attempts);
    const acceptedAttempts = f.revoked(); await f.service.alarm();
    assert.equal(f.revoked(), acceptedAttempts);
  });
  await check('reenabling TURN preserves capacity reservations for accepted revocations', async () => {
    const f = fixture(); await f.refresh();
    f.ctx.data.set('turn-credentials', Array.from({ length: 24 }, (_, index) => ({
      id: String(index), username: `isolated-user-${index}`, createdAtMs: fixtureNow,
      expiresAtMs: fixtureNow + 300000,
    })));
    const original = (await f.service.status()).settings;
    await f.service.fetch(f.request('/api/transfer/admin/turn/settings', 'PUT', { ...original, enabled: false }));
    const disabled = (await f.service.status()).settings;
    await f.service.fetch(f.request('/api/transfer/admin/turn/settings', 'PUT', { ...disabled, enabled: true }));
    const responses = await Promise.all([f.credentials(), f.credentials()]);
    assert.deepEqual(responses.map((response) => response.status), [429, 429]);
    assert.equal(f.generated(), 0);
    assert.equal((await f.service.status()).protection.activeCredentials, 24);
    f.advance(300001);
    assert.equal((await f.credentials()).status, 201);
    assert.equal(f.generated(), 1);
    assert.equal((await f.service.status()).protection.activeCredentials, 1);
  });
  await check('an unreturned credential revocation retains only its own pending-validity marker', async () => {
    let f;
    f = fixture({ generate: () => {
      if (f.generated() === 2) f.env.TRANSFER_ROOM.get = () => ({ fetch: async () => Response.json({}, { status: 403 }) });
    } });
    assert.equal((await f.credentials()).status, 201);
    assert.equal((await f.credentials({ ...member, rtcGeneration: crypto.randomUUID() })).status, 403);
    const entries = f.ctx.data.get('turn-credentials');
    assert.equal(entries.length, 2);
    assert.equal(entries[0].revocationRequestedAtMs, undefined);
    assert.equal(entries[1].revocationRequestedAtMs, fixtureNow);
    assert.equal(f.revoked(), 1);
    assert.equal((await f.service.status()).protection.revocationAccepted, 1);
  });
  await check('a revocation outage handles the bounded active set concurrently', async () => {
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    const f = fixture({ revoke: () => waiting, revokeFails: true });
    await f.refresh();
    f.ctx.data.set('turn-credentials', Array.from({ length: 24 }, (_, index) => ({
      id: String(index), username: `isolated-user-${index}`, createdAtMs: fixtureNow,
      expiresAtMs: fixtureNow + 300000,
    })));
    const settings = (await f.service.status()).settings;
    const disabling = f.service.fetch(f.request('/api/transfer/admin/turn/settings', 'PUT', { ...settings, enabled: false }));
    try {
      await new Promise(setImmediate);
      assert.equal(f.revoked(), 24);
    } finally {
      release();
      await disabling;
    }
    assert.equal(f.ctx.data.get('turn-credentials').length, 24);
    assert.equal((await f.service.status()).protection.state, 'disabled');
  });
  await check('configuration uses compare-and-swap and conservative input bounds', async () => {
    const f = fixture();
    const settings = (await f.service.status()).settings;
    const save = () => f.service.fetch(f.request('/api/transfer/admin/turn/settings', 'PUT', { ...settings, warningPercent: 75 }));
    assert.equal((await save()).status, 200);
    assert.equal((await save()).status, 409);
    assert.throws(() => readTurnSettings({ ...settings, stopPercent: 100 }, settings));
    assert.throws(() => readTurnSettings({ ...settings, credentialTtlSeconds: 86400 }, settings));
  });
  await check('management requires current GitHub push permission and same origin mutations', async () => {
    const f = fixture();
    assert.equal((await f.service.fetch(f.request('/api/transfer/admin/turn', 'GET', undefined,
      { Authorization: 'Bearer fixture-reader' }))).status, 403);
    assert.equal((await f.service.fetch(f.request('/api/transfer/admin/turn/refresh', 'POST', undefined,
      { Origin: 'https://foreign.invalid' }))).status, 403);
  });
  await check('shared billed bytes contribute without counting ingress or cumulative quantity twice', async () => {
    const f = fixture({ totalBytes: 2e9, billingRows: [{ ServiceName: 'Realtime data transfer', SubscriptionId: 'realtime-fixture',
      BillingPeriodStart: anchor.toISOString(), ConsumedUnit: 'GB', ConsumedQuantity: 830, CumulatedPricingQuantity: 999999 }] });
    await f.refresh();
    const status = await f.service.status();
    assert.equal(status.usage.sharedEgressBytes, 832e9);
    assert.equal(status.usage.accountEgressBytes, 2e9);
    assert.equal(status.protection.state, 'warning');
  });
  await check('partial billing metadata and unknown units fail closed', async () => {
    const env = fixture().env;
    await assert.rejects(readTurnBilling(env, fixtureNow, async () => Response.json({ success: true, result: {} })));
    const f = fixture({ billingRows: [{ ServiceName: 'Realtime data transfer', SubscriptionId: 'realtime-fixture',
      BillingPeriodStart: anchor.toISOString(), ConsumedUnit: 'requests', ConsumedQuantity: 1 }] });
    const value = await (await f.refresh()).json();
    assert.equal(value.protection.state, 'unavailable');
  });
  await check('prototype names and overflowing billing quantities fail closed', async () => {
    for (const [ConsumedUnit, ConsumedQuantity] of [['constructor', 1], ['__proto__', 1], ['toString', 1], ['GB', 1e308]]) {
      const f = fixture({ billingRows: [{ ServiceName: 'Realtime data transfer', SubscriptionId: 'realtime-fixture',
        BillingPeriodStart: anchor.toISOString(), ConsumedUnit, ConsumedQuantity }] });
      const status = await (await f.refresh()).json();
      assert.equal(status.protection.state, 'unavailable');
      assert.equal(status.protection.reason, 'turn-billing-unavailable');
      assert.equal(status.usage, null);
    }
  });
  await check('observed Cloudflare metadata shape resolves the seventh-day cycle and empty initial usage', async () => {
    // Shape and timestamps observed on 2026-11-12; the subscription ID is anonymized.
    const payloads = {
      info: { result: { covered: true, subscriptions: [{ id: 'observed-subscription-fixture',
        start_timestamp: '2026-05-07T00:00:00Z', billing_cycle_anchor_timestamp: '2026-06-07T00:00:00Z' }] },
        success: true, errors: [] },
      usage: { result: [], success: true, errors: [] },
      graphql: { data: { viewer: { accounts: [{ settings: {
        callsTurnUsageAdaptiveGroups: { enabled: true, maxDuration: 2764800, maxPageSize: 10000, notOlderThan: 2764800 },
        callsUsageAdaptiveGroups: { enabled: true, maxDuration: 2764800, maxPageSize: 10000, notOlderThan: 2764800 },
      } }] } }, errors: null },
    };
    const env = fixture().env;
    delete env.CF_REALTIME_SUBSCRIPTION_ID;
    const fetcher = async (url) => Response.json(String(url).endsWith('/info') ? payloads.info
      : String(url).endsWith('/graphql') ? payloads.graphql : payloads.usage);
    const billing = await readTurnBilling(env, Date.parse('2026-11-12T10:00:00Z'), fetcher);
    assert.equal(billing.cycleStartAtMs, Date.parse('2026-11-07T00:00:00Z'));
    assert.equal(billing.cycleEndAtMs, Date.parse('2026-12-07T00:00:00Z'));
    assert.equal(billing.sharedUsageKnown, false);
    assert.equal(billing.egressBytes, 0);
    const limits = await readTurnAnalyticsLimits(env, fetcher);
    assert.equal(limits.maxDuration, 2764800);
    assert.equal(limits.notOlderThan, 2764800);
    assert.equal(limits.maxPageSize, 10000);
    assert.deepEqual(limits.sources.sfu, payloads.graphql.data.viewer.accounts[0].settings.callsUsageAdaptiveGroups);
  });
  await check('concurrent TURN and SFU growth participates in the same free allowance protection', async () => {
    const f = fixture({ totalBytes: 400e9, sfuBytes: 400e9 });
    await f.refresh();
    assert.equal((await f.service.status()).usage.sharedEgressBytes, 800e9);
    assert.equal((await f.service.status()).protection.state, 'warning');
    f.setBytes(500e9); f.setSfuBytes(500e9); f.advance(60000); await f.refresh();
    const status = await f.service.status();
    assert.equal(status.usage.accountEgressBytes, 500e9);
    assert.equal(status.usage.sfuEgressBytes, 500e9);
    assert.equal(status.usage.sharedEgressBytes, 1000e9);
    assert.equal(status.protection.state, 'stopped');
    assert.equal((await f.credentials()).status, 503);
  });
  await check('SFU high-water survives lower corrections and legacy slice caches are recollected', async () => {
    const f = fixture({ sfuBytes: 100e9 }); await f.refresh();
    const cache = f.ctx.data.get('turn-usage-slices');
    for (const record of Object.values(cache)) { delete record.sfuEgressBytes; delete record.sfuIngressBytes; }
    f.ctx.data.set('turn-usage-slices', cache);
    const previous = f.ctx.data.get('turn-usage');
    delete previous.sfuEgressBytes; delete previous.sfuIngressBytes;
    f.ctx.data.set('turn-usage', previous);
    f.advance(60000); await f.refresh();
    assert.equal((await f.service.status()).usage.sfuEgressBytes, 100e9);
    f.setSfuBytes(1); f.advance(60000); await f.refresh();
    assert.equal((await f.service.status()).usage.sfuEgressBytes, 100e9);
  });
  await check('malformed SFU response and unavailable SFU limits fail closed', async () => {
    for (const options of [{ sfuPayload: null }, { sfuPayload: [{ sum: { egressBytes: null, ingressBytes: 0 } }] },
      { sfuLimits: { enabled: false, maxDuration: 86400, notOlderThan: 35 * 86400, maxPageSize: 10000 } }]) {
      const f = fixture(options); await f.refresh();
      assert.equal((await f.service.status()).protection.state, 'unavailable');
      assert.equal((await f.credentials()).status, 503);
    }
  });
  await check('manual synchronization refreshes dataset limits while background polling reuses them', async () => {
    const f = fixture();
    await f.refresh();
    f.advance(10000);
    await f.service.refresh(false);
    assert.equal(f.ctx.data.get('turn-analytics-limits').updatedAtMs, fixtureNow);
    await f.refresh();
    assert.equal(f.ctx.data.get('turn-analytics-limits').updatedAtMs, fixtureNow + 10000);
  });
  await check('fresh legacy status pauses until the first credential entry migrates shared usage', async () => {
    const f = fixture({ totalBytes: 400e9 }); await f.refresh();
    const legacyUsage = f.ctx.data.get('turn-usage');
    delete legacyUsage.sfuEgressBytes; delete legacyUsage.sfuIngressBytes;
    f.ctx.data.set('turn-usage', legacyUsage);
    const limits = f.ctx.data.get('turn-analytics-limits'); delete limits.sources;
    f.ctx.data.set('turn-analytics-limits', limits);
    const slices = f.ctx.data.get('turn-usage-slices');
    for (const value of Object.values(slices)) { delete value.sfuEgressBytes; delete value.sfuIngressBytes; }
    f.ctx.data.set('turn-usage-slices', slices);
    f.setSfuBytes(600e9);
    const before = await (await f.service.fetch(f.request('/api/transfer/admin/turn'))).json();
    assert.equal(before.protection.state, 'unavailable');
    assert.equal(before.protection.reason, 'turn-usage-stale');
    assert.equal((await f.credentials()).status, 503);
    const after = await f.service.status();
    assert.equal(after.usage.sharedEgressBytes, 1000e9);
    assert.equal(after.protection.state, 'stopped');
    assert.equal(f.generated(), 0);
    f.setSfuBytes(0); f.advance(60000); await f.refresh();
    assert.equal((await f.service.status()).usage.sfuEgressBytes, 600e9);
    assert.equal((await f.service.status()).protection.state, 'stopped');
  });
  await check('each missing shared-usage source triggers refresh on the normal credential entry', async () => {
    for (const missing of ['sfuEgressBytes', 'sfuIngressBytes', 'limits']) {
      const f = fixture(); await f.refresh();
      if (missing === 'limits') {
        const value = f.ctx.data.get('turn-analytics-limits'); delete value.sources;
        f.ctx.data.set('turn-analytics-limits', value);
      } else {
        const value = f.ctx.data.get('turn-usage'); delete value[missing];
        f.ctx.data.set('turn-usage', value);
      }
      const before = await (await f.service.fetch(f.request('/api/transfer/admin/turn'))).json();
      assert.equal(before.protection.state, 'unavailable');
      assert.equal((await f.credentials()).status, 201);
      assert.equal((await f.service.status()).protection.state, 'active');
      assert.equal(f.generated(), 1);
    }
  });
  await check('failed first-entry shared-usage migration keeps issuance paused', async () => {
    const f = fixture(); await f.refresh();
    const legacy = f.ctx.data.get('turn-usage'); delete legacy.sfuEgressBytes; delete legacy.sfuIngressBytes;
    f.ctx.data.set('turn-usage', legacy); f.failAnalytics();
    assert.equal((await f.credentials()).status, 503);
    assert.equal((await f.service.status()).protection.state, 'unavailable');
    assert.equal(f.generated(), 0);
  });
  await check('frequent status reads preserve the existing earlier monitoring alarm', async () => {
    const f = fixture(); await f.refresh();
    const alarm = f.ctx.data.get('alarm');
    f.advance(10000);
    await f.service.fetch(f.request('/api/transfer/admin/turn'));
    assert.equal(f.ctx.data.get('alarm'), alarm);
  });
  await check('status reads preserve an overdue alarm awaiting platform delivery', async () => {
    const f = fixture();
    await f.refresh();
    const overdueAtMs = fixtureNow - 1000;
    f.ctx.data.set('alarm', overdueAtMs);
    await f.service.fetch(f.request('/api/transfer/admin/turn'));
    assert.equal(f.ctx.data.get('alarm'), overdueAtMs);
  });
  await check('status reads wait for issuance and preserve the durable reservation', async () => {
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    let started;
    const entered = new Promise((resolve) => { started = resolve; });
    const f = fixture({ generate: async () => { started(); await waiting; } });
    const issuing = f.credentials(); await entered;
    let statusFinished = false;
    const status = f.service.fetch(f.request('/api/transfer/admin/turn')).then((response) => {
      statusFinished = true; return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(statusFinished, false);
    release(); assert.equal((await issuing).status, 201);
    assert.equal((await (await status).json()).protection.activeCredentials, 1);
    assert.equal(f.ctx.data.get('turn-credentials').length, 1);
  });
  const dayMs = 86400000;
  const todayAtMs = Date.UTC(2026, 10, 12);
  const yesterdayAtMs = todayAtMs - dayMs;
  const cycleStartAtMs = Date.UTC(2026, 10, 7);
  const nowMs = todayAtMs + 10 * 3600000;
  const billingRow = (quantity, start = yesterdayAtMs, end = todayAtMs, service = 'Realtime data transfer') => ({
    ServiceName: service, SubscriptionId: 'realtime-fixture', ConsumedUnit: 'GB', ConsumedQuantity: quantity,
    BillingPeriodStart: new Date(cycleStartAtMs).toISOString(),
    ChargePeriodStart: new Date(start).toISOString(), ChargePeriodEnd: new Date(end).toISOString(),
  });
  const coverageFixture = (billingRows, sliceUsage = (start) => start >= yesterdayAtMs ? 100e9 : 0) =>
    fixture({ nowMs, cycleStartAtMs, sliceUsage, billingRows });
  const ongoing = billingRow(700, todayAtMs, todayAtMs + dayMs);
  const mixed = [billingRow(20), ongoing];
  for (const sync of ['alarm', 'manual']) {
    for (const rows of [mixed, mixed.toReversed()]) {
      await check(`first ${sync} sync stops issuance at 900 GB with rows ${rows.map((row) => row.ConsumedQuantity)}`, async () => {
        const f = coverageFixture(rows);
        if (sync === 'alarm') await f.service.alarm();
        else assert.equal((await f.refresh()).status, 200);
        const { usage, billing, protection } = await f.service.status();
        const response = await f.credentials();
        assert.equal(usage.cycleStartAtMs, cycleStartAtMs);
        assert.equal(usage.accountEgressBytes, 200e9);
        assert.equal(usage.sfuEgressBytes, 0);
        assert.equal(billing.egressBytes, 720e9);
        assert.deepEqual(billing.coverageIntervals, [{ startAtMs: yesterdayAtMs, endAtMs: todayAtMs }]);
        assert.equal(billing.turnInclusiveEgressBytes, 720e9);
        assert.equal(usage.sharedEgressBytes, 900e9);
        assert.equal(usage.deduplicatedTurnBytes, 20e9);
        assert.equal(usage.remainingBytes, 100e9);
        assert.equal(usage.percent, 90);
        assert.equal(protection.reservedBytes, 100e9);
        assert.equal(protection.state, 'stopped');
        assert.equal(response.status, 503);
        assert.equal((await response.json()).error, 'turn-budget-exhausted');
        assert.equal(f.generated(), 0);
      });
    }
  }
  await check('historical shared billing plus current TURN reaches the stop threshold', async () => {
    const f = coverageFixture([billingRow(800)]);
    const value = await (await f.refresh()).json();
    assert.equal(value.usage.accountEgressBytes, 200e9);
    assert.equal(value.usage.sharedEgressBytes, 900e9);
    assert.equal(value.protection.state, 'stopped');
  });
  const earlier = yesterdayAtMs - 2 * dayMs;
  const noon = yesterdayAtMs + dayMs / 2;
  for (const [name, rows, deductionGB, historyStart = yesterdayAtMs] of [
    ['only ongoing', [ongoing], 0],
    ['partial day', [billingRow(800, yesterdayAtMs + 3600000)], 0],
    ['future end', [billingRow(800, yesterdayAtMs, nowMs + dayMs)], 0],
    ['full day', [billingRow(100)], 100],
    ['same day twice', [billingRow(400), billingRow(400)], 100],
    ['split quantity', [billingRow(20), billingRow(60)], 80],
    ['two partial days', [billingRow(100, yesterdayAtMs, noon), billingRow(100, noon)], 0],
    ['adjacent days', [billingRow(180, yesterdayAtMs - dayMs, yesterdayAtMs), billingRow(20)], 120, yesterdayAtMs - dayMs],
    ['disjoint days', [billingRow(180, earlier, earlier + dayMs), billingRow(20)], 120, earlier],
    ['nested periods', [billingRow(100, earlier), billingRow(100, earlier, earlier + dayMs)], 200, earlier],
    ['overlap with excess', [billingRow(240, earlier, yesterdayAtMs), billingRow(20, earlier + dayMs)], 220, earlier],
    ['only SFU', [billingRow(700, yesterdayAtMs, todayAtMs, 'Realtime SFU data transfer')], 0],
    ['explicit SFU', [billingRow(700, yesterdayAtMs, todayAtMs, 'Realtime SFU data transfer'), billingRow(20)], 20],
    ['straddling cycle start', [billingRow(700, cycleStartAtMs - dayMs), billingRow(20)], 20],
  ]) {
    await check(`settled TURN coverage: ${name} deducts ${deductionGB} GB regardless of row order`, async () => {
      for (const order of [rows, rows.toReversed()]) {
        const f = coverageFixture(order, (start) => start >= historyStart ? 100e9 : 0);
        const { usage, billing } = await (await f.refresh()).json();
        const billedGB = rows.reduce((sum, row) => sum + row.ConsumedQuantity, 0);
        assert.equal(billing.egressBytes, billedGB * 1e9);
        assert.equal(usage.sharedEgressBytes, usage.accountEgressBytes + (billedGB - deductionGB) * 1e9);
        assert.equal(usage.deduplicatedTurnBytes, deductionGB * 1e9);
      }
    });
  }
  await check('a previous cycle bill contributes neither usage nor coverage to this cycle', async () => {
    const prior = billingRow(700, cycleStartAtMs - dayMs, cycleStartAtMs);
    prior.BillingPeriodStart = new Date(Date.UTC(2026, 9, 7)).toISOString();
    const f = coverageFixture([prior, billingRow(20)]);
    const { usage, billing } = await (await f.refresh()).json();
    assert.equal(billing.egressBytes, 20e9);
    assert.equal(usage.sharedEgressBytes, 200e9);
    assert.equal(usage.deduplicatedTurnBytes, 20e9);
  });
  await check('old merged coverage is recollected before using a fresh legacy estimate for issuance', async () => {
    for (const fail of [false, true]) {
      const f = coverageFixture(mixed);
      await f.service.alarm();
      const legacy = f.ctx.data.get('turn-usage');
      delete legacy.deduplicatedTurnBytes;
      Object.assign(legacy, { sharedEgressBytes: 820e9, remainingBytes: 180e9, percent: 82 });
      delete f.ctx.data.get('turn-billing').settledTurnRows;
      f.ctx.data.delete('turn-stopped-cycle');
      assert.equal((await f.service.status()).protection.reason, 'turn-usage-stale');
      if (fail) f.failAnalytics();
      const response = await f.credentials();
      assert.equal(response.status, 503);
      assert.equal(f.generated(), 0);
      const status = await f.service.status();
      assert.equal(status.protection.state, fail ? 'unavailable' : 'stopped');
      if (!fail) assert.equal(status.usage.sharedEgressBytes, 900e9);
      assert.equal(f.calls.filter(({ url }) => url.endsWith('/billable-usage')).length, 2);
    }
  });
  await check('automatic sync can reuse settled rows without consuming their balances', async () => {
    const f = coverageFixture(mixed);
    await f.service.alarm();
    f.advance(60000);
    await f.service.alarm();
    assert.equal(f.calls.filter(({ url }) => url.endsWith('/billable-usage')).length, 1);
    const status = await f.service.status();
    assert.equal(status.usage.sharedEgressBytes, 900e9);
    assert.equal(status.usage.deduplicatedTurnBytes, 20e9);
    assert.equal(status.protection.state, 'stopped');
    assert.equal(Object.hasOwn(status.billing, 'settledTurnRows'), false);
  });
  await check('mixed usage and stop survive lower bills until the next verified cycle', async () => {
    const rows = [...mixed];
    const f = coverageFixture(rows, (start) => [yesterdayAtMs, todayAtMs].includes(start) ? 100e9 : 0);
    await f.service.alarm();
    rows.length = 0;
    f.advance(60000);
    const corrected = await (await f.refresh()).json();
    assert.equal(corrected.usage.sharedEgressBytes, 900e9);
    assert.equal(corrected.protection.state, 'stopped');
    assert.equal(f.ctx.data.get('turn-stopped-cycle'), cycleStartAtMs);
    f.advance(30 * dayMs);
    await f.service.alarm();
    const next = await f.service.status();
    assert.equal(next.usage.cycleStartAtMs, Date.UTC(2026, 11, 7));
    assert.equal(next.usage.sharedEgressBytes, 0);
    assert.equal(next.protection.state, 'active');
    assert.equal(f.ctx.data.has('turn-stopped-cycle'), false);
  });
  await check('a newly verified subscription cycle releases the previous stop latch', async () => {
    const f = fixture({ totalBytes: 910e9 }); await f.refresh();
    assert.equal((await f.service.status()).protection.state, 'stopped');
    f.advance(32 * 86400000); f.setBytes(0); await f.refresh();
    assert.equal((await f.service.status()).protection.state, 'active');
    assert.equal(f.ctx.data.has('turn-stopped-cycle'), false);
  });
  await check('cycle slices are disjoint and obey dataset maxDuration', async () => {
    const slices = turnUsageSlices(fixtureNow - 3 * 86400000, fixtureNow, 3600);
    assert.equal(slices[0].startAtMs, fixtureNow - 3 * 86400000);
    assert.equal(slices.at(-1).endAtMs, fixtureNow);
    for (let i = 0; i < slices.length; i++) {
      assert.ok(slices[i].endAtMs - slices[i].startAtMs <= 3600000);
      if (i) assert.equal(slices[i - 1].endAtMs, slices[i].startAtMs);
    }
  });
  await check('gateway routes TURN budget only and hides internal room authorization', async () => {
    const f = fixture(); let destination;
    const env = { ...f.env, TRANSFER_ROOM: { idFromName: (name) => name,
      get: (name) => ({ fetch: async () => { destination = name; return Response.json({}); } }) } };
    assert.equal((await transferGateway(f.request('/api/transfer/admin/turn'), env)).status, 200);
    assert.equal(destination, 'turn-budget');
    assert.equal((await transferGateway(f.request(`/internal/transfer/turn/${member.memberId}/${member.rtcGeneration}`), env)).status, 404);
  });
  await check('room authorization binds identity, RTC generation and current membership', async () => {
    const room = { roomCode: member.roomCode, members: [{ memberId: member.memberId,
      rtcGeneration: member.rtcGeneration, subject: 'trusted-room-subject', authorizationExpiresAtMs: fixtureNow + 60000 }] };
    const service = new RoomMembership({}, {});
    service.reconcile = async () => room;
    service.members = () => ['socket']; service.currentMember = () => room.members[0];
    const request = new Request(`http://127.0.0.1/internal/transfer/turn/${member.memberId}/${member.rtcGeneration}`);
    const identity = { expiresAt: fixtureNow + 60000 };
    assert.equal((await service.fetchAuthorized(request, identity, 'trusted-room-subject', new URL(request.url))).status, 200);
    assert.equal((await service.fetchAuthorized(request, identity, 'foreign-room-subject', new URL(request.url))).status, 403);
    service.members = () => [];
    assert.equal((await service.fetchAuthorized(request, identity, 'trusted-room-subject', new URL(request.url))).status, 403);
  });
  await check('retained members can renew TURN during a bounded signaling recovery', async () => {
    const now = Date.now();
    const retained = { memberId: member.memberId, rtcGeneration: member.rtcGeneration, subject: 'trusted-room-subject',
      authorizationExpiresAtMs: now + 3600000, suspendedUntilAtMs: now + 120000 };
    const room = { roomCode: member.roomCode, members: [retained] };
    const service = new RoomMembership({}, {});
    service.reconcile = async () => room;
    service.members = () => [];
    const request = new Request(`http://127.0.0.1/internal/transfer/turn/${member.memberId}/${member.rtcGeneration}`);
    const authorize = (identity = { expiresAt: now + 600000 }, subject = 'trusted-room-subject') =>
      service.fetchAuthorized(request, identity, subject, new URL(request.url));
    const response = await authorize();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).expiresAtMs, retained.suspendedUntilAtMs);
    const shortAccess = await authorize({ expiresAt: now + 45000 });
    assert.equal((await shortAccess.json()).expiresAtMs, now + 45000);
    retained.authorizationExpiresAtMs = now + 30000;
    assert.equal((await (await authorize()).json()).expiresAtMs, now + 30000);
    retained.authorizationExpiresAtMs = now - 1;
    assert.equal((await authorize()).status, 403);
    retained.authorizationExpiresAtMs = now + 3600000;
    retained.suspendedUntilAtMs = now - 1;
    assert.equal((await authorize()).status, 403);
    retained.suspendedUntilAtMs = now + 120000;
    assert.equal((await authorize(undefined, 'foreign-room-subject')).status, 403);
    retained.rtcGeneration = crypto.randomUUID();
    assert.equal((await authorize()).status, 403);
    retained.rtcGeneration = member.rtcGeneration;
    room.members = [];
    assert.equal((await authorize()).status, 403);
  });
  assert.equal(TURN_QUOTA_BYTES, 1e12);
} finally { await new Promise((resolve) => server.close(resolve)); }
console.log(`${results.filter((item) => item.passed).length}/${results.length} TURN service checks passed`);
if (results.some((item) => !item.passed)) process.exitCode = 1;
