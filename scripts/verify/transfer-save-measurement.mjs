import { createTransferNativeMeasurement } from './transfer-native-measurement.mjs';

const OPERATIONS = ['picker', 'createWritable', 'write', 'close', 'getFile', 'abort'];
const CAPACITY = 9;
const installationKey = Symbol.for('ruansilver.verify.save-measurement');
const counterKeys = ['started', 'settled', 'resolved', 'rejected', 'threw'];
const adapterKeys = ['collisions', 'bypassed', 'unsupportedResults', 'observationFailures'];
const timedKeys = ['started', 'settled', 'rejected', 'threw', 'collisions', 'invalidSettles',
  'inputBytes', 'inFlight', 'durationCount', 'durationSumMs'];
function emptyOperation() {
  return { native: Object.fromEntries(counterKeys.map((key) => [key, 0])),
    ...Object.fromEntries(adapterKeys.map((key) => [key, 0])), concurrencyExact: true,
    timing: { ...Object.fromEntries(timedKeys.map((key) => [key, 0])), maxInputBytes: 0,
      perOwnerPeakInFlight: 0, durationMinMs: null, durationMaxMs: null, histogram: new Array(13).fill(0) } };
}
function mergeOperation(total, operation, timing) {
  for (const key of counterKeys) total.native[key] += operation.native[key];
  for (const key of adapterKeys) total[key] += operation[key];
  total.concurrencyExact &&= operation.concurrencyExact;
  if (!timing) return;
  for (const key of timedKeys) total.timing[key] += timing[key];
  for (let i = 0; i < 13; i++) total.timing.histogram[i] += timing.histogram[i];
  total.timing.maxInputBytes = Math.max(total.timing.maxInputBytes, timing.maxInputBytes);
  total.timing.perOwnerPeakInFlight = Math.max(total.timing.perOwnerPeakInFlight, timing.peakInFlight);
  for (const key of ['durationMinMs', 'durationMaxMs']) if (timing[key] !== null) {
    total.timing[key] = total.timing[key] === null ? timing[key]
      : (key === 'durationMinMs' ? Math.min : Math.max)(total.timing[key], timing[key]);
  }
}
function methodTarget(object, name) {
  for (let target = object; target; target = Object.getPrototypeOf(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (!descriptor) continue;
    if (typeof descriptor.value !== 'function' || !descriptor.configurable) break;
    return { target, name, descriptor };
  }
  throw new TypeError(`Expected configurable native ${name}`);
}

// Native-only verification installation. Caller must release after ALL public
// open/write/close/abort and cleanup work. Native idle is not product idle.
export function installTransferSaveMeasurement(scope = globalThis) {
  if (scope[installationKey]) throw new Error('Save measurement already installed');
  const methods = [methodTarget(scope, 'showSaveFilePicker'),
    methodTarget(scope.FileSystemFileHandle.prototype, 'createWritable'),
    methodTarget(scope.FileSystemWritableFileStream.prototype, 'write'),
    methodTarget(scope.FileSystemWritableFileStream.prototype, 'close'),
    methodTarget(scope.FileSystemFileHandle.prototype, 'getFile'),
    methodTarget(scope.FileSystemWritableFileStream.prototype, 'abort')];
  const slots = new Array(CAPACITY).fill(null), tokens = new WeakMap();
  let handles = new WeakMap(), streams = new WeakMap();
  const then = scope.Promise.prototype.then;
  const byteLength = Object.getOwnPropertyDescriptor(scope.TypedArrayPrototype
    ?? Object.getPrototypeOf(scope.Uint8Array.prototype), 'byteLength').get;
  const completed = Object.fromEntries(OPERATIONS.map((name) => [name, emptyOperation()]));
  const failures = Object.fromEntries(['identity', 'capacity', 'context', 'stale', 'binding', 'writeSize',
    'adapter', 'prematureRelease', 'detachedPending', 'detachedLive', 'restore'].map((key) => [key, 0]));
  let context = null, stopped = false, installed = false, peakOwners = 0, releasedOwners = 0;
  function active(owner) { return !stopped && owner?.live && slots[owner.slot] === owner; }
  function reap() {
    for (let i = 0; i < CAPACITY; i++) {
      const owner = slots[i];
      if (!owner || owner.live) continue;
      const state = owner.adapter.snapshot();
      if (state.pending) continue;
      if (!state.valid) failures.adapter++;
      for (const name of OPERATIONS) mergeOperation(completed[name], state.operations[name], state.summary.operations[name]);
      owner.adapter = null; owner.identity = null; slots[i] = null; releasedOwners++;
    }
  }
  function bind(map, value, owner, Class) {
    try {
      if (!(value instanceof Class) || (map.has(value) && map.get(value) !== owner)) { failures.binding++; return; }
      map.set(value, owner);
    } catch { failures.binding++; }
  }
  function invoke(name, original, receiver, args, owner) {
    if (!owner) {
      if (!stopped && (context || name === 'picker')) failures.context++;
      return Reflect.apply(original, receiver, args);
    }
    if (!active(owner)) { failures.stale++; return Reflect.apply(original, receiver, args); }
    if (context && context !== owner) { failures.context++; return Reflect.apply(original, receiver, args); }
    let inputBytes = 0;
    if (name === 'write') {
      // Only production's bounded Uint8Array payload is supported. Do not read
      // arbitrary stream-command objects, Blob contents or backing buffers.
      try {
        if (!(args[0] instanceof scope.Uint8Array)) throw new TypeError();
        inputBytes = Reflect.apply(byteLength, args[0], []);
        if (!Number.isSafeInteger(inputBytes) || inputBytes <= 0 || inputBytes > 256 * 1024) throw new RangeError();
      } catch { failures.writeSize++; return Reflect.apply(original, receiver, args); }
    }
    // Bind before a caller's await reaction; never return the child of then().
    const bindResult = (name === 'picker' || name === 'createWritable')
      && !owner.adapter.snapshot().operations[name].observedInFlight;
    const call = bindResult ? function (...actual) {
      const result = Reflect.apply(original, this, actual);
      try {
        Reflect.apply(then, result, [(value) => {
          bind(name === 'picker' ? handles : streams, value, owner,
            name === 'picker' ? scope.FileSystemFileHandle : scope.FileSystemWritableFileStream);
        }, () => {}]);
      } catch { failures.binding++; }
      return result;
    } : original;
    return owner.adapter.invoke(name, call, receiver, args, inputBytes);
  }
  function registerSink(identity) {
    reap();
    if (stopped || identity?.sourceId != null || !identity?.sinkId) { failures.identity++; return null; }
    let adapter;
    try { adapter = createTransferNativeMeasurement(identity, { now: () => scope.performance.now() }); }
    catch { failures.identity++; return null; }
    const ownerIdentity = adapter.snapshot().identity;
    if (slots.some((owner) => owner && Object.keys(ownerIdentity).every((key) => owner.identity[key] === ownerIdentity[key]))) {
      failures.identity++; return null;
    }
    const slot = slots.indexOf(null);
    if (slot < 0) { failures.capacity++; return null; }
    const token = Object.freeze({});
    const owner = { slot, identity: ownerIdentity, live: true, adapter };
    tokens.set(token, owner); slots[slot] = owner;
    peakOwners = Math.max(peakOwners, slots.filter(Boolean).length);
    return token;
  }
  function withSink(token, call) {
    const previous = context, owner = tokens.get(token);
    if (!active(owner)) { failures.context++; context = null; } else context = owner;
    try { return call(); } finally { context = previous; }
  }
  function releaseSink(token) {
    const owner = tokens.get(token);
    if (!owner || !owner.live) return false;
    tokens.delete(token); owner.live = false;
    if (owner.adapter.snapshot().pending) failures.prematureRelease++;
    owner.adapter.seal(); reap(); return true;
  }
  function stop() {
    if (stopped) return;
    stopped = true; context = null;
    scope.removeEventListener('pagehide', stop);
    for (const owner of slots) if (owner?.live) {
      owner.live = false; failures.detachedLive++;
      if (owner.adapter.snapshot().pending) failures.detachedPending++;
      owner.adapter.seal();
    }
    for (const method of methods) if (method.replacement) {
      try {
        const actual = Object.getOwnPropertyDescriptor(method.target, method.name);
        if (actual?.value === method.replacement) Object.defineProperty(method.target, method.name, method.descriptor);
        else if (!actual || Object.keys(method.descriptor).some((key) => actual[key] !== method.descriptor[key])) failures.restore++;
      } catch { failures.restore++; }
    }
    handles = new WeakMap(); streams = new WeakMap(); reap();
  }
  function snapshot() {
    reap();
    const operations = structuredClone(completed), owners = [];
    let pending = 0, valid = Object.values(failures).every((value) => value === 0);
    for (const owner of slots) if (owner) {
      const state = owner.adapter.snapshot(); pending += state.pending; valid &&= state.valid;
      for (const name of OPERATIONS) mergeOperation(operations[name], state.operations[name], state.summary.operations[name]);
      const unknownPending = Object.values(state.operations).filter(operation => operation.current?.settlementObservable === false).length;
      owners.push({ identity: { ...owner.identity }, live: owner.live, pending: state.pending,
        knownPending: state.pending - unknownPending, unknownPending, valid: state.valid });
    }
    function numericValid(value) {
      return typeof value === 'number' ? Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
        : !value || typeof value !== 'object' || Object.values(value).every(numericValid);
    }
    const numericRangeValid = numericValid(operations); valid &&= numericRangeValid;
    if (stopped && pending === 0 && slots.every((owner) => owner === null) && !failures.restore && scope[installationKey] === api) delete scope[installationKey];
    return { scope: 'native save API installation; explicit fixture identity, no FileSave whole-Promise or business exposure',
      installed, stopped, pending, valid, complete: stopped && pending === 0 && valid,
      operations, owners, failures: { ...failures }, peakOwners, releasedOwners, numericRangeValid,
      capacity: { ownerSlots: CAPACITY, operationKeysPerOwner: 7, writeBytesMax: 256 * 1024,
        retainedPayloadBytes: 0, retainedNativeObjects: 0, lineage: 'weak handle/stream keys; retired tombstones clear complete adapters' },
      limitations: 'Native idle cannot prove product idle. Caller must release after whole public operations/cleanup; pending release or detach invalidates. Private pendingNative/cleanupPromise and FileSave whole-Promise unavailable. S115 same-Promise productExposed excluded. Reactions mark originals handled; duration is reaction time. Per-owner peaks are not global/whole-process memory.' };
  }
  const api = { registerSink, withSink, releaseSink, stop, snapshot };
  try {
    Object.defineProperty(scope, installationKey, { configurable: true, value: api });
    methods.forEach((method, i) => {
      const name = OPERATIONS[i];
      method.replacement = function (...args) {
        return invoke(name, method.descriptor.value, this, args,
          name === 'picker' ? context : (name === 'createWritable' || name === 'getFile' ? handles : streams).get(this));
      };
      Object.defineProperty(method.target, method.name, { ...method.descriptor, value: method.replacement });
    });
    scope.addEventListener('pagehide', stop); installed = true;
  } catch (error) { stop(); snapshot(); throw error; }
  return api;
}
