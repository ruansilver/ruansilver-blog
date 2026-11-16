import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { encodeFileChunk, encodeFileControl } from '../../src/lib/transfer/file-protocol.ts';
import { createTransferMeasurementSummary, transferMeasurementFrame } from './transfer-measurement-summary.mjs';

const out = path.resolve('output/transfer-measurement-summary', `run-${process.pid}`);
await mkdir(out, { recursive: true });
const report = { step: 'S112', method: 'Deterministic telemetry core fixtures; no native hooks, product, browser, process-memory or transfer acceptance.',
  checks: [], passed: true };
const file = { label: 'transfer-file-v1', protocol: 'transfer-file-v1' };
const text = { label: 'transfer-text-v1', protocol: 'transfer-text-v1' };
const transferId = '12345678-1234-4234-8234-123456789abc';
const marker = 'private-body-and-file-name-must-not-be-retained';
function check(name, work) {
  try { work(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function sample(summary, data, atMs = 0, channel = file) {
  return summary.recordFrame('sent', channel, data, { outcome: 'native-send', atMs });
}
function assertScalarsOnly(value) {
  assert.ok(!(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value));
  assert.ok(!(value instanceof Blob) && !(value instanceof Promise));
  if (value && typeof value === 'object') for (const child of Object.values(value)) assertScalarsOnly(child);
}

check('production codec frames: full ArrayBuffer, offset Uint8Array and DataView read exactly the RSF1 header', () => {
  const wire = encodeFileChunk(transferId, 16356, new Uint8Array(16356));
  const backing = new Uint8Array(1024 * 1024); backing.set(new Uint8Array(wire), 37);
  const views = [wire, backing.subarray(37, 37 + wire.byteLength), new DataView(backing.buffer, 37, wire.byteLength)];
  for (const value of views) {
    const frame = transferMeasurementFrame(file, value);
    assert.equal(frame.type, 'file-chunk'); assert.equal(frame.header, 'read');
    assert.equal(frame.transferId, transferId); assert.equal(frame.offsetBytes, 16356); assert.equal(frame.bytes, 16384);
    assertScalarsOnly(frame);
  }
  assert.equal(transferMeasurementFrame(file, wire).sequence, null);
});

check('short, oversized, invalid magic, invalid UUID and unsafe end offsets are explicit metadata gaps', () => {
  for (const length of [0, 27, 28, 16385]) assert.equal(transferMeasurementFrame(file, new ArrayBuffer(length)).header, 'invalid-size');
  assert.equal(transferMeasurementFrame(file, new ArrayBuffer(29)).header, 'invalid-magic');
  const wire = encodeFileChunk(transferId, 0, new Uint8Array(1));
  new DataView(wire).setBigUint64(20, BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(transferMeasurementFrame(file, wire).header, 'invalid-identity-or-offset');
  new DataView(wire).setBigUint64(20, BigInt(Number.MAX_SAFE_INTEGER - 1));
  assert.equal(transferMeasurementFrame(file, wire).offsetBytes, Number.MAX_SAFE_INTEGER - 1);
  new DataView(wire).setUint8(10, 0); // UUID version nibble.
  assert.equal(transferMeasurementFrame(file, wire).header, 'invalid-identity-or-offset');
});

check('header-only read never slices or copies binary payload; Blob and detached buffers are not parsed', () => {
  const wire = encodeFileChunk(transferId, 0, new Uint8Array(1));
  const blob = new Blob([wire]);
  Object.defineProperty(wire, 'slice', { value() { throw new Error('Unexpected payload copy'); } });
  assert.equal(transferMeasurementFrame(file, wire).type, 'file-chunk');
  blob.arrayBuffer = () => { throw new Error('Unexpected asynchronous payload read'); };
  const frame = transferMeasurementFrame(file, blob);
  assert.equal(frame.type, 'file-binary'); assert.equal(frame.header, 'unavailable'); assert.equal(frame.bytes, 29);
  const detached = new ArrayBuffer(29); structuredClone(detached, { transfer: [detached] });
  assert.equal(transferMeasurementFrame(file, detached).header, 'invalid-size');
});

check('all production controls classify without retaining names, MIME, digest, reason or arbitrary fields', () => {
  const controls = [
    { type: 'file-offer', name: marker, mediaType: 'text/plain', sizeBytes: 9, chunkBytes: 9 },
    { type: 'file-hello' }, { type: 'file-accept', writtenBytes: 0, sendLimitBytes: 9 },
    { type: 'file-ack', writtenBytes: 9, sendLimitBytes: 9 }, { type: 'file-window', windowBytes: 4194304 },
    { type: 'file-end', sizeBytes: 9, sha256: 'a'.repeat(64) }, { type: 'file-delivered', sizeBytes: 9, sha256: 'a'.repeat(64) },
    { type: 'file-reject', reason: 'declined' }, { type: 'file-cancel', reason: 'cancelled' },
  ];
  const summary = createTransferMeasurementSummary();
  for (const control of controls) {
    const wire = encodeFileControl(control.type === 'file-hello' ? { version: 3, ...control }
      : { version: 3, transferId, ...control, ...(control.type === 'file-offer' ? { chunkBytes: 2020 } : {}) });
    const metadata = transferMeasurementFrame(file, wire);
    assert.equal(metadata.type, control.type); assert.equal(metadata.transferId, control.type === 'file-hello' ? null : transferId);
    assert.equal(metadata.writtenBytes, control.type === 'file-ack' ? 9 : null);
    sample(summary, wire);
  }
  assert.equal(JSON.stringify(summary.snapshot()).includes(marker), false);
  assert.equal(transferMeasurementFrame(file, JSON.stringify({ type: 'file-ack', transferId: marker, writtenBytes: -1 })).transferId, null);
  assert.equal(transferMeasurementFrame(file, JSON.stringify({ type: 'file-ack', writtenBytes: -1 })).writtenBytes, null);
});

check('text identity and exact UTF-8 bytes include escaping and surrogate replacement without body retention', () => {
  const summary = createTransferMeasurementSummary();
  for (const value of ['ascii', '中文', '😀', '\ud800', '\udc00', '\ud800A', '\u0000\n\\', marker]) {
    const wire = JSON.stringify({ type: 'text', sequence: 23, text: value });
    const frame = transferMeasurementFrame(text, wire);
    assert.equal(frame.bytes, new TextEncoder().encode(wire).byteLength); assert.equal(frame.sequence, 23);
    assert.equal(frame.type, 'text'); sample(summary, wire, 0, text);
    assert.equal(transferMeasurementFrame(text, value).bytes, new TextEncoder().encode(value).byteLength);
  }
  assert.equal(JSON.stringify(summary.snapshot()).includes(marker), false);
  assert.equal(transferMeasurementFrame(text, '{"type":"text-ack","sequence":23}').type, 'text-ack');
  assert.equal(transferMeasurementFrame(text, '{"type":"text","sequence":0}').sequence, null);
});

check('malformed, null/array JSON, oversized strings and unknown labels/types never add dynamic keys', () => {
  const summary = createTransferMeasurementSummary();
  for (const wire of ['{', 'null', '[]', '{}', JSON.stringify({ type: marker }), 'x'.repeat(2049)]) sample(summary, wire);
  assert.equal(transferMeasurementFrame(file, 'x'.repeat(2049)).header, 'oversized');
  assert.equal(transferMeasurementFrame(text, 'x'.repeat(53249)).header, 'oversized');
  for (let i = 0; i < 1000; i++) sample(summary, '{}', 0, { label: `${marker}-${i}`, protocol: marker });
  assert.equal(JSON.stringify(summary.snapshot()).includes(marker), false);
  assert.equal(summary.snapshot().frameCounts.sent.unknown, 1006);
  assert.equal(transferMeasurementFrame({ label: text.label, protocol: file.protocol }, '{"type":"text","sequence":1}').sequence, null);
});

check('send attempts, synchronous native errors and receives stay separate; byte and buffer peaks cover all observations', () => {
  const summary = createTransferMeasurementSummary();
  sample(summary, new ArrayBuffer(29));
  summary.recordFrame('sent', file, new ArrayBuffer(300), { outcome: 'native-error', atMs: 1, bufferedAmountBytes: 65536 });
  summary.recordFrame('received', text, '{"type":"text-ack","sequence":1}', { outcome: 'received', atMs: 2 });
  const value = summary.snapshot();
  assert.deepEqual(value.outcomes, { 'native-send': 1, 'native-error': 1, received: 1 });
  assert.equal(value.frames, 3); assert.equal(value.maxFrameBytes, 300); assert.equal(value.maxBufferedAmountBytes, 65536);
  assert.equal(value.frameBytes, 329 + 32); // ACK wire length is 32 ASCII bytes.
});

check('million-frame stress: exact totals, fixed counter keys, 256 recent rows and exact eviction count', () => {
  const summary = createTransferMeasurementSummary();
  const wire = encodeFileChunk(transferId, 0, new Uint8Array(1));
  const initial = summary.snapshot();
  for (let i = 0; i < 1000000; i++) sample(summary, wire, i);
  const value = summary.snapshot();
  assert.equal(value.frames, 1000000); assert.equal(value.frameBytes, 29000000);
  assert.equal(value.frameCounts.sent['file-chunk'], 1000000); assert.equal(value.recentCount, 256);
  assert.equal(value.recent.length, 256); assert.equal(value.recentEvicted, 999744);
  assert.equal(value.recent[0].atMs, 999744); assert.equal(value.recent.at(-1).atMs, 999999);
  assert.deepEqual(value.capacity, initial.capacity);
  assert.deepEqual(Object.keys(value.frameCounts.sent), Object.keys(initial.frameCounts.sent));
  assertScalarsOnly(value);
  report.stress = { frames: value.frames, frameBytes: value.frameBytes, recentCount: value.recentCount, recentEvicted: value.recentEvicted, capacity: value.capacity };
});

check('100k operation durations cover every event in fixed buckets with exact aggregates', () => {
  const summary = createTransferMeasurementSummary();
  for (let i = 0; i < 100000; i++) {
    const token = summary.beginOperation('write', 16356, i * 100);
    assert.ok(token); assert.equal(summary.settleOperation('write', token, 'resolved', i * 100 + 25), true);
  }
  const value = summary.snapshot().operations.write;
  assert.equal(value.started, 100000); assert.equal(value.settled, 100000); assert.equal(value.inputBytes, 1635600000);
  assert.equal(value.inFlight, 0); assert.equal(value.peakInFlight, 1); assert.equal(value.durationCount, 100000);
  assert.equal(value.durationSumMs, 2500000); assert.equal(value.durationMinMs, 25); assert.equal(value.durationMaxMs, 25);
  assert.deepEqual(value.histogram, [0, 0, 0, 0, 0, 100000, 0, 0, 0, 0, 0, 0, 0]);
  report.operationStress = { operations: value.settled, durationCount: value.durationCount, inFlight: value.inFlight, histogram: value.histogram };
});

check('histogram includes exact zero, interval edges and overflow; operations retain independent slots', () => {
  const summary = createTransferMeasurementSummary();
  const latencies = [0, 0.25, 1, 1.5, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, 5001];
  for (const duration of latencies) {
    const token = summary.beginOperation('read', 1, 0);
    summary.settleOperation('read', token, 'resolved', duration);
  }
  assert.deepEqual(summary.snapshot().operations.read.histogram, [1, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  const tokens = ['read', 'write', 'close', 'getFile'].map((name) => [name, summary.beginOperation(name, 0, 6000)]);
  for (const [name, token] of tokens) assert.equal(summary.settleOperation(name, token, 'resolved', 6001), true);
  assert.equal(summary.snapshot().latencyUpperBoundsMs.at(-1), null);
});

check('collisions, wrong identity, cross-core tokens and duplicate settle cannot release or replace the current slot', () => {
  const summary = createTransferMeasurementSummary(), other = createTransferMeasurementSummary();
  const token = summary.beginOperation('read', 16356, 10), foreign = other.beginOperation('read', 1, 0);
  assert.equal(summary.beginOperation('read', 1, 11), null);
  assert.equal(summary.settleOperation('read', {}, 'resolved', 12), false);
  assert.equal(summary.settleOperation('read', foreign, 'resolved', 12), false);
  assert.equal(summary.snapshot().operations.read.inFlight, 1);
  assert.equal(summary.settleOperation('read', token, 'rejected', 15), true);
  assert.equal(summary.settleOperation('read', token, 'resolved', 16), false);
  const next = summary.beginOperation('read', 5, 20);
  assert.notEqual(next, token); assert.equal(summary.settleOperation('read', token, 'resolved', 21), false);
  assert.equal(summary.settleOperation('read', next, 'threw', 22), true);
  const value = summary.snapshot().operations.read;
  assert.equal(value.collisions, 1); assert.equal(value.invalidSettles, 4); assert.equal(value.started, 2);
  assert.equal(value.settled, 2); assert.equal(value.rejected, 1); assert.equal(value.threw, 1); assert.equal(value.inputBytes, 16361);
});

check('bad samples and non-monotonic settle are visible failures and preserve active identity for valid settlement', () => {
  const summary = createTransferMeasurementSummary();
  assert.equal(summary.beginOperation('__proto__', 1, 0), null);
  assert.equal(summary.beginOperation('read', -1, 0), null);
  const token = summary.beginOperation('read', 1, 10);
  assert.equal(summary.settleOperation('read', token, 'resolved', 9), false);
  assert.equal(summary.settleOperation('read', token, 'unknown', 11), false);
  assert.equal(summary.settleOperation('read', token, 'resolved', NaN), false);
  assert.equal(summary.snapshot().operations.read.inFlight, 1);
  assert.equal(summary.settleOperation('read', token, 'resolved', 12), true);
  assert.equal(summary.recordFrame('sent', file, '{}', { outcome: 'received', atMs: 0 }), false);
  assert.equal(sample(summary, {}, 0), false);
  assert.equal(sample(summary, '{}', -1), false);
  assert.equal(summary.snapshot().invalidSamples, 8);
});

check('snapshots are detached bounded scalar copies; no observer timers, patches or dynamic native work', () => {
  const oldSetTimeout = globalThis.setTimeout;
  try {
    globalThis.setTimeout = () => { throw new Error('Telemetry core must not schedule timers'); };
    const summary = createTransferMeasurementSummary();
    sample(summary, encodeFileChunk(transferId, 0, new Uint8Array(1)));
    const token = summary.beginOperation('read', 1, 0);
    const snapshot = summary.snapshot();
    snapshot.recent[0].transferId = marker; snapshot.frameCounts.sent['file-chunk'] = -1;
    snapshot.operations.read.histogram.fill(-1); snapshot.capacity.recent = -1;
    assert.equal(summary.settleOperation('read', token, 'resolved', 0), true);
    const value = summary.snapshot();
    assert.equal(value.recent[0].transferId, transferId); assert.equal(value.frameCounts.sent['file-chunk'], 1);
    assert.equal(value.operations.read.histogram[0], 1); assert.equal(value.capacity.recent, 256);
    assert.equal(JSON.stringify(value).includes(marker), false); assertScalarsOnly(value);
  } finally { globalThis.setTimeout = oldSetTimeout; }
});

await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
