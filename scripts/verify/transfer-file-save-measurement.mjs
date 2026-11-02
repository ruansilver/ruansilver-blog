import { installTransferSaveMeasurement } from './transfer-save-measurement.mjs';
import { createTransferMeasurementSummary } from './transfer-measurement-summary.mjs';

const NAMES = ['open', 'write', 'close', 'abort'];
// Reuse S112's four fixed timing slots; the public output always uses FileSave names.
const TIMING_SLOT = { open: 'read', write: 'write', close: 'close', abort: 'getFile' };
const CAPACITY = 9;
function counts() {
  return { invocations: 0, uniquePromises: 0, repeatedPromises: 0, settled: 0,
    resolved: 0, rejected: 0, threw: 0, collisions: 0, unsupported: 0 };
}
function numericValid(value) {
  return typeof value === 'number' ? Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    : !value || typeof value !== 'object' || Object.values(value).every(numericValid);
}
function merge(total, state, timing) {
  for (const key of Object.keys(counts())) total[key] += state[key];
  for (const key of ['started', 'settled', 'rejected', 'threw', 'collisions', 'invalidSettles',
    'inputBytes', 'inFlight', 'durationCount', 'durationSumMs']) total.timing[key] += timing[key];
  for (let i = 0; i < 13; i++) total.timing.histogram[i] += timing.histogram[i];
  total.timing.maxInputBytes = Math.max(total.timing.maxInputBytes, timing.maxInputBytes);
  total.timing.perOwnerPeakInFlight = Math.max(total.timing.perOwnerPeakInFlight, timing.peakInFlight);
  for (const key of ['durationMinMs', 'durationMaxMs']) if (timing[key] !== null) {
    total.timing[key] = total.timing[key] === null ? timing[key]
      : (key === 'durationMinMs' ? Math.min : Math.max)(total.timing[key], timing[key]);
  }
}
function emptyOperation() {
  const timing = createTransferMeasurementSummary().snapshot().operations.write;
  delete timing.peakInFlight;
  return { ...counts(), timing: { ...timing, perOwnerPeakInFlight: 0 } };
}

