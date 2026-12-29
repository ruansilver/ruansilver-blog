import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

// Deterministic production-session boundaries. Channels, source timing and save
// sinks are fixtures. This suite does not claim native RTC, disk or RSS evidence.
const compilationOptions = { stdin: {
  contents: `export * from './src/lib/transfer/file-session.ts';
    export * from './src/lib/transfer/file-protocol.ts';
    export * from './src/lib/transfer/file-save.ts';
    export * from './src/lib/transfer/file-resources.ts';`,
  resolveDir: process.cwd(),
}, bundle: true, write: false, format: 'esm', platform: 'node' };
const compiled = await build(compilationOptions);
const module = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const { decodeFileChunk, encodeFileChunk, FILE_CHUNK_BYTES_MAX, FILE_SAVE_WRITE_BYTES_MAX,
  FILE_BUFFER_BYTES_MAX, FILE_PAGE_PAYLOAD_BYTES_MAX, FILE_INTEGRITY_STATE_BYTES,
  FILE_WINDOW_BYTES_MIN, fileResources } = module;
const batchBytes = FILE_SAVE_WRITE_BYTES_MAX;
const results = [], samples = [], faultSamples = [];
let isolatedModuleCount = 0;
const out = process.env.FILE_WINDOW_OUTPUT || `output/s165-file-window/run-${process.pid}`;
await mkdir(out, { recursive: true });
let stage = 'start';
const realNow = performance.now.bind(performance);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}
function observed(promise) {
  const result = { settled: false, error: null };
  result.done = promise.then(() => { result.settled = true; }, (error) => { result.settled = true; result.error = error; });
  return result;
}
async function until(predicate, label, timeoutMs = 10_000) {
  const deadline = realNow() + timeoutMs;
  while (!predicate()) {
    assert.ok(realNow() < deadline, `Timed out waiting for ${label}`);
    await pause(1);
  }
}
function receiveReservationBytes(capacity, chunkBytes) {
  return FILE_INTEGRITY_STATE_BYTES + 2 * capacity + 3 * batchBytes
    + (Math.ceil(capacity / chunkBytes) + 2) * 64 + 32 * 1024;
}
async function check(name, work) {
  if (process.env.FILE_WINDOW_CASE && !name.includes(process.env.FILE_WINDOW_CASE)) return;
  stage = name;
  const baseline = fileResources.usedBytes;
  try {
    await work();
    assert.equal(fileResources.usedBytes, baseline, `${name} leaked a payload reservation`);
    results.push({ name, passed: true, method: 'production-session-deterministic-channel-source-sink-gates' });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, passed: false, failure: { name: error.name, message: error.message } });
    console.error(`FAIL ${name}: ${error.name} ${error.message}`); process.exitCode = 1;
  }
}
class Channel extends EventTarget {
  readyState = 'connecting'; bufferedBytes = 0; bufferFloor = 0; bufferedAmountLowThreshold = 0;
  get bufferedAmount() { return this.bufferFloor + this.bufferedBytes; }
  set bufferedAmount(value) { this.bufferedBytes = Math.max(0, value - this.bufferFloor); }
  label = 'transfer-file-v1'; protocol = 'transfer-file-v1'; ordered = true;
  maxRetransmits = null; maxPacketLifeTime = null;
  peer = null; scheduled = false; pending = []; controls = [];
  stats = { dataFrames: 0, dataBytes: 0, maxBufferedBytes: 0, operationErrors: 0, retriedSameWire: false, lowEvents: 0 };
  failNextData = false; failedWire = null; duplicateAcks = false; onSend = null; transform = null;
  zeroBufferedError = false; suppressLowEvents = false;
  open() { this.readyState = 'open'; this.dispatchEvent(new Event('open')); }
  low() {
    if (this.suppressLowEvents) return;
    this.stats.lowEvents++; this.dispatchEvent(new Event('bufferedamountlow'));
  }
  inject(data) {
    if (this.readyState !== 'open') return;
    this.dispatchEvent(new MessageEvent('message', { data: typeof data === 'object' && !(data instanceof ArrayBuffer) ? JSON.stringify(data) : data }));
  }
  send(data) {
    assert.equal(this.readyState, 'open');
    if (data instanceof ArrayBuffer && this.failNextData) {
      this.failNextData = false; this.failedWire = data; this.stats.operationErrors++;
      if (!this.zeroBufferedError) {
        this.bufferedAmount = FILE_BUFFER_BYTES_MAX;
        setImmediate(() => {
          if (this.readyState !== 'open') return;
          this.bufferedAmount = 0; this.low();
        });
      }
      throw new DOMException('Injected unqueued send', 'OperationError');
    }
    if (this.transform) data = this.transform(data);
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (typeof data === 'string') this.controls.push(JSON.parse(data));
    else {
      this.stats.dataFrames++; this.stats.dataBytes += data.byteLength - 28;
      if (this.failedWire) { this.stats.retriedSameWire = data === this.failedWire; this.failedWire = null; }
    }
    this.onSend?.(data);
    this.bufferedAmount += bytes;
    this.stats.maxBufferedBytes = Math.max(this.stats.maxBufferedBytes, this.bufferedAmount);
    this.pending.push({ data, bytes });
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      const bufferedBeforeDrain = this.bufferedAmount;
      const pending = this.pending.splice(0);
      for (const entry of pending) {
        this.bufferedAmount = Math.max(0, this.bufferedAmount - entry.bytes);
        if (this.readyState !== 'open') continue;
        this.peer?.inject(entry.data);
        if (this.duplicateAcks && typeof entry.data === 'string' && JSON.parse(entry.data).type === 'file-ack') this.peer?.inject(entry.data);
      }
      if (this.readyState === 'open' && bufferedBeforeDrain > this.bufferedAmountLowThreshold
        && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.low();
    });
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed'; this.pending.length = 0; this.bufferedAmount = 0;
    this.dispatchEvent(new Event('close'));
    const peer = this.peer;
    if (peer?.readyState !== 'closed') setImmediate(() => peer?.close());
  }
}
function endpoint(channel, sessionModule = module, onTransfer = () => {}) {
  const events = [], errors = [];
  const owner = sessionModule.createFileSession('peer', channel, () => 65536, {
    transfer: (event) => { events.push(event); onTransfer(event, owner); }, cleanupError: (error) => errors.push(error),
  });
  return { owner, channel, events, errors };
}
async function fixturePair(work, sessionModule = module) {
  const baseline = sessionModule.fileResources.usedBytes;
  const left = new Channel(), right = new Channel(); left.peer = right; right.peer = left;
  const a = endpoint(left, sessionModule), b = endpoint(right, sessionModule), gates = [], ledger = new Map();
  const pair = { a, b, ledger, gate() { const gate = deferred(); gates.push(gate); return gate; } };
  const trace = (data) => {
    if (typeof data === 'string') {
      const frame = JSON.parse(data);
      if (frame.type === 'file-offer') ledger.set(frame.transferId, { size: frame.sizeBytes, chunk: frame.chunkBytes, sent: 0, written: 0, limit: 0, frames: 0, firstAckFrames: null });
      const state = ledger.get(frame.transferId);
      if (!state || !['file-accept', 'file-ack'].includes(frame.type)) return;
      assert.ok(frame.writtenBytes >= state.written && frame.writtenBytes <= state.sent);
      assert.ok(frame.sendLimitBytes >= state.limit && frame.sendLimitBytes >= state.sent && frame.sendLimitBytes <= state.size);
      if (frame.type === 'file-ack' && state.firstAckFrames === null) state.firstAckFrames = state.frames;
      state.written = frame.writtenBytes; state.limit = frame.sendLimitBytes;
      return;
    }
    const frame = decodeFileChunk(data), state = ledger.get(frame.transferId);
    assert.ok(state, 'Data must follow an offer');
    assert.equal(frame.offsetBytes, state.sent);
    assert.equal(frame.bytes.byteLength, Math.min(state.chunk, state.size - state.sent));
    assert.ok(state.sent + frame.bytes.byteLength <= state.limit, 'Data exceeded issued credit');
    state.sent += frame.bytes.byteLength; state.frames++;
  };
  left.onSend = trace; right.onSend = trace;
  try {
    left.open(); right.open();
    await until(() => a.owner.ready && b.owner.ready, 'mutual v2 hello');
    assert.equal(left.controls.filter((frame) => frame.type === 'file-hello').length, 1);
    assert.equal(right.controls.filter((frame) => frame.type === 'file-hello').length, 1);
    await work(pair);
  } finally {
    for (const gate of gates) gate.resolve();
    await Promise.allSettled([a.owner.dispose(), b.owner.dispose()]);
    await tick();
    assert.deepEqual(a.errors, []);
    assert.deepEqual(b.errors, []);
    assert.equal(sessionModule.fileResources.usedBytes, baseline, 'Pair cleanup retained a payload reservation');
  }
}
function source(sizeBytes, held = null) {
  const bytes = Uint8Array.from({ length: sizeBytes }, (_, index) => (index * 31 + Math.floor(index / 251)) & 255);
  const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
  const file = new File([bytes], 'fixture.bin', { type: 'application/octet-stream' });
  const stats = { reads: 0, reading: 0, maxReading: 0, maxReadBytes: 0 };
  file.arrayBuffer = () => { throw new Error('Whole-file read is forbidden'); };
  file.slice = (start, end) => {
    const native = File.prototype.slice.call(file, start, end);
    return { async arrayBuffer() {
      stats.reads++; stats.reading++; stats.maxReading = Math.max(stats.maxReading, stats.reading);
      stats.maxReadBytes = Math.max(stats.maxReadBytes, end - start);
      try { if (held) await held.promise; return await native.arrayBuffer(); }
      finally { stats.reading--; }
    } };
  };
  return { file, stats, expectedSha256 };
}
function sink(sizeBytes, signal, { writeGate = null, closeGate = null } = {}) {
  let state = 'open', writtenBytes = 0, committed = false;
  const hash = createHash('sha256');
  const stats = { writes: 0, writing: 0, maxWriting: 0, maxWriteBytes: 0, closes: 0, aborts: 0 };
  const active = () => { if (signal.aborted) throw new DOMException('Injected cancelled save', 'AbortError'); };
  const save = {
    get state() { return state; }, get writtenBytes() { return writtenBytes; }, get committed() { return committed; },
    async write(offset, bytes) {
      assert.equal(offset, writtenBytes); assert.equal(stats.writing, 0); assert.ok(bytes.byteLength <= batchBytes);
      stats.writes++; stats.writing++; stats.maxWriting = Math.max(stats.maxWriting, stats.writing);
      stats.maxWriteBytes = Math.max(stats.maxWriteBytes, bytes.byteLength);
      try {
        if (writeGate) await writeGate.promise;
        active(); hash.update(bytes); writtenBytes += bytes.byteLength;
      } finally { stats.writing--; }
    },
    async close() {
      stats.closes++; assert.equal(stats.writing, 0); assert.equal(writtenBytes, sizeBytes);
      if (closeGate) await closeGate.promise;
      committed = true; active(); state = 'saved'; return { sizeBytes };
    },
    async abort() { stats.aborts++; if (state !== 'saved') state = 'aborted'; },
  };
  return { save, stats, digest: () => hash.copy().digest('hex') };
}
async function begin(pair, sizeBytes, options = {}) {
  const input = source(sizeBytes, options.readGate);
  const id = pair.a.owner.offer(input.file);
  await until(() => pair.b.events.some((event) => event.transferId === id && event.state === 'offered'), 'offered receive');
  let output, factoryCalls = 0;
  const acceptance = pair.b.owner.accept(id, (offer, signal) => {
    factoryCalls++; output = sink(offer.sizeBytes, signal, options); return Promise.resolve(output.save);
  });
  assert.equal(factoryCalls, 1, 'Save factory must run synchronously in accept');
  await acceptance;
  return { id, input, output };
}
async function completed(pair, transfer) {
  await until(() => {
    for (const endpoint of [pair.a, pair.b]) {
      const failure = endpoint.events.find((event) => event.transferId === transfer.id && event.state === 'failed');
      assert.equal(failure, undefined, `Unexpected failed transfer ${JSON.stringify(failure)}`);
    }
    return [pair.a, pair.b].every((endpoint) => endpoint.events.some((event) => event.transferId === transfer.id && event.state === 'delivered'));
  }, 'both saved states');
  assert.equal(transfer.output.digest(), transfer.input.expectedSha256);
  assert.equal(transfer.output.save.writtenBytes, transfer.input.file.size);
  assert.equal(transfer.output.stats.closes, 1); assert.ok(transfer.output.stats.maxWriting <= 1);
  assert.ok(transfer.input.stats.maxReadBytes <= 1024 * 1024); assert.ok(transfer.input.stats.maxReading <= 1);
  assert.ok(pair.a.channel.stats.maxBufferedBytes <= FILE_BUFFER_BYTES_MAX + 16 * 1024);
  samples.push({ sizeBytes: transfer.input.file.size, sha256: transfer.input.expectedSha256,
    source: transfer.input.stats, sink: transfer.output.stats, ledger: pair.ledger.get(transfer.id) });
}
async function isolatedSessionModule() {
  // A poisoned cleanup deliberately keeps its reservation. Give that fixture a
  // separate module lifetime so later checks cannot inherit a tainted budget.
  const text = `${compiled.outputFiles[0].text}\n// isolated-cleanup-fixture-${++isolatedModuleCount}`;
  return import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
}
async function manualSender(work) {
  const channel = new Channel(), endpointState = endpoint(channel);
  try {
    channel.open(); channel.inject({ version: 3, type: 'file-hello' });
    await until(() => endpointState.owner.ready, 'manual peer hello');
    await work(endpointState);
  } finally { await endpointState.owner.dispose().catch(() => {}); await tick(); }
}
let finalizationModule;
const finalizationBuild = { originalSourceSha256: null, transformedSourceSha256: null, bundleSha256: null,
  boundary: 'Timing-only fixture changes 16MiB/s to 1B/s after an exact source digest and unique anchor guard. Actual 256-byte file, production codec, SHA, write and close ownership remain. A fake monotonic clock exercises long deadlines without large input or elapsed-hour claims.' };
