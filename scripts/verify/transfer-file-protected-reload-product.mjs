import assert from 'node:assert/strict';
import { observeProtectedRoom } from './transfer-file-exit-confirmation-product.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Install before joining so the old socket, both survivors and the resumed
// socket are all observed. Retain only membership and generation evidence.
export async function observeReloadSignaling(session, result, index) {
  const frames = result.membershipFrames ??= [];
  for (const [event, direction] of [['webSocketFrameSent', 'sent'], ['webSocketFrameReceived', 'received']]) {
    session.on('Network.' + event, ({ response }) => {
      if (response.opcode !== 1) return;
      const frame = JSON.parse(response.payloadData);
      if (!['join', 'join-accepted', 'leave', 'resume', 'resume-accepted', 'resume-rejected', 'peer-list'].includes(frame.type)) return;
      frames.push({ index, direction, type: frame.type, roomCode: frame.roomCode, memberId: frame.memberId,
        rebuildRtc: frame.rebuildRtc, members: frame.members?.map(({ memberId, rtcGeneration, isOnline }) => ({ memberId, rtcGeneration, isOnline })) });
    });
  }
  await session.send('Network.enable');
}

function sampleBindings() {
  const owner = window.__catalogOwner(), probe = window.__downloadProbe;
  const peers = window.__productPeers?.();
  if (peers?.length !== 2 || !peers.every(p => owner.rtc.files.ready(p.memberId))) return null;
  return { epoch: performance.timeOrigin, navigation: performance.getEntriesByType('navigation')[0].type,
    room: owner.view.roomCode, member: owner.view.selfId, members: owner.view.members.map(m => m.id).sort(),
    peers: peers.map(p => ({ ...p, generations: owner.rtc.files.generations(p.memberId),
      channels: [p.textChannelId, p.fileChannelId].map(id => probe.channels[id]?.readyState),
      hello: probe.frames.filter(f => f.type === 'file-hello' && f.channelId === p.fileChannelId) })) };
}

export async function readReloadBindings(reads, roomCode, members) {
  const endpoints = await Promise.all(reads.map(read => until(() => read(sampleBindings), 'both file peers ready')));
  for (const [index, endpoint] of endpoints.entries()) {
    assert.equal(endpoint.room, roomCode); assert.equal(endpoint.member, members[index]);
    assert.deepEqual(endpoint.members, [...members].sort());
    for (const peer of endpoint.peers) {
      const opposite = endpoints.find(e => e.member === peer.memberId).peers.find(p => p.memberId === endpoint.member);
      assert.deepEqual(peer.channels, ['open', 'open']);
      assert.equal(peer.generations.local, opposite.generations.remote);
      assert.equal(peer.generations.remote, opposite.generations.local);
      assert.equal(peer.hello.length, 2);
      assert.equal(peer.hello.find(f => f.direction === 'sent').generation, peer.generations.local);
      const received = peer.hello.find(f => f.direction === 'received');
      assert.ok(received.trusted); assert.equal(received.generation, peer.generations.remote);
    }
  }
  return endpoints;
}

function watchOldDocument(key) {
  const lifecycle = window.__reloadLifecycle = { pagehide: 0, swaps: 0 };
  document.addEventListener('astro:before-swap', () => lifecycle.swaps++);
  window.__reloadCleanup = () => ({ api: window.__queueCleanupEvidence(), writer: window.__cancellationWriter,
    gate: window.__multiWrite, owner: window.__roomOwnerSamples.original() });
  addEventListener('pagehide', event => {
    lifecycle.pagehide++;
    const entry = { ...lifecycle, trusted: event.isTrusted, persisted: event.persisted, epoch: performance.timeOrigin };
    try {
      Object.assign(entry, window.__reloadCleanup(), { room: window.__protectedRoomState() });
    } catch (error) { entry.observationError = error.message; }
    sessionStorage.setItem(key, JSON.stringify(entry));
  });
}

