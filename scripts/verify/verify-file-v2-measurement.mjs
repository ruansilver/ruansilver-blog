import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { fileV2MeasurementConfiguration } from './transfer-file-v2-measurement.mjs';

// The native launcher owns GTK/host-SHA acceptance. This fixture catches five
// simultaneous reads or text ACKs being attributed to the first direction.
const output = `output/s013-calibration/observer-${process.pid}`;
await mkdir(output, { recursive: true });
const checks = [];
const check = async (name, work) => { await work(); checks.push({ name, passed: true }); };
const compiled = await build({ entryPoints: ['scripts/verify/transfer-file-v2-measurement-observer.mjs'],
  bundle: true, write: false, format: 'cjs', platform: 'browser' });
const gates = Array.from({ length: 5 }, () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
});
let readIndex = 0, nowMs = 1800000000000;
class DiskFile extends File {
  slice(...args) {
    const blob = super.slice(...args);
    blob.arrayBuffer = () => gates[readIndex++].promise;
    return blob;
  }
}
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0;
  constructor(label) { super(); this.label = this.protocol = label; }
  send() { return undefined; }
  receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
}
class PeerConnection extends EventTarget {
  connectionState = 'connected';
  createDataChannel(label) { return new Channel(label); }
}
class Socket extends EventTarget {
  readyState = 1;
  receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
}
class Input {}
const document = new EventTarget();
const scope = new EventTarget();
Object.assign(scope, { WebSocket: Socket, RTCPeerConnection: PeerConnection });
const module = { exports: {} };
const context = { module, exports: module.exports, window: scope, document,
  File: DiskFile, Blob, HTMLInputElement: Input, FileSystemWritableFileStream: class { abort() {} },
  FileSystemFileHandle: class {}, performance: { now: () => nowMs, timeOrigin: 0 },
  crypto: webcrypto, PerformanceObserver: { supportedEntryTypes: [] },
  console: { error() {} }, setTimeout, clearTimeout, Map, WeakMap, ArrayBuffer, DataView, Uint8Array };
