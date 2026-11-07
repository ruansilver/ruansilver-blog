import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { build } from 'esbuild';

// Diagnostic layers use separate RTC owners and direct native file operations.
// Their results are never folded into the complete product's D throughput.
export async function verifyFileV2MeasurementLayers({ source, target, root, diskHash, dialog, setStage,
  sizeBytes, expectedSha256, version }) {
  const result = { sizeBytes, boundary: 'A separate cross-realm ordered DataChannel discards bytes. B direct disk source read plus the matching incremental SHA-256. C direct native GTK writer plus read/hash/close. Diagnostic paths omit product protocol and UI, and do not certify product throughput.' };
  setStage('measurement-layer-a-connect');
  try {
    const offer = await source.evaluate(async () => {
      const pc = new RTCPeerConnection();
      const channel = pc.createDataChannel('measurement-bytes', { ordered: true });
      channel.binaryType = 'arraybuffer'; channel.bufferedAmountLowThreshold = 256 * 1024;
      window.__fileLayerDc = { pc, channel, sentBytes: 0, maxBufferedAmountBytes: 0 };
      await pc.setLocalDescription(await pc.createOffer());
      if (pc.iceGatheringState !== 'complete') await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pc.removeEventListener('icegatheringstatechange', listener); reject(new Error('Diagnostic ICE gathering timed out')); }, 20000);
        const listener = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', listener); resolve(); } };
        pc.addEventListener('icegatheringstatechange', listener); listener();
      });
      return pc.localDescription.toJSON();
    });
    const answer = await target.evaluate(async offer => {
      const pc = new RTCPeerConnection();
      const state = window.__fileLayerDc = { pc, channel: null, receivedBytes: 0, frames: 0, firstAtMs: null, lastAtMs: null };
      pc.addEventListener('datachannel', event => {
        state.channel = event.channel; event.channel.binaryType = 'arraybuffer';
        event.channel.addEventListener('message', event => {
          state.firstAtMs ??= performance.now(); state.lastAtMs = performance.now();
          state.receivedBytes += event.data.byteLength; state.frames++;
        });
      });
      await pc.setRemoteDescription(offer); await pc.setLocalDescription(await pc.createAnswer());
      if (pc.iceGatheringState !== 'complete') await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pc.removeEventListener('icegatheringstatechange', listener); reject(new Error('Diagnostic ICE gathering timed out')); }, 20000);
        const listener = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', listener); resolve(); } };
        pc.addEventListener('icegatheringstatechange', listener); listener();
      });
      return pc.localDescription.toJSON();
    }, offer);
    await source.evaluate(answer => window.__fileLayerDc.pc.setRemoteDescription(answer), answer);
    await Promise.all([source, target].map(page => page.waitForFunction(() => window.__fileLayerDc.channel?.readyState === 'open')));
    setStage('measurement-layer-a-transfer');
    const sending = source.evaluate(async size => {
      const state = window.__fileLayerDc, channel = state.channel;
      const messageLimit = state.pc.sctp?.maxMessageSize;
      if (typeof messageLimit !== 'number' || !(messageLimit > 0)) throw new Error('Invalid diagnostic SCTP message size');
      const frameBytes = Math.floor(Math.min(16384, messageLimit));
      if (frameBytes < 1) throw new Error('Diagnostic SCTP frame has no payload capacity');
      const bytes = new Uint8Array(frameBytes);
      const startedAtMs = performance.now();
      while (state.sentBytes < size) {
        const next = Math.min(frameBytes, size - state.sentBytes);
        if (channel.bufferedAmount + next > 1024 * 1024) {
          await new Promise((resolve, reject) => {
            const cleanup = () => { channel.removeEventListener('bufferedamountlow', ready); channel.removeEventListener('close', closed); channel.removeEventListener('error', closed); };
            const ready = () => {
              if (channel.readyState !== 'open') { closed(); return; }
              if (channel.bufferedAmount + next <= 1024 * 1024) { cleanup(); resolve(); }
            };
            const closed = () => { cleanup(); reject(new Error('Diagnostic channel closed while sending')); };
            channel.addEventListener('bufferedamountlow', ready); channel.addEventListener('close', closed); channel.addEventListener('error', closed); ready();
          });
          continue;
        }
        channel.send(next === frameBytes ? bytes : bytes.subarray(0, next));
        state.sentBytes += next; state.maxBufferedAmountBytes = Math.max(state.maxBufferedAmountBytes, channel.bufferedAmount);
      }
      return { sentBytes: state.sentBytes, enqueueDurationMs: performance.now() - startedAtMs,
        frameBytes, maxBufferedAmountBytes: state.maxBufferedAmountBytes };
    }, sizeBytes);
    const receiving = target.waitForFunction(size => window.__fileLayerDc.receivedBytes === size, sizeBytes, { timeout: 2400000 });
    const [sent] = await Promise.all([sending, receiving]);
    const received = await target.evaluate(() => {
      const { receivedBytes, frames, firstAtMs, lastAtMs } = window.__fileLayerDc;
      return { receivedBytes, frames, firstAtMs, lastAtMs, durationMs: lastAtMs - firstAtMs };
    });
    assert.equal(sent.sentBytes, sizeBytes); assert.equal(received.receivedBytes, sizeBytes); assert.ok(received.durationMs > 0);
    result.A = { ...sent, ...received, megabytesPerSecond: sizeBytes / received.durationMs / 1000,
      clock: 'receiver first through last byte callback, one realm', dataHighWaterBytes: 1024 * 1024,
      boundary: 'Separate native reliable ordered SCTP, <=16KiB frames, discard receiver. No source I/O, file headers, hash, product fairness timer or native writer.' };
    const paths = await Promise.all([source, target].map(page => page.evaluate(() => window.__nativeProduct.rtcPaths())));
    result.A.paths = paths.map(endpoint => ({ ...endpoint,
      peers: endpoint.peers.filter(peer => peer.channels.some(channel => channel.label === 'measurement-bytes')) }));
    for (const endpoint of result.A.paths) assert.equal(endpoint.peers.length, 1, 'identify the independent diagnostic RTC association by channel label');
  } finally {
    await Promise.all([source, target].map(page => page.evaluate(() => {
      window.__fileLayerDc?.channel?.close(); window.__fileLayerDc?.pc.close(); delete window.__fileLayerDc;
    })));
  }
  const hash = await build({ stdin: { contents: version === 1
    ? "import { sha256 } from '@noble/hashes/sha2.js'; window.__fileLayerHash = () => sha256.create();"
    : "import { createSHA256 } from 'hash-wasm'; window.__fileLayerHash = createSHA256;",
    loader: 'js', resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'iife' });
  result.hashImplementation = { module: version === 1 ? '@noble/hashes 2.4.0 sha256' : 'hash-wasm 4.12.0 createSHA256',
    bundleSha256: createHash('sha256').update(hash.outputFiles[0].text).digest('hex') };
  await source.addScriptTag({ content: hash.outputFiles[0].text });
  setStage('measurement-layer-b');
  result.B = await source.evaluate(async () => {
    const file = window.__nativeProduct.layerSource, initStart = performance.now(), hash = await window.__fileLayerHash();
    const initMs = performance.now() - initStart;
    const slice = Blob.prototype.slice, read = Blob.prototype.arrayBuffer;
    const record = { sizeBytes: file.size, initMs, readCount: 0, readSumMs: 0, hashCount: 0, hashSumMs: 0, chunkBytes: 1024 * 1024, hashChunkBytes: 16356 };
    const start = performance.now();
    try {
      for (let offset = 0; offset < file.size; offset += record.chunkBytes) {
        const blob = Reflect.apply(slice, file, [offset, Math.min(file.size, offset + record.chunkBytes)]);
        const started = performance.now(), buffer = await Reflect.apply(read, blob, []);
        record.readSumMs += performance.now() - started; record.readCount++;
        const bytes = new Uint8Array(buffer), hashStart = performance.now();
        for (let index = 0; index < bytes.length; index += record.hashChunkBytes) {
          hash.update(bytes.subarray(index, index + record.hashChunkBytes)); record.hashCount++;
        }
        record.hashSumMs += performance.now() - hashStart;
      }
      const digestStart = performance.now();
      record.sha256 = [...hash.digest('binary')].map(byte => byte.toString(16).padStart(2, '0')).join('');
      record.digestMs = performance.now() - digestStart; record.durationMs = performance.now() - start;
      return record;
    } finally { hash.destroy?.(); }
  });
  assert.equal(result.B.sizeBytes, sizeBytes); assert.equal(result.B.sha256, expectedSha256);
  result.B.megabytesPerSecond = sizeBytes / result.B.durationMs / 1000;
  result.B.boundary = 'Direct original Blob reads from the same disk-backed File, bounded 1MiB read and sequential <=16356B updates of the matching SHA. No DataChannel or destination writer. Source cache was already exercised by D. Initialization is separate.';
  const targetPath = path.join(root, 'layer-c-native.bin');
  setStage('measurement-layer-c-picker');
  await source.evaluate(() => {
    const state = window.__nativeProduct;
    const button = document.createElement('button'); button.id = 'file-measurement-layer-save'; button.textContent = '保存分层量测文件';
    button.style.cssText = 'position:fixed;top:12px;left:12px;z-index:100000';
    button.addEventListener('click', event => {
      state.layerActivation = { trusted: event.isTrusted, active: navigator.userActivation.isActive };
      const picker = state.layerPicker({ suggestedName: 'layer-c-native.bin' }); // Native call remains in the trusted click.
      state.layerWork = (async () => {
        const handle = await picker, initStart = performance.now(), hash = await window.__fileLayerHash();
        const initMs = performance.now() - initStart;
        const stream = await handle.createWritable({ keepExistingData: false });
        state.layerStreams.add(stream);
        const file = state.layerSource;
        const slice = Blob.prototype.slice, read = Blob.prototype.arrayBuffer;
        const record = { sizeBytes: file.size, initMs, writeCount: 0, writeBytes: 0, maxWriteBytes: 0,
          activation: state.layerActivation, nativeHandle: handle instanceof FileSystemFileHandle,
          nativeStream: stream instanceof FileSystemWritableFileStream,
          readSumMs: 0, hashSumMs: 0, writeSumMs: 0, closeMs: null, getFileMs: null, chunkBytes: 256 * 1024, hashChunkBytes: 16356 };
        const startedAtMs = performance.now();
        let closed = false;
        try {
          for (let offset = 0; offset < file.size; offset += record.chunkBytes) {
            const blob = Reflect.apply(slice, file, [offset, Math.min(file.size, offset + record.chunkBytes)]);
            const readStart = performance.now(), buffer = await Reflect.apply(read, blob, []);
            record.readSumMs += performance.now() - readStart;
            const bytes = new Uint8Array(buffer), hashStart = performance.now();
            for (let index = 0; index < bytes.length; index += record.hashChunkBytes) hash.update(bytes.subarray(index, index + record.hashChunkBytes));
            record.hashSumMs += performance.now() - hashStart;
            const writeStart = performance.now(); await stream.write(bytes);
            record.writeSumMs += performance.now() - writeStart; record.writeCount++;
            record.writeBytes += bytes.byteLength; record.maxWriteBytes = Math.max(record.maxWriteBytes, bytes.byteLength);
          }
          const digestStart = performance.now();
          record.sha256 = [...hash.digest('binary')].map(byte => byte.toString(16).padStart(2, '0')).join('');
          record.digestMs = performance.now() - digestStart;
          const closeStart = performance.now(); await stream.close();
          record.closeMs = performance.now() - closeStart; closed = true; state.layerStreams.delete(stream);
          const getFileStart = performance.now(); record.finalSizeBytes = (await handle.getFile()).size;
          record.getFileMs = performance.now() - getFileStart; record.durationMs = performance.now() - startedAtMs;
          state.layerResult = record;
        } finally {
          hash.destroy?.();
          if (!closed) { await stream.abort(); state.layerStreams.delete(stream); }
        }
      })().catch(error => { state.layerError = { name: error.name, message: error.message }; });
    });
    document.body.append(button);
  });
  await source.bringToFront();
  await source.locator('#file-measurement-layer-save').click();
  await dialog('save', targetPath, 'layer-c-picker.png');
  setStage('measurement-layer-c-transfer');
  await source.waitForFunction(() => window.__nativeProduct.layerResult || window.__nativeProduct.layerError, undefined, { timeout: 2400000 });
  result.C = await source.evaluate(() => ({ ...window.__nativeProduct.layerResult, error: window.__nativeProduct.layerError ?? null }));
  assert.equal(result.C.error, null); assert.equal(result.C.writeBytes, sizeBytes); assert.equal(result.C.finalSizeBytes, sizeBytes);
  assert.deepEqual(result.C.activation, { trusted: true, active: true });
  assert.equal(result.C.nativeHandle, true); assert.equal(result.C.nativeStream, true);
  assert.equal(result.C.sha256, expectedSha256);
  result.C.host = await diskHash(targetPath); assert.equal(result.C.host.sha256, expectedSha256); assert.equal(result.C.host.sizeBytes, sizeBytes);
  result.C.megabytesPerSecond = sizeBytes / result.C.durationMs / 1000;
  result.C.targetPath = targetPath;
  result.C.boundary = 'Direct original GTK picker and native 256KiB writes, same source disk File and matching incremental SHA, native close/getFile and independent host SHA. Serial direct API path has no RTC or application file protocol. Initialization is separate.';
  await source.evaluate(() => {
    document.querySelector('#file-measurement-layer-save').remove();
    delete window.__fileLayerHash; delete window.__nativeProduct.layerWork;
  });
  return result;
}
