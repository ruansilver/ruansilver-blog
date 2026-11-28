import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

const cases = [
  ['budget', 'receive-accept', 'FileBudgetError', '文件处理容量暂时占用，请等待当前文件清理完成后重试'],
  ['register-reject', 'download-worker-register', 'SecurityError', '本机下载服务注册失败，请检查浏览器权限后重试'],
  ['register-timeout', 'download-worker-register', 'TimeoutError', '本机下载服务注册超时，请重试下载'],
  ['activate-timeout', 'download-worker-activate', 'TimeoutError', '本机下载服务启动超时，请重试下载'],
  ['stream-send', 'download-stream-register', 'DataCloneError', '本机下载流准备失败，请重试下载'],
  ['stream-refused', 'download-stream-register', 'OperationError', '本机下载流准备失败，请重试下载'],
  ['stream-timeout', 'download-stream-register', 'TimeoutError', '本机下载流准备超时，请重试下载'],
  ['consume-timeout', 'download-consume', 'TimeoutError', '浏览器未及时开始接收下载，请检查下载设置和下载记录后重试'],
  ['slot', 'download-slot', 'QuotaExceededError', '本页下载任务已满，请等待当前下载或清理完成后重试'],
  ['capability', 'download-capability', 'NotSupportedError', '当前浏览器不支持流式下载文件'],
];

// No fake sink or synthetic controller events: only the browser boundary fails.
// The bridge gives the slot case six real opens in the controller's own module.
async function inject(page, kind, action) {
  await page.evaluate(async ({ kind, action }) => {
    const restorers = [];
    const fault = window.__hintFault = { calls: 0, diagnostics: [], startedAtMs: Date.now() };
    const error = console.error;
    console.error = function(...args) {
      if (args[0] === 'Transfer file operation failed') fault.diagnostics.push(args[1]);
      return Reflect.apply(error, this, args);
    };
    restorers.push(() => { console.error = error; });
    const replace = (object, name, value) => {
      const descriptor = Object.getOwnPropertyDescriptor(object, name);
      Object.defineProperty(object, name, { configurable: true, writable: true, value });
      restorers.push(() => descriptor ? Object.defineProperty(object, name, descriptor) : delete object[name]);
    };
    window.__restoreHintFault = async () => {
      for (const restore of restorers.reverse()) await restore();
      fault.restored = true;
    };
    if (kind === 'budget') {
      const api = window.__hintDownload;
      // Leave the real incoming integrity reservation available, then fail
      // its real accept-time resize. Exhausting everything rejects the offer
      // earlier as busy and would no longer test the original acceptance fault.
      const reservation = api.resources.reserve(api.maxBytes - api.resources.usedBytes - api.integrityBytes);
      if (!reservation) throw new Error('Budget reservation failed');
      fault.calls++;
      restorers.push(() => reservation.release());
      return;
    }
    if (kind === 'capability') {
      if (action === 'redownload-file') {
        replace(window, 'TransformStream', undefined);
        fault.calls++;
        return;
      }
      const descriptor = Object.getOwnPropertyDescriptor(window, 'TransformStream');
      Object.defineProperty(window, 'TransformStream', { configurable: true, get() {
        fault.calls++;
        // The current action first checks static capability, then the real
        // download factory checks again. Fail only that factory boundary.
        if (fault.calls === 1) return descriptor.value;
        Object.defineProperty(window, 'TransformStream', descriptor);
        return undefined;
      } });
      restorers.push(() => Object.defineProperty(window, 'TransformStream', descriptor));
      return;
    }
    if (kind.startsWith('register') || kind === 'activate-timeout' || kind === 'slot') {
      // A real worker can become redundant between attempts. Make the cached
      // worker report that state once, so the production module re-registers.
      if (action === 'redownload-file') {
        const descriptor = Object.getOwnPropertyDescriptor(ServiceWorker.prototype, 'state');
        let redundant = true;
        Object.defineProperty(ServiceWorker.prototype, 'state', { ...descriptor, get() {
          if (redundant) { redundant = false; return 'redundant'; }
          return Reflect.apply(descriptor.get, this, []);
        } });
        restorers.push(() => Object.defineProperty(ServiceWorker.prototype, 'state', descriptor));
      }
      const register = ServiceWorkerContainer.prototype.register;
      let release;
      replace(ServiceWorkerContainer.prototype, 'register', function(...args) {
        fault.calls++;
        if (kind === 'register-reject') return Promise.reject(new DOMException('private-diagnostic-sentinel', 'SecurityError'));
        if (kind === 'activate-timeout') return Promise.resolve(Object.assign(new EventTarget(), { active: null, waiting: null, installing: null }));
        if (kind === 'slot') return new Promise(resolve => { release = () => resolve(Reflect.apply(register, this, args)); });
        return new Promise(() => {});
      });
      if (kind === 'slot') {
        const controllers = Array.from({ length: 6 }, () => new AbortController());
        const openings = controllers.map(controller => window.__hintDownload.open('occupied.bin', 1, controller.signal).catch(error => error.name));
        // register begins in a microtask; all six frame slots are already held.
        await Promise.resolve();
        restorers.push(async () => {
          for (const controller of controllers) controller.abort();
          release?.();
          await Promise.all(openings);
        });
      }
      return;
    }
    if (kind === 'consume-timeout') {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', { ...descriptor, set(value) {
        if (String(value).startsWith('/transfer/download/')) { fault.calls++; return; }
        return Reflect.apply(descriptor.set, this, [value]);
      } });
      restorers.push(() => Object.defineProperty(HTMLIFrameElement.prototype, 'src', descriptor));
      return;
    }
    const post = ServiceWorker.prototype.postMessage;
    const ports = [];
    replace(ServiceWorker.prototype, 'postMessage', function(message, transfer) {
      if (message?.type !== 'register') return Reflect.apply(post, this, [message, transfer]);
      fault.calls++;
      if (kind === 'stream-send') throw new DOMException('private-diagnostic-sentinel', 'DataCloneError');
      ports.push(transfer[1]);
      if (kind === 'stream-refused') transfer[1].postMessage({ version: 1, type: 'error', token: message.token });
      // stream-timeout deliberately leaves this one registered reply missing.
    });
    restorers.push(() => ports.forEach(port => port.close()));
  }, { kind, action });
}

