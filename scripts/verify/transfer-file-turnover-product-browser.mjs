import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { failNextWrite } from './transfer-file-retry-product-browser.mjs';
import { observeOriginalConsumption } from './transfer-file-queue-generation-product-browser.mjs';
import { observeRoomOwners, assertReleasedOwners, readCurrentRoom } from './transfer-file-queue-room-product-browser.mjs';
import { assertProductTextRecipients } from './transfer-file-product-receipts.mjs';
import { hashFile } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Test observations retain actual references; they do not stand in for product
// ownership or a heap/GC measurement. Historical messages and probe logs may grow.
function readTurnoverResources() {
  const o = window.__catalogOwner(), owners = window.__turnoverOwners ??= [];
  let identity = owners.findIndex(item => item.rtc === o.rtc && item.sender === o.fileSender && item.receiver === o.fileReceiver);
  if (identity < 0) identity = owners.push({ rtc: o.rtc, sender: o.fileSender, receiver: o.fileReceiver }) - 1;
  const events = window.__downloadProbe.downloads;
  return {
    epoch: performance.timeOrigin, owner: identity, room: o.view.roomCode, member: o.view.selfId,
    sources: o.fileSources.size, draft: o.fileDraft.entries().length,
    sender: { size: o.fileSender.size, active: o.fileSender.activeCount },
    receiver: { size: o.fileReceiver.size, active: o.fileReceiver.activeCount },
    peers: window.__productPeers().map(peer => {
      const catalog = o.rtc.files.catalog(peer.memberId);
      return { ...peer, generations: o.rtc.files.generations(peer.memberId), catalog: {
        busy: catalog.busy, local: catalog.localSources, remote: catalog.remoteSources,
      } };
    }),
    retirements: window.__productFileCleanup(), fileActivity: o.fileActivity.size, requestActivity: o.requestActivity.size,
    protecting: o.protectingLeave, unload: window.__downloadProbe.beforeUnload.size,
    wake: o.wakeDesired, cleanupFailed: o.fileCleanupFailed, bytes: window.__catalogResources.usedBytes,
    tokens: events.filter(e => e.type === 'register').map(e => ({ token: e.token,
      removes: events.filter(r => r.type === 'remove' && r.token === e.token).length })),
    slots: window.__catalogSlots?.() ?? [], iframes: document.querySelectorAll('iframe').length,
  };
}

function assertDrained(sample, budget, peerCount = 2) {
  for (const field of ['sources', 'draft', 'fileActivity', 'requestActivity', 'unload']) assert.equal(sample[field], 0, field);
  assert.deepEqual(sample.sender, { size: 0, active: 0 });
  assert.deepEqual(sample.receiver, { size: 0, active: 0 });
  assert.deepEqual(sample.retirements, { pending: 0, failed: false });
  assert.equal(sample.protecting, false); assert.equal(sample.wake, false); assert.equal(sample.cleanupFailed, false);
  assert.equal(sample.bytes, budget); assert.equal(sample.peers.length, peerCount);
  for (const peer of sample.peers) assert.deepEqual(peer.catalog, { busy: false, local: [], remote: [] });
  assert.ok(sample.tokens.every(token => token.removes === 1));
  assert.ok(sample.slots.length <= 6 && sample.slots.every(slot => !slot.busy && slot.connected));
  assert.equal(sample.iframes, sample.slots.length);
}

