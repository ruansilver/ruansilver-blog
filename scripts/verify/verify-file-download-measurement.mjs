import assert from 'node:assert/strict';
import { encodeFileChunk, encodeFileControl } from '../../src/lib/transfer/file-protocol.ts';
import { observeFileDownloadMeasurement } from './transfer-file-download-measurement.mjs';

// Synthetic native boundaries test the passive observer's capacity and arithmetic;
// only the separate real Chrome product run can certify RTC/download behavior.
class Channel extends EventTarget {
  label = 'transfer-file-v1'; protocol = 'transfer-file-v1'; bufferedAmount = 0; readyState = 'open';
  send() {}
}
globalThis.window = Object.assign(new EventTarget(), {
  RTCPeerConnection: class extends EventTarget { createDataChannel() { return new Channel(); } },
  WebSocket: class extends EventTarget {},
});
globalThis.document = Object.assign(new EventTarget(), { querySelector: () => null, querySelectorAll: () => [] });
observeFileDownloadMeasurement({ expectedVersion: 3 });
const channel = new window.RTCPeerConnection().createDataChannel();
channel.send(encodeFileControl({ type: 'file-hello', version: 3 }));
const transferId = '12345678-1234-4234-8234-123456789abc';
const control = frame => channel.send(encodeFileControl({ version: 3, transferId, ...frame }));
control({ type: 'file-offer', name: 'not-retained.bin', mediaType: '', chunkBytes: 16356, sizeBytes: 1000000 });
channel.dispatchEvent(new MessageEvent('message', { data: encodeFileControl({ version: 3, transferId,
  type: 'file-accept', writtenBytes: 0, sendLimitBytes: 4194304 }) }));
const wire = encodeFileChunk(transferId, 0, new Uint8Array(1)), header = new DataView(wire);
for (let index = 0; index < 1000000; index++) { header.setBigUint64(20, BigInt(index)); channel.send(wire); }
channel.dispatchEvent(new MessageEvent('message', { data: encodeFileControl({ version: 3, transferId,
  type: 'file-ack', writtenBytes: 1000000, sendLimitBytes: 1000000 }) }));
control({ type: 'file-window', windowBytes: 8388608 });
control({ type: 'file-end', sizeBytes: 1000000, sha256: 'a'.repeat(64) });
channel.dispatchEvent(new MessageEvent('message', { data: encodeFileControl({ version: 3, transferId,
  type: 'file-delivered', sizeBytes: 1000000, sha256: 'a'.repeat(64) }) }));
const value = window.__downloadMeasurement();
assert.equal(value.invalid, 0); assert.equal(value.overflow, 0); assert.equal(value.unexpectedVersion, 0);
assert.equal(value.transfers[0].sentBytes, 1000000); assert.equal(value.transfers[0].writtenBytes, 1000000);
assert.equal(value.transfers[0].maxOutstandingBytes, 1000000); assert.equal(value.summary.recent.length, 256);
assert.equal(value.transfers[0].controls.sent['file-window'].count, 1);
assert.equal(value.transfers[0].controls.received['file-delivered'].last.sha256, 'a'.repeat(64));
assert.equal(JSON.stringify(value).includes('not-retained.bin'), false);
function scalarsOnly(value) {
  assert.ok(!(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value) && !(value instanceof Blob) && !(value instanceof Promise));
  if (value && typeof value === 'object') Object.values(value).forEach(scalarsOnly);
}
scalarsOnly(value);
for (let index = 0; index < 12; index++) channel.send(encodeFileControl({ version: 3,
  transferId: '12345678-1234-4234-8234-' + index.toString(16).padStart(12, '0'), type: 'file-reject', reason: 'declined' }));
assert.equal(window.__downloadMeasurement().transfers.length, 8); assert.ok(window.__downloadMeasurement().overflow > 0);
for (let index = 0; index < 8; index++) new window.RTCPeerConnection().createDataChannel();
assert.equal(window.__downloadMeasurement().channels.length, 4);
console.log(JSON.stringify({ passed: true, stressFrames: 1000000, recentCapacity: 256, transferCapacity: 8, channelCapacity: 4, overflowIsVisible: true }));