function observeHintReads() {
  window.__hintCounters = { reads: 0, opens: 0, changes: [] };
  for (const method of ['slice', 'arrayBuffer']) {
    const original = File.prototype[method];
    File.prototype[method] = function(...args) { window.__hintCounters.reads++; return Reflect.apply(original, this, args); };
  }
}
async function snapshot(page) {
  return page.evaluate(() => {
    const owner = window.__hintOwner();
    return { sources: Array.from(owner.fileSources.keys(), id => owner.fileSender.get(id)),
      received: owner.fileReceiver.records(), rows: owner.view.messages.filter(m => m.file).map(({ id, file }) => ({ id, file })),
      activeCount: owner.fileReceiver.activeCount, fileActivity: owner.fileActivity.size, requestActivity: owner.requestActivity.size,
      reservedBytes: window.__hintDownload.resources.usedBytes, protecting: window.__downloadProbe.beforeUnload.size,
      reads: window.__hintCounters.reads, opens: window.__hintCounters.opens, changes: window.__hintCounters.changes,
      frames: window.__downloadProbe.frames, downloads: window.__downloadProbe.downloads, binaryBytes: window.__downloadProbe.binaryBytes,
      clicks: window.__downloadProbe.clicks, slots: window.__hintSlots(), pickerCalls: window.__downloadProbe.pickerCalls };
  });
}
async function waitPhase(page, id, phase) {
  await page.waitForFunction(({ id, phase }) => Array.from(document.querySelectorAll('[data-message-id]'))
    .some(row => row.dataset.messageId === id && row.dataset.filePhase === phase), { id, phase });
}
const contentFrames = state => state.frames.filter(frame => ['file-source-request', 'file-offer', 'file-accept', 'file-delivered'].includes(frame.type));
const requestIdentity = request => Object.fromEntries(['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType',
  'requestId', 'requestGeneration', 'requestSequence'].map(key => [key, request[key]]));