export async function verifyContinuousFileTurnover({ pages, reads, result, report, check, roomCode,
  snapshots, state, items, row, action, screenshot, submit, resources, start, finish, localAction, closeSources }) {
  const started = performance.now();
  result.turnover = { design: 'Eight batches: 40 then seven times 8 main sources, plus one independent source per batch. ' +
    'Each batch saves five files, including a repeat; one recoverable failure adds one save. ' +
    'More than six registrations per surviving receiver exercises reuse of the bounded pool, not allocation of all six slots.',
    rounds: [], transitions: [], oldCallbacks: [] };
  const evidence = result.turnover;
  const readResources = () => Promise.all(reads.map(read => read(readTurnoverResources)));
  let baseline = await readResources();
  evidence.initial = baseline;
  for (const [i, sample] of baseline.entries()) assertDrained(sample, result.readyBudgets[i]);
  const receipt = async (from, text) => {
    const proof = await assertProductTextRecipients({ pages, reads, from, recipients: [0, 1, 2].filter(i => i !== from), text });
    result.textReceipts.push(proof); return proof;
  };
  async function physical() {
    return Promise.all(result.browsers.map(async browser => Promise.all((await readdir(browser.directory)).sort()
      .map(async name => ({ name, ...await hashFile(path.join(browser.directory, name)) })))));
  }
  async function assertPhysicalComplete() {
    const expected = result.browsers.map((_, to) => result.deliveries.filter(delivery => delivery.to === to)
      .map(delivery => ({ name: path.basename(delivery.item.filePath), ...delivery.expected })).sort((a, b) => a.name.localeCompare(b.name)));
    const actual = await until(async () => {
      const files = await physical();
      return files.every((list, i) => list.length === expected[i].length && list.every(file => expected[i].some(e => e.name === file.name))) && files;
    }, 'all native downloads settled without temporary or failed files');
    for (let i = 0; i < actual.length; i++) assert.deepEqual([...actual[i]].sort((a, b) => a.name.localeCompare(b.name)), expected[i]);
    return actual;
  }
  async function callbacks(phase) {
    const before = await reads[1](readCurrentRoom);
    const replay = await reads[1](phase => window.__replayGenerationConsumption?.(phase), phase);
    assert.ok(replay?.trusted && replay.token);
    assert.equal(replay.token, evidence.rounds[0].token);
    const oldSend = phase.includes('generation') || phase.includes('room')
      ? await reads[1](() => window.__turnoverClosedSend()) : undefined;
    if (oldSend) assert.deepEqual(oldSend, { state: 'closed', error: 'InvalidStateError' });
    const after = await reads[1](readCurrentRoom);
    assert.deepEqual(after, before);
    evidence.oldCallbacks.push({ phase, replay, oldSend, before, after });
  }
  function directoryFrames(round, snapshots, operation) {
    const proof = [];
    for (const input of round.inputs) for (const to of [0, 1, 2].filter(i => i !== input.from)) {
      const source = round.directory[input.from].sources.find(source => source.sourceId === input.sourceId)
        .targets.find(target => target.memberId === result.members[to]).source;
      const local = round.before[input.from].peers.find(peer => peer.memberId === result.members[to]);
      const remote = round.before[to].peers.find(peer => peer.memberId === result.members[input.from]);
      const frames = snapshots[input.from].frames, received = snapshots[to].frames;
      const matching = (list, channelId, direction) => list.filter(frame => frame.type === 'file-source-' + operation
        && frame.channelId === channelId && frame.direction === direction
        && ['sourceId', 'sourceGeneration', 'sourceSequence'].every(key => frame[key] === source[key]));
      const sent = matching(frames, local.fileChannelId, 'sent'), incoming = matching(received, remote.fileChannelId, 'received');
      assert.equal(sent.length, 1); assert.equal(incoming.length, 1);
      for (const key of operation === 'add' ? ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType']
        : ['sourceId', 'sourceGeneration', 'sourceSequence']) assert.equal(sent[0][key], source[key]);
      for (const key of Object.keys(sent[0]).filter(key => !['channelId', 'direction', 'trusted', 'atMs'].includes(key)))
        assert.equal(incoming[0][key], sent[0][key]);
      const ack = (list, channelId, direction) => list.filter(frame => frame.type === 'file-source-ack'
        && frame.channelId === channelId && frame.direction === direction
        && frame.sourceGeneration === source.sourceGeneration && frame.catalogSequence === sent[0].catalogSequence);
      const localAck = ack(frames, local.fileChannelId, 'received'), remoteAck = ack(received, remote.fileChannelId, 'sent');
      assert.equal(localAck.length, 1); assert.equal(remoteAck.length, 1);
      assert.ok(incoming[0].trusted && localAck[0].trusted);
      proof.push({ from: input.from, to, source, sent: sent[0], received: incoming[0], ack: localAck[0], remoteAck: remoteAck[0] });
    }
    return proof;
  }
  async function released(label) {
    const list = await until(async () => {
      const current = await Promise.all(reads.map(read => read(label => window.__roomOwnerSamples[label](), label)));
      return current.every(owner => ['rtc', 'sender', 'receiver'].every(key => owner.disposals[key]?.state === 'complete')
        && owner.channels.flat().every(state => state === 'closed')) && current;
    }, label + ' original owner disposal');
    assertReleasedOwners(list); return list;
  }
  async function reloadSource() {
    const detail = { type: 'source-reload', before: await readResources(), resumes: [] };
    evidence.transitions.push(detail);
    const onSocket = socket => socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      let frame; try { frame = JSON.parse(payload); } catch { return; }
      if (frame.type === 'resume-accepted') detail.resumes.push({ roomCode: frame.roomCode, memberId: frame.memberId });
    });
    pages[0].on('websocket', onSocket);
    try {
      await pages[0].bringToFront(); await pages[0].reload({ waitUntil: 'domcontentloaded' });
      await pages[0].locator('#transfer-app[data-screen=chat]').waitFor();
      for (const read of reads) await until(() => read(() => window.__productPeers().length === 2
        && window.__productPeers().every(peer => window.__catalogOwner().rtc.files.ready(peer.memberId))), 'all replacement file peers ready');
    } finally { pages[0].off('websocket', onSocket); }
    detail.after = await readResources();
    assert.ok(detail.resumes.some(frame => frame.roomCode === roomCode && frame.memberId === result.members[0]));
    assert.notEqual(detail.after[0].epoch, detail.before[0].epoch);
    for (let i = 0; i < 3; i++) {
      const before = detail.before[i], after = detail.after[i];
      assert.equal(after.member, before.member); assert.equal(after.room, before.room);
      assertDrained(after, result.readyBudgets[i]);
      if (i) { assert.equal(after.epoch, before.epoch); assert.equal(after.owner, before.owner); }
      const changedPeers = before.peers.filter(peer => i === 0 || peer.memberId === result.members[0]);
      for (const old of changedPeers) {
        const next = after.peers.find(peer => peer.memberId === old.memberId);
        assert.notEqual(next.generations.local, old.generations.local);
        assert.notEqual(next.generations.remote, old.generations.remote);
        if (i) assert.notEqual(next.fileChannelId, old.fileChannelId);
      }
    }
    detail.closed = await Promise.all([1, 2].map(i => reads[i](id => window.__downloadProbe.channels[id].readyState,
      detail.before[i].peers.find(peer => peer.memberId === result.members[0]).fileChannelId)));
    assert.deepEqual(detail.closed, ['closed', 'closed']);
    await callbacks('generation-drained');
    baseline = detail.after;
    check('continuous-source-reload-keeps-receivers-and-original-member-but-replaces-native-generations');
  }
  async function replaceRoom() {
    const label = 'turnover-old-room';
    const detail = { type: 'room-replacement', before: await readResources(),
      owners: await Promise.all(reads.map(read => read(observeRoomOwners, label))) };
    evidence.transitions.push(detail);
    for (const page of pages) { await page.bringToFront(); await exitTransferRoom(page); }
    detail.released = await released(label);
    detail.lobby = await Promise.all(reads.map(read => read(() => ({ bytes: window.__catalogResources.usedBytes,
      slots: window.__catalogSlots?.() ?? [], protection: window.__downloadProbe.beforeUnload.size }))));
    for (const lobby of detail.lobby) {
      assert.equal(lobby.bytes, 0); assert.equal(lobby.protection, 0); assert.ok(lobby.slots.every(slot => !slot.busy));
    }
    await pages[1].bringToFront(); await pages[1].getByRole('button', { name: '创建房间', exact: true }).click();
    await pages[1].locator('#transfer-app[data-screen=chat]').waitFor();
    const nextCode = await readTransferRoomCode(pages[1]); assert.notEqual(nextCode, roomCode); roomCode = nextCode;
    for (const i of [0, 2]) { await pages[i].bringToFront(); await pages[i].getByLabel('房间码', { exact: true }).fill(roomCode); }
    for (const read of reads) await until(() => read(() => window.__productPeers().length === 2
      && window.__productPeers().every(peer => window.__catalogOwner().rtc.files.ready(peer.memberId))), 'new room ready');
    result.members = await Promise.all(reads.map(read => read(() => window.__catalogOwner().view.selfId)));
    detail.after = await readResources();
    assert.equal(new Set([...detail.before, ...detail.after].map(sample => sample.member)).size, 6);
    for (const [i, sample] of detail.after.entries()) {
      assert.equal(sample.epoch, detail.before[i].epoch); assert.notEqual(sample.owner, detail.before[i].owner);
      assertDrained(sample, result.readyBudgets[i]);
    }
    await callbacks('room-drained'); baseline = detail.after;
    check('continuous-same-document-room-replacement-releases-old-owners-before-next-batches');
  }

  await reads[1](observeOriginalConsumption);
  try {
    for (let round = 0; round < 8; round++) {
      if (round === 4) await reloadSource();
      if (round === 6) await replaceRoom();
      const phase = round >= 6 ? 'room' : round >= 4 ? 'generation' : 'original';
      const current = { round, phase, before: await readResources(), inputOffset: result.inputs.length,
        deliveryOffset: result.deliveries.length };
      evidence.rounds.push(current); report.stage = 'continuous-round-' + round;
      for (const [i, sample] of current.before.entries()) {
        assertDrained(sample, result.readyBudgets[i]);
        for (const key of ['epoch', 'owner', 'room', 'member', 'peers']) assert.deepEqual(sample[key], baseline[i][key], key);
      }
      const before = await snapshots();
      const main = await submit(0, round === 0 ? 40 : 8, 'turnover-' + round), side = await submit(2, 1, 'turnover-side-' + round);
      const files = main.inputs, first = files.at(-1), ids = files.map(file => file.sourceId);
      current.inputs = [...files, ...side.inputs]; current.directory = await snapshots();
      for (const [i, sample] of current.directory.entries()) {
        assert.deepEqual(sample.counters, before[i].counters); assert.equal(sample.binaryBytes, before[i].binaryBytes);
        assert.deepEqual(sample.downloads, before[i].downloads); assert.equal(sample.iframes, before[i].iframes);
        assert.equal(sample.reservedBytes, result.readyBudgets[i]);
        const frames = sample.frames.slice(before[i].frames.length);
        assert.ok(frames.every(frame => ['file-source-add', 'file-source-ack'].includes(frame.type)));
        assert.equal(sample.requestActivity, 0); assert.equal(sample.fileActivity, 0);
      }
      current.addFrames = directoryFrames(current, current.directory, 'add');
      current.receipts = [await receipt(0, main.text), await receipt(2, side.text)];
      await reads[1](() => { delete window.__releaseMultiWrite; });
      await reads[1](holdProductWriteSettlement);
      if (round === 0) await reads[1](member => {
        const peer = window.__productPeers().find(peer => peer.memberId === member);
        const channel = window.__downloadProbe.channels[peer.fileChannelId], send = channel.send;
        channel.send = function(data) {
          const value = Reflect.apply(send, this, [data]);
          if (typeof data === 'string' && JSON.parse(data).type === 'file-source-request') {
            channel.send = send;
            window.__turnoverCapturedRequest = JSON.parse(data);
            window.__turnoverClosedSend = () => {
              if (channel.readyState !== 'closed') return { state: channel.readyState };
              try { Reflect.apply(send, channel, [data]); return { state: channel.readyState, sent: true }; }
              catch (error) { return { state: channel.readyState, error: error.name }; }
            };
          }
          return value;
        };
      }, result.members[0]);
      const selection = await start(1, first, '接收文件');
      await until(() => reads[1](() => !!window.__releaseMultiWrite && window.__multiWrite.hits === 1), 'this round native write gate');
      const occupied = await resources();
      current.active = await state(1, first.sourceId);
      if (round === 0) {
        evidence.originalRequest = await reads[1](() => window.__turnoverCapturedRequest);
        assert.equal(evidence.originalRequest.requestId, current.active.request.requestId);
      }
      const register = occupied.downloads.filter(event => event.type === 'register' && !selection.priorTokens.includes(event.token));
      assert.equal(register.length, 1);
      current.token = register[0].token;
      current.slot = occupied.slots.findIndex(slot => slot.busy && slot.src.endsWith(current.token));
      assert.ok(current.slot >= 0);
      for (const index of [3, 5, 2, 4]) {
        await action(1, ids[index], '接收文件');
        const queued = await state(1, ids[index]); assert.equal(queued.state, 'queued');
        assert.equal(queued.request, undefined); assert.equal(queued.transferId, undefined);
      }
      assert.deepEqual(await resources(), occupied);
      await localAction(ids[5], '取消等待', 'cancelled');
      await localAction(ids[5], '重试接收文件', 'queued');
      await localAction(ids[2], '关闭文件', 'closed');
      if ([0, 3, 4, 6, 7].includes(round)) await screenshot(1, 'turnover-' + round + '-queued', ids[5], 'queued');
      const healthy = await finish(2, first, await start(2, first, '接收文件'), true);
      const independent = await finish(1, side.inputs[0], await start(1, side.inputs[0], '接收文件'));
      selection.priorTokens.push(independent.registered.token);
      assert.equal((await state(1, first.sourceId)).state, 'transferring');
      if (round >= 4) await callbacks(phase + '-queued-' + round);
      await reads[1](() => window.__releaseMultiWrite());
      await finish(1, first, selection);
      await until(async () => (await state(1, ids[3]))?.state === 'ready', 'ordered ready head');
      await localAction(ids[3], '取消等待', 'cancelled');
      assert.equal((await state(1, ids[4])).state, 'ready');
      await localAction(ids[4], '关闭文件', 'closed');
      assert.equal((await state(1, ids[5])).state, 'ready');
      if (round >= 4) await callbacks(phase + '-ready-' + round);
      await finish(1, files[5], await start(1, files[5], '继续下载文件'), true);
      await finish(1, first, await start(1, first, '再次下载文件'), true);

      if (round === 3) {
        const file = files[6], previousTokens = await reads[1](() => window.__downloadProbe.downloads.filter(e => e.type === 'register').map(e => e.token));
        await reads[1](failNextWrite); await start(1, file, '接收文件');
        const failed = await until(async () => { const r = await state(1, file.sourceId); return r?.state === 'failed' && r.cleanup === 'complete' && r; }, 'one actual write failure cleaned');
        assert.equal(failed.errorStage, 'receive-write'); assert.equal(failed.errorName, 'QuotaExceededError');
        const injection = await reads[1](() => window.__retryWrite);
        assert.equal(injection.failures, 1); assert.equal(injection.releaseCalls, 1); assert.equal(injection.released, true);
        const token = await reads[1](old => window.__downloadProbe.downloads.find(e => e.type === 'register' && !old.includes(e.token)).token, previousTokens);
        const terminal = await until(() => {
          const begin = result.browserDownloadEvents.find(e => e.index === 1 && e.type === 'downloadWillBegin' && e.url.endsWith(token));
          const end = begin && result.browserDownloadEvents.find(e => e.guid === begin.guid && e.state === 'canceled');
          return end && { begin, end };
        }, 'failed native download cancellation');
        const recovery = await finish(1, file, await start(1, file, '重试接收文件'), true);
        assert.notEqual(recovery.received.intentId, failed.intentId);
        assert.notEqual(recovery.received.transferId, failed.transferId);
        assert.notEqual(recovery.received.request.requestId, failed.request.requestId);
        assert.notEqual(recovery.registered.token, token);
        current.failure = { failed, injection, token, terminal, recovery };
      }
      current.healthy = { record: await state(2, first.sourceId), item: (await items(2)).find(item => item.id === healthy.item.id),
        physical: await hashFile(healthy.item.filePath) };
      assert.deepEqual(current.healthy, { record: healthy.received, item: healthy.item, physical: healthy.expected });
      const healthyTokens = await reads[2](() => window.__downloadProbe.downloads.filter(e => e.type === 'register').length);
      assert.equal(healthyTokens, round + 1);
      const used = new Set([first.sourceId, ids[5], ...(round === 3 ? [ids[6]] : [])]);
      const skipped = files.filter(file => !used.has(file.sourceId));
      current.neverStarted = skipped.map(file => file.sourceId);
      const sourceReads = await reads[0](() => window.__batchFiles.reads);
      assert.ok(skipped.every(file => !sourceReads.some(read => read.identity === file.identity)));
      const final = await snapshots();
      for (const i of [1, 2]) for (const file of skipped) {
        assert.ok(!final[i].frames.some(frame => frame.sourceId === file.sourceId && ['file-source-request', 'file-offer'].includes(frame.type)));
      }
      if (round >= 4) await callbacks(phase + '-delivered-' + round);
      await closeSources(current.inputs);
      current.closeFrames = directoryFrames(current, result.closed, 'close');
      current.after = await until(async () => {
        const samples = await readResources();
        return samples.every(sample => sample.retirements.pending === 0 && sample.tokens.every(token => token.removes === 1)
          && sample.slots.every(slot => !slot.busy)) && samples;
      }, 'all round tokens slots and retired file peers settled');
      for (const [i, sample] of current.after.entries()) {
        assertDrained(sample, result.readyBudgets[i]);
        for (const key of ['epoch', 'owner', 'room', 'member', 'peers']) assert.deepEqual(sample[key], current.before[i][key]);
      }
      current.physical = await assertPhysicalComplete();
      current.elapsedMs = performance.now() - started;
      assert.equal(result.deliveries.length - current.deliveryOffset, round === 3 ? 6 : 5);
      check('continuous-round-' + round + '-batch-queue-native-SHA-and-all-resource-baselines');
    }
    assert.equal(evidence.rounds.length, 8);
    assert.equal(result.inputs.length, 104);
    assert.equal(result.deliveries.length, 41);
    assert.deepEqual(pages.map((_, i) => result.loadedScripts.filter(load => load.index === i).length), [2, 1, 1]);
    const receiverEpoch = evidence.initial[1].epoch;
    assert.ok(evidence.rounds.every(round => round.after[1].epoch === receiverEpoch));
    const slotCounts = {};
    for (const round of evidence.rounds) slotCounts[round.slot] = (slotCounts[round.slot] ?? 0) + 1;
    evidence.slotReuse = { mainSelectionsBySlot: slotCounts, actualSlots: evidence.rounds.at(-1).after.map(sample => sample.slots.length),
      receiverRegistrations: evidence.rounds.at(-1).after[1].tokens.length };
    for (const [to, sample] of evidence.rounds.at(-1).after.entries()) {
      const expectedTokens = result.deliveries.filter(delivery => delivery.to === to).map(delivery => delivery.registered.token);
      if (to === 1) expectedTokens.push(evidence.rounds[3].failure.token);
      assert.equal(new Set(sample.tokens.map(item => item.token)).size, sample.tokens.length);
      assert.deepEqual(sample.tokens.map(item => item.token).sort(), expectedTokens.sort());
    }
    assert.ok(evidence.slotReuse.receiverRegistrations > 12);
    assert.ok(Object.values(slotCounts).some(count => count > 1));
    await Promise.all(reads.map(read => read(observeRoomOwners, 'turnover-final')));
    for (const page of pages) { await page.bringToFront(); await exitTransferRoom(page); }
    evidence.finalOwners = await released('turnover-final');
    evidence.finalResources = await Promise.all(reads.map(read => read(() => ({
      bytes: window.__catalogResources.usedBytes, busySlots: (window.__catalogSlots?.() ?? []).filter(slot => slot.busy).length,
      protecting: window.__downloadProbe.beforeUnload.size, retirements: window.__productFileCleanup(),
    }))));
    for (const sample of evidence.finalResources) assert.deepEqual(sample, {
      bytes: 0, busySlots: 0, protecting: 0, retirements: { pending: 0, failed: false },
    });
    evidence.physical = await assertPhysicalComplete();
    result.finalFiles = evidence.physical.map(files => files.map(file => file.name));
    evidence.elapsedMs = performance.now() - started;
    check('continuous-eight-batches-104-sources-41-native-files-original-owner-disposal-before-Chrome-close');
  } finally { await reads[1](() => window.__releaseMultiWrite?.()).catch(() => {}); }
}
