import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { observeCancellationWriter } from './transfer-file-queue-cancellation-product-browser.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Capture and forward the real consumed reply. Retain the original callback,
// port and event so later observation never substitutes a new SW message.
export function observeOriginalConsumption() {
  const descriptor = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', { ...descriptor, set(callback) {
    return Reflect.apply(descriptor.set, this, [typeof callback !== 'function' ? callback : function(event) {
      if (event.data?.type === 'consumed' && !window.__generationConsumption) {
        const port = this;
        const observation = { token: event.data.token, trusted: event.isTrusted, replays: [] };
        window.__generationConsumption = observation;
        window.__replayGenerationConsumption = phase => {
          Reflect.apply(callback, port, [event]);
          observation.replays.push(phase);
          return observation;
        };
        Object.defineProperty(MessagePort.prototype, 'onmessage', descriptor);
      }
      return Reflect.apply(callback, this, [event]);
    }]);
  } });
}

function contentFrames(frames) {
  return frames.filter(frame => ['file-source-request', 'file-offer', 'file-delivered'].includes(frame.type));
}

export async function verifySourceGeneration({ pages, reads, result, roomCode, check, snapshot, snapshots,
  state, items, row, action, screenshot, submit, resources, start, finish }) {
  const [sourcePage] = pages;
  const [sourceId, receiverId] = result.members;
  const receive = reads[1];
  const id = input => input.sourceId;
  const record = input => state(1, id(input));
  const phase = (input, name) => screenshot(1, 'generation-' + name, id(input), name === 'pending' ? result.first.pending.state : name);
  const originalRequestKeys = ['type', 'version', 'sourceId', 'sourceGeneration', 'sourceSequence',
    'name', 'sizeBytes', 'mediaType', 'requestId', 'requestSequence', 'requestGeneration'];
  const readEndpoint = (from, to) => reads[from](remoteId => {
    const owner = window.__catalogOwner(), probe = window.__downloadProbe;
    const peer = window.__productPeers().find(candidate => candidate.memberId === remoteId);
    if (!peer || probe.channels[peer.fileChannelId]?.readyState !== 'open' || !owner.rtc.files.ready(remoteId)) return null;
    return { room: owner.view.roomCode, member: owner.view.selfId, members: owner.view.members.map(member => member.id).sort(),
      epoch: performance.timeOrigin, navigation: performance.getEntriesByType('navigation')[0]?.type,
      peer, generations: owner.rtc.files.generations(remoteId),
      hello: probe.frames.filter(frame => frame.type === 'file-hello' && frame.channelId === peer.fileChannelId) };
  }, result.members[to]);
  async function bindings() {
    const pairs = await Promise.all([1, 2].map(async to => {
      const [sender, recipient] = await Promise.all([
        until(() => readEndpoint(0, to), 'source exact peer ready'),
        until(() => readEndpoint(to, 0), 'recipient exact peer ready'),
      ]);
      for (const endpoint of [sender, recipient]) {
        assert.equal(endpoint.room, roomCode);
        assert.deepEqual(endpoint.members, [...result.members].sort());
        assert.equal(endpoint.hello.length, 2);
        assert.equal(endpoint.hello.find(frame => frame.direction === 'sent').generation, endpoint.generations.local);
        const received = endpoint.hello.find(frame => frame.direction === 'received');
        assert.equal(received.generation, endpoint.generations.remote);
        assert.equal(received.trusted, true);
      }
      assert.equal(sender.member, sourceId); assert.equal(recipient.member, result.members[to]);
      assert.equal(sender.generations.local, recipient.generations.remote);
      assert.equal(sender.generations.remote, recipient.generations.local);
      return { to, sender, recipient };
    }));
    return pairs;
  }

  const resumeFrames = [];
  sourcePage.on('websocket', socket => {
    for (const event of ['framesent', 'framereceived']) socket.on(event, ({ payload }) => {
      if (typeof payload !== 'string') return;
      let frame;
      try { frame = JSON.parse(payload); } catch { return; }
      if (frame.type === 'resume') resumeFrames.push({ event, type: frame.type, rebuildRtc: frame.rebuildRtc });
      if (frame.type === 'resume-accepted') resumeFrames.push({ event, type: frame.type, roomCode: frame.roomCode,
        memberId: frame.memberId, generation: frame.members.find(member => member.memberId === frame.memberId)?.rtcGeneration });
    });
  });

  await receive(memberId => {
    const receiver = window.__catalogOwner().fileReceiver;
    const matching = () => receiver.records().filter(record => record.memberId === memberId);
    window.__s157Revocations = [];
    for (const method of ['removeMember', 'stopped']) {
      const original = receiver[method];
      receiver[method] = function(...args) {
        if (args[0] !== memberId) return Reflect.apply(original, this, args);
        const before = matching();
        const result = Reflect.apply(original, this, args);
        const after = matching();
        window.__s157Revocations.push({ method, before, after, activeCount: receiver.activeCount });
        return result;
      };
    }
  }, sourceId);
  async function synchronousRevocation(expected, offset = 0) {
    const observed = await receive(() => window.__s157Revocations);
    const transition = observed.slice(offset).find(({ before }) => expected.every(record =>
      before.some(item => item.intentId === record.intentId && item.state === record.state)));
    assert.ok(transition, 'actual owner replacement observes all old waits');
    assert.ok(transition.after.every(record => !['queued', 'ready'].includes(record.state) && !record.available));
    return { transition, observationCount: observed.length };
  }

  result.replacements = [];
  async function reload(previous, inputs) {
    const offset = resumeFrames.length;
    const key = 's157-retired-source-' + result.replacements.length;
    const ids = inputs.map(id);
    const ownBefore = await reads[0](({ key, ids }) => {
      const owner = window.__catalogOwner(), probe = window.__downloadProbe;
      const snapshot = () => ({ epoch: performance.timeOrigin, ownerAttached: window.__catalogOwner().fileSender === owner.fileSender,
        senderSize: owner.fileSender.size, senderActive: owner.fileSender.activeCount,
        receiverSize: owner.fileReceiver.size, receiverActive: owner.fileReceiver.activeCount,
        getResults: ids.map(id => owner.fileSender.get(id) ?? null), fileRefs: owner.fileSources.size,
        fileReads: window.__batchFiles.reads, resources: window.__catalogResources.usedBytes,
        channels: probe.channels.map(channel => ({ label: channel.label, state: channel.readyState })) });
      addEventListener('pagehide', event => sessionStorage.setItem(key, JSON.stringify({ ...snapshot(),
        persisted: event.persisted, trusted: event.isTrusted })), { once: true });
      return snapshot();
    }, { key, ids });
    const preserved = await Promise.all(previous.map(({ to }) => reads[to](() => {
      const owner = window.__catalogOwner();
      window.__s157OldReceiver = owner.fileReceiver;
      return performance.timeOrigin;
    })));
    const detail = { previous, ownBefore, preserved };
    result.replacements.push(detail);
    await sourcePage.bringToFront();
    const acceptProtection = async dialog => {
      detail.beforeUnloadDialog = dialog.type();
      if (dialog.type() === 'beforeunload') await dialog.accept();
      else await dialog.dismiss();
    };
    sourcePage.once('dialog', acceptProtection);
    try { await sourcePage.reload({ waitUntil: 'domcontentloaded' }); }
    finally { sourcePage.off('dialog', acceptProtection); }
    await sourcePage.waitForSelector('#transfer-app[data-screen=chat]');
    assert.ok(detail.beforeUnloadDialog === undefined || detail.beforeUnloadDialog === 'beforeunload');
    const next = detail.next = await bindings();
    detail.resume = resumeFrames.slice(offset);
    assert.deepEqual(detail.resume, [
      { event: 'framesent', type: 'resume', rebuildRtc: true },
      { event: 'framereceived', type: 'resume-accepted', roomCode, memberId: sourceId, generation: next[0].recipient.peer.rtcGeneration },
    ]);
    detail.ownAfterPagehide = await reads[0](key => JSON.parse(sessionStorage.getItem(key)), key);
    assert.equal(detail.ownAfterPagehide.epoch, ownBefore.epoch);
    assert.equal(detail.ownAfterPagehide.trusted, true);
    assert.equal(detail.ownAfterPagehide.persisted, false);
    assert.equal(detail.ownAfterPagehide.ownerAttached, false);
    for (const key of ['senderSize', 'senderActive', 'receiverSize', 'receiverActive', 'fileRefs', 'resources'])
      assert.equal(detail.ownAfterPagehide[key], 0);
    assert.ok(detail.ownAfterPagehide.channels.every(channel => ['closing', 'closed'].includes(channel.state)));
    assert.deepEqual(detail.ownAfterPagehide.getResults, ids.map(() => null));
    for (const [i, { sender, recipient, to }] of next.entries()) {
      const old = previous[i];
      assert.equal(sender.navigation, 'reload');
      assert.notEqual(sender.epoch, old.sender.epoch);
      assert.equal(recipient.epoch, old.recipient.epoch);
      assert.equal(recipient.peer.rtcGeneration, detail.resume[1].generation);
      assert.notEqual(recipient.peer.rtcGeneration, old.recipient.peer.rtcGeneration);
      assert.notEqual(recipient.peer.connectionId, old.recipient.peer.connectionId);
      for (const direction of ['local', 'remote']) assert.notEqual(recipient.generations[direction], old.recipient.generations[direction]);
      assert.notEqual(recipient.peer.fileChannelId, old.recipient.peer.fileChannelId);
      assert.ok(await until(() => reads[to](channelId => window.__downloadProbe.channels[channelId]?.readyState === 'closed',
        old.recipient.peer.fileChannelId), 'retired exact native receiver channel closed'));
      assert.equal(await reads[to](() => window.__catalogOwner().fileReceiver === window.__s157OldReceiver), true);
    }
    return next;
  }

  async function queue(input, expectedState = 'queued') {
    await action(1, id(input), '接收文件');
    const chosen = await record(input);
    assert.equal(chosen.state, expectedState);
    assert.ok(chosen.intentId);
    assert.equal(chosen.request, undefined);
    assert.equal(chosen.transferId, undefined);
    return chosen;
  }

  async function revoked(input, old, to = 1) {
    const idOfSource = id(input);
    const [entry, ownerResult] = await Promise.all([
      snapshot(to).then(s => s.rows.find(entry => entry.id === result.rowIds[to][idOfSource])),
      reads[to](({ memberId, identity }) => window.__catalogOwner().fileReceiver.get(memberId, identity), {
        memberId: old.memberId, identity: old.source,
      }),
    ]);
    assert.equal(ownerResult, undefined);
    assert.ok(entry);
    assert.equal(entry.file.sourceUnavailable, true);
    assert.equal(entry.file.phase, old.state === 'delivered' ? 'delivered' : 'cancelled');
    for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence']) assert.equal(entry.file[key], old.source[key]);
    assert.equal(entry.file.intentId, old.intentId);
    assert.equal(entry.file.requestId, old.request?.requestId);
    assert.equal(entry.file.transferId, old.transferId);
    assert.deepEqual(entry.file.actions.map(button => button.label), ['关闭文件']);
    assert.equal(await row(to, idOfSource).getByRole('button', { name: '继续下载文件', exact: true }).count(), 0);
    return entry;
  }

  const requestReceipt = async (from, text) => {
    result.textReceipts.push(await assertProductTextRecipients({ pages, reads, from,
      recipients: [0, 1, 2].filter(i => i !== from), text }));
  };
  const old = await submit(0, 5, 'generation-original');
  const side = await submit(1, 1, 'generation-independent');
  const oldPeer = await bindings();
  const initial = result.initial = await snapshots();
  for (const [index, s] of initial.entries()) {
    assert.deepEqual(s.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    assert.deepEqual(contentFrames(s.frames), []);
    assert.deepEqual(s.downloads, []);
    assert.equal(s.reservedBytes, result.readyBudgets[index]);
  }
  const [active, ...oldWaits] = old.inputs;
  const first = result.first = {};
  await receive(observeOriginalConsumption);
  await receive(holdProductWriteSettlement);
  await receive(observeCancellationWriter);
  await start(1, active, '接收文件');
  await until(() => receive(() => !!window.__releaseMultiWrite), 'original write native settlement retained');
  const original = first.original = await record(active);
  assert.equal(original.state, 'transferring');
  const originalPeer = oldPeer[0].recipient;
  const activeState = await snapshot(1);
  const requests = activeState.frames.filter(frame => frame.type === 'file-source-request' && frame.requestId === original.request.requestId
    && frame.direction === 'sent' && frame.channelId === originalPeer.peer.fileChannelId);
  assert.equal(requests.length, 1);
  first.wire = requests[0];
  const wire = Object.fromEntries(originalRequestKeys.map(key => [key, requests[0][key]]));
  assert.deepEqual(wire, { type: 'file-source-request', version: requests[0].version, ...original.request });
  first.token = activeState.downloads.find(item => item.type === 'register');
  assert.ok(first.token);
  assert.deepEqual(await receive(() => window.__generationConsumption), { token: first.token.token, trusted: true, replays: [] });
  await receive(({ fileChannelId, data }) => {
    const channel = window.__downloadProbe.channels[fileChannelId], send = channel.send.bind(channel);
    window.__s157OldSend = () => {
      const before = channel.readyState;
      if (before !== 'closed') return { before, sent: false };
      try { send(data); return { before, sent: true }; }
      catch (error) { return { before, sent: false, name: error.name }; }
    };
  }, { fileChannelId: originalPeer.peer.fileChannelId, data: JSON.stringify(wire) });

  const originalResources = await resources();
  const oldWaiting = oldWaits.slice(0, 3);
  first.waiting = [];
  for (const input of oldWaiting) first.waiting.push(await queue(input));
  assert.deepEqual(await resources(), originalResources);
  await screenshot(1, 'generation-old-queued', id(oldWaiting[2]), 'queued');
  const healthy = await finish(2, active, await start(2, active, '接收文件'), true);
  await requestReceipt(0, old.text);
  await requestReceipt(1, side.text);
  await reads[2](holdProductWriteSettlement);
  const independent = side.inputs[0];
  const sideSelection = await start(2, independent, '接收文件');
  await until(() => reads[2](() => !!window.__releaseMultiWrite), 'independent peer native write retained');
  const sideActive = await state(2, id(independent));
  const sideConnection = await readEndpoint(2, 1);
  assert.equal(sideActive.memberId, receiverId);
  assert.equal(sideActive.state, 'transferring');

  const currentPeer = await reload(oldPeer, old.inputs);
  const pending = first.pending = await record(active);
  assert.ok(['cancelled', 'failed'].includes(pending.state));
  assert.equal(pending.available, false); assert.equal(pending.cleanup, 'pending');
  for (const key of ['source', 'request', 'intentId', 'transferId', 'memberId']) assert.deepEqual(pending[key], original[key]);
  first.oldRevoked = [];
  for (const [i, input] of oldWaiting.entries()) first.oldRevoked.push(await revoked(input, first.waiting[i]));
  first.synchronousRevocation = await synchronousRevocation(first.waiting);
  first.healthyHistory = await revoked(active, healthy.received, 2);
  first.oldPendingResources = await resources();
  assert.ok(first.oldPendingResources.bytes > result.readyBudgets[1]);
  assert.equal(first.oldPendingResources.slots.filter(slot => slot.busy && slot.src === 'about:blank').length, 1);
  assert.equal(first.oldPendingResources.downloads.filter(event => event.token === first.token.token && event.type === 'remove').length, 1);
  const pendingSnapshot = await snapshot(1);
  assert.equal(pendingSnapshot.protecting, 1);
  assert.equal(pendingSnapshot.requestActivity, 1);
  assert.ok(pendingSnapshot.fileActivity > 0);
  assert.equal(await receive(() => window.__cancellationWriter.releaseCalls), 0);
  assert.deepEqual(await state(2, id(independent)), sideActive);
  assert.deepEqual((await readEndpoint(2, 1)).peer, sideConnection.peer);
  assert.equal(await receive(() => window.__catalogOwner().fileReceiver.activeCount), 1);
  await phase(active, 'pending');
  check('real-source-reload-preserves-room-member-and-opens-new-peer-hellos-while-revoking-old-queued');

  await reads[2](() => window.__releaseMultiWrite());
  const sideDelivery = await finish(2, independent, sideSelection, true);
  assert.equal(sideDelivery.received.intentId, sideActive.intentId);
  assert.equal(sideDelivery.received.transferId, sideActive.transferId);
  assert.equal((await record(active)).cleanup, 'pending');
  await screenshot(2, 'generation-independent-delivered', id(independent), 'delivered');
  check('unchanged-peer-keeps-active-identity-and-finishes-an-independent-native-download-during-old-cleanup');

  const fresh = await submit(0, 3, 'generation-reloaded');
  await requestReceipt(0, fresh.text);
  const order = [fresh.inputs[1], fresh.inputs[0], fresh.inputs[2]];
  first.fresh = [];
  const beforeQueue = await resources();
  for (const input of order) {
    const selected = await queue(input);
    assert.equal(selected.source.sourceGeneration, currentPeer[0].recipient.generations.remote);
    assert.ok(!first.waiting.some(old => old.intentId === selected.intentId));
    assert.notEqual(selected.intentId, original.intentId);
    first.fresh.push(selected);
  }
  assert.deepEqual(await resources(), beforeQueue);
  assert.ok(fresh.inputs.every(input => input.documentEpochMs === currentPeer[0].sender.epoch));
  assert.ok(old.inputs.every(input => input.documentEpochMs === oldPeer[0].sender.epoch));
  assert.notEqual(old.inputs[0].documentEpochMs, fresh.inputs[0].documentEpochMs);

  first.late = [];
  async function replay(label) {
    const before = await snapshots();
    const consumed = await receive(label => window.__replayGenerationConsumption(label), label);
    assert.equal(consumed.token, first.token.token);
    const oldSend = await receive(() => window.__s157OldSend());
    assert.deepEqual(oldSend, { before: 'closed', sent: false, name: 'InvalidStateError' });
    const after = await snapshots();
    const evidence = snapshot => ({ received: snapshot.received, sources: snapshot.sources.map(source => ({
      ...source, targets: source.targets.map(({ path, ...target }) => target),
    })), content: contentFrames(snapshot.frames), counters: snapshot.counters, downloads: snapshot.downloads,
      reservedBytes: snapshot.reservedBytes, iframes: snapshot.iframes, protecting: snapshot.protecting,
      rows: snapshot.rows.map(({ id, file: { path, receivers, ...file } }) => ({ id, file,
        receivers: receivers?.map(({ path, ...receiver }) => receiver) })) });
    assert.deepEqual(after.map(evidence), before.map(evidence));
    first.late.push({ label, consumed, oldSend, before: before.map(evidence), after: after.map(evidence) });
  }
  await replay('queued');
  await phase(order[0], 'queued');
  check('fresh-file-objects-queue-without-preparing-and-retired-callbacks-cannot-change-the-new-queue');

  await receive(() => window.__releaseMultiWrite());
  await until(async () => !(await record(active)) && (await record(order[0]))?.state === 'ready', 'old cleanup settles and only new head is ready');
  await until(() => receive(baseline => window.__catalogResources.usedBytes === baseline
    && !window.__catalogOwner().fileActivity.size, result.readyBudgets[1]), 'old native payload released');
  first.writer = await receive(() => window.__cancellationWriter);
  first.write = await receive(() => window.__multiWrite);
  assert.equal(first.writer.closedError, 'AbortError');
  assert.equal(first.writer.releaseCalls, 1);
  assert.ok(first.writer.releasedAt >= first.write.releasedAt);
  assert.equal(await receive(() => window.__catalogOwner().fileReceiver.activeCount), 0);
  first.beforeContinue = await snapshot(1);
  assert.deepEqual(await record(order[0]), { ...first.fresh[0], state: 'ready' });
  for (let i = 1; i < order.length; i++) assert.deepEqual(await record(order[i]), first.fresh[i]);
  assert.equal(first.beforeContinue.downloads.filter(item => item.type === 'register').length, 1);
  assert.deepEqual(first.beforeContinue.frames.filter(frame => frame.type === 'file-source-request' && frame.direction === 'sent'), [first.wire]);
  first.browserCancelled = await until(() => {
    const begin = result.browserDownloadEvents.find(event => event.index === 1 && event.type === 'downloadWillBegin' && event.url.endsWith(first.token.token));
    const end = begin && result.browserDownloadEvents.find(event => event.index === 1 && event.type === 'downloadProgress'
      && event.guid === begin.guid && event.state === 'canceled');
    return end && { begin, end };
  }, 'passive Chrome cancellation for old token');
  first.cancelledItems = (await items(1)).filter(item => item.url.endsWith(first.token.token));
  assert.ok(first.cancelledItems.every(item => item.state !== 2));
  await until(async () => (await readdir(result.browsers[1].directory)).length === 0, 'old cancelled download leaves no files');
  await replay('ready');
  await phase(order[0], 'ready');
  check('real-old-write-cleanup-releases-one-head-to-ready-without-downloading-and-cancelled-native-path-is-empty');

  const newDelivery = await finish(1, order[0], await start(1, order[0], '继续下载文件'));
  assert.equal(newDelivery.received.intentId, first.fresh[0].intentId);
  assert.notEqual(newDelivery.received.request.requestId, original.request.requestId);
  assert.notEqual(newDelivery.received.transferId, original.transferId);
  assert.notEqual(newDelivery.registered.token, first.token.token);
  await replay('delivered');
  await phase(order[0], 'delivered');
  check('new-trusted-continue-keeps-new-intent-through-native-SHA-and-old-callback-does-not-change-delivery');

  const second = result.second = { ready: await record(order[1]), queued: await record(order[2]) };
  assert.deepEqual(second.ready, { ...first.fresh[1], state: 'ready' });
  assert.deepEqual(second.queued, first.fresh[2]);
  await screenshot(1, 'generation-old-ready-before-reload', id(order[1]), 'ready');
  const preSecond = await snapshot(1);
  const finalPeer = await reload(currentPeer, fresh.inputs);
  second.synchronousRevocation = await synchronousRevocation([second.ready, second.queued], first.synchronousRevocation.observationCount);
  second.revoked = [await revoked(order[1], second.ready), await revoked(order[2], second.queued)];
  second.history = await revoked(order[0], newDelivery.received);
  const afterSecond = await snapshot(1);
  assert.deepEqual(afterSecond.downloads, preSecond.downloads);
  assert.deepEqual(contentFrames(afterSecond.frames), contentFrames(preSecond.frames));
  assert.equal(afterSecond.requestActivity, 0);
  assert.equal(afterSecond.protecting, 0);
  await screenshot(1, 'generation-old-ready-revoked', id(order[1]), 'cancelled');

  const final = await submit(0, 2, 'generation-reloaded-again');
  await requestReceipt(0, final.text);
  assert.ok(final.inputs.every(input => input.documentEpochMs === finalPeer[0].sender.epoch));
  const last = final.inputs[0];
  const lastSelection = await start(1, last, '接收文件');
  const lastDelivery = await finish(1, last, lastSelection, true);
  assert.equal(lastDelivery.received.source.sourceGeneration, finalPeer[0].recipient.generations.remote);
  assert.ok(!first.fresh.some(chosen => chosen.intentId === lastDelivery.received.intentId));
  assert.notEqual(lastDelivery.registered.token, newDelivery.registered.token);
  assert.equal((await record(final.inputs[1])).state, 'idle');
  await screenshot(1, 'generation-second-reload-delivered', id(last), 'delivered');
  check('real-second-reload-revokes-ready-and-queued-and-only-a-fresh-selection-produces-native-SHA');

  result.final = await snapshots();
  const allowed = [id(active), id(order[0]), id(last)];
  assert.deepEqual(result.final[1].frames.filter(frame => frame.type === 'file-source-request' && frame.direction === 'sent')
    .map(frame => frame.sourceId), allowed);
  for (const replacement of result.replacements) {
    for (const input of result.inputs.filter(input => input.from === 0 && input.documentEpochMs === replacement.ownBefore.epoch && !allowed.includes(id(input))))
      assert.ok(!replacement.ownBefore.fileReads.some(read => read.identity === input.identity));
  }
  const currentReads = await reads[0](() => window.__batchFiles.reads);
  assert.ok(!currentReads.some(read => read.identity === final.inputs[1].identity));
  result.healthyFileRechecked = await hashFile(healthy.item.filePath);
  assert.deepEqual(result.healthyFileRechecked, healthy.expected);
  assert.deepEqual((await items(2)).find(item => item.id === healthy.item.id), healthy.item);
  const { path: initialPath, ...initialHistory } = first.healthyHistory.file;
  const { path: finalPath, ...finalHistory } = (await revoked(active, healthy.received, 2)).file;
  assert.deepEqual(finalHistory, initialHistory);
  result.healthyPathSamples = [initialPath, finalPath];
  assert.deepEqual(result.final.map(s => s.protecting), [0, 0, 0]);
  result.receiverOwners = await Promise.all(reads.map(read => read(() => {
    const receiver = window.__catalogOwner().fileReceiver;
    return { size: receiver.size, activeCount: receiver.activeCount };
  })));
  for (const [index, receiver] of result.receiverOwners.entries())
    assert.deepEqual(receiver, { size: result.final[index].received.length, activeCount: 0 });
  check('old-system-file-and-history-retain-original-identity-and-wait-only-files-never-read-or-requested');
}
