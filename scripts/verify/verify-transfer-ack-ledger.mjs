import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createFileAckLedger, createTextAckLedger } from './transfer-ack-ledger.mjs';

const output = path.resolve('output/transfer-ack-ledger', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(output, { recursive: true });
const identity = { realmId: 'realm-1', memberId: 'member-1', peerId: 'peer-2', transferId: '00000000-0000-4000-8000-000000000001' };
const marker = 'private-payload-must-not-survive';
const report = { step: 'S120', passed: true, method: 'Deterministic unconnected event consumers; no real browser/native send, lifecycle, throughput or process memory proof.', checks: [] };
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function chunk(offsetBytes = 0, length = 4, id = identity.transferId) {
  const buffer = new ArrayBuffer(28 + length), view = new DataView(buffer);
  view.setUint32(0, 0x52534631);
  const hex = id.replaceAll('-', '');
  for (let i = 0; i < 16; i++) view.setUint8(4 + i, parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  view.setBigUint64(20, BigInt(offsetBytes));
  return buffer;
}
const fileAck = (writtenBytes = 4, extra = {}) => JSON.stringify({ version: 1, type: 'file-ack', transferId: identity.transferId, writtenBytes, ...extra });
const text = (sequence = 1) => JSON.stringify({ type: 'text', sequence, text: marker });
const textAck = (sequence = 1) => JSON.stringify({ type: 'text-ack', sequence });
function harness(kind = 'file', options = {}) {
  let atMs = 100;
  const channel = { label: `transfer-${kind}-v1`, protocol: `transfer-${kind}-v1` };
  const ledger = kind === 'file' ? createFileAckLedger(identity, channel, { sizeBytes: 8, now: () => atMs, ...options })
    : createTextAckLedger(identity, channel, { now: () => atMs, ...options });
  return { ledger, channel, advance(value) { atMs = value; },
    send(data = kind === 'file' ? chunk() : text(), timing = {}) {
      return ledger.recordSend(identity, channel, data, { outcome: 'native-send', nativeSendAtMs: atMs, ...timing });
    },
    ack(data = kind === 'file' ? fileAck() : textAck()) { return ledger.recordAck(identity, channel, data); } };
}
function noPayload(value) {
  assert.equal(JSON.stringify(value).includes(marker), false);
  function visit(item) {
    if (!item || typeof item !== 'object') return;
    assert.equal(item instanceof ArrayBuffer || ArrayBuffer.isView(item) || item instanceof Blob || item instanceof Promise || item instanceof Error, false);
    for (const child of Object.values(item)) visit(child);
  }
  visit(value);
}
await check('file exact send-success → offset+payload ACK and same-source duration', () => {
  const h = harness(); assert.equal(h.send(), true); let s = h.ledger.snapshot();
  assert.equal(s.pending, 1); assert.equal(s.counts.nativeSucceeded, 1); assert.equal(s.nextOffsetBytes, 4); assert.equal(s.acknowledgedBytes, 0);
  h.advance(125); assert.equal(h.ack(), true); h.send(chunk(4)); h.advance(150); h.ack(fileAck(8)); h.ledger.release(); s = h.ledger.snapshot();
  assert.equal(s.complete, true); assert.equal(s.acknowledgedBytes, 8); assert.equal(s.counts.acknowledgedPayloadBytes, 8);
  assert.equal(s.feedback.count, 2); assert.equal(s.feedback.sumMs, 50); assert.equal(s.feedback.histogram[5], 2); assert.equal(s.feedback.minMs, 25); assert.equal(s.feedback.maxMs, 25);
});
await check('failed native send advances neither slot, successful count nor offset; retry exact offset', () => {
  const h = harness(); assert.equal(h.ledger.recordSend(identity, h.channel, chunk(), { outcome: 'native-error' }), true);
  const s = h.ledger.snapshot(); assert.equal(s.counts.nativeFailed, 1); assert.equal(s.counts.nativeSucceeded, 0);
  assert.equal(s.counts.sentPayloadBytes, 0); assert.equal(s.nextOffsetBytes, 0); assert.equal(s.pending, 0);
  assert.equal(h.send(), true); h.advance(101); assert.equal(h.ack(), true);
});
await check('every realm/member/peer/transfer and exact channel mismatch fails without ACK success', () => {
  for (const key of ['realmId', 'memberId', 'peerId', 'transferId', 'channel']) {
    const h = harness(); h.send(); const actual = { ...identity, ...(key === 'channel' ? {} : { [key]: 'other' }) };
    assert.equal(h.ledger.recordAck(actual, key === 'channel' ? { ...h.channel } : h.channel, fileAck()), false);
    const s = h.ledger.snapshot(); assert.equal(s.counts.acknowledged, 0); assert.equal(s.valid, false); assert.equal(s.pending, 0);
    const b = harness(); assert.equal(b.ledger.recordSend(actual, key === 'channel' ? {} : b.channel, chunk(), { outcome: 'native-send' }), false);
    assert.equal(b.ledger.snapshot().counts.nativeSucceeded, 0);
  }
});
await check('duplicate, missing, early, wrong writtenBytes/transfer and late ACK cannot succeed', () => {
  for (const wire of [fileAck(0), fileAck(3), fileAck(5), fileAck(9), fileAck(4, { transferId: crypto.randomUUID() })]) {
    const h = harness(); h.send(); assert.equal(h.ack(wire), false); assert.equal(h.ledger.snapshot().counts.acknowledged, 0);
  }
  const early = harness(); assert.equal(early.ack(), false);
  const h = harness(); h.send(); h.ack(); assert.equal(h.ack(), false); assert.equal(h.ledger.snapshot().counts.acknowledged, 1);
  const late = harness(); late.send(); late.ledger.release('cancelled'); assert.equal(late.ack(), false); assert.equal(late.ledger.snapshot().counts.acknowledged, 0);
});
await check('file collision never overwrites old sample or adds a second slot', () => {
  const h = harness(); h.send(); assert.equal(h.send(chunk(4)), false); const s = h.ledger.snapshot();
  assert.equal(s.counts.nativeSucceeded, 1); assert.equal(s.failures.collision, 1); assert.equal(s.pending, 0); assert.equal(s.nonAck.invalidated, 1);
});
await check('gap, overlap, oversized cumulative length and zero-file chunk are invalid', () => {
  for (const [options, data] of [[{}, chunk(1)], [{}, chunk(0, 9)], [{ sizeBytes: 0 }, chunk()]]) {
    const h = harness('file', options); assert.equal(h.send(data), false); assert.equal(h.ledger.snapshot().valid, false); assert.equal(h.ledger.snapshot().counts.nativeSucceeded, 0);
  }
  const h = harness(); h.send(); h.ack(); assert.equal(h.send(chunk(0)), false);
  const zero = harness('file', { sizeBytes: 0 }); zero.ledger.release(); assert.equal(zero.ledger.snapshot().complete, true); assert.equal(zero.ledger.snapshot().feedback.count, 0);
});
await check('malformed/trailing-field/oversized ACK and wrong channel kind are invalid', () => {
  for (const wire of ['null', '{}', '{', ' '.repeat(2049), fileAck(-1), fileAck(1.5), fileAck(4, { version: 2 }), fileAck(4, { secret: marker })]) {
    const h = harness(); h.send(); assert.equal(h.ack(wire), false); assert.equal(h.ledger.snapshot().counts.acknowledged, 0);
  }
  const h = harness(); h.channel.label = 'wrong'; assert.equal(h.send(), false);
});
await check('only fixed ArrayBuffer headers accepted; payload/view/blob/resizable never retained', () => {
  for (const data of [new Uint8Array(chunk()), new Blob([chunk()]), new ArrayBuffer(28), new ArrayBuffer(16385), new ArrayBuffer(32, { maxByteLength: 64 })]) {
    const h = harness(); assert.equal(h.send(data), false); noPayload(h.ledger.snapshot());
  }
  const h = harness(); const data = chunk(); new Uint8Array(data).fill(100, 28); h.send(data); structuredClone(data, { transfer: [data] });
  h.ack(); assert.equal(h.ledger.snapshot().counts.acknowledged, 1); noPayload(h.ledger.snapshot());
});
await check('clock throw/nonfinite/reversal/range and impossible supplied timestamps invalidate', () => {
  for (const bad of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const h = harness(); h.send(); h.advance(bad); assert.equal(h.ack(), false); assert.equal(h.ledger.snapshot().failures.clock, 1);
  }
  const h = harness('file', { now() { throw new Error(marker); } }); assert.equal(h.send(), false); noPayload(h.ledger.snapshot());
  const b = harness(); b.send(); b.advance(99); assert.equal(b.ack(), false);
  for (const timing of [{ nativeSendAtMs: 101 }, { submittedAtMs: 101 }, { nativeSendAtMs: 90, submittedAtMs: 95 }, { submittedAtMs: -1 }]) {
    const t = harness('text'); assert.equal(t.send(text(), timing), false); assert.equal(t.ledger.snapshot().valid, false);
  }
});
await check('clock reentry/invalidation suppresses outer insertion or ACK settlement', () => {
  for (const operation of ['send', 'ack', 'release']) {
    let h, calls = 0;
    h = harness('file', { now() {
      calls++; if (calls === (operation === 'ack' ? 2 : 1)) {
        if (operation === 'release') h.ledger.release('cancelled');
        else if (operation === 'ack') h.ack(); else h.send();
      }
      return 100;
    } });
    h.send(); if (operation === 'ack') h.ack();
    const s = h.ledger.snapshot(); assert.equal(s.pending, 0); assert.equal(s.counts.acknowledged, 0);
    if (operation !== 'release') assert.equal(s.failures.reentry, 1);
  }
});
await check('all explicit file non-ACK releases are separate, idempotent and release channel', () => {
  for (const reason of ['timeout', 'cancelled', 'error', 'peer-invalid', 'terminal', 'invalidated']) {
    const h = harness(); h.send(); h.ledger.release(reason); h.ledger.release(reason); const s = h.ledger.snapshot();
    assert.equal(s.complete, true); assert.equal(s.counts.acknowledged, 0); assert.equal(s.nonAck[reason], 1); assert.equal(s.counts.released, 1); assert.equal(s.capacity.retainedChannelReferences, 0);
  }
  const h = harness(); h.send(); assert.equal(h.ledger.release(marker), false); assert.equal(h.ledger.snapshot().valid, false); noPayload(h.ledger.snapshot());
});
await check('text 32 exact pending slots and arbitrary ACK order release all', () => {
  const h = harness('text'); for (let i = 1; i <= 32; i++) assert.equal(h.send(text(i), { submittedAtMs: 90 }), true);
  assert.equal(h.ledger.snapshot().pending, 32); h.advance(125);
  for (let i = 32; i >= 1; i--) assert.equal(h.ack(textAck(i)), true);
  h.ledger.release(); const s = h.ledger.snapshot(); assert.equal(s.complete, true); assert.equal(s.counts.peakPending, 32); assert.equal(s.feedback.count, 32);
  assert.equal(s.feedback.sumMs, 800); assert.equal(s.submitToAck.sumMs, 1120); assert.equal(s.submitToAck.histogram[6], 32);
});
await check('text slot 33 invalid, no eviction or unbounded pending history', () => {
  const h = harness('text'); for (let i = 1; i <= 32; i++) h.send(text(i));
  assert.equal(h.send(text(33)), false); const s = h.ledger.snapshot(); assert.equal(s.failures.capacity, 1);
  assert.equal(s.counts.nativeSucceeded, 32); assert.equal(s.nonAck.invalidated, 32); assert.equal(s.pending, 0); assert.equal(s.counts.acknowledged, 0);
});
await check('text exact peer/channel/realm/member/sequence and duplicate/late ACK never count', () => {
  for (const key of ['realmId', 'memberId', 'peerId', 'channel', 'sequence']) {
    const h = harness('text'); h.send();
    assert.equal(h.ledger.recordAck({ ...identity, ...(key === 'channel' || key === 'sequence' ? {} : { [key]: 'wrong' }) },
      key === 'channel' ? { ...h.channel } : h.channel, textAck(key === 'sequence' ? 2 : 1)), false);
    assert.equal(h.ledger.snapshot().counts.acknowledged, 0);
  }
  const h = harness('text'); h.send(); h.ack(); assert.equal(h.ack(), false); assert.equal(h.ledger.snapshot().counts.acknowledged, 1);
});
await check('text timeout/cancel/error/peer-invalid/terminal per sequence release only exact slot', () => {
  for (const reason of ['timeout', 'cancelled', 'error', 'peer-invalid', 'terminal']) {
    const h = harness('text'); h.send(); h.send(text(2)); assert.equal(h.ledger.releaseText(identity, h.channel, 1, reason), true);
    assert.equal(h.ledger.snapshot().pending, 1); h.advance(125); assert.equal(h.ack(textAck(2)), true);
    h.ledger.release(); const s = h.ledger.snapshot(); assert.equal(s.nonAck[reason], 1); assert.equal(s.counts.acknowledged, 1);
    assert.equal(h.ack(), false); assert.equal(h.ledger.snapshot().counts.acknowledged, 1);
  }
});
await check('text duplicate/reused/out-of-order sequence and failed send never become new samples', () => {
  const h = harness('text'); h.send(); assert.equal(h.send(), false); assert.equal(h.ledger.snapshot().failures.collision, 1);
  const b = harness('text'); b.send(text(2)); b.ack(textAck(2)); assert.equal(b.send(text(1)), false);
  const c = harness('text'); c.ledger.recordSend(identity, c.channel, text(), { outcome: 'native-error' });
  assert.equal(c.ledger.snapshot().pending, 0); assert.equal(c.ledger.snapshot().lastSequence, 0); assert.equal(c.send(), true);
});
await check('unobserved submit/native timestamps explicitly unavailable, never fabricate zero latency', () => {
  const h = harness('text'); h.send(text(), { nativeSendAtMs: null }); h.advance(125); h.ack();
  const s = h.ledger.snapshot(); assert.equal(s.feedback.count, 0); assert.equal(s.feedback.unavailable, 1); assert.equal(s.feedback.minMs, null);
  assert.equal(s.submitToAck.count, 0); assert.equal(s.submitToAck.unavailable, 1);
});
await check('100000 file chunks and 100000 text ACKs use full fixed bins and no history growth', () => {
  const n = 100000, f = harness('file', { sizeBytes: n * 4 }), t = harness('text');
  for (let i = 0; i < n; i++) {
    f.advance(i * 25); f.send(chunk(i * 4)); f.advance(i * 25 + 25); f.ack(fileAck(i * 4 + 4));
    t.advance(i * 25); t.send(text(i + 1), { submittedAtMs: i * 25 }); t.advance(i * 25 + 25); t.ack(textAck(i + 1));
  }
  f.ledger.release(); t.ledger.release();
  for (const s of [f.ledger.snapshot(), t.ledger.snapshot()]) {
    assert.equal(s.complete, true); assert.equal(s.counts.nativeSucceeded, n); assert.equal(s.counts.acknowledged, n);
    assert.equal(s.feedback.count, n); assert.equal(s.feedback.sumMs, 2500000); assert.equal(s.feedback.histogram[5], n);
    assert.equal(s.feedback.histogram.reduce((a, b) => a + b), n); assert.equal(s.capacity.retainedHistoricalRecords, 0); noPayload(s);
  }
  report.capacity = { file: f.ledger.snapshot(), text: t.ledger.snapshot() };
});
await check('all 13 histogram boundary intervals cover zero through overflow', () => {
  const values = [0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, 5001], h = harness('text');
  let atMs = 0;
  for (let i = 0; i < values.length; i++) { h.advance(atMs); h.send(text(i + 1)); atMs += values[i]; h.advance(atMs); h.ack(textAck(i + 1)); }
  const s = h.ledger.snapshot(); assert.deepEqual(s.feedback.histogram, new Array(13).fill(1)); assert.equal(s.feedback.minMs, 0); assert.equal(s.feedback.maxMs, 5001);
});
await check('cumulative duration range fails explicitly while individual timestamps remain valid', () => {
  const h = harness('text'); h.advance(0); h.send(); h.send(text(2)); h.advance(Number.MAX_SAFE_INTEGER); h.ack();
  assert.equal(h.ack(textAck(2)), false); const s = h.ledger.snapshot(); assert.equal(s.valid, false); assert.equal(s.failures.range, 1);
});
await check('near-MAX_SAFE file byte total rejects overflow without advancing', () => {
  const h = harness('file', { sizeBytes: Number.MAX_SAFE_INTEGER }); assert.equal(h.send(chunk(Number.MAX_SAFE_INTEGER, 4)), false);
  const s = h.ledger.snapshot(); assert.equal(s.nextOffsetBytes, 0); assert.equal(s.counts.nativeSucceeded, 0);
});
await check('snapshot identity/bins/counts detached and identity bound at construction', () => {
  const own = { ...identity, secret: marker }, channel = { label: 'transfer-file-v1', protocol: 'transfer-file-v1' };
  const ledger = createFileAckLedger(own, channel, { sizeBytes: 4, now: () => 100 }); own.realmId = marker;
  ledger.recordSend(identity, channel, chunk(), { outcome: 'native-send' }); const s = ledger.snapshot();
  s.identity.realmId = marker; s.feedback.histogram.fill(-1); s.counts.nativeSucceeded = -1; s.nonAck.timeout = -1;
  ledger.recordAck(identity, channel, fileAck()); ledger.release(); const final = ledger.snapshot();
  assert.equal(final.complete, true); assert.equal(final.identity.realmId, identity.realmId); assert.equal(final.counts.nativeSucceeded, 1); assert.equal(final.feedback.unavailable, 1); noPayload(final);
});
await check('constructors reject unbounded owner, wrong transfer/channel/size/clock', () => {
  for (const own of [null, {}, { ...identity, peerId: 'x'.repeat(129) }, { ...identity, transferId: 'wrong' }]) {
    assert.throws(() => createFileAckLedger(own, {}, { sizeBytes: 4 }), TypeError);
  }
  for (const sizeBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => harness('file', { sizeBytes }), TypeError);
  assert.throws(() => createTextAckLedger(identity, null), TypeError); assert.throws(() => harness('text', { now: null }), TypeError);
});
await check('production text UTF8 body ceiling accepts 8192, rejects 8193 including multibyte', () => {
  for (const body of ['x'.repeat(8192), '界'.repeat(2730) + 'ab', '😀'.repeat(2048)]) {
    const h = harness('text'); assert.equal(h.send(JSON.stringify({ type: 'text', sequence: 1, text: body })), true); h.ack(); assert.equal(h.ledger.snapshot().valid, true);
  }
  for (const body of ['x'.repeat(8193), '界'.repeat(2731), '😀'.repeat(2048) + 'x']) {
    const h = harness('text'); assert.equal(h.send(JSON.stringify({ type: 'text', sequence: 1, text: body })), false); assert.equal(h.ledger.snapshot().valid, false);
  }
});
await check('native send timestamps cannot precede previously observed send/ACK events', () => {
  const f = harness(); f.advance(125); f.send(); f.advance(150); f.ack(); f.advance(160);
  assert.equal(f.send(chunk(4), { nativeSendAtMs: 0 }), false); assert.equal(f.ledger.snapshot().failures.clock, 1);
  const t = harness('text'); t.send(); t.advance(125);
  assert.equal(t.send(text(2), { nativeSendAtMs: 99 }), false); assert.equal(t.ledger.snapshot().valid, false);
});
await check('actual synchronous native return/throw determines ledger event; planned call never counts', () => {
  const h = harness(), receiver = {}, returned = {}, thrown = new Error(marker);
  let successes = 0, failures = 0;
  function observe(native, data) {
    const nativeSendAtMs = 100;
    let result;
    try { result = Reflect.apply(native, receiver, [data]); }
    catch (error) {
      h.ledger.recordSend(identity, h.channel, data, { outcome: 'native-error' });
      throw error;
    }
    h.ledger.recordSend(identity, h.channel, data, { outcome: 'native-send', nativeSendAtMs });
    return result;
  }
  const planned = () => observe(() => { successes++; return returned; }, chunk());
  assert.equal(h.ledger.snapshot().counts.nativeSucceeded, 0);
  assert.throws(() => observe(function () { assert.equal(this, receiver); failures++; throw thrown; }, chunk()), (error) => error === thrown);
  assert.equal(h.ledger.snapshot().pending, 0); assert.equal(h.ledger.snapshot().nextOffsetBytes, 0);
  assert.equal(planned(), returned); assert.equal(successes, 1); assert.equal(failures, 1);
  assert.equal(h.ledger.snapshot().counts.nativeSucceeded, successes); assert.equal(h.ledger.snapshot().counts.nativeFailed, failures);
  h.advance(125); h.ack(); h.ledger.release(); assert.equal(h.ledger.snapshot().complete, true); noPayload(h.ledger.snapshot());
});
await writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(output, 'report.json') }));
if (!report.passed) process.exitCode = 1;
