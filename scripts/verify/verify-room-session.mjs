import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const output = path.resolve(`output/s007-room-session/run-${process.pid}`);
const entry = 'src/lib/transfer/room-session.ts';
const bundle = await build({ stdin: { contents: `export * from './src/lib/transfer/room-session.ts';
export { createRtcSession } from './src/lib/transfer/rtc-session.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'cjs', platform: 'browser', target: 'es2022' });
const report = { boundary: 'Production room-session with deterministic clock, EventTarget sockets and HTTP fixtures. No native browser, RTC, Access service or actual elapsed-hour acceptance.',
  sourceSha256: createHash('sha256').update(await readFile(entry)).digest('hex'),
  rtcSourceSha256: createHash('sha256').update(await readFile('src/lib/transfer/rtc-session.ts')).digest('hex'), checks: [], passed: false };
const roomCode = '000000';
const selfId = '00000000-0000-0000-0000-000000000001';
const peerId = '00000000-0000-0000-0000-000000000002';
const replacementId = '00000000-0000-0000-0000-000000000003';
const selfGeneration = '10000000-0000-0000-0000-000000000001';
const peerGeneration = '10000000-0000-0000-0000-000000000002';
const nextGeneration = '10000000-0000-0000-0000-000000000003';
const storageKey = 'rs-transfer-resume';
const epoch = 1800000000000;
const token = ordinal => ordinal.toString(16).padStart(64, '0');
const members = memberId => [{ memberId, displayName: 'Self', rtcGeneration: selfGeneration, isOnline: true },
  { memberId: peerId, displayName: 'Peer', rtcGeneration: peerGeneration, isOnline: true }];
const flush = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };

function fixture(stored = new Map()) {
  let now = epoch, timerNow = epoch, nextTimer = 1;
  const timers = new Map(), sockets = [], pcs = [], events = { joined: [], members: [], failed: [], signaling: [], signals: [] };
  const requests = [], timerEvents = [];
  const storage = new Map(stored);
  class ClockDate extends Date { static now() { return now; } }
  class Socket extends EventTarget {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    listeners = new Map();
    sendFault = null;
    constructor(url) { super(); this.url = String(url); sockets.push(this); }
    addEventListener(type, callback, options) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]);
      super.addEventListener(type, callback, options);
    }
    send(data) {
      assert.equal(this.readyState, Socket.OPEN);
      if (this.sendFault === 'before') throw new DOMException('Fixture send failed', 'NetworkError');
      this.sent.push(JSON.parse(data));
      if (this.sendFault === 'after') throw new DOMException('Fixture send outcome unknown', 'NetworkError');
    }
    emit(type, properties = {}) { const event = Object.assign(new Event(type), properties); this.dispatchEvent(event); }
    open(challenge) { this.readyState = Socket.OPEN; this.emit('open'); this.receive({ type: 'join-required', ...(challenge ? { nextResumeToken: challenge } : {}) }); }
    receive(data) { this.emit('message', { data: JSON.stringify(data) }); }
    close(code = 1000, reason = '') { this.readyState = Socket.CLOSED; this.emit('close', { code, reason }); }
    late(type, properties = {}) {
      const event = Object.assign(new Event(type), properties);
      for (const callback of this.listeners.get(type) ?? []) callback(event);
    }
  }
  class Channel extends EventTarget {
    readyState = 'open';
    bufferedAmount = 0;
    ordered = true;
    maxRetransmits = null;
    maxPacketLifeTime = null;
    sent = [];
    listeners = new Map();
    constructor(label, options) { super(); this.label = label; this.protocol = options.protocol; }
    addEventListener(type, callback, options) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]);
      super.addEventListener(type, callback, options);
    }
    send(data) { assert.equal(this.readyState, 'open'); this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
    receive(frame) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(frame) })); }
    late(frame) { const event = Object.assign(new Event('message'), { data: JSON.stringify(frame) }); for (const listener of this.listeners.get('message') ?? []) listener(event); }
  }
  class PeerConnection extends EventTarget {
    connectionState = 'new';
    signalingState = 'stable';
    sctp = { maxMessageSize: 65536 };
    channels = [];
    candidates = [];
    constructor() { super(); pcs.push(this); }
    createDataChannel(label, options) { const channel = new Channel(label, options); this.channels.push(channel); return channel; }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' }; }
    async setLocalDescription(value) { this.localDescription = value; if (value.type === 'offer') this.signalingState = 'have-local-offer'; }
    async setRemoteDescription(value) { this.remoteDescription = value; }
    async addIceCandidate(value) { this.candidates.push(value); }
    connect() { this.connectionState = 'connected'; this.dispatchEvent(new Event('connectionstatechange')); }
    close() { this.connectionState = 'closed'; this.dispatchEvent(new Event('connectionstatechange')); }
  }
  const module = { exports: {} };
  const api = { sockets, pcs, events, storage, requests, timers, timerEvents, now: () => now, timerNow: () => timerNow,
    shiftWall: deltaMs => { now += deltaMs; }, responseStatus: 426, hangFetch: false };
  const context = {
    module, exports: module.exports, URL, TextEncoder, AbortController, DOMException, Date: ClockDate, queueMicrotask,
    location: { origin: 'https://fixture.invalid', protocol: 'https:' }, WebSocket: Socket, RTCPeerConnection: PeerConnection,
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) },
    setTimeout(callback, delayMs) {
      const id = nextTimer++, atMs = timerNow + Math.max(0, delayMs);
      timers.set(id, { atMs, callback });
      timerEvents.push({ kind: 'scheduled', id, wallAtMs: now, timerAtMs: timerNow, dueAtMs: atMs });
      return id;
    },
    clearTimeout(id) {
      if (timers.delete(id)) timerEvents.push({ kind: 'cleared', id, wallAtMs: now, timerAtMs: timerNow });
    },
    fetch: async (url, options) => {
      requests.push({ url, signal: options.signal });
      if (api.hangFetch) return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new DOMException('Fixture aborted', 'AbortError')), { once: true });
      });
      return { status: api.responseStatus, json: async () => {
        if (api.invalidResponseJson) throw new SyntaxError('Fixture HTML response');
        return { error: api.responseError ?? 'room-expired' };
      } };
    },
  };
  runInNewContext(bundle.outputFiles[0].text, context, { filename: entry });
  Object.assign(api, module.exports);
  api.advance = async durationMs => {
    const targetAtMs = timerNow + durationMs;
    await flush();
    let executions = 0;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.atMs <= targetAtMs).sort((a, b) => a[1].atMs - b[1].atMs || a[0] - b[0])[0];
      if (!next) break;
      assert.ok(++executions < 1000, 'Timer scheduling must remain bounded');
      const [id, timer] = next;
      timers.delete(id); now += timer.atMs - timerNow; timerNow = timer.atMs;
      timerEvents.push({ kind: 'fired', id, wallAtMs: now, timerAtMs: timerNow });
      timer.callback(); await flush();
    }
    now += targetAtMs - timerNow; timerNow = targetAtMs; await flush();
  };
  api.start = async (input = roomCode) => {
    api.session = api.createRoomSession({
      joined: value => events.joined.push(value), members: value => events.members.push(value),
      failed: value => events.failed.push({ reason: value, atMs: now }), signaling: value => events.signaling.push(value),
      signal: value => events.signals.push(value),
    }, input);
    await flush();
    return sockets.at(-1);
  };
  api.accept = (socket, { resume = false, memberId = selfId, authorizationAtMs = now + 60000, ordinal = sockets.length } = {}) => {
    socket.receive({ type: resume ? 'resume-accepted' : 'join-accepted', roomCode, memberId,
      members: members(memberId), resumeToken: socket.sent[0]?.nextResumeToken ?? token(ordinal), authorizationExpiresAtMs: authorizationAtMs });
  };
  api.join = async (authorizationMs = 60000) => {
    const socket = await api.start(); socket.open(); api.accept(socket, { authorizationAtMs: now + authorizationMs }); return socket;
  };
  api.finish = () => { api.session.dispose(); assert.equal(timers.size, 0, 'Dispose releases every owned timer'); };
  return api;
}

function rtcFixture(generation) {
  const f = fixture(), rtcEvents = { text: [], sent: [], states: [], signals: [] };
  const currentGeneration = arguments.length ? generation : selfGeneration;
  f.rtcEvents = rtcEvents;
  f.signalAvailable = true;
  f.rtc = f.createRtcSession(selfId, (id, payload) => { rtcEvents.signals.push({ id, payload }); return f.signalAvailable; }, {
    states: value => rtcEvents.states.push(value), text: value => rtcEvents.text.push(value), sent: value => rtcEvents.sent.push(value),
  }, currentGeneration);
  f.finishRtc = async () => { await f.rtc.dispose(); assert.equal(f.timers.size, 0); };
  return f;
}

let stage = 'setup';
async function check(name, run) {
  stage = name; await run(); report.checks.push({ name, passed: true }); console.log(`PASS ${name}`);
}
await mkdir(output, { recursive: true });
console.log(`ROOM_SESSION_RUN ${JSON.stringify({ outputRoot: output })}`);
try {
  {
    stage = 'authorization-never-expires-before-accepted-wall-deadline';
    report.clockBoundary = {
      boundary: 'Controlled VM only: after an unchanged-deadline resume, shift Date.now while leaving timeout elapsed time unchanged. No host/browser/service clock modification and no historical-cause claim.',
      cases: [],
    };
    for (const shiftMs of [0, -793, -2000]) {
      const f = fixture();
      const observation = { shiftMs, deadlineAtMs: epoch + 60000 };
      report.clockBoundary.cases.push(observation);
      try {
        await f.join(60000); await f.advance(30250);
        const resumed = f.sockets.at(-1); resumed.open(); f.accept(resumed, { resume: true, authorizationAtMs: observation.deadlineAtMs });
        await f.advance(1000);
        observation.beforeShift = { wallAtMs: f.now(), timerAtMs: f.timerNow() };
        f.shiftWall(shiftMs);
        observation.afterShift = { wallAtMs: f.now(), timerAtMs: f.timerNow() };
        await f.advance(28750);
        observation.atOriginalTimer = { wallAtMs: f.now(), timerAtMs: f.timerNow(), failures: structuredClone(f.events.failed) };
        if (shiftMs < 0) {
          assert.equal(f.events.failed.length, 0, 'Elapsed timeout cannot revoke a future accepted deadline');
          assert.equal(f.sockets.length, 2, 'Authorization rearm does not repeat signaling rotation');
          assert.equal(f.timers.size, 2, 'Only the pending rotation and one authorization timer remain');
          await f.advance(-shiftMs - 1);
          assert.equal(f.events.failed.length, 0, 'No tolerance before the wall deadline');
          await f.advance(1);
        }
        observation.atWallDeadline = { wallAtMs: f.now(), timerAtMs: f.timerNow(), failures: structuredClone(f.events.failed) };
        observation.expiryDeltaMs = f.events.failed[0]?.atMs - observation.deadlineAtMs;
        observation.passed = f.events.failed.length === 1 && f.events.failed[0].reason === 'unauthorized' && observation.expiryDeltaMs === 0;
        await f.advance(120000);
        assert.equal(f.events.failed.length, 1, 'Expiry is reported once');
      } finally {
        f.finish(); observation.timersAfterDispose = f.timers.size;
        observation.timerEvents = f.timerEvents;
      }
    }
    assert.ok(report.clockBoundary.cases.every(item => item.passed), 'Accepted wall deadline must be rechecked when the elapsed-time timer fires');
    report.checks.push({ name: stage, passed: true });
  }
  async function rearmedAuthorization() {
    const f = fixture();
    await f.join(60000); await f.advance(30250);
    const resumed = f.sockets.at(-1); resumed.open();
    f.accept(resumed, { resume: true, authorizationAtMs: epoch + 60000 });
    f.shiftWall(-2000); await f.advance(29750);
    assert.equal(f.events.failed.length, 0);
    return f;
  }
  const timerSnapshot = f => [...f.timers].map(([id, { atMs }]) => ({ id, atMs }));
  await check('authorization-rechecks-every-wall-rollback-and-expires-once', async () => {
    const f = await rearmedAuthorization();
    try {
      await f.advance(1999); f.shiftWall(-500); await f.advance(1);
      assert.equal(f.events.failed.length, 0);
      await f.advance(499); assert.equal(f.events.failed.length, 0);
      await f.advance(1);
      assert.deepEqual(f.events.failed, [{ reason: 'unauthorized', atMs: epoch + 60000 }]);
      await f.advance(120000); assert.equal(f.events.failed.length, 1);
      report.clockBoundary.repeatedRollback = { timerEvents: f.timerEvents, failures: f.events.failed };
    } finally { f.finish(); }
  });
  await check('authorization-rearmed-timer-dispose-and-late-callbacks-leave-no-work', async () => {
    const f = await rearmedAuthorization();
    const pending = [...f.timers.values()], oldSocket = f.sockets.at(-1);
    f.finish(); const socketCount = f.sockets.length;
    for (const timer of pending) timer.callback();
    oldSocket.late('close', { code: 1008, reason: 'authorization-expired' });
    await f.advance(120000);
    assert.equal(f.events.failed.length, 0); assert.equal(f.sockets.length, socketCount);
    assert.equal(f.storage.size, 0); f.finish();
  });
  for (const deadlineMs of [61000, 120000]) await check(`authorization-fresh-accepted-${deadlineMs}-replaces-rearmed-timer`, async () => {
    const f = await rearmedAuthorization();
    try {
      const cancelled = [...f.timers.values()].find(timer => timer.atMs === epoch + 62000);
      assert.ok(cancelled);
      await f.advance(300); const resumed = f.sockets.at(-1); resumed.open();
      f.accept(resumed, { resume: true, authorizationAtMs: epoch + deadlineMs });
      const timers = timerSnapshot(f), traceLength = f.timerEvents.length, saved = f.storage.get(storageKey);
      // Explicit late delivery of a cancelled callback must not touch the new timer.
      cancelled.callback(); await flush();
      assert.deepEqual(timerSnapshot(f), timers); assert.equal(f.timerEvents.length, traceLength);
      assert.equal(f.storage.get(storageKey), saved);
      await f.advance(epoch + deadlineMs - f.now() - 1);
      assert.equal(f.events.failed.length, 0);
      await f.advance(1);
      assert.deepEqual(f.events.failed, [{ reason: 'unauthorized', atMs: epoch + deadlineMs }]);
      cancelled.callback(); await f.advance(120000); assert.equal(f.events.failed.length, 1);
    } finally { f.finish(); }
  });
  await check('authorization-disposed-session-callbacks-cannot-touch-new-owner', async () => {
    const f = await rearmedAuthorization();
    const pending = [...f.timers.values()], oldSocket = f.sockets.at(-1);
    f.finish(); await f.join(60000);
    try {
      const timers = timerSnapshot(f), saved = f.storage.get(storageKey), eventCount = f.events.joined.length;
      for (const timer of pending) timer.callback();
      oldSocket.late('message', { data: JSON.stringify({ type: 'resume-accepted', roomCode, memberId: selfId,
        members: members(selfId), resumeToken: token(99), authorizationExpiresAtMs: epoch + 60000 }) });
      oldSocket.late('error'); oldSocket.late('close', { code: 1008, reason: 'authorization-expired' });
      await flush(); assert.deepEqual(timerSnapshot(f), timers);
      assert.equal(f.storage.get(storageKey), saved); assert.equal(f.events.joined.length, eventCount);
      assert.equal(f.session.sendSignal(peerId, { candidate: null }), true);
      await f.advance(2001); assert.equal(f.events.failed.length, 0);
    } finally { f.finish(); }
  });
  for (const status of [401, 403]) await check(`authorization-wall-rollback-does-not-defer-http-${status}`, async () => {
    const f = await rearmedAuthorization();
    try {
      f.responseStatus = status; f.sockets.at(-1).close(1008, 'authorization-expired'); await flush();
      assert.deepEqual(f.events.failed, [{ reason: 'unauthorized', atMs: epoch + 58000 }]);
      assert.equal(f.requests.length, 1); assert.equal(f.timers.size, 0);
    } finally { f.finish(); }
  });
  if (!process.argv.includes('--authorization-clock-boundary')) {
  await check('negotiated-inflight-read-during-transient-disconnect-keeps-text-owner', async () => {
    const f = rtcFixture(); f.rtc.members(members(selfId).map(member => ({ ...member, textReadVersion: 1 })));
    await flush(); const pc = f.pcs[0]; pc.connect(); f.rtc.sendText('Sent boundary');
    pc.connectionState = 'disconnected'; pc.dispatchEvent(new Event('connectionstatechange'));
    pc.channels[0].receive({ type: 'text-read', sequence: 1 });
    assert.equal(pc.connectionState, 'disconnected');
    pc.connect(); assert.equal(f.rtc.sendText('After recovery').error, undefined); await f.finishRtc();
  });
  for (const mode of ['missing-generation', 'unknown-peer', 'disconnected', 'sctp-limit', 'disposed']) await check(`read-transport-rejects-${mode}`, async () => {
    const f = rtcFixture(mode === 'missing-generation' ? undefined : selfGeneration);
    const roster = members(selfId).map(member => ({ ...member, textReadVersion: 1 }));
    f.rtc.members(roster); await flush(); const pc = f.pcs[0]; pc.connect();
    pc.channels[0].receive({ type: 'text', sequence: 1, text: 'Received boundary' });
    const receipt = { memberId: peerId, rtcGeneration: peerGeneration, sequence: 1 };
    if (mode === 'unknown-peer') receipt.memberId = replacementId;
    if (mode === 'disconnected') { pc.connectionState = 'disconnected'; pc.dispatchEvent(new Event('connectionstatechange')); }
    if (mode === 'sctp-limit') pc.sctp.maxMessageSize = 1;
    if (mode === 'disposed') await f.rtc.dispose();
    assert.equal(f.rtc.textReads.send(receipt), false);
    assert.equal(pc.channels[0].sent.some(frame => frame.type === 'text-read'), false);
    await f.finishRtc();
  });
  for (const bad of [{ type: 'text-read', sequence: 1, extra: true }, { type: 'text-read', sequence: 0 }]) await check(`read-transport-rejects-malformed-${bad.sequence}`, async () => {
    const f = rtcFixture(); f.rtc.members(members(selfId).map(member => ({ ...member, textReadVersion: 1 })));
    await flush(); const pc = f.pcs[0]; pc.connect(); f.rtc.sendText('Sent boundary');
    pc.channels[0].receive(bad); assert.equal(pc.connectionState, 'closed'); await f.finishRtc();
  });
  for (const initialSupport of [false, true]) await check(`read-capability-owner-freezes-${initialSupport}-across-server-upgrade-and-rollback`, async () => {
    const f = fixture();
    let socket = await f.start();
    socket.readyState = 1;
    socket.receive({ type: 'join-required', ...(initialSupport ? { textReadVersion: 1 } : {}) });
    assert.equal(socket.sent[0].textReadVersion, initialSupport ? 1 : undefined);
    f.accept(socket);
    for (const advertised of [1, undefined, 1]) {
      socket.close(4000, 'fixture-reconnect'); await flush(); await f.advance(250);
      socket = f.sockets.at(-1); socket.readyState = 1;
      socket.receive({ type: 'join-required', ...(advertised ? { textReadVersion: advertised } : {}) });
      assert.equal(socket.sent[0].textReadVersion, initialSupport && advertised === 1 ? 1 : undefined);
      assert.equal(socket.sent[0].rebuildRtc, undefined);
      f.accept(socket, { resume: true });
    }
    f.finish();
  });
  await check('unknown-server-read-version-does-not-add-a-join-field', async () => {
    const f = fixture(), socket = await f.start(); socket.readyState = 1;
    socket.receive({ type: 'join-required', textReadVersion: 2 });
    assert.equal(Object.hasOwn(socket.sent[0], 'textReadVersion'), false);
    f.accept(socket); f.finish();
  });
  await check('legacy-resume-clears-with-one-notice-and-new-resume-remains-intact', async () => {
    const original = fixture(); await original.join(); original.session.dispose(true);
    for (const oldCode of ['123456789012', 'Room-123456789012']) {
      const saved = JSON.parse(original.storage.get(storageKey)); saved.roomCode = oldCode;
      const f = fixture(new Map([[storageKey, JSON.stringify(saved)]])); let notices = 0;
      assert.equal(f.readResumableRoomCode(undefined, () => notices++), null);
      assert.equal(notices, 1); assert.equal(f.storage.size, 0);
      f.readResumableRoomCode(undefined, () => notices++); assert.equal(notices, 1);
      assert.equal(f.sockets.length, 0); assert.equal(f.requests.length, 0);
    }
    const current = fixture(original.storage); let notices = 0;
    assert.equal(current.readResumableRoomCode(undefined, () => notices++), '000000');
    assert.equal(notices, 0); assert.equal(current.storage.get(storageKey), original.storage.get(storageKey));
  });
  await check('null-room-code-is-not-a-canonical-resume-identity', async () => {
    const saved = { roomCode: null, memberId: null, resumeTokens: [token(1)], expiresAtMs: epoch + 60000, state: 'suspended' };
    const f = fixture(new Map([[storageKey, JSON.stringify(saved)]]));
    assert.equal(f.readResumableRoomCode(), null); assert.equal(f.storage.size, 0);
  });
  await check('invalid-direct-session-input-never-creates-or-connects-a-room', async () => {
    for (const code of ['123456789012', 'Room-123456789012', 'Room-123456', 'bad', '']) {
      const f = fixture(); await f.start(code);
      assert.equal(f.events.failed[0].reason, /^(?:Room-)?\d{12}$/.test(code) ? 'expired' : 'unavailable');
      assert.equal(f.sockets.length, 0); assert.equal(f.requests.length, 0); f.finish();
    }
  });
  await check('leading-zero-room-code-is-preserved-in-websocket-and-session-storage', async () => {
    const f = fixture(), socket = await f.join();
    assert.equal(new URL(socket.url).pathname, '/api/transfer/rooms/000000/ws');
    assert.equal(JSON.parse(f.storage.get(storageKey)).roomCode, '000000'); f.finish();
  });
  await check('join-stores-only-active-short-term-capability', async () => {
    const f = fixture(), socket = await f.join();
    assert.equal(socket.sent.length, 1); assert.equal(socket.sent[0].type, 'join');
    assert.equal(f.events.joined.length, 1);
    const saved = JSON.parse(f.storage.get(storageKey));
    assert.equal(Object.keys(saved).sort().join(','), 'expiresAtMs,memberId,resumeTokens,roomCode,state');
    assert.equal(saved.state, 'active'); assert.equal(f.readResumableRoomCode(), null);
    f.finish(); assert.equal(f.storage.size, 0);
  });
  await check('planned-rotation-keeps-membership-and-never-replays-signals', async () => {
    const f = fixture(), original = await f.join();
    await f.advance(30000);
    assert.equal(f.session.sendSignal(peerId, { candidate: null }), false);
    await f.advance(250);
    const resumed = f.sockets.at(-1); assert.notEqual(resumed, original); resumed.open();
    assert.equal(resumed.sent.length, 1); assert.equal(resumed.sent[0].type, 'resume');
    assert.equal(resumed.sent[0].rebuildRtc, undefined);
    f.accept(resumed, { resume: true, authorizationAtMs: epoch + 120000 });
    assert.equal(f.events.joined.length, 1); assert.equal(f.events.members.length, 1);
    assert.equal(f.events.joined[0].memberId, selfId); assert.equal(f.events.failed.length, 0);
    assert.equal(resumed.sent.length, 1);
    f.finish();
  });
  await check('old-socket-late-message-error-close-cannot-revoke-current-generation', async () => {
    const f = fixture(), old = await f.join(); old.close(1006); await flush(); await f.advance(250);
    const current = f.sockets.at(-1); current.open(); f.accept(current, { resume: true });
    const stored = f.storage.get(storageKey), memberEvents = f.events.members.length;
    old.late('message', { data: JSON.stringify({ type: 'error', error: 'room-full' }) });
    old.late('message', { data: JSON.stringify({ type: 'peer-list', members: members(replacementId) }) });
    old.late('message', { data: JSON.stringify({ type: 'rtc-signal', fromMemberId: peerId, candidate: null }) });
    old.late('error'); old.late('close', { code: 1008, reason: 'authorization-expired' });
    assert.equal(f.events.failed.length, 0); assert.equal(f.events.members.length, memberEvents);
    assert.equal(f.events.signals.length, 0); assert.ok(f.storage.get(storageKey) === stored, 'Old callbacks preserve capability state');
    assert.equal(f.session.sendSignal(peerId, { candidate: null }), true);
    f.finish();
  });
  await check('pending-rename-settles-on-disconnect-and-old-result-cannot-settle-new-command', async () => {
    const f = fixture(), old = await f.join();
    const pending = f.session.rename('Old'); old.close(1006); assert.equal(await pending, 'unavailable');
    await flush(); await f.advance(250);
    const current = f.sockets.at(-1); current.open(); f.accept(current, { resume: true });
    let settled = false;
    const renamed = f.session.rename('New').then(value => { settled = true; return value; });
    old.late('message', { data: JSON.stringify({ type: 'error', error: 'invalid-display-name' }) });
    await flush(); assert.equal(settled, false);
    current.receive({ type: 'peer-list', members: members(selfId).map(member => member.memberId === selfId ? { ...member, displayName: 'New' } : member) });
    assert.equal(await renamed, 'accepted'); f.finish();
  });
  await check('authorization-deadline-survives-network-loss-and-hung-diagnosis', async () => {
    const f = fixture(), socket = await f.join(60000); await f.advance(10000);
    f.hangFetch = true; socket.close(1006); await f.advance(49999);
    assert.equal(f.events.failed.length, 0); await f.advance(1);
    assert.equal(f.events.failed.length, 1); assert.equal(f.events.failed[0].reason, 'unauthorized');
    assert.equal(f.events.failed[0].atMs, epoch + 60000); f.finish();
  });
  await check('authorization-expiry-precedes-later-socket-close-and-does-not-start-grace', async () => {
    const f = fixture(), socket = await f.join(60000); await f.advance(60000);
    assert.equal(f.events.failed.length, 1); assert.equal(f.events.failed[0].atMs, epoch + 60000);
    const socketCount = f.sockets.length; socket.late('close', { code: 1008, reason: 'authorization-expired' });
    await f.advance(120000); assert.equal(f.sockets.length, socketCount);
    assert.equal(f.events.failed.length, 1); f.finish();
  });
  await check('freshly-accepted-authorization-replaces-old-deadline', async () => {
    const f = fixture(); await f.join(60000); await f.advance(30250);
    const socket = f.sockets.at(-1); socket.open(); f.accept(socket, { resume: true, authorizationAtMs: epoch + 180000 });
    await f.advance(29751); assert.equal(f.events.failed.length, 0);
    assert.equal(f.events.joined.length, 1); f.finish();
  });
  await check('unchanged-authorization-expiry-does-not-renew-on-successful-resume', async () => {
    const f = fixture(); await f.join(60000); await f.advance(30250);
    const socket = f.sockets.at(-1); socket.open(); f.accept(socket, { resume: true, authorizationAtMs: epoch + 60000 });
    await f.advance(29750); assert.equal(f.events.failed.length, 1);
    assert.equal(f.events.failed[0].reason, 'unauthorized'); assert.equal(f.events.failed[0].atMs, epoch + 60000); f.finish();
  });
  await check('dispose-cancels-diagnosis-retry-and-storage', async () => {
    const f = fixture(), socket = await f.join(); f.hangFetch = true; socket.close(1006); await flush();
    assert.equal(f.requests.length, 1); f.finish();
    assert.equal(f.requests[0].signal.aborted, true); const count = f.sockets.length;
    await f.advance(200000); assert.equal(f.sockets.length, count); assert.equal(f.events.failed.length, 0); assert.equal(f.storage.size, 0);
  });
  await check('recovery-budget-includes-diagnosis-and-all-handshakes', async () => {
    const f = fixture(), socket = await f.join(3600000); f.hangFetch = true; socket.close(1006);
    await f.advance(119999); assert.equal(f.events.failed.length, 0); await f.advance(1);
    assert.equal(f.events.failed[0].reason, 'unavailable'); assert.equal(f.events.failed[0].atMs, epoch + 120000);
    assert.ok(f.sockets.length <= 13); f.finish();
  });
  await check('retry-attempt-limit-remains-finite-under-fast-handshake-failures', async () => {
    const f = fixture(); let socket = await f.join(3600000);
    for (let attempt = 0; attempt < 13 && !f.events.failed.length; attempt++) {
      socket.close(1006); await flush(); await f.advance(10000); socket = f.sockets.at(-1);
    }
    assert.equal(f.events.failed.length, 1); assert.equal(f.events.failed[0].reason, 'unavailable');
    assert.ok(f.sockets.length <= 13); f.finish();
  });
  await check('active-tab-storage-copy-does-not-implicitly-resume', async () => {
    const original = fixture(); await original.join();
    const clone = fixture(original.storage); assert.equal(clone.readResumableRoomCode(), null);
    const socket = await clone.start(); socket.open(); assert.equal(socket.sent[0].type, 'join');
    clone.finish(); original.finish();
  });
  await check('pagehide-suspended-token-restores-identity-with-explicit-rtc-rebuild', async () => {
    const original = fixture(); await original.join(); original.session.dispose(true); assert.equal(original.timers.size, 0);
    const saved = JSON.parse(original.storage.get(storageKey)); assert.equal(saved.state, 'suspended'); assert.equal(saved.expiresAtMs, epoch + 120000);
    const restored = fixture(original.storage); assert.equal(restored.readResumableRoomCode(), roomCode);
    const socket = await restored.start(); socket.open(); assert.equal(socket.sent[0].type, 'resume'); assert.equal(socket.sent[0].rebuildRtc, true);
    restored.accept(socket, { resume: true }); assert.equal(restored.events.joined.length, 1);
    assert.equal(restored.events.joined[0].memberId, selfId); assert.equal(restored.events.members.length, 0); restored.finish();
  });
  await check('fresh-mount-rejected-token-uses-new-connection-and-normal-join-identity', async () => {
    const initial = fixture(); await initial.join(); initial.session.dispose(true);
    const f = fixture(initial.storage), old = await f.start(); old.open(); old.receive({ type: 'resume-rejected', error: 'invalid-resume' });
    const fresh = f.sockets.at(-1); assert.notEqual(fresh, old); fresh.open(); assert.equal(fresh.sent[0].type, 'join');
    f.accept(fresh, { memberId: replacementId }); assert.equal(f.events.joined.length, 1);
    assert.equal(f.events.joined[0].memberId, replacementId); assert.equal(f.events.failed.length, 0); f.finish();
  });
  await check('same-mount-rejected-token-is-terminal-without-changing-identity', async () => {
    const f = fixture(), old = await f.join(); old.close(1006); await flush(); await f.advance(250);
    const resumed = f.sockets.at(-1); resumed.open(); resumed.receive({ type: 'resume-rejected', error: 'invalid-resume' });
    assert.equal(f.sockets.length, 2); assert.equal(f.events.failed.length, 1); assert.equal(f.events.joined.length, 1);
    assert.equal(f.events.joined[0].memberId, selfId); assert.equal(f.storage.size, 0); f.finish();
  });
  await check('saved-resume-expiry-and-cross-room-selection-are-validated', async () => {
    const initial = fixture(); await initial.join(); initial.session.dispose(true);
    const f = fixture(initial.storage); assert.equal(f.readResumableRoomCode('000002'), null);
    await f.advance(120000); assert.equal(f.readResumableRoomCode(), null); assert.equal(f.storage.size, 0);
    const socket = await f.start(); socket.open(); assert.equal(socket.sent[0].type, 'join'); f.finish();
  });
  for (const status of [401, 403, 410]) await check(`http-${status}-terminates-recovery-immediately`, async () => {
    const f = fixture(), socket = await f.join(); f.responseStatus = status; socket.close(1006); await flush();
    assert.equal(f.events.failed.length, 1); assert.equal(f.events.failed[0].reason, status === 410 ? 'expired' : 'unauthorized');
    assert.equal(f.events.failed[0].atMs, epoch); assert.equal(f.sockets.length, 1); f.finish();
  });
  await check('first-join-lost-acceptance-recovers-with-server-issued-candidate', async () => {
    const f = fixture(), initial = await f.start(); initial.open(token(40));
    assert.equal(f.events.joined.length, 0); initial.close(1006); await flush(); await f.advance(250);
    const resumed = f.sockets.at(-1); resumed.open(token(41));
    assert.ok(resumed.sent[0].resumeToken === token(40), 'Recovery uses the pre-recorded challenge');
    assert.equal(resumed.sent[0].rebuildRtc, true);
    f.accept(resumed, { resume: true }); assert.equal(f.events.joined.length, 1); assert.equal(f.events.failed.length, 0);
    const saved = JSON.parse(f.storage.get(storageKey)); assert.equal(saved.resumeTokens.length, 1);
    assert.ok(saved.resumeTokens[0] === token(41), 'Accepted candidate replaces every older credential'); f.finish();
  });
  await check('committed-resume-lost-acceptance-uses-new-candidate-and-keeps-original-session', async () => {
    const f = fixture(), initial = await f.join(); initial.close(1006); await flush(); await f.advance(250);
    const uncertain = f.sockets.at(-1); uncertain.open(token(50)); uncertain.close(1006); await flush(); await f.advance(500);
    const recovered = f.sockets.at(-1); recovered.open(token(51));
    assert.ok(recovered.sent[0].resumeToken === token(50), 'Unknown commit probes the newest server candidate first');
    f.accept(recovered, { resume: true }); assert.equal(f.events.joined.length, 1); assert.equal(f.events.members.length, 1);
    assert.equal(f.events.failed.length, 0); f.finish();
  });
  await check('uncommitted-candidate-rejection-falls-back-to-last-acknowledged-token', async () => {
    const f = fixture(), initial = await f.join(); initial.close(1006); await flush(); await f.advance(250);
    const uncertain = f.sockets.at(-1); uncertain.open(token(60)); uncertain.close(1006); await flush(); await f.advance(500);
    const rejected = f.sockets.at(-1); rejected.open(token(61));
    assert.ok(rejected.sent[0].resumeToken === token(60), 'Newest unconfirmed candidate is attempted first');
    rejected.receive({ type: 'resume-rejected', error: 'invalid-resume' }); await f.advance(1000);
    const recovered = f.sockets.at(-1); recovered.open(token(62));
    assert.ok(recovered.sent[0].resumeToken === token(1), 'Rejected uncommitted candidates leave the acknowledged token available');
    f.accept(recovered, { resume: true }); assert.equal(f.events.failed.length, 0); assert.equal(f.events.joined.length, 1); f.finish();
  });
  await check('consecutive-lost-acceptances-keep-a-finite-candidate-set-and-clear-it-on-success', async () => {
    const f = fixture(); let current = await f.join(3600000);
    for (let attempt = 0; attempt < 12; attempt++) {
      current.close(1006); await flush(); await f.advance(Math.min(10000, 250 * 2 ** attempt));
      current = f.sockets.at(-1); current.open(token(100 + attempt));
      const saved = JSON.parse(f.storage.get(storageKey)); assert.ok(saved.resumeTokens.length <= 13);
      if (attempt > 0) assert.ok(current.sent[0].resumeToken === token(99 + attempt), 'Each lost reply advances to its known candidate');
    }
    f.accept(current, { resume: true, authorizationAtMs: epoch + 3600000 });
    assert.equal(f.events.failed.length, 0); assert.equal(f.events.joined.length, 1); assert.equal(f.events.members.length, 1);
    assert.equal(JSON.parse(f.storage.get(storageKey)).resumeTokens.length, 1); f.finish();
  });
  await check('pagehide-preserves-unconfirmed-first-join-candidate-without-inventing-member-id', async () => {
    const original = fixture(), initial = await original.start(); initial.open(token(70)); original.session.dispose(true);
    const saved = JSON.parse(original.storage.get(storageKey)); assert.equal(saved.memberId, null); assert.equal(saved.state, 'suspended');
    const restored = fixture(original.storage), socket = await restored.start(); socket.open(token(71));
    assert.ok(socket.sent[0].resumeToken === token(70), 'Fresh mount retains the unconfirmed first join credential');
    restored.accept(socket, { resume: true }); assert.equal(restored.events.joined.length, 1); restored.finish();
  });
  for (const fault of ['before', 'after']) await check(`send-${fault}-failure-retains-candidate-before-unknown-commit`, async () => {
    const f = fixture(), initial = await f.start(); initial.sendFault = fault; initial.open(token(80));
    assert.equal(f.events.failed.length, 0); assert.equal(JSON.parse(f.storage.get(storageKey)).resumeTokens.length, 1);
    await f.advance(250); const resumed = f.sockets.at(-1); resumed.open(token(81));
    assert.ok(resumed.sent[0].resumeToken === token(80), 'Candidate is recorded before calling the native send boundary');
    f.accept(resumed, { resume: true }); assert.equal(f.events.joined.length, 1); f.finish();
  });
  await check('acceptance-cannot-substitute-an-unissued-token-for-the-pending-challenge', async () => {
    const f = fixture(), socket = await f.start(); socket.open(token(90));
    socket.receive({ type: 'join-accepted', roomCode, memberId: selfId, members: members(selfId), resumeToken: token(91), authorizationExpiresAtMs: epoch + 60000 });
    assert.equal(f.events.joined.length, 0); assert.equal(f.events.failed.length, 1); assert.equal(f.storage.size, 0); f.finish();
  });
  await check('resume-acceptance-without-a-replacement-token-is-terminal', async () => {
    const f = fixture(), original = await f.join(); original.close(1006); await flush(); await f.advance(250);
    const resumed = f.sockets.at(-1); resumed.open();
    resumed.receive({ type: 'resume-accepted', roomCode, memberId: selfId, members: members(selfId), authorizationExpiresAtMs: epoch + 60000 });
    assert.equal(f.events.failed.length, 1); assert.equal(f.events.members.length, 0);
    assert.equal(f.events.joined.length, 1); assert.equal(f.storage.size, 0); f.finish();
  });
  await check('rtc-healthy-generation-survives-suspension-late-ice-and-target-unavailable', async () => {
    const f = rtcFixture(); f.rtc.members(members(selfId)); await flush();
    const pc = f.pcs[0]; pc.connect(); const channels = [...pc.channels], initialSignals = f.rtcEvents.signals.length;
    f.rtc.members(members(selfId).map(member => member.memberId === peerId ? { ...member, isOnline: false } : member));
    f.signalAvailable = false;
    pc.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: null }));
    f.rtc.signalFailed({ targetMemberId: peerId, error: 'target-unavailable' });
    assert.equal(pc.connectionState, 'connected'); assert.ok(channels.every(channel => channel.readyState === 'open'));
    f.signalAvailable = true; f.rtc.members(members(selfId)); await flush();
    assert.equal(f.pcs.length, 1); assert.equal(f.pcs[0], pc);
    assert.equal(f.rtcEvents.signals.length, initialSignals + 1); await f.finishRtc();
  });
  await check('rtc-suspended-new-peer-waits-and-unfinished-peer-rebuilds-on-return', async () => {
    const f = rtcFixture();
    f.rtc.members(members(selfId).map(member => member.memberId === peerId ? { ...member, isOnline: false } : member));
    await flush(); assert.equal(f.pcs.length, 0);
    f.rtc.members(members(selfId)); await flush(); assert.equal(f.pcs.length, 1);
    const old = f.pcs[0];
    f.rtc.members(members(selfId).map(member => member.memberId === peerId ? { ...member, isOnline: false } : member));
    f.rtc.members(members(selfId)); await flush();
    assert.equal(old.connectionState, 'closed'); assert.equal(f.pcs.length, 2); await f.finishRtc();
  });
  await check('rtc-text-sequence-one-after-refresh-has-a-new-id-and-stable-sender', async () => {
    const f = rtcFixture(); f.rtc.members(members(selfId)); await flush(); f.pcs[0].connect();
    f.pcs[0].channels[0].receive({ type: 'text', sequence: 1, text: 'Before refresh' });
    f.rtc.members(members(selfId).map(member => member.memberId === peerId ? { ...member, rtcGeneration: nextGeneration } : member));
    await flush(); f.pcs[1].connect();
    f.pcs[1].channels[0].receive({ type: 'text', sequence: 1, text: 'After refresh' });
    assert.equal(f.rtcEvents.text.length, 2); assert.notEqual(f.rtcEvents.text[0].id, f.rtcEvents.text[1].id);
    assert.equal(f.rtcEvents.text[0].senderId, peerId); assert.equal(f.rtcEvents.text[1].senderId, peerId); await f.finishRtc();
    const before = rtcFixture(selfGeneration), after = rtcFixture(nextGeneration);
    for (const item of [before, after]) { item.rtc.members(members(selfId)); await flush(); item.pcs[0].connect(); }
    const oldSent = before.rtc.sendText('Before'), newSent = after.rtc.sendText('After');
    assert.notEqual(oldSent.message.id, newSent.message.id);
    assert.equal(before.pcs[0].channels[0].sent.at(-1).sequence, 1); assert.equal(after.pcs[0].channels[0].sent.at(-1).sequence, 1);
    await before.finishRtc(); await after.finishRtc();
  });
  await check('rtc-retired-channel-ack-cannot-confirm-new-generation-work', async () => {
    const f = rtcFixture(); f.rtc.members(members(selfId)); await flush(); f.pcs[0].connect();
    const oldChannel = f.pcs[0].channels[0], oldMessage = f.rtc.sendText('Old').message;
    f.rtc.members(members(selfId).map(member => member.memberId === peerId ? { ...member, rtcGeneration: nextGeneration } : member));
    await flush(); f.pcs[1].connect(); const currentChannel = f.pcs[1].channels[0], current = f.rtc.sendText('Current').message;
    assert.equal(f.rtcEvents.sent.find(message => message.id === oldMessage.id).recipients[0].status, 'unconfirmed');
    const currentSequence = currentChannel.sent.at(-1).sequence;
    oldChannel.late({ type: 'text-ack', sequence: currentSequence }); await flush();
    assert.equal(f.rtcEvents.sent.some(message => message.id === current.id), false);
    currentChannel.receive({ type: 'text-ack', sequence: 1 }); await flush();
    assert.equal(f.rtcEvents.sent.some(message => message.id === current.id), false);
    currentChannel.receive({ type: 'text-ack', sequence: currentSequence });
    assert.equal(f.rtcEvents.sent.find(message => message.id === current.id).recipients[0].status, 'confirmed'); await f.finishRtc();
  });
  await check('rtc-rejects-stale-signaling-generation-before-native-operations', async () => {
    const f = rtcFixture(); f.rtc.members(members(selfId)); await flush(); f.pcs[0].connect();
    f.rtc.receive({ fromMemberId: peerId, fromRtcGeneration: nextGeneration, targetRtcGeneration: selfGeneration, candidate: null });
    f.rtc.receive({ fromMemberId: peerId, fromRtcGeneration: peerGeneration, targetRtcGeneration: nextGeneration, candidate: null });
    await flush(); assert.equal(f.pcs[0].candidates.length, 0);
    f.rtc.receive({ fromMemberId: peerId, fromRtcGeneration: peerGeneration, targetRtcGeneration: selfGeneration,
      description: { type: 'answer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' } });
    // The simple fake keeps stable offer state unless explicitly moved.
    f.pcs[0].signalingState = 'have-local-offer'; await flush();
    f.rtc.receive({ fromMemberId: peerId, fromRtcGeneration: peerGeneration, targetRtcGeneration: selfGeneration, candidate: null });
    await flush(); assert.equal(f.pcs[0].candidates.length, 1); await f.finishRtc();
  });
  await check('rtc-without-generation-keeps-legacy-message-identities', async () => {
    const f = rtcFixture(undefined);
    const legacy = members(selfId).map(({ rtcGeneration, ...member }) => member);
    f.rtc.members(legacy); await flush(); f.pcs[0].connect();
    f.pcs[0].channels[0].receive({ type: 'text', sequence: 1, text: 'Legacy' });
    assert.equal(f.rtcEvents.text[0].id, `${peerId}:1`); assert.equal(f.rtc.sendText('Legacy').message.id, `${selfId}:1`);
    await f.finishRtc();
  });
  for (const mode of ['html', 'unknown-json']) await check(`unknown-410-${mode}-does-not-claim-room-expiration`, async () => {
    const f = fixture(); f.responseStatus = 410;
    f.invalidResponseJson = mode === 'html';
    f.responseError = 'unknown-upstream';
    const socket = await f.start(); socket.emit('error'); await flush();
    assert.equal(f.events.failed[0]?.reason, 'unavailable'); f.finish();
  });
  }
  report.passed = true;
} catch (error) {
  report.failure = { stage, name: error.name, message: error.message };
  process.exitCode = 1;
  console.error(`FAIL ${stage} ${error.name}`);
} finally {
  await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
}
