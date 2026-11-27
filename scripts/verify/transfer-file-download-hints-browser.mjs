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
      const reservation = api.resources.reserve(api.maxBytes - api.resources.usedBytes);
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

export async function verifyFileDownloadHintsBrowser({ base, signed, out }) {
  out = path.join(out, 'file-download-hints');
  await mkdir(out, { recursive: true });
  const pageSource = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = pageSource.match(/<script>([\s\S]*?)<\/script>/)[1]
    + '\nimport { openFileDownload } from "../lib/transfer/file-download"; import { fileResources, FILE_PAGE_PAYLOAD_BYTES_MAX } from "../lib/transfer/file-resources"; window.__hintDownload = { open: openFileDownload, resources: fileResources, maxBytes: FILE_PAGE_PAYLOAD_BYTES_MAX };';
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true });
  const inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    path: file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  const report = { startedAt: new Date().toISOString(), inputs, checks: [], pageErrors: [], screenshots: [],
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
        const incoming = receiver.locator('[data-direction=receive][data-file-phase=offered]');
        await incoming.waitFor();
        const id = await incoming.getAttribute('data-message-id');
        const row = receiver.locator('[data-message-id="' + id + '"]');
        const outgoing = source.locator('[data-direction=send]');
        const clean = async () => {
          for (const page of pages) await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0);
        };
        for (const action of kind === 'budget' ? ['accept-file'] : ['accept-file', 'redownload-file']) {
          await inject(receiver, kind, action);
          if (kind === 'capability' && action === 'redownload-file') {
            // A previously rendered button is rechecked synchronously on click.
            // Missing static capability must not create a new request or sink.
            const before = await receiver.evaluate(() => window.__downloadProbe.frames.length);
            await row.locator('[data-action=redownload-file]').click();
            assert.equal(await row.getAttribute('data-file-phase'), 'delivered');
            assert.equal(await row.locator('[data-file-hint]').textContent(), hint);
            assert.equal(await receiver.evaluate(() => window.__downloadProbe.frames.length), before);
            await receiver.evaluate(() => window.__restoreHintFault());
            report.checks.push({ kind, action, blockedBeforeRequest: true, hint });
            continue;
          }
          await row.locator('[data-action=' + action + ']').click();
          if (kind === 'budget') {
            await receiver.waitForFunction(() => window.__hintFault.diagnostics.some(item => item.name === 'FileBudgetError'));
            assert.equal(await row.getAttribute('data-file-phase'), 'offered');
          } else {
            await receiver.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'failed', id);
            await clean();
          }
          const actualHint = await row.locator('[data-file-hint]').textContent();
          const fault = await receiver.evaluate(() => window.__hintFault);
          const remoteHint = await outgoing.locator('[data-file-hint]').textContent();
          const evidence = { kind, action, stage, name, actualHint, remoteHint, fault };
          report.checks.push(evidence);
          assert.ok(actualHint.startsWith(hint), JSON.stringify(evidence));
          assert.ok(fault.calls > 0);
          assert.ok(fault.diagnostics.some(item => item.stage === stage && item.name === name), JSON.stringify(evidence));
          for (const item of fault.diagnostics) assert.deepEqual(Object.keys(item).sort(), ['name', 'stage']);
          assert.doesNotMatch(JSON.stringify(fault.diagnostics), /private-file-sentinel|private-diagnostic-sentinel|cause|message/);
          assert.doesNotMatch(remoteHint, /本机下载|存储配额|磁盘|写入失败|校验失败|交付未完成/);
          if (kind === 'slot') assert.doesNotMatch(actualHint, /可用空间|磁盘|存储配额/);
          if (kind === 'stream-refused' && action === 'accept-file') {
            for (const theme of ['dark', 'light']) for (const width of [320, 1280]) {
              await receiver.setViewportSize({ width, height: 900 });
              await receiver.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
              await row.scrollIntoViewIfNeeded();
              const file = `download-hint-${theme}-${width}.png`;
              await receiver.screenshot({ path: path.join(out, file) });
              const bounds = await receiver.evaluate(() => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth }));
              assert.ok(bounds.scroll <= bounds.viewport, JSON.stringify(bounds));
              report.screenshots.push({ file, theme, width, bounds });
            }
          }
          await receiver.evaluate(() => window.__restoreHintFault());
          const retry = row.locator(kind === 'budget' ? '[data-action=accept-file]' : '[data-action=retry-file]');
          await retry.waitFor();
          const downloadPromise = receiver.waitForEvent('download');
          await retry.click();
          const download = await downloadPromise;
          assert.equal(await download.failure(), null);
          const target = await readFile(await download.path());
          assert.equal(target.length, bytes.length);
          assert.equal(createHash('sha256').update(target).digest('hex'), sha256);
          await receiver.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'delivered', id);
          await clean();
          assert.doesNotMatch(await row.locator('[data-file-hint]').textContent(), /失败|超时|不支持|任务已满|容量暂时占用/);
          evidence.recovered = { sizeBytes: target.length, sha256, restored: await receiver.evaluate(() => window.__hintFault.restored) };
          console.log('PASS download-hint-' + kind + '-' + action);
        }
        for (const page of pages) await exitTransferRoom(page);
      } finally {
        for (const context of contexts) await context.close();
      }
    }
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
    return report;
  } catch (error) {
    report.failure = { name: error.name, message: error.message };
    throw error;
  } finally {
    await browser.close();
    report.cleanup = { browserConnected: browser.isConnected() };
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
