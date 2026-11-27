import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';

// Fail exactly one slice read of the real retained File. All retries, cleanup,
// RTC traffic and system downloads continue through the production owners.
export async function verifyFileSourceReadRecovery({ source, receiver, current, sourceHash,
  downloads, items, requests, report, stage, check, until, hashFile }) {
  const { messageId, offer, hello } = current;
  const incoming = receiver.locator('[data-message-id="' + messageId + '"]');
  const outgoing = source.locator('[data-message-id="file-source:' + offer.sourceId + '"]');
  const completed = async () => (await items()).filter(item => item.state === 2).map(item => item.filePath).sort();
  const sameSource = value => {
    for (const field of ['sourceId', 'sourceGeneration', 'sourceSlot', 'sourceRevision', 'name', 'sizeBytes', 'mediaType']) {
      assert.equal(value[field], offer[field]);
    }
  };
  async function clean() {
    for (const page of [source, receiver]) {
      await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0
        && window.dispatchEvent(new Event('beforeunload', { cancelable: true })), null, { polling: 100 });
      assert.deepEqual(await page.evaluate(() => window.__downloadProbe.failures.filter(failure =>
        /cleanup|dispose|member-remove|source-close/.test(failure.stage))), []);
    }
  }
  for (const row of [outgoing, incoming]) await row.evaluate(element => {
    window.__downloadProbe.sourceReadRow = element;
    window.__downloadProbe.sourceReadTime = element.querySelector('time')?.dateTime;
  });
  const stable = () => Promise.all([outgoing, incoming].map(row => row.evaluate(element => ({
    row: element === window.__downloadProbe.sourceReadRow,
    time: element.querySelector('time')?.dateTime === window.__downloadProbe.sourceReadTime,
    phase: element.dataset.filePhase, hint: element.querySelector('[data-file-hint]')?.textContent,
    receiverHints: [...element.querySelectorAll('[data-receiver-hint]')].map(hint => hint.textContent),
    actions: [...element.querySelectorAll('button[data-action]')].filter(button => !button.hidden).map(button => button.dataset.action),
  }))));
  await clean();
  const completedBefore = await completed(), namesBefore = await readdir(downloads);
  const requestCount = requests.filter(url => !url.endsWith('/worker.js')).length;
  const binaryBefore = await receiver.evaluate(() => window.__downloadProbe.binaryBytes);
  const frameStart = await receiver.evaluate(() => window.__downloadProbe.frames.length);
  stage('default:source-read-failure');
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
  await receiver.bringToFront(); await incoming.locator('[data-action=redownload-file]').click();
  for (const [page, row] of [[source, outgoing], [receiver, incoming]]) {
    await page.waitForFunction(id => document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'failed',
      await row.getAttribute('data-message-id'), { polling: 100 });
  }
  for (const row of [outgoing, incoming]) {
    const retry = row.locator('[data-action=retry-file]'); await retry.waitFor(); await until(() => retry.isEnabled());
  }
  await clean();
  const failedTransferId = await incoming.getAttribute('data-transfer-id');
  const failed = await receiver.evaluate(({ transferId, frameStart }) => {
    const probe = window.__downloadProbe, frames = probe.frames.slice(frameStart);
    const offer = frames.find(frame => frame.direction === 'received' && frame.type === 'file-offer' && frame.transferId === transferId);
    return { offer, request: frames.find(frame => frame.direction === 'sent' && frame.type === 'file-source-request' && frame.requestId === offer?.requestId),
      frames, failures: probe.failures, click: probe.clicks.at(-1), binaryBytes: probe.binaryBytes };
  }, { transferId: failedTransferId, frameStart });
  const sender = await source.evaluate(transferId => ({ fault: window.__downloadProbe.sourceReadFault,
    failures: window.__downloadProbe.failures, frames: window.__downloadProbe.frames.filter(frame => frame.transferId === transferId) }), failedTransferId);
  sameSource(failed.offer); assert.notEqual(failed.offer.transferId, offer.transferId);
  for (const field of ['sourceId', 'requestId', 'requestSequence', 'requestGeneration']) assert.equal(failed.offer[field], failed.request[field]);
  assert.equal(failed.request.requestGeneration, hello.recipient.sent.generation);
  assert.notEqual(failed.request.requestId, offer.requestId); assert.ok(failed.request.requestSequence > offer.requestSequence);
  assert.deepEqual({ action: failed.click.action, trusted: failed.click.trusted, active: failed.click.active },
    { action: 'redownload-file', trusted: true, active: true });
  assert.equal(sender.fault.reads, 1); assert.equal(sender.fault.restored, true);
  assert.equal(sender.fault.name, offer.name); assert.equal(sender.fault.sizeBytes, sourceHash.sizeBytes);
  assert.ok(sender.failures.some(error => error.stage === 'source-read' && error.name === 'NotReadableError'));
  assert.ok(sender.frames.some(frame => frame.type === 'file-cancel' && frame.direction === 'sent' && frame.reason === 'failed'));
  assert.ok(failed.frames.some(frame => frame.type === 'file-cancel' && frame.direction === 'received' && frame.reason === 'failed' && frame.trusted));
  assert.ok(!failed.frames.some(frame => ['file-end', 'file-delivered'].includes(frame.type)));
  assert.ok(!failed.failures.some(error => error.stage === 'source-read'));
  const failedRows = await stable();
  for (const row of failedRows) assert.equal(row.row && row.time && row.phase === 'failed', true);
  assert.equal(failedRows[0].hint, '有接收方未完成，请展开接收详情查看提示');
  assert.deepEqual(failedRows[0].receiverHints, ['本机源文件读取失败，请重试；若仍失败，请重新选择文件发送']);
  assert.doesNotMatch(failedRows[1].hint, /源文件读取|不可读/);
  assert.ok(failedRows.every(row => row.actions.includes('retry-file')));
  assert.equal(failed.binaryBytes, binaryBefore); assert.deepEqual(await completed(), completedBefore);
  const browserItems = await items();
  const physicalTargets = await Promise.all((await readdir(downloads)).filter(name => !namesBefore.includes(name)).map(async name => ({
    name, ...await hashFile(path.join(downloads, name)),
  })));
  report.sourceReadRecovery = { failed, sender, rows: failedRows, completedBefore, browserItems, physicalTargets,
    boundary: 'One NotReadableError from a real retained File slice arrayBuffer; slice restored before rejection. Remote receives only generic failed, with no inferred source-read cause. Original production cleanup and SW retained.' };
  check('product-source-read-known-local-feedback-generic-remote-and-original-cleanup', report.sourceReadRecovery);

  stage('default:sender-production-retry');
  const beforeSenderRetry = await completed();
  const retryFrameStart = await receiver.evaluate(() => window.__downloadProbe.frames.length);
  await source.bringToFront(); await outgoing.locator('[data-action=retry-file]').click();
  await receiver.waitForFunction(({ id, previous }) => {
    const row = document.querySelector('[data-message-id="' + id + '"]');
    return row?.dataset.filePhase === 'offered' && row.dataset.transferId !== previous;
  }, { id: messageId, previous: failedTransferId }, { polling: 100 });
  const senderClick = await source.evaluate(() => window.__downloadProbe.clicks.at(-1));
  assert.deepEqual({ action: senderClick.action, trusted: senderClick.trusted, active: senderClick.active },
    { action: 'retry-file', trusted: true, active: true });
  const transferId = await incoming.getAttribute('data-transfer-id');
  const ordinary = await receiver.evaluate(({ transferId, frameStart }) => {
    const frames = window.__downloadProbe.frames.slice(frameStart);
    return { offer: frames.find(frame => frame.direction === 'received' && frame.type === 'file-offer' && frame.transferId === transferId),
      requests: frames.filter(frame => frame.type === 'file-source-request') };
  }, { transferId, frameStart: retryFrameStart });
  sameSource(ordinary.offer); assert.deepEqual(ordinary.requests, []);
  assert.notEqual(transferId, failedTransferId);
  for (const field of ['requestId', 'requestSequence', 'requestGeneration']) assert.equal(ordinary.offer[field], null);
  assert.doesNotMatch((await stable())[0].hint, /源文件读取失败/);
  assert.deepEqual((await stable())[0].receiverHints, ['']);
  assert.deepEqual(await completed(), beforeSenderRetry);
  assert.equal(requests.filter(url => !url.endsWith('/worker.js')).length, requestCount + 1);
  await receiver.bringToFront(); await incoming.locator('[data-action=accept-file]').click();
  async function delivered(previous, action) {
    await receiver.waitForFunction(({ id, previous }) => {
      const row = document.querySelector('[data-message-id="' + id + '"]');
      return row?.dataset.filePhase === 'delivered' && row.dataset.transferId !== previous;
    }, { id: messageId, previous }, { polling: 100 });
    await until(async () => await outgoing.getAttribute('data-file-phase') === 'delivered');
    const latestId = await incoming.getAttribute('data-transfer-id');
    const observation = await receiver.evaluate(transferId => {
      const probe = window.__downloadProbe;
      const offer = probe.frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === transferId);
      return { offer, request: probe.frames.find(frame => frame.type === 'file-source-request' && frame.direction === 'sent' && frame.requestId === offer?.requestId),
        frames: probe.frames.filter(frame => frame.transferId === transferId), click: probe.clicks.at(-1), transfer: probe.transfers[transferId] };
    }, latestId);
    sameSource(observation.offer);
    assert.deepEqual({ action: observation.click.action, trusted: observation.click.trusted, active: observation.click.active },
      { action, trusted: true, active: true });
    assert.equal(observation.transfer.receivedBytes, sourceHash.sizeBytes);
    assert.ok(observation.frames.some(frame => frame.type === 'file-delivered' && frame.direction === 'sent'));
    await clean();
    const rows = await stable();
    for (const row of rows) {
      assert.equal(row.row && row.time && row.phase === 'delivered', true);
      assert.doesNotMatch(row.hint, /读取失败|此次文件操作未完成/);
    }
    return { ...observation, rows };
  }
  async function systemTarget(before, observation, mode) {
    const browserItem = await until(async () => (await items()).find(item => item.state === 2 && !before.includes(item.filePath)), 60000);
    assert.equal(path.dirname(browserItem.filePath), downloads);
    const target = await hashFile(browserItem.filePath); assert.deepEqual(target, sourceHash);
    assert.deepEqual(await completed(), [...before, browserItem.filePath].sort());
    const value = { mode, source: sourceHash, target, browserItem, ...observation };
    report.downloads.push(value); return value;
  }
  const retried = await delivered(failedTransferId, 'accept-file');
  assert.equal(retried.offer.transferId, transferId); assert.equal(retried.request, undefined);
  const firstTarget = await systemTarget(beforeSenderRetry, { senderClick, ...retried }, 'default-source-read-sender-retry');
  report.sourceReadRecovery.senderRetry = firstTarget;
  check('product-sender-retry-new-ordinary-offer-trusted-receive-and-system-sha256', firstTarget);

  stage('default:source-read-recovered-redownload');
  const beforeRedownload = await completed();
  await receiver.bringToFront(); await incoming.locator('[data-action=redownload-file]').click();
  const redownload = await delivered(transferId, 'redownload-file');
  assert.ok(redownload.request); assert.notEqual(redownload.request.requestId, failed.request.requestId);
  assert.equal(redownload.request.requestGeneration, failed.request.requestGeneration);
  assert.ok(redownload.request.requestSequence > failed.request.requestSequence);
  for (const field of ['sourceId', 'requestId', 'requestSequence', 'requestGeneration']) assert.equal(redownload.offer[field], redownload.request[field]);
  const secondTarget = await systemTarget(beforeRedownload, redownload, 'default-source-read-recovered-redownload');
  assert.notEqual(secondTarget.browserItem.filePath, firstTarget.browserItem.filePath);
  await until(() => requests.filter(url => !url.endsWith('/worker.js')).length === requestCount + 3);
  assert.equal(await source.evaluate(() => window.__downloadProbe.sourceReadFault.reads), 1);
  report.sourceReadRecovery.redownload = secondTarget;
  check('product-recovered-source-retains-availability-new-request-and-independent-system-sha256', secondTarget);
  return { ...current, offer: redownload.offer };
}
