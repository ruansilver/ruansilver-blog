import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { chromium } from 'playwright';
import * as protocol from '../../src/lib/transfer/file-protocol.ts';

const { encodeFileControl, decodeFileControl, decodeLegacyFileOffer, encodeFileChunk, decodeFileChunk,
  createFileIntegrity, FILE_FRAME_BYTES_MAX, FILE_CHUNK_BYTES_MAX: chunkMax,
  FILE_CHUNK_HEADER_BYTES, FILE_CONTROL_BYTES_MAX, FILE_CHUNK_BYTES_MIN,
  FILE_WINDOW_BYTES_MIN, FILE_WINDOW_BYTES_MAX } = protocol;
const transferId = '12345678-1234-4234-8234-123456789abc';
const emptyDigest = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const sizes = [0, 1, 55, 56, 63, 64, 65, chunkMax - 1, chunkMax, chunkMax + 1, 16 * 1024 * 1024];
const pattern = (size, offset = 0) => Uint8Array.from({ length: size }, (_, i) => ((offset + i) * 31 + Math.floor((offset + i) / 251)) & 255);
const offer = { version: 3, type: 'file-offer', transferId, name: 'fixture.bin', sizeBytes: 1,
  mediaType: 'application/octet-stream', chunkBytes: chunkMax };
