import { createTransferNativeMeasurement } from './transfer-native-measurement.mjs';

// Verification-only installation. Production authority supplies withSource in a
// later step; this installer cannot infer source/peer ownership from a File.
const OWNER_CAPACITY = 9;
const SELECTION_CAPACITY = 32;
const sourceIdPattern = /^[A-Za-z0-9:_-]{1,128}$/;
const READ_BYTES_MAX = 16356;
const installationKey = Symbol.for('ruansilver.verify.source-measurement');
const sumKeys = ['started', 'settled', 'rejected', 'threw', 'collisions', 'invalidSettles',
  'inputBytes', 'durationCount', 'durationSumMs'];
const freshRead = () => ({ ...Object.fromEntries(sumKeys.map((key) => [key, 0])), maxInputBytes: 0,
  peakInFlight: 0, inFlight: 0, durationMinMs: null, durationMaxMs: null, histogram: new Array(13).fill(0) });
function mergeRead(total, read) {
  for (const key of sumKeys) total[key] += read[key];
  for (let i = 0; i < 13; i++) total.histogram[i] += read.histogram[i];
  total.maxInputBytes = Math.max(total.maxInputBytes, read.maxInputBytes);
  total.peakInFlight = Math.max(total.peakInFlight, read.peakInFlight);
  total.inFlight += read.inFlight;
  for (const key of ['durationMinMs', 'durationMaxMs']) if (read[key] !== null) {
    total[key] = total[key] === null ? read[key] : (key === 'durationMinMs' ? Math.min : Math.max)(total[key], read[key]);
  }
}

