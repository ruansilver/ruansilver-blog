import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeRtc } from './transfer-rtc-observer.mjs';
import { observeMesh } from './transfer-rtc-mesh-observer.mjs';

const out = path.resolve('output/rtc-observers', `run-${process.pid}`);
await mkdir(out, { recursive: true });
const report = { method: 'Deterministic native-API-shaped observer fixtures only; actual native product RTC smoke runs in rtc/mesh browser suites.', checks: [], passed: true };
const marker = 'private-observer-input-54';
function setup(observe, kind) {
  class Channel extends EventTarget {
    constructor(label, { protocol }) { super(); this.label = label; this.protocol = protocol; this.sent = []; }
    send(data) { this.sent.push(data); }
  }
  globalThis.window = { RTCPeerConnection: class extends EventTarget { createDataChannel(...args) { return new Channel(...args); } }, WebSocket: class extends EventTarget {} };
  observe();
  const state = window[kind === 'mesh' ? '__mesh' : '__rtc'], pc = new window.RTCPeerConnection();
  const file = pc.createDataChannel('transfer-file-v1', { protocol: 'transfer-file-v1' });
  const text = pc.createDataChannel('transfer-text-v1', { protocol: 'transfer-text-v1' });
  const fault = kind === 'mesh' ? state.faults[null] = {} : state;
  return { state, pc, file, text, fault };
}
for (const [kind, observe] of [['rtc', observeRtc], ['mesh', observeMesh]]) {
  for (const [name, work] of [
    ['binary and views/Blob forward unchanged with exact byte lengths', ({ file, state }) => {
      const bytes = new Uint8Array([54, 55, 56]);
      const values = [bytes.buffer, bytes.subarray(1), new Blob([bytes])];
      for (const value of values) file.send(value);
      assert.deepEqual(file.sent, values);
      assert.deepEqual(state.frames.filter((frame) => frame.direction === 'sent').map(({ type, bytes, channelKind }) => ({ type, bytes, channelKind })),
        [3, 2, 3].map((bytes) => ({ type: 'file-binary', bytes, channelKind: 'file' })));
    }],
    ['file payload with text type does not trigger throwText; genuine text still throws', ({ file, text, fault }) => {
      fault.throwText = true;
      const data = JSON.stringify({ type: 'text', sequence: 54, text: marker });
      file.send(data); assert.deepEqual(file.sent, [data]);
      assert.throws(() => text.send(data), { name: 'OperationError' }); assert.equal(text.sent.length, 0);
    }],
    ['file payload with text-ack type does not trigger dropAcks; genuine text ACK still drops', ({ file, text, fault }) => {
      fault.dropAcks = true;
      const data = JSON.stringify({ type: 'text-ack', sequence: 54 });
      file.send(data); text.send(data);
      assert.deepEqual(file.sent, [data]); assert.equal(text.sent.length, 0);
    }],
    ['mismatched label/protocol never inherits text fault or sequence', ({ pc, state, fault }) => {
      fault.throwText = true;
      const mismatched = pc.createDataChannel('transfer-text-v1', { protocol: 'transfer-file-v1' });
      mismatched.send(JSON.stringify({ type: 'text', sequence: 54, text: marker }));
      assert.equal(mismatched.sent.length, 1);
      assert.equal(state.frames.at(-1).channelKind, 'other'); assert.equal(state.frames.at(-1).sequence, null);
    }],
    ['received binary and file controls retain safe metadata only', ({ file, state }) => {
      file.send(JSON.stringify({ type: 'file-offer', name: marker, sequence: 54 }));
      file.dispatchEvent(new MessageEvent('message', { data: new Uint8Array(5).buffer }));
      const received = state.frames.find((frame) => frame.direction === 'received');
      assert.equal(received.type, 'file-binary'); assert.equal(received.bytes, 5); assert.equal(received.trusted, false);
      assert.equal(state.frames[0].sequence, null);
      assert.equal(JSON.stringify(state.frames).includes(marker), false);
      const allowed = ['channelKind', 'channelLabel', 'channelProtocol', 'type', 'sequence', 'bytes', 'atMs', 'direction', 'remoteMemberId', 'trusted', 'outcome'];
      assert.ok(state.frames.every((frame) => Object.keys(frame).every((key) => allowed.includes(key))));
    }],
    ['native text forwarding stays synchronous and original digests settle without retaining source', async ({ text, state }) => {
      const original = `  ${marker} 🌏\nconst value = \`<literal>\`;  `;
      const data = JSON.stringify({ type: 'text', sequence: 54, text: original });
      text.send(data);
      assert.deepEqual(text.sent, [data]);
      text.dispatchEvent(new MessageEvent('message', { data }));
      const frames = state.frames.filter((frame) => frame.type === 'text');
      const deadlineAtMs = Date.now() + 2000;
      while (frames.some((frame) => !frame.textSha256 && !frame.textHashError)) {
        assert.ok(Date.now() < deadlineAtMs, 'Original digests must settle');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(frames.length, 2);
      for (const frame of frames) {
        assert.equal(frame.textBytes, Buffer.byteLength(original));
        assert.equal(frame.textSha256, createHash('sha256').update(JSON.stringify(original)).digest('hex'));
        assert.equal(frame.textHashError, undefined);
      }
      assert.equal(JSON.stringify({ frames: state.frames, attempts: state.attempts }).includes(marker), false);
    }],
    ['JSON text digests distinguish lone surrogates from replacement characters at equal UTF-8 byte budgets', async ({ text, state }) => {
      const originals = ['\ud800', '\ufffd'];
      for (const [index, original] of originals.entries()) text.send(JSON.stringify({ type: 'text', sequence: 54 + index, text: original }));
      assert.equal(text.sent.length, 2);
      const frames = state.frames.filter((frame) => frame.type === 'text');
      const deadlineAtMs = Date.now() + 2000;
      while (frames.some((frame) => !frame.textSha256 && !frame.textHashError)) {
        assert.ok(Date.now() < deadlineAtMs, 'Surrogate digests must settle');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.deepEqual(frames.map((frame) => frame.textBytes), [3, 3]);
      assert.deepEqual(frames.map((frame) => frame.textSha256), originals.map((original) => createHash('sha256').update(JSON.stringify(original)).digest('hex')));
      assert.notEqual(frames[0].textSha256, frames[1].textSha256);
    }],
    ['digest rejection remains observable while native send succeeds synchronously', async ({ text, state }) => {
      const digest = crypto.subtle.digest;
      crypto.subtle.digest = () => Promise.reject(new DOMException('Fixture digest failure', 'OperationError'));
      try {
        const data = JSON.stringify({ type: 'text', sequence: 54, text: marker });
        text.send(data);
        assert.deepEqual(text.sent, [data]);
        const deadlineAtMs = Date.now() + 2000;
        while (!state.frames[0].textHashError) {
          assert.ok(Date.now() < deadlineAtMs, 'Digest rejection must settle');
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(state.frames[0].textHashError, 'OperationError');
        assert.equal(state.frames[0].textSha256, undefined);
        assert.equal(JSON.stringify(state.frames).includes(marker), false);
      } finally { crypto.subtle.digest = digest; }
    }],
    ['invalid text and file strings observed without parse exceptions or payload retention', ({ text, file, state }) => {
      text.send('{'); file.send('{');
      assert.equal(state.frames[0].type, 'non-json'); assert.equal(state.frames[1].type, 'unknown-file');
      assert.equal(text.sent.length, 1); assert.equal(file.sent.length, 1);
    }],
  ]) {
    try { await work(setup(observe, kind)); report.checks.push({ observer: kind, name, passed: true }); }
    catch (error) { report.passed = false; report.checks.push({ observer: kind, name, passed: false, errorName: error.name }); }
  }
}
try {
  const { state, pc } = setup(observeMesh, 'mesh');
  const targetMemberId = '00000000-0000-4000-8000-000000000007';
  const sdp = 'v=0\r\no=- 1234 2 IN IP4 127.0.0.1\r\na=ice-ufrag:fixture-origin\r\n';
  pc.localDescription = { type: 'offer', sdp: `${sdp}a=candidate:fixture\r\n` };
  Object.getPrototypeOf(window.WebSocket.prototype).send = function () {};
  new window.WebSocket().send(JSON.stringify({ type: 'rtc-signal', targetMemberId,
    description: { type: 'offer', sdp } }));
  assert.equal(state.pairs[0].remoteMemberId, targetMemberId);
  assert.deepEqual(state.errors, []);
  report.checks.push({ observer: 'mesh', name: 'local-description-identity-survives-ICE-gathering-before-routed-send', passed: true });
} catch (error) {
  report.passed = false;
  report.checks.push({ observer: 'mesh', name: 'local-description-identity-survives-ICE-gathering-before-routed-send', passed: false, errorName: error.name });
}
delete globalThis.window;
await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
