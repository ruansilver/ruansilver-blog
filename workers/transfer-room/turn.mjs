import { verifyAccess, failureResponse, hashAccessSubject } from '../../server/transfer/access.mjs';
import { jsonResponse } from '../../server/transfer/http-response.mjs';
import { hasEmptyRequestBody } from '../../server/transfer/request-body.mjs';
import { requireTranslationAdmin } from '../../server/transfer/translation-contract.mjs';
import { TURN_ADMIN_PATH, TURN_CREDENTIALS_PATH, TURN_DEFAULT_SETTINGS, TURN_QUOTA_BYTES,
  TurnFailure, readTurnJson, readTurnMember, readTurnSettings } from '../../server/transfer/turn-contract.mjs';
import { turnConfiguration, readTurnBilling, readTurnAnalyticsLimits, readTurnUsageSlice,
  turnUsageSlices, generateTurnCredentials, revokeTurnCredential } from '../../server/transfer/turn-cloudflare.mjs';

const POLL_MS = 60000;
const USAGE_MAX_AGE_MS = 150000;
const BILLING_MAX_AGE_MS = 60 * 60 * 1000;
const MAX_ACTIVE_CREDENTIALS = 24;
const DAY_MS = 86400000;

function hasSharedUsage(usage) {
  return Number.isFinite(usage?.deduplicatedTurnBytes) && usage.deduplicatedTurnBytes >= 0
    && Number.isFinite(usage.sfuEgressBytes) && usage.sfuEgressBytes >= 0
    && Number.isFinite(usage.sfuIngressBytes) && usage.sfuIngressBytes >= 0;
}

function matchSettledTurnBytes(rows, slices, current) {
  // Slices are disjoint and chronological. Use the earliest ending bill first
  // so a wider bill can still cover later slices. Never spend either side twice.
  const available = slices.map((slice) => current[slice.startAtMs].accountEgressBytes);
  let matchedBytes = 0;
  for (const row of rows.toSorted((a, b) => a.endAtMs - b.endAtMs || a.startAtMs - b.startAtMs)) {
    let remainingBytes = row.egressBytes;
    for (let i = 0; i < slices.length && remainingBytes > 0; i++) {
      if (slices[i].endAtMs > row.endAtMs) break;
      if (slices[i].startAtMs < row.startAtMs) continue;
      const bytes = Math.min(remainingBytes, available[i]);
      available[i] -= bytes;
      remainingBytes -= bytes;
      matchedBytes += bytes;
    }
  }
  return matchedBytes;
}

// One logical DO owns the account's usage snapshot and every issuance decision.
// Its marker selects its alarm independently of the room cleanup lifecycle.
export class TurnService {
  constructor(ctx, env, { fetcher = fetch, githubFetcher = fetch, now = Date.now } = {}) {
    this.ctx = ctx;
    this.env = env;
    this.fetcher = fetcher;
    this.githubFetcher = githubFetcher;
    this.now = now;
    this.tail = Promise.resolve();
    this.pending = 0;
  }

  serialize(work) {
    if (this.pending >= 24) return Promise.reject(new TurnFailure(429, 'turn-rate-limited'));
    this.pending++;
    const result = this.tail.then(work).finally(() => { this.pending--; });
    this.tail = result.catch(() => {});
    return result;
  }

  async settings() {
    return await this.ctx.storage.get('turn-settings') ?? { ...TURN_DEFAULT_SETTINGS };
  }

  async liveCredentials() {
    const entries = await this.ctx.storage.get('turn-credentials') ?? [];
    const current = entries.filter((entry) => entry.expiresAtMs > this.now());
    if (current.length !== entries.length) await this.ctx.storage.put('turn-credentials', current);
    return current;
  }

  async schedule() {
    const window = await this.ctx.storage.get('turn-issuance-window');
    if (window && window.minute !== Math.floor(this.now() / POLL_MS)) {
      await this.ctx.storage.delete('turn-issuance-window');
    } else if (window && Object.keys(window.subjects).some((key) => key.startsWith('subject:'))) {
      const subjects = {};
      const issuer = URL.canParse(this.env.ACCESS_ISSUER) ? new URL(this.env.ACCESS_ISSUER).origin : '';
      for (const [key, count] of Object.entries(window.subjects)) {
        const nextKey = key.startsWith('subject:') ? `sha256:${await hashAccessSubject({
          issuer, audience: this.env.ACCESS_AUD, sub: key.slice('subject:'.length),
        })}` : key;
        subjects[nextKey] = (subjects[nextKey] ?? 0) + count;
      }
      await this.ctx.storage.put('turn-issuance-window', { ...window, subjects });
    }
    await this.ctx.storage.put('turn-budget-instance', true);
    const current = await this.ctx.storage.getAlarm();
    const next = this.now() + POLL_MS;
    if (current === null || current > next) await this.ctx.storage.setAlarm(next);
  }

