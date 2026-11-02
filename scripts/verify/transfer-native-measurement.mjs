import { createTransferMeasurementSummary } from './transfer-measurement-summary.mjs';

const OPERATIONS = ['picker', 'createWritable', 'read', 'write', 'close', 'getFile', 'abort'];
const TIMED_OPERATIONS = ['read', 'write', 'close', 'getFile'];
const IDENTITY_KEYS = ['realmId', 'memberId', 'peerId', 'transferId', 'sourceId', 'sinkId'];
const idPattern = /^[A-Za-z0-9:_-]{1,128}$/;
const counts = () => ({ started: 0, settled: 0, resolved: 0, rejected: 0, threw: 0 });

// Verification adapter only; it does not install hooks or discover native owners.
// Own one instance per current transfer direction, and release it after seal/idle.
export function createTransferNativeMeasurement(identity, { now = () => performance.now() } = {}) {
  const owner = Object.fromEntries(IDENTITY_KEYS.map((key) => [key, identity?.[key] ?? null]));
  if (IDENTITY_KEYS.slice(0, 4).some((key) => typeof owner[key] !== 'string' || !idPattern.test(owner[key]))
    || ['sourceId', 'sinkId'].some((key) => owner[key] !== null && (typeof owner[key] !== 'string' || !idPattern.test(owner[key])))
    || (owner.sourceId === null) === (owner.sinkId === null) || typeof now !== 'function') {
    throw new TypeError('Expected bounded transfer direction identity and clock');
  }
  Object.freeze(owner);
  const summary = createTransferMeasurementSummary();
  const states = Object.fromEntries(OPERATIONS.map((name) => [name, {
    native: counts(), productExposed: counts(), collisions: 0, bypassed: 0,
    unsupportedResults: 0, observationFailures: 0, peakInFlightLowerBound: 0, current: null,
  }]));
  const promiseThen = Promise.prototype.then;
  let sealed = false, clockFailures = 0, invalidCalls = 0, lastAtMs = 0;
  function time() {
    try {
      const atMs = now();
      if (!Number.isFinite(atMs) || atMs < lastAtMs) throw new RangeError();
      lastAtMs = atMs;
      return atMs;
    } catch { clockFailures++; return lastAtMs; }
  }
  function finish(name, current, outcome) {
    // Called from Promise reactions. Never throw into the otherwise ignored
    // child Promise, and never capture result/reason/receiver/args in this scope.
    const state = states[name];
    try {
      if (state.current !== current) { state.observationFailures++; return; }
      const atMs = time();
      for (const layer of [state.native, state.productExposed]) { layer.settled++; layer[outcome]++; }
      if (current.token && !summary.settleOperation(name, current.token,
        outcome === 'resolved' ? 'resolved' : outcome === 'rejected' ? 'rejected' : 'threw', atMs)) state.observationFailures++;
    } catch { state.observationFailures++; }
    finally { if (state.current === current) state.current = null; }
  }
  function watch(promise, name, current) {
    // All native APIs covered by this adapter return branded Promises. Do not
    // assimilate arbitrary thenables or return the new Promise made by then().
    try {
      Reflect.apply(promiseThen, promise, [() => finish(name, current, 'resolved'), () => finish(name, current, 'rejected')]);
    } catch {
      states[name].unsupportedResults++; states[name].observationFailures++;
      // There is no observable settlement. Mark incomplete rather than counting
      // a synchronous return as a successful asynchronous native operation.
      current.unavailable = true;
    }
  }
  function invoke(name, native, receiver, args, inputBytes = 0) {
    const state = OPERATIONS.includes(name) ? states[name] : null;
    if (!state || !Number.isSafeInteger(inputBytes) || inputBytes < 0) {
      invalidCalls++;
      return Reflect.apply(native, receiver, args);
    }
    if (sealed || state.current) {
      state.bypassed++;
      if (!sealed) { state.collisions++; state.peakInFlightLowerBound = Math.max(2, state.peakInFlightLowerBound); }
      // Do not create more pending callbacks on overflow. Product semantics
      // stay transparent; the measurement is invalid/incomplete and must stop.
      return Reflect.apply(native, receiver, args);
    }
    const atMs = time();
    const current = { atMs, token: TIMED_OPERATIONS.includes(name) ? summary.beginOperation(name, inputBytes, atMs) : null };
    state.current = current; // Before original call, including synchronous reentry.
    state.peakInFlightLowerBound = Math.max(1, state.peakInFlightLowerBound);
    state.native.started++; state.productExposed.started++;
    let result;
    try { result = Reflect.apply(native, receiver, args); }
    catch (error) { finish(name, current, 'threw'); throw error; }
    watch(result, name, current);
    return result;
  }
  function snapshot() {
    const telemetry = summary.snapshot();
    // Individual samples can be valid while their accumulated totals exceed
    // the supported Number range. Never certify those totals as complete.
    const numericRangeValid = Object.values(telemetry.operations).every((operation) =>
      Number.isSafeInteger(operation.inputBytes) && Number.isFinite(operation.durationSumMs)
      && operation.durationSumMs <= Number.MAX_SAFE_INTEGER);
    const operations = Object.fromEntries(OPERATIONS.map((name) => {
      const { current, native, productExposed, ...rest } = states[name];
      return [name, { ...rest, native: { ...native }, productExposed: { ...productExposed },
        observedInFlight: current ? 1 : 0, current: current ? { ...owner, startedAtMs: current.atMs,
          settlementObservable: !current.unavailable } : null,
        concurrencyExact: rest.collisions === 0 && rest.unsupportedResults === 0 && rest.bypassed === 0 }];
    }));
    const pending = Object.values(operations).reduce((sum, operation) => sum + operation.observedInFlight, 0);
    const valid = numericRangeValid && clockFailures === 0 && invalidCalls === 0
      && Object.values(operations).every((operation) => operation.collisions === 0 && operation.bypassed === 0 && operation.observationFailures === 0);
    return { scope: 'unconnected native-operation adapter; no prototype, channel, product or private owner state observed',
      identity: { ...owner }, sealed, pending, valid, complete: sealed && pending === 0 && valid,
      clockFailures, invalidCalls, numericRangeValid, operations, summary: telemetry,
      capacity: { operationKeys: OPERATIONS.length, pendingObservations: OPERATIONS.length, retainedPayloadBytes: 0, retainedNativeObjects: 0 },
      limitations: 'Promise reactions mark originals handled and observe settlement after native work; no unhandledrejection transparency or exact kernel settlement time. Overflow bypasses are unobserved; peaks become lower bounds. Caller must bound live adapter instances.' };
  }
  return { invoke, snapshot, seal() { sealed = true; } };
}
