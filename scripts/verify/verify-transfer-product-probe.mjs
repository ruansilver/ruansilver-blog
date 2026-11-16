import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createTransferProductProbePlugin, instrumentTransferProductSource } from './transfer-product-probe.mjs';

const out = path.resolve('output/transfer-product-probe', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S131', passed: true, checks: [], sources: [], resources: {},
  scope: 'Verification-only exact production call sites. Deterministic room/PC/channel/sink fixtures and a real disk FileChooser. No room server, GTK, ACK scheduler/ledger integration, global owner certification or full Chrome tree.' };
const key = Symbol.for('ruansilver.verify.product-probe.fixture');
const probeModule = path.join(out, 'consumer.mjs');
await writeFile(probeModule, `const key = Symbol.for('ruansilver.verify.product-probe.fixture');
export function event(name, context) { globalThis[key]?.event(name, context); }
export function invoke(name, context, call) { return globalThis[key] ? globalThis[key].invoke(name, context, call) : call(); }
`);
const entry = `export { mountTransferPage } from './src/lib/transfer/transfer-controller.ts';
export { createFileDraft } from './src/lib/transfer/file-draft.ts';
export { createRtcSession } from './src/lib/transfer/rtc-session.ts';
export { createFileDispatch } from './src/lib/transfer/file-dispatch.ts';
export { createFileSession } from './src/lib/transfer/file-session.ts';
export { openFileSave } from './src/lib/transfer/file-save.ts';
export { encodeFileChunk, createFileIntegrity } from './src/lib/transfer/file-protocol.ts';`;
const options = { stdin: { contents: entry, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'node' };
const baseline = await build(options);
const built = await build({ ...options, plugins: [createTransferProductProbePlugin({ probeModule, onSource: value => report.sources.push(value) })] });
await writeFile(path.join(out, 'instrumented.mjs'), built.outputFiles[0].text);
const api = await import(pathToFileURL(path.join(out, 'instrumented.mjs')));
const plain = await import(`data:text/javascript;base64,${Buffer.from(baseline.outputFiles[0].text).toString('base64')}`);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const id = '12345678-1234-4234-8234-123456789abc';
const emptyHash = digest(new Uint8Array());
await Promise.all([api.createFileIntegrity(0).ready, plain.createFileIntegrity(0).ready]);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const probe = (event = () => {}, invoke = (_name, _context, call) => call()) => { globalThis[key] = { event, invoke }; };
async function check(name, call) {
  try { await call(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); console.error(name, error.message); }
  finally { delete globalThis[key]; }
}
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; ordered = true; maxRetransmits = null; maxPacketLifeTime = null;
  constructor(kind = 'file') { super(); this.label = this.protocol = `transfer-${kind}-v1`; this.sent = []; }
  send(data) {
    assert.equal(this.readyState, 'open');
    if (typeof data === 'string' && JSON.parse(data).type === 'file-hello') {
      this.receive({ type: 'file-hello' });
      return;
    }
    assert.ok(this.sent.length < 32); this.sent.push(data);
  }
  receive(frame) {
    this.dispatchEvent(new MessageEvent('message', { data: frame instanceof ArrayBuffer || typeof frame === 'string'
      ? frame : JSON.stringify({ version: 2, ...(frame.type === 'file-hello' ? {} : { transferId: id }), ...frame }) }));
  }
  close() { if (this.readyState !== 'closed') { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); } }
}
function session(module = api, callbacks = {}) {
  const channel = new Channel();
  const owner = module.createFileSession('peer', channel, () => 65536, { transfer: callbacks.transfer ?? (() => {}), cleanupError: callbacks.cleanupError ?? (() => {}) });
  return { channel, owner };
}
function offer(channel, sizeBytes = 0) {
  channel.receive({ type: 'file-offer', name: 'fixture.bin', sizeBytes, mediaType: '', chunkBytes: 16356 });
}

await check('six-exact-sources-and-drift-or-relative-consumer-refused', async () => {
  assert.equal(report.sources.length, 6);
  assert.equal(new Set(report.sources.map(source => source.path)).size, 6);
  for (const source of report.sources) {
    const original = await readFile(source.path, 'utf8'), name = path.basename(source.path);
    assert.equal(digest(original), source.sha256);
    assert.throws(() => instrumentTransferProductSource(name, original + '\n', probeModule), /source drift/);
    assert.throws(() => instrumentTransferProductSource(name, original, './consumer.mjs'), /absolute/);
    assert.equal(digest(instrumentTransferProductSource(name, original, probeModule)), source.instrumentedSha256);
  }
  assert.throws(() => instrumentTransferProductSource('unknown.ts', '', probeModule), /source drift/);
});

