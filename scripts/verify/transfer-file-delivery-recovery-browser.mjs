import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';

// Fault only one native confirmation send, or the worker's read of EOF after
// the original stream has closed. All user recovery uses production controls.
export async function verifyFileDeliveryRecovery({ source, receiver, current, sourceHash, sourcePath,
  downloads, items, report, stage, check, until, hashFile }) {
  let { offer, messageId, hello } = current;
  let incoming = receiver.locator('[data-message-id="' + messageId + '"]');
  let outgoing = source.locator('[data-message-id="file-source:' + offer.sourceId + '"]');
  const completed = async () => (await items()).filter(item => item.state === 2).map(item => item.filePath).sort();
  const identityFields = ['sourceId', 'sourceGeneration', 'sourceSlot', 'sourceRevision', 'name', 'sizeBytes', 'mediaType'];
  const evidence = report.deliveryRecovery = { attempts: [] };
  async function clean() {
    for (const page of [source, receiver]) {
      await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0
        && window.dispatchEvent(new Event('beforeunload', { cancelable: true })), null, { polling: 100 });
      assert.deepEqual(await page.evaluate(() => window.__downloadProbe.failures.filter(error =>
        /cleanup|dispose|member-remove|source-close/.test(error.stage))), []);
    }
  }
  async function remember() {
    for (const row of [incoming, outgoing]) await row.evaluate(element => {
      window.__downloadProbe.deliveryRow = element;
      window.__downloadProbe.deliveryTime = element.querySelector('time')?.dateTime;
    });
  }
  const rows = () => Promise.all([incoming, outgoing].map(row => row.evaluate(element => ({
    sameRow: element === window.__downloadProbe.deliveryRow,
    sameTime: element.querySelector('time')?.dateTime === window.__downloadProbe.deliveryTime,
    phase: element.dataset.filePhase, hint: element.querySelector('[data-file-hint]')?.textContent,
    actions: [...element.querySelectorAll('button[data-action]')].filter(button => !button.hidden).map(button => button.dataset.action),
  }))));
  async function start(action) {
    await clean();
    const before = { completed: await completed(), browser: await items(), names: await readdir(downloads),
      frameStart: await receiver.evaluate(() => window.__downloadProbe.frames.length), offer };
    for (const page of [source, receiver]) await page.evaluate(() => {
      window.__downloadProbe.deliveryFailureStart = window.__downloadProbe.failures.length;
    });
    await receiver.bringToFront(); await incoming.locator('[data-action=' + action + ']').click();
    await receiver.waitForFunction(({ id, previous }) => {
      const row = document.querySelector('[data-message-id="' + id + '"]');
      return row?.dataset.transferId !== previous && ['failed', 'delivered'].includes(row?.dataset.filePhase);
    }, { id: messageId, previous: offer.transferId }, { polling: 100 });
    await clean();
    const transferId = await incoming.getAttribute('data-transfer-id');
    const observed = await receiver.evaluate(({ transferId, start }) => {
      const probe = window.__downloadProbe, frames = probe.frames.slice(start);
      return { offer: frames.find(frame => frame.type === 'file-offer' && frame.transferId === transferId),
        request: frames.find(frame => frame.type === 'file-source-request' && frame.direction === 'sent'),
        frames: frames.filter(frame => frame.transferId === transferId), transfer: probe.transfers[transferId],
        failures: probe.failures.slice(probe.deliveryFailureStart), click: probe.clicks.at(-1), fault: probe.deliveryFault };
    }, { transferId, start: before.frameStart });
    for (const field of identityFields) assert.equal(observed.offer[field], offer[field]);
    assert.notEqual(observed.offer.transferId, offer.transferId);
    assert.notEqual(observed.request.requestId, offer.requestId);
    assert.equal(observed.request.requestGeneration, hello.recipient.sent.generation);
    assert.ok(observed.request.requestSequence > offer.requestSequence);
    for (const field of ['sourceId', 'requestId', 'requestSequence', 'requestGeneration']) assert.equal(observed.offer[field], observed.request[field]);
    assert.deepEqual({ action: observed.click.action, trusted: observed.click.trusted, active: observed.click.active },
      { action, trusted: true, active: true });
    assert.equal(observed.transfer.receivedBytes, sourceHash.sizeBytes);
    const remote = await source.evaluate(id => ({ frames: window.__downloadProbe.frames.filter(frame => frame.transferId === id),
      failures: window.__downloadProbe.failures.slice(window.__downloadProbe.deliveryFailureStart) }), transferId);
    const result = { before, observed, remote, rows: await rows() };
    evidence.attempts.push(result); offer = observed.offer;
    for (const value of result.rows) assert.equal(value.sameRow && value.sameTime, true);
    return result;
  }
  async function systemTarget(mode, before, observed) {
    const browserItem = await until(async () => (await items()).find(item => item.state === 2 && !before.includes(item.filePath)), 60000);
    assert.equal(path.dirname(browserItem.filePath), downloads);
    const target = await hashFile(browserItem.filePath); assert.deepEqual(target, sourceHash);
    assert.deepEqual(await completed(), [...before, browserItem.filePath].sort());
    const download = { mode, source: sourceHash, target, browserItem, ...observed };
    report.downloads.push(download); return download;
  }
  function delivered(result) {
    for (const value of result.rows) assert.equal(value.phase, 'delivered');
    assert.equal(result.observed.failures.length, 0); assert.equal(result.remote.failures.length, 0);
    assert.equal(result.observed.frames.filter(frame => frame.type === 'file-delivered' && frame.direction === 'sent').length, 1);
    assert.equal(result.remote.frames.filter(frame => frame.type === 'file-delivered' && frame.direction === 'received' && frame.trusted).length, 1);
  }
  async function confirmationFault(errorName) {
    await receiver.evaluate(({ errorName, sourceId }) => {
      const probe = window.__downloadProbe;
      const channel = probe.channels.filter(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open').at(-1);
      const send = channel.send, prototype = WritableStreamDefaultWriter.prototype, close = prototype.close;
      const fault = probe.deliveryFault = { errorName, refusals: 0, closeCalls: 0, closeFulfilled: false };
      prototype.close = function(...args) {
        prototype.close = close; fault.closeRestored = prototype.close === close; fault.closeCalls++;
        return Reflect.apply(close, this, args).then(result => { fault.closeFulfilled = true; fault.closedAtMs = Date.now(); return result; });
      };
      channel.send = function(data) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        const matching = frame?.type === 'file-delivered' && probe.frames.some(offer => offer.type === 'file-offer'
          && offer.sourceId === sourceId && offer.transferId === frame.transferId);
        if (matching) {
          channel.send = send;
          Object.assign(fault, { refusals: 1, sendRestored: channel.send === send, frame, refusedAtMs: Date.now(), stateAtRefusal: channel.readyState });
          throw new DOMException('One-shot confirmation send refusal', errorName);
        }
        return Reflect.apply(send, this, [data]);
      };
    }, { errorName, sourceId: offer.sourceId });
  }
  await remember();
  stage('default:delivery-confirmation-transient');
  await confirmationFault('OperationError');
  const transient = await start('redownload-file');
  const fault = transient.observed.fault;
  assert.equal(fault.refusals, 1); assert.equal(fault.sendRestored && fault.closeRestored && fault.closeFulfilled, true);
  assert.equal(fault.closeCalls, 1); assert.ok(fault.closedAtMs <= fault.refusedAtMs);
  assert.equal(fault.stateAtRefusal, 'open');
  delivered(transient);
  transient.download = await systemTarget('default-delivery-transient', transient.before.completed, transient.observed);
  check('product-delivered-control-OperationError-retries-original-attempt-and-system-sha256', transient);
  stage('default:delivery-transient-new-request');
  const afterTransient = await start('redownload-file');
  delivered(afterTransient);
  afterTransient.download = await systemTarget('default-after-delivery-transient', afterTransient.before.completed, afterTransient.observed);
  check('product-delivery-transient-preserves-source-new-request-and-system-sha256', afterTransient);

  stage('default:worker-response-eof-read-fault');
  const worker = receiver.context().serviceWorkers().find(worker => new URL(worker.url()).pathname === '/transfer/download/worker.js');
  assert.ok(worker);
  await worker.evaluate(() => {
    const prototype = ReadableStreamDefaultReader.prototype, read = prototype.read;
    const fault = self.__deliveryReadFault = { reads: 0, bytes: 0, refusals: 0 };
    prototype.read = function(...args) {
      return Reflect.apply(read, this, args).then(result => {
        fault.reads++;
        if (result.done) {
          prototype.read = read;
          Object.assign(fault, { refusals: 1, originalDone: true, restored: prototype.read === read, atMs: Date.now() });
          throw new DOMException('One EOF response read refusal after original close', 'DataError');
        }
        fault.bytes += result.value.byteLength; return result;
      });
    };
  });
  const tail = await start('redownload-file');
  await until(async () => await worker.evaluate(() => self.__deliveryReadFault.refusals === 1));
  tail.worker = await worker.evaluate(() => self.__deliveryReadFault);
  assert.equal(tail.worker.bytes, sourceHash.sizeBytes); assert.equal(tail.worker.originalDone && tail.worker.restored, true);
  // The producer already closed. This is a Response read fault, not a disk
  // failure or a signal available to the page after the consumed handshake.
  delivered(tail);
  tail.browserItems = await until(async () => {
    const added = (await items()).filter(item => !tail.before.browser.some(old => old.filePath === item.filePath));
    return added.length && added.every(item => item.state !== 0) ? added : false;
  });
  tail.physicalTargets = await Promise.all((await readdir(downloads)).filter(name => !tail.before.names.includes(name)).map(async name => {
    try { return { name, ...await hashFile(path.join(downloads, name)) }; }
    catch (error) { return { name, observationError: error.code }; }
  }));
  for (const browserItem of tail.browserItems.filter(item => item.state === 2)) {
    const target = await hashFile(browserItem.filePath); assert.deepEqual(target, sourceHash);
    report.downloads.push({ mode: 'default-worker-eof-observed-complete', source: sourceHash, target, browserItem });
  }
  tail.boundary = 'Original reader.read resolved done=true after all source bytes. One worker-only rejection errors Response body; no page failure or final filesystem receipt is inferred.';
  check('product-worker-eof-read-error-records-browser-outcome-and-page-observation-boundary', tail);
  stage('default:worker-eof-new-request');
  const afterTail = await start('redownload-file');
  delivered(afterTail);
  afterTail.download = await systemTarget('default-after-worker-eof', afterTail.before.completed, afterTail.observed);
  check('product-worker-eof-following-production-request-and-system-sha256', afterTail);

  stage('default:delivery-confirmation-stop');
  await confirmationFault('InvalidStateError');
  const stopped = await start('redownload-file');
  evidence.stopped = stopped;
  assert.equal(stopped.observed.fault.refusals, 1);
  assert.equal(stopped.observed.fault.closeFulfilled && stopped.observed.fault.sendRestored && stopped.observed.fault.closeRestored, true);
  assert.equal(stopped.observed.fault.frame.sha256, sourceHash.sha256);
  assert.ok(stopped.observed.failures.some(error => error.stage === 'receive-transfer' && error.name === 'InvalidStateError'));
  assert.equal(stopped.remote.failures.length, 0);
  assert.ok(!stopped.observed.frames.some(frame => frame.type === 'file-delivered'));
  for (const value of stopped.rows) assert.equal(value.phase, 'failed');
  assert.match(stopped.rows[0].hint, /文件传输确认未完成/);
  assert.match(stopped.rows[0].hint, /文件源已失效/);
  assert.deepEqual(stopped.rows[0].actions, ['close-file']);
  assert.doesNotMatch(stopped.rows[1].hint, /确认未完成|校验失败|写入失败|交付未完成/);
  stopped.browserItems = await until(async () => {
    const added = (await items()).filter(item => !stopped.before.browser.some(old => old.filePath === item.filePath));
    return added.length && added.every(item => item.state !== 0) ? added : false;
  });
  stopped.physicalTargets = await Promise.all((await readdir(downloads)).filter(name => !stopped.before.names.includes(name)).map(async name => {
    try { return { name, ...await hashFile(path.join(downloads, name)) }; }
    catch (error) { return { name, observationError: error.code }; }
  }));
  check('product-delivered-control-stop-local-stage-original-cleanup-and-old-source-sealed', stopped);

  stage('default:delivery-stop-reload-reselect');
  const oldRow = incoming, oldState = await oldRow.evaluate(element => {
    window.__downloadProbe.stoppedDeliveryRow = element;
    window.__downloadProbe.stoppedDeliveryTime = element.querySelector('time')?.dateTime;
    return { memberId: element.dataset.memberId, messageId: element.dataset.messageId,
      transferId: element.dataset.transferId, hint: element.querySelector('[data-file-hint]')?.textContent };
  });
  const oldOffer = offer;
  await source.reload({ waitUntil: 'domcontentloaded' });
  await source.waitForSelector('#transfer-app[data-controller-ready=true]');
  async function readHello(page) {
    await page.waitForFunction(() => {
      const probe = window.__downloadProbe, channelId = probe.channels.findIndex(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open');
      return document.querySelector('#transfer-app')?.dataset.connection === 'connected' && channelId >= 0
        && ['sent', 'received'].every(direction => probe.frames.some(frame => frame.type === 'file-hello' && frame.channelId === channelId && frame.direction === direction));
    }, null, { polling: 100 });
    return page.evaluate(() => {
      const probe = window.__downloadProbe, channelId = probe.channels.findIndex(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open');
      return Object.fromEntries(['sent', 'received'].map(direction => [direction, probe.frames.find(frame => frame.type === 'file-hello' && frame.channelId === channelId && frame.direction === direction)]));
    });
  }
  const nextHello = { sender: await readHello(source), recipient: await readHello(receiver) };
  assert.equal(nextHello.sender.sent.generation, nextHello.recipient.received.generation);
  assert.equal(nextHello.sender.received.generation, nextHello.recipient.sent.generation);
  for (const side of ['sender', 'recipient']) for (const direction of ['sent', 'received']) assert.notEqual(nextHello[side][direction].generation, hello[side][direction].generation);
  hello = nextHello;
  const completedBefore = await completed();
  const failureStart = await receiver.evaluate(() => window.__downloadProbe.failures.length);
  await source.bringToFront(); await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
  await source.getByRole('button', { name: '发送', exact: true }).click();
  incoming = receiver.locator('[data-direction=receive][data-file-phase=offered]').last(); await incoming.waitFor();
  messageId = await incoming.getAttribute('data-message-id');
  incoming = receiver.locator('[data-message-id="' + messageId + '"]');
  assert.notEqual(messageId, oldState.messageId); assert.equal(await incoming.getAttribute('data-member-id'), oldState.memberId);
  const transferId = await incoming.getAttribute('data-transfer-id');
  offer = await receiver.evaluate(id => window.__downloadProbe.frames.find(frame => frame.type === 'file-offer' && frame.transferId === id), transferId);
  assert.notEqual(offer.sourceId, oldOffer.sourceId); assert.notEqual(offer.transferId, oldOffer.transferId);
  for (const field of ['name', 'sizeBytes', 'mediaType']) assert.equal(offer[field], oldOffer[field]);
  assert.equal(offer.sourceGeneration, hello.sender.sent.generation);
  for (const field of ['requestId', 'requestSequence', 'requestGeneration']) assert.equal(offer[field], null);
  outgoing = source.locator('[data-message-id="file-source:' + offer.sourceId + '"]'); await remember();
  stage('default:delivery-stop-reselected-receive');
  await receiver.bringToFront(); await incoming.getByRole('button', { name: '接收文件', exact: true }).click();
  for (const [page, row] of [[source, outgoing], [receiver, incoming]]) await page.waitForFunction(id =>
    document.querySelector('[data-message-id="' + id + '"]')?.dataset.filePhase === 'delivered', await row.getAttribute('data-message-id'), { polling: 100 });
  await clean();
  const acceptance = await receiver.evaluate(start => ({ click: window.__downloadProbe.clicks.at(-1),
    failures: window.__downloadProbe.failures.slice(start) }), failureStart);
  assert.deepEqual({ action: acceptance.click.action, trusted: acceptance.click.trusted, active: acceptance.click.active },
    { action: 'accept-file', trusted: true, active: true });
  assert.deepEqual(acceptance.failures, []);
  evidence.reselected = await systemTarget('default-delivery-stop-reselected', completedBefore, { offer, hello, acceptance });
  stage('default:delivery-stop-reselected-redownload');
  const recovered = await start('redownload-file');
  delivered(recovered);
  recovered.download = await systemTarget('default-delivery-stop-redownload', recovered.before.completed, recovered.observed);
  evidence.oldRow = await oldRow.evaluate(element => ({ sameRow: element === window.__downloadProbe.stoppedDeliveryRow,
    sameTime: element.querySelector('time')?.dateTime === window.__downloadProbe.stoppedDeliveryTime,
    messageId: element.dataset.messageId, transferId: element.dataset.transferId, hint: element.querySelector('[data-file-hint]')?.textContent,
    actions: [...element.querySelectorAll('button[data-action]')].filter(button => !button.hidden).map(button => button.dataset.action) }));
  assert.equal(evidence.oldRow.messageId, oldState.messageId); assert.equal(evidence.oldRow.transferId, oldState.transferId);
  assert.equal(evidence.oldRow.sameRow && evidence.oldRow.sameTime, true);
  assert.match(evidence.oldRow.hint, /文件源已失效/); assert.deepEqual(evidence.oldRow.actions, ['close-file']);
  check('product-delivery-stop-new-generation-reselect-and-redownload-system-sha256', { reselected: evidence.reselected, recovered, oldRow: evidence.oldRow });
  return { ...current, offer, messageId, hello };
}
