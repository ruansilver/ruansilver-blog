import { createTextAckLedger } from './transfer-ack-ledger.mjs';
import { transferMeasurementFrame } from './transfer-measurement-summary.mjs';

const NON_ACK_REASONS = ['timeout', 'cancelled', 'error', 'peer-invalid', 'terminal', 'invalidated'];
const INVALIDATION_REASONS = { error: 'error', 'channel-error': 'error', peer: 'peer-invalid',
  'peer-signal': 'peer-invalid', 'channel-close': 'peer-invalid', room: 'cancelled', mount: 'cancelled', rtc: 'terminal' };
const distribution = () => ({ count: 0, unavailable: 0, sumMs: 0, minMs: null, maxMs: null,
  histogram: new Array(13).fill(0) });

// One ledger per authority peer slot. Only scalar aggregates survive retirement.
export function createTransferProductTextMeasurement({ now, release, onFailure }) {
  const slots = new Array(14).fill(null), tokens = new WeakMap();
  const counts = { owners: 0, closedDirections: 0, invalidDirections: 0, observed: 0,
    feedback: 0, accepted: 0, unmatched: 0, stale: 0, nativeSucceeded: 0, nativeFailed: 0, released: 0 };
  const nonAck = Object.fromEntries(NON_ACK_REASONS.map(reason => [reason, 0]));
  const feedback = distribution(), submitToAck = distribution();
  let failed = false;
  function fail() { if (!failed) { failed = true; onFailure(); } }
  function fold(total, sample) {
    total.count += sample.count; total.unavailable += sample.unavailable; total.sumMs += sample.sumMs;
    if (sample.count) {
      total.minMs = Math.min(total.minMs ?? sample.minMs, sample.minMs);
      total.maxMs = Math.max(total.maxMs ?? sample.maxMs, sample.maxMs);
    }
    sample.histogram.forEach((value, index) => { total.histogram[index] += value; });
  }
  function retire(owner) {
    if (!owner.reason || owner.sending) return;
    owner.ledger.release(owner.reason);
    const state = owner.ledger.snapshot();
    if (!state.closed || state.pending || state.capacity.retainedChannelReferences) { fail(); return; }
    counts.closedDirections++;
    if (!state.valid) counts.invalidDirections++;
    for (const key of ['nativeSucceeded', 'nativeFailed', 'released']) counts[key] += state.counts[key];
    for (const reason of NON_ACK_REASONS) nonAck[reason] += state.nonAck[reason];
    fold(feedback, state.feedback); fold(submitToAck, state.submitToAck);
    tokens.delete(owner.authority.token); slots[owner.slot] = null;
    if (!release(owner.authority.token)) fail();
    owner.authority = null; owner.ledger = null;
    if (!state.valid) fail();
  }
  function invalidate(owner, reason) {
    owner.reason ??= reason;
    retire(owner);
  }
  function event(name, context, authority) {
    if (name === 'channel-bound' && authority?.kind === 'text') {
      const slot = slots.indexOf(null);
      if (slot < 0 || tokens.has(authority.token)) { fail(); return; }
      const owner = { slot, authority, ledger: createTextAckLedger(authority.identity, authority.binding.channel, { now }),
        sending: false, reason: null, observedSequence: null };
      slots[slot] = owner; tokens.set(authority.token, owner); counts.owners++;
      if (!authority.current()) invalidate(owner, 'invalidated');
      return;
    }
    const owner = authority && tokens.get(authority.token);
    if (name === 'text-receive') {
      const frame = transferMeasurementFrame(context.channel, context.data);
      if (frame.type !== 'text-ack') return;
      counts.observed++;
      if (!owner) counts.unmatched++;
      else if (owner.reason || !authority.current()) counts.stale++;
      else if (!context.pending?.get(frame.sequence)?.recipients.some(recipient =>
        recipient.memberId === authority.identity.peerId && recipient.status === 'queued')) counts.unmatched++;
      return;
    }
    if (!owner) {
      if (name === 'text-ack-feedback' || name === 'text-ack-accepted') fail();
      return;
    }
    if (name === 'text-direction-invalidated') {
      invalidate(owner, INVALIDATION_REASONS[context.reason] ?? 'invalidated');
    } else if (name === 'text-release') {
      if (!owner.ledger.releaseText(authority.identity, authority.binding.channel, context.sequence, context.reason)) fail();
    } else if (name === 'text-ack-feedback') {
      if (owner.reason || owner.sending || owner.observedSequence !== null || !authority.current()
        || transferMeasurementFrame(context.channel, context.data).sequence !== context.sequence
        || !owner.ledger.recordAck(authority.identity, context.channel, context.data)) { fail(); return; }
      owner.observedSequence = context.sequence; counts.feedback++;
    } else if (name === 'text-ack-accepted') {
      // Revocation can run from the clock callback while feedback is observed.
      if (owner.reason || owner.observedSequence !== context.sequence) { fail(); return; }
      owner.observedSequence = null; counts.accepted++;
    }
  }
  function invoke(name, context, call, authority) {
    if (name === 'ui-text-submit' && authority) {
      try { authority.submittedAtMs = now(); } catch { fail(); }
      authority.ready = true;
      return call();
    }
    if (name !== 'text-send') return call();
    const owner = authority && tokens.get(authority.token);
    if (!owner || owner.reason || owner.sending || !authority.current()) { fail(); return call(); }
    owner.sending = true;
    let succeeded = false, nativeSendAtMs = null;
    try {
      try { nativeSendAtMs = now(); } catch { fail(); }
      try { const result = call(); succeeded = true; return result; }
      finally {
        if (!owner.ledger.recordSend(authority.identity, context.channel, context.data,
          { outcome: succeeded ? 'native-send' : 'native-error', nativeSendAtMs, submittedAtMs: authority.submittedAtMs })) fail();
      }
    } finally { owner.sending = false; retire(owner); }
  }
  function snapshot() {
    const current = slots.filter(Boolean).map(owner => ({ identity: { ...owner.authority.identity },
      sending: owner.sending, ledger: owner.ledger.snapshot() }));
    const numericRangeValid = [...Object.values(counts), ...Object.values(nonAck),
      ...[feedback, submitToAck].flatMap(stats => [stats.count, stats.unavailable, ...stats.histogram])]
      .every(value => Number.isSafeInteger(value) && value >= 0)
      && [feedback, submitToAck].every(stats => Number.isFinite(stats.sumMs) && stats.sumMs >= 0 && stats.sumMs <= Number.MAX_SAFE_INTEGER);
    if (!numericRangeValid) fail();
    const copy = stats => ({ ...stats, histogram: [...stats.histogram] });
    return { valid: !failed && numericRangeValid && !counts.invalidDirections && current.every(entry => entry.ledger.valid),
      complete: !failed && numericRangeValid && current.length === 0 && !counts.invalidDirections,
      counts: { ...counts }, nonAck: { ...nonAck }, feedback: copy(feedback), submitToAck: copy(submitToAck), current,
      capacity: { owners: 14, slotsPerOwner: 32, histogramBins: 13, retainedHistoricalRecords: 0 }, numericRangeValid };
  }
  return { event, invoke, snapshot };
}
