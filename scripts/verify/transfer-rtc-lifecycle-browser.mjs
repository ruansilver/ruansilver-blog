import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import { messageVisibleText, normalizeMessageText } from './message-markdown-text.mjs';
import { verifyRtcOriginal } from './transfer-rtc-frame-metadata.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';
import { buildObservedAuthorization } from './transfer-authorization-observer.mjs';

// Extra observation belongs only to this suite. Native results and SDP remain
// in memory; a gate holds delivery of an actual native Promise result.
function observeLifecycle() {
  const life = window.__life = { calls: [], releases: [], gateTarget: null, wsSent: [], wsClosed: [],
    syntheticEvents: [], syntheticFrameIndexes: [], pageEvents: [], authorization: [], wsReceived: [],
    clockSamples: [], sessionCount: 0, socketCount: 0, clockSampleOverflow: 0 };
  life.clock = () => ({ wallAtMs: Date.now(), monotonicMs: performance.now(), timeOriginMs: performance.timeOrigin,
    documentTimelineMs: document.timeline?.currentTime ?? null });
  life.recordAuthorization = (kind, fields) => life.authorization.push({ kind, ...fields, clock: life.clock() });
  life.startClockSamples = () => {
    if (life.clockInterval) return;
    const sample = () => {
      if (life.clockSamples.length < 2048) life.clockSamples.push(life.clock());
      else life.clockSampleOverflow++;
    };
    sample(); life.clockInterval = setInterval(sample, 200);
  };
  life.stopClockSamples = () => { clearInterval(life.clockInterval); life.clockInterval = null; };
  for (const type of ['pagehide', 'pageshow']) window.addEventListener(type, (event) => life.pageEvents.push({
    type, trusted: event.isTrusted, persisted: event.persisted, atMs: Date.now() }));
  const descriptions = new Map();
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC {
    async setRemoteDescription(description) {
      const remoteMemberId = descriptions.get(description.sdp);
      descriptions.delete(description.sdp);
      const call = { remoteMemberId, startedAtMs: Date.now(), gated: remoteMemberId === life.gateTarget,
        nativeSettledAtMs: null, settledAtMs: null };
      life.calls.push(call);
      // Begin the real API before the method gate. Consume either outcome now
      // so closing the PC while gated cannot produce an unhandled rejection.
      const result = super.setRemoteDescription(description).then((value) => {
        call.nativeOutcome = 'fulfilled'; call.nativeSettledAtMs = Date.now(); return { value };
      }, (error) => {
        call.nativeOutcome = 'rejected'; call.nativeError = error.name; call.nativeSettledAtMs = Date.now(); return { error };
      });
      try {
        if (call.gated) await new Promise((resolve) => life.releases.push(resolve));
        const outcome = await result;
        if (outcome.error) throw outcome.error;
        return outcome.value;
      } finally { call.settledAtMs = Date.now(); }
    }
  };
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args);
      this.lifecycleSocket = ++life.socketCount;
      this.addEventListener('message', ({ data, isTrusted }) => {
        const frame = JSON.parse(data);
        if (frame.type === 'rtc-signal' && frame.description) descriptions.set(frame.description.sdp, frame.fromMemberId);
        if (['join-required', 'join-accepted', 'resume-accepted', 'resume-rejected'].includes(frame.type)) {
          life.wsReceived.push({ type: frame.type, socket: this.lifecycleSocket, trusted: isTrusted,
            memberId: frame.memberId ?? null, deadlineAtMs: frame.authorizationExpiresAtMs ?? null,
            rtcGeneration: frame.members?.find(member => member.memberId === frame.memberId)?.rtcGeneration ?? null,
            clock: life.clock() });
        }
      });
      this.addEventListener('close', (event) => life.wsClosed.push({ code: event.code,
        reason: event.reason, trusted: event.isTrusted, socket: this.lifecycleSocket, wasClean: event.wasClean,
        authorizationExpired: event.reason === 'authorization-expired', atMs: Date.now(), clock: life.clock() }));
    }
    send(data) {
      const frame = JSON.parse(data);
      super.send(data);
      life.wsSent.push({ type: frame.type, remoteMemberId: frame.targetMemberId ?? null,
        socket: this.lifecycleSocket, bytes: new TextEncoder().encode(data).byteLength, atMs: Date.now(), clock: life.clock() });
    }
  };
}