async function finalizationSessionModule() {
  if (finalizationModule) return finalizationModule;
  // Reviewed progress timer cancellation in publish. Finalization deadlines, watch and finish are unchanged.
  const expectedSourceSha256 = '77c066b8a31a885ac2240f55fbcbbd42633f3c5013528737694896f0d4ebaac1';
  const anchor = 'const FILE_FINALIZATION_BYTES_PER_SECOND = 16 * 1024 * 1024;';
  const buildResult = await build({ ...compilationOptions, plugins: [{ name: 'finalization-small-file-timing', setup(builder) {
    builder.onLoad({ filter: /\/file-session\.ts$/ }, async args => {
      assert.equal(args.path, path.resolve('src/lib/transfer/file-session.ts'));
      const original = await readFile(args.path, 'utf8');
      finalizationBuild.originalSourceSha256 = createHash('sha256').update(original).digest('hex');
      assert.equal(finalizationBuild.originalSourceSha256, expectedSourceSha256, 'Review finalization timing source before changing its guard');
      assert.equal(original.split(anchor).length, 2, 'Expected one finalization scan-rate anchor');
      const transformed = original.replace(anchor, 'const FILE_FINALIZATION_BYTES_PER_SECOND = 1;');
      finalizationBuild.transformedSourceSha256 = createHash('sha256').update(transformed).digest('hex');
      return { contents: transformed, loader: 'ts', resolveDir: path.dirname(args.path) };
    });
  } }] });
  finalizationBuild.bundleSha256 = createHash('sha256').update(buildResult.outputFiles[0].text).digest('hex');
  finalizationModule = await import(`data:text/javascript;base64,${Buffer.from(buildResult.outputFiles[0].text).toString('base64')}`);
  return finalizationModule;
}

async function withSessionClock(work, trackProgress = false) {
  const originalSetTimeout = globalThis.setTimeout, originalClearTimeout = globalThis.clearTimeout;
  const originalPerformance = globalThis.performance;
  const timers = new Map(), callbacks = [];
  let nowMs = 0, timerId = 0;
  const clock = {
    get nowMs() { return nowMs; },
    get pending() { return timers.size; },
    callbacks,
    advanceTo(nextMs) {
      assert.ok(nextMs >= nowMs, 'Fixture clock must be monotonic'); nowMs = nextMs;
      for (;;) {
        const due = [...timers.values()].filter(timer => timer.deadlineAtMs <= nowMs)
          .sort((left, right) => left.deadlineAtMs - right.deadlineAtMs)[0];
        if (!due) break;
        timers.delete(due.id); due.callback(...due.args);
      }
    },
    replayRetired() { for (const timer of callbacks.filter(timer => timer.delayMs === 120000)) timer.callback(...timer.args); },
  };
  globalThis.performance = { now: () => nowMs };
  globalThis.setTimeout = (callback, delayMs, ...args) => {
    if (delayMs < 1000 && !(trackProgress && delayMs === 100)) return originalSetTimeout(callback, delayMs, ...args);
    assert.ok(delayMs <= 120000, `Finalization timer exceeded platform-safe slice ${delayMs}`);
    const timer = { id: ++timerId, callback, args, delayMs, deadlineAtMs: nowMs + delayMs };
    callbacks.push(timer); timers.set(timer.id, timer); return timer;
  };
  globalThis.clearTimeout = timer => {
    if (timer && timers.get(timer.id) === timer) timers.delete(timer.id);
    else originalClearTimeout(timer);
  };
  try { await work(clock); }
  finally {
    globalThis.setTimeout = originalSetTimeout; globalThis.clearTimeout = originalClearTimeout;
    globalThis.performance = originalPerformance;
    samples.push({ kind: trackProgress ? 'progress-clock-cleanup' : 'finalization-clock-cleanup', name: stage, scheduledCallbacks: callbacks.length,
      pendingTimers: timers.size, finalReservedBytes: (trackProgress ? fileResources : finalizationModule.fileResources).usedBytes });
    assert.equal(timers.size, 0, 'Session fixture retained a timer');
  }
}

