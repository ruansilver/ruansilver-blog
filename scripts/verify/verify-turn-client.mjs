import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const compiled = await build({ stdin: { contents: `export * from './src/lib/transfer/turn-credentials.ts';
  export { createRtcSession } from './src/lib/transfer/rtc-session.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'node' });
const api = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const report = { method: 'Production client modules with deterministic timers, HTTP and native-API-shaped RTC fixtures. Cloudflare allocations and physical networks require separate integration validation.', checks: [] };
const out = path.resolve('output/turn-client', `run-${process.pid}`);
await mkdir(out, { recursive: true });
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const deferred = () => { let resolve; const promise = new Promise((yes) => { resolve = yes; }); return { resolve, promise }; };

class Clock {
  now = 2000000000000;
  tasks = new Map(); nextId = 0;
  install() {
    this.original = { now: Date.now, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
    Date.now = () => this.now;
    globalThis.setTimeout = (run, delay = 0) => { const id = ++this.nextId; this.tasks.set(id, { run, at: this.now + delay }); return id; };
    globalThis.clearTimeout = (id) => this.tasks.delete(id);
  }
  async advance(durationMs) {
    const until = this.now + durationMs;
    for (;;) {
      const next = [...this.tasks].sort((a, b) => a[1].at - b[1].at).find(([, task]) => task.at <= until);
      if (!next) break;
      this.now = next[1].at; this.tasks.delete(next[0]); next[1].run(); await flush();
    }
    this.now = until; await flush();
  }
  restore() { Date.now = this.original.now; globalThis.setTimeout = this.original.setTimeout; globalThis.clearTimeout = this.original.clearTimeout; }
}
const credentials = (number = 1) => ({ iceServers: [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp'],
  username: `fixture-user-${number}`, credential: `fixture-key-${number}` }], expiresAtMs: Date.now() + 300000, refreshAfterMs: 60000 });

class Channel extends EventTarget {
  constructor(label, options) { super(); this.label = label; this.protocol = options.protocol; }
  ordered = true; maxRetransmits = null; maxPacketLifeTime = null; readyState = 'open'; bufferedAmount = 0;
  send() {}
  close() { this.readyState = 'closed'; }
}
const pcs = [];
class PeerConnection extends EventTarget {
  constructor(configuration) { super(); this.configuration = configuration; pcs.push(this); }
  connectionState = 'connected'; signalingState = 'stable'; sctp = { maxMessageSize: 65536,
    transport: { iceTransport: Object.assign(new EventTarget(), { onselectedcandidatepairchange: null }) } };
  offers = []; answers = []; channels = []; configurations = []; candidates = []; relay = false; remoteRelay = false; rollbacks = 0;
  createDataChannel(label, options) { const channel = new Channel(label, options); this.channels.push(channel); return channel; }
  async createOffer(options) { this.offers.push(options); return { type: 'offer', sdp: `v=0\r\na=ice-ufrag:local-${this.offers.length}\r\n` }; }
  async createAnswer() { const value = { type: 'answer', sdp: `v=0\r\na=ice-ufrag:answer-${this.answers.length}\r\n` }; this.answers.push(value); return value; }
  async setLocalDescription(value) {
    if (value.type === 'rollback') { this.rollbacks++; this.signalingState = 'stable'; return; }
    this.localDescription = value; this.signalingState = value.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(value) { this.remoteDescription = value; this.signalingState = value.type === 'offer' ? 'have-remote-offer' : 'stable'; }
  setConfiguration(value) { assert.notEqual(this.connectionState, 'closed'); this.configuration = value; this.configurations.push(value); }
  getConfiguration() { return this.configuration ?? {}; }
  async addIceCandidate(value) { this.candidates.push(value); }
  async getStats() { return new Map([['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote' }],
    ['local', { type: 'local-candidate', candidateType: this.relay ? 'relay' : 'host' }],
    ['remote', { type: 'remote-candidate', candidateType: this.remoteRelay ? 'relay' : 'host' }]]); }
  close() { this.connectionState = 'closed'; }
}

async function check(name, work) {
  const clock = new Clock(); clock.install();
  const original = { fetch: globalThis.fetch, document: globalThis.document, RTCPeerConnection: globalThis.RTCPeerConnection };
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  globalThis.RTCPeerConnection = PeerConnection;
  pcs.length = 0;
  try { await work(clock); report.checks.push({ name, passed: true }); }
  finally { Object.assign(globalThis, original); clock.restore(); }
}
const callbacks = (source, events = []) => ({ states() {}, text() {}, sent() {}, turnSource: source, turn: (state) => events.push(state) });
const members = [{ memberId: 'a', rtcGeneration: 'self' }, { memberId: 'z', rtcGeneration: 'remote' }];
const answer = (rtc, fragment = 'remote-1') => rtc.receive({ fromMemberId: 'z', fromRtcGeneration: 'remote', targetRtcGeneration: 'self',
  description: { type: 'answer', sdp: `v=0\r\na=ice-ufrag:${fragment}\r\n` } });

try {
  await check('HTTP request sends room identity and accepts bounded official ICE credentials', async () => {
    let request;
    globalThis.fetch = async (url, options) => { request = { url, options }; return Response.json({ available: true, ...credentials() }, { status: 201 }); };
    const identity = { roomCode: 'Room-123456789012', memberId: 'member', rtcGeneration: 'generation' };
    const value = await api.fetchTurnCredentials(identity, new AbortController().signal);
    assert.equal(value.iceServers[0].username, 'fixture-user-1');
    assert.equal(request.url, '/api/transfer/turn/credentials');
    assert.equal(request.options.cache, 'no-store'); assert.equal(request.options.credentials, 'same-origin');
    assert.deepEqual(JSON.parse(request.options.body), identity);
  });
  await check('HTTP rejects expired or foreign ICE credentials and preserves budget error code', async () => {
    for (const value of [{ ...credentials(), expiresAtMs: Date.now() },
      { ...credentials(), iceServers: [{ urls: 'turn:example.com:3478', username: 'a', credential: 'b' }] },
      { ...credentials(), iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] }]) {
      globalThis.fetch = async () => Response.json(value);
      await assert.rejects(api.fetchTurnCredentials({}, new AbortController().signal), { code: 'turn-response-invalid' });
    }
    globalThis.fetch = async () => Response.json({ error: 'turn-budget-exhausted' }, { status: 503 });
    await assert.rejects(api.fetchTurnCredentials({}, new AbortController().signal), { code: 'turn-budget-exhausted' });
  });
  await check('Lease is lazy, coalesces requests and reuses current credentials on resume', async () => {
    let calls = 0; const gate = deferred(), events = [];
    const lease = api.createTurnCredentialLease(async () => { calls++; return gate.promise; }, (...args) => events.push(args));
    assert.equal(calls, 0); const first = lease.start(), second = lease.start(); assert.equal(calls, 1);
    gate.resolve(credentials()); await Promise.all([first, second]);
    assert.equal(events.length, 1); assert.equal(events[0][1].available, true);
    lease.stop(); await lease.start(); assert.equal(calls, 1); lease.dispose();
  });
  await check('A credential response within the provider deadline survives the browser request window', async (clock) => {
    const gate = deferred(), events = [];
    const lease = api.createTurnCredentialLease(() => gate.promise, (_servers, state) => events.push(state));
    const ready = lease.start();
    await clock.advance(9000);
    gate.resolve(credentials());
    await ready;
    assert.equal(events.at(-1).available, true);
    lease.dispose();
  });
  await check('Initial source timeout settles even when a source ignores AbortSignal', async (clock) => {
    const events = []; const lease = api.createTurnCredentialLease(() => new Promise(() => {}), (...args) => events.push(args));
    let settled = false; void lease.start().then(() => { settled = true; });
    await clock.advance(14999); assert.equal(settled, false);
    await clock.advance(1); assert.equal(settled, true); assert.equal(events[0][1].available, false);
    assert.equal(lease.servers()[0].urls, 'stun:stun.cloudflare.com:3478'); lease.dispose();
  });
  await check('Disposal aborts pending source and rejects late credential application', async () => {
    const gate = deferred(), events = []; let requestSignal;
    const lease = api.createTurnCredentialLease((signal) => { requestSignal = signal; return gate.promise; }, (...args) => events.push(args));
    const ready = lease.start(); lease.dispose(); gate.resolve(credentials()); await ready;
    assert.equal(requestSignal.aborted, true); assert.deepEqual(events, []);
  });
  await check('Visibility restoration refreshes credentials after timer throttling', async (clock) => {
    let calls = 0; const lease = api.createTurnCredentialLease(async () => credentials(++calls), () => {});
    await lease.start(); clock.now += 70000;
    document.dispatchEvent(new Event('visibilitychange')); await flush(); assert.equal(calls, 2); lease.dispose();
  });
  await check('A timed-out renewal retries within the remaining short application lease', async (clock) => {
    let calls = 0;
    const events = [];
    const lease = api.createTurnCredentialLease(async () => {
      calls++;
      if (calls === 2) return new Promise(() => {});
      return { ...credentials(calls), expiresAtMs: Date.now() + 90000, refreshAfterMs: 54000 };
    }, (_servers, state) => events.push(state));
    await lease.start();
    await clock.advance(69000);
    assert.equal(calls, 2);
    assert.equal(events.at(-1).available, false);
    await clock.advance(20000);
    assert.equal(calls, 3);
    assert.equal(events.at(-1).available, true);
    assert.ok(events.at(-1).expiresAtMs > Date.now());
    lease.dispose();
  });
  await check('Budget rejection removes TURN configuration and preserves its reason through application expiry', async (clock) => {
    let calls = 0; const events = [];
    const lease = api.createTurnCredentialLease(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-budget-exhausted');
      return credentials();
    }, (...args) => events.push(args));
    await lease.start(); await clock.advance(60000);
    assert.equal(events.at(-1)[1].reason, 'turn-budget-exhausted');
    assert.equal(lease.servers()[0].urls, 'stun:stun.cloudflare.com:3478');
    await clock.advance(240000); assert.equal(events.at(-1)[1].reason, 'turn-budget-exhausted');
    assert.ok(events.at(-1)[1].expiresAtMs <= Date.now());
    lease.dispose();
  });
  await check('RTC initial offer waits for shared credentials and keeps peer identity', async () => {
    const gate = deferred(); let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => { calls++; return gate.promise; }), 'self');
    rtc.members([...members, { memberId: 'zz', rtcGeneration: 'remote-two' }]); await flush();
    assert.equal(pcs.length, 2); assert.equal(calls, 1); assert.equal(pcs[0].offers.length, 0);
    gate.resolve(credentials()); await flush();
    assert.equal(pcs[0].offers.length, 1); assert.equal(pcs[1].offers.length, 1);
    assert.equal(pcs[0].configuration.iceServers[0].username, 'fixture-user-1'); await rtc.dispose();
  });
  await check('RTC receive queue waits for credentials and initial timeout still permits direct offer', async (clock) => {
    const rtc = api.createRtcSession('a', () => true, callbacks(() => new Promise(() => {})), 'self');
    rtc.members(members); answer(rtc); await flush(); assert.equal(pcs[0].remoteDescription, undefined);
    await clock.advance(15000); await flush();
    assert.equal(pcs[0].offers.length, 1); assert.equal(pcs[0].remoteDescription.type, 'answer'); await rtc.dispose();
  });
  await check('Early remote offer and candidate wait for credentials before native application', async () => {
    const gate = deferred();
    const rtc = api.createRtcSession('z', () => true, callbacks(() => gate.promise), 'remote');
    rtc.members(members);
    rtc.receive({ fromMemberId: 'a', fromRtcGeneration: 'self', targetRtcGeneration: 'remote',
      candidate: { candidate: 'fixture', usernameFragment: 'sender-1' } });
    rtc.receive({ fromMemberId: 'a', fromRtcGeneration: 'self', targetRtcGeneration: 'remote',
      description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:sender-1\r\n' } });
    await flush(); const pc = pcs[0]; assert.equal(pc.remoteDescription, undefined); assert.equal(pc.candidates.length, 0);
    gate.resolve(credentials()); await flush();
    assert.equal(pc.remoteDescription.type, 'offer'); assert.equal(pc.candidates.length, 1); assert.equal(pc.answers.length, 1);
    await rtc.dispose();
  });
  await check('Removing final peer aborts its pending credential acquisition and ignores late result', async () => {
    const gate = deferred(); let sourceSignal; const events = [];
    const rtc = api.createRtcSession('a', () => true, callbacks((signal) => { sourceSignal = signal; return gate.promise; }, events), 'self');
    rtc.members(members); const pc = pcs[0]; rtc.members([members[0]]);
    assert.equal(sourceSignal.aborted, true); gate.resolve(credentials()); await flush();
    assert.equal(pc.connectionState, 'closed'); assert.equal(pc.offers.length, 0); assert.equal(pc.configurations.length, 0);
    assert.deepEqual(events, []); await rtc.dispose();
  });
  await check('Replaced RTC generation and disposal ignore old pending credentials', async () => {
    const gate = deferred();
    const rtc = api.createRtcSession('a', () => true, callbacks(() => gate.promise), 'self');
    rtc.members(members); const old = pcs[0];
    rtc.members([{ memberId: 'a' }, { memberId: 'z', rtcGeneration: 'replacement' }]); const current = pcs[1];
    gate.resolve(credentials()); await flush();
    assert.equal(old.connectionState, 'closed'); assert.equal(old.offers.length, 0); assert.equal(old.configurations.length, 0);
    assert.equal(current.offers.length, 1); await rtc.dispose();
  });
  await check('Relay renewal restarts ICE through fixed offerer while preserving PC and channels', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => credentials(++calls)), 'self');
    rtc.members(members); await flush(); const pc = pcs[0], channels = [...pc.channels]; pc.relay = true;
    answer(rtc); await flush(); await clock.advance(60000);
    assert.equal(pc.offers.length, 2); assert.deepEqual(pc.offers[1], { iceRestart: true });
    answer(rtc, 'remote-2'); await flush();
    assert.equal(pc.connectionState, 'connected'); assert.deepEqual(pc.channels, channels); assert.equal(pcs.length, 1); await rtc.dispose();
  });
  await check('Direct renewal updates ICE configuration while preserving current negotiation', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => credentials(++calls)), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; answer(rtc); await flush(); await clock.advance(60000);
    assert.equal(pc.offers.length, 1); assert.equal(pc.configuration.iceServers[0].username, 'fixture-user-2'); await rtc.dispose();
  });
  await check('Credential updates retain relay policy and the peer connection configuration', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => credentials(++calls)), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; answer(rtc); await flush();
    pc.configuration = { ...pc.configuration, iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle', iceCandidatePoolSize: 0 };
    await clock.advance(60000);
    assert.equal(pc.configuration.iceTransportPolicy, 'relay'); assert.equal(pc.configuration.bundlePolicy, 'max-bundle');
    assert.equal(pc.configuration.iceCandidatePoolSize, 0); await rtc.dispose();
  });
  await check('Relay renewal recovers after a temporary upstream failure within its application lease', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      calls++;
      if (calls === 2) throw new api.TurnCredentialFailure('turn-upstream-unavailable');
      return credentials(calls);
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; const channels = [...pc.channels]; pc.relay = true;
    answer(rtc); await flush(); await clock.advance(60000);
    assert.equal(pc.configuration.iceServers[0].urls, 'stun:stun.cloudflare.com:3478');
    assert.equal(pc.offers.length, 1); await clock.advance(30000);
    assert.equal(calls, 3); assert.deepEqual(pc.offers[1], { iceRestart: true }); assert.deepEqual(pc.channels, channels);
    await rtc.dispose();
  });
  await check('Fresh renewal send failure rolls back and retries safely after signaling returns', async (clock) => {
    let calls = 0, canSignal = true; const sent = [];
    const rtc = api.createRtcSession('a', (_id, payload) => { if (canSignal) sent.push(payload); return canSignal; },
      callbacks(async () => credentials(++calls)), 'self');
    rtc.members(members); await flush(); const pc = pcs[0], channels = [...pc.channels]; pc.relay = true;
    answer(rtc); await flush(); canSignal = false; await clock.advance(60000);
    assert.equal(pc.rollbacks, 1); assert.equal(pc.signalingState, 'stable');
    canSignal = true; await clock.advance(5000); assert.equal(pc.offers.length, 3);
    answer(rtc, 'remote-2'); await flush();
    assert.equal(pc.connectionState, 'connected'); assert.deepEqual(pc.channels, channels); await rtc.dispose();
  });
  await check('Sent renewal retries one exact offer across signaling loss and accepts a delayed answer', async (clock) => {
    let calls = 0, canSignal = true; const sent = [];
    const rtc = api.createRtcSession('a', (_id, payload) => { if (canSignal) sent.push(payload); return canSignal; },
      callbacks(async () => credentials(++calls)), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; pc.relay = true; answer(rtc); await flush();
    await clock.advance(60000); const offer = sent.at(-1).description;
    canSignal = false; await clock.advance(10000); assert.equal(pc.rollbacks, 0); assert.equal(pc.offers.length, 2);
    canSignal = true; await clock.advance(5000);
    assert.equal(pc.offers.length, 2); assert.deepEqual(sent.at(-1).description, offer);
    answer(rtc, 'remote-2'); await flush(); assert.equal(pc.remoteDescription.sdp.includes('remote-2'), true);
    answer(rtc, 'remote-2'); await flush(); assert.equal(pc.connectionState, 'connected');
    await clock.advance(45000); assert.equal(pc.offers.length, 3);
    answer(rtc, 'remote-2'); await flush(); assert.equal(pc.signalingState, 'have-local-offer');
    answer(rtc, 'remote-3'); await flush(); assert.equal(pc.remoteDescription.sdp.includes('remote-3'), true);
    await rtc.dispose();
  });
  await check('Cold-start timeout retries before original connection deadline and gathers new relay candidates', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls === 1) return new Promise(() => {});
      return credentials(calls);
    }), 'self');
    rtc.members(members); const pc = pcs[0]; pc.connectionState = 'connecting';
    await clock.advance(15000); answer(rtc); await flush();
    assert.equal(pc.offers.length, 1); await clock.advance(5000);
    assert.equal(calls, 2); assert.equal(pc.offers.length, 2); assert.deepEqual(pc.offers[1], { iceRestart: true });
    await rtc.dispose();
  });
  await check('Failed peers remaining in RTC map stop credential renewal until a new peer is admitted', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => credentials(++calls)), 'self');
    rtc.members(members); await flush(); answer(rtc); await flush();
    rtc.signalFailed({ targetMemberId: 'z', error: 'invalid-signal' }); await clock.advance(200000);
    assert.equal(calls, 1);
    rtc.members([{ memberId: 'a' }, { memberId: 'z', rtcGeneration: 'replacement' }]); await flush();
    assert.equal(calls, 2); await rtc.dispose();
  });
  await check('Signaling restoration refreshes a failed short lease in its last five seconds without healthy over-issuance', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      calls++;
      if (calls === 2 || calls === 3) throw new api.TurnCredentialFailure('turn-authorization-expiring');
      return { ...credentials(calls), expiresAtMs: Date.now() + 35000, refreshAfterMs: 20000 };
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0], channels = [...pc.channels]; pc.relay = true;
    answer(rtc); await flush(); rtc.signalingRestored(); await flush(); assert.equal(calls, 1);
    await clock.advance(20000); assert.equal(calls, 2);
    await clock.advance(10000); rtc.members(members); await flush(); assert.equal(calls, 3);
    rtc.signalingRestored(); rtc.signalingRestored(); await flush();
    assert.equal(calls, 4); assert.equal(pc.configuration.iceServers[0].username, 'fixture-user-4');
    assert.equal(pc.offers.length, 2); answer(rtc, 'remote-2'); await flush();
    rtc.signalingRestored(); await flush(); assert.equal(calls, 4); assert.deepEqual(pc.channels, channels);
    await rtc.dispose(); rtc.signalingRestored(); await flush(); assert.equal(calls, 4);
  });
  await check('Receiver retries cached restart answer idempotently and rejects changed-SDP replay', async () => {
    const signals = [];
    const rtc = api.createRtcSession('z', (_id, payload) => { signals.push(payload); return true; }, callbacks(async () => credentials()), 'remote');
    rtc.members(members); await flush(); const pc = pcs[0];
    const offer = (fragment) => rtc.receive({ fromMemberId: 'a', fromRtcGeneration: 'self', targetRtcGeneration: 'remote',
      description: { type: 'offer', sdp: `v=0\r\na=ice-ufrag:${fragment}\r\n` } });
    offer('sender-1'); await flush();
    rtc.receive({ fromMemberId: 'a', candidate: { candidate: 'fixture', usernameFragment: 'sender-2' } }); await flush();
    assert.equal(pc.candidates.length, 0); offer('sender-2'); await flush(); assert.equal(pc.candidates.length, 1);
    rtc.receive({ fromMemberId: 'a', candidate: { candidate: 'late', usernameFragment: 'sender-1' } }); await flush();
    assert.equal(pc.candidates.length, 1); assert.equal(pc.answers.length, 2);
    const firstAnswer = signals.at(-1); offer('sender-2'); await flush();
    assert.equal(pc.answers.length, 2); assert.deepEqual(signals.at(-1), firstAnswer); assert.equal(pc.connectionState, 'connected');
    rtc.receive({ fromMemberId: 'a', fromRtcGeneration: 'self', targetRtcGeneration: 'remote',
      description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:sender-2\r\na=x-malformed-change:1\r\n' } });
    await flush(); assert.equal(pc.connectionState, 'closed'); await rtc.dispose();
  });
  await check('TURN enabled initial negotiation still rejects an unsolicited duplicate answer', async () => {
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => credentials()), 'self');
    rtc.members(members); await flush(); answer(rtc); await flush(); answer(rtc); await flush();
    assert.equal(pcs[0].connectionState, 'closed'); await rtc.dispose();
  });
  await check('Application relay policy separates explicit protection from bounded transient failures', async () => {
    const until = Date.now() + 60000;
    for (const reason of ['turn-budget-exhausted', 'turn-safety-reserve', 'turn-disabled', 'turn-not-configured',
      'turn-analytics-unavailable', 'turn-billing-unavailable', 'turn-history-unavailable', 'turn-usage-stale']) {
      assert.equal(api.turnLeaseRequiresStop({ available: false, reason, expiresAtMs: until }), true);
    }
    for (const reason of ['turn-upstream-unavailable', 'turn-unavailable', 'turn-rate-limited', 'turn-credentials-limit']) {
      assert.equal(api.turnLeaseRequiresStop({ available: false, reason, expiresAtMs: until }), false);
      assert.equal(api.turnLeaseRequiresStop({ available: false, reason, expiresAtMs: Date.now() }), true);
    }
    assert.equal(api.turnLeaseRequiresStop({ available: false, reason: 'turn-unavailable', expiresAtMs: null }), true);
  });
  await check('Explicit budget protection immediately closes selected relay and preserves verified host peer', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-budget-exhausted');
      return credentials(calls);
    }), 'self');
    rtc.members([...members, { memberId: 'zz', rtcGeneration: 'direct-peer' }]); await flush();
    const relay = pcs[0], direct = pcs[1]; relay.relay = true;
    await clock.advance(60000);
    assert.equal(relay.connectionState, 'closed'); assert.equal(relay.channels[0].readyState, 'closed');
    assert.equal(direct.connectionState, 'connected'); assert.equal(direct.channels[0].readyState, 'open'); await rtc.dispose();
  });
  await check('Soft failures retain relay only to the application deadline while direct channels keep working', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-upstream-unavailable');
      return { ...credentials(), expiresAtMs: Date.now() + 60000, refreshAfterMs: 20000 };
    }), 'self');
    rtc.members([...members, { memberId: 'zz', rtcGeneration: 'direct-peer' }]); await flush();
    const relay = pcs[0], direct = pcs[1]; relay.relay = true;
    await clock.advance(59999); assert.equal(relay.connectionState, 'connected');
    await clock.advance(1); assert.equal(relay.connectionState, 'closed'); assert.equal(direct.connectionState, 'connected');
    await rtc.dispose();
  });
  await check('Initial protection rechecks a later connected path using the remote peer relay', async () => {
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => { throw new api.TurnCredentialFailure('turn-disabled'); }), 'self');
    rtc.members(members); const pc = pcs[0]; pc.connectionState = 'connecting'; pc.remoteRelay = true; await flush();
    assert.equal(pc.connectionState, 'connecting'); pc.connectionState = 'connected';
    pc.dispatchEvent(new Event('connectionstatechange')); await flush(); assert.equal(pc.connectionState, 'closed'); await rtc.dispose();
  });
  await check('Late protection stats cannot close a newly authorized healthy lease', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls === 2) throw new api.TurnCredentialFailure('turn-budget-exhausted');
      return credentials(calls);
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; pc.relay = true;
    const stats = await pc.getStats(), gate = deferred(); pc.getStats = () => gate.promise;
    await clock.advance(60000); assert.equal(pc.connectionState, 'connected');
    rtc.signalingRestored(); await flush(); assert.equal(calls, 3);
    gate.resolve(stats); await flush(); assert.equal(pc.connectionState, 'connected'); await rtc.dispose();
  });
  await check('Transient retries cannot lift explicit protection before a successful new lease', async (clock) => {
    let calls = 0; const events = [];
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      calls++;
      if (calls === 2) throw new api.TurnCredentialFailure('turn-budget-exhausted');
      if (calls > 2) throw new api.TurnCredentialFailure('turn-upstream-unavailable');
      return credentials();
    }, events), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; pc.relay = true;
    const stats = await pc.getStats(), gate = deferred(); pc.getStats = () => gate.promise;
    await clock.advance(60000); rtc.signalingRestored(); await flush();
    assert.equal(calls, 3); assert.equal(events.at(-1).reason, 'turn-budget-exhausted');
    gate.resolve(stats); await flush(); assert.equal(pc.connectionState, 'closed'); await rtc.dispose();
  });
  await check('Late protection stats are isolated from peer replacement and root disposal', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-disabled'); return credentials();
    }), 'self');
    rtc.members(members); await flush(); const old = pcs[0]; old.relay = true;
    const stats = await old.getStats(), gate = deferred(); old.getStats = () => gate.promise;
    await clock.advance(60000);
    rtc.members([{ memberId: 'a' }, { memberId: 'z', rtcGeneration: 'replacement' }]); await flush(); const replacement = pcs[1];
    gate.resolve(stats); await flush(); assert.equal(replacement.connectionState, 'connected');
    const gateTwo = deferred(); replacement.getStats = () => gateTwo.promise;
    replacement.dispatchEvent(new Event('connectionstatechange')); await rtc.dispose(); gateTwo.resolve(stats); await flush();
    assert.equal(replacement.connectionState, 'closed');
  });
  await check('Unverifiable connected route closes conservatively when the application lease is denied', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-analytics-unavailable'); return credentials();
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; pc.getStats = async () => { throw new Error('Fixture stats unavailable'); };
    await clock.advance(60000); assert.equal(pc.connectionState, 'closed'); await rtc.dispose();
  });
  await check('Protected connected host path closes if the selected pair changes to relay without connectionstatechange', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-disabled'); return credentials();
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; await clock.advance(60000);
    assert.equal(pc.connectionState, 'connected'); pc.remoteRelay = true;
    pc.sctp.transport.iceTransport.dispatchEvent(new Event('selectedcandidatepairchange')); await flush();
    assert.equal(pc.connectionState, 'closed'); await rtc.dispose();
  });
  await check('Protected route checks coalesce events and clean listeners when peer closes', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-disabled'); return credentials();
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; await clock.advance(60000);
    const directStats = await pc.getStats(), nativeStats = pc.getStats.bind(pc), gate = deferred();
    let statsCalls = 0, held = true;
    pc.getStats = () => { statsCalls++; return held ? gate.promise : nativeStats(); };
    const ice = pc.sctp.transport.iceTransport;
    ice.dispatchEvent(new Event('selectedcandidatepairchange')); ice.dispatchEvent(new Event('selectedcandidatepairchange'));
    await flush(); assert.equal(statsCalls, 1);
    held = false; pc.relay = true; gate.resolve(directStats); await flush();
    assert.equal(statsCalls, 2); assert.equal(pc.connectionState, 'closed');
    ice.dispatchEvent(new Event('selectedcandidatepairchange')); await flush(); assert.equal(statsCalls, 2);
    await rtc.dispose();
  });
  await check('A newer same-PC route event supersedes stale relay and stale direct classification results', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-disabled'); return credentials();
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0], nativeStats = pc.getStats.bind(pc);
    pc.relay = true; const staleRelay = await nativeStats(), relayGate = deferred(); pc.getStats = () => relayGate.promise;
    await clock.advance(60000); pc.relay = false; pc.getStats = nativeStats;
    pc.dispatchEvent(new Event('connectionstatechange')); await flush(); relayGate.resolve(staleRelay); await flush();
    assert.equal(pc.connectionState, 'connected');
    const staleDirect = await nativeStats(), directGate = deferred(); pc.getStats = () => directGate.promise;
    pc.sctp.transport.iceTransport.dispatchEvent(new Event('selectedcandidatepairchange')); await flush();
    pc.relay = true; pc.getStats = nativeStats;
    pc.sctp.transport.iceTransport.dispatchEvent(new Event('selectedcandidatepairchange')); directGate.resolve(staleDirect); await flush();
    assert.equal(pc.connectionState, 'closed'); await rtc.dispose();
  });
  await check('Protected route falls back to bounded polling when the native route-change event is unavailable', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-disabled'); return credentials();
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; delete pc.sctp.transport.iceTransport.onselectedcandidatepairchange;
    await clock.advance(60000); assert.equal(pc.connectionState, 'connected'); pc.relay = true;
    await clock.advance(1000); assert.equal(pc.connectionState, 'closed'); await rtc.dispose();
  });
  await check('A hung protection classification closes the unverified route within its bounded deadline', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls > 1) throw new api.TurnCredentialFailure('turn-disabled'); return credentials();
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; pc.getStats = () => new Promise(() => {});
    await clock.advance(61999); assert.equal(pc.connectionState, 'connected');
    await clock.advance(1); assert.equal(pc.connectionState, 'closed'); await rtc.dispose();
  });
  await check('Successful lease recovery clears fallback polling and root disposal clears future checks', async (clock) => {
    let calls = 0;
    const rtc = api.createRtcSession('a', () => true, callbacks(async () => {
      if (++calls === 2) throw new api.TurnCredentialFailure('turn-disabled'); return credentials();
    }), 'self');
    rtc.members(members); await flush(); const pc = pcs[0]; delete pc.sctp.transport.iceTransport.onselectedcandidatepairchange;
    let statsCalls = 0; const nativeStats = pc.getStats.bind(pc); pc.getStats = () => { statsCalls++; return nativeStats(); };
    await clock.advance(60000); rtc.signalingRestored(); await flush();
    const afterRecovery = statsCalls; await clock.advance(5000); assert.equal(statsCalls, afterRecovery);
    await rtc.dispose(); await clock.advance(5000); assert.equal(statsCalls, afterRecovery);
  });
  await check('Existing RTC callers retain original no-server configuration and initial offer behavior', async () => {
    const rtc = api.createRtcSession('a', () => true, callbacks()); rtc.members(members); await flush();
    rtc.signalingRestored(); await flush();
    assert.equal(pcs[0].configuration, undefined); assert.equal(pcs[0].offers.length, 1); await rtc.dispose();
  });
  report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { name: error.name, message: error.message, stack: error.stack };
} finally {
  await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json'), failure: report.failure }));
if (!report.passed) process.exitCode = 1;