runInNewContext(compiled.outputFiles[0].text, context);
module.exports.observeFileV2Measurement({ recipientCount: 5, version: 2, writeDelayMs: 0, ackDelayMs: 0 });
const state = scope.__nativeProduct;
const members = ['self', 'peer-0', 'peer-1', 'peer-2', 'peer-3', 'peer-4'].map(memberId => ({ memberId }));
const initial = new scope.WebSocket();
initial.receive({ type: 'join-accepted', memberId: 'self', members, authorizationExpiresAtMs: nowMs + 3600000 });
const endpoints = Array.from({ length: 5 }, (_, index) => {
  const pc = new scope.RTCPeerConnection();
  const channel = pc.createDataChannel('transfer-file-v1'), text = pc.createDataChannel('transfer-text-v1');
  const transferId = `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`;
  channel.send(JSON.stringify({ version: 2, type: 'file-offer', transferId, sizeBytes: 16, chunkBytes: 16356 }));
  channel.receive({ version: 2, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 16 });
  return { channel, text, transferId, memberId: `peer-${index}` };
});
state.confirmPeers(endpoints.map(({ transferId, memberId }) => ({ transferId, memberId })));
state.captureLeaseBaseline();
const file = new DiskFile([new Uint8Array(16)], 'disk.bin');
const event = new Event('change');
Object.defineProperty(event, 'target', { value: Object.assign(new Input(), { type: 'file', files: [file] }) });
document.dispatchEvent(event);
await check('five-source-read-identities-retain-original-promises-and-independent-cursors', async () => {
  for (const [index, endpoint] of endpoints.entries()) {
    const promise = state.measureRead(endpoint.transferId, () => file.slice(0, 16).arrayBuffer());
    assert.equal(promise, gates[index].promise);
  }
  assert.ok(state.directions.every(record => record.readPending === 1 && record.readBytes === 16 && record.maxReadPending === 1));
  for (const gate of gates.toReversed()) gate.resolve(new ArrayBuffer(16));
  await Promise.all(gates.map(gate => gate.promise));
});
for (const endpoint of endpoints) {
  const bytes = new ArrayBuffer(44), view = new DataView(bytes);
  view.setUint32(0, 0x52534631);
  const hex = endpoint.transferId.replaceAll('-', '');
  for (let index = 0; index < 16; index++) view.setUint8(4 + index, Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
  view.setBigUint64(20, 0n); endpoint.channel.send(bytes);
  endpoint.channel.receive({ version: 2, type: 'file-ack', transferId: endpoint.transferId, writtenBytes: 4, sendLimitBytes: 16 });
}
await check('lease-history-keeps-original-and-latest-authorization-and-native-identities', async () => {
  nowMs += 3600001; state.leaseSnapshot();
  initial.readyState = 3;
  for (let index = 0; index < 6; index++) {
    const socket = new scope.WebSocket();
    socket.receive({ type: 'resume-accepted', memberId: 'self', members, authorizationExpiresAtMs: nowMs + 3600000 + index });
  }
  for (const endpoint of endpoints) endpoint.channel.receive({ version: 2, type: 'file-ack', transferId: endpoint.transferId, writtenBytes: 8, sendLimitBytes: 16 });
  nowMs += 1000;
  const lease = state.leaseSnapshot();
  assert.equal(lease.acceptanceCount, 7); assert.equal(lease.acceptances.length, 4);
  assert.equal(lease.acceptances[0].type, 'join-accepted'); assert.equal(lease.samePcs, true); assert.equal(lease.sameChannels, true);
  assert.equal(lease.sockets[0].readyState, 3);
  assert.ok(lease.latestAfterExpiry.writtenBytes > lease.firstAfterExpiry.writtenBytes);
});
await check('five-text-ack-slots-pair-equal-sequences-on-their-own-channels', async () => {
  for (const endpoint of endpoints) endpoint.text.send(JSON.stringify({ type: 'text', sequence: 1, text: 'same sequence' }));
  assert.equal(state.text.pending.count, 5);
  for (const endpoint of endpoints.toReversed()) endpoint.text.receive({ type: 'text-ack', sequence: 1 });
  assert.equal(state.text.pending, null); assert.equal(state.text.acknowledged, 5);
  assert.ok(state.text.peers.every(peer => peer.sent === 1 && peer.acknowledged === 1 && peer.unmatched === 0));
});
await check('source-hash-aggregate-and-bounded-snapshots-cover-all-five-directions', async () => {
  for (const endpoint of endpoints) {
    endpoint.channel.receive({ version: 2, type: 'file-ack', transferId: endpoint.transferId, writtenBytes: 16, sendLimitBytes: 16 });
    state.measureHash('update', { update() {} }, new Uint8Array(16));
    state.measureHash('digest', { digest() { return new Uint8Array(32); } });
  }
  state.seal(); const snapshot = state.snapshot();
  assert.equal(snapshot.hash.updateBytes, 80); assert.equal(snapshot.hash.digestCount, 5);
  assert.equal(snapshot.directions.length, 5); assert.equal(snapshot.capacity.textPending, 5);
  assert.ok(snapshot.directions.every((record, index) => record.native.valid && record.native.complete
    && record.native.identity.peerId === `peer-${index}` && record.readPending === 0));
  assert.deepEqual(Object.keys(snapshot.failures), []);
});
await check('configuration-preserves-one-receiver-and-validates-explicit-five-and-real-lease-budget', async () => {
  assert.equal(fileV2MeasurementConfiguration({}).recipientCount, 1);
  assert.equal(fileV2MeasurementConfiguration({ TRANSFER_FILE_MEASUREMENT_RECIPIENTS: '5' }).recipientCount, 5);
  assert.throws(() => fileV2MeasurementConfiguration({ TRANSFER_FILE_MEASUREMENT_RECIPIENTS: '6' }));
  assert.throws(() => fileV2MeasurementConfiguration({ TRANSFER_FILE_MEASUREMENT_RECIPIENTS: '5', TRANSFER_FILE_MEASUREMENT_VERSION: '1' }));
  assert.throws(() => fileV2MeasurementConfiguration({ TRANSFER_FILE_MEASUREMENT_REQUIRE_LEASE_ROTATION: '1' }));
});
await writeFile(`${output}/report.json`, JSON.stringify({ passed: true, checks,
  boundary: 'Deterministic observer fixture, simulated lease clock and EventTarget channels. No actual hour, GTK, host disk file, room service or native RTC acceptance.' }, null, 2) + '\n');
console.log(JSON.stringify({ passed: true, checks: checks.length, report: `${output}/report.json` }));