export async function verifyFileDownloadHintsBrowser({ base, signed, out }) {
  out = path.join(out, 'file-download-hints');
  await mkdir(out, { recursive: true });
  const pageSource = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = pageSource.match(/<script>([\s\S]*?)<\/script>/)[1]
    + '\nimport { openFileDownload } from "../lib/transfer/file-download"; import { fileResources, FILE_PAGE_PAYLOAD_BYTES_MAX } from "../lib/transfer/file-resources"; import { FILE_INTEGRITY_STATE_BYTES } from "../lib/transfer/file-protocol"; window.__hintDownload = { open: openFileDownload, resources: fileResources, maxBytes: FILE_PAGE_PAYLOAD_BYTES_MAX, integrityBytes: FILE_INTEGRITY_STATE_BYTES };';
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true,
    plugins: [{ name: 'observe-download-hints', setup(build) {
      build.onLoad({ filter: /(?:transfer-controller|file-download)\.ts$/ }, async args => {
        let contents = await readFile(args.path, 'utf8');
        const append = (anchor, observation) => {
          assert.equal(contents.split(anchor).length, 2, anchor);
          contents = contents.replace(anchor, anchor + observation);
        };
        if (args.path.endsWith('transfer-controller.ts')) {
          append('const notices = createComposerNotices(root);', '\nwindow.__hintOwner = () => ({ view, fileSender, fileReceiver, fileSources, fileActivity, requestActivity, fileCapabilities });');
          append('function receiveSourceChanged(snapshot: FileReceiverSnapshot): void {', '\nwindow.__hintCounters.changes.push({ ...snapshot, atMs: Date.now() });');
        } else {
          append('const frames: FrameSlot[] = [];', '\nwindow.__hintSlots = () => frames.map(slot => ({ busy: slot.busy, connected: slot.frame.isConnected, src: slot.frame.getAttribute("src") }));');
          append('export async function openFileDownload(suggestedName: string, sizeBytes: number, signal: AbortSignal): Promise<FileDownload> {', '\nwindow.__hintCounters.opens++;');
        }
        return { loader: 'ts', contents };
      });
    } }],
  });
  const inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    path: file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  const report = { startedAt: new Date().toISOString(), inputs, checks: [], initial: [], exits: [], pageErrors: [], screenshots: [],
    scope: 'Actual local Pages/DO, native RTC, production controller and default download module; injected browser APIs and one same-module bridge for six occupied slots. Headless system Chrome downloads are captured by Playwright and hashed; independent external Chrome evidence belongs to the full product/diagnosis suites.' };
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  try {
    const selected = process.env.TRANSFER_HINT_CASES?.split(',');
    if (selected) assert.ok(selected.every(kind => cases.some(item => item[0] === kind)), 'Unknown hint case');
    for (const [kind, stage, name, hint] of cases.filter(item => !selected || selected.includes(item[0]))) {
      const contexts = [], pages = [];
      report.stage = kind;
      console.log('HINT_STAGE ' + kind);
      try {
        for (const role of ['source', 'receiver']) {
          const context = await browser.newContext({ acceptDownloads: true, extraHTTPHeaders: {
            'Cf-Access-Jwt-Assertion': await signed({ sub: 'download-hints-' + kind + '-' + role }),
          } });
          contexts.push(context);
          await context.addInitScript(observeProduct);
          await context.addInitScript(observeHintReads);
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
            route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
          const page = await context.newPage(); pages.push(page);
          page.on('pageerror', error => report.pageErrors.push({ kind, role, name: error.name, message: error.message }));
          page.setDefaultTimeout(25000);
          await page.goto(base + '/transfer/');
          await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
        const [source, receiver] = pages;
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        await receiver.getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(source));
        for (const page of pages) await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected'
          && window.__downloadProbe.frames.some(frame => frame.type === 'file-hello' && frame.direction === 'received'));
        const bytes = Buffer.from('production download hints ' + kind);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'private-file-sentinel.bin', mimeType: 'application/octet-stream', buffer: bytes });
        await source.getByRole('button', { name: '发送', exact: true }).click();
        const incoming = receiver.locator('[data-direction=receive][data-file-phase=available]');
        await incoming.waitFor();
        const id = await incoming.getAttribute('data-message-id');
        const row = receiver.locator('[data-message-id="' + await receiver.evaluate(id => CSS.escape(id), id) + '"]');
        const outgoing = source.locator('[data-direction=send]');
        await source.waitForFunction(() => Array.from(window.__hintOwner().fileSources.keys())
          .every(id => window.__hintOwner().fileSender.get(id).targets.every(t => t.notification === 'notified')));
        const initial = await Promise.all(pages.map(snapshot)); report.initial.push({ kind, initial });
        const baselineBudgets = initial.map(state => state.reservedBytes);
        for (const state of initial) {
          assert.equal(state.opens, 0); assert.equal(state.reads, 0); assert.equal(state.binaryBytes, 0);
          assert.equal(state.downloads.length, 0); assert.equal(state.slots.length, 0); assert.equal(state.pickerCalls, 0);
          assert.equal(contentFrames(state).length, 0); assert.equal(state.protecting, 0); assert.equal(state.reservedBytes, 32768);
        }
        const originalSource = initial[1].received[0].source;
        assert.equal(initial[1].received[0].state, 'idle');
        assert.equal(initial[1].received[0].intentId, undefined);
        assert.equal(initial[1].received[0].request, undefined);
        assert.equal(initial[1].received[0].transferId, undefined);
        const clean = async (reserved = baselineBudgets) => {
          for (const [index, page] of pages.entries()) await page.waitForFunction(bytes => {
            const owner = window.__hintOwner();
            return window.__downloadProbe.beforeUnload.size === 0 && owner.fileActivity.size === 0 && owner.requestActivity.size === 0
              && owner.fileReceiver.activeCount === 0 && window.__hintDownload.resources.usedBytes === bytes;
          }, reserved[index]);
        };
        const captureHint = async () => {
          for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
            await receiver.setViewportSize({ width, height: 900 });
            await receiver.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
            await row.scrollIntoViewIfNeeded();
            const file = `download-hint-${kind}-${theme}-${width}.png`;
            await receiver.screenshot({ path: path.join(out, file) });
            const bounds = await row.evaluate(row => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth,
              row: row.getBoundingClientRect().toJSON() }));
            assert.ok(bounds.scroll <= bounds.viewport, JSON.stringify(bounds));
            assert.ok(bounds.row.top >= 0 && bounds.row.bottom <= 900, JSON.stringify(bounds));
            report.screenshots.push({ file, theme, width, bounds });
          }
        };
        for (const action of ['accept-file', 'redownload-file']) {
          report.stage = kind + '-' + action;
          const before = await Promise.all(pages.map(snapshot));
          await inject(receiver, kind, action);
          await row.getByRole('button', { name: action === 'accept-file' ? '接收文件' : '再次下载文件', exact: true }).click();
          if (kind === 'capability' && action === 'redownload-file') {
            const after = await Promise.all(pages.map(snapshot));
            const evidence = { kind, action, blockedBeforeRequest: true, before, after,
              actualHint: await row.locator('[data-file-hint]').textContent() };
            report.checks.push(evidence);
            assert.equal(after[1].rows[0].file.phase, 'delivered');
            assert.equal(contentFrames(after[1]).length, contentFrames(before[1]).length);
            assert.equal(after[1].opens, before[1].opens);
            assert.deepEqual(after[1].received, before[1].received);
            assert.equal(evidence.actualHint, hint);
            assert.equal(await row.getByRole('button', { name: '再次下载文件', exact: true }).isDisabled(), true);
            await captureHint();
            await receiver.evaluate(() => window.__restoreHintFault());
            // A real new directory notification refreshes all current actions.
            // No test calls a controller update or creates a synthetic UI event.
            await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'capability-refresh.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('refresh') });
            await source.getByRole('button', { name: '发送', exact: true }).click();
            await receiver.waitForFunction(() => window.__hintOwner().fileReceiver.size === 2);
          } else {
            await waitPhase(receiver, id, 'failed');
            if (kind !== 'budget' && kind !== 'slot') await clean();
            const states = await Promise.all(pages.map(snapshot));
            const fault = await receiver.evaluate(() => window.__hintFault);
            const actualHint = await row.locator('[data-file-hint]').textContent();
            const remoteHint = await outgoing.locator('[data-file-hint]').textContent();
            const evidence = { kind, action, stage, name, actualHint, remoteHint, fault, states };
            report.checks.push(evidence);
            assert.ok(actualHint.startsWith(hint), JSON.stringify(evidence));
            assert.ok(fault.calls > 0);
            assert.ok(fault.diagnostics.some(item => item.stage === stage && item.name === name), JSON.stringify(evidence));
            for (const item of fault.diagnostics) assert.deepEqual(Object.keys(item).sort(), ['name', 'stage']);
            assert.doesNotMatch(JSON.stringify(fault.diagnostics), /private-file-sentinel|private-diagnostic-sentinel|cause|message/);
            assert.doesNotMatch(remoteHint, /本机下载|存储配额|磁盘|写入失败|校验失败|交付未完成/);
            const failed = states[1].received[0];
            assert.deepEqual(failed.source, originalSource); assert.equal(failed.available, true);
            assert.ok(failed.intentId); assert.notEqual(failed.intentId, before[1].received[0].intentId);
            assert.ok(failed.request); assert.notEqual(failed.request.requestId, before[1].received[0].request?.requestId);
            assert.equal(failed.writtenBytes, 0);
            assert.equal(states[1].binaryBytes, before[1].binaryBytes);
            assert.equal(states[0].reads, before[0].reads);
            // A cancelled request may still receive a late native offer. It
            // must be rejected rather than adopted or accepted for payload.
            if (!failed.transferId) assert.equal(states[1].frames.filter(f => f.type === 'file-accept').length,
              before[1].frames.filter(f => f.type === 'file-accept').length);
            if (name === 'TimeoutError') assert.ok(Date.now() - fault.startedAtMs >= 14500, 'Real preparation deadline');
            if (kind === 'slot') assert.doesNotMatch(actualHint, /可用空间|磁盘|存储配额/);
            if (['stream-refused', 'budget'].includes(kind) && action === 'accept-file') await captureHint();
            await receiver.evaluate(() => window.__restoreHintFault());
          }
          await clean();
          const settled = await Promise.all(pages.map(snapshot));
          for (const state of settled) assert.ok(state.slots.every(slot => !slot.busy));
          const evidence = report.checks.at(-1); evidence.settled = settled;
          const retry = row.getByRole('button', { name: kind === 'capability' && action === 'redownload-file' ? '再次下载文件' : '重试接收文件', exact: true });
          await retry.waitFor();
          const downloadPromise = receiver.waitForEvent('download');
          await retry.click();
          const download = await downloadPromise;
          assert.equal(await download.failure(), null);
          const target = await readFile(await download.path());
          assert.equal(target.length, bytes.length);
          assert.equal(createHash('sha256').update(target).digest('hex'), sha256);
          await waitPhase(receiver, id, 'delivered');
          await source.waitForFunction(sourceId => window.__hintOwner().fileSender.get(sourceId).targets.every(t => t.content === 'delivered'), originalSource.sourceId);
          await clean();
          assert.doesNotMatch(await row.locator('[data-file-hint]').textContent(), /失败|超时|不支持|任务已满|容量暂时占用/);
          const recovered = await Promise.all(pages.map(snapshot)), received = recovered[1].received[0];
          assert.deepEqual(received.source, originalSource);
          assert.notEqual(received.intentId, settled[1].received[0].intentId);
          assert.notEqual(received.request.requestId, settled[1].received[0].request?.requestId);
          assert.ok(received.transferId); assert.notEqual(received.transferId, settled[1].received[0].transferId);
          const offer = recovered[1].frames.find(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === received.transferId);
          assert.deepEqual(requestIdentity(offer), requestIdentity(received.request));
          assert.equal(received.cleanup, 'complete');
          assert.ok(recovered[1].clicks.at(-1).trusted); assert.ok(recovered[1].clicks.at(-1).active);
          evidence.recovered = { sizeBytes: target.length, sha256, restored: await receiver.evaluate(() => window.__hintFault.restored), states: recovered };
          console.log('PASS download-hint-' + kind + '-' + action);
        }
        for (const page of pages) await exitTransferRoom(page);
        for (const page of pages) await page.waitForFunction(() => window.__hintDownload.resources.usedBytes === 0
          && window.__downloadProbe.beforeUnload.size === 0 && window.__hintSlots().every(slot => !slot.busy));
        report.exits.push({ kind, resourcesReleased: true });
      } catch (error) {
        report.failureStates = await Promise.all(pages.map(page => snapshot(page).catch(e => ({ error: e.message }))));
        throw error;
      } finally {
        for (const context of contexts) await context.close();
      }
    }
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
    return report;
  } catch (error) {
    report.failure = { name: error.name, message: error.message, stack: error.stack };
    throw error;
  } finally {
    await browser.close();
    report.cleanup = { browserConnected: browser.isConnected() };
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
