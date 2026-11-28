import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { buildChannelObserver, observeChannelReads, observeChannelPreparation, observeChannelWriter,
  channelSnapshot, contentFrames, messageRow } from './transfer-file-channel-observer.mjs';

import { bytes, identityKeys, selectAndDownload, sendFile, textRoundTrip, capture, retired } from './transfer-file-channel-lifecycle.mjs';

export async function verifyFileChannelRoomBrowser({ base, signed, out }) {
  out = path.join(out, 'file-channel-room'); await mkdir(out, { recursive: true });
  const { bundle, inputs } = await buildChannelObserver();
  const report = { startedAt: new Date().toISOString(), inputs, states: [], checks: [], screenshots: [], pageErrors: [],
    scope: 'Actual Pages/DO/RTC/default SW. New room mounts while the old receiver disposal and real SW opening remain pending. Original consumed callback and writer.closed settlement gates; releaseLock failure occurs before original operation. Headless system Chrome contexts, captured SHA only.' };
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  try {
    for (const mode of ['cleanup-complete', 'cleanup-failed']) {
      report.stage = mode + ':setup';
      const contexts = [], pages = [];
      const evidence = { mode }; report.states.push(evidence);
      try {
        for (const role of ['source', 'receiver', 'successful-receiver']) {
          const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 1000 },
            extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: 'room-' + mode + '-' + role }) } });
          contexts.push(context);
          for (const observer of [observeProduct, observeChannelReads, observeChannelWriter, observeChannelPreparation])
            await context.addInitScript(observer);
          await context.addInitScript(() => { window.__channelHintProbe = { diagnostics: [], calls: 0 }; });
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js',
            route => route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
          const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(25000);
          page.on('pageerror', error => report.pageErrors.push({ mode, role, name: error.name, message: error.message }));
          await page.goto(base + '/transfer/');
          await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
        const [source, receiver, good] = pages;
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const code = await readTransferRoomCode(source);
        for (const page of [receiver, good]) await page.getByLabel('房间码', { exact: true }).fill(code);
        for (const page of pages) await page.waitForSelector('#transfer-app[data-connection=connected]');
        await sendFile(source, [receiver, good], 'history.bin');
        evidence.history = [];
        for (const page of [receiver, good]) evidence.history.push(await selectAndDownload(page,
          page.locator('[data-direction=receive][data-file-phase=available]')));
        await sendFile(source, [receiver, good], 'replacement.bin');
        evidence.thirdDelivery = await selectAndDownload(good, good.locator('[data-direction=receive][data-file-phase=available]'));
        evidence.beforeSelection = await Promise.all(pages.map(channelSnapshot));
        const oldRow = await messageRow(receiver, await receiver.locator('[data-direction=receive][data-file-phase=available]').getAttribute('data-message-id'));
        await source.evaluate(() => {
          const add = window.__downloadProbe.frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent').at(-1);
          for (const channel of window.__downloadProbe.channels.filter(c => c.label === 'transfer-file-v1')) {
            const send = channel.send;
            channel.send = function(data) {
              const frame = typeof data === 'string' ? JSON.parse(data) : null;
              if (frame?.type === 'file-offer' && frame.sourceId === add.sourceId) {
                window.__channelHintProbe.heldOffer = frame;
                window.__channelHeldSend = () => {
                  try { Reflect.apply(send, channel, [data]); return { state: channel.readyState, outcome: 'returned' }; }
                  catch (error) { return { state: channel.readyState, outcome: error.name }; }
                };
                return;
              }
              return Reflect.apply(send, this, [data]);
            };
          }
        });
        await receiver.evaluate(mode => {
          window.__channelPreparation.armed = true;
          window.__channelWriter.armed = mode === 'cleanup-failed' ? 'release-failed' : 'accept';
        }, mode);
        await oldRow.getByRole('button', { name: '接收文件', exact: true }).click();
        await source.waitForFunction(() => window.__channelHintProbe.heldOffer);
        await receiver.waitForFunction(() => window.__channelPreparation.held);
        evidence.selected = await Promise.all(pages.map(channelSnapshot));
        const selected = evidence.selected[1], old = selected.received.at(-1);
        assert.equal(old.state, 'waiting'); assert.ok(old.intentId && old.request); assert.equal(old.transferId, undefined);
        assert.equal(selected.preparations.at(-1).state, 'pending');
        assert.equal(selected.slots.filter(s => s.busy).length, 1);
        assert.equal(selected.writer.writers[0].writes, 0);
        assert.ok(selected.downloads.some(d => d.type === 'register' && d.token === selected.preparation.token));
        assert.equal(selected.handoffs.length, evidence.beforeSelection[1].handoffs.length);
        assert.equal(selected.binaryBytes, evidence.beforeSelection[1].binaryBytes);
        assert.equal(evidence.selected[0].reads, evidence.beforeSelection[0].reads);
        assert.deepEqual(contentFrames(selected).slice(contentFrames(evidence.beforeSelection[1]).length).map(f => [f.type, f.direction]),
          [['file-source-request', 'sent']]);
        for (const key of identityKeys) assert.equal(evidence.selected[0].fault.heldOffer[key], old.request[key], key);
        assert.ok(evidence.selected[0].frames.some(f => f.type === 'file-source-request' && f.direction === 'received' && f.requestId === old.request.requestId));
        await receiver.evaluate(() => {
          const owner = window.__channelOwner().fileReceiver;
          const old = window.__channelRetired = { owner, cleanup: 'pending', disposal: 'not-called', calls: 0 };
          const dispose = owner.dispose;
          owner.dispose = function(...args) {
            old.calls++;
            const result = Reflect.apply(dispose, this, args);
            if (!old.promise) {
              old.promise = result; old.disposal = 'pending';
              void result.then(() => { old.disposal = 'complete'; }, error => { old.disposal = error.name; });
            } else old.samePromise = old.promise === result;
            return result;
          };
        });
        await capture(receiver, oldRow, out, mode + '-selected.png', report);
        report.stage = mode + ':new-room';
        // UI exit invokes the original receiver.dispose. Its original result is
        // retained above; the wrapper neither substitutes nor settles it.
        await exitTransferRoom(receiver);
        await receiver.waitForFunction(() => window.__channelWriter.held && window.__channelRetired.disposal === 'pending');
        await receiver.evaluate(old => {
          const retired = window.__channelRetired;
          retired.owner.cancel(old.memberId, old.intentId).then(() => { retired.cleanup = 'complete'; },
            error => { retired.cleanup = error.name; });
          retired.samePromise = retired.promise === retired.owner.dispose();
        }, old);
        evidence.retiredAtExit = await retired(receiver);
        assert.equal(evidence.retiredAtExit.disposal, 'pending');
        assert.equal(evidence.retiredAtExit.cleanup, 'pending');
        assert.equal(evidence.retiredAtExit.activeCount, 1);
        assert.equal(await receiver.evaluate(() => window.__channelRetired.samePromise), true);
        await exitTransferRoom(source);
        await receiver.getByRole('button', { name: '创建房间', exact: true }).click();
        await receiver.waitForSelector('#transfer-app[data-screen=chat]');
        const newCode = await readTransferRoomCode(receiver); assert.notEqual(newCode, code);
        await source.getByLabel('房间码', { exact: true }).fill(newCode);
        for (const page of [receiver, source]) await page.waitForSelector('#transfer-app[data-connection=connected]');
        await sendFile(source, [receiver], 'new-room.bin');
        evidence.roomCodes = { old: code, current: newCode };
        evidence.mounted = await Promise.all(pages.map(channelSnapshot));
        evidence.retiredMounted = await retired(receiver);
        assert.equal(evidence.retiredMounted.sameOwner, false);
        assert.equal(evidence.retiredMounted.disposal, 'pending');
        assert.equal(evidence.retiredMounted.cleanup, 'pending');
        const mounted = evidence.mounted[1], current = mounted.received.find(r => r.available);
        assert.ok(current); assert.equal(current.state, 'idle'); assert.equal(current.cleanup, 'none');
        assert.notEqual(current.source.sourceGeneration, old.source.sourceGeneration);
        assert.notEqual(mounted.selfId, selected.selfId);
        assert.equal(mounted.preparations.at(-1).state, 'pending');
        assert.equal(mounted.slots.filter(s => s.busy).length, 1);
        assert.equal(mounted.writer.writers[0].released, false);
        assert.ok(mounted.writer.writers[0].settlements.some(s => s.label === 'closed' && s.status === 'rejected' && s.name === 'AbortError'));
        assert.ok(mounted.downloads.some(d => d.type === 'remove' && d.token === selected.preparation.token));
        for (const key of ['activeCount', 'fileActivity', 'requestActivity', 'protecting']) assert.equal(mounted[key], 0, key);
        const pendingOld = evidence.retiredMounted.records.find(r => r.intentId === old.intentId);
        assert.equal(pendingOld.cleanup, 'pending'); assert.equal(pendingOld.available, false);
        assert.deepEqual(pendingOld.source, old.source); assert.deepEqual(pendingOld.request, old.request);
        const newRow = await messageRow(receiver, await receiver.locator('[data-direction=receive][data-file-phase=available]').getAttribute('data-message-id'));
        await capture(receiver, newRow, out, mode + '-mounted.png', report);
        report.stage = mode + ':new-download';
        evidence.newDownload = await selectAndDownload(receiver, newRow);
        // Native getStats publishes the actual local route asynchronously.
        // Stabilize that independent observation before comparing old results.
        await receiver.waitForFunction(id => window.__channelOwner().view.messages.find(m => m.id === id)?.file?.path === 'direct', evidence.newDownload.id);
        evidence.downloaded = await channelSnapshot(receiver);
        evidence.retiredDuringDownload = await retired(receiver);
        assert.equal(evidence.retiredDuringDownload.cleanup, 'pending');
        assert.equal(evidence.retiredDuringDownload.disposal, 'pending');
        assert.equal(evidence.downloaded.preparations.find(p => p.intentId === old.intentId).state, 'pending');
        const newRecord = evidence.newDownload.record;
        assert.notEqual(newRecord.intentId, old.intentId);
        for (const key of ['requestId', 'requestGeneration', 'sourceId', 'sourceGeneration'])
          assert.notEqual(newRecord.request[key], old.request[key], key);
        assert.equal(newRecord.source.sourceGeneration, current.source.sourceGeneration);
        assert.equal(evidence.downloaded.handoffs.length, selected.handoffs.length + 1);
        assert.equal(evidence.downloaded.binaryBytes, selected.binaryBytes + bytes.length);
        const oldNavigation = selected.slotNavigations.find(n => n.token === selected.preparation.token);
        const newNavigation = evidence.downloaded.slotNavigations.at(-1);
        assert.ok(oldNavigation); assert.notEqual(newNavigation.slotIndex, oldNavigation.slotIndex);
        assert.equal(newNavigation.busy[oldNavigation.slotIndex], true);
        assert.equal(newNavigation.busy[newNavigation.slotIndex], true);
        assert.equal(evidence.downloaded.slots[oldNavigation.slotIndex].busy, true);
        assert.equal(evidence.downloaded.slots[newNavigation.slotIndex].busy, false);
        evidence.slotOwnership = { oldNavigation, newNavigation };
        await capture(receiver, newRow, out, mode + '-new-download.png', report);
        const hintSnapshot = () => receiver.locator('[data-file-hint], [data-compose-notice]').allTextContents();
        evidence.hintsBefore = await hintSnapshot();
        assert.ok(evidence.hintsBefore.length >= 2);
        // Deliver only the original old callback/event, keeping the actual
        // writer's AbortError settlement gated until the new download is done.
        await receiver.evaluate(() => window.__channelPreparation.release());
        evidence.consumedPending = await channelSnapshot(receiver);
        assert.equal(evidence.consumedPending.preparations.find(p => p.intentId === old.intentId).state, 'pending');
        assert.deepEqual(evidence.consumedPending.received, evidence.downloaded.received);
        report.stage = mode + ':old-settlement';
        await receiver.evaluate(() => window.__channelWriter.release());
        await receiver.waitForFunction(() => window.__channelRetired.disposal !== 'pending' && window.__channelRetired.cleanup !== 'pending');
        evidence.retiredSettled = await retired(receiver);
        evidence.settled = await channelSnapshot(receiver);
        evidence.hintsAfter = await hintSnapshot();
        assert.deepEqual(evidence.hintsAfter, evidence.hintsBefore);
        for (const key of ['received', 'bindings', 'rows', 'handoffs', 'requests', 'downloads', 'reservedBytes',
          'activeCount', 'fileActivity', 'requestActivity', 'protecting', 'opens', 'binaryBytes', 'slotNavigations'])
          assert.deepEqual(evidence.settled[key], evidence.downloaded[key], key);
        assert.equal(evidence.settled.preparations.find(p => p.intentId === old.intentId).state, 'rejected');
        assert.equal(evidence.settled.writer.writers[0].writes, 0);
        assert.equal(evidence.retiredSettled.activeCount, 0);
        assert.ok(evidence.settled.requests.some(e => e.event === 'released' && e.timerCleared && e.request.requestId === old.request.requestId));
        if (mode === 'cleanup-complete') {
          assert.equal(evidence.retiredSettled.disposal, 'complete'); assert.equal(evidence.retiredSettled.cleanup, 'complete');
          assert.deepEqual(evidence.retiredSettled.records, []);
          assert.equal(evidence.settled.writer.writers[0].released, true);
          assert.equal(evidence.settled.writer.writers[0].nativeReleaseCalled, true);
          assert.equal(evidence.settled.slots.filter(s => s.busy).length, 0);
        } else {
          assert.equal(evidence.retiredSettled.disposal, 'AggregateError'); assert.equal(evidence.retiredSettled.cleanup, 'AggregateError');
          assert.equal(evidence.retiredSettled.records.length, 1);
          assert.equal(evidence.retiredSettled.records[0].cleanup, 'failed');
          assert.deepEqual(evidence.retiredSettled.records[0].request, old.request);
          assert.equal(evidence.settled.preparations.find(p => p.intentId === old.intentId).errorName, 'AggregateError');
          assert.equal(evidence.settled.writer.writers[0].nativeReleaseCalled, false);
          assert.equal(evidence.settled.writer.writers[0].releaseFailure, 'SecurityError');
          assert.equal(evidence.settled.writer.writers[0].released, false);
          assert.equal(evidence.settled.slots.filter(s => s.busy).length, 1);
        }
        evidence.oldSendResults = await source.evaluate(() => [window.__channelHeldSend(), window.__channelHeldSend()]);
        assert.ok(evidence.oldSendResults.every(r => r.state === 'closed' && r.outcome === 'InvalidStateError'));
        await receiver.evaluate(() => { window.__channelPreparation.release(); window.__channelPreparation.release(); });
        evidence.afterLate = await channelSnapshot(receiver);
        for (const key of ['received', 'bindings', 'rows', 'preparations', 'handoffs', 'requests', 'downloads', 'reservedBytes', 'slots',
          'activeCount', 'fileActivity', 'requestActivity', 'protecting', 'opens', 'binaryBytes', 'slotNavigations'])
          assert.deepEqual(evidence.afterLate[key], evidence.settled[key], key);
        await capture(receiver, newRow, out, mode + '-old-result.png', report);
        // A second trusted selection after the old failure proves the new
        // receiver's admission remains independent of the retired owner.
        await sendFile(source, [receiver], 'after-old-result.bin');
        evidence.secondDownload = await selectAndDownload(receiver,
          receiver.locator('[data-direction=receive][data-file-phase=available]'));
        assert.notEqual(evidence.secondDownload.record.intentId, newRecord.intentId);
        assert.notEqual(evidence.secondDownload.record.request.requestId, newRecord.request.requestId);
        evidence.afterSecondDownload = await channelSnapshot(receiver);
        assert.equal(evidence.afterSecondDownload.slots.filter(s => s.busy).length, mode === 'cleanup-failed' ? 1 : 0);
        assert.deepEqual(evidence.afterSecondDownload.received.find(r => r.intentId === newRecord.intentId), newRecord);
        const third = evidence.thirdAfter = await channelSnapshot(good);
        for (const delivery of [evidence.history[1], evidence.thirdDelivery]) {
          assert.equal(third.rows.find(r => r.id === delivery.id).file.phase, 'delivered');
          assert.equal(third.bindings.find(r => r.intentId === delivery.record.intentId).state, 'delivered');
        }
        assert.deepEqual(contentFrames(third), contentFrames(evidence.beforeSelection[2]));
        assert.deepEqual(third.downloads, evidence.beforeSelection[2].downloads);
        assert.equal(await readTransferRoomCode(good), code);
        await textRoundTrip(source, receiver, evidence);
        report.stage = mode + ':cleanup';
        for (const page of pages) await exitTransferRoom(page);
        evidence.finalRetired = await retired(receiver);
        evidence.final = await Promise.all(pages.map(channelSnapshot));
        for (const state of evidence.final) {
          assert.equal(state.reservedBytes, 0);
          for (const key of ['activeCount', 'fileActivity', 'requestActivity', 'protecting']) assert.equal(state[key], 0, key);
        }
        assert.deepEqual(evidence.finalRetired, evidence.retiredSettled);
        assert.equal(evidence.final[1].slots.filter(s => s.busy).length, mode === 'cleanup-failed' ? 1 : 0);
        report.checks.push({ mode, oldOpeningAndDisposalPendingAtNewMount: true, originalDisposalObserved: true,
          distinctDownloadSlot: true, newRoomDownloadBeforeOldResult: true, newAdmissionAfterOldResult: true,
          lateCallbacksIsolated: true, cleanupFailureRetained: mode === 'cleanup-failed', bidirectionalTextAckRead: true,
          captures: [...evidence.history, evidence.thirdDelivery, evidence.newDownload, evidence.secondDownload] });
        console.log('PASS channel-room-' + mode);
      } catch (error) {
        report.failedStates = await Promise.all(pages.map(page => channelSnapshot(page).catch(() => null)));
        throw error;
      } finally { for (const context of contexts) await context.close(); }
    }
    assert.deepEqual(report.pageErrors, []); report.passed = true; return report;
  } catch (error) { report.failure = { name: error.name, message: error.message, stack: error.stack }; throw error;
  } finally {
    await browser.close(); report.cleanup = { browserConnected: browser.isConnected() };
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
