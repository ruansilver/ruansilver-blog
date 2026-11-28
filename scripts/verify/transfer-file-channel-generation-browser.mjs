import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { buildChannelObserver, observeChannelReads, observeChannelPreparation, observeChannelWriter,
  channelSnapshot, contentFrames, messageRow, waitChannelIdle } from './transfer-file-channel-observer.mjs';

const bytes = Buffer.alloc(512 * 1024, 71);
const identityKeys = ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType',
  'requestId', 'requestGeneration', 'requestSequence'];

async function selectAndDownload(page, row) {
  const id = await row.getAttribute('data-message-id');
  const pending = page.waitForEvent('download');
  await row.getByRole('button', { name: '接收文件', exact: true }).click();
  const download = await pending;
  assert.equal(await download.failure(), null);
  const actual = await readFile(await download.path());
  assert.deepEqual(actual, bytes);
  await page.waitForFunction(id => window.__channelOwner().view.messages.some(m => m.id === id && m.file?.phase === 'delivered'), id);
  await waitChannelIdle(page);
  const state = await channelSnapshot(page);
  const file = state.rows.find(row => row.id === id).file;
  const record = state.received.find(record => record.source.sourceId === file.sourceId && record.state === 'delivered');
  assert.ok(record.intentId && record.request && record.transferId);
  assert.equal(record.writtenBytes, bytes.length); assert.equal(record.cleanup, 'complete');
  const request = state.frames.find(f => f.type === 'file-source-request' && f.direction === 'sent' && f.requestId === record.request.requestId);
  const offer = state.frames.find(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === record.transferId);
  assert.ok(request && offer);
  for (const key of identityKeys) assert.equal(offer[key], request[key], key);
  assert.equal(state.transfers[record.transferId].receivedBytes, bytes.length);
  assert.ok(state.clicks.at(-1).trusted && state.clicks.at(-1).active);
  assert.equal(state.pickerCalls, 0);
  return { id, sizeBytes: actual.length, sha256: createHash('sha256').update(actual).digest('hex'), record, request, offer };
}

async function sendFile(source, destinations, name) {
  await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
  await source.getByRole('button', { name: '发送', exact: true }).click();
  for (const page of destinations) await page.locator('[data-direction=receive][data-file-phase=available]').waitFor();
  await source.waitForFunction(() => Array.from(window.__channelOwner().fileSources.keys()).every(id =>
    window.__channelOwner().fileSender.get(id).targets.every(t => t.notification === 'notified')));
}

async function textRoundTrip(source, receiver, evidence) {
  for (const [index, page] of [source, receiver].entries()) {
    const target = [receiver, source][index], text = 'generation-' + evidence.mode + '-' + index;
    await page.getByLabel('输入消息', { exact: true }).fill(text);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await target.getByText(text, { exact: true }).waitFor();
    await page.waitForFunction(text => window.__channelOwner().view.messages.some(m => m.text === text
      && m.textReceipt?.recipients.length && m.textReceipt.recipients.every(t => t.status === 'confirmed')), text);
    const beforeRead = await page.evaluate(text => window.__channelOwner().view.messages.find(m => m.text === text).textReceipt, text);
    const targetId = (await channelSnapshot(target)).selfId;
    assert.equal(beforeRead.recipients.find(t => t.memberId === targetId).readStatus, 'unread');
    await target.bringToFront(); await target.mouse.move(30, 50); await target.mouse.move(80, 90);
    await page.waitForFunction(({ text, targetId }) => window.__channelOwner().view.messages.find(m => m.text === text)
      ?.textReceipt.recipients.some(t => t.memberId === targetId && t.readStatus === 'read'), { text, targetId });
    const afterRead = await page.evaluate(text => window.__channelOwner().view.messages.find(m => m.text === text).textReceipt, text);
    assert.equal(beforeRead.id, afterRead.id);
    evidence.messages ??= []; evidence.messages.push({ text, beforeRead, afterRead });
  }
}

async function capture(page, row, out, file, report) {
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, file) });
  const bounds = await row.evaluate(row => ({ row: row.getBoundingClientRect().toJSON(), viewport: innerWidth,
    height: innerHeight, scroll: document.documentElement.scrollWidth }));
  assert.ok(bounds.scroll <= bounds.viewport && bounds.row.top >= 0 && bounds.row.bottom <= bounds.height, JSON.stringify(bounds));
  report.screenshots.push({ file, bounds });
}

