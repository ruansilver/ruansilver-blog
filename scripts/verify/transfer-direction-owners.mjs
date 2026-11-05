const CAPACITY = 9;
const ID_KEYS = ['realmId', 'memberId', 'peerId', 'transferId', 'sourceId', 'sinkId', 'generation'];
const BINDING_KEYS = ['peer', 'pc', 'channel', 'transfer'];
const OPERATIONS = ['read', 'open', 'write', 'close', 'abort', 'transferCleanup', 'saveCleanup'];
const ID = /^[A-Za-z0-9:_-]{1,128}$/;
const counts = () => ({ calls: 0, unique: 0, repeated: 0, resolved: 0, rejected: 0, threw: 0 });
const object = value => value !== null && ['object', 'function'].includes(typeof value);

// Verification-only lifecycle core. The caller asserts exact product identity,
// reserves BEFORE acquiring lower tokens, and supplies the original cleanup
// Promises. S138 connects these assertions to the product and native adapters.
export function createTransferDirectionOwners({ onFailure = () => {} } = {}) {
  if (typeof onFailure !== 'function') throw new TypeError('Expected owned teardown callback');
  const then = Promise.prototype.then;
  const slots = new Array(CAPACITY).fill(null), tokens = new WeakMap();
  const completed = Object.fromEntries(OPERATIONS.map(name => [name, counts()]));
  const failures = Object.fromEntries(['identity', 'capacity', 'stale', 'binding', 'operation', 'collision',
    'unsupported', 'observation', 'rejection', 'cleanup', 'unknown', 'lowerRelease', 'teardown', 'numeric'].map(name => [name, 0]));
  let stopped = false, admissionClosed = false, notified = false;
  let reservations = 0, invalidations = 0, released = 0, tombstones = 0, peakOwners = 0, blockedReleases = 0;

  function fail(name, owner) {
    failures[name]++;
    admissionClosed = true;
    if (owner) owner.unknown = true;
    // Seal admission before external code can synchronously reenter.
    if (!notified) {
      notified = true;
      try { onFailure(); } catch { failures.teardown++; }
    }
  }
  const present = owner => owner && !owner.tombstone && slots[owner.slot] === owner;
  function match(token, binding) {
    const owner = tokens.get(token);
    if (!present(owner)) { fail('stale'); return null; }
    try {
      const values = BINDING_KEYS.map(key => binding?.[key]);
      const generation = binding?.generation;
      if (values.some((value, index) => value !== owner.binding[BINDING_KEYS[index]])
        || generation !== owner.identity.generation) { fail('binding', owner); return null; }
    } catch { fail('binding', owner); return null; }
    // Caller getters may have synchronously retired/released this owner.
    if (!present(owner)) { fail('stale'); return null; }
    return owner;
  }
  function reserve(identity, binding) {
    let values, references;
    try {
      values = Object.fromEntries(ID_KEYS.map(key => [key, identity?.[key] ?? null]));
      references = Object.fromEntries(BINDING_KEYS.map(key => [key, binding?.[key]]));
      if (binding?.generation !== values.generation
        || ID_KEYS.filter(key => !['sourceId', 'sinkId'].includes(key)).some(key => typeof values[key] !== 'string' || !ID.test(values[key]))
        || ['sourceId', 'sinkId'].some(key => values[key] !== null && (typeof values[key] !== 'string' || !ID.test(values[key])))
        || (values.sourceId === null) === (values.sinkId === null)
        || BINDING_KEYS.some(key => !object(references[key]))) { fail('identity'); return null; }
    } catch { fail('identity'); return null; }
    if (stopped || admissionClosed) return null;
    if (slots.some(owner => owner && (ID_KEYS.every(key => owner.identity[key] === values[key])
      || (!owner.tombstone && owner.binding.transfer === references.transfer)))) {
      fail('identity'); return null;
    }
    const slot = slots.indexOf(null);
    if (slot < 0) { fail('capacity'); return null; }
    const token = Object.freeze({});
    const owner = { slot, identity: values, binding: references, live: true, unknown: false, sink: null,
      seen: new WeakMap(), releasing: false, checking: false, states: Object.fromEntries(OPERATIONS.map(name => [name,
        { ...counts(), current: null, calling: 0, attempted: false }])) };
    slots[slot] = owner; tokens.set(token, owner); reservations++;
    peakOwners = Math.max(peakOwners, slots.filter(Boolean).length);
    return token;
  }
  function invalidate(token) {
    const owner = tokens.get(token);
    if (!present(owner)) return false;
    if (owner.live) { owner.live = false; invalidations++; }
    return true;
  }
  function markUnknown(token, binding) {
    const owner = match(token, binding);
    if (!owner) return false;
    fail('unknown', owner); invalidate(token); return true;
  }
  function settle(owner, name, current, outcome, value) {
    try {
      const state = owner.states?.[name];
      if (!present(owner) || state.current !== current) { fail('observation', present(owner) ? owner : null); return; }
      state.current = null; state[outcome]++;
      if (name === 'open' && outcome === 'resolved') {
        if (!object(value) || owner.sink) fail('observation', owner);
        else owner.sink = value;
      }
      if (outcome === 'rejected') fail(name.endsWith('Cleanup') ? 'cleanup' : 'rejection', owner);
    } catch { fail('observation', owner); }
  }
  // These reactions capture only a fixed owner/operation record. In particular,
  // they do not retain the original Promise, call, arguments or rejection.
  function observe(owner, name, current, promise) {
    const state = owner.states[name];
    const bit = 1 << OPERATIONS.indexOf(name);
    const previous = object(promise) ? owner.seen.get(promise) ?? 0 : 0;
    if (previous & bit) {
      if (!current.observing && state.current === current) state.current = null;
      state.repeated++;
      return;
    }
    // Real FileSave.abort returns its private cleanupPromise. Both boundaries
    // must be observed independently, even though their original is identical.
    const cleanupAlias = (1 << OPERATIONS.indexOf('abort')) | (1 << OPERATIONS.indexOf('saveCleanup'));
    if (previous && ((previous | bit) & ~cleanupAlias)) {
      if (!current.observing) state.current = null;
      fail('collision', owner); return;
    }
    if (current.observing || ((name === 'open' || name.endsWith('Cleanup')) && state.unique)) {
      if (!current.observing) state.current = null;
      fail('collision', owner); return;
    }
    if (object(promise)) owner.seen.set(promise, previous | bit);
    current.observing = true; state.unique++;
    try {
      Reflect.apply(then, promise, [
        value => settle(owner, name, current, 'resolved', name === 'open' ? value : undefined),
        () => settle(owner, name, current, 'rejected'),
      ]);
    } catch {
      state.current = null; fail('unsupported', owner);
    }
  }
  function invoke(token, binding, name, call) {
    let owner = match(token, binding), state = null, current = null;
    let reservedHere = false;
    if (!['read', 'open', 'write', 'close', 'abort'].includes(name)) { fail('operation', owner); owner = null; }
    if (owner && ((name === 'read') !== (owner.identity.sourceId !== null))) { fail('operation', owner); owner = null; }
    if (owner && (!owner.live || stopped) && name !== 'abort') { fail('stale', owner); owner = null; }
    if (owner) {
      state = owner.states[name]; state.calls++; state.attempted = true;
      reservedHere = !state.current;
      current = state.current ?? { observing: false };
      state.current = current; state.calling++;
    }
    let result;
    try { result = call(); }
    catch (error) {
      if (state) {
        state.threw++;
        if (reservedHere && !current.observing) state.current = null;
      }
      throw error;
    }
    finally { if (state) state.calling--; }
    if (owner) {
      try { observe(owner, name, current, result); }
      catch { fail('observation', owner); }
    }
    return result;
  }
  function observeCleanup(token, binding, kind, promise) {
    const owner = match(token, binding);
    const name = kind === 'transfer' ? 'transferCleanup' : kind === 'save' ? 'saveCleanup' : null;
    if (!name) { fail('operation', owner); return promise; }
    if (!owner) return promise;
    const state = owner.states[name]; state.calls++; state.attempted = true;
    const current = state.current ?? { observing: false };
    state.current = current;
    try { observe(owner, name, current, promise); }
    catch { fail('observation', owner); }
    return promise;
  }
  function readiness(owner) {
    if (owner.checking) return false;
    const pending = OPERATIONS.filter(name => owner.states[name].current || owner.states[name].calling).length;
    const transfer = owner.states.transferCleanup, save = owner.states.saveCleanup;
    if (owner.live || pending || !transfer.attempted) return false;
    if (!owner.unknown && transfer.resolved !== 1) return false;
    if (owner.sink) {
      let saved = false;
      owner.checking = true;
      try { saved = owner.sink.state === 'saved' && owner.states.close.resolved > 0; }
      catch { fail('observation', owner); }
      finally { owner.checking = false; }
      if (!saved && (!save.attempted || (!owner.unknown && save.resolved !== 1))) return false;
    }
    // The original state getter can reenter. Recheck every operation after it.
    return !owner.live && !OPERATIONS.some(name => owner.states[name].current || owner.states[name].calling);
  }
  function release(token, binding, releaseLower) {
    const owner = match(token, binding);
    if (!owner) return false;
    if (owner.releasing || !readiness(owner)) { blockedReleases++; return false; }
    // The trusted adapter must check its native/delay state and release its
    // exact lower tokens here. A zero lower pending count alone is insufficient.
    owner.releasing = true;
    let lowerReleased = false;
    try { lowerReleased = releaseLower() === true; }
    catch { fail('lowerRelease', owner); }
    owner.releasing = false;
    if (!lowerReleased || !readiness(owner)) { blockedReleases++; return false; }
    for (const name of OPERATIONS) for (const key of Object.keys(completed[name])) completed[name][key] += owner.states[name][key];
    const tombstone = owner.unknown ? { identity: { ...owner.identity }, tombstone: true } : null;
    slots[owner.slot] = tombstone; tokens.delete(token);
    owner.binding = null; owner.sink = null; owner.seen = null; owner.states = null;
    if (tombstone) tombstones++; else released++;
    return true;
  }
  function stop() {
    if (stopped) return;
    stopped = true; admissionClosed = true;
    for (const owner of slots) if (owner && !owner.tombstone && owner.live) {
      owner.live = false; invalidations++;
    }
  }
  function snapshot() {
    const operations = structuredClone(completed), owners = [];
    let pending = 0;
    for (const owner of slots) if (owner) {
      if (owner.tombstone) { owners.push({ identity: { ...owner.identity }, tombstone: true }); continue; }
      const pendingNames = OPERATIONS.filter(name => owner.states[name].current || owner.states[name].calling);
      pending += pendingNames.length;
      for (const name of OPERATIONS) for (const key of Object.keys(operations[name])) operations[name][key] += owner.states[name][key];
      owners.push({ identity: { ...owner.identity }, live: owner.live, unknown: owner.unknown,
        pending: pendingNames, saveBound: !!owner.sink,
        transferCleanupObserved: owner.states.transferCleanup.attempted, saveCleanupObserved: owner.states.saveCleanup.attempted });
    }
    const counters = { reservations, invalidations, released, tombstones, peakOwners, blockedReleases };
    const numericRangeValid = [...Object.values(counters), ...Object.values(failures),
      ...Object.values(operations).flatMap(operation => Object.values(operation))].every(value => Number.isSafeInteger(value) && value >= 0);
    if (!numericRangeValid && !failures.numeric) fail('numeric');
    const valid = numericRangeValid && Object.values(failures).every(value => value === 0);
    return { scope: 'Explicit caller lifecycle core; product authority and lower native completion are caller assertions',
      stopped, admissionClosed, valid, complete: stopped && valid && owners.length === 0,
      pending, owners, operations, counters, failures: { ...failures }, numericRangeValid,
      capacity: { directionsIncludingRetiredAndUnknown: CAPACITY, operationSlotsPerDirection: OPERATIONS.length,
        retainedPayloadBytes: 0, promiseHistory: 'weak keys only; fixed current scalar records' },
      limitations: 'No product identity discovery or native installation. Caller reserves before lower registration, supplies both original private cleanup Promises when present, propagates lower unknown/invalid, and confirms full lower release. Saved needs observed public close and the original sink state. Promise reactions mark handled. No timing, saved/ACK or total-memory certification.' };
  }
  return { reserve, invoke, observeCleanup, invalidate, markUnknown, release, stop, snapshot };
}
