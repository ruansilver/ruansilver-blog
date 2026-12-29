import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { ownedSampleQuality } from './transfer-product-measurement-browser.mjs';

// Summarize on the measurement host. Bound live data to one sampler sweep,
// two baselines and a fixed number of counters, including for the 20 GB run.
async function* lines(file) {
  const input = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of input) yield JSON.parse(line);
}
const largest = (prior, value) => Number.isFinite(value) ? Math.max(prior ?? value, value) : prior;
const smallest = (prior, value) => Number.isFinite(value) ? Math.min(prior ?? value, value) : prior;
function browserWindow() {
  return { samples: 0, missing: { memory: 0, cpu: 0, io: 0 }, setChanged: false, peakPssBytes: null, peakRssBytes: null,
    cpuTicks: null, readBytes: null, writeBytes: null, peakHeapBytes: null, path: null, pairChanges: 0, unknownSamples: 0,
    rttMinMs: null, rttMaxMs: null, pathStart: null, pathEnd: null };
}
function addProcesses(stats, rows) {
  stats.samples++;
  for (const key of Object.keys(stats.missing)) stats.missing[key] += rows.filter(row => !row[key]).length;
  if (rows.length && rows.every(r => r.memory)) {
    const sum = field => rows.reduce((n, row) => n + field(row), 0);
    stats.lastPssBytes = sum(r => r.memory.pssBytes);
    stats.firstPssBytes ??= stats.lastPssBytes;
    stats.peakPssBytes = largest(stats.peakPssBytes, stats.lastPssBytes);
    stats.peakRssBytes = largest(stats.peakRssBytes, sum(r => r.memory.rssBytes));
  }
  // Chrome may start another utility process after a download. Only identities
  // present in every sweep have a comparable baseline for cumulative counters.
  const current = new Map(rows.map(r => [r.pid + ':' + r.startTicks, r]));
  stats.baseline ??= new Map(current);
  stats.initialCount ??= current.size;
  for (const key of stats.baseline.keys()) if (!current.has(key)) stats.baseline.delete(key);
  if (!current.size || stats.initialCount !== stats.baseline.size || current.size !== stats.initialCount) stats.setChanged = true;
  function delta(field, read) {
    if (!stats.baseline.size || stats.samples < 2 || stats.missing[field]) return null;
    let value = 0;
    for (const [key, initial] of stats.baseline) {
      const diff = read(current.get(key)[field]) - read(initial[field]);
      if (!Number.isSafeInteger(diff) || diff < 0) return null;
      value += diff;
    }
    return value;
  }
  stats.stable = { count: stats.baseline.size, lastCount: current.size,
    cpuTicks: delta('cpu', v => v.utimeTicks + v.stimeTicks),
    readBytes: delta('io', v => v.read_bytes), writeBytes: delta('io', v => v.write_bytes) };
  if (!stats.setChanged) {
    for (const k of ['cpuTicks', 'readBytes', 'writeBytes']) stats[k] = stats.stable[k];
  } else stats.cpuTicks = stats.readBytes = stats.writeBytes = null;
}
async function browserResources(dir, report, main) {
  const endpoints = ['sender', 'receiver'].map(role => report.endpoints.find(e => e.role === report.roles[role]));
  const owners = endpoints.map(e => e.identity);
  const guest = endpoints.findIndex(e => e.host !== report.driverHost);
  const stats = owners.map(browserWindow);
  const range = n => n >= main.firstSample && n <= main.lastSample;
  let sample, start, end, unassigned = 0;
  const rows = new Map();
  function finish(remote = false) {
    if (!rows.size) return;
    const groups = [[], []];
    for (const row of rows.values()) {
      if (!['browser', 'GPU', 'renderer', 'utility', 'other-browser'].includes(row.role)) continue;
      let parent = row, index = -1;
      for (let i = 0; parent && i < rows.size; i++) {
        index = owners.findIndex((o, i) => (i === guest) === remote && parent.pid === o.pid && parent.startTicks === o.startTicks);
        if (index !== -1) break;
        parent = rows.get(parent.ppid);
      }
      if (index === -1) unassigned++;
      else groups[index].push(row);
    }
    groups.forEach((group, i) => {
      if ((i === guest) === remote) addProcesses(stats[i], group);
    });
    rows.clear();
  }
  for await (const row of lines(path.join(dir, 'process-samples/processes.jsonl'))) {
    if (!range(row.sample)) continue;
    if (row.sample !== sample) finish();
    start ??= row.monotonicSeconds; end = row.monotonicSeconds;
    sample = row.sample; rows.set(row.pid, row);
    assert.ok(rows.size <= 1024);
  }
  finish();
  const quality = { raw: 0, owned: 0, total: 0, gaps: {}, mainRaw: 0, mainOwned: 0 };
  const guestQuality = guest < 0 ? null : structuredClone(quality);
  function count(quality, sample, inWindow) {
    const q = ownedSampleQuality(sample);
    quality.total++; quality.raw += Number(q.rawComplete); quality.owned += Number(q.ownedMetricsComplete);
    for (const [reason, count] of Object.entries(q.errors)) {
      if (count) quality.gaps[reason] = (quality.gaps[reason] ?? 0) + count;
    }
    if (inWindow) { quality.mainRaw += Number(q.rawComplete); quality.mainOwned += Number(q.ownedMetricsComplete); }
  }
  let guestStart, guestEnd;
  for await (const entry of lines(path.join(dir, 'resource-samples.jsonl'))) {
    const inWindow = range(entry.processSample);
    count(quality, { total: entry.totals, complete: entry.processComplete, errors: entry.errors }, inWindow);
    if (guestQuality) {
      assert.equal(entry.guestSample.sample, entry.processSample);
      count(guestQuality, entry.guestSample, inWindow);
      if (inWindow) {
        for (const row of entry.guestSample.processes) {
          assert.equal(row.sample, entry.processSample);
          guestStart ??= row.monotonicSeconds; guestEnd = row.monotonicSeconds;
          rows.set(row.pid, row); assert.ok(rows.size <= 1024);
        }
        finish(true);
      }
    }
    if (!inWindow) continue;
    entry.realms.forEach((realm, i) => {
      const s = stats[i], pair = realm.paths[0];
      s.host = endpoints[i].host;
      if (realm.visibility === 'hidden') s.hiddenSamples = (s.hiddenSamples ?? 0) + 1;
      s.peakHeapBytes = largest(s.peakHeapBytes, realm.memory?.usedJSHeapSize);
      const transfer = realm.transfers[1];
      if (transfer) {
        const bytes = transfer.writtenBytes;
        assert.ok(bytes >= (s.confirmedBytes ?? 0) && bytes <= main.expected.sizeBytes);
        s.confirmedBytes = bytes;
        // The ring can overlap the previous sweep. Only compare the current
        // UI snapshot with the latest confirmed write on the same endpoint.
        const ui = realm.ui.findLast(row => row.sourceId === transfer.sourceId);
        if (ui) {
          assert.ok(ui.writtenBytes <= bytes && ui.writtenBytes >= (s.lastUiBytes ?? 0));
          s.lastUiBytes = ui.writtenBytes;
          s.maxUiLagBytes = largest(s.maxUiLagBytes, bytes - ui.writtenBytes);
        }
      }
      if (!pair || pair.path === 'unknown') s.unknownSamples++;
      else {
        if (guestQuality) assert.ok(pair.matchesLan && pair.path === 'direct');
        s.path ??= pair.path;
        if (s.path !== pair.path) s.path = 'mixed';
        if (s.pathEnd && pair.pairId !== s.pathEnd.pairId) s.pairChanges++;
        const { pairId, protocol, types, changes, sentBytes, receivedBytes, atMs } = pair;
        s.pathEnd = { pairId, protocol, types, changes, sentBytes, receivedBytes, atMs,
          matchesLan: pair.matchesLan, endpointIndices: pair.endpointIndices, state: pair.state, nominated: pair.nominated };
        s.pathStart ??= s.pathEnd;
        s.rttMinMs = smallest(s.rttMinMs, pair.rttMs); s.rttMaxMs = largest(s.rttMaxMs, pair.rttMs);
      }
    });
  }
  assert.equal(quality.total, report.resources.samples);
  for (const s of stats) {
    assert.equal(s.samples, main.lastSample - main.firstSample + 1);
    assert.equal(s.confirmedBytes, report.sizeBytes);
    delete s.baseline;
    if (unassigned) s.cpuTicks = s.readBytes = s.writeBytes = null;
    s.scope = s.setChanged || unassigned ? 'partial: stable identities only' : 'same observed identities throughout';
  }
  for (const [i, s] of stats.entries()) {
    if (guestQuality) assert.ok(!s.unknownSamples && s.path === 'direct' && s.pathStart.matchesLan && s.pathEnd.matchesLan);
    if (s.pathStart && !s.pairChanges) {
      const field = i ? 'receivedBytes' : 'sentBytes';
      s.byteGrowth = s.pathEnd[field] - s.pathStart[field];
      if (guestQuality) assert.ok(s.byteGrowth >= report.sizeBytes);
    }
  }
  return { quality, guestQuality, guestSpanSeconds: guestQuality ? guestEnd - guestStart : null,
    unassigned, sampleSpanSeconds: end - start, sender: stats[0], receiver: stats[1] };
}

