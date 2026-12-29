import assert from 'node:assert/strict';
import { encodeFileChunk, encodeFileControl } from '../../src/lib/transfer/file-protocol.ts';
import { observeFileDownloadMeasurement } from './transfer-file-download-measurement.mjs';
import { transferMeasurementFrame } from './transfer-measurement-summary.mjs';
import { measurementOptions, receiverTiming } from './transfer-file-download-timing.mjs';

const id = n => '12345678-1234-4234-8234-' + n.toString(16).padStart(12, '0');
const source = { sourceId: id(1), sourceGeneration: id(2), sourceSequence: 1, sizeBytes: 3, name: 'forbidden-name-样本', mediaType: 'forbidden-mime' };
const request = { ...source, requestId: id(3), requestGeneration: id(4), requestSequence: 1 };
const add = { type: 'file-source-add', catalogSequence: 1, ...source };
const ack = { type: 'file-source-ack', catalogSequence: 1, sourceGeneration: id(2) };
const ask = { type: 'file-source-request', ...request };
const transferId = id(5);
const offer = { ...request, type: 'file-offer', transferId, chunkBytes: 16356 };
const accept = { type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 3 };
const written = { ...accept, type: 'file-ack', writtenBytes: 3 };
const end = { type: 'file-end', transferId, sizeBytes: 3, sha256: 'b'.repeat(64) };
const delivered = { ...end, type: 'file-delivered' };
const close = { type: 'file-source-close', catalogSequence: 2, sourceGeneration: id(2), sourceSequence: 1, sourceId: id(1) };
const wire = frame => encodeFileControl({ version: 5, ...frame });
const chunk = encodeFileChunk(transferId, 0, new Uint8Array(3));
const backing = new Uint8Array(4096);
backing.set(new Uint8Array(chunk), 99);
class Channel extends EventTarget {
  label = 'transfer-file-v1'; protocol = this.label; bufferedAmount = 0; readyState = 'open';
  send() {}
  tx(frame) { this.send(wire(frame)); }
  rx(frame) { this.dispatchEvent(new MessageEvent('message', { data: wire(frame) })); }
}
globalThis.window = Object.assign(new EventTarget(), {
  RTCPeerConnection: class extends EventTarget { createDataChannel() { return new Channel(); } },
  WebSocket: class extends EventTarget {},
});
globalThis.document = Object.assign(new EventTarget(), { querySelector: () => null, querySelectorAll: () => [] });
observeFileDownloadMeasurement({ expectedVersion: 5 });
const snapshot = () => window.__downloadMeasurement();
function connect() {
  const ch = new window.RTCPeerConnection().createDataChannel();
  ch.tx({ type: 'file-hello', generation: id(2) });
  ch.rx({ type: 'file-hello', generation: id(4) });
  return ch;
}
const a = connect();
assert.equal(snapshot().unexpectedVersion, 0, 'valid v5 hello in both directions');
for (const frame of [add, close, ack, ask, { ...ask, type: 'file-source-reject', reason: 'busy' }, { ...ask, type: 'file-source-cancel' }]) {
  const f = transferMeasurementFrame(a, wire(frame));
  assert.equal(f.type, frame.type); assert.equal(f.transferId, null);
}
a.tx(add); a.rx(ack); a.rx(ask); a.tx(offer); a.rx(accept);
a.send(new DataView(backing.buffer, 99, chunk.byteLength));
a.rx(written); a.tx(end); a.rx(delivered);
const first = snapshot();
assert.equal(first.invalid, 0); assert.equal(first.transfers[0].sentBytes, 3);
assert.equal(first.transfers[0].requestId, request.requestId);
assert.equal(first.summary.frameCounts.received['file-source-request'], 1);
for (const marker of [source.name, source.mediaType]) assert.ok(!JSON.stringify(first).includes(marker));
console.log('PASS v5 handshake, directory, request and exact transfer');

