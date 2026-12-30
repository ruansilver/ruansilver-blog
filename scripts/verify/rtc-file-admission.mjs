import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { verifyRtcContentAdmission } from './rtc-content-admission.mjs';

export async function verifyRtcFileAdmission() {
const results = [];
const bundle = await build({ entryPoints: ['src/lib/transfer/rtc-session.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { createRtcSession } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
class Channel extends EventTarget {
  constructor(label) { super(); this.label = this.protocol = label; this.ordered = true; this.maxRetransmits = this.maxPacketLifeTime = null; }
  readyState = 'open'; bufferedAmount = 0;
  sent = [];
  send(wire) {
    const frame = typeof wire === 'string' ? JSON.parse(wire) : wire;
    this.sent.push(frame);
    if (frame.type === 'file-hello') queueMicrotask(() => this.receive({ version: frame.version, type: 'file-hello',
      ...(frame.version === 5 ? { generation: crypto.randomUUID() } : {}) }));
  }
  close() { this.readyState = 'closed'; }
  receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: frame instanceof ArrayBuffer ? frame : JSON.stringify(frame) })); }
}
const native = globalThis.RTCPeerConnection, pcs = [], releases = []; let reads = 0, factories = 0;
const FakePC = class extends EventTarget {
  connectionState = 'connected'; signalingState = 'stable'; sctp = { maxMessageSize: 65536 }; channels = [];
  constructor() { super(); pcs.push(this); }
  createDataChannel(label) {
    const dc = new Channel(label); this.channels.push(dc);
    return dc;
  }
  async createOffer() { return { type: 'offer', sdp: 'fixture' }; }
  async setLocalDescription(value) { this.localDescription = value; }
  close() { this.connectionState = 'closed'; }
};
globalThis.RTCPeerConnection = FakePC;
const rtc = createRtcSession('a', () => true, { states() {}, text() {}, sent() {} });
const tick = () => new Promise((r) => setImmediate(r));
async function until(predicate, label) {
  const deadline = performance.now() + 5000;
  while (!predicate()) { assert.ok(performance.now() < deadline, label); await tick(); }
}
try {
  for (let i = 0; i < 5; i++) {
    const peer = `z${i}`; rtc.members([{ memberId: 'a' }, { memberId: peer }]); await tick();
    let release; const gate = new Promise((r) => { release = r; }); releases.push(release);
    const file = new File(['x'], 'fixture.bin');
    file.slice = () => ({ async arrayBuffer() { reads++; await gate; return new Uint8Array([1]).buffer; } });
    const transferId = rtc.files.offer(peer, file);
    pcs.at(-1).channels[1].receive({ version: 3, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 });
    await until(() => reads === i + 1, 'Source read must begin after integrity initialization');
    assert.equal(reads, i + 1); rtc.members([{ memberId: 'a' }]);
  }
  const peer = 'z-next'; rtc.members([{ memberId: 'a' }, { memberId: peer }]); await tick();
  assert.throws(() => rtc.files.offer(peer, new File(['x'], 'fixture.bin')));
  const transferId = '12345678-1234-4234-8234-123456789abc';
  const frame = { version: 3, type: 'file-offer', transferId, name: 'fixture.bin', sizeBytes: 0, mediaType: '', chunkBytes: 16356 };
  pcs.at(-1).channels[1].receive(frame);
  assert.throws(() => rtc.files.accept(peer, transferId, async () => { factories++; return { abort: async () => {} }; }));
  assert.equal(factories, 0); await rtc.files.reject(peer, transferId);
  pcs.at(-1).channels[1].receive({ ...frame, transferId: '22345678-1234-4234-8234-123456789abc' });
  await rtc.files.cancel(peer, '22345678-1234-4234-8234-123456789abc');
  releases[0](); await tick(); await tick();
  const id = rtc.files.offer(peer, new File(['x'], 'fixture.bin')); await rtc.files.cancel(peer, id);
  results.push({ name: 'retired-peer-held-read-admission-is-bounded-and-recovers', method: 'production-RTC-owner-with-deterministic-PC-channel-and-read-gates', reads, factories, passed: true });
} finally {
  for (const release of releases) release(); await rtc.dispose(); globalThis.RTCPeerConnection = native;
}


let reentrantOfferBlocked = false;
const failedRtc = createRtcSession('a', () => true, { states() {}, text() {}, sent() {},
  fileCleanupError() { assert.throws(() => failedRtc.files.offer('z-b', new File([], 'fixture.bin'))); reentrantOfferBlocked = true; } });
globalThis.RTCPeerConnection = FakePC;
try {
  failedRtc.members([{ memberId: 'a' }, { memberId: 'z-a' }, { memberId: 'z-b' }]); await tick();
  const transferId = '12345678-1234-4234-8234-123456789abc';
  pcs.at(-2).channels[1].receive({ version: 3, type: 'file-offer', transferId, name: 'fixture.bin', sizeBytes: 0, mediaType: '', chunkBytes: 16356 });
  await failedRtc.files.accept('z-a', transferId, async () => ({ abort: async () => { throw new Error('cleanup fixture'); } }));
  await assert.rejects(failedRtc.files.cancel('z-a', transferId));
  assert.equal(reentrantOfferBlocked, true);
  assert.throws(() => failedRtc.files.offer('z-b', new File([], 'fixture.bin')));
  await assert.rejects(failedRtc.dispose());
  results.push({ name: 'RTC-cleanup-error-closes-admission-before-callback-reentry', method: 'production-RTC-owner-with-deterministic-PC-and-sink-cleanup-error', passed: true });
} finally { await failedRtc.dispose().catch(() => {}); globalThis.RTCPeerConnection = native; }
globalThis.RTCPeerConnection = FakePC;
try { results.push(...await verifyRtcContentAdmission({ pcs, tick, until })); }
finally { globalThis.RTCPeerConnection = native; }
for (const result of results) console.log(`PASS ${result.name}`);
return results;
}
