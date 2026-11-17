import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';

// Keep the native File, RTC, SW sink and cleanup. Change one valid digest or
// reject one native writer close, then recover through the production button.
export async function verifyFileReceiveRecovery({ source, receiver, current, sourceHash, sourcePath,
  downloads, items, requests, report, stage, check, until, hashFile }) {
  const { hello } = current;
  let messageId = current.messageId, previousOffer = current.offer, identityOffer = current.offer;
  let incoming = receiver.locator('[data-message-id="' + messageId + '"]');
  let outgoing = source.locator('[data-message-id="file-source:' + previousOffer.sourceId + '"]');
  const completed = async () => (await items()).filter(item => item.state === 2).map(item => item.filePath).sort();
  const sourceFields = ['sourceId', 'sourceGeneration', 'sourceSlot', 'sourceRevision', 'name', 'sizeBytes', 'mediaType'];
  const sameSource = offer => { for (const field of sourceFields) assert.equal(offer[field], identityOffer[field]); };
  async function clean() {
    for (const page of [source, receiver]) {
      await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0
        && window.dispatchEvent(new Event('beforeunload', { cancelable: true })), null, { polling: 100 });
      assert.deepEqual(await page.evaluate(() => window.__downloadProbe.failures.filter(error =>
        /cleanup|dispose|member-remove|source-close/.test(error.stage))), []);
    }
  }
  const rememberRows = () => Promise.all([incoming, outgoing].map(row => row.evaluate(element => {
    window.__downloadProbe.receiveRecoveryRow = element;
    window.__downloadProbe.receiveRecoveryTime = element.querySelector('time')?.dateTime;
  })));
  await rememberRows();
  const rows = () => Promise.all([incoming, outgoing].map(row => row.evaluate(element => ({
    sameRow: element === window.__downloadProbe.receiveRecoveryRow,
    sameTime: element.querySelector('time')?.dateTime === window.__downloadProbe.receiveRecoveryTime,
    phase: element.dataset.filePhase, hint: element.querySelector('[data-file-hint]')?.textContent,
  }))));
  async function observation(frameStart) {
    const transferId = await incoming.getAttribute('data-transfer-id');
    return receiver.evaluate(({ transferId, frameStart }) => {
      const probe = window.__downloadProbe, frames = probe.frames.slice(frameStart);
      const offer = probe.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === transferId);
      return { offer, request: frames.find(frame => frame.type === 'file-source-request' && frame.direction === 'sent' && frame.requestId === offer?.requestId),
        frames: frames.filter(frame => frame.transferId === transferId), transfer: probe.transfers[transferId],
        failures: probe.failures.slice(probe.receiveRecoveryFailureStart), click: probe.clicks.at(-1), binaryBytes: probe.binaryBytes, fault: probe.receiveRecoveryFault };
    }, { transferId, frameStart });
  }
  function requestAttempt(value, previous, action) {
    sameSource(value.offer);
    if (action === 'accept-file') {
      assert.equal(value.offer.transferId, previous.transferId);
      assert.equal(value.request, undefined);
      for (const field of ['requestId', 'requestSequence', 'requestGeneration']) assert.equal(value.offer[field], null);
    } else {
      assert.notEqual(value.offer.transferId, previous.transferId);
      assert.notEqual(value.request.requestId, previous.requestId);
      assert.equal(value.request.requestGeneration, hello.recipient.sent.generation);
      if (previous.requestId != null) assert.ok(value.request.requestSequence > previous.requestSequence);
      for (const field of ['sourceId', 'requestId', 'requestSequence', 'requestGeneration']) assert.equal(value.offer[field], value.request[field]);
    }
    assert.deepEqual({ action: value.click.action, trusted: value.click.trusted, active: value.click.active },
      { action, trusted: true, active: true });
    assert.equal(value.transfer.receivedBytes, sourceHash.sizeBytes);
  }
  report.receiveRecovery = [];
  for (const [kind, errorName, hint] of [
    ['verify', 'DataError', '接收文件校验失败，请重试下载'],
    ['close', 'OperationError', '文件下载交付未完成，请重试下载并检查浏览器下载记录'],
  ]) {
    stage('default:receive-' + kind + '-failure');
    await clean();
    if (kind === 'close') {
      // A fresh ordinary offer has no requestActivity owner; its failure hint
      // must come from receiveFile itself. Its retry then uses requestActivity.
      const priorMessageId = messageId, priorSourceId = previousOffer.sourceId;
      await source.bringToFront();
      await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
      await source.getByRole('button', { name: '发送', exact: true }).click();
      const offered = receiver.locator('[data-direction=receive][data-file-phase=offered]').last();
      await offered.waitFor(); messageId = await offered.getAttribute('data-message-id');
      assert.notEqual(messageId, priorMessageId);
      incoming = receiver.locator('[data-message-id="' + messageId + '"]');
      const transferId = await incoming.getAttribute('data-transfer-id');
      previousOffer = await receiver.evaluate(id => window.__downloadProbe.frames.find(frame =>
        frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === id), transferId);
      assert.notEqual(previousOffer.sourceId, priorSourceId);
      for (const field of ['requestId', 'requestSequence', 'requestGeneration']) assert.equal(previousOffer[field], null);
      assert.equal(previousOffer.sizeBytes, sourceHash.sizeBytes);
      identityOffer = previousOffer;
      outgoing = source.locator('[data-message-id="file-source:' + previousOffer.sourceId + '"]');
      await rememberRows();
    }
    for (const page of [source, receiver]) await page.evaluate(() => {
      window.__downloadProbe.receiveRecoveryFailureStart = window.__downloadProbe.failures.length;
    });
    const namesBefore = await readdir(downloads), browserBefore = await items();
    const frameStart = await receiver.evaluate(() => window.__downloadProbe.frames.length);
    const binaryBefore = await receiver.evaluate(() => window.__downloadProbe.binaryBytes);
    const requestStart = requests.length;
    await receiver.evaluate(({ kind, sizeBytes }) => {
      const probe = window.__downloadProbe, prototype = WritableStreamDefaultWriter.prototype;
      const write = prototype.write, close = prototype.close, writers = new WeakMap();
      const fault = probe.receiveRecoveryFault = { kind, writtenBytes: 0, closeCalls: 0, refusals: 0, writeRestored: false };
      prototype.write = function(chunk) {
        const operation = Reflect.apply(write, this, [chunk]);
        if (!(chunk instanceof Uint8Array) || !chunk.byteLength) return operation;
        const writer = this;
        return operation.then(result => {
          writers.set(writer, (writers.get(writer) ?? 0) + chunk.byteLength);
          fault.writtenBytes += chunk.byteLength;
          if (fault.writtenBytes === sizeBytes) {
            prototype.write = write; fault.writeRestored = prototype.write === write;
          }
          return result;
        });
      };
      if (kind === 'close') prototype.close = function(...args) {
        if (writers.get(this) === sizeBytes) {
          prototype.close = close; fault.closeRestored = prototype.close === close;
          fault.closeCalls++; fault.refusals++; fault.errorName = 'OperationError';
          return Promise.reject(new DOMException('Injected one-shot receiver writer close failure', fault.errorName));
        }
        return Reflect.apply(close, this, args);
      };
    }, { kind, sizeBytes: sourceHash.sizeBytes });
    if (kind === 'verify') await source.evaluate(identity => {
      const probe = window.__downloadProbe;
      const channel = probe.channels.filter(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open').at(-1);
      const send = channel.send;
      const fault = probe.receiveVerifyFault = { mutations: 0, restored: false };
      channel.send = function(data) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        const offer = frame && probe.frames.find(offer => offer.type === 'file-offer' && offer.direction === 'sent'
          && offer.transferId === frame.transferId && offer.sourceId === identity.sourceId && offer.sourceGeneration === identity.sourceGeneration);
        if (frame?.type === 'file-end' && offer) {
          channel.send = send; fault.restored = channel.send === send; fault.mutations++;
          fault.original = frame;
          fault.changed = { ...frame, sha256: (frame.sha256[0] === '0' ? '1' : '0') + frame.sha256.slice(1) };
          return Reflect.apply(send, this, [JSON.stringify(fault.changed)]);
        }
        return Reflect.apply(send, this, [data]);
      };
    }, previousOffer);
    const failureAction = kind === 'close' ? 'accept-file' : 'redownload-file';
    await receiver.bringToFront(); await incoming.locator('[data-action=' + failureAction + ']').click();
    for (const [page, row] of [[receiver, incoming], [source, outgoing]]) {
      await page.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'failed',
        await row.getAttribute('data-message-id'), { polling: 100 });
      const retry = row.getByRole('button', { name: '重试文件', exact: true });
      await retry.waitFor(); await until(() => retry.isEnabled());
    }
    await clean();
    const failed = await observation(frameStart);
    const remote = await source.evaluate(transferId => ({ failures: window.__downloadProbe.failures.slice(window.__downloadProbe.receiveRecoveryFailureStart),
      frames: window.__downloadProbe.frames.filter(frame => frame.transferId === transferId),
      digestMutation: window.__downloadProbe.receiveVerifyFault }), failed.offer.transferId);
    // Content-Length may let Chrome finish before application verification or
    // close fails. Record its real outcome and bytes without assuming absence.
    const newBrowserItems = await until(async () => {
      const added = (await items()).filter(item => !browserBefore.some(old => old.filePath === item.filePath));
      return added.length > 0 && added.every(item => item.state !== 0) ? added : false;
    });
    const physicalTargets = await Promise.all((await readdir(downloads)).filter(name => !namesBefore.includes(name)).map(async name => {
      try { return { name, ...await hashFile(path.join(downloads, name)) }; }
      catch (error) { return { name, observationError: error.code }; }
    }));
    const failedRows = await rows();
    const evidence = { kind, failed, remote, rows: failedRows, browserBefore, newBrowserItems, browserAfter: await items(), physicalTargets,
      downloadRequests: requests.slice(requestStart),
      scope: 'One valid end digest mutation or one native writer.close OperationError. Original File/RTC/SW, all bytes written and canonical cleanup. Browser/physical observations are independent of missing application delivery.' };
    report.receiveRecovery.push(evidence);
    requestAttempt(failed, previousOffer, failureAction);
    assert.equal(failed.binaryBytes - binaryBefore, sourceHash.sizeBytes);
    assert.equal(failed.fault.writtenBytes, sourceHash.sizeBytes); assert.equal(failed.fault.writeRestored, true);
    assert.ok(failed.failures.some(error => error.stage === 'receive-' + kind && error.name === errorName));
    assert.ok(!failed.frames.some(frame => frame.type === 'file-delivered'));
    assert.ok(failed.frames.some(frame => frame.type === 'file-cancel' && frame.direction === 'sent' && frame.reason === 'failed'));
    assert.ok(remote.frames.some(frame => frame.type === 'file-cancel' && frame.direction === 'received' && frame.reason === 'failed' && frame.trusted));
    if (kind === 'verify') {
      assert.equal(remote.digestMutation.mutations, 1); assert.equal(remote.digestMutation.restored, true);
      assert.equal(remote.digestMutation.original.sha256, sourceHash.sha256);
      assert.match(remote.digestMutation.changed.sha256, /^[a-f0-9]{64}$/);
      assert.notEqual(remote.digestMutation.changed.sha256, sourceHash.sha256);
    } else {
      assert.equal(failed.fault.closeCalls, 1); assert.equal(failed.fault.refusals, 1); assert.equal(failed.fault.closeRestored, true);
    }
    for (const value of failedRows) assert.equal(value.sameRow && value.sameTime && value.phase === 'failed', true);
    assert.equal(failedRows[0].hint, hint);
    assert.doesNotMatch(failedRows[1].hint, /校验失败|交付未完成|写入失败|源文件读取失败/);
    check('product-receive-' + kind + '-local-stage-original-cleanup-and-physical-outcome', evidence);

    stage('default:receive-' + kind + '-production-retry');
    const completedBeforeRetry = await completed();
    const retryFrameStart = await receiver.evaluate(() => window.__downloadProbe.frames.length);
    await receiver.bringToFront(); await incoming.getByRole('button', { name: '重试文件', exact: true }).click();
    for (const [page, row] of [[receiver, incoming], [source, outgoing]]) await page.waitForFunction(id =>
      document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'delivered',
    await row.getAttribute('data-message-id'), { polling: 100 });
    await clean();
    const recovered = await observation(retryFrameStart);
    requestAttempt(recovered, failed.offer, 'retry-file');
    assert.ok(recovered.frames.some(frame => frame.type === 'file-delivered' && frame.direction === 'sent'));
    const recoveredRows = await rows();
    for (const value of recoveredRows) {
      assert.equal(value.sameRow && value.sameTime && value.phase === 'delivered', true);
      assert.doesNotMatch(value.hint, /校验失败|交付未完成|写入失败|此次文件操作未完成/);
    }
    const browserItem = await until(async () => (await items()).find(item => item.state === 2 && !completedBeforeRetry.includes(item.filePath)), 60000);
    assert.equal(path.dirname(browserItem.filePath), downloads);
    const target = await hashFile(browserItem.filePath); assert.deepEqual(target, sourceHash);
    assert.deepEqual(await completed(), [...completedBeforeRetry, browserItem.filePath].sort());
    const download = { mode: 'default-receive-' + kind + '-retry', source: sourceHash, target, browserItem,
      ...recovered, rows: recoveredRows };
    report.downloads.push(download); evidence.recovered = download;
    check('product-receive-' + kind + '-trusted-retry-new-attempt-and-system-sha256', download);
    previousOffer = recovered.offer;
  }
  return { ...current, messageId, offer: previousOffer };
}
