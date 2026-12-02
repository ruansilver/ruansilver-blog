import assert from 'node:assert/strict';
import { openExitConfirmation } from './transfer-exit-browser.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Capture each room's actual owners before opening the panel. Sample only
// file state and member identity; opening a modal also moves focus and history.
export function observeProtectedRoom() {
  const original = window.__catalogOwner();
  window.__protectedRoomState = () => {
    const owner = window.__catalogOwner(), probe = window.__downloadProbe;
    return {
      epoch: performance.timeOrigin, screen: owner.view.screen, room: owner.view.roomCode, member: owner.view.selfId,
      members: owner.view.members?.map(m => m.id).sort(), attached: ['rtc', 'fileSender', 'fileReceiver'].map(k => owner[k] === original[k]),
      peers: window.__productPeers().map(peer => ({ ...peer, generations: owner.rtc?.files.generations(peer.memberId) })),
      channels: probe.channels.map(c => c.readyState), sources: [...owner.fileSources.keys()].map(id => owner.fileSender.get(id)),
      records: owner.fileReceiver?.records() ?? [], requestActivity: [...owner.requestActivity.keys()], fileActivity: [...owner.fileActivity.keys()],
      protecting: owner.protectingLeave, beforeUnload: probe.beforeUnload.size, wakeDesired: owner.wakeDesired, sealed: owner.fileCleanupFailed,
      slots: window.__catalogSlots?.() ?? [], bytes: window.__catalogResources.usedBytes, sinks: window.__catalogCounters.sinks,
      registrations: probe.downloads, content: probe.frames.filter(f => ['file-source-request', 'file-offer', 'file-delivered', 'file-cancel'].includes(f.type)),
    };
  };
}

// Observe the original signaling send and both trusted dialog buttons. The
// observations end at the lobby so later rooms can install their own probes.
function observeExitEvents() {
  const evidence = window.__protectedExitEvents = { leaves: 0, pagehide: 0, swaps: 0, choices: [] };
  const lifetime = new AbortController(), send = WebSocket.prototype.send;
  function observeSend(data) {
    const value = Reflect.apply(send, this, [data]);
    if (typeof data === 'string' && JSON.parse(data).type === 'leave') evidence.leaves++;
    return value;
  }
  WebSocket.prototype.send = observeSend;
  addEventListener('pagehide', () => evidence.pagehide++, { signal: lifetime.signal });
  document.addEventListener('astro:before-swap', () => evidence.swaps++, { signal: lifetime.signal });
  document.addEventListener('click', event => {
    const button = event.target.closest('dialog[aria-labelledby="transfer-exit-title"] button');
    if (button) evidence.choices.push({ label: button.textContent, trusted: event.isTrusted, active: navigator.userActivation.isActive });
  }, { capture: true, signal: lifetime.signal });
  window.__endProtectedExitObservation = () => {
    lifetime.abort();
    if (WebSocket.prototype.send === observeSend) WebSocket.prototype.send = send;
  };
}

export async function verifyProtectedRoomExit({ page, reads, result, phase }) {
  const read = reads[1];
  await page.bringToFront();
  await Promise.all(reads.map(evaluate => evaluate(observeProtectedRoom)));
  await read(observeExitEvents);
  const states = () => Promise.all(reads.map(evaluate => evaluate(() => window.__protectedRoomState())));
  const detail = result.protectedExit = { phase, dialogs: [] };
  const dismissNative = async dialog => { detail.dialogs.push(dialog.type()); await dialog.dismiss(); };
  page.on('dialog', dismissNative);
  try {
    detail.before = await states();
    const original = detail.before[1];
    assert.equal(original.protecting, true); assert.equal(original.beforeUnload, 1);
    assert.equal(original.screen, 'chat'); assert.deepEqual(original.members, [...result.members].sort());
    if (phase === 'active') {
      assert.ok(original.records.some(r => r.state === 'transferring' && r.transferId && r.request && r.intentId));
      assert.equal(original.wakeDesired, true);
    }
    if (phase === 'cleanup-failed') {
      assert.equal(original.sealed, true); assert.equal(original.wakeDesired, false);
      assert.ok(original.records.some(r => r.cleanup === 'failed' && r.transferId));
      assert.ok(original.records.every(r => !['ready', 'queued'].includes(r.state)));
    }
    const panel = await openExitConfirmation(page, { waitForAnimations: false });
    await panel.getByRole('button', { name: '取消', exact: true }).click();
    await panel.waitFor({ state: 'hidden' });
    detail.stayed = await states();
    assert.deepEqual(detail.stayed, detail.before, 'staying preserves owners, source/intent/request/transfer, native token and budget on every member');
    detail.cancelEvents = await read(() => window.__protectedExitEvents);
    assert.deepEqual(detail.cancelEvents, { leaves: 0, pagehide: 0, swaps: 0, choices: [{ label: '取消', trusted: true, active: true }] });
    const again = await openExitConfirmation(page, { waitForAnimations: false });
    await again.getByRole('button', { name: '确认退出', exact: true }).click();
    await page.locator('#transfer-app[data-screen=lobby]').waitFor();
    const remaining = result.members.filter((_, i) => i !== 1).sort();
    for (const i of [0, 2]) {
      const peer = detail.before[i].peers.find(p => p.memberId === original.member);
      assert.ok(peer.textChannelId >= 0);
      const channelIds = [peer.textChannelId, peer.fileChannelId].filter(id => id >= 0);
      await until(() => reads[i](({ members, channelIds }) => {
        const actual = window.__catalogOwner().view.members;
        return actual.length === members.length && actual.every(m => members.includes(m.id))
          && window.__productPeers().every(p => members.includes(p.memberId))
          && channelIds.every(id => window.__downloadProbe.channels[id].readyState === 'closed');
      }, { members: remaining, channelIds }), 'surviving member observes departure and closes original channels');
    }
    await until(() => read(() => window.__downloadProbe.channels.every(c => c.readyState === 'closed')), 'departed member closes its native channels');
    detail.left = await states();
    assert.deepEqual(detail.dialogs, []);
    detail.confirmEvents = await read(() => window.__protectedExitEvents);
    assert.deepEqual(detail.confirmEvents, { leaves: 1, pagehide: 0, swaps: 0,
      choices: [...detail.cancelEvents.choices, { label: '确认退出', trusted: true, active: true }] });
    const lobby = detail.left[1];
    assert.equal(lobby.epoch, original.epoch); assert.deepEqual(lobby.attached, [false, false, false]);
    assert.equal(lobby.screen, 'lobby'); assert.equal(lobby.beforeUnload, 0); assert.equal(lobby.wakeDesired, false);
    for (const i of [0, 2]) {
      const survivor = detail.left[i], before = detail.before[i];
      assert.equal(survivor.epoch, before.epoch); assert.equal(survivor.room, original.room); assert.equal(survivor.member, result.members[i]);
      assert.deepEqual(survivor.attached, [true, true, true]);
      const retired = before.peers.find(p => p.memberId === original.member);
      assert.ok(retired.textChannelId >= 0); // A file-channel failure may already have removed its lane.
      for (const id of [retired.textChannelId, retired.fileChannelId].filter(id => id >= 0)) assert.equal(survivor.channels[id], 'closed');
      assert.deepEqual(survivor.peers, before.peers.filter(p => p.memberId !== original.member));
    }
    return detail;
  } finally {
    page.off('dialog', dismissNative);
    await read(() => window.__endProtectedExitObservation());
    await Promise.all(reads.map(evaluate => evaluate(() => { delete window.__protectedRoomState; })));
  }
}