await check('plain-and-pass-through-instrumented-session-have-identical-wire-and-timers', async () => {
  async function run(module) {
    let timers = 0;
    const original = globalThis.setTimeout;
    globalThis.setTimeout = (...args) => { timers++; return original(...args); };
    const s = session(module), bytes = new Uint8Array([1, 2, 3]);
    try {
      offer(s.channel, 3);
      await s.owner.accept(id, async () => ({ write: async () => {}, close: async () => ({ sizeBytes: 3 }), abort: async () => {} }));
      s.channel.receive(module.encodeFileChunk(id, 0, bytes)); await flush();
      s.channel.receive({ type: 'file-end', sizeBytes: 3, sha256: digest(bytes) }); await flush();
      return { timers, wire: s.channel.sent };
    } finally { await s.owner.dispose(); globalThis.setTimeout = original; }
  }
  probe(); assert.deepEqual(await run(api), await run(plain));
});

await check('progress-timeout-origin-precedes-retirement-and-abort-with-the-original-deadline', async () => {
  const setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout, timers = new Map();
  const originalPerformance = globalThis.performance;
  let nowMs = 0;
  globalThis.performance = { now: () => nowMs };
  const order = []; let transfer, s;
  globalThis.setTimeout = (callback, ms) => {
    assert.ok([10000, 120000].includes(ms));
    const token = {};
    timers.set(token, () => { timers.delete(token); callback(); });
    return token;
  };
  globalThis.clearTimeout = token => { timers.delete(token); };
  probe((name, context) => {
    if (name === 'transfer-created') {
      transfer = context.transfer;
      transfer.lifetime.signal.addEventListener('abort', () => { order.push('signal'); });
    }
    if (name === 'file-progress-timeout' || name === 'transfer-retire') {
      assert.equal(context.transfer, transfer); assert.equal(transfer.live, true);
      assert.equal(transfer.lifetime.signal.aborted, false); order.push(name);
    }
  });
  try {
    s = session(); offer(s.channel); const callback = [...timers.values()][0];
    callback(); assert.deepEqual(order, []);
    nowMs = 120000; [...timers.values()][0](); await flush();
    assert.deepEqual(order, ['file-progress-timeout', 'transfer-retire', 'signal']);
    assert.equal(transfer.state, 'failed'); assert.equal(timers.size, 0);
    assert.equal(JSON.parse(s.channel.sent[0]).type, 'file-cancel');
    assert.equal(JSON.parse(s.channel.sent[0]).reason, 'failed');
    callback(); assert.equal(order.length, 3);
  } finally { await s?.owner.dispose(); globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer; globalThis.performance = originalPerformance; }
});

await check('ordinary-TimeoutError-and-retired-timer-do-not-emit-progress-timeout', async () => {
  const setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout, timers = new Map();
  let timeouts = 0, callback, s;
  globalThis.setTimeout = (call, ms) => { assert.ok([10000, 120000].includes(ms)); const token = {}; timers.set(token, call); return token; };
  globalThis.clearTimeout = token => { timers.delete(token); };
  probe(name => { if (name === 'file-progress-timeout') timeouts++; });
  try {
    s = session(); offer(s.channel); callback = [...timers.values()][0];
    const error = new DOMException('ordinary factory rejection', 'TimeoutError');
    await assert.rejects(s.owner.accept(id, () => Promise.reject(error)), reason => reason === error);
    await flush(); callback(); assert.equal(timeouts, 0); assert.equal(timers.size, 0);
  } finally { await s?.owner.dispose(); globalThis.setTimeout = setTimer; globalThis.clearTimeout = clearTimer; }
});

await check('draft-events-keep-independent-source-IDs-without-taking-a-source-snapshot', async () => {
  const file = new File(['fixture'], 'same.bin'), slots = new Array(2).fill(null);
  let created = 0, removed = 0, cleared = 0, draftToken;
  probe((name, context) => {
    if (name === 'draft-created') draftToken = context.draft;
    if (name === 'draft-source') {
      assert.equal(context.draft, draftToken); assert.equal(context.file, file); assert.equal('sources' in context, false);
      const slot = slots.indexOf(null); assert.ok(slot >= 0); slots[slot] = context.sourceId; created++;
    }
    if (name === 'draft-remove') { assert.equal(context.draft, draftToken); const slot = slots.indexOf(context.sourceId); assert.ok(slot >= 0); slots[slot] = null; removed++; }
    if (name === 'draft-clear') { assert.equal(context.draft, draftToken); slots.fill(null); cleared++; }
  });
  const draft = api.createFileDraft();
  for (let i = 0; i < 1000; i++) {
    draft.add([file, file]); assert.notEqual(slots[0], slots[1]);
    const [first, second] = draft.entries(); assert.equal(first.file, file); assert.equal(second.file, file);
    assert.equal(first.sourceId, slots[0]); assert.equal(second.sourceId, slots[1]);
    draft.remove(first.sourceId); draft.clear(); assert.equal(draft.size, 0);
  }
  assert.equal(created, 2000); assert.equal(removed, 1000); assert.equal(cleared, 1000); assert.ok(slots.every(value => value === null));
});

