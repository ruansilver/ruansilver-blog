import { TurnFailure } from './turn-contract.mjs';
import { readTranslationJson } from './translation-contract.mjs';

const API_ROOT = 'https://api.cloudflare.com/client/v4';
const DAY_MS = 86400000;
const cleanId = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value);
const cleanToken = (value) => typeof value === 'string' && /^[!-~]{1,4096}$/.test(value);
const numeric = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function turnConfiguration(env) {
  return {
    turn: cleanId(env.CF_TURN_KEY_ID) && cleanToken(env.CF_TURN_API_TOKEN),
    analytics: cleanId(env.CF_ACCOUNT_ID) && cleanToken(env.CF_ANALYTICS_API_TOKEN),
    billing: cleanId(env.CF_ACCOUNT_ID) && cleanToken(env.CF_BILLING_API_TOKEN),
  };
}

async function requestJson(url, token, code, fetcher, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let response;
  try {
    response = await fetcher(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: controller.signal,
    });
    if (!response.ok) throw new Error();
    const value = await readTranslationJson(response, 2 * 1024 * 1024);
    if (controller.signal.aborted || value.success === false || value.errors?.length) throw new Error();
    return value;
  } catch { throw new TurnFailure(503, code); }
  finally {
    clearTimeout(timer);
    response?.body?.cancel().catch(() => {});
  }
}

async function graphql(env, query, fetcher) {
  const value = await requestJson(`${API_ROOT}/graphql`, env.CF_ANALYTICS_API_TOKEN,
    'turn-analytics-unavailable', fetcher, { query });
  const accounts = value.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) throw new TurnFailure(503, 'turn-analytics-unavailable');
  return accounts[0];
}

export async function readTurnAnalyticsLimits(env, fetcher = fetch) {
  const account = await graphql(env, `{viewer{accounts(filter:{accountTag:${JSON.stringify(env.CF_ACCOUNT_ID)}}){
    settings{callsTurnUsageAdaptiveGroups{enabled maxDuration notOlderThan maxPageSize}
      callsUsageAdaptiveGroups{enabled maxDuration notOlderThan maxPageSize}}
  }}}`, fetcher);
  const turn = account.settings?.callsTurnUsageAdaptiveGroups;
  const sfu = account.settings?.callsUsageAdaptiveGroups;
  const sources = [turn, sfu];
  if (sources.some((limits) => !limits?.enabled || !numeric(limits.maxDuration) || limits.maxDuration < 60
    || !numeric(limits.notOlderThan) || !numeric(limits.maxPageSize) || limits.maxPageSize < 1)) {
    throw new TurnFailure(503, 'turn-analytics-unavailable');
  }
  return { enabled: true, maxDuration: Math.min(turn.maxDuration, sfu.maxDuration),
    notOlderThan: Math.min(turn.notOlderThan, sfu.notOlderThan),
    maxPageSize: Math.min(turn.maxPageSize, sfu.maxPageSize), sources: { turn, sfu } };
}

export async function readTurnUsageSlice(env, startAtMs, endAtMs, fetcher = fetch) {
  const period = `datetime_geq:${JSON.stringify(new Date(startAtMs).toISOString())},datetime_lt:${JSON.stringify(new Date(endAtMs).toISOString())}`;
  const account = await graphql(env, `{viewer{accounts(filter:{accountTag:${JSON.stringify(env.CF_ACCOUNT_ID)}}){
    total:callsTurnUsageAdaptiveGroups(limit:1,filter:{${period}}){sum{egressBytes ingressBytes}}
    sfu:callsUsageAdaptiveGroups(limit:1,filter:{${period}}){sum{egressBytes ingressBytes}}
    site:callsTurnUsageAdaptiveGroups(limit:1,filter:{${period},keyId:${JSON.stringify(env.CF_TURN_KEY_ID)}}){sum{egressBytes ingressBytes}}
  }}}`, fetcher);
  const totals = (rows) => {
    if (!Array.isArray(rows) || rows.length > 1) throw new TurnFailure(503, 'turn-analytics-unavailable');
    if (!rows.length) return { egressBytes: 0, ingressBytes: 0 };
    const sum = rows[0]?.sum;
    if (!numeric(sum?.egressBytes) || !numeric(sum?.ingressBytes)) throw new TurnFailure(503, 'turn-analytics-unavailable');
    return sum;
  };
  const total = totals(account.total), site = totals(account.site), sfu = totals(account.sfu);
  return { accountEgressBytes: total.egressBytes, accountIngressBytes: total.ingressBytes,
    siteEgressBytes: site.egressBytes, siteIngressBytes: site.ingressBytes,
    sfuEgressBytes: sfu.egressBytes, sfuIngressBytes: sfu.ingressBytes };
}

