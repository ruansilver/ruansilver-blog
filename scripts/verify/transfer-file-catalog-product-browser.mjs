import { startTestDisplay } from './x11-test-display.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { observeFileProductReads, buildObservedFileProduct, snapshotFileProduct, observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import { observeProduct, launchProductDownloadChrome, bounded, hashFile } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { verifyFileCatalogProductActions } from './transfer-file-catalog-product-actions.mjs';
import { verifyFileCatalogProductProgressUi } from './transfer-file-catalog-product-progress-ui.mjs';
import { verifyFileCatalogProductCleanupFailedUi } from './transfer-file-catalog-product-cleanup-failed-ui.mjs';
import { verifyFileCatalogProductCleanupUi } from './transfer-file-catalog-product-cleanup-ui.mjs';
import { verifyFileCatalogProductFailureUi } from './transfer-file-catalog-product-failure-ui.mjs';
import { verifyFileCatalogProductHistoryUi } from './transfer-file-catalog-product-history-ui.mjs';
import { verifyFileCatalogProductTouchUi } from './transfer-file-catalog-product-touch-ui.mjs';
import { verifyFileCatalogProductDesktopUi } from './transfer-file-catalog-product-desktop-ui.mjs';
import { verifyFileCatalogProductUi } from './transfer-file-catalog-product-ui.mjs';
import { createReadOnlyProductEvaluator } from './transfer-file-product-inputs.mjs';

// Count attempts as well as successful reservations, including those released before a snapshot.
function observeReservations(file, source) {
  if (!file.endsWith('file-resources.ts')) return source;
  for (const signature of ['reserve(bytes: number) {', 'function resize(nextBytes: number): boolean {']) {
    assert.equal(source.split(signature).length, 2);
    source = source.replace(signature, signature + '\nwindow.__reservationCalls++;');
  }
  return 'window.__reservationCalls = 0;\n' + source;
}