await check('write-and-finish-continuations-follow-public-await-and-validation-before-control', async () => {
  const writeNative = deferred(), writePublic = deferred(), closeNative = deferred(), closePublic = deferred();
  const s = session(), bytes = new Uint8Array([1, 2, 3]);
  let writeReactions = 0, closeReactions = 0, writeContinuation = 0, finishContinuation = 0, transfer, sink;
  probe((name, context) => {
    if (name === 'transfer-created') transfer = context.transfer;
    if (name === 'write-continuation') {
      assert.equal(context.transfer, transfer); assert.equal(context.sink, sink); assert.equal(context.writtenBytes, 3);
      assert.equal(writeReactions, 1); assert.equal(s.channel.sent.length, 1); writeContinuation++;
    }
    if (name === 'finish-continuation') {
      assert.equal(context.transfer, transfer); assert.equal(context.saved.sizeBytes, 3);
      assert.equal(closeReactions, 1); assert.equal(s.channel.sent.length, 2); finishContinuation++;
    }
  }, (name, context, call) => {
    const result = call();
    if (name === 'save-write') { assert.equal(context.sink, sink); assert.equal(result, sink.writePromise); }
    if (name === 'save-close') { assert.equal(context.sink, sink); assert.equal(result, sink.closePromise); }
    return result;
  });
  sink = { write() { return this.writePromise; }, close() { return this.closePromise; }, abort: async () => {} };
  sink.writePromise = writeNative.promise.then(() => { writeReactions++; return writePublic.promise; });
  sink.closePromise = closeNative.promise.then(() => { closeReactions++; return closePublic.promise; });
  try {
    offer(s.channel, 3); await s.owner.accept(id, () => Promise.resolve(sink));
    s.channel.receive(api.encodeFileChunk(id, 0, bytes)); writeNative.resolve(); await flush();
    assert.equal(writeReactions, 1); assert.equal(writeContinuation, 0);
    writePublic.resolve(); await flush(); assert.equal(writeContinuation, 1);
    assert.equal(JSON.parse(s.channel.sent[1]).type, 'file-ack');
    s.channel.receive({ type: 'file-end', sizeBytes: 3, sha256: digest(bytes) }); closeNative.resolve(); await flush();
    assert.equal(closeReactions, 1); assert.equal(finishContinuation, 0);
    closePublic.resolve({ sizeBytes: 3 }); await flush(); assert.equal(finishContinuation, 1);
    assert.equal(JSON.parse(s.channel.sent[2]).type, 'file-saved');
  } finally { writeNative.resolve(); writePublic.resolve(); closeNative.resolve(); closePublic.resolve({ sizeBytes: 3 }); await s.owner.dispose(); }
});

await check('cancelled-started-write-or-close-cannot-reach-business-continuations', async () => {
  for (const stage of ['write', 'close']) {
    const gate = deferred(), s = session(); let continuations = 0, retired = false, cleanup, transfer;
    probe((name, context) => {
      if (name === 'transfer-created') transfer = context.transfer;
      if (name.endsWith('-continuation')) continuations++;
      if (name === 'transfer-retire') { assert.equal(context.transfer.live, true); retired = true; }
      if (name === 'transfer-cleanup') { assert.equal(context.transfer.live, false); cleanup = context.promise; }
    });
    offer(s.channel, stage === 'write' ? 1 : 0);
    await s.owner.accept(id, async () => ({ write: () => gate.promise, close: () => gate.promise, abort: async () => {} }));
    if (stage === 'write') s.channel.receive(api.encodeFileChunk(id, 0, new Uint8Array([1])));
    else s.channel.receive({ type: 'file-end', sizeBytes: 0, sha256: emptyHash });
    const cancellation = s.owner.cancel(id); assert.equal(retired, true); assert.equal(cleanup, cancellation);
    let settled = false; void cancellation.then(() => { settled = true; }); await flush(); assert.equal(settled, false);
    gate.resolve(stage === 'close' ? { sizeBytes: 0 } : undefined); await cancellation;
    assert.equal(continuations, 0); assert.equal(transfer.source, null); assert.equal(transfer.sink, null);
    await s.owner.dispose();
  }
});

await check('public-close-rejection-and-wrong-size-never-publish-finish-continuation', async () => {
  for (const failure of ['reject', 'size']) {
    const s = session(); let continuations = 0, failed = false;
    probe((name, context) => {
      if (name === 'finish-continuation') continuations++;
      if (name === 'transfer-retire') failed ||= context.state === 'failed';
    });
    offer(s.channel);
    await s.owner.accept(id, async () => ({ close: () => failure === 'reject'
      ? Promise.reject(new DOMException('fixture', 'OperationError')) : Promise.resolve({ sizeBytes: 1 }), abort: async () => {} }));
    s.channel.receive({ type: 'file-end', sizeBytes: 0, sha256: emptyHash }); await flush();
    assert.equal(failed, true); assert.equal(continuations, 0);
    assert.equal(s.channel.sent.some(wire => JSON.parse(wire).type === 'file-saved'), false); await s.owner.dispose();
  }
});

