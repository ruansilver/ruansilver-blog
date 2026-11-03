const IDENTITY_KEYS = ['realmId', 'memberId', 'peerId', 'transferId', 'sinkId', 'generation'];
const ID = /^[A-Za-z0-9:_-]{1,128}$/;
const BOUNDS = [0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, Infinity];
const MAX_BYTES = 256 * 1024;
const then = Promise.prototype.then;
const typed = Object.getPrototypeOf(Uint8Array.prototype);
const typedGet = Object.fromEntries(['byteLength', 'byteOffset', 'buffer'].map((name) =>
  [name, Object.getOwnPropertyDescriptor(typed, name).get]));
const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;
const aborted = () => new DOMException('Verification write delay invalidated', 'AbortError');
function distribution() {
  return { count: 0, sumMs: 0, minMs: null, maxMs: null, histogram: new Array(13).fill(0) };
}
function record(target, ms) {
  target.count++; target.sumMs += ms;
  target.minMs = Math.min(target.minMs ?? ms, ms); target.maxMs = Math.max(target.maxMs ?? ms, ms);
  target.histogram[BOUNDS.findIndex((upper) => ms <= upper)]++;
}
function numericValid(value) {
  return typeof value === 'number' ? Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    : !value || typeof value !== 'object' || Object.values(value).every(numericValid);
}