  async protection(settings = undefined, usage = undefined, entries = undefined) {
    settings ??= await this.settings();
    usage ??= await this.ctx.storage.get('turn-usage');
    entries ??= await this.liveCredentials();
    const configuration = turnConfiguration(this.env);
    const error = await this.ctx.storage.get('turn-last-error') ?? null;
    const stoppedCycle = await this.ctx.storage.get('turn-stopped-cycle');
    const limits = await this.ctx.storage.get('turn-analytics-limits');
    const now = this.now();
    const observedRate = usage?.peakEgressBytesPerSecond ?? 0;
    // A member can share its credential across five current peers. The 100Mbps
    // allowance here is an engineering reserve, not a provider throughput cap.
    const activeReserve = entries.reduce((bytes, entry) => bytes
      + Math.max(0, entry.expiresAtMs - now) / 1000 * 5 * 12500000, 0);
    // Retain the unallocated portion of the free allowance, plus a projection
    // for traffic that can still arrive before issued credentials expire.
    const reservedBytes = Math.max(TURN_QUOTA_BYTES * (100 - settings.stopPercent) / 100,
      activeReserve, observedRate * (settings.credentialTtlSeconds + 90));
    const result = { state: 'active', reason: 'ready', activeCredentials: entries.length,
      revocationAccepted: entries.filter((entry) => Number.isFinite(entry.revocationRequestedAtMs)).length,
      reservedBytes, lastError: error, updatedAtMs: now };
    if (!settings.enabled) return { ...result, state: 'disabled', reason: 'turn-disabled' };
    if (!configuration.turn || !configuration.analytics || !configuration.billing) {
      return { ...result, state: 'unavailable', reason: 'turn-not-configured' };
    }
    if (error) return { ...result, state: 'unavailable', reason: error };
    if (!hasSharedUsage(usage) || !limits?.sources?.sfu?.enabled
      || now - usage.updatedAtMs > USAGE_MAX_AGE_MS || now < usage.updatedAtMs
      || now >= usage.cycleEndAtMs) return { ...result, state: 'unavailable', reason: 'turn-usage-stale' };
    if (stoppedCycle === usage.cycleStartAtMs || usage.percent >= settings.stopPercent) {
      return { ...result, state: 'stopped', reason: 'turn-budget-exhausted' };
    }
    if (usage.sharedEgressBytes + reservedBytes >= TURN_QUOTA_BYTES) {
      return { ...result, state: 'stopped', reason: 'turn-safety-reserve' };
    }
    if (usage.percent >= settings.warningPercent) return { ...result, state: 'warning' };
    return result;
  }

  async status() {
    const settings = await this.settings();
    const usage = await this.ctx.storage.get('turn-usage') ?? null;
    const snapshot = await this.ctx.storage.get('turn-billing');
    const billing = snapshot ? { ...snapshot } : null;
    if (billing) delete billing.settledTurnRows;
    return { settings, configured: turnConfiguration(this.env), usage,
      protection: await this.protection(settings, usage), billing };
  }

  async revokeActive(credentialId) {
    const entries = await this.liveCredentials();
    // Issuance bounds this set to 24 entries. A provider outage consumes one
    // timeout window while failed revocations stay durable for the next alarm.
    const accepted = await Promise.all(entries.map((entry) => entry.username
      && !Number.isFinite(entry.revocationRequestedAtMs) && (!credentialId || entry.id === credentialId)
      ? revokeTurnCredential(this.env, entry.username, this.fetcher) : false));
    for (let index = 0; index < entries.length; index++) {
      if (accepted[index]) entries[index].revocationRequestedAtMs = this.now();
    }
    // A 204 acknowledges the request. Keep possibly usable credentials and
    // their reserved allowance until the original conservative expiry.
    await this.ctx.storage.put('turn-credentials', entries.filter((entry) => entry.expiresAtMs > this.now()));
  }

  async enforce() {
    const protection = await this.protection();
    if (['stopped', 'disabled', 'unavailable'].includes(protection.state)) {
      if (protection.state === 'stopped') {
        const usage = await this.ctx.storage.get('turn-usage');
        if (usage) await this.ctx.storage.put('turn-stopped-cycle', usage.cycleStartAtMs);
      }
      await this.revokeActive();
    }
    return protection;
  }

