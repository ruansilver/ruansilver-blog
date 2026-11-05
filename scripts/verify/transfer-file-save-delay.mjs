import { installTransferFileSaveMeasurement } from './transfer-file-save-measurement.mjs';
import { createTransferWriteDelay } from './transfer-write-delay.mjs';

const CAPACITY = 9;
const ID_KEYS = ['realmId', 'memberId', 'peerId', 'transferId', 'sourceId', 'sinkId'];
const ID = /^[A-Za-z0-9:_-]{1,128}$/;
const installationKey = Symbol.for('ruansilver.verify.file-save-delay');
function writeTarget(scope) {
  for (let target = scope.FileSystemWritableFileStream.prototype; target; target = Object.getPrototypeOf(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, 'write');
    if (!descriptor) continue;
    if (descriptor.configurable && typeof descriptor.value === 'function') return { target, descriptor };
    break;
  }
  throw new TypeError('Expected configurable stream write');
}
function totals() {
  return { counts: Object.fromEntries(['calls', 'baselineCalls', 'proxies', 'proxyResolved', 'proxyRejected',
    'scheduled', 'cancelled', 'nativeInvoked', 'nativeResolved', 'nativeRejected', 'nativeThrew'].map(key => [key, 0])),
  timing: Object.fromEntries(['planned', 'elapsed', 'overshoot', 'native'].map(key => [key,
    { count: 0, sumMs: 0, minMs: null, maxMs: null, histogram: new Array(13).fill(0) }])),
  failures: Object.fromEntries(['closed', 'collision', 'binding', 'bytes', 'authority', 'clock',
    'timer', 'early', 'cleanup', 'unsupported'].map(key => [key, 0])) };
}
function merge(total, state) {
  for (const group of ['counts', 'failures']) for (const key of Object.keys(total[group])) total[group][key] += state[group][key];
  for (const key of Object.keys(total.timing)) {
    const target = total.timing[key], source = state.timing[key];
    target.count += source.count; target.sumMs += source.sumMs;
    for (let i = 0; i < 13; i++) target.histogram[i] += source.histogram[i];
    if (source.count) {
      target.minMs = Math.min(target.minMs ?? source.minMs, source.minMs);
      target.maxMs = Math.max(target.maxMs ?? source.maxMs, source.maxMs);
    }
  }
}
function numericValid(value) {
  return typeof value === 'number' ? Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    : !value || typeof value !== 'object' || Object.values(value).every(numericValid);
}

