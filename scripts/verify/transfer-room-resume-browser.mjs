import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { processIdentity } from './transfer-process-sampler-client.mjs';

const resumeMetadataScript = () => {
  window.__resumeMeta = { acceptances: [], productAcceptances: [], productSignalCount: 0 };
  const productSockets = new WeakSet();
  const addEventListener = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function(type, listener, options) {
    // WS routing can capture the existing native observer for its server side.
    // The session's lifetime-bound listener identifies the actual page-side WS.
    if (type === 'message' && options?.signal && this instanceof WebSocket && !productSockets.has(this)) {
      productSockets.add(this);
      addEventListener.call(this, 'message', ({ data }) => {
        let frame;
        try { frame = JSON.parse(data); } catch { return; }
        if (['join-accepted', 'resume-accepted'].includes(frame.type)) {
          window.__resumeMeta.productAcceptances.push({ type: frame.type, memberId: frame.memberId, atMs: Date.now() });
        }
        if (frame.type === 'rtc-signal') window.__resumeMeta.productSignalCount++;
      });
    }
    return addEventListener.call(this, type, listener, options);
  };
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        let frame;
        try { frame = JSON.parse(data); } catch { return; }
        if (['join-accepted', 'resume-accepted'].includes(frame.type)) {
          window.__resumeMeta.acceptances.push({ type: frame.type, memberId: frame.memberId,
            authorizationExpiresAtMs: frame.authorizationExpiresAtMs, atMs: Date.now() });
        }
      });
    }
  };
};

function portClosed(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', error => {
      if (error.code === 'ECONNREFUSED') resolve(true);
      else reject(error);
    });
  });
}

