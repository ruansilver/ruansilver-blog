import { createTransferAckScheduler } from './transfer-ack-scheduler.mjs';

const ID_KEYS = ['realmId', 'memberId', 'peerId', 'transferId'];
const DESCRIPTOR_KEYS = ['value', 'writable', 'enumerable', 'configurable', 'get', 'set'];

// The bridge operation runs once in its original stack. Only an independent
// original channel method and the scheduler's bounded ACK can reach a timer.
export function createTransferProductAckMeasurement(envelope, { delayMs = 0, now,
  setTimer = (callback, ms) => setTimeout(callback, ms), clearTimer = handle => clearTimeout(handle),
  onChange = () => {} } = {}) {
  const identity = envelope.identity, binding = envelope.binding;
  const channel = binding.channel;
  const failures = { installation: 0, restore: 0, collision: 0, observer: 0 };
  const actual = { invoked: 0, succeeded: 0, threw: 0 };
  let invoking = false, inFlight = 0, notifying = false;
  function current(owner, candidate, writtenBytes) {
    const matches = () => ID_KEYS.every(key => owner[key] === identity[key])
      && envelope.identity === identity && envelope.binding === binding
      && identity.generation === binding.generation && candidate === channel
      && binding.peer.pc === binding.pc && binding.peer.fileChannel === channel
      && binding.peer.id === identity.peerId && binding.transfer.offer.transferId === identity.transferId
      && binding.transfer.direction === 'receive' && binding.transfer.live
      && binding.transfer.state === 'transferring' && binding.transfer.writtenBytes === writtenBytes
      && !envelope.signal.aborted && !envelope.mountSignal.aborted && channel.readyState === 'open';
    return matches() && envelope.current() && matches();
  }
  function notify() {
    if (notifying) return;
    notifying = true;
    try { onChange(); } catch { failures.observer++; scheduler.invalidate(); }
    finally { notifying = false; }
  }
  const scheduler = createTransferAckScheduler(identity, channel, { delayMs, now, isCurrent: current,
    setTimer(callback, ms) {
      return setTimer(() => { try { callback(); } finally { notify(); } }, ms);
    }, clearTimer });
  function nativeBoundary(original) {
    return function (...args) {
      inFlight++;
      try {
        // The clock and host hooks can reenter after the scheduler's probe.
        if (delayMs && (scheduler.snapshot().closed || !current(identity, this, JSON.parse(args[0]).writtenBytes)
          || scheduler.snapshot().closed)) {
          throw new Error('ACK authority changed before native invocation');
        }
        actual.invoked++;
        try { const result = Reflect.apply(original, this, args); actual.succeeded++; return result; }
        catch (error) { actual.threw++; throw error; }
      } finally {
        inFlight--;
      }
    };
  }
  function invoke(wire, call) {
    if (invoking) { failures.collision++; scheduler.invalidate(); return call(); }
    invoking = true;
    let descriptor, wrapper = null, installed = false;
    try {
      try {
        descriptor = Object.getOwnPropertyDescriptor(channel, 'send');
        const original = channel.send;
        if (typeof original !== 'function' || (descriptor && (!descriptor.configurable || descriptor.value !== original))) {
          throw new TypeError('Expected configurable channel send method');
        }
        const native = nativeBoundary(original);
        wrapper = function (...args) {
          if (args.length !== 1 || args[0] !== wire) return Reflect.apply(original, this, args);
          return scheduler.send(native, this, args);
        };
        Object.defineProperty(channel, 'send', { configurable: true, writable: true,
          enumerable: descriptor?.enumerable ?? false, value: wrapper });
        installed = true;
      } catch { failures.installation++; scheduler.invalidate(); }
      return call();
    } finally {
      if (wrapper) {
        try {
          const current = Object.getOwnPropertyDescriptor(channel, 'send');
          if (current?.value === wrapper) {
            if (descriptor) Object.defineProperty(channel, 'send', descriptor);
            else if (!delete channel.send) throw new Error('Channel send shadow could not be removed');
            const restored = Object.getOwnPropertyDescriptor(channel, 'send');
            if (descriptor ? DESCRIPTOR_KEYS.some(key => restored?.[key] !== descriptor[key])
              : restored !== undefined) throw new Error('Channel send restoration could not be verified');
          } else if (installed || (descriptor ? DESCRIPTOR_KEYS.some(key => current?.[key] !== descriptor[key])
            : current !== undefined)) throw new Error('Channel send wrapper changed');
        } catch { failures.restore++; scheduler.invalidate(); }
      }
      invoking = false;
      notify();
    }
  }
  function invalidate() { scheduler.invalidate(); notify(); }
  function snapshot() {
    const state = scheduler.snapshot();
    const numericRangeValid = [...Object.values(actual), ...Object.values(failures)]
      .every(value => Number.isSafeInteger(value) && value >= 0);
    const valid = numericRangeValid && state.valid && Object.values(failures).every(value => value === 0);
    return { scheduler: state, actual: { ...actual }, failures: { ...failures }, numericRangeValid, valid,
      busy: invoking || inFlight > 0, complete: valid && state.complete && !invoking && !inFlight,
      capacity: { schedulers: 1, timers: 1, retainedPayloadBytes: 0, bridgeClosuresInTimer: 0 } };
  }
  return { invoke, invalidate, snapshot };
}