function monthlyWindow(anchor, nowMs) {
  const date = new Date(anchor);
  if (!Number.isFinite(date.getTime())) throw new TurnFailure(503, 'turn-billing-unavailable');
  const boundary = (offset) => {
    const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1);
    const base = new Date(monthStart);
    const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
    return Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), Math.min(date.getUTCDate(), lastDay),
      date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds());
  };
  let months = (new Date(nowMs).getUTCFullYear() - date.getUTCFullYear()) * 12
    + new Date(nowMs).getUTCMonth() - date.getUTCMonth();
  if (boundary(months) > nowMs) months--;
  return { startAtMs: boundary(months), endAtMs: boundary(months + 1) };
}

export async function readTurnBilling(env, nowMs, fetcher = fetch) {
  const accountUrl = `${API_ROOT}/accounts/${env.CF_ACCOUNT_ID}`;
  const [information, usage] = await Promise.all([
    requestJson(`${accountUrl}/billable-usage/info`, env.CF_BILLING_API_TOKEN, 'turn-billing-unavailable', fetcher),
    requestJson(`${accountUrl}/billable-usage`, env.CF_BILLING_API_TOKEN, 'turn-billing-unavailable', fetcher),
  ]);
  if (information.result?.covered !== true || !Array.isArray(information.result.subscriptions)
    || !Array.isArray(usage.result)) throw new TurnFailure(503, 'turn-billing-unavailable');
  const realtimeRows = usage.result.filter((row) => /realtime|\bcalls\b|\bturn\b|\bmoq\b|\bsfu\b/i.test(
    `${row.ServiceName ?? ''} ${row.ServiceFamilyName ?? ''}`)
    && !/realtimekit|participant|recording|transcription|minutes/i.test(`${row.ServiceName ?? ''} ${row.ServiceFamilyName ?? ''} ${row.ConsumedUnit ?? ''}`));
  const subscriptionIds = new Set(realtimeRows.map((row) => row.SubscriptionId).filter(Boolean));
  if (env.CF_REALTIME_SUBSCRIPTION_ID) subscriptionIds.add(env.CF_REALTIME_SUBSCRIPTION_ID);
  const subscriptions = information.result.subscriptions.filter((item) =>
    (!item.end_timestamp || Date.parse(item.end_timestamp) > nowMs)
    && (!subscriptionIds.size || subscriptionIds.has(item.id)));
  if (!subscriptions.length) throw new TurnFailure(503, 'turn-billing-unavailable');
  const windows = subscriptions.map((item) => monthlyWindow(item.billing_cycle_anchor_timestamp, nowMs));
  // If the first daily record has not arrived, cover every possible active
  // subscription window. This can overcount until Realtime is identified.
  const cycleStartAtMs = Math.min(...windows.map((item) => item.startAtMs));
  const cycleEndAtMs = Math.min(...windows.map((item) => item.endAtMs));
  let egressBytes = 0;
  let turnInclusiveEgressBytes = 0;
  const settledTurnRows = [];
  for (const row of realtimeRows) {
    const periodStartAtMs = Date.parse(row.BillingPeriodStart);
    if (!Number.isFinite(periodStartAtMs) || periodStartAtMs > nowMs) throw new TurnFailure(503, 'turn-billing-unavailable');
    if (periodStartAtMs < cycleStartAtMs && Date.parse(row.ChargePeriodEnd) <= cycleStartAtMs) continue;
    const unit = String(row.ConsumedUnit).trim().toLowerCase();
    const scale = { b: 1, byte: 1, bytes: 1, gb: 1e9, gigabyte: 1e9, gigabytes: 1e9, gib: 2 ** 30 }[unit];
    if (!numeric(scale) || scale === 0 || !numeric(row.ConsumedQuantity)) throw new TurnFailure(503, 'turn-billing-unavailable');
    const bytes = row.ConsumedQuantity * scale;
    if (!numeric(bytes) || !numeric(egressBytes + bytes)) throw new TurnFailure(503, 'turn-billing-unavailable');
    egressBytes += bytes;
    const label = `${row.ServiceName ?? ''} ${row.ServiceFamilyName ?? ''}`;
    const includesTurn = /\bturn\b/i.test(label) || !/\bsfu\b|\bmoq\b/i.test(label);
    if (includesTurn) {
      turnInclusiveEgressBytes += bytes;
      const startAtMs = Date.parse(row.ChargePeriodStart), endAtMs = Date.parse(row.ChargePeriodEnd);
      // A monthly charge row may describe an ongoing period. Its observed
      // quantity cannot cover TURN that arrived later in that same period.
      if (Number.isFinite(startAtMs) && Number.isFinite(endAtMs) && startAtMs >= cycleStartAtMs
        && endAtMs > startAtMs && endAtMs <= nowMs) {
        settledTurnRows.push({ startAtMs, endAtMs, egressBytes: bytes });
      }
    }
  }
  // Preserve the merged interval summary for the admin API. Only the original
  // rows carry the individual limits needed to match analytics slices.
  const coverage = [];
  for (const interval of settledTurnRows.sort((a, b) => a.startAtMs - b.startAtMs)) {
    const last = coverage.at(-1);
    if (last && interval.startAtMs <= last.endAtMs) last.endAtMs = Math.max(last.endAtMs, interval.endAtMs);
    else coverage.push({ startAtMs: interval.startAtMs, endAtMs: interval.endAtMs });
  }
  return { updatedAtMs: nowMs, cycleStartAtMs, cycleEndAtMs, egressBytes,
    turnInclusiveEgressBytes, coverageIntervals: coverage, settledTurnRows,
    sharedUsageKnown: realtimeRows.length > 0, source: 'cloudflare-billable-usage',
    status: realtimeRows.length ? 'daily-estimate' : 'awaiting-first-billing-record' };
}

