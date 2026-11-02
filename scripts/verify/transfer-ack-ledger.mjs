import { transferMeasurementFrame } from './transfer-measurement-summary.mjs';

const LATENCY_UPPER_MS = [0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, Infinity];
const NON_ACK = ['timeout', 'cancelled', 'error', 'peer-invalid', 'terminal', 'invalidated'];
const FAILURES = ['identity', 'frame', 'collision', 'capacity', 'unexpected-ack', 'offset', 'clock', 'range', 'reentry', 'closed', 'reason'];
const idPattern = /^[A-Za-z0-9:_-]{1,128}$/;
const transferPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const safeBytes = (value) => Number.isSafeInteger(value) && value >= 0;
const safeTime = (value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const distribution = () => ({ count: 0, unavailable: 0, sumMs: 0, minMs: null, maxMs: null,
  histogram: new Array(LATENCY_UPPER_MS.length).fill(0) });
function addDuration(stats, durationMs) {
  if (durationMs === null) { stats.unavailable++; return; }
  stats.count++; stats.sumMs += durationMs;
  stats.minMs = Math.min(stats.minMs ?? durationMs, durationMs);
  stats.maxMs = Math.max(stats.maxMs ?? durationMs, durationMs);
  stats.histogram[LATENCY_UPPER_MS.findIndex((upper) => durationMs <= upper)]++;
}
function textWithinLimit(text) {
  let bytes = 0;
  for (const char of text) {
    const point = char.codePointAt(0);
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes > 8192) return false;
  }
  return true;
}
function parseControl(data, keys) {
  if (typeof data !== 'string') return null;
  try {
    const frame = JSON.parse(data);
    return frame && Object.keys(frame).sort().join(',') === keys ? frame : null;
  } catch { return null; }
}

