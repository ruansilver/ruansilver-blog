const IDENTITY_KEYS = ['realmId', 'memberId', 'peerId', 'transferId'];
const idPattern = /^[A-Za-z0-9:_-]{1,128}$/;
const transferPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REASONS = ['collision', 'frame', 'authority', 'clock', 'timer', 'early', 'native', 'cleanup', 'closed'];

// Verification-only, one current transfer direction per instance. The caller
// supplies authoritative ownership and must wire every lifecycle invalidation.
// Timer hooks must obey setTimeout/clearTimeout semantics (never invoke inline).
export function createTransferAckScheduler(identity, channel, {
  delayMs = 0, now = () => performance.now(), isCurrent,
  setTimer = (callback, ms) => setTimeout(callback, ms), clearTimer = (timer) => clearTimeout(timer),
} = {}) {
  const owner = Object.freeze(Object.fromEntries(IDENTITY_KEYS.map((key) => [key, identity?.[key]])));
  if (IDENTITY_KEYS.some((key) => typeof owner[key] !== 'string' || !idPattern.test(owner[key]))
    || !transferPattern.test(owner.transferId) || !channel || typeof channel !== 'object'
    || !Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 2147483647
    || [now, isCurrent, setTimer, clearTimer].some((fn) => typeof fn !== 'function')) {
    throw new TypeError('Expected bounded ACK owner, channel, delay and clock/authority/timer functions');
  }
  const counts = { calls: 0, scheduled: 0, nativeInvoked: 0, nativeSucceeded: 0, nativeThrew: 0,
    invalidated: 0, rejected: 0, elapsedCount: 0, elapsedSumMs: 0, elapsedMaxMs: 0,
    overshootSumMs: 0, overshootMaxMs: 0 };
  const failures = Object.fromEntries(REASONS.map((key) => [key, 0]));
  let current = null, closed = false, lastAtMs = 0, timerUncertain = false;
  let activeChannel = channel, authority = isCurrent;
  identity = null; channel = null; isCurrent = null;
  function cancelSlot(slot) {
    if (!slot?.armed) return;
    slot.armed = false;
    counts.invalidated++;
    try { clearTimer(slot.timer); }
    catch { failures.cleanup++; timerUncertain = true; }
  }
  function release() {
    const slot = current;
    current = null;
    cancelSlot(slot);
  }
  function invalidate() {
    closed = true;
    release();
    activeChannel = null; authority = null;
  }
  function fail(reason) { failures[reason]++; invalidate(); }
  function time() {
    try {
      const value = now();
      if (!Number.isFinite(value) || value < lastAtMs || value > Number.MAX_SAFE_INTEGER) throw new RangeError();
      lastAtMs = value;
      return value;
    } catch { fail('clock'); return null; }
  }
  function matches(writtenBytes) {
    try { return activeChannel?.readyState === 'open' && authority(owner, activeChannel, writtenBytes) === true
      && activeChannel?.readyState === 'open'; }
    catch { return false; }
  }
  function parse(args) {
    if (!Array.isArray(args) || args.length !== 1) return null;
    const wire = args[0]; // Capture once before any authority/clock callback.
    if (typeof wire !== 'string' || wire.length > 2048) return null;
    try {
      const frame = JSON.parse(wire);
      if (!frame || Object.keys(frame).sort().join(',') !== 'transferId,type,version,writtenBytes'
        || frame.version !== 1 || frame.type !== 'file-ack' || frame.transferId !== owner.transferId
        || !Number.isSafeInteger(frame.writtenBytes) || frame.writtenBytes < 0) return null;
      if (/[^\x00-\x7f]/.test(wire) || JSON.stringify(frame) !== wire) return null;
      return { frame: wire, writtenBytes: frame.writtenBytes };
    } catch { return null; }
  }
  function invoke(nativeSend, receiver, args) {
    counts.nativeInvoked++;
    try { const result = Reflect.apply(nativeSend, receiver, args); counts.nativeSucceeded++; return result; }
    catch (error) { counts.nativeThrew++; throw error; }
  }
  function fire(slot) {
    if (current !== slot || closed) return;
    if (!matches(slot.writtenBytes)) { fail('authority'); return; }
    if (current !== slot || closed) return;
    const atMs = time();
    if (atMs === null || current !== slot || closed) return;
    if (activeChannel?.readyState !== 'open') { fail('authority'); return; }
    if (atMs - slot.atMs < delayMs) { fail('early'); return; }
    if (current !== slot || closed) return;
    slot.armed = false; // The timer fired; no timer remains to cancel.
    current = null;
    const elapsedMs = atMs - slot.atMs, overshootMs = elapsedMs - delayMs;
    counts.elapsedCount++; counts.elapsedSumMs += elapsedMs;
    counts.elapsedMaxMs = Math.max(counts.elapsedMaxMs, elapsedMs);
    counts.overshootSumMs += overshootMs; counts.overshootMaxMs = Math.max(counts.overshootMaxMs, overshootMs);
    try { invoke(slot.nativeSend, activeChannel, [slot.frame]); }
    catch { fail('native'); }
  }
  function send(nativeSend, receiver, args) {
    counts.calls++;
    // Baseline stays synchronous even when telemetry was closed/invalid.
    // It neither parses nor replaces the original arguments/return/throw.
    if (delayMs === 0) {
      if (closed) failures.closed++;
      try { return invoke(nativeSend, receiver, args); }
      catch (error) { fail('native'); throw error; }
    }
    if (closed) { failures.closed++; counts.rejected++; return undefined; }
    if (current) { counts.rejected++; fail('collision'); return undefined; }
    const slot = { nativeSend: null, frame: null, writtenBytes: null, atMs: null, timer: null, armed: false };
    current = slot; // Reserve before calling authority/clock: both can reenter.
    const parsed = parse(args);
    if (receiver !== activeChannel || parsed === null || typeof nativeSend !== 'function') {
      counts.rejected++; fail('frame'); return undefined;
    }
    const { frame, writtenBytes } = parsed;
    if (!matches(writtenBytes)) { counts.rejected++; fail('authority'); return undefined; }
    if (closed || current !== slot) { counts.rejected++; return undefined; }
    const atMs = time();
    if (atMs === null || closed || current !== slot) { counts.rejected++; return undefined; }
    Object.assign(slot, { nativeSend, frame, writtenBytes, atMs });
    try {
      slot.timer = setTimer(() => fire(slot), delayMs);
      slot.armed = true; counts.scheduled++;
      // invalidate may have run while the timer API was installing the handle.
      if (current !== slot || closed) cancelSlot(slot);
    }
    catch { timerUncertain = true; fail('timer'); }
    // undefined means scheduling acceptance, never native send success.
    return undefined;
  }
  function snapshot() {
    const numericRangeValid = Object.values(counts).every((value) => Number.isFinite(value)
      && value >= 0 && value <= Number.MAX_SAFE_INTEGER)
      && Object.values(failures).every(Number.isSafeInteger);
    const valid = numericRangeValid && Object.values(failures).every((value) => value === 0);
    return { identity: { ...owner }, delayMs, closed, valid, complete: closed && !current && !timerUncertain && valid,
      pending: current ? 1 : 0, pendingTimers: current ? 1 : 0, timerUncertain, numericRangeValid,
      counts: { ...counts }, failures: { ...failures },
      capacity: { currentSlots: 1, pendingTimers: 1, ackControlBytesMax: 2048, retainedPayloadBytes: 0 },
      scope: 'unconnected ACK scheduler; authority/lifecycle wiring and real native send not proven' };
  }
  return { send, invalidate, snapshot };
}