  async refresh(force = false) {
    await this.schedule();
    const configured = turnConfiguration(this.env);
    if (!configured.turn || !configured.analytics || !configured.billing) {
      await this.ctx.storage.put('turn-last-error', 'turn-not-configured');
      await this.enforce();
      return;
    }
    try {
      const nowMs = this.now();
      let billing = await this.ctx.storage.get('turn-billing');
      // A legacy merged interval cannot tell how much was billed for that period.
      if (force || !Array.isArray(billing?.settledTurnRows) || nowMs - billing.updatedAtMs > BILLING_MAX_AGE_MS
        || nowMs >= billing.cycleEndAtMs || nowMs < billing.updatedAtMs) {
        billing = await readTurnBilling(this.env, nowMs, this.fetcher);
        await this.ctx.storage.put('turn-billing', billing);
      }
      let limits = await this.ctx.storage.get('turn-analytics-limits');
      if (force || !limits?.sources?.sfu || nowMs - limits.updatedAtMs >= DAY_MS) {
        limits = { ...await readTurnAnalyticsLimits(this.env, this.fetcher), updatedAtMs: nowMs };
        await this.ctx.storage.put('turn-analytics-limits', limits);
      }
      const slices = turnUsageSlices(billing.cycleStartAtMs, nowMs, limits.maxDuration);
      const previous = await this.ctx.storage.get('turn-usage');
      const cache = await this.ctx.storage.get('turn-usage-slices') ?? {};
      const current = {};
      const history = new Map();
      const totals = { accountEgressBytes: 0, accountIngressBytes: 0, siteEgressBytes: 0, siteIngressBytes: 0,
        sfuEgressBytes: 0, sfuIngressBytes: 0 };
      for (const slice of slices) {
        const key = String(slice.startAtMs);
        let record = cache[key];
        const isRecent = slice.endAtMs > nowMs - 90000;
        const hasSfu = typeof record?.sfuEgressBytes === 'number' && Number.isFinite(record.sfuEgressBytes)
          && typeof record?.sfuIngressBytes === 'number' && Number.isFinite(record.sfuIngressBytes);
        if (!record || !hasSfu || record.endAtMs !== slice.endAtMs || isRecent
          || record.checkedAtMs < slice.endAtMs + 90000 || nowMs - record.checkedAtMs > 6 * BILLING_MAX_AGE_MS) {
          if (slice.startAtMs < nowMs - limits.notOlderThan * 1000) {
            if (!record || !hasSfu || record.endAtMs !== slice.endAtMs) throw new TurnFailure(503, 'turn-history-unavailable');
          } else {
            const measured = await readTurnUsageSlice(this.env, slice.startAtMs, slice.endAtMs, this.fetcher);
            const highWater = Object.fromEntries(Object.keys(totals).map((field) =>
              [field, Math.max(measured[field], record?.endAtMs === slice.endAtMs ? record[field] ?? 0 : 0)]));
            record = { ...slice, ...highWater, checkedAtMs: nowMs };
          }
        }
        current[key] = record;
        for (const field of Object.keys(totals)) totals[field] += record[field];
        const date = new Date(slice.startAtMs).toISOString().slice(0, 10);
        history.set(date, (history.get(date) ?? 0) + record.accountEgressBytes);
      }
      const sameCycle = previous?.cycleStartAtMs === billing.cycleStartAtMs;
      if (sameCycle) {
        for (const field of Object.keys(totals)) totals[field] = Math.max(totals[field], previous[field] ?? 0);
      }
      const deduplicatedTurnBytes = matchSettledTurnBytes(billing.settledTurnRows, slices, current);
      const billingExtraBytes = billing.egressBytes - deduplicatedTurnBytes;
      // SFU raw analytics may overlap both TURN paths and daily billing. Keep
      // that overlap as a conservative reserve instead of undercounting it.
      const sharedEgressBytes = Math.max(totals.accountEgressBytes + billingExtraBytes + totals.sfuEgressBytes,
        sameCycle ? previous.sharedEgressBytes : 0);
      const elapsedSeconds = sameCycle ? (nowMs - previous.updatedAtMs) / 1000 : 0;
      const observedRate = elapsedSeconds > 0 && previous.sfuEgressBytes !== undefined
        ? (totals.accountEgressBytes + totals.sfuEgressBytes - previous.accountEgressBytes - previous.sfuEgressBytes) / elapsedSeconds : 0;
      const peakEgressBytesPerSecond = Math.max(observedRate, sameCycle ? previous.peakEgressBytesPerSecond ?? 0 : 0);
      const usage = { ...totals, cycleStartAtMs: billing.cycleStartAtMs, cycleEndAtMs: billing.cycleEndAtMs,
        updatedAtMs: nowMs, sharedEgressBytes, deduplicatedTurnBytes, quotaBytes: TURN_QUOTA_BYTES,
        remainingBytes: Math.max(0, TURN_QUOTA_BYTES - sharedEgressBytes), percent: sharedEgressBytes / TURN_QUOTA_BYTES * 100,
        peakEgressBytesPerSecond, history: [...history].map(([date, egressBytes]) => ({ date, egressBytes })) };
      await this.ctx.storage.transaction(async (storage) => {
        await storage.put('turn-usage-slices', current);
        await storage.put('turn-usage', usage);
        await storage.delete('turn-last-error');
        if (!sameCycle) await storage.delete('turn-stopped-cycle');
      });
    } catch (error) {
      await this.ctx.storage.put('turn-last-error', error instanceof TurnFailure ? error.code : 'turn-analytics-unavailable');
    }
    await this.enforce();
  }