let negatives = 0;
function invalid(reason, action) {
  const before = structuredClone(snapshot().faults);
  action();
  before[reason]++;
  assert.deepEqual(snapshot().faults, before);
  negatives++;
}
a.tx(close); a.rx({ ...ack, catalogSequence: 2 });
a.tx(add); a.rx(ack); // old catalog replay cannot recreate a closed source
invalid('target', () => a.rx({ ...ask, requestSequence: 2, requestId: id(41) }));
invalid('duplicate', () => a.rx(delivered));
for (const version of [2, 3, 4]) invalid('legacy', () => a.send(JSON.stringify({ type: 'file-hello', version, ...version === 4 && { generation: id(2) } })));
invalid('version', () => a.send('{"type":"file-hello","version":6}'));
invalid('shape', () => a.send('{"type":"file-hello","version":4}'));
invalid('shape', () => a.send('{"type":"file-hello","version":5}'));
invalid('identity', () => a.send('{"type":"file-hello","version":5,"generation":""}'));
invalid('generation', () => a.tx({ type: 'file-hello', generation: id(76) }));
invalid('shape', () => a.send('null'));
invalid('shape', () => a.send('{'));
invalid('oversized', () => a.send('文'.repeat(683)));
invalid('metadata', () => a.send(JSON.stringify({ ...add, version: 5, name: '文'.repeat(342) })));
invalid('order', () => a.tx({ ...add, catalogSequence: 4 }));
const b = connect();
invalid('target', () => b.rx(ask)); // same UUID, different native channel
invalid('order', () => b.rx(ack));
invalid('generation', () => b.rx(add));
b.tx(add); b.rx(ack); b.tx(add); b.rx(ack);
invalid('duplicate', () => b.tx({ ...add, catalogSequence: 2, name: 'different' }));
invalid('metadata', () => b.rx({ ...ask, sizeBytes: 2 }));
invalid('generation', () => b.rx({ ...ask, requestGeneration: id(2) }));
invalid('order', () => b.tx(offer));
invalid('shape', () => b.send(JSON.stringify({ ...offer, version: 5, requestId: undefined })));
b.rx(ask); b.rx(ask);
invalid('target', () => b.tx({ ...offer, requestId: id(92) }));
invalid('target', () => b.tx({ ...offer, sourceSequence: 2 }));
b.tx(offer); b.tx(offer);
invalid('duplicate', () => b.tx({ ...offer, transferId: id(99) }));
invalid('order', () => b.send(chunk));
invalid('target', () => b.tx(accept));
invalid('credit', () => b.rx({ ...accept, sendLimitBytes: 4 }));
b.rx({ ...accept, sendLimitBytes: 2 });
invalid('duplicate', () => b.rx(accept));
invalid('credit', () => b.send(chunk));
invalid('credit', () => b.rx(written));
b.rx({ ...written, writtenBytes: 0 });
b.tx({ type: 'file-window', transferId, windowBytes: 8 * 1024 ** 2 });
invalid('credit', () => b.send(JSON.stringify({ version: 5, type: 'file-window', transferId, windowBytes: '8388608' })));
invalid('offset', () => b.send(encodeFileChunk(transferId, 1, new Uint8Array(3))));
invalid('order', () => b.tx(end));
b.send(chunk); b.rx(written); b.rx(written);
invalid('credit', () => b.rx({ ...written, writtenBytes: 1 }));
b.tx(end);
invalid('digest', () => b.rx({ ...delivered, sha256: 'c'.repeat(64) }));
b.rx(delivered);
const c = connect();
c.tx(add); c.rx(ack);
for (let i = 0; i < 20; i++) {
  const r = { ...ask, requestSequence: i + 1, requestId: id(100 + i) };
  c.rx(r);
  if (i === 0) c.tx({ ...r, type: 'file-source-reject', reason: 'busy' });
  else if (i < 14) c.rx({ ...r, type: 'file-source-cancel' });
}
const other = new window.RTCPeerConnection().createDataChannel();
other.protocol = 'transfer-text-v1';
invalid('channel', () => other.tx(add));
assert.equal(transferMeasurementFrame({ label: 'transfer-text-v1', protocol: 'transfer-text-v1' },
  JSON.stringify({ type: 'text-read', sequence: 1 })).type, 'text-read');
const result = snapshot();
assert.equal(result.invalid, negatives); assert.ok(result.overflow > 0);
assert.equal(result.requests.length, 16); assert.equal(result.catalog.length, 4);
assert.ok(result.replays >= 7);
assert.equal(result.summary.frameCounts.sent['file-source-reject'], 1);
assert.equal(result.summary.frameCounts.received['file-source-cancel'], 13);
console.log(JSON.stringify({ passed: true, negatives, replays: result.replays, overflow: result.overflow, reasons: result.faults }));

