import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, statfs, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { chromium } from 'playwright';
import { buildTransferProductBootstrap } from './transfer-product-bootstrap-browser.mjs';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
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
  for await (const bytes of createReadStream(file, { highWaterMark: 65536 })) { sizeBytes += bytes.length; hash.update(bytes); }
  return { sizeBytes, sha256: hash.digest('hex') };
}

export async function verifyTransferProductMeasurementBrowser({ base, signed, out, runtimeRoots, scenario = 'normal' }) {
  const root = path.join(out, 'product-measurement');
  await mkdir(root);
  const report = { step: 'S117', scenario, passed: false, experimentComplete: false, phases: [], resources: {},
    sampling: { runSamples: 0, ownedIncompleteSamples: 0, rawIncompleteSamples: 0, memoryMissing: 0, cpuMissing: 0, ioMissing: 0 },
    scheduling: { targetPeriodMs: 1000, ticks: 0, lateCycles: 0, missedCycles: 0, maxLatenessMs: 0 },
    boundary: 'Complete original Astro, bounded bootstrap measurement with explicit 30ms ACK feedback, real disk File/GTK smoke. Periodic realm/ACK counters are sampled progress, not an exact per-event latency ledger. S118 retains 1MiB/16MiB/reverse/in-progress text calibration.' };
  const pages = [], contexts = [];
  let display, displayExit, isolation, server, browser, sampler, compiled;
  let phase = 'preflight', pageErrors = 0, progressSamples = 0;
  let lastSummary = null;
  const inspect = page => page.evaluate(() => window.__transferProductBootstrap.snapshot());
  async function progress(boundary, sample = false) {
    const realms = [];
    for (const page of pages) {
      const { value, realm } = await page.evaluate(() => ({ value: window.__transferProductBootstrap.snapshot(),
        realm: { realmId: window.__transferProcessRealmId, timeOrigin: performance.timeOrigin, nowMs: performance.now() } }));
      const state = value.state;
      realms.push({ ...realm, memberId: value.memberId, exact: value.exact, valid: state.valid,
        nativeCloseTiming: value.nativeCloseTiming,
        counts: value.counts, retainedDirections: state.retainedDirections,
        pendingFileAcks: state.fileAcks.current.map(item => ({ generation: item.generation, ledger: item.ledger })),
        fileAcks: state.fileAcks.counts, textAcks: state.textAcks.counts,
        complete: state.complete, restored: state.restored });
    }
    const result = await sampler.request(sample ? 'sample' : 'mark', { progress: { phase, boundary, atMs: performance.now(), realms } });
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
    const timing = { name, startedAtMs: performance.now(), minimumMs, completed: false };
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
    } finally {
      await working;
      timing.workFailure = failure?.message ?? null;
      timing.finishedAtMs = performance.now();
    }
  }
  try {
    const disk = await statfs(root);
    report.preflight = { freeBytes: disk.bavail * disk.bsize, requiredBytes: 2 * 1024 ** 3 + 3 * 32719,
      memory: (await readFile('/proc/meminfo', 'utf8')).split('\n').filter(line => /^(MemAvailable|MemTotal):/.test(line)),
      expectedBrowserBudgetMs: 180000, targetPeriodMs: 1000 };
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
    for (const subject of ['s117-source', 's117-receiver']) {
      const token = await signed({ sub: subject });
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
      assert.ok(claims.exp * 1000 - Date.now() > report.preflight.expectedBrowserBudgetMs);
      report.authorizations ??= [];
      report.authorizations.push({ subject, exp: claims.exp, issuedAtMs: Date.now(), defaultLifetimeSeconds: 300, productLeaseSeconds: 3600 });
      const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } });
      contexts.push(context);
      await context.addInitScript(() => {
        window.__transferProcessMeasurement = true;
        window.__transferProcessRealmId = `process-${crypto.randomUUID()}`;
      });
      context.setDefaultTimeout(20000);
      await context.route(`${base}${compiled.evidence.originalAsset.path}`, route => route.fulfill({ contentType: 'text/javascript', body: compiled.content }));
      const page = await context.newPage();
      page.on('pageerror', error => { pageErrors++; report.firstPageError ??= { name: error.name, message: error.message }; });
      await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
      pages.push(page);
    }
    const [source, receiver] = pages;
    phase = 'room';
    await source.getByRole('button', { name: '创建房间', exact: true }).click();
    await source.waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await source.locator('[data-action=copy-code]').textContent();
    await receiver.getByLabel('房间码', { exact: true }).fill(roomCode);
    await receiver.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all(pages.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
    await runPhase('warmup', async () => {}, 15000);
    const sourcePath = path.join(root, 'source.bin');
    await writeFile(sourcePath, Buffer.from(Array.from({ length: 32719 }, (_, index) => (index * 71 + 3) % 256)));
    report.sourceBefore = await diskHash(sourcePath);
    const target = path.join(isolation.root, 's117-received.bin');
    await runPhase('transfer', async () => {
      const chooser = source.waitForEvent('filechooser');
      await source.getByRole('button', { name: '添加附件', exact: true }).click();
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
    report.finalStates = await Promise.all(pages.map(inspect));
    assert.ok(report.authorizations.every(item => Date.now() < item.exp * 1000));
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
