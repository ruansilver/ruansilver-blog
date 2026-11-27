import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { once } from 'node:events';
import { chromium } from 'playwright';
import WebSocket from 'ws';
import { RoomMembership } from '../../workers/transfer-room/room-membership.mjs';
import { RTC_SIGNAL_MAX_BYTES, isRtcSignalPayload } from '../../src/lib/transfer/rtc-signal.mjs';

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const emptyIce = { candidate: null };
const noSignals = (socket) => assert.equal(socket.frames.filter(({ type }) => type === 'rtc-signal').length, 0);
const closed = (socket) => once(socket, 'close', { signal: AbortSignal.timeout(45000) });

// Uses the existing real JWT/JWKS + Pages/DO harness, without a second launcher.
export async function verifySignaling({ base, signed, out, connect, frame, send, join, leave, createRoom, check }) {
  const report = { browserChecks: [], boundary: 'Local authenticated directed signaling; RTC objects generate SDP/ICE only. No product DataChannel, cloud, relay or physical-device acceptance.' };
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [];
  const browserErrors = [];
  const codeModule = moduleUrl(await readFile('src/lib/transfer/room-code.mjs', 'utf8'));
  const signalModule = moduleUrl(await readFile('src/lib/transfer/rtc-signal.mjs', 'utf8'));
  const textReadModule = moduleUrl(await readFile('src/lib/transfer/text-read-protocol.mjs', 'utf8'));
  const sessionModule = moduleUrl(stripTypeScriptTypes(await readFile('src/lib/transfer/room-session.ts', 'utf8'))
    .replaceAll("'./room-code.mjs'", JSON.stringify(codeModule)).replaceAll("'./rtc-signal.mjs'", JSON.stringify(signalModule))
    .replaceAll("'./text-read-protocol.mjs'", JSON.stringify(textReadModule)));
  async function browserPage(sub, configure) {
    const context = await browser.newContext({ extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context);
    const page = await context.newPage();
    // Install any Playwright network gate before capturing its WS constructor.
    if (configure) await configure(page);
    page.on('pageerror', (error) => browserErrors.push(error.message));
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      // Preserve the native transport. The reference is used only for adversarial
      // test frames; normal signaling below uses the production RoomSession API.
      const Native = window.WebSocket;
      window.WebSocket = class extends Native { constructor(...args) { super(...args); window.testSocket = this; } };
    });
    return page;
  }
  async function mount(page, roomCode) {
    await page.evaluate(async ({ sessionModule, roomCode }) => {
      const { createRoomSession } = await import(sessionModule);
      window.events = { signals: [], errors: [], failures: [], members: [] };
      window.session = createRoomSession({
        joined: (room) => { window.events.joined = room; window.events.members = room.members; },
        members: (members) => { window.events.members = members; },
        failed: (failure) => window.events.failures.push(failure),
        signal: (signal) => window.events.signals.push(signal),
        signalFailed: (error) => window.events.errors.push(error),
      }, roomCode);
    }, { sessionModule, roomCode });
    await page.waitForFunction(() => window.events.joined);
    return page.evaluate(() => window.events.joined);
  }
  let realOffer, realAnswer, realCandidate;
  try {
    await check('signaling: real browser five-peer SDP/ICE burst measured without external ICE service', async () => {
      const page = await browserPage('signal-measurement');
      const generated = await page.evaluate(async () => {
        const peers = [], frames = [];
        try {
          await Promise.all(Array.from({ length: 5 }, async () => {
            const pc = new RTCPeerConnection({ iceServers: [] }); peers.push(pc); pc.createDataChannel('transfer');
            pc.onicecandidate = ({ candidate }) => { if (candidate) frames.push({ atMs: performance.now(), candidate: candidate.toJSON() }); };
            await pc.setLocalDescription(await pc.createOffer());
            frames.push({ atMs: performance.now(), description: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
            await new Promise((resolve, reject) => {
              if (pc.iceGatheringState === 'complete') return resolve();
              const timer = setTimeout(() => reject(new Error('ICE gathering timeout')), 10000);
              pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); } };
            });
          }));
          const responder = new RTCPeerConnection({ iceServers: [] }); peers.push(responder);
          await responder.setRemoteDescription(frames.find((item) => item.description).description);
          await responder.setLocalDescription(await responder.createAnswer());
          return { frames, answer: { type: responder.localDescription.type, sdp: responder.localDescription.sdp } };
        } finally { peers.forEach((pc) => pc.close()); }
      });
      realOffer = { description: generated.frames.find((item) => item.description).description };
      realAnswer = { description: generated.answer };
      realCandidate = { candidate: generated.frames.find((item) => item.candidate).candidate };
      assert.ok(realCandidate.candidate);
      for (const { atMs, ...payload } of generated.frames) assert.equal(isRtcSignalPayload(payload), true);
      assert.equal(isRtcSignalPayload(realAnswer), true);
      report.measurement = { browser: browser.version(), peerCount: 5, iceServers: [],
        frames: generated.frames.map(({ atMs, ...payload }) => ({ atMs, kind: payload.description ? 'description' : 'candidate',
          wireBytes: Buffer.byteLength(JSON.stringify({ type: 'rtc-signal', targetMemberId: id(1), ...payload })) })),
        separateAnswerWireBytes: Buffer.byteLength(JSON.stringify({ type: 'rtc-signal', targetMemberId: id(1), ...realAnswer })) };
      await page.close();
    });
    const token = await signed({ sub: 'signal-node', exp: Math.floor(Date.now() / 1000) + 900 });
    const code = (await createRoom(base, token)).body.roomCode;
    const a = await join(base, token, code), b = await join(base, token, code), observer = await join(base, token, code);
    const otherCode = (await createRoom(base, token)).body.roomCode;
    const outsider = await join(base, token, otherCode);
    const targetMemberId = b.accepted.memberId;
    const wire = (payload, target = targetMemberId) => ({ type: 'rtc-signal', targetMemberId: target, ...payload });
    await check('signaling: directed offer/answer/ICE/end and >1KiB data SDP preserve authoritative source and isolate observers', async () => {
      // A syntactically valid enlarged SDP is a boundary fixture, not browser output.
      const largeOffer = { description: { ...realOffer.description,
        sdp: realOffer.description.sdp.replace('s=-', `s=${'boundary'.repeat(200)}`) } };
      assert.ok(Buffer.byteLength(JSON.stringify(wire(largeOffer))) > 1024);
      for (const payload of [realOffer, realAnswer, realCandidate, emptyIce, { candidate: { candidate: '' } }, largeOffer]) {
        send(a.socket, wire(payload));
        assert.deepEqual(await frame(b.socket, 'rtc-signal'), { type: 'rtc-signal', fromMemberId: a.accepted.memberId, ...payload,
          fromRtcGeneration: a.accepted.members.find(member => member.memberId === a.accepted.memberId).rtcGeneration,
          targetRtcGeneration: b.accepted.members.find(member => member.memberId === b.accepted.memberId).rtcGeneration });
      }
      send(b.socket, wire(realCandidate, a.accepted.memberId));
      assert.equal((await frame(a.socket, 'rtc-signal')).fromMemberId, targetMemberId);
      // Ping is an ordering barrier after server-side directed sends, not a sleep.
      send(a.socket, { type: 'ping' }); await frame(a.socket, 'pong');
      noSignals(observer.socket); noSignals(outsider.socket);
    });
    await check('signaling: forged source/application fields/malformed SDP and ICE rejected without changing rename or membership', async () => {
      const invalid = [
        { ...wire(emptyIce), fromMemberId: observer.accepted.memberId },
        { ...wire(emptyIce), senderId: observer.accepted.memberId },
        { ...wire(emptyIce), roomCode: otherCode },
        { ...wire(emptyIce), text: 'not-a-signal' },
        { ...wire(emptyIce), file: { name: 'forbidden' } },
        wire({ description: { type: 'rollback', sdp: realOffer.description.sdp } }),
        wire({ description: { type: 'offer', sdp: 'chat body' } }),
        wire({ description: { type: 'offer', sdp: realOffer.description.sdp.replace('m=application', 'm=audio') } }),
        wire({ description: { type: 'offer', sdp: realOffer.description.sdp + 's=' + 'x'.repeat(16384) } }),
        wire({ candidate: { candidate: 'chat body' } }),
        wire({ candidate: { ...realCandidate.candidate, candidate: realCandidate.candidate.candidate + '\nchat' } }),
        wire({ candidate: { candidate: 'candidate:f 1 udp 1 \u0000 9 typ host' } }),
        wire({ candidate: { candidate: 'candidate:\u0001 1 udp 1 example.local 9 typ host' } }),
        wire({ candidate: { candidate: 'candidate:f 1 udp 1 非法地址 9 typ host' } }),
        wire({ candidate: { ...realCandidate.candidate, sdpMLineIndex: -1 } }),
        wire({ candidate: { ...realCandidate.candidate, extra: 'forbidden' } }),
        wire({ ...realOffer, ...emptyIce }), wire({}), wire(emptyIce, 'not-an-id'),
      ];
      for (const value of invalid) {
        send(a.socket, value);
        assert.equal((await frame(a.socket, 'rtc-signal-error')).error, 'invalid-signal');
      }
      noSignals(b.socket);
      send(a.socket, { type: 'rename', displayName: 'still a member' });
      await frame(a.socket, 'peer-list', ({ members }) => members.some((member) => member.displayName === 'still a member'));
      send(a.socket, wire(realCandidate)); await frame(b.socket, 'rtc-signal');
    });
    await check('signaling: self/cross-room/nonexistent/left/expired target refused; pending cannot originate', async () => {
      const short = await join(base, await signed({ sub: 'signal-short', exp: Math.floor(Date.now() / 1000) + 3 }), code);
      await closed(short.socket);
      for (const target of [a.accepted.memberId, outsider.accepted.memberId, id(99), short.accepted.memberId]) {
        send(a.socket, wire(emptyIce, target));
        assert.equal((await frame(a.socket, 'rtc-signal-error')).error, 'target-unavailable');
      }
      const pending = await connect(base, token, code);
      const pendingClosed = closed(pending.socket);
      send(pending.socket, wire(emptyIce)); await pendingClosed;
      await leave(b.socket);
      send(a.socket, wire(emptyIce));
      assert.equal((await frame(a.socket, 'rtc-signal-error')).error, 'target-unavailable');
      const replacement = await join(base, token, code);
      assert.notEqual(replacement.accepted.memberId, targetMemberId); noSignals(replacement.socket);
      send(a.socket, wire(emptyIce));
      assert.equal((await frame(a.socket, 'rtc-signal-error')).error, 'target-unavailable');
      send(a.socket, wire(emptyIce, replacement.accepted.memberId)); await frame(replacement.socket, 'rtc-signal');
      await leave(replacement.socket);
      noSignals(observer.socket); noSignals(outsider.socket);
    });
    await check('signaling: absolute oversize/binary and separate frame/byte limits fail closed in real DO', async () => {
      report.limitModes = [];
      for (const mode of ['oversize', 'binary', 'frames', 'bytes']) {
        const source = await join(base, await signed({ sub: `signal-limit-${mode}` }), code);
        const observation = { mode, startedAtMs: Date.now(), receivedFrames: 0 };
        report.limitModes.push(observation);
        source.socket.on('message', () => observation.receivedFrames++);
        const observed = (value) => {
          const frame = JSON.parse(value.toString());
          if (frame.type === 'rtc-signal' && frame.fromMemberId === source.accepted.memberId) {
            observation.targetCount = (observation.targetCount ?? 0) + 1;
            observation.firstTargetAtMs ??= Date.now(); observation.lastTargetAtMs = Date.now();
          }
        };
        observer.socket.on('message', observed);
        console.log(`signaling limit diagnostic: ${mode}`);
        const closing = closed(source.socket);
        if (mode === 'oversize') source.socket.send('x'.repeat(RTC_SIGNAL_MAX_BYTES + 1));
        if (mode === 'binary') source.socket.send(Buffer.from([0, 1]));
        // Enough to reach the minute limit even when a loaded machine processes
        // the burst across a second-window boundary. Exact windows use fixtures.
        if (mode === 'frames') for (let index = 0; index < 257; index++) send(source.socket, wire(emptyIce, observer.accepted.memberId));
        if (mode === 'bytes') {
          const payload = { description: { ...realOffer.description, sdp: realOffer.description.sdp.replace('s=-', `s=${'x'.repeat(15000)}`) } };
          for (let index = 0; index < 80; index++) send(source.socket, wire(payload, observer.accepted.memberId));
        }
        const [closeCode, reason] = await closing;
        Object.assign(observation, { closedAfterMs: Date.now() - observation.startedAtMs, closeCode, reason: reason.toString() });
        observer.socket.off('message', observed);
        assert.equal(closeCode, 1008);
        assert.equal(reason.toString(), ['frames', 'bytes'].includes(mode) ? 'signal-rate-limited' : 'invalid-message');
      }
      // Failed attempts are metered too, separately from old member controls.
      const source = await join(base, await signed({ sub: 'signal-invalid-limit' }), code);
      const closing = closed(source.socket);
      for (let index = 0; index < 257; index++) send(source.socket, { ...wire(emptyIce), text: 'forbidden' });
      await closing;
      send(a.socket, { type: 'ping' }); await frame(a.socket, 'pong');
    });
    await check('signaling: focused target-send failure, expired sender, minute budgets and hibernation metadata only', async () => {
      const storage = new Map([['room', { hasJoined: true }]]);
      const socket = (number, fails = false) => ({
        state: { kind: 'room', phase: 'joined', memberId: id(number), displayName: 'peer', expiresAtMs: Date.now() + 60000, windowAtMs: Date.now(), count: 0 },
        frames: [], readyState: WebSocket.OPEN,
        deserializeAttachment() { return structuredClone(this.state); }, serializeAttachment(value) { this.state = structuredClone(value); },
        close() { this.readyState = WebSocket.CLOSED; }, send(value) { if (fails) throw new Error('forced-send-failure'); this.frames.push(JSON.parse(value)); },
      });
      const peers = [socket(1), socket(2, true), socket(3)];
      const resetRoom = () => storage.set('room', { hasJoined: true, members: peers.filter(peer => peer.state.phase === 'joined').map(peer => {
        peer.state.connectionId = crypto.randomUUID();
        return { memberId: peer.state.memberId, displayName: peer.state.displayName,
          connectionId: peer.state.connectionId, authorizationExpiresAtMs: peer.state.expiresAtMs,
          rtcGeneration: peer.state.memberId, suspendedUntilAtMs: null, tokenHash: null, legacy: true };
      }) });
      const ctx = { getWebSockets: () => peers, blockConcurrencyWhile: work => work(), storage: {
        transaction: async work => work(),
        get: async (key) => structuredClone(storage.get(key)), put: async (key, value) => storage.set(key, structuredClone(value)),
        setAlarm: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => storage.clear(),
      } };
      resetRoom();
      const membership = new RoomMembership(ctx, {});
      await membership.webSocketMessage(peers[0], JSON.stringify(wire(realOffer, id(2))));
      assert.equal(peers[1].state.phase, 'left'); assert.equal(peers[0].state.phase, 'joined');
      assert.equal(peers[0].frames.find(({ type }) => type === 'rtc-signal-error').error, 'target-unavailable');
      assert.deepEqual(peers[2].frames.find(({ type }) => type === 'peer-list').members.map(({ memberId }) => memberId), [id(1), id(3)]);
      const metadata = JSON.stringify({ storage: [...storage], attachments: peers.map((peer) => peer.state) });
      assert.doesNotMatch(metadata, /description|candidate|sdp|ice-ufrag|fingerprint/);
      const failedSource = socket(8, true), survivor = socket(9);
      peers.splice(0, peers.length, failedSource, survivor);
      resetRoom();
      await membership.webSocketMessage(failedSource, JSON.stringify({ ...wire(emptyIce, id(9)), text: 'forbidden' }));
      assert.equal(failedSource.state.phase, 'left');
      assert.deepEqual(survivor.frames.find(({ type }) => type === 'peer-list').members.map(({ memberId }) => memberId), [id(9)]);
      const pending = socket(10), sender = socket(11);
      pending.state.phase = 'pending'; peers.splice(0, peers.length, pending, sender);
      resetRoom();
      await membership.webSocketMessage(sender, JSON.stringify(wire(emptyIce, id(10))));
      noSignals(pending); assert.equal(sender.frames.find(({ type }) => type === 'rtc-signal-error').error, 'target-unavailable');
      for (const mode of ['second-count', 'second-bytes', 'minute-count', 'minute-bytes']) {
        const sender = socket(4), target = socket(5);
        peers.splice(0, peers.length, sender, target);
        resetRoom();
        const [window, dimension] = mode.split('-');
        sender.state.signalBudget = { [window]: { atMs: Date.now(),
          count: dimension === 'count' ? (window === 'second' ? 64 : 256) : 0,
          bytes: dimension === 'bytes' ? (window === 'second' ? 256 * 1024 : 1024 * 1024) : 0 } };
        // New instance reconstructs from attachments, with no in-memory budget.
        await new RoomMembership(ctx, {}).webSocketMessage(sender, JSON.stringify(wire(emptyIce, id(5))));
        assert.equal(sender.state.phase, 'left'); noSignals(target);
      }
      const expired = socket(6), target = socket(7);
      expired.state.expiresAtMs = Date.now() - 1; peers.splice(0, peers.length, expired, target);
      resetRoom();
      await membership.webSocketMessage(expired, JSON.stringify(wire(realCandidate, id(7))));
      noSignals(target); assert.equal(expired.state.phase, 'left');
      report.focused = 'Node fixtures force send failures, attachment reconstruction and minute budget boundaries; not observed production hibernation.';
    });
    await leave(a.socket); await leave(observer.socket); await leave(outsider.socket);

    const first = await browserPage('signal-browser-a'), second = await browserPage('signal-browser-b'), third = await browserPage('signal-browser-observer');
    const firstRoom = await mount(first), secondRoom = await mount(second, firstRoom.roomCode);
    await mount(third, firstRoom.roomCode);
    for (const page of [first, second, third]) await page.waitForFunction(() => window.events.members.length === 3);
    await check('signaling browser: native production RoomSession sends real offer and receives real answer/ICE; observer receives none', async () => {
      assert.equal(await first.evaluate(({ target, payload }) => window.session.sendSignal(target, payload), { target: secondRoom.memberId, payload: realOffer }), true);
      await second.waitForFunction(() => window.events.signals.length === 1);
      assert.deepEqual(await second.evaluate(() => window.events.signals[0]), { fromMemberId: firstRoom.memberId, ...realOffer,
        fromRtcGeneration: firstRoom.members.find(member => member.memberId === firstRoom.memberId).rtcGeneration,
        targetRtcGeneration: secondRoom.members.find(member => member.memberId === secondRoom.memberId).rtcGeneration });
      assert.equal(await second.evaluate(({ target, payload }) => window.session.sendSignal(target, payload), { target: firstRoom.memberId, payload: realCandidate }), true);
      await first.waitForFunction(() => window.events.signals.length === 1);
      assert.equal(await second.evaluate(({ target, payload }) => window.session.sendSignal(target, payload), { target: firstRoom.memberId, payload: realAnswer }), true);
      await first.waitForFunction(() => window.events.signals.length === 2);
      assert.equal(await third.evaluate(() => window.events.signals.length), 0);
      report.browserChecks.push('native authenticated production RoomSession directed offer/ICE');
    });
    await check('signaling browser: signaling/unknown errors do not settle pending rename; authority alone confirms it', async () => {
      let heldAuthority, release, authorityArrived;
      const held = new Promise((resolve) => { authorityArrived = resolve; });
      report.gatedRenameEvents = [];
      const gated = await browserPage('signal-rename-gated', async (page) => page.routeWebSocket('**/api/transfer/rooms/*/ws', (route) => {
        const server = route.connectToServer();
        release = () => route.send(heldAuthority);
        server.onMessage((message) => {
          const data = JSON.parse(message);
          report.gatedRenameEvents.push({ type: data.type, atMs: Date.now() });
          if (data.type === 'peer-list' && data.members.some(({ displayName }) => displayName === 'pending signal authority')) {
            heldAuthority = message; authorityArrived();
          }
          else route.send(message);
        });
      }));
      await mount(gated, firstRoom.roomCode);
      await gated.evaluate((targetMemberId) => {
        window.renameResult = null;
        window.session.rename('pending signal authority').then((value) => { window.renameResult = value; });
        window.testSocket.send(JSON.stringify({ type: 'rtc-signal', targetMemberId, candidate: null, senderId: targetMemberId }));
      }, secondRoom.memberId);
      await gated.waitForFunction(() => window.events.errors.some(({ error }) => error === 'invalid-signal'));
      let timer;
      try { await Promise.race([held, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('real rename authority not observed')), 15000); })]); }
      finally { clearTimeout(timer); }
      assert.ok(heldAuthority); assert.equal(await gated.evaluate(() => window.renameResult), null);
      assert.equal(await gated.evaluate(async () => {
        window.testSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', error: 'unsupported-message' }) }));
        await Promise.resolve(); return window.renameResult === null;
      }), true);
      release(); await gated.waitForFunction(() => window.renameResult === 'accepted');
      assert.deepEqual(await gated.evaluate(() => window.events.failures), []);
      await gated.evaluate(() => window.session.dispose());
      await first.waitForFunction(() => window.events.members.length === 3);
      report.browserChecks.push('gated real rename authority and actual invalid-signal while pending; unknown generic error explicitly synthetic');
    });
    await check('signaling browser: departed source callbacks ignored; dispose clears callbacks, roster and send capability', async () => {
      const before = await second.evaluate(() => window.events.signals.length);
      await first.evaluate(() => window.session.dispose());
      await second.waitForFunction(() => window.events.members.length === 2);
      const ignored = await second.evaluate(({ departed, payload, before }) => {
        window.testSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'rtc-signal', fromMemberId: departed, ...payload }) }));
        window.session.dispose();
        window.testSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'rtc-signal', fromMemberId: departed, ...payload }) }));
        return { unchanged: window.events.signals.length === before, canSend: window.session.sendSignal(departed, payload), failures: window.events.failures };
      }, { departed: firstRoom.memberId, payload: realCandidate, before });
      assert.deepEqual(ignored, { unchanged: true, canSend: false, failures: [] });
      await third.evaluate(() => window.session.dispose());
      report.browserChecks.push('real roster removal and explicitly synthetic late MessageEvents');
    });
    assert.deepEqual(browserErrors, []);
    report.passed = true;
    return report;
  } finally {
    await Promise.all(contexts.map((context) => context.close())); await browser.close();
    await writeFile(`${out}/signaling-report.json`, JSON.stringify(report, null, 2) + '\n');
  }
}
