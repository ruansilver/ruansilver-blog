import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createTransferProductAuthority } from './transfer-product-authority.mjs';
import { createTransferProductProbePlugin, instrumentTransferProductSource } from './transfer-product-probe.mjs';

const out = path.resolve('output/transfer-product-authority', `run-${process.pid}-${crypto.randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S139', passed: true, checks: [], sources: [],
  scope: 'Bounded verification authority graph and original instrumented modules. Deterministic product events/room/PC/channel fixtures, no lower source/save installation, GTK, room runtime or total-memory certification.' };
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const digest = data => createHash('sha256').update(data).digest('hex');
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0;
  send() { assert.equal(this.readyState, 'open'); }
  close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
  receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ version: 1, ...frame }) })); }
}
function fixture({ onEvent = () => {}, onInvoke, onFailure = () => {} } = {}) {
  let failures = 0;
  const bridge = createTransferProductAuthority({ realmId: 'realm', onEvent, onInvoke,
    onFailure() { failures++; onFailure(); } });
  const mount = {}, lifetime = new AbortController(), draft = {};
  bridge.invoke('mount-draft', { mount, signal: lifetime.signal }, () => { bridge.event('draft-created', { draft }); return {}; });
  let generation = 0;
  const join = () => {
    const room = { memberId: 'self' }, current = () => !lifetime.signal.aborted;
    const context = { mount, room, generation: ++generation, current, signal: lifetime.signal }, rtc = {}, dispatch = {}, publicFiles = {};
    bridge.event('room-joined', context);
    const rtcApi = bridge.invoke('room-rtc', context, () => { bridge.event('rtc-created', { rtc, selfId: 'self' }); return { files: publicFiles }; });
    bridge.invoke('room-dispatch', context, () => { bridge.event('dispatch-created', { dispatch, files: rtcApi.files }); return {}; });
    return { context, rtc, dispatch, publicFiles };
  };
  const joined = join();
  function peer(id = 'peer', room = joined) {
    const peer = { id, pc: {}, lifetime: new AbortController(), channel: null, fileChannel: null }, files = {};
    const current = () => !peer.lifetime.signal.aborted;
    bridge.event('peer-created', { rtc: room.rtc, peer, current });
    for (const kind of ['text', 'file']) {
      const channel = new Channel(); peer[kind === 'file' ? 'fileChannel' : 'channel'] = channel;
      bridge.event('channel-bound', { rtc: room.rtc, peer, channel, kind, current });
    }
    bridge.event('files-created', { files, memberId: id, channel: peer.fileChannel });
    return { peer, files, room };
  }
  function source(sourceId = 'source', file = new File(['data'], 'same.bin'), { draftOwned = true, dispatchOwned = true, room = joined } = {}) {
    if (draftOwned) bridge.event('draft-source', { draft, sourceId, file });
    const source = { sourceId, file };
    if (dispatchOwned) bridge.event('dispatch-source', { dispatch: room.dispatch, source, sourceId, file });
    return { source, sourceId, file, room };
  }
  function transfer(p, s, id = crypto.randomUUID()) {
    const t = { offer: { transferId: id }, direction: s ? 'send' : 'receive', source: s?.file ?? null,
      live: true, lifetime: new AbortController() };
    const context = { files: p.files, transfer: t, memberId: p.peer.id, channel: p.peer.fileChannel, current: () => t.live && !t.lifetime.signal.aborted };
    // Resolve through a real event callback, never by IDs alone.
    const call = () => { bridge.event('transfer-created', context); return id; };
    if (s) bridge.invoke('dispatch-offer', { dispatch: s.room.dispatch, source: s.source, sourceId: s.sourceId, file: s.file, memberId: p.peer.id }, call);
    else call();
    return { t, context, get authority() { return authorities.get(t); } };
  }
  const authorities = new WeakMap();
  // The production observer is fixed at creation, so test fixtures resolve
  // authority through an explicit callback installed by their wrapper below.
  return { bridge, mount, lifetime, draft, joined, join, peer, source, transfer, authorities,
    get failures() { return failures; },
    stopRoom(room = joined) { bridge.event('room-stop', { mount, generation: room.context.generation }); },
    stop() { bridge.stop(); },
  };
}
function tracked(options = {}) {
  let instance;
  instance = fixture({ ...options, onEvent(name, context, authority) {
    if (name === 'transfer-created' && authority) instance.authorities.set(context.transfer, authority);
    options.onEvent?.(name, context, authority);
  } });
  return instance;
}
async function retire(f, transfer, promise = Promise.resolve()) {
  f.bridge.event('transfer-retire', transfer.context); transfer.t.live = false;
  f.bridge.event('transfer-cleanup', { ...transfer.context, promise });
  await promise; await flush();
}

await check('original-call-stack-reference-promise-and-throw-are-preserved-on-observer-failure', () => {
  const marker = {}, promise = Promise.resolve(marker), error = new Error('original');
  for (const mode of ['none', 'before', 'after', 'twice']) {
    let calls = 0, stack = true;
    const a = createTransferProductAuthority({ realmId: 'r', onInvoke(name, context, call) {
      if (mode === 'before') throw Error('observer');
      if (mode === 'none') return;
      call(); if (mode === 'after') throw Error('observer'); if (mode === 'twice') call();
    } });
    assert.equal(a.invoke('sentinel', {}, () => { assert.equal(stack, true); calls++; return promise; }), promise);
    assert.equal(calls, 1); stack = false;
    assert.throws(() => a.invoke('sentinel', {}, () => { throw error; }), reason => reason === error);
    a.stop();
  }
});
await check('exact-composite-identity-and-two-channels-resolve-without-latest-object-guessing', () => {
  const f = tracked(), p = f.peer(), s = f.source(), t = f.transfer(p, s), a = t.authority;
  assert.equal(a.file, s.file); assert.equal(a.binding.peer, p.peer); assert.equal(a.binding.pc, p.peer.pc);
  assert.equal(a.binding.channel, p.peer.fileChannel); assert.equal(a.binding.transfer, t.t);
  assert.deepEqual(a.identity, { realmId: 'realm', memberId: 'self', peerId: 'peer', transferId: t.t.offer.transferId,
    sourceId: 'source', sinkId: null, generation: '1:1:1' });
  assert.equal(a.mount, f.mount); assert.equal(a.mountSignal, f.lifetime.signal); assert.equal(a.current(), true);
  assert.equal(f.bridge.snapshot().valid, true); f.stop();
});
await check('progress-timer-origin-revokes-before-retire-and-only-once-without-error-name-inference', () => {
  for (const timeout of [true, false]) {
    const reasons = [];
    const f = tracked({ onEvent(name, context, authority) {
      if (name === 'direction-invalidated') {
        assert.equal(authority.binding.transfer.live, true);
        assert.equal(authority.signal.aborted, false); reasons.push(context.reason);
      }
    } });
    try {
      const t = f.transfer(f.peer(), f.source());
      if (timeout) f.bridge.event('file-progress-timeout', t.context);
      f.bridge.event('transfer-retire', { ...t.context, state: 'failed', errorName: 'TimeoutError' });
      t.t.live = false; t.t.lifetime.abort();
      assert.deepEqual(reasons, [timeout ? 'timeout' : 'error']);
      assert.equal(t.authority.current(), false); assert.equal(f.bridge.snapshot().valid, true);
    } finally { f.stop(); }
  }
});

await check('same-file-multiple-source-ids-and-peers-remain-independent-after-draft-remove', async () => {
  const f = tracked(), first = f.peer('a'), second = f.peer('b'), file = new File(['data'], 'same.bin');
  const one = f.source('one', file), two = f.source('two', file);
  const a = f.transfer(first, one);
  f.bridge.event('draft-remove', { draft: f.draft, sourceId: 'one' });
  const b = f.transfer(second, one);
  await retire(f, b); assert.equal(f.bridge.release(b.authority.token), true);
  await retire(f, a); assert.equal(f.bridge.release(a.authority.token), true);
  const retry = f.transfer(first, one), other = f.transfer(second, two);
  assert.equal(retry.authority.identity.sourceId, 'one'); assert.equal(other.authority.identity.sourceId, 'two');
  f.stop(); await retire(f, retry); await retire(f, other);
  f.bridge.release(retry.authority.token); f.bridge.release(other.authority.token);
  assert.equal(f.bridge.snapshot().valid, true); assert.equal(f.bridge.snapshot().retained.transfers, 0);
});
await check('retired-cleanup-gate-holds-graph-and-release-clears-externally-retained-envelope', async () => {
  const f = tracked(), p = f.peer(), t = f.transfer(p, f.source()), a = t.authority, gate = deferred();
  f.bridge.event('transfer-retire', t.context); t.t.live = false;
  f.bridge.event('transfer-cleanup', { ...t.context, promise: gate.promise });
  f.stop(); assert.equal(f.bridge.release(a.token), false);
  assert.equal(f.bridge.snapshot().retained.peers, 1); assert.equal(a.current(), false);
  gate.resolve(); await gate.promise; await flush(); assert.equal(f.bridge.release(a.token), true);
  assert.equal(a.binding, null); assert.equal(a.file, null); assert.equal(a.mount, null); assert.equal(a.current(), false);
  assert.deepEqual(f.bridge.snapshot().retained, { mounts: 0, rooms: 0, peers: 0, sources: 0, transfers: 0, draftSources: 0, dispatchSources: 0, listeners: 0 });
});
await check('mount-abort-and-room-stop-invalidate-before-generation-or-product-abort', () => {
  const observations = [];
  const f = tracked({ onEvent(name, context, a) { if (name === 'direction-invalidated') observations.push([context.reason, a.binding.transfer.live]); } });
  const p = f.peer(), t = f.transfer(p, f.source());
  f.stopRoom(); assert.deepEqual(observations, [['room', true]]); assert.equal(t.authority.current(), false);
  f.lifetime.abort(); assert.equal(f.bridge.snapshot().retained.draftSources, 0); f.stop();
});
await check('channel-close-error-and-peer-signal-revoke-before-business-listeners', () => {
  for (const reason of ['close', 'error', 'signal']) {
    const f = tracked(), p = f.peer(), t = f.transfer(p, f.source()); let saw = false;
    p.peer.fileChannel.addEventListener(reason === 'signal' ? 'unused' : reason, () => { saw = !t.authority.current(); });
    if (reason === 'signal') { p.peer.lifetime.abort(); saw = !t.authority.current(); }
    else p.peer.fileChannel.dispatchEvent(new Event(reason));
    assert.equal(saw, true); assert.equal(f.bridge.snapshot().retained.listeners, 1); f.stop();
  }
});
await check('room-replacement-reuses-member-id-with-distinct-peer-pc-and-generation', async () => {
  const f = tracked(), oldPeer = f.peer(), old = f.transfer(oldPeer, f.source());
  f.stopRoom(); const room = f.join(), peer = f.peer('peer', room);
  const next = f.transfer(peer, f.source('next', new File([], 'next'), { room }));
  assert.notEqual(old.authority.identity.generation, next.authority.identity.generation);
  assert.notEqual(old.authority.binding.pc, next.authority.binding.pc); assert.equal(old.authority.current(), false);
  await retire(f, old); f.bridge.release(old.authority.token); f.stop();
});
await check('draft32-and-retained-dispatch32-are-distinct-fixed-budgets', () => {
  const f = tracked();
  for (let i = 0; i < 32; i++) f.source(`dispatch-${i}`);
  f.bridge.event('draft-clear', { draft: f.draft });
  for (let i = 0; i < 32; i++) f.source(`draft-${i}`, new File([], 'draft'), { dispatchOwned: false });
  const state = f.bridge.snapshot(); assert.equal(state.retained.sources, 64);
  assert.equal(state.retained.draftSources, 32); assert.equal(state.retained.dispatchSources, 32); assert.equal(state.valid, true);
  f.bridge.event('draft-source', { draft: f.draft, sourceId: 'overflow', file: new File([], 'overflow') });
  assert.equal(f.failures, 1); assert.equal(f.bridge.snapshot().failures.capacity, 1);
  assert.equal(f.bridge.snapshot().retained.sources, 64); f.stop(); assert.equal(f.bridge.snapshot().retained.sources, 0);
});
await check('nine-retired-directions-reserve-graph-indices-and-tenth-fails-without-growth', () => {
  const f = tracked(), p = f.peer();
  for (let i = 0; i < 9; i++) {
    const t = f.transfer(p, f.source(`source-${i}`));
    f.bridge.event('transfer-retire', t.context); t.t.live = false;
  }
  f.transfer(p, f.source('tenth'));
  assert.equal(f.bridge.snapshot().retained.transfers, 9); assert.equal(f.failures, 1);
  assert.equal(f.bridge.snapshot().admissionClosed, true); f.stop();
});
await check('wrong-file-source-dispatch-files-or-generation-fails-and-original-still-runs-once', () => {
  for (const mode of ['file', 'source', 'dispatch', 'files', 'generation']) {
    const f = tracked(), p = f.peer(), s = f.source(); let calls = 0;
    if (mode === 'generation') f.bridge.invoke('room-rtc', { ...f.joined.context, generation: 999 }, () => { calls++; return {}; });
    else f.bridge.invoke('dispatch-offer', { dispatch: mode === 'dispatch' ? {} : f.joined.dispatch,
      source: mode === 'source' ? {} : s.source, sourceId: s.sourceId, file: mode === 'file' ? new File([], 'wrong') : s.file, memberId: 'peer' }, () => {
      calls++;
      if (mode === 'files') f.bridge.event('transfer-created', { files: {}, memberId: 'peer', channel: p.peer.fileChannel,
        transfer: { direction: 'send', source: s.file, live: true, lifetime: new AbortController() }, current: () => true });
      return 'original';
    });
    assert.equal(calls, 1); assert.equal(f.bridge.snapshot().valid, false); assert.equal(f.failures, 1); f.stop();
  }
});
await check('dispatch-source-release-revokes-retry-provenance-without-revoking-started-transfer', () => {
  const f = tracked(), p = f.peer(), s = f.source(), t = f.transfer(p, s);
  f.bridge.event('draft-remove', { draft: f.draft, sourceId: s.sourceId });
  f.bridge.event('dispatch-source-release', { dispatch: f.joined.dispatch, source: s.source });
  assert.equal(f.bridge.snapshot().retained.sources, 0); assert.equal(t.authority.file, s.file); assert.equal(t.authority.current(), true);
  f.transfer(p, s); assert.equal(f.bridge.snapshot().valid, false); f.stop();
});
await check('event-getter-errors-and-reentrant-teardown-are-contained-with-fixed-failures', () => {
  let bridge, notified = 0;
  bridge = createTransferProductAuthority({ realmId: 'r', onFailure() { notified++; bridge.stop(); bridge.event('draft-source', {}); throw Error('teardown'); } });
  assert.doesNotThrow(() => bridge.event('room-joined', { get mount() { throw Error('getter'); } }));
  assert.equal(notified, 1); assert.equal(bridge.snapshot().failures.teardown, 1); assert.equal(bridge.snapshot().valid, false);
});
await check('connecting-room-stop-is-legal-before-any-joined-event', () => {
  const f = tracked(); f.stopRoom();
  f.bridge.event('room-stop', { mount: f.mount, generation: 2 });
  assert.equal(f.bridge.snapshot().valid, true); f.stop();
});
await check('cleanup-rejection-keeps-fixed-failure-and-unsupported-cleanup-cannot-release', async () => {
  for (const unsupported of [false, true]) {
    const f = tracked(), t = f.transfer(f.peer(), f.source());
    f.bridge.event('transfer-retire', t.context); t.t.live = false;
    const promise = unsupported ? {} : Promise.reject(Error('cleanup'));
    f.bridge.event('transfer-cleanup', { ...t.context, promise }); await flush();
    assert.equal(f.bridge.snapshot().valid, false); assert.equal(f.bridge.release(t.authority.token), !unsupported); f.stop();
  }
});
await check('ten-thousand-mount-draft-cycles-release-weak-indices-listeners-and-all-counters', async () => {
  const bridge = createTransferProductAuthority({ realmId: 'cycle' });
  for (let i = 0; i < 10000; i++) {
    const mount = {}, signal = new AbortController(), draft = {};
    bridge.invoke('mount-draft', { mount, signal: signal.signal }, () => { bridge.event('draft-created', { draft }); });
    bridge.event('draft-source', { draft, sourceId: 'same', file: new File([], 'same') });
    bridge.event('draft-clear', { draft }); signal.abort();
  }
  bridge.stop(); const state = bridge.snapshot(); report.cycles = state;
  assert.equal(state.valid, true); assert.equal(state.counts.mounts, 10000); assert.equal(state.counts.sources, 10000);
  assert.equal(state.retained.mounts, 0); assert.equal(state.retained.listeners, 0); assert.equal(state.peaks.mounts, 1);
});

await check('retired-dispatch-late-release-is-idempotent-even-with-empty-source-slots', () => {
  const f = tracked(), source = f.source();
  f.bridge.event('dispatch-dispose', { dispatch: f.joined.dispatch });
  f.bridge.event('dispatch-source-release', { dispatch: f.joined.dispatch, source: source.source });
  f.stopRoom(); f.bridge.event('dispatch-source-release', { dispatch: f.joined.dispatch, source: source.source });
  assert.equal(f.bridge.snapshot().valid, true); f.stop();
});
await check('non-string-member-and-replayed-room-generation-are-rejected', () => {
  for (const memberId of [undefined, 123]) {
    const f = tracked(); f.stopRoom();
    f.bridge.event('room-joined', { ...f.joined.context, generation: 2, room: { memberId } });
    assert.equal(f.bridge.snapshot().valid, false); f.stop();
  }
  const f = tracked(); f.stopRoom(); f.bridge.event('room-joined', f.joined.context);
  assert.equal(f.bridge.snapshot().valid, false); f.stop();
});
await check('duplicate-live-peer-id-and-PC-cannot-create-ambiguous-authority', () => {
  for (const mode of ['id', 'pc']) {
    const f = tracked(), first = f.peer();
    const peer = { id: mode === 'id' ? 'peer' : 'other', pc: mode === 'pc' ? first.peer.pc : {}, lifetime: new AbortController() };
    f.bridge.event('peer-created', { rtc: f.joined.rtc, peer, current: () => true });
    assert.equal(f.bridge.snapshot().valid, false); assert.equal(f.bridge.snapshot().retained.peers, 1); f.stop();
  }
});

await check('host-listener-install-reentry-cannot-leave-an-untracked-abort-handler', () => {
  let bridge; const signal = new AbortController().signal, nativeAdd = signal.addEventListener.bind(signal), nativeRemove = signal.removeEventListener.bind(signal);
  const held = new Set();
  signal.addEventListener = (name, handler, options) => { bridge.stop(); nativeAdd(name, handler, options); held.add(handler); };
  signal.removeEventListener = (name, handler) => { nativeRemove(name, handler); held.delete(handler); };
  bridge = createTransferProductAuthority({ realmId: 'r' });
  bridge.invoke('mount-draft', { mount: {}, signal }, () => 'original');
  assert.equal(bridge.snapshot().retained.listeners, 0); assert.equal(held.size, 0);
});
await check('event-and-invoke-observer-recursion-stop-at-fixed-depth', () => {
  let bridge, events = 0, invokes = 0;
  bridge = createTransferProductAuthority({ realmId: 'r', onEvent() { if (++events < 32) bridge.event('sentinel', {}); },
    onInvoke(_name, _context, call) { if (++invokes < 32) bridge.invoke('sentinel', {}, () => {}); return call(); } });
  bridge.event('sentinel', {}); bridge.invoke('sentinel', {}, () => {});
  assert.ok(events <= 8); assert.ok(invokes <= 8); assert.equal(bridge.snapshot().valid, false); bridge.stop();
});
await check('source-record-requires-original-File-and-dispatch-source-object', () => {
  for (const dispatch of [false, true]) {
    const f = tracked();
    f.bridge.event(dispatch ? 'dispatch-source' : 'draft-source', { draft: f.draft, dispatch: f.joined.dispatch,
      sourceId: 'invalid', file: dispatch ? new File([], 'file') : {}, source: null });
    assert.equal(f.bridge.snapshot().valid, false); f.stop();
  }
});

await check('live-mount-and-peer-limits-reject-extra-identities-without-growing-indices', () => {
  const mount = tracked();
  mount.bridge.invoke('mount-draft', { mount: {}, signal: new AbortController().signal }, () => {});
  assert.equal(mount.bridge.snapshot().retained.mounts, 1); assert.equal(mount.bridge.snapshot().valid, false); mount.stop();
  const f = tracked(); for (let i = 0; i < 5; i++) f.peer(`p${i}`);
  f.peer('sixth'); assert.equal(f.bridge.snapshot().retained.peers, 5); assert.equal(f.bridge.snapshot().valid, false); f.stop();
});
await check('one-thousand-complete-mount-room-peer-transfer-cycles-reuse-all-identity-slots', async () => {
  let authority;
  const bridge = createTransferProductAuthority({ realmId: 'cycles', onEvent(name, _context, value) { if (name === 'transfer-created') authority = value; } });
  for (let i = 0; i < 1000; i++) {
    const mount = {}, lifetime = new AbortController(), draft = {}, rtc = {}, publicFiles = {}, dispatch = {}, files = {};
    const room = { memberId: 'self' }, context = { mount, room, generation: 1, signal: lifetime.signal, current: () => true };
    bridge.invoke('mount-draft', { mount, signal: lifetime.signal }, () => bridge.event('draft-created', { draft }));
    bridge.event('room-joined', context);
    bridge.invoke('room-rtc', context, () => { bridge.event('rtc-created', { rtc, selfId: 'self' }); return { files: publicFiles }; });
    bridge.invoke('room-dispatch', context, () => bridge.event('dispatch-created', { dispatch, files: publicFiles }));
    const peer = { id: 'peer', pc: {}, fileChannel: new Channel(), lifetime: new AbortController() };
    bridge.event('peer-created', { rtc, peer, current: () => true });
    bridge.event('channel-bound', { rtc, peer, kind: 'file', channel: peer.fileChannel, current: () => true });
    bridge.event('files-created', { files, memberId: 'peer', channel: peer.fileChannel });
    const t = { offer: { transferId: 'same-transfer' }, direction: 'receive', live: true, source: null, lifetime: new AbortController() };
    const tc = { files, transfer: t, memberId: 'peer', channel: peer.fileChannel, current: () => t.live };
    bridge.event('transfer-created', tc); bridge.event('room-stop', { mount, generation: 1 }); lifetime.abort();
    bridge.event('transfer-retire', tc); t.live = false;
    const promise = Promise.resolve(); bridge.event('transfer-cleanup', { ...tc, promise }); await promise;
    assert.equal(bridge.release(authority.token), true); assert.equal(authority.binding, null);
    assert.equal(bridge.snapshot().retained.mounts, 0);
  }
  bridge.stop(); const state = bridge.snapshot(); report.fullGraphCycles = state;
  assert.equal(state.valid, true); assert.equal(state.counts.transfers, 1000); assert.equal(state.counts.released, 1000);
  assert.equal(state.peaks.transfers, 1); assert.equal(state.retained.listeners, 0);
});

await check('current-callback-reentrant-stop-cannot-insert-a-room-or-peer-after-stop', () => {
  for (const mode of ['room', 'peer']) {
    const f = tracked();
    if (mode === 'room') {
      f.stopRoom();
      f.bridge.event('room-joined', { ...f.joined.context, generation: 2, current() { f.bridge.stop(); return true; } });
    } else {
      f.bridge.event('peer-created', { rtc: f.joined.rtc,
        peer: { id: 'peer', pc: {}, lifetime: new AbortController() }, current() { f.bridge.stop(); return true; } });
    }
    const state = f.bridge.snapshot(); assert.equal(state.stopped, true);
    assert.equal(state.retained.mounts, 0); assert.equal(state.retained.rooms, 0); assert.equal(state.retained.peers, 0);
  }
});

const key = Symbol.for('ruansilver.verify.product-authority.fixture'), consumer = path.join(out, 'consumer.mjs');
await writeFile(consumer, `const key = Symbol.for('ruansilver.verify.product-authority.fixture');
export const event = (name, context) => globalThis[key]?.event(name, context);
export const invoke = (name, context, call) => globalThis[key] ? globalThis[key].invoke(name, context, call) : call();\n`);
const entry = `export { createFileDraft } from './src/lib/transfer/file-draft.ts';
export { createFileDispatch } from './src/lib/transfer/file-dispatch.ts';
export { createFileSession } from './src/lib/transfer/file-session.ts';
export { createRtcSession } from './src/lib/transfer/rtc-session.ts';
export { mountTransferPage } from './src/lib/transfer/transfer-controller.ts';`;
const buildOptions = { stdin: { contents: entry, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'node', format: 'esm' };
const plain = await build(buildOptions), built = await build({ ...buildOptions,
  plugins: [createTransferProductProbePlugin({ probeModule: consumer, onSource: value => report.sources.push(value) })] });
await writeFile(path.join(out, 'instrumented.mjs'), built.outputFiles[0].text);
report.defaultSha256 = digest(plain.outputFiles[0].text); report.instrumentedSha256 = digest(built.outputFiles[0].text);
const product = await import(pathToFileURL(path.join(out, 'instrumented.mjs')));
await check('six-real-source-shas-and-all-unique-anchors-still-reject-drift', async () => {
  assert.equal(report.sources.length, 6);
  for (const record of report.sources) {
    const text = await readFile(record.path, 'utf8'); assert.equal(digest(text), record.sha256);
    assert.throws(() => instrumentTransferProductSource(path.basename(record.path), text + '\n', consumer), /source drift/);
  }
});
await check('instrumented-RTC-files-dispatch-read-queue-and-retry-retain-original-File-after-draft-removal', async () => {
  class PC extends EventTarget {
    connectionState = 'connected'; sctp = { maxMessageSize: 65536 }; localDescription = null;
    createDataChannel(label) {
      const channel = new Channel(); channel.label = channel.protocol = label;
      channel.ordered = true; channel.maxRetransmits = channel.maxPacketLifeTime = null; return channel;
    }
    async createOffer() { return { type: 'offer', sdp: 'deterministic' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    close() { this.connectionState = 'closed'; }
  }
  const previousPC = globalThis.RTCPeerConnection; globalThis.RTCPeerConnection = PC;
  const mount = {}, lifetime = new AbortController(), room = { memberId: 'a' };
  const context = { mount, room, generation: 1, signal: lifetime.signal, current: () => !lifetime.signal.aborted };
  const authorities = new WeakMap(), transfers = new Map(), channels = new Map();
  let draft, rtc, dispatch, created = 0, reads = 0;
  const bridge = createTransferProductAuthority({ realmId: 'product', onEvent(name, event, authority) {
    if (name === 'channel-bound' && event.kind === 'file') channels.set(event.peer.id, event.channel);
    if (name === 'transfer-created') { created++; authorities.set(event.transfer, authority); transfers.set(event.memberId, event.transfer); }
  }, onInvoke(name, event, call, authority) {
    const result = call();
    if (name === 'source-read') { assert.equal(authority.file, event.file); assert.equal(authority.current(), true); assert.ok(result instanceof Promise); reads++; }
    return result;
  } });
  globalThis[key] = bridge;
  try {
    draft = bridge.invoke('mount-draft', { mount, signal: lifetime.signal }, () => product.createFileDraft());
    bridge.event('room-joined', context);
    rtc = bridge.invoke('room-rtc', context, () => product.createRtcSession('a', () => true, { states() {}, text() {}, sent() {},
      file(event) { dispatch.transfer(event); }, fileCleanupError() {} }));
    dispatch = bridge.invoke('room-dispatch', context, () => product.createFileDispatch(rtc.files, {
      changed(snapshot) { if (snapshot.submitted) draft.remove(snapshot.sourceId); }, cleanupError() {},
    }));
    rtc.members([{ memberId: 'a' }, { memberId: 'b' }, { memberId: 'c' }]); await flush();
    const file = new File(['data'], 'same.bin'); draft.add([file, file]); const [first, second] = draft.entries();
    dispatch.submit([first, second], ['b', 'c']);
    assert.equal(created, 2); assert.equal(draft.size, 1); assert.equal(bridge.snapshot().valid, true);
    for (const id of ['b', 'c']) channels.get(id).receive({ type: 'file-accept', transferId: transfers.get(id).offer.transferId });
    await flush(); assert.equal(reads, 2);
    const previous = new Map(transfers);
    for (const id of ['c', 'b']) {
      const t = previous.get(id); assert.equal(authorities.get(t).file, file);
      await dispatch.cancel(first.sourceId, id); await flush();
      assert.equal(bridge.release(authorities.get(t).token), true);
    }
    // Each cleanup starts the queued second source for exactly that peer.
    assert.equal(created, 4); assert.equal(draft.size, 0); assert.equal(bridge.snapshot().retained.dispatchSources, 2);
    for (const id of ['b', 'c']) {
      const t = transfers.get(id); assert.equal(authorities.get(t).identity.sourceId, second.sourceId);
      await dispatch.cancel(second.sourceId, id); await flush(); assert.equal(bridge.release(authorities.get(t).token), true);
    }
    assert.equal(dispatch.retry(first.sourceId, 'b'), true); assert.equal(created, 5);
    const retried = transfers.get('b'); assert.equal(authorities.get(retried).identity.sourceId, first.sourceId);
    await dispatch.close(first.sourceId); await flush(); assert.equal(bridge.release(authorities.get(retried).token), true);
    await dispatch.close(second.sourceId); assert.equal(bridge.snapshot().retained.sources, 0);
    assert.equal(bridge.snapshot().valid, true); report.originalRtcDispatch = bridge.snapshot();
  } finally {
    await dispatch?.dispose(); await rtc?.dispose(); lifetime.abort(); bridge.stop();
    delete globalThis[key]; globalThis.RTCPeerConnection = previousPC;
  }
});
await check('original-unsubmitted-dispatch-failure-late-settle-after-dispose-is-idempotent', async () => {
  const f = tracked(); let dispatch;
  globalThis[key] = f.bridge;
  try {
    // Replace the fixture dispatch with a real one after its original scope ends.
    f.bridge.event('dispatch-dispose', { dispatch: f.joined.dispatch });
    f.peer();
    const routing = f.joined.publicFiles;
    routing.offer = () => { throw new DOMException('fixture unavailable', 'InvalidStateError'); };
    dispatch = f.bridge.invoke('room-dispatch', f.joined.context, () => product.createFileDispatch(routing, { changed() {}, cleanupError() {} }));
    dispatch.submit([{ sourceId: 'unsubmitted', file: new File([], 'unsubmitted') }], ['peer']);
    // The failed offer settles in a later Promise reaction, after dispose.
    await dispatch.dispose(); await flush();
    assert.equal(f.bridge.snapshot().valid, true);
  } finally { await dispatch?.dispose(); f.stop(); delete globalThis[key]; }
});
const reportPath = path.join(out, 'report.json');
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ reportPath, passed: report.passed, checks: report.checks.length }));
if (!report.passed) process.exitCode = 1;