// Event consumer only: callers observe actual native invocation/return and ACK
// reception. No timers, hooks, authority discovery, payload history or promises.
// Keep one live instance per current direction; release before owner replacement.
function createLedger(kind, identity, channel, sizeBytes, now) {
  const keys = kind === 'file' ? ['realmId', 'memberId', 'peerId', 'transferId'] : ['realmId', 'memberId', 'peerId'];
  const owner = Object.freeze(Object.fromEntries(keys.map((key) => [key, identity?.[key]])));
  if (keys.some((key) => typeof owner[key] !== 'string' || !idPattern.test(owner[key]))
    || (kind === 'file' && (!transferPattern.test(owner.transferId) || !safeBytes(sizeBytes)))
    || !channel || typeof channel !== 'object' || typeof now !== 'function') throw new TypeError('Expected bounded current direction identity, exact channel and clock');
  let activeChannel = channel;
  identity = null; channel = null;
  const capacity = kind === 'file' ? 1 : 32;
  const slots = new Array(capacity).fill(null);
  const counts = { nativeSucceeded: 0, nativeFailed: 0, sentPayloadBytes: 0, acknowledged: 0,
    acknowledgedPayloadBytes: 0, peakPending: 0, released: 0 };
  const nonAck = Object.fromEntries(NON_ACK.map((key) => [key, 0]));
  const failures = Object.fromEntries(FAILURES.map((key) => [key, 0]));
  const feedback = distribution(), submitToAck = distribution();
  let pending = 0, nextOffsetBytes = 0, acknowledgedBytes = 0, lastSequence = 0;
  let lastAtMs = 0, busy = false, closed = false;
  function releaseSlot(index, reason) {
    if (slots[index] === null) return;
    slots[index] = null; pending--; counts.released++; nonAck[reason]++;
  }
  function close(reason) {
    closed = true;
    for (let i = 0; i < capacity; i++) releaseSlot(i, reason);
    activeChannel = null; // Old channel/transfer must not be retained by a registry.
  }
  function fail(reason) { failures[reason]++; close('invalidated'); return false; }
  function numericRangeValid() {
    return [...Object.values(counts), ...Object.values(nonAck), ...Object.values(failures),
      nextOffsetBytes, acknowledgedBytes, lastSequence].every(safeBytes)
      && [feedback, submitToAck].every((stats) => safeBytes(stats.count) && safeBytes(stats.unavailable)
        && safeTime(stats.sumMs) && stats.histogram.every(safeBytes));
  }
  function enter(run) {
    if (busy) return fail('reentry');
    if (closed) return fail('closed');
    busy = true;
    try {
      const result = run();
      if (!numericRangeValid()) return fail('range');
      return result;
    } catch { return fail('frame'); }
    finally { busy = false; }
  }
  function matches(actual, actualChannel) {
    return actual && keys.every((key) => actual[key] === owner[key]) && actualChannel === activeChannel;
  }
  function time() {
    try {
      const value = now();
      if (!safeTime(value) || value < lastAtMs) { fail('clock'); return null; }
      lastAtMs = value;
      return closed ? null : value; // A supplied clock can synchronously reenter.
    } catch { fail('clock'); return null; }
  }
  function recordSend(actual, actualChannel, data, { outcome, nativeSendAtMs = null, submittedAtMs = null } = {}) {
    return enter(() => {
      if (!matches(actual, actualChannel)) return fail('identity');
      if (!['native-send', 'native-error'].includes(outcome)) return fail('frame');
      const frame = transferMeasurementFrame(actualChannel, data);
      if (frame.kind !== kind || frame.type !== (kind === 'file' ? 'file-chunk' : 'text')
        || (kind === 'file' && (frame.header !== 'read' || frame.transferId !== owner.transferId
          || !(data instanceof ArrayBuffer) || data.resizable === true))
        || (kind === 'text' && (frame.sequence === null || frame.header === 'oversized'))) return fail('frame');
      if (kind === 'text') {
        const control = parseControl(data, 'sequence,text,type');
        if (!control || typeof control.text !== 'string' || !control.text.trim() || !textWithinLimit(control.text)) return fail('frame');
      }
      // Failed native calls never occupy a slot, increase bytes or advance offset.
      if (outcome === 'native-error') { counts.nativeFailed++; return true; }
      const previousAtMs = lastAtMs;
      const atMs = time();
      if (atMs === null) return false;
      // Native send is synchronous: a new invocation cannot precede a prior
      // observed event in this source realm (especially the previous file ACK).
      if ((nativeSendAtMs !== null && (!safeTime(nativeSendAtMs) || nativeSendAtMs < previousAtMs || nativeSendAtMs > atMs))
        || (submittedAtMs !== null && (!safeTime(submittedAtMs) || submittedAtMs > atMs
          || (nativeSendAtMs !== null && submittedAtMs > nativeSendAtMs)))) return fail('clock');
      let index, payloadBytes;
      if (kind === 'file') {
        if (pending) return fail('collision');
        payloadBytes = frame.bytes - 28;
        if (frame.offsetBytes !== nextOffsetBytes || payloadBytes > sizeBytes - nextOffsetBytes) return fail('offset');
        index = 0;
      } else {
        if (slots.some((slot) => slot?.sequence === frame.sequence)) return fail('collision');
        if (pending === capacity) return fail('capacity');
        // Product sequences increase for one current realm/member/peer/channel.
        // Retain one high-water scalar so released/late sequences cannot be reused.
        if (frame.sequence <= lastSequence) return fail('offset');
        index = slots.indexOf(null); payloadBytes = 0;
      }
      slots[index] = { sequence: frame.sequence, expectedBytes: kind === 'file' ? frame.offsetBytes + payloadBytes : null,
        payloadBytes, observedAtMs: atMs, nativeSendAtMs, submittedAtMs };
      pending++; counts.nativeSucceeded++; counts.sentPayloadBytes += payloadBytes;
      counts.peakPending = Math.max(counts.peakPending, pending);
      if (kind === 'file') nextOffsetBytes += payloadBytes; else lastSequence = frame.sequence;
      return true;
    });
  }
  function recordAck(actual, actualChannel, data) {
    return enter(() => {
      if (!matches(actual, actualChannel)) return fail('identity');
      const frame = transferMeasurementFrame(actualChannel, data);
      if (frame.kind !== kind || frame.type !== `${kind}-ack` || frame.header === 'oversized') return fail('frame');
      const control = parseControl(data, kind === 'file' ? 'transferId,type,version,writtenBytes' : 'sequence,type');
      if (!control || (kind === 'file' && (control.version !== 1 || frame.transferId !== owner.transferId || frame.writtenBytes === null))
        || (kind === 'text' && frame.sequence === null)) return fail('frame');
      const index = kind === 'file' ? 0 : slots.findIndex((slot) => slot?.sequence === frame.sequence);
      const slot = slots[index];
      if (!slot || (kind === 'file' && frame.writtenBytes !== slot.expectedBytes)) return fail('unexpected-ack');
      const atMs = time();
      if (atMs === null) return false;
      if (atMs < slot.observedAtMs) return fail('clock');
      slots[index] = null; pending--; counts.acknowledged++; counts.acknowledgedPayloadBytes += slot.payloadBytes;
      if (kind === 'file') acknowledgedBytes = slot.expectedBytes;
      addDuration(feedback, slot.nativeSendAtMs === null ? null : atMs - slot.nativeSendAtMs);
      if (kind === 'text') addDuration(submitToAck, slot.submittedAtMs === null ? null : atMs - slot.submittedAtMs);
      return true;
    });
  }
  function release(reason = 'terminal') {
    if (!NON_ACK.includes(reason)) return fail('reason');
    // Explicit end-of-direction release is idempotent, including during clock reentry.
    close(reason);
    return true;
  }
  function releaseText(actual, actualChannel, sequence, reason) {
    return enter(() => {
      if (kind !== 'text' || !matches(actual, actualChannel)) return fail('identity');
      if (!NON_ACK.includes(reason)) return fail('reason');
      const index = slots.findIndex((slot) => slot?.sequence === sequence);
      if (index < 0) return fail('unexpected-ack');
      releaseSlot(index, reason);
      return true;
    });
  }
  function snapshot() {
    const numericValid = numericRangeValid();
    const valid = numericValid && Object.values(failures).every((value) => value === 0);
    const copy = (stats) => ({ ...stats, histogram: [...stats.histogram] });
    return { scope: 'unconnected source ACK ledger; actual native events and authoritative lifecycle supplied by caller',
      identity: { ...owner }, kind, closed, valid, complete: closed && pending === 0 && valid, pending,
      sizeBytes: kind === 'file' ? sizeBytes : null, nextOffsetBytes, acknowledgedBytes, lastSequence,
      counts: { ...counts }, nonAck: { ...nonAck }, failures: { ...failures }, numericRangeValid: numericValid,
      feedback: copy(feedback), submitToAck: copy(submitToAck),
      latencyUpperBoundsMs: LATENCY_UPPER_MS.map((upper) => Number.isFinite(upper) ? upper : null),
      latencyMeaning: 'All ACK samples in fixed bucket intervals; null final upper means Infinity. Missing invocation/submit timestamps are unavailable, never zero.',
      capacity: { currentSlots: capacity, histogramBins: LATENCY_UPPER_MS.length, retainedPayloadBytes: 0,
        retainedChannelReferences: activeChannel === null ? 0 : 1, retainedHistoricalRecords: 0 },
      limitations: 'Complete means ledger observations closed, including explicit non-ACK results; not transfer success. Caller bounds live instances, supplies same-realm native invocation/submit times and captures actual events; no browser, receiver write/exposure or total memory proof.' };
  }
  return { recordSend, recordAck, release, releaseText, snapshot };
}

export function createFileAckLedger(identity, channel, { sizeBytes, now = () => performance.now() } = {}) {
  return createLedger('file', identity, channel, sizeBytes, now);
}
export function createTextAckLedger(identity, channel, { now = () => performance.now() } = {}) {
  return createLedger('text', identity, channel, null, now);
}
