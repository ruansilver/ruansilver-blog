import assert from 'node:assert/strict';
import path from 'node:path';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';

// Real product pages, RTC channels and system downloads. Only channel.close is
// an injected fault; reload, exit, rejoin, send and receive use production paths.
export async function verifyFileGenerationRecovery({ source, receiver, offer, messageId, sourcePath, sourceHash,
  downloads, items, requests, report, stage, check, until, hashFile, out,
  sourceKeys, requestKeys, snapshots, recordFor, assertAttempt, waitAttempt, verifyDisk, completed }) {
  const row = id => receiver.locator('[data-message-id=' + JSON.stringify(id) + ']');
  const roomCode = await readTransferRoomCode(source);
  const retired = [];
  const scenes = report.generationRecovery = [];
  stage('default:generation-initial');
  async function clean(reservedBytes = 32 * 1024) {
    for (const page of [source, receiver]) {
      await page.waitForFunction(bytes => window.__downloadProbe.beforeUnload.size === 0
        && window.__catalogOwner().fileActivity.size === 0 && window.__catalogOwner().requestActivity.size === 0
        && window.__catalogResources.usedBytes === bytes
        && window.dispatchEvent(new Event('beforeunload', { cancelable: true })), reservedBytes, { polling: 100 });
      const failures = await page.evaluate(() => window.__downloadProbe.failures.filter(failure =>
        /cleanup|dispose|member-remove|source-close/.test(failure.stage)));
      assert.deepEqual(failures, []);
    }
  }
  async function hello(page) {
    await page.waitForFunction(() => {
      const probe = window.__downloadProbe;
      const id = probe.channels.findIndex(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open');
      return document.querySelector('#transfer-app')?.dataset.connection === 'connected' && id >= 0
        && ['sent', 'received'].every(direction => probe.frames.some(frame =>
          frame.type === 'file-hello' && frame.direction === direction && frame.channelId === id));
    }, null, { polling: 100 });
    return page.evaluate(() => {
      const probe = window.__downloadProbe;
      const channelId = probe.channels.findIndex(channel => channel.label === 'transfer-file-v1' && channel.readyState === 'open');
      return { channelId, ...Object.fromEntries(['sent', 'received'].map(direction => [direction,
        probe.frames.find(frame => frame.type === 'file-hello' && frame.direction === direction && frame.channelId === channelId)])) };
    });
  }
  async function pairHello() {
    let sender, recipient;
    try { [sender, recipient] = await Promise.all([hello(source), hello(receiver)]); }
    catch (error) {
      report.generationRecoveryFailure = { stack: error.stack, endpoints: await Promise.all([source, receiver].map(page =>
        page.evaluate(() => ({ root: { ...document.querySelector('#transfer-app')?.dataset },
          channels: window.__downloadProbe.channels.map(channel => ({ label: channel.label, protocol: channel.protocol, state: channel.readyState })),
          hellos: window.__downloadProbe.frames.filter(frame => frame.type === 'file-hello') })))) };
      throw error;
    }
    assert.equal(sender.sent.generation, recipient.received.generation);
    assert.equal(recipient.sent.generation, sender.received.generation);
    return { sender, recipient };
  }
  async function members(page) {
    await page.bringToFront();
    await page.locator('[data-action="members"]').click();
    const dialog = page.getByRole('dialog', { name: '成员', exact: true });
    await dialog.waitFor();
    const value = await dialog.locator('[data-member-id]').evaluateAll(elements => elements.map(element =>
      ({ id: element.dataset.memberId, self: Boolean(element.querySelector('[data-action="edit-name"]')) })));
    await page.keyboard.press('Escape');
    return value;
  }
  async function remember(id) {
    const state = await row(id).evaluate(element => {
      const probe = window.__downloadProbe;
      (probe.retiredRows ??= {})[element.dataset.messageId] = { element, time: element.querySelector('time')?.dateTime };
      return { messageId: element.dataset.messageId, memberId: element.dataset.memberId,
        transferId: element.dataset.transferId, phase: element.dataset.filePhase, time: element.querySelector('time')?.dateTime };
    });
    assert.equal(state.phase, 'delivered'); retired.push(state); return state;
  }
  async function oldRows(hint) {
    const states = [];
    for (const previous of retired) {
      await row(previous.messageId).getByText(hint, { exact: true }).waitFor();
      const state = await row(previous.messageId).evaluate(element => {
        const previous = window.__downloadProbe.retiredRows[element.dataset.messageId];
        return { messageId: element.dataset.messageId, memberId: element.dataset.memberId,
          transferId: element.dataset.transferId, phase: element.dataset.filePhase,
          stableRow: element === previous.element, stableTime: element.querySelector('time')?.dateTime === previous.time,
          hint: element.querySelector('[data-file-hint]')?.textContent,
          actions: [...element.querySelectorAll('button[data-action]')].filter(button => !button.hidden).map(button => button.dataset.action) };
      });
      assert.deepEqual(state, { messageId: previous.messageId, memberId: previous.memberId,
        transferId: previous.transferId, phase: 'delivered', stableRow: true, stableTime: true,
        hint, actions: ['close-file'] });
      states.push(state);
    }
    return states;
  }
  function unchangedContent(before, after) {
    for (const [index, state] of after.entries()) {
      for (const key of ['counters', 'binaryBytes', 'transfers', 'downloads', 'iframes'])
        assert.deepEqual(state[key], before[index][key], key);
      assert.ok(state.frames.slice(before[index].frames.length).every(frame =>
        ['file-source-add', 'file-source-ack', 'file-source-close', 'file-hello'].includes(frame.type)));
    }
  }
  async function textAck(mode) {
    const pages = [source, receiver];
    for (const [index, page] of pages.entries()) {
      const text = mode + '-text-' + index;
      await page.bringToFront(); await page.getByLabel('输入消息', { exact: true }).fill(text);
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await pages[1 - index].getByText(text, { exact: true }).waitFor();
      await page.waitForFunction(text => window.__catalogOwner().view.messages.some(message => message.text === text
        && message.textReceipt?.recipients.length === 1 && message.textReceipt.recipients.every(target => target.status === 'confirmed')), text, { polling: 100 });
      const receipt = await page.evaluate(text => window.__catalogOwner().view.messages.find(message => message.text === text).textReceipt, text);
      (report.textReceipts ??= []).push({ mode, index, message: text, receipt });
    }
  }
  async function observeWriter() {
    await receiver.evaluate(() => {
      const probe = window.__downloadProbe, prototype = WritableStream.prototype, getWriter = prototype.getWriter;
      const state = probe.generationWriter = { captured: 0, releaseCalls: 0 };
      prototype.getWriter = function(...args) {
        prototype.getWriter = getWriter; const writer = Reflect.apply(getWriter, this, args); state.captured++;
        void writer.closed.then(() => { state.closed = true; state.closedAtMs = Date.now(); }, error => {
          state.closedError = error.name; state.closedAtMs = Date.now();
        });
        const release = writer.releaseLock;
        writer.releaseLock = function(...args) {
          writer.releaseLock = release; state.releaseCalls++;
          const value = Reflect.apply(release, this, args); state.releasedAtMs = Date.now(); return value;
        };
        return writer;
      };
    });
  }
  async function oldNativeSend(channelId, request) {
    const before = await snapshots();
    const observation = { channelId, request, before };
    (report.generationOldSends ??= []).push(observation);
    for (const page of [source, receiver]) await page.evaluate(() => {
      window.__downloadProbe.oldSendRows = [...document.querySelectorAll('[data-file-phase]')].map(element =>
        ({ element, id: element.dataset.messageId, time: element.querySelector('time')?.dateTime }));
    });
    const result = await receiver.evaluate(({ channelId, request }) => {
      const channel = window.__downloadProbe.channels[channelId];
      try { channel.send(JSON.stringify(request)); return { state: channel.readyState, sent: true }; }
      catch (error) { return { state: channel.readyState, sent: false, name: error.name }; }
    }, { channelId, request: Object.fromEntries(['type', 'version', ...requestKeys].map(key => [key, request[key]])) });
    observation.result = result;
    assert.deepEqual(result, { state: 'closed', sent: false, name: 'InvalidStateError' });
    const after = observation.after = await snapshots(); unchangedContent(before, after);
    // RTC path sampling updates independently of file history. Keep every other
    // view field strict, including per-target results, identities and actions.
    const durableRows = rows => rows.map(({ id, file }) => {
      const { path, receivers, ...durable } = file;
      return { id, file: { ...durable, ...(receivers ? { receivers: receivers.map(({ path, ...target }) => target) } : {}) } };
    });
    for (let index = 0; index < 2; index++) {
      assert.deepEqual(durableRows(after[index].rows), durableRows(before[index].rows));
      assert.deepEqual(after[index].sources, before[index].sources);
      assert.deepEqual(after[index].received, before[index].received);
      assert.deepEqual(after[index].frames, before[index].frames);
    }
    observation.domRows = await Promise.all([source, receiver].map(page => page.evaluate(() => {
      const current = [...document.querySelectorAll('[data-file-phase]')];
      const previous = window.__downloadProbe.oldSendRows;
      delete window.__downloadProbe.oldSendRows;
      return { count: current.length, stable: previous.map(({ element, id, time }, index) =>
        element === current[index] && element.dataset.messageId === id && element.querySelector('time')?.dateTime === time) };
    })));
    for (const [index, rows] of observation.domRows.entries()) {
      assert.equal(rows.count, before[index].rows.length);
      assert.equal(rows.stable.length, rows.count); assert.ok(rows.stable.every(Boolean));
    }
    return result;
  }
  async function sendAndDownload(name, previous, generations, expectedMemberId, oldHint) {
    stage('default:' + name + ':reselect');
    const completedBefore = await completed(), start = await snapshots();
    assert.deepEqual(start[0].sources, [], 'New room owner must not republish historical Files');
    assert.deepEqual(start[0].draft, []);
    assert.deepEqual(start[1].received, [], 'Retired source records must be reclaimed');
    await source.bringToFront();
    await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
    await source.getByRole('button', { name: '发送', exact: true }).click();
    const availableRow = receiver.locator('[data-direction=receive][data-file-phase=available]').last();
    await availableRow.waitFor();
    const id = await availableRow.getAttribute('data-message-id'); assert.notEqual(id, messageId);
    const incoming = row(id);
    await source.waitForFunction(() => [...window.__catalogOwner().fileSources.keys()].every(id =>
      window.__catalogOwner().fileSender.get(id).targets.every(target => target.notification === 'notified')), null, { polling: 100 });
    const available = await snapshots(), registered = recordFor(available, id), identity = registered.source;
    unchangedContent(start, available);
    assert.equal(registered.memberId, expectedMemberId);
    assert.equal(registered.state, 'idle'); assert.equal(registered.available, true); assert.equal(registered.cleanup, 'none');
    for (const key of ['intentId', 'request', 'transferId']) assert.equal(registered[key], undefined);
    assert.notEqual(identity.sourceId, previous.sourceId);
    assert.equal(identity.sourceGeneration, generations.sender.sent.generation);
    assert.notEqual(identity.sourceGeneration, previous.sourceGeneration);
    assert.ok(Number.isSafeInteger(identity.sourceSequence) && identity.sourceSequence > 0);
    for (const key of ['name', 'sizeBytes', 'mediaType']) assert.equal(identity[key], previous[key]);
    const add = available[1].frames.slice(start[1].frames.length).filter(frame => frame.type === 'file-source-add' && frame.direction === 'received');
    const ack = available[0].frames.slice(start[0].frames.length).filter(frame => frame.type === 'file-source-ack' && frame.direction === 'received');
    assert.equal(add.length, 1); assert.equal(ack.length, 1);
    for (const key of sourceKeys) assert.equal(add[0][key], identity[key]);
    assert.equal(add[0].trusted, true); assert.equal(ack[0].trusted, true);
    assert.equal(ack[0].catalogSequence, add[0].catalogSequence);
    assert.equal(ack[0].sourceGeneration, identity.sourceGeneration);
    assert.equal(available[0].sources.length, 1); assert.equal(available[1].received.length, 1);
    assert.equal(available[0].sources[0].targets.length, 1);
    const recipientId = (await members(receiver)).find(member => member.self)?.id;
    assert.equal(available[0].sources[0].targets[0].memberId, recipientId);
    assert.equal(await incoming.getAttribute('data-member-id'), expectedMemberId);
    await incoming.evaluate(element => {
      window.__downloadProbe.recoveredRow = element; window.__downloadProbe.recoveredTime = element.querySelector('time')?.dateTime;
      window.__downloadProbe.generationFrame ??= document.querySelector('[data-transfer-download]');
    });
    const evidence = { name, identity, registered, add: add[0], ack: ack[0], available, targets: [] };
    (report.generationSources ??= []).push(evidence);
    check('product-' + name + '-new-directory-ack-zero-content-and-retired-owner-isolation');
    let latest, first, previousAttempt;
    for (const action of ['accept-file', 'redownload-file']) {
      stage('default:' + name + ':' + action);
      const before = await completed(), requestCount = requests.filter(url => !url.endsWith('/worker.js')).length;
      const beforeStates = await snapshots();
      await observeWriter(); await receiver.bringToFront();
      const button = incoming.locator('[data-action="' + action + '"]');
      if (action === 'accept-file') await button.click(); else { await button.focus(); await button.press('Enter'); }
      const states = await waitAttempt(id, previousAttempt);
      const attempt = assertAttempt(states, id, identity, previousAttempt);
      assert.equal(attempt.request.requestGeneration, generations.recipient.sent.generation);
      assert.equal(attempt.request.channelId, generations.recipient.channelId);
      assert.equal(attempt.offer.channelId, generations.recipient.channelId);
      assert.equal(attempt.senderTarget.memberId, recipientId);
      assert.equal(beforeStates[1].downloads.some(item => item.token === attempt.register.token), false);
      assert.notEqual(attempt.offer.transferId, previous.transferId);
      const stable = await incoming.evaluate(element => ({
        row: element === window.__downloadProbe.recoveredRow,
        time: element.querySelector('time')?.dateTime === window.__downloadProbe.recoveredTime,
      }));
      assert.deepEqual(stable, { row: true, time: true });
      const disk = await verifyDisk('default-' + name + '-' + action, attempt, before, sourceHash, action);
      assert.deepEqual(await completed(), [...before, disk.browserItem.id].sort());
      await until(() => requests.filter(url => !url.endsWith('/worker.js')).length === requestCount + 1);
      await clean();
      const writer = await receiver.evaluate(() => window.__downloadProbe.generationWriter);
      assert.equal(writer.captured, 1); assert.equal(writer.closed, true); assert.equal(writer.closedError, undefined);
      assert.equal(writer.releaseCalls, 1); assert.ok(writer.releasedAtMs >= writer.closedAtMs);
      const frame = await receiver.evaluate(() => ({
        count: document.querySelectorAll('[data-transfer-download]').length,
        same: document.querySelector('[data-transfer-download]') === window.__downloadProbe.generationFrame,
        src: document.querySelector('[data-transfer-download]')?.getAttribute('src'),
      }));
      assert.equal(frame.count, 1); assert.equal(frame.same, true); assert.ok(frame.src.includes(attempt.register.token));
      const old = await oldRows(oldHint);
      const value = { action, ...attempt, ...disk, writer, frame, stable, oldRows: old };
      evidence.targets.push(value); latest = attempt.offer; first ??= attempt.offer; previousAttempt = attempt.record;
      await receiver.screenshot({ path: path.join(out, 'product-' + name + '-' + action + '.png') });
      check('product-' + name + '-' + action + '-exact-request-delivery-system-sha256-and-writer-cleanup');
    }
    assert.deepEqual(await completed(), [...completedBefore, ...evidence.targets.map(target => target.browserItem.id)].sort());
    await textAck(name);
    return { messageId: id, offer: latest, firstOffer: first, targets: evidence.targets, request: previousAttempt.request };
  }

  await clean();
  const before = await remember(messageId), initialHello = await pairHello();
  const initialStates = await snapshots(), initialRecord = recordFor(initialStates, messageId);
  assert.equal(initialRecord.transferId, offer.transferId);
  for (const historical of initialStates[1].rows.filter(item => item.id !== messageId
    && item.file.direction === 'receive' && item.file.phase === 'delivered')) await remember(historical.id);
  const initialRequest = initialStates[1].frames.find(frame => frame.type === 'file-source-request'
    && frame.direction === 'sent' && frame.requestId === initialRecord.request.requestId);
  const initialMembers = await members(receiver);
  assert.ok(initialMembers.some(member => member.id === before.memberId && !member.self));
  const sourceMembers = await members(source);
  assert.equal(sourceMembers.find(member => member.self)?.id, before.memberId);
  const recipientId = initialMembers.find(member => member.self)?.id;
  for (const [page, peerId] of [[source, recipientId], [receiver, before.memberId]]) {
    await page.evaluate(peerId => { window.__downloadProbe.retiredCatalog = window.__catalogOwner().rtc.files.catalog(peerId); }, peerId);
  }
  const completedBefore = await completed();
  const binaryBefore = await receiver.evaluate(() => window.__downloadProbe.binaryBytes);
  stage('default:file-channel-close');
  const closed = await source.evaluate(channelId => {
    const channel = window.__downloadProbe.channels[channelId];
    const before = channel.readyState; channel.close();
    return { channelId, label: channel.label, before, requestedAtMs: Date.now() };
  }, initialHello.sender.channelId);
  assert.equal(closed.label, 'transfer-file-v1'); assert.equal(closed.before, 'open');
  for (const [page, channelId] of [[source, initialHello.sender.channelId], [receiver, initialHello.recipient.channelId]]) {
    await page.waitForFunction(id => window.__downloadProbe.channels[id].readyState === 'closed', channelId, { polling: 100 });
  }
  await clean(0);
  const stoppedState = await snapshots();
  assert.deepEqual(stoppedState[1].received, []);
  for (const state of stoppedState) assert.equal(state.reservedBytes, 0);
  const oldCatalogs = await Promise.all([source, receiver].map(page => page.evaluate(() => {
    const catalog = window.__downloadProbe.retiredCatalog;
    return { local: catalog.localSources, remote: catalog.remoteSources, busy: catalog.busy };
  })));
  for (const catalog of oldCatalogs) assert.deepEqual(catalog, { local: [], remote: [], busy: false });
  // Channel stop revokes targets; retained local File is still owned until reload/exit.
  assert.ok(stoppedState[0].sources.every(source => source.hasSource && source.targets.every(target => target.closure === 'unavailable')));
  const localAdmission = await receiver.evaluate(({ memberId, identity }) => {
    let preparations = 0;
    try { window.__catalogOwner().fileReceiver.select(memberId, identity, () => { preparations++; throw new Error('Unexpected preparation'); }); return { admitted: true, preparations }; }
    catch (error) { return { admitted: false, preparations, name: error.name }; }
  }, { memberId: before.memberId, identity: initialRecord.source });
  assert.deepEqual(localAdmission, { admitted: false, preparations: 0, name: 'InvalidStateError' });
  unchangedContent(initialStates, await snapshots());
  const invalidHint = '文件源已失效，请原发送者重新发送';
  const stoppedRows = await oldRows(invalidHint);
  assert.equal(await receiver.evaluate(() => window.__downloadProbe.binaryBytes), binaryBefore);
  assert.deepEqual(await completed(), completedBefore);
  const closeScene = { before, initialHello, initialMembers, sourceMembers, closed, stoppedRows, stoppedState, oldCatalogs, localAdmission, initialRecord, initialRequest, binaryBefore, completedBefore,
    boundary: 'Explicit native file channel.close fault. Both old channel objects observed closed before reload; receiver realm survives.' };
  scenes.push(closeScene);
  await receiver.screenshot({ path: path.join(out, 'product-generation-channel-closed.png') });
  await textAck('file-channel-closed');
  check('product-file-channel-stop-revokes-old-record-without-new-delivery');

  stage('default:file-channel-reload-resume');
  await source.reload({ waitUntil: 'domcontentloaded' });
  await source.waitForSelector('#transfer-app[data-controller-ready=true]');
  const resumedHello = await pairHello(), resumedMembers = await members(source);
  assert.equal(resumedMembers.find(member => member.self)?.id, before.memberId);
  for (const direction of ['sent', 'received']) assert.notEqual(resumedHello.sender[direction].generation, initialHello.sender[direction].generation);
  assert.equal(await receiver.evaluate(id => window.__downloadProbe.channels[id].readyState, initialHello.recipient.channelId), 'closed');
  const resumed = await sendAndDownload('channel-resumed', offer, resumedHello, before.memberId, invalidHint);
  const oldSend = await oldNativeSend(initialHello.recipient.channelId, initialRequest);
  Object.assign(closeScene, { resumedHello, resumedMembers, recovery: resumed, oldSend });
  check('product-channel-reload-same-member-new-hellos-first-and-redownload-system-sha256');

  stage('default:source-production-exit');
  await remember(resumed.messageId);
  const exitCompleted = await completed(), exitBinary = await receiver.evaluate(() => window.__downloadProbe.binaryBytes);
  await source.evaluate(() => {
    const owner = window.__catalogOwner(), dispose = owner.fileSender.dispose, ids = [...owner.fileSources.keys()];
    const state = window.__downloadProbe.generationExitDisposal = { ids, before: ids.map(id => owner.fileSender.get(id)) };
    owner.fileSender.dispose = function(...args) {
      owner.fileSender.dispose = dispose;
      const operation = Reflect.apply(dispose, this, args);
      state.after = ids.map(id => owner.fileSender.get(id) ?? null);
      void operation.then(() => { state.complete = true; state.controllerSources = owner.fileSources.size; },
        error => { state.error = error.name; });
      return operation;
    };
  });
  await source.bringToFront(); await exitTransferRoom(source);
  await source.waitForSelector('#transfer-app[data-screen=lobby]');
  await receiver.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6', null, { polling: 100 });
  await receiver.waitForFunction(id => window.__downloadProbe.channels[id].readyState === 'closed', resumedHello.recipient.channelId, { polling: 100 });
  await clean(0);
  await source.waitForFunction(() => window.__downloadProbe.generationExitDisposal.complete, null, { polling: 100 });
  const disposal = await source.evaluate(() => window.__downloadProbe.generationExitDisposal);
  assert.ok(disposal.before.length > 0 && disposal.before.every(item => item.hasSource));
  assert.ok(disposal.after.every(item => item === null)); assert.equal(disposal.controllerSources, 0);
  assert.deepEqual(await receiver.evaluate(() => window.__catalogOwner().fileReceiver.records()), []);
  const leftHint = '原发送者已离开，请原发送者重新发送';
  const departedRows = await oldRows(leftHint), remainingMembers = await members(receiver);
  assert.equal(remainingMembers.length, 1); assert.ok(remainingMembers.every(member => member.id !== before.memberId));
  assert.equal(await receiver.evaluate(() => window.__downloadProbe.binaryBytes), exitBinary);
  assert.deepEqual(await completed(), exitCompleted);
  const exitScene = { disposal, departedMemberId: before.memberId, departedRows, remainingMembers, completedBefore: exitCompleted, binaryBefore: exitBinary };
  scenes.push(exitScene);
  await receiver.screenshot({ path: path.join(out, 'product-generation-member-left.png') });
  check('product-explicit-exit-removes-member-and-seals-old-receive-rows');

  stage('default:source-production-rejoin');
  await source.bringToFront(); await source.getByLabel('房间码', { exact: true }).fill(roomCode);
  const rejoinedHello = await pairHello(), rejoinedMembers = await members(source);
  const newMemberId = rejoinedMembers.find(member => member.self)?.id;
  assert.ok(newMemberId); assert.notEqual(newMemberId, before.memberId);
  for (const direction of ['sent', 'received']) assert.notEqual(rejoinedHello.sender[direction].generation, resumedHello.sender[direction].generation);
  const receiverMembers = await members(receiver);
  assert.ok(receiverMembers.some(member => member.id === newMemberId && !member.self));
  assert.ok(receiverMembers.every(member => member.id !== before.memberId));
  const rejoined = await sendAndDownload('member-rejoined', resumed.offer, rejoinedHello, newMemberId, leftHint);
  assert.notEqual(rejoined.messageId, resumed.messageId);
  const resumedOldRequest = { type: 'file-source-request', version: 5, ...resumed.request };
  const departedSend = await oldNativeSend(resumedHello.recipient.channelId, resumedOldRequest);
  Object.assign(exitScene, { newMemberId, rejoinedMembers, receiverMembers, rejoinedHello, recovery: rejoined, departedSend });
  check('product-rejoin-new-member-new-hellos-first-and-redownload-system-sha256');
  return { ...rejoined, memberId: newMemberId, hello: rejoinedHello };
}
