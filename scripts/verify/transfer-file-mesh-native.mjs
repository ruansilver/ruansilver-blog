import assert from 'node:assert/strict';
import path from 'node:path';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';

// The existing observer binds each native PC and channel to the authoritative
// member ID. It retains metadata, without retaining text, SDP or file payloads.
export const fileMeshObservationScript = meshObserverScript;

export async function verifyFileMeshNative({ pages, report, root, row, offerFile, diskHash,
  prepareReceive, capture, dialog, verifyNativeWindow, setStage, mode = 'normal' }) {
  assert.equal(pages.length, 6);
  assert.ok(['normal', 'faults'].includes(mode));
  const evidence = report.fileMesh = { mode, meshes: [], broadcasts: [], texts: [], paths: [], faults: [],
    boundary: 'Six independent headed Chrome contexts, actual signed local room and native RTC. Product disk-backed source File and real GTK saves. Native dialogs are serialized. File metadata and exact DataChannel bytes are observed. Local routes and injected post-native write gates are recorded separately.' };
  const member = page => page.evaluate(() => window.__nativeProduct.memberId);
  const code = await pages[0].locator('[data-action=copy-code]').textContent();

  async function connected(group, id) {
    const ids = (await Promise.all(group.map(member))).sort();
    assert.equal(new Set(ids).size, group.length);
    for (const page of group) {
      await page.waitForFunction(ids => {
        const state = window.__mesh;
        const live = state.pairs.filter(pair => pair.pc.connectionState !== 'closed');
        return document.querySelector('#transfer-app')?.dataset.connection === 'connected'
          && JSON.stringify(state.members.map(item => item.memberId).sort()) === JSON.stringify(ids)
          && live.length === ids.length - 1
          && live.every(pair => pair.pc.connectionState === 'connected'
            && pair.pc.signalingState === 'stable' && state.validChannels(pair.channels));
      }, ids, { timeout: 30000 });
    }
    const endpoints = await Promise.all(group.map(page => page.evaluate(() => ({
      memberId: window.__mesh.selfId, errors: window.__mesh.errors,
      peers: window.__mesh.pairs.filter(pair => pair.pc.connectionState !== 'closed').map(pair => ({
        memberId: pair.remoteMemberId, index: pair.index, connectionState: pair.pc.connectionState,
        channels: pair.channels.map(channel => ({ label: channel.label, protocol: channel.protocol,
          readyState: channel.readyState, ordered: channel.ordered,
          maxRetransmits: channel.maxRetransmits, maxPacketLifeTime: channel.maxPacketLifeTime })) })) }))));
    for (const endpoint of endpoints) {
      assert.deepEqual(endpoint.errors, []);
      const previous = evidence.meshes[0]?.endpoints.find(item => item.memberId === endpoint.memberId);
      if (previous) for (const peer of endpoint.peers) {
        const original = previous.peers.find(item => item.memberId === peer.memberId);
        if (original) assert.equal(peer.index, original.index, 'surviving native PC identity');
      }
      assert.deepEqual(endpoint.peers.map(peer => peer.memberId).sort(), ids.filter(id => id !== endpoint.memberId));
      for (const peer of endpoint.peers) {
        assert.deepEqual(peer.channels.map(channel => channel.label).sort(), ['transfer-file-v1', 'transfer-text-v1']);
        assert.ok(peer.channels.every(channel => channel.protocol === channel.label && channel.readyState === 'open'
          && channel.ordered && channel.maxRetransmits === null && channel.maxPacketLifeTime === null));
      }
    }
    const record = { id, members: ids, endpoints, connectedEndpoints: endpoints.reduce((sum, item) => sum + item.peers.length, 0) };
    assert.equal(record.connectedEndpoints, group.length * (group.length - 1));
    evidence.meshes.push(record);
    return record;
  }

  async function join(page) {
    await page.getByLabel('房间码', { exact: true }).fill(code);
    await page.getByRole('button', { name: '加入', exact: true }).click();
    await page.waitForSelector('#transfer-app[data-screen=chat]');
  }

  async function rename(page, name) {
    await page.getByRole('button', { name: /^成员，/ }).click();
    await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill(name);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('button', { name: '关闭成员', exact: true }).click();
    await page.waitForFunction(name => window.__mesh.members.find(item => item.memberId === window.__mesh.selfId)?.displayName === name, name);
  }

  async function broadcastText(source, group, id) {
    const sourceMemberId = await member(source);
    const expectedMembers = (await Promise.all(group.filter(page => page !== source).map(member))).sort();
    const value = `native-mesh-${mode}-${id} 原文 <>&\n第二行`;
    const sourceFrameOffset = await source.evaluate(() => window.__mesh.frames.length);
    const submittedAtMs = Date.now();
    await source.getByLabel('输入消息').fill(value);
    await source.getByRole('button', { name: '发送', exact: true }).click();
    const message = source.locator('[data-message-id].is-own').last();
    const messageId = await message.getAttribute('data-message-id');
    assert.ok(messageId.startsWith(sourceMemberId + ':'));
    const sequence = Number(messageId.split(':').at(-1));
    assert.ok(Number.isSafeInteger(sequence));
    for (const page of group.filter(page => page !== source)) {
      const incoming = row(page, messageId);
      await incoming.waitFor();
      assert.equal(await incoming.locator('.transfer-message-text').textContent(), value);
    }
    await source.waitForFunction(({ messageId, count }) => {
      const note = document.querySelector(`[data-message-id="${messageId}"] [data-message-delivery]`)?.textContent ?? '';
      return note.split('；').length === count && note.split('；').every(part => part.endsWith('：已确认接收'));
    }, { messageId, count: expectedMembers.length });
    const frames = await source.evaluate(({ sequence, offset }) => window.__mesh.frames.slice(offset).filter(frame => frame.channelKind === 'text'
      && frame.sequence === sequence), { sequence, offset: sourceFrameOffset });
    const sends = frames.filter(frame => frame.type === 'text' && frame.direction === 'sent');
    const acks = frames.filter(frame => frame.type === 'text-ack' && frame.direction === 'received');
    assert.deepEqual(sends.map(frame => frame.remoteMemberId).sort(), expectedMembers);
    assert.deepEqual(acks.map(frame => frame.remoteMemberId).sort(), expectedMembers);
    assert.ok(acks.every(frame => frame.trusted));
    const targets = [];
    for (const page of group.filter(page => page !== source)) {
      const targetId = await member(page);
      const remote = await page.evaluate(({ sequence, sourceMemberId }) => window.__mesh.frames.filter(frame =>
        frame.channelKind === 'text' && frame.sequence === sequence && frame.remoteMemberId === sourceMemberId), { sequence, sourceMemberId });
      assert.equal(remote.filter(frame => frame.type === 'text' && frame.direction === 'received' && frame.trusted).length, 1);
      assert.equal(remote.filter(frame => frame.type === 'text-ack' && frame.direction === 'sent').length, 1);
      const send = sends.find(frame => frame.remoteMemberId === targetId);
      const ack = acks.find(frame => frame.remoteMemberId === targetId);
      assert.ok(ack.atMs >= send.atMs);
      targets.push({ memberId: targetId, exactText: true, trustedAck: true, sentAtMs: send.atMs,
        acknowledgedAtMs: ack.atMs, ackLatencyMs: ack.atMs - send.atMs });
    }
    const record = { id, sourceMemberId, messageId, sequence, sourceFrameOffset, submittedAtMs, completedAtMs: Date.now(),
      delivery: await message.locator('[data-message-delivery]').textContent(), targets };
    evidence.texts.push(record);
    report.texts.push({ id, messageId, acknowledged: true, exactText: true, sourceMemberId, targets });
    return record;
  }

  async function paths(group, id) {
    const endpoints = await Promise.all(group.map(page => page.evaluate(async () => {
      const peers = [];
      for (const pair of window.__mesh.pairs.filter(pair => pair.pc.connectionState === 'connected')) {
        const stats = await pair.pc.getStats();
        const records = [...stats.values()];
        const transport = records.find(item => item.type === 'transport' && item.selectedCandidatePairId);
        const selected = transport ? stats.get(transport.selectedCandidatePairId)
          : records.find(item => item.type === 'candidate-pair' && item.nominated && item.state === 'succeeded');
        const candidate = value => value ? { candidateType: value.candidateType ?? null, protocol: value.protocol ?? null,
          relayProtocol: value.relayProtocol ?? null, tcpType: value.tcpType ?? null } : null;
        peers.push({ memberId: pair.remoteMemberId, pcIndex: pair.index,
          selectedPairId: selected?.id ?? null, state: selected?.state ?? null,
          currentRoundTripTimeSeconds: selected?.currentRoundTripTime ?? null,
          bytesSent: selected?.bytesSent ?? null, bytesReceived: selected?.bytesReceived ?? null,
          local: candidate(selected && stats.get(selected.localCandidateId)),
          remote: candidate(selected && stats.get(selected.remoteCandidateId)),
          channels: records.filter(item => item.type === 'data-channel').map(item => ({ label: item.label,
            state: item.state, bytesSent: item.bytesSent, bytesReceived: item.bytesReceived })) });
      }
      return { memberId: window.__mesh.selfId, atMs: Date.now(), peers };
    })));
    evidence.paths.push({ id, endpoints });
    return endpoints;
  }

  async function startBroadcast(source, group, id, sizeBytes = 262171) {
    setStage(id + '-offer');
    const targets = group.filter(page => page !== source);
    const frameOffset = await source.evaluate(() => window.__mesh.frames.length);
    const initial = await offerFile(source, targets[0], id, sizeBytes);
    const sourceMemberId = await member(source);
    const attempts = [];
    for (const page of targets) {
      const targetMemberId = await member(page);
      const incoming = page.locator(`[data-direction=receive][data-member-id="${sourceMemberId}"][data-file-phase=offered]`).last();
      await incoming.waitFor();
      const attempt = { page, memberId: targetMemberId, receiverId: await incoming.getAttribute('data-message-id'),
        transferId: await incoming.getAttribute('data-transfer-id') };
      assert.equal(attempt.receiverId, `file-receive:${sourceMemberId}:${attempt.transferId}`);
      attempts.push(attempt);
    }
    assert.equal(new Set(attempts.map(attempt => attempt.transferId)).size, targets.length);
    const sourceRow = row(source, initial.sourceId);
    await sourceRow.locator('summary').click();
    const targetIds = await sourceRow.locator('[data-receiver-id]').evaluateAll(nodes => nodes.map(node => node.dataset.receiverId).sort());
    assert.deepEqual(targetIds, attempts.map(attempt => attempt.memberId).sort());
    for (const attempt of attempts) {
      assert.equal(await sourceRow.locator(`[data-receiver-id="${attempt.memberId}"]`).getAttribute('data-transfer-id'), attempt.transferId);
    }
    await sourceRow.evaluate(node => {
      window.__fileMeshSourceNodes ??= new Map();
      window.__fileMeshSourceNodes.set(node.dataset.messageId, { row: node,
        nodes: [...node.querySelectorAll('[data-file-content], details, summary, [data-receiver-id], progress')] });
    });
    const broadcast = { ...initial, source, sourceMemberId, attempts, frameOffset, id, saved: [] };
    return broadcast;
  }

  async function startSave(broadcast, attempt, id) {
    setStage(id + '-save');
    const targetPath = path.join(root, id + '-saved.bin');
    const incoming = row(attempt.page, attempt.receiverId);
    const preflight = await prepareReceive(attempt.page, incoming);
    await capture(attempt.page, id + '-before-receive.png');
    await incoming.getByRole('button', { name: '接收文件', exact: true }).click();
    await dialog('save', targetPath, id + '-save-picker.png');
    return { id, targetPath, preflight };
  }

  async function finishSave(broadcast, attempt, saving) {
    const { source, sourceId, sourcePath, beforeSource, selection, sourceMemberId } = broadcast;
    await attempt.page.waitForFunction(id => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'saved',
      attempt.receiverId, { timeout: 120000 });
    await source.waitForFunction(({ sourceId, memberId }) => document.querySelector(`[data-message-id="${sourceId}"] [data-receiver-id="${memberId}"] .transfer-meta`)?.textContent === '已保存',
      { sourceId, memberId: attempt.memberId });
    const remote = await attempt.page.evaluate(id => ({ calls: window.__nativeProduct.calls.filter(call => call.transferId === id),
      frames: window.__nativeProduct.frames.filter(frame => frame.transferId === id) }), attempt.transferId);
    assert.equal(remote.calls.length, 1);
    const call = remote.calls[0];
    for (const key of ['trusted', 'clickStack', 'active', 'sameRow', 'sameHint', 'sameButton', 'textComplete', 'nativeHandle', 'nativeStream']) {
      assert.equal(call[key], true, key);
    }
    assert.equal(call.hint.visible, true);
    assert.equal(call.button.visible, true);
    assert.equal(call.keepExistingData, false);
    assert.equal(call.phase, 'offered');
    assert.equal(call.injections, undefined);
    assert.equal(call.beforeNativeGate, undefined);
    if (call.gate) assert.ok(call.gate.releasedAtMs >= call.gate.heldAtMs);
    const frames = await source.evaluate(id => window.__nativeProduct.frames.filter(frame => frame.transferId === id), attempt.transferId);
    const offers = frames.filter(frame => frame.type === 'file-offer' && frame.direction === 'sent');
    assert.equal(offers.length, 1);
    const offer = offers[0];
    const chunks = Math.ceil(beforeSource.sizeBytes / offer.chunkBytes);
    for (const ledger of ['actualNative', 'productExposed']) {
      for (const [operation, count] of [['picker', 1], ['createWritable', 1], ['write', call.writeBatches?.length ?? 0], ['close', 1], ['getFile', 1]]) {
        assert.equal(call[ledger][operation]?.started, count, `${ledger} ${operation} started`);
        assert.equal(call[ledger][operation]?.settled, count, `${ledger} ${operation} settled`);
        assert.equal(call[ledger][operation]?.rejected, 0, `${ledger} ${operation} rejected`);
      }
      assert.equal(call[ledger].abort, undefined);
    }
    assert.equal(call.writeBytes, beforeSource.sizeBytes);
    assert.equal(call.actualWrittenBytes, beforeSource.sizeBytes);
    assert.equal(call.finalSizeBytes, beforeSource.sizeBytes);
    assert.ok(call.maxWriteBytes <= 256 * 1024);
    const expected = Array.from({ length: chunks }, (_, index) => ({ offsetBytes: index * offer.chunkBytes,
      payloadBytes: Math.min(offer.chunkBytes, beforeSource.sizeBytes - index * offer.chunkBytes) }));
    const blocks = (values, direction) => values.filter(frame => frame.type === 'file-binary' && frame.direction === direction)
      .map(({ offsetBytes, payloadBytes }) => ({ offsetBytes, payloadBytes }));
    assert.deepEqual(blocks(frames, 'sent'), expected);
    assert.deepEqual(blocks(remote.frames, 'received'), expected);
    const window = verifyNativeWindow({ sourceFrames: frames, receiverFrames: remote.frames, call,
      sizeBytes: beforeSource.sizeBytes, chunkBytes: offer.chunkBytes });
    assert.ok(remote.frames.filter(frame => frame.direction === 'received').every(frame => frame.trusted));
    const saved = await diskHash(saving.targetPath);
    const afterSource = await diskHash(sourcePath);
    assert.deepEqual(saved, beforeSource);
    assert.deepEqual(afterSource, beforeSource);
    for (const [direction, type] of [['sent', 'file-end'], ['received', 'file-saved']]) {
      const end = frames.filter(frame => frame.direction === direction && frame.type === type);
      assert.equal(end.length, 1);
      assert.equal(end[0].sha256, saved.sha256);
      assert.equal(end[0].sizeBytes, saved.sizeBytes);
    }
    const result = { id: saving.id, sourceId, sourceMemberId, receiverMemberId: attempt.memberId,
      transferId: attempt.transferId, receiverId: attempt.receiverId, sourcePath, targetPath: saving.targetPath,
      sourceBefore: beforeSource, sourceAfter: afterSource, saved, selection, preflight: saving.preflight,
      chunkBytes: offer.chunkBytes, chunks, call, window, frames: { source: frames, receiver: remote.frames } };
    broadcast.saved.push(result);
    report.samples.push(result);
    report.checks.push(saving.id);
    console.log(`PASS FILE MESH NATIVE: ${saving.id}`);
    return result;
  }

  async function save(broadcast, attempt, id) {
    return finishSave(broadcast, attempt, await startSave(broadcast, attempt, id));
  }

  async function finishBroadcast(broadcast, count = broadcast.attempts.length) {
    const { source, sourceId, beforeSource, sourceMemberId, attempts, frameOffset, id } = broadcast;
    assert.equal(await row(source, sourceId).locator('summary').textContent(), `接收详情 · ${count}/${attempts.length} 完成`);
    const stability = await source.evaluate(id => {
      const before = window.__fileMeshSourceNodes.get(id);
      const node = document.querySelector(`[data-message-id="${id}"]`);
      const nodes = [...node.querySelectorAll('[data-file-content], details, summary, [data-receiver-id], progress')];
      return { sameRow: node === before.row, sameNodes: nodes.length === before.nodes.length
        && nodes.every((child, index) => child === before.nodes[index]), nodeCount: nodes.length };
    }, sourceId);
    assert.equal(stability.sameRow, true);
    assert.equal(stability.sameNodes, true);
    const wire = await source.evaluate(offset => window.__mesh.frames.slice(offset)
      .filter(frame => frame.channelKind === 'file' && frame.direction === 'sent'), frameOffset);
    const targets = attempts.map(attempt => {
      const frames = wire.filter(frame => frame.remoteMemberId === attempt.memberId);
      const binary = frames.filter(frame => frame.type === 'file-binary');
      return { memberId: attempt.memberId, transferId: attempt.transferId, binaryFrames: binary.length,
        binaryWireBytes: binary.reduce((sum, frame) => sum + frame.bytes, 0),
        totalFileWireBytes: frames.reduce((sum, frame) => sum + frame.bytes, 0) };
    });
    const payloadBytes = broadcast.saved.reduce((sum, sample) => sum + sample.saved.sizeBytes, 0);
    const binaryWireBytes = targets.reduce((sum, target) => sum + target.binaryWireBytes, 0);
    if (count === attempts.length) {
      await source.waitForFunction(id => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'saved', sourceId);
      assert.equal(payloadBytes, beforeSource.sizeBytes * attempts.length);
      for (const target of targets) {
        const sample = broadcast.saved.find(sample => sample.receiverMemberId === target.memberId);
        assert.equal(target.binaryFrames, sample.chunks);
        assert.equal(target.binaryWireBytes, beforeSource.sizeBytes + sample.chunks * 28);
      }
    }
    const record = { id, sourceId, sourceMemberId, sourceSizeBytes: beforeSource.sizeBytes,
      targetMembers: attempts.map(attempt => attempt.memberId), savedTargets: count, targets,
      payloadBytes, payloadMultiplier: payloadBytes / beforeSource.sizeBytes, binaryWireBytes,
      binaryWireMultiplier: binaryWireBytes / beforeSource.sizeBytes, stability };
    evidence.broadcasts.push(record);
    return record;
  }

  setStage('mesh-join');
  for (const page of pages.slice(2)) await join(page);
  await rename(pages[4], 'same-target');
  await rename(pages[5], 'same-target');
  await connected(pages, 'six-member-initial');
  await paths(pages, 'six-member-initial');

  if (mode === 'normal') {
    for (const [index, source] of pages.entries()) {
      const broadcast = await startBroadcast(source, pages, `mesh-source-${index}`, 262171 + index * 17);
      await broadcastText(source, pages, `source-${index}-offered`);
      for (const [targetIndex, attempt] of broadcast.attempts.entries()) {
        await save(broadcast, attempt, `mesh-source-${index}-target-${targetIndex}`);
      }
      const result = await finishBroadcast(broadcast);
      assert.equal(result.payloadMultiplier, 5);
      await broadcastText(source, pages, `source-${index}-saved`);
      await paths(pages, `source-${index}-saved`);
    }
    const directions = evidence.broadcasts.flatMap(broadcast => broadcast.targets.map(target => `${broadcast.sourceMemberId}:${target.memberId}`));
    assert.equal(directions.length, 30);
    assert.equal(new Set(directions).size, 30);
    assert.equal(report.samples.length, 30);
    evidence.fullDirectionCount = 30;
    report.checks.push('six-member-thirty-directions-native-saved');
  } else {
    const source = pages[0], badPage = pages[5];

    async function transferState(broadcast, attempt) {
      const local = await broadcast.source.evaluate(({ transferId, sourceId, memberId }) => ({
        transferId, frames: window.__nativeProduct.frames.filter(frame => frame.transferId === transferId),
        sourcePhase: document.querySelector(`[data-message-id="${sourceId}"]`)?.dataset.filePhase,
        targetStatus: document.querySelector(`[data-message-id="${sourceId}"] [data-receiver-id="${memberId}"] .transfer-meta`)?.textContent,
        selected: window.__nativeProduct.selected,
      }), { transferId: attempt.transferId, sourceId: broadcast.sourceId, memberId: attempt.memberId });
      const remote = await attempt.page.evaluate(({ transferId, receiverId }) => ({
        transferId, memberId: window.__nativeProduct.memberId,
        phase: document.querySelector(`[data-message-id="${receiverId}"]`)?.dataset.filePhase,
        calls: window.__nativeProduct.calls.filter(call => call.transferId === transferId),
        frames: window.__nativeProduct.frames.filter(frame => frame.transferId === transferId),
        liveStreams: window.__nativeProduct.liveStreamCount,
      }), { transferId: attempt.transferId, receiverId: attempt.receiverId });
      return { local, remote };
    }

    async function holdFirstWrite(broadcast, attempt, id) {
      await attempt.page.evaluate(transferId => { window.__nativeProduct.faults[transferId] = { holdWrite: true }; }, attempt.transferId);
      const saving = await startSave(broadcast, attempt, id);
      await attempt.page.waitForFunction(transferId => window.__nativeProduct.calls.find(call => call.transferId === transferId)?.gate?.operation === 'write', attempt.transferId);
      const state = await transferState(broadcast, attempt);
      const call = state.remote.calls[0];
      assert.equal(call.actualNative.write.started, 1);
      assert.equal(call.actualNative.write.settled, 1);
      assert.equal(call.productExposed.write.started, 1);
      assert.equal(call.productExposed.write.settled, 0);
      assert.equal(call.gate.position, 'after-native-settled-before-product-settled');
      assert.equal(state.remote.phase, 'transferring');
      assert.ok(call.actualWrittenBytes > 0 && call.actualWrittenBytes < broadcast.beforeSource.sizeBytes);
      return { saving, held: state };
    }

    async function releaseWrite(attempt, holdNextWrite = false) {
      return attempt.page.evaluate(({ transferId, holdNextWrite }) => {
        const call = window.__nativeProduct.calls.find(call => call.transferId === transferId);
        if (holdNextWrite) window.__nativeProduct.faults[transferId] = { holdWriteAt: call.actualNative.write.started + 1 };
        else delete window.__nativeProduct.faults[transferId];
        const release = window.__nativeProduct.releases[transferId];
        if (typeof release !== 'function') throw new Error('Expected precise held write release');
        release();
        return call.gate.releasedAtMs;
      }, { transferId: attempt.transferId, holdNextWrite });
    }

    async function cleaned(broadcast, attempt, saving) {
      await attempt.page.waitForFunction(transferId => {
        const call = window.__nativeProduct.calls.find(call => call.transferId === transferId);
        return call?.actualNative.abort?.settled === 1 && call?.productExposed.abort?.settled === 1
          && window.__nativeProduct.liveStreamCount === 0;
      }, attempt.transferId);
      const state = await transferState(broadcast, attempt);
      const call = state.remote.calls[0];
      for (const ledger of ['actualNative', 'productExposed']) {
        assert.equal(call[ledger].write.started, 1);
        assert.equal(call[ledger].write.settled, 1);
        assert.equal(call[ledger].write.rejected, 0);
        assert.equal(call[ledger].abort.started, 1);
        assert.equal(call[ledger].abort.settled, 1);
        assert.equal(call[ledger].abort.rejected, 0);
        assert.equal(call[ledger].close, undefined);
        assert.equal(call[ledger].getFile, undefined);
      }
      assert.equal(state.local.frames.filter(frame => frame.type === 'file-saved').length, 0);
      let host;
      try { host = { exists: true, ...await diskHash(saving.targetPath) }; }
      catch (error) { assert.equal(error.code, 'ENOENT'); host = { exists: false }; }
      if (host.exists) assert.notDeepEqual({ sizeBytes: host.sizeBytes, sha256: host.sha256 }, broadcast.beforeSource);
      return { ...state, host, targetPath: saving.targetPath };
    }

    async function saveHealthy(broadcast, bad, id) {
      const healthy = broadcast.attempts.filter(attempt => attempt !== bad);
      for (const [index, attempt] of healthy.entries()) await save(broadcast, attempt, `${id}-healthy-${index}`);
      return Promise.all(healthy.map(attempt => transferState(broadcast, attempt)));
    }

    async function unchangedHealthy(broadcast, bad, before) {
      const healthy = broadcast.attempts.filter(attempt => attempt !== bad);
      const after = await Promise.all(healthy.map(attempt => transferState(broadcast, attempt)));
      const independent = state => {
        const { sourcePhase, ...local } = state.local;
        return { local, remote: state.remote };
      };
      assert.deepEqual(after.map(independent), before.map(independent));
      return after;
    }

    async function retry(broadcast, old, id) {
      await broadcast.source.waitForFunction(sourceId => {
        const button = document.querySelector(`[data-message-id="${sourceId}"] [data-action=retry-file]`);
        return button && !button.hidden && !button.disabled;
      }, broadcast.sourceId);
      const selectionBefore = await broadcast.source.evaluate(() => window.__nativeProduct.selected);
      await broadcast.source.bringToFront();
      await row(broadcast.source, broadcast.sourceId).getByRole('button', { name: '重试文件', exact: true }).click();
      const incoming = old.page.locator(`[data-direction=receive][data-member-id="${broadcast.sourceMemberId}"][data-file-phase=offered]`).last();
      await incoming.waitFor();
      const next = { page: old.page, memberId: old.memberId, transferId: await incoming.getAttribute('data-transfer-id'),
        receiverId: await incoming.getAttribute('data-message-id') };
      assert.notEqual(next.transferId, old.transferId);
      assert.notEqual(next.receiverId, old.receiverId);
      assert.equal(next.receiverId, `file-receive:${broadcast.sourceMemberId}:${next.transferId}`);
      assert.deepEqual(await broadcast.source.evaluate(() => window.__nativeProduct.selected), selectionBefore);
      assert.ok(selectionBefore.some(item => item.selectedId === broadcast.selection.selectedId));
      await save(broadcast, next, id);
      await broadcast.source.waitForFunction(sourceId => document.querySelector(`[data-message-id="${sourceId}"]`)?.dataset.filePhase === 'saved', broadcast.sourceId);
      assert.equal(await row(broadcast.source, broadcast.sourceId).locator('summary').textContent(), '接收详情 · 5/5 完成');
      const reads = await broadcast.source.evaluate(selectedId => window.__nativeProduct.reads.filter(item => item.selectedId === selectedId), broadcast.selection.selectedId);
      assert.ok(reads.every(item => item.settledAtMs && !item.rejected));
      return { oldTransferId: old.transferId, transferId: next.transferId, receiverId: next.receiverId,
        memberId: next.memberId, selectedId: broadcast.selection.selectedId, sameSelection: true, originalReads: reads.length };
    }

    async function activeText(broadcast, attempt, textSource, id) {
      await broadcast.source.waitForFunction(({ transferId, sizeBytes }) => {
        const acks = window.__nativeProduct.frames.filter(frame => frame.transferId === transferId
          && frame.type === 'file-ack' && frame.direction === 'received');
        const written = acks.at(-1)?.writtenBytes ?? 0;
        return written > 0 && written < sizeBytes;
      }, { transferId: attempt.transferId, sizeBytes: broadcast.beforeSource.sizeBytes });
      const before = await transferState(broadcast, attempt);
      const text = await broadcastText(textSource, pages, id);
      const after = await transferState(broadcast, attempt);
      const fileAt = atMs => {
        const frames = after.local.frames.filter(frame => frame.atMs <= atMs);
        return { atMs, writtenBytes: frames.filter(frame => frame.direction === 'received' && frame.type === 'file-ack').at(-1)?.writtenBytes ?? 0,
          sentBinaryFrames: frames.filter(frame => frame.direction === 'sent' && frame.type === 'file-binary').length,
          sizeBytes: broadcast.beforeSource.sizeBytes };
      };
      text.activeFile = { transferId: attempt.transferId, sourceMemberId: broadcast.sourceMemberId,
        receiverMemberId: attempt.memberId, before: { sourcePhase: before.local.sourcePhase,
          receivePhase: before.remote.phase, acknowledgedBytes: before.local.frames.filter(frame => frame.type === 'file-ack' && frame.direction === 'received').at(-1)?.writtenBytes ?? 0 },
        targets: text.targets.map(target => ({ memberId: target.memberId, atSend: fileAt(target.sentAtMs), atAck: fileAt(target.acknowledgedAtMs) })),
        after: { sourcePhase: after.local.sourcePhase, receivePhase: after.remote.phase,
          acknowledgedBytes: after.local.frames.filter(frame => frame.type === 'file-ack' && frame.direction === 'received').at(-1)?.writtenBytes ?? 0 } };
      assert.ok(text.activeFile.targets.every(target => target.atSend.writtenBytes > 0
        && target.atSend.writtenBytes < broadcast.beforeSource.sizeBytes));
      return text;
    }

    async function fiveActiveWrites(broadcast) {
      const snapshotStartedAtMs = Date.now();
      const receivers = await Promise.all(broadcast.attempts.map(attempt => transferState(broadcast, attempt)));
      const snapshotCompletedAtMs = Date.now();
      assert.equal(receivers.length, 5);
      assert.equal(new Set(receivers.map(state => state.remote.memberId)).size, 5);
      for (const state of receivers) {
        assert.equal(state.local.sourcePhase, 'transferring');
        assert.equal(state.remote.phase, 'transferring');
        assert.equal(state.remote.calls.length, 1);
        const call = state.remote.calls[0];
        assert.equal(call.actualNative.write.started, 1);
        assert.equal(call.actualNative.write.settled, 1);
        assert.equal(call.actualNative.write.rejected, 0);
        assert.equal(call.productExposed.write.started, 1);
        assert.equal(call.productExposed.write.settled, 0);
        assert.equal(call.actualNative.abort, undefined);
        assert.equal(call.actualNative.close, undefined);
        assert.equal(call.gate.position, 'after-native-settled-before-product-settled');
        assert.equal(call.gate.releasedAtMs, undefined);
      }
      const activeWindowStartedAtMs = Math.max(...receivers.map(state => state.remote.calls[0].gate.heldAtMs));
      assert.ok(activeWindowStartedAtMs <= snapshotStartedAtMs);
      return { snapshotStartedAtMs, snapshotCompletedAtMs, activeWindowStartedAtMs, receivers };
    }

    setStage('mesh-slow-target');
    const slow = await startBroadcast(source, pages, 'mesh-slow', 16777216);
    const slowTarget = slow.attempts.find(attempt => attempt.page === badPage);
    const heldSlow = await holdFirstWrite(slow, slowTarget, 'mesh-slow-held');
    const heldHealthy = [];
    for (const [index, attempt] of slow.attempts.filter(attempt => attempt !== slowTarget).entries()) {
      heldHealthy.push({ attempt, ...await holdFirstWrite(slow, attempt, `mesh-slow-healthy-${index}`) });
    }
    const allActiveBeforeRelease = await fiveActiveWrites(slow);
    const healthyReleases = await Promise.all(heldHealthy.map(async item => ({ memberId: item.attempt.memberId,
      transferId: item.attempt.transferId, releaseRequestedAtMs: Date.now(), releasedAtMs: await releaseWrite(item.attempt, true) })));
    const firstReleaseAtMs = Math.min(...healthyReleases.map(item => item.releasedAtMs));
    assert.ok(firstReleaseAtMs >= allActiveBeforeRelease.snapshotCompletedAtMs);
    const allFiveActiveWindow = { startedAtMs: allActiveBeforeRelease.activeWindowStartedAtMs,
      verifiedAtMs: allActiveBeforeRelease.snapshotCompletedAtMs, firstReleaseAtMs,
      durationBeforeFirstReleaseMs: firstReleaseAtMs - allActiveBeforeRelease.activeWindowStartedAtMs };
    const firstHealthy = heldHealthy[0].attempt;
    const senderText = await activeText(slow, firstHealthy, source, 'slow-progress-sender');
    const receiverText = await activeText(slow, firstHealthy, firstHealthy.page, 'slow-progress-receiver');
    const progressGates = await Promise.all(heldHealthy.map(async item => {
      const state = await transferState(slow, item.attempt);
      const call = state.remote.calls[0];
      assert.equal(call.actualNative.write.started, 2);
      assert.equal(call.actualNative.write.settled, 2);
      assert.equal(call.productExposed.write.settled, 1);
      assert.equal(call.gate.releasedAtMs, undefined);
      const releasedAtMs = await releaseWrite(item.attempt);
      return { memberId: item.attempt.memberId, transferId: item.attempt.transferId,
        writtenBytes: state.local.frames.filter(frame => frame.type === 'file-ack' && frame.direction === 'received').at(-1).writtenBytes,
        heldAtMs: call.gate.heldAtMs, releasedAtMs, nativeWriteOrdinal: 2 };
    }));
    for (const item of heldHealthy) await finishSave(slow, item.attempt, item.saving);
    const slowBeforeRelease = await transferState(slow, slowTarget);
    assert.equal(slowBeforeRelease.remote.phase, 'transferring');
    assert.equal(slowBeforeRelease.remote.calls[0].productExposed.write.settled, 0);
    assert.equal(await row(source, slow.sourceId).locator('summary').textContent(), '接收详情 · 4/5 完成');
    const healthySlow = await Promise.all(slow.attempts.filter(attempt => attempt !== slowTarget).map(attempt => transferState(slow, attempt)));
    for (const [index, page] of pages.entries()) await broadcastText(page, pages, `slow-held-member-${index}`);
    await releaseWrite(slowTarget);
    await finishSave(slow, slowTarget, heldSlow.saving);
    await unchangedHealthy(slow, slowTarget, healthySlow);
    const slowComplete = await finishBroadcast(slow);
    evidence.faults.push({ id: 'single-slow-target', held: heldSlow.held, beforeRelease: slowBeforeRelease,
      allActiveBeforeRelease, allFiveActiveWindow, healthyReleases, progressGates,
      healthyCompletedBeforeRelease: 4, healthyUnchanged: true, activeTextIds: [senderText.id, receiverText.id], completed: slowComplete });

    setStage('mesh-rejected-target');
    const rejected = await startBroadcast(source, pages, 'mesh-reject');
    const rejectedTarget = rejected.attempts.find(attempt => attempt.page === badPage);
    await row(badPage, rejectedTarget.receiverId).getByRole('button', { name: '拒绝文件', exact: true }).click();
    await badPage.waitForFunction(id => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'rejected', rejectedTarget.receiverId);
    const healthyRejected = await saveHealthy(rejected, rejectedTarget, 'mesh-reject');
    const rejectedState = await transferState(rejected, rejectedTarget);
    assert.deepEqual(rejectedState.remote.calls, []);
    assert.equal(rejectedState.local.frames.filter(frame => frame.type === 'file-binary').length, 0);
    const rejectedPartial = await finishBroadcast(rejected, 4);
    await broadcastText(badPage, pages, 'rejected-still-text');
    const rejectedRetry = await retry(rejected, rejectedTarget, 'mesh-reject-original-retry');
    await unchangedHealthy(rejected, rejectedTarget, healthyRejected);
    assert.equal(await row(badPage, rejectedTarget.receiverId).getAttribute('data-file-phase'), 'rejected');
    evidence.faults.push({ id: 'single-rejected-target', rejected: rejectedState, healthyCompleted: 4,
      partial: rejectedPartial, retry: rejectedRetry, healthyUnchanged: true });

    setStage('mesh-cancelled-target');
    const cancelled = await startBroadcast(source, pages, 'mesh-cancel');
    const cancelledTarget = cancelled.attempts.find(attempt => attempt.page === badPage);
    const heldCancel = await holdFirstWrite(cancelled, cancelledTarget, 'mesh-cancel-held');
    await row(badPage, cancelledTarget.receiverId).getByRole('button', { name: '取消传输', exact: true }).click();
    await badPage.waitForFunction(id => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'cancelled', cancelledTarget.receiverId);
    const healthyCancelled = await saveHealthy(cancelled, cancelledTarget, 'mesh-cancel');
    const cancelledPartial = await finishBroadcast(cancelled, 4);
    await broadcastText(source, pages, 'cancelled-still-text');
    const cancelledBeforeRelease = await transferState(cancelled, cancelledTarget);
    assert.equal(cancelledBeforeRelease.remote.calls[0].productExposed.write.settled, 0);
    await releaseWrite(cancelledTarget);
    const cancelledCleanup = await cleaned(cancelled, cancelledTarget, heldCancel.saving);
    const cancelledRetry = await retry(cancelled, cancelledTarget, 'mesh-cancel-original-retry');
    await unchangedHealthy(cancelled, cancelledTarget, healthyCancelled);
    assert.equal(await row(badPage, cancelledTarget.receiverId).getAttribute('data-file-phase'), 'cancelled');
    evidence.faults.push({ id: 'single-cancelled-target', held: heldCancel.held, beforeRelease: cancelledBeforeRelease,
      healthyCompletedBeforeRelease: 4, partial: cancelledPartial, cleanup: cancelledCleanup,
      retry: cancelledRetry, healthyUnchanged: true });

    setStage('mesh-resumed-target');
    const resumed = await startBroadcast(source, pages, 'mesh-resume');
    const resumedTarget = resumed.attempts.find(attempt => attempt.page === badPage);
    const heldResume = await holdFirstWrite(resumed, resumedTarget, 'mesh-resume-held');
    const beforeResume = await transferState(resumed, resumedTarget);
    for (const page of pages) await page.evaluate(() => {
      window.__fileMeshResumeReferences = window.__mesh.pairs.filter(pair => pair.pc.connectionState === 'connected')
        .map(pair => ({ pc: pair.pc, channels: [...pair.channels] }));
    });
    const socketCount = await badPage.evaluate(() => window.__mesh.sockets.length);
    const resumeCloseAtMs = await badPage.evaluate(() => {
      const socket = window.__mesh.sockets.findLast(socket => socket.readyState === WebSocket.OPEN);
      if (!socket) throw new Error('Expected current native room socket');
      const atMs = Date.now();
      socket.close(4000, 'mesh-resume');
      return atMs;
    });
    await badPage.waitForFunction(socketCount => window.__mesh.sockets.length > socketCount
      && document.querySelector('#transfer-app')?.dataset.signaling === 'connected', socketCount);
    await connected(pages, 'after-single-resume');
    assert.equal(await member(badPage), resumedTarget.memberId);
    for (const page of pages) assert.equal(await page.evaluate(() => window.__fileMeshResumeReferences.every(previous =>
      previous.pc.connectionState === 'connected' && previous.channels.every(channel => channel.readyState === 'open')
      && window.__mesh.pairs.some(pair => pair.pc === previous.pc && pair.channels.length === previous.channels.length
        && pair.channels.every((channel, index) => channel === previous.channels[index])))), true);
    const afterResume = await transferState(resumed, resumedTarget);
    assert.equal(afterResume.remote.phase, 'transferring');
    assert.equal(afterResume.remote.calls[0].productExposed.write.settled, 0);
    assert.equal(afterResume.remote.calls[0].actualNative.abort, undefined);
    const healthyResumed = await saveHealthy(resumed, resumedTarget, 'mesh-resume');
    await broadcastText(source, pages, 'resume-held-sender-text');
    await broadcastText(badPage, pages, 'resume-held-receiver-text');
    await releaseWrite(resumedTarget);
    const resumedSave = await finishSave(resumed, resumedTarget, heldResume.saving);
    await unchangedHealthy(resumed, resumedTarget, healthyResumed);
    const resumedComplete = await finishBroadcast(resumed);
    evidence.faults.push({ id: 'single-abnormal-ws-close-resumes-active-file', resumeCloseAtMs,
      beforeResume, afterResume, memberIdPreserved: true, nativeReferencesPreserved: true,
      heldWritePreserved: true, healthyCompletedBeforeRelease: 4, healthyUnchanged: true,
      resumedSave, completed: resumedComplete });
    report.checks.push('six-member-abnormal-ws-resume-keeps-active-file-and-native-references');

    setStage('mesh-disconnected-target');
    const disconnected = await startBroadcast(source, pages, 'mesh-disconnect');
    const disconnectedTarget = disconnected.attempts.find(attempt => attempt.page === badPage);
    const heldDisconnect = await holdFirstWrite(disconnected, disconnectedTarget, 'mesh-disconnect-held');
    const beforeDisconnect = await transferState(disconnected, disconnectedTarget);
    const disconnectAtMs = await badPage.evaluate(() => {
      const socket = window.__nativeProduct.sockets.findLast(socket => socket.readyState === WebSocket.OPEN);
      if (!socket) throw new Error('Expected current native room socket');
      const atMs = Date.now();
      // A protocol violation makes the authoritative server release the member.
      // An abnormal close now exercises recoverable signaling in the prior case.
      socket.send('{invalid');
      return atMs;
    });
    await badPage.waitForSelector('#transfer-app[data-screen=error]');
    const survivors = pages.slice(0, 5);
    await connected(survivors, 'after-single-disconnect');
    const healthyDisconnected = await saveHealthy(disconnected, disconnectedTarget, 'mesh-disconnect');
    await broadcastText(source, survivors, 'disconnect-survivors-text');
    const disconnectedPartial = await finishBroadcast(disconnected, 4);
    await releaseWrite(disconnectedTarget);
    const disconnectedCleanup = await cleaned(disconnected, disconnectedTarget, heldDisconnect.saving);
    assert.ok(disconnectedCleanup.remote.calls[0].gate.releasedAtMs > disconnectAtMs);
    const beforeRejoin = await badPage.evaluate(() => ({ memberId: window.__nativeProduct.memberId,
      realmId: window.__nativeProduct.realmId, offers: window.__nativeProduct.frames.filter(frame => frame.type === 'file-offer' && frame.direction === 'received').length,
      pickers: window.__nativeProduct.calls.length }));
    const beforeSourceOffers = await source.evaluate(() => window.__nativeProduct.frames.filter(frame => frame.type === 'file-offer' && frame.direction === 'sent').length);
    await badPage.getByRole('button', { name: '返回', exact: true }).click();
    await join(badPage);
    await rename(badPage, 'same-target');
    await connected(pages, 'same-name-replacement');
    const newMemberId = await member(badPage);
    assert.notEqual(newMemberId, disconnectedTarget.memberId);
    const afterRejoin = await badPage.evaluate(() => ({ memberId: window.__nativeProduct.memberId,
      realmId: window.__nativeProduct.realmId, offers: window.__nativeProduct.frames.filter(frame => frame.type === 'file-offer' && frame.direction === 'received').length,
      pickers: window.__nativeProduct.calls.length, messageRows: document.querySelectorAll('[data-message-id]').length }));
    assert.equal(afterRejoin.realmId, beforeRejoin.realmId);
    assert.equal(afterRejoin.offers, beforeRejoin.offers);
    assert.equal(afterRejoin.pickers, beforeRejoin.pickers);
    assert.equal(afterRejoin.messageRows, 0);
    await broadcastText(badPage, pages, 'same-name-new-member');
    assert.equal(await source.evaluate(() => window.__nativeProduct.frames.filter(frame => frame.type === 'file-offer' && frame.direction === 'sent').length), beforeSourceOffers);
    assert.deepEqual(await row(source, disconnected.sourceId).locator('[data-receiver-id]').evaluateAll(nodes => nodes.map(node => node.dataset.receiverId).sort()),
      disconnected.attempts.map(attempt => attempt.memberId).sort());
    assert.equal(await row(source, disconnected.sourceId).locator(`[data-receiver-id="${newMemberId}"]`).count(), 0);
    assert.equal(await row(source, disconnected.sourceId).getByRole('button', { name: '重试文件', exact: true }).isVisible(), false);
    await unchangedHealthy(disconnected, disconnectedTarget, healthyDisconnected);
    const fresh = await startBroadcast(source, pages, 'mesh-replacement-fresh', 32719);
    for (const [index, attempt] of fresh.attempts.entries()) await save(fresh, attempt, `mesh-replacement-fresh-${index}`);
    const freshComplete = await finishBroadcast(fresh);
    evidence.faults.push({ id: 'single-disconnected-target-and-same-name-replacement',
      boundary: 'Actual invalid JSON on the native room WebSocket causes authoritative member removal, failed resume and RTC retirement. The preceding abnormal-close case verifies recoverable signaling separately.',
      disconnectAtMs, beforeDisconnect, healthyCompletedBeforeRelease: 4, healthyUnchanged: true,
      partial: disconnectedPartial, cleanup: disconnectedCleanup,
      beforeRejoin, afterRejoin, oldMemberId: disconnectedTarget.memberId, newMemberId,
      historicalOfferIncrement: afterRejoin.offers - beforeRejoin.offers, retainedHistoricalTargets: disconnected.attempts.map(attempt => attempt.memberId),
      fresh: freshComplete });

    setStage('mesh-sender-leave');
    const leaving = await startBroadcast(source, pages, 'mesh-sender-leave');
    const leavingHeld = [];
    for (const [index, attempt] of leaving.attempts.entries()) leavingHeld.push({ attempt,
      ...await holdFirstWrite(leaving, attempt, `mesh-sender-leave-${index}`) });
    const allActiveBeforeLeave = await fiveActiveWrites(leaving);
    const leaveAtMs = Date.now();
    const leavingActiveWindow = { startedAtMs: allActiveBeforeLeave.activeWindowStartedAtMs,
      verifiedAtMs: allActiveBeforeLeave.snapshotCompletedAtMs, leaveRequestedAtMs: leaveAtMs,
      durationBeforeLeaveMs: leaveAtMs - allActiveBeforeLeave.activeWindowStartedAtMs };
    await source.getByRole('button', { name: '退出房间', exact: true }).click();
    await source.waitForSelector('#transfer-app[data-screen=lobby]');
    assert.equal(await source.locator('[data-message-id]').count(), 0);
    const remaining = pages.slice(1);
    await connected(remaining, 'after-sender-leave');
    const beforeRelease = [];
    for (const item of leavingHeld) {
      await item.attempt.page.waitForFunction(id => ['failed', 'cancelled'].includes(document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase), item.attempt.receiverId);
      const state = await transferState(leaving, item.attempt);
      assert.equal(state.remote.calls[0].productExposed.write.settled, 0);
      assert.equal(state.remote.calls[0].actualNative.abort, undefined);
      beforeRelease.push(state);
    }
    await broadcastText(remaining[0], remaining, 'sender-left-survivors-held-text');
    const leaveCleanups = [];
    for (const item of leavingHeld) {
      await releaseWrite(item.attempt);
      leaveCleanups.push(await cleaned(leaving, item.attempt, item.saving));
    }
    await source.waitForFunction(() => window.__nativeProduct.pcs.every(pc => pc.connectionState === 'closed')
      && window.__nativeProduct.channels.every(channel => channel.readyState === 'closed')
      && window.__nativeProduct.sockets.every(socket => socket.readyState === WebSocket.CLOSED));
    const healthyAfterLeave = await startBroadcast(remaining[0], remaining, 'mesh-after-sender-leave', 32719);
    for (const [index, attempt] of healthyAfterLeave.attempts.entries()) await save(healthyAfterLeave, attempt, `mesh-after-sender-leave-${index}`);
    const healthyAfterLeaveComplete = await finishBroadcast(healthyAfterLeave);
    for (const [index, page] of remaining.entries()) await broadcastText(page, remaining, `sender-left-new-health-${index}`);
    await paths(remaining, 'after-sender-leave-recovery');
    evidence.faults.push({ id: 'sender-leave-five-active-receivers', leaveAtMs, allActiveBeforeLeave,
      allFiveActiveWindow: leavingActiveWindow, beforeRelease,
      relatedReceiversStopped: 5, terminalReceivers: beforeRelease.map(state => ({
        memberId: state.remote.memberId, transferId: state.remote.transferId, phase: state.remote.phase,
        cancelReceivedAtMs: state.remote.frames.find(frame => frame.type === 'file-cancel' && frame.direction === 'received')?.atMs ?? null,
      })), cleanups: leaveCleanups, survivingConnectedEndpoints: 20,
      healthyTextWhileRetiredWritesHeld: true, freshHealthyBroadcast: healthyAfterLeaveComplete });
    assert.equal(evidence.faults.length, 6);
    report.checks.push('six-member-single-target-isolation-retry-replacement-sender-leave');
  }

  evidence.final = await Promise.all(pages.map(page => page.evaluate(() => ({ memberId: window.__nativeProduct.memberId,
    diagnostics: window.__nativeProduct.diagnostics, unexpectedDiagnostics: window.__nativeProduct.unexpectedDiagnostics,
    unhandled: window.__nativeProduct.unhandled, liveStreams: window.__nativeProduct.liveStreamCount }))));
  for (const state of evidence.final) {
    assert.deepEqual(state.diagnostics, []);
    assert.equal(state.unexpectedDiagnostics, 0);
    assert.deepEqual(state.unhandled, []);
    assert.equal(state.liveStreams, 0);
  }
  evidence.passed = true;
}