  async authorizeMember(request, member) {
    if (!this.env.TRANSFER_ROOM) throw new TurnFailure(503, 'room-binding-unavailable');
    const stub = this.env.TRANSFER_ROOM.get(this.env.TRANSFER_ROOM.idFromName(`room:${member.roomCode}`));
    const url = new URL(request.url);
    url.pathname = `/internal/transfer/turn/${member.memberId}/${member.rtcGeneration}`;
    const response = await stub.fetch(new Request(url, { headers: {
      'Cf-Access-Jwt-Assertion': request.headers.get('Cf-Access-Jwt-Assertion'),
    }, redirect: 'manual' }));
    try {
      if (!response.ok) throw new TurnFailure(response.status === 401 ? 401 : 403, 'turn-member-required');
      const value = await response.json();
      if (value.authorized !== true || !Number.isFinite(value.expiresAtMs)) throw new TurnFailure(403, 'turn-member-required');
      return value.expiresAtMs;
    } finally { response.body?.cancel().catch(() => {}); }
  }

  async credentials(request, member, identity) {
    const memberExpiresAtMs = await this.authorizeMember(request, member);
    const usage = await this.ctx.storage.get('turn-usage');
    const limits = await this.ctx.storage.get('turn-analytics-limits');
    if (!hasSharedUsage(usage) || !limits?.sources?.sfu?.enabled
      || this.now() - usage.updatedAtMs >= POLL_MS || this.now() >= usage.cycleEndAtMs) await this.refresh();
    else await this.schedule();
    const protection = await this.enforce();
    if (!['active', 'warning'].includes(protection.state)) throw new TurnFailure(503, protection.reason);
    const settings = await this.settings();
    const currentUsage = await this.ctx.storage.get('turn-usage');
    const entries = await this.liveCredentials();
    if (entries.length >= MAX_ACTIVE_CREDENTIALS) throw new TurnFailure(429, 'turn-credentials-limit');
    const nowMs = this.now();
    const minute = Math.floor(nowMs / 60000);
    const window = await this.ctx.storage.get('turn-issuance-window');
    const budget = window?.minute === minute ? window : { minute, count: 0, subjects: {} };
    const subjectKey = `sha256:${await hashAccessSubject(identity)}`;
    if (budget.count >= 30 || (budget.subjects[subjectKey] ?? 0) >= 12
      || entries.some((entry) => entry.memberId === member.memberId
        && entry.rtcGeneration === member.rtcGeneration
        && nowMs < (entry.throttleUntilAtMs ?? entry.createdAtMs + 30000))) {
      throw new TurnFailure(429, 'turn-rate-limited');
    }
    const ttl = Math.min(settings.credentialTtlSeconds,
      Math.floor((Math.min(identity.expiresAt, memberExpiresAtMs, currentUsage.cycleEndAtMs) - nowMs) / 1000));
    if (ttl < 30) throw new TurnFailure(503, 'turn-authorization-expiring');
    budget.count++;
    budget.subjects[subjectKey] = (budget.subjects[subjectKey] ?? 0) + 1;
    const reservation = { id: crypto.randomUUID(), memberId: member.memberId, rtcGeneration: member.rtcGeneration, createdAtMs: nowMs,
      expiresAtMs: nowMs + ttl * 1000 + 10000, throttleUntilAtMs: nowMs + Math.min(30000, Math.floor(ttl * 1000 / 2)) };
    await this.ctx.storage.transaction(async (storage) => {
      await storage.put('turn-credentials', [...entries, reservation]);
      await storage.put('turn-issuance-window', budget);
    });
    // Persist the reservation before calling Cloudflare. A timed-out create may
    // have succeeded upstream and continues consuming a slot until expiry.
    const generated = await generateTurnCredentials(this.env, ttl, this.fetcher);
    const current = await this.liveCredentials();
    const saved = current.find((entry) => entry.id === reservation.id);
    if (!saved) throw new TurnFailure(503, 'turn-upstream-unavailable');
    saved.username = generated.username;
    await this.ctx.storage.put('turn-credentials', current);
    // Recheck after the network call, including request cancellation and lease
    // changes. An unreturned credential is revoked or retained for alarm retry.
    try {
      if (request.signal.aborted || identity.expiresAt <= this.now()) throw new TurnFailure(503, 'turn-authorization-expiring');
      const latestMemberExpiresAtMs = await this.authorizeMember(request, member);
      const latest = await this.enforce();
      if (!['active', 'warning'].includes(latest.state)) throw new TurnFailure(503, latest.reason);
      const checkedAtMs = this.now();
      const expiresAtMs = Math.min(nowMs + ttl * 1000, latestMemberExpiresAtMs, identity.expiresAt);
      const remainingMs = expiresAtMs - checkedAtMs;
      if (request.signal.aborted || remainingMs <= 1000) throw new TurnFailure(503, 'turn-authorization-expiring');
      // A shorter room lease must allow renewal before its new deadline. Keep
      // the original reservation expiry for conservative provider accounting.
      saved.throttleUntilAtMs = Math.min(saved.throttleUntilAtMs, checkedAtMs + Math.floor(remainingMs / 2));
      await this.ctx.storage.put('turn-credentials', current);
      return jsonResponse({ iceServers: generated.iceServers, available: true,
        expiresAtMs, refreshAfterMs: Math.max(1000, Math.floor(remainingMs * 0.6)) }, 201);
    } catch (error) {
      await this.revokeActive(reservation.id);
      throw error;
    }
  }