// Verification-only composition. Caller supplies an exact fixture identity and
// releases only after all public work AND signal-driven cleanup have completed.
// It never discovers production owners or observes business await continuations.
export function installTransferFileSaveMeasurement(scope = globalThis) {
  const slots = new Array(CAPACITY).fill(null), tokens = new WeakMap();
  let sinks = new WeakMap(), stopped = false, peakOwners = 0, releasedOwners = 0;
  const then = scope.Promise.prototype.then;
  const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(scope.Uint8Array.prototype), 'byteLength').get;
  const native = installTransferSaveMeasurement(scope);
  const completed = Object.fromEntries(NAMES.map((name) => [name, emptyOperation()]));
  const failures = Object.fromEntries(['identity', 'capacity', 'stale', 'binding', 'clock', 'writeSize',
    'observation', 'promiseAlias', 'openReuse', 'prematureRelease', 'detachedLive', 'detachedPending', 'nativeStop', 'restore'].map((key) => [key, 0]));
  const active = (owner) => !stopped && owner?.live && slots[owner.slot] === owner;
  const pending = (owner) => NAMES.reduce((sum, name) => sum + (owner.states[name].current ? 1 : 0), 0);
  function time(owner) {
    try {
      const atMs = scope.performance.now();
      if (!Number.isFinite(atMs) || atMs < owner.lastAtMs) throw new RangeError();
      owner.lastAtMs = atMs; return atMs;
    } catch { failures.clock++; return owner.lastAtMs; }
  }
  function restore(owner) {
    for (const method of owner.methods) {
      try {
        const actual = Object.getOwnPropertyDescriptor(owner.sink, method.name);
        if (actual?.value === method.wrapper) Object.defineProperty(owner.sink, method.name, method.descriptor);
        else if (!actual || Object.keys(method.descriptor).some((key) => actual[key] !== method.descriptor[key])) failures.restore++;
      } catch { failures.restore++; }
    }
    owner.methods = []; owner.sink = null;
  }
  function reap() {
    const nativeState = native.snapshot();
    for (let i = 0; i < CAPACITY; i++) {
      const owner = slots[i];
      if (!owner || owner.retiredUnknown || owner.live || pending(owner)) continue;
      if (owner.unknownLifetime && !stopped) continue;
      const nativeOwner = nativeState.owners.find((entry) => Object.keys(owner.identity).every((key) => entry.identity[key] === owner.identity[key]));
      if (nativeOwner?.pending) continue;
      restore(owner);
      if (!stopped) native.releaseSink(owner.nativeToken);
      const summary = owner.summary.snapshot();
      if (summary.invalidSamples) failures.observation++;
      for (const name of NAMES) merge(completed[name], owner.states[name], summary.operations[TIMING_SLOT[name]]);
      const tombstone = owner.unknownLifetime ? { identity: { ...owner.identity }, live: false, pending: 0,
        sinkBound: false, unknownLifetime: true, retiredUnknown: true } : null;
      owner.nativeToken = null; owner.identity = null; owner.states = null;
      owner.summary = null; owner.seen = null; slots[i] = tombstone; if (!tombstone) releasedOwners++;
    }
  }
  function bindSink(owner, sink) {
    try {
      if (!sink || typeof sink !== 'object' || (sinks.has(sink) && sinks.get(sink) !== owner) || owner.sink) throw new TypeError();
      // Install on the real returned object before the caller's await reaction.
      // Require own data methods, as supplied by ownFileSave; never invoke getters.
      const methods = ['write', 'close', 'abort'].map((name) => {
        const descriptor = Object.getOwnPropertyDescriptor(sink, name);
        if (!descriptor?.configurable || typeof descriptor.value !== 'function') throw new TypeError();
        return { name, descriptor };
      });
      owner.sink = sink; sinks.set(sink, owner);
      for (const method of methods) {
        method.wrapper = function (...args) {
          return invoke(owner, method.name, method.descriptor.value, this, args);
        };
        Object.defineProperty(sink, method.name, { ...method.descriptor, value: method.wrapper });
        owner.methods.push(method);
      }
    } catch { failures.binding++; restore(owner); }
  }
  function finish(owner, name, current, outcome, value) {
    try {
      const state = owner.states[name];
      if (state.current !== current) { failures.observation++; return; }
      if (name === 'open' && outcome === 'resolved' && !stopped) bindSink(owner, value);
      state.settled++; state[outcome]++;
      if (!owner.summary.settleOperation(TIMING_SLOT[name], current.token, outcome, time(owner))) failures.observation++;
    } catch { failures.observation++; }
    finally { if (owner.states?.[name].current === current) owner.states[name].current = null; }
  }
  // Separate lexical scope: reactions never close over the original Promise,
  // receiver, arguments, bytes, result or rejection. Only open binds its result.
  function watch(owner, name, current, promise) {
    try {
      Reflect.apply(then, promise, [
        (value) => finish(owner, name, current, 'resolved', name === 'open' ? value : undefined),
        () => finish(owner, name, current, 'rejected'),
      ]);
    } catch { owner.states[name].unsupported++; failures.observation++; }
  }
  function invoke(owner, name, original, receiver, args) {
    if (!active(owner)) { failures.stale++; return Reflect.apply(original, receiver, args); }
    const state = owner.states[name]; state.invocations++;
    const startedAtMs = time(owner);
    let inputBytes = 0;
    if (name === 'write') {
      try {
        if (!(args[1] instanceof scope.Uint8Array)) throw new TypeError();
        inputBytes = Reflect.apply(byteLength, args[1], []);
        if (!Number.isSafeInteger(inputBytes) || inputBytes <= 0 || inputBytes > 256 * 1024) throw new RangeError();
      } catch { failures.writeSize++; inputBytes = 0; }
    }
    // Reserve before the call for synchronous reentry. Legitimate repeats are
    // recognized after it returns, before deciding that this is a collision.
    const previous = state.current;
    const current = previous ?? { token: null, startedAtMs, inputBytes };
    if (!previous) state.current = current;
    let result;
    try { result = name === 'open' ? native.withSink(owner.nativeToken, () => Reflect.apply(original, receiver, args))
      : Reflect.apply(original, receiver, args); }
    catch (error) {
      state.threw++;
      if (!previous && !current.token) {
        current.token = owner.summary.beginOperation(TIMING_SLOT[name], inputBytes, startedAtMs);
        owner.summary.settleOperation(TIMING_SLOT[name], current.token, 'threw', time(owner)); state.current = null;
      }
      throw error;
    }
    const isObject = result !== null && ['object', 'function'].includes(typeof result);
    const seen = isObject && owner.seen.get(result);
    if (seen) {
      if (seen !== name) { failures.promiseAlias++; owner.unknownLifetime = true; } else state.repeatedPromises++;
      if (!previous && !current.token) state.current = null;
      return result;
    }
    if (current.token || (name === 'open' && state.uniquePromises > 0)) {
      owner.unknownLifetime = true; state.collisions++; if (name === 'open' && !previous) failures.openReuse++;
      if (!previous && !current.token) state.current = null;
      // Unknown overflow lifetime invalidates the run; never attach unbounded reactions.
      return result;
    }
    current.token = owner.summary.beginOperation(TIMING_SLOT[name], current.inputBytes, current.startedAtMs);
    if (isObject) owner.seen.set(result, name);
    state.uniquePromises++; watch(owner, name, current, result);
    return result;
  }
  function registerSink(identity) {
    reap();
    if (stopped) { failures.identity++; return null; }
    const slot = slots.indexOf(null);
    if (slot < 0) { failures.capacity++; return null; }
    const nativeToken = native.registerSink(identity);
    if (!nativeToken) { failures.identity++; return null; }
    const nativeOwner = native.snapshot().owners.find((entry) => Object.keys(entry.identity).every((key) => entry.identity[key] === (identity[key] ?? null)));
    const token = Object.freeze({});
    const owner = { slot, identity: nativeOwner.identity, nativeToken, live: true, lastAtMs: 0,
      summary: createTransferMeasurementSummary(), states: Object.fromEntries(NAMES.map((name) => [name, { ...counts(), current: null }])),
      seen: new WeakMap(), sink: null, methods: [] };
    slots[slot] = owner; tokens.set(token, owner); peakOwners = Math.max(peakOwners, slots.filter(Boolean).length);
    return token;
  }
  function observeOpen(token, call) {
    const owner = tokens.get(token);
    if (!active(owner)) { failures.stale++; return call(); }
    return invoke(owner, 'open', call, undefined, []);
  }
  function releaseSink(token) {
    const owner = tokens.get(token);
    if (!owner || !owner.live) return false;
    const nativeOwner = native.snapshot().owners.find((entry) => Object.keys(owner.identity).every((key) => entry.identity[key] === owner.identity[key]));
    if (pending(owner) || nativeOwner?.pending) failures.prematureRelease++;
    tokens.delete(token); owner.live = false; reap(); return true;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    try { scope.removeEventListener('pagehide', stop); } catch { failures.restore++; }
    for (const owner of slots) if (owner && !owner.retiredUnknown) {
      if (owner.live) failures.detachedLive++;
      if (pending(owner)) failures.detachedPending++;
      owner.live = false; restore(owner);
    }
    try { native.stop(); } catch { failures.nativeStop++; }
    sinks = new WeakMap(); reap();
  }
  function snapshot() {
    reap();
    const operations = structuredClone(completed), owners = [];
    let totalPending = 0, summaryValid = true;
    for (const owner of slots) if (owner) {
      if (owner.retiredUnknown) { owners.push({ ...owner, identity: { ...owner.identity } }); continue; }
      const state = owner.summary.snapshot(); summaryValid &&= state.invalidSamples === 0;
      for (const name of NAMES) merge(operations[name], owner.states[name], state.operations[TIMING_SLOT[name]]);
      const count = pending(owner); totalPending += count;
      owners.push({ identity: { ...owner.identity }, live: owner.live, pending: count, sinkBound: !!owner.sink, unknownLifetime: !!owner.unknownLifetime });
    }
    const nativeState = native.snapshot();
    const numericRangeValid = numericValid(operations);
    const valid = summaryValid && nativeState.valid && numericRangeValid && Object.values(failures).every((value) => value === 0)
      && NAMES.every((name) => operations[name].collisions === 0 && operations[name].unsupported === 0);
    return { scope: 'FileSave whole public Promise reactions + distinct original native API reactions; explicit fixture owner only',
      stopped, pending: totalPending, valid, complete: stopped && totalPending === 0 && nativeState.complete && valid,
      operations, native: nativeState, failures: { ...failures }, owners, peakOwners, releasedOwners, numericRangeValid,
      capacity: { ownerSlotsIncludingRetired: CAPACITY, pendingPublicPerOwner: 4, strongSinksMax: CAPACITY,
        retainedPayloadBytes: 0, promiseHistory: 'weak keys, scalar operation values; no strong Promise list', histogramBins: 13 },
      limitations: 'then marks handled; settle is reaction time. Repeated public Promises are counted once. Collision lifetimes unavailable: poisoned owner slots remain occupied until stop, then fixed scalar tombstones replace full idle adapters; permanently invalid. Private pendingNative/cleanupPromise, signal closure abort exposure, listener removal and business await continuations unavailable. Explicit release requires caller to finish ALL cleanup; native idle alone is insufficient. Failed host listener removal is invalid; nativeStop failure means underlying hooks/cleanup unavailable. No delay, production authority, total-memory or saved/ACK certification.' };
  }
  try { scope.addEventListener('pagehide', stop); }
  catch (error) { stop(); throw error; }
  return { registerSink, observeOpen, releaseSink, stop, snapshot };
}
