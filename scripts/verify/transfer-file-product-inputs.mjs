import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

// Read-only page sampling must not grant transient user activation.
export async function createReadOnlyProductEvaluator(context, page) {
  const session = await context.newCDPSession(page);
  return async (fn, argument = null) => {
    const result = await session.send('Runtime.evaluate', {
      expression: `(${fn.toString()})(${JSON.stringify(argument)})`, returnByValue: true, awaitPromise: true, userGesture: false,
    });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
}
export async function waitForProductObservation(predicate, label, timeoutMs = 30000) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) { const value = await predicate(); if (value) return value; await sleep(100); }
  throw new Error('Product queue timed out: ' + label);
}
export function observeProductInputsAndText() {
  window.__queueInputs = []; window.__queueText = [];
  for (const type of ['pointerdown', 'pointerup', 'keydown', 'click']) document.addEventListener(type, event => {
    window.__queueInputs.push({ type, trusted: event.isTrusted, at: performance.now(), active: navigator.userActivation.isActive,
      action: event.target?.closest?.('[data-action]')?.dataset.action });
  }, true);
  const PC = window.RTCPeerConnection;
  const watch = channel => {
    if (channel.label !== 'transfer-text-v1') return;
    const channelId = window.__downloadProbe.channels.indexOf(channel);
    const record = (data, direction) => { if (typeof data === 'string') window.__queueText.push({ ...JSON.parse(data), channelId, direction }); };
    const send = channel.send;
    channel.send = function(data) { const result = Reflect.apply(send, this, [data]); record(data, 'sent'); return result; };
    channel.addEventListener('message', event => record(event.data, 'received'));
  };
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => watch(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); watch(channel); return channel; }
  };
}
