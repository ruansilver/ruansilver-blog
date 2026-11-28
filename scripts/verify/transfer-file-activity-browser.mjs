import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { verifyProtectedPanelHistory } from './transfer-history-ui.mjs';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { openExitConfirmation, verifyExitCancellation, verifyConfirmedExit, verifyNativeExitNavigation } from './transfer-exit-browser.mjs';
import { verifyRequestActivity, requestActivityModes } from './transfer-request-activity-browser.mjs';

export const fileActivityLifecycleModes = ['held', 'failed', 'settled', 'stopped', 'link', 'traverse', 'reload'];

// The built page, controller, local room and RTC use their normal entry points.
// Download sink I/O and Wake Lock are controlled boundaries; the stopped case
// also suppresses terminal callbacks to exercise the existing stop fallback.
export async function verifyFileActivityBrowser({ base, signed, out, selectedModes }) {
  const report = { checks: [], scenarios: [], pageErrors: [],
    scope: 'Current v5 controller/owners/room/native RTC with injected sink I/O and Wake Lock; stopped suppresses terminal callbacks. Actual SW files use the product download verifier.' };
  const allModes = [...requestActivityModes, 'retry', 'closed', ...fileActivityLifecycleModes,
    'button-generation', 'button-new-mount', 'button-new-mount-failed'];
  report.selectedModes = selectedModes ?? allModes;
  report.pendingMigration = report.selectedModes.filter(mode => !fileActivityLifecycleModes.includes(mode));
  // Never turn the original full matrix (or its old button selector) into a
  // passing lifecycle subset. The remaining scenarios below await v5 migration.
  if (!report.selectedModes.length || report.pendingMigration.length) {
    report.failure = { stage: 'fixture-migration', modes: report.pendingMigration,
      message: 'v5 activity modes still require migration; --file-activity-lifecycle runs the seven migrated modes' };
    await writeFile(path.join(out, 'file-activity-report.json'), JSON.stringify(report, null, 2));
    throw new Error(report.failure.message + ': ' + report.pendingMigration.join(', '));
  }
  const sha256 = text => createHash('sha256').update(text).digest('hex');
  report.anchors = []; report.instrumented = [];
  async function instrument(args, changes) {
    let contents = await readFile(args.path, 'utf8');
    const sourceSha256 = sha256(contents);
    for (const [anchor, replacement] of changes) {
      const matches = contents.split(anchor).length - 1;
      report.anchors.push({ file: path.relative(process.cwd(), args.path), anchor, matches });
      assert.equal(matches, 1, 'Activity observation must match exactly once: ' + anchor);
      contents = contents.replace(anchor, replacement);
    }
    report.instrumented.push({ file: path.relative(process.cwd(), args.path), sourceSha256, bundleInputSha256: sha256(contents) });
    return { contents, loader: 'ts' };
  }
  const pageSource = await readFile('src/pages/transfer.astro', 'utf8');
  report.entrySourceSha256 = sha256(pageSource);
  const compiled = await build({
    stdin: { contents: pageSource.match(/<script>([\s\S]*?)<\/script>/)[1]
      + '\nimport { fileResources } from "../lib/transfer/file-resources"; window.__activityResources = fileResources;',
      resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, platform: 'browser', format: 'esm', metafile: true,
    plugins: [{ name: 'controlled-file-sink', setup(builder) {
      builder.onLoad({ filter: /\/transfer-controller\.ts$/ }, args => instrument(args, [
        ['function receiveSourceChanged(snapshot: FileReceiverSnapshot): void {', `function receiveSourceChanged(snapshot: FileReceiverSnapshot): void {
          window.fileActivityFixture.requestEvents.push(structuredClone(snapshot));
          window.fileActivityFixture.timeline.push({ type: 'request', ...structuredClone(snapshot) });`],
        ['void activity.cleanup.then(settled, () => {', `window.fileActivityFixture.cleanupSubscriptions.push(key);
          void activity.cleanup.then(settled, () => {`],
        ['file: (event) => {', `file: (event) => {
          window.fileActivityFixture.events.push(structuredClone(event));
          window.fileActivityFixture.timeline.push({ type: 'receive', ...structuredClone(event) });`],
        ['fileSender = sender; fileReceiver = receiver;', `fileSender = sender; fileReceiver = receiver;
          const fixture = window.fileActivityFixture;
          fixture.activitySummary = () => structuredClone([...requestActivity.values()]);
          fixture.observe = () => ({
            requests: structuredClone([...requestActivity.values()]),
            files: [...fileActivity.values()].map(({ cleanup, ...event }) => ({ ...event, hasCleanup: Boolean(cleanup) })),
            receiver: fileReceiver?.records() ?? [],
            sender: [...fileSources.values()].map(source => source.snapshot),
            incoming: incomingSources.size, cleanupFailed: fileCleanupFailed,
            reservedBytes: window.__activityResources.usedBytes,
            rows: view.screen === 'chat' ? view.messages.filter(message => message.file).map(({ id, file }) => ({ id, file })) : [],
          });`],
      ]));
      builder.onLoad({ filter: /\/rtc-session\.ts$/ }, args => instrument(args, [[
        'transfer: (event) => { if (!disposed && alive(peer)) callbacks.file?.(event); },',
        `transfer: (event) => {
          const fixture = window.fileActivityFixture;
          if (fixture.mode === 'stopped' && ['failed','cancelled','rejected','delivered'].includes(event.state)) {
            fixture.suppressedTerminals = (fixture.suppressedTerminals ?? 0) + 1;
            return;
          }
          if (!disposed && alive(peer)) callbacks.file?.(event);
        },`,
      ]]));
      builder.onLoad({ filter: /\/file-draft\.ts$/ }, args => instrument(args, [[
        'const sources = new Map<string, File>();',
        'const sources = new Map<string, File>(); window.__readExitDraftReferences = () => Array.from(sources.values());',
      ]]));
      builder.onLoad({ filter: /\/file-download\.ts$/ }, () => ({ contents: `
        export const FILE_DOWNLOAD_WRITE_BYTES_MAX = 256 * 1024;
        export async function prepareFileDownload() {}
        export function fileDownloadErrorStage() { return undefined; }
        export async function openFileDownload() {
          const s = window.fileActivityFixture;
          const sink = { writes: 0, aborts: 0, closes: 0, bytes: 0 };
          s.sinks.push(sink);
          const row = [...document.querySelectorAll('[data-direction=receive]')].find(element => element.dataset.filePhase === 'opening');
          s.prepareSnapshots.push({ messageId: row?.dataset.messageId, time: row?.querySelector('time')?.dateTime,
            phase: row?.dataset.filePhase, transferId: row?.dataset.transferId,
            request: s.requestEvents.at(-1), activity: s.observe(), protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) });
          if (s.holdOpen) await new Promise(resolve => { s.releaseOpen = resolve; });
          return {
            get writtenBytes() { return sink.bytes; },
            async write(_offset, bytes) {
              sink.writes++;
              if (s.mode === 'failed') throw new DOMException('Injected write failure', 'QuotaExceededError');
              if (s.mode !== 'failed') await new Promise(resolve => { s.releaseWrite = resolve; });
              sink.bytes += bytes.length;
            },
            async close() { sink.closes++; return { sizeBytes: sink.bytes }; },
            async abort() { sink.aborts++;
              if (s.mode === 'failed' || s.failNextAbort) {
                if (s.failNextAbort) s.failNextAbort = false;
                throw new DOMException('Injected cleanup failure', 'SecurityError');
              }
            },
          };
        }`, loader: 'js' }));
    } }],
  });
  report.inputs = await Promise.all(Object.keys(compiled.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    file, sha256: sha256(await readFile(file)),
  })));
  report.bundleSha256 = sha256(compiled.outputFiles[0].text);
  await writeFile(path.join(out, 'file-activity-observed.js'), compiled.outputFiles[0].text);
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  const blocked = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  try {
    for (const mode of report.selectedModes) {
      assert.ok(allModes.includes(mode), 'Unknown file activity mode: ' + mode);
      console.log('FILE ACTIVITY MODE ' + mode);
      const contexts = [], pages = [];
      try {
        for (const role of ['source', 'receiver']) {
          const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: {
            'Cf-Access-Jwt-Assertion': await signed({ sub: `file-activity-${mode}-${role}` }),
          } });
          contexts.push(context);
          await context.addInitScript({ content: meshObserverScript });
          await context.addInitScript(({ mode }) => {
            const state = window.fileActivityFixture = { mode, sinks: [], failures: [], wakeRequests: 0, wakeReleases: 0, leaves: 0,
              events: [], requestEvents: [], requestAborts: 0, cleanupSubscriptions: [], timeline: [], prepareSnapshots: [], rtcFileEmitters: [],
              fileHelloGenerations: [],
              ...(mode === 'button-generation' ? { nextSourceId: 'a0000000-0000-4000-8000-000000000066' } : {}) };
            const NativePeerConnection = window.RTCPeerConnection;
            const watchFileChannel = channel => {
              if (channel.label !== 'transfer-file-v1') return;
              channel.addEventListener('message', event => {
                if (typeof event.data !== 'string') return;
                try {
                  const frame = JSON.parse(event.data);
                  if (frame.type === 'file-hello' && typeof frame.generation === 'string') {
                    state.fileHelloGenerations.push({ generation: frame.generation, atMs: Date.now() });
                  }
                } catch { /* Ignore non-control text. */ }
              });
            };
            window.RTCPeerConnection = class extends NativePeerConnection {
              constructor(...args) {
                super(...args);
                this.addEventListener('datachannel', event => watchFileChannel(event.channel));
              }
              createDataChannel(...args) {
                const channel = super.createDataChannel(...args); watchFileChannel(channel); return channel;
              }
            };
            const send = WebSocket.prototype.send;
            WebSocket.prototype.send = function(data) {
              if (JSON.parse(data).type === 'leave') state.leaves++;
              return Reflect.apply(send, this, [data]);
            };
            const original = console.error;
            console.error = (...args) => {
              if (args[0] === 'Transfer file operation failed') state.failures.push(args[1]);
              original(...args);
            };
            Object.defineProperty(navigator, 'wakeLock', { value: { async request() {
              state.wakeRequests++;
              const sentinel = new EventTarget();
              sentinel.released = false;
              sentinel.release = async () => {
                if (sentinel.released) return;
                sentinel.released = true; state.wakeReleases++; sentinel.dispatchEvent(new Event('release'));
              };
              return sentinel;
            } } });
          }, { mode });
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
            route.fulfill({ contentType: 'text/javascript', body: compiled.outputFiles[0].text }));
          const page = await context.newPage(); pages.push(page);
          page.setDefaultTimeout(20000);
          page.on('pageerror', error => report.pageErrors.push({ name: error.name, message: error.message }));
          await page.goto(base + '/transfer/');
          await page.waitForSelector('#transfer-app[data-controller-ready=true]');
          // Astro creates the preceding real page entry for traverse protection.
          if (mode === 'traverse') {
            await page.evaluate(() => {
              const link = document.createElement('a'); link.href = '/about/'; link.id = 'history-about'; link.textContent = '关于';
              document.body.append(link);
            });
            await page.locator('#history-about').click();
            await page.waitForURL(base + '/about/');
            await page.evaluate(() => {
              const link = document.createElement('a'); link.href = '/transfer/'; link.id = 'history-transfer'; link.textContent = '传输';
              document.body.append(link);
            });
            await page.locator('#history-transfer').click();
            await page.waitForSelector('#transfer-app[data-controller-ready=true]');
          }
        }
        const [source, receiver] = pages;
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const code = await readTransferRoomCode(source);
        await receiver.getByLabel('房间码', { exact: true }).fill(code);
        await Promise.all(pages.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const baselineReservedBytes = await receiver.evaluate(() => window.__activityResources.usedBytes);
        await source.getByLabel('输入消息', { exact: true }).fill('阅读位置保留\n\n'.repeat(70));
        await source.getByRole('button', { name: '发送', exact: true }).click();
        await receiver.locator('.transfer-message-text').first().waitFor();
        await source.getByLabel('选择文件', { exact: true }).setInputFiles({
          name: `file-activity-${mode}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41),
        });
        await source.getByRole('button', { name: '发送', exact: true }).click();
        await receiver.getByRole('button', { name: '接收文件', exact: true }).waitFor();
        await receiver.locator('[data-direction=receive]').evaluate(row => {
          const f = window.fileActivityFixture;
          f.selectedRow = row; f.selectedTime = row.querySelector('time')?.dateTime;
          row.querySelector('[data-action=accept-file]').addEventListener('click', event => {
            f.selectionGesture = { trusted: event.isTrusted, active: navigator.userActivation.isActive };
          }, { once: true });
        });
        const unselected = await receiver.evaluate(() => ({ ...window.fileActivityFixture.observe(),
          sinks: window.fileActivityFixture.sinks.length, events: window.fileActivityFixture.events.length,
          wakeRequests: window.fileActivityFixture.wakeRequests }));
        assert.equal(await blocked(receiver), false);
        assert.equal(await blocked(source), false);
        assert.equal(unselected.requests.length + unselected.files.length + unselected.sinks + unselected.events, 0);
        assert.equal(unselected.reservedBytes, baselineReservedBytes, 'Directory metadata adds no payload reservation to the connected session');
        assert.equal(unselected.receiver[0].state, 'idle');
        assert.equal(unselected.wakeRequests, 0);
        report.scenarios.push({ mode, phase: 'unselected-directory', unselected });
        if (mode === 'button-generation') {
          const oldEvent = await receiver.evaluate(() => window.fileActivityFixture.events.findLast(event => event.direction === 'receive'
            && event.state === 'offered' && event.requestId == null));
          assert.ok(oldEvent?.sourceId); assert.equal(oldEvent.sourceId, 'a0000000-0000-4000-8000-000000000066');
          const oldId = 'file-receive:' + oldEvent.memberId + ':' + oldEvent.sourceGeneration + ':' + oldEvent.sourceId;
          const oldRow = receiver.locator('[data-message-id="' + oldId + '"]');
          await oldRow.getByRole('button', { name: '拒绝文件', exact: true }).click();
          await receiver.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'rejected', oldId);
          await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
          const old = await oldRow.evaluate(element => ({ id: element.dataset.messageId, memberId: element.dataset.memberId,
            transferId: element.dataset.transferId, time: element.querySelector('time')?.dateTime,
            sourceGeneration: window.fileActivityFixture.events.findLast(event => event.direction === 'receive'
              && event.state === 'offered' && event.requestId == null).sourceGeneration }));
          await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = true; });
          await source.evaluate(() => { window.fileActivityFixture.holdRequests = true; });
          const retry = oldRow.getByRole('button', { name: '重试文件', exact: true });
          await retry.waitFor();
          await retry.evaluate(button => button.addEventListener('click', event => {
            window.fileActivityFixture.productionClick = { action: button.dataset.action, trusted: event.isTrusted, active: navigator.userActivation.isActive };
          }, { once: true }));
          await retry.click();
          await receiver.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'waiting', oldId);
          await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseOpen === 'function');
          const waiting = await receiver.evaluate(id => {
            const fixture = window.fileActivityFixture, row = document.querySelector('[data-message-id="' + id + '"]');
            return { click: fixture.productionClick, request: fixture.requestEvents.findLast(event => event.state === 'waiting'),
              row: { id: row.dataset.messageId, phase: row.dataset.filePhase, transferId: row.dataset.transferId,
                time: row.querySelector('time')?.dateTime }, prepare: fixture.prepareSnapshots.at(-1),
              protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) };
          }, oldId);
          assert.deepEqual(waiting.click, { action: 'retry-file', trusted: true, active: true });
          assert.equal(waiting.protected, true); assert.equal(waiting.row.phase, 'waiting');
          assert.equal(waiting.row.id, old.id); assert.equal(waiting.row.time, old.time); assert.equal(waiting.row.transferId, undefined);
          assert.ok(waiting.request?.requestId); assert.equal(waiting.prepare.messageId, old.id);
          assert.equal(waiting.prepare.phase, 'waiting'); assert.equal(waiting.prepare.transferId, undefined);
          assert.equal(waiting.prepare.request.requestId, waiting.request.requestId); assert.equal(waiting.prepare.protected, true);
          const generationBefore = oldEvent.sourceGeneration;
          assert.ok(await receiver.evaluate(generation => window.fileActivityFixture.fileHelloGenerations.some(item =>
            item.generation === generation), generationBefore));
          const priorEventCount = await receiver.evaluate(() => window.fileActivityFixture.events.length);
          await receiver.evaluate(({ memberId, event }) => {
            const fixture = window.fileActivityFixture;
            fixture.oldPeerEmit = fixture.rtcFileEmitters.findLast(entry => entry.memberId === memberId)?.emit;
            fixture.oldPeerEvent = event;
          }, { memberId: old.memberId, event: oldEvent });
          assert.equal(await receiver.evaluate(() => typeof window.fileActivityFixture.oldPeerEmit), 'function');
          await source.reload({ waitUntil: 'domcontentloaded' });
          await source.waitForSelector('#transfer-app[data-controller-ready=true]');
          await Promise.all(pages.map(page => page.waitForSelector('#transfer-app[data-connection=connected]')));
          await receiver.waitForFunction(({ previous }) => window.fileActivityFixture.fileHelloGenerations.some(item =>
            item.generation !== previous), { previous: generationBefore }, { polling: 100 });
          const generationAfter = await receiver.evaluate(previous => window.fileActivityFixture.fileHelloGenerations
            .findLast(item => item.generation !== previous)?.generation, generationBefore);
          assert.equal(await source.evaluate(() => window.__mesh.selfId), old.memberId);
          assert.ok(generationAfter); assert.notEqual(generationAfter, generationBefore);
          await receiver.waitForFunction(({ requestId, id }) => window.fileActivityFixture.requestEvents.some(event =>
            event.requestId === requestId && event.state === 'cancelled')
            && document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'cancelled',
          { requestId: waiting.request.requestId, id: old.id });
          assert.equal(await blocked(receiver), true, 'the unresolved prepare must retain exit protection after the peer generation changes');
          await source.getByLabel('选择文件', { exact: true }).setInputFiles({
            name: 'same-source-new-generation.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41),
          });
          await source.getByRole('button', { name: '发送', exact: true }).click();
          await receiver.waitForFunction(() => window.fileActivityFixture.events.filter(event => event.direction === 'receive'
            && event.sourceId === 'a0000000-0000-4000-8000-000000000066' && event.requestId == null && event.state === 'offered')
            .some(event => event.sourceGeneration !== window.fileActivityFixture.events.find(first => first.direction === 'receive'
              && first.sourceId === event.sourceId && first.requestId == null && first.state === 'offered').sourceGeneration), null, { polling: 100 });
          const newEvent = await receiver.evaluate(() => window.fileActivityFixture.events.findLast(event => event.direction === 'receive'
            && event.sourceId === 'a0000000-0000-4000-8000-000000000066' && event.requestId == null && event.state === 'offered'));
          const newId = 'file-receive:' + newEvent.memberId + ':' + newEvent.sourceGeneration + ':' + newEvent.sourceId;
          const newRow = receiver.locator('[data-message-id="' + newId + '"]');
          await newRow.waitFor();
          const newIdentity = await newRow.evaluate(element => ({ id: element.dataset.messageId, memberId: element.dataset.memberId,
            transferId: element.dataset.transferId, time: element.querySelector('time')?.dateTime, phase: element.dataset.filePhase }));
          assert.equal(newIdentity.memberId, old.memberId); assert.notEqual(newIdentity.id, old.id);
          assert.notEqual(newEvent.sourceGeneration, old.sourceGeneration); assert.equal(newIdentity.phase, 'offered');
          assert.equal(newEvent.sourceGeneration, generationAfter);
          await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = false; window.fileActivityFixture.releaseOpen(); });
          await receiver.waitForFunction(() => window.fileActivityFixture.sinks.some(sink => sink.aborts > 0));
          const beforeLate = await receiver.evaluate(id => ({ events: window.fileActivityFixture.events.length,
            rows: document.querySelectorAll('[data-direction=receive]').length,
            newPhase: document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase,
            requests: window.fileActivityFixture.activitySummary() }), newId);
          await receiver.evaluate(() => window.fileActivityFixture.oldPeerEmit({ ...window.fileActivityFixture.oldPeerEvent,
            state: 'failed', errorName: 'QuotaExceededError' }));
          const afterLate = await receiver.evaluate(id => ({ events: window.fileActivityFixture.events.length,
            rows: document.querySelectorAll('[data-direction=receive]').length,
            newPhase: document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase,
            requests: window.fileActivityFixture.activitySummary() }), newId);
          assert.deepEqual(afterLate, beforeLate); assert.equal(afterLate.newPhase, 'offered');
          await receiver.waitForFunction(requestId => window.fileActivityFixture.activitySummary()
            .every(activity => activity.requestId !== requestId), waiting.request.requestId, { polling: 100 });
          assert.equal(await blocked(receiver), true, 'the new ordinary offer remains independently protected');
          await newRow.getByRole('button', { name: '接收文件', exact: true }).click();
          await receiver.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'delivered', newId);
          await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
          assert.equal(await receiver.locator('[data-message-id="' + old.id + '"]').getAttribute('data-file-phase'), 'cancelled');
          assert.ok(afterLate.events > priorEventCount);
          report.scenarios.push({ mode, old, waiting, generationBefore, generationAfter, newEvent, newIdentity, priorEventCount, beforeLate, afterLate,
            scope: 'Production receiver retry action and actual local RTC. The source request is held at its real peer callback and only sink opening is controlled. A source reload preserves member identity, rotates RTC/source generation, and resends a fixed source ID in the ignored verification build. The retired peer event gate is invoked afterward.' });
          report.checks.push('production-retry-prepare-binding-same-source-new-generation-old-peer-callback-isolation');
          continue;
        }
        if (mode === 'button-new-mount' || mode === 'button-new-mount-failed') {
          const row = receiver.locator('[data-direction=receive]').last();
          const id = await row.getAttribute('data-message-id');
          await row.getByRole('button', { name: '接收文件', exact: true }).click();
          await receiver.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'delivered', id);
          await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
          const failedCleanup = mode === 'button-new-mount-failed';
          await receiver.evaluate(() => { window.fileActivityFixture.mode = 'held'; });
          const sinkStartIndex = await receiver.evaluate(() => window.fileActivityFixture.sinks.length);
          const redownload = row.getByRole('button', { name: '再次下载文件', exact: true });
          await redownload.evaluate(button => button.addEventListener('click', event => {
            window.fileActivityFixture.productionClick = { action: button.dataset.action, trusted: event.isTrusted, active: navigator.userActivation.isActive };
          }, { once: true }));
          await redownload.click();
          await receiver.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'transferring', id);
          await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
          const active = await receiver.evaluate(id => {
            const fixture = window.fileActivityFixture, row = document.querySelector('[data-message-id="' + id + '"]');
            return { click: fixture.productionClick, request: fixture.requestEvents.findLast(event => event.state === 'transferring'),
              prepare: fixture.prepareSnapshots.at(-1), row: { id: row.dataset.messageId, time: row.querySelector('time')?.dateTime,
                phase: row.dataset.filePhase, transferId: row.dataset.transferId },
              protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) };
          }, id);
          assert.deepEqual(active.click, { action: 'redownload-file', trusted: true, active: true });
          assert.equal(active.protected, true); assert.equal(active.row.phase, 'transferring');
          assert.equal(active.prepare.messageId, id); assert.equal(active.prepare.phase, 'waiting');
          assert.equal(active.prepare.transferId, undefined); assert.equal(active.prepare.protected, true);
          assert.equal(active.prepare.time, active.row.time); assert.equal(active.request.requestId, active.prepare.request.requestId);
          const requestId = active.request.requestId;
          const timeline = await receiver.evaluate(() => window.fileActivityFixture.timeline);
          const requestTimeline = timeline.filter(event => event.requestId === requestId);
          const at = (type, state, start = 0) => requestTimeline.findIndex((event, index) => index >= start && event.type === type && event.state === state);
          const receivedOffer = at('receive', 'offered');
          const publishedOffer = at('request', 'offered', receivedOffer + 1);
          const receivedOpening = at('receive', 'opening', publishedOffer + 1);
          const publishedOpening = at('request', 'opening', receivedOpening + 1);
          assert.ok(receivedOffer >= 0 && publishedOffer > receivedOffer && receivedOpening > publishedOffer && publishedOpening > receivedOpening);
          const oldEvent = await receiver.evaluate(id => window.fileActivityFixture.events.findLast(event => event.direction === 'receive'
            && event.requestId && event.requestId === id && event.state === 'transferring'), requestId);
          assert.ok(oldEvent);
          await receiver.evaluate(({ memberId, event }) => {
            const fixture = window.fileActivityFixture;
            fixture.oldPeerEmit = fixture.rtcFileEmitters.findLast(entry => entry.memberId === memberId)?.emit;
            fixture.oldPeerEvent = event;
          }, { memberId: oldEvent.memberId, event: oldEvent });
          assert.equal(await receiver.evaluate(() => typeof window.fileActivityFixture.oldPeerEmit), 'function');
          const navigation = await verifyConfirmedExit(receiver, { newRoom: true, sinkStartIndex,
            ...(failedCleanup ? { beforeConfirm: page => page.evaluate(() => { window.fileActivityFixture.failNextAbort = true; }) } : {}) });
          if (failedCleanup) {
            await receiver.waitForFunction(() => window.fileActivityFixture.failures.some(failure =>
              ['dispatch-dispose', 'rtc-dispose', 'file-cleanup'].includes(failure.stage) && failure.name === 'SecurityError'));
            assert.equal(await receiver.getByText('传输资源清理失败，请退出房间后重试', { exact: true }).count(), 0);
          }
          const beforeLate = await receiver.evaluate(() => ({ screen: document.querySelector('#transfer-app').dataset.screen,
            rows: document.querySelectorAll('[data-message-id]').length, activities: window.fileActivityFixture.activitySummary().length,
            protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) }));
          await receiver.evaluate(() => window.fileActivityFixture.oldPeerEmit({ ...window.fileActivityFixture.oldPeerEvent,
            state: 'failed', errorName: 'QuotaExceededError' }));
          const afterLate = await receiver.evaluate(() => ({ screen: document.querySelector('#transfer-app').dataset.screen,
            rows: document.querySelectorAll('[data-message-id]').length, activities: window.fileActivityFixture.activitySummary().length,
            protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) }));
          assert.deepEqual(afterLate, beforeLate); assert.equal(afterLate.screen, 'chat'); assert.equal(afterLate.rows, 0);
          report.scenarios.push({ mode, active, requestTimeline, navigation, failedCleanup,
            cleanupFailures: failedCleanup ? await receiver.evaluate(() => window.fileActivityFixture.failures) : [], beforeLate, afterLate,
            scope: 'Production redownload button, real room/native RTC, held sink write, confirmed exit into a new room, and the captured old peer callback invoked after disposal. The failure variant rejects exactly the active test sink abort after exit; the new room must stay clear.' });
          report.checks.push(failedCleanup ? 'production-redownload-failed-cleanup-does-not-contaminate-new-room-or-revive-old-callback'
            : 'production-redownload-native-reentry-cleanup-new-room-and-old-mount-callback-isolation');
          continue;
        }
        if (mode.startsWith('request-')) {
          await verifyRequestActivity({ source, receiver, mode, report, blocked });
          continue;
        }
        if (mode === 'retry' || mode === 'closed') {
          const row = receiver.locator('[data-direction=receive]').last();
          const id = await row.getAttribute('data-message-id');
          const sourceRow = source.locator('[data-direction=send]').last();
          await row.evaluate(row => { window.fileActivityFixture.identity = { row, time: row.querySelector('time').dateTime }; });
          if (mode === 'retry') await receiver.evaluate(() => { window.fileActivityFixture.holdCleanup = true; });
          await row.getByRole('button', { name: '拒绝文件', exact: true }).click();
          await sourceRow.getByRole('button', { name: '重试文件', exact: true }).waitFor();
          await source.waitForFunction(() => !document.querySelector('[data-action=retry-file]')?.disabled);
          const previous = await receiver.evaluate(() => window.fileActivityFixture.events.find(e => e.direction === 'receive' && e.state === 'rejected'));
          assert.ok(previous?.transferId);
          if (mode === 'closed') {
            await row.getByRole('button', { name: '关闭文件', exact: true }).click();
            assert.equal(await receiver.locator('[data-message-id="' + id + '"]').count(), 0);
          } else await receiver.waitForFunction(() => typeof window.fileActivityFixture.rejectCleanup === 'function');
          await sourceRow.getByRole('button', { name: '重试文件', exact: true }).click();
          if (mode === 'retry') {
            await receiver.locator('[data-message-id="' + id + '"][data-file-phase=offered]').waitFor();
            const transferId = await row.getAttribute('data-transfer-id');
            assert.notEqual(transferId, previous.transferId);
            assert.equal(await receiver.locator('[data-direction=receive]').count(), 1);
            assert.equal(await row.evaluate(row => row === window.fileActivityFixture.identity.row
              && row.querySelector('time').dateTime === window.fileActivityFixture.identity.time), true);
            await receiver.evaluate(previous => {
              const fixture = window.fileActivityFixture;
              fixture.holdCleanup = false; fixture.rejectCleanup();
              // Replay a prior attempt after the admitted offer; this is a controlled callback boundary.
              fixture.replay({ ...previous, state: 'failed', errorName: 'QuotaExceededError' });
            }, previous);
            await receiver.waitForFunction(() => window.fileActivityFixture.failures.some(e => e.stage === 'receive-cleanup'));
            assert.equal(await row.getAttribute('data-file-phase'), 'offered');
            assert.equal(await row.getByRole('button', { name: '接收文件', exact: true }).isEnabled(), true);
            assert.doesNotMatch(await row.textContent(), /清理失败|空间或存储/);
            // Only display metadata is synthesized: the coordinator's live source stays real.
            const historicalId = await receiver.evaluate(id => window.fileActivityFixture.addHistoricalRow(id), id);
            await receiver.locator('[data-message-id="' + historicalId + '"]').getByRole('button', { name: '关闭文件', exact: true }).click();
            assert.equal(await row.getAttribute('data-file-phase'), 'offered');
            await row.getByRole('button', { name: '接收文件', exact: true }).click();
            await receiver.locator('[data-message-id="' + id + '"][data-file-phase=delivered]').waitFor();
            report.scenarios.push({ mode, id, previousTransferId: previous.transferId, transferId,
              stableRowAndTime: true, lateObserverFailureAndTerminalIgnored: true, historicalGenerationCloseIsolated: true,
              scope: 'Native RTC and production owner/controller; controlled sink, delayed UI cleanup observer rejection and synthesized historical display row with changed sourceGeneration. No RTC generation rebuild or native cleanup failure.' });
            report.checks.push('stable-source-retry-keeps-row-time-and-ignores-old-cleanup-and-terminal');
          } else {
            await source.waitForFunction(previous => window.fileActivityFixture.events.some(e => e.direction === 'send'
              && e.transferId !== previous && e.state === 'rejected'), previous.transferId);
            assert.equal(await receiver.locator('[data-direction=receive]').count(), 0);
            report.scenarios.push({ mode, id, closedSource: previous.sourceId, oldGeneration: previous.sourceGeneration,
              noRevival: true, sourceEvents: await source.evaluate(() => window.fileActivityFixture.events) });
            report.checks.push('closed-received-source-rejects-new-ordinary-retry-without-revival');
          }
          continue;
        }
        if (['link', 'traverse', 'reload'].includes(mode)) {
          await receiver.getByRole('button', { name: '接收文件', exact: true }).click();
          await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
          assert.equal(await blocked(receiver), true);
          const active = await receiver.evaluate(() => window.fileActivityFixture.observe());
          assert.ok(active.requests[0].intentId && active.requests[0].request && active.requests[0].transferId);
          const navigation = await verifyNativeExitNavigation(receiver, base, mode);
          report.scenarios.push({ mode, active, navigation });
          report.checks.push('native-' + mode + '-cancel-and-accept');
          continue;
        }
        if (mode === 'held') {
          await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = true; });
        }
        await receiver.getByRole('button', { name: '接收文件', exact: true }).click();
        const prepared = await receiver.evaluate(() => window.fileActivityFixture.prepareSnapshots.at(-1));
        assert.equal(prepared.protected, true);
        assert.equal(prepared.activity.requests.length, 1);
        const preparation = prepared.activity.requests[0];
        assert.equal(preparation.state, 'preparing');
        assert.ok(preparation.intentId);
        assert.equal(preparation.request, undefined);
        assert.equal(preparation.transferId, undefined);
        assert.equal(prepared.activity.files.length, 0);
        assert.equal(prepared.phase, 'opening');
        assert.deepEqual(await receiver.evaluate(() => window.fileActivityFixture.selectionGesture), { trusted: true, active: true });
        assert.equal(await receiver.evaluate(() => {
          const f = window.fileActivityFixture, row = document.querySelector('[data-direction=receive]');
          return row === f.selectedRow && row.querySelector('time')?.dateTime === f.selectedTime;
        }), true);
        for (const field of ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType'])
          assert.equal(preparation.source[field], unselected.receiver[0].source[field]);
        report.scenarios.push({ mode, phase: 'prepare', prepared });
        if (mode === 'stopped') {
          await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
          await receiver.evaluate(() => window.__mesh.pairs[0].fileChannel.close());
          await receiver.locator('[data-direction=receive][data-file-phase=cancelled]').waitFor();
          assert.equal(await blocked(receiver), true);
          await receiver.waitForFunction(() => window.fileActivityFixture.suppressedTerminals > 0);
          await receiver.evaluate(() => window.fileActivityFixture.releaseWrite());
          await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
          assert.doesNotMatch(await receiver.locator('[data-direction=receive]').textContent(), /正在清理|清理失败/);
          const stopped = await receiver.evaluate(() => ({ ...window.fileActivityFixture.observe(),
            wakeRequests: window.fileActivityFixture.wakeRequests, wakeReleases: window.fileActivityFixture.wakeReleases,
            cleanupSubscriptions: window.fileActivityFixture.cleanupSubscriptions }));
          assert.equal(stopped.requests.length + stopped.files.length + stopped.reservedBytes, 0);
          assert.equal(stopped.wakeRequests, stopped.wakeReleases);
          assert.equal(stopped.cleanupSubscriptions.length, 1);
          report.scenarios.push({ mode, stopped, suppressedTerminals: await receiver.evaluate(() => window.fileActivityFixture.suppressedTerminals),
            scope: 'Native file channel close and held sink write; terminal RTC callbacks deliberately suppressed to exercise fileStopped fallback. Cleanup releases only after actual held write settles.' });
          report.checks.push('file-stopped-without-terminal-callback-updates-row-and-retains-native-cleanup-barrier');
          continue;
        }
        if (mode === 'held' || mode === 'settled') {
          if (mode === 'held') {
            await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseOpen === 'function');
            const opening = await verifyExitCancellation(receiver, { out, matrix: true });
            report.scenarios.push({ mode: 'opening', opening });
            report.checks.push('v5-preparing-exit-five-cancel-paths-and-14-layouts');
            await receiver.evaluate(() => window.fileActivityFixture.releaseOpen());
          }
          await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
          const activePanelHistory = await verifyProtectedPanelHistory(receiver);
          const active = await verifyExitCancellation(receiver);
          await receiver.getByRole('button', { name: '取消接收', exact: true }).click();
          assert.equal(await blocked(receiver), true);
          await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
          const pendingPanelHistory = await verifyProtectedPanelHistory(receiver);
          const pending = await verifyExitCancellation(receiver);
          const held = await receiver.evaluate(() => ({ activity: window.fileActivityFixture.observe(),
            sinks: window.fileActivityFixture.sinks, failures: window.fileActivityFixture.failures,
            wakeRequests: window.fileActivityFixture.wakeRequests, wakeReleases: window.fileActivityFixture.wakeReleases,
            cleanupSubscriptions: window.fileActivityFixture.cleanupSubscriptions }));
          assert.equal(held.activity.requests[0].cleanup, 'pending');
          assert.deepEqual(held.activity.files[0].catalogRequest, held.activity.requests[0].request);
          assert.equal(held.activity.files[0].transferId, held.activity.requests[0].transferId);
          assert.equal(held.activity.requests[0].intentId, preparation.intentId);
          assert.equal(held.wakeRequests, held.wakeReleases);
          assert.equal(held.cleanupSubscriptions.length, 1);
          // Closing a visible cancelled row does not release its held I/O.
          await receiver.getByRole('button', { name: '关闭文件', exact: true }).click();
          assert.equal(await receiver.locator('[data-direction=receive]').count(), 0);
          assert.equal(await blocked(receiver), true);
          const hidden = await receiver.evaluate(() => window.fileActivityFixture.observe());
          assert.equal(hidden.incoming, 0);
          assert.equal(hidden.requests[0].cleanup, 'pending');
          assert.equal(hidden.requests[0].intentId, held.activity.requests[0].intentId);
          assert.deepEqual(hidden.requests[0].request, held.activity.requests[0].request);
          report.scenarios.push({ mode, phase: 'hidden-pending', hidden });
          if (mode === 'settled') {
            await openExitConfirmation(receiver);
            await receiver.evaluate(() => window.fileActivityFixture.releaseWrite());
            await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
            const settled = await receiver.evaluate(() => window.fileActivityFixture.observe());
            assert.equal(settled.requests.length + settled.files.length + settled.receiver.length, 0);
            assert.equal(settled.reservedBytes, baselineReservedBytes);
            report.scenarios.push({ mode, phase: 'cleanup-settled', settled });
            await receiver.getByRole('dialog', { name: '退出房间？', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
            await receiver.getByRole('dialog', { name: '更多操作', exact: true }).waitFor();
            await receiver.keyboard.press('Escape');
            await exitTransferRoom(receiver);
            await receiver.waitForSelector('#transfer-app[data-screen=lobby]');
          }
          if (mode === 'held') {
            await openExitConfirmation(receiver);
            const extraContext = await browser.newContext({ extraHTTPHeaders: {
              'Cf-Access-Jwt-Assertion': await signed({ sub: 'file-activity-new-source' }),
            } });
            contexts.push(extraContext);
            await extraContext.addInitScript({ content: meshObserverScript });
            const extraSource = await extraContext.newPage(); pages.push(extraSource);
            await extraSource.goto(base + '/transfer/');
            await extraSource.getByLabel('房间码', { exact: true }).fill(code);
            await extraSource.waitForSelector('#transfer-app[data-connection=connected]');
            await extraSource.getByLabel('选择文件', { exact: true }).setInputFiles({
              name: 'during-confirmation.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([12, 45]),
            });
            await extraSource.getByRole('button', { name: '发送', exact: true }).click();
            await receiver.locator('[data-file-phase="available"]').filter({ hasText: 'during-confirmation.bin' }).waitFor();
          }
          const accepted = mode === 'held' ? await verifyConfirmedExit(receiver, { newRoom: true, double: true }) : null;
          // Actual retired-owner accounting settles before closing the context.
          await receiver.waitForFunction(() => window.__activityResources.usedBytes === 0);
          const afterExit = await receiver.evaluate(() => ({ ...window.fileActivityFixture.observe(),
            wakeRequests: window.fileActivityFixture.wakeRequests, wakeReleases: window.fileActivityFixture.wakeReleases }));
          assert.equal(afterExit.requests.length + afterExit.files.length + afterExit.receiver.length + afterExit.incoming + afterExit.reservedBytes, 0);
          assert.equal(afterExit.wakeRequests, afterExit.wakeReleases);
          report.scenarios.push({ mode, held, active, pending, accepted, afterExit, activePanelHistory, pendingPanelHistory });
          report.checks.push(mode + '-terminal-pending-I/O-protects-exit-and-releases-wake-lock');
          report.checks.push(mode === 'settled' ? 'successful-cleanup-and-draft-only-direct-exit'
            : 'confirmed-exit-new-activity-single-leave-new-room-late-I/O');
        } else {
          await receiver.waitForFunction(() => window.fileActivityFixture.failures.some(error => error.name === 'SecurityError'));
          await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
          assert.equal(await blocked(receiver), true);
          const failedPanelHistory = await verifyProtectedPanelHistory(receiver);
          const failedCancellation = await verifyExitCancellation(receiver);
          const failed = await receiver.evaluate(() => ({ activity: window.fileActivityFixture.observe(),
            failures: window.fileActivityFixture.failures, sinks: window.fileActivityFixture.sinks,
            cleanupSubscriptions: window.fileActivityFixture.cleanupSubscriptions }));
          assert.equal(failed.activity.requests[0].cleanup, 'failed');
          assert.equal(failed.cleanupSubscriptions.length, 1);
          assert.ok(failed.failures.some(error => error.name === 'QuotaExceededError'));
          assert.ok(failed.failures.some(error => error.name === 'SecurityError'));
          const hint = await receiver.locator('[data-direction=receive] [data-file-hint]').textContent();
          assert.match(hint, /传输资源清理失败/);
          assert.match(hint, /文件写入失败，请检查浏览器下载记录和保存位置后重试/);
          assert.doesNotMatch(hint, /可用空间或存储配额不足/);
          await receiver.getByRole('button', { name: '关闭文件', exact: true }).click();
          assert.equal(await receiver.locator('[data-direction=receive]').count(), 0);
          assert.equal(await blocked(receiver), true);
          const hidden = await receiver.evaluate(() => window.fileActivityFixture.observe());
          assert.equal(hidden.incoming, 0);
          assert.equal(hidden.requests[0].cleanup, 'failed');
          const accepted = await verifyConfirmedExit(receiver);
          const afterExit = await receiver.evaluate(() => window.fileActivityFixture.observe());
          assert.equal(afterExit.requests.length + afterExit.files.length + afterExit.incoming, 0);
          assert.ok(afterExit.reservedBytes > 0, 'Failed native cleanup reservation remains observable after leaving; context close is not release');
          report.scenarios.push({ mode, failed, hidden, afterExit, retainedProtection: true, failedPanelHistory, failedCancellation, accepted });
          report.checks.push('failed-cleanup-retains-exit-protection-original-and-cleanup-errors');
        }
      } catch (error) {
        report.failure = { mode, name: error.name, message: error.message, stack: error.stack };
        report.failureSnapshots = await Promise.all(pages.map(page => page.evaluate(() => {
          const p = window.__historyProbe;
          return { screen: document.getElementById('transfer-app')?.dataset.screen, history: history.state,
            activity: window.fileActivityFixture?.observe?.(), failures: window.fileActivityFixture?.failures,
            files: [...document.querySelectorAll('[data-file-phase]')].map(row => ({ phase: row.dataset.filePhase, text: row.textContent })),
            identity: p && { root: p.root === document.getElementById('transfer-app'), input: p.input === document.querySelector('textarea'),
              rows: p.rows.map(row => row.isConnected), scroll: [p.scrollTop, p.stream?.scrollTop],
              language: [p.language, document.querySelector('[data-language][aria-pressed="true"]')?.getAttribute('data-language')],
              preparations: p.preparations, swaps: p.swaps, events: p.events } };
        }).catch(failure => ({ error: failure.message }))));
        throw error;
      } finally {
        for (const page of pages) await page.evaluate(() => {
          window.fileActivityFixture?.releaseOpen?.(); window.fileActivityFixture?.releaseWrite?.();
          window.fileActivityFixture?.releaseRequestSink?.(); window.fileActivityFixture?.releaseRequestAbort?.();
        }).catch(() => {});
        for (const context of contexts) await context.close();
      }
    }
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
    for (const name of report.checks) console.log('PASS FILE ACTIVITY ' + name);
  } finally {
    await browser.close();
    await writeFile(path.join(out, 'file-activity-report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}
