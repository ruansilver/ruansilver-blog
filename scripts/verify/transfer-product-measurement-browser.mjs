import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, open, readFile, rm, statfs, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { chromium } from 'playwright';
import { buildTransferProductBootstrap } from './transfer-product-bootstrap-browser.mjs';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
export const TRANSFER_DELAY_CASES = [
  { id: 'baseline', writeDelayMs: 0, ackDelayMs: 0 },
  { id: 'write-5', writeDelayMs: 5, ackDelayMs: 0 },
  { id: 'write-25', writeDelayMs: 25, ackDelayMs: 0 },
  { id: 'ack-25', writeDelayMs: 0, ackDelayMs: 25 },
  { id: 'ack-100', writeDelayMs: 0, ackDelayMs: 100 },
  { id: 'combined-25-100', writeDelayMs: 25, ackDelayMs: 100 },
];
export const TRANSFER_PROGRESSIVE_CASES = [
  { id: '16m-baseline', sizeBytes: 16777216, writeDelayMs: 0, ackDelayMs: 0 },
  { id: '100mb-baseline', sizeBytes: 100000000, writeDelayMs: 0, ackDelayMs: 0 },
  { id: '100mb-write-25', sizeBytes: 100000000, writeDelayMs: 25, ackDelayMs: 0 },
  { id: '1gb-baseline', sizeBytes: 1000000000, writeDelayMs: 0, ackDelayMs: 0 },
  { id: '1gb-write-25', sizeBytes: 1000000000, writeDelayMs: 25, ackDelayMs: 0 },
];
export function resumeContinuityPlan(scenario) {
  if (!['resume-long', 'resume-smoke'].includes(scenario)) return null;
  const long = scenario === 'resume-long';
  const sizeBytes = long ? 1073741824 : 33554432;
  const writeDelayMs = 60;
  return { id: scenario, sizeBytes, writeDelayMs, ackDelayMs: 0,
    chunks: Math.ceil(sizeBytes / 16356), minimumPayloadMs: Math.ceil(sizeBytes / 16356) * writeDelayMs,
    caseBudgetMs: long ? 5400000 : 300000, initialClaimsSeconds: long ? 3900 : 90,
    disconnectAfterMs: long ? 120000 : 25000, refreshAfterMs: long ? 3300000 : 35000,
    refreshedClaimsSeconds: 5400, textPeriodMs: 10000, realHourRequired: long };
}
export function progressiveCaseBudget(configuration) {
  const measuredMiBPerSecond = configuration.writeDelayMs ? 0.514995 : 3.1988;
  const estimatedPayloadMs = configuration.sizeBytes / 1024 ** 2 / measuredMiBPerSecond * 1000;
  const caseBudgetMs = Math.ceil(estimatedPayloadMs * 1.25 + 120000);
  assert.ok(caseBudgetMs + 60000 < 3600000, 'complete progressive budget must fit the original one-hour lease');
  return { estimatedPayloadMs, caseBudgetMs, measuredMiBPerSecond, safetyFactor: 1.25,
    overheadMs: 120000, basis: 'S110 100MB slower baseline repeat and write25 native invocation to exact feedback rate, rounded down; estimate only' };
}
export function textControlPlan(reference) {
  assert.equal(reference.step, 'S110');
  assert.equal(reference.passed, true);
  assert.equal(reference.cases.length, 1);
  const sample = reference.cases[0];
  assert.equal(sample.passed, true);
  assert.ok(sample.sizeBytes > 0 && sample.sourceBefore && sample.received);
  assert.ok(sample.configuration.ackDelayMs === 0 && [0, 25].includes(sample.configuration.writeDelayMs));
  const transfer = reference.phases.find(item => item.name === 'transfer' && item.sampleId === sample.sampleId);
  assert.ok(transfer?.completed);
  assert.ok(Number.isFinite(sample.textWorkerStartedAfterTransferMs) && sample.textWorkerStartedAfterTransferMs >= 0);
  assert.ok(sample.text.length === 2 && sample.text.every((item, direction) => item.direction === direction
    && Number.isSafeInteger(item.submitted) && item.submitted > 0 && item.submitted === item.acknowledged));
  const durationMs = transfer.finishedAtMs - transfer.startedAtMs;
  const closeHash = reference.phases.find(item => item.name === 'close-hash' && item.sampleId === sample.sampleId);
  assert.ok(closeHash?.completed);
  const closeHashDurationMs = closeHash.finishedAtMs - closeHash.startedAtMs;
  assert.ok(Number.isFinite(closeHashDurationMs) && closeHashDurationMs >= 0);
  assert.ok(durationMs > sample.textWorkerStartedAfterTransferMs && durationMs < 3300000);
  return { sampleId: sample.sampleId, sizeBytes: sample.sizeBytes, durationMs, closeHashDurationMs,
    referenceConfiguration: sample.configuration,
    textWorkerStartedAfterTransferMs: sample.textWorkerStartedAfterTransferMs,
    submitted: sample.text.map(item => item.submitted),
    firstUiActionAfterTransferMs: sample.text.map(item => item.firstUiActionAfterTransferMs ?? null) };
}
export function delayCaseSize(configuration) {
  const chunkBytes = 16356, baselineBytesPerSecond = 3.51 * 1024 ** 2;
  const chunkPeriodMs = chunkBytes / baselineBytesPerSecond * 1000
    + configuration.writeDelayMs + configuration.ackDelayMs;
  const chunks = Math.floor(Math.min(45000 / chunkPeriodMs, 100000000 / chunkBytes));
  return { sizeBytes: chunks * chunkBytes, estimatedPayloadMs: chunks * chunkPeriodMs,
    targetMs: 45000, minimumSteadyMs: 30000, diagnosticCapBytes: 100000000,
    baselineBytesPerSecond, basis: 'S118 16MiB measured ~3.51MiB/s plus configured per-chunk delay; estimate only' };
}
export function ownedSampleQuality(summary) {
  return { memoryMissing: summary.total.missingMemoryCount, cpuMissing: summary.total.missingCpuCount,
    ioMissing: summary.total.missingIoCount,
    ownedMetricsComplete: summary.total.ownedCount > 0 && summary.total.missingMemoryCount === 0
      && summary.total.missingCpuCount === 0 && summary.total.missingIoCount === 0,
    rawComplete: summary.complete, errors: summary.errors };
}
async function diskHash(file) {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const bytes of createReadStream(file, { highWaterMark: 262144 })) { sizeBytes += bytes.length; hash.update(bytes); }
  return { sizeBytes, sha256: hash.digest('hex') };
}
async function diskFixture(file, sizeBytes) {
  const handle = await open(file, 'wx');
  const chunk = Buffer.alloc(262144);
  for (let index = 0; index < chunk.length; index++) chunk[index] = (index * 71 + 3) % 256;
  try {
    for (let offset = 0; offset < sizeBytes; offset += chunk.length) {
      const length = Math.min(chunk.length, sizeBytes - offset);
      const result = await handle.write(chunk, 0, length, offset);
      assert.equal(result.bytesWritten, length);
    }
  } finally { await handle.close(); }
}

