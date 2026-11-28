import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { observeProduct, launchProductDownloadChrome, bounded, hashFile } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { verifyFileCatalogProductActions } from './transfer-file-catalog-product-actions.mjs';

function observeReads() {
  const counters = window.__catalogCounters = { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 };
  for (const [method, counter] of [['slice', 'slices'], ['arrayBuffer', 'wholeReads']]) {
    const original = File.prototype[method];
    File.prototype[method] = function(...args) { counters[counter]++; return Reflect.apply(original, this, args); };
  }
}
async function observedController(report, before) {
  const page = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = page.match(/<script>([\s\S]*?)<\/script>/)[1]
    + '\nimport { fileResources } from "../lib/transfer/file-resources"; window.__catalogResources = fileResources;';
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true,
    plugins: [{ name: 'observe-catalog-product', setup(build) {
      build.onLoad({ filter: /(?:transfer-controller|file-protocol|file-download)\.ts$/ }, async args => {
        let contents = await readFile(args.path, 'utf8');
        const anchor = args.path.endsWith('transfer-controller.ts') ? 'const notices = createComposerNotices(root);'
          : args.path.endsWith('file-protocol.ts') ? 'export function createFileIntegrity(sizeBytes: number) {'
            : 'export async function openFileDownload(';
        if (args.path.endsWith('transfer-controller.ts')) {
          assert.equal(contents.split(anchor).length, 2);
          contents = contents.replace(anchor, anchor + '\nwindow.__catalogOwner = () => ({ view, rtc: rtcSession, fileDraft, fileSources, fileCapabilities, fileActivity, requestActivity, '
            + (before ? 'fileDispatch, fileRequests' : 'fileSender, fileReceiver') + ' });');
        } else if (args.path.endsWith('file-protocol.ts')) {
          assert.equal(contents.split(anchor).length, 2);
          contents = contents.replace(anchor, anchor + '\nwindow.__catalogCounters.integrity++;');
        } else {
          const pattern = /(export async function openFileDownload\([^]*?\)\s*:\s*Promise<FileDownload>\s*\{)/;
          assert.ok(pattern.test(contents), 'Exact download factory observation anchor');
          contents = contents.replace(pattern, '$1\nwindow.__catalogCounters.sinks++;');
        }
        return { loader: 'ts', contents };
      });
    } }],
  });
  report.inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  return bundle.outputFiles[0].text;
}
async function snapshot(page) {
  return page.evaluate(() => {
    const owner = window.__catalogOwner();
    return { draft: owner.fileDraft.entries().map(({ sourceId }) => sourceId),
      sources: Array.from(owner.fileSources.keys(), id => (owner.fileSender ?? owner.fileDispatch)?.get(id)),
      received: (owner.fileReceiver ?? owner.fileRequests)?.records(),
      rows: owner.view.messages.filter(message => message.file).map(({ id, file }) => ({ id, file })),
      counters: { ...window.__catalogCounters }, frames: window.__downloadProbe.frames,
      binaryBytes: window.__downloadProbe.binaryBytes, downloads: window.__downloadProbe.downloads,
      pickerCalls: window.__downloadProbe.pickerCalls, iframes: document.querySelectorAll('iframe').length,
      protecting: window.__downloadProbe.beforeUnload.size, fileActivity: owner.fileActivity.size,
      requestActivity: owner.requestActivity.size, reservedBytes: window.__catalogResources.usedBytes };
  });
}
export async function verifyFileCatalogProductBrowser({ base, signed, out, before = false, actions = false }) {
  out = path.join(out, actions ? 'file-catalog-product-actions' : before ? 'file-catalog-product-before' : 'file-catalog-product');
  await mkdir(out, { recursive: true });
  const report = { startedAt: new Date().toISOString(), before, checks: [], cases: [], errors: [], downloads: [], cleanup: [],
    scope: 'Current complete production controller with read-only observer/counters; actual Pages/DO, native RTC, two independent system Chrome profiles, default SW downloads without download interception. No fake sink or owner calls.' };
  if (actions) report.scope = 'Complete production controller, actual Pages/DO, four independent system Chrome profiles, native RTC and default SW downloads with independent Node SHA. All product actions use trusted UI clicks. Explicit one-ACK and actual-writer API gates/faults exercise races; no fake owner or sink.';
  const script = await observedController(report, before);
  const display = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const displayExit = once(display, 'close');
  const lines = createInterface({ input: display.stdout }), owned = [], downloadPages = [];
  const check = (name, detail = {}) => { report.checks.push({ name, passed: true, ...detail }); console.log('PASS ' + name); };
  const items = index => downloadPages[index].evaluate(() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath, receivedBytes: item.receivedBytes })));
  try {
    const [line] = await bounded(once(lines, 'line'), 30000); report.isolation = JSON.parse(line);
    for (let index = 0; index < (actions ? 4 : 2); index++) {
      const chrome = await launchProductDownloadChrome({ profile: `/tmp/ruansilver-catalog-product-${process.pid}-${index}`,
        downloads: path.join(out, `downloads-${index}`), display: report.isolation.display });
      owned.push(chrome); report.browser = chrome.browser.version();
      const cdp = await chrome.browser.newBrowserCDPSession();
      cdp.on('Browser.downloadWillBegin', event => (report.downloadEvents ??= []).push({ index, ...event }));
      cdp.on('Browser.downloadProgress', event => {
        if (event.state !== 'inProgress') (report.downloadCompletions ??= []).push({ index, ...event });
      });
      // Retain the profile's default policy; only enable observation events.
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });
      await chrome.context.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: `catalog-product-${process.pid}-${index}` }) });
      await chrome.context.addInitScript(observeProduct); await chrome.context.addInitScript(observeReads);
      await chrome.context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: script }));
      const page = await chrome.context.newPage(); await page.goto('chrome://downloads/'); downloadPages.push(page);
    }
    if (actions) await verifyFileCatalogProductActions({ base, owned, downloadPages, items, report, check, out, snapshot });
    else for (const count of [2, 33, 40]) {
      report.stage = `batch-${count}`;
      const pages = [];
      try {
        for (const [index, chrome] of owned.entries()) {
          const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
          page.on('pageerror', error => report.errors.push({ count, index, message: error.message }));
          await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
        const [sender, receiver] = pages;
        await sender.bringToFront(); await sender.getByRole('button', { name: '创建房间', exact: true }).click();
        await sender.waitForSelector('#transfer-app[data-screen=chat]');
        await receiver.bringToFront(); await receiver.getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(sender));
        for (const page of pages) await page.waitForFunction(() => Array.from(window.__catalogOwner().fileCapabilities.values()).some(value => value.ready));
        const readyBudgets = await Promise.all(pages.map(page => page.evaluate(() => window.__catalogResources.usedBytes)));
        const files = Array.from({ length: count }, (_, index) => ({ name: 'same-name.bin', mimeType: 'application/octet-stream',
          buffer: index === 0 ? Buffer.alloc(0) : Buffer.alloc(262147 + index, 31 + index) }));
        await sender.bringToFront(); await sender.getByLabel('选择文件', { exact: true }).setInputFiles(files);
        await sender.getByRole('button', { name: '发送', exact: true }).click();
        await receiver.waitForFunction(expected => window.__catalogOwner().view.messages.filter(m => m.file?.direction === 'receive').length === expected, before ? 1 : count);
        if (!before) await sender.waitForFunction(expected => Array.from(window.__catalogOwner().fileSources.keys()).every(id =>
          window.__catalogOwner().fileSender.get(id).targets.every(t => t.notification === 'notified'))
          && window.__catalogOwner().fileSources.size === expected, count);
        const initial = await Promise.all(pages.map(snapshot));
        report.cases.push({ count, readyBudgets, initial });
        for (const state of initial) {
          assert.equal(state.counters.slices, 0); assert.equal(state.counters.wholeReads, 0); assert.equal(state.counters.sinks, 0);
          if (!before) assert.equal(state.counters.integrity, 0);
          assert.equal(state.binaryBytes, 0); assert.equal(state.downloads.length, 0); assert.equal(state.iframes, 0); assert.equal(state.pickerCalls, 0);
        }
        if (before) {
          assert.equal(initial[0].draft.length, count - 1); assert.equal(initial[0].sources.length, Math.min(count, 32));
          assert.equal(initial[1].received.length, 1);
          check(`current-v4-${count}-only-first-visible`, { remainingDraft: initial[0].draft.length });
        } else {
          for (const [index, state] of initial.entries()) { assert.equal(state.rows.length, count); assert.equal(state.protecting, 0);
            assert.equal(state.reservedBytes, readyBudgets[index]); assert.equal(state.reservedBytes, 32 * 1024); }
          assert.equal(initial[0].draft.length, 0); assert.equal(new Set(initial[1].rows.map(row => row.id)).size, count);
          assert.equal(initial[1].frames.filter(f => f.type === 'file-offer').length, 0);
          check(`v5-${count}-all-catalogs-visible-with-zero-content-resources`);
        }
        await sender.screenshot({ path: path.join(out, `batch-${count}-sender.png`), fullPage: true });
        await receiver.screenshot({ path: path.join(out, `batch-${count}-receiver.png`), fullPage: true });
        if (before) continue;
        async function textBothDirections(label) {
          for (let index = 0; index < 2; index++) {
            const from = pages[index], to = pages[1 - index], text = `catalog-${count}-${label}-${index}`;
            await from.bringToFront(); await from.getByLabel('输入消息').fill(text); await from.getByLabel('输入消息').press('Enter');
            await from.waitForFunction(text => window.__catalogOwner().view.messages.some(m => m.text === text
              && m.textReceipt?.recipients.length && m.textReceipt.recipients.every(t => t.status === 'confirmed')), text);
            await to.waitForFunction(text => window.__catalogOwner().view.messages.some(m => m.text === text), text);
            await to.bringToFront(); await to.mouse.move(80, 120); await to.mouse.move(160, 180);
            await from.waitForFunction(text => window.__catalogOwner().view.messages.some(m => m.text === text
              && m.textReceipt?.recipients.every(t => t.readStatus === 'read')), text);
          }
          check(`batch-${count}-${label}-exact-text-ACK-and-read-both-directions`);
        }
        async function receive(index, row, bytes, action = '接收文件') {
          const previous = new Set((await items(index)).map(item => item.id));
          await pages[index].bringToFront(); await row.getByRole('button', { name: action, exact: true }).click();
          const id = await row.getAttribute('data-message-id');
          await pages[index].waitForFunction(id => document.querySelector(`[data-message-id='${id}']`)?.dataset.filePhase === 'delivered', id);
          await downloadPages[index].waitForFunction(ids => Array.from(document.querySelector('downloads-manager')?.items_ ?? []).some(item =>
            item.state === 2 && !ids.includes(item.id)), [...previous], { polling: 100 });
          const item = (await items(index)).find(item => item.state === 2 && !previous.has(item.id));
          const actual = await hashFile(item.filePath), expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
          assert.deepEqual(actual, expected);
          const event = report.downloadEvents.find(event => event.index === index && event.url === item.url);
          assert.ok(event, 'Actual browser download event matches this SW URL');
          assert.ok(report.downloadCompletions.some(completion => completion.index === index && completion.guid === event.guid && completion.state === 'completed'));
          const received = await pages[index].evaluate(id => window.__catalogOwner().view.messages.find(m => m.id === id).file, id);
          await pages[1 - index].waitForFunction(({ sourceId, transferId }) => window.__catalogOwner().fileSender.get(sourceId)?.targets.some(target =>
            target.transferId === transferId && target.content === 'delivered' && target.cleanup === 'complete'), received);
          const offer = await pages[index].evaluate(id => window.__downloadProbe.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === id), received.transferId);
          assert.equal(offer.version, 5); assert.ok(offer.requestId);
          for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence']) assert.equal(offer[key], received[key]);
          await pages[index].waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0 && window.__catalogResources.usedBytes === 32 * 1024, null, { polling: 100 });
          assert.ok(await pages[index].locator('iframe').count() <= 1, 'The download module reuses one released frame slot');
          const gesture = await pages[index].evaluate(() => window.__downloadProbe.clicks.at(-1));
          assert.equal(gesture.trusted, true); assert.equal(gesture.active, true);
          report.downloads.push({ count, index, action, item, event, offer, actual, expected, gesture });
          check(`batch-${count}-peer-${index}-${action}-${bytes.length}-default-SW-system-SHA`);
        }
        const rows = receiver.locator('[data-direction=receive]'), later = rows.nth(count - 1);
        await receiver.bringToFront(); await later.getByRole('button', { name: '暂不接收文件', exact: true }).click();
        assert.equal(await later.getAttribute('data-file-phase'), 'declined');
        assert.equal((await snapshot(receiver)).counters.sinks, 0);
        await receive(1, later, files[count - 1].buffer);
        assert.equal(await rows.first().getAttribute('data-file-phase'), 'available');
        await receive(1, later, files[count - 1].buffer, '再次下载文件');
        await receive(1, rows.first(), files[0].buffer);
        // Reverse direction uses the same complete product and normal SW factory.
        await receiver.bringToFront(); await receiver.getByLabel('选择文件', { exact: true }).setInputFiles([
          { name: 'reverse-empty.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) },
          { name: 'reverse-multi.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(524291, 79) },
        ]);
        await receiver.getByRole('button', { name: '发送', exact: true }).click();
        await sender.waitForFunction(() => window.__catalogOwner().view.messages.filter(m => m.file?.direction === 'receive').length === 2);
        await receive(0, sender.locator('[data-direction=receive]').nth(1), Buffer.alloc(524291, 79));
        await receive(0, sender.locator('[data-direction=receive]').first(), Buffer.alloc(0));
        await textBothDirections('after-downloads');
        if (count === 2) {
          // A real SW writer forwards its first write, then holds completion at
          // the API boundary. Closing the row must retain the actual barrier.
          await receiver.evaluate(() => {
            const original = WritableStreamDefaultWriter.prototype.write;
            window.__writeGate = { held: false };
            WritableStreamDefaultWriter.prototype.write = function(chunk) {
              const writing = Reflect.apply(original, this, [chunk]);
              if (!window.__writeGate.held && chunk instanceof Uint8Array && chunk.length) {
                window.__writeGate.held = true;
                WritableStreamDefaultWriter.prototype.write = original;
                const gate = new Promise(resolve => { window.__releaseWrite = resolve; });
                return writing.then(() => gate);
              }
              return writing;
            };
          });
          await sender.bringToFront();
          await sender.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'close-writing.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1024 * 1024, 27) });
          await sender.getByRole('button', { name: '发送', exact: true }).click();
          const closing = receiver.locator('[data-direction=receive]').filter({ hasText: 'close-writing.bin' });
          await receiver.bringToFront(); await closing.getByRole('button', { name: '接收文件', exact: true }).click();
          await receiver.waitForFunction(() => window.__writeGate.held);
          const closingId = await closing.getAttribute('data-message-id');
          await closing.getByRole('button', { name: '关闭文件', exact: true }).click();
          assert.equal(await closing.count(), 0);
          const pending = await snapshot(receiver);
          assert.equal(pending.protecting, 1); assert.equal(pending.requestActivity, 1); assert.ok(pending.reservedBytes > 32 * 1024);
          await receiver.evaluate(() => window.__releaseWrite());
          await receiver.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0 && window.__catalogResources.usedBytes === 32 * 1024);
          assert.equal(await receiver.locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(row => row.dataset.messageId === id).length, closingId), 0);
          report.closedRowCleanup = { pending, settled: await snapshot(receiver), injected: 'One actual SW writer completion held, then released; no fake sink' };
          check('closed-receive-row-retains-pending-writer-protection-until-real-cleanup-and-never-reappears');
        }
        const final = await Promise.all(pages.map(snapshot)); report.cases.at(-1).final = final;
        for (const page of pages) assert.equal(await page.evaluate(() => window.__downloadProbe.pickerCalls), 0);
        check(`batch-${count}-first-still-selectable-decline-redownload-and-reverse`);
        await receiver.screenshot({ path: path.join(out, `batch-${count}-delivered.png`), fullPage: true });
      } catch (error) {
        report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
        report.browserItemsAtFailure = await Promise.all(downloadPages.map((_, index) => items(index).catch(() => null)));
        throw error;
      } finally {
        for (const page of pages) {
          if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
          await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0
            && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
          report.cleanup.push({ count, ...await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
            protecting: window.__downloadProbe.beforeUnload.size, iframes: document.querySelectorAll('iframe').length })) });
          await page.close();
        }
      }
    }
    assert.deepEqual(report.errors, []); report.passed = true;
  } catch (error) { report.failure = { stage: report.stage, message: error.message, stack: error.stack }; throw error; }
  finally {
    for (const chrome of owned) (report.chromeCleanup ??= []).push(await chrome.close());
    lines.close(); display.stdin.end(); report.displayExit = await bounded(displayExit);
    report.finishedAt = new Date().toISOString(); await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return { passed: true, checks: report.checks.length, report: path.relative(path.dirname(out), path.join(out, 'report.json')) };
}