await check('dispatch-binds-same-File-multiple-source-and-peer-before-offer-callback', async () => {
  const file = new File([new Uint8Array([1])], 'same.bin'), slots = new Array(9).fill(null), sessions = new Map();
  let sourceContext = null, bindings = 0, callbacks = 0;
  probe((name, context) => {
    if (name !== 'transfer-created' || context.transfer.direction !== 'send') return;
    assert.ok(sourceContext); assert.equal(context.transfer.source, sourceContext.file);
    assert.equal(context.memberId, sourceContext.memberId);
    const slot = slots.indexOf(null); assert.ok(slot >= 0);
    slots[slot] = { transfer: context.transfer, sourceId: sourceContext.sourceId, peer: context.memberId }; bindings++;
  }, (name, context, call) => {
    if (name !== 'dispatch-offer') return call();
    const previous = sourceContext; sourceContext = context;
    try { return call(); } finally { sourceContext = previous; }
  });
  const dispatches = [];
  try {
    for (const sourceId of ['source-a', 'source-b']) {
      let dispatch;
      const targets = ['peer-a', 'peer-b'].map(peer => `${sourceId}-${peer}`);
      for (const peer of targets) {
        const channel = new Channel();
        sessions.set(peer, api.createFileSession(peer, channel, () => 65536, { transfer(event) {
          assert.ok(slots.some(slot => slot?.transfer.offer.transferId === event.transferId)); callbacks++; dispatch.transfer(event);
        }, cleanupError() {} }));
      }
      dispatch = api.createFileDispatch({ offer: (peer, original) => sessions.get(peer).offer(original),
        cancel: (peer, transferId) => sessions.get(peer).cancel(transferId) }, { changed() {}, cleanupError() {} });
      dispatches.push(dispatch); dispatch.submit([{ sourceId, file }], targets);
    }
    assert.equal(bindings, 4); assert.equal(callbacks, 4); assert.equal(sourceContext, null);
    assert.equal(new Set(slots.filter(Boolean).map(slot => slot.sourceId)).size, 2);
    assert.ok(slots.filter(Boolean).every(slot => slot.transfer.source === file));
  } finally { for (const dispatch of dispatches) await dispatch.dispose(); for (const owner of sessions.values()) await owner.dispose(); slots.fill(null); sessions.clear(); }
  assert.equal(slots.filter(Boolean).length, 0);
});

await check('source-operation-preserves-original-Promise-and-synchronous-throw', async () => {
  for (const throws of [false, true]) {
    const gate = deferred(), error = new DOMException('fixture', 'NotReadableError'), s = session();
    const file = new File([new Uint8Array([1])], 'source.bin'); let observed = 0, originalPromise;
    file.slice = function (start, end) {
      assert.equal(this, file); assert.equal(start, 0); assert.equal(end, 1);
      return { arrayBuffer() { if (throws) throw error; originalPromise = gate.promise; return originalPromise; } };
    };
    probe(() => {}, (name, context, call) => {
      if (name !== 'source-read') return call();
      observed++; assert.equal(context.file, file); assert.equal(context.transfer.source, file);
      if (throws) { assert.throws(call, value => value === error); throw error; }
      const result = call(); assert.equal(result, originalPromise); return result;
    });
    const transferId = s.owner.offer(file);
    s.channel.receive({ type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 }); await flush(); assert.equal(observed, 1);
    gate.resolve(new Uint8Array([1]).buffer); await flush(); await s.owner.cancel(transferId); await s.owner.dispose();
  }
});

await check('save-open-retains-sync-factory-stack-args-and-original-result', async () => {
  const s = session(), gate = deferred(); let invoked = false, returned = false, observed = false;
  offer(s.channel);
  probe(() => {}, (name, context, call) => {
    if (name !== 'save-open') return call();
    assert.equal(returned, false); assert.equal(context.offer.transferId, id); assert.equal(context.signal.aborted, false);
    const result = call(); assert.equal(invoked, true); assert.equal(result, gate.promise); observed = true; return result;
  });
  const acceptance = s.owner.accept(id, (offered, signal) => {
    invoked = true; assert.equal(returned, false); assert.equal(offered.transferId, id); assert.equal(signal.aborted, false); return gate.promise;
  });
  returned = true; assert.equal(observed, true);
  gate.resolve({ abort: async () => {} }); await acceptance; await s.owner.dispose();
});