export async function verifyRtcLifecycleBrowser({ base, signed, out }) {
  const contexts = [], errors = [], credentials = new WeakMap();
  const report = { checks: [], scenarios: [],
    boundary: 'S036 local real signed JWT/JWKS -> actual Pages -> independent DO/native RTC in six isolated BrowserContexts. Method gates preserve native results. Synthetic events and receive observations are separate. Service budgets enabled; no S037 aggregate/cloud/TURN/device/bfcache claim.' };
  const controller = await buildObservedAuthorization(report);
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  const hostClock = () => ({ wallAtMs: Date.now(), monotonicMs: performance.now(), timeOriginMs: performance.timeOrigin, source: 'node-host' });
  let stage, scenario, hostClockInterval;
  async function compareClocks(page, phase) {
    const before = hostClock();
    const browserClock = await page.evaluate(() => window.__life.clock());
    scenario.clockComparisons.push({ phase, hostBefore: before, browser: browserClock, hostAfter: hostClock(),
      boundary: 'Browser sample occurred inside host brackets; monotonic deltas are compared only within the same process/document.' });
  }
  async function check(name, work) {
    stage = name; await work(); report.checks.push(name); console.log(`PASS lifecycle: ${name}`);
  }
  const count = (page, n) => page.waitForFunction((n) => document.querySelector('[data-member-count]')?.textContent === `${n}/6`, n);
  const selfId = (page) => page.evaluate(() => window.__mesh.selfId);
  async function pageFor(alias, lifetimeSeconds = 900) {
    const expiresAtMs = (Math.floor(Date.now() / 1000) + lifetimeSeconds) * 1000;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: alias, exp: expiresAtMs / 1000 }) } });
    contexts.push(context); context.setDefaultTimeout(25000);
    await context.addInitScript({ content: meshObserverScript }); await context.addInitScript(observeLifecycle);
    const page = await context.newPage(), entry = { page, alias, expiresAtMs, unloads: [], authorizationDenials: [], http: [], controllerLoads: 0 };
    await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => {
      entry.controllerLoads++;
      return route.fulfill({ contentType: 'text/javascript', body: controller });
    });
    scenario.pages.push(entry);
    const requests = new WeakMap();
    page.on('request', request => {
      if (/\/api\/transfer\/rooms(?:\/\d{6}\/ws)?$/.test(new URL(request.url()).pathname)) requests.set(request, hostClock());
    });
    page.on('response', response => {
      const requestStart = requests.get(response.request());
      if (requestStart) entry.http.push({ status: response.status(), requestStart, responseReceived: hostClock(),
        serverDateHeader: response.headers().date ?? null,
        boundary: 'HTTP Date, if supplied, has whole-second precision and is not a DO execution clock sample.' });
      if (/\/api\/transfer\/rooms\/\d{6}\/ws$/.test(new URL(response.url()).pathname)
        && [401, 403].includes(response.status())) entry.authorizationDenials.push({ status: response.status(), atMs: Date.now(), clock: hostClock() });
    });
    page.on('pageerror', (error) => errors.push({ alias, name: error.name }));
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      let frame; try { frame = JSON.parse(payload); } catch { errors.push({ alias, name: 'NonJsonWS' }); return; }
      if (frame.type === 'rtc-signal' ? !readRtcSignal(frame, 'targetMemberId') : !['join', 'resume', 'leave', 'rename'].includes(frame.type)) {
        errors.push({ alias, name: 'UnexpectedWSSchema' });
      }
    }));
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' }); await ready(page);
    return page;
  }
  async function ready(page) { await page.waitForSelector('#transfer-app[data-controller-ready="true"]'); }
  async function join(page, code) {
    await ready(page); await page.getByLabel('房间码', { exact: true }).fill(code);
  }
  async function exit(page) {
    await exitTransferRoom(page);
  }
  async function closed(page) {
    await page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed'
      && channels.every((dc) => dc.readyState === 'closed')));
  }
  async function mesh(group) {
    await Promise.all(group.map((page) => count(page, group.length)));
    const ids = (await Promise.all(group.map(selfId))).sort(); assert.equal(new Set(ids).size, group.length);
    await Promise.all(group.map((page) => page.waitForFunction((ids) => {
      const s = window.__mesh, live = s.pairs.filter(({ pc }) => pc.connectionState !== 'closed');
      return JSON.stringify(s.members.map(({ memberId }) => memberId).sort()) === JSON.stringify(ids)
        && live.length === ids.length - 1 && new Set(live.map(({ remoteMemberId }) => remoteMemberId)).size === live.length
        && live.every(({ remoteMemberId, pc, channels, createdChannels }) => remoteMemberId !== s.selfId && ids.includes(remoteMemberId)
          && pc.connectionState === 'connected' && pc.signalingState === 'stable'
          && createdChannels === 2 * Number(s.selfId < remoteMemberId) && window.__mesh.validChannels(channels))
        && (ids.length === 1 || document.querySelector('#transfer-app')?.dataset.connection === 'connected');
    }, ids)));
    scenario.barriers.push({ ids, pairCount: ids.length * (ids.length - 1) / 2,
      endpointCount: ids.length * (ids.length - 1), atMs: Date.now() });
  }
  async function fresh(kind, expiring = false) {
    scenario = { kind, pages: [], barriers: [], broadcasts: [], releases: [], hostClockSamples: [], clockComparisons: [] }; report.scenarios.push(scenario);
    const group = await Promise.all(Array.from({ length: 6 }, (_, i) => pageFor(`life-${kind}-${i}`)));
    // Issue the short-lived credential only after every document is ready.
    if (expiring) {
      const observedScenario = scenario;
      observedScenario.hostClockSamples.push(hostClock());
      hostClockInterval = setInterval(() => observedScenario.hostClockSamples.push(hostClock()), 200);
      await Promise.all(group.map(page => page.evaluate(() => window.__life.startClockSamples())));
      await compareClocks(group[5], 'before-credential');
      const expiresAtMs = (Math.floor(Date.now() / 1000) + 45) * 1000;
      const credential = await signed({ sub: `life-${kind}-expiring`, exp: expiresAtMs / 1000 });
      credentials.set(group[5], credential); // Retained only in memory; never serialized into the report.
      await group[5].context().setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': credential });
      scenario.pages.find(({ page }) => page === group[5]).expiresAtMs = expiresAtMs;
    }
    await group[0].getByRole('button', { name: '创建房间', exact: true }).click(); await count(group[0], 1);
    const code = await readTransferRoomCode(group[0]);
    await Promise.all(group.slice(1).map((page) => join(page, code)));
    await check(`${kind}: six authoritative members establish fifteen native pairs / thirty endpoints`, () => mesh(group));
    return { group, code };
  }
  async function remember(group) {
    await Promise.all(group.map((page) => page.evaluate(() => {
      window.__life.healthy = window.__mesh.pairs.filter(({ pc }) => pc.connectionState === 'connected')
        .map((pair) => ({ pair, pc: pair.pc, channel: pair.textChannel }));
    })));
  }
  async function released(group, departedId, retainedId = null) {
    await Promise.all(group.map(async (page) => {
      await count(page, group.length + Number(!!retainedId));
      await page.waitForFunction((id) => {
        const s = window.__mesh;
        return !s.members.some(({ memberId }) => memberId === id) && s.pairs.filter(({ remoteMemberId }) => remoteMemberId === id)
          .every(({ pc, channels }) => pc.connectionState === 'closed' && channels.every((dc) => dc.readyState === 'closed'));
      }, departedId);
      assert.equal(await page.evaluate((id) => window.__life.healthy.filter(({ pair }) => pair.remoteMemberId !== id)
        .every(({ pair, pc, channel }) => window.__mesh.pairs.includes(pair) && pair.pc === pc && pair.textChannel === channel
          && pc.connectionState === 'connected' && channel.readyState === 'open'), departedId), true);
    }));
    scenario.releases.push({ departedId, survivors: await Promise.all(group.map(selfId)), atMs: Date.now(), healthyObjectsKept: true });
  }
  async function unavailableMember(group, memberId, allowRemoval = false) {
    await Promise.all(group.map(page => page.waitForFunction(({ memberId, allowRemoval, count }) => {
      const s = window.__mesh, member = s.members.find(member => member.memberId === memberId);
      return (member ? member.isOnline === false && s.members.length === count + 1 : allowRemoval && s.members.length === count)
        && s.pairs.filter(pair => pair.remoteMemberId === memberId).every(({ pc, channels }) => pc.connectionState === 'closed'
          && channels.every(channel => channel.readyState === 'closed'))
        && window.__life.healthy.filter(({ pair }) => pair.remoteMemberId !== memberId)
          .every(({ pc, channel }) => pc.connectionState === 'connected' && channel.readyState === 'open');
    }, { memberId, allowRemoval, count: group.length })));
  }
  async function broadcast(source, group, text, offlineId = null) {
    await source.getByLabel('输入消息').fill(text); await source.getByLabel('输入消息').press('Enter');
    const id = await source.locator('[data-message-id].is-own').last().getAttribute('data-message-id');
    const sourceId = await selfId(source); assert.ok(id.startsWith(`${sourceId}:`));
    await Promise.all(group.map(async (page) => {
      const row = page.locator(`[data-message-id="${id}"]`); await row.waitFor();
      assert.equal(normalizeMessageText(await row.locator('.transfer-message-text').textContent()), messageVisibleText(text)); assert.equal(await row.count(), 1);
      if (page !== source) await verifyRtcOriginal(page, { sequence: Number(id.split(':').at(-1)), remoteMemberId: await selfId(source), text });
    }));
    await source.waitForFunction(({ id, n, offline }) => {
      const parts = [...document.querySelectorAll(`[data-message-id="${id}"] [data-receipt-ack]`)].map(item => item.textContent);
      return parts?.length === n + Number(offline) && parts.filter(part => part === '已确认接收').length === n
        && parts.filter(part => part === '未发送').length === Number(offline);
    }, { id, n: group.length - 1, offline: !!offlineId });
    const sequence = Number(id.split(':').at(-1));
    if (offlineId) assert.equal(await source.evaluate(({ offlineId, sequence }) => window.__mesh.frames.filter(frame =>
      frame.remoteMemberId === offlineId && frame.channelKind === 'text' && frame.type === 'text'
      && frame.sequence === sequence && frame.direction === 'sent').length,
    { offlineId, sequence }), 0);
    for (const target of group.filter((page) => page !== source)) {
      const targetId = await selfId(target);
      for (const [page, remoteMemberId, type, direction] of [[source, targetId, 'text', 'sent'], [target, sourceId, 'text', 'received'],
        [target, sourceId, 'text-ack', 'sent'], [source, targetId, 'text-ack', 'received']]) {
        assert.equal(await page.evaluate(({ remoteMemberId, type, direction, sequence }) => window.__mesh.frames
          .filter((frame, index) => !window.__life.syntheticFrameIndexes.includes(index) && frame.remoteMemberId === remoteMemberId
            && frame.channelKind === 'text' && frame.type === type && frame.direction === direction && frame.sequence === sequence).length,
        { remoteMemberId, type, direction, sequence }), 1);
      }
      scenario.broadcasts.push({ sourceId, targetId, messageId: id, sequence, originalBytes: Buffer.byteLength(text), confirmed: true });
    }
  }
  const quietSnapshot = (page) => page.evaluate(() => ({ ws: window.__life.wsSent.length, attempts: window.__mesh.attempts.length,
    signals: window.__mesh.signals.length, messages: document.querySelectorAll('[data-message-id]').length,
    screen: document.querySelector('#transfer-app')?.dataset.screen ?? null,
    connection: document.querySelector('#transfer-app')?.dataset.connection ?? null, pairs: window.__mesh.pairs.length }));
  async function lateEvents(page) {
    // Deliberately synthetic; exclude these receives from the native frame set.
    await page.evaluate(() => {
      const s = window.__mesh, life = window.__life;
      for (const { pc, channels, remoteMemberId } of s.pairs) {
        pc.dispatchEvent(new RTCPeerConnectionIceEvent('icecandidate', { candidate: null }));
        pc.dispatchEvent(new Event('connectionstatechange'));
        for (const dc of channels) {
          const first = s.frames.length;
          dc.dispatchEvent(new MessageEvent('message', { data: '{"type":"text","sequence":99999,"text":"late synthetic"}' }));
          dc.dispatchEvent(new MessageEvent('message', { data: '{"type":"text-ack","sequence":99999}' }));
          for (let i = first; i < s.frames.length; i++) life.syntheticFrameIndexes.push(i);
          dc.dispatchEvent(new Event('open')); dc.dispatchEvent(new Event('close'));
        }
        life.syntheticEvents.push({ remoteMemberId, atMs: Date.now(), kind: 'late-ice/state/text/ack/open/close' });
      }
    });
  }
  async function navigate(page, url) {
    await page.evaluate((url) => { window.__navigationSentinel = 'same-document'; const link = document.createElement('a');
      link.href = url; document.body.append(link); link.click(); }, url);
    await page.waitForURL(`**${url}`); assert.equal(await page.evaluate(() => window.__navigationSentinel), 'same-document');
  }
  async function collect() {
    scenario.observations = await Promise.all(scenario.pages.map(async ({ page, alias, expiresAtMs, unloads, http, controllerLoads }) => {
      try { return { alias, expiresAtMs, unloads, http, controllerLoads, ...await page.evaluate(() => {
        const s = window.__mesh, life = window.__life;
        life.stopClockSamples();
        return { selfId: s.selfId, members: s.members.map(({ memberId }) => memberId), errors: s.errors, signals: s.signals,
          nativeFrames: s.frames.filter((_, index) => !life.syntheticFrameIndexes.includes(index)), attempts: s.attempts,
          apiCalls: s.apiCalls, states: s.states, methodCalls: life.calls, wsSent: life.wsSent, wsClosed: life.wsClosed,
          authorizationExpiredAtMs: life.authorizationExpiredAtMs ?? null, socketStates: s.sockets.map(socket => socket.readyState),
          authorization: life.authorization, wsReceived: life.wsReceived, clockSamples: life.clockSamples, clockSampleOverflow: life.clockSampleOverflow,
          syntheticEvents: life.syntheticEvents, pageEvents: life.pageEvents, syntheticReceiveCount: life.syntheticFrameIndexes.length,
          pairs: s.pairs.map(({ index, remoteMemberId, pc, channels }) => ({ index, remoteMemberId,
            connection: pc.connectionState, channels: channels.map((dc) => ({ ready: dc.readyState, label: dc.label })) })) };
      }) }; } catch (error) { return { alias, expiresAtMs, unloads, collectionFailure: { name: error.name } }; }
    }));
  }
  async function finish(group, code, reservationExpiresAtMs = null) {
    clearInterval(hostClockInterval); hostClockInterval = null;
    await check(`${scenario.kind}: every native resource closes before Context teardown and final room authority is accurate`, async () => {
      while (group.length > 1) {
        const page = group.pop(); await remember(group); const id = await selfId(page);
        await exit(page); await closed(page); await released(group, id, reservationExpiresAtMs ? scenario.expiry.memberId : null);
      }
      await count(group[0], 1 + Number(!!reservationExpiresAtMs)); await closed(group[0]); await exit(group[0]);
      for (const { page } of scenario.pages) await closed(page);
      // Local PC/DC closure precedes the service receiving the final leave.
      // Wait for its authority; only the existing-room 426 may precede 410.
      const headers = { 'Cf-Access-Jwt-Assertion': await signed({ sub: `life-${scenario.kind}-old-code` }) };
      if (reservationExpiresAtMs) {
        const response = await fetch(`${base}/api/transfer/rooms/${code}/ws`, { headers });
        assert.ok([426, 410].includes(response.status));
        if (response.status === 426) assert.ok(Date.now() < reservationExpiresAtMs);
        if (response.status === 410) assert.equal((await response.json()).error, 'room-expired');
        else await response.body?.cancel();
        scenario.finalReservation = { status: response.status, expiresAtMs: reservationExpiresAtMs,
          cleanupEvidence: 'S007 API21 and peer-lifecycle actual 120-second reservation reclamations' };
        return;
      }
      const deadlineAtMs = Date.now() + 25000;
      scenario.oldCodeStatusObservations = [];
      for (;;) {
        const remainingMs = deadlineAtMs - Date.now();
        assert.ok(remainingMs > 0, 'Final leave must invalidate the old code within the bounded wait');
        const response = await fetch(`${base}/api/transfer/rooms/${code}/ws`, { headers, signal: AbortSignal.timeout(Math.min(5000, remainingMs)) });
        scenario.oldCodeStatusObservations.push({ status: response.status, atMs: Date.now() });
        if (response.status === 410) { assert.equal((await response.json()).error, 'room-expired'); break; }
        await response.body?.cancel();
        assert.equal(response.status, 426);
        assert.ok(Date.now() < deadlineAtMs, 'Final leave must invalidate the old code within the bounded wait');
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      scenario.oldCodeStatus = 410;
    });
    await collect();
    for (const observation of scenario.observations) {
      assert.equal(observation.collectionFailure, undefined);
      assert.ok(observation.controllerLoads > 0);
      assert.equal(observation.clockSampleOverflow, 0);
      if (scenario.gate) assert.ok(observation.signals.filter((signal) => signal.remoteMemberId === scenario.gate.replacementId)
        .every((signal) => signal.targetWasMember === true), 'Signals must stop once the authoritative target is removed');
      const expectedDepartureErrors = observation.errors.filter((error) => error.type === 'rtc-signal-error'
        && error.error === 'target-unavailable' && error.targetMemberId === scenario.gate?.replacementId
        && error.atMs >= scenario.gate?.departureAtMs);
      observation.expectedDepartureErrors = expectedDepartureErrors;
      assert.deepEqual(observation.errors.filter((error) => !expectedDepartureErrors.includes(error)), []);
    }
    for (const { page } of scenario.pages) await page.context().close();
    scenario.collected = true;
  }
  try {
    for (const action of ['exit', 'navigate']) {
      const { group, code } = await fresh(`gated-${action}`);
      await check(`${action}: first target negotiation result settles after leaving without late activity or survivor replacement`, async () => {
        const departed = group.pop(); await remember(group); const departedId = await selfId(departed);
        await exit(departed); await closed(departed); await released(group, departedId);
        await remember(group);
        const delayed = await pageFor(`life-gated-${action}-replacement`), targetId = await selfId(group[0]);
        await delayed.evaluate((id) => { window.__life.gateTarget = id; }, targetId);
        await join(delayed, code); await count(delayed, 6);
        await delayed.waitForFunction(() => window.__life.calls.some((call) => call.gated && call.nativeSettledAtMs && !call.settledAtMs));
        const gated = await delayed.evaluate(() => window.__life.calls.filter((call) => call.gated));
        assert.equal(gated.length, 1); assert.equal(gated[0].remoteMemberId, targetId);
        assert.equal(gated[0].nativeOutcome, 'fulfilled'); assert.equal(gated[0].settledAtMs, null);
        const replacementId = await selfId(delayed); assert.notEqual(replacementId, departedId);
        const owned = await delayed.evaluate(() => window.__mesh.pairs.length); assert.equal(owned, 5);
        const departureAtMs = Date.now();
        if (action === 'exit') await exit(delayed); else await navigate(delayed, '/about/');
        await closed(delayed); await released(group, replacementId);
        const before = await quietSnapshot(delayed);
        await delayed.evaluate(() => { for (const release of window.__life.releases) release(); });
        await delayed.waitForFunction(() => window.__life.calls.every((call) => call.settledAtMs && call.nativeSettledAtMs));
        await lateEvents(delayed);
        // A real healthy broadcast is the asynchronous barrier after settle.
        await broadcast(group[0], group, `healthy after ${action}\n原文🙂`);
        assert.deepEqual(await quietSnapshot(delayed), before);
        await mesh(group);
        scenario.gate = { targetId, replacementId, departureAtMs, ownedBeforeExit: owned, before, after: await quietSnapshot(delayed),
          calls: await delayed.evaluate(() => window.__life.calls), nativeResultsRetained: true };
      });
      await finish(group, code);
    }
    {
      const { group, code } = await fresh('authorization-expiry', true), expiring = group.pop();
      let reservationExpiresAtMs = null;
      await check('actual six-member JWT expiry releases five pairs and authority; survivors retain native objects and broadcast', async () => {
        await remember(group); const id = await selfId(expiring);
        await expiring.evaluate(() => {
          const root = document.querySelector('#transfer-app');
          const observer = new MutationObserver(() => {
            if (root.dataset.screen === 'error' && /授权已过期.*刷新/.test(root.querySelector('[data-connection-label]')?.textContent ?? '')) {
              window.__life.authorizationExpiredAtMs = Date.now();
              window.__life.recordAuthorization('ui-expired', {});
              observer.disconnect();
            }
          });
          observer.observe(root, { attributes: true, attributeFilter: ['data-screen'] });
        });
        await broadcast(group[0], [...group, expiring], 'before real permission expiry');
        await expiring.waitForSelector('#transfer-app[data-screen="error"]', { timeout: 65000 });
        assert.match(await expiring.locator('[data-connection-label]').textContent(), /授权已过期.*刷新/);
        await closed(expiring); await unavailableMember(group, id, true);
        await expiring.waitForFunction(() => window.__mesh.sockets.every(socket => socket.readyState === WebSocket.CLOSED));
        await compareClocks(expiring, 'after-expiry');
        const expiresAtMs = scenario.pages.find(({ page }) => page === expiring).expiresAtMs;
        const expiry = await expiring.evaluate(() => ({ authorizationExpiredAtMs: window.__life.authorizationExpiredAtMs,
          wsClosed: window.__life.wsClosed, socketStates: window.__mesh.sockets.map(socket => socket.readyState) }));
        scenario.expiryObservation = { expiresAtMs, ...expiry,
          authorizationDenials: scenario.pages.find(({ page }) => page === expiring).authorizationDenials,
          hostAtMs: Date.now(), browserAtMs: await expiring.evaluate(() => Date.now()) };
        const timing = await expiring.evaluate(() => ({ events: window.__life.authorization, received: window.__life.wsReceived }));
        scenario.authorizationTiming = timing;
        const accepted = timing.received.filter(frame => ['join-accepted', 'resume-accepted'].includes(frame.type));
        assert.ok(accepted.length > 0);
        assert.ok(accepted.every(frame => frame.trusted && frame.deadlineAtMs === expiresAtMs), 'Every actual service deadline equals this JWT expiry');
        assert.ok(timing.events.some(event => event.kind === 'accepted' && event.deadlineAtMs === expiresAtMs));
        assert.ok(timing.events.some(event => event.kind === 'fail' && event.reason === 'unauthorized' && !event.aborted));
        // Signaling may rotate before the JWT deadline. The independent product
        // authorization timer must still expire at that original deadline.
        assert.ok(expiry.authorizationExpiredAtMs >= expiresAtMs);
        assert.ok(expiry.wsClosed.length > 0);
        assert.ok(expiry.socketStates.every(state => state === 3));
        const deadlineCloses = expiry.wsClosed.filter(item => item.atMs >= expiresAtMs);
        for (const close of deadlineCloses) assert.ok([1000, 1008].includes(close.code));
        const requestStart = hostClock();
        const denied = await fetch(`${base}/api/transfer/rooms/${code}/ws`, { headers: {
          'Cf-Access-Jwt-Assertion': credentials.get(expiring),
        } });
        scenario.expiredCredentialProbe = { sameCredential: true, expiresAtMs, status: denied.status,
          requestStart, responseReceived: hostClock(), serverDateHeader: denied.headers.get('date'),
          boundary: 'Actual service decision within host request brackets; no exact DO Date.now sample.' };
        assert.equal(denied.status, 401); await denied.body?.cancel();
        const retained = await group[0].evaluate(id => window.__mesh.members.some(member => member.memberId === id), id);
        if (retained) reservationExpiresAtMs = expiresAtMs + 120000;
        const before = await quietSnapshot(expiring); await lateEvents(expiring);
        await broadcast(group[1], group, 'healthy after actual authorization expiry', retained ? id : null);
        assert.deepEqual(await quietSnapshot(expiring), before);
        scenario.expiry = { memberId: id, expiresAtMs, ...expiry,
          preExpiryCloses: expiry.wsClosed.filter(item => item.atMs < expiresAtMs), deadlineCloses, retained, deniedStatus: denied.status };
      });
      await finish(group, code, reservationExpiresAtMs);
    }
    {
      const { group, code } = await fresh('navigation-refresh-events');
      const visitor = group[5], survivors = group.slice(0, 5);
      await check('six-member actual Astro navigation closes old pairs; repeated page events mount one session without replay', async () => {
        await broadcast(group[0], group, 'history before actual soft navigation');
        await remember(survivors); const oldId = await selfId(visitor);
        await navigate(visitor, '/about/'); await closed(visitor); await released(survivors, oldId);
        const before = await quietSnapshot(visitor); await lateEvents(visitor);
        await broadcast(group[0], survivors, 'while member is on another page'); assert.deepEqual(await quietSnapshot(visitor), before);
        await navigate(visitor, '/transfer/'); await ready(visitor);
        await visitor.evaluate(() => { for (let i = 0; i < 3; i++) {
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); document.dispatchEvent(new Event('astro:page-load'));
        } window.__life.syntheticEvents.push({ kind: 'repeated-pageshow/page-load', atMs: Date.now() }); });
        const joinsBefore = await visitor.evaluate(() => window.__life.wsSent.filter(({ type }) => type === 'join').length);
        await join(visitor, code); await mesh(group); assert.notEqual(await selfId(visitor), oldId);
        assert.equal(await visitor.locator('[data-message-id]').count(), 0);
        assert.equal(await visitor.evaluate(() => window.__life.wsSent.filter(({ type }) => type === 'join').length), joinsBefore + 1);
        scenario.softNavigation = { oldId, newId: await selfId(visitor), sameDocument: true, explicitJoinFrames: 1 };
      });
      await check('six-member actual reload retires old native objects and resumes the same identity with a new RTC generation and no history', async () => {
        await broadcast(group[0], group, 'history before actual reload');
        await remember(survivors); const oldId = await selfId(visitor);
        const oldGeneration = await visitor.evaluate(() => window.__mesh.members.find(member => member.memberId === window.__mesh.selfId).rtcGeneration);
        await collect(); scenario.beforeReloadObservations = scenario.observations;
        for (const observation of scenario.beforeReloadObservations) {
          assert.equal(observation.collectionFailure, undefined); assert.deepEqual(observation.errors, []);
        }
        await visitor.evaluate(() => window.addEventListener('pagehide', (event) => {
          const s = window.__mesh;
          // An async binding can be cancelled by navigation. Only this test's
          // resource metadata crosses the reload, synchronously, without text.
          sessionStorage.setItem('s036-unload', JSON.stringify({ kind: 'native-reload-pagehide', trusted: event.isTrusted, persisted: event.persisted, atMs: Date.now(),
            selfId: s.selfId, errors: s.errors, pairs: s.pairs.map(({ remoteMemberId, pc, channels }) => ({ remoteMemberId,
              connection: pc.connectionState, channels: channels.map((dc) => dc.readyState) })) }));
        }, { once: true }));
        await visitor.reload({ waitUntil: 'domcontentloaded' }); await ready(visitor); await mesh(group);
        assert.equal(await selfId(visitor), oldId);
        const newGeneration = await visitor.evaluate(() => window.__mesh.members.find(member => member.memberId === window.__mesh.selfId).rtcGeneration);
        assert.notEqual(newGeneration, oldGeneration);
        for (const page of survivors) assert.equal(await page.evaluate(id => window.__life.healthy.every(({ pair, pc, channel }) =>
          pair.remoteMemberId === id ? pc.connectionState === 'closed' && pair.channels.every(channel => channel.readyState === 'closed')
            : pc.connectionState === 'connected' && channel.readyState === 'open'), oldId), true);
        const entry = scenario.pages.find(({ page }) => page === visitor);
        const unloadMetadata = await visitor.evaluate(() => { const data = sessionStorage.getItem('s036-unload');
          sessionStorage.removeItem('s036-unload'); return data ? JSON.parse(data) : null; });
        if (unloadMetadata) entry.unloads.push(unloadMetadata);
        assert.equal(entry.unloads.length, 1); const unload = entry.unloads[0];
        assert.equal(unload.trusted, true); assert.equal(unload.selfId, oldId);
        assert.deepEqual(unload.errors, []);
        const oldPairs = unload.pairs.filter(({ remoteMemberId }) => survivors.length && remoteMemberId);
        assert.ok(oldPairs.length >= 5); assert.ok(oldPairs.every(({ connection, channels }) => connection === 'closed'
          && channels.every((ready) => ready === 'closed' || ready === 'closing')));
        assert.equal(await visitor.locator('[data-message-id]').count(), 0);
        await broadcast(visitor, group, 'new original after actual same-identity reload');
        scenario.reload = { oldId, newId: await selfId(visitor), oldGeneration, newGeneration, unload,
          boundary: 'Real pagehide retires the old realm. Automatic resume retains memberId and replaces that RTC generation.' };
      });
      await check('six-member synthetic pagehide/pageshow preserve finite membership; late events are silent and same-identity resume sends once', async () => {
        // DOMContentLoaded alone does not finish the browser lifecycle. A late
        // real pageshow must not race this explicitly synthetic hidden phase.
        await visitor.waitForFunction(() => window.__life.pageEvents.some(({ type, trusted }) => type === 'pageshow' && trusted));
        scenario.syntheticPrecondition = await visitor.evaluate(() => ({ startedAtMs: Date.now(),
          trustedPageshowAtMs: window.__life.pageEvents.find(({ type, trusted }) => type === 'pageshow' && trusted).atMs }));
        await broadcast(group[1], group, 'history before synthetic pagehide');
        await remember(survivors); const oldId = await selfId(visitor);
        await visitor.evaluate(() => { for (let i = 0; i < 2; i++) window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
          window.__life.syntheticEvents.push({ kind: 'pagehide-twice', atMs: Date.now() }); });
        await closed(visitor); await unavailableMember(survivors, oldId);
        const before = await quietSnapshot(visitor); await lateEvents(visitor);
        await broadcast(group[2], survivors, 'healthy during synthetic hidden phase', oldId);
        scenario.syntheticSilence = { before, after: await quietSnapshot(visitor) };
        assert.deepEqual(scenario.syntheticSilence.after, before);
        const resumesBefore = await visitor.evaluate(() => window.__life.wsSent.filter(({ type }) => type === 'resume').length);
        await visitor.evaluate(() => { for (let i = 0; i < 3; i++) window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
          window.__life.syntheticEvents.push({ kind: 'pageshow-three-times', atMs: Date.now() }); });
        await ready(visitor); assert.equal(await visitor.locator('[data-message-id]').count(), 0);
        await mesh(group); assert.equal(await selfId(visitor), oldId);
        assert.equal(await visitor.locator('[data-message-id]').count(), 0);
        assert.equal(await visitor.evaluate(() => window.__life.wsSent.filter(({ type }) => type === 'resume').length), resumesBefore + 1);
        await broadcast(group[3], group, 'future text after synthetic lifecycle');
        assert.equal(await visitor.locator('[data-message-id]').count(), 1);
        scenario.syntheticLifecycle = { oldId, newId: await selfId(visitor), resumeFrames: 1, noRealBfcacheClaim: true };
      });
      await finish(group, code);
    }
    assert.deepEqual(errors, []); report.passed = true; return report;
  } catch (error) {
    report.passed = false; report.failure = { stage, name: error.name, location: error.stack?.split('\n').slice(1).find(line => /\.mjs:\d+:\d+/.test(line))?.trim() }; throw new Error(`Lifecycle stage failed (${error.name})`);
  } finally {
    clearInterval(hostClockInterval);
    if (scenario && !scenario.collected) {
      // Preserve failure observations before teardown; force disposal only for
      // cleanup, never count it as a successful lifecycle assertion.
      await collect();
      for (const { page } of scenario.pages) {
        try { await page.evaluate(() => { window.dispatchEvent(new Event('pagehide'));
          for (const release of window.__life.releases) release(); }); await closed(page); } catch {}
      }
    }
    await Promise.allSettled(contexts.map((context) => context.close())); await browser.close();
    await writeFile(path.join(out, 'rtc-lifecycle-browser-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
}
