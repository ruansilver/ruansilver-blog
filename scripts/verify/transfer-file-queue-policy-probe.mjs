import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { startTestDisplay } from './x11-test-display.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { buildObservedFileProduct, observeFileProductReads, snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { observeProduct, launchProductDownloadChrome, bounded, hashFile } from './transfer-file-product-download-browser.mjs';

const exec = promisify(execFile);
const terminal = ['delivered', 'failed', 'cancelled', 'rejected'];
// Runtime evaluation must not grant activation while investigating its expiry.
async function reader(context, page) {
  const session = await context.newCDPSession(page);
  return async (fn, argument = null) => {
    const result = await session.send('Runtime.evaluate', {
      expression: `(${fn.toString()})(${JSON.stringify(argument)})`, returnByValue: true, awaitPromise: true, userGesture: false,
    });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
}
async function until(predicate, label, timeoutMs = 60000) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) { const result = await predicate(); if (result) return result; await sleep(100); }
  throw new Error('Queue policy probe timed out: ' + label);
}
function observeInput() {
  window.__queueInputs = [];
  for (const type of ['pointerdown', 'pointerup', 'keydown', 'click']) document.addEventListener(type, event => {
    window.__queueInputs.push({ type, trusted: event.isTrusted, atMs: Date.now(), at: performance.now(),
      active: navigator.userActivation.isActive, action: event.target?.closest?.('[data-action]')?.dataset.action });
  }, true);
}
// Test-only scheduling experiment. This deliberately does not implement or
// publish a product queue. Only the original receiver starts real resources.
function installDeferredSelection({ manual }) {
  const receiver = window.__catalogOwner().fileReceiver, original = receiver.select;
  const clock = () => ({ atMs: Date.now(), at: performance.now(), active: navigator.userActivation.isActive,
    hasBeenActive: navigator.userActivation.hasBeenActive });
  const probe = window.__deferredSelection = { selected: [], starts: [], ends: [], pending: [], ready: false, done: false };
  let timer, poll;
  const restore = () => { clearTimeout(timer); clearTimeout(poll); receiver.select = original; probe.pending = []; };
  window.__restoreSelection = restore;
  window.addEventListener('pagehide', restore, { once: true });
  const next = () => {
    const item = probe.pending.shift();
    if (!item) { probe.done = true; return; }
    probe.starts.push({ ...clock(), source: item.source, counters: { ...window.__catalogCounters },
      iframes: document.querySelectorAll('iframe').length });
    try { original(item.memberId, item.source); }
    catch (error) { probe.error = { name: error.name, message: error.message }; probe.done = true; return; }
    const settled = () => {
      const state = receiver.get(item.memberId, item.source);
      if (state && ['delivered', 'failed', 'cancelled', 'rejected'].includes(state.state) && state.cleanup === 'complete') {
        probe.ends.push({ ...clock(), record: state });
        if (state.state !== 'delivered') { probe.done = true; return; }
        next();
      } else poll = setTimeout(settled, 100);
    };
    settled();
  };
  receiver.select = (memberId, source) => {
    probe.selected.push({ ...clock(), memberId, source }); probe.pending.push({ memberId, source });
    clearTimeout(timer);
    timer = setTimeout(() => {
      probe.ready = true; probe.readyAt = clock();
      probe.beforeStart = { counters: { ...window.__catalogCounters }, iframes: document.querySelectorAll('iframe').length,
        requests: window.__downloadProbe.frames.filter(frame => frame.type === 'file-source-request').length,
        records: receiver.records(), downloads: [...window.__downloadProbe.downloads] };
      if (!manual) next();
    }, 18000);
    return receiver.get(memberId, source);
  };
}