await check('original-factory-and-native-send-throw-identities-survive-probe', async () => {
  const error = new DOMException('fixture', 'NetworkError'), s = session(); let factoryThrows = 0, sendThrows = 0;
  probe(() => {}, (name, _context, call) => {
    if (name === 'save-open') { assert.throws(call, value => value === error); factoryThrows++; throw error; }
    return call();
  });
  offer(s.channel); await assert.rejects(s.owner.accept(id, () => { throw error; }), value => value === error);
  assert.equal(factoryThrows, 1); await s.owner.dispose();
  let failedName;
  const other = session(api, { transfer(event) { if (event.state === 'failed' && event.errorName) failedName = event.errorName; } }); other.channel.send = function () { assert.equal(this, other.channel); throw error; };
  probe(() => {}, (name, _context, call) => {
    if (name === 'file-send') { assert.throws(call, value => value === error); sendThrows++; throw error; }
    return call();
  });
  assert.doesNotThrow(() => other.owner.offer(new File(['x'], 'fixture.bin')));
  assert.equal(failedName, error.name);
  assert.ok(sendThrows >= 1); await other.owner.dispose();
});

await check('save-owned-exposes-exact-handle-stream-sink-and-abort-before-cleanup', async () => {
  const controller = new AbortController(), handle = {}, stream = { abort: async () => {} }; let bound, sawAbort = false, sawCleanup = false;
  handle.createWritable = () => Promise.resolve(stream); handle.getFile = () => Promise.resolve({ size: 0 });
  globalThis.window = { isSecureContext: true, showSaveFilePicker() { assert.equal(this, window); return Promise.resolve(handle); } };
  probe((name, context) => {
    if (name === 'save-owned') { assert.equal(context.handle, handle); assert.equal(context.stream, stream); assert.equal(context.signal, controller.signal); bound = context.sink; }
    if (name === 'save-abort') { if (!sawAbort) assert.equal(sawCleanup, false); sawAbort = true; }
    if (name === 'save-cleanup') { assert.equal(sawAbort, true); sawCleanup = true; }
  });
  try {
    const sink = await api.openFileSave('fixture.bin', 0, controller.signal); assert.equal(sink, bound);
    controller.abort(); await sink.abort(); assert.equal(sawAbort, true); assert.equal(sawCleanup, true);
  } finally { delete globalThis.window; }
});