async function summarize(dir) {
  const file = name => readFile(path.join(dir, name), 'utf8').then(JSON.parse);
  const result = await file('run-result.json');
  assert.equal(result.passed, true, 'Room launcher');
  const parent = await file('report.json');
  const report = JSON.parse(await readFile(path.join(parent.fileProductDownloadLarge.out, 'report.json'), 'utf8'));
  assert.deepEqual(report, parent.fileProductDownloadLarge);
  assert.ok(parent.passed && report.passed && report.sampler.transportComplete && !report.cleanupErrors.length);
  assert.equal(report.transfers.length, 3);
  if (report.driverHost && report.endpoints.some(e => e.host !== report.driverHost)) {
    const guest = report.cleanup.find(e => e.role === 'guest');
    assert.ok(guest.sampler.transportComplete && guest.displayExit.code === 0);
    assert.equal(guest.sampler.receipt.samples, report.resources.samples);
  }
  const main = report.transfers[1];
  assert.equal(main.expected.sizeBytes, report.sizeBytes);
  const resources = await browserResources(report.out, report, main);
  const peers = main.endpoints.map((peer, i) => {
    const t = peer.transfers[1], text = peer.text[0];
    const key = i ? 'received' : 'sent';
    const samples = peer.ui.filter(row => row.sourceId === t.sourceId);
    const controls = Object.fromEntries(['sent', 'received'].map(d => [d, Object.fromEntries(Object.entries(t.controls[d])
      .filter(([, v]) => v.count).map(([name, v]) => [name, v.count]))]));
    return { role: i ? 'receiver' : 'sender', hello: peer.hello, invalid: peer.invalid, overflow: peer.overflow,
      channelId: t.channelId, frames: t[key + 'Frames'], bytes: t[key + 'Bytes'], writtenBytes: t.writtenBytes, controls,
      firstAtMs: t[key + 'FirstAtMs'], lastAtMs: t[key + 'LastAtMs'], costs: t.costs, queue: t.queue,
      maxOutstandingBytes: t.maxOutstandingBytes, maxPendingBytes: t.maxPendingBytes, maxCreditBytes: t.maxCreditBytes,
      maxBufferBytes: report.mode === 'minimal' ? null : peer.summary.maxBufferedAmountBytes,
      maxAckIntervalMs: t.maxAckIntervalMs, peakBudgetBytes: peer.peakBudgetBytes, uiSamples: samples.length,
      uiEvicted: peer.uiEvicted, uiLastSpeed: samples.findLast(row => row.speedBytesPerSecond != null) ?? null,
      duringAckMs: text.messages.find(m => m.direction === 'sent').delayMs, lost: text.ledger.pending,
      afterAckMs: report.final[i].text[0].messages.find(m => m.direction === 'sent' && m.sequence === 2).delayMs };
  });
  return { pid: result.launcherPid, background: report.background, hosts: report.endpoints.map(e => e.host), mode: report.mode, direction: report.direction, startedAt: report.startedAt,
    sampleRange: [main.firstSample, main.lastSample], roles: report.roles, requestCounts: report.requestCounts,
    scriptSha256: report.endpoints[0].resources.scriptSha256, observerSha256: report.observerSha256, worker: report.worker,
    controls: report.controls, writer: main.endpoints[1].saves[1],
    catalogs: main.endpoints.map(peer => peer.catalog[1]),
    files: report.transfers.map(t => ({ name: t.name, ...t.expected, beforeAllocated: t.sourceBefore.allocatedBytes,
      afterSha256: t.sourceAfter.sha256, targetBytes: t.target.sizeBytes, targetSha256: t.target.sha256,
      browser: t.browser, diskCheckMs: t.diskCheckMs })), identity: { ...main.endpoints[1].requests[1],
      intentId: main.endpoints[1].saves[1].intentId ?? null }, timing: main.timing, peers, resources,
    ready: report.ready.map(r => ({ hello: r.hello, unexpectedVersion: r.unexpectedVersion, invalid: r.invalid, reads: r.sourceReads.count })),
    declined: report.declined.map(r => ({ phase: r.rows[0].phase, requests: r.requests.length, transfers: r.transfers.length, streams: r.streams,
      rejects: report.mode === 'minimal' ? null : r.summary.frameCounts.sent['file-reject'], reads: r.sourceReads.count, saves: r.saves.length })),
    exit: report.afterLeave.map(r => ({ protection: r.beforeUnload, budgetBytes: r.budgetBytes, busySlots: r.busySlots,
      channels: r.channels.map(c => c.state), textConfirmed: r.text[0].ledger.counts.acknowledged })) };
}

assert.ok(process.argv.length > 2, 'Pass one or more completed room output directories');
for (const dir of process.argv.slice(2)) console.log(JSON.stringify(await summarize(dir)));