export async function verifyFileCatalogProductBrowser({ base, signed, out, before = false, actions = false, ui = false, progressUi = false, failureUi = false, cleanupUi = false, dualErrors = false, cleanupFailedUi = false, desktopUi = false, touchUi = false, historyUi = false }) {
  assert.ok([before, actions, ui, progressUi, failureUi, cleanupUi, dualErrors, cleanupFailedUi, desktopUi, touchUi, historyUi].filter(Boolean).length <= 1, 'Catalog product modes are exclusive');
  out = path.join(out, historyUi ? 'file-catalog-product-history-ui' : touchUi ? 'file-catalog-product-touch-ui' : desktopUi ? 'file-catalog-product-desktop-ui' : cleanupFailedUi ? 'file-catalog-product-cleanup-failed-ui' : dualErrors ? 'file-catalog-product-dual-errors' : cleanupUi ? 'file-catalog-product-cleanup-ui' : failureUi ? 'file-catalog-product-failure-ui' : progressUi ? 'file-catalog-product-progress-ui' : ui ? 'file-catalog-product-ui' : actions ? 'file-catalog-product-actions' : before ? 'file-catalog-product-before' : 'file-catalog-product');
  await mkdir(out, { recursive: true });
  const report = { startedAt: new Date().toISOString(), before, checks: [], cases: [], errors: [], downloads: [], cleanup: [],
    scope: 'Current complete production controller with read-only observer/counters; actual Pages/DO, native RTC, two independent system Chrome profiles, default SW downloads without download interception. No fake sink or owner calls.' };
  if (actions) report.scope = 'Complete production controller, actual Pages/DO, four independent system Chrome profiles, native RTC and default SW downloads with independent Node SHA. All product actions use trusted UI clicks. Explicit one-ACK and actual-writer API gates/faults exercise races; no fake owner or sink.';
  if (ui) report.scope = 'Stable file states and mixed text in the complete production controller, actual Pages/DO, three independent system Chrome profiles, native RTC/default SW and system-file SHA. Two themes and five viewport widths; no owner/state/sink substitution or API fault injection. Intermediate/fault states and full touch interaction are separate acceptance work.';
  if (progressUi) report.scope = 'Real waiting/preparation/transfer UI: three independent system Chrome profiles, Pages/DO/native RTC/default SW. One validated request response, actual consumed callback and settled second native write are gated; native deadlines unchanged. Two themes/five widths, exact identities and system-file SHA. Fault/touch/real-device acceptance remains separate.';
  if (failureUi) report.scope = 'Real one-shot native writer.write failure, actual cleanup, local versus remote diagnostics and target-specific retry. Three independent system Chrome profiles/native RTC/default SW; two themes/five widths, exact identities and system-file SHA. Cleanup pending/failed and full interaction remain separate.';
  if (cleanupUi) report.scope = 'Real preparation cancellation and cleanup pending: three independent system Chrome profiles/Pages/DO/native RTC/default SW. Actual consumed and native writer.closed settlement gates, read-only frame-slot observation, two themes/five widths, healthy-target download while pending and trusted retry with two system-file SHAs. Cleanup failure remains separate.';
  if (dualErrors || cleanupFailedUi) report.scope = 'Three independent system Chrome/default SW, real cleanup failure before native releaseLock after ' + (cleanupFailedUi ? 'trusted cancellation while opening' : 'writer.write QuotaExceededError') + '. Original result and cleanup diagnostics, retained resources/global admission barrier, independent target system SHA and full two-theme/five-width UI matrix. No owner/state mutation; keyboard/touch/history reading remain separate.';
  if (desktopUi) report.scope = 'Three independent system Chrome profiles/Pages/DO/native RTC/default SW. Real text ACK/read, trusted mouse and actual keyboard traversal, native details versus receipt popovers, two-theme/five-width screenshots, target-specific cancel/retry and close focus. Only the real SW consumed callback is held for preparation cancellation; no owner/state replacement. Touch/history updates remain separate.';
  if (touchUi) report.scope = 'Three independent system Chrome/default contexts/Pages/DO/native RTC/default SW, CDP native touch emulation. Trusted tap/move and real text ACK/read on the original channels. The future-arrival case holds the original read callbacks until the later text reaches both members. Native file details/receipt popovers, two-theme/five-width screenshots, per-target cancel/retry/close and two system-file SHAs. The native consumed callback is held for cancellation. Android hardware and historical scrolling remain separate.';
  if (historyUi) report.scope = 'Three independent system Chrome/default contexts/Pages/DO/native RTC/default SW. Real wheel history position, original held text-read frames and settled native writes. Read-only scroll/node/focus/panel observations, separate following bottom-gap assertions, two themes/five widths and twenty system-file SHAs. Hardware/IME acceptance remains separate.';
  const script = await buildObservedFileProduct(report, before, { slots: cleanupUi || dualErrors || cleanupFailedUi, errors: dualErrors || cleanupFailedUi,
    peers: cleanupFailedUi, retirements: cleanupFailedUi, measure: cleanupFailedUi ? observeReservations : undefined });
  if (cleanupFailedUi) report.observedScript = { sha256: createHash('sha256').update(script).digest('hex'), responses: [] };
  const displaySession = startTestDisplay();
  const display = displaySession.child;
  const displayExit = displaySession.exited.then(({ code, signal }) => [code, signal]);
  const owned = [], downloadPages = [], downloadReads = [];
  const check = (name, detail = {}) => { report.checks.push({ name, passed: true, ...detail }); console.log('PASS ' + name); };
  const items = index => downloadReads[index](() => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
    .map(item => ({ id: item.id, url: item.url, fileName: item.fileName, state: item.state, filePath: item.filePath, receivedBytes: item.receivedBytes })));
  try {
    report.isolation = await displaySession.ready;
    for (let index = 0; index < (actions ? 4 : ui || progressUi || failureUi || cleanupUi || dualErrors || cleanupFailedUi || desktopUi || touchUi || historyUi ? 3 : 2); index++) {
      const chrome = await launchProductDownloadChrome({ profile: `/tmp/ruansilver-catalog-product-${process.pid}-${index}`,
        downloads: path.join(out, `downloads-${index}`), display: report.isolation.display });
      owned.push(chrome); report.browser = chrome.browser.version();
      (report.chromeResources ??= []).push({ index, pid: chrome.chromePid, debuggingPort: chrome.debuggingPort });
      await chrome.context.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: `catalog-product-${process.pid}-${index}` }) });
      await chrome.context.addInitScript(observeProduct); await chrome.context.addInitScript(observeFileProductReads);
      await chrome.context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: script }));
      const page = await chrome.context.newPage(); await page.goto('chrome://downloads/'); downloadPages.push(page);
      downloadReads.push(await createReadOnlyProductEvaluator(chrome.context, page));
    }
    if (historyUi) await verifyFileCatalogProductHistoryUi({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct });
    else if (touchUi) await verifyFileCatalogProductTouchUi({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct });
    else if (desktopUi) await verifyFileCatalogProductDesktopUi({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct });
    else if (dualErrors || cleanupFailedUi) await verifyFileCatalogProductCleanupFailedUi({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct, cancelled: cleanupFailedUi });
    else if (cleanupUi) await verifyFileCatalogProductCleanupUi({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct });
    else if (failureUi) await verifyFileCatalogProductFailureUi({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct });
    else if (progressUi) await verifyFileCatalogProductProgressUi({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct });
    else if (ui) await verifyFileCatalogProductUi({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct });
    else if (actions) await verifyFileCatalogProductActions({ base, owned, downloadPages, items, report, check, out, snapshot: snapshotFileProduct });
    else for (const count of [2, 33, 40]) {
      report.stage = `batch-${count}`;
      const pages = [];
      try {
        for (const [index, chrome] of owned.entries()) {
          const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
          await observeNativeProductDownloads(page, report, { index });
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
        const initial = await Promise.all(pages.map(snapshotFileProduct));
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
        assert.equal((await snapshotFileProduct(receiver)).counters.sinks, 0);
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
          const pending = await snapshotFileProduct(receiver);
          assert.equal(pending.protecting, 1); assert.equal(pending.requestActivity, 1); assert.ok(pending.reservedBytes > 32 * 1024);
          await receiver.evaluate(() => window.__releaseWrite());
          await receiver.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0 && window.__catalogResources.usedBytes === 32 * 1024);
          assert.equal(await receiver.locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(row => row.dataset.messageId === id).length, closingId), 0);
          report.closedRowCleanup = { pending, settled: await snapshotFileProduct(receiver), injected: 'One actual SW writer completion held, then released; no fake sink' };
          check('closed-receive-row-retains-pending-writer-protection-until-real-cleanup-and-never-reappears');
        }
        const final = await Promise.all(pages.map(snapshotFileProduct)); report.cases.at(-1).final = final;
        for (const page of pages) assert.equal(await page.evaluate(() => window.__downloadProbe.pickerCalls), 0);
        check(`batch-${count}-first-still-selectable-decline-redownload-and-reverse`);
        await receiver.screenshot({ path: path.join(out, `batch-${count}-delivered.png`), fullPage: true });
      } catch (error) {
        report.failureSnapshots = await Promise.all(pages.map(page => snapshotFileProduct(page).catch(() => null)));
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
    display.stdin.end(); report.displayExit = await bounded(displayExit);
    report.finishedAt = new Date().toISOString(); await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return { passed: true, checks: report.checks.length, report: path.relative(path.dirname(out), path.join(out, 'report.json')) };
}