async function retired(page) {
  return page.evaluate(() => {
    const old = window.__channelRetired;
    return { sameOwner: old.owner === window.__channelOwner().fileReceiver, cleanup: old.cleanup,
      records: old.owner.records(), activeCount: old.owner.activeCount, disposal: old.disposal };
  });
}

export async function verifyFileChannelGenerationBrowser({ base, signed, out }) {
  out = path.join(out, 'file-channel-generation'); await mkdir(out, { recursive: true });
  const { bundle, inputs } = await buildChannelObserver();
  const report = { startedAt: new Date().toISOString(), inputs, states: [], checks: [], screenshots: [], pageErrors: [],
    scope: 'Actual Pages/DO/RTC/default SW. Same-room source reload. Original consumed callback and writer.closed settlement gates; releaseLock failure occurs before original operation. Headless system Chrome contexts, captured SHA only.' };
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
            extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: 'generation-' + mode + '-' + role }) } });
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
        await receiver.evaluate(() => { window.__channelRetired = { owner: window.__channelOwner().fileReceiver, cleanup: 'pending' }; });
        await capture(receiver, oldRow, out, mode + '-selected.png', report);
        report.stage = mode + ':reload';
        // Retain the actual old native channel/send closure across source realm replacement.
        const popup = source.waitForEvent('popup');
        await source.evaluate(() => { window.open('about:blank', 'old-generation').oldSend = window.__channelHeldSend; });
        const archive = await popup;
        const dialogs = evidence.reloadDialogs = [];
        const accept = async dialog => { dialogs.push(dialog.type()); await dialog.accept(); };
        source.on('dialog', accept);
        try { await source.reload({ waitUntil: 'domcontentloaded' }); } finally { source.off('dialog', accept); }
        await source.waitForSelector('#transfer-app[data-controller-ready=true][data-connection=connected]');
        assert.equal((await channelSnapshot(source)).selfId, old.memberId);
        assert.equal(await readTransferRoomCode(source), code);
        await receiver.waitForFunction(generation => window.__downloadProbe.frames.some(f =>
          f.type === 'file-hello' && f.direction === 'received' && f.generation !== generation), old.source.sourceGeneration);
        await receiver.waitForFunction(() => window.__channelWriter.held && window.__channelOwner().fileReceiver.records().some(r => r.cleanup === 'pending'));
        await receiver.evaluate(old => {
          const retired = window.__channelRetired;
          retired.owner.cancel(old.memberId, old.intentId).then(() => { retired.cleanup = 'complete'; },
            error => { retired.cleanup = error.name; });
        }, old);
        await sendFile(source, [receiver, good], 'replacement.bin');
        evidence.replacement = await Promise.all(pages.map(channelSnapshot));
        evidence.retiredPending = await retired(receiver);
        const replacement = evidence.replacement[1], current = replacement.received.find(r => r.available);
        const newRow = await messageRow(receiver, await receiver.locator('[data-direction=receive][data-file-phase=available]').getAttribute('data-message-id'));
        assert.ok(current); assert.equal(current.memberId, old.memberId);
        assert.notEqual(current.source.sourceGeneration, old.source.sourceGeneration);
        assert.equal(current.state, 'idle'); assert.equal(current.cleanup, 'none');
        assert.equal(evidence.retiredPending.sameOwner, true); assert.equal(evidence.retiredPending.cleanup, 'pending');
        assert.equal(replacement.activeCount, 1); assert.equal(replacement.requestActivity, 1); assert.equal(replacement.fileActivity, 0);
        assert.equal(replacement.protecting, 1); assert.equal(replacement.slots.filter(s => s.busy).length, 1);
        assert.equal(replacement.preparations.at(-1).state, 'pending');
        assert.equal(replacement.writer.writers[0].released, false);
        assert.ok(replacement.writer.writers[0].settlements.some(s => s.label === 'closed' && s.status === 'rejected' && s.name === 'AbortError'));
        assert.ok(replacement.downloads.some(d => d.type === 'remove' && d.token === selected.preparation.token));
        const pendingOld = replacement.received.find(r => r.intentId === old.intentId);
        assert.equal(pendingOld.cleanup, 'pending'); assert.equal(pendingOld.available, false);
        assert.deepEqual(pendingOld.source, old.source); assert.deepEqual(pendingOld.request, old.request);
        assert.equal(await newRow.getByRole('button', { name: '接收文件', exact: true }).isEnabled(), false);
        const admission = () => receiver.evaluate(() => {
          const owner = window.__channelOwner().fileReceiver, current = owner.records().find(r => r.available);
          try { owner.select(current.memberId, current.source); return 'admitted'; } catch (error) { return error.name; }
        });
        evidence.pendingAdmission = await admission(); assert.equal(evidence.pendingAdmission, 'InvalidStateError');
        assert.equal((await channelSnapshot(receiver)).opens, selected.opens);
        assert.equal((await channelSnapshot(receiver)).requests.filter(r => r.event === 'created').length,
          selected.requests.filter(r => r.event === 'created').length);
        await capture(receiver, newRow, out, mode + '-replacement.png', report);
        // The actual retained consumed event may arrive while cleanup is pending.
        await receiver.evaluate(() => window.__channelPreparation.release());
        evidence.lateConsumedPending = await channelSnapshot(receiver);
        assert.equal(evidence.lateConsumedPending.preparations.at(-1).state, 'pending');
        assert.equal(evidence.lateConsumedPending.activeCount, 1);
        assert.equal(evidence.lateConsumedPending.slots.filter(s => s.busy).length, 1);
        assert.equal(evidence.lateConsumedPending.protecting, 1);
        report.stage = mode + ':settlement';
        await receiver.evaluate(() => window.__channelWriter.release());
        await receiver.waitForFunction(() => window.__channelRetired.cleanup !== 'pending');
        evidence.retiredSettled = await retired(receiver);
        evidence.settled = await channelSnapshot(receiver);
        const settledOld = evidence.settled.bindings.find(r => r.intentId === old.intentId);
        assert.equal(evidence.settled.activeCount, 0);
        assert.equal(evidence.settled.preparations.at(-1).state, 'rejected');
        assert.equal(evidence.settled.writer.writers[0].writes, 0);
        assert.equal(evidence.settled.handoffs.length, selected.handoffs.length);
        assert.ok(evidence.settled.requests.some(e => e.event === 'released' && e.timerCleared && e.request.requestId === old.request.requestId));
        assert.equal(evidence.settled.reservedBytes, evidence.beforeSelection[1].reservedBytes);
        if (mode === 'cleanup-complete') {
          assert.equal(evidence.retiredSettled.cleanup, 'complete');
          assert.equal(settledOld.cleanup, 'complete');
          assert.equal(evidence.settled.writer.writers[0].released, true);
          assert.equal(evidence.settled.slots.filter(s => s.busy).length, 0);
          assert.equal(evidence.settled.requestActivity, 0); assert.equal(evidence.settled.protecting, 0);
          evidence.recovered = await selectAndDownload(receiver, newRow);
          assert.notEqual(evidence.recovered.record.intentId, old.intentId);
          assert.notEqual(evidence.recovered.record.request.requestId, old.request.requestId);
          assert.notEqual(evidence.recovered.record.request.requestGeneration, old.request.requestGeneration);
          evidence.recoveredSource = await channelSnapshot(source);
          assert.ok(evidence.recoveredSource.reads > 0);
          assert.equal(evidence.recovered.record.source.sourceGeneration, current.source.sourceGeneration);
          assert.equal(evidence.recovered.record.channelReason, undefined);
          assert.equal(evidence.recovered.record.errorStage, undefined);
        } else {
          assert.equal(settledOld.cleanup, 'failed');
          assert.equal(evidence.settled.preparations.at(-1).errorName, 'AggregateError');
          assert.equal(evidence.settled.writer.writers[0].nativeReleaseCalled, false);
          assert.equal(evidence.settled.writer.writers[0].releaseFailure, 'SecurityError');
          assert.equal(evidence.settled.writer.writers[0].released, false);
          assert.equal(evidence.settled.slots.filter(s => s.busy).length, 1);
          assert.equal(evidence.retiredSettled.cleanup, 'AggregateError');
          assert.equal(evidence.settled.requestActivity, 1); assert.equal(evidence.settled.protecting, 1);
          assert.equal(await newRow.getByRole('button', { name: '接收文件', exact: true }).isEnabled(), false);
          evidence.failedAdmission = await admission(); assert.notEqual(evidence.failedAdmission, 'admitted');
          assert.equal((await channelSnapshot(receiver)).opens, selected.opens);
          assert.equal((await channelSnapshot(receiver)).received.find(r => r.available).state, 'idle');
        }
        evidence.beforeLate = await channelSnapshot(receiver);
        const newBeforeLate = evidence.beforeLate.received.find(r => r.source.sourceGeneration === current.source.sourceGeneration);
        assert.equal(newBeforeLate.channelReason, undefined); assert.equal(newBeforeLate.errorName, undefined);
        assert.equal(newBeforeLate.errorStage, undefined);
        evidence.oldSendResults = await archive.evaluate(() => [window.oldSend(), window.oldSend()]);
        assert.ok(evidence.oldSendResults.every(r => r.state === 'closed'));
        await receiver.evaluate(() => { window.__channelPreparation.release(); window.__channelPreparation.release(); });
        evidence.afterLate = await channelSnapshot(receiver);
        for (const key of ['received', 'bindings', 'rows', 'preparations', 'handoffs', 'requests', 'downloads', 'reservedBytes', 'slots',
          'activeCount', 'fileActivity', 'requestActivity', 'protecting', 'opens', 'binaryBytes'])
          assert.deepEqual(evidence.afterLate[key], evidence.beforeLate[key], key);
        await archive.close();
        for (const [index, page] of [receiver, good].entries()) {
          const state = await channelSnapshot(page), history = evidence.history[index];
          const row = state.rows.find(r => r.id === history.id);
          assert.equal(row.file.phase, 'delivered');
          assert.equal(state.bindings.find(r => r.intentId === history.record.intentId).state, 'delivered');
        }
        const third = await channelSnapshot(good);
        assert.equal(third.bindings.find(r => r.intentId === evidence.thirdDelivery.record.intentId).state, 'delivered');
        assert.deepEqual(contentFrames(third), contentFrames(evidence.beforeSelection[2]));
        assert.deepEqual(third.downloads, evidence.beforeSelection[2].downloads);
        await capture(receiver, newRow, out, mode + '-settled.png', report);
        await textRoundTrip(source, receiver, evidence);
        report.stage = mode + ':cleanup';
        for (const page of pages) await exitTransferRoom(page);
        await receiver.evaluate(() => {
          const old = window.__channelRetired; old.disposal = 'pending';
          old.owner.dispose().then(() => { old.disposal = 'complete'; }, error => { old.disposal = error.name; });
        });
        await receiver.waitForFunction(() => window.__channelRetired.disposal !== 'pending');
        evidence.finalRetired = await retired(receiver);
        evidence.final = await Promise.all(pages.map(channelSnapshot));
        for (const state of evidence.final) assert.equal(state.reservedBytes, 0);
        assert.equal(evidence.final[1].slots.filter(s => s.busy).length, mode === 'cleanup-failed' ? 1 : 0);
        assert.equal(evidence.finalRetired.sameOwner, false);
        if (mode === 'cleanup-complete') {
          assert.equal(evidence.finalRetired.disposal, 'complete');
          assert.equal(evidence.finalRetired.records.length, 0);
        } else {
          assert.equal(evidence.finalRetired.disposal, 'AggregateError');
          assert.equal(evidence.finalRetired.records.length, 1);
          assert.equal(evidence.finalRetired.records[0].cleanup, 'failed');
        }
        report.checks.push({ mode, sameMemberNewGeneration: true, pendingAdmissionBlocked: true,
          lateCallbacksIsolated: true, cleanupFailureRetained: mode === 'cleanup-failed', bidirectionalTextAckRead: true,
          captures: [...evidence.history, evidence.thirdDelivery, ...(evidence.recovered ? [evidence.recovered] : [])] });
        console.log('PASS channel-generation-' + mode);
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
