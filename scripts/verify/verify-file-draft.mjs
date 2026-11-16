import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, resolve, relative, join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const output = resolve(`output/s048-file-draft/run-${process.pid}`);
const dist = resolve('dist');
const draftPath = resolve('src/lib/transfer/file-draft.ts');
const report = { method: 'real Chrome, production draft/controller; isolated chat and synthetic clipboard/drop; no RTC or saving',
  observation: 'controller draft import wrapped only to inspect the real draft; no draft operation replaced; room-session is explicitly stubbed solely for joined/failure callbacks; retained test references are not GC evidence',
  checks: [], failures: [], pageErrors: [], resources: {} };
const bundle = await build({ stdin: { contents: `export { mountTransferPage } from './src/lib/transfer/transfer-controller.ts';
export { createFileDraft } from './src/lib/transfer/file-draft.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'browser', plugins: [{ name: 'observe-draft-ownership', setup(builder) {
    builder.onResolve({ filter: /^\.\/file-draft$/ }, (args) => args.importer.endsWith('/transfer-controller.ts')
      ? { path: 'observed-draft', namespace: 'observation' } : undefined);
    builder.onResolve({ filter: /^\.\/room-session$/ }, (args) => args.importer.endsWith('/transfer-controller.ts')
      ? { path: 'room-failure', namespace: 'room-fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'room-fixture' }, () => ({ contents:
      `export function readResumableRoomCode() { return null; } export function createRoomSession(callbacks) { window.__roomCallbacks = callbacks;
       return { dispose() {}, sendSignal() { return false; }, rename() { return Promise.resolve('unavailable'); } }; }`, loader: 'js' }));
    builder.onLoad({ filter: /.*/, namespace: 'observation' }, () => ({ contents:
      `import { createFileDraft as create } from ${JSON.stringify(draftPath)};
       export function createFileDraft() { const draft = create(); window.__drafts.push(draft); return draft; }`,
      resolveDir: process.cwd(), loader: 'js' }));
  } }] });
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };
let browser;
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/draft-fixture.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(bundle.outputFiles[0].text); return; }
    const file = resolve(dist, '.' + (pathname.endsWith('/') ? pathname + 'index.html' : pathname));
    if (relative(dist, file).startsWith('..')) throw new Error();
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' }); res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
async function check(stage, run) {
  try { await run(); report.checks.push(stage); console.log('PASS ' + stage); }
  catch (error) { report.failures.push({ stage, name: error.name, message: error.message, stack: error.stack }); console.log('FAIL ' + stage + ' ' + error.name); }
}
try {
  await mkdir(output, { recursive: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  report.resources.port = server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript(() => {
    window.__drafts = []; window.__forbidden = [];
    const forbid = (name) => () => { window.__forbidden.push(name); throw new DOMException('Forbidden in draft test', 'NotSupportedError'); };
    for (const name of ['arrayBuffer', 'text', 'stream', 'slice']) File.prototype[name] = forbid('File.' + name);
    for (const name of ['readAsArrayBuffer', 'readAsText', 'readAsDataURL', 'readAsBinaryString']) FileReader.prototype[name] = forbid('FileReader.' + name);
    window.showSaveFilePicker = forbid('showSaveFilePicker');
    if (window.FileSystemFileHandle) FileSystemFileHandle.prototype.createWritable = forbid('createWritable');
    if (navigator.storage) navigator.storage.getDirectory = forbid('getDirectory');
    URL.createObjectURL = forbid('createObjectURL');
    Storage.prototype.setItem = forbid('Storage.setItem');
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push({ name: error.name }));
  await page.goto(`http://127.0.0.1:${report.resources.port}/transfer/`);
  await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.controllerReady === 'true');
  await page.evaluate(async () => {
    document.dispatchEvent(new Event('astro:before-swap'));
    window.api = await import('/draft-fixture.js');
    window.root = document.querySelector('#transfer-app');
    window.reset = () => {
      window.cleanup?.();
      window.cleanup = api.mountTransferPage(root, { screen: 'chat', roomCode: '000001', selfId: 'self',
        connection: 'joined', members: [{ id: 'self', name: 'A', connection: 'joined' }], messages: [] });
      window.draft = window.__drafts.at(-1);
    };
    window.select = (files, kind = 'change') => {
      const data = new DataTransfer();
      files.forEach((file) => data.items.add(file));
      if (kind === 'change') {
        const input = root.querySelector('[data-file-input="file"]'); input.files = data.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (kind === 'paste') root.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
      else {
        root.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: data }));
        root.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
      }
    };
  });
  await check('model-preserves-exact-file-and-independent-source-identities', async () => {
    assert.equal(await page.evaluate(() => {
      const draft = api.createFileDraft();
      const a = new File([], 'same.bin'); const b = new File([new Uint8Array(3)], 'same.bin');
      draft.add([a, b, a]);
      const sources = draft.entries();
      return draft.size === 3 && sources[0].file === a && sources[1].file === b && sources[2].file === a
        && new Set(sources.map(({ sourceId }) => sourceId)).size === 3
        && sources.every(({ sourceId }) => /^[0-9a-f-]{36}$/.test(sourceId));
    }), true);
  });
  await check('model-removes-only-source-id-and-clear-releases-owned-entries', async () => {
    assert.equal(await page.evaluate(() => {
      const draft = api.createFileDraft(), file = new File([], 'same.bin');
      draft.add([file, file]); const [a, b] = draft.entries();
      draft.remove(a.sourceId); draft.remove(a.sourceId); draft.remove('unknown');
      if (draft.size !== 1 || draft.entries()[0].sourceId !== b.sourceId || draft.entries()[0].file !== file) return false;
      draft.clear(); draft.clear();
      return draft.size === 0 && draft.entries().length === 0;
    }), true);
  });
  await check('zero-and-large-metadata-retained-without-reading-or-size-cap', async () => {
    assert.equal(await page.evaluate(() => {
      const draft = api.createFileDraft(), zero = new File([], 'zero.bin'), large = new File([], 'large.bin');
      Object.defineProperty(large, 'size', { value: 20 * 1024 ** 3 + 1 }); // Metadata getter fixture, not a real 20GB source.
      draft.add([zero, large]);
      return draft.entries()[0].file === zero && draft.entries()[0].file.size === 0
        && draft.entries()[1].file === large && draft.entries()[1].file.size > 20 * 1024 ** 3;
    }), true);
  });
  await check('input-selection-keeps-original-file-and-resets-input-for-reselection', async () => {
    assert.equal(await page.evaluate(() => {
      reset(); const file = new File([new Uint8Array(4)], 'same.bin');
      select([file]); select([file]);
      const entries = draft.entries(), input = root.querySelector('[data-file-input="file"]');
      return entries.length === 2 && entries.every((source) => source.file === file)
        && entries[0].sourceId !== entries[1].sourceId && input.value === '' && input.files.length === 0;
    }), true);
    assert.equal(await page.locator('[data-pending-files] li').count(), 2);
  });
  await check('playwright-file-input-keeps-file-after-reset', async () => {
    await page.evaluate(() => reset());
    await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'fixture.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2, 3]) });
    assert.equal(await page.evaluate(() => draft.size === 1 && draft.entries()[0].file instanceof File
      && draft.entries()[0].file.size === 3 && root.querySelector('[data-file-input="file"]').files.length === 0), true);
  });
  await check('synthetic-paste-drop-share-sources-and-remove-by-stable-id', async () => {
    assert.equal(await page.evaluate(() => {
      reset(); const a = new File([], 'same.bin'), b = new File([new Uint8Array(2)], 'same.bin');
      select([a], 'paste'); select([b], 'drop');
      const [first, second] = draft.entries();
      const buttons = root.querySelectorAll('[data-remove-file]');
      if (buttons[0].dataset.removeFile !== first.sourceId || buttons[1].dataset.removeFile !== second.sourceId) return false;
      buttons[0].click();
      const remaining = root.querySelector('[data-remove-file]');
      if (draft.entries()[0].file !== b || remaining.dataset.removeFile !== second.sourceId) return false;
      remaining.click();
      return draft.size === 0 && !root.querySelector('[data-pending-files] li') && !root.querySelector('[data-drop-overlay]')
        && root.querySelector('[data-action="send"]')?.disabled === true;
    }), true);
  });
  await check('no-ready-file-recipient-preserves-original-source-and-unsent-text', async () => {
    const sourceId = await page.evaluate(() => {
      reset(); window.original = new File([], 'same.bin'); select([original]);
      return draft.entries()[0].sourceId;
    });
    assert.match(sourceId, /^[0-9a-f-]{36}$/);
    for (const text of ['', 'fixture']) {
      await page.locator('textarea').fill(text);
      await page.locator('[data-action="send"]').click();
      const fileNotice = page.locator('[data-notice-source="file-submit"]');
      assert.equal(await fileNotice.textContent(), '正在确认文件传输能力，请稍后重试');
      assert.equal(await fileNotice.getAttribute('role'), 'status');
      const textNotice = page.locator('[data-notice-source="text-submit"]');
      if (text) assert.equal(await textNotice.textContent(), '暂时无法发送，请稍后重试');
      else assert.equal(await textNotice.count(), 0);
      assert.equal(await page.locator('textarea').inputValue(), text);
      assert.deepEqual(await page.evaluate(() => ({
        size: draft.size,
        sources: draft.entries().map((source) => ({ sourceId: source.sourceId, originalFile: source.file === original })),
        pendingSourceIds: Array.from(root.querySelectorAll('[data-remove-file]'), (button) => button.dataset.removeFile),
        messageCount: root.querySelectorAll('[data-message-stream] [data-message-id]').length,
        forbidden: window.__forbidden,
      })), { size: 1, sources: [{ sourceId, originalFile: true }], pendingSourceIds: [sourceId], messageCount: 0, forbidden: [] });
    }
  });
  await check('exit-clears-real-draft-and-reentry-starts-empty', async () => {
    assert.equal(await page.locator('.transfer-chat-bar [data-action="exit"]').count(), 0);
    await page.locator('[data-action="more"]').click();
    await page.getByRole('dialog', { name: '更多操作' }).locator('[data-action="exit"]').click();
    assert.equal(await page.evaluate(() => draft.size === 0 && draft.entries().length === 0 && root.dataset.screen === 'lobby'), true);
    await page.evaluate(() => reset());
    assert.equal(await page.locator('[data-pending-files] li').count(), 0);
  });
  await check('cleanup-releases-model-even-when-test-retains-old-owner', async () => {
    assert.equal(await page.evaluate(() => {
      reset(); select([new File([], 'same.bin')]);
      const old = draft, input = root.querySelector('[data-file-input="file"]');
      cleanup();
      const data = new DataTransfer(); data.items.add(new File([], 'late.bin')); input.files = data.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      reset();
      return old.size === 0 && old.entries().length === 0 && draft.size === 0 && !root.querySelector('[data-pending-files] li');
    }), true);
  });
  await check('injected-room-failure-clears-real-draft-and-lobby-rejects-selection', async () => {
    assert.equal(await page.evaluate(() => {
      cleanup(); window.cleanup = api.mountTransferPage(root); window.draft = window.__drafts.at(-1);
      root.querySelector('[data-action="create"]').click();
      window.__roomCallbacks.joined({ roomCode: '000001', memberId: 'self',
        members: [{ memberId: 'self', displayName: 'A' }] });
      select([new File([], 'same.bin')]);
      if (draft.size !== 1) return false;
      window.__roomCallbacks.failed('unavailable');
      if (draft.size !== 0 || draft.entries().length !== 0 || root.dataset.screen !== 'error') return false;
      root.querySelector('[data-action="back"]').click();
      const input = document.createElement('input'); input.type = 'file'; root.append(input);
      const data = new DataTransfer(); data.items.add(new File([], 'late.bin')); input.files = data.files;
      input.dispatchEvent(new Event('change', { bubbles: true })); input.remove();
      return draft.size === 0 && root.dataset.screen === 'lobby';
    }), true);
  });
  await check('guarded-reads-saving-urls-storage-and-page-errors-remain-zero', async () => {
    assert.deepEqual(await page.evaluate(() => window.__forbidden), []);
    assert.deepEqual(report.pageErrors, []);
  });
} catch (error) { report.failures.push({ stage: 'setup-or-cleanup', name: error.name, message: error.message, stack: error.stack }); }
finally {
  await browser?.close(); report.resources.browserConnected = browser?.isConnected() ?? false;
  await new Promise((done) => server.close(done)); report.resources.serverListening = server.listening;
  await mkdir(output, { recursive: true }); await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ checks: report.checks.length, failures: report.failures, output }));
if (report.failures.length) process.exitCode = 1;
