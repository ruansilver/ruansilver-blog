import { observeNativeProductDownloads } from './transfer-file-product-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

// These gates wrap real platform operations. They neither change owner state nor
// manufacture RTC events, downloads, successful cleanup or product callbacks.
async function holdNextCatalogAck(page) {
  await page.evaluate(() => {
    const gate = window.__actionAckGate = { hits: 0, released: false };
    const restores = [];
    for (const channel of window.__downloadProbe.channels.filter(c => c.label === 'transfer-file-v1')) {
      const send = channel.send;
      restores.push(() => { channel.send = send; });
      channel.send = function(data) {
        if (!gate.hits && typeof data === 'string' && JSON.parse(data).type === 'file-source-ack') {
          gate.hits++; gate.frame = JSON.parse(data);
          window.__releaseActionAck = () => {
            if (gate.released) return;
            restores.forEach(restore => restore()); gate.released = true;
            Reflect.apply(send, channel, [data]);
          };
          return;
        }
        return Reflect.apply(send, this, [data]);
      };
    }
  });
}
async function controlNextWrite(page, mode) {
  await page.evaluate(mode => {
    const original = WritableStreamDefaultWriter.prototype.write;
    const gate = window.__actionWrite = { hits: 0, mode, released: false };
    WritableStreamDefaultWriter.prototype.write = function(chunk) {
      if (!(chunk instanceof Uint8Array) || !chunk.length) return Reflect.apply(original, this, [chunk]);
      gate.hits++; WritableStreamDefaultWriter.prototype.write = original;
      if (mode === 'fail') return Promise.reject(new DOMException('Injected real writer failure', 'QuotaExceededError'));
      const writing = Reflect.apply(original, this, [chunk]);
      const held = new Promise(resolve => { window.__releaseActionWrite = () => { gate.released = true; resolve(); }; });
      return writing.then(() => held);
    };
  }, mode);
}