export async function verifyProtectedReload({ pages, reads, result, roomCode }) {
  const page = pages[1], read = reads[1], key = 'transfer-test-reload-' + result.reloadPhase;
  const detail = result.reload = { dialogs: [], choices: [] };
  await page.bringToFront();
  await Promise.all(reads.map(evaluate => evaluate(observeProtectedRoom)));
  await read(watchOldDocument, key);
  const states = () => Promise.all(reads.map(evaluate => evaluate(() => window.__protectedRoomState())));
  detail.before = await states(); detail.originalCleanup = await read(() => window.__reloadCleanup());
  const original = detail.before[1];
  assert.equal(original.protecting, true); assert.equal(original.beforeUnload, 1);
  assert.equal(original.room, roomCode); assert.deepEqual(original.members, [...result.members].sort());
  const offset = result.membershipFrames.length;
  const session = await page.context().newCDPSession(page);
  session.on('Page.javascriptDialogOpening', ({ type }) => detail.dialogs.push({ type }));
  session.on('Page.javascriptDialogClosed', ({ result }) => detail.choices.push(result));
  await session.send('Page.enable');
  // A rejected refresh has no next document. Await Chrome's reload command
  // and the dialog response directly for both choices.
  async function reload(accept) {
    const choose = page.waitForEvent('dialog').then(async dialog => {
      const type = dialog.type();
      if (accept && type === 'beforeunload') await dialog.accept(); else await dialog.dismiss();
      assert.equal(type, 'beforeunload');
    });
    await Promise.all([choose, session.send('Page.reload')]);
    const count = accept ? 2 : 1;
    await until(() => detail.choices.length >= count, 'Chrome acknowledged reload choice');
    assert.equal(detail.dialogs.length, count); assert.equal(detail.choices.length, count);
  }
  try {
    await reload(false);
    detail.stayed = await states();
    assert.deepEqual(detail.stayed, detail.before, 'cancelled refresh preserves all three rooms and their native resources');
    assert.deepEqual(await read(() => window.__reloadCleanup()), detail.originalCleanup);
    assert.deepEqual(await read(() => window.__reloadLifecycle), { pagehide: 0, swaps: 0 });
    assert.equal(await read(key => sessionStorage.getItem(key), key), null);
    assert.deepEqual(result.membershipFrames.slice(offset).filter(f => f.type !== 'peer-list'), []);
    await Promise.all([page.waitForEvent('domcontentloaded'), reload(true)]);
    await page.locator('#transfer-app[data-controller-ready=true][data-screen=chat]').waitFor();
    detail.pagehide = await read(key => { const value = sessionStorage.getItem(key); sessionStorage.removeItem(key); return JSON.parse(value); }, key);
    const hidden = detail.pagehide;
    assert.ok(hidden?.trusted && !hidden.persisted && !hidden.observationError, 'old document captured its real pagehide');
    assert.equal(hidden.pagehide, 1); assert.equal(hidden.swaps, 0); assert.equal(hidden.epoch, original.epoch);
    assert.deepEqual(hidden.room.attached, [false, false, false]); assert.equal(hidden.room.beforeUnload, 0);
    assert.ok(hidden.room.channels.every(state => ['closing', 'closed'].includes(state)));
    detail.next = await readReloadBindings(reads, roomCode, result.members);
    const frames = detail.signaling = result.membershipFrames.slice(offset);
    const commands = frames.filter(f => f.type !== 'peer-list');
    assert.deepEqual(commands.map(f => [f.index, f.direction, f.type]), [[1, 'sent', 'resume'], [1, 'received', 'resume-accepted']]);
    const [request, accepted] = commands;
    assert.equal(request.rebuildRtc, true); assert.equal(accepted.roomCode, roomCode); assert.equal(accepted.memberId, original.member);
    const generation = accepted.members.find(m => m.memberId === original.member).rtcGeneration;
    for (const frame of frames.filter(f => f.members)) assert.deepEqual(frame.members.map(m => m.memberId).sort(), original.members);
    for (const index of [0, 2]) {
      assert.ok(frames.some(f => f.index === index && f.type === 'peer-list' && f.members.some(m => m.memberId === original.member && m.rtcGeneration === generation && m.isOnline)));
      const survivor = detail.next[index], old = result.initialBindings[index];
      assert.equal(survivor.epoch, old.epoch);
      const lookup = endpoint => endpoint.peers.find(p => p.memberId === original.member);
      const retired = lookup(old), rebuilt = lookup(survivor);
      assert.equal(rebuilt.rtcGeneration, generation);
      for (const k of ['connectionId', 'rtcGeneration', 'textChannelId', 'fileChannelId']) assert.notEqual(rebuilt[k], retired[k], k);
      for (const k of ['local', 'remote']) assert.notEqual(rebuilt.generations[k], retired.generations[k]);
      assert.deepEqual(survivor.peers.filter(p => p !== rebuilt), old.peers.filter(p => p !== retired));
      const closed = await until(() => reads[index](ids => {
        const channels = ids.map(id => window.__downloadProbe.channels[id].readyState);
        return channels.every(s => s === 'closed') && { ids, channels, attached: window.__protectedRoomState().attached };
      }, [retired.textChannelId, retired.fileChannelId]), 'survivor closes original text and file channels');
      assert.deepEqual(closed.attached, [true, true, true]); (detail.retired ??= []).push({ index, ...closed });
    }
    assert.notEqual(detail.next[1].epoch, original.epoch); assert.equal(detail.next[1].navigation, 'reload');
    assert.deepEqual(detail.dialogs, [{ type: 'beforeunload' }, { type: 'beforeunload' }]);
    assert.deepEqual(detail.choices, [false, true]);
  } finally { await session.detach(); }
  return detail;
}
