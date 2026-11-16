import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createTransferProductProbePlugin } from './transfer-product-probe.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function identity(pid) {
  try { return { pid, startTicks: (await readFile(`/proc/${pid}/stat`, 'utf8')).split(')').at(-1).trim().split(/\s+/)[19] }; }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
async function diskHash(file) {
  const hash = createHash('sha256'); let sizeBytes = 0;
  for await (const bytes of createReadStream(file, { highWaterMark: 65536 })) { sizeBytes += bytes.length; hash.update(bytes); }
  return { sizeBytes, sha256: hash.digest('hex') };
}

export async function buildTransferProductBootstrap(root) {
  const astro = await readFile('src/pages/transfer.astro', 'utf8');
  const scripts = [...astro.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const bootstrap = scripts[0][1];
  const html = await readFile('dist/transfer/index.html', 'utf8');
  const assets = [...html.matchAll(/<script[^>]+src="([^"\s]*transfer\.astro_astro_type_script[^"\s]+)"/g)];
  assert.equal(assets.length, 1);
  const assetPath = assets[0][1];
  const originalAsset = await readFile(path.join('dist', assetPath));
  const consumer = path.resolve('scripts/verify/transfer-product-bootstrap-probe.mjs');
  const sources = [];
  const options = { stdin: { contents: bootstrap, loader: 'ts', resolveDir: path.resolve('src/pages'), sourcefile: 'transfer-bootstrap.ts' },
    bundle: true, write: false, platform: 'browser', format: 'esm' };
  const plain = await build(options);
  const built = await build({ ...options, plugins: [{ name: 'transfer-bootstrap-owned-cleanup', setup(builder) {
    builder.onResolve({ filter: /^\.\.\/lib\/transfer\/transfer-controller$/ }, () => ({ path: consumer }));
  } }, createTransferProductProbePlugin({ probeModule: consumer, onSource: source => sources.push(source) })] });
  assert.equal(sources.length, 6);
  assert.equal(sources.reduce((total, source) => total + source.sites, 0), 57);
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'bootstrap.ts'), bootstrap);
  await writeFile(path.join(root, 'instrumented.js'), built.outputFiles[0].text);
  return { content: built.outputFiles[0].text, evidence: { astroSha256: digest(astro), bootstrapSha256: digest(bootstrap),
    originalAsset: { path: assetPath, sizeBytes: originalAsset.length, sha256: digest(originalAsset) },
    instrumentedSha256: digest(built.outputFiles[0].text), plainBootstrapSha256: digest(plain.outputFiles[0].text), sources } };
}