export async function verifyFileQueuePolicyProbe({ base, signed, out }) {
  const root = path.join(out, 'file-queue-policy-probe'), native = path.join(out, 'file-product-native');
  await mkdir(root, { recursive: true });
  const report = { startedAt: new Date().toISOString(), checks: [], cases: [], errors: [], cleanup: [],
    scope: 'Complete current product and native RTC/SW in isolated system Chrome. Baseline actual-writer gate, then TEST-ONLY deferred original select calls. No production queue, permission grant, synthetic sink, clock change or download interception. Observations during delay use raw CDP userGesture:false.' };
  const script = await buildObservedFileProduct(report, false);
  report.bundleSha256 = createHash('sha256').update(script).digest('hex');
  const display = startTestDisplay();
  const check = (name, detail = {}) => { report.checks.push({ name, ...detail }); console.log('PASS ' + name); };
  try {
    report.isolation = await display.ready;
    for (const mode of ['baseline', 'default-delayed', 'ready-click', 'prompt-save', 'prompt-cancel']) {
      report.stage = mode; console.log('QUEUE_POLICY ' + mode);
      const entry = { mode, downloads: [], completions: [], cleanup: [] }; report.cases.push(entry);
      const owned = [], pages = [], readers = [], downloads = [], downloadReaders = [];
      const items = () => downloadReaders[1](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
        .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state,
          filePath: item.filePath, receivedBytes: item.receivedBytes, lastReasonText: item.lastReasonText })));
      try {
        for (let index = 0; index < 2; index++) {
          const directory = path.join(native, `queue-${mode}-${index}`); downloads.push(directory);
          const chrome = await launchProductDownloadChrome({ profile: `/tmp/ruansilver-queue-probe-${process.pid}-${mode}-${index}`,
            downloads: directory, display: report.isolation.display, prompt: index === 1 && mode.startsWith('prompt-') });
          owned.push(chrome); report.browser = chrome.browser.version();
          (report.chromeResources ??= []).push({ mode, index, pid: chrome.chromePid, debuggingPort: chrome.debuggingPort });
          const cdp = await chrome.browser.newBrowserCDPSession();
          cdp.on('Browser.downloadWillBegin', event => entry.downloads.push({ index, ...event, atMs: Date.now() }));
          cdp.on('Browser.downloadProgress', event => { if (event.state !== 'inProgress') entry.completions.push({ index, ...event, atMs: Date.now() }); });
          // Even behavior:default installs a DevTools download delegate. Keep
          // Chrome's original delegate and inspect its downloads page instead.
          entry.downloadPolicy = 'Original Chrome delegate; no Browser/Page.setDownloadBehavior';
          const downloadsPage = await chrome.context.newPage(); await downloadsPage.goto('chrome://downloads/');
          downloadReaders.push(await reader(chrome.context, downloadsPage));
          await chrome.context.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: `queue-probe-${process.pid}-${mode}-${index}` }) });
          for (const observer of [observeProduct, observeFileProductReads, observeInput]) await chrome.context.addInitScript(observer);
          await chrome.context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: script }));
          const page = await chrome.context.newPage(); pages.push(page); readers.push(await reader(chrome.context, page));
          page.on('pageerror', error => report.errors.push({ mode, index, message: error.message }));
          await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
        const [sender, receiver] = pages, [readSender, readReceiver] = readers;
        const state = index => snapshotFileProduct({ evaluate: readers[index] });
        const idle = async () => (await Promise.all(readers.map(read => read(() => ({
          requests: window.__catalogOwner().requestActivity.size, transfers: window.__catalogOwner().fileActivity.size,
          protecting: window.__downloadProbe.beforeUnload.size, bytes: window.__catalogResources.usedBytes,
        }))))).every(value => !value.requests && !value.transfers && !value.protecting && value.bytes === 32768);
        await sender.bringToFront(); await sender.getByRole('button', { name: '创建房间', exact: true }).click();
        await sender.waitForSelector('#transfer-app[data-screen=chat]');
        await receiver.bringToFront(); await receiver.getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(sender));
        for (const read of readers) await until(() => read(() => Array.from(window.__catalogOwner().fileCapabilities.values()).some(value => value.ready)), mode + ' ready');
        const count = mode.startsWith('prompt-') ? 1 : 3;
        const files = Array.from({ length: count }, (_, i) => ({ name: `queue-${mode}-${i}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.alloc(262147 + i, 37 + i) }));
        entry.expected = files.map(file => ({ name: file.name, sizeBytes: file.buffer.length, sha256: createHash('sha256').update(file.buffer).digest('hex') }));
        await sender.bringToFront(); await sender.getByLabel('选择文件', { exact: true }).setInputFiles(files);
        await sender.getByRole('button', { name: '发送', exact: true }).click();
        await until(() => readReceiver(n => window.__catalogOwner().fileReceiver.records().length === n, count), mode + ' directory');
        await until(() => readSender(() => Array.from(window.__catalogOwner().fileSources.keys()).every(id =>
          window.__catalogOwner().fileSender.get(id).targets.every(target => target.notification === 'notified'))), mode + ' directory ACK');
        entry.initial = await Promise.all([state(0), state(1)]);
        for (const snapshot of entry.initial) {
          assert.deepEqual(snapshot.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
          assert.equal(snapshot.iframes, 0); assert.equal(snapshot.downloads.length, 0);
        }
        const rows = receiver.locator('[data-direction=receive]');
        await receiver.bringToFront();
        if (mode === 'baseline') {
          await readReceiver(() => {
            const original = WritableStreamDefaultWriter.prototype.write;
            window.__queueWrite = { held: false };
            WritableStreamDefaultWriter.prototype.write = function(chunk) {
              const writing = Reflect.apply(original, this, [chunk]);
              if (!window.__queueWrite.held && chunk instanceof Uint8Array && chunk.length) {
                window.__queueWrite.held = true; WritableStreamDefaultWriter.prototype.write = original;
                return writing.then(() => new Promise(resolve => { window.__releaseQueueWrite = resolve; }));
              }
              return writing;
            };
          });
          await rows.first().getByRole('button', { name: '接收文件', exact: true }).click();
          await until(() => readReceiver(() => !!window.__releaseQueueWrite), 'actual first writer held');
          entry.occupied = await state(1);
          assert.equal(await rows.nth(2).getByRole('button', { name: '接收文件', exact: true }).isDisabled(), true);
          entry.directSecond = await readReceiver(() => {
            const receiver = window.__catalogOwner().fileReceiver, source = receiver.records()[2];
            try { receiver.select(source.memberId, source.source); return { unexpected: true }; }
            catch (error) { return { name: error.name, message: error.message, record: receiver.get(source.memberId, source.source), active: receiver.activeCount }; }
          });
          assert.equal(entry.directSecond.name, 'InvalidStateError'); assert.equal(entry.directSecond.record.intentId, undefined);
          assert.equal(entry.directSecond.active, 1); assert.equal(entry.occupied.received.length, 3);
          await receiver.screenshot({ path: path.join(root, mode + '.png'), fullPage: true });
          await readReceiver(() => window.__releaseQueueWrite()); await until(idle, 'baseline cleanup');
          check('baseline-same-sender-second-selection-disabled-and-owner-busy-with-no-second-intent');
        } else {
          await readReceiver(installDeferredSelection, { manual: mode === 'ready-click' });
          for (let i = 0; i < count; i++) await rows.nth(i).getByRole('button', { name: '接收文件', exact: true }).click();
          // No Playwright evaluation/locators or additional page input from here
          // until the delayed automatic run has finished (CDP userGesture:false).
          await until(() => readReceiver(() => window.__deferredSelection.ready), mode + ' 18-second wait');
          entry.atReady = await readReceiver(() => window.__deferredSelection);
          const selected = entry.atReady.selected;
          assert.equal(selected.length, count); assert.ok(selected.every(item => item.active));
          assert.ok(entry.atReady.readyAt.at - selected.at(-1).at >= 18000);
          assert.equal(entry.atReady.readyAt.active, false);
          assert.deepEqual(entry.atReady.beforeStart.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
          assert.equal(entry.atReady.beforeStart.iframes, 0); assert.equal(entry.atReady.beforeStart.requests, 0);
          assert.deepEqual(entry.atReady.beforeStart.downloads, []);
          check(mode + '-expired-activation-with-zero-resources-through-18-second-local-wait');
          if (mode === 'ready-click') {
            await readReceiver(() => window.__restoreSelection());
            entry.readyClicks = [];
            for (let i = 0; i < count; i++) {
              await rows.nth(i).getByRole('button', { name: '接收文件', exact: true }).click();
              await until(idle, 'ready-click actual cleanup');
              entry.readyClicks.push(await readReceiver(() => window.__downloadProbe.clicks.at(-1)));
            }
          } else {
            if (mode.startsWith('prompt-')) {
              // Deliberately wait for application delivery before the OS action,
              // preserving browser-handoff versus final-file semantics.
              await until(() => readReceiver(() => window.__deferredSelection.done), mode + ' delivered before OS action');
              entry.beforeDialog = await state(1);
              const action = mode === 'prompt-save' ? 'save' : 'cancel';
              const dialog = await exec('python3', ['scripts/verify/x11-file-dialog.py', '--run-pid', String(process.pid),
                '--display', report.isolation.display, '--action', action,
                ...(action === 'save' ? ['--path', path.join(downloads[1], files[0].name)] : []),
                '--screenshot', path.join(native, mode + '-queue.png')], { timeout: 30000 });
              entry.dialog = JSON.parse(dialog.stdout);
            }
            await until(() => readReceiver(() => window.__deferredSelection.done), mode + ' delayed attempts complete');
            entry.probe = await readReceiver(() => window.__deferredSelection);
            assert.equal(entry.probe.error, undefined);
            assert.ok(entry.probe.starts.every(start => !start.active));
            entry.inputs = await readReceiver(() => window.__queueInputs);
            assert.ok(entry.inputs.every(input => input.at <= selected.at(-1).at + 2), 'No extra page input after final selection');
          }
          await until(idle, mode + ' actual cleanup');
          entry.final = await Promise.all([state(0), state(1)]);
          for (const record of entry.final[1].received.filter(record => record.intentId)) {
            assert.ok(terminal.includes(record.state)); assert.equal(record.cleanup, 'complete');
            const offer = entry.final[1].frames.find(frame => frame.type === 'file-offer' && frame.transferId === record.transferId);
            assert.ok(offer && record.request);
            for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestSequence', 'requestGeneration'])
              assert.equal(offer[key], record.request[key]);
          }
          await receiver.screenshot({ path: path.join(root, mode + '.png'), fullPage: true });
          check(mode + '-actual-download-policy-outcome-recorded-with-native-identities');
        }
        const delivered = (await state(1)).received.filter(record => record.state === 'delivered');
        let expectedCount = mode === 'prompt-cancel' ? 0 : delivered.length;
        if (mode === 'default-delayed') {
          await until(async () => (await items()).some(item => item.state === 2), 'first delayed browser download');
          // Product delivery can precede Chrome's multiple-download decision.
          // Observe for a full original 15-second preparation interval without
          // page interactions instead of mistaking delivered for a disk result.
          entry.browserSamples = [];
          const start = performance.now();
          while (performance.now() - start < 16000) {
            entry.browserSamples.push({ atMs: Date.now(), items: await items(), files: await readdir(downloads[1]) });
            await sleep(500);
          }
          expectedCount = (await items()).filter(item => item.state === 2).length;
          entry.deliveryVersusBrowser = { delivered: delivered.length, completed: expectedCount };
          assert.equal(delivered.length, 3);
          assert.equal(expectedCount, 1, 'Native Chrome retains the two later files behind multiple-download permission');
          assert.ok(entry.browserSamples.every(sample => sample.items.length === 1 && sample.items[0].state === 2));
          await exec('python3', ['-c', 'from PIL import ImageGrab; import sys; ImageGrab.grab(xdisplay=sys.argv[1]).save(sys.argv[2])',
            report.isolation.display, path.join(root, 'default-delayed-browser.png')]);
        }
        await until(async () => (await items()).filter(item => item.state === 2).length === expectedCount
          && (mode !== 'prompt-cancel' || !(await readdir(downloads[1])).length), mode + ' browser terminal state');
        entry.browserItems = await items();
        await until(async () => (await readdir(downloads[1])).filter(name => !name.endsWith('.crdownload')).length === expectedCount,
          mode + ' physical file count');
        entry.physical = await Promise.all((await readdir(downloads[1])).map(async name => ({ name, ...await hashFile(path.join(downloads[1], name)) })));
        assert.equal(entry.physical.length, expectedCount);
        for (const file of entry.physical) assert.deepEqual(file, entry.expected.find(expected => expected.name === file.name));
        for (const file of entry.physical) {
          const item = entry.browserItems.find(item => item.state === 2 && item.fileName === file.name);
          assert.ok(item); assert.equal(item.filePath, path.join(downloads[1], file.name));
          assert.ok((await state(1)).downloads.some(event => event.type === 'register' && item.url.endsWith(event.token)));
        }
        if (mode === 'prompt-cancel') {
          assert.equal(delivered.length, 1); assert.deepEqual(entry.physical, []);
        }
        entry.after = await Promise.all([state(0), state(1)]);
        if (mode === 'ready-click' || mode === 'prompt-save') assert.equal(delivered.length, count);
        if (mode === 'ready-click') assert.ok(entry.readyClicks.every(click => click.trusted && click.active));
        check(mode + '-browser-completion-and-physical-directory-SHA-separate-from-application-delivery', { files: expectedCount });
        for (const [index, page] of pages.entries()) {
          await page.bringToFront(); const message = `queue-${mode}-${index}`;
          await page.getByLabel('输入消息').fill(message); await page.getByLabel('输入消息').press('Enter');
          await until(() => readers[index](text => window.__catalogOwner().view.messages.some(message => message.text === text
            && message.textReceipt?.recipients.length === 1 && message.textReceipt.recipients[0].status === 'confirmed'), message), 'exact text ACK');
          const target = pages[1 - index]; await target.bringToFront(); await target.mouse.move(80, 120); await target.mouse.move(160, 180);
          await until(() => readers[index](text => window.__catalogOwner().view.messages.some(message => message.text === text
            && message.textReceipt?.recipients[0]?.readStatus === 'read'), message), 'exact text read');
          (entry.textReceipts ??= []).push(await readers[index](text => {
            const message = window.__catalogOwner().view.messages.find(message => message.text === text);
            return { id: message.id, text: message.text, receipt: message.textReceipt };
          }, message));
        }
        check(mode + '-two-exact-message-ACKs-and-reads-after-policy-probe');
      } catch (error) {
        entry.failure = { message: error.message, stack: error.stack };
        entry.failureSnapshots = await Promise.all(readers.map(read => snapshotFileProduct({ evaluate: read }).catch(() => null)));
        entry.failureBrowserItems = await items().catch(() => null);
        entry.failurePhysicalNames = await readdir(downloads[1]).catch(() => null);
        throw error;
      } finally {
        for (const [index, page] of pages.entries()) {
          try {
            await readers[index](() => { window.__releaseQueueWrite?.(); window.__restoreSelection?.(); });
            if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
            await until(() => readers[index](() => window.__catalogResources.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0
              && window.__downloadProbe.channels.every(channel => channel.readyState === 'closed')), 'page cleanup', 15000);
            entry.cleanup.push({ index, resourcesZero: true });
          } catch (error) { entry.cleanup.push({ index, error: error.message }); }
        }
        for (const [index, chrome] of owned.entries()) report.cleanup.push({ mode, index, ...await chrome.close() });
      }
    }
    assert.deepEqual(report.errors, []);
    assert.ok(report.cases.every(entry => entry.cleanup.length === 2 && entry.cleanup.every(result => result.resourcesZero)));
    report.passed = true;
  } catch (error) { report.failure = { stage: report.stage, message: error.message, stack: error.stack }; throw error; }
  finally {
    display.child.stdin.end(); report.displayExit = await bounded(display.exited);
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return { passed: true, checks: report.checks.length, report: path.relative(out, path.join(root, 'report.json')) };
}
