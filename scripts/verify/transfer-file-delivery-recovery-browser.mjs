import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';

// Fault one native confirmation send or the worker's read of real EOF. All
// content, cleanup, user recovery and physical downloads retain production paths.
export async function verifyFileDeliveryRecovery({ source, receiver, current, sourceHash, sourcePath,
  downloads, items, requests, report, stage, check, until, hashFile, out,
  sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed }) {
  stage('default:delivery-recovery-initial');
  const pages = [source, receiver];
  const rowFor = (page, id) => page.locator('[data-message-id=' + JSON.stringify(id) + ']');
  let messageId = current.messageId, identity = current.offer;
  let incoming = rowFor(receiver, messageId), outgoing = rowFor(source, 'file-source:' + identity.sourceId);
  const evidence = report.deliveryRecovery = { attempts: [] };
  async function clean(reservedBytes = 32 * 1024) {
    for (const page of pages) {
      await page.waitForFunction(bytes => window.__downloadProbe.beforeUnload.size === 0
        && window.__catalogOwner().fileActivity.size === 0 && window.__catalogOwner().requestActivity.size === 0
        && window.__catalogResources.usedBytes === bytes
        && window.dispatchEvent(new Event('beforeunload', { cancelable: true })), reservedBytes, { polling: 100 });
      assert.deepEqual(await page.evaluate(() => window.__downloadProbe.failures.filter(error =>
        /cleanup|dispose|member-remove|source-close/.test(error.stage))), []);
    }
  }
  async function remember(row) {
    await row.evaluate(element => {
      (window.__downloadProbe.deliveryRows ??= {})[element.dataset.messageId] = {
        element, time: element.querySelector('time')?.dateTime,
      };
    });
  }
  async function rowState(row) {
    return row.evaluate(element => {
      const before = window.__downloadProbe.deliveryRows[element.dataset.messageId];
      return { messageId: element.dataset.messageId, memberId: element.dataset.memberId, transferId: element.dataset.transferId,
        sameRow: element === before.element, sameTime: element.querySelector('time')?.dateTime === before.time,
        phase: element.dataset.filePhase, hint: element.querySelector('[data-file-hint]')?.textContent,
        receiverHints: [...element.querySelectorAll('[data-receiver-hint]')].map(item => item.textContent),
        actions: [...element.querySelectorAll('button[data-action]')].filter(button => !button.hidden).map(button => button.dataset.action) };
    });
  }
  const rows = () => Promise.all([incoming, outgoing].map(rowState));
  async function textAck(mode) {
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
  async function readHello(page) {
    await page.waitForFunction(() => {
      const probe = window.__downloadProbe, id = probe.channels.findIndex(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open');
      return document.querySelector('#transfer-app')?.dataset.connection === 'connected' && id >= 0
        && ['sent', 'received'].every(direction => probe.frames.some(frame => frame.type === 'file-hello' && frame.channelId === id && frame.direction === direction));
    }, null, { polling: 100 });
    return page.evaluate(() => {
      const probe = window.__downloadProbe, channelId = probe.channels.findIndex(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open');
      return { channelId, ...Object.fromEntries(['sent', 'received'].map(direction => [direction,
        probe.frames.find(frame => frame.type === 'file-hello' && frame.channelId === channelId && frame.direction === direction)])) };
    });
  }
  async function pairHello() {
    const hello = { sender: await readHello(source), recipient: await readHello(receiver) };
    assert.equal(hello.sender.sent.generation, hello.recipient.received.generation);
    assert.equal(hello.sender.received.generation, hello.recipient.sent.generation);
    return hello;
  }
  async function observeWriter() {
    await receiver.evaluate(() => {
      const prototype = WritableStream.prototype, getWriter = prototype.getWriter;
      const state = window.__downloadProbe.deliveryWriter = { captured: 0, writtenBytes: 0, closeCalls: 0, releaseCalls: 0 };
      prototype.getWriter = function(...args) {
        prototype.getWriter = getWriter; state.getWriterRestored = prototype.getWriter === getWriter;
        const writer = Reflect.apply(getWriter, this, args); state.captured++;
        void writer.closed.then(() => { state.closed = true; state.closedAtMs = Date.now(); }, error => { state.closedError = error.name; });
        const write = writer.write, close = writer.close, release = writer.releaseLock;
        writer.write = function(chunk) {
          return Reflect.apply(write, this, [chunk]).then(value => { if (chunk instanceof Uint8Array) state.writtenBytes += chunk.byteLength; return value; });
        };
        writer.close = function(...args) {
          writer.close = close; writer.write = write; state.closeCalls++; state.closeRestored = writer.close === close;
          return Reflect.apply(close, this, args).then(value => { state.closeFulfilled = true; state.closeFulfilledAtMs = Date.now(); return value; });
        };
        writer.releaseLock = function(...args) {
          writer.releaseLock = release; state.releaseCalls++;
          const value = Reflect.apply(release, this, args); state.releasedAtMs = Date.now(); return value;
        };
        return writer;
      };
    });
  }
  async function confirmationFault(errorName) {
    await receiver.evaluate(({ errorName, identity, sourceKeys }) => {
      const probe = window.__downloadProbe;
      const channel = probe.channels.filter(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open').at(-1);
      const send = channel.send;
      const fault = probe.deliveryFault = { errorName, refusals: 0, sends: [] };
      channel.send = function(data) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        const matching = frame?.type === 'file-delivered' && probe.frames.some(offer => offer.type === 'file-offer'
          && sourceKeys.every(key => offer[key] === identity[key]) && offer.transferId === frame.transferId);
        if (matching) {
          fault.sends.push(frame);
          if (!fault.refusals) {
            if (errorName !== 'OperationError') { channel.send = send; fault.sendRestored = channel.send === send; }
            Object.assign(fault, { refusals: 1, frame, refusedAtMs: Date.now(), stateAtRefusal: channel.readyState,
              recordAtRefusal: window.__catalogOwner().fileReceiver.records().find(record => record.transferId === frame.transferId),
              writerAtRefusal: { ...probe.deliveryWriter } });
            throw new DOMException('One-shot confirmation send refusal', errorName);
          }
          channel.send = send; fault.sendRestored = channel.send === send;
        }
        return Reflect.apply(send, this, [data]);
      };
    }, { errorName, identity, sourceKeys });
  }
  const durable = file => {
    const { path, receivers, ...rest } = file;
    return { ...rest, ...(receivers ? { receivers: receivers.map(({ path, ...target }) => target) } : {}) };
  };
  const others = states => states.map(state => ({
    sources: state.sources.filter(item => item.sourceId !== identity.sourceId),
    received: state.received.filter(item => item.source.sourceId !== identity.sourceId),
    rows: state.rows.filter(item => item.file.sourceId !== identity.sourceId).map(({ id, file }) => ({ id, file: durable(file) })),
  }));
  async function start(action, stopping = false) {
    await clean();
    const states = await snapshots(), previous = recordFor(states, messageId);
    const before = { states, previous, completed: await completed(), browser: await items(), names: await readdir(downloads), requestStart: requests.length };
    const result = { action, before }; evidence.attempts.push(result);
    for (const page of pages) await page.evaluate(() => { window.__downloadProbe.deliveryFailureStart = window.__downloadProbe.failures.length; });
    await observeWriter(); await receiver.bringToFront();
    const button = incoming.locator('[data-action=' + action + ']');
    if (action === 'accept-file') await button.click(); else { await button.focus(); await button.press('Enter'); }
    let after;
    if (stopping) {
      await receiver.waitForFunction(({ id, previous }) => {
        const row = [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === id);
        return row?.dataset.filePhase === 'failed' && row.dataset.transferId !== previous;
      }, { id: messageId, previous: previous.transferId }, { polling: 100 });
      await clean(0); after = await snapshots();
    } else after = await waitAttempt(messageId, previous);
    const transferId = await incoming.getAttribute('data-transfer-id');
    const observed = await receiver.evaluate(({ transferId, start }) => {
      const probe = window.__downloadProbe, frames = probe.frames.slice(start);
      return { offer: frames.find(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.transferId === transferId),
        requests: frames.filter(frame => frame.type === 'file-source-request' && frame.direction === 'sent'),
        frames: frames.filter(frame => frame.transferId === transferId), transfer: probe.transfers[transferId],
        failures: probe.failures.slice(probe.deliveryFailureStart), click: probe.clicks.at(-1), fault: probe.deliveryFault, writer: probe.deliveryWriter };
    }, { transferId, start: states[1].frames.length });
    const remote = await source.evaluate(id => ({ frames: window.__downloadProbe.frames.filter(frame => frame.transferId === id),
      failures: window.__downloadProbe.failures.slice(window.__downloadProbe.deliveryFailureStart) }), transferId);
    Object.assign(result, { observed, remote, states: after, rows: await rows() });
    assert.equal(observed.requests.length, 1); const request = observed.requests[0];
    for (const key of sourceKeys) assert.equal(observed.offer[key], identity[key], key);
    for (const key of requestKeys) assert.equal(observed.offer[key], request[key], key);
    assert.equal(observed.offer.version, 5); assert.equal(request.version, 5);
    const remoteRequests = after[0].frames.slice(states[0].frames.length).filter(frame => frame.type === 'file-source-request' && frame.direction === 'received');
    assert.equal(remoteRequests.length, 1); assert.equal(remoteRequests[0].trusted, true);
    for (const key of requestKeys) assert.equal(remoteRequests[0][key], request[key], key);
    assert.equal(request.requestGeneration, after[1].frames.find(frame => frame.type === 'file-hello' && frame.direction === 'sent' && frame.channelId === request.channelId).generation);
    assert.ok(Number.isSafeInteger(request.requestSequence) && request.requestSequence > 0);
    if (previous.request) {
      assert.notEqual(observed.offer.transferId, previous.transferId); assert.notEqual(request.requestId, previous.request.requestId);
      assert.equal(request.requestGeneration, previous.request.requestGeneration); assert.ok(request.requestSequence > previous.request.requestSequence);
    }
    assert.deepEqual({ action: observed.click.action, trusted: observed.click.trusted, active: observed.click.active }, { action, trusted: true, active: true });
    assert.equal(observed.transfer.receivedBytes, sourceHash.sizeBytes);
    assert.equal(after[0].transfers[transferId].sentBytes, sourceHash.sizeBytes);
    const writer = observed.writer;
    assert.equal(writer.captured, 1); assert.equal(writer.getWriterRestored && writer.closeRestored && writer.closed && writer.closeFulfilled, true);
    assert.equal(writer.writtenBytes, sourceHash.sizeBytes); assert.equal(writer.closeCalls, 1); assert.equal(writer.releaseCalls, 1);
    assert.ok(writer.releasedAtMs >= writer.closedAtMs); assert.equal(writer.closedError, undefined);
    const registers = after[1].downloads.slice(states[1].downloads.length).filter(item => item.type === 'register');
    assert.equal(registers.length, 1); result.register = registers[0];
    assert.equal(after[1].downloads.filter(item => item.type === 'remove' && item.token === result.register.token).length, 1);
    await until(() => requests.slice(before.requestStart).some(url => url.includes(result.register.token)));
    for (const row of result.rows) assert.equal(row.sameRow && row.sameTime, true);
    if (!stopping) {
      result.attempt = assertAttempt(after, messageId, identity, previous.request ? previous : undefined);
      assert.deepEqual(others(after), others(states));
      assert.equal(observed.failures.length, 0); assert.equal(remote.failures.length, 0);
      for (const row of result.rows) assert.equal(row.phase, 'delivered');
      assert.equal(observed.frames.filter(frame => frame.type === 'file-delivered' && frame.direction === 'sent').length, 1);
      assert.equal(remote.frames.filter(frame => frame.type === 'file-delivered' && frame.direction === 'received' && frame.trusted).length, 1);
    }
    return result;
  }
  async function systemTarget(mode, result) {
    result.download = await verifyDisk(mode, result.attempt, result.before.completed, sourceHash, result.action);
    assert.deepEqual(await completed(), [...result.before.completed, result.download.browserItem.id].sort());
  }
  async function browserOutcome(result) {
    const event = await until(() => report.downloadEvents?.find(event => event.url.includes(result.register.token)));
    result.browserEvent = event;
    result.completion = await until(() => report.downloadCompletions?.find(item => item.guid === event.guid && item.state !== 'inProgress'));
    result.browserItems = await until(async () => {
      const added = (await items()).filter(item => item.url.includes(result.register.token));
      return added.length && added.every(item => item.state !== 0) ? added : false;
    });
    result.physicalTargets = await Promise.all((await readdir(downloads)).filter(name => !result.before.names.includes(name)).map(async name => ({ name, ...await hashFile(path.join(downloads, name)) })));
    for (const browserItem of result.browserItems.filter(item => item.state === 2)) {
      assert.equal(path.dirname(browserItem.filePath), downloads); const target = await hashFile(browserItem.filePath); assert.deepEqual(target, sourceHash);
      report.downloads.push({ mode: 'default-delivery-boundary-observed-complete', source: sourceHash, target, browserItem });
    }
  }
  await clean();
  const initial = await snapshots(), initialHello = await pairHello();
  assert.equal(recordFor(initial, messageId).transferId, current.offer.transferId);
  assert.equal(recordFor(initial, messageId).state, 'delivered');
  for (const [index, page] of pages.entries()) for (const row of initial[index].rows) await remember(rowFor(page, row.id));
  await remember(incoming); await remember(outgoing);
  stage('default:delivery-confirmation-transient');
  await confirmationFault('OperationError');
  const transient = await start('redownload-file'), fault = transient.observed.fault;
  assert.equal(fault.refusals, 1); assert.equal(fault.sendRestored, true); assert.equal(fault.stateAtRefusal, 'open');
  assert.equal(fault.writerAtRefusal.closed && fault.writerAtRefusal.closeFulfilled, true);
  assert.ok(fault.writerAtRefusal.closeFulfilledAtMs <= fault.refusedAtMs);
  assert.equal(fault.sends.length, 2); assert.deepEqual(fault.sends[0], fault.sends[1]);
  assert.equal(fault.frame.sha256, sourceHash.sha256); assert.equal(fault.frame.transferId, transient.attempt.offer.transferId);
  await systemTarget('default-delivery-transient', transient); await textAck('delivery-transient');
  check('product-delivered-control-OperationError-retries-original-attempt-and-system-sha256');
  stage('default:delivery-transient-new-request');
  const afterTransient = await start('redownload-file');
  await systemTarget('default-after-delivery-transient', afterTransient); await textAck('delivery-transient-recovered');
  await incoming.scrollIntoViewIfNeeded();
  await receiver.screenshot({ path: path.join(out, 'product-delivery-transient-recovered.png') });
  check('product-delivery-transient-preserves-source-new-request-and-system-sha256');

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
  assert.equal(tail.worker.refusals, 1); assert.equal(tail.worker.bytes, sourceHash.sizeBytes);
  assert.equal(tail.worker.originalDone && tail.worker.restored, true);
  await browserOutcome(tail);
  tail.boundary = 'Real reader.read returned done=true after all bytes; producer close and page delivery succeeded. One worker-only rejection errors Response reading; no page failure or filesystem failure is inferred.';
  await incoming.scrollIntoViewIfNeeded();
  await receiver.screenshot({ path: path.join(out, 'product-delivery-eof-boundary.png') });
  await textAck('delivery-eof');
  check('product-worker-eof-read-error-records-browser-outcome-and-page-observation-boundary');
  stage('default:worker-eof-new-request');
  const afterTail = await start('redownload-file');
  await systemTarget('default-after-worker-eof', afterTail); await textAck('delivery-eof-recovered');
  check('product-worker-eof-following-production-request-and-system-sha256');

  stage('default:delivery-confirmation-stop');
  await confirmationFault('InvalidStateError');
  const stopped = await start('redownload-file', true); evidence.stopped = stopped;
  const stoppedFault = stopped.observed.fault, oldOffer = stopped.observed.offer;
  assert.equal(stoppedFault.refusals, 1); assert.equal(stoppedFault.sends.length, 1); assert.equal(stoppedFault.sendRestored, true);
  assert.equal(stoppedFault.writerAtRefusal.closeFulfilled && stoppedFault.writerAtRefusal.closed, true);
  assert.ok(stoppedFault.writerAtRefusal.closeFulfilledAtMs <= stoppedFault.refusedAtMs);
  assert.equal(stoppedFault.frame.sha256, sourceHash.sha256); assert.equal(stoppedFault.frame.transferId, oldOffer.transferId);
  assert.notEqual(stoppedFault.recordAtRefusal.intentId, stopped.before.previous.intentId);
  for (const key of requestKeys) assert.equal(stoppedFault.recordAtRefusal.request[key], oldOffer[key], key);
  assert.ok(stopped.observed.failures.some(error => error.stage === 'receive-transfer' && error.name === 'InvalidStateError'));
  assert.equal(stopped.remote.failures.length, 0);
  for (const state of stopped.states) assert.ok(!state.frames.some(frame => frame.type === 'file-delivered' && frame.transferId === oldOffer.transferId));
  assert.deepEqual(stopped.states[1].received, []);
  assert.ok(stopped.states[0].sources.every(item => item.hasSource && item.targets.every(target => target.closure === 'unavailable')));
  for (const value of stopped.rows) assert.equal(value.phase, 'failed');
  assert.equal(stopped.rows[0].hint, '文件连接暂时不可用，请双方退出房间后重新加入；文件源已失效，请原发送者重新发送');
  const stoppedTarget = stopped.states[0].sources.find(item => item.sourceId === identity.sourceId).targets[0];
  assert.equal(stoppedTarget.content, 'failed'); assert.equal(stoppedTarget.cleanup, 'complete');
  assert.equal(stoppedTarget.transferId, oldOffer.transferId); assert.equal(stoppedTarget.channelReason, 'channel-closed');
  assert.equal(stoppedTarget.errorName, 'NetworkError'); assert.equal(stoppedTarget.errorStage, undefined);
  assert.equal(stopped.rows[1].hint, '文件连接已关闭，请双方退出房间后重新加入');
  assert.deepEqual(stopped.rows[1].receiverHints, []);
  assert.match(stopped.rows[0].hint, /文件源已失效/); assert.deepEqual(stopped.rows[0].actions, ['close-file']);
  assert.doesNotMatch([stopped.rows[1].hint, ...stopped.rows[1].receiverHints].join(' '), /确认未完成|校验失败|写入失败|交付未完成/);
  for (const [index, page] of pages.entries()) await page.waitForFunction(id => window.__downloadProbe.channels[id].readyState === 'closed',
    index ? initialHello.recipient.channelId : initialHello.sender.channelId, { polling: 100 });
  await browserOutcome(stopped); await textAck('delivery-stopped');
  await incoming.scrollIntoViewIfNeeded();
  await receiver.screenshot({ path: path.join(out, 'product-delivery-stopped.png') });
  check('product-delivered-control-stop-local-stage-original-cleanup-and-old-source-sealed');

  stage('default:delivery-stop-reload-reselect');
  const oldRow = incoming, oldState = await rowState(oldRow);
  const retired = await Promise.all(stopped.states[1].rows.map(item => rowState(rowFor(receiver, item.id))));
  evidence.retiredRowsBeforeReload = retired;
  await source.reload({ waitUntil: 'domcontentloaded' });
  await source.waitForSelector('#transfer-app[data-controller-ready=true]');
  const hello = await pairHello();
  for (const side of ['sender', 'recipient']) for (const direction of ['sent', 'received'])
    assert.notEqual(hello[side][direction].generation, initialHello[side][direction].generation);
  await clean(); const before = await snapshots(), completedBefore = await completed(), requestStart = requests.length;
  assert.deepEqual(before[0].sources, []); assert.deepEqual(before[0].draft, []); assert.deepEqual(before[1].received, []);
  await source.bringToFront(); await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
  await source.getByRole('button', { name: '发送', exact: true }).click();
  const available = receiver.locator('[data-direction=receive][data-file-phase=available]').last(); await available.waitFor();
  messageId = await available.getAttribute('data-message-id'); incoming = rowFor(receiver, messageId);
  await source.waitForFunction(() => [...window.__catalogOwner().fileSources.keys()].every(id =>
    window.__catalogOwner().fileSender.get(id).targets.every(target => target.notification === 'notified')), null, { polling: 100 });
  const registered = await snapshots(), record = recordFor(registered, messageId); identity = record.source;
  assert.notEqual(messageId, oldState.messageId); assert.equal(record.memberId, oldState.memberId);
  assert.equal(await incoming.getAttribute('data-member-id'), oldState.memberId);
  assert.equal(record.state, 'idle'); assert.equal(record.available, true); assert.equal(record.cleanup, 'none');
  for (const key of ['intentId', 'request', 'transferId']) assert.equal(record[key], undefined);
  assert.notEqual(identity.sourceId, oldOffer.sourceId); assert.notEqual(identity.sourceGeneration, oldOffer.sourceGeneration);
  assert.equal(identity.sourceGeneration, hello.sender.sent.generation);
  assert.ok(Number.isSafeInteger(identity.sourceSequence) && identity.sourceSequence > 0);
  for (const key of ['name', 'sizeBytes', 'mediaType']) assert.equal(identity[key], oldOffer[key]);
  const add = registered[1].frames.slice(before[1].frames.length).filter(frame => frame.type === 'file-source-add' && frame.direction === 'received');
  const ack = registered[0].frames.slice(before[0].frames.length).filter(frame => frame.type === 'file-source-ack' && frame.direction === 'received');
  assert.equal(add.length, 1); assert.equal(ack.length, 1); assert.equal(add[0].trusted && ack[0].trusted, true);
  for (const key of sourceKeys) assert.equal(add[0][key], identity[key], key);
  assert.equal(ack[0].catalogSequence, add[0].catalogSequence); assert.equal(ack[0].sourceGeneration, identity.sourceGeneration);
  for (let index = 0; index < 2; index++) for (const key of ['counters', 'binaryBytes', 'transfers', 'downloads', 'iframes'])
    assert.deepEqual(registered[index][key], before[index][key], key);
  assert.equal(requests.length, requestStart); assert.deepEqual(await completed(), completedBefore);
  evidence.reselectedCatalog = { before, registered, record, add, ack, hello };
  outgoing = rowFor(source, 'file-source:' + identity.sourceId); await remember(incoming); await remember(outgoing);
  check('product-delivery-stop-new-generation-catalog-ack-zero-content-and-same-member');
  async function retiredRows() {
    const result = [];
    for (const item of retired) {
      const state = await rowState(rowFor(receiver, item.messageId));
      assert.equal(state.sameRow && state.sameTime, true);
      assert.deepEqual(state, item, 'Each historical row retains its own failure or departed-member reason');
      result.push(state);
    }
    return result;
  }
  for (const action of ['accept-file', 'redownload-file']) {
    stage('default:delivery-stop-reselected-' + action);
    const recovered = await start(action);
    assert.notEqual(recovered.attempt.offer.transferId, oldOffer.transferId);
    assert.notEqual(recovered.attempt.request.requestGeneration, oldOffer.requestGeneration);
    await systemTarget('default-delivery-stop-' + action, recovered);
    recovered.oldRows = await retiredRows(); await textAck('delivery-recovered-' + action);
    evidence[action] = recovered;
    check('product-delivery-stop-' + action + '-new-identities-history-and-system-sha256');
  }
  evidence.oldRow = await rowState(oldRow);
  await incoming.scrollIntoViewIfNeeded();
  await receiver.screenshot({ path: path.join(out, 'product-delivery-stop-recovered.png') });
  return { ...current, offer: evidence['redownload-file'].attempt.offer, messageId, hello };
}
