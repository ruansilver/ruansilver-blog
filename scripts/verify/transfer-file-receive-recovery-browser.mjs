import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';

// Change one valid end digest or reject one real writer close. File reads,
// RTC bytes, SW cleanup and the production retry remain native v5 operations.
export async function verifyFileReceiveRecovery({ source, receiver, current, sourceHash, sourcePath,
  downloads, items, requests, report, stage, check, until, hashFile, out,
  sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed }) {
  stage('default:receive-recovery-initial');
  const rowFor = (page, id) => page.locator('[data-message-id=' + JSON.stringify(id) + ']');
  let messageId = current.messageId, identity = current.offer, previousOffer = current.offer;
  report.receiveRecovery = [];
  async function remember(row, key) {
    await row.evaluate((element, key) => {
      (window.__downloadProbe.receiveRecoveryRows ??= {})[key] = { element, time: element.querySelector('time')?.dateTime };
    }, key);
  }
  async function rowState(row, key) {
    return row.evaluate((element, key) => {
      const before = window.__downloadProbe.receiveRecoveryRows[key];
      return { id: element.dataset.messageId, transferId: element.dataset.transferId,
        row: element === before.element, time: element.querySelector('time')?.dateTime === before.time,
        phase: element.dataset.filePhase, hint: element.querySelector('[data-file-hint]')?.textContent,
        receiverHints: [...element.querySelectorAll('[data-receiver-hint]')].map(item => item.textContent) };
    }, key);
  }
  async function clean() {
    for (const page of [source, receiver]) {
      await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0
        && window.__catalogOwner().fileActivity.size === 0 && window.__catalogOwner().requestActivity.size === 0
        && window.__catalogResources.usedBytes === 32 * 1024
        && window.dispatchEvent(new Event('beforeunload', { cancelable: true })), null, { polling: 100 });
      assert.deepEqual(await page.evaluate(() => window.__downloadProbe.failures.filter(error =>
        /cleanup|dispose|member-remove|source-close/.test(error.stage))), []);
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
  async function observeWriter(kind) {
    await receiver.evaluate(({ kind, sizeBytes }) => {
      const prototype = WritableStream.prototype, getWriter = prototype.getWriter;
      const fault = window.__downloadProbe.receiveRecoveryWriter = {
        kind, captured: 0, writtenBytes: 0, closeCalls: 0, refusals: 0, releaseCalls: 0,
      };
      prototype.getWriter = function(...args) {
        prototype.getWriter = getWriter; fault.getWriterRestored = prototype.getWriter === getWriter;
        const writer = Reflect.apply(getWriter, this, args); fault.captured++;
        void writer.closed.then(() => { fault.closed = true; fault.closedAtMs = Date.now(); },
          error => { fault.closedError = error.name; fault.closedAtMs = Date.now(); });
        const write = writer.write, close = writer.close, release = writer.releaseLock;
        writer.write = function(chunk) {
          const operation = Reflect.apply(write, this, [chunk]);
          return operation.then(result => {
            if (chunk instanceof Uint8Array) fault.writtenBytes += chunk.byteLength;
            if (fault.writtenBytes === sizeBytes) { writer.write = write; fault.writeRestored = writer.write === write; }
            return result;
          });
        };
        writer.close = function(...args) {
          writer.close = close; fault.closeRestored = writer.close === close; fault.closeCalls++;
          if (kind === 'close' && fault.writtenBytes === sizeBytes) {
            fault.refusals++; fault.errorName = 'OperationError';
            return Promise.reject(new DOMException('Injected one-shot receiver writer close failure', fault.errorName));
          }
          return Reflect.apply(close, this, args);
        };
        writer.releaseLock = function(...args) {
          writer.releaseLock = release; fault.releaseCalls++;
          const result = Reflect.apply(release, this, args); fault.releasedAtMs = Date.now(); return result;
        };
        return writer;
      };
    }, { kind, sizeBytes: sourceHash.sizeBytes });
  }
  async function writerState(failed) {
    const writer = await receiver.evaluate(() => window.__downloadProbe.receiveRecoveryWriter);
    assert.equal(writer.captured, 1); assert.equal(writer.getWriterRestored, true);
    assert.equal(writer.writtenBytes, sourceHash.sizeBytes); assert.equal(writer.writeRestored, true);
    assert.equal(writer.releaseCalls, 1); assert.ok(writer.releasedAtMs >= writer.closedAtMs);
    if (failed) { assert.equal(writer.closedError, 'AbortError'); assert.equal(writer.closed, undefined); }
    else { assert.equal(writer.closed, true); assert.equal(writer.closedError, undefined); }
    return writer;
  }
  const durable = file => {
    const { path, receivers, ...rest } = file;
    return { ...rest, ...(receivers ? { receivers: receivers.map(({ path, ...target }) => target) } : {}) };
  };
  await clean();
  const initial = await snapshots();
  assert.equal(recordFor(initial, messageId).transferId, previousOffer.transferId);
  assert.equal(recordFor(initial, messageId).state, 'delivered');
  for (const [kind, errorName, hint] of [
    ['verify', 'DataError', '接收文件校验失败，请重试下载'],
    ['close', 'OperationError', '文件下载交付未完成，请重试下载并检查浏览器下载记录'],
  ]) {
    const evidence = { kind, boundary: 'One valid file-end digest mutation or one writer.close rejection after all native writes. Application delivery, browser completion and physical bytes are independent observations.' };
    report.receiveRecovery.push(evidence);
    stage('default:receive-' + kind + '-initial');
    if (kind === 'close') {
      const before = await snapshots(), priorMessageId = messageId, priorSourceId = identity.sourceId;
      const completedBefore = await completed(), requestCount = requests.length;
      await source.bringToFront(); await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
      await source.getByRole('button', { name: '发送', exact: true }).click();
      const available = receiver.locator('[data-direction=receive][data-file-phase=available]').last();
      await available.waitFor(); messageId = await available.getAttribute('data-message-id');
      await source.waitForFunction(() => Array.from(window.__catalogOwner().fileSources.keys()).every(id =>
        window.__catalogOwner().fileSender.get(id).targets.every(target => target.notification === 'notified')), null, { polling: 100 });
      const states = await snapshots(), record = recordFor(states, messageId); identity = record.source;
      assert.notEqual(messageId, priorMessageId); assert.notEqual(identity.sourceId, priorSourceId);
      assert.equal(record.state, 'idle'); assert.equal(record.cleanup, 'none'); assert.equal(record.available, true);
      for (const key of ['intentId', 'request', 'transferId']) assert.equal(record[key], undefined);
      assert.equal(identity.sizeBytes, sourceHash.sizeBytes);
      const frames = states.map((state, index) => state.frames.slice(before[index].frames.length));
      const add = frames[0].filter(frame => frame.type === 'file-source-add' && frame.direction === 'sent');
      const ack = frames[0].filter(frame => frame.type === 'file-source-ack' && frame.direction === 'received');
      assert.equal(add.length, 1); assert.equal(ack.length, 1);
      for (const key of sourceKeys) assert.equal(add[0][key], identity[key], key);
      assert.equal(ack[0].catalogSequence, add[0].catalogSequence); assert.equal(ack[0].sourceGeneration, identity.sourceGeneration);
      assert.equal(ack[0].trusted, true);
      assert.ok(frames[1].some(frame => frame.type === 'file-source-add' && frame.catalogSequence === add[0].catalogSequence && frame.direction === 'received' && frame.trusted));
      for (let index = 0; index < 2; index++) {
        for (const key of ['counters', 'binaryBytes', 'transfers', 'downloads', 'iframes']) assert.deepEqual(states[index][key], before[index][key], key);
        assert.ok(frames[index].every(frame => ['file-source-add', 'file-source-ack'].includes(frame.type)));
      }
      assert.equal(requests.length, requestCount); assert.deepEqual(await completed(), completedBefore);
      evidence.catalog = { before, states, record, frames, add, ack };
      check('product-receive-close-new-catalog-ack-and-zero-content-before-first-request');
    }
    const incoming = rowFor(receiver, messageId), outgoing = rowFor(source, 'file-source:' + identity.sourceId);
    await remember(incoming, kind); await remember(outgoing, kind);
    const before = await snapshots(), previous = recordFor(before, messageId);
    const others = states => states.map(state => ({
      sources: state.sources.filter(item => item.sourceId !== identity.sourceId),
      received: state.received.filter(item => item.source.sourceId !== identity.sourceId),
      rows: state.rows.filter(item => item.file.sourceId !== identity.sourceId).map(({ id, file }) => ({ id, file: durable(file) })),
    }));
    const otherSources = others(before);
    const historical = before.map(state => state.rows.filter(item => item.file.sourceId !== identity.sourceId));
    for (const [index, page] of [source, receiver].entries())
      for (const item of historical[index]) await remember(rowFor(page, item.id), item.id);
    async function otherHistory() {
      assert.deepEqual(others(await snapshots()), otherSources);
      const result = [];
      for (const [index, page] of [source, receiver].entries()) for (const item of historical[index]) {
        const row = await rowState(rowFor(page, item.id), item.id); assert.equal(row.row && row.time, true); result.push(row);
      }
      return result;
    }
    const namesBefore = await readdir(downloads), browserBefore = await items(), requestStart = requests.length;
    for (const page of [source, receiver]) await page.evaluate(() => {
      window.__downloadProbe.receiveRecoveryFailureStart = window.__downloadProbe.failures.length;
    });
    stage('default:receive-' + kind + '-failure');
    await observeWriter(kind);
    if (kind === 'verify') await source.evaluate(({ identity, sourceKeys }) => {
      const probe = window.__downloadProbe;
      const channel = probe.channels.filter(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open').at(-1);
      const send = channel.send;
      const fault = probe.receiveVerifyFault = { mutations: 0, restored: false };
      channel.send = function(data) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        const offer = frame && probe.frames.find(offer => offer.type === 'file-offer' && offer.direction === 'sent'
          && offer.transferId === frame.transferId && sourceKeys.every(key => offer[key] === identity[key]));
        if (frame?.type === 'file-end' && offer) {
          channel.send = send; fault.restored = channel.send === send; fault.mutations++; fault.original = frame;
          fault.changed = { ...frame, sha256: (frame.sha256[0] === '0' ? '1' : '0') + frame.sha256.slice(1) };
          return Reflect.apply(send, this, [JSON.stringify(fault.changed)]);
        }
        return Reflect.apply(send, this, [data]);
      };
    }, { identity, sourceKeys });
    const failureAction = kind === 'close' ? 'accept-file' : 'redownload-file';
    await receiver.bringToFront(); await incoming.locator('[data-action=' + failureAction + ']').click();
    const failedStates = await waitAttempt(messageId, previous, 'failed');
    const failed = assertAttempt(failedStates, messageId, identity, previous.request ? previous : undefined, 'failed');
    const remote = await source.evaluate(() => ({ failures: window.__downloadProbe.failures.slice(window.__downloadProbe.receiveRecoveryFailureStart),
      digestMutation: window.__downloadProbe.receiveVerifyFault }));
    evidence.failed = { ...failed, states: failedStates, remote };
    for (const key of requestKeys) assert.equal(failed.offer[key], failed.request[key], key);
    assert.equal(failed.record.errorStage, 'receive-' + kind); assert.equal(failed.record.errorName, errorName);
    assert.equal(failed.senderTarget.errorStage, undefined); assert.equal(failed.senderTarget.errorName, undefined);
    assert.equal(failed.record.writtenBytes, sourceHash.sizeBytes);
    assert.equal(failedStates[1].binaryBytes - before[1].binaryBytes, sourceHash.sizeBytes);
    assert.equal(failedStates[0].transfers[failed.offer.transferId].sentBytes, sourceHash.sizeBytes);
    assert.equal(failedStates[1].transfers[failed.offer.transferId].receivedBytes, sourceHash.sizeBytes);
    assert.ok(!before[1].downloads.some(item => item.token === failed.register.token));
    for (const [index, state] of failedStates.entries()) {
      const frames = state.frames.filter(frame => frame.transferId === failed.offer.transferId);
      const cancel = frames.filter(frame => frame.type === 'file-cancel');
      assert.equal(cancel.length, 1); assert.equal(cancel[0].reason, 'failed'); assert.equal(cancel[0].trusted, true);
      assert.equal(cancel[0].direction, index === 0 ? 'received' : 'sent');
      assert.ok(!frames.some(frame => frame.type === 'file-delivered'));
      assert.equal(frames.filter(frame => frame.type === 'file-end').length, 1);
    }
    const click = await receiver.evaluate(() => window.__downloadProbe.clicks.at(-1));
    assert.deepEqual({ action: click.action, trusted: click.trusted, active: click.active }, { action: failureAction, trusted: true, active: true });
    await clean(); const writer = await writerState(true);
    if (kind === 'verify') {
      assert.equal(remote.digestMutation.mutations, 1); assert.equal(remote.digestMutation.restored, true);
      assert.equal(remote.digestMutation.original.sha256, sourceHash.sha256);
      assert.match(remote.digestMutation.changed.sha256, /^[a-f0-9]{64}$/);
      assert.notEqual(remote.digestMutation.changed.sha256[0], sourceHash.sha256[0]);
      assert.equal(remote.digestMutation.changed.sha256.slice(1), sourceHash.sha256.slice(1));
      assert.deepEqual({ ...remote.digestMutation.changed, sha256: sourceHash.sha256 }, remote.digestMutation.original);
      assert.equal(writer.closeCalls, 0); assert.equal(writer.refusals, 0);
    } else {
      assert.equal(writer.closeCalls, 1); assert.equal(writer.refusals, 1); assert.equal(writer.closeRestored, true);
    }
    const rows = await Promise.all([rowState(incoming, kind), rowState(outgoing, kind)]);
    for (const row of rows) assert.equal(row.row && row.time && row.phase === 'failed', true);
    assert.equal(rows[0].hint, hint);
    assert.equal(rows[1].hint, '对方接收未完成，请对方查看此文件的提示后重试');
    assert.deepEqual(rows[1].receiverHints, []);
    assert.doesNotMatch(rows[1].hint, /校验失败|交付未完成|写入失败|源文件读取失败/);
    assert.equal(await incoming.getByRole('button', { name: '重试接收文件', exact: true }).isEnabled(), true);
    // Content-Length can complete Chrome's download before the application rejects
    // the digest/close. Record the actual terminal result without inventing delivery.
    const event = await until(() => report.downloadEvents?.find(event => event.url.includes(failed.register.token)));
    const completion = await until(() => report.downloadCompletions?.find(item => item.guid === event.guid && item.state !== 'inProgress'));
    const browserItems = await until(async () => {
      const added = (await items()).filter(item => item.url.includes(failed.register.token));
      return added.length && added.every(item => item.state !== 0) ? added : false;
    });
    const physicalTargets = await Promise.all((await readdir(downloads)).filter(name => !namesBefore.includes(name)).map(async name => ({ name, ...await hashFile(path.join(downloads, name)) })));
    for (const item of browserItems.filter(item => item.state === 2)) {
      assert.equal(path.dirname(item.filePath), downloads); assert.deepEqual(await hashFile(item.filePath), sourceHash);
    }
    await until(() => requests.slice(requestStart).some(url => url.includes(failed.register.token)));
    Object.assign(evidence.failed, { writer, rows, click, browserBefore, browserEvent: event, completion, browserItems, physicalTargets,
      downloadRequests: requests.slice(requestStart), otherHistory: await otherHistory() });
    await receiver.screenshot({ path: path.join(out, 'product-receive-' + kind + '-failed.png') });
    await textAck('receive-' + kind + '-failed');
    check('product-receive-' + kind + '-local-stage-original-cleanup-and-physical-outcome');

    stage('default:receive-' + kind + '-production-retry');
    const beforeRetry = await completed();
    await observeWriter('retry'); await receiver.bringToFront();
    await incoming.getByRole('button', { name: '重试接收文件', exact: true }).click();
    const states = await waitAttempt(messageId, failed.record);
    const recovered = assertAttempt(states, messageId, identity, failed.record);
    assert.notEqual(recovered.register.token, failed.register.token);
    const disk = await verifyDisk('default-receive-' + kind + '-retry', recovered, beforeRetry, sourceHash, 'retry-file');
    assert.deepEqual(await completed(), [...beforeRetry, disk.browserItem.id].sort());
    await clean(); const recoveredWriter = await writerState(false);
    assert.equal(recoveredWriter.closeCalls, 1); assert.equal(recoveredWriter.refusals, 0);
    const recoveredRows = await Promise.all([rowState(incoming, kind), rowState(outgoing, kind)]);
    for (const row of recoveredRows) {
      assert.equal(row.row && row.time && row.phase === 'delivered', true);
      assert.doesNotMatch([row.hint, ...row.receiverHints].join(' '), /校验失败|交付未完成|写入失败|此次文件操作未完成|接收未完成/);
    }
    assert.equal(recovered.record.errorName, undefined); assert.equal(recovered.record.errorStage, undefined);
    assert.equal(states[1].iframes, before[1].iframes, 'Retry reuses the released download slot');
    evidence.recovered = { ...recovered, ...disk, states, writer: recoveredWriter, rows: recoveredRows, otherHistory: await otherHistory() };
    await receiver.screenshot({ path: path.join(out, 'product-receive-' + kind + '-recovered.png') });
    await textAck('receive-' + kind + '-recovered');
    check('product-receive-' + kind + '-trusted-retry-new-attempt-and-system-sha256');
    previousOffer = recovered.offer;
  }
  return { ...current, messageId, offer: previousOffer };
}
