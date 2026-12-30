import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { verifyProtectedPanelHistory } from './transfer-history-ui.mjs';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { openRoomMembersPanel, verifyRoomPanelPreservation, verifyDirectExit, verifyNativeExitNavigation } from './transfer-exit-browser.mjs';
import { verifyRequestActivity, requestActivityModes, requestActivityBasicModes, requestActivityReplacementModes, requestActivityAsyncModes, requestActivityFixture } from './transfer-request-activity-browser.mjs';
import { verifyFileSourceActivity, fileActivitySourceModes } from './transfer-file-source-activity-browser.mjs';
export { fileActivitySourceModes, requestActivityBasicModes, requestActivityReplacementModes, requestActivityAsyncModes };

export const fileActivityLifecycleModes = ['held', 'failed', 'settled', 'stopped', 'link', 'traverse', 'reload',
  'direct-idle', 'direct-text-draft', 'direct-file-draft', 'direct-unselected-source', 'direct-close-ack', 'direct-preparing', 'direct-waiting-request'];

// The built page, controller, local room and RTC use their normal entry points.
// Download sink I/O and Wake Lock are controlled boundaries; error classifiers
// and the write-size limit are re-exported from the real download module. The stopped case
// also suppresses terminal callbacks to exercise the existing stop fallback.
export async function verifyFileActivityBrowser({ base, signed, out, selectedModes }) {
  const report = { checks: [], scenarios: [], pageErrors: [],
    scope: 'Current v5 controller/owners/room/native RTC with injected sink I/O and Wake Lock; stopped suppresses terminal callbacks. Actual SW files use the product download verifier.' };
  const allModes = [...requestActivityModes, 'retry', 'closed', ...fileActivityLifecycleModes,
    'button-generation', 'button-new-mount', 'button-new-mount-failed'];
  report.selectedModes = selectedModes ?? allModes;
  report.pendingMigration = report.selectedModes.filter(mode => !fileActivityLifecycleModes.includes(mode) && !fileActivitySourceModes.includes(mode)
    && !requestActivityModes.includes(mode));
  // Validate selections against the full migrated matrix; keep semantic subsets explicit.
  if (!report.selectedModes.length || report.pendingMigration.length) {
    report.failure = { stage: 'fixture-migration', modes: report.pendingMigration,
      message: 'File activity selection is empty or contains unknown modes' };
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
          window.fileActivityFixture.timeline.push({ type: 'request', observedAtMs: performance.now(), ...structuredClone(snapshot) });`],
        ['void activity.cleanup.then(settled, () => {', `window.fileActivityFixture.cleanupSubscriptions.push(key);
          void window.fileActivityFixture.subscribeCleanup(activity.cleanup, key, settled, () => {`],
        ['file: (event) => {', `file: (event) => {
          window.fileActivityFixture.events.push(structuredClone(event));
          window.fileActivityFixture.timeline.push({ type: 'receive', ...structuredClone(event) });`],
        ['fileSender = sender; fileReceiver = receiver;', `fileSender = sender; fileReceiver = receiver;
          const fixture = window.fileActivityFixture;
          ${requestActivityFixture}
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
        'peer.files = createFileSession(peer.id, channel, () => peer.pc.sctp?.maxMessageSize, {',
        `const emitObservedFile = (event) => {
          const fixture = window.fileActivityFixture;
          if (fixture.mode === 'stopped' && ['failed','cancelled','rejected','delivered'].includes(event.state)) {
            fixture.suppressedTerminals = (fixture.suppressedTerminals ?? 0) + 1;
            return;
          }
          if (!disposed && alive(peer)) callbacks.file?.(event);
        };
        window.fileActivityFixture.rtcFileEmitters.push({ memberId: peer.id, emit: emitObservedFile });
        peer.files = createFileSession(peer.id, channel, () => peer.pc.sctp?.maxMessageSize, {`,
      ], [
        'transfer: (event) => { if (!disposed && alive(peer)) callbacks.file?.(event); },',
        'transfer: emitObservedFile,',
      ], [
        'requested: callbacks.fileCatalog.requested ? request => { if (alive(peer)) callbacks.fileCatalog!.requested!(peer.id, request); } : undefined,',
        `requested: callbacks.fileCatalog.requested ? request => {
          if (!alive(peer)) return;
          const fixture = window.fileActivityFixture;
          if (!fixture.holdRequests) { callbacks.fileCatalog!.requested!(peer.id, request); return; }
          const held = { memberId: peer.id, request: structuredClone(request), atMs: Date.now(), released: false,
            release: () => {
              if (held.released) return false;
              held.released = true;
              if (!alive(peer)) return false;
              callbacks.fileCatalog!.requested!(peer.id, request); return true;
            } };
          fixture.heldRequests.push(held);
        } : undefined,`,
      ], [
        'requestChanged: event => { if (alive(peer)) callbacks.fileCatalog!.requestChanged?.(peer.id, event); },',
        `requestChanged: (() => {
          const observation = { memberId: peer.id, events: [],
            emit: event => { if (alive(peer)) callbacks.fileCatalog!.requestChanged?.(peer.id, event); } };
          window.fileActivityFixture.rtcRequestEmitters.push(observation);
          return event => { observation.events.push(structuredClone(event)); return observation.emit(event); };
        })(),`,
      ]]));
      builder.onLoad({ filter: /\/file-draft\.ts$/ }, args => instrument(args, [[
        'const sources = new Map<string, File>();',
        'const sources = new Map<string, File>(); window.__readExitDraftReferences = () => Array.from(sources.values());',
      ], [
        'sources.set(crypto.randomUUID(), file);',
        'sources.set(window.fileActivityFixture.nextSourceId ?? crypto.randomUUID(), file);',
      ]]));
      builder.onResolve({ filter: /^\.\/file-download$/ }, args => ({
        path: path.resolve(args.resolveDir, 'file-download.ts'), namespace: 'activity-download',
      }));
      builder.onLoad({ filter: /\/file-download\.ts$/, namespace: 'activity-download' }, args => ({ contents: `
        export { FILE_DOWNLOAD_WRITE_BYTES_MAX, fileDownloadErrorName, fileDownloadErrorStage } from ${JSON.stringify(args.path)};
        export async function prepareFileDownload() {}
        export async function openFileDownload(_name, _size, signal) {
          const s = window.fileActivityFixture;
          const sink = { writes: 0, aborts: 0, closes: 0, bytes: 0, wrongBytes: 0 };
          s.sinks.push(sink);
          s.prepareSignal = signal;
          signal.addEventListener('abort', () => { sink.signalAborted = true; }, { once: true });
          const row = [...document.querySelectorAll('[data-direction=receive]')].find(element => element.dataset.filePhase === 'opening');
          s.prepareSnapshots.push({ messageId: row?.dataset.messageId, time: row?.querySelector('time')?.dateTime,
            phase: row?.dataset.filePhase, transferId: row?.dataset.transferId,
            request: s.requestEvents.at(-1), activity: s.observe(), protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) });
          if (s.rejectPrepare) { s.rejectPrepare = false; sink.prepareFailed = true; throw new DOMException('Injected prepare failure', 'NotAllowedError'); }
          if (s.holdOpen) await new Promise(resolve => { s.releaseOpen = resolve; });
          return {
            get writtenBytes() { return sink.bytes; },
            async write(_offset, bytes) {
              sink.writes++;
              if (s.mode === 'failed') throw new DOMException('Injected write failure', 'QuotaExceededError');
              if (s.holdWrite) await new Promise(resolve => { s.releaseWrite = resolve; });
              sink.wrongBytes += bytes.reduce((count, byte) => count + Number(byte !== 41), 0);
              sink.bytes += bytes.length;
            },
            async close() { sink.closes++; return { sizeBytes: sink.bytes }; },
            async abort() { sink.aborts++;
              if (s.holdAbort) await new Promise((resolve, reject) => {
                sink.abortPending = true;
                s.releaseAbort = () => { sink.abortPending = false; resolve(); };
                s.rejectAbort = () => { sink.abortPending = false; sink.abortFailed = true;
                  reject(new DOMException('Injected unhanded cleanup failure', 'SecurityError')); };
              });
              if (s.mode === 'failed' || s.failNextAbort) {
                if (s.failNextAbort) s.failNextAbort = false;
                throw new DOMException('Injected cleanup failure', 'SecurityError');
              }
            },
          };
        }`, loader: 'js', resolveDir: process.cwd() }));
    } }],
  });
  report.inputs = await Promise.all(Object.keys(compiled.metafile.inputs)
    .filter(file => !file.startsWith('<') && !file.startsWith('activity-download:')).map(async file => ({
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
          await context.addInitScript(({ mode, holdWrite }) => {
            const state = window.fileActivityFixture = { mode, holdWrite, sinks: [], failures: [], wakeRequests: 0, wakeReleases: 0, leaves: 0,
              events: [], requestEvents: [], requestAborts: 0, cleanupSubscriptions: [], timeline: [], prepareSnapshots: [], rtcFileEmitters: [], rtcRequestEmitters: [],
              heldRequests: [], accepts: [], fileHelloGenerations: [], sentFrames: [], receivedFrames: [], cleanupObservers: [],
              ...(mode === 'button-generation' ? { nextSourceId: 'a0000000-0000-4000-8000-000000000066' } : {}),
              ...(mode === 'request-generation' ? { nextSourceId: 'a0000000-0000-4000-8000-000000000069' } : {}) };
            state.subscribeCleanup = (promise, key, settled, rejected) => {
              const observer = { key, settled, rejected, nativeOutcome: 'pending' };
              state.cleanupObservers.push(observer);
              return promise.then(() => { observer.nativeOutcome = 'complete'; settled(); }, error => {
                observer.nativeOutcome = error.name; rejected(error);
              });
            };
            const nativeSend = RTCDataChannel.prototype.send;
            RTCDataChannel.prototype.send = function(data) {
              if (state.holdCatalogAck && this.label === 'transfer-file-v1' && typeof data === 'string' && JSON.parse(data).type === 'file-source-ack') {
                (state.heldCatalogAcks ??= []).push(JSON.parse(data)); return;
              }
              const result = Reflect.apply(nativeSend, this, [data]);
              if (this.label === 'transfer-file-v1' && typeof data === 'string') state.sentFrames.push(JSON.parse(data));
              return result;
            };
            const NativePeerConnection = window.RTCPeerConnection;
            const watchFileChannel = channel => {
              if (channel.label !== 'transfer-file-v1') return;
              channel.addEventListener('message', event => {
                if (typeof event.data !== 'string') return;
                try {
                  const frame = JSON.parse(event.data);
                  state.receivedFrames.push(frame);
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
          }, { mode, holdWrite: fileActivityLifecycleModes.includes(mode) || mode === 'retry' || mode === 'closed' });
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
            route.fulfill({ contentType: 'text/javascript', body: compiled.outputFiles[0].text }));
          const page = await context.newPage(); pages.push(page);
          page.setDefaultTimeout(20000);
          page.on('pageerror', error => report.pageErrors.push({ name: error.name, message: error.message }));
          const [entry] = await Promise.all([
            page.waitForResponse('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js'),
            page.goto(base + '/transfer/'),
          ]);
          const loaded = { mode, url: new URL(entry.url()).pathname, sha256: sha256(await entry.body()) };
          (report.loadedScripts ??= []).push(loaded);
          assert.equal(loaded.sha256, report.bundleSha256);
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
        if (mode.startsWith('direct-')) {
          await verifyDirectExitState({ source, receiver, mode, report, blocked, baselineReservedBytes });
          continue;
        }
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
        if (fileActivitySourceModes.includes(mode)) {
          await verifyFileSourceActivity({ source, receiver, mode, report, blocked, out, baselineReservedBytes, unselected });
          continue;
        }
        if (mode.startsWith('request-')) {
          await verifyRequestActivity({ source, receiver, mode, report, blocked, out, baselineReservedBytes, unselected });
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
            const opening = await verifyRoomPanelPreservation(receiver, { out, matrix: true });
            report.scenarios.push({ mode: 'opening', opening });
            report.checks.push('v5-preparing-member-panel-five-dismissal-paths-and-14-layouts');
            await receiver.evaluate(() => window.fileActivityFixture.releaseOpen());
          }
          await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseWrite === 'function');
          const activePanelHistory = await verifyProtectedPanelHistory(receiver);
          const active = await verifyRoomPanelPreservation(receiver);
          await receiver.getByRole('button', { name: '取消接收', exact: true }).click();
          assert.equal(await blocked(receiver), true);
          await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
          const pendingPanelHistory = await verifyProtectedPanelHistory(receiver);
          const pending = await verifyRoomPanelPreservation(receiver);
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
            await openRoomMembersPanel(receiver);
            await receiver.evaluate(() => window.fileActivityFixture.releaseWrite());
            await receiver.waitForFunction(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
            const settled = await receiver.evaluate(() => window.fileActivityFixture.observe());
            assert.equal(settled.requests.length + settled.files.length + settled.receiver.length, 0);
            assert.equal(settled.reservedBytes, baselineReservedBytes);
            report.scenarios.push({ mode, phase: 'cleanup-settled', settled });
            await receiver.keyboard.press('Escape');
            await exitTransferRoom(receiver);
            await receiver.waitForSelector('#transfer-app[data-screen=lobby]');
          }
          if (mode === 'held') {
            await openRoomMembersPanel(receiver);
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
              name: 'during-member-panel.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([12, 45]),
            });
            await extraSource.getByRole('button', { name: '发送', exact: true }).click();
            await receiver.locator('[data-file-phase="available"]').filter({ hasText: 'during-member-panel.bin' }).waitFor();
          }
          const accepted = mode === 'held' ? await verifyDirectExit(receiver, { newRoom: true, double: true }) : null;
          // Actual retired-owner accounting settles before closing the context.
          await receiver.waitForFunction(() => window.__activityResources.usedBytes === 0);
          const afterExit = await receiver.evaluate(() => ({ ...window.fileActivityFixture.observe(),
            wakeRequests: window.fileActivityFixture.wakeRequests, wakeReleases: window.fileActivityFixture.wakeReleases }));
          assert.equal(afterExit.requests.length + afterExit.files.length + afterExit.receiver.length + afterExit.incoming + afterExit.reservedBytes, 0);
          assert.equal(afterExit.wakeRequests, afterExit.wakeReleases);
          report.scenarios.push({ mode, held, active, pending, accepted, afterExit, activePanelHistory, pendingPanelHistory });
          report.checks.push(mode + '-terminal-pending-I/O-protects-exit-and-releases-wake-lock');
          report.checks.push(mode === 'settled' ? 'successful-cleanup-and-draft-only-direct-exit'
            : 'direct-exit-new-activity-single-leave-new-room-late-I/O');
        } else {
          await receiver.waitForFunction(() => window.fileActivityFixture.failures.some(error => error.name === 'SecurityError'));
          await receiver.waitForFunction(() => window.fileActivityFixture.wakeReleases > 0);
          assert.equal(await blocked(receiver), true);
          const failedPanelHistory = await verifyProtectedPanelHistory(receiver);
          const failedPanelPreservation = await verifyRoomPanelPreservation(receiver);
          const failed = await receiver.evaluate(() => ({ activity: window.fileActivityFixture.observe(),
            failures: window.fileActivityFixture.failures, sinks: window.fileActivityFixture.sinks,
            cleanupSubscriptions: window.fileActivityFixture.cleanupSubscriptions }));
          assert.equal(failed.activity.requests[0].cleanup, 'failed');
          assert.equal(failed.cleanupSubscriptions.length, 1);
          assert.equal(failed.activity.requests[0].errorStage, 'receive-write');
          assert.equal(failed.activity.requests[0].errorName, 'QuotaExceededError');
          assert.ok(failed.failures.some(error => error.stage === 'receive-write' && error.name === 'QuotaExceededError'));
          assert.ok(failed.failures.some(error => error.stage === 'file-cleanup' && error.name === 'SecurityError'));
          assert.equal(failed.failures.some(error => error.stage === 'receive-write' && error.name === 'SecurityError'), false);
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
          const accepted = await verifyDirectExit(receiver);
          const afterExit = await receiver.evaluate(() => window.fileActivityFixture.observe());
          assert.equal(afterExit.requests.length + afterExit.files.length + afterExit.incoming, 0);
          assert.ok(afterExit.reservedBytes > 0, 'Failed native cleanup reservation remains observable after leaving; context close is not release');
          report.scenarios.push({ mode, failed, hidden, afterExit, retainedProtection: true, failedPanelHistory, failedPanelPreservation, accepted });
          report.checks.push('failed-cleanup-retains-exit-protection-original-and-cleanup-errors');
        }
      } catch (error) {
        report.failure = { mode, name: error.name, message: error.message, stack: error.stack };
        report.failureSnapshots = await Promise.all(pages.map(page => page.evaluate(() => {
          const p = window.__historyProbe;
          return { screen: document.getElementById('transfer-app')?.dataset.screen, history: history.state,
            activity: window.fileActivityFixture?.observe?.(), failures: window.fileActivityFixture?.failures,
            cancelInputEvents: window.fileActivityFixture?.cancelInputEvents,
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

// These direct-exit cases use the real controller, owners, room and RTC. Only
// prepare/write completion, source request forwarding or the catalog ACK send
// is gated; no owner state or disposal outcome is synthesized.
async function verifyDirectExitState({ source, receiver, mode, report, blocked, baselineReservedBytes }) {
  const evidence = { mode, stage: 'prepare' };
  report.scenarios.push(evidence);
  const read = page => page.evaluate(() => {
    const f = window.fileActivityFixture;
    return { ...f.observe(), sources: f.sender.size, received: f.receiver.records(),
      files: window.__readExitDraftReferences().map(file => ({ name: file.name, size: file.size })),
      leaves: f.leaves, frames: f.sentFrames, sinks: f.sinks, heldAcks: f.heldCatalogAcks ?? [],
      blocked: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) };
  });
  let actor = receiver;
  if (mode === 'direct-text-draft') await receiver.getByLabel('输入消息', { exact: true }).fill('仅文字草稿直接退出');
  if (mode === 'direct-file-draft') {
    await receiver.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unowned-draft.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 4, 9]) });
    await receiver.getByLabel('输入消息', { exact: true }).fill('尚未交给发送所有者');
    evidence.draft = await read(receiver); assert.equal(evidence.draft.files.length, 1); assert.equal(evidence.draft.sources, 0);
  }
  if (['direct-unselected-source', 'direct-close-ack', 'direct-preparing', 'direct-waiting-request'].includes(mode)) {
    await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: mode + '.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41) });
    await source.getByRole('button', { name: '发送', exact: true }).click();
    await receiver.getByRole('button', { name: '接收文件', exact: true }).waitFor();
    await source.waitForFunction(() => window.fileActivityFixture.observe().sender[0]?.targets.every(t => t.notification === 'notified'));
    evidence.advertised = { source: await read(source), receiver: await read(receiver) };
    assert.equal(evidence.advertised.source.sender[0].hasSource, true);
    assert.equal(evidence.advertised.receiver.received[0].state, 'idle');
    assert.equal(evidence.advertised.receiver.sinks.length, 0);
    if (mode === 'direct-close-ack') {
      await receiver.evaluate(() => { window.fileActivityFixture.holdCatalogAck = true; });
      await source.getByRole('button', { name: '关闭文件', exact: true }).click();
      await receiver.waitForFunction(() => window.fileActivityFixture.heldCatalogAcks?.length > 0);
      evidence.closing = await source.evaluate(id => window.fileActivityFixture.sender.get(id), evidence.advertised.source.sender[0].sourceId);
      assert.equal(evidence.closing.closing, true);
      assert.equal(evidence.closing.hasSource, false);
      assert.equal(evidence.closing.targets[0].closure, 'sent');
    }
    if (['direct-unselected-source', 'direct-close-ack'].includes(mode)) actor = source;
    else {
      await receiver.evaluate(() => { window.fileActivityFixture.holdOpen = true; });
      if (mode === 'direct-waiting-request') await source.evaluate(() => { window.fileActivityFixture.holdRequests = true; });
      await receiver.getByRole('button', { name: '接收文件', exact: true }).click();
      await receiver.waitForFunction(() => typeof window.fileActivityFixture.releaseOpen === 'function');
      if (mode === 'direct-waiting-request') await source.waitForFunction(() => window.fileActivityFixture.heldRequests.length === 1);
      evidence.prepared = await read(receiver);
      const state = evidence.prepared.received[0];
      assert.ok(state.intentId); assert.equal(evidence.prepared.sinks.length, 1); assert.equal(evidence.prepared.sinks[0].aborts, 0);
      assert.equal(evidence.prepared.blocked, true);
      if (mode === 'direct-waiting-request') { assert.equal(state.state, 'waiting'); assert.ok(state.request); assert.equal(state.transferId, undefined); }
      else assert.ok(['preparing', 'requesting', 'waiting', 'offered', 'opening'].includes(state.state));
    }
  }
  const other = actor === source ? receiver : source;
  await actor.evaluate(() => {
    const f = window.fileActivityFixture;
    const original = { sender: f.sender, receiver: f.receiver, rtc: f.rtc };
    const sourceIds = f.observe().sender.map(s => s.sourceId);
    f.directDisposals = {};
    for (const [name, owner] of Object.entries(original)) {
      const dispose = owner.dispose;
      owner.dispose = function(...args) {
        const record = f.directDisposals[name] = { state: 'pending' };
        const promise = Reflect.apply(dispose, this, args);
        promise.then(() => { record.state = 'complete'; }, error => { record.state = 'failed'; record.name = error.name; });
        return promise;
      };
    }
    f.originalDirectOwners = () => ({ outcomes: f.directDisposals, senderSize: original.sender.size, receiverSize: original.receiver.size,
      sources: sourceIds.map(id => original.sender.get(id) ?? null), records: original.receiver.records(),
      attached: { sender: f.sender === original.sender, receiver: f.receiver === original.receiver, rtc: f.rtc === original.rtc } });
  });
  evidence.before = await read(actor);
  if (['direct-idle', 'direct-text-draft', 'direct-file-draft', 'direct-unselected-source'].includes(mode)) {
    assert.equal(evidence.before.blocked, false); assert.equal(evidence.before.reservedBytes, baselineReservedBytes);
  }
  evidence.stage = 'direct-exit';
  evidence.exit = await verifyDirectExit(actor, { newRoom: true, double: true,
    afterLeave: async page => {
      evidence.lobby = await page.evaluate(() => ({ owner: window.fileActivityFixture.originalDirectOwners(),
        signal: window.fileActivityFixture.prepareSignal?.aborted, files: window.__readExitDraftReferences().length,
        beforeUnload: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) }));
      assert.equal(evidence.lobby.files, 0); assert.equal(evidence.lobby.beforeUnload, false);
      assert.ok(evidence.lobby.owner.records.every(record => !record.available && !['queued', 'ready'].includes(record.state)));
      if (['direct-preparing', 'direct-waiting-request'].includes(mode)) {
        assert.equal(evidence.lobby.signal, true); assert.equal(evidence.lobby.owner.outcomes.receiver.state, 'pending');
      }
    } });
  await actor.waitForFunction(() => Object.values(window.fileActivityFixture.directDisposals).length === 3
    && Object.values(window.fileActivityFixture.directDisposals).every(record => record.state === 'complete'));
  evidence.after = await read(actor);
  evidence.originalOwners = await actor.evaluate(() => window.fileActivityFixture.originalDirectOwners());
  assert.equal(evidence.originalOwners.senderSize + evidence.originalOwners.receiverSize, 0);
  assert.ok(evidence.originalOwners.sources.every(source => source === null));
  assert.deepEqual(evidence.originalOwners.attached, { sender: false, receiver: false, rtc: false });
  assert.equal(evidence.after.reservedBytes + evidence.after.sources + evidence.after.received.length + evidence.after.files.length, 0);
  assert.equal(evidence.after.leaves, evidence.before.leaves + 1);
  assert.equal(await blocked(actor), false);
  if (mode === 'direct-waiting-request') {
    evidence.oldRequest = await source.evaluate(() => window.fileActivityFixture.heldRequests[0].release());
    assert.equal(evidence.oldRequest, false);
    assert.deepEqual(await read(actor), evidence.after);
  }
  await other.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed' && channels.every(c => c.readyState === 'closed')));
  await exitTransferRoom(other); await exitTransferRoom(actor);
  for (const page of [source, receiver]) await page.waitForFunction(() => window.__activityResources.usedBytes === 0);
  evidence.final = { source: await read(source), receiver: await read(receiver) };
  report.checks.push(mode + '-one-trusted-click-no-confirmation-single-leave-original-disposals-and-fresh-room-isolation');
}