export async function verifyRoomResumeBrowser({ base, signed, out }) {
  const report = { checks: [], meshes: [], messages: [], scenarios: {}, authorizations: [], resources: {},
    boundary: 'Short local signed JWT/JWKS -> Pages -> DO -> original Astro product, at most six independent BrowserContexts and native RTC/DataChannels. Network gates delay a real resume first packet, discard one committed acceptance and replay captured old-generation signaling. Controlled signed claims are updated through context HTTP headers. Real cross-hour continuity, native File/GTK/hash, cloud Access/TURN and physical devices are separate acceptance.' };
  const contexts = [], errors = [], openContexts = new Set(), pageEntries = [];
  let server, browser, stage = 'browser-startup', location = 'browser-startup', releaseGate;
  async function check(name, work) {
    stage = name;
    location = 'check-start';
    await work();
    report.checks.push({ name, passed: true });
    console.log(`PASS ROOM RESUME BROWSER: ${name}`);
  }
  async function pageFor(alias, lifetimeSeconds = 900, configure) {
    const issuedAtMs = Date.now(), expiresAtMs = (Math.floor(issuedAtMs / 1000) + lifetimeSeconds) * 1000;
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: alias, exp: expiresAtMs / 1000 }) } });
    contexts.push(context);
    openContexts.add(context);
    context.on('close', () => openContexts.delete(context));
    report.resources.peakContextCount = Math.max(report.resources.peakContextCount ?? 0, openContexts.size);
    assert.ok(openContexts.size <= 6);
    context.setDefaultTimeout(30000);
    await context.addInitScript({ content: meshObserverScript });
    await context.addInitScript(resumeMetadataScript);
    const page = await context.newPage();
    pageEntries.push({ page, alias });
    if (configure) await configure(page);
    report.authorizations.push({ alias, issuedAtMs, expiresAtMs });
    page.on('pageerror', error => errors.push({ alias, name: error.name }));
    page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
      let frame;
      try { frame = JSON.parse(payload); } catch { errors.push({ alias, name: 'NonJsonWebSocketFrame' }); return; }
      if (frame.type === 'rtc-signal' ? !readRtcSignal(frame, 'targetMemberId') : !['join', 'resume', 'leave', 'rename'].includes(frame.type)) {
        errors.push({ alias, name: 'UnexpectedWebSocketSchema' });
      }
    }));
    location = `page-${alias}-navigation`;
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
    return page;
  }
  const count = (page, total) => page.waitForFunction(total =>
    document.querySelector('[data-member-count]')?.textContent === `${total}/6`, total);
  const selfId = page => page.evaluate(() => window.__mesh.selfId);
  const snapshot = page => page.evaluate(() => ({ selfId: window.__mesh.selfId,
    members: window.__mesh.members.map(({ memberId, rtcGeneration, isOnline }) => ({ memberId, rtcGeneration, isOnline })),
    acceptances: window.__resumeMeta.acceptances, productAcceptances: window.__resumeMeta.productAcceptances,
    productSignalCount: window.__resumeMeta.productSignalCount, socketCount: window.__mesh.sockets.length,
    socketStates: window.__mesh.sockets.map(socket => socket.readyState),
    screen: document.querySelector('#transfer-app')?.dataset.screen, signaling: document.querySelector('#transfer-app')?.dataset.signaling,
    errors: window.__mesh.errors,
    pairs: window.__mesh.pairs.map(({ index, remoteMemberId, pc, channels }) => ({ index, remoteMemberId,
      connection: pc.connectionState, channels: channels.map(dc => ({ label: dc.label, protocol: dc.protocol, ready: dc.readyState })) })) }));
  async function create(page) {
    await page.getByRole('button', { name: '创建房间', exact: true }).click();
    await count(page, 1);
    return readTransferRoomCode(page);
  }
  async function join(page, code) {
    await page.getByLabel('房间码', { exact: true }).fill(code);
    await page.waitForSelector('#transfer-app[data-screen="chat"]');
  }
  async function exit(page) {
    if (!await page.locator('#transfer-app[data-screen="chat"]').count()) return;
    await exitTransferRoom(page);
    await page.waitForSelector('#transfer-app[data-screen="lobby"]');
    await page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) =>
      pc.connectionState === 'closed' && channels.every(dc => dc.readyState === 'closed')));
  }
  async function mesh(group, label) {
    const ids = (await Promise.all(group.map(selfId))).sort();
    assert.equal(new Set(ids).size, group.length);
    await Promise.all(group.map(page => page.waitForFunction(ids => {
      const state = window.__mesh;
      const live = state.pairs.filter(({ pc }) => pc.connectionState !== 'closed');
      return document.querySelector('#transfer-app')?.dataset.connection === 'connected'
        && JSON.stringify(state.members.map(member => member.memberId).sort()) === JSON.stringify(ids)
        && live.length === ids.length - 1 && live.every(pair => pair.remoteMemberId
          && pair.pc.connectionState === 'connected' && pair.pc.signalingState === 'stable'
          && state.validChannels(pair.channels));
    }, ids)));
    const observations = await Promise.all(group.map(snapshot));
    for (const observation of observations) {
      assert.equal(observation.members.length, group.length);
      assert.ok(observation.members.every(member => member.isOnline === true));
      assert.deepEqual(observation.errors.filter(error => error.type !== 'rtc-signal-error' || error.error !== 'target-unavailable'), []);
    }
    report.meshes.push({ label, endpointCount: group.length * (group.length - 1), observations });
    return observations;
  }
  async function preserveReferences(page) {
    await page.evaluate(() => {
      window.__resumeReferences = window.__mesh.pairs.filter(pair => pair.pc.connectionState === 'connected')
        .map(pair => ({ remoteMemberId: pair.remoteMemberId, pc: pair.pc, channels: [...pair.channels] }));
    });
  }
  async function referencesMatch(page, replacedId = null) {
    return page.evaluate(replacedId => window.__resumeReferences.every(previous => {
      const current = window.__mesh.pairs.find(pair => pair.remoteMemberId === previous.remoteMemberId && pair.pc.connectionState === 'connected');
      if (!current) return false;
      if (previous.remoteMemberId === replacedId) return current.pc !== previous.pc && previous.pc.connectionState === 'closed'
        && previous.channels.every(dc => dc.readyState === 'closed');
      return current.pc === previous.pc && current.channels.length === previous.channels.length
        && current.channels.every((dc, index) => dc === previous.channels[index] && dc.readyState === 'open');
    }), replacedId);
  }
  async function broadcast(source, group, text) {
    const offsets = await Promise.all(group.map(page => page.evaluate(() => window.__mesh.frames.length)));
    const sourceId = await selfId(source);
    const input = source.getByLabel('输入消息');
    await input.fill(text);
    await input.press('Enter');
    const own = source.locator('[data-message-id].is-own').last();
    await own.waitFor();
    const messageId = await own.getAttribute('data-message-id');
    assert.ok(messageId.startsWith(`${sourceId}:`));
    await Promise.all(group.map(async page => {
      const row = page.locator(`[data-message-id="${messageId}"] .transfer-message-text`);
      await row.waitFor();
      assert.equal(await row.textContent(), text);
    }));
    await source.waitForFunction(({ messageId, total }) => {
      const receipts = [...document.querySelectorAll(`[data-message-id="${messageId}"] [data-receipt-ack]`)];
      return receipts.length === total && receipts.every(target => target.dataset.receiptAck === 'confirmed');
    }, { messageId, total: group.length - 1 });
    const sequence = Number(messageId.split(':').at(-1));
    const observations = await Promise.all(group.map((page, index) => page.evaluate(offset => ({
      selfId: window.__mesh.selfId, frames: window.__mesh.frames.slice(offset),
    }), offsets[index])));
    const from = observations[group.indexOf(source)];
    const targets = [];
    for (const target of observations.filter(observation => observation !== from)) {
      const matches = (observation, remoteMemberId, type, direction) => observation.frames.filter(frame =>
        frame.remoteMemberId === remoteMemberId && frame.channelKind === 'text' && frame.sequence === sequence
        && frame.type === type && frame.direction === direction);
      assert.equal(matches(from, target.selfId, 'text', 'sent').length, 1);
      const ack = matches(from, target.selfId, 'text-ack', 'received');
      assert.equal(ack.length, 1); assert.equal(ack[0].trusted, true);
      const original = matches(target, sourceId, 'text', 'received');
      assert.equal(original.length, 1); assert.equal(original[0].trusted, true);
      assert.equal(matches(target, sourceId, 'text-ack', 'sent').length, 1);
      targets.push({ memberId: target.selfId, originalCount: 1, trustedReceive: true, ackCount: 1, confirmed: true });
    }
    report.messages.push({ messageId, sourceId, sequence, textSha256: createHash('sha256').update(text).digest('hex'),
      originalsEqual: true, targets });
    return messageId;
  }
  try {
    server = await chromium.launchServer({ channel: 'chrome', headless: true,
      ignoreDefaultArgs: ['--disable-back-forward-cache'],
      args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
    report.resources.browserRoot = await processIdentity(server.process().pid, 'browser');
    assert.ok(report.resources.browserRoot);
    report.resources.browserPort = Number(new URL(server.wsEndpoint()).port);
    const args = (await readFile(`/proc/${server.process().pid}/cmdline`, 'utf8')).split('\0');
    report.resources.profile = args.find(argument => argument.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
    assert.ok(report.resources.profile);
    browser = await chromium.connect(server.wsEndpoint());
    report.browser = browser.version();
    const six = [];
    let firstMessageId, firstText, originalId, originalGeneration;
    await check('six product contexts establish all 30 native endpoints and one-to-five exact originals and ACKs', async () => {
      for (let index = 0; index < 6; index++) six.push(await pageFor(`resume-mesh-${index}`));
      const code = await create(six[0]);
      for (const page of six.slice(1)) await join(page, code);
      const before = await mesh(six, 'six-initial');
      originalId = before[0].selfId;
      originalGeneration = before[0].members.find(member => member.memberId === originalId).rtcGeneration;
      firstText = '续接前第一条原文 <literal>。';
      firstMessageId = await broadcast(six[0], six, firstText);
      assert.equal(Number(firstMessageId.split(':').at(-1)), 1);
    });
    await check('full-room abnormal close resumes the same member, nickname, native PC/DC objects and existing originals', async () => {
      await six[0].getByRole('button', { name: '成员，6/6', exact: true }).click();
      await six[0].getByRole('button', { name: '修改我的昵称', exact: true }).click();
      await six[0].getByLabel('我的昵称', { exact: true }).fill('续接保留昵称');
      await six[0].getByRole('button', { name: '保存', exact: true }).click();
      await six[0].waitForFunction(() => window.__mesh.members.find(member => member.memberId === window.__mesh.selfId)?.displayName === '续接保留昵称');
      await six[0].getByRole('button', { name: '关闭成员', exact: true }).click();
      await Promise.all(six.map(preserveReferences));
      const oldSockets = await six[0].evaluate(() => window.__mesh.sockets.length);
      await six[0].evaluate(() => window.__mesh.sockets.findLast(socket => socket.readyState === WebSocket.OPEN).close(4000, 'test-recovery'));
      await six[0].waitForFunction(oldSockets => window.__mesh.sockets.length > oldSockets
        && document.querySelector('#transfer-app')?.dataset.signaling === 'connected', oldSockets);
      await mesh(six, 'six-after-resume');
      assert.equal(await selfId(six[0]), originalId);
      for (const page of six) {
        assert.equal(await referencesMatch(page), true);
        assert.equal(await page.locator(`[data-message-id="${firstMessageId}"] .transfer-message-text`).textContent(), firstText);
      }
      assert.equal(await six[0].evaluate(() => window.__mesh.members.find(member => member.memberId === window.__mesh.selfId).displayName), '续接保留昵称');
      await broadcast(six[1], six, '恢复后健康文字与逐端确认');
      report.scenarios.fullRoomResume = { memberId: originalId, nativeReferencesPreserved: true, historyPreserved: true, members: 6 };
    });
    await check('refresh keeps member identity while replacing only its RTC generation and retaining both sequence-one originals', async () => {
      await Promise.all(six.slice(1).map(preserveReferences));
      await six[0].reload({ waitUntil: 'domcontentloaded' });
      await six[0].waitForSelector('#transfer-app[data-screen="chat"]');
      const after = await mesh(six, 'six-after-refresh');
      assert.equal(after[0].selfId, originalId);
      const generation = after[0].members.find(member => member.memberId === originalId).rtcGeneration;
      assert.notEqual(generation, originalGeneration);
      for (const page of six.slice(1)) assert.equal(await referencesMatch(page, originalId), true);
      const nextText = '刷新后第一条原文，不覆盖旧记录。';
      const nextId = await broadcast(six[0], six, nextText);
      assert.equal(Number(nextId.split(':').at(-1)), 1);
      assert.notEqual(nextId, firstMessageId);
      for (const page of six.slice(1)) {
        assert.equal(await page.locator(`[data-message-id="${firstMessageId}"] .transfer-message-text`).textContent(), firstText);
        assert.equal(await page.locator(`[data-message-id="${nextId}"] .transfer-message-text`).textContent(), nextText);
        assert.equal(await page.locator(`[data-message-id="${firstMessageId}"], [data-message-id="${nextId}"]`).count(), 2);
      }
      assert.equal(await six[0].locator('[data-message-id]').count(), 1);
      report.scenarios.refresh = { memberId: originalId, generationChanged: true, survivingPeersClosedOldPCs: true,
        otherNativeReferencesPreserved: true, oldMessageId: firstMessageId, nextMessageId: nextId, distinctSequenceOneRows: true };
    });
    // Two independent tabs in the existing signed contexts keep A at 6/6.
    // After the full-room cases the same A becomes available, then expires.
    const guest = await six[1].context().newPage(), peer = await six[2].context().newPage();
    for (const [alias, page] of [['invite-guest', guest], ['invite-peer', peer]]) {
      pageEntries.push({ page, alias });
      page.on('pageerror', error => errors.push({ alias, name: error.name }));
    }
    const codeA = await readTransferRoomCode(six[0]);
    const cleanUrl = base + '/transfer/?tag=one&tag=two#anchor';
    const inviteUrl = base + '/transfer/?tag=one&room=' + codeA + '&tag=two#anchor';
    const switches = report.scenarios.invitationSwitches = [];
    await guest.addInitScript(() => {
      if (location.pathname !== '/transfer/') return;
      for (const type of ['pagehide', 'pageshow']) window.addEventListener(type, event => {
        sessionStorage.setItem('test-' + type, JSON.stringify({ persisted: event.persisted, trusted: event.isTrusted }));
      });
    });
    const savedRoom = () => guest.evaluate(() => {
      const saved = JSON.parse(sessionStorage.getItem('rs-transfer-resume'));
      return saved && { roomCode: saved.roomCode, memberId: saved.memberId, state: saved.state };
    });
    await peer.goto(base + '/transfer/', { waitUntil: 'domcontentloaded' });
    for (const ending of ['full', 'exit', 'expired']) {
      if (ending === 'exit') {
        for (const page of six.slice(1)) await exit(page);
        await count(six[0], 1);
      }
      if (ending === 'expired') await exit(six[0]);
      for (const entry of ['create', 'code']) await check(ending + ' invitation then ' + entry + ' restores only B', async () => {
        const result = { ending, entry, codeA, recoveries: [] };
        switches.push(result);
        await guest.goto(inviteUrl, { waitUntil: 'domcontentloaded' });
        await guest.getByRole('button', { name: '加入 ' + codeA, exact: true }).click();
        if (ending === 'exit') {
          await count(guest, 2);
          await mesh([six[0], guest], 'invited-A');
          await broadcast(six[0], [six[0], guest], '旧房消息');
          await guest.getByLabel('输入消息').fill('旧房草稿');
          await guest.getByLabel('选择文件', { exact: true }).setInputFiles({
            name: 'old-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft'),
          });
          await guest.locator('[data-pending-files] li').waitFor();
          await guest.locator('[data-action="members"]').click();
          await guest.keyboard.press('Escape');
          await guest.waitForFunction(() => history.state.__rsTransferPanel?.panel === false);
          result.panel = await guest.evaluate(() => history.state.__rsTransferPanel);
          assert.equal(guest.url(), inviteUrl);
          await exit(guest); await count(six[0], 1);
          assert.deepEqual(await guest.evaluate(() => history.state.__rsTransferPanel), result.panel);
        } else {
          await guest.waitForSelector('#transfer-app[data-screen="error"]');
          assert.match(await guest.locator('#transfer-room-notice').textContent(), ending === 'full' ? /房间已满/ : /没有找到房间/);
          assert.equal(guest.url(), inviteUrl);
          await guest.getByRole('button', { name: '返回', exact: true }).click();
        }
        await guest.locator('[data-action="create"]').waitFor();
        assert.equal(guest.url(), cleanUrl);
        assert.equal(await savedRoom(), null);
        const codeB = result.codeB = await create(entry === 'create' ? guest : peer);
        assert.notEqual(codeB, codeA);
        await join(entry === 'create' ? peer : guest, codeB);
        const group = [guest, peer];
        const [before, other] = await mesh(group, 'switch-B');
        const generation = (state, id) => state.members.find(member => member.memberId === id).rtcGeneration;
        let previous = generation(before, before.selfId);
        assert.ok(previous);
        const active = { roomCode: codeB, memberId: before.selfId, state: 'active' };
        assert.deepEqual(await savedRoom(), active);
        if (result.panel) {
          for (const panel of [true, false]) {
            await guest.evaluate(forward => forward ? history.forward() : history.back(), panel);
            await guest.waitForFunction(panel => history.state.__rsTransferPanel?.panel === panel, panel);
            assert.equal(guest.url(), cleanUrl);
            assert.equal(await selfId(guest), before.selfId);
          }
        }
        assert.equal(await guest.getByLabel('输入消息').inputValue(), '');
        assert.equal(await guest.locator('[data-message-id],[data-pending-files] li,[data-file-content]').count(), 0);
        for (const action of ['reload', 'history', 'controlled']) {
          location = ending + '-' + entry + '-' + action;
          await preserveReferences(peer);
          if (action === 'reload') await guest.reload({ waitUntil: 'domcontentloaded' });
          if (action === 'history') {
            await guest.goto(base + '/about/', { waitUntil: 'load' });
            assert.deepEqual(await savedRoom(), { ...active, state: 'suspended' });
            await guest.evaluate(() => history.back());
          }
          if (action === 'controlled') {
            await guest.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
            assert.deepEqual(await savedRoom(), { ...active, state: 'suspended' });
            await guest.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
          }
          await guest.waitForSelector('#transfer-app[data-screen="chat"]');
          const [after, remote] = await mesh(group, location);
          assert.equal(guest.url(), cleanUrl);
          assert.equal(await readTransferRoomCode(guest), codeB);
          assert.deepEqual(await savedRoom(), active);
          assert.equal(after.selfId, before.selfId);
          assert.equal(remote.selfId, other.selfId);
          assert.equal(generation(remote, other.selfId), generation(other, other.selfId));
          const next = generation(after, before.selfId);
          assert.ok(next && next !== previous);
          assert.equal(generation(remote, before.selfId), next);
          assert.equal(await referencesMatch(peer, before.selfId), true);
          assert.equal(after.productAcceptances.at(-1).type, 'resume-accepted');
          const [hide, show] = await guest.evaluate(() => ['pagehide', 'pageshow'].map(type =>
            JSON.parse(sessionStorage.getItem('test-' + type))));
          assert.equal(hide.trusted, action !== 'controlled');
          assert.equal(show.trusted, action !== 'controlled');
          if (action !== 'history') assert.equal(show.persisted, action === 'controlled');
          result.recoveries.push({ action, hide, show, memberId: after.selfId, previous, next, oldPairClosed: true });
          previous = next;
        }
        await exit(guest); await exit(peer);
      });
    }
    await Promise.all(contexts.map(context => context.close()));
    await check('joining during a held resume defers the suspended pair and restores it without replacing healthy native peers', async () => {
      let heldPacket, upstream, heldAtMs, gateUsed = false;
      let reached;
      const reachedPromise = new Promise(resolve => { reached = resolve; });
      const gateObservation = report.scenarios.suspendedJoinGate = { connections: 0, forwardedJoins: 0, heldResumes: 0 };
      const configure = page => page.routeWebSocket('**/api/transfer/rooms/*/ws', route => {
        gateObservation.connections++;
        const serverSocket = route.connectToServer();
        route.onMessage(message => {
          const frame = JSON.parse(message);
          if (frame.type === 'resume' && !gateUsed) {
            gateUsed = true;
            heldPacket = message; upstream = serverSocket; heldAtMs = Date.now();
            gateObservation.heldResumes++; gateObservation.heldAtMs = heldAtMs;
            reached();
          } else {
            if (frame.type === 'join') gateObservation.forwardedJoins++;
            serverSocket.send(message);
          }
        });
        serverSocket.onMessage(message => route.send(message));
        route.onClose(() => serverSocket.close());
        serverSocket.onClose(() => route.close());
      });
      // Playwright's WS interception must precede navigation and the observer's
      // capture of the native constructor. The initial join passes unchanged.
      const a = await pageFor('resume-suspended-a', 900, configure);
      const b = await pageFor('resume-suspended-b'), c = await pageFor('resume-suspended-c');
      const group = [a, b, c];
      location = 'suspended-join-initial-native-mesh';
      const code = await create(a); await join(b, code); await mesh([a, b], 'two-before-suspended-join');
      await preserveReferences(a); await preserveReferences(b);
      const aId = await selfId(a);
      releaseGate = () => {
        if (heldPacket && upstream) { upstream.send(heldPacket); heldPacket = null; upstream = null; }
      };
      location = 'suspended-join-close-original-signaling';
      await a.evaluate(() => window.__mesh.sockets.findLast(socket => socket.readyState === WebSocket.OPEN).close(4000, 'test-suspended-join'));
      location = 'suspended-join-await-held-resume';
      let gateTimer;
      try {
        await Promise.race([reachedPromise, new Promise((_, reject) => {
          gateTimer = setTimeout(() => reject(new Error('Resume gate was not reached')), 10000);
        })]);
      } finally { clearTimeout(gateTimer); }
      location = 'suspended-join-observe-offline-slot';
      await b.waitForFunction(aId => window.__mesh.members.find(member => member.memberId === aId)?.isOnline === false, aId);
      location = 'suspended-join-admit-third-member';
      await join(c, code);
      await c.waitForFunction(aId => window.__mesh.members.length === 3
        && window.__mesh.members.find(member => member.memberId === aId)?.isOnline === false, aId);
      assert.equal(await c.evaluate(aId => window.__mesh.pairs.some(pair => pair.remoteMemberId === aId), aId), false);
      assert.equal(await referencesMatch(b), true);
      location = 'suspended-join-release-held-resume';
      const releasedAtMs = Date.now();
      gateObservation.releasedAtMs = releasedAtMs;
      assert.ok(releasedAtMs - heldAtMs < 4500, 'The held pending command must remain within its real five-second deadline');
      releaseGate(); releaseGate = null;
      location = 'suspended-join-restored-native-mesh';
      await mesh(group, 'three-after-suspended-join');
      assert.equal(await referencesMatch(a), true); assert.equal(await referencesMatch(b), true);
      location = 'suspended-join-native-text-and-acks';
      await broadcast(c, group, '新成员在续接后可双向协商和确认');
      await broadcast(a, group, '原健康成员仍使用原生连接');
      report.scenarios.suspendedJoin = { memberId: aId, members: 3, heldAtMs, releasedAtMs,
        deferredOfflinePair: true, newPairConnected: true, healthyReferencesPreserved: true };
      for (const page of group.slice(1)) await exit(page);
      await exit(a);
    });
    await Promise.all(contexts.map(context => context.close()));
    let gatedGroup, gatedOwner, gatedPeer, outgoingSignal, incomingSignal, ownerUpstream, peerRoute;
    let resolveCandidateCapture;
    const candidateCapture = new Promise(resolve => { resolveCandidateCapture = resolve; });
    let discardAcceptance = false;
    const gateObservation = report.scenarios.acceptanceAndGenerationGate = { droppedAcceptances: [],
      upstreamReplays: 0, downstreamReplays: 0, forwardedStaleSignals: 0 };
    await check('a committed resume acceptance lost on the real WS path recovers the same member and native PC/DC references', async () => {
      const configureOwner = page => page.routeWebSocket('**/api/transfer/rooms/*/ws', route => {
        const upstream = route.connectToServer();
        ownerUpstream = upstream;
        route.onMessage(message => {
          const frame = JSON.parse(message);
          if (!outgoingSignal && frame.type === 'rtc-signal' && frame.candidate !== undefined) outgoingSignal = message;
          if (outgoingSignal && incomingSignal) resolveCandidateCapture();
          upstream.send(message);
        });
        upstream.onMessage(message => {
          const frame = JSON.parse(message);
          if (discardAcceptance && frame.type === 'resume-accepted') {
            discardAcceptance = false;
            gateObservation.droppedAcceptances.push({ memberId: frame.memberId, atMs: Date.now() });
            upstream.close({ code: 4000, reason: 'test-lost-acceptance' });
            route.close({ code: 4000, reason: 'test-lost-acceptance' });
            return;
          }
          route.send(message);
        });
        route.onClose(() => upstream.close());
        upstream.onClose(() => route.close());
      });
      const configurePeer = page => page.routeWebSocket('**/api/transfer/rooms/*/ws', route => {
        const upstream = route.connectToServer();
        peerRoute = route;
        route.onMessage(message => upstream.send(message));
        upstream.onMessage(message => {
          const frame = JSON.parse(message);
          if (frame.type === 'rtc-signal' && frame.candidate !== undefined) {
            if (!incomingSignal) incomingSignal = message;
            else if (frame.fromRtcGeneration === JSON.parse(incomingSignal).fromRtcGeneration
              && gateObservation.upstreamReplays) gateObservation.forwardedStaleSignals++;
          }
          if (outgoingSignal && incomingSignal) resolveCandidateCapture();
          route.send(message);
        });
        route.onClose(() => upstream.close());
        upstream.onClose(() => route.close());
      });
      gatedOwner = await pageFor('resume-lost-acceptance-owner', 900, configureOwner);
      gatedPeer = await pageFor('resume-lost-acceptance-peer', 900, configurePeer);
      gatedGroup = [gatedOwner, gatedPeer];
      const code = await create(gatedOwner);
      await join(gatedPeer, code);
      await mesh(gatedGroup, 'lost-acceptance-initial');
      // A connected native pair may precede its final trickled candidate.
      // Replay testing needs both captured wire frames before fault injection.
      const capture = gateObservation.candidateCapture = { atConnected: { outgoing: Boolean(outgoingSignal), incoming: Boolean(incomingSignal) } };
      const captureStartedAtMs = Date.now();
      location = 'capture-replayable-ice-candidates';
      let captureTimer;
      try {
        await Promise.race([candidateCapture, new Promise((_, reject) => {
          captureTimer = setTimeout(() => reject(new Error('Replayable ICE candidates were not captured')), 10000);
        })]);
      } finally { clearTimeout(captureTimer); }
      capture.waitedMs = Date.now() - captureStartedAtMs;
      assert.ok(outgoingSignal && incomingSignal);
      capture.ready = { outgoing: true, incoming: true };
      await Promise.all(gatedGroup.map(preserveReferences));
      const before = await snapshot(gatedOwner);
      const originalId = before.selfId;
      discardAcceptance = true;
      location = 'drop-committed-resume-acceptance';
      await gatedOwner.evaluate(() => window.__mesh.sockets.findLast(socket => socket.readyState === WebSocket.OPEN).close(4000, 'test-lost-acceptance-start'));
      await gatedOwner.waitForFunction(({ count, sockets }) => window.__resumeMeta.acceptances.length > count
        && window.__mesh.sockets.length >= sockets + 2
        && document.querySelector('#transfer-app')?.dataset.signaling === 'connected',
      { count: before.acceptances.length, sockets: before.socketCount });
      await mesh(gatedGroup, 'lost-acceptance-recovered');
      assert.deepEqual(gateObservation.droppedAcceptances.map(item => item.memberId), [originalId]);
      assert.equal(await selfId(gatedOwner), originalId);
      const recovered = await snapshot(gatedOwner);
      assert.equal(recovered.productAcceptances.length, before.productAcceptances.length + 1);
      gateObservation.acceptanceCounts = { serverSide: recovered.acceptances.length, pageSide: recovered.productAcceptances.length };
      assert.equal(recovered.acceptances.length, recovered.productAcceptances.length + 1);
      for (const page of gatedGroup) assert.equal(await referencesMatch(page), true);
      await broadcast(gatedOwner, gatedGroup, '接受答复实际丢失后原连接继续确认');
      gateObservation.sameMemberRecovered = true;
      gateObservation.nativeReferencesPreservedAfterLostAcceptance = true;
    });
    await check('captured old-generation signaling is rejected upstream and ignored downstream after an actual page refresh', async () => {
      const originalId = await selfId(gatedOwner);
      const previousGeneration = JSON.parse(outgoingSignal).fromRtcGeneration;
      assert.ok(previousGeneration);
      await preserveReferences(gatedPeer);
      location = 'stale-generation-refresh-owner';
      await gatedOwner.reload({ waitUntil: 'domcontentloaded' });
      await gatedOwner.waitForSelector('#transfer-app[data-screen="chat"]');
      await mesh(gatedGroup, 'stale-generation-after-refresh');
      assert.equal(await selfId(gatedOwner), originalId);
      assert.equal(await referencesMatch(gatedPeer, originalId), true);
      const current = await snapshot(gatedOwner);
      const currentGeneration = current.members.find(item => item.memberId === originalId).rtcGeneration;
      assert.notEqual(currentGeneration, previousGeneration);
      await Promise.all(gatedGroup.map(preserveReferences));
      const errorsBefore = await gatedOwner.evaluate(() => window.__mesh.errors.length);
      location = 'stale-generation-upstream-replay';
      gateObservation.upstreamReplays++;
      ownerUpstream.send(outgoingSignal);
      await gatedOwner.waitForFunction(offset => window.__mesh.errors.slice(offset).some(item =>
        item.type === 'rtc-signal-error' && item.error === 'target-unavailable'), errorsBefore);
      assert.equal(gateObservation.forwardedStaleSignals, 0);
      const nativeCallsBefore = await gatedPeer.evaluate(() => window.__mesh.apiCalls.length);
      const inboundBefore = await gatedPeer.evaluate(() => window.__resumeMeta.productSignalCount);
      location = 'stale-generation-downstream-replay';
      gateObservation.downstreamReplays++;
      peerRoute.send(incomingSignal);
      await gatedPeer.waitForFunction(previous => window.__resumeMeta.productSignalCount > previous, inboundBefore);
      await broadcast(gatedPeer, gatedGroup, '旧代际信令之后当前原生通道仍可用');
      const nativeCallsAfter = await gatedPeer.evaluate(() => window.__mesh.apiCalls.length);
      gateObservation.downstreamNativeCalls = { before: nativeCallsBefore, after: nativeCallsAfter };
      assert.equal(nativeCallsAfter, nativeCallsBefore);
      for (const page of gatedGroup) assert.equal(await referencesMatch(page), true);
      const ownerErrors = await gatedOwner.evaluate(offset => window.__mesh.errors.slice(offset), errorsBefore);
      assert.equal(ownerErrors.length, 1);
      assert.equal(ownerErrors[0].error, 'target-unavailable');
      gateObservation.generationChanged = true;
      gateObservation.upstreamRejected = true;
      gateObservation.downstreamNativeCallIncrement = 0;
      gateObservation.nativeReferencesPreservedAfterStaleSignals = true;
      await exit(gatedPeer); await exit(gatedOwner);
    });
    await Promise.all(contexts.map(context => context.close()));
    await check('fresh controlled credentials replace an automatic short-claim handshake while native paths and originals remain usable', async () => {
      const a = await pageFor('resume-renewal-owner', 45), b = await pageFor('resume-renewal-peer');
      const group = [a, b], code = await create(a); await join(b, code); await mesh(group, 'renewal-initial');
      await Promise.all(group.map(preserveReferences));
      const before = await snapshot(a), original = before.acceptances.at(-1);
      const refreshedAtMs = Date.now(), freshExpiresAtMs = (Math.floor(refreshedAtMs / 1000) + 900) * 1000;
      await a.context().setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': await signed({ sub: 'resume-renewal-owner', exp: freshExpiresAtMs / 1000 }) });
      const initialMessage = await broadcast(a, group, '凭据更新前原文');
      await a.waitForFunction(previous => window.__resumeMeta.acceptances.some(item => item.type === 'resume-accepted'
        && item.authorizationExpiresAtMs > previous), original.authorizationExpiresAtMs, { timeout: 45000 });
      await mesh(group, 'renewal-after-automatic-rotation');
      const after = await snapshot(a), renewed = after.acceptances.at(-1);
      assert.equal(renewed.type, 'resume-accepted');
      assert.equal(renewed.memberId, original.memberId);
      assert.equal(renewed.authorizationExpiresAtMs, freshExpiresAtMs);
      for (const page of group) {
        assert.equal(await referencesMatch(page), true);
        assert.equal(await page.locator(`[data-message-id="${initialMessage}"] .transfer-message-text`).textContent(), '凭据更新前原文');
      }
      await broadcast(b, group, '凭据更新后原文与确认');
      report.scenarios.credentials = { refreshedAtMs, originalExpiresAtMs: original.authorizationExpiresAtMs,
        freshExpiresAtMs, acceptedAtMs: renewed.atMs, memberId: renewed.memberId,
        nativeReferencesPreserved: true, originalsPreserved: true };
      await exit(b); await exit(a);
    });
    assert.deepEqual(errors, []);
    report.passed = true;
    return report;
  } catch (error) {
    report.passed = false;
    const scalar = value => ['number', 'boolean'].includes(typeof value) ? value : undefined;
    report.failure = { stage, location, name: error.name,
      source: error.stack?.split('\n').slice(1).find(line => /\.mjs:\d+:\d+/.test(line))?.trim(),
      actual: scalar(error.actual), expected: scalar(error.expected), observations: await Promise.all(pageEntries.map(async ({ page, alias }) => {
      try { return { alias, ...await snapshot(page) }; }
      catch { return { alias, unavailable: true }; }
    })) };
    throw new Error(`Room resume browser verification failed at ${stage} (${error.name}); metadata report retained`);
  } finally {
    if (releaseGate) { try { releaseGate(); } catch {} }
    const cleanupErrors = [];
    if (browser?.isConnected()) {
      try {
        const cdp = await browser.newBrowserCDPSession();
        const processes = (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
        report.resources.browserProcesses = (await Promise.all(processes.map(item => processIdentity(item.id, item.type)))).filter(Boolean);
        await cdp.detach();
      } catch (error) { cleanupErrors.push({ action: 'process-identities', name: error.name }); }
    }
    for (const context of contexts) {
      try { await context.close(); } catch (error) { cleanupErrors.push({ action: 'context-close', name: error.name }); }
    }
    if (browser) { try { await browser.close(); } catch (error) { cleanupErrors.push({ action: 'browser-close', name: error.name }); } }
    if (server) { try { await server.close(); } catch (error) { cleanupErrors.push({ action: 'browser-server-close', name: error.name }); } }
    if (report.resources.browserRoot) {
      const remaining = await processIdentity(report.resources.browserRoot.pid, 'browser');
      report.resources.browserRootExited = !remaining || remaining.startTicks !== report.resources.browserRoot.startTicks;
      const remainingProcesses = await Promise.all((report.resources.browserProcesses ?? []).map(async previous => {
        const current = await processIdentity(previous.pid, previous.role);
        return { ...previous, exited: !current || current.startTicks !== previous.startTicks };
      }));
      report.resources.processExits = remainingProcesses;
      report.resources.browserTreeExited = remainingProcesses.every(item => item.exited);
      report.resources.browserPortClosed = await portClosed(report.resources.browserPort);
      if (report.resources.browserRootExited && report.resources.browserTreeExited && report.resources.profile) {
        await rm(report.resources.profile, { recursive: true, force: true });
        report.resources.profileRemoved = await stat(report.resources.profile).then(() => false, error => {
          if (error.code === 'ENOENT') return true;
          throw error;
        });
      }
      if (!report.resources.browserRootExited || !report.resources.browserTreeExited || !report.resources.browserPortClosed || !report.resources.profileRemoved) {
        cleanupErrors.push({ action: 'owned-resource-postcheck', name: 'IncompleteCleanup' });
      }
    }
    report.resources.contextCount = contexts.length;
    report.resources.contextsRemaining = openContexts.size;
    report.resources.cleanupErrors = cleanupErrors;
    if (cleanupErrors.length) report.passed = false;
    await writeFile(path.join(out, 'room-resume-browser-report.json'), `${JSON.stringify(report, null, 2)}\n`);
    if (cleanupErrors.length) throw new Error('Room resume browser cleanup failed; metadata report retained');
  }
}