export async function verifyTransferProductMeasurementBrowser({ base, signed, out, runtimeRoots, scenario = 'normal', referenceReport }) {
  const progressive = TRANSFER_PROGRESSIVE_CASES.find(item => scenario === `progressive-${item.id}`);
  const resumePlan = resumeContinuityPlan(scenario);
  let control = null;
  if (scenario === 'text-control') {
    assert.ok(referenceReport, 'text-only control requires a successful file report');
    const content = await readFile(referenceReport);
    control = { ...textControlPlan(JSON.parse(content)), referenceReport: path.resolve(referenceReport),
      referenceSha256: createHash('sha256').update(content).digest('hex') };
  }
  const progressiveBudget = resumePlan ? { caseBudgetMs: resumePlan.caseBudgetMs, estimatedPayloadMs: resumePlan.minimumPayloadMs }
    : progressive ? progressiveCaseBudget(progressive) : control
    ? { caseBudgetMs: Math.ceil(control.durationMs + control.closeHashDurationMs + 120000), estimatedPayloadMs: null } : null;
  const delayCase = resumePlan ?? progressive ?? (control ? { id: 'text-control', writeDelayMs: 0, ackDelayMs: 0 }
    : TRANSFER_DELAY_CASES.find(item => scenario === `delay-${item.id}`));
  const calibration = scenario === 'calibration' || !!delayCase;
  const root = path.join(out, 'product-measurement');
  await mkdir(root);
  const report = { step: resumePlan ? 'S007' : progressiveBudget ? 'S110' : delayCase ? 'S109' : calibration ? 'S118' : 'S117', scenario, passed: false, experimentComplete: false, phases: [], resources: {},
    control, independentRun: { driverPid: process.pid, repeatPolicy: 'Each invocation owns a fresh runtime, profile, contexts and room' },
    sampling: { runSamples: 0, ownedIncompleteSamples: 0, rawIncompleteSamples: 0, memoryMissing: 0, cpuMissing: 0, ioMissing: 0 },
    scheduling: { targetPeriodMs: 1000, ticks: 0, lateCycles: 0, missedCycles: 0, maxLatenessMs: 0 },
    boundary: 'Complete original Astro, bounded bootstrap measurement with explicit 30ms ACK feedback, real disk File/GTK smoke. Periodic realm/ACK counters are sampled progress, not an exact per-event latency ledger. S118 retains 1MiB/16MiB/reverse/in-progress text calibration.' };
  const pages = [], contexts = [], heapSessions = [];
  report.heapMeasurement = { enabled: !!progressiveBudget, reads: 0, targets: [],
    scope: 'Runtime.getHeapUsage bytes for each target isolate, not entire renderer or Chrome PSS; fields remain separate. No forced GC.' };
  let display, displayExit, isolation, server, browser, sampler, compiled;
  let phase = 'preflight', pageErrors = 0, progressSamples = 0;
  let lastSummary = null;
  let sampleId = null;
  const inspect = page => page.evaluate(() => window.__transferProductBootstrap.snapshot());
  async function observeResume() {
    const resume = report.resumeContinuity;
    if (!resume || phase !== 'transfer') return;
    const elapsedMs = performance.now() - report.roomConnectionStartedMonotonicMs;
    if (!resume.disconnectedAtMs && elapsedMs >= resumePlan.disconnectAfterMs) {
      resume.beforeDisconnect = await inspect(pages[0]);
      assert.ok(resume.beforeDisconnect.fileProgress.some(item => item.live && item.state === 'transferring' && item.writtenBytes > 0));
      await pages[0].evaluate(() => window.__transferProductBootstrap.closeRoomSocket());
      resume.disconnectedAtMs = Date.now();
    }
    if (!resume.refreshedAtMs && elapsedMs >= resumePlan.refreshAfterMs) {
      report.renewedAuthorizations = [];
      for (const [index, context] of contexts.entries()) {
        const subject = report.authorizations[index].subject;
        const exp = Math.floor(Date.now() / 1000) + resumePlan.refreshedClaimsSeconds;
        const token = await signed({ sub: subject, exp });
        await context.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': token });
        report.renewedAuthorizations.push({ subject, exp, issuedAtMs: Date.now() });
      }
      resume.refreshedAtMs = Date.now();
      resume.beforeRefresh = await Promise.all(pages.map(inspect));
    }
    const states = await Promise.all(pages.map(page => page.evaluate(() => ({
      continuity: window.__transferProductBootstrap.resumeContinuity(),
      fileProgress: window.__transferProductBootstrap.snapshot().fileProgress }))));
    for (const [direction, state] of states.entries()) {
      const continuity = state.continuity;
      assert.ok(continuity.sameMember && continuity.samePeers && continuity.sameChannels && continuity.channelsOpen
        && continuity.transferIdsPreserved, 'resume preserves the original member, native paths and transfer');
      const initial = report.authorizations[direction];
      const active = state.fileProgress.find(item => item.live && item.state === 'transferring');
      const accepted = continuity.acceptances;
      const latest = accepted.at(-1);
      const previous = resume.lastAcceptances[direction];
      if (latest && latest.socketGeneration !== previous) {
        resume.lastAcceptances[direction] = latest.socketGeneration;
        resume.events.push({ direction, elapsedMs, observedAtMs: Date.now(), acceptance: latest,
          writtenBytes: active?.writtenBytes ?? null, continuity });
        await writeFile(path.join(root, 'resume-events.json'), JSON.stringify(resume, null, 2) + '\n');
      }
      if (active && Date.now() > initial.exp * 1000) {
        const prior = resume.afterInitialClaims[direction];
        resume.afterInitialClaims[direction] = { firstWrittenBytes: prior?.firstWrittenBytes ?? active.writtenBytes,
          firstObservedAtMs: prior?.firstObservedAtMs ?? Date.now(), writtenBytes: active.writtenBytes,
          observedAtMs: Date.now(), authorizationExpiresAtMs: latest?.authorizationExpiresAtMs };
      }
      if (active && Date.now() > resume.originalAuthorizationExpiresAtMs[direction]) {
        resume.afterOriginalLease[direction] ??= { observedAtMs: Date.now(), writtenBytes: active.writtenBytes };
      }
    }
  }
  async function progress(boundary, sample = false) {
    if (sample && resumePlan) await observeResume();
    const realms = [];
    if (delayCase && sample) {
      for (const [direction, page] of pages.entries()) {
        const { stats, fileProgress } = await page.evaluate(async () => ({
          stats: await window.__transferProductBootstrap.readStats(),
          fileProgress: window.__transferProductBootstrap.snapshot().fileProgress }));
        const line = JSON.stringify({ sampleId, phase, boundary, direction, stats, fileProgress }) + '\n';
        assert.ok(Buffer.byteLength(line) <= 65536);
        await appendFile(path.join(root, 'stats.jsonl'), line);
        report.pathStats ??= { samples: 0, selectedPairs: 0, rttAvailable: 0, skipped: 0,
          directions: [0, 1].map(direction => ({ direction, connected: 0, progressing: 0 })) };
        report.pathStats.skipped += Number(stats.skipped);
        if (!stats.skipped) for (const peer of stats.peers) {
          report.pathStats.samples++; report.pathStats.selectedPairs += Number(peer.pairId !== null);
          report.pathStats.rttAvailable += Number(peer.currentRoundTripTimeSeconds !== null);
          if (peer.pairId !== null && peer.currentRoundTripTimeSeconds !== null) {
            report.pathStats.directions[direction].connected++;
            report.pathStats.directions[direction].progressing += Number(phase === 'transfer' && fileProgress.some(item =>
              item.live && item.state === 'transferring' && item.writtenBytes > 0 && item.writtenBytes < item.sizeBytes));
          }
        }
      }
    }
    for (const [pageIndex, page] of pages.entries()) {
      const { value, realm } = await page.evaluate(() => ({ value: window.__transferProductBootstrap.snapshot(),
        realm: { realmId: window.__transferProcessRealmId, timeOrigin: performance.timeOrigin, nowMs: performance.now() } }));
      let heapUsage = null;
      const heap = heapSessions[pageIndex];
      if (heap) {
        const startedAtMs = performance.now();
        const { usedSize, totalSize, embedderHeapUsedSize, backingStorageSize } = await heap.session.send('Runtime.getHeapUsage');
        const finishedAtMs = performance.now();
        assert.ok([usedSize, totalSize, embedderHeapUsedSize, backingStorageSize].every(bytes => Number.isFinite(bytes) && bytes >= 0),
          'heap measurement requires four finite nonnegative byte scalars');
        heapUsage = { isolateId: heap.isolateId, startedAtMs, finishedAtMs,
          usedSize, totalSize, embedderHeapUsedSize, backingStorageSize };
        report.heapMeasurement.reads++;
      }
      const state = value.state;
      realms.push({ ...realm, heapUsage, memberId: value.memberId, exact: value.exact, valid: state.valid,
        nativeCloseTiming: value.nativeCloseTiming, nativeGetFileTiming: value.nativeGetFileTiming,
        fileTiming: value.fileTiming, fileProgress: value.fileProgress, resumeMetadata: value.resumeMetadata,
        counts: value.counts, retainedDirections: state.retainedDirections,
        pendingFileAcks: state.fileAcks.current.map(item => ({ generation: item.generation, ledger: item.ledger })),
        fileAcks: state.fileAcks.counts, textAcks: state.textAcks.counts,
        complete: state.complete, restored: state.restored });
    }
    const result = await sampler.request(sample ? 'sample' : 'mark', {
      progress: { phase: sampleId ? `${sampleId}/${phase}` : phase, boundary, atMs: performance.now(), realms } });
    if (sample) {
      lastSummary = result; progressSamples++;
      if (report.phases.some(item => item.name === phase)) {
        const quality = ownedSampleQuality(result);
        report.sampling.runSamples++;
        report.sampling.ownedIncompleteSamples += Number(!quality.ownedMetricsComplete);
        report.sampling.rawIncompleteSamples += Number(!quality.rawComplete);
        for (const metric of ['memoryMissing', 'cpuMissing', 'ioMissing']) report.sampling[metric] += quality[metric];
        const timing = report.phases.at(-1);
        timing.samples = (timing.samples ?? 0) + 1;
        timing.ownedValidSamples = (timing.ownedValidSamples ?? 0) + Number(quality.ownedMetricsComplete);
      }
    }
    return result;
  }
  async function runPhase(name, work, minimumMs = 0) {
    phase = name;
    const timing = { name, sampleId, startedAtMs: performance.now(), minimumMs, completed: false };
    report.phases.push(timing);
    await progress('start');
    let finished = false, failure;
    const working = Promise.resolve().then(work).catch(error => { failure = error; }).finally(() => { finished = true; });
    let deadline = performance.now();
    try {
      while (!finished || performance.now() - timing.startedAtMs < minimumMs) {
        const now = performance.now();
        if (now < deadline) { await wait(Math.min(deadline - now, 50)); continue; }
        const latenessMs = now - deadline;
        report.scheduling.ticks++;
        report.scheduling.lateCycles += Number(latenessMs > 1);
        report.scheduling.maxLatenessMs = Math.max(report.scheduling.maxLatenessMs, latenessMs);
        await progress('tick', true);
        const completedAtMs = performance.now();
        const missedCycles = Math.floor(Math.max(0, completedAtMs - deadline) / 1000);
        report.scheduling.missedCycles += missedCycles;
        deadline += (missedCycles + 1) * 1000;
      }
      await working;
      if (failure) throw failure;
      await progress('end', true);
      timing.completed = true;
    } catch (error) {
      if (resumePlan) {
        report.observerFailureClosedContexts = true;
        await Promise.allSettled(contexts.map(context => context.close()));
      }
      throw error;
    } finally {
      await working;
      timing.workFailure = failure?.message ?? null;
      timing.finishedAtMs = performance.now();
    }
  }
  async function runCalibration() {
    report.cases = [];
    const sizeEstimate = progressiveBudget ?? (delayCase && delayCaseSize(delayCase));
    if (resumePlan) sizeEstimate.sizeBytes = resumePlan.sizeBytes;
    if (progressive) sizeEstimate.sizeBytes = progressive.sizeBytes;
    if (control) sizeEstimate.sizeBytes = 0;
    const plans = delayCase ? [[0, sizeEstimate.sizeBytes, 0]] : [[0, 1048576, 0], [1, 16777216, 0], [2, 1048576, 1]];
    for (const [index, sizeBytes, senderIndex] of plans) {
      sampleId = delayCase ? delayCase.id : `calibration-${index + 1}`;
      const sender = pages[senderIndex], receiver = pages[1 - senderIndex];
      const sample = { sampleId, sizeBytes, senderIndex, configuration: delayCase ?? { ackDelayMs: 0, writeDelayMs: 0 }, sizeEstimate, text: [] };
      report.cases.push(sample);
      sample.claimsRemainingMs = Math.min(...report.authorizations.map(item => item.exp * 1000 - Date.now()));
      sample.caseBudgetMs = progressiveBudget?.caseBudgetMs ?? (delayCase ? 240000 : 150000);
      if (!resumePlan) assert.ok(sample.claimsRemainingMs > sample.caseBudgetMs, 'claims must cover the complete case budget');
      if (progressiveBudget && !resumePlan) {
        sample.leaseRemainingMs = report.roomConnectionStartedAtMs + 3600000 - Date.now();
        assert.ok(sample.leaseRemainingMs > sample.caseBudgetMs, 'original room lease must cover the complete case budget');
      }
      const sourceDisk = await statfs(root), targetDisk = await statfs(isolation.root);
      sample.preflight = { sourceFreeBytes: sourceDisk.bavail * sourceDisk.bsize,
        targetFreeBytes: targetDisk.bavail * targetDisk.bsize, requiredBytes: 2 * 1024 ** 3 + 5 * sizeBytes,
        memory: (await readFile('/proc/meminfo', 'utf8')).split('\n').filter(line => /^(MemAvailable|MemTotal):/.test(line)),
        loadAverage: (await readFile('/proc/loadavg', 'utf8')).trim(), ownedFootprint: lastSummary?.total ?? null };
      assert.ok(sample.preflight.sourceFreeBytes >= sample.preflight.requiredBytes);
      assert.ok(sample.preflight.targetFreeBytes >= sample.preflight.requiredBytes);
      await writeFile(path.join(root, 'case-registration.json'), JSON.stringify({ ...sample,
        control, roomConnectionStartedAtMs: report.roomConnectionStartedAtMs,
        authorizations: report.authorizations, registeredAtMs: Date.now() }, null, 2) + '\n');
      const caseStartedAtMs = performance.now();
      const sourcePath = path.join(root, `${sampleId}-source.bin`);
      const target = path.join(isolation.root, `${sampleId}-received.bin`);
      if (!control) {
        await diskFixture(sourcePath, sizeBytes);
        sample.sourceBefore = await diskHash(sourcePath);
      }
      sample.before = await Promise.all(pages.map(inspect));
      assert.ok(sample.before.every(item => item.configuration.ackDelayMs === sample.configuration.ackDelayMs
        && item.configuration.writeDelayMs === sample.configuration.writeDelayMs && item.state.retainedDirections === 0));
      await runPhase('warmup', async () => {}, 15000);
      let finished = false;
      async function textWorker(direction) {
        const from = pages[direction], to = pages[1 - direction];
        const periodMs = resumePlan?.textPeriodMs ?? 2000;
        const summary = { direction, periodMs, phaseOffsetMs: direction * 1000, submitted: 0,
          acknowledged: 0, inProgress: 0, advancingPeriods: 0, advancedDuringAck: 0,
          rejected: 0, missed: 0, peakPending: 0, maxLatenessMs: 0 };
        sample.text.push(summary);
        let deadline = performance.now() + direction * 1000;
        let previousProgressBytes = 0;
        summary.startGate = 'after native GTK helper returned';
        if (control) summary.startGate = 'matched file-run worker offset, duration and per-direction submission count';
        summary.firstSubmittedAtMs = null;
        summary.endedReason = null;
        while (!finished && (!control || summary.submitted < control.submitted[direction])) {
          if (performance.now() < deadline) { await wait(Math.min(50, deadline - performance.now())); continue; }
          const scheduledAtMs = deadline;
          const startedAtMs = performance.now();
          summary.maxLatenessMs = Math.max(summary.maxLatenessMs, startedAtMs - deadline);
          const before = await inspect(from);
          const active = before.fileProgress.find(item => item.transferId === sample.transferId);
          if (!control && (!active?.live || ['waiting-saved', 'saving'].includes(active.state))) { summary.endedReason = active?.state ?? 'retired'; break; }
          if (!control && active.state !== 'transferring') { await wait(50); continue; }
          const sequence = before.counts.textSequences + 1;
          const text = `${report.step} ${sampleId} ${direction} ${sequence} 传输进展中的原文 <&>`;
          const peerBefore = before.state.textAcks.current.find(item => item.identity.peerId === sample.members[1 - direction]);
          try {
            summary.firstUiActionAfterTransferMs ??= performance.now() - report.phases.at(-1).startedAtMs;
            await from.getByLabel('输入消息', { exact: true }).fill(text);
            await from.getByRole('button', { name: '发送', exact: true }).click();
            summary.submitted++;
            const messageId = await from.locator('.transfer-message-text').filter({ hasText: text })
              .evaluate(element => element.closest('[data-message-id]').dataset.messageId);
            await to.locator(`[data-message-id="${messageId}"] .transfer-message-text`).waitFor();
            await from.waitForFunction(id => document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)
              ?.textContent.includes('已确认接收'), messageId, { timeout: 10000 });
            assert.equal(await to.locator(`[data-message-id="${messageId}"] .transfer-message-text`).textContent(), text);
            const after = await inspect(from);
            const peer = after.state.textAcks.current.find(item => item.identity.peerId === sample.members[1 - direction]);
            assert.equal(peer.ledger.lastSequence, sequence);
            assert.equal(peer.ledger.pending, 0);
            assert.equal(peer.ledger.counts.acknowledged, peerBefore.ledger.counts.acknowledged + 1);
            assert.equal(peer.ledger.submitToAck.count, peerBefore.ledger.submitToAck.count + 1);
            assert.equal(peer.ledger.submitToAck.unavailable, 0);
            assert.ok(after.exact && after.state.valid);
            const timing = after.textTiming;
            assert.equal(timing.sequence, sequence);
            assert.equal(timing.peerId, sample.members[1 - direction]);
            assert.ok(timing.ackedAtMs >= timing.feedbackAtMs && timing.feedbackAtMs >= timing.nativeAtMs
              && timing.nativeAtMs >= timing.submittedAtMs);
            summary.firstSubmittedAtMs ??= timing.submittedAtMs;
            const fileAtSubmit = timing.fileAtSubmit.find(item => item.transferId === sample.transferId);
            const fileAtAck = timing.fileAtAck.find(item => item.transferId === sample.transferId);
            const inProgress = !!(fileAtSubmit?.live && fileAtSubmit.state === 'transferring'
              && fileAtSubmit.writtenBytes > 0 && fileAtSubmit.writtenBytes < sizeBytes);
            const advancingPeriod = inProgress && fileAtSubmit.writtenBytes > previousProgressBytes;
            const advancedDuringAck = inProgress && fileAtAck?.writtenBytes > fileAtSubmit.writtenBytes;
            summary.acknowledged++; summary.inProgress += Number(inProgress);
            summary.advancingPeriods += Number(advancingPeriod); summary.advancedDuringAck += Number(advancedDuringAck);
            if (inProgress) previousProgressBytes = fileAtSubmit.writtenBytes;
            summary.peakPending = Math.max(summary.peakPending, peer.ledger.counts.peakPending);
            const row = { sampleId, direction, messageId, sequence, identity: peer.identity, scheduledAtMs, startedAtMs,
              timing, inProgress, advancingPeriod, advancedDuringAck,
              nativeFeedbackMs: timing.feedbackAtMs - timing.nativeAtMs,
              nativeToAcceptedMs: timing.ackedAtMs - timing.nativeAtMs,
              feedbackBasis: 'feedbackMs uses measurement-ledger send-call clock; nativeFeedbackMs uses original prototype invocation',
              submitToAckMs: peer.ledger.submitToAck.sumMs - peerBefore.ledger.submitToAck.sumMs,
              feedbackMs: peer.ledger.feedback.sumMs - peerBefore.ledger.feedback.sumMs, pending: peer.ledger.pending };
            const line = JSON.stringify(row) + '\n';
            assert.ok(Buffer.byteLength(line) <= 65536);
            await appendFile(path.join(root, `text-${direction}.jsonl`), line);
          } catch (error) { summary.rejected++; throw error; }
          deadline += periodMs;
          const missed = Math.floor(Math.max(0, performance.now() - deadline) / periodMs);
          summary.missed += missed; deadline += missed * periodMs;
        }
        summary.endedReason ??= control ? 'matched-submit-count' : 'file-workers-stopped';
      }
      await runPhase('transfer', async () => {
        sample.members = (await Promise.all(pages.map(inspect))).map(item => item.memberId);
        if (control) {
          const transferStartedAtMs = report.phases.at(-1).startedAtMs;
          await wait(Math.max(0, control.textWorkerStartedAfterTransferMs - (performance.now() - transferStartedAtMs)));
          sample.textWorkerStartedAfterTransferMs = performance.now() - transferStartedAtMs;
          const outcomes = await Promise.allSettled([textWorker(0), textWorker(1)]);
          const failure = outcomes.find(item => item.status === 'rejected');
          if (failure) throw failure.reason;
          await wait(Math.max(0, control.durationMs - (performance.now() - transferStartedAtMs)));
          finished = true;
          sample.match = { reference: control, durationMs: performance.now() - transferStartedAtMs,
            submitted: sample.text.map(item => item.submitted), noFile: true };
          assert.deepEqual(sample.match.submitted, control.submitted);
          return;
        }
        const chooser = sender.waitForEvent('filechooser');
        await sender.getByRole('button', { name: '添加附件', exact: true }).click();
        await sender.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
        await (await chooser).setFiles(sourcePath);
        await sender.getByRole('button', { name: '发送', exact: true }).click();
        const row = receiver.locator('[data-direction=receive][data-file-phase=offered]');
        await row.waitFor();
        sample.transferId = await row.getAttribute('data-transfer-id');
        sample.identities = (await Promise.all(pages.map(inspect))).map(item => item.state.directions.owners
          .find(owner => owner.identity.transferId === sample.transferId).identity);
        await receiver.bringToFront();
        await row.locator('[data-action=accept-file]').click();
        const dialog = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
          '--display', isolation.display, '--action', 'save', '--path', target,
          '--screenshot', path.join(isolation.root, `${sampleId}-picker.png`)], { timeout: 30000 });
        sample.dialog = JSON.parse(dialog.stdout);
        await writeFile(path.join(root, `${sampleId}-picker.png`), await readFile(path.join(isolation.root, `${sampleId}-picker.png`)));
        if (resumePlan) {
          await Promise.all(pages.map(page => page.evaluate(() => window.__transferProductBootstrap.captureResumeContinuity())));
          const initialStates = await Promise.all(pages.map(inspect));
          if (resumePlan.realHourRequired) for (const [direction, state] of initialStates.entries()) {
            const accepted = state.resumeMetadata.acceptances[0];
            assert.ok(Math.abs(accepted.authorizationExpiresAtMs - accepted.observedEpochMs - 3600000) < 5000);
            assert.ok(accepted.authorizationExpiresAtMs < report.authorizations[direction].exp * 1000);
          }
          report.resumeContinuity = { plan: resumePlan, events: [], lastAcceptances: [null, null],
            originalAuthorizationExpiresAtMs: initialStates.map(item => item.resumeMetadata.acceptances[0].authorizationExpiresAtMs),
            afterOriginalLease: [null, null], afterInitialClaims: [null, null] };
        }
        sample.textWorkerStartedAfterTransferMs = performance.now() - report.phases.at(-1).startedAtMs;
        const workers = [textWorker(0), textWorker(1)];
        for (const worker of workers) worker.catch(() => {});
        const saved = [
          receiver.locator(`[data-transfer-id="${sample.transferId}"][data-file-phase=saved]`).waitFor({ timeout: delayCase ? Math.max(1, sample.caseBudgetMs - (performance.now() - caseStartedAtMs) - 35000) : 60000 }),
          sender.locator(`[data-message-id="file-source:${sample.identities[senderIndex].sourceId}"][data-file-phase=saved]`).waitFor({ timeout: delayCase ? Math.max(1, sample.caseBudgetMs - (performance.now() - caseStartedAtMs) - 35000) : 60000 }),
        ];
        let failure;
        try {
          await Promise.all(saved);
        } catch (error) { failure = error; }
        finally {
          finished = true;
          const outcomes = await Promise.allSettled(workers);
          await Promise.allSettled(saved);
          failure ??= outcomes.find(item => item.status === 'rejected')?.reason;
        }
        if (failure) throw failure;
      });
      if (control) {
        const transfer = report.phases.at(-1);
        sample.match.durationMs = transfer.finishedAtMs - transfer.startedAtMs;
        sample.match.durationDeltaMs = sample.match.durationMs - control.durationMs;
        sample.match.workerStartDeltaMs = sample.textWorkerStartedAfterTransferMs - control.textWorkerStartedAfterTransferMs;
        sample.match.firstUiActionDeltaMs = sample.text.map((item, direction) => control.firstUiActionAfterTransferMs[direction] === null
          ? null : item.firstUiActionAfterTransferMs - control.firstUiActionAfterTransferMs[direction]);
      }
      if (control) {
        await runPhase('control-check', async () => {
          sample.finalStates = await Promise.all(pages.map(inspect));
          for (const state of sample.finalStates) {
            assert.ok(state.exact && state.state.valid && state.state.retainedDirections === 0);
            assert.equal(state.fileTiming, null);
            assert.deepEqual(state.fileProgress, []);
            for (const name of ['nativeWrite', 'nativeClose', 'nativeAbort']) assert.equal(state.counts[name], 0);
          }
          assert.ok(sample.text.every(item => item.submitted === item.acknowledged && !item.rejected && !item.missed && item.peakPending <= 1));
        }, control.closeHashDurationMs);
      } else await runPhase('close-hash', async () => {
        sample.sourceAfter = await diskHash(sourcePath);
        sample.received = await diskHash(target);
        assert.deepEqual(sample.sourceBefore, sample.sourceAfter);
        assert.deepEqual(sample.sourceBefore, sample.received);
        sample.saved = await Promise.all(pages.map(inspect));
        assert.ok(sample.saved.every(item => item.exact && item.activation && item.state.valid && item.counts.nativeAbort === 0));
        const sent = sample.saved[senderIndex], received = sample.saved[1 - senderIndex];
        const close = received.nativeCloseTiming;
        assert.deepEqual(close.identity, sample.identities[1 - senderIndex]);
        assert.equal(close.ordinal, sample.before[1 - senderIndex].counts.nativeClose + 1);
        assert.equal(close.status, 'resolved');
        assert.ok(close.settledAtMs >= close.invokedAtMs);
        assert.equal(sent.counts.nativeClose, sample.before[senderIndex].counts.nativeClose);
        assert.equal(sent.fileTiming.transferId, sample.transferId);
        assert.equal(sent.fileTiming.acknowledgedBytes, sizeBytes);
        assert.equal(sent.fileTiming.terminal, 'saved');
        assert.equal(sent.fileTiming.sha256, sample.sourceBefore.sha256);
        assert.equal(received.fileTiming.sha256, sample.sourceBefore.sha256);
        assert.ok(sent.fileTiming.lastAckAtMs > sent.fileTiming.firstChunkAtMs);
        sample.payloadDurationMs = delayCase
          ? sent.fileTiming.lastFeedbackAtMs - sent.fileTiming.firstChunkInvokedAtMs
          : sent.fileTiming.lastAckAtMs - sent.fileTiming.firstChunkAtMs;
        sample.payloadMiBPerSecond = sizeBytes / 1024 ** 2 / (sample.payloadDurationMs / 1000);
        sample.payloadTimingBasis = 'Same source realm: first successful native send return observer to last business-accepted exact ACK. Native invocation/feedback endpoints remain a separate S109 refinement.';
        assert.equal(received.state.ackScheduling.scheduled, sample.configuration.ackDelayMs ? received.counts.ackNativeSend : 0);
        assert.equal(received.state.ackScheduling.succeeded, received.counts.ackNativeSend);
        if (delayCase) {
          assert.equal(sent.fileTiming.feedbackBytes, sizeBytes);
          assert.equal(sent.fileTiming.nativeFeedback.count, sent.fileTiming.chunks);
          assert.equal(sent.fileTiming.pendingChunk, null);
          assert.ok(sent.fileTiming.lastAckAtMs >= sent.fileTiming.lastFeedbackAtMs);
          assert.ok(sent.fileTiming.firstChunkAtMs >= sent.fileTiming.firstChunkInvokedAtMs);
          const getFile = received.nativeGetFileTiming;
          assert.deepEqual(getFile.identity, sample.identities[1 - senderIndex]);
          assert.equal(getFile.status, 'resolved');
          assert.ok(getFile.invokedAtMs >= close.settledAtMs && getFile.settledAtMs >= getFile.invokedAtMs);
          sample.payloadTimingBasis = 'Same source realm, first successful native chunk invocation to last exact ACK receive-entry. Business acceptance and successful native return remain separate endpoints.';
          sample.steady = { durationPassed: sample.payloadDurationMs >= 30000,
            textPassed: sample.text.every(item => item.inProgress >= 10 && item.advancingPeriods >= 10) };
          sample.steady.forwardToS110 = !sample.steady.durationPassed || !sample.steady.textPassed;
          const requiresSteady = resumePlan ? resumePlan.realHourRequired : progressive ? sizeBytes === 1000000000 || progressive.writeDelayMs > 0 : delayCase.id !== 'baseline';
          if (requiresSteady) assert.ok(sample.steady.durationPassed && sample.steady.textPassed, 'steady delay evidence');
          assert.equal(received.state.save.delay.counts.nativeResolved, sample.configuration.writeDelayMs ? received.counts.nativeWrite : 0);
          assert.equal(received.state.save.delay.counts.scheduled, sample.configuration.writeDelayMs ? received.counts.nativeWrite : 0);
          assert.ok(report.pathStats.directions.every(item => item.connected > 0 && item.progressing > 0),
            'each original PC has selected path and RTT during actual file progress');
          sample.text.forEach(item => {
            const own = sample.saved[item.direction].fileTiming;
            item.acceptToFirstSubmitMs = item.firstSubmittedAtMs === null ? null : item.firstSubmittedAtMs - own.acceptAtMs;
            item.firstChunkToFirstSubmitMs = item.direction === senderIndex && item.firstSubmittedAtMs !== null
              ? item.firstSubmittedAtMs - own.firstChunkInvokedAtMs : null;
          });
        }
        if (sizeBytes === 16777216) assert.ok(sample.text.every(item => item.inProgress >= 2 && item.advancingPeriods >= 2),
          'bidirectional text across multiple real file progress periods');
        assert.ok(sample.text.every(item => item.submitted === item.acknowledged && !item.rejected && !item.missed && item.peakPending <= 1));
        if (resumePlan) {
          const resume = report.resumeContinuity;
          resume.final = await Promise.all(pages.map(page => page.evaluate(() => window.__transferProductBootstrap.resumeContinuity())));
          assert.ok(resume.disconnectedAtMs && resume.refreshedAtMs);
          assert.ok(sample.payloadDurationMs >= resumePlan.minimumPayloadMs);
          assert.equal(received.counts.nativeWrite - sample.before[1 - senderIndex].counts.nativeWrite, resumePlan.chunks);
          for (const [direction, state] of resume.final.entries()) {
            assert.ok(state.sameMember && state.samePeers && state.sameChannels && state.channelsOpen && state.transferIdsPreserved);
            assert.ok(state.acceptances.length >= (direction === 0 ? 3 : 2));
            const initial = state.acceptances[0];
            assert.equal(initial.type, 'join-accepted');
            for (const [index, accepted] of state.acceptances.entries()) {
              assert.equal(accepted.memberId, initial.memberId);
              assert.equal(accepted.rtcGeneration, initial.rtcGeneration);
              if (index) {
                assert.equal(accepted.type, 'resume-accepted');
                assert.ok(accepted.socketGeneration > state.acceptances[index - 1].socketGeneration);
              }
            }
            if (direction === 0) assert.ok(state.acceptances.some(item => item.type === 'resume-accepted'
              && item.observedEpochMs >= resume.disconnectedAtMs && item.observedEpochMs < resume.refreshedAtMs),
            'forced disconnect recovers before later credential refresh');
            const fresh = state.acceptances.find(item => item.type === 'resume-accepted'
              && item.observedEpochMs >= resume.refreshedAtMs
              && item.authorizationExpiresAtMs > report.authorizations[direction].exp * 1000);
            assert.ok(fresh, 'automatic rotation accepts updated same-subject credentials');
            const afterClaims = resume.afterInitialClaims[direction];
            assert.ok(afterClaims && afterClaims.writtenBytes > afterClaims.firstWrittenBytes,
              'original credentials expire during continuing real file progress');
            if (resumePlan.realHourRequired) assert.ok(resume.afterOriginalLease[direction]);
          }
          resume.actualElapsedMs = performance.now() - report.roomConnectionStartedMonotonicMs;
          if (resumePlan.realHourRequired) assert.ok(resume.actualElapsedMs > 3600000);
          await writeFile(path.join(root, 'resume-events.json'), JSON.stringify(resume, null, 2) + '\n');
        }
      });
      await runPhase('post-save-idle', async () => {}, 30000);
      sample.elapsedMs = performance.now() - caseStartedAtMs;
      assert.ok(sample.elapsedMs <= sample.caseBudgetMs, 'complete case fits registered budget');
      sample.passed = true;
    }
    assert.ok(report.phases.every(item => item.ownedValidSamples > 0));
    report.experimentComplete = report.sampling.ownedIncompleteSamples === 0;
  }
  try {
    const disk = await statfs(root);
    report.preflight = { freeBytes: disk.bavail * disk.bsize, requiredBytes: 2 * 1024 ** 3 + 3 * 32719,
      memory: (await readFile('/proc/meminfo', 'utf8')).split('\n').filter(line => /^(MemAvailable|MemTotal):/.test(line)),
      expectedBrowserBudgetMs: delayCase ? 300000 : calibration ? 240000 : 180000, targetPeriodMs: 1000 };
    if (calibration) {
      report.preflight.requiredBytes = 2 * 1024 ** 3 + 5 * (1048576 + 16777216 + 1048576);
      report.boundary = 'S118 fixed 1MiB/16MiB forward and 1MiB reverse calibration, explicit zero write/ACK delay. Real disk File/GTK, exact source/receiver/host hashes and in-progress real UI text. Finite 1Hz owned samples retain missing metrics and exit gaps. S109 retains steady delay matrix and ten progressing text periods.';
    }
    if (delayCase) {
      report.preflight.requiredBytes = 2 * 1024 ** 3 + 5 * delayCaseSize(delayCase).sizeBytes;
      report.boundary = 'S109 isolated real disk delay case, original product settings, exact source-realm invocation/feedback and UI text, native selected-path getStats, finite owned sampling with explicit gaps. Baseline steady gaps pass forward to S110.';
    }
    if (progressiveBudget) {
      report.preflight.requiredBytes = 2 * 1024 ** 3 + 5 * (resumePlan?.sizeBytes ?? progressive?.sizeBytes ?? 0);
      report.preflight.expectedBrowserBudgetMs = progressiveBudget.caseBudgetMs + 60000;
      report.boundary = control
        ? 'S110 matched text-only real UI/RTC control, no file offered or file I/O. Full raw sampling and actual DOM history retained.'
        : 'S110 exact-size native disk File, isolated repeat, original product lease, explicit zero ACK and selected write delay. Full raw owned sampling and actual DOM text history retained.';
    }
    if (resumePlan) report.boundary = 'S007 real disk File/GTK and original RTC continuity through abnormal WS close, natural production rotation and controlled signed-claim replacement. Real-hour acceptance applies only to resume-long. External Access/TURN remains M07.';
    assert.ok(report.preflight.freeBytes >= report.preflight.requiredBytes);
    compiled = await buildTransferProductBootstrap(root);
    report.build = compiled.evidence;
    phase = 'display-start';
    display = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
    report.resources.displayProcess = await processIdentity(display.pid, 'Node-driver');
    displayExit = new Promise(resolve => {
      display.once('error', error => resolve({ code: null, error: error.code }));
      display.once('close', (code, signal) => resolve({ code, signal }));
    });
    let displayLog = '';
    display.stderr.on('data', bytes => { report.resources.displayStderrBytes = (report.resources.displayStderrBytes ?? 0) + bytes.length; });
    isolation = await new Promise((resolve, reject) => {
      display.stdout.on('data', bytes => {
        if (displayLog.length + bytes.length > 65536) { reject(new Error('display-line-capacity')); return; }
        displayLog += bytes;
        if (displayLog.includes('\n')) {
          try { resolve(JSON.parse(displayLog.split('\n')[0])); } catch (error) { reject(error); }
        }
      });
      display.once('error', reject);
      display.once('close', code => reject(new Error(`display-readiness-${code}`)));
    });
    report.resources.isolation = isolation;
    phase = 'browser-start';
    server = await chromium.launchServer({ channel: 'chrome', headless: false,
      ...(scenario === 'startup-failure' ? { executablePath: path.join(root, 'missing-chrome') } : {}),
      env: { ...process.env, DISPLAY: isolation.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/s117-owned-no-bus', GTK_USE_PORTAL: '0' },
      args: ['--no-sandbox', '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] });
    const browserRoot = await processIdentity(server.process().pid, 'browser');
    assert.ok(browserRoot);
    report.resources.browserRoot = browserRoot;
    // Playwright owns this exact temporary profile. Remove only after root exit.
    const args = (await readFile(`/proc/${browserRoot.pid}/cmdline`, 'utf8')).split('\0');
    report.resources.profile = args.find(argument => argument.startsWith('--user-data-dir='))?.slice(16);
    assert.ok(report.resources.profile);
    const roots = [await processIdentity(process.pid, 'Node-driver'), ...runtimeRoots, browserRoot];
    sampler = await startTransferProcessSampler(path.join(root, 'process-samples'), roots);
    report.resources.sampler = sampler.identity;
    report.registration = sampler.registration;
    await progress('registered', true);
    browser = await chromium.connect(server.wsEndpoint());
    for (const subject of [calibration ? 's118-a' : 's117-source', calibration ? 's118-b' : 's117-receiver']) {
      const lifetimeSeconds = resumePlan?.initialClaimsSeconds ?? (progressiveBudget ? Math.ceil(report.preflight.expectedBrowserBudgetMs / 1000) + 120 : delayCase ? 600 : null);
      const token = await signed({ sub: subject, ...(lifetimeSeconds ? { exp: Math.floor(Date.now() / 1000) + lifetimeSeconds } : {}) });
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
      if (!resumePlan) assert.ok(claims.exp * 1000 - Date.now() > report.preflight.expectedBrowserBudgetMs);
      report.authorizations ??= [];
      report.authorizations.push({ subject, exp: claims.exp, issuedAtMs: Date.now(), defaultLifetimeSeconds: 300, explicitCaseLifetimeSeconds: lifetimeSeconds, productLeaseSeconds: 3600 });
      const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } });
      contexts.push(context);
      await context.addInitScript(({ enabled, configuration }) => {
        window.__transferProcessMeasurement = true;
        window.__transferProcessCalibration = enabled;
        if (configuration) window.__transferProcessDelayCase = configuration;
        window.__transferProcessRealmId = `process-${crypto.randomUUID()}`;
      }, { enabled: calibration, configuration: delayCase });
      context.setDefaultTimeout(20000);
      await context.route(`${base}${compiled.evidence.originalAsset.path}`, route => route.fulfill({ contentType: 'text/javascript', body: compiled.content }));
      const page = await context.newPage();
      page.on('pageerror', error => { pageErrors++; report.firstPageError ??= { name: error.name, message: error.message }; });
      await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
      pages.push(page);
      if (progressiveBudget) {
        const heap = { session: await context.newCDPSession(page), isolateId: null };
        heapSessions.push(heap);
        heap.isolateId = (await heap.session.send('Runtime.getIsolateId')).id;
        assert.ok(typeof heap.isolateId === 'string' && heap.isolateId.length > 0);
        report.heapMeasurement.targets.push({ pageIndex: pages.length - 1, isolateId: heap.isolateId });
      }
    }
    const [source, receiver] = pages;
    phase = 'room';
    report.roomConnectionStartedAtMs = Date.now(); // Conservative lower bound before either original WS is opened.
    report.roomConnectionStartedMonotonicMs = performance.now();
    await source.getByRole('button', { name: '创建房间', exact: true }).click();
    await source.waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await source.locator('[data-action=copy-code]').textContent();
    await receiver.getByLabel('房间码', { exact: true }).fill(roomCode);
    await receiver.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all(pages.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
    if (calibration) {
      if (delayCase) await progress('connected', true);
      await runCalibration();
    } else {
    await runPhase('warmup', async () => {}, 15000);
    const sourcePath = path.join(root, 'source.bin');
    await writeFile(sourcePath, Buffer.from(Array.from({ length: 32719 }, (_, index) => (index * 71 + 3) % 256)));
    report.sourceBefore = await diskHash(sourcePath);
    const target = path.join(isolation.root, 's117-received.bin');
    await runPhase('transfer', async () => {
      const chooser = source.waitForEvent('filechooser');
      await source.getByRole('button', { name: '添加附件', exact: true }).click();
      await source.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
      await (await chooser).setFiles(sourcePath);
      await source.getByRole('button', { name: '发送', exact: true }).click();
      const row = receiver.locator('[data-direction=receive][data-file-phase=offered]');
      await row.waitFor();
      const transferId = await row.getAttribute('data-transfer-id');
      report.transferId = transferId;
      report.sourceIdentity = (await inspect(source)).state.directions.owners.find(item => item.identity.transferId === transferId).identity;
      if (scenario === 'cancel') {
        report.approval = (await inspect(receiver)).state.directions.owners.find(item => item.identity.transferId === transferId).identity;
        await receiver.evaluate(identity => window.__transferProductBootstrap.cancelOwnedSave(identity), report.approval);
      }
      await receiver.bringToFront();
      await row.locator('[data-action=accept-file]').click();
      const dialog = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
        '--display', isolation.display, '--action', 'save', '--path', target, '--screenshot', path.join(isolation.root, 's117-picker.png')], { timeout: 30000 });
      report.dialog = JSON.parse(dialog.stdout);
      await writeFile(path.join(root, 'picker.png'), await readFile(path.join(isolation.root, 's117-picker.png')));
      if (scenario === 'cancel') {
        await Promise.all(pages.map(page => page.waitForFunction(() => window.__transferProductBootstrap.snapshot().state.retainedDirections === 0)));
        report.cancelled = true;
      } else {
        await Promise.all([
          receiver.locator(`[data-transfer-id="${transferId}"][data-file-phase=saved]`).waitFor(),
          source.locator(`[data-message-id="file-source:${report.sourceIdentity.sourceId}"][data-file-phase=saved]`).waitFor(),
        ]);
      }
    });
    if (scenario === 'normal') {
      await runPhase('close-hash', async () => {
        report.sourceAfter = await diskHash(sourcePath);
        report.received = await diskHash(target);
        assert.deepEqual(report.received, report.sourceBefore);
        assert.deepEqual(report.sourceAfter, report.sourceBefore);
        report.saved = await Promise.all(pages.map(inspect));
        assert.ok(report.saved.every(item => item.exact && item.state.valid && item.counts.nativeAbort === 0));
        assert.equal(report.saved[1].counts.nativeClose, 1);
      });
      await runPhase('post-save-idle', async () => {}, 30000);
      assert.ok(report.phases.every(item => item.ownedValidSamples > 0));
      assert.equal(report.saved[1].nativeCloseTiming.status, 'resolved');
      assert.ok(report.saved[1].nativeCloseTiming.settledAtMs >= report.saved[1].nativeCloseTiming.invokedAtMs);
      report.experimentComplete = report.sampling.ownedIncompleteSamples === 0;
    } else {
      const cancelled = await inspect(receiver);
      assert.equal(cancelled.counts.nativeAbort, 1);
      assert.equal(cancelled.counts.nativeWrite, 0);
      report.skippedPhases = ['close-hash', 'post-save-idle'];
    }
    }
    report.finalStates = await Promise.all(pages.map(inspect));
    assert.ok((resumePlan ? report.renewedAuthorizations : report.authorizations).every(item => Date.now() < item.exp * 1000));
    assert.equal(pageErrors, 0);
    assert.ok(lastSummary.groups.browser.ownedCount >= 1);
    assert.ok(lastSummary.groups.renderer.ownedCount >= 2);
    assert.ok(lastSummary.groups.utility.ownedCount >= 1);
    assert.ok(lastSummary.groups.GPU.ownedCount >= 1);
    assert.ok(lastSummary.groups['wrangler-workerd'].ownedCount >= 2);
    report.passed = true;
  } catch (error) {
    report.failure = { phase, name: error.name, message: error.message, stack: error.stack };
    report.samplerStartFailure = error.sampler ?? null;
  } finally {
    phase = 'cleanup';
    report.productCleanup = await Promise.all(pages.map(async page => {
      try {
        await page.evaluate(() => window.__transferProductBootstrap.stop());
        await page.waitForFunction(() => {
          const item = window.__transferProductBootstrap.snapshot();
          return item.state.restored && item.state.retainedDirections === 0 && !item.state.teardown.pending && item.peersClosed && item.socketClosed;
        }, null, { timeout: 20000 });
        await page.evaluate(() => window.__transferProductBootstrap.restore());
        return await inspect(page);
      } catch (error) { return { unknown: error.name }; }
    }));
    report.resources.cleanupFailures = [];
    async function cleanup(name, work) {
      try { return await work(); }
      catch (error) { report.resources.cleanupFailures.push({ name, error: error.message }); return undefined; }
    }
    if (sampler) await cleanup('final-live-sample', () => progress('before-browser-close', true));
    report.resources.heapSessionDetach = await Promise.allSettled(heapSessions.map(heap => heap.session.detach()));
    report.resources.contextClose = await Promise.allSettled(contexts.map(context => context.close()));
    report.resources.browserClose = server ? await Promise.allSettled([server.close()]) : [];
    if (sampler) {
      await cleanup('browser-exit-sample', async () => {
        const deadline = performance.now() + 5000;
        do {
          report.exitSample = await sampler.request('sample', { progress: { phase, boundary: 'browser-exited', atMs: performance.now(), realms: [] } });
          if (report.exitSample.browserIdentities.length === 0) break;
          await wait(100);
        } while (performance.now() < deadline);
        report.resources.browserTreeExited = report.exitSample.browserIdentities.length === 0;
      });
      report.samplerStop = await cleanup('sampler-stop', () => sampler.stop());
      report.progressSamples = progressSamples;
      report.sampling.rawComplete = report.samplerStop?.receipt?.complete ?? null;
      await cleanup('sampler-stop-receipt', () => writeFile(path.join(root, 'sampler-stop.json'), JSON.stringify(report.samplerStop, null, 2) + '\n'));
    }
    if (display) {
      await cleanup('display-eof', async () => { display.stdin.end(); });
      report.resources.displayExit = await displayExit;
    }
    if (isolation) report.resources.isolationClosed = await cleanup('display-closed-receipt', async () => JSON.parse(await readFile(path.join(isolation.root, 'isolation-closed.json'), 'utf8')));
    const browserRoot = report.resources.browserRoot;
    const remaining = browserRoot && await cleanup('browser-root-postcheck', () => processIdentity(browserRoot.pid, 'browser'));
    report.resources.browserRootExited = null;
    if (browserRoot && remaining !== undefined) {
      report.resources.browserRootExited = remaining === null || remaining.startTicks !== browserRoot.startTicks;
    }
    if (report.resources.profile && report.resources.browserRootExited && report.resources.browserTreeExited) {
      await cleanup('profile-remove', async () => {
        await rm(report.resources.profile, { recursive: true, force: true });
        report.resources.profileRemoved = true;
      });
    }
    report.pageErrors = pageErrors;
    report.samplingBoundary = 'Raw complete retains all /proc candidate noise and the explicit browser-exit gap. Bridge completion certifies stop return, writer close and Python wait. Experiment completeness also requires phase coverage.';
    if (report.productCleanup.some(item => !item.state?.complete || !item.restored)
      || report.resources.heapSessionDetach.some(item => item.status === 'rejected')
      || report.resources.contextClose.some(item => item.status === 'rejected')
      || report.resources.browserClose.some(item => item.status === 'rejected')
      || report.resources.displayExit?.code !== 0 || !report.resources.browserRootExited
      || !report.resources.browserTreeExited || !report.resources.profileRemoved
      || !report.samplerStop?.transportComplete || report.resources.cleanupFailures.length) report.passed = false;
    await writeFile(path.join(out, 'product-measurement-report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  if (!report.passed) throw new Error(`Product measurement verification failed at ${report.failure?.phase ?? 'cleanup'}`);
  return report;
}