// Uninstalled verification core only. The caller owns binding authority and the
// total number of instances, including retired instances with native work.
// Install outside S125, never inside it: S125 must observe the true native Promise.
// now is a monotonic sampling callback, not an ownership mutator. Any callback
// that changes ownership must also call invalidate synchronously.
export function createTransferWriteDelay(identity, binding, {
  delayMs = 0, now = () => performance.now(), isCurrent,
  setTimer = (callback, ms) => setTimeout(callback, ms), clearTimer = (timer) => clearTimeout(timer),
} = {}) {
  const owner = Object.freeze(Object.fromEntries(IDENTITY_KEYS.map((key) => [key, identity?.[key]])));
  if (IDENTITY_KEYS.some((key) => typeof owner[key] !== 'string' || !ID.test(owner[key]))
    || identity?.sourceId != null || !binding || ['token', 'sink', 'stream'].some((key) =>
      !binding[key] || typeof binding[key] !== 'object')
    || !Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 2147483647
    || [now, isCurrent, setTimer, clearTimer].some((fn) => typeof fn !== 'function')) {
    throw new TypeError('Expected explicit write owner, generation, binding and delay callbacks');
  }
  let bound = Object.freeze({ token: binding.token, sink: binding.sink, stream: binding.stream });
  let authority = isCurrent, current = null, closed = false, timerUncertain = false, unknownNative = false, lastAtMs = 0;
  identity = null; binding = null; isCurrent = null;
  const counts = { calls: 0, baselineCalls: 0, proxies: 0, proxyResolved: 0, proxyRejected: 0,
    scheduled: 0, cancelled: 0, nativeInvoked: 0, nativeResolved: 0, nativeRejected: 0, nativeThrew: 0 };
  const failures = Object.fromEntries(['closed', 'collision', 'binding', 'bytes', 'authority', 'clock',
    'timer', 'early', 'cleanup', 'unsupported'].map((key) => [key, 0]));
  const timing = { planned: distribution(), elapsed: distribution(), overshoot: distribution(), native: distribution() };
  function clearPayload(slot) { slot.bytes = null; slot.receiver = null; slot.nativeWrite = null; }
  function cancelTimer(slot) {
    if (!slot.armed) return;
    slot.armed = false; const handle = slot.timer; slot.timer = null;
    try { clearTimer(handle); }
    catch { failures.cleanup++; timerUncertain = true; }
  }
  function complete(slot, resolved, value) {
    if (current !== slot) return;
    current = null; clearPayload(slot);
    const settle = resolved ? slot.resolve : slot.reject;
    slot.resolve = null; slot.reject = null;
    counts[resolved ? 'proxyResolved' : 'proxyRejected']++;
    settle(value);
  }
  function invalidate() {
    closed = true; bound = null; authority = null;
    const slot = current;
    if (!slot) return;
    slot.cancelled = true;
    cancelTimer(slot); clearPayload(slot);
    // An in-progress Reflect.apply or native Promise is still the cleanup
    // barrier. Never reject its proxy early, even on cancellation/reentry.
    if (!['calling', 'native', 'unknown'].includes(slot.phase)) {
      counts.cancelled++; complete(slot, false, aborted());
    }
  }
  function fail(reason) { failures[reason]++; invalidate(); }
  function time() {
    try {
      const value = now();
      if (!Number.isFinite(value) || value < lastAtMs || value > Number.MAX_SAFE_INTEGER) throw new RangeError();
      lastAtMs = value; return value;
    } catch { fail('clock'); return null; }
  }
  function matches(slot) {
    if (closed || current !== slot || !bound) return false;
    const expected = bound;
    try {
      const matches = authority(owner, expected.token, expected.sink, expected.stream) === true;
      return matches && !closed && bound === expected && current === slot;
    } catch { return false; }
  }
  // Reactions capture only the fixed slot, never original Promise/bytes/result
  // history. then marks the native Promise handled; timestamps are reactions.
  function nativeReactions(slot) {
    return [(value) => finishNative(slot, true, value), (error) => finishNative(slot, false, error)];
  }
  function timerCallback(slot) { return () => fire(slot); }
  function watch(slot, promise) {
    try {
      Reflect.apply(then, promise, nativeReactions(slot));
    } catch {
      unknownNative = true; slot.phase = 'unknown'; fail('unsupported');
      // Reject the known proxy but retain a scalar unknown responsibility slot.
      const reject = slot.reject; slot.resolve = null; slot.reject = null;
      counts.proxyRejected++; reject(new TypeError('Expected original native Promise'));
    }
  }
  function finishNative(slot, resolved, value) {
    if (current !== slot) return;
    counts[resolved ? 'nativeResolved' : 'nativeRejected']++;
    const atMs = time();
    if (atMs !== null) record(timing.native, atMs - slot.nativeAtMs);
    complete(slot, resolved && !slot.cancelled, slot.cancelled ? aborted() : value);
  }
  function fire(slot) {
    if (closed || current !== slot) return;
    if (!['installing', 'waiting'].includes(slot.phase)) return;
    slot.armed = false; slot.timer = null; // This callback consumed its own timer.
    if (slot.phase === 'installing') { timerUncertain = true; fail('early'); return; }
    slot.phase = 'firing'; // Authority/clock may synchronously invoke this callback again.
    if (!matches(slot)) { if (!closed) fail('authority'); return; }
    if (closed || current !== slot) return;
    const atMs = time();
    if (atMs === null || closed || current !== slot) return;
    if (atMs - slot.atMs < delayMs) { fail('early'); return; }
    // Clock callbacks can invalidate authority without directly invalidating us.
    if (!matches(slot)) { if (!closed) fail('authority'); return; }
    if (closed || current !== slot) return;
    const nativeAtMs = time();
    if (nativeAtMs === null || closed || current !== slot) return;
    record(timing.elapsed, nativeAtMs - slot.atMs); record(timing.overshoot, nativeAtMs - slot.atMs - delayMs);
    slot.phase = 'calling'; slot.nativeAtMs = nativeAtMs;
    counts.nativeInvoked++;
    let promise;
    try { promise = Reflect.apply(slot.nativeWrite, slot.receiver, [slot.bytes]); }
    catch (error) {
      clearPayload(slot); counts.nativeThrew++;
      const settledAtMs = time();
      if (settledAtMs !== null) record(timing.native, settledAtMs - slot.nativeAtMs);
      complete(slot, false, slot.cancelled ? aborted() : error); return;
    }
    clearPayload(slot); slot.phase = 'native'; watch(slot, promise);
  }
  function write(nativeWrite, receiver, args) {
    counts.calls++;
    // No await/clock/authority/timer/then/argument inspection in this branch.
    if (delayMs === 0) { counts.baselineCalls++; return Reflect.apply(nativeWrite, receiver, args); }
    if (closed) { failures.closed++; return Promise.reject(aborted()); }
    if (current) { fail('collision'); return Promise.reject(aborted()); }
    let resolve, reject;
    const proxy = new Promise((yes, no) => { resolve = yes; reject = no; });
    const slot = { resolve, reject, phase: 'preparing', cancelled: false, bytes: null, receiver: null,
      nativeWrite: null, timer: null, armed: false, atMs: null, nativeAtMs: null, sizeBytes: 0 };
    current = slot; counts.proxies++;
    if (receiver !== bound.stream || typeof nativeWrite !== 'function') { fail('binding'); return proxy; }
    try {
      if (!Array.isArray(args) || args.length !== 1) throw new TypeError();
      const bytes = args[0];
      if (!(bytes instanceof Uint8Array)) throw new TypeError();
      const sizeBytes = Reflect.apply(typedGet.byteLength, bytes, []);
      const buffer = Reflect.apply(typedGet.buffer, bytes, []);
      if (sizeBytes <= 0 || sizeBytes > MAX_BYTES || Reflect.apply(typedGet.byteOffset, bytes, []) !== 0
        || Reflect.apply(bufferLength, buffer, []) !== sizeBytes
        || (resizable && Reflect.apply(resizable, buffer, []))) throw new RangeError();
      Object.assign(slot, { bytes, sizeBytes, nativeWrite, receiver });
    } catch { fail('bytes'); return proxy; }
    if (!matches(slot)) { if (!closed) fail('authority'); return proxy; }
    const atMs = time();
    if (atMs === null || closed || current !== slot) return proxy;
    slot.atMs = atMs; record(timing.planned, delayMs); slot.phase = 'installing';
    try {
      const handle = setTimer(timerCallback(slot), delayMs);
      slot.timer = handle; slot.armed = true; counts.scheduled++;
      if (closed || current !== slot) cancelTimer(slot);
      else slot.phase = 'waiting';
    } catch { timerUncertain = true; fail('timer'); }
    return proxy;
  }
  function snapshot() {
    const numericRangeValid = numericValid({ counts, failures, timing });
    const valid = numericRangeValid && !timerUncertain && !unknownNative && Object.values(failures).every((n) => n === 0);
    return { scope: 'uninstalled single-owner write delay; no native hooks/public exposure/production authority/global nine-owner certification',
      identity: { ...owner }, delayMs, closed, valid, complete: closed && !current && valid,
      pending: current ? 1 : 0, phase: current?.phase ?? null, pendingTimers: current?.armed ? 1 : 0,
      timerUncertain, unknownNative, bindingRetained: !!bound, authorityRetained: !!authority,
      injectedPayloadBytes: current?.bytes ? current.sizeBytes : 0,
      counts: { ...counts }, timing: structuredClone(timing), failures: { ...failures }, numericRangeValid,
      latencyUpperBoundsMs: BOUNDS.map((value) => Number.isFinite(value) ? value : null),
      capacity: { slotsIncludingNativePending: 1, timers: 1, injectedPayloadBytesMax: MAX_BYTES,
        observationRetainedPayloadBytes: 0, histogramBinsPerDistribution: 13, strongPromiseHistory: 0 },
      limitations: 'Caller must limit live plus retired instances and wire every lifecycle event. Explicit binding is fixture authority only. Native timing is reaction time; then marks handled. Unknown timer/native lifetime is permanently incomplete. Closed zero-delay writes still strictly pass through. No total-memory, saved or ACK claim.' };
  }
  return { write, invalidate, snapshot };
}