assert.equal(measurementOptions(false, {}).requiredBytes, 45_368_709_120);
assert.equal(measurementOptions(false, { TRANSFER_MEASURE_BYTES: '1000000000' }).sizeBytes, 1_000_000_000);
assert.equal(measurementOptions(true, {}).sizeBytes, 16_777_216);
for (const key of ['TRANSFER_MEASURE_MODE', 'TRANSFER_MEASURE_DIRECTION', 'TRANSFER_MEASURE_BYTES']) {
  assert.throws(() => measurementOptions(false, { [key]: 'invalid' }));
}
for (const size of ['0', '-1', '12.3', '20000000001', 'Infinity']) {
  assert.throws(() => measurementOptions(false, { TRANSFER_MEASURE_BYTES: size }));
}
assert.throws(() => measurementOptions(true, { TRANSFER_MEASURE_BYTES: '1000000000' }));
const bytes = 20_000_000_000;
const save = { clickAtMs: 10, intentAtMs: 11, writerAtMs: 12, registerAtMs: 15, consumedAtMs: 16,
  closingAtMs: 200005, closedAtMs: 200009, writtenBytes: bytes };
const point = atMs => ({ first: { atMs }, last: { atMs } });
const measured = { receivedBytes: bytes, writtenBytes: bytes, receivedFirstAtMs: 20, receivedLastAtMs: 199999,
  writtenAtMs: 200000, closedAtMs: 200010,
  controls: { received: { 'file-offer': point(14), 'file-end': point(200004) },
    sent: { 'file-accept': point(17), 'file-ack': point(200002), 'file-delivered': point(200011) } } };
const time = (t = measured) => receiverTiming(bytes, save, t, { atMs: 13 }, 'full');
assert.equal(time().totalMBps, 100);
assert.equal(time().payloadMs, 199980);
assert.equal(time().prepareMs, 5);
assert.throws(() => time({ ...measured, writtenAtMs: 10 }));
assert.throws(() => time({ ...measured, receivedFirstAtMs: undefined }));
assert.throws(() => time({ ...measured, receivedBytes: bytes - 1 }));
assert.equal(time({ ...measured, receivedFirstAtMs: 200000, receivedLastAtMs: 200000 }).payloadMBps, null);
console.log('PASS 20 GB arithmetic and preflight, clock order, missing/zero resolution and exact byte count');

const guest = { TRANSFER_MEASURE_GUEST: '/tmp/isolated-test.sock', TRANSFER_MEASURE_NETWORK: 'natural' };
const lan = { ...guest, TRANSFER_MEASURE_BYTES: '1000000000' };
assert.equal(measurementOptions(true, guest).sizeBytes, 16_777_216);
assert.equal(measurementOptions(false, lan).sizeBytes, 1_000_000_000);
for (const env of [guest, { ...lan, TRANSFER_MEASURE_NETWORK: 'relay' }, { ...lan, TRANSFER_MEASURE_NETWORK: undefined },
  { ...lan, TRANSFER_MEASURE_GUEST: undefined }, { ...lan, TRANSFER_MEASURE_BACKGROUND: '1' },
  { TRANSFER_MEASURE_BACKGROUND: 'maybe' }, { TRANSFER_MEASURE_CONTROL: 'maybe' }]) {
  assert.throws(() => measurementOptions(false, env));
}
const reports = new Map([
  ['t', { type: 'transport', selectedCandidatePairId: 'pair', selectedCandidatePairChanges: 2 }],
  ['pair', { id: 'pair', localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded', nominated: true,
    bytesSent: 500, bytesReceived: 300, currentRoundTripTime: 0.012 }],
  ['l', { address: '10.0.0.1', candidateType: 'host', protocol: 'udp' }],
  ['r', { address: '10.0.0.2', candidateType: 'host' }],
]);
window.RTCPeerConnection.prototype.getStats = async () => reports;
const addresses = [['10.0.0.1'], ['10.0.0.2', '10.0.0.3']];
const pair = async expected => (await window.__downloadPaths(expected))[0];
assert.equal((await pair(addresses)).matchesLan, true);
assert.equal((await pair(addresses)).rttMs, 12);
assert.equal((await pair(addresses)).path, 'direct');
assert.equal((await pair([...addresses].reverse())).matchesLan, false);
assert.doesNotMatch(JSON.stringify(await pair(addresses)), /10\.0\.0/);
reports.get('r').candidateType = 'relay';
assert.equal((await pair(addresses)).path, 'relay');
reports.delete('pair');
assert.equal((await pair(addresses)).path, 'unknown');
console.log('PASS explicit LAN host, size, scheduling, selected pair and address redaction');