// Verification-only fixture composition. bindWrite is a trusted assertion of the
// exact createWritable result for this open, not production lineage discovery.
// Caller must synchronously invalidate on signal/cancel/terminal/abort, and may
// release only after ALL public operations and private cleanup have finished.
export function installTransferFileSaveDelay(scope = globalThis, {
  delayMs = 0, now = () => scope.performance.now(),
  setTimer = (callback, ms) => scope.setTimeout(callback, ms),
  clearTimer = handle => scope.clearTimeout(handle),
} = {}) {
  if (scope[installationKey]) throw new Error('FileSave delay already installed');
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 2147483647
    || [now, setTimer, clearTimer].some(fn => typeof fn !== 'function')) throw new TypeError('Invalid delay options');
  const then = scope.Promise.prototype.then;
  const slots = new Array(CAPACITY).fill(null), tokens = new WeakMap();
  let streams = new WeakMap(), sinks = new WeakMap(), stopped = false, peakOwners = 0, releasedOwners = 0;
  let retiredValid = true;
  const completed = totals();
  const failures = Object.fromEntries(['identity', 'capacity', 'stale', 'binding', 'open',
    'prematureRelease', 'detachedLive', 'detachedPending', 'restore', 'lowerStop'].map(key => [key, 0]));
  const originalWrite = writeTarget(scope);
  let lower = null, method = null;
  const active = owner => !stopped && owner?.live && slots[owner.slot] === owner;
  const sameIdentity = (entry, owner) => ID_KEYS.every(key => entry.identity[key] === owner.identity[key]);
  function lowerOwner(state, owner) { return state.owners.find(entry => sameIdentity(entry, owner)); }
  function nativePending(state, owner) { return lowerOwner(state.native, owner)?.pending ?? 0; }
  function nativeKnownPending(state, owner) { return lowerOwner(state.native, owner)?.knownPending ?? 0; }
  function reap(state = lower.snapshot()) {
    for (let i = 0; i < CAPACITY; i++) {
      const owner = slots[i];
      if (!owner || owner.tombstone || owner.live || owner.openWatching) continue;
      const publicOwner = lowerOwner(state, owner);
      const delay = owner.delay?.snapshot();
      // Unknown native results have no observable reaction. Keep their budget,
      // but discard the closed core's complete binding/callback adapter.
      if (delay?.pending && !delay.unknownNative) continue;
      if (publicOwner?.pending || nativeKnownPending(state, owner)) continue;
      const unknown = owner.unknown || publicOwner?.unknownLifetime || delay?.unknownNative || delay?.timerUncertain
        || lowerOwner(state.native, owner)?.unknownPending > 0;
      if (delay) { merge(completed, delay); retiredValid &&= delay.valid; }
      if (!stopped) lower.releaseSink(owner.lowerToken);
      if (owner.stream) streams.delete(owner.stream);
      if (owner.sink) sinks.delete(owner.sink);
      // Tokens have weak keys and scalar values after retirement. No adapter,
      // callbacks, stream, sink, payload or Promise survives in the tombstone.
      const tombstone = unknown ? { identity: { ...owner.identity }, generation: owner.generation, tombstone: true } : null;
      owner.lowerToken = null; owner.sink = null; owner.stream = null; owner.delay = null;
      slots[i] = tombstone;
      if (!tombstone) releasedOwners++;
    }
  }
  function registerSink(identity) {
    reap();
    // Read caller-owned getters before selecting/reserving a slot. Only plain
    // scalar data reaches S127/S125, whose registration is then non-reentrant.
    const values = Object.fromEntries([...ID_KEYS, 'generation'].map(key => [key, identity?.[key] ?? null]));
    if (stopped || typeof values.generation !== 'string' || !ID.test(values.generation)) {
      failures.identity++; return null;
    }
    const slot = slots.indexOf(null);
    if (slot < 0) { failures.capacity++; return null; }
    const token = Object.freeze({});
    const owner = { slot, identity: Object.fromEntries(ID_KEYS.map(key => [key, values[key]])),
      generation: values.generation, lowerToken: null, live: true, sink: null, stream: null, delay: null,
      openCalled: false, openWatching: false, unknown: false, invalidated: false };
    slots[slot] = owner;
    try { owner.lowerToken = lower.registerSink(owner.identity); }
    catch (error) { slots[slot] = null; throw error; }
    if (!owner.lowerToken) { slots[slot] = null; failures.identity++; return null; }
    tokens.set(token, owner);
    peakOwners = Math.max(peakOwners, slots.filter(Boolean).length);
    return token;
  }
  function observeOpen(token, call) {
    const owner = tokens.get(token);
    if (!active(owner)) { failures.stale++; return call(); }
    if (owner.openCalled) { failures.open++; owner.unknown = true; }
    const watch = !owner.openCalled;
    owner.openCalled = true;
    const promise = lower.observeOpen(owner.lowerToken, call);
    if (watch) {
      owner.openWatching = true;
      try {
        Reflect.apply(then, promise, [sink => {
          owner.openWatching = false;
          if (active(owner)) {
            if (!sink || typeof sink !== 'object' || sinks.has(sink)) { failures.binding++; owner.unknown = true; }
            else { owner.sink = sink; sinks.set(sink, owner); }
          }
        }, () => { owner.openWatching = false; }]);
      } catch { owner.openWatching = false; owner.unknown = true; failures.open++; }
    }
    return promise;
  }
  function bindWrite(token, sink, stream, generation) {
    const owner = tokens.get(token);
    let isStream = false;
    try { isStream = stream instanceof scope.FileSystemWritableFileStream; } catch { /* Invalid host type check. */ }
    if (!isStream || !active(owner) || owner.invalidated || owner.sink !== sink || owner.generation !== generation
      || owner.delay || streams.has(stream)) {
      failures.binding++; return false;
    }
    const binding = { token, sink, stream };
    owner.stream = stream;
    owner.delay = createTransferWriteDelay({ ...owner.identity, generation }, binding, {
      delayMs, now, setTimer, clearTimer,
      isCurrent: (identity, actualToken, actualSink, actualStream) => active(owner) && !owner.invalidated
        && identity.generation === owner.generation && actualToken === token
        && actualSink === owner.sink && actualStream === owner.stream && streams.get(actualStream) === owner,
    });
    streams.set(stream, owner);
    return true;
  }
  function invalidateSink(token) {
    const owner = tokens.get(token);
    if (!owner || slots[owner.slot] !== owner) return false;
    owner.invalidated = true; owner.delay?.invalidate(); return true;
  }
  function releaseSink(token) {
    const owner = tokens.get(token);
    if (!owner || !owner.live) return false;
    const state = lower.snapshot();
    const delay = owner.delay?.snapshot();
    if (owner.openWatching || lowerOwner(state, owner)?.pending || nativeKnownPending(state, owner)
      || (delay?.pending && !delay.unknownNative)) failures.prematureRelease++;
    owner.live = false; tokens.delete(token); owner.delay?.invalidate(); reap(); return true;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    try { scope.removeEventListener('pagehide', stop); } catch { failures.restore++; }
    for (const owner of slots) if (owner && !owner.tombstone) {
      if (owner.live) failures.detachedLive++;
      if (owner.openWatching || owner.delay?.snapshot().pending) failures.detachedPending++;
      owner.live = false; owner.delay?.invalidate();
      owner.sink = null; owner.stream = null;
    }
    // Reverse the installation order even when a host restore operation fails.
    if (method?.wrapper) {
      try {
        const actual = Object.getOwnPropertyDescriptor(method.target, 'write');
        if (actual?.value === method.wrapper) Object.defineProperty(method.target, 'write', method.descriptor);
        else if (!actual || Object.keys(method.descriptor).some(key => actual[key] !== method.descriptor[key])) failures.restore++;
      } catch { failures.restore++; }
    }
    try { lower?.stop(); } catch { failures.lowerStop++; }
    if (lower) reap();
    streams = new WeakMap(); sinks = new WeakMap();
    if (!slots.some(Boolean) && !failures.restore && !failures.lowerStop && scope[installationKey] === api) delete scope[installationKey];
  }
  function snapshot() {
    let state = lower.snapshot(); reap(state); state = lower.snapshot();
    const delay = structuredClone(completed), owners = [];
    let pending = 0, pendingTimers = 0, injectedPayloadBytes = 0, valid = retiredValid;
    for (const owner of slots) if (owner) {
      if (owner.tombstone) { owners.push({ ...owner, identity: { ...owner.identity }, live: false }); valid = false; continue; }
      const core = owner.delay?.snapshot();
      if (core) { merge(delay, core); valid &&= core.valid; pending += core.pending;
        pendingTimers += core.pendingTimers; injectedPayloadBytes += core.injectedPayloadBytes; }
      valid &&= !owner.unknown;
      owners.push({ identity: { ...owner.identity }, generation: owner.generation, live: owner.live,
        bound: !!owner.delay, pendingDelay: core?.pending ?? 0, phase: core?.phase ?? null,
        pendingPublic: lowerOwner(state, owner)?.pending ?? 0, pendingNative: nativePending(state, owner),
        knownNativePending: nativeKnownPending(state, owner), unknownNativePending: lowerOwner(state.native, owner)?.unknownPending ?? 0,
        unknownNative: !!core?.unknownNative, timerUncertain: !!core?.timerUncertain, unknown: owner.unknown });
    }
    const numericRangeValid = numericValid(delay);
    valid &&= numericRangeValid && state.valid && Object.values(failures).every(value => value === 0);
    let restored = false;
    if (stopped) {
      try { restored = Object.getOwnPropertyDescriptor(originalWrite.target, 'write')?.value === originalWrite.descriptor.value; }
      catch { failures.restore++; valid = false; }
    }
    if (stopped && !slots.some(Boolean) && !failures.restore && !failures.lowerStop && scope[installationKey] === api) delete scope[installationKey];
    return { scope: 'explicit FileSave fixture binding; distinct public, injection proxy and original native reactions',
      stopped, valid, complete: stopped && valid && !slots.some(Boolean) && state.complete,
      delayMs, delay, public: state, owners, pendingDelay: pending, pendingTimers, injectedPayloadBytes,
      peakOwners, releasedOwners, failures: { ...failures }, numericRangeValid,
      restoration: { delayLayerRemoved: restored, lowerValid: state.valid, lowerComplete: state.complete },
      capacity: { ownerSlotsIncludingRetired: CAPACITY, delaySlotsPerOwner: 1, timersPerOwner: 1,
        injectedPayloadBytesPerOwnerMax: 256 * 1024, observationRetainedPayloadBytes: 0, histogramBins: 13 },
      limitations: 'Trusted fixture asserts exact createWritable stream lineage. Signal/cancel/reject/terminal/abort require synchronous caller invalidation. Release requires all private cleanup finished. Unknown lifetimes retain fixed budget. Reactions mark handled and are sampling times. Business continuations, production authority, saved/ACK certification and total memory unavailable.' };
  }
  const api = { registerSink, observeOpen, bindWrite, invalidateSink, releaseSink, stop, snapshot };
  try {
    // Register teardown first. At Window's event target, capture alone did not
    // reorder existing listeners in the real browser fixture. This handler must
    // precede both lower handlers and restore wrappers in reverse install order.
    scope.addEventListener('pagehide', stop);
    if (stopped) throw new Error('FileSave delay stopped during installation');
    lower = installTransferFileSaveMeasurement(scope);
    if (stopped) throw new Error('FileSave delay stopped during installation');
    // Install S127/S125 first. Only this captured write is called after delay.
    method = writeTarget(scope);
    method.wrapper = function (...args) {
      const owner = streams.get(this);
      if (!owner?.delay) return Reflect.apply(method.descriptor.value, this, args);
      return owner.delay.write(method.descriptor.value, this, args);
    };
    Object.defineProperty(method.target, 'write', { ...method.descriptor, value: method.wrapper });
    Object.defineProperty(scope, installationKey, { configurable: true, value: api });
  } catch (error) {
    try {
      stop();
      // A synchronous host event may have stopped us before lower returned.
      lower?.stop();
      if (lower) snapshot();
    } catch { /* Preserve the original installation failure. */ }
    throw error;
  }
  return api;
}
