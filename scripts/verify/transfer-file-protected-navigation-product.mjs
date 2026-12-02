import assert from 'node:assert/strict';
import { observeProtectedRoom } from './transfer-file-exit-confirmation-product.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

const transferLink = page => page.locator('.hero-tool[href="/transfer/"]');

// Enter from the actual homepage so cross-page Back has a real Astro entry.
export async function enterTransferFromHome(page, read, base) {
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  const home = await read(() => ({ url: location.href, key: navigation.currentEntry.key, epoch: performance.timeOrigin }));
  await transferLink(page).click();
  await page.locator('#transfer-app[data-controller-ready=true]').waitFor();
  assert.equal(await read(() => performance.timeOrigin), home.epoch);
  return home;
}

function observeNavigation() {
  const root = document.getElementById('transfer-app');
  const lifetime = new AbortController();
  const options = { signal: lifetime.signal };
  const events = window.__queueNavigation = { moves: [], clicks: [], preparations: [], swaps: [], loads: [], pagehide: 0 };
  window.__sameTransferRoot = () => root === document.getElementById('transfer-app');
  navigation.addEventListener('navigate', event => {
    events.moves.push({ type: event.navigationType, from: location.href, url: event.destination.url,
      key: event.destination.key, sameDocument: event.destination.sameDocument, hashChange: event.hashChange,
      cancelable: event.cancelable, prevented: event.defaultPrevented, trusted: event.isTrusted });
  }, options);
  window.addEventListener('click', event => {
    const link = event.target.closest?.('a[href]');
    if (link) events.clicks.push({ url: link.href, trusted: event.isTrusted, active: navigator.userActivation.isActive });
  }, { ...options, capture: true });
  for (const [type, list] of [['astro:before-preparation', events.preparations], ['astro:before-swap', events.swaps]]) {
    document.addEventListener(type, event => list.push({ type: event.navigationType, from: event.from.href, to: event.to.href,
      link: event.sourceElement?.closest('a[href]')?.href, prevented: event.defaultPrevented }), options);
  }
  document.addEventListener('astro:page-load', () => events.loads.push(location.href), options);
  addEventListener('pagehide', () => events.pagehide++, options);
  const link = document.createElement('a');
  link.href = '#transfer-app'; link.textContent = '当前房间锚点';
  document.querySelector('#nav').append(link);
  window.__endQueueNavigation = () => {
    lifetime.abort(); link.remove();
    delete window.__sameTransferRoot; delete window.__endQueueNavigation;
  };
}

function traverse(key) {
  const transition = navigation.traverseTo(key);
  return Promise.allSettled([transition.committed, transition.finished]).then(results =>
    results.map(r => r.status === 'fulfilled' ? { key: r.value.key } : { error: r.reason.name }));
}