await check('rtc-binds-original-unique-PC-and-channels-and-exact-text-sequence-feedback', async () => {
  const peers = new Array(9).fill(null); let peerCount = 0, channelCount = 0, sequence, textSent = 0, textSettled = 0, disposed = false;
  class PC extends EventTarget {
    connectionState = 'connected'; sctp = { maxMessageSize: 65536 }; localDescription = null;
    createDataChannel(label) { const channel = new Channel(label === 'transfer-file-v1' ? 'file' : 'text'); return channel; }
    async createOffer() { return { type: 'offer', sdp: 'fixture' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    close() { this.connectionState = 'closed'; }
  }
  globalThis.RTCPeerConnection = PC;
  probe((name, context) => {
    if (name === 'peer-created') { assert.ok(context.peer.pc instanceof PC); assert.equal(context.current(), true); peers[peerCount++] = context; }
    if (name === 'channel-bound') {
      assert.equal(context.current(), true); assert.ok(peers.some(value => value?.peer === context.peer));
      assert.equal(context.channel, context.kind === 'file' ? context.peer.fileChannel : context.peer.channel); channelCount++;
    }
    if (name === 'text-sequence') sequence = context.sequence;
    if (name === 'text-settle') { assert.equal(context.sequence, sequence); textSettled++; }
    if (name === 'rtc-dispose') disposed = true;
  }, (name, context, call) => {
    const result = call();
    if (name === 'text-send') { assert.equal(context.sequence, sequence); assert.equal(context.channel.sent.at(-1), context.data); textSent++; }
    return result;
  });
  const rtc = api.createRtcSession('a', () => true, { states() {}, text() {}, sent() {} });
  try {
    rtc.members([{ memberId: 'a' }, { memberId: 'b' }, { memberId: 'c' }]); await flush();
    assert.equal(peerCount, 2); assert.equal(channelCount, 4); assert.notEqual(peers[0].peer.pc, peers[1].peer.pc);
    const result = rtc.sendText('fixture'); assert.ok(result.message); assert.equal(textSent, 2);
    for (const value of peers.filter(Boolean)) value.peer.channel.receive(JSON.stringify({ type: 'text-ack', sequence }));
    assert.equal(textSettled, 2); await rtc.dispose(); assert.equal(disposed, true);
    assert.ok(peers.filter(Boolean).every(value => !value.current()));
  } finally { await rtc.dispose(); peers.fill(null); delete globalThis.RTCPeerConnection; }
});

await check('reverse-read-settlement-keeps-exact-transfer-context-and-original-wire', async () => {
  const slots = new Array(9).fill(null), gates = [deferred(), deferred()], owners = [];
  let readCalls = 0, contexts = 0;
  const file = new File([new Uint8Array([7])], 'same.bin');
  file.slice = () => ({ arrayBuffer: () => gates[readCalls++].promise });
  probe((name, context) => {
    if (name === 'transfer-created') { const slot = slots.indexOf(null); assert.ok(slot >= 0); slots[slot] = context.transfer; }
  }, (name, context, call) => {
    if (name !== 'source-read') return call();
    assert.equal(context.transfer, slots[contexts]); assert.equal(context.file, file);
    const result = call(); assert.equal(result, gates[contexts++].promise); return result;
  });
  try {
    for (let i = 0; i < 2; i++) {
      const s = session(); owners.push(s); const transferId = s.owner.offer(file); s.channel.receive({ type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: file.size });
    }
    await flush(); assert.equal(contexts, 2); gates[1].resolve(new Uint8Array([7]).buffer); await flush();
    assert.equal(owners[0].channel.sent.length, 1); assert.equal(owners[1].channel.sent.length, 2);
    gates[0].resolve(new Uint8Array([7]).buffer); await flush();
    assert.equal(owners[0].channel.sent.length, 2);
    for (let i = 0; i < 2; i++) {
      const wire = owners[i].channel.sent[1];
      assert.equal(new Uint8Array(wire, 28)[0], 7);
      assert.equal(slots[i].source, file); assert.notEqual(slots[0].offer.transferId, slots[1].offer.transferId);
    }
  } finally { gates.forEach(gate => gate.resolve(new Uint8Array([7]).buffer)); for (const s of owners) await s.owner.dispose(); slots.fill(null); }
});

await check('binding-before-open-resolution-and-cleanup-failure-retain-exact-old-transfer', async () => {
  const gate = deferred(), failure = new Error('fixture cleanup');
  let transfer, cleanup, factorySignal, cleanupErrors = 0;
  const channel = new Channel();
  const owner = api.createFileSession('peer', channel, () => 65536, { transfer() {}, cleanupError() { cleanupErrors++; } });
  probe((name, context) => {
    if (name === 'transfer-created') { assert.equal(context.current(), true); transfer = context.transfer; }
    if (name === 'transfer-cleanup') { assert.equal(context.transfer, transfer); cleanup = context.promise; }
  });
  offer(channel);
  const acceptance = owner.accept(id, (_offer, signal) => { factorySignal = signal; return gate.promise; });
  const cancellation = owner.cancel(id); assert.equal(factorySignal.aborted, true); assert.equal(cleanup, cancellation);
  const rejected = assert.rejects(cancellation, error => error === failure);
  gate.resolve({ abort: () => Promise.reject(failure) }); await acceptance; await rejected; await flush();
  assert.equal(cleanupErrors, 1); assert.equal(transfer.sink, null); assert.equal(transfer.source, null);
  await assert.rejects(owner.dispose(), error => error === failure);
});

await check('save-cleanup-observation-sees-installed-idempotent-Promise', async () => {
  const gate = deferred(), controller = new AbortController(); let sink, cleanup, aborts = 0;
  const stream = { abort() { aborts++; return gate.promise; } };
  globalThis.window = { isSecureContext: true, showSaveFilePicker: () => Promise.resolve({ createWritable: () => Promise.resolve(stream) }) };
  probe((name, context) => {
    if (name === 'save-cleanup') { assert.ok(context.promise instanceof Promise); cleanup = context.promise; assert.equal(sink.abort(), cleanup); }
  });
  try {
    sink = await api.openFileSave('fixture.bin', 0, controller.signal);
    const result = sink.abort(); assert.equal(result, cleanup); assert.equal(aborts, 0);
    await flush(); assert.equal(aborts, 1); gate.resolve(); await result;
  } finally { gate.resolve(); delete globalThis.window; }
});

async function processIdentity(pid) {
  try { const value = await readFile(`/proc/${pid}/stat`, 'utf8'); return { pid, startTicks: value.slice(value.lastIndexOf(')') + 2).split(' ')[19] }; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return null; throw error; }
}
await check('real-FileChooser-controller-source-and-native-read-Promise-through-product-call-site', async () => {
  const profile = path.join(out, 'profile'), source = path.join(out, 'source.bin');
  await writeFile(source, new Uint8Array([1, 2, 3]));
  const roomFixture = { name: 'explicit-room-callback-fixture', setup(builder) {
    builder.onResolve({ filter: /^\.\/room-session$/ }, args => args.importer.endsWith('/transfer-controller.ts')
      ? { path: 'room', namespace: 'probe-room-fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'probe-room-fixture' }, () => ({ loader: 'js', contents:
      `export function readResumableRoomCode() { return null; } export function createRoomSession(callbacks) { window.fixtureRoomCallbacks = callbacks; return { dispose() {}, sendSignal() { return false; } }; }` }));
  } };
  const browserBundle = await build({ ...options, platform: 'browser', plugins: [roomFixture, createTransferProductProbePlugin({ probeModule })] });
  const sourceInit = await build({ stdin: { contents: `export { installTransferSourceMeasurement } from './scripts/verify/transfer-source-measurement.mjs';`, resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'browser' });
  await writeFile(path.join(out, 'browser-fixture.mjs'), browserBundle.outputFiles[0].text);
  await writeFile(path.join(out, 'source-init.mjs'), sourceInit.outputFiles[0].text);
  report.browserBundles = { productSha256: digest(browserBundle.outputFiles[0].text), sourceSha256: digest(sourceInit.outputFiles[0].text) };
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url.endsWith('.js') ? 'text/javascript' : 'text/html');
    res.end(req.url === '/fixture.js' ? browserBundle.outputFiles[0].text : req.url === '/source.js' ? sourceInit.outputFiles[0].text
      : '<!doctype html><meta charset="utf-8"><div id="transfer-app"></div>');
  });
  let context, root;
  try {
    await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
    report.resources.port = server.address().port; report.resources.profile = profile;
    context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true,
      args: ['--no-sandbox', '--proxy-bypass-list=<-loopback>'] });
    for (const name of await readdir('/proc')) if (/^\d+$/.test(name)) {
      try {
        const args = (await readFile(`/proc/${name}/cmdline`, 'utf8')).split('\0');
        if (args.includes(`--user-data-dir=${profile}`) && !args.some(arg => arg.startsWith('--type='))) root = await processIdentity(Number(name));
      } catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error; }
    }
    assert.ok(root); report.resources.browserRoot = root;
    const page = await context.newPage(); const errors = { count: 0, firstName: null };
    page.on('pageerror', error => { errors.count++; errors.firstName ??= error.name; });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async () => {
      window.product = await import('/fixture.js');
      const { installTransferSourceMeasurement } = await import('/source.js');
      const state = window.state = { source: null, transfer: null, token: null, draft: null, room: null, reads: 0, samePromise: true, rtc: false };
      const sliceDescriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'slice'), readDescriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');
      Object.defineProperty(Blob.prototype, 'slice', { ...sliceDescriptor, value: function (...args) {
        const blob = Reflect.apply(sliceDescriptor.value, this, args); state.nativeBlob = blob; return blob;
      } });
      Object.defineProperty(Blob.prototype, 'arrayBuffer', { ...readDescriptor, value: function (...args) {
        const promise = Reflect.apply(readDescriptor.value, this, args); state.nativePromise = promise; return promise;
      } });
      state.restoreNative = () => { Object.defineProperty(Blob.prototype, 'slice', sliceDescriptor); Object.defineProperty(Blob.prototype, 'arrayBuffer', readDescriptor); };
      state.nativeRestored = () => Blob.prototype.slice === sliceDescriptor.value && Blob.prototype.arrayBuffer === readDescriptor.value;
      window.sourceApi = installTransferSourceMeasurement(window);
      window[Symbol.for('ruansilver.verify.product-probe.fixture')] = {
        event(name, value) {
          if (name === 'draft-source') { if (state.draft) throw new Error('Expected one fixture source'); state.draft = { sourceId: value.sourceId, file: value.file }; }
          if (name === 'room-joined') {
            if (value.signal !== state.mountSignal) throw new Error('Mount lifetime signal mismatch');
            state.room = value;
          }
          if (name === 'rtc-created') state.rtc = state.roomContext?.room.memberId === value.selfId;
          if (name === 'transfer-created' && value.transfer.direction === 'send') {
            if (!state.source || value.transfer.source !== state.source.file) throw new Error('Missing exact dispatch source');
            state.transfer = value.transfer;
            state.token = sourceApi.registerSource(value.transfer.source, { realmId: 'fixture', memberId: 'self', peerId: value.memberId,
              transferId: value.transfer.offer.transferId, sourceId: state.source.sourceId, sinkId: null });
            if (!state.token) throw new Error('Source token missing');
          }
        },
        invoke(name, value, call) {
          if (name === 'mount-draft') {
            if (!(value.signal instanceof AbortSignal) || value.signal.aborted) throw new Error('Expected live mount signal');
            state.mountSignal = value.signal;
          }
          if (name === 'room-rtc') { state.roomContext = value; try { return call(); } finally { state.roomContext = null; } }
          if (name === 'dispatch-offer') { state.source = value; try { return call(); } finally { state.source = null; } }
          if (name === 'source-read') {
            const result = sourceApi.withSource(state.token, call);
            state.samePromise &&= result === state.nativePromise && state.nativeBlob instanceof Blob && state.nativeBlob.size === value.length;
            state.reads++; state.nativePromise = state.nativeBlob = null; return result;
          }
          return call();
        },
      };
      window.unmount = product.mountTransferPage(document.querySelector('#transfer-app'));
    });
    await page.getByRole('button', { name: '创建房间', exact: true }).click();
    await page.evaluate(() => fixtureRoomCallbacks.joined({ roomCode: '000001', memberId: 'self', members: [{ memberId: 'self', displayName: 'Self' }] }));
    const choosing = page.waitForEvent('filechooser'); await page.getByRole('button', { name: '添加附件', exact: true }).click();
    await page.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click(); const chooser = await choosing;
    await page.evaluate(input => { input.addEventListener('change', () => { state.originalFile = input.files[0]; }, { capture: true, once: true }); }, chooser.element());
    await chooser.setFiles(source);
    let evaluationTimer;
    try { report.browser = await Promise.race([page.evaluate(async () => {
      if (state.draft.file !== state.originalFile || !(state.originalFile instanceof File) || !state.rtc) throw new Error('Authority/source mismatch');
      const done = new Promise(resolve => { state.done = resolve; });
      class Channel extends EventTarget {
        readyState = 'open'; bufferedAmount = 0; ordered = true; maxRetransmits = null; maxPacketLifeTime = null;
        send(data) {
          if (typeof data === 'string') {
            const frame = JSON.parse(data);
            if (frame.type === 'file-hello') queueMicrotask(() => this.receive({ type: 'file-hello' }));
            if (frame.type === 'file-offer') queueMicrotask(() => this.receive({ type: 'file-accept', transferId: frame.transferId, writtenBytes: 0, sendLimitBytes: frame.sizeBytes }));
            if (frame.type === 'file-end') queueMicrotask(() => this.receive({ ...frame, type: 'file-saved' }));
          } else {
            const bytes = new Uint8Array(data, 28);
            if (bytes.length !== 3 || bytes[0] !== 1 || bytes[1] !== 2 || bytes[2] !== 3) throw new Error('Disk payload differs');
            queueMicrotask(() => this.receive({ type: 'file-ack', transferId: state.transfer.offer.transferId, writtenBytes: 3, sendLimitBytes: 3 }));
          }
        }
        receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ version: 2, ...frame }) })); }
        close() { this.readyState = 'closed'; }
      }
      const channel = new Channel(); let dispatch;
      const files = product.createFileSession('peer', channel, () => 65536, { transfer(event) { dispatch.transfer(event); if (event.state === 'saved') state.done(); }, cleanupError() { throw new Error('Unexpected cleanup error'); } });
      dispatch = product.createFileDispatch({ offer: (_peer, file) => files.offer(file), cancel: (_peer, id) => files.cancel(id) }, { changed() {}, cleanupError() {} });
      async function cleanup() {
        const failures = [];
        for (const call of [() => dispatch.dispose(), () => files.dispose(), () => sourceApi.releaseSource(state.token),
          () => sourceApi.stop(), () => state.restoreNative(), () => unmount()]) {
          try { await call(); } catch (error) { failures.push(error); }
        }
        delete window[Symbol.for('ruansilver.verify.product-probe.fixture')];
        state.source = state.transfer = state.token = state.draft = state.originalFile = state.room = state.nativePromise = state.nativeBlob = state.done = null;
        if (failures.length) throw new AggregateError(failures, 'Browser fixture cleanup failed');
      }
      try {
        await new Promise(resolve => queueMicrotask(resolve));
        dispatch.submit([state.draft], ['peer']); await done;
      } finally { await cleanup(); }
      return { sameFile: true, samePromise: state.samePromise, reads: state.reads, sourceState: sourceApi.snapshot(), nativeMethodsRestored: state.nativeRestored(),
          mountSignalAborted: state.mountSignal.aborted, authority: 'injected room joined callback, production controller/RTC creation; deterministic channel', sourceBytes: 3 };
    }), new Promise((_yes, no) => { evaluationTimer = setTimeout(() => no(new Error('Browser fixture exceeded 20 second verification deadline')), 20_000); })]); }
    finally { clearTimeout(evaluationTimer); }
    assert.equal(report.browser.mountSignalAborted, true); assert.equal(report.browser.samePromise, true); assert.equal(report.browser.reads, 1); assert.equal(report.browser.sourceState.complete, true);
    assert.equal(report.browser.nativeMethodsRestored, true); assert.equal(errors.count, 0); report.resources.pageErrors = errors;
  } finally {
    // Independent cleanup stages still run if another close operation fails.
    const failures = [];
    try { await context?.close(); } catch (error) { failures.push(error); }
    try { await new Promise((yes, no) => server.close(error => error ? no(error) : yes())); } catch (error) { failures.push(error); }
    const remaining = root && await processIdentity(root.pid);
    report.resources.browserRootExited = !remaining || remaining.startTicks !== root.startTicks; report.resources.httpClosed = !server.listening;
    assert.equal(report.resources.browserRootExited, true); assert.equal(report.resources.httpClosed, true);
    try { await rm(profile, { recursive: true, force: true }); report.resources.profileRemoved = true; } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Fixture cleanup failed');
  }
});

await check('default-bundle-and-source-bytes-still-match-opening', async () => {
  const after = await build(options); assert.equal(after.outputFiles[0].text, baseline.outputFiles[0].text);
  for (const source of report.sources) assert.equal(digest(await readFile(source.path)), source.sha256);
  report.bundles = { defaultSha256: digest(after.outputFiles[0].text), instrumentedSha256: digest(built.outputFiles[0].text) };
});
await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