export function installTransferSourceMeasurement(scope = globalThis) {
  if (scope[installationKey]) throw new Error('Source measurement already installed');
  const prototype = scope.Blob.prototype;
  const sliceDescriptor = Object.getOwnPropertyDescriptor(prototype, 'slice');
  const readDescriptor = Object.getOwnPropertyDescriptor(prototype, 'arrayBuffer');
  const sizeGetter = Object.getOwnPropertyDescriptor(prototype, 'size')?.get;
  if (typeof sliceDescriptor?.value !== 'function' || !sliceDescriptor.configurable
    || typeof readDescriptor?.value !== 'function' || !readDescriptor.configurable || !sizeGetter) {
    throw new TypeError('Expected configurable native Blob methods');
  }
  const slots = new Array(OWNER_CAPACITY).fill(null);
  const tokens = new WeakMap();
  const authorizations = new Array(SELECTION_CAPACITY).fill(null);
  const authorizationTokens = new WeakMap();
  let provenance = new WeakMap();
  let selected = [];
  let context = null, stopped = false, installed = false, peakOwners = 0, releasedOwners = 0, slices = 0, sliceInvocations = 0, sliceThrew = 0;
  let peakAuthorizations = 0, releasedAuthorizations = 0;
  const failures = Object.fromEntries(['selection', 'identity', 'capacity', 'context', 'stale', 'readSize', 'adapter', 'restore',
    'authorization', 'authorizationCapacity'].map((key) => [key, 0]));
  const completedRead = freshRead();
  const adapterKeys = ['collisions', 'bypassed', 'unsupportedResults', 'observationFailures', 'clockFailures', 'invalidCalls'];
  const completedAdapter = Object.fromEntries(adapterKeys.map((key) => [key, 0]));
  completedAdapter.concurrencyExact = true;
  function mergeAdapter(total, state) {
    for (const key of adapterKeys) total[key] += key in state.operations.read ? state.operations.read[key] : state[key];
    total.concurrencyExact &&= state.operations.read.concurrencyExact;
  }
  function reap() {
    for (let i = 0; i < slots.length; i++) {
      const owner = slots[i];
      if (!owner || owner.live) continue;
      const state = owner.adapter.snapshot();
      if (state.pending) continue;
      if (!state.valid) failures.adapter++;
      mergeRead(completedRead, state.summary.operations.read);
      mergeAdapter(completedAdapter, state);
      // External callers may retain old tokens or slices. Their tombstones must
      // not keep whole historical adapters or native objects alive.
      owner.adapter = null; owner.identity = null;
      slots[i] = null; releasedOwners++;
    }
  }
  function current(owner) { return !stopped && owner?.live && !owner.invalidated && slots[owner.slot] === owner; }
  function select(event) {
    const input = event.target;
    if (!(input instanceof scope.HTMLInputElement) || input.type !== 'file') return;
    selected = [];
    // Read exactly this event input, never a document query or recent filename.
    const files = input.files;
    if (!files || files.length > SELECTION_CAPACITY) { failures.selection++; return; }
    for (const file of files) {
      if (!(file instanceof scope.File)) { selected = []; failures.selection++; return; }
      selected.push(file);
    }
  }
  function withSource(token, call) {
    const previous = context;
    const owner = tokens.get(token);
    if (!current(owner)) { failures.context++; context = null; }
    else context = owner;
    // Synchronous invocation only. Do not await or substitute the returned work.
    try { return call(); } finally { context = previous; }
  }
  function slice(...args) {
    const owner = context;
    const inherited = provenance.get(this);
    const associated = current(owner) && (this === owner.file || inherited === owner);
    if (owner && !associated) failures.context++;
    else if (!owner && (inherited || selected.includes(this))) failures.context++;
    if (associated) sliceInvocations++;
    let result;
    try { result = Reflect.apply(sliceDescriptor.value, this, args); }
    catch (error) { if (associated) sliceThrew++; throw error; }
    if (associated) {
      try { provenance.set(result, owner); slices++; }
      catch { failures.context++; }
    }
    return result;
  }
  function arrayBuffer(...args) {
    const owner = provenance.get(this);
    if (!owner) {
      if (context || selected.includes(this)) failures.context++;
      return Reflect.apply(readDescriptor.value, this, args);
    }
    if (!current(owner)) { failures.stale++; return Reflect.apply(readDescriptor.value, this, args); }
    // A Blob keeps the provenance assigned at its creation. Another synchronous
    // context is an error, never permission to overwrite that provenance.
    if (context && context !== owner) { failures.context++; return Reflect.apply(readDescriptor.value, this, args); }
    let bytes;
    try { bytes = Reflect.apply(sizeGetter, this, []); }
    catch { failures.readSize++; return Reflect.apply(readDescriptor.value, this, args); }
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > READ_BYTES_MAX) {
      failures.readSize++; return Reflect.apply(readDescriptor.value, this, args);
    }
    return owner.adapter.invoke('read', readDescriptor.value, this, args, bytes);
  }
  // Trusted product hooks explicitly assert this exact draft File/sourceId.
  // This path also covers cumulative selections and non-input draft entries.
  // It does not change the default most-recent-change registration rule.
  function authorizeSource(file, sourceId) {
    if (stopped || !(file instanceof scope.File) || typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId)
      || authorizations.some(entry => entry?.sourceId === sourceId)) { failures.authorization++; return null; }
    const slot = authorizations.indexOf(null);
    if (slot < 0) { failures.authorizationCapacity++; return null; }
    const token = Object.freeze({});
    const entry = { slot, token, file, sourceId };
    authorizations[slot] = entry; authorizationTokens.set(token, entry);
    peakAuthorizations = Math.max(peakAuthorizations, authorizations.filter(Boolean).length);
    return token;
  }
  function releaseAuthorization(token) {
    const entry = authorizationTokens.get(token);
    if (!entry) return false;
    authorizationTokens.delete(token); authorizations[entry.slot] = null;
    entry.file = null; entry.sourceId = null; releasedAuthorizations++;
    // Registered transfers independently own their original File until release.
    return true;
  }
  function registerSource(file, identity, authorization) {
    reap();
    let adapter;
    try { adapter = createTransferNativeMeasurement(identity, { now: () => scope.performance.now() }); }
    catch { failures.identity++; return null; }
    // Read caller identity getters once, before checking state or reserving a
    // slot. A getter can synchronously revoke a grant or stop this installation.
    const ownerIdentity = adapter.snapshot().identity;
    const entry = authorizationTokens.get(authorization);
    const permitted = authorization === undefined ? selected.includes(file)
      : entry && entry.file === file && entry.sourceId === ownerIdentity.sourceId;
    if (stopped || !permitted || ownerIdentity.sinkId !== null || !ownerIdentity.sourceId) { failures.identity++; return null; }
    const slot = slots.indexOf(null);
    if (slot < 0) { failures.capacity++; return null; }
    // Duplicate composite owners cannot create two observations for one source.
    const keys = ['realmId', 'memberId', 'peerId', 'transferId', 'sourceId'];
    if (slots.some((owner) => owner
      && keys.every((key) => owner.identity[key] === ownerIdentity[key]))) { failures.identity++; return null; }
    const token = Object.freeze({});
    const owner = { slot, file, adapter, live: true, identity: ownerIdentity };
    tokens.set(token, owner); slots[slot] = owner;
    peakOwners = Math.max(peakOwners, slots.filter(Boolean).length);
    return token;
  }
  function releaseSource(token) {
    const owner = tokens.get(token);
    if (!owner || !owner.live) return false;
    tokens.delete(token);
    owner.live = false; owner.file = null; owner.adapter.seal();
    reap();
    return true;
  }
  // Revoke synchronously without discarding the exact token or native evidence.
  // The product consumer releases only after public and private cleanup settle.
  function invalidateSource(token) {
    const owner = tokens.get(token);
    if (!owner || !owner.live) return false;
    owner.invalidated = true; owner.adapter.seal();
    return true;
  }
  function stop() {
    if (stopped) return;
    stopped = true; context = null; selected = [];
    for (const entry of authorizations) if (entry) releaseAuthorization(entry.token);
    scope.document.removeEventListener('change', select, { capture: true });
    scope.removeEventListener('pagehide', stop);
    for (const owner of slots) if (owner?.live) {
      owner.live = false; owner.file = null; owner.adapter.seal();
    }
    // Respect foreign modifications, but never certify restoration in that case.
    for (const [name, replacement, descriptor] of [['slice', slice, sliceDescriptor], ['arrayBuffer', arrayBuffer, readDescriptor]]) {
      try {
        const actual = Object.getOwnPropertyDescriptor(prototype, name);
        if (actual?.value === replacement) Object.defineProperty(prototype, name, descriptor);
        else if (!actual || Object.keys(descriptor).some((key) => actual[key] !== descriptor[key])) failures.restore++;
      } catch { failures.restore++; }
    }
    provenance = new WeakMap();
    // Keep the guard while pending work exists; stop does not claim native work
    // was cancelled. Snapshot/reinstallation can retire the guard after settle.
    reap();
  }
  function snapshot() {
    reap();
    const read = { ...completedRead, histogram: [...completedRead.histogram] };
    const adapterRead = { ...completedAdapter };
    const owners = [];
    let pending = 0, valid = Object.values(failures).every((count) => count === 0);
    for (const owner of slots) if (owner) {
      const state = owner.adapter.snapshot();
      pending += state.pending; valid &&= state.valid;
      mergeRead(read, state.summary.operations.read);
      mergeAdapter(adapterRead, state);
      const unknownPending = state.operations.read.current?.settlementObservable === false ? 1 : 0;
      owners.push({ identity: { ...owner.identity }, live: owner.live, invalidated: !!owner.invalidated, pending: state.pending,
        knownPending: state.pending - unknownPending, unknownPending,
        valid: state.valid, concurrencyExact: state.operations.read.concurrencyExact });
    }
    const finiteTotals = [...Object.values(read).filter((value) => typeof value === 'number'), ...read.histogram,
      peakAuthorizations, releasedAuthorizations];
    const numericRangeValid = finiteTotals.every((value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER);
    valid &&= numericRangeValid;
    if (stopped && pending === 0 && slots.every((owner) => owner === null) && failures.restore === 0 && scope[installationKey] === api) delete scope[installationKey];
    return { scope: 'native source-read installation; caller-provided identity, no production authority or FileSave exposure',
      installed, stopped, valid, complete: stopped && pending === 0 && valid, pending, selectedFiles: selected.length,
      authorizedSources: authorizations.filter(Boolean).length, peakAuthorizations, releasedAuthorizations,
      owners, peakOwners, releasedOwners, slices, sliceInvocations, sliceThrew, failures: { ...failures },
      read: { ...Object.fromEntries(Object.entries(read).filter(([key]) => key !== 'peakInFlight')),
        perOwnerPeakInFlight: read.peakInFlight }, adapterRead, numericRangeValid,
      capacity: { ownerSlots: OWNER_CAPACITY, selectedFiles: SELECTION_CAPACITY, readBytesMax: READ_BYTES_MAX,
        authorizedSources: SELECTION_CAPACITY,
        retainedPayloadBytes: 0, provenance: 'weak keys only; metadata per externally live slice, no strong Blob or Promise history' },
      limitations: 'Identity and optional File/sourceId authorization are trusted caller assertions. Default registration uses only the latest change. S115 then reactions mark Promise handled; duration is reaction time. S115 productExposed is not used as FileSave exposure. No private owner or whole-process memory measurement.' };
  }
  const api = { authorizeSource, releaseAuthorization, registerSource, withSource, invalidateSource, releaseSource, stop, snapshot };
  // Install transactionally: partial installation must not leave a prototype or
  // listener behind. No timer/await occurs between call and native invocation.
  try {
    Object.defineProperty(scope, installationKey, { configurable: true, value: api });
    Object.defineProperty(prototype, 'slice', { ...sliceDescriptor, value: slice });
    Object.defineProperty(prototype, 'arrayBuffer', { ...readDescriptor, value: arrayBuffer });
    scope.document.addEventListener('change', select, { capture: true });
    scope.addEventListener('pagehide', stop);
    installed = true;
  } catch (error) {
    stop(); snapshot(); throw error;
  }
  return api;
}