  async save(value) {
    const settings = await this.settings();
    const next = readTurnSettings(value, settings);
    await this.ctx.storage.put('turn-settings', next);
    await this.schedule();
    await this.enforce();
    return jsonResponse(await this.status());
  }

  async alarm() {
    return this.serialize(async () => { await this.refresh(); });
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      const admin = [TURN_ADMIN_PATH, `${TURN_ADMIN_PATH}/refresh`, `${TURN_ADMIN_PATH}/settings`].includes(url.pathname);
      const identity = admin ? await requireTranslationAdmin(request, this.githubFetcher) : await verifyAccess(request, this.env);
      if (url.search || (request.headers.has('Origin') && request.headers.get('Origin') !== url.origin)) {
        throw new TurnFailure(403, 'origin-denied');
      }
      if (url.pathname === TURN_ADMIN_PATH && request.method === 'GET') {
        if (!await hasEmptyRequestBody(request)) throw new TurnFailure(400, 'body-not-allowed');
        return await this.serialize(async () => { await this.schedule(); return jsonResponse(await this.status()); });
      }
      if (request.headers.get('Origin') !== url.origin) throw new TurnFailure(403, 'origin-denied');
      if (url.pathname === `${TURN_ADMIN_PATH}/refresh` && request.method === 'POST') {
        if (!await hasEmptyRequestBody(request)) throw new TurnFailure(400, 'body-not-allowed');
        return await this.serialize(async () => { await this.refresh(true); return jsonResponse(await this.status()); });
      }
      if (url.pathname === `${TURN_ADMIN_PATH}/settings` && request.method === 'PUT') {
        const value = await readTurnJson(request);
        return await this.serialize(() => this.save(value));
      }
      if (url.pathname === TURN_CREDENTIALS_PATH && request.method === 'POST') {
        const member = readTurnMember(await readTurnJson(request));
        return await this.serialize(() => this.credentials(request, member, identity));
      }
      throw new TurnFailure(405, 'method-not-allowed');
    } catch (error) {
      if (error instanceof TurnFailure) return jsonResponse({ error: error.code }, error.status);
      // The existing GitHub check uses TranslationFailure with the same safe
      // status/code contract; retain its established authorization responses.
      if (error?.code?.startsWith('github-') || error?.code === 'translation-admin-required') {
        return jsonResponse({ error: error.code }, error.status);
      }
      return failureResponse(error);
    }
  }
}