try {
  for (const mismatch of ['sizeBytes', 'sha256']) await check('delivered-rejects-mismatched-' + mismatch, () => manualSender(async ({ owner, channel, events }) => {
    const id = owner.offer(new File([], 'empty.bin'));
    channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: 0 });
    await until(() => channel.controls.some(frame => frame.type === 'file-end'), 'zero-file end');
    const frame = { ...channel.controls.find(frame => frame.type === 'file-end'), type: 'file-delivered' };
    frame[mismatch] = mismatch === 'sizeBytes' ? 1 : '0'.repeat(64);
    channel.inject(frame); await tick();
    assert.equal(channel.readyState, 'closed'); assert.equal(events.at(-1).state, 'failed');
    assert.equal(events.some(event => event.state === 'delivered'), false);
  }));
  for (const version of [1, 2, 3]) await check('old-saved-frame-v' + version + '-cannot-complete-v3', () => manualSender(async ({ owner, channel, events }) => {
    const id = owner.offer(new File([], 'empty.bin'));
    channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: 0 });
    await until(() => channel.controls.some(frame => frame.type === 'file-end'), 'zero-file end');
    channel.inject({ ...channel.controls.find(frame => frame.type === 'file-end'), version, type: 'file-saved' });
    await tick(); assert.equal(channel.readyState, 'closed');
    assert.equal(events.some(event => event.state === 'delivered'), false);
  }));
  await check('delivered-ID-duplicate-late-and-cancelled-frames-do-not-replay', () => manualSender(async ({ owner, channel, events }) => {
    const begin = async () => {
      const transferId = owner.offer(new File([], 'empty.bin'));
      channel.inject({ version: 3, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 0 });
      await until(() => channel.controls.some(frame => frame.type === 'file-end' && frame.transferId === transferId), 'next end');
      return { ...channel.controls.find(frame => frame.type === 'file-end' && frame.transferId === transferId), type: 'file-delivered' };
    };
    const first = await begin();
    channel.inject({ ...first, transferId: crypto.randomUUID() }); await tick();
    assert.equal(events.at(-1).state, 'waiting-delivered'); assert.equal(channel.readyState, 'open');
    channel.inject(first); channel.inject(first); await owner.cancel(first.transferId);
    assert.equal(events.filter(event => event.transferId === first.transferId && event.state === 'delivered').length, 1);
    const second = await begin(); channel.inject(first); await tick();
    assert.equal(events.at(-1).state, 'waiting-delivered'); channel.inject(second); await owner.cancel(second.transferId);
    assert.equal(events.filter(event => event.transferId === second.transferId && event.state === 'delivered').length, 1);
    const cancelled = await begin(); await owner.cancel(cancelled.transferId); channel.inject(cancelled); await tick();
    assert.equal(events.filter(event => event.transferId === cancelled.transferId).at(-1).state, 'cancelled');
    assert.equal(events.some(event => event.transferId === cancelled.transferId && event.state === 'delivered'), false);
  }));
  for (const valid of [true, false]) await check('receive-verifies-before-closing-and-delivered-' + valid, () => manualSender(async ({ owner, channel, events }) => {
    const transferId = crypto.randomUUID(), bytes = new Uint8Array([1, 2, 3]), held = deferred(); let closes = 0;
    try {
      channel.inject({ version: 3, type: 'file-offer', transferId, name: 'three.bin', sizeBytes: 3,
        mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      await owner.accept(transferId, async () => ({ writtenBytes: 0, write: async (_, received) => assert.deepEqual(received, bytes),
        close: async () => { closes++; assert.equal(events.at(-1).state, 'delivering'); await held.promise; return { sizeBytes: 3 }; },
        abort: async () => {} }));
      channel.inject(encodeFileChunk(transferId, 0, bytes));
      await until(() => channel.controls.some(frame => frame.type === 'file-ack' && frame.writtenBytes === 3), 'written prefix');
      channel.inject({ version: 3, type: 'file-end', transferId, sizeBytes: 3,
        sha256: valid ? createHash('sha256').update(bytes).digest('hex') : '0'.repeat(64) });
      await tick();
      assert.equal(channel.controls.some(frame => frame.type === 'file-delivered'), false);
      assert.equal(closes, valid ? 1 : 0);
      if (valid) { held.resolve(); await until(() => channel.controls.some(frame => frame.type === 'file-delivered'), 'delivered after close'); }
      else assert.equal(events.at(-1).errorStage, 'receive-verify');
    } finally { held.resolve(); }
  }));
  await check('finalization-size-rule-boundaries-and-invalid-sizes', async () => {
    const cases = [
      [0, 120000], [1, 120000], [2013265920, 120000], [2013265921, 121000],
      [20000000000, 1193000], [Number.MAX_SAFE_INTEGER, 536870912000],
    ];
    for (const [sizeBytes, receiveMs] of cases) {
      assert.equal(module.fileFinalizationTimeoutMs(sizeBytes, 'receive'), receiveMs);
      assert.equal(module.fileFinalizationTimeoutMs(sizeBytes, 'send'), receiveMs + 120000);
      assert.ok(Number.isSafeInteger(receiveMs + 120000));
    }
    for (const sizeBytes of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '256', null]) {
      for (const direction of ['send', 'receive']) assert.throws(() => module.fileFinalizationTimeoutMs(sizeBytes, direction), RangeError);
    }
    samples.push({ kind: 'finalization-size-policy', cases: cases.map(([sizeBytes, receiveMs]) => ({ sizeBytes, receiveMs, sendMs: receiveMs + 120000 })) });
  });
  await check('finalization-held-close-survives-121-seconds-and-saves-before-deadline', async () => {
    const timed = await finalizationSessionModule();
    assert.equal(timed.fileFinalizationTimeoutMs(256, 'receive'), 256000);
    assert.equal(timed.fileFinalizationTimeoutMs(256, 'send'), 376000);
    await withSessionClock(clock => fixturePair(async pair => {
      const held = pair.gate(), transfer = await begin(pair, 256, { closeGate: held });
      await until(() => transfer.output.stats.closes === 1, 'held finalization close');
      assert.equal(pair.a.events.at(-1).state, 'waiting-delivered'); assert.equal(pair.b.events.at(-1).state, 'delivering');
      clock.advanceTo(121000); await tick();
      assert.ok([pair.a, pair.b].every(endpoint => !endpoint.events.some(event => event.state === 'failed')));
      clock.advanceTo(255999); held.resolve(); await completed(pair, transfer);
      await tick(); assert.equal(clock.pending, 0);
      const before = clock.callbacks.length; clock.replayRetired(); await tick();
      assert.equal(clock.pending, 0); assert.equal(clock.callbacks.length, before);
      samples.push({ kind: 'finalization-after-old-deadline', payloadBytes: 256, savedAtMs: clock.nowMs, receiveBudgetMs: 256000, sendBudgetMs: 376000 });
    }, timed));
  });
  await check('finalization-cancel-during-delivery-keeps-close-barrier-and-no-delivered-state', async () => {
    const timed = await finalizationSessionModule();
    await withSessionClock(clock => fixturePair(async pair => {
      const held = pair.gate(), transfer = await begin(pair, 256, { closeGate: held });
      await until(() => transfer.output.stats.closes === 1, 'held close before expiration');
      const finalAck = pair.b.channel.controls.filter(frame => frame.type === 'file-ack').at(-1);
      for (const atMs of [121000, 200000, 255999]) {
        clock.advanceTo(atMs); pair.a.channel.inject(finalAck); await tick();
        assert.ok([pair.a, pair.b].every(endpoint => !endpoint.events.some(event => event.state === 'failed')));
      }
      const cancellation = observed(pair.b.owner.cancel(transfer.id)); await tick();
      assert.equal(cancellation.settled, false); assert.ok(timed.fileResources.usedBytes > 0);
      held.resolve(); await cancellation.done; await tick();
      assert.equal(cancellation.error, null);
      assert.equal(pair.b.events.at(-1).state, 'cancelled');
      assert.equal(pair.b.events.some(event => event.state === 'delivered'), false);
    }, timed));
  });
  await check('finalization-timeout-at-fixed-deadline-does-not-revive-delivered-state', async () => {
    const timed = await finalizationSessionModule();
    await withSessionClock(clock => fixturePair(async pair => {
      const held = pair.gate(), transfer = await begin(pair, 256, { closeGate: held });
      await until(() => transfer.output.stats.closes === 1, 'held close at finalization timeout');
      const finalAck = pair.b.channel.controls.filter(frame => frame.type === 'file-ack').at(-1);
      clock.advanceTo(255000); pair.a.channel.inject(finalAck); await tick();
      assert.equal(pair.b.events.some(event => event.state === 'failed'), false);
      clock.advanceTo(256000); await tick();
      assert.equal(pair.b.events.find(event => event.state === 'failed')?.errorName, 'TimeoutError');
      assert.equal(pair.a.events.at(-1).state, 'failed');
      const disposal = observed(pair.b.owner.dispose()); await tick();
      assert.equal(disposal.settled, false); assert.ok(timed.fileResources.usedBytes > 0);
      held.resolve(); await disposal.done; await tick();
      assert.equal(disposal.error, null);
      assert.equal(pair.b.events.some(event => event.state === 'delivered'), false);
      const before = clock.callbacks.length; clock.replayRetired(); await tick();
      assert.equal(clock.pending, 0); assert.equal(clock.callbacks.length, before);
    }, timed));
  });
  await check('finalization-sender-delivery-margin-expires-independently-of-lost-receiver-cancel', async () => {
    const timed = await finalizationSessionModule();
    await withSessionClock(clock => fixturePair(async pair => {
      const held = pair.gate(), transfer = await begin(pair, 256, { closeGate: held });
      await until(() => transfer.output.stats.closes === 1, 'held close before lost cancellation');
      const finalAck = pair.b.channel.controls.filter(frame => frame.type === 'file-ack').at(-1);
      const originalPeer = pair.b.channel.peer; pair.b.channel.peer = null;
      try {
        clock.advanceTo(256000); await tick();
        assert.equal(pair.b.events.find(event => event.state === 'failed')?.errorName, 'TimeoutError');
        assert.equal(pair.a.events.at(-1).state, 'waiting-delivered');
        clock.advanceTo(375000); pair.a.channel.inject(finalAck); await tick();
        assert.equal(pair.a.events.at(-1).state, 'waiting-delivered');
        clock.advanceTo(376000); await tick();
        assert.equal(pair.a.events.find(event => event.state === 'failed')?.errorName, 'TimeoutError');
        held.resolve(); await tick();
      } finally { pair.b.channel.peer = originalPeer; }
    }, timed));
  });
  await check('finalization-disconnect-awaits-held-close-and-keeps-old-callbacks-retired', async () => {
    const timed = await finalizationSessionModule();
    await withSessionClock(clock => fixturePair(async pair => {
      const held = pair.gate(), transfer = await begin(pair, 256, { closeGate: held });
      await until(() => transfer.output.stats.closes === 1, 'held close before disconnect');
      clock.advanceTo(121000); pair.a.owner.disconnect(); await tick();
      assert.equal(pair.a.events.at(-1).state, 'failed'); assert.equal(pair.b.events.at(-1).state, 'failed');
      const disposal = observed(pair.b.owner.dispose()); await tick(); assert.equal(disposal.settled, false);
      const before = clock.callbacks.length; clock.replayRetired(); await tick(); assert.equal(clock.callbacks.length, before);
      held.resolve(); await disposal.done; await tick(); assert.equal(disposal.error, null);
      assert.equal(pair.b.events.some(event => event.state === 'delivered'), false);
      assert.equal(clock.pending, 0);
    }, timed));
  });
  for (const errorKind of ['SecurityError', 'AggregateError']) {
    await check(`s166-wasm-init-${errorKind}-releases-budget`, async () => {
      const isolated = await isolatedSessionModule(), state = endpoint(new Channel(), isolated);
      const instantiate = WebAssembly.instantiate;
      const failure = errorKind === 'AggregateError' ? new AggregateError([new Error('Injected init failure')], 'Injected init failure')
        : new DOMException('Injected blocked WASM initialization', errorKind);
      try {
        WebAssembly.instantiate = async function(...args) {
          if (args[0] instanceof WebAssembly.Module && WebAssembly.Module.exports(args[0]).some(entry => entry.name === 'Hash_Update')) throw failure;
          return Reflect.apply(instantiate, this, args);
        };
        state.channel.open(); state.channel.inject({ version: 3, type: 'file-hello' });
        const input = source(1), id = state.owner.offer(input.file);
        await until(() => state.events.some(event => event.transferId === id && event.state === 'failed'), 'initialization failure');
        assert.equal(input.stats.reads, 0); assert.equal(state.channel.stats.dataFrames, 0);
        const disposal = observed(state.owner.dispose()); await disposal.done;
        samples.push({ kind: 'wasm-init-failure', errorKind, disposalError: disposal.error?.name ?? null,
          reservedBytes: isolated.fileResources.usedBytes });
        assert.equal(disposal.error, null); assert.deepEqual(state.errors, []);
        assert.equal(isolated.fileResources.usedBytes, 0);
      } finally { WebAssembly.instantiate = instantiate; await state.owner.dispose().catch(() => {}); }
    });
  }
  for (const ending of ['cancel', 'dispose', 'cancel-late-aggregate']) {
    await check(`s166-wasm-init-held-${ending}-waits-before-releasing-budget`, async () => {
      const isolated = await isolatedSessionModule(), state = endpoint(new Channel(), isolated);
      const instantiate = WebAssembly.instantiate, held = deferred(), entered = deferred();
      try {
        WebAssembly.instantiate = async function(...args) {
          const instance = await Reflect.apply(instantiate, this, args);
          if (args[0] instanceof WebAssembly.Module && WebAssembly.Module.exports(args[0]).some(entry => entry.name === 'Hash_Update')) {
            entered.resolve(); await held.promise;
            if (ending === 'cancel-late-aggregate') throw new AggregateError([], 'Injected late initialization failure');
          }
          return instance;
        };
        state.channel.open(); state.channel.inject({ version: 3, type: 'file-hello' });
        const input = source(1), id = state.owner.offer(input.file);
        state.channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: 1 });
        await entered.promise;
        const endingWork = observed(ending === 'dispose' ? state.owner.dispose() : state.owner.cancel(id));
        await tick(); assert.equal(endingWork.settled, false);
        assert.ok(isolated.fileResources.usedBytes >= isolated.FILE_INTEGRITY_STATE_BYTES);
        assert.equal(input.stats.reads, 0); assert.equal(state.channel.stats.dataFrames, 0);
        held.resolve(); await endingWork.done; assert.equal(endingWork.error, null);
        await state.owner.dispose(); assert.equal(isolated.fileResources.usedBytes, 0);
        assert.equal(input.stats.reads, 0); assert.equal(state.channel.stats.dataFrames, 0);
        assert.deepEqual(state.errors, []);
      } finally { WebAssembly.instantiate = instantiate; held.resolve(); await state.owner.dispose().catch(() => {}); }
    });
  }
  await check('s166-wasm-incoming-picker-stays-synchronous-and-retirement-waits', async () => {
    const isolated = await isolatedSessionModule(), state = endpoint(new Channel(), isolated);
    const instantiate = WebAssembly.instantiate, heldInit = deferred(), heldAbort = deferred(), entered = deferred();
    let factoryCalls = 0, aborts = 0;
    try {
      WebAssembly.instantiate = async function(...args) {
        const instance = await Reflect.apply(instantiate, this, args);
        if (args[0] instanceof WebAssembly.Module && WebAssembly.Module.exports(args[0]).some(entry => entry.name === 'Hash_Update')) {
          entered.resolve(); await heldInit.promise;
        }
        return instance;
      };
      state.channel.open(); state.channel.inject({ version: 3, type: 'file-hello' });
      const id = crypto.randomUUID();
      state.channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes: 1, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      const acceptance = observed(state.owner.accept(id, (offer, signal) => {
        factoryCalls++;
        const output = sink(offer.sizeBytes, signal);
        output.save.abort = async () => { aborts++; await heldAbort.promise; };
        return Promise.resolve(output.save);
      }));
      assert.equal(factoryCalls, 1);
      await entered.promise; await tick();
      assert.equal(state.channel.controls.some(frame => frame.type === 'file-accept'), false);
      const cancellation = observed(state.owner.cancel(id)); await tick();
      assert.equal(cancellation.settled, false); assert.equal(aborts, 0);
      assert.ok(isolated.fileResources.usedBytes >= isolated.FILE_INTEGRITY_STATE_BYTES);
      heldInit.resolve(); await until(() => aborts === 1, 'abort after incoming initialization settles');
      assert.equal(cancellation.settled, false); assert.ok(isolated.fileResources.usedBytes > 0);
      heldAbort.resolve(); await cancellation.done; await acceptance.done;
      assert.equal(cancellation.error, null); assert.equal(acceptance.error, null);
      assert.equal(state.channel.controls.some(frame => frame.type === 'file-accept'), false);
      await state.owner.dispose(); assert.equal(isolated.fileResources.usedBytes, 0); assert.deepEqual(state.errors, []);
    } finally { WebAssembly.instantiate = instantiate; heldInit.resolve(); heldAbort.resolve(); await state.owner.dispose().catch(() => {}); }
  });
  await check('s166-wasm-offer-budget-admission-precedes-initialization', () => manualSender(async ({ owner, channel, events }) => {
    const lease = fileResources.reserve(FILE_PAGE_PAYLOAD_BYTES_MAX - fileResources.usedBytes), id = crypto.randomUUID();
    assert.ok(lease);
    try {
      channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes: 1, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      assert.deepEqual(events, []);
      assert.ok(channel.controls.some(frame => frame.type === 'file-reject' && frame.transferId === id && frame.reason === 'busy'));
      assert.equal(owner.ready, true);
    } finally { lease.release(); }
  }));
  await check('progress-immediate-ACK-supersedes-pending-update', () => withSessionClock(clock => manualSender(async ({ owner, channel, events }) => {
    const chunk = FILE_CHUNK_BYTES_MAX, size = 5 * chunk;
    const transferId = owner.offer(source(size).file);
    channel.inject({ version: 3, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: size });
    await until(() => channel.stats.dataBytes === size, 'five sent frames before progress checks');
    const written = () => events.filter(e => e.state === 'transferring').map(e => e.writtenBytes);
    const ack = count => channel.inject({ version: 3, type: 'file-ack', transferId, writtenBytes: count * chunk, sendLimitBytes: size });
    clock.advanceTo(10); ack(1); // Would publish at 110 ms without a newer observation.
    assert.deepEqual(written(), [0]);
    clock.advanceTo(100); ack(2);
    assert.deepEqual(written(), [0, 2 * chunk]);
    clock.advanceTo(110);
    assert.deepEqual(written(), [0, 2 * chunk], 'old timer repeated an already published ACK');
    clock.advanceTo(120); ack(3);
    clock.advanceTo(219);
    assert.deepEqual(written(), [0, 2 * chunk]);
    clock.advanceTo(220);
    assert.deepEqual(written(), [0, 2 * chunk, 3 * chunk], 'idle tail must still publish');
    clock.advanceTo(230); ack(4);
    await owner.cancel(transferId);
    clock.advanceTo(400);
    assert.deepEqual(written(), [0, 2 * chunk, 3 * chunk]);
    assert.equal(events.at(-1).state, 'cancelled');
  }), true));
  await check('progress-final-ACK-does-not-repeat-waiting-delivered', () => withSessionClock(clock => manualSender(async ({ owner, channel, events }) => {
    const transferId = owner.offer(source(3).file);
    channel.inject({ version: 3, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 3 });
    await until(() => channel.stats.dataBytes === 3, 'sent last bytes');
    clock.advanceTo(10);
    channel.inject({ version: 3, type: 'file-ack', transferId, writtenBytes: 3, sendLimitBytes: 3 });
    await until(() => channel.controls.some(frame => frame.type === 'file-end'), 'final ACK closes payload');
    clock.advanceTo(110);
    assert.deepEqual(events.filter(e => e.state === 'waiting-delivered').map(e => e.writtenBytes), [3]);
    channel.inject({ ...channel.controls.find(frame => frame.type === 'file-end'), type: 'file-delivered' });
    assert.equal(events.at(-1).state, 'delivered');
  }), true));
  await check('s166-progressive-data-buffer-low-threshold-and-source-reservation', () => manualSender(async ({ owner, channel }) => {
    assert.equal(FILE_BUFFER_BYTES_MAX, 512 * 1024);
    assert.equal(channel.bufferedAmountLowThreshold, 32 * 1024);
    const reservedBeforeOffer = fileResources.usedBytes;
    const id = owner.offer(source(2 * 1024 * 1024).file);
    assert.equal(fileResources.usedBytes - reservedBeforeOffer,
      module.FILE_INTEGRITY_STATE_BYTES + 2 * 1024 * 1024 + FILE_BUFFER_BYTES_MAX + module.FILE_FRAME_BYTES_MAX + 32 * 1024);
    channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: 2 * 1024 * 1024 });
    await until(() => channel.stats.dataBytes >= 64 * 1024, 'initial buffer burst');
    assert.equal(channel.bufferedAmountLowThreshold, 32 * 1024);
    const sent = channel.stats.dataBytes;
    channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: Math.min(sent, 16356), sendLimitBytes: 2 * 1024 * 1024 });
    assert.equal(channel.bufferedAmountLowThreshold, 64 * 1024);
    channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: Math.min(sent, 32712), sendLimitBytes: 2 * 1024 * 1024 });
    assert.equal(channel.bufferedAmountLowThreshold, 128 * 1024);
    channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: Math.min(sent, 49068), sendLimitBytes: 2 * 1024 * 1024 });
    assert.equal(channel.bufferedAmountLowThreshold, 256 * 1024);
    channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: Math.min(sent, 65424), sendLimitBytes: 2 * 1024 * 1024 });
    assert.equal(channel.bufferedAmountLowThreshold, 256 * 1024);
    await owner.cancel(id);
    assert.equal(channel.bufferedAmountLowThreshold, 32 * 1024);
  }));
  await check('s166-full-frame-resumes-after-buffer-threshold-drains', () => manualSender(async ({ owner, channel }) => {
    const heldRead = deferred(), input = source(FILE_CHUNK_BYTES_MAX, heldRead);
    try {
      const id = owner.offer(input.file);
      channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: input.file.size });
      await until(() => input.stats.reading === 1 && channel.bufferedAmount === 0, 'held read with drained offer');
      channel.bufferFloor = 64 * 1024 - FILE_CHUNK_BYTES_MAX;
      heldRead.resolve(); await until(() => input.stats.reading === 0, 'original source read settled'); await tick();
      assert.equal(channel.stats.dataFrames, 0);
      const lowEventsBeforeDrain = channel.stats.lowEvents, bufferedBeforeDrain = channel.bufferedAmount;
      channel.bufferFloor = 0;
      if (bufferedBeforeDrain > channel.bufferedAmountLowThreshold) channel.low();
      const sample = { kind: 'buffer-threshold-drain', residualBytes: bufferedBeforeDrain,
        lowThresholdBytes: channel.bufferedAmountLowThreshold,
        drainLowEvents: channel.stats.lowEvents - lowEventsBeforeDrain, framesAfterDrain: 0 };
      samples.push(sample);
      await until(() => channel.stats.dataFrames === 1, 'full frame after buffer drain', 100);
      sample.framesAfterDrain = channel.stats.dataFrames;
    } finally { heldRead.resolve(); }
  }));
  await check('s166-send-turn-yields-before-payload-exceeds-256kib', () => manualSender(async ({ owner, channel }) => {
    const nativeMessageChannel = globalThis.MessageChannel;
    const nowDescriptor = Object.getOwnPropertyDescriptor(performance, 'now');
    const fixedNow = performance.now(), firstYield = deferred();
    let guardTimer, baselineBytes = 0, baselineFrames = 0;
    try {
      // Hold the time criterion still so only the payload boundary can yield.
      // Raise the buffer cap via ACKs so 256 KiB can be queued within a single turn.
      Object.defineProperty(performance, 'now', { configurable: true, value: () => fixedNow });
      globalThis.MessageChannel = class ObservedMessageChannel extends nativeMessageChannel {
        constructor() {
          super();
          const post = this.port2.postMessage.bind(this.port2);
          this.port2.postMessage = (...args) => {
            firstYield.resolve({ bytes: channel.stats.dataBytes - baselineBytes, frames: channel.stats.dataFrames - baselineFrames });
            return post(...args);
          };
        }
      };
      const input = source(1024 * 1024 + 1), id = owner.offer(input.file);
      const initialLimit = 3 * FILE_CHUNK_BYTES_MAX;
      channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: initialLimit });
      await until(() => channel.stats.dataFrames === 3 && channel.bufferedAmount === 0, 'initial gated burst drained');
      baselineBytes = channel.stats.dataBytes; baselineFrames = channel.stats.dataFrames;
      // Advance writtenBytes to ramp buffer limit to 512 KiB, then release full credit so a 256 KiB turn runs uninterrupted.
      channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: FILE_CHUNK_BYTES_MAX, sendLimitBytes: initialLimit });
      channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: 2 * FILE_CHUNK_BYTES_MAX, sendLimitBytes: initialLimit });
      channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: initialLimit, sendLimitBytes: input.file.size });
      const firstTurn = await Promise.race([firstYield.promise, new Promise((resolve, reject) => {
        guardTimer = setTimeout(() => reject(new Error('No scheduling yield occurred')), 5000);
      })]);
      samples.push({ kind: 'send-turn-payload-boundary', ...firstTurn, maxPayloadBytes: 256 * 1024 });
      assert.ok(firstTurn.bytes <= 256 * 1024, `Send turn queued ${firstTurn.bytes} payload bytes`);
      assert.equal(firstTurn.frames, Math.floor(256 * 1024 / FILE_CHUNK_BYTES_MAX));
    } finally {
      clearTimeout(guardTimer); globalThis.MessageChannel = nativeMessageChannel;
      if (nowDescriptor) Object.defineProperty(performance, 'now', nowDescriptor);
      else delete performance.now;
    }
  }));
  await check('send-turn-resets-clock-after-async-buffer-wait', () => manualSender(async ({ owner, channel }) => {
    const nativeMessageChannel = globalThis.MessageChannel;
    const nowDescriptor = Object.getOwnPropertyDescriptor(performance, 'now');
    let fakeNow = performance.now(), yieldCount = 0;
    try {
      Object.defineProperty(performance, 'now', { configurable: true, value: () => fakeNow });
      globalThis.MessageChannel = class ObservedMessageChannel extends nativeMessageChannel {
        constructor() {
          super();
          const post = this.port2.postMessage.bind(this.port2);
          this.port2.postMessage = (...args) => { yieldCount++; return post(...args); };
        }
      };
      const input = source(256 * 1024), id = owner.offer(input.file);
      channel.bufferFloor = 64 * 1024 - FILE_CHUNK_BYTES_MAX;
      channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: input.file.size });
      await tick(); await tick();
      assert.equal(channel.stats.dataFrames, 0);
      // Simulate a 50ms network wait exceeding the 4ms turn budget before draining.
      fakeNow += 50;
      channel.bufferFloor = 0; channel.low();
      await until(() => channel.stats.dataFrames >= 4, 'frames after simulated 50ms buffer wait');
      assert.equal(yieldCount, 0, 'Async buffer wait must reset turn budget instead of triggering redundant yields');
    } finally {
      globalThis.MessageChannel = nativeMessageChannel;
      if (nowDescriptor) Object.defineProperty(performance, 'now', nowDescriptor);
      else delete performance.now;
    }
  }));
  await check('s166-window-growth-visits-all-four-budgeted-tiers', () => manualSender(async ({ owner, channel }) => {
    const id = crypto.randomUUID(), sizeBytes = 64 * 1024 * 1024;
    channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
    await owner.accept(id, (offer, signal) => Promise.resolve(sink(offer.sizeBytes, signal).save));
    for (const windowBytes of [8, 16, 32].map((mib) => mib * 1024 * 1024)) {
      channel.inject({ version: 3, type: 'file-window', transferId: id, windowBytes });
      await until(() => channel.controls.some((frame) => frame.type === 'file-ack' && frame.sendLimitBytes === windowBytes), `window grant ${windowBytes}`);
      assert.ok(fileResources.usedBytes <= FILE_PAGE_PAYLOAD_BYTES_MAX);
      if (windowBytes < 32 * 1024 * 1024) await pause(510);
    }
  }));
  await check('download-sink-reservation-includes-three-bounded-stream-blocks', () => manualSender(async ({ owner, channel }) => {
    const baseline = fileResources.usedBytes, id = crypto.randomUUID(), sizeBytes = 64 * 1024 * 1024;
    channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes,
      mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
    await until(() => channel.readyState === 'open' && owner.ready, 'download offer handshake');
    assert.equal(fileResources.usedBytes, baseline + FILE_INTEGRITY_STATE_BYTES);
    await owner.accept(id, async () => ({ writtenBytes: 0, write: async () => {},
      close: async () => ({ sizeBytes: 0 }), abort: async () => {} }));
    for (const mib of [4, 8, 16, 32]) {
      const capacity = mib * 1024 * 1024;
      assert.equal(fileResources.usedBytes, baseline + receiveReservationBytes(capacity, FILE_CHUNK_BYTES_MAX));
      assert.ok(receiveReservationBytes(capacity, FILE_CHUNK_BYTES_MAX) <= FILE_PAGE_PAYLOAD_BYTES_MAX);
      if (mib < 32) {
        await pause(510);
        const nextWindowBytes = capacity * 2;
        channel.inject({ version: 3, type: 'file-window', transferId: id, windowBytes: nextWindowBytes });
        await until(() => channel.controls.some((frame) => frame.type === 'file-ack' && frame.sendLimitBytes === nextWindowBytes),
          'expanded receive credit ' + nextWindowBytes);
      }
    }
    const amounts = [4, 8, 16, 32].map((mib) => receiveReservationBytes(mib * 1024 * 1024, FILE_CHUNK_BYTES_MAX));
    assert.deepEqual(amounts, [9_355_456, 17_760_448, 34_570_496, 68_190_592]);
    await owner.cancel(id);
    assert.equal(fileResources.usedBytes, baseline);
    samples.push({ kind: 'download-sink-reservation', amountsBytes: amounts, budgetBytes: FILE_PAGE_PAYLOAD_BYTES_MAX,
      method: 'production-session-credit-accounting-and-deterministic-sink-cleanup; not RSS measurement' });
  }));
  await check('s166-page-growth-requests-rotate-and-retry-after-budget-release', async () => {
    const states = [endpoint(new Channel()), endpoint(new Channel())], ids = states.map(() => crypto.randomUUID());
    let lease;
    try {
      for (const [index, state] of states.entries()) {
        state.channel.open(); state.channel.inject({ version: 3, type: 'file-hello' });
        state.channel.inject({ version: 3, type: 'file-offer', transferId: ids[index], name: 'fixture.bin', sizeBytes: 64 * 1024 * 1024, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
        await state.owner.accept(ids[index], (offer, signal) => Promise.resolve(sink(offer.sizeBytes, signal).save));
      }
      const fillerBytes = FILE_PAGE_PAYLOAD_BYTES_MAX - fileResources.usedBytes;
      lease = fileResources.reserve(fillerBytes); assert.ok(lease);
      for (const [index, state] of states.entries()) state.channel.inject({ version: 3, type: 'file-window', transferId: ids[index], windowBytes: 8 * 1024 * 1024 });
      await tick();
      const grants = (index, bytes) => states[index].channel.controls.some((frame) => frame.type === 'file-ack' && frame.sendLimitBytes === bytes);
      assert.equal(grants(0, 8 * 1024 * 1024), false); assert.equal(grants(1, 8 * 1024 * 1024), false);
      const growthBytes = 8 * 1024 * 1024 + (Math.ceil(8 * 1024 * 1024 / FILE_CHUNK_BYTES_MAX) - Math.ceil(4 * 1024 * 1024 / FILE_CHUNK_BYTES_MAX)) * 64;
      assert.equal(lease.resize(fillerBytes - growthBytes), true);
      await until(() => grants(0, 8 * 1024 * 1024), 'first waiting growth grant after release', 100);
      assert.equal(grants(1, 8 * 1024 * 1024), false);
      await pause(510);
      states[0].channel.inject({ version: 3, type: 'file-window', transferId: ids[0], windowBytes: 16 * 1024 * 1024 });
      assert.equal(lease.resize(fillerBytes - growthBytes * 3), true);
      await until(() => grants(1, 8 * 1024 * 1024), 'second peer precedes a repeated first-peer growth', 100);
      assert.equal(grants(0, 16 * 1024 * 1024), false);
      assert.ok(fileResources.usedBytes <= FILE_PAGE_PAYLOAD_BYTES_MAX);
    } finally { lease?.release(); await Promise.all(states.map((state) => state.owner.dispose())); }
  });
  await check('s166-continuous-write-pressure-shrinks-without-revoking-issued-credit', () => manualSender(async ({ owner, channel }) => {
    const id = crypto.randomUUID(), sizeBytes = 32 * 1024 * 1024, held = deferred();
    let output;
    try {
      channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      await owner.accept(id, (offer, signal) => { output = sink(offer.sizeBytes, signal, { writeGate: held }); return Promise.resolve(output.save); });
      channel.inject({ version: 3, type: 'file-window', transferId: id, windowBytes: 8 * 1024 * 1024 });
      await until(() => channel.controls.some((frame) => frame.type === 'file-ack' && frame.sendLimitBytes === 8 * 1024 * 1024), 'initial expanded window');
      const reservedBefore = fileResources.usedBytes;
      let receivedBytes = 0;
      while (receivedBytes < 4 * 1024 * 1024) {
        channel.inject(encodeFileChunk(id, receivedBytes, new Uint8Array(FILE_CHUNK_BYTES_MAX)));
        receivedBytes += FILE_CHUNK_BYTES_MAX;
      }
      assert.equal(output.stats.writing, 1);
      await pause(1100);
      assert.equal(fileResources.usedBytes, reservedBefore, 'Unwritten issued credit must remain reserved during a held write');
      // The target has contracted, but every byte of the old grant is still
      // valid while the first native write remains pending and written is zero.
      while (receivedBytes + FILE_CHUNK_BYTES_MAX <= 8 * 1024 * 1024) {
        channel.inject(encodeFileChunk(id, receivedBytes, new Uint8Array(FILE_CHUNK_BYTES_MAX)));
        receivedBytes += FILE_CHUNK_BYTES_MAX;
      }
      assert.equal(channel.readyState, 'open'); assert.equal(output.stats.writing, 1);
      assert.equal(fileResources.usedBytes, reservedBefore);
      held.resolve();
      await until(() => output.save.writtenBytes === receivedBytes, 'drained pressure prefix');
      const acks = channel.controls.filter((frame) => frame.type === 'file-ack' && frame.writtenBytes > 0);
      assert.equal(acks[0].sendLimitBytes, 8 * 1024 * 1024, 'Pressure must pause additional credit while old grants drain');
      assert.equal(acks.at(-1).sendLimitBytes - acks.at(-1).writtenBytes, 4 * 1024 * 1024);
      assert.ok(fileResources.usedBytes < reservedBefore, 'Written old credit must release the excess reservation');
      for (let index = 1; index < acks.length; index++) assert.ok(acks[index].sendLimitBytes >= acks[index - 1].sendLimitBytes);
      assert.equal(channel.readyState, 'open');
    } finally { held.resolve(); await owner.cancel(id); }
  }));
  await check('s166-delayed-growth-rechecks-new-backlog-before-reserving', () => manualSender(async ({ owner, channel }) => {
    const id = crypto.randomUUID(), held = deferred();
    let lease;
    try {
      channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes: 16 * 1024 * 1024, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      await owner.accept(id, (offer, signal) => Promise.resolve(sink(offer.sizeBytes, signal, { writeGate: held }).save));
      const reservedBefore = fileResources.usedBytes;
      lease = fileResources.reserve(FILE_PAGE_PAYLOAD_BYTES_MAX - reservedBefore); assert.ok(lease);
      channel.inject({ version: 3, type: 'file-window', transferId: id, windowBytes: 8 * 1024 * 1024 });
      await tick();
      let receivedBytes = 0;
      while (receivedBytes < 2 * 1024 * 1024) {
        channel.inject(encodeFileChunk(id, receivedBytes, new Uint8Array(FILE_CHUNK_BYTES_MAX)));
        receivedBytes += FILE_CHUNK_BYTES_MAX;
      }
      lease.release(); await tick();
      assert.equal(channel.controls.some((frame) => frame.type === 'file-ack' && frame.sendLimitBytes === 8 * 1024 * 1024), false);
      assert.equal(fileResources.usedBytes, reservedBefore, 'An ineligible delayed grant must not take a larger reservation');
    } finally { lease?.release(); held.resolve(); await owner.cancel(id); }
  }));
  await check('s166-retired-owner-withdraws-growth-and-keeps-budget-until-abort-settles', async () => {
    const states = [endpoint(new Channel()), endpoint(new Channel())], ids = states.map(() => crypto.randomUUID());
    const aborting = deferred(); let lease, retirement, abortCalls = 0;
    try {
      for (const [index, state] of states.entries()) {
        state.channel.open(); state.channel.inject({ version: 3, type: 'file-hello' });
        state.channel.inject({ version: 3, type: 'file-offer', transferId: ids[index], name: 'fixture.bin', sizeBytes: 16 * 1024 * 1024, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
        await state.owner.accept(ids[index], (offer, signal) => {
          const output = sink(offer.sizeBytes, signal);
          if (index === 0) output.save.abort = async () => { abortCalls++; await aborting.promise; };
          return Promise.resolve(output.save);
        });
      }
      const fillerBytes = FILE_PAGE_PAYLOAD_BYTES_MAX - fileResources.usedBytes;
      lease = fileResources.reserve(fillerBytes); assert.ok(lease);
      for (const [index, state] of states.entries()) state.channel.inject({ version: 3, type: 'file-window', transferId: ids[index], windowBytes: 8 * 1024 * 1024 });
      await tick();
      retirement = observed(states[0].owner.cancel(ids[0]));
      await until(() => abortCalls === 1, 'held retired abort');
      assert.equal(retirement.settled, false); assert.equal(fileResources.usedBytes, FILE_PAGE_PAYLOAD_BYTES_MAX);
      const growthBytes = 8 * 1024 * 1024 + (Math.ceil(8 * 1024 * 1024 / FILE_CHUNK_BYTES_MAX) - Math.ceil(4 * 1024 * 1024 / FILE_CHUNK_BYTES_MAX)) * 64;
      assert.equal(lease.resize(fillerBytes - growthBytes), true);
      await until(() => states[1].channel.controls.some((frame) => frame.type === 'file-ack' && frame.sendLimitBytes === 8 * 1024 * 1024), 'healthy peer receives the released growth budget');
      assert.equal(states[0].channel.controls.some((frame) => frame.type === 'file-ack' && frame.sendLimitBytes === 8 * 1024 * 1024), false);
      assert.equal(retirement.settled, false); assert.equal(fileResources.usedBytes, FILE_PAGE_PAYLOAD_BYTES_MAX);
      aborting.resolve(); await retirement.done; assert.equal(retirement.error, null);
      assert.ok(fileResources.usedBytes < FILE_PAGE_PAYLOAD_BYTES_MAX);
    } finally { lease?.release(); aborting.resolve(); await retirement?.done; await Promise.all(states.map((state) => state.owner.dispose())); }
  });
  await check('s166-sender-recognizes-a-contracted-window-and-can-grow-again', () => manualSender(async ({ owner, channel }) => {
    const id = owner.offer(source(16 * 1024 * 1024).file);
    channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: 4 * 1024 * 1024 });
    await until(() => channel.stats.dataBytes + FILE_CHUNK_BYTES_MAX > 4 * 1024 * 1024, 'initial grant exhausted');
    channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: 4 * 1024 * 1024 - FILE_CHUNK_BYTES_MAX,
      sendLimitBytes: 12 * 1024 * 1024 - FILE_CHUNK_BYTES_MAX });
    const issuedLimit = 12 * 1024 * 1024 - FILE_CHUNK_BYTES_MAX;
    await until(() => channel.stats.dataBytes + FILE_CHUNK_BYTES_MAX > issuedLimit, 'expanded grant exhausted');
    channel.inject({ version: 3, type: 'file-ack', transferId: id,
      writtenBytes: issuedLimit - 4 * 1024 * 1024, sendLimitBytes: issuedLimit });
    const controlOffset = channel.controls.length;
    await until(() => channel.controls.slice(controlOffset).some((frame) => frame.type === 'file-window'), 'growth request after contraction', 2000);
    assert.equal(channel.controls.slice(controlOffset).find((frame) => frame.type === 'file-window').windowBytes, 8 * 1024 * 1024);
  }));
  await check('s166-saving-owner-withdraws-growth-while-native-close-is-held', () => manualSender(async ({ owner, channel }) => {
    const id = crypto.randomUUID(), held = deferred(), sizeBytes = 8 * 1024 * 1024 + 1;
    let output, lease;
    try {
      channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      await owner.accept(id, (offer, signal) => { output = sink(offer.sizeBytes, signal, { closeGate: held }); return Promise.resolve(output.save); });
      const reservedBefore = fileResources.usedBytes;
      lease = fileResources.reserve(FILE_PAGE_PAYLOAD_BYTES_MAX - reservedBefore); assert.ok(lease);
      channel.inject({ version: 3, type: 'file-window', transferId: id, windowBytes: 8 * 1024 * 1024 });
      await tick();
      const hash = createHash('sha256'); let sentBytes = 0;
      while (sentBytes < sizeBytes) {
        const bytes = new Uint8Array(Math.min(FILE_CHUNK_BYTES_MAX, sizeBytes - sentBytes));
        await until(() => channel.controls.filter((frame) => ['file-accept', 'file-ack'].includes(frame.type)).at(-1).sendLimitBytes >= sentBytes + bytes.byteLength, 'issued credit while draining the final file');
        channel.inject(encodeFileChunk(id, sentBytes, bytes)); hash.update(bytes); sentBytes += bytes.byteLength;
      }
      await until(() => output.save.writtenBytes === sizeBytes, 'final written prefix');
      channel.inject({ version: 3, type: 'file-end', transferId: id, sizeBytes, sha256: hash.digest('hex') });
      await until(() => output.stats.closes === 1, 'held final close');
      const ackCount = channel.controls.filter((frame) => frame.type === 'file-ack').length;
      lease.release(); await tick();
      assert.equal(fileResources.usedBytes, reservedBefore, 'Closing may not consume a deferred larger window');
      assert.equal(channel.controls.filter((frame) => frame.type === 'file-ack').length, ackCount);
      held.resolve();
      await until(() => channel.controls.some((frame) => frame.type === 'file-delivered'), 'saved after held close release');
    } finally { lease?.release(); held.resolve(); await owner.cancel(id); }
  }));
  await check('s166-accept-callback-cancellation-cannot-install-a-late-adaptive-timer', async () => {
    const nativeSetTimeout = globalThis.setTimeout; let adaptiveTimers = 0, retirement;
    const state = endpoint(new Channel(), module, (event, owner) => {
      if (event.state === 'transferring') retirement = observed(owner.cancel(event.transferId));
    });
    try {
      globalThis.setTimeout = (callback, delay, ...args) => {
        if (delay === 500) adaptiveTimers++;
        return nativeSetTimeout(callback, delay, ...args);
      };
      state.channel.open(); state.channel.inject({ version: 3, type: 'file-hello' });
      const id = crypto.randomUUID();
      state.channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes: 0, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      await state.owner.accept(id, (offer, signal) => Promise.resolve(sink(offer.sizeBytes, signal).save));
      await retirement.done; assert.equal(retirement.error, null);
      assert.equal(adaptiveTimers, 0);
    } finally { globalThis.setTimeout = nativeSetTimeout; await state.owner.dispose(); }
  });
  await check('hello-before-offer-does-not-consume-a-source-slot', async () => {
    const channel = new Channel(), state = endpoint(channel);
    try {
      assert.equal(state.owner.ready, false);
      assert.throws(() => state.owner.offer(new File(['x'], 'fixture.bin')), { name: 'InvalidStateError' });
      channel.open();
      assert.equal(state.owner.ready, false);
      channel.inject({ version: 3, type: 'file-hello' });
      assert.equal(state.owner.ready, true);
      const id = state.owner.offer(new File(['x'], 'fixture.bin')); assert.ok(id);
      await state.owner.cancel(id);
    } finally { await state.owner.dispose(); }
  });
  for (const sizeBytes of [0, 1, FILE_CHUNK_BYTES_MAX - 1, FILE_CHUNK_BYTES_MAX, FILE_CHUNK_BYTES_MAX + 1,
    batchBytes - 1, batchBytes, batchBytes + 1, 16 * 1024 * 1024]) {
    await check(`bounded-batch-and-tail-size-${sizeBytes}`, () => fixturePair(async (pair) => {
      const transfer = await begin(pair, sizeBytes); await completed(pair, transfer);
    }));
  }
  await check('multiple-frames-before-first-ACK-with-serial-writer', () => fixturePair(async (pair) => {
    const held = pair.gate(), transfer = await begin(pair, 8 * 1024 * 1024, { writeGate: held });
    await until(() => transfer.output.stats.writing === 1 && pair.a.channel.stats.dataFrames > 1, 'pipelined frames during first held write');
    assert.equal(pair.b.channel.controls.filter((frame) => frame.type === 'file-ack').length, 0);
    const ledger = pair.ledger.get(transfer.id); assert.ok(ledger.sent <= ledger.limit); assert.ok(ledger.sent > ledger.chunk);
    assert.ok(fileResources.usedBytes <= FILE_PAGE_PAYLOAD_BYTES_MAX);
    held.resolve(); await completed(pair, transfer);
    assert.ok(ledger.firstAckFrames > 1);
  }));
  await check('duplicate-cumulative-ACK-is-idempotent-through-final-ACK', () => fixturePair(async (pair) => {
    pair.b.channel.duplicateAcks = true;
    const transfer = await begin(pair, 2 * 1024 * 1024 + 1); await completed(pair, transfer);
    assert.equal(pair.a.channel.stats.dataBytes, transfer.input.file.size);
  }));
  for (const fault of ['rollback', 'written-beyond-sent', 'limit-beyond-size', 'limit-below-sent', 'cross-transfer']) {
    await check(`reject-ACK-${fault}`, () => manualSender(async ({ owner, channel, events }) => {
      const file = source(8 * 1024 * 1024).file, id = owner.offer(file), limit = 1024 * 1024;
      channel.inject({ version: 3, type: 'file-accept', transferId: id, writtenBytes: 0, sendLimitBytes: limit });
      await until(() => channel.stats.dataFrames > 2, 'sent data before invalid ACK');
      const sent = channel.stats.dataBytes;
      channel.inject({ version: 3, type: 'file-ack', transferId: id, writtenBytes: FILE_CHUNK_BYTES_MAX, sendLimitBytes: limit });
      const frame = { version: 3, type: 'file-ack', transferId: id, writtenBytes: FILE_CHUNK_BYTES_MAX, sendLimitBytes: limit };
      if (fault === 'rollback') frame.writtenBytes = 0;
      if (fault === 'written-beyond-sent') { frame.writtenBytes = sent + 1; frame.sendLimitBytes = file.size; }
      if (fault === 'limit-beyond-size') frame.sendLimitBytes = file.size + 1;
      if (fault === 'limit-below-sent') frame.sendLimitBytes = Math.max(FILE_CHUNK_BYTES_MAX, sent - 1);
      if (fault === 'cross-transfer') frame.transferId = crypto.randomUUID();
      channel.inject(frame);
      await until(() => channel.readyState === 'closed', 'file-only protocol failure');
      assert.ok(events.some((event) => event.transferId === id && event.state === 'failed'));
      assert.equal(events.some((event) => event.state === 'delivered'), false);
    }));
  }
  await check('OperationError-retries-the-same-unqueued-frame-on-low-event', () => fixturePair(async (pair) => {
    pair.a.channel.failNextData = true;
    const transfer = await begin(pair, 1024 * 1024 + 7); await completed(pair, transfer);
    assert.equal(pair.a.channel.stats.operationErrors, 1); assert.equal(pair.a.channel.stats.retriedSameWire, true);
    assert.equal(pair.a.channel.stats.dataBytes, transfer.input.file.size);
  }));
  await check('retired-source-read-holds-budget-and-suppresses-late-send', () => fixturePair(async (pair) => {
    const held = pair.gate(), transfer = await begin(pair, 2 * 1024 * 1024, { readGate: held });
    await until(() => transfer.input.stats.reading === 1, 'held source read');
    const disposal = observed(pair.a.owner.dispose()), sent = pair.a.channel.stats.dataFrames;
    await tick(); assert.equal(disposal.settled, false); assert.ok(fileResources.usedBytes > 0);
    held.resolve(); await disposal.done; assert.equal(disposal.error, null);
    assert.equal(pair.a.channel.stats.dataFrames, sent); assert.equal(transfer.input.stats.reading, 0);
  }));
  await check('retired-write-holds-budget-and-cannot-send-a-late-ACK', () => fixturePair(async (pair) => {
    const held = pair.gate(), transfer = await begin(pair, 2 * 1024 * 1024, { writeGate: held });
    await until(() => transfer.output.stats.writing === 1, 'held serial write');
    const cancellation = observed(pair.b.owner.cancel(transfer.id));
    const acks = pair.b.channel.controls.filter((frame) => frame.type === 'file-ack').length;
    await tick(); assert.equal(cancellation.settled, false); assert.ok(fileResources.usedBytes > 0);
    held.resolve(); await cancellation.done; assert.equal(cancellation.error, null);
    assert.equal(pair.b.channel.controls.filter((frame) => frame.type === 'file-ack').length, acks);
    assert.equal(pair.b.events.filter((event) => event.transferId === transfer.id).at(-1).state, 'cancelled');
  }));
  await check('retired-close-keeps-cancelled-terminal-without-delivered-frame', () => fixturePair(async (pair) => {
    const held = pair.gate(), transfer = await begin(pair, 1, { closeGate: held });
    await until(() => transfer.output.stats.closes === 1, 'held close');
    const cancellation = observed(pair.b.owner.cancel(transfer.id));
    await tick(); assert.equal(cancellation.settled, false); assert.ok(fileResources.usedBytes > 0);
    held.resolve(); await cancellation.done; assert.equal(cancellation.error, null);
    const final = pair.b.events.filter((event) => event.transferId === transfer.id).at(-1);
    assert.equal(final.state, 'cancelled');
    assert.equal(pair.b.channel.controls.some((frame) => frame.type === 'file-delivered'), false);
  }));
  await check('strict-hello-failures-cannot-open-a-source-slot', async () => {
    for (const frame of [{ version: 1, type: 'file-hello' }, { version: 3, type: 'file-hello', extra: true },
      { version: 3, type: 'file-hello', transferId: crypto.randomUUID() }, '{', { version: 3, type: 'unknown' }]) {
      const channel = new Channel(), state = endpoint(channel);
      try {
        channel.open(); channel.inject(frame);
        assert.equal(channel.readyState, 'closed'); assert.equal(state.owner.ready, false);
        assert.throws(() => state.owner.offer(new File(['x'], 'fixture.bin')), { name: 'InvalidStateError' });
        assert.deepEqual(state.events, []);
      } finally { await state.owner.dispose(); }
    }
  });
  await check('real-ten-second-handshake-expiry-and-duplicate-hello-no-refresh', async () => {
    const absent = new Channel(), blocked = new Channel();
    blocked.bufferFloor = FILE_BUFFER_BYTES_MAX + 16 * 1024;
    const owners = [endpoint(absent), endpoint(blocked)];
    const openedAtMs = performance.now();
    try {
      absent.open(); blocked.open(); blocked.inject({ version: 3, type: 'file-hello' });
      for (const state of owners) {
        assert.equal(state.owner.ready, false);
        assert.throws(() => state.owner.offer(new File(['x'], 'fixture.bin')), { name: 'InvalidStateError' });
      }
      await pause(5000);
      blocked.inject({ version: 3, type: 'file-hello' });
      const repeatedHelloAtMs = performance.now() - openedAtMs;
      await until(() => owners.every(({ channel }) => channel.readyState === 'closed'), 'original handshake deadline', 7500);
      const elapsedMs = performance.now() - openedAtMs;
      assert.ok(elapsedMs >= 9500 && elapsedMs < 12_500, `Handshake elapsed ${elapsedMs}ms`);
      for (const state of owners) { assert.equal(state.owner.ready, false); assert.deepEqual(state.events, []); }
      samples.push({ kind: 'real-handshake-timeout', elapsedMs, repeatedHelloAtMs, localHelloBlocked: true });
    } finally { await Promise.all(owners.map(({ owner }) => owner.dispose())); }
  });
  await check('receive-credit-is-checked-before-queueing-an-overlimit-frame', async () => {
    const channel = new Channel(), state = endpoint(channel), held = deferred();
    const id = crypto.randomUUID(), sizeBytes = 8 * 1024 * 1024;
    let output;
    try {
      channel.open(); channel.inject({ version: 3, type: 'file-hello' });
      channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      await state.owner.accept(id, (offer, signal) => { output = sink(offer.sizeBytes, signal, { writeGate: held }); return Promise.resolve(output.save); });
      const accept = channel.controls.find((frame) => frame.type === 'file-accept');
      let sentBytes = 0;
      while (sentBytes + FILE_CHUNK_BYTES_MAX <= accept.sendLimitBytes) {
        channel.inject(encodeFileChunk(id, sentBytes, new Uint8Array(FILE_CHUNK_BYTES_MAX)));
        sentBytes += FILE_CHUNK_BYTES_MAX;
      }
      assert.equal(channel.readyState, 'open'); assert.equal(output.stats.writing, 1);
      channel.inject(encodeFileChunk(id, sentBytes, new Uint8Array(FILE_CHUNK_BYTES_MAX)));
      assert.equal(channel.readyState, 'closed');
      assert.ok(state.events.some((event) => event.transferId === id && event.state === 'failed'));
      assert.equal(output.stats.writes, 1); assert.equal(channel.controls.some((frame) => frame.type === 'file-ack'), false);
    } finally { held.resolve(); await state.owner.dispose(); }
  });
  await check('non-tail-short-frame-is-rejected-before-write', async () => {
    const channel = new Channel(), state = endpoint(channel), id = crypto.randomUUID();
    let output;
    try {
      channel.open(); channel.inject({ version: 3, type: 'file-hello' });
      channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes: FILE_CHUNK_BYTES_MAX * 2, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
      await state.owner.accept(id, (offer, signal) => { output = sink(offer.sizeBytes, signal); return Promise.resolve(output.save); });
      channel.inject(encodeFileChunk(id, 0, new Uint8Array(1)));
      assert.equal(channel.readyState, 'closed'); assert.equal(output.stats.writes, 0);
    } finally { await state.owner.dispose(); }
  });
  await check('a-grant-smaller-than-a-batch-flushes-without-file-end', () => fixturePair(async (pair) => {
    // Application-wire injection reduces only the first grant. The production
    // receiver still owns its normal conservative reservation and write timer.
    pair.b.channel.transform = (data) => {
      if (typeof data !== 'string') return data;
      const frame = JSON.parse(data);
      return frame.type === 'file-accept' ? JSON.stringify({ ...frame, sendLimitBytes: FILE_CHUNK_BYTES_MAX }) : data;
    };
    const transfer = await begin(pair, batchBytes * 2 + 1); await completed(pair, transfer);
    const state = pair.ledger.get(transfer.id);
    assert.equal(state.firstAckFrames, 1); assert.ok(transfer.output.stats.writes > 1);
  }));
  await check('OperationError-at-zero-buffer-recovers-without-a-low-event', () => fixturePair(async (pair) => {
    pair.a.channel.zeroBufferedError = true; pair.a.channel.suppressLowEvents = true;
    pair.a.channel.failNextData = true;
    const lowEventsBefore = pair.a.channel.stats.lowEvents;
    const transfer = await begin(pair, batchBytes + 1); await completed(pair, transfer);
    assert.equal(pair.a.channel.stats.lowEvents, lowEventsBefore);
    assert.equal(pair.a.channel.stats.operationErrors, 1); assert.equal(pair.a.channel.stats.retriedSameWire, true);
  }));
  for (const action of ['cancel', 'dispose']) {
    await check(`synchronous-save-factory-${action}-awaits-late-sink-and-abort`, async () => {
      const channel = new Channel(), state = endpoint(channel), opening = deferred(), aborting = deferred();
      const id = crypto.randomUUID(); let retirement, aborts = 0;
      try {
        channel.open(); channel.inject({ version: 3, type: 'file-hello' });
        channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes: 0, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
        const acceptance = observed(state.owner.accept(id, () => {
          retirement = observed(action === 'cancel' ? state.owner.cancel(id) : state.owner.dispose());
          return opening.promise;
        }));
        await tick(); assert.equal(retirement.settled, false); assert.ok(fileResources.usedBytes > 0);
        opening.resolve({ abort: async () => { aborts++; await aborting.promise; } });
        await until(() => aborts === 1, 'late sink abort'); assert.equal(retirement.settled, false);
        aborting.resolve(); await Promise.all([acceptance.done, retirement.done]);
        assert.equal(retirement.error, null); assert.equal(acceptance.error, null); assert.equal(aborts, 1);
        assert.equal(channel.controls.some((frame) => frame.type === 'file-accept'), false);
      } finally {
        opening.resolve({ abort: async () => { aborts++; } }); aborting.resolve(); await state.owner.dispose();
      }
    });
  }
  await check('delayed-duplicate-final-ACK-is-harmless-while-waiting-delivered', () => fixturePair(async (pair) => {
    const held = pair.gate(), transfer = await begin(pair, FILE_CHUNK_BYTES_MAX + 1, { closeGate: held });
    await until(() => pair.a.events.some((event) => event.transferId === transfer.id && event.state === 'waiting-delivered') && transfer.output.stats.closes === 1, 'waiting-delivered with held close');
    const ack = pair.b.channel.controls.filter((frame) => frame.type === 'file-ack').at(-1);
    assert.equal(ack.writtenBytes, transfer.input.file.size);
    pair.a.channel.inject(ack); await tick();
    assert.equal(pair.a.channel.readyState, 'open');
    assert.equal(pair.a.events.some((event) => event.transferId === transfer.id && event.state === 'failed'), false);
    held.resolve(); await completed(pair, transfer);
  }));
  await check('dual-direction-full-data-buffers-preserve-ACK-and-cancel-control-space', () => fixturePair(async (pair) => {
    const firstGate = pair.gate(), secondGate = pair.gate();
    const first = await begin(pair, 2 * 1024 * 1024, { writeGate: firstGate });
    const reverseInput = source(2 * 1024 * 1024 + 1), reverseId = pair.b.owner.offer(reverseInput.file);
    await until(() => pair.a.events.some((event) => event.transferId === reverseId && event.state === 'offered'), 'reverse offer');
    let reverseOutput;
    await pair.a.owner.accept(reverseId, (offer, signal) => { reverseOutput = sink(offer.sizeBytes, signal, { writeGate: secondGate }); return Promise.resolve(reverseOutput.save); });
    await until(() => first.output.stats.writing === 1 && reverseOutput.stats.writing === 1, 'both held writers');
    pair.a.channel.bufferFloor = pair.b.channel.bufferFloor = FILE_BUFFER_BYTES_MAX;
    await tick(); await tick();
    const before = [pair.a, pair.b].map(({ channel }) => channel.controls.filter((frame) => frame.type === 'file-ack').length);
    firstGate.resolve(); secondGate.resolve();
    await until(() => [pair.a, pair.b].every(({ channel }, index) => channel.controls.filter((frame) => frame.type === 'file-ack').length > before[index]), 'both ACKs through full data buffers');
    await Promise.all([pair.a.owner.cancel(first.id), pair.b.owner.cancel(reverseId)]);
    assert.equal(pair.a.channel.readyState, 'open'); assert.equal(pair.b.channel.readyState, 'open');
    for (const endpoint of [pair.a, pair.b]) assert.ok(endpoint.channel.controls.some((frame) => frame.type === 'file-cancel'));
    pair.a.channel.bufferFloor = pair.b.channel.bufferFloor = 0;
  }));
  for (const failureStage of ['write', 'close', 'abort']) {
    await check(`isolated-${failureStage}-and-cleanup-failure-wait-for-opposite-read`, async () => {
      const isolated = await isolatedSessionModule(), channel = new Channel(), state = endpoint(channel, isolated), held = deferred();
      const primary = new DOMException('Injected operation failure', failureStage === 'write' ? 'QuotaExceededError' : 'OperationError');
      const cleanupFailure = new Error('Injected first cleanup rejection');
      const incomingId = crypto.randomUUID(); let aborts = 0, writtenBytes = 0, cancellation;
      try {
        channel.open(); channel.inject({ version: 3, type: 'file-hello' });
        const outgoingId = state.owner.offer(source(1, held).file);
        channel.inject({ version: 3, type: 'file-accept', transferId: outgoingId, writtenBytes: 0, sendLimitBytes: 1 });
        await tick();
        channel.inject({ version: 3, type: 'file-offer', transferId: incomingId, name: 'fixture.bin', sizeBytes: 1, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
        await state.owner.accept(incomingId, async () => ({
          get writtenBytes() { return writtenBytes; }, committed: false, state: 'open',
          async write(offset, bytes) { if (failureStage === 'write') throw primary; writtenBytes += bytes.byteLength; },
          async close() { if (failureStage === 'close') throw primary; return { sizeBytes: writtenBytes }; },
          async abort() { aborts++; throw cleanupFailure; },
        }));
        if (failureStage === 'abort') cancellation = observed(state.owner.cancel(incomingId));
        else {
          channel.inject(encodeFileChunk(incomingId, 0, new Uint8Array([1])));
          if (failureStage === 'close') {
            await until(() => channel.controls.some((frame) => frame.type === 'file-ack' && frame.transferId === incomingId), 'write before close failure');
            channel.inject({ version: 3, type: 'file-end', transferId: incomingId, sizeBytes: 1, sha256: createHash('sha256').update(new Uint8Array([1])).digest('hex') });
          }
        }
        await until(() => state.errors.length === 1, 'cleanup failure callback');
        const disposal = observed(state.owner.dispose());
        await tick(); assert.equal(disposal.settled, false); assert.ok(isolated.fileResources.usedBytes > 0);
        held.resolve(); await disposal.done; assert.equal(disposal.error, cleanupFailure);
        if (cancellation) { await cancellation.done; assert.equal(cancellation.error, cleanupFailure); }
        if (failureStage !== 'abort') {
          const failure = state.events.find((event) => event.transferId === incomingId && event.state === 'failed');
          assert.equal(failure?.errorName, primary.name);
        }
        assert.equal(aborts, 1); assert.equal(state.errors.length, 1);
        faultSamples.push({ failureStage, retainedBytesInPoisonedIsolatedModule: isolated.fileResources.usedBytes,
          mainModuleReservedBytes: fileResources.usedBytes, disposalError: disposal.error.name });
      } finally { held.resolve(); await state.owner.dispose().catch(() => {}); }
    });
  }
  await check('adaptive-window-control-overflow-fails-closed-without-uncaught-timer-error', () => manualSender(async ({ owner, channel, events }) => {
    const uncaught = [];
    const onUncaught = (error) => { uncaught.push(error.name); channel.close(); };
    process.on('uncaughtException', onUncaught);
    try {
      const outgoingId = owner.offer(source(1).file);
      channel.inject({ version: 3, type: 'file-accept', transferId: outgoingId, writtenBytes: 0, sendLimitBytes: 0 });
      channel.bufferFloor = FILE_BUFFER_BYTES_MAX + 16 * 1024;
      const offered = { version: 3, type: 'file-offer', name: 'fixture.bin', sizeBytes: 1, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX };
      channel.inject({ ...offered, transferId: crypto.randomUUID() });
      for (let index = 0; index < 12; index++) channel.inject({ ...offered, transferId: crypto.randomUUID() });
      assert.equal(channel.readyState, 'open');
      await until(() => channel.readyState === 'closed', 'bounded control overflow at second adaptive sample', 3000);
      assert.deepEqual(uncaught, [], 'An adaptive timer error escaped the session');
      assert.equal(owner.ready, false);
      assert.ok(events.some((event) => event.transferId === outgoingId && event.state === 'failed' && event.errorName === 'DataError'));
      samples.push({ kind: 'adaptive-timer-control-overflow', queuedBusyReplies: 12, uncaughtNames: uncaught, finalChannelState: channel.readyState });
    } finally { process.removeListener('uncaughtException', onUncaught); }
  }));
  await check('cancel-control-overflow-notifies-peer-or-fails-the-file-channel-closed', () => manualSender(async ({ owner, channel, events }) => {
    const outgoingId = owner.offer(source(1).file);
    channel.inject({ version: 3, type: 'file-accept', transferId: outgoingId, writtenBytes: 0, sendLimitBytes: 0 });
    channel.bufferFloor = FILE_BUFFER_BYTES_MAX + 16 * 1024;
    const offered = { version: 3, type: 'file-offer', name: 'fixture.bin', sizeBytes: 1, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX };
    channel.inject({ ...offered, transferId: crypto.randomUUID() });
    for (let index = 0; index < 12; index++) channel.inject({ ...offered, transferId: crypto.randomUUID() });
    assert.equal(channel.readyState, 'open');
    await owner.cancel(outgoingId);
    channel.bufferFloor = 0; channel.low(); await tick();
    const cancelSent = channel.controls.some((frame) => frame.type === 'file-cancel' && frame.transferId === outgoingId);
    samples.push({ kind: 'cancel-control-overflow', queuedBusyReplies: 12, cancelSent,
      finalChannelState: channel.readyState, ready: owner.ready,
      sentTypes: channel.controls.map((frame) => frame.type) });
    assert.ok(events.some((event) => event.transferId === outgoingId && event.state === 'cancelled'));
    assert.ok(cancelSent || channel.readyState === 'closed', 'Local cancellation was silently lost while the file channel remained open');
    if (channel.readyState === 'closed') assert.equal(owner.ready, false);
  }));
  await check('exhausted-page-budget-rejects-offer-before-source-slot-or-read', () => manualSender(async ({ owner, channel, events }) => {
    const input = source(1), lease = fileResources.reserve(FILE_PAGE_PAYLOAD_BYTES_MAX - fileResources.usedBytes);
    assert.ok(lease);
    try {
      assert.throws(() => owner.offer(input.file), { name: 'FileBudgetError' });
      assert.equal(input.stats.reads, 0); assert.deepEqual(events, []);
      assert.equal(channel.controls.some((frame) => frame.type === 'file-offer'), false);
      lease.release();
      const id = owner.offer(input.file); assert.ok(id); assert.equal(input.stats.reads, 0);
      await owner.cancel(id);
    } finally { lease.release(); }
  }));
  await check('exhausted-page-budget-rejects-accept-before-picker-and-allows-user-retry', () => manualSender(async ({ owner, channel, events }) => {
    const id = crypto.randomUUID(); let factoryCalls = 0;
    channel.inject({ version: 3, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes: 0, mediaType: '', chunkBytes: FILE_CHUNK_BYTES_MAX });
    const lease = fileResources.reserve(FILE_PAGE_PAYLOAD_BYTES_MAX - fileResources.usedBytes); assert.ok(lease);
    const factory = (offer, signal) => { factoryCalls++; return Promise.resolve(sink(offer.sizeBytes, signal).save); };
    try {
      const acceptance = owner.accept(id, factory);
      assert.equal(factoryCalls, 0, 'No factory invocation may precede a failed budget admission');
      assert.equal(events.at(-1).state, 'offered');
      await assert.rejects(acceptance, { name: 'FileBudgetError' });
      assert.equal(factoryCalls, 0); assert.equal(events.at(-1).state, 'offered');
      lease.release();
      const retried = owner.accept(id, factory); assert.equal(factoryCalls, 1);
      await retried; assert.equal(events.at(-1).state, 'transferring');
      await owner.cancel(id);
    } finally { lease.release(); }
  }));
  await check('real-120-second-watchdog-ignores-duplicate-ACKs-and-window-requests', async () => {
    const channel = new Channel(), expired = deferred(), baseline = fileResources.usedBytes;
    let transferId = null, acceptedAtMs = null, elapsedMs = null, duplicateAcks = 0, windowRequests = 0;
    let terminalFrame = null, duplicateTimer = null, guardTimer = null, guardExceeded = false;
    const state = endpoint(channel, module, (event) => {
      if (event.transferId === transferId && event.state === 'failed') {
        elapsedMs = performance.now() - acceptedAtMs; expired.resolve();
      }
    });
    channel.onSend = (data) => {
      if (typeof data !== 'string') return;
      const frame = JSON.parse(data);
      if (frame.type === 'file-window') windowRequests++;
      if (frame.type === 'file-cancel') terminalFrame = frame;
      // This real two-minute case retains scalar counts and the one terminal
      // control only. Adaptive requests never build a per-request history.
      channel.controls.length = 0;
    };
    try {
      channel.open(); channel.inject({ version: 3, type: 'file-hello' });
      const input = source(1); transferId = state.owner.offer(input.file);
      acceptedAtMs = performance.now();
      channel.inject({ version: 3, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 0 });
      duplicateTimer = setInterval(() => {
        duplicateAcks++;
        channel.inject({ version: 3, type: 'file-ack', transferId, writtenBytes: 0, sendLimitBytes: 0 });
      }, 5000);
      guardTimer = setTimeout(() => { guardExceeded = true; expired.resolve(); }, 125_000);
      await expired.promise;
      clearInterval(duplicateTimer); clearTimeout(guardTimer);
      const failure = state.events.find((event) => event.transferId === transferId && event.state === 'failed');
      assert.equal(guardExceeded, false, 'Duplicate traffic refreshed the actual progress deadline');
      assert.equal(failure?.errorName, 'TimeoutError');
      assert.ok(elapsedMs >= 119_500 && elapsedMs < 125_000, `Actual progress timeout elapsed ${elapsedMs}ms`);
      assert.ok(duplicateAcks >= 20); assert.ok(windowRequests >= 2);
      assert.equal(channel.stats.dataFrames, 0); assert.equal(input.stats.reads, 0);
      assert.deepEqual(terminalFrame, { version: 3, type: 'file-cancel', transferId, reason: 'failed' });
      await state.owner.dispose(); assert.equal(fileResources.usedBytes, baseline);
      samples.push({ kind: 'real-progress-watchdog', elapsedMs, duplicateAckPeriodMs: 5000,
        duplicateAcks, windowRequests, dataFrames: channel.stats.dataFrames, sourceReads: input.stats.reads,
        terminalFrame, reservedBytesAfterDispose: fileResources.usedBytes });
    } finally {
      clearInterval(duplicateTimer); clearTimeout(guardTimer); await state.owner.dispose();
    }
  });
  await check('page-budget-reservations-are-shared-bounded-and-idempotent', async () => {
    const baseline = fileResources.usedBytes;
    const lease = fileResources.reserve(FILE_PAGE_PAYLOAD_BYTES_MAX - baseline); assert.ok(lease);
    assert.equal(fileResources.reserve(1), null);
    assert.equal(lease.resize(FILE_PAGE_PAYLOAD_BYTES_MAX - baseline + 1), false);
    lease.release(); lease.release(); assert.equal(fileResources.usedBytes, baseline);
  });
} catch (error) {
  results.push({ name: stage, passed: false, failure: { name: error.name, message: error.message } });
  console.error(`FAIL ${stage}: ${error.name} ${error.message}`); process.exitCode = 1;
} finally {
  await writeFile(`${out}/report.json`, JSON.stringify({ protocolVersion: 3, bundleSha256: createHash('sha256').update(compiled.outputFiles[0].text).digest('hex'),
    results, samples, faultSamples, finalizationBuild,
    finalReservedBytes: fileResources.usedBytes, boundaries: { nativeRtc: false, nativeSave: false, realDisk: false, rssMeasured: false } }, null, 2));
  console.log(`Report: ${out}/report.json`);
}