const results = [];
const samples = [];
let stage = 'start';
let browser, server, port, browserVersion;
let failure;
const out = `output/s165-file-protocol/run-${process.pid}`;
const rejects = (work, name = 'DataError') => assert.throws(work, (error) => error.name === name);
async function check(id, work, method = 'node-direct-production-module') {
  stage = id;
  await work();
  results.push({ id, method, passed: true });
  console.log(`PASS ${id}`);
}
async function hashSample(sizeBytes, partBytes) {
  const integrity = createFileIntegrity(sizeBytes);
  await integrity.ready;
  const oracle = createHash('sha256');
  let maxInputBytes = 0, maxFrameBytes = 0;
  for (let offset = 0; offset < sizeBytes;) {
    const bytes = pattern(Math.min(partBytes, sizeBytes - offset), offset);
    oracle.update(bytes);
    const wire = encodeFileChunk(transferId, offset, bytes);
    const frame = decodeFileChunk(wire);
    assert.equal(frame.transferId, transferId);
    assert.equal(frame.offsetBytes, offset);
    assert.equal(frame.bytes.buffer, wire);
    integrity.update(frame.offsetBytes, frame.bytes);
    maxInputBytes = Math.max(maxInputBytes, bytes.byteLength);
    maxFrameBytes = Math.max(maxFrameBytes, wire.byteLength);
    offset += bytes.byteLength;
  }
  const digest = oracle.digest('hex');
  assert.equal(integrity.finish(digest), digest);
  assert.equal(integrity.processedBytes, sizeBytes);
  assert.equal(integrity.state, 'verified');
  return { sizeBytes, sha256: digest, maxInputBytes, maxFrameBytes };
}
await mkdir(out, { recursive: true });
try {
  await check('integrity-ready-is-void-and-disposal-blocks-late-init', async () => {
    const h = createFileIntegrity(1);
    assert.equal(h.state, 'opening');
    rejects(() => h.update(0, new Uint8Array(1)), 'InvalidStateError');
    rejects(() => h.finish(), 'InvalidStateError');
    assert.equal(await h.ready, undefined); assert.equal(h.state, 'open');
    h.update(0, new Uint8Array([1])); h.finish();
    const disposed = createFileIntegrity(0); disposed.dispose(); disposed.dispose();
    assert.equal(await disposed.ready, undefined); assert.equal(disposed.state, 'disposed');
    rejects(() => disposed.finish(), 'InvalidStateError');
  });
  await check('bounded-integrity-batches-preserve-small-wire-frames', async () => {
    const lengths = [chunkMax, chunkMax + 1, 256 * 1024, 1024 * 1024];
    const totalBytes = lengths.reduce((total, length) => total + length, 0);
    const integrity = createFileIntegrity(totalBytes), oracle = createHash('sha256');
    await integrity.ready;
    let offset = 0;
    for (const length of lengths) {
      const bytes = pattern(length, offset);
      integrity.update(offset, bytes); oracle.update(bytes);
      if (length > chunkMax) rejects(() => encodeFileChunk(transferId, offset, bytes));
      offset += length;
    }
    assert.equal(integrity.processedBytes, totalBytes);
    assert.equal(integrity.finish(), oracle.digest('hex'));
    const bounded = createFileIntegrity(2 * 1024 * 1024);
    await bounded.ready;
    try {
      rejects(() => bounded.update(0, new Uint8Array(1024 * 1024 + 1)));
      for (const invalidOffset of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        rejects(() => bounded.update(invalidOffset, new Uint8Array(1)));
      }
      rejects(() => bounded.update(0, new Uint8Array()));
      const negativeLength = new Uint8Array([1]); Object.defineProperty(negativeLength, 'byteLength', { value: -1 });
      rejects(() => bounded.update(0, negativeLength));
      assert.equal(bounded.processedBytes, 0);
    } finally { bounded.dispose(); }
  });
  await check('all-control-types-roundtrip-frozen', () => {
    for (const frame of [{ version: 3, type: 'file-hello' }, offer, { version: 3, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 },
      { version: 3, type: 'file-ack', transferId, writtenBytes: 1, sendLimitBytes: 1 },
      ...[4, 8, 16, 32].map((mib) => ({ version: 3, type: 'file-window', transferId, windowBytes: mib * 1024 * 1024 })),
      ...['file-end', 'file-delivered'].map((type) => ({ version: 3, type, transferId, sizeBytes: 0, sha256: emptyDigest })),
      ...['declined', 'busy', 'unsupported'].map((reason) => ({ version: 3, type: 'file-reject', transferId, reason })),
      ...['cancelled', 'failed'].map((reason) => ({ version: 3, type: 'file-cancel', transferId, reason }))]) {
      const decoded = decodeFileControl(encodeFileControl(frame));
      assert.deepEqual(decoded, frame); assert.ok(Object.isFrozen(decoded));
    }
  });
  await check('strict-envelope-fields-and-types', () => {
    for (const frame of [null, [], 1, true, {}, { ...offer, type: 'text' }, { ...offer, version: 1 },
      { ...offer, senderId: transferId }, { ...offer, sizeBytes: '1' }, { ...offer, name: null },
      { ...offer, chunkBytes: 0 }, { ...offer, chunkBytes: chunkMax + 1 },
      { version: 3, type: 'file-reject', transferId, reason: 'unknown' },
      { version: 3, type: 'file-cancel', transferId, reason: 'busy' }]) {
      rejects(() => decodeFileControl(JSON.stringify(frame)));
      rejects(() => encodeFileControl(frame));
    }
    for (const key of Object.keys(offer)) {
      const frame = { ...offer }; delete frame[key];
      rejects(() => decodeFileControl(JSON.stringify(frame)));
    }
    for (const text of ['', '{', 'null', '[]']) rejects(() => decodeFileControl(text));
  });
  await check('v3-hello-exact-fields-and-offer-chunk-minimum', () => {
    assert.equal(FILE_CHUNK_BYTES_MIN, 2020);
    assert.equal(FILE_WINDOW_BYTES_MIN, 4 * 1024 * 1024);
    assert.equal(FILE_WINDOW_BYTES_MAX, 32 * 1024 * 1024);
    for (const frame of [{ version: 1, type: 'file-hello' }, { version: 2, type: 'file-hello' },
      { version: 3, type: 'file-hello', transferId }, { version: 3, type: 'file-hello', extra: 0 },
      { type: 'file-hello' }, { version: 3 }, { ...offer, chunkBytes: FILE_CHUNK_BYTES_MIN - 1 }]) {
      rejects(() => encodeFileControl(frame));
      rejects(() => decodeFileControl(JSON.stringify(frame)));
    }
    assert.equal(decodeFileControl(encodeFileControl({ ...offer, chunkBytes: FILE_CHUNK_BYTES_MIN })).chunkBytes, FILE_CHUNK_BYTES_MIN);
  });
  await check('v3-credit-fields-and-window-tiers-strict', () => {
    const accept = { version: 3, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 0 };
    const ack = { version: 3, type: 'file-ack', transferId, writtenBytes: 0, sendLimitBytes: 0 };
    const window = { version: 3, type: 'file-window', transferId, windowBytes: FILE_WINDOW_BYTES_MIN };
    for (const frame of [accept, ack, window]) {
      assert.deepEqual(decodeFileControl(encodeFileControl(frame)), frame);
      for (const key of Object.keys(frame)) {
        const missing = { ...frame }; delete missing[key];
        rejects(() => encodeFileControl(missing));
        rejects(() => decodeFileControl(JSON.stringify(missing)));
      }
      rejects(() => encodeFileControl({ ...frame, extra: true }));
    }
    for (const frame of [{ ...accept, writtenBytes: 1 }, { ...ack, writtenBytes: 2, sendLimitBytes: 1 },
      ...[-1, 0.5, Infinity, NaN, '1', Number.MAX_SAFE_INTEGER + 1].flatMap((sendLimitBytes) => [
        { ...accept, sendLimitBytes }, { ...ack, sendLimitBytes }]),
      ...[0, 1, FILE_WINDOW_BYTES_MIN - 1, 6 * 1024 * 1024, FILE_WINDOW_BYTES_MAX + 1,
        '4194304', Infinity, NaN].map((windowBytes) => ({ ...window, windowBytes }))]) {
      rejects(() => encodeFileControl(frame));
      rejects(() => decodeFileControl(JSON.stringify(frame)));
    }
    const maxAck = { ...ack, writtenBytes: Number.MAX_SAFE_INTEGER, sendLimitBytes: Number.MAX_SAFE_INTEGER };
    assert.deepEqual(decodeFileControl(encodeFileControl(maxAck)), maxAck);
  });
  await check('version-diagnostic-keeps-DataError-and-wire-contract', () => {
    for (const version of [3, 4]) {
      for (const frame of [{ version: 2, type: 'file-hello' }, { version: 3, type: 'file-hello' },
        { version: 4, type: 'file-hello', generation: transferId }]) {
        if (frame.version === version) {
          assert.equal(encodeFileControl(frame), JSON.stringify(frame));
          assert.deepEqual(decodeFileControl(JSON.stringify(frame), version), frame);
        } else assert.throws(() => decodeFileControl(JSON.stringify(frame), version), (error) =>
          error instanceof protocol.FileProtocolVersionError && error instanceof DOMException && error.name === 'DataError');
      }
      for (const frame of [{ version: 2, type: 'file-hello', extra: true }, { version: 5, type: 'file-hello' },
        { version: 4, type: 'file-hello', generation: 'bad' }, { ...offer, version: version === 3 ? 4 : 3 }]) {
        assert.throws(() => decodeFileControl(JSON.stringify(frame), version), (error) =>
          error.name === 'DataError' && !(error instanceof protocol.FileProtocolVersionError));
      }
    }
  });
  await check('legacy-offer-only-identification-without-v1-fallback', () => {
    const legacy = { ...offer, version: 1 };
    for (const chunkBytes of [1, FILE_CHUNK_BYTES_MIN - 1, chunkMax]) {
      const frame = { ...legacy, chunkBytes };
      const decoded = decodeLegacyFileOffer(JSON.stringify(frame));
      assert.deepEqual(decoded, frame); assert.ok(Object.isFrozen(decoded));
      rejects(() => decodeFileControl(JSON.stringify(frame)));
      rejects(() => encodeFileControl(frame));
    }
    for (const frame of [offer, { version: 1, type: 'file-hello' },
      { version: 1, type: 'file-accept', transferId }, { ...legacy, chunkBytes: 0 },
      { ...legacy, chunkBytes: chunkMax + 1 }, { ...legacy, transferId: 'bad' },
      { ...legacy, name: '../x' }, { ...legacy, extra: true }, { ...legacy, sizeBytes: -1 }]) {
      rejects(() => decodeLegacyFileOffer(JSON.stringify(frame)));
    }
    for (const key of Object.keys(legacy)) {
      const frame = { ...legacy }; delete frame[key];
      rejects(() => decodeLegacyFileOffer(JSON.stringify(frame)));
    }
    for (const text of ['', '{', 'null', '[]', '1', ' '.repeat(FILE_CONTROL_BYTES_MAX + 1)]) {
      rejects(() => decodeLegacyFileOffer(text));
    }
    rejects(() => decodeLegacyFileOffer(JSON.stringify({ ...legacy, name: '\"'.repeat(1024) })));
  });
  await check('uuid-version-variant-canonical-identity', () => {
    for (const id of ['', transferId.toUpperCase(), transferId.replace('-4', '-1'), transferId.replace('-8234', '-7234'), `${transferId}x`]) {
      rejects(() => encodeFileControl({ ...offer, transferId: id }));
      rejects(() => encodeFileChunk(id, 0, new Uint8Array(1)));
    }
  });
  await check('safe-integer-sizes-and-no-20gb-cap', async () => {
    for (const sizeBytes of [0, 20_000_000_000, 21_474_836_480, 100_000_000_000, Number.MAX_SAFE_INTEGER]) {
      assert.equal(decodeFileControl(encodeFileControl({ ...offer, sizeBytes })).sizeBytes, sizeBytes);
      const integrity = createFileIntegrity(sizeBytes); integrity.dispose(); assert.equal(integrity.state, 'disposed');
      await integrity.ready; assert.equal(integrity.state, 'disposed');
    }
    for (const sizeBytes of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      rejects(() => encodeFileControl({ ...offer, sizeBytes }));
      rejects(() => createFileIntegrity(sizeBytes), 'RangeError');
    }
    for (const writtenBytes of [-1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
      rejects(() => encodeFileControl({ version: 3, type: 'file-ack', transferId, writtenBytes, sendLimitBytes: Number.MAX_SAFE_INTEGER }));
    }
  });
  await check('utf8-name-media-and-control-wire-limits', () => {
    for (const name of ['x'.repeat(1024), '界'.repeat(341), '📦'.repeat(256)]) {
      assert.equal(decodeFileControl(encodeFileControl({ ...offer, name })).name, name);
    }
    for (const name of ['', 'x'.repeat(1025), '界'.repeat(342), '\ud800', 'x\u0000', '../x', 'a\\b']) {
      rejects(() => encodeFileControl({ ...offer, name }));
    }
    assert.equal(decodeFileControl(encodeFileControl({ ...offer, mediaType: 'a'.repeat(127) })).mediaType.length, 127);
    for (const mediaType of ['a'.repeat(128), 'x\n', '中文']) rejects(() => encodeFileControl({ ...offer, mediaType }));
    const valid = encodeFileControl({ version: 3, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 });
    assert.equal(decodeFileControl(`${' '.repeat(FILE_CONTROL_BYTES_MAX - valid.length)}${valid}`).type, 'file-accept');
    rejects(() => decodeFileControl(`${' '.repeat(FILE_CONTROL_BYTES_MAX - valid.length + 1)}${valid}`));
    rejects(() => decodeFileControl(`"${'界'.repeat(700)}"`));
    rejects(() => encodeFileControl({ ...offer, name: '"'.repeat(1024) }));
  });
  await check('binary-exact-cap-and-independent-backing-buffer', () => {
    const backing = new Uint8Array(chunkMax * 8); backing[17] = 7;
    const wire = encodeFileChunk(transferId, 0, backing.subarray(17, 18)); backing[17] = 9;
    assert.equal(wire.byteLength, FILE_CHUNK_HEADER_BYTES + 1);
    assert.equal(decodeFileChunk(wire).bytes[0], 7);
    const maxWire = encodeFileChunk(transferId, 123, pattern(chunkMax));
    assert.equal(maxWire.byteLength, FILE_FRAME_BYTES_MAX);
    assert.equal(decodeFileChunk(maxWire).bytes.byteLength, chunkMax);
    for (const bytes of [new Uint8Array(0), new Uint8Array(chunkMax + 1), [], new Uint8Array(new SharedArrayBuffer(1))]) {
      rejects(() => encodeFileChunk(transferId, 0, bytes));
    }
  });
  await check('binary-network-endian-layout-independent-fixture', () => {
    const wire = new ArrayBuffer(29);
    new Uint8Array(wire).set([0x52, 0x53, 0x46, 0x31, 0x12, 0x34, 0x56, 0x78,
      0x12, 0x34, 0x42, 0x34, 0x82, 0x34, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc,
      0, 0, 0, 4, 0xa8, 0x17, 0xc8, 0, 0x7f]); // 20,000,000,000 byte offset.
    const decoded = decodeFileChunk(wire);
    assert.equal(decoded.offsetBytes, 20_000_000_000); assert.equal(decoded.transferId, transferId);
    assert.equal(decoded.bytes[0], 0x7f);
    assert.deepEqual(encodeFileChunk(transferId, 20_000_000_000, new Uint8Array([0x7f])), wire);
  });
  await check('binary-resizable-buffer-rejected-before-view', () => {
    const buffer = new ArrayBuffer(29, { maxByteLength: FILE_FRAME_BYTES_MAX * 4 });
    new Uint8Array(buffer).set(new Uint8Array(encodeFileChunk(transferId, 0, new Uint8Array([1]))));
    assert.equal(buffer.resizable, true);
    rejects(() => decodeFileChunk(buffer));
    buffer.resize(FILE_FRAME_BYTES_MAX * 4); rejects(() => decodeFileChunk(buffer));
    buffer.resize(28); rejects(() => decodeFileChunk(buffer));
  });
  await check('binary-malformed-offset-and-size-protections', () => {
    for (const buffer of [new ArrayBuffer(0), new ArrayBuffer(FILE_CHUNK_HEADER_BYTES), new ArrayBuffer(FILE_FRAME_BYTES_MAX + 1), new Uint8Array(29), new Blob(['x'])]) {
      rejects(() => decodeFileChunk(buffer));
    }
    for (const offset of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER]) rejects(() => encodeFileChunk(transferId, offset, new Uint8Array(1)));
    assert.equal(decodeFileChunk(encodeFileChunk(transferId, Number.MAX_SAFE_INTEGER - 1, new Uint8Array(1))).offsetBytes, Number.MAX_SAFE_INTEGER - 1);
    for (const mutate of [(v) => v.setUint32(0, 1), (v) => v.setUint8(10, 0x12), (v) => v.setUint8(12, 0x72),
      (v) => v.setBigUint64(20, 2n ** 53n), (v) => v.setBigUint64(20, BigInt(Number.MAX_SAFE_INTEGER))]) {
      const wire = encodeFileChunk(transferId, 0, new Uint8Array(1)); mutate(new DataView(wire));
      rejects(() => decodeFileChunk(wire));
    }
  });
  await check('published-sha256-vectors', async () => {
    const empty = createFileIntegrity(0); await empty.ready; assert.equal(empty.finish(), emptyDigest);
    const h = createFileIntegrity(3); await h.ready; h.update(0, new TextEncoder().encode('abc'));
    assert.equal(h.finish(), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  for (const size of sizes) {
    await check(`independent-oracle-size-${size}`, async () => { samples.push(await hashSample(size, chunkMax)); });
  }
  await check('partition-independence-and-reused-input', async () => {
    const first = await hashSample(chunkMax * 3 + 17, chunkMax);
    assert.equal((await hashSample(first.sizeBytes, 1)).sha256, first.sha256);
    assert.equal((await hashSample(first.sizeBytes, 63)).sha256, first.sha256);
    for (const sizeBytes of [1, 3, 63, 65]) {
      const h = createFileIntegrity(sizeBytes), bytes = pattern(sizeBytes);
      await h.ready;
      const expected = createHash('sha256').update(bytes).digest('hex');
      h.update(0, bytes); bytes.fill(9); assert.equal(h.finish(), expected);
    }
  });
  await check('integrity-contiguous-length-and-invalid-input-no-mutation', async () => {
    const h = createFileIntegrity(2);
    await h.ready;
    for (const [offset, bytes] of [[1, new Uint8Array(1)], [0, new Uint8Array(3)], [0, new Uint8Array(0)],
      [0, new Uint8Array(chunkMax + 1)], [0, new Uint8Array(new SharedArrayBuffer(1))]]) {
      rejects(() => h.update(offset, bytes)); assert.equal(h.processedBytes, 0); assert.equal(h.state, 'open');
    }
    rejects(() => h.finish(), 'InvalidStateError');
    h.update(0, new Uint8Array([1])); rejects(() => h.update(0, new Uint8Array([1])));
    h.update(1, new Uint8Array([2]));
    rejects(() => h.finish('x')); assert.equal(h.state, 'open');
    assert.equal(h.finish(), createHash('sha256').update(new Uint8Array([1, 2])).digest('hex'));
  });
  await check('digest-mismatch-is-terminal-and-no-late-update', async () => {
    const h = createFileIntegrity(0); await h.ready; rejects(() => h.finish('0'.repeat(64)));
    assert.equal(h.state, 'failed'); rejects(() => h.finish(), 'InvalidStateError');
    rejects(() => h.update(0, new Uint8Array(1)), 'InvalidStateError'); h.dispose(); assert.equal(h.state, 'failed');
    for (const verified of [false, true]) {
      const done = createFileIntegrity(0); await done.ready; done.finish(verified ? emptyDigest : undefined);
      rejects(() => done.finish(), 'InvalidStateError'); rejects(() => done.update(0, new Uint8Array(1)), 'InvalidStateError');
      done.dispose(); assert.equal(done.state, verified ? 'verified' : 'finalized');
    }
    const disposed = createFileIntegrity(1); disposed.dispose(); disposed.dispose();
    await disposed.ready; assert.equal(disposed.state, 'disposed');
    rejects(() => disposed.update(0, new Uint8Array(1)), 'InvalidStateError'); rejects(() => disposed.finish(), 'InvalidStateError');
  });
  await check('strict-end-and-delivered-digest-control', () => {
    for (const sha256 of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 0]) {
      for (const type of ['file-end', 'file-delivered']) {
        rejects(() => encodeFileControl({ version: 3, type, transferId, sizeBytes: 0, sha256 }));
      }
    }
    for (const type of ['file-saved', 'file-committed']) {
      rejects(() => encodeFileControl({ version: 3, type, transferId, sizeBytes: 0, sha256: emptyDigest }));
    }
    for (const version of [1, 2]) rejects(() => decodeFileControl(JSON.stringify({ ...offer, version })));
  });

  const source = await readFile(new URL('../../src/lib/transfer/file-protocol.ts', import.meta.url), 'utf8');
  const loadedPaths = new Set();
  server = createServer(async (req, res) => {
    const path = req.url;
    try {
      if (path === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<!doctype html><title>File protocol module verification</title><script type="importmap">{"imports":{"hash-wasm":"/hash-wasm.js"}}</script>');
      } else if (path === '/protocol.js') {
        res.setHeader('Content-Type', 'text/javascript'); res.end(stripTypeScriptTypes(source));
      } else if (path === '/hash-wasm.js') {
        const file = await readFile(new URL('../../node_modules/hash-wasm/dist/index.esm.js', import.meta.url));
        loadedPaths.add(path); res.setHeader('Content-Type', 'text/javascript'); res.end(file);
      } else { res.statusCode = 404; res.end(); }
    } catch { res.statusCode = 500; res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); port = server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  browserVersion = browser.version();
  const context = await browser.newContext(); const page = await context.newPage();
  const pageErrors = []; page.on('pageerror', (error) => pageErrors.push(error.name));
  await page.goto(`http://127.0.0.1:${port}/`);
  for (const expected of samples.filter(({ sizeBytes }) => [0, 1, 55, 56, 63, 64, 65, chunkMax - 1, chunkMax, chunkMax + 1, 16 * 1024 * 1024].includes(sizeBytes))) {
    await check(`browser-real-esm-size-${expected.sizeBytes}`, async () => {
      const actual = await page.evaluate(async ({ sizeBytes, transferId }) => {
        const p = await import('/protocol.js');
        const h = p.createFileIntegrity(sizeBytes); const peer = p.createFileIntegrity(sizeBytes);
        await Promise.all([h.ready, peer.ready]);
        let maxFrameBytes = 0;
        for (let offset = 0; offset < sizeBytes;) {
          const bytes = Uint8Array.from({ length: Math.min(p.FILE_CHUNK_BYTES_MAX, sizeBytes - offset) },
            (_, i) => ((offset + i) * 31 + Math.floor((offset + i) / 251)) & 255);
          h.update(offset, bytes);
          const wire = p.encodeFileChunk(transferId, offset, bytes); const frame = p.decodeFileChunk(wire);
          peer.update(frame.offsetBytes, frame.bytes); maxFrameBytes = Math.max(maxFrameBytes, wire.byteLength);
          offset += bytes.byteLength;
        }
        const digest = h.finish(); const received = peer.finish(digest);
        let lateName;
        try { peer.update(0, new Uint8Array([1])); } catch (error) { lateName = error.name; }
        return { digest, received, state: peer.state, lateName, maxFrameBytes };
      }, { sizeBytes: expected.sizeBytes, transferId });
      assert.equal(actual.digest, expected.sha256); assert.equal(actual.received, expected.sha256);
      assert.equal(actual.state, 'verified'); assert.equal(actual.lateName, 'InvalidStateError');
      assert.equal(actual.maxFrameBytes, expected.maxFrameBytes);
    }, 'system-chrome-native-esm-module-no-rtc-no-sink');
  }
  await check('browser-control-and-malformed-frame-rejection', async () => {
    const observed = await page.evaluate(async ({ offer }) => {
      const p = await import('/protocol.js');
      const decoded = p.decodeFileControl(p.encodeFileControl(offer)); const names = [];
      const wrongDigest = p.createFileIntegrity(0); await wrongDigest.ready;
      for (const run of [() => p.decodeFileChunk(new ArrayBuffer(28)),
        () => p.decodeFileControl(JSON.stringify({ ...offer, senderId: offer.transferId })),
        () => wrongDigest.finish('0'.repeat(64)),
        () => {
          const wire = new ArrayBuffer(29, { maxByteLength: 65536 });
          new Uint8Array(wire).set(new Uint8Array(p.encodeFileChunk(offer.transferId, 0, new Uint8Array([1]))));
          p.decodeFileChunk(wire);
        }]) {
        try { run(); } catch (error) { names.push(error.name); }
      }
      return { sizeBytes: decoded.sizeBytes, frozen: Object.isFrozen(decoded), names };
    }, { offer });
    assert.equal(observed.sizeBytes, 1); assert.ok(observed.frozen); assert.deepEqual(observed.names, ['DataError', 'DataError', 'DataError', 'DataError']);
    assert.deepEqual(pageErrors, []);
    assert.ok(loadedPaths.has('/hash-wasm.js'));
  }, 'system-chrome-native-esm-module-no-rtc-no-sink');
} catch (error) {
  failure = { stage, name: error.name };
  console.error(`FAIL ${stage}: ${error.name}`); process.exitCode = 1;
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  let portClosed = true;
  if (port) portClosed = await new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.on('connect', () => { socket.destroy(); resolve(false); }); socket.on('error', () => resolve(true));
  });
  await writeFile(`${out}/report.json`, JSON.stringify({ baseline: '6c5069dd2bd019a7b64afe02adb41fbf2e321663', protocolVersion: 3,
    results, samples, failure, browserVersion, dependencyVersion: '4.12.0',
    resources: { browserConnected: browser?.isConnected() ?? false, port, portClosed },
    boundaries: { rtc: false, product: false, nativeSave: false, totalApplicationMemoryMeasured: false } }, null, 2));
  console.log(`Report: ${out}/report.json`);
  if (!portClosed || browser?.isConnected()) process.exitCode = 1;
}
