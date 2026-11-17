import assert from 'node:assert/strict';
import path from 'node:path';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';

// Real product pages, RTC channels and system downloads. Only channel.close is
// an injected fault; reload, exit, rejoin, send and receive use production paths.
export async function verifyFileGenerationRecovery({ source, receiver, offer, messageId, sourcePath, sourceHash,
  downloads, items, requests, report, stage, check, until, hashFile }) {
  const row = id => receiver.locator('[data-message-id="' + id + '"]');
  const completed = async () => (await items()).filter(item => item.state === 2).map(item => item.filePath).sort();
  const roomCode = await readTransferRoomCode(source);
  const retired = [];
  const scenes = report.generationRecovery = [];
  async function clean() {
    for (const page of [source, receiver]) {
      await page.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0
        && window.dispatchEvent(new Event('beforeunload', { cancelable: true })), null, { polling: 100 });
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
  async function sendAndDownload(name, previous, generations, expectedMemberId, oldHint) {
    stage('default:' + name + ':reselect');
    const completedBefore = await completed();
    const frameCount = await receiver.evaluate(() => window.__downloadProbe.frames.length);
    await source.bringToFront();
    await source.getByLabel('选择文件', { exact: true }).setInputFiles(sourcePath);
    await source.getByRole('button', { name: '发送', exact: true }).click();
    await receiver.waitForFunction(start => window.__downloadProbe.frames.slice(start).some(frame =>
      frame.direction === 'received' && frame.type === 'file-offer'), frameCount, { polling: 100 });
    const first = await receiver.evaluate(start => window.__downloadProbe.frames.slice(start).find(frame =>
      frame.direction === 'received' && frame.type === 'file-offer'), frameCount);
    assert.notEqual(first.sourceId, previous.sourceId); assert.notEqual(first.transferId, previous.transferId);
    assert.equal(first.sourceGeneration, generations.sender.sent.generation);
    for (const field of ['requestId', 'requestSequence', 'requestGeneration']) assert.equal(first[field], null);
    for (const field of ['name', 'sizeBytes', 'mediaType']) assert.equal(first[field], previous[field]);
    const offered = receiver.locator('[data-direction=receive][data-transfer-id="' + first.transferId + '"]');
    await offered.waitFor();
    const id = await offered.getAttribute('data-message-id'); assert.notEqual(id, messageId);
    const incoming = row(id);
    assert.equal(await incoming.getAttribute('data-member-id'), expectedMemberId);
    const outgoing = source.locator('[data-message-id="file-source:' + first.sourceId + '"]');
    await incoming.evaluate(element => { window.__downloadProbe.recoveredRow = element;
      window.__downloadProbe.recoveredTime = element.querySelector('time')?.dateTime; });
    let latest = first;
    const targets = [];
    for (const action of ['accept-file', 'redownload-file']) {
      stage('default:' + name + ':' + action);
      const before = await completed(), requestCount = requests.filter(url => !url.endsWith('/worker.js')).length;
      const frameStart = await receiver.evaluate(() => window.__downloadProbe.frames.length);
      await receiver.bringToFront(); await incoming.locator('[data-action="' + action + '"]').click();
      await receiver.waitForFunction(({ id, prior, repeat }) => {
        const element = document.querySelector('[data-message-id="' + id + '"]');
        return element?.dataset.filePhase === 'delivered' && (!repeat || element.dataset.transferId !== prior);
      }, { id, prior: first.transferId, repeat: action === 'redownload-file' }, { polling: 100 });
      await until(async () => await outgoing.getAttribute('data-file-phase') === 'delivered');
      const transferId = await incoming.getAttribute('data-transfer-id');
      const observed = await receiver.evaluate(({ transferId, frameStart }) => {
        const probe = window.__downloadProbe;
        return { offer: probe.frames.find(frame => frame.direction === 'received' && frame.type === 'file-offer' && frame.transferId === transferId),
          request: probe.frames.slice(frameStart).find(frame => frame.direction === 'sent' && frame.type === 'file-source-request'),
          click: probe.clicks.at(-1), transfer: probe.transfers[transferId],
          stableRow: document.querySelector('[data-message-id="' + probe.recoveredRow.dataset.messageId + '"]') === probe.recoveredRow,
          stableTime: probe.recoveredRow.querySelector('time')?.dateTime === probe.recoveredTime };
      }, { transferId, frameStart });
      assert.deepEqual({ action: observed.click.action, trusted: observed.click.trusted, active: observed.click.active },
        { action, trusted: true, active: true });
      assert.equal(observed.stableRow, true); assert.equal(observed.stableTime, true);
      assert.equal(observed.transfer.receivedBytes, sourceHash.sizeBytes);
      assert.equal(observed.offer.sourceGeneration, generations.sender.sent.generation);
      if (action === 'redownload-file') {
        assert.ok(observed.request); assert.notEqual(observed.offer.transferId, first.transferId);
        for (const field of ['sourceId', 'sourceGeneration', 'sourceSlot', 'sourceRevision', 'name', 'sizeBytes']) {
          assert.equal(observed.offer[field], first[field]);
        }
        for (const field of ['sourceId', 'requestId', 'requestSequence', 'requestGeneration']) {
          assert.equal(observed.offer[field], observed.request[field]);
        }
        assert.equal(observed.request.requestGeneration, generations.recipient.sent.generation);
        const remote = await source.evaluate(requestId => window.__downloadProbe.frames.filter(frame => frame.requestId === requestId), observed.request.requestId);
        assert.ok(remote.some(frame => frame.type === 'file-source-request' && frame.direction === 'received' && frame.trusted));
        assert.ok(remote.some(frame => frame.type === 'file-offer' && frame.direction === 'sent' && frame.transferId === transferId));
        observed.remote = remote;
      } else assert.equal(observed.request, undefined);
      const browserItem = await until(async () => (await items()).find(item => item.state === 2 && !before.includes(item.filePath)), 60000);
      assert.equal(path.dirname(browserItem.filePath), downloads);
      const target = await hashFile(browserItem.filePath); assert.deepEqual(target, sourceHash);
      assert.deepEqual(await completed(), [...before, browserItem.filePath].sort());
      await until(() => requests.filter(url => !url.endsWith('/worker.js')).length === requestCount + 1);
      await clean();
      const old = await oldRows(oldHint);
      const value = { mode: 'default-' + name + '-' + action, source: sourceHash, target, browserItem, ...observed, oldRows: old };
      report.downloads.push(value); targets.push(value); latest = observed.offer;
    }
    assert.deepEqual(await completed(), [...completedBefore, ...targets.map(target => target.browserItem.filePath)].sort());
    return { messageId: id, offer: latest, firstOffer: first, targets };
  }

  await clean();
  const before = await remember(messageId), initialHello = await pairHello();
  const initialMembers = await members(receiver);
  assert.ok(initialMembers.some(member => member.id === before.memberId && !member.self));
  const sourceMembers = await members(source);
  assert.equal(sourceMembers.find(member => member.self)?.id, before.memberId);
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
  await clean();
  const invalidHint = '文件源已失效，请原发送者重新发送';
  const stoppedRows = await oldRows(invalidHint);
  assert.equal(await receiver.evaluate(() => window.__downloadProbe.binaryBytes), binaryBefore);
  assert.deepEqual(await completed(), completedBefore);
  const closeScene = { before, initialHello, initialMembers, sourceMembers, closed, stoppedRows, binaryBefore, completedBefore,
    boundary: 'Explicit native file channel.close fault. Both old channel objects observed closed before reload; receiver realm survives.' };
  scenes.push(closeScene);
  check('product-file-channel-stop-revokes-old-record-without-new-delivery', closeScene);

  stage('default:file-channel-reload-resume');
  await source.reload({ waitUntil: 'domcontentloaded' });
  await source.waitForSelector('#transfer-app[data-controller-ready=true]');
  const resumedHello = await pairHello(), resumedMembers = await members(source);
  assert.equal(resumedMembers.find(member => member.self)?.id, before.memberId);
  for (const direction of ['sent', 'received']) assert.notEqual(resumedHello.sender[direction].generation, initialHello.sender[direction].generation);
  assert.equal(await receiver.evaluate(id => window.__downloadProbe.channels[id].readyState, initialHello.recipient.channelId), 'closed');
  const resumed = await sendAndDownload('channel-resumed', offer, resumedHello, before.memberId, invalidHint);
  Object.assign(closeScene, { resumedHello, resumedMembers, recovery: resumed });
  check('product-channel-reload-same-member-new-hellos-first-and-redownload-system-sha256', resumed);

  stage('default:source-production-exit');
  await remember(resumed.messageId);
  const exitCompleted = await completed(), exitBinary = await receiver.evaluate(() => window.__downloadProbe.binaryBytes);
  await source.bringToFront(); await exitTransferRoom(source);
  await source.waitForSelector('#transfer-app[data-screen=lobby]');
  await receiver.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6', null, { polling: 100 });
  await receiver.waitForFunction(id => window.__downloadProbe.channels[id].readyState === 'closed', resumedHello.recipient.channelId, { polling: 100 });
  await clean();
  const leftHint = '原发送者已离开，请原发送者重新发送';
  const departedRows = await oldRows(leftHint), remainingMembers = await members(receiver);
  assert.equal(remainingMembers.length, 1); assert.ok(remainingMembers.every(member => member.id !== before.memberId));
  assert.equal(await receiver.evaluate(() => window.__downloadProbe.binaryBytes), exitBinary);
  assert.deepEqual(await completed(), exitCompleted);
  const exitScene = { departedMemberId: before.memberId, departedRows, remainingMembers, completedBefore: exitCompleted, binaryBefore: exitBinary };
  scenes.push(exitScene);
  check('product-explicit-exit-removes-member-and-seals-old-receive-rows', exitScene);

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
  Object.assign(exitScene, { newMemberId, rejoinedMembers, receiverMembers, rejoinedHello, recovery: rejoined });
  check('product-rejoin-new-member-new-hellos-first-and-redownload-system-sha256', rejoined);
  return { ...rejoined, memberId: newMemberId, hello: rejoinedHello };
}