export async function verifyFileCatalogProductActions({ base, owned, downloadPages, items, report, check, out, snapshot }) {
  const pages = [], ids = [];
  const senderRow = name => pages[0].locator('[data-direction=send]').filter({ hasText: name });
  const receiveRow = (index, name) => pages[index].locator('[data-direction=receive]').filter({ hasText: name }).last();
  const source = id => pages[0].evaluate(id => window.__catalogOwner().fileSender.get(id), id);
  async function ready(count) {
    for (const page of pages.slice(0, count)) await page.waitForFunction(count =>
      Array.from(window.__catalogOwner().fileCapabilities.values()).filter(value => value.ready).length === count - 1, count);
  }
  async function send(name, bytes, count = 4) {
    await pages[0].bringToFront();
    await pages[0].getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
    await pages[0].getByRole('button', { name: '发送', exact: true }).click();
    const id = await pages[0].evaluate(name => window.__catalogOwner().view.messages.find(m => m.file?.name === name).file.sourceId, name);
    await pages[0].waitForFunction(id => window.__catalogOwner().fileSender.get(id)?.targets.every(t => t.notification === 'notified'), id);
    for (const page of pages.slice(1, count)) await page.waitForFunction(name =>
      window.__catalogOwner().fileReceiver.records().some(r => r.source.name === name && r.available), name);
    return id;
  }
  async function targetAction(name, memberId, action, keyboard = false) {
    const row = senderRow(name), details = row.locator('details');
    await pages[0].bringToFront();
    if (!await details.evaluate(element => element.open)) {
      const summary = details.locator('summary');
      if (keyboard) { await summary.focus(); await summary.press('Enter'); }
      else await summary.click();
    }
    const button = row.locator(`[data-action="${action}"][data-member-id="${memberId}"]`);
    if (keyboard) { await button.focus(); assert.equal(await button.evaluate(b => document.activeElement === b), true); await button.press('Enter'); }
    else await button.click();
  }
  async function waitTarget(id, memberId, condition) {
    await pages[0].waitForFunction(({ id, memberId, condition }) => {
      const target = window.__catalogOwner().fileSender.get(id)?.targets.find(t => t.memberId === memberId);
      return target && Object.entries(condition).every(([key, value]) => target[key] === value);
    }, { id, memberId, condition });
  }
  async function receive(index, name, bytes, action = '接收文件') {
    const previous = new Set((await items(index)).map(item => item.id)), page = pages[index], row = receiveRow(index, name);
    await page.bringToFront(); await row.getByRole('button', { name: action, exact: true }).click();
    const id = await row.getAttribute('data-message-id');
    await page.waitForFunction(id => Array.from(document.querySelectorAll('[data-message-id]'))
      .some(row => row.dataset.messageId === id && row.dataset.filePhase === 'delivered'), id);
    await downloadPages[index].waitForFunction(ids => Array.from(document.querySelector('downloads-manager')?.items_ ?? [])
      .some(item => item.state === 2 && !ids.includes(item.id)), [...previous], { polling: 100 });
    const item = (await items(index)).find(item => item.state === 2 && !previous.has(item.id));
    const actual = await hashFile(item.filePath), expected = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    assert.deepEqual(actual, expected);
    const file = await page.evaluate(id => window.__catalogOwner().view.messages.find(m => m.id === id).file, id);
    await waitTarget(file.sourceId, ids[index], { content: 'delivered', cleanup: 'complete', transferId: file.transferId });
    const state = await snapshot(page);
    const offer = state.frames.find(frame => frame.direction === 'received' && frame.type === 'file-offer' && frame.transferId === file.transferId);
    assert.equal(offer.version, 5);
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'requestId', 'requestGeneration', 'requestSequence']) assert.equal(offer[key], file[key]);
    const event = report.downloadEvents.find(event => event.index === index && event.url === item.url);
    assert.ok(event); assert.ok(report.downloadCompletions.some(done => done.index === index && done.guid === event.guid && done.state === 'completed'));
    const gesture = await page.evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.equal(gesture.trusted, true); assert.equal(gesture.active, true);
    report.downloads.push({ index, name, action, item, actual, expected, offer, gesture, event });
    check(`${name}-peer-${index}-${action}-actual-default-SW-SHA`);
  }
  async function textRoundTrip(label) {
    for (const [from, to] of [[0, 1], [1, 0], [0, 2], [2, 0]]) {
      const text = `${label}-${from}-${to}`;
      await pages[from].bringToFront(); await pages[from].getByLabel('输入消息').fill(text); await pages[from].getByLabel('输入消息').press('Enter');
      await pages[from].waitForFunction(text => window.__catalogOwner().view.messages.some(m => m.text === text
        && m.textReceipt?.recipients.length && m.textReceipt.recipients.every(t => t.status === 'confirmed')), text);
      await pages[to].waitForFunction(text => window.__catalogOwner().view.messages.some(m => m.text === text), text);
      await pages[to].bringToFront(); await pages[to].mouse.move(80, 120); await pages[to].mouse.move(160, 180);
      await pages[from].waitForFunction(({ text, target }) => window.__catalogOwner().view.messages.some(m => m.text === text
        && m.textReceipt?.recipients.some(t => t.memberId === target && t.readStatus === 'read')), { text, target: ids[to] });
    }
    check(`${label}-exact-message-ACK-and-target-read-both-directions`);
  }
  async function unavailable(index, id) {
    await pages[index].waitForFunction(id => !window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.available), id);
  }
  try {
    report.stage = 'actions-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page); page.setDefaultTimeout(30000);
      await observeNativeProductDownloads(page, report, { index });
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    }
    await pages[0].bringToFront(); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
    const roomCode = await readTransferRoomCode(pages[0]);
    for (const page of pages.slice(1, 3)) { await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(roomCode); }
    await ready(3);
    for (const page of pages.slice(0, 3)) ids.push(await page.evaluate(() => window.__catalogOwner().view.selfId));
    const bytes = Buffer.alloc(1024 * 1024 + 7, 73), otherBytes = Buffer.alloc(262151, 32);
    const main = await send('target-actions.bin', bytes, 3), other = await send('independent-source.bin', otherBytes, 3);
    report.initial = await Promise.all(pages.slice(0, 3).map(snapshot));
    for (const state of report.initial) {
      assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
      assert.equal(state.binaryBytes, 0); assert.equal(state.downloads.length, 0); assert.equal(state.protecting, 0);
    }
    const initialTarget = (await source(main)).targets.find(t => t.memberId === ids[1]);
    check('one-sender-two-receivers-catalogs-visible-without-content-resources');

    report.stage = 'actions-cancel-notification';
    await targetAction('target-actions.bin', ids[1], 'cancel-file', true);
    await waitTarget(main, ids[1], { closure: 'acknowledged', content: 'idle' }); await unavailable(1, main);
    assert.equal((await source(main)).targets.find(t => t.memberId === ids[2]).closure, 'none');
    await receive(2, 'target-actions.bin', bytes);
    const delivered = (await source(main)).targets.find(t => t.memberId === ids[2]);
    const healthyDownloads = (await snapshot(pages[2])).downloads.length;
    check('keyboard-target-cancel-withdraws-only-one-notification-other-target-delivers');

    report.stage = 'actions-later-member';
    await pages[3].bringToFront(); await pages[3].getByLabel('房间码', { exact: true }).fill(roomCode); await ready(4);
    ids.push(await pages[3].evaluate(() => window.__catalogOwner().view.selfId));
    assert.equal((await snapshot(pages[3])).received.length, 0);
    assert.deepEqual((await source(main)).targets.map(t => t.memberId).sort(), ids.slice(1, 3).sort());

    report.stage = 'actions-cancel-retry-before-ACK';
    await holdNextCatalogAck(pages[1]);
    await targetAction('target-actions.bin', ids[1], 'retry-file');
    await pages[1].waitForFunction(() => window.__actionAckGate.hits === 1);
    await waitTarget(main, ids[1], { retrying: true, notification: 'sent' });
    const retryTarget = (await source(main)).targets.find(t => t.memberId === ids[1]);
    assert.ok(retryTarget.source.sourceSequence > initialTarget.source.sourceSequence);
    const retryWaiting = await snapshot(pages[1]);
    assert.equal(retryWaiting.counters.sinks, 0); assert.equal(retryWaiting.binaryBytes, 0);
    await pages[0].screenshot({ path: path.join(out, 'retry-target-detail.png'), fullPage: true });
    await targetAction('target-actions.bin', ids[1], 'cancel-file');
    assert.equal((await source(main)).targets.find(t => t.memberId === ids[1]).retrying, false);
    await pages[1].evaluate(() => window.__releaseActionAck());
    await waitTarget(main, ids[1], { closure: 'acknowledged', retrying: false }); await unavailable(1, main);
    report.ackGate = await pages[1].evaluate(() => window.__actionAckGate);
    assert.deepEqual((await source(main)).targets.find(t => t.memberId === ids[2]), delivered);
    check('cancel-retry-before-real-ACK-prevents-old-retry-revival');

    await targetAction('target-actions.bin', ids[1], 'retry-file');
    await waitTarget(main, ids[1], { notification: 'notified', retrying: false, closure: 'none' });
    const recovered = (await source(main)).targets.find(t => t.memberId === ids[1]);
    assert.ok(recovered.source.sourceSequence > retryTarget.source.sourceSequence);
    await receive(1, 'target-actions.bin', bytes);
    assert.deepEqual((await source(main)).targets.find(t => t.memberId === ids[2]), delivered);
    assert.equal((await snapshot(pages[2])).downloads.length, healthyDownloads);
    assert.equal((await snapshot(pages[3])).received.length, 0);
    report.notificationActions = { initialTarget, retryTarget, recovered, delivered, final: await source(main) };
    check('explicit-retry-only-original-target-new-sequence-no-repeat-delivered-or-later-member');

    report.stage = 'actions-local-close';
    await pages[1].bringToFront();
    const closing = receiveRow(1, 'independent-source.bin'), closedId = await closing.getAttribute('data-message-id');
    await closing.getByRole('button', { name: '关闭文件', exact: true }).click();
    assert.equal(await pages[1].locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(row => row.dataset.messageId === id).length, closedId), 0);
    assert.equal(await pages[1].getByLabel('输入消息').evaluate(input => document.activeElement === input), true);
    assert.equal((await source(other)).targets.find(t => t.memberId === ids[1]).closure, 'none');
    await receive(2, 'independent-source.bin', otherBytes);
    check('local-close-removes-only-local-row-restores-focus-and-other-source-target-delivers');

    report.stage = 'actions-active-cancel';
    const active = await send('active-cancel.bin', bytes);
    await controlNextWrite(pages[1], 'hold');
    await pages[1].bringToFront(); await receiveRow(1, 'active-cancel.bin').getByRole('button', { name: '接收文件', exact: true }).click();
    await pages[1].waitForFunction(() => window.__actionWrite.hits === 1);
    await targetAction('active-cancel.bin', ids[1], 'cancel-file');
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.cleanup === 'pending'), active);
    report.heldWrite = await snapshot(pages[1]);
    assert.equal(report.heldWrite.protecting, 1); assert.equal(report.heldWrite.requestActivity, 1);
    await pages[1].screenshot({ path: path.join(out, 'cancel-pending-cleanup.png'), fullPage: true });
    await receive(2, 'active-cancel.bin', bytes);
    await pages[1].evaluate(() => window.__releaseActionWrite());
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.cleanup === 'complete' && r.available), active);
    await receive(1, 'active-cancel.bin', bytes, '重试接收文件');
    assert.equal((await source(active)).targets.find(t => t.memberId === ids[1]).closure, 'none');
    check('active-cancel-keeps-directory-pending-real-writer-protection-and-healthy-target-independent');

    report.stage = 'actions-receiver-cancel';
    const receiverCancel = await send('receiver-cancel.bin', bytes);
    await controlNextWrite(pages[1], 'hold');
    await pages[1].bringToFront(); await receiveRow(1, 'receiver-cancel.bin').getByRole('button', { name: '接收文件', exact: true }).click();
    await pages[1].waitForFunction(() => window.__actionWrite.hits === 1);
    await receiveRow(1, 'receiver-cancel.bin').getByRole('button', { name: '取消接收', exact: true }).click();
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.cleanup === 'pending'), receiverCancel);
    assert.equal((await snapshot(pages[1])).protecting, 1);
    await receive(2, 'receiver-cancel.bin', bytes);
    await pages[1].evaluate(() => window.__releaseActionWrite());
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id && r.cleanup === 'complete'), receiverCancel);
    await receive(1, 'receiver-cancel.bin', bytes, '重试接收文件');
    check('receiver-cancel-keeps-pending-cleanup-then-explicit-selection-restores-content');

    report.stage = 'actions-write-failure';
    const failure = await send('one-peer-failure.bin', bytes);
    await controlNextWrite(pages[1], 'fail');
    await pages[1].bringToFront(); await receiveRow(1, 'one-peer-failure.bin').getByRole('button', { name: '接收文件', exact: true }).click();
    await pages[1].waitForFunction(id => window.__catalogOwner().fileReceiver.records().some(r => r.source.sourceId === id
      && r.state === 'failed' && r.cleanup === 'complete'), failure);
    report.failedWrite = await snapshot(pages[1]);
    const failed = report.failedWrite.received.find(r => r.source.sourceId === failure);
    assert.equal(failed.errorStage, 'receive-write'); assert.equal(failed.errorName, 'QuotaExceededError');
    assert.equal(await pages[1].evaluate(() => window.__actionWrite.hits), 1);
    await pages[1].screenshot({ path: path.join(out, 'receiver-write-failure.png'), fullPage: true });
    await receive(2, 'one-peer-failure.bin', bytes);
    const failureDelivered = (await source(failure)).targets.find(t => t.memberId === ids[2]);
    await targetAction('one-peer-failure.bin', ids[1], 'retry-file');
    await waitTarget(failure, ids[1], { notification: 'notified', retrying: false, content: 'idle' });
    await receive(1, 'one-peer-failure.bin', bytes);
    assert.deepEqual((await source(failure)).targets.find(t => t.memberId === ids[2]), failureDelivered);
    check('real-writer-failure-keeps-stage-other-target-delivery-and-explicit-retry-isolation');

    report.stage = 'actions-close-source';
    await holdNextCatalogAck(pages[1]);
    await pages[0].bringToFront(); await senderRow('active-cancel.bin').getByRole('button', { name: '关闭文件', exact: true }).click();
    await pages[1].waitForFunction(() => window.__actionAckGate.hits === 1);
    const closingSource = await source(active);
    assert.equal(closingSource.hasSource, false); assert.equal(closingSource.closing, true);
    assert.equal(await senderRow('active-cancel.bin').count(), 0);
    await pages[1].evaluate(() => window.__releaseActionAck());
    await pages[0].waitForFunction(id => !window.__catalogOwner().fileSender.get(id), active);
    for (const index of [1, 2, 3]) await unavailable(index, active);
    report.closedSource = { closingSource, ack: await pages[1].evaluate(() => window.__actionAckGate) };
    assert.equal(await pages[1].locator('[data-message-id]').evaluateAll((rows, id) => rows.filter(row => row.dataset.messageId === id).length, closedId), 0);
    check('whole-source-close-releases-File-before-ACK-removes-owner-and-withdraws-all-targets');

    await textRoundTrip('after-partial-failure');
    report.final = await Promise.all(pages.map(snapshot));
    for (const [index, page] of pages.entries()) {
      await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0 && window.__catalogOwner().requestActivity.size === 0);
      assert.equal((await snapshot(page)).pickerCalls, 0);
      await page.screenshot({ path: path.join(out, `actions-peer-${index}.png`), fullPage: true });
    }
  } catch (error) {
    report.failureSnapshots = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    report.browserItemsAtFailure = await Promise.all(downloadPages.map((_, index) => items(index).catch(() => null)));
    for (const [index, page] of pages.entries()) await page.screenshot({ path: path.join(out, `failure-peer-${index}.png`), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const page of pages) {
      await page.evaluate(() => { window.__releaseActionAck?.(); window.__releaseActionWrite?.(); }).catch(() => {});
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed'));
        report.cleanup.push(await page.evaluate(() => ({ reservedBytes: window.__catalogResources.usedBytes,
          protecting: window.__downloadProbe.beforeUnload.size, channels: window.__downloadProbe.channels.map(c => c.readyState),
          iframes: document.querySelectorAll('iframe').length })));
      } catch (error) { report.errors.push({ stage: 'actions-cleanup', message: error.message }); }
      await page.close();
    }
  }
}