export function turnUsageSlices(startAtMs, endAtMs, maxDurationSeconds) {
  const result = [];
  let start = startAtMs;
  while (start < endAtMs) {
    const nextDay = Math.floor(start / DAY_MS) * DAY_MS + DAY_MS;
    const end = Math.min(endAtMs, nextDay, start + maxDurationSeconds * 1000);
    result.push({ startAtMs: start, endAtMs: end });
    start = end;
  }
  if (result.length > 1500) throw new TurnFailure(503, 'turn-analytics-unavailable');
  return result;
}

export async function generateTurnCredentials(env, ttl, fetcher = fetch) {
  const value = await requestJson(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_KEY_ID}/credentials/generate-ice-servers`,
    env.CF_TURN_API_TOKEN, 'turn-upstream-unavailable', fetcher, { ttl });
  if (!Array.isArray(value.iceServers) || value.iceServers.length < 1 || value.iceServers.length > 8) {
    throw new TurnFailure(503, 'turn-upstream-unavailable');
  }
  let username;
  for (const server of value.iceServers) {
    const urls = typeof server.urls === 'string' ? [server.urls] : server.urls;
    if (!Array.isArray(urls) || !urls.length || urls.length > 12
      || urls.some((url) => typeof url !== 'string'
        || !/^(?:stun|turn|turns):(?:stun|turn)\.cloudflare\.com:\d{1,5}(?:\?transport=(?:udp|tcp))?$/.test(url))) {
      throw new TurnFailure(503, 'turn-upstream-unavailable');
    }
    if (urls.some((url) => /^turns?:/.test(url))) {
      if (typeof server.username !== 'string' || !/^[!-~]{1,512}$/.test(server.username)
        || typeof server.credential !== 'string' || !/^[!-~]{1,1024}$/.test(server.credential)
        || (username && username !== server.username)) throw new TurnFailure(503, 'turn-upstream-unavailable');
      username = server.username;
    }
  }
  if (!username) throw new TurnFailure(503, 'turn-upstream-unavailable');
  return { iceServers: value.iceServers, username };
}

export async function revokeTurnCredential(env, username, fetcher = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  let response;
  try {
    response = await fetcher(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_KEY_ID}/credentials/${encodeURIComponent(username)}/revoke`, {
      method: 'POST', headers: { Authorization: `Bearer ${env.CF_TURN_API_TOKEN}` }, redirect: 'manual', signal: controller.signal,
    });
    return response.status === 204;
  } catch { return false; }
  finally { clearTimeout(timer); response?.body?.cancel().catch(() => {}); }
}