export async function verifyProtectedNavigation({ pages, reads, result, roomCode }) {
  const page = pages[1], read = reads[1], home = result.historyHome;
  const kind = result.navigationKind;
  const detail = result.navigation = { dialogs: [], openings: [], choices: [] };
  await page.bringToFront();
  await Promise.all(reads.map(evaluate => evaluate(observeProtectedRoom)));
  await read(observeNavigation);
  const states = () => Promise.all(reads.map(evaluate => evaluate(() => window.__protectedRoomState())));
  const events = () => read(() => window.__queueNavigation);
  const cleanup = () => read(() => ({ owner: window.__roomOwnerSamples.original(), api: window.__queueCleanupEvidence(),
    gate: window.__multiWrite, writer: window.__cancellationWriter }));
  const session = await page.context().newCDPSession(page);
  session.on('Page.javascriptDialogOpening', event => detail.openings.push({ type: event.type, url: event.url }));
  session.on('Page.javascriptDialogClosed', event => detail.choices.push(event.result));
  await session.send('Page.enable');
  let allow = false;
  const choose = async dialog => {
    const accept = allow && dialog.type() === 'confirm'; allow = false;
    detail.dialogs.push({ type: dialog.type(), message: dialog.message(), accept });
    if (accept) await dialog.accept(); else await dialog.dismiss();
  };
  page.on('dialog', choose);
  try {
    detail.before = await states(); detail.originalCleanup = await cleanup();
    const original = detail.before[1];
    assert.ok(original.protecting); assert.equal(original.beforeUnload, 1); assert.equal(original.room, roomCode);
    assert.deepEqual(original.members, [...result.members].sort()); assert.equal(original.epoch, home.epoch);
    const offset = result.membershipFrames.length;
    const currentEntry = () => read(() => ({ url: location.href, key: navigation.currentEntry.key }));
    const base = await currentEntry();
    await page.getByRole('button', { name: '更多', exact: true }).click();
    const panel = page.getByRole('dialog', { name: '更多操作', exact: true });
    await panel.waitFor();
    const panelEntry = await currentEntry();
    assert.equal(panelEntry.url, base.url); assert.notEqual(panelEntry.key, base.key);
    assert.deepEqual(await read(traverse, base.key), [{ key: base.key }, { key: base.key }]);
    await panel.waitFor({ state: 'hidden' });
    detail.panel = (await events()).moves.find(e => e.type === 'traverse' && e.key === base.key);
    assert.ok(detail.panel?.trusted && detail.panel.sameDocument && !detail.panel.hashChange && !detail.panel.prevented);
    assert.deepEqual(await currentEntry(), base);
    await page.getByRole('link', { name: '当前房间锚点', exact: true }).click();
    const hash = base.url + '#transfer-app';
    await page.waitForURL(hash);
    detail.hash = await read(() => ({ sameRoot: window.__sameTransferRoot(), target: document.querySelector(':target')?.id,
      ...window.__queueNavigation }));
    assert.equal(detail.hash.target, 'transfer-app'); assert.ok(detail.hash.sameRoot);
    assert.ok(detail.hash.clicks.some(c => c.url === hash && c.active && c.trusted));
    assert.ok(detail.hash.moves.some(e => e.url === hash && e.sameDocument && e.trusted));
    assert.equal(detail.hash.swaps.length, 0); assert.deepEqual(detail.dialogs, []);
    assert.deepEqual(await states(), detail.before);
    const hashEntry = await currentEntry();
    detail.fragmentTraversals = [];
    for (const entry of [base, hashEntry]) {
      await page.getByLabel('输入消息', { exact: true }).click();
      const offset = (await events()).moves.length;
      const settled = await read(traverse, entry.key);
      const observed = (await events()).moves.slice(offset).find(e => e.type === 'traverse' && e.key === entry.key);
      detail.fragmentTraversals.push({ settled, observed });
      assert.deepEqual(detail.dialogs, [], 'traversing between the page and its own fragment keeps the room');
      assert.deepEqual(settled, [{ key: entry.key }, { key: entry.key }]);
      assert.ok(observed?.trusted && observed.sameDocument && observed.hashChange && !observed.prevented);
      assert.deepEqual(await currentEntry(), entry);
    }
    assert.equal((await events()).swaps.length, 0);
    assert.deepEqual(await states(), detail.before);
    for (const accept of [false, true]) {
      allow = accept;
      if (kind === 'link') await page.getByRole('link', { name: 'ruansilver 首页', exact: true }).click();
      else {
        // A real input click renews the history-action activation consumed by a cancelled traversal.
        await page.getByLabel('输入消息', { exact: true }).click();
        const settled = await read(traverse, home.key);
        assert.deepEqual(settled, accept ? [{ key: home.key }, { key: home.key }] : [{ error: 'AbortError' }, { error: 'AbortError' }]);
      }
      const count = accept ? 2 : 1;
      await until(() => detail.choices.length >= count, 'Chrome acknowledges the requested navigation choice');
      assert.equal(detail.dialogs.length, count);
      if (!accept) {
        detail.stayed = await states();
        assert.deepEqual(detail.stayed, detail.before); assert.deepEqual(await cleanup(), detail.originalCleanup);
        assert.deepEqual(await currentEntry(), hashEntry); assert.ok(await read(() => window.__sameTransferRoot()));
        assert.equal((await events()).swaps.length, 0);
        assert.deepEqual(result.membershipFrames.slice(offset).filter(f => f.type !== 'peer-list'), []);
      }
    }
    await until(() => read(url => window.__queueNavigation.loads.includes(url), home.url), 'Astro has swapped and loaded the homepage');
    assert.equal(page.url(), home.url); assert.equal(await read(() => performance.timeOrigin), original.epoch);
    assert.equal(await page.locator('#transfer-app').count(), 0);
    detail.events = await events();
    assert.equal(detail.events.pagehide, 0);
    for (const boundary of [detail.events.preparations, detail.events.swaps]) {
      assert.equal(boundary.length, 1); assert.equal(boundary[0].to, home.url); assert.equal(boundary[0].from, hash);
      assert.equal(boundary[0].type, kind === 'link' ? 'push' : 'traverse'); assert.equal(boundary[0].prevented, false);
    }
    if (kind === 'link') {
      assert.equal(detail.events.preparations[0].link, home.url);
      assert.deepEqual(detail.events.clicks.filter(c => c.url === home.url), Array(2).fill({ url: home.url, trusted: true, active: true }));
    } else {
      const moves = detail.events.moves.filter(e => e.type === 'traverse' && e.key === home.key);
      assert.deepEqual(moves.map(e => e.prevented), [true, false]);
      assert.ok(moves.every(e => e.url === home.url && e.trusted && e.cancelable && e.sameDocument && !e.hashChange));
    }
    assert.deepEqual(detail.openings, Array(2).fill({ type: 'confirm', url: hash }));
    assert.deepEqual(detail.choices, [false, true]);
    assert.ok(detail.dialogs.every(d => d.message.includes('离开') && d.type === 'confirm'));
    for (const i of [0, 2]) await until(() => reads[i](member => {
      const state = window.__protectedRoomState();
      return state.members.length === 2 && !state.members.includes(member) && state.peers.length === 1;
    }, original.member), 'remaining member sees explicit departure');
    detail.survivors = [];
    for (const i of [0, 2]) {
      const retired = result.initialBindings[i].peers.find(p => p.memberId === original.member);
      const s = await until(() => reads[i](ids => { const s = window.__protectedRoomState(); return ids.every(id => s.channels[id] === 'closed') && s; },
        [retired.textChannelId, retired.fileChannelId]), 'original native text and file channels closed');
      assert.deepEqual(s.peers, detail.before[i].peers.filter(p => p.memberId !== original.member));
      assert.deepEqual(s.attached, [true, true, true]); assert.equal(s.room, roomCode);
      assert.deepEqual(s.members, [result.members[0], result.members[2]].sort()); detail.survivors.push(s);
    }
    detail.signaling = result.membershipFrames.slice(offset);
    assert.deepEqual(detail.signaling.filter(f => f.type !== 'peer-list').map(f => [f.index, f.direction, f.type]), [[1, 'sent', 'leave']]);
    detail.retired = await cleanup();
    assert.deepEqual(detail.retired.owner.attached, { rtc: false, sender: false, receiver: false });
    assert.equal(detail.retired.api.protecting, 0);
    return detail;
  } finally {
    page.off('dialog', choose);
    await session.detach();
    await read(() => window.__endQueueNavigation?.());
    await Promise.all(reads.map(evaluate => evaluate(() => { delete window.__protectedRoomState; })));
  }
}

export async function reenterTransfer(page, roomCode) {
  await transferLink(page).click();
  await page.locator('#transfer-app[data-controller-ready=true][data-screen=lobby]').waitFor();
  await page.getByLabel('房间码', { exact: true }).fill(roomCode);
  await page.locator('#transfer-app[data-screen=chat]').waitFor();
}