export async function verifyTransferProductBootstrapBrowser({ base, signed, out }) {
  const root = path.join(out, 'product-bootstrap');
  const compiled = await buildTransferProductBootstrap(root);
  const report = { step: 'S151', passed: false, checks: [], build: compiled.evidence, resources: {}, samples: [], textSamples: [],
    boundary: 'Complete original Astro bootstrap, signed Pages/DO/room-session, native RTC and controller/dispatch/FileSave. Realm-owned sentinels and measurement span normal room/mount generations. Original synchronous Astro cleanup, bounded retirement, complete stop/restore/reinstallation and bidirectional small native saves are observed separately from the native held-I/O owner matrices. Chrome tree/IPC and S118 calibration remain separate.' };
  let display, displayExit, isolation, context, browserRoot;
  let displayLog = '', displayErrors = '', stage = 'display', pageErrors = 0;
  const pages = [], contexts = [];
  const inspect = page => page.evaluate(() => window.__transferProductBootstrap.snapshot());
  const check = (name, value) => { assert.ok(value, name); report.checks.push({ name, passed: true }); };
  try {
    display = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
    report.resources.displayProcess = await identity(display.pid);
    displayExit = new Promise((resolve, reject) => { display.once('error', reject); display.once('exit', (code, signal) => resolve({ code, signal })); });
    display.stderr.on('data', data => { displayErrors += data; });
    isolation = await new Promise((resolve, reject) => {
      display.stdout.on('data', data => { displayLog += data; if (displayLog.includes('\n')) {
        try { resolve(JSON.parse(displayLog.split('\n')[0])); } catch (error) { reject(error); }
      } });
      display.once('error', reject); display.once('exit', code => reject(new Error(`Display readiness ${code}`)));
    });
    report.resources.isolation = isolation;
    const profile = path.join(isolation.root, 'bootstrap-profile'); report.resources.profile = profile;
    context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false, viewport: { width: 1280, height: 820 },
      env: { ...process.env, DISPLAY: isolation.display, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/s136-owned-no-bus', GTK_USE_PORTAL: '0' },
      args: ['--no-sandbox', '--no-proxy-server', '--proxy-bypass-list=<-loopback>', '--window-size=1280,900'] });
    for (const entry of await readdir('/proc')) if (/^\d+$/.test(entry)) {
      try {
        const args = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0');
        if (args.includes(`--user-data-dir=${profile}`) && !args.some(arg => arg.startsWith('--type='))) browserRoot = await identity(Number(entry));
      } catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error; }
    }
    assert.ok(browserRoot); report.resources.browserRoot = browserRoot;
    const browser = context.browser();
    async function pageFor(subject) {
      const issuedAtMs = Date.now(), token = await signed({ sub: subject });
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
      assert.equal(claims.sub, subject); assert.ok(claims.exp * 1000 - issuedAtMs > 295000);
      const owned = await browser.newContext({ viewport: { width: 1280, height: 820 }, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } });
      contexts.push(owned);
      owned.on('page', page => page.on('dialog', async dialog => {
        assert.ok(['confirm', 'beforeunload'].includes(dialog.type()));
        if (dialog.type() === 'confirm') assert.equal(dialog.message(), '仍有文件传输或资源清理未完成，离开会取消传输。确定离开？');
        (report.leaveDialogs ??= []).push({ type: dialog.type(), accepted: true });
        await dialog.accept();
      }));
      owned.setDefaultTimeout(20000);
      await owned.route(`${base}${compiled.evidence.originalAsset.path}`, route => route.fulfill({ contentType: 'text/javascript', body: compiled.content }));
      const page = await owned.newPage(); pages.push(page);
      report.authorizations ??= [];
      report.authorizations.push({ subject: claims.sub, issuer: claims.iss, audience: claims.aud, exp: claims.exp, issuedAtMs,
        expectedBrowserBudgetMs: 180000, defaultTokenLifetimeSeconds: 300, productLeaseSeconds: 3600 });
      page.on('pageerror', error => { pageErrors++; report.firstPageError ??= { subject, name: error.name, message: error.message, stack: String(error.stack).slice(0, 4096) }; });
      await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#transfer-app[data-controller-ready=true]');
      const observed = await inspect(page);
      assert.equal(observed.counts.mounts, 1); assert.equal(observed.cleanupAttached, true); assert.equal(observed.state.valid, true);
      assert.ok(observed.configuration.ackDelayMs > 0 && observed.configuration.ackDelayMs <= 100);
      assert.equal(observed.configuration.writeDelayMs, 0);
      report.configuration ??= observed.configuration;
      assert.deepEqual(observed.configuration, report.configuration);
      return page;
    }
    const a = await pageFor('s136-source'), b = await pageFor('s136-receiver');
    stage = 'room';
    await a.getByRole('button', { name: '创建房间', exact: true }).click();
    await a.waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await a.locator('[data-action=copy-code]').textContent();
    await b.getByLabel('房间码', { exact: true }).fill(roomCode);
    await b.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([a, b].map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
    report.members = await Promise.all([a, b].map(inspect));
    check('complete-Astro-bootstrap-bound-original-cleanup-and-real-room-native-RTC', report.members.every(item => item.memberId && item.exact
      && item.state.authority.counts.peers === 1 && item.counts.mounts === 1));

    stage = 'select';
    const sourcePaths = [path.join(root, 'first-source.bin'), path.join(root, 'second-source.bin')];
    await writeFile(sourcePaths[0], Buffer.from(Array.from({ length: 32719 }, (_, i) => (i * 71 + 3) % 256)));
    await writeFile(sourcePaths[1], Buffer.from([3, 1, 4, 1, 5, 9, 2]));
    const before = await Promise.all(sourcePaths.map(diskHash));
    report.sourceBefore = before;
    for (const file of sourcePaths) {
      await a.bringToFront();
      const ready = a.waitForEvent('filechooser');
      await a.getByRole('button', { name: '添加附件', exact: true }).click();
      await a.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
      await (await ready).setFiles(file);
    }
    await a.evaluate(() => window.__transferProductBootstrap.repeatFirstFile(1));
    report.draft = await inspect(a);
    assert.equal(report.draft.counts.selections, 2); assert.equal(report.draft.counts.trustedSelections, 2);
    assert.equal(report.draft.counts.sameFileSources, 1); assert.equal(report.draft.draftFirstAndLastSameFile, true);
    assert.equal(new Set(report.draft.sourceIds).size, 3);
    assert.equal(await a.locator('[data-pending-files] li').count(), 3);
    check('two-real-FileChoosers-accumulate-and-synthetic-drop-reuses-exact-File-with-three-sourceIds', report.draft.exact);
    async function submitText(sender, receiver, text, sequence, attachments = false) {
      const before = await Promise.all([sender, receiver].map(inspect));
      await sender.getByLabel('输入消息', { exact: true }).fill(text);
      await sender.getByRole('button', { name: '发送', exact: true }).click();
      const messageId = await sender.locator('.transfer-message-text').filter({ hasText: text })
        .evaluate(element => element.closest('[data-message-id]').dataset.messageId);
      await receiver.locator(`[data-message-id="${messageId}"] .transfer-message-text`).waitFor();
      await sender.waitForFunction(id => document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)
        ?.textContent.includes('已确认接收'), messageId);
      assert.equal(await receiver.locator(`[data-message-id="${messageId}"] .transfer-message-text`).textContent(), text);
      assert.equal(await sender.getByLabel('输入消息', { exact: true }).inputValue(), '');
      const [sent, received] = await Promise.all([sender, receiver].map(inspect));
      assert.equal(sent.counts.uiTextSubmits, before[0].counts.uiTextSubmits + 1);
      assert.equal(sent.counts.textSequences, sequence);
      assert.equal(sent.counts.textNativeSend, sequence);
      assert.equal(received.counts.textNativeAck, before[1].counts.textNativeAck + 1);
      const peer = sent.state.textAcks.current.find(item => item.identity.memberId === sent.memberId
        && item.identity.peerId === received.memberId);
      assert.ok(peer);
      const ledger = peer.ledger;
      assert.equal(ledger.lastSequence, sequence); assert.equal(ledger.pending, 0);
      assert.equal(ledger.counts.nativeSucceeded, sequence); assert.equal(ledger.counts.acknowledged, sequence);
      for (const distribution of [ledger.feedback, ledger.submitToAck]) {
        assert.equal(distribution.count, sequence); assert.equal(distribution.unavailable, 0);
      }
      for (const key of ['observed', 'feedback', 'accepted']) assert.equal(sent.state.textAcks.counts[key], sequence);
      assert.ok([sent, received].every(item => item.exact && item.state.valid));
      report.textSamples.push({ messageId, sequence, attachments, sender: sent, receiver: received });
      check(`real-UI-submit-sequence-${messageId}-native-text-exact-peer-feedback-business-acceptance`, true);
    }
    await submitText(a, b, 'S147 正向原文 <&>\n附件独立提交', 1, true);
    await b.locator('[data-direction=receive][data-file-phase=offered]').waitFor();
    const coexistTransferId = await b.locator('[data-direction=receive][data-file-phase=offered]').getAttribute('data-transfer-id');
    await submitText(b, a, 'S147 反向原文 — 等待保存时仍可聊天', 1);
    assert.equal(await b.locator(`[data-transfer-id="${coexistTransferId}"]`).getAttribute('data-file-phase'), 'offered');
    check('bidirectional-real-UI-text-coexists-with-original-file-offer-and-mixed-submit', true);
    for (let i = 0; i < 3; i++) {
      stage = `save-${i}`;
      const row = b.locator('[data-direction=receive][data-file-phase=offered]');
      await row.waitFor(); const transferId = await row.getAttribute('data-transfer-id');
      const offered = await Promise.all([a, b].map(inspect));
      const sourceOwner = offered[0].state.directions.owners.find(owner => owner.identity.transferId === transferId);
      const sinkOwner = offered[1].state.directions.owners.find(owner => owner.identity.transferId === transferId);
      assert.ok(sourceOwner && sinkOwner);
      assert.equal(sourceOwner.identity.sourceId, report.draft.sourceIds[i]);
      assert.equal(sourceOwner.identity.memberId, offered[0].memberId);
      assert.equal(sourceOwner.identity.peerId, offered[1].memberId);
      assert.equal(sinkOwner.identity.memberId, offered[1].memberId);
      assert.equal(sinkOwner.identity.peerId, offered[0].memberId);
      const target = path.join(isolation.root, `s136-saved-${i}.bin`);
      await b.bringToFront();
      await row.locator('[data-action=accept-file]').click();
      const screenshot = path.join(isolation.root, `s136-picker-${i}.png`);
      const dialog = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
        '--display', isolation.display, '--action', 'save', '--path', target, '--screenshot', screenshot], { timeout: 30000 });
      await writeFile(path.join(root, `dialog-${i}.log`), dialog.stdout + dialog.stderr);
      await writeFile(path.join(root, `picker-${i}.png`), await readFile(screenshot));
      await b.waitForSelector(`[data-transfer-id="${transferId}"][data-file-phase=saved]`);
      await a.waitForFunction(index => document.querySelectorAll('[data-direction=send][data-file-phase=saved]').length === index + 1, i);
      const disk = await diskHash(target); assert.deepEqual(disk, before[i === 1 ? 1 : 0]);
      const receiver = await inspect(b), sender = await inspect(a);
      assert.equal(receiver.exact, true, receiver.firstFailure); assert.equal(sender.exact, true, sender.firstFailure);
      assert.equal(receiver.state.valid, true); assert.equal(sender.state.valid, true);
      report.samples.push({ transferId, sourceId: sourceOwner.identity.sourceId, sourceIdentity: sourceOwner.identity,
        sinkIdentity: sinkOwner.identity, sourcePath: sourcePaths[i === 1 ? 1 : 0], target,
        disk, nativeDialog: JSON.parse(dialog.stdout), sender, receiver });
      check(`product-source-${i}-original-File-native-RTC-GTK-saved-host-hash-and-public-native-continuations`, receiver.activation);
    }
    await Promise.all([a, b].map(page => page.waitForFunction(() => window.__transferProductBootstrap.snapshot().state.retainedDirections === 0)));
    report.beforeStop = await Promise.all([a, b].map(inspect));
    report.sourceAfter = await Promise.all(sourcePaths.map(diskHash));
    assert.deepEqual(report.sourceAfter, before);
    const [sent, received] = report.beforeStop;
    assert.equal(sent.state.fileAcks.closedDirections, 3);
    assert.equal(sent.state.fileAcks.current.length, 0);
    for (const key of ['nativeSucceeded', 'acknowledged']) assert.equal(sent.state.fileAcks.counts[key], 7);
    for (const key of ['sentPayloadBytes', 'acknowledgedPayloadBytes']) assert.equal(sent.state.fileAcks.counts[key], 65445);
    assert.equal(sent.state.counts.ackObserved, 7); assert.equal(sent.state.counts.ackAccepted, 7);
    assert.equal(sent.state.fileAcks.feedback.count, 7); assert.equal(sent.state.fileAcks.feedback.unavailable, 0);
    assert.equal(received.state.counts.ackCalls, 7); assert.equal(received.state.counts.ackNativeSucceeded, 7);
    assert.equal(received.counts.ackScheduledBeforeActual, 7); assert.equal(received.counts.ackNativeSend, 7);
    const scheduling = received.state.ackScheduling;
    for (const key of ['scheduled', 'invoked', 'succeeded', 'elapsedCount']) assert.equal(scheduling[key], 7);
    assert.ok(scheduling.elapsedSumMs >= 7 * report.configuration.ackDelayMs);
    for (const key of ['threw', 'uncertainTimers', 'restorationFailures', 'invalidDirections']) assert.equal(scheduling[key], 0);
    assert.ok(Object.values(scheduling.failures).flatMap(Object.values).every(value => value === 0));
    assert.equal(scheduling.current.length, 0);
    assert.equal(received.firstAck.scheduled, 1); assert.equal(received.firstAck.actualSucceeded, 0);
    assert.equal(received.firstAck.nativeSucceeded, 0);
    assert.ok(received.firstAck.nativeAtMs > received.firstAck.scheduledAtMs);
    check('seven-nonzero-ACKs-scheduled-before-direct-original-RTC-send-and-actual-success', true);
    assert.equal(received.state.counts.savedCalls, 3); assert.equal(received.state.counts.savedNativeSucceeded, 3);
    check('actual-file-native-send-exact-feedback-business-acceptance-and-receiver-ACK-saved-are-separated', true);
    assert.equal(sent.counts.sourceReads, 7); assert.equal(sent.counts.nativeReads, 7);
    assert.equal(sent.state.source.read.inputBytes, 65445);
    assert.equal(received.counts.writeContinuations, 7); assert.equal(received.counts.finishContinuations, 3);
    assert.equal(received.counts.nativeWrite, 7); assert.equal(received.counts.nativeClose, 3);
    assert.equal(received.counts.nativeGetFile, 3); assert.equal(received.counts.nativeAbort, 0);
    assert.equal(received.state.directions.operations.abort.unique, 3);
    assert.equal(received.state.directions.operations.saveCleanup.unique, 0);
    for (const observed of report.beforeStop) {
      assert.equal(observed.state.counts.reserved, 3); assert.equal(observed.state.counts.released, 3);
      assert.equal(observed.state.pendingDrainReactions, 0); assert.equal(observed.liveDirections, 0);
    }
    check('all-three-directions-release-exact-lowers-after-original-public-and-transfer-cleanup', true);

    stage = 'owned-failure';
    const c = await pageFor('s136-failure');
    await c.getByLabel('房间码', { exact: true }).fill(roomCode);
    await c.getByRole('button', { name: '加入', exact: true }).click();
    await c.waitForSelector('#transfer-app[data-connection=connected]');
    const ready = c.waitForEvent('filechooser'); await c.getByRole('button', { name: '添加附件', exact: true }).click();
    await c.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
    await (await ready).setFiles(sourcePaths[1]);
    await c.evaluate(() => window.__transferProductBootstrap.repeatFirstFile(32));
    await c.waitForFunction(() => { const item = window.__transferProductBootstrap.snapshot();
      return item.state.restored && item.state.teardown.called && !item.state.teardown.pending && item.peersClosed && item.socketClosed; });
    report.ownedFailure = await inspect(c);
    assert.equal(report.ownedFailure.state.valid, false); assert.equal(report.ownedFailure.state.complete, false);
    assert.equal(report.ownedFailure.state.teardown.called, true); assert.equal(report.ownedFailure.counts.cleanupCalls, 1);
    assert.equal(report.ownedFailure.mountAborted, true); assert.equal(report.ownedFailure.state.retainedDirections, 0);
    assert.ok(report.ownedFailure.state.failures.binding > 0);
    check('real-bootstrap-capacity-failure-invokes-attached-original-owned-cleanup-once', true);

    stage = 'stop';
    await Promise.all([a, b].map(page => page.evaluate(() => window.__transferProductBootstrap.stop())));
    await Promise.all([a, b].map(page => page.waitForFunction(() => {
      const item = window.__transferProductBootstrap.snapshot(); return item.state.complete && item.peersClosed && item.socketClosed && item.liveDirections === 0;
    })));
    report.final = await Promise.all([a, b].map(inspect));
    for (const observed of report.final) {
      assert.equal(observed.counts.cleanupCalls, 1); assert.equal(observed.counts.failures, 0);
      assert.equal(observed.counts.unhandled, 0); assert.equal(observed.exact, true);
      assert.equal(observed.mountAborted, true); assert.equal(observed.state.authority.retained.sources, 0);
      assert.equal(observed.state.counts.teardownCalls, 1);
      assert.equal(observed.state.textAcks.current.length, 0);
      assert.equal(observed.state.textAcks.counts.nativeSucceeded, 1);
      assert.equal(observed.state.textAcks.feedback.count, 1);
      assert.equal(observed.state.textAcks.submitToAck.count, 1);
      assert.equal(observed.state.textAcks.submitToAck.unavailable, 0);
    }

    stage = 'dual-cleanup';
    const d = await pageFor('s136-cleanup-source'), e = await pageFor('s136-cleanup-receiver');
    await d.getByRole('button', { name: '创建房间', exact: true }).click();
    await d.waitForSelector('#transfer-app[data-screen=chat]');
    const cleanupRoom = await d.locator('[data-action=copy-code]').textContent();
    await e.getByLabel('房间码', { exact: true }).fill(cleanupRoom);
    await e.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([d, e].map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
    const cleanupChooser = d.waitForEvent('filechooser');
    await d.getByRole('button', { name: '添加附件', exact: true }).click();
    await d.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
    await (await cleanupChooser).setFiles(sourcePaths[1]);
    await d.getByRole('button', { name: '发送', exact: true }).click();
    const cancelledRow = e.locator('[data-direction=receive][data-file-phase=offered]');
    await cancelledRow.waitFor();
    const cancelledId = await cancelledRow.getAttribute('data-transfer-id');
    const approval = (await inspect(e)).state.directions.owners.find(owner => owner.identity.transferId === cancelledId).identity;
    await e.evaluate(identity => window.__transferProductBootstrap.cancelOwnedSave(identity), approval);
    await e.bringToFront(); await cancelledRow.locator('[data-action=accept-file]').click();
    const cancelledTarget = path.join(isolation.root, 's136-aborted.bin');
    const cancelledShot = path.join(isolation.root, 's136-cancel-picker.png');
    const cancelledDialog = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
      '--display', isolation.display, '--action', 'save', '--path', cancelledTarget, '--screenshot', cancelledShot], { timeout: 30000 });
    await writeFile(path.join(root, 'cancel-dialog.log'), cancelledDialog.stdout + cancelledDialog.stderr);
    await writeFile(path.join(root, 'cancel-picker.png'), await readFile(cancelledShot));
    await Promise.all([d, e].map(page => page.waitForFunction(() => window.__transferProductBootstrap.snapshot().state.retainedDirections === 0)));
    await Promise.all([d, e].map(page => page.evaluate(() => window.__transferProductBootstrap.stop())));
    await Promise.all([d, e].map(page => page.waitForFunction(() => {
      const item = window.__transferProductBootstrap.snapshot(); return item.state.complete && item.peersClosed && item.socketClosed;
    })));
    const cleanupStates = await Promise.all([d, e].map(inspect));
    const cancelled = cleanupStates[1];
    assert.equal(cancelled.counts.nativeAbort, 1); assert.equal(cancelled.counts.nativeWrite, 0);
    assert.equal(cancelled.state.directions.operations.open.resolved, 1);
    assert.equal(cancelled.state.directions.operations.abort.resolved, 1);
    assert.equal(cancelled.state.directions.operations.transferCleanup.resolved, 1);
    assert.equal(cancelled.state.directions.operations.saveCleanup.resolved, 1);
    assert.equal(cancelled.state.counts.bound, 0); assert.equal(cancelled.state.counts.released, 1);
    assert.ok(cleanupStates.every(item => item.exact && item.counts.failures === 0 && item.state.complete));
    report.dualCleanup = { approval, injection: 'One microtask from exact save-owned uses the original UI cancel action before open fulfillment. No native method replacement result or host fallback abort.',
      nativeDialog: JSON.parse(cancelledDialog.stdout), states: cleanupStates };
    check('actual-GTK-save-owned-cancel-settles-original-open-public-abort-and-both-private-cleanups-before-release', true);

    stage = 'generations';
    const f = await pageFor('s150-generations-a'), g = await pageFor('s150-generations-b');
    report.generations = [];
    async function generationText(sender, receiver, label) {
      const before = await inspect(sender);
      await sender.getByLabel('输入消息', { exact: true }).fill(label);
      await sender.getByRole('button', { name: '发送', exact: true }).click();
      const messageId = await sender.locator('.transfer-message-text').filter({ hasText: label })
        .evaluate(element => element.closest('[data-message-id]').dataset.messageId);
      await receiver.locator(`[data-message-id="${messageId}"] .transfer-message-text`).waitFor();
      await sender.waitForFunction(id => document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)
        ?.textContent.includes('已确认接收'), messageId);
      assert.equal(await receiver.locator(`[data-message-id="${messageId}"] .transfer-message-text`).textContent(), label);
      const after = await inspect(sender);
      assert.equal(after.counts.textNativeSend, before.counts.textNativeSend + 1);
      assert.equal(after.state.textAcks.counts.accepted, before.state.textAcks.counts.accepted + 1);
      return { messageId, sender: after.memberId, receiver: (await inspect(receiver)).memberId };
    }
    async function generationSave(sender, receiver, label) {
      await sender.bringToFront();
      const chooser = sender.waitForEvent('filechooser');
      await sender.getByRole('button', { name: '添加附件', exact: true }).click();
      await sender.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
      await (await chooser).setFiles(sourcePaths[1]);
      await sender.getByRole('button', { name: '发送', exact: true }).click();
      const row = receiver.locator('[data-direction=receive][data-file-phase=offered]');
      await row.waitFor();
      const transferId = await row.getAttribute('data-transfer-id');
      const offered = await Promise.all([sender, receiver].map(inspect));
      const owners = offered.map(item => item.state.directions.owners.find(owner => owner.identity.transferId === transferId));
      assert.ok(owners.every(Boolean));
      assert.equal(owners[0].identity.memberId, offered[0].memberId);
      assert.equal(owners[0].identity.peerId, offered[1].memberId);
      assert.equal(owners[1].identity.memberId, offered[1].memberId);
      assert.equal(owners[1].identity.peerId, offered[0].memberId);
      const target = path.join(isolation.root, `s150-${label}.bin`);
      await receiver.bringToFront();
      await row.locator('[data-action=accept-file]').click();
      const dialog = await promisify(execFile)('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
        '--display', isolation.display, '--action', 'save', '--path', target], { timeout: 30000 });
      await receiver.waitForSelector(`[data-transfer-id="${transferId}"][data-file-phase=saved]`);
      await sender.waitForSelector(`[data-message-id="file-source:${owners[0].identity.sourceId}"][data-file-phase=saved]`);
      await Promise.all([sender, receiver].map(page => page.waitForFunction(() => window.__transferProductBootstrap.snapshot().state.retainedDirections === 0)));
      const disk = await diskHash(target);
      assert.deepEqual(disk, before[1]);
      const states = await Promise.all([sender, receiver].map(inspect));
      assert.ok(states.every(item => item.exact && item.state.valid && item.counts.nativeAbort === 0));
      return { transferId, identities: owners.map(owner => owner.identity), disk, target, nativeDialog: JSON.parse(dialog.stdout), states };
    }
    async function navigate(page, destination) {
      const before = await page.evaluate(destination => {
        window.__s150Navigation ??= { events: 0, trustedClicks: 0, beforeUnload: 0 };
        const log = window.__s150Navigation;
        if (!log.installed) {
          log.installed = true;
          document.addEventListener('astro:page-load', () => { log.events++; });
          document.addEventListener('click', event => {
            if (event.target.closest?.('[data-s150-navigation]') && event.isTrusted) log.trustedClicks++;
          }, true);
          window.addEventListener('beforeunload', () => { log.beforeUnload++; });
        }
        const link = document.createElement('a'); link.href = destination; link.dataset.s150Navigation = '';
        link.textContent = 'S150 navigation'; link.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483647;background:white;color:black;padding:8px';
        document.body.append(link);
        return { ...log };
      }, destination);
      await page.bringToFront();
      await page.locator('[data-s150-navigation]').click();
      await page.waitForURL(`**${destination}`);
      await page.waitForFunction(({ destination, events }) => location.pathname === destination
        && window.__s150Navigation.events > events
        && (destination === '/about/' ? !document.getElementById('transfer-app')
          : document.querySelector('#transfer-app[data-controller-ready=true]')), { destination, events: before.events });
      const after = await page.evaluate(() => ({ ...window.__s150Navigation }));
      assert.equal(after.trustedClicks, before.trustedClicks + 1);
      assert.equal(after.beforeUnload, 0);
      return after;
    }
    for (let round = 1; round <= 7; round++) {
      stage = `generation-room-${round}`;
      const creator = round % 2 ? f : g, joiner = round % 2 ? g : f;
      await creator.getByRole('button', { name: '创建房间', exact: true }).click();
      await creator.waitForSelector('#transfer-app[data-screen=chat]');
      const code = await creator.locator('[data-action=copy-code]').textContent();
      assert.ok(!report.generations.some(item => item.roomCode === code));
      await joiner.getByLabel('房间码', { exact: true }).fill(code);
      await joiner.getByRole('button', { name: '加入', exact: true }).click();
      await Promise.all([f, g].map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
      const joined = await Promise.all([f, g].map(inspect));
      assert.ok(joined.every(item => item.exact && item.state.valid && item.counts.installations === 1
        && item.guardInstalled && item.sentinelOwned && item.installationIntact && item.retainedPeers === 1));
      if (report.generations.length) assert.ok(joined.every((item, index) => item.memberId !== report.generations.at(-1).joined[index].memberId));
      const texts = [await generationText(f, g, `S150 room ${round} forward`), await generationText(g, f, `S150 room ${round} reverse`)];
      const saves = [];
      if (round === 1 || round === 7) saves.push(await generationSave(f, g, `room-${round}-forward`));
      if (round === 7) saves.push(await generationSave(g, f, 'room-7-reverse'));
      for (const page of [f, g]) await page.getByRole('button', { name: '退出房间', exact: true }).click();
      await Promise.all([f, g].map(page => page.waitForFunction(() => {
        const item = window.__transferProductBootstrap.snapshot();
        return item.pendingSockets === 0 && item.retainedPeers === 0 && item.state.authority.retained.rooms === 0
          && item.state.retainedDirections === 0 && item.state.textAcks.current.length === 0;
      })));
      const exited = await Promise.all([f, g].map(inspect));
      assert.ok(exited.every(item => item.exact && item.state.valid && !item.state.stopping
        && item.state.authority.retained.sources === 0 && item.counts.retiredPeers === round));
      const entry = { round, roomCode: code, joined, texts, saves, exited };
      if (round === 3 || round === 5) {
        await f.evaluate(() => { window.__s150Previous = { api: window.__transferProductBootstrap, root: document.getElementById('transfer-app') }; });
        await navigate(f, '/about/');
        const away = await inspect(f);
        assert.equal(away.mountAborted, true); assert.equal(away.state.authority.retained.mounts, 0);
        assert.equal(away.state.valid, true); assert.equal(away.state.stopping, false);
        await navigate(f, '/transfer/');
        const returned = await inspect(f);
        const identity = await f.evaluate(() => ({ sameApi: window.__s150Previous.api === window.__transferProductBootstrap,
          oldRootDetached: !window.__s150Previous.root.isConnected, newRoot: window.__s150Previous.root !== document.getElementById('transfer-app') }));
        assert.deepEqual(identity, { sameApi: true, oldRootDetached: true, newRoot: true });
        assert.equal(returned.counts.mounts, round === 3 ? 2 : 3);
        assert.equal(returned.counts.installations, 1); assert.equal(returned.state.authority.retained.mounts, 1);
        assert.ok(returned.lifecycle.lastMount > returned.lifecycle.lastAbort);
        assert.ok(returned.exact && returned.state.valid && returned.guardInstalled && returned.sentinelOwned && returned.installationIntact);
        entry.remount = { away, returned, identity };
      }
      report.generations.push(entry);
      check(`original-Astro-generation-room-${round}-bidirectional-text-and-bounded-retirement`, true);
    }
    stage = 'generation-reinstallation';
    await f.evaluate(() => window.__transferProductBootstrap.stop());
    await f.waitForFunction(() => window.__transferProductBootstrap.snapshot().state.complete);
    const drained = await inspect(f);
    assert.equal(drained.lifecycle.teardownMount, 3); assert.equal(drained.guardInstalled, false);
    assert.ok(drained.lifecycle.lastAbort > drained.lifecycle.lastTeardown);
    await f.evaluate(() => { window.__transferProductBootstrap.restore(); window.__transferProductBootstrap.restore(); });
    const restored = await inspect(f);
    assert.equal(restored.sentinelRestored, true); assert.equal(restored.counts.sentinelRestores, 1);
    assert.ok(restored.lifecycle.lastSentinelRestore > restored.lifecycle.lastLowerRestore);
    await navigate(f, '/about/'); await navigate(f, '/transfer/');
    const reinstalled = await inspect(f);
    assert.equal(reinstalled.counts.installations, 2); assert.equal(reinstalled.counts.mounts, 4);
    assert.ok(reinstalled.lifecycle.lastInstallation > restored.lifecycle.lastSentinelRestore);
    assert.ok(reinstalled.exact && reinstalled.state.valid && reinstalled.guardInstalled && reinstalled.sentinelOwned && reinstalled.installationIntact);
    await g.getByRole('button', { name: '创建房间', exact: true }).click();
    await g.waitForSelector('#transfer-app[data-screen=chat]');
    await f.getByLabel('房间码', { exact: true }).fill(await g.locator('[data-action=copy-code]').textContent());
    await f.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([f, g].map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
    const reinstalledTexts = [await generationText(f, g, 'S150 reinstalled forward'), await generationText(g, f, 'S150 reinstalled reverse')];
    const reinstalledSave = await generationSave(g, f, 'reinstalled-reverse');
    report.reinstallation = { drained, restored, reinstalled, texts: reinstalledTexts, save: reinstalledSave };
    await Promise.all([f, g].map(page => page.evaluate(() => window.__transferProductBootstrap.stop())));
    await Promise.all([f, g].map(page => page.waitForFunction(() => {
      const item = window.__transferProductBootstrap.snapshot();
      return item.state.complete && item.pendingSockets === 0 && item.retainedPeers === 0;
    })));
    report.generationFinal = await Promise.all([f, g].map(inspect));
    assert.ok(report.generationFinal.every(item => item.exact && item.counts.failures === 0 && item.counts.unhandled === 0));
    check('full-drain-lower-and-sentinel-restore-precedes-new-installation-and-healthy-native-save', true);

    report.realmLosses = [];
    for (const action of ['reload', 'page-close']) {
      stage = `realm-${action}`;
      let owner = await pageFor(`s151-${action}-owner`);
      const survivor = await pageFor(`s151-${action}-survivor`);
      await owner.getByRole('button', { name: '创建房间', exact: true }).click();
      await owner.waitForSelector('#transfer-app[data-screen=chat]');
      const oldRoomCode = await owner.locator('[data-action=copy-code]').textContent();
      await survivor.getByLabel('房间码', { exact: true }).fill(oldRoomCode);
      await survivor.getByRole('button', { name: '加入', exact: true }).click();
      await Promise.all([owner, survivor].map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
      await owner.bringToFront();
      const chooser = owner.waitForEvent('filechooser');
      await owner.getByRole('button', { name: '添加附件', exact: true }).click();
      await owner.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
      await (await chooser).setFiles(sourcePaths[1]);
      await owner.getByRole('button', { name: '发送', exact: true }).click();
      const row = survivor.locator('[data-direction=receive][data-file-phase=offered]');
      await row.waitFor();
      const transferId = await row.getAttribute('data-transfer-id');
      const before = await Promise.all([owner, survivor].map(inspect));
      assert.ok(before.every(item => item.state.retainedDirections === 1 && item.guardInstalled));
      const storageKey = `s151-${action}-${transferId}`;
      await owner.evaluate(({ storageKey, action }) => {
        window.__s151OldRealm = crypto.randomUUID();
        window.addEventListener('pagehide', event => {
          const storage = action === 'reload' ? sessionStorage : localStorage;
          storage.setItem(storageKey, JSON.stringify({ trusted: event.isTrusted, persisted: event.persisted,
            atMs: Date.now(), realm: window.__s151OldRealm, snapshot: window.__transferProductBootstrap.snapshot() }));
        }, { once: true });
      }, { storageKey, action });
      const triggerAtMs = Date.now();
      let closedAtMs;
      if (action === 'reload') await owner.reload({ waitUntil: 'domcontentloaded' });
      else {
        const previous = owner, index = pages.indexOf(previous);
        assert.ok(index >= 0);
        const closed = previous.waitForEvent('close').then(() => Date.now());
        await previous.close({ runBeforeUnload: true }); closedAtMs = await closed;
        assert.equal(previous.isClosed(), true);
        owner = await previous.context().newPage(); pages[index] = owner;
        owner.on('pageerror', () => { pageErrors++; });
        await owner.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
      }
      await owner.waitForSelector(`#transfer-app[data-controller-ready=true][data-screen=${action === 'reload' ? 'chat' : 'lobby'}]`);
      if (action === 'reload') {
        await Promise.all([owner, survivor].map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
      }
      const handoff = await owner.evaluate(({ storageKey, action }) => {
        const storage = action === 'reload' ? sessionStorage : localStorage;
        const value = storage.getItem(storageKey); storage.removeItem(storageKey);
        return { pagehide: value && JSON.parse(value), removed: storage.getItem(storageKey) === null,
          oldRealmPresent: Object.hasOwn(window, '__s151OldRealm'), navigationType: performance.getEntriesByType('navigation')[0]?.type };
      }, { storageKey, action });
      const hidden = handoff.pagehide;
      const realmLoss = { action, transferId, oldRoomCode, before, triggerAtMs, closedAtMs, handoff,
        oldRealmPostDestructionObservation: 'unavailable',
        boundary: 'Original Astro and measurement owner with an offered File. The pagehide snapshot retains cleanup facts observed before realm destruction. Native live-I/O windows are recorded separately by owner-reload/page-close and deterministic S154.' };
      report.realmLosses.push(realmLoss);
      assert.ok(hidden.trusted && !hidden.persisted && hidden.atMs >= triggerAtMs);
      if (closedAtMs) assert.ok(hidden.atMs <= closedAtMs);
      assert.equal(handoff.removed, true); assert.equal(handoff.oldRealmPresent, false);
      assert.equal(handoff.navigationType, action === 'reload' ? 'reload' : 'navigate');
      assert.equal(hidden.snapshot.memberId, before[0].memberId);
      assert.equal(hidden.snapshot.mountAborted, true); assert.equal(hidden.snapshot.peersRevoked, true);
      assert.equal(hidden.snapshot.state.stopping, true); assert.equal(hidden.snapshot.exact, true);
      const fresh = await inspect(owner);
      assert.equal(fresh.memberId, action === 'reload' ? before[0].memberId : null);
      assert.equal(fresh.counts.mounts, 1); assert.equal(fresh.counts.installations, 1);
      assert.equal(fresh.state.retainedDirections, 0); assert.ok(fresh.guardInstalled && fresh.installationIntact && fresh.state.valid);
      assert.equal(fresh.selectedCount, 0); assert.deepEqual(fresh.sourceIds, []);
      assert.equal(fresh.retainedPeers, action === 'reload' ? 1 : 0);
      assert.equal(fresh.pendingSockets, action === 'reload' ? 1 : 0);
      for (const name of ['sourceReads', 'picker', 'nativeWrite', 'nativeClose', 'nativeAbort']) assert.equal(fresh.counts[name], 0);
      if (action === 'reload') {
        const resumed = fresh.resumeMetadata.acceptances[0];
        assert.equal(resumed.type, 'resume-accepted');
        assert.equal(resumed.memberId, before[0].memberId);
        assert.notEqual(resumed.rtcGeneration, before[0].resumeMetadata.acceptances[0].rtcGeneration);
      }
      await survivor.waitForFunction(expectedPeers => {
        const item = window.__transferProductBootstrap.snapshot();
        return item.state.retainedDirections === 0 && item.retainedPeers === expectedPeers;
      }, action === 'reload' ? 1 : 0);
      const terminal = await inspect(survivor);
      assert.equal(terminal.memberId, before[1].memberId); assert.ok(terminal.exact && terminal.state.valid);
      assert.ok(terminal.counts.retiredPeers > before[1].counts.retiredPeers);
      assert.equal(await survivor.locator('[data-member-count]').textContent(), '2/6');
      assert.ok(['failed', 'cancelled'].includes(await survivor.locator(`[data-transfer-id="${transferId}"]`).getAttribute('data-file-phase')));
      if (action === 'reload') {
        await owner.getByRole('button', { name: '退出房间', exact: true }).click();
        await owner.waitForSelector('#transfer-app[data-screen=lobby]');
      }
      await survivor.getByRole('button', { name: '退出房间', exact: true }).click();
      await survivor.waitForSelector('#transfer-app[data-screen=lobby]');
      await owner.getByRole('button', { name: '创建房间', exact: true }).click();
      await owner.waitForSelector('#transfer-app[data-screen=chat]');
      const newRoomCode = await owner.locator('[data-action=copy-code]').textContent(); assert.notEqual(newRoomCode, oldRoomCode);
      await survivor.getByLabel('房间码', { exact: true }).fill(newRoomCode);
      await survivor.getByRole('button', { name: '加入', exact: true }).click();
      await Promise.all([owner, survivor].map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
      const texts = [await generationText(owner, survivor, `S151 ${action} forward`),
        await generationText(survivor, owner, `S151 ${action} reverse`)];
      const save = await generationSave(owner, survivor, `realm-${action}`);
      assert.notEqual(save.transferId, transferId);
      await Promise.all([owner, survivor].map(page => page.evaluate(() => window.__transferProductBootstrap.stop())));
      await Promise.all([owner, survivor].map(page => page.waitForFunction(() => {
        const item = window.__transferProductBootstrap.snapshot();
        return item.state.complete && item.peersClosed && item.socketClosed && item.retainedPeers === 0 && item.pendingSockets === 0;
      })));
      const final = await Promise.all([owner, survivor].map(inspect));
      assert.ok(final.every(item => item.exact && !item.guardInstalled && item.counts.failures === 0 && item.counts.unhandled === 0));
      Object.assign(realmLoss, { newRoomCode, fresh, terminal, texts, save, final });
      check(`original-Astro-${action}-trusted-pagehide-new-realm-owner-and-healthy-native-save`, true);
    }

    for (const page of pages) await page.evaluate(() => window.__transferProductBootstrap.restore());
    report.restored = await Promise.all(pages.map(inspect));
    assert.ok(report.restored.every(item => item.restored && item.exact)); assert.equal(pageErrors, 0);
    check('normal-original-owned-cleanup-drains-all-layers-and-restores-native-descriptors', true);
    for (const authorization of report.authorizations) authorization.finishedAtMs = Date.now();
    check('actual-default-JWT-claims-cover-small-product-runtime', report.authorizations.every(item => item.finishedAtMs < item.exp * 1000));
    report.passed = true;
  } catch (error) {
    report.failure = { stage, name: error.name, message: error.message, stack: error.stack };
    report.diagnostic = await Promise.all(pages.map(async page => { try { return await inspect(page); } catch { return null; } }));
    report.checks.push({ name: stage, passed: false });
  } finally {
    report.failureCleanup = await Promise.all(pages.map(async page => {
      try {
        await page.evaluate(() => window.__transferProductBootstrap?.stop());
        await page.waitForFunction(() => {
          const item = window.__transferProductBootstrap?.snapshot();
          return !item || (item.state.restored && item.state.retainedDirections === 0 && !item.state.teardown.pending && item.peersClosed && item.socketClosed);
        }, null, { timeout: 20000 });
        return await inspect(page);
      }
      catch (error) {
        let lastSnapshot = null;
        try { lastSnapshot = await inspect(page); } catch { /* The realm may already be gone. */ }
        return { unavailable: error.name, lastSnapshot };
      }
    }));
    const childClosed = await Promise.allSettled(contexts.map(owned => owned.close()));
    const browserClosed = await Promise.allSettled([Promise.resolve().then(() => context?.close())]);
    const closed = [...childClosed, ...browserClosed];
    const displayClosed = display ? await Promise.allSettled([Promise.resolve().then(() => display.stdin.end()), displayExit]) : [];
    report.resources.cleanupFailures = [...closed, ...displayClosed].flatMap((result, index) => result.status === 'rejected' ? [{ index, error: String(result.reason) }] : []);
    report.resources.displayExit = displayClosed[1]?.status === 'fulfilled' ? displayClosed[1].value : null;
    report.cleanupObservationComplete = report.failureCleanup.every(item => item.state?.restored
      && item.state.retainedDirections === 0 && !item.state.teardown.pending && item.peersClosed && item.socketClosed);
    report.resources.displayLog = displayLog; report.resources.displayErrors = displayErrors; report.pageErrors = pageErrors;
    if (isolation) report.resources.isolationClosed = JSON.parse(await readFile(path.join(isolation.root, 'isolation-closed.json'), 'utf8'));
    const remaining = browserRoot && await identity(browserRoot.pid);
    report.resources.browserRootExited = !!browserRoot && (!remaining || remaining.startTicks !== browserRoot.startTicks);
    if (report.resources.profile && report.resources.browserRootExited) { await rm(report.resources.profile, { recursive: true, force: true }); report.resources.profileRemoved = true; }
    if (!report.cleanupObservationComplete || report.resources.cleanupFailures.length
      || report.resources.displayExit?.code !== 0 || !report.resources.browserRootExited) report.passed = false;
    await writeFile(path.join(out, 'product-bootstrap-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
  if (!report.passed) throw new Error(`Product bootstrap verification failed at ${report.failure?.stage ?? 'resource-cleanup'}`);
  return report;
}
