import { createTransferProductAuthority } from './transfer-product-authority.mjs';
import { createTransferDirectionOwners } from './transfer-direction-owners.mjs';
import { installTransferSourceMeasurement } from './transfer-source-measurement.mjs';
import { installTransferFileSaveDelay } from './transfer-file-save-delay.mjs';
import { createFileAckLedger } from './transfer-ack-ledger.mjs';
import { transferMeasurementFrame } from './transfer-measurement-summary.mjs';
import { createTransferProductTextMeasurement } from './transfer-product-text-measurement.mjs';
import { createTransferProductAckMeasurement } from './transfer-product-ack-measurement.mjs';

const KEY = Symbol.for('ruansilver.verify.product-measurement');
const ID_KEYS = ['realmId', 'memberId', 'peerId', 'transferId', 'sourceId', 'sinkId'];
const sameIdentity = (entry, owner) => ID_KEYS.every(key => entry.identity[key] === owner.authority.identity[key]);

// Installed only in explicit instrumented verification builds. All identities
// originate in the authority bridge. The lower modules retain their own timing
// and native/public semantics, while one reservation covers either direction.
export function installTransferProductMeasurement(scope = globalThis, { realmId, delayMs = 0, ackDelayMs = 0,
  now, setTimer, clearTimer, onFailure = () => {} } = {}) {
  if (scope[KEY]) throw new Error('Product measurement already installed');
  if (typeof onFailure !== 'function') throw new TypeError('Expected failure observer');
  if (!Number.isSafeInteger(ackDelayMs) || ackDelayMs < 0 || ackDelayMs > 2147483647) throw new TypeError('Expected bounded ACK delay');
  const then = scope.Promise.prototype.then;
  const slots = new Array(9).fill(null), tokens = new WeakMap(), signals = new WeakMap();
  // S122, S130, S127 and S125 each register one pagehide listener. The outer
  // listener owns shutdown so those layers cannot reap evidence prematurely.
  const deferredListeners = new Array(4).fill(null);
  const failures = Object.fromEntries(['installation', 'observer', 'binding', 'lower', 'restore',
    'teardown', 'continuation', 'unsupported', 'numeric', 'ack'].map(key => [key, 0]));
  const counts = { reserved: 0, released: 0, sourceRegistered: 0, sinkRegistered: 0,
    bound: 0, writeContinuations: 0, finishContinuations: 0, teardownRequests: 0, teardownCalls: 0,
    ackObserved: 0, ackAccepted: 0, unmatchedAcks: 0, staleAcks: 0, ackCalls: 0, ackNativeSucceeded: 0, ackNativeFailed: 0,
    savedCalls: 0, savedNativeSucceeded: 0, savedNativeFailed: 0 };
  const fileAckTotals = { closedDirections: 0, invalidDirections: 0,
    counts: { nativeSucceeded: 0, nativeFailed: 0, sentPayloadBytes: 0, acknowledged: 0,
      acknowledgedPayloadBytes: 0, released: 0 },
    nonAck: Object.fromEntries(['timeout', 'cancelled', 'error', 'peer-invalid', 'terminal', 'invalidated'].map(key => [key, 0])),
    feedback: { count: 0, unavailable: 0, sumMs: 0, minMs: null, maxMs: null, histogram: new Array(13).fill(0) } };
  const clock = now ?? (() => scope.performance.now());
  const schedule = setTimer ?? ((callback, ms) => Reflect.apply(scope.setTimeout, scope, [callback, ms]));
  const cancelTimer = clearTimer ?? (handle => Reflect.apply(scope.clearTimeout, scope, [handle]));
  const ackTotals = { closedDirections: 0, invalidDirections: 0, uncertainTimers: 0, restorationFailures: 0,
    scheduled: 0, invoked: 0, succeeded: 0, threw: 0,
    calls: 0, rejected: 0, nativeInvoked: 0, nativeSucceeded: 0, nativeThrew: 0,
    invalidated: 0, elapsedCount: 0, elapsedSumMs: 0, elapsedMaxMs: 0, overshootSumMs: 0, overshootMaxMs: 0 };
  const ackFailures = { scheduler: Object.fromEntries(['collision', 'frame', 'authority', 'clock', 'timer',
    'early', 'native', 'cleanup', 'closed'].map(key => [key, 0])),
    method: { installation: 0, restore: 0, collision: 0, observer: 0 } };
  let source = null, save = null, authority = null, core = null, text = null;
  let installing = true, stopping = false, restored = false, draining = false, failed = false;
  let teardown = null, teardownRequested = false, teardownCalled = false, teardownPending = false;
  let teardownReason = 'leave';

  function requestTeardown() {
    if (!teardownRequested) { teardownRequested = true; counts.teardownRequests++; }
    if (!teardown || teardownCalled) return;
    teardownCalled = true; counts.teardownCalls++;
    teardownPending = true;
    try {
      const result = teardownReason === 'pagehide' ? teardown('pagehide') : teardown();
      if (result !== undefined) {
        Reflect.apply(then, result, [() => { teardownPending = false; drain(); },
          () => { teardownPending = false; fail('teardown'); drain(); }]);
      } else { teardownPending = false; drain(); }
    } catch { teardownPending = false; fail('teardown'); }
  }
  function fail(kind) {
    failures[kind]++;
    if (!failed) {
      failed = true; stopping = true;
      // Stop admission before user callbacks or owned teardown can reenter.
      core?.stop(); authority?.stop();
      for (const owner of slots) if (owner) invalidate(owner);
      try { onFailure(); } catch { failures.observer++; }
    }
    requestTeardown();
  }
  function invalidate(owner, reason = 'invalidated') {
    owner.invalidated = true;
    owner.ackReleaseReason ??= reason;
    owner.invalidating++;
    try {
      if (owner.ack && !owner.ackInvalidated) { owner.ackInvalidated = true; owner.ack.invalidate(); }
      if (owner.fileAck && !owner.sending) owner.fileAck.release(owner.ackReleaseReason);
      core.invalidate(owner.token);
      if (owner.lowerToken) {
        if (owner.authority.identity.sourceId !== null) source.invalidateSource(owner.lowerToken);
        else save.invalidateSink(owner.lowerToken);
      }
    } finally { owner.invalidating--; }
  }
  function markUnknown(owner) {
    if (owner.unknown) return;
    owner.unknown = true;
    core.markUnknown(owner.token, owner.authority.binding);
  }
  function lowerStates() {
    const sources = source?.snapshot(), saves = save?.snapshot();
    for (const owner of slots) if (owner && (owner.lowerToken || owner.lowerReleased)) {
      const state = owner.authority.identity.sourceId !== null ? sources : saves;
      const exact = state.owners.find(entry => sameIdentity(entry, owner));
      if (!state.valid || (!exact && !owner.lowerReleased) || exact?.unknown || exact?.tombstone || exact?.valid === false
        || exact?.concurrencyExact === false) markUnknown(owner);
    }
    return { sources, saves };
  }
  function watch(owner, name, promise) {
    // At most one drain reaction per operation, including collision/stale calls.
    // Weak history alone would still allow unbounded concurrent reactions.
    if (!promise || !['object', 'function'].includes(typeof promise)) { markUnknown(owner); fail('unsupported'); return; }
    const seen = owner.watched.get(promise) ?? 0;
    const bit = 1 << ['read', 'open', 'write', 'close', 'abort', 'transfer', 'save'].indexOf(name);
    if ((seen & bit) || owner.watching[name]) return;
    owner.watched.set(promise, seen | bit); owner.watching[name] = true;
    const settled = () => { owner.watching[name] = false; drain(); };
    try { Reflect.apply(then, promise, [settled, settled]); }
    catch { owner.watching[name] = false; markUnknown(owner); fail('unsupported'); }
  }
  function restoreAbort(owner) {
    if (!owner.abortMethod) return true;
    const { sink, descriptor, wrapper } = owner.abortMethod;
    try {
      const actual = Object.getOwnPropertyDescriptor(sink, 'abort');
      if (actual?.value !== wrapper) { markUnknown(owner); fail('restore'); return false; }
      Object.defineProperty(sink, 'abort', descriptor);
      owner.abortMethod = null;
      return true;
    } catch { markUnknown(owner); fail('restore'); return false; }
  }
  function releaseLower(owner, states) {
    if (owner.lowerReleased) return true;
    const isSource = owner.authority.identity.sourceId !== null;
    const state = isSource ? states.sources : states.saves;
    const exact = state.owners.find(entry => sameIdentity(entry, owner));
    if (!exact || !owner.lowerToken || !exact.live) return false;
    if (isSource && exact.pending !== exact.knownPending + exact.unknownPending) { markUnknown(owner); return false; }
    if (!isSource) {
      const publicOwner = state.public.owners.find(entry => sameIdentity(entry, owner));
      const nativeOwner = state.public.native.owners.find(entry => sameIdentity(entry, owner));
      if (!publicOwner || !nativeOwner || publicOwner.pending !== exact.pendingPublic
        || nativeOwner.knownPending !== exact.knownNativePending || nativeOwner.unknownPending !== exact.unknownNativePending) {
        markUnknown(owner); return false;
      }
    }
    if (isSource ? exact.knownPending !== 0 : (exact.pendingDelay !== 0 && !exact.unknownNative)
      || exact.pendingPublic !== 0 || exact.knownNativePending !== 0) return false;
    if (!isSource && (exact.generation !== owner.authority.identity.generation || !restoreAbort(owner))) return false;
    // This is an exact live lower owner, an exact token, and an actual successful
    // lower release. Invalid evidence has already reached the unified tombstone.
    const released = isSource ? source.releaseSource(owner.lowerToken) : save.releaseSink(owner.lowerToken);
    if (released !== true) { markUnknown(owner); fail('lower'); return false; }
    owner.lowerToken = null;
    const after = (isSource ? source : save).snapshot();
    const retained = after.owners.find(entry => sameIdentity(entry, owner));
    if (retained && !retained.tombstone && !(isSource && !retained.live && retained.knownPending === 0 && retained.unknownPending > 0)) {
      markUnknown(owner); fail('lower'); return false;
    }
    owner.lowerReleased = true;
    return true;
  }
  function finishStop() {
    if (!stopping || installing || restored || teardownPending || slots.some(Boolean) || text?.snapshot().current.length
      || (teardownRequested && !teardownCalled && !failures.installation)) return;
    // Reverse installation order. Unknown core tombstones remain permanently
    // invalid even when all known lower references can be discarded.
    for (const layer of [save, source]) {
      try { layer?.stop(); } catch { fail('restore'); }
    }
    try { scope.removeEventListener('pagehide', stop); } catch { fail('restore'); }
    if (deferredListeners.some(Boolean)) fail('restore');
    const states = lowerStates();
    restored = failures.restore === 0 && !deferredListeners.some(Boolean)
      && (!states.sources || states.sources.failures.restore === 0)
      && (!states.saves || (states.saves.failures.restore === 0 && states.saves.failures.lowerStop === 0
        && states.saves.restoration.delayLayerRemoved && states.saves.public.failures.restore === 0
        && states.saves.public.failures.nativeStop === 0 && states.saves.public.native.failures.restore === 0));
    if (restored && !failures.teardown && core?.snapshot().complete
      && states.sources?.complete && states.saves?.complete && scope[KEY] === api) delete scope[KEY];
  }
  function drain() {
    if (draining || installing) return;
    draining = true;
    try {
      const states = lowerStates();
      for (const owner of slots) if (owner) {
        if (owner.sending || owner.invalidating) continue;
        const ack = owner.ack?.snapshot();
        if (ack && !ack.valid) { markUnknown(owner); if (!failures.ack) fail('ack'); }
        if (ack && (ack.busy || ack.scheduler.pending)) continue;
        const binding = owner.authority.binding;
        const ledger = owner.fileAck?.snapshot();
        if (ledger && (!ledger.closed || ledger.pending || ledger.capacity.retainedChannelReferences)) continue;
        if (!core.release(owner.token, binding, () => releaseLower(owner, states))) continue;
        if (ack) {
          ackTotals.closedDirections++;
          if (!ack.valid) ackTotals.invalidDirections++;
          if (ack.scheduler.timerUncertain) ackTotals.uncertainTimers++;
          ackTotals.restorationFailures += ack.failures.restore;
          for (const key of Object.keys(ackFailures.scheduler)) ackFailures.scheduler[key] += ack.scheduler.failures[key];
          for (const key of Object.keys(ackFailures.method)) ackFailures.method[key] += ack.failures[key];
          const sample = ack.scheduler.counts;
          for (const key of Object.keys(sample).filter(key => !['elapsedMaxMs', 'overshootMaxMs'].includes(key))) ackTotals[key] += sample[key];
          for (const key of ['elapsedMaxMs', 'overshootMaxMs']) ackTotals[key] = Math.max(ackTotals[key], sample[key]);
          for (const key of ['invoked', 'succeeded', 'threw']) ackTotals[key] += ack.actual[key];
          owner.ack = null;
        }
        if (ledger) {
          fileAckTotals.closedDirections++;
          if (!ledger.valid) fileAckTotals.invalidDirections++;
          for (const key of Object.keys(fileAckTotals.counts)) fileAckTotals.counts[key] += ledger.counts[key];
          for (const key of Object.keys(fileAckTotals.nonAck)) fileAckTotals.nonAck[key] += ledger.nonAck[key];
          const total = fileAckTotals.feedback, sample = ledger.feedback;
          total.count += sample.count; total.unavailable += sample.unavailable; total.sumMs += sample.sumMs;
          if (sample.count) {
            total.minMs = Math.min(total.minMs ?? sample.minMs, sample.minMs);
            total.maxMs = Math.max(total.maxMs ?? sample.maxMs, sample.maxMs);
          }
          sample.histogram.forEach((value, index) => { total.histogram[index] += value; });
          owner.fileAck = null;
        }
        // The bridge clears the envelope. It must be the last release.
        if (!authority.release(owner.authority.token)) { fail('lower'); continue; }
        signals.delete(owner.signal); tokens.delete(owner.authority.token);
        slots[owner.slot] = null; counts.released++;
        owner.authority = null; owner.sink = null; owner.stream = null; owner.handle = null;
        owner.signal = null; owner.watched = null; owner.abortMethod = null;
      }
      finishStop();
    } catch { fail('observer'); }
    finally { draining = false; }
  }
  function reserve(envelope) {
    const token = core.reserve(envelope.identity, envelope.binding);
    if (!token) { fail('lower'); return; }
    const slot = slots.indexOf(null);
    const owner = { slot, token, authority: envelope, lowerToken: null, signal: envelope.signal,
      sink: null, stream: null, handle: null, saveKey: null, abortMethod: null,
      watched: new WeakMap(), watching: {}, unknown: false, invalidated: false, invalidating: 0, lowerReleased: false,
      writeContinuations: 0, finishContinuations: 0, fileAck: null, sending: false,
      ackReleaseReason: null, observedAckBytes: null, ack: null, ackInvalidated: false };
    slots[slot] = owner; tokens.set(envelope.token, owner); signals.set(envelope.signal, owner); counts.reserved++;
    if (envelope.identity.sourceId !== null) {
      owner.fileAck = createFileAckLedger(envelope.identity, envelope.binding.channel,
        { sizeBytes: envelope.binding.transfer.offer.sizeBytes, now: clock });
      const grant = source.authorizeSource(envelope.file, envelope.identity.sourceId);
      if (!grant) { markUnknown(owner); fail('lower'); return; }
      try { owner.lowerToken = source.registerSource(envelope.file, envelope.identity, grant); }
      finally { if (!source.releaseAuthorization(grant)) fail('lower'); }
      counts.sourceRegistered++;
    } else {
      owner.ack = createTransferProductAckMeasurement(envelope, { delayMs: ackDelayMs, now: clock,
        setTimer: schedule, clearTimer: cancelTimer, onChange() {
          const state = owner.ack?.snapshot();
          if (state && !state.valid) {
            markUnknown(owner);
            if (state.failures.restore && !failures.restore) fail('restore');
            if (!failures.ack) fail('ack');
          }
          drain();
        } });
      owner.lowerToken = save.registerSink(envelope.identity); counts.sinkRegistered++;
    }
    if (!owner.lowerToken) { markUnknown(owner); fail('lower'); }
    if (owner.invalidated || failed || stopping) invalidate(owner);
  }
  function bindSave(owner, sink) {
    if (owner.sink !== sink || !owner.saveKey || !owner.handle || !owner.stream) { markUnknown(owner); fail('binding'); return; }
    // Cancellation before fulfillment permanently closes this generation. The
    // original signal cleanup still owns the late stream, with no delayed write.
    if (!owner.invalidated && !save.bindWrite(owner.lowerToken, sink, owner.stream, owner.authority.identity.generation)) {
      markUnknown(owner); fail('binding'); return;
    }
    const descriptor = Object.getOwnPropertyDescriptor(sink, 'abort');
    if (typeof descriptor?.value !== 'function' || !descriptor.configurable) { markUnknown(owner); fail('binding'); return; }
    const wrapper = function (...args) {
      invalidate(owner);
      const result = core.invoke(owner.token, owner.authority.binding, 'abort', () => Reflect.apply(descriptor.value, this, args));
      watch(owner, 'abort', result); return result;
    };
    owner.abortMethod = { sink, descriptor, wrapper };
    Object.defineProperty(sink, 'abort', { ...descriptor, value: wrapper });
    if (!owner.invalidated) counts.bound++;
  }
  function onEvent(name, context, envelope) {
    try {
      text?.event(name, context, envelope);
      if (name === 'transfer-created' && envelope) { reserve(envelope); return; }
      const owner = envelope ? tokens.get(envelope.token) : signals.get(context.signal);
      if (name === 'file-receive' && typeof context.data === 'string' && context.data.length <= 2048
        && transferMeasurementFrame(context.channel, context.data).type === 'file-ack') {
        counts.ackObserved++;
        if (!owner) { counts.unmatchedAcks++; return; }
        if (owner.invalidated || !envelope.current()) { counts.staleAcks++; return; }
        const t = envelope.binding.transfer;
        if (!owner.fileAck || t.direction !== 'send'
          || t.state !== 'transferring' || !t.waiter || owner.sending
          || transferMeasurementFrame(context.channel, context.data).writtenBytes !== t.expectedAck) { fail('continuation'); return; }
        if (!owner.fileAck.recordAck(envelope.identity, context.channel, context.data)) { fail('continuation'); return; }
        owner.observedAckBytes = owner.fileAck.snapshot().acknowledgedBytes;
      }
      if (!owner) return;
      if (name === 'file-ack-accepted') {
        if (!owner.fileAck || owner.invalidated || owner.observedAckBytes !== context.writtenBytes
          || context.writtenBytes !== envelope.binding.transfer.writtenBytes) { fail('continuation'); return; }
        owner.observedAckBytes = null; counts.ackAccepted++;
      }
      if (name === 'direction-invalidated') invalidate(owner,
        ['timeout', 'cancelled', 'error', 'terminal'].includes(context.reason) ? context.reason
          : context.reason.startsWith('peer') || context.reason.startsWith('channel') ? 'peer-invalid' : 'invalidated');
      if (name === 'save-abort' || name === 'save-failure') invalidate(owner);
      if (name === 'save-created') {
        if (owner.saveKey || owner.authority.identity.sinkId === null) { markUnknown(owner); fail('binding'); return; }
        owner.saveKey = context.save; owner.handle = context.handle; owner.stream = context.stream;
      }
      if (name === 'save-owned') {
        if (owner.saveKey !== context.save || owner.handle !== context.handle || owner.stream !== context.stream || owner.sink) {
          markUnknown(owner); fail('binding'); return;
        }
        owner.sink = context.sink;
      }
      if (name === 'transfer-cleanup' || name === 'save-cleanup') {
        core.observeCleanup(owner.token, owner.authority.binding, name === 'transfer-cleanup' ? 'transfer' : 'save', context.promise);
        watch(owner, name === 'transfer-cleanup' ? 'transfer' : 'save', context.promise);
      }
      if (name === 'write-continuation' || name === 'finish-continuation') {
        if (owner.invalidated || owner.sink !== context.sink || !owner.authority.current()) { markUnknown(owner); fail('continuation'); return; }
        const key = name === 'write-continuation' ? 'writeContinuations' : 'finishContinuations';
        owner[key]++; counts[key]++;
      }
    } catch { fail('observer'); }
  }
  function onInvoke(name, context, call, envelope) {
    if (name === 'text-send' || name === 'ui-text-submit') {
      try { return text.invoke(name, context, call, envelope); }
      finally { drain(); }
    }
    const owner = envelope && tokens.get(envelope.token);
    if (!owner) {
      if (name === 'file-send' && transferMeasurementFrame(context.channel, context.data).type === 'file-chunk') fail('binding');
      return call();
    }
    if (name === 'file-send') return sendFile(owner, context, call);
    const operation = { 'source-read': 'read', 'save-open': 'open', 'save-write': 'write', 'save-close': 'close' }[name];
    if (!operation) return call();
    const result = core.invoke(owner.token, envelope.binding, operation, () => {
      if (name === 'source-read') return source.withSource(owner.lowerToken, call);
      if (name === 'save-open') {
        const promise = save.observeOpen(owner.lowerToken, call);
        // S127 and S130 installed their fulfillment reactions first. This one
        // binds exact native lineage before file-session's acquisition reaction.
        try { Reflect.apply(then, promise, [sink => { try { bindSave(owner, sink); } catch { markUnknown(owner); fail('binding'); } }, () => {}]); }
        catch { markUnknown(owner); fail('unsupported'); }
        return promise;
      }
      return call();
    });
    lowerStates(); watch(owner, operation, result); return result;
  }
  function sendFile(owner, context, call) {
    const frame = transferMeasurementFrame(context.channel, context.data);
    const chunk = frame.type === 'file-chunk', ack = frame.type === 'file-ack', saved = frame.type === 'file-saved';
    if (!chunk && !ack && !saved) return call();
    if (owner.sending) { fail('continuation'); return call(); }
    const envelope = owner.authority, t = envelope.binding.transfer;
    if (owner.invalidated || !envelope.current() || (chunk ? !owner.fileAck : t.direction !== 'receive')
      || (ack && (frame.writtenBytes !== t.writtenBytes || !owner.writeContinuations))
      || (saved && !owner.finishContinuations)) { fail('continuation'); return call(); }
    owner.sending = true;
    let nativeSendAtMs = null, succeeded = false;
    if (ack) counts.ackCalls++;
    if (saved) counts.savedCalls++;
    try {
      if (chunk) {
        try { nativeSendAtMs = clock(); } catch { fail('observer'); }
      }
      try { const result = ack ? owner.ack.invoke(context.data, call) : call(); succeeded = true; return result; }
      finally {
        if (chunk && !owner.fileAck.recordSend(envelope.identity, context.channel, context.data,
          { outcome: succeeded ? 'native-send' : 'native-error', nativeSendAtMs })) fail('continuation');
        if (saved) counts[succeeded ? 'savedNativeSucceeded' : 'savedNativeFailed']++;
      }
    } finally {
      owner.sending = false;
      if (owner.ackReleaseReason) owner.fileAck?.release(owner.ackReleaseReason);
      drain();
    }
  }
  function setTeardown(call) {
    if (typeof call !== 'function' || teardown) throw new TypeError('Expected one owned root teardown');
    teardown = call;
    if (teardownRequested) requestTeardown();
  }
  function stop(event) {
    if (!stopping) {
      teardownReason = event?.type === 'pagehide' ? 'pagehide' : 'leave';
      stopping = true; core?.stop(); authority?.stop();
      for (const owner of slots) if (owner) invalidate(owner);
      requestTeardown();
    }
    drain();
  }
  function snapshot() {
    drain();
    const states = lowerStates(), directions = core?.snapshot(), graph = authority?.snapshot(), textAcks = text?.snapshot();
    const currentAcks = slots.filter(owner => owner?.fileAck).map(owner => ({
      generation: owner.authority.identity.generation, ledger: owner.fileAck.snapshot() }));
    const ackScheduling = { ...ackTotals, failures: structuredClone(ackFailures), current: slots.filter(owner => owner?.ack).map(owner => ({
      generation: owner.authority.identity.generation, state: owner.ack.snapshot() })) };
    for (const entry of ackScheduling.current) {
      const sample = entry.state.scheduler.counts;
      for (const key of Object.keys(sample).filter(key => !['elapsedMaxMs', 'overshootMaxMs'].includes(key))) ackScheduling[key] += sample[key];
      for (const key of ['elapsedMaxMs', 'overshootMaxMs']) ackScheduling[key] = Math.max(ackScheduling[key], sample[key]);
      for (const key of ['invoked', 'succeeded', 'threw']) ackScheduling[key] += entry.state.actual[key];
      for (const key of Object.keys(ackFailures.scheduler)) ackScheduling.failures.scheduler[key] += entry.state.scheduler.failures[key];
      for (const key of Object.keys(ackFailures.method)) ackScheduling.failures.method[key] += entry.state.failures[key];
    }
    counts.ackNativeSucceeded = ackScheduling.succeeded;
    counts.ackNativeFailed = ackScheduling.threw;
    const numericRangeValid = [...Object.values(counts), fileAckTotals.closedDirections, fileAckTotals.invalidDirections,
      ...Object.values(fileAckTotals.counts), ...Object.values(fileAckTotals.nonAck),
      ...fileAckTotals.feedback.histogram, fileAckTotals.feedback.count, fileAckTotals.feedback.unavailable]
      .every(value => Number.isSafeInteger(value) && value >= 0)
      && Number.isFinite(fileAckTotals.feedback.sumMs) && fileAckTotals.feedback.sumMs <= Number.MAX_SAFE_INTEGER
      && Object.entries(ackScheduling).filter(([key]) => !['current', 'failures'].includes(key))
        .every(([, value]) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER)
      && Object.values(ackScheduling.failures).flatMap(Object.values).every(value => Number.isSafeInteger(value) && value >= 0);
    if (!numericRangeValid && !failures.numeric) fail('numeric');
    const valid = Boolean(numericRangeValid && !failed && Object.values(failures).every(value => value === 0)
      && !fileAckTotals.invalidDirections && currentAcks.every(entry => entry.ledger.valid)
      && textAcks?.valid && directions?.valid && graph?.valid && states.sources?.valid && states.saves?.valid);
    return { stopping, restored, valid,
      complete: stopping && restored && valid && teardownCalled && !teardownPending && directions.complete
        && textAcks.complete && states.sources.complete && states.saves.complete && graph.retained.transfers === 0,
      counts: { ...counts }, failures: { ...failures }, numericRangeValid,
      teardown: { requested: teardownRequested, attached: !!teardown, called: teardownCalled, pending: teardownPending },
      retainedDirections: slots.filter(Boolean).length, deferredPagehideListeners: deferredListeners.filter(Boolean).length,
      pendingDrainReactions: slots.reduce((sum, owner) => sum + (owner ? Object.values(owner.watching).filter(Boolean).length : 0), 0),
      capacity: { directionsIncludingUnknown: 9, drainReactionsPerDirection: 7, deferredPagehideListeners: 4,
        fileLedgers: 9, filePendingPerDirection: 1, retainedHistoricalAckRecords: 0 },
      fileAcks: { ...fileAckTotals, counts: { ...fileAckTotals.counts }, nonAck: { ...fileAckTotals.nonAck },
        feedback: { ...fileAckTotals.feedback, histogram: [...fileAckTotals.feedback.histogram] }, current: currentAcks },
      ackScheduling, textAcks, directions, authority: graph, source: states.sources, save: states.saves,
      limitations: 'Verification-build installation. Promise reactions mark handled and sample settlement. Text feedback uses parsed pending-recipient scope. Nonzero ACKs use an independent original channel method. Real-product text/RTC certification, complete product lifecycle, Chrome tree, total memory and large-file certification remain separate.' };
  }
  const api = { event: (name, context) => authority.event(name, context),
    invoke: (name, context, call) => authority.invoke(name, context, call), setTeardown, stop, snapshot };
  const lowerScope = new Proxy(scope, { get(target, key) {
    if (key === 'addEventListener') return (name, callback, options) => {
      if (name !== 'pagehide') return Reflect.apply(target.addEventListener, target, [name, callback, options]);
      const slot = deferredListeners.indexOf(null);
      if (slot < 0) throw new Error('Too many lower pagehide listeners');
      deferredListeners[slot] = callback;
    };
    if (key === 'removeEventListener') return (name, callback, options) => {
      if (name !== 'pagehide') return Reflect.apply(target.removeEventListener, target, [name, callback, options]);
      const slot = deferredListeners.indexOf(callback);
      if (slot >= 0) deferredListeners[slot] = null;
    };
    return Reflect.get(target, key, target);
  } });
  try {
    Object.defineProperty(scope, KEY, { configurable: true, value: api });
    core = createTransferDirectionOwners({ onFailure: () => fail('lower') });
    authority = createTransferProductAuthority({ realmId, observeText: true, onFailure: () => fail('binding'), onEvent, onInvoke });
    text = createTransferProductTextMeasurement({ now: clock, release: token => authority.releaseText(token), onFailure: () => fail('continuation') });
    scope.addEventListener('pagehide', stop);
    if (stopping) throw new Error('Product measurement stopped during installation');
    source = installTransferSourceMeasurement(lowerScope);
    if (stopping) throw new Error('Product measurement stopped during installation');
    save = installTransferFileSaveDelay(lowerScope, { delayMs, now, setTimer: schedule, clearTimer: cancelTimer });
    if (stopping) throw new Error('Product measurement stopped during installation');
    installing = false;
    return api;
  } catch (error) {
    failures.installation++; installing = false;
    stop();
    // A lower installer owns rollback of its partial transaction. Release our
    // guard only when no acquired layer or deferred listener remains uncertain.
    const lowerGuarded = ['source-measurement', 'file-save-delay', 'save-measurement']
      .some(name => scope[Symbol.for(`ruansilver.verify.${name}`)]);
    if (!slots.some(Boolean) && !deferredListeners.some(Boolean) && !lowerGuarded && !failures.restore && scope[KEY] === api) delete scope[KEY];
    throw error;
  }
}
