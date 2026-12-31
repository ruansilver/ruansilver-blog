import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';

// Fail one slice read of the retained File; retry, RTC, cleanup and system
// downloads still run through the production v5 owners.
export async function verifyFileSourceReadRecovery({ source, receiver, current, sourceHash,
  downloads, items, requests, report, stage, check, until, hashFile, out,
  sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed }) {
  stage('default:source-read-initial');
  const { messageId, offer } = current;
  const rowFor = (page, id) => page.locator('[data-message-id=' + JSON.stringify(id) + ']');
  const incoming = rowFor(receiver, messageId), outgoing = rowFor(source, 'file-source:' + offer.sourceId);
  const evidence = report.sourceReadRecovery = {
    boundary: 'One NotReadableError at the real retained File slice arrayBuffer. Native writer/SW cleanup and external Chrome system downloads remain real; sender retry is close/ACK then new add/ACK with no automatic content.',
  };
  async function remember(row, key) {
    await row.evaluate((element, key) => {
      (window.__downloadProbe.sourceReadRows ??= {})[key] = { element, time: element.querySelector('time')?.dateTime };
    }, key);
  }
  async function rowState(row, key) {
    return row.evaluate((element, key) => {
      const before = window.__downloadProbe.sourceReadRows[key];
      return { id: element.dataset.messageId, transferId: element.dataset.transferId,
        row: element === before.element, time: element.querySelector('time')?.dateTime === before.time,
        phase: element.dataset.filePhase, hint: element.querySelector('[data-file-hint]')?.textContent,
        receiverHints: [...element.querySelectorAll('[data-receiver-hint]')].map(hint => hint.textContent),
        actions: [...element.querySelectorAll('button[data-action]')].filter(button => !button.hidden).map(button => button.dataset.action) };
    }, key);
  }
  async function clean() {
    for (const page of [source, receiver]) {
      await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0
        && window.__catalogOwner().fileActivity.size === 0 && window.__catalogOwner().requestActivity.size === 0
        && window.__catalogResources.usedBytes === 32 * 1024
        && window.dispatchEvent(new Event('beforeunload', { cancelable: true })), null, { polling: 100 });
      assert.deepEqual(await page.evaluate(() => window.__downloadProbe.failures.filter(failure =>
        /cleanup|dispose|member-remove|source-close/.test(failure.stage))), []);
    }
  }
  async function textAck(mode) {
    const pages = [source, receiver];
    for (const [index, page] of pages.entries()) {
      const message = mode + '-text-' + index;
      await page.bringToFront(); await page.getByLabel('输入消息', { exact: true }).fill(message);
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await pages[1 - index].getByText(message, { exact: true }).waitFor();
      await page.waitForFunction(text => window.__catalogOwner().view.messages.some(item => item.text === text
        && item.textReceipt?.recipients.length === 1 && item.textReceipt.recipients.every(target => target.status === 'confirmed')), message, { polling: 100 });
      const receipt = await page.evaluate(text => window.__catalogOwner().view.messages.find(item => item.text === text).textReceipt, message);
      (report.textReceipts ??= []).push({ mode, index, message, receipt });
    }
  }
  async function observeWriter() {
    await receiver.evaluate(() => {
      const prototype = WritableStream.prototype, getWriter = prototype.getWriter;
      const state = window.__downloadProbe.sourceReadWriter = { captured: 0, releaseCalls: 0 };
      prototype.getWriter = function(...args) {
        prototype.getWriter = getWriter;
        const writer = Reflect.apply(getWriter, this, args); state.captured++;
        void writer.closed.then(() => { state.closed = true; state.closedAtMs = Date.now(); },
          error => { state.closedError = error.name; state.closedAtMs = Date.now(); });
        const release = writer.releaseLock;
        writer.releaseLock = function(...args) {
          writer.releaseLock = release; state.releaseCalls++;
          const value = Reflect.apply(release, this, args); state.releasedAtMs = Date.now(); return value;
        };
        return writer;
      };
    });
  }
  async function writerState(failed = false) {
    const writer = await receiver.evaluate(() => window.__downloadProbe.sourceReadWriter);
    assert.equal(writer.captured, 1); assert.equal(writer.releaseCalls, 1);
    assert.ok(writer.releasedAtMs >= writer.closedAtMs);
    if (failed) assert.equal(writer.closedError, 'AbortError');
    else { assert.equal(writer.closed, true); assert.equal(writer.closedError, undefined); }
    return writer;
  }
  const initial = await snapshots(), original = recordFor(initial, messageId);
  assert.equal(original.transferId, offer.transferId);
  assert.equal(original.state, 'delivered');
  const others = states => states.map(state => ({
    sources: state.sources.filter(item => item.sourceId !== offer.sourceId),
    received: state.received.filter(item => item.source.sourceId !== offer.sourceId),
    // RTC path observation can refresh independently of a completed transfer.
    // Keep full snapshots in evidence and compare all durable file fields.
    rows: state.rows.filter(item => item.file.sourceId !== offer.sourceId).map(({ id, file }) => {
      const { path, receivers, ...durable } = file;
      return { id, file: { ...durable, ...(receivers ? { receivers: receivers.map(({ path, ...target }) => target) } : {}) } };
    }),
  }));
  const otherSources = others(initial);
  const historical = initial[1].rows.filter(item => item.id !== messageId);
  for (const item of historical) await remember(rowFor(receiver, item.id), item.id);
  async function otherHistory() {
    const states = await snapshots(); assert.deepEqual(others(states), otherSources);
    const rows = [];
    for (const item of historical) {
      const state = await rowState(rowFor(receiver, item.id), item.id);
      assert.equal(state.row && state.time, true); rows.push(state);
    }
    return rows;
  }
  await remember(incoming, 'failed'); await remember(outgoing, 'sender');
  await clean();
  const completedBefore = await completed(), namesBefore = await readdir(downloads);
  const requestCount = requests.filter(url => !url.endsWith('/worker.js')).length;
  stage('default:source-read-failure');
  await observeWriter();
  await source.evaluate(({ name, sizeBytes }) => {
    const prototype = File.prototype, slice = prototype.slice, probe = window.__downloadProbe;
    probe.sourceReadFault = { reads: 0, restored: false };
    prototype.slice = function(...args) {
      const chunk = Reflect.apply(slice, this, args);
      if (this.name === name && this.size === sizeBytes) {
        prototype.slice = slice;
        const fault = probe.sourceReadFault;
        Object.assign(fault, { restored: prototype.slice === slice, name: this.name, sizeBytes: this.size,
          offset: args[0], end: args[1], chunkBytes: chunk.size });
        chunk.arrayBuffer = () => {
          fault.reads++; fault.errorName = 'NotReadableError';
          return Promise.reject(new DOMException('Injected one-shot source slice read failure', fault.errorName));
        };
      }
      return chunk;
    };
  }, offer);
  await receiver.bringToFront(); await incoming.getByRole('button', { name: '再次下载文件', exact: true }).click();
  const failedStates = await waitAttempt(messageId, original, 'failed');
  const failed = assertAttempt(failedStates, messageId, original.source, original, 'failed');
  const sender = await source.evaluate(() => ({ fault: window.__downloadProbe.sourceReadFault, failures: window.__downloadProbe.failures }));
  evidence.failed = { ...failed, sender, states: failedStates };
  assert.equal(sender.fault.reads, 1); assert.equal(sender.fault.restored, true);
  assert.equal(sender.fault.name, offer.name); assert.equal(sender.fault.sizeBytes, sourceHash.sizeBytes);
  assert.equal(sender.fault.offset, 0); assert.equal(sender.fault.end, sender.fault.chunkBytes);
  assert.ok(sender.fault.chunkBytes > 0 && sender.fault.chunkBytes <= sourceHash.sizeBytes);
  // v5 sender publishes per-target errors directly; console diagnostics are not its state API.
  assert.equal(failed.senderTarget.errorStage, 'source-read'); assert.equal(failed.senderTarget.errorName, 'NotReadableError');
  assert.equal(failed.record.errorStage, undefined); assert.equal(failed.record.errorName, undefined);
  assert.equal(failed.record.writtenBytes, 0);
  assert.equal(failedStates[1].binaryBytes, initial[1].binaryBytes);
  for (const [index, state] of failedStates.entries()) {
    const frames = state.frames.filter(frame => frame.transferId === failed.offer.transferId);
    const cancel = frames.filter(frame => frame.type === 'file-cancel');
    assert.equal(cancel.length, 1); assert.equal(cancel[0].reason, 'failed');
    assert.equal(cancel[0].direction, index === 0 ? 'sent' : 'received'); assert.equal(cancel[0].trusted, true);
    assert.ok(!frames.some(frame => ['file-end', 'file-delivered'].includes(frame.type)));
    assert.equal(state.transfers[failed.offer.transferId], undefined);
  }
  const click = await receiver.evaluate(() => window.__downloadProbe.clicks.at(-1));
  assert.deepEqual({ action: click.action, trusted: click.trusted, active: click.active }, { action: 'redownload-file', trusted: true, active: true });
  await clean(); const writer = await writerState(true);
  const rows = await Promise.all([rowState(outgoing, 'sender'), rowState(incoming, 'failed')]);
  for (const state of rows) assert.equal(state.row && state.time && state.phase === 'failed', true);
  assert.equal(rows[0].hint, '本机源文件读取失败，请重试；若仍失败，请重新选择文件发送');
  assert.deepEqual(rows[0].receiverHints, []);
  assert.equal(await outgoing.locator('details').count(), 0);
  assert.equal(await outgoing.locator('[data-file-hint]').isVisible(), true);
  assert.doesNotMatch(rows[1].hint, /源文件读取|不可读/);
  assert.ok(rows.every(state => state.actions.includes('retry-file')));
  const event = await until(() => report.downloadEvents?.find(event => event.url.includes(failed.register.token)));
  await until(() => report.downloadCompletions?.some(item => item.guid === event.guid && item.state === 'canceled'));
  assert.deepEqual(await completed(), completedBefore);
  const physicalTargets = await Promise.all((await readdir(downloads)).filter(name => !namesBefore.includes(name)).map(async name => ({
    name, ...await hashFile(path.join(downloads, name)),
  })));
  assert.deepEqual(physicalTargets, []);
  Object.assign(evidence.failed, { click, writer, rows, browserEvent: event, browserItems: await items(), physicalTargets, otherHistory: await otherHistory() });
  await receiver.screenshot({ path: path.join(out, 'product-source-read-failed.png') });
  await textAck('source-read-failed');
  check('product-source-read-once-zero-payload-local-cause-remote-generic-and-native-cleanup');

  stage('default:sender-source-read-retry-directory');
  const beforeRetry = await snapshots();
  await source.bringToFront(); await outgoing.getByRole('button', { name: '重新通知未完成的接收方', exact: true }).click();
  await source.waitForFunction(id => {
    const target = window.__catalogOwner().fileSender.get(id)?.targets[0];
    return target?.notification === 'notified' && target.content === 'idle' && !target.retrying;
  }, offer.sourceId, { polling: 100 });
  await receiver.waitForFunction(({ sourceId, sequence }) => window.__catalogOwner().fileReceiver.records().some(record =>
    record.source.sourceId === sourceId && record.source.sourceSequence > sequence && record.state === 'idle'),
  { sourceId: offer.sourceId, sequence: original.source.sourceSequence }, { polling: 100 });
  const available = await snapshots();
  const newRecord = available[1].received.find(record => record.source.sourceId === offer.sourceId);
  assert.ok(newRecord); assert.equal(newRecord.state, 'idle'); assert.equal(newRecord.cleanup, 'none');
  for (const key of ['intentId', 'request', 'transferId']) assert.equal(newRecord[key], undefined);
  const identity = newRecord.source;
  for (const key of sourceKeys.filter(key => key !== 'sourceSequence')) assert.equal(identity[key], original.source[key]);
  assert.ok(identity.sourceSequence > original.source.sourceSequence);
  assert.equal(newRecord.memberId, original.memberId);
  const newId = available[1].rows.find(row => row.file.sourceId === identity.sourceId && row.file.sourceSequence === identity.sourceSequence).id;
  assert.notEqual(newId, messageId);
  const freshRow = rowFor(receiver, newId); await remember(freshRow, 'recovered');
  assert.equal(await freshRow.getAttribute('data-file-phase'), 'available');
  const catalogFrames = beforeRetry.map((state, index) => available[index].frames.slice(state.frames.length));
  const close = catalogFrames[0].filter(frame => frame.type === 'file-source-close' && frame.direction === 'sent');
  const add = catalogFrames[0].filter(frame => frame.type === 'file-source-add' && frame.direction === 'sent');
  const acks = catalogFrames[0].filter(frame => frame.type === 'file-source-ack' && frame.direction === 'received');
  assert.equal(close.length, 1); assert.equal(add.length, 1); assert.equal(acks.length, 2);
  for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence']) assert.equal(close[0][key], original.source[key]);
  for (const key of sourceKeys) assert.equal(add[0][key], identity[key]);
  for (const [index, operation] of [close[0], add[0]].entries()) {
    assert.equal(acks[index].catalogSequence, operation.catalogSequence); assert.equal(acks[index].sourceGeneration, operation.sourceGeneration);
    assert.equal(acks[index].trusted, true);
    assert.ok(catalogFrames[1].some(frame => frame.type === operation.type && frame.direction === 'received'
      && frame.catalogSequence === operation.catalogSequence && frame.trusted));
  }
  assert.ok(catalogFrames[0].indexOf(acks[0]) < catalogFrames[0].indexOf(add[0]));
  for (let index = 0; index < 2; index++) {
    for (const key of ['counters', 'binaryBytes', 'transfers', 'downloads', 'iframes'])
      assert.deepEqual(available[index][key], beforeRetry[index][key], key);
    assert.ok(catalogFrames[index].every(frame => ['file-source-close', 'file-source-add', 'file-source-ack'].includes(frame.type)));
  }
  assert.equal(recordFor(available, messageId), undefined, 'Old owner record reclaimed; historical row remains');
  const oldRow = await rowState(incoming, 'failed');
  assert.equal(oldRow.row && oldRow.time && oldRow.phase === 'failed', true);
  assert.equal(oldRow.transferId, failed.offer.transferId); assert.deepEqual(oldRow.actions, ['close-file']);
  const senderClick = await source.evaluate(() => window.__downloadProbe.clicks.at(-1));
  assert.deepEqual({ action: senderClick.action, trusted: senderClick.trusted, active: senderClick.active }, { action: 'retry-file', trusted: true, active: true });
  assert.deepEqual(await completed(), completedBefore);
  assert.equal(requests.filter(url => !url.endsWith('/worker.js')).length, requestCount + 1);
  const senderRow = await rowState(outgoing, 'sender');
  assert.equal(senderRow.row && senderRow.time, true); assert.doesNotMatch(senderRow.hint, /源文件读取失败/);
  assert.deepEqual(senderRow.receiverHints, []);
  evidence.renotified = { identity, newRecord, newId, available, catalogFrames, close, add, acks, oldRow, senderRow, senderClick, otherHistory: await otherHistory() };
  await receiver.screenshot({ path: path.join(out, 'product-source-read-renotified.png') });
  check('product-sender-retry-close-ack-new-add-ack-new-row-and-zero-automatic-content');

  let previous = failed.record, latest;
  for (const action of ['accept-file', 'redownload-file']) {
    stage('default:source-read-recovered-' + action);
    const before = await completed(), beforeStates = await snapshots();
    await observeWriter(); await receiver.bringToFront();
    const button = freshRow.locator('[data-action="' + action + '"]');
    if (action === 'accept-file') await button.click(); else { await button.focus(); await button.press('Enter'); }
    const states = await waitAttempt(newId, previous);
    const attempt = assertAttempt(states, newId, identity, previous);
    for (const key of requestKeys) assert.equal(attempt.offer[key], attempt.request[key]);
    assert.ok(!beforeStates[1].downloads.some(item => item.token === attempt.register.token));
    const disk = await verifyDisk('default-source-read-' + action, attempt, before, sourceHash, action);
    assert.deepEqual(await completed(), [...before, disk.browserItem.id].sort());
    await clean();
    const writer = await writerState(), fresh = await rowState(freshRow, 'recovered'), sender = await rowState(outgoing, 'sender');
    assert.equal(fresh.row && fresh.time && fresh.phase === 'delivered', true);
    assert.equal(sender.row && sender.time && sender.phase === 'delivered', true);
    assert.doesNotMatch(fresh.hint + sender.hint, /读取失败|此次文件操作未完成/);
    assert.deepEqual(await rowState(incoming, 'failed'), oldRow);
    const detail = { action, ...attempt, ...disk, writer, fresh, sender, oldRow, otherHistory: await otherHistory() };
    (evidence.recovered ??= []).push(detail); latest = attempt.offer; previous = attempt.record;
    await receiver.screenshot({ path: path.join(out, 'product-source-read-' + action + '.png') });
    await textAck('source-read-' + action);
    check('product-source-read-' + action + '-new-identities-system-sha256-and-history-isolation');
  }
  await until(() => requests.filter(url => !url.endsWith('/worker.js')).length === requestCount + 3);
  assert.equal(await source.evaluate(() => window.__downloadProbe.sourceReadFault.reads), 1);
  const final = await snapshots();
  const hello = Object.fromEntries(['sender', 'recipient'].map((side, index) => {
    const request = final[index].frames.find(frame => frame.type === 'file-source-request' && frame.requestId === latest.requestId);
    return [side, { channelId: request.channelId, ...Object.fromEntries(['sent', 'received'].map(direction =>
      [direction, final[index].frames.find(frame => frame.type === 'file-hello' && frame.channelId === request.channelId && frame.direction === direction)])) }];
  }));
  return { ...current, messageId: newId, offer: latest, hello };
}
