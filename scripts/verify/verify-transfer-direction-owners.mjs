import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createTransferDirectionOwners } from './transfer-direction-owners.mjs';
import { createTransferProductProbePlugin } from './transfer-product-probe.mjs';

const out = path.resolve('output/transfer-direction-owners', `run-${process.pid}-${randomUUID()}`);
await mkdir(out, { recursive: true });
const report = { step: 'S137', passed: true, checks: [], sources: [],
  scope: 'Explicit trusted lifecycle kernel and instrumented original file-session/file-save. Deterministic channel/picker/stream fixtures. No native browser, room/RTC authority, GTK, native delay installation or full memory certification.' };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 45; i++) await Promise.resolve(); };
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function direction(core, number = 0, receive = false, extra = {}) {
  const identity = { realmId: 'realm', memberId: 'self', peerId: `peer-${number % 5}`, transferId: `transfer-${number}`,
    sourceId: receive ? null : `source-${number}`, sinkId: receive ? `sink-${number}` : null, generation: `generation-${number}`, ...extra };
  const binding = { peer: {}, pc: {}, channel: {}, transfer: {}, generation: identity.generation };
  return { identity, binding, token: core.reserve(identity, binding) };
}
function cleanup(core, owner, promise = Promise.resolve(), kind = 'transfer') {
  return core.observeCleanup(owner.token, owner.binding, kind, promise);
}
const release = (core, owner, lower = () => true) => core.release(owner.token, owner.binding, lower);
async function finish(core, owner) {
  core.invalidate(owner.token); cleanup(core, owner); await flush();
  assert.equal(release(core, owner), true);
}

await check('mixed-nine-directions-are-reserved-before-any-lower-acquisition', () => {
  let notifications = 0, lowerCalls = 0;
  const core = createTransferDirectionOwners({ onFailure() { notifications++; } });
  for (let i = 0; i < 10; i++) {
    const owner = direction(core, i, i % 2 === 1);
    if (owner.token) {
      assert.equal(core.snapshot().owners.length, ++lowerCalls);
      assert.equal(Object.isFrozen(owner.token), true);
    }
  }
  const state = core.snapshot();
  assert.equal(lowerCalls, 9); assert.equal(state.owners.length, 9);
  assert.equal(state.failures.capacity, 1); assert.equal(notifications, 1); assert.equal(state.valid, false);
});
await check('retired-started-read-keeps-budget-until-public-and-private-settlement', async () => {
  const core = createTransferDirectionOwners(), read = deferred(), transfer = deferred();
  const owners = Array.from({ length: 9 }, (_, i) => direction(core, i, i % 2 === 1));
  const owner = owners[0];
  assert.equal(core.invoke(owner.token, owner.binding, 'read', () => read.promise), read.promise);
  core.invalidate(owner.token); cleanup(core, owner, transfer.promise);
  assert.equal(release(core, owner), false);
  transfer.resolve(); await flush(); assert.equal(release(core, owner), false);
  read.resolve(new ArrayBuffer(1)); await flush(); assert.equal(release(core, owner), true);
  const replacement = direction(core, 20); assert.ok(replacement.token);
  for (const other of [...owners.slice(1), replacement]) await finish(core, other);
  core.stop(); assert.equal(core.snapshot().complete, true);
});
await check('same-original-File-multiple-source-and-peer-read-reactions-settle-in-reverse-order', async () => {
  const core = createTransferDirectionOwners(), file = new File(['abc'], 'same.bin');
  const a = direction(core), b = direction(core, 1), first = deferred(), second = deferred();
  let invoked = 0;
  for (const [owner, gate] of [[a, first], [b, second]]) {
    assert.equal(core.invoke(owner.token, owner.binding, 'read', () => { invoked++; assert.equal(file.size, 3); return gate.promise; }), gate.promise);
  }
  second.resolve(new ArrayBuffer(1)); await flush(); assert.equal(core.snapshot().pending, 1);
  first.resolve(new ArrayBuffer(2)); await flush();
  await finish(core, b); await finish(core, a); core.stop();
  const state = core.snapshot(); assert.equal(state.complete, true); assert.equal(invoked, 2);
  assert.equal(state.operations.read.resolved, 2);
});
await check('all-identity-getters-are-once-and-reentrant-registration-cannot-exceed-nine', () => {
  const core = createTransferDirectionOwners();
  for (let i = 0; i < 8; i++) assert.ok(direction(core, i).token);
  const values = direction(createTransferDirectionOwners(), 100), reads = {};
  const identity = Object.fromEntries(Object.keys(values.identity).map(key => [key, null]));
  for (const key of Object.keys(identity)) Object.defineProperty(identity, key, { get() {
    reads[key] = (reads[key] ?? 0) + 1;
    if (key === 'realmId') assert.ok(direction(core, 99).token);
    return values.identity[key];
  } });
  assert.equal(core.reserve(identity, values.binding), null);
  assert.deepEqual(Object.values(reads), new Array(7).fill(1)); assert.equal(core.snapshot().owners.length, 9);
});
await check('identity-getter-stop-and-throw-cannot-register-or-escape', () => {
  for (const action of ['stop', 'throw']) {
    const core = createTransferDirectionOwners(), owner = direction(createTransferDirectionOwners());
    const identity = { ...owner.identity, get realmId() { if (action === 'stop') core.stop(); else throw Error('getter'); return 'realm'; } };
    assert.equal(core.reserve(identity, owner.binding), null); assert.equal(core.snapshot().owners.length, 0);
  }
});
await check('one-original-transfer-cannot-be-registered-again-under-a-new-scalar-identity', () => {
  const core = createTransferDirectionOwners(), first = direction(core), other = direction(createTransferDirectionOwners(), 1);
  assert.equal(core.reserve(other.identity, { ...other.binding, transfer: first.binding.transfer }), null);
  assert.equal(core.snapshot().owners.length, 1); assert.equal(core.snapshot().failures.identity, 1);
});
await check('direction-identities-reject-both-or-neither-source-and-sink-and-bound-ID-overflow', () => {
  for (const change of [{ sourceId: null }, { sinkId: 'sink' }, { generation: 'x'.repeat(129) },
    { memberId: 'self\n' }, { transferId: '' }]) {
    const core = createTransferDirectionOwners(), owner = direction(createTransferDirectionOwners());
    const identity = { ...owner.identity, ...change };
    assert.equal(core.reserve(identity, { ...owner.binding, generation: identity.generation }), null);
    assert.equal(core.snapshot().owners.length, 0);
  }
});
await check('composite-identity-and-exact-peer-PC-channel-transfer-generation-are-checked', () => {
  for (const key of ['peer', 'pc', 'channel', 'transfer', 'generation']) {
    const core = createTransferDirectionOwners(), owner = direction(core); let calls = 0;
    const result = Promise.resolve();
    assert.equal(core.invoke(owner.token, { ...owner.binding, [key]: key === 'generation' ? 'other' : {} }, 'read', () => { calls++; return result; }), result);
    assert.equal(calls, 1); assert.equal(core.snapshot().failures.binding, 1); assert.equal(core.snapshot().operations.read.calls, 0);
  }
  for (const key of ['realmId', 'memberId', 'peerId', 'transferId', 'sourceId', 'generation']) {
    const core = createTransferDirectionOwners(), owner = direction(createTransferDirectionOwners());
    assert.equal(core.reserve({ ...owner.identity, [key]: 'invalid value' }, owner.binding), null);
  }
  const core = createTransferDirectionOwners(), owner = direction(core);
  assert.equal(core.reserve(owner.identity, owner.binding), null); assert.equal(core.snapshot().owners.length, 1);
});
await check('original-sync-stack-receiver-args-result-Promise-and-throw-are-preserved-with-zero-timers', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core), originalTimer = globalThis.setTimeout;
  const receiver = {}, args = [{}, new Uint8Array([1])], result = deferred(), error = new Error('original');
  let activeStack = true, calls = 0;
  globalThis.setTimeout = () => { throw Error('unexpected timer'); };
  try {
    function original(...actual) { calls++; assert.equal(activeStack, true); assert.equal(this, receiver); assert.deepEqual(actual, args); return result.promise; }
    assert.equal(core.invoke(owner.token, owner.binding, 'read', () => Reflect.apply(original, receiver, args)), result.promise);
    assert.throws(() => core.invoke(owner.token, owner.binding, 'read', () => { calls++; throw error; }), value => value === error);
    activeStack = false; result.resolve(); await flush(); await finish(core, owner);
    core.stop(); assert.equal(core.snapshot().complete, true); assert.equal(calls, 2);
  } finally { globalThis.setTimeout = originalTimer; }
});
await check('nested-synchronous-throw-cannot-clear-outer-unobserved-call-reservation', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core), held = deferred(), error = Error('nested');
  cleanup(core, owner); await flush();
  let releasedInside;
  const result = core.invoke(owner.token, owner.binding, 'read', () => {
    assert.throws(() => core.invoke(owner.token, owner.binding, 'read', () => { throw error; }), value => value === error);
    core.invalidate(owner.token); releasedInside = release(core, owner);
    return held.promise;
  });
  assert.equal(result, held.promise); assert.equal(releasedInside, false);
  assert.equal(release(core, owner), false);
  held.resolve(); await flush(); assert.equal(release(core, owner), true);
});
await check('repeated-same-pending-public-Promise-keeps-one-live-observation', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core), held = deferred();
  for (let i = 0; i < 1000; i++) assert.equal(core.invoke(owner.token, owner.binding, 'read', () => held.promise), held.promise);
  core.invalidate(owner.token); cleanup(core, owner); await flush();
  assert.equal(release(core, owner), false); assert.equal(core.snapshot().pending, 1);
  held.resolve(); await flush(); assert.equal(release(core, owner), true); core.stop();
  const state = core.snapshot(); assert.equal(state.complete, true);
  assert.equal(state.operations.read.calls, 1000); assert.equal(state.operations.read.unique, 1); assert.equal(state.operations.read.repeated, 999);
});
await check('two-private-cleanups-settle-independently-in-either-order', async () => {
  for (const first of ['save', 'transfer']) {
    const core = createTransferDirectionOwners(), owner = direction(core, 0, true), a = deferred(), b = deferred();
    await core.invoke(owner.token, owner.binding, 'open', () => Promise.resolve({ state: 'aborted' }));
    core.invalidate(owner.token); cleanup(core, owner, a.promise); cleanup(core, owner, b.promise, 'save');
    (first === 'save' ? b : a).resolve(); await flush(); assert.equal(release(core, owner), false);
    (first === 'save' ? a : b).resolve(); await flush(); assert.equal(release(core, owner), true);
    core.stop(); assert.equal(core.snapshot().complete, true);
  }
});
await check('public-abort-and-private-save-cleanup-may-share-the-exact-original-Promise', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core, 0, true), held = deferred();
  await core.invoke(owner.token, owner.binding, 'open', () => Promise.resolve({ state: 'aborted' }));
  core.invalidate(owner.token); cleanup(core, owner);
  assert.equal(core.invoke(owner.token, owner.binding, 'abort', () => cleanup(core, owner, held.promise, 'save')), held.promise);
  await flush();
  assert.equal(core.snapshot().pending, 2); held.resolve(); await flush();
  assert.equal(release(core, owner), true); core.stop(); const state = core.snapshot();
  assert.equal(state.complete, true); assert.equal(state.operations.abort.resolved, 1); assert.equal(state.operations.saveCleanup.resolved, 1);
});
await check('public-idle-without-private-cleanup-cannot-release-and-saved-needs-a-successful-close', async () => {
  for (const state of ['open', 'saved']) {
    const core = createTransferDirectionOwners(), owner = direction(core, 0, true);
    await core.invoke(owner.token, owner.binding, 'open', () => Promise.resolve({ state }));
    core.invalidate(owner.token); cleanup(core, owner); await flush();
    assert.equal(release(core, owner), false);
  }
  const core = createTransferDirectionOwners(), owner = direction(core, 0, true), sink = { state: 'open' };
  await core.invoke(owner.token, owner.binding, 'open', () => Promise.resolve(sink));
  await core.invoke(owner.token, owner.binding, 'close', () => { sink.state = 'saved'; return Promise.resolve({ sizeBytes: 0 }); });
  await finish(core, owner); core.stop(); assert.equal(core.snapshot().complete, true);
  assert.equal(core.snapshot().operations.saveCleanup.calls, 0);
});
await check('cleanup-rejection-retains-unknown-budget-and-waits-for-the-other-cleanup', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core, 0, true), a = deferred(), b = deferred();
  await core.invoke(owner.token, owner.binding, 'open', () => Promise.resolve({ state: 'aborted' }));
  core.invalidate(owner.token); cleanup(core, owner, a.promise); cleanup(core, owner, b.promise, 'save');
  a.reject(new Error('transfer')); await flush(); assert.equal(release(core, owner), false);
  b.reject(new Error('save')); await flush(); assert.equal(release(core, owner), true); core.stop();
  const state = core.snapshot(); assert.equal(state.valid, false); assert.equal(state.complete, false);
  assert.equal(state.failures.cleanup, 2); assert.equal(state.counters.tombstones, 1);
  assert.deepEqual(Object.keys(state.owners[0]).sort(), ['identity', 'tombstone']);
});
await check('each-public-rejection-permanently-invalidates-and-retains-the-direction-budget', async () => {
  for (const name of ['read', 'open', 'write', 'close', 'abort']) {
    const core = createTransferDirectionOwners(), owner = direction(core, 0, name !== 'read');
    const original = Error(`public-${name}`), promise = Promise.reject(original);
    assert.equal(core.invoke(owner.token, owner.binding, name, () => promise), promise);
    await assert.rejects(promise, error => error === original);
    core.invalidate(owner.token); cleanup(core, owner); await flush();
    assert.equal(release(core, owner), true); core.stop(); const state = core.snapshot();
    assert.equal(state.valid, false); assert.equal(state.complete, false); assert.equal(state.owners[0].tombstone, true);
    assert.equal(state.operations[name].rejected, 1); assert.equal(state.failures.rejection, 1);
  }
});
await check('foreign-operation-Promise-alias-and-wrong-direction-stay-transparent-but-invalid', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core, 0, true), promise = Promise.resolve({ state: 'saved' });
  await core.invoke(owner.token, owner.binding, 'open', () => promise);
  assert.equal(core.invoke(owner.token, owner.binding, 'close', () => promise), promise);
  assert.equal(core.snapshot().failures.collision, 1);
  const sourceCore = createTransferDirectionOwners(), source = direction(sourceCore);
  assert.equal(sourceCore.invoke(source.token, source.binding, 'open', () => promise), promise);
  assert.equal(sourceCore.snapshot().failures.operation, 1); assert.equal(sourceCore.snapshot().operations.open.calls, 0);
});
await check('permanent-private-cleanup-pending-keeps-a-fixed-strong-owner-and-budget', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core, 0, true), never = new Promise(() => {});
  await core.invoke(owner.token, owner.binding, 'open', () => Promise.resolve({ state: 'aborted' }));
  core.invalidate(owner.token); cleanup(core, owner); cleanup(core, owner, never, 'save'); await flush();
  assert.equal(release(core, owner), false); core.stop();
  const state = core.snapshot(); assert.equal(state.pending, 1); assert.equal(state.complete, false); assert.equal(state.owners.length, 1);
});
await check('collision-and-unsupported-results-never-release-budget-as-known-native-idle', async () => {
  for (const mode of ['collision', 'unsupported', 'lower-unknown']) {
    const core = createTransferDirectionOwners(), owner = direction(core), held = deferred();
    if (mode === 'collision') {
      core.invoke(owner.token, owner.binding, 'read', () => held.promise);
      core.invoke(owner.token, owner.binding, 'read', () => new Promise(() => {}));
    } else if (mode === 'unsupported') core.invoke(owner.token, owner.binding, 'read', () => ({ then() { throw Error('must not assimilate'); } }));
    else core.markUnknown(owner.token, owner.binding);
    core.invalidate(owner.token); cleanup(core, owner); await flush();
    if (mode === 'collision') { assert.equal(release(core, owner), false); held.resolve(); await flush(); }
    assert.equal(release(core, owner), true); const state = core.snapshot();
    assert.equal(state.valid, false); assert.equal(state.owners[0].tombstone, true); assert.equal(state.counters.released, 0);
  }
});
await check('repeated-cleanup-Promise-is-idempotent-and-new-cleanup-Promise-poisons-owner', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core), gate = deferred();
  core.invalidate(owner.token);
  for (let i = 0; i < 1000; i++) cleanup(core, owner, gate.promise);
  assert.equal(core.snapshot().pending, 1); cleanup(core, owner, new Promise(() => {}));
  gate.resolve(); await flush(); assert.equal(release(core, owner), true);
  const state = core.snapshot(); assert.equal(state.operations.transferCleanup.unique, 1);
  assert.equal(state.operations.transferCleanup.repeated, 999); assert.equal(state.failures.collision, 1);
  assert.equal(state.owners[0].tombstone, true);
});
await check('failure-notification-closes-admission-before-reentry-and-preserves-original-business-throw', () => {
  let core, notifications = 0, nested;
  core = createTransferDirectionOwners({ onFailure() { notifications++; nested = direction(core, 99).token; throw Error('teardown'); } });
  const owner = direction(core), original = Error('business');
  assert.throws(() => core.invoke(owner.token, { ...owner.binding, channel: {} }, 'read', () => { throw original; }), error => error === original);
  assert.equal(notifications, 1); assert.equal(nested, null); assert.equal(core.snapshot().failures.teardown, 1);
  assert.equal(core.invoke(owner.token, owner.binding, 'unknown', () => 42), 42); assert.equal(notifications, 1);
});
await check('lower-release-is-after-all-barriers-and-can-refuse-without-freeing-owner', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core); let lowerCalls = 0;
  assert.equal(release(core, owner, () => { lowerCalls++; return true; }), false); assert.equal(lowerCalls, 0);
  core.invalidate(owner.token); cleanup(core, owner); await flush();
  assert.equal(release(core, owner, () => { lowerCalls++; return false; }), false);
  assert.equal(core.snapshot().owners.length, 1);
  assert.equal(release(core, owner, () => { lowerCalls++; return true; }), true); assert.equal(lowerCalls, 2);
});
await check('lower-release-reentry-cannot-free-newly-started-public-work', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core, 0, true), held = deferred();
  core.invalidate(owner.token); cleanup(core, owner); await flush();
  assert.equal(release(core, owner, () => {
    assert.equal(release(core, owner), false);
    core.invoke(owner.token, owner.binding, 'abort', () => held.promise); return true;
  }), false);
  held.resolve(); await flush(); assert.equal(release(core, owner), true);
});
await check('lower-release-throw-is-contained-and-compacts-only-to-permanent-tombstone', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core);
  core.invalidate(owner.token); cleanup(core, owner); await flush();
  assert.equal(release(core, owner, () => { throw Error('lower'); }), false);
  assert.equal(release(core, owner), true); core.stop(); const state = core.snapshot();
  assert.equal(state.failures.lowerRelease, 1); assert.equal(state.complete, false); assert.equal(state.owners[0].tombstone, true);
});
await check('saved-state-getter-cannot-start-a-new-abort-between-release-checks', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core, 0, true), held = deferred();
  let reads = 0;
  const sink = { get state() {
    if (++reads === 2) core.invoke(owner.token, owner.binding, 'abort', () => held.promise);
    return 'saved';
  } };
  await core.invoke(owner.token, owner.binding, 'open', () => Promise.resolve(sink));
  await core.invoke(owner.token, owner.binding, 'close', () => Promise.resolve({ sizeBytes: 0 }));
  core.invalidate(owner.token); cleanup(core, owner); await flush();
  assert.equal(release(core, owner), false); assert.equal(core.snapshot().pending, 1);
  held.resolve(); await flush(); assert.equal(release(core, owner), true);
});
await check('snapshot-never-invokes-original-sink-getters-or-starts-business-work', async () => {
  const core = createTransferDirectionOwners(), owner = direction(core, 0, true), held = deferred();
  let read = false;
  const sink = { get state() {
    if (!read) { read = true; core.invoke(owner.token, owner.binding, 'abort', () => held.promise); }
    return 'saved';
  } };
  await core.invoke(owner.token, owner.binding, 'open', () => Promise.resolve(sink));
  await core.invoke(owner.token, owner.binding, 'close', () => Promise.resolve({ sizeBytes: 0 }));
  core.invalidate(owner.token); cleanup(core, owner); await flush();
  assert.equal(core.snapshot().pending, 0); assert.equal(read, false);
  assert.equal(release(core, owner), false); assert.equal(core.snapshot().pending, 1);
  held.resolve(); await flush(); assert.equal(release(core, owner), true);
});
await check('stopped-owners-cannot-read-again-and-old-token-cannot-address-a-reused-slot', async () => {
  const core = createTransferDirectionOwners(), old = direction(core); await finish(core, old);
  const current = direction(core, 1), result = Promise.resolve(); let calls = 0;
  assert.equal(core.invoke(old.token, old.binding, 'read', () => { calls++; return result; }), result);
  assert.equal(core.snapshot().operations.read.calls, 0); assert.equal(calls, 1); assert.equal(core.snapshot().owners.length, 1);
  core.stop(); assert.equal(core.invalidate(current.token), true);
  assert.equal(core.invoke(current.token, current.binding, 'read', () => result), result);
  assert.equal(core.snapshot().operations.read.calls, 0);
});
await check('ten-thousand-complete-cycles-keep-all-counters-and-fixed-capacity-without-history', async () => {
  const core = createTransferDirectionOwners();
  for (let i = 0; i < 10000; i++) {
    const owner = direction(core, i);
    await core.invoke(owner.token, owner.binding, 'read', () => Promise.resolve());
    core.invalidate(owner.token); await cleanup(core, owner); assert.equal(release(core, owner), true);
  }
  core.stop(); const state = core.snapshot(); report.cycles = state;
  assert.equal(state.complete, true); assert.equal(state.numericRangeValid, true);
  assert.equal(state.operations.read.resolved, 10000); assert.equal(state.operations.transferCleanup.resolved, 10000);
  assert.equal(state.counters.released, 10000); assert.equal(state.counters.peakOwners, 1); assert.equal(state.owners.length, 0);
});

const key = Symbol.for('ruansilver.verify.direction-owners.fixture');
const consumer = path.join(out, 'consumer.mjs');
await writeFile(consumer, `const key = Symbol.for('ruansilver.verify.direction-owners.fixture');
export function event(name, context) { globalThis[key]?.event(name, context); }
export function invoke(name, context, call) { return globalThis[key] ? globalThis[key].invoke(name, context, call) : call(); }
`);
const built = await build({ stdin: { contents: `export { createFileSession } from './src/lib/transfer/file-session.ts';
export { encodeFileChunk } from './src/lib/transfer/file-protocol.ts';`, resolveDir: process.cwd() },
bundle: true, write: false, platform: 'node', format: 'esm',
plugins: [createTransferProductProbePlugin({ probeModule: consumer, onSource: value => report.sources.push(value) })] });
const bundle = built.outputFiles[0].text;
await writeFile(path.join(out, 'instrumented.mjs'), bundle);
report.bundleSha256 = createHash('sha256').update(bundle).digest('hex');
const production = await import(pathToFileURL(path.join(out, 'instrumented.mjs')));
const transferId = '12345678-1234-4234-8234-123456789abc';
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; sent = [];
  send(data) { assert.ok(this.sent.length < 12); this.sent.push(data); }
  receive(data) { this.dispatchEvent(new MessageEvent('message', { data: typeof data === 'string' || data instanceof ArrayBuffer
    ? data : JSON.stringify({ version: 1, transferId, ...data }) })); }
  close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
}
function productFixture({ sizeBytes = 1, write = () => Promise.resolve(), close = () => Promise.resolve(),
  abort = () => Promise.resolve(), getFile = () => Promise.resolve({ size: sizeBytes }) } = {}) {
  const previousWindow = globalThis.window;
  const channel = new Channel(), core = createTransferDirectionOwners();
  const stream = { write, close, abort }, handle = { createWritable: () => Promise.resolve(stream), getFile };
  const owner = { token: null, binding: { peer: {}, pc: {}, channel, transfer: null, generation: 'generation' } };
  let saveSignal, transferCleanup, saveCleanup, openPromise, abortPromise, continuation = 0, cleanupErrors = 0;
  globalThis.window = { isSecureContext: true, showSaveFilePicker() { assert.equal(this, globalThis.window); return Promise.resolve(handle); } };
  globalThis[key] = {
    event(name, context) {
      if (name === 'transfer-created') {
        owner.binding.transfer = context.transfer;
        owner.token = core.reserve({ realmId: 'fixture', memberId: 'self', peerId: 'peer', transferId,
          sourceId: null, sinkId: 'sink', generation: 'generation' }, owner.binding);
        assert.ok(owner.token);
      }
      if (name === 'transfer-retire') { assert.equal(context.transfer.live, true); core.invalidate(owner.token); }
      if (name === 'transfer-cleanup') { transferCleanup = context.promise; cleanup(core, owner, context.promise); }
      if (name === 'save-created') { saveSignal = context.signal; assert.equal(context.handle, handle); assert.equal(context.stream, stream); }
      if (name === 'save-cleanup') {
        assert.equal(context.signal, saveSignal); saveCleanup = context.promise; cleanup(core, owner, context.promise, 'save');
      }
      if (name === 'save-owned') {
        const original = context.sink.abort;
        context.sink.abort = function (...args) {
          abortPromise = core.invoke(owner.token, owner.binding, 'abort', () => Reflect.apply(original, this, args));
          return abortPromise;
        };
      }
      if (name.endsWith('-continuation')) continuation++;
    },
    invoke(name, context, call) {
      const operation = { 'save-open': 'open', 'save-write': 'write', 'save-close': 'close' }[name];
      if (!operation) return call();
      assert.equal(context.transfer, owner.binding.transfer);
      const result = core.invoke(owner.token, owner.binding, operation, call);
      if (name === 'save-open') openPromise = result;
      return result;
    },
  };
  const session = production.createFileSession('peer', channel, () => 65536,
    { transfer() {}, cleanupError() { cleanupErrors++; } });
  channel.receive({ type: 'file-offer', name: 'fixture.bin', sizeBytes, mediaType: '', chunkBytes: 16356 });
  return { core, owner, channel, session, get transferCleanup() { return transferCleanup; },
    get saveCleanup() { return saveCleanup; }, get abortPromise() { return abortPromise; },
    get openPromise() { return openPromise; }, get continuation() { return continuation; }, get cleanupErrors() { return cleanupErrors; },
    async dispose() {
      try { await session.dispose(); } finally { delete globalThis[key]; globalThis.window = previousWindow; core.stop(); }
    } };
}
await check('instrumented-started-write-keeps-public-and-both-real-private-cleanups-until-native-abort', async () => {
  const write = deferred(), abort = deferred(), fixture = productFixture({ write: () => write.promise, abort: () => abort.promise });
  try {
    const accepted = fixture.session.accept(transferId); await accepted; assert.ok(fixture.openPromise instanceof Promise);
    fixture.channel.receive(production.encodeFileChunk(transferId, 0, new Uint8Array([1])));
    const cancellation = fixture.session.cancel(transferId);
    assert.equal(cancellation, fixture.transferCleanup); await flush(); assert.equal(release(fixture.core, fixture.owner), false);
    write.resolve(); await flush(); assert.ok(fixture.saveCleanup instanceof Promise);
    assert.equal(release(fixture.core, fixture.owner), false); assert.equal(fixture.continuation, 0);
    abort.resolve(); await cancellation; await flush();
    assert.equal(fixture.abortPromise, fixture.saveCleanup);
    assert.equal(fixture.owner.binding.transfer.source, null); assert.equal(fixture.owner.binding.transfer.sink, null);
    assert.equal(release(fixture.core, fixture.owner), true);
    fixture.core.stop(); assert.equal(fixture.core.snapshot().complete, false);
    assert.equal(fixture.core.snapshot().failures.rejection, 1);
    assert.equal(fixture.core.snapshot().owners[0].tombstone, true);
    report.productWrite = fixture.core.snapshot();
  } finally { write.resolve(); abort.resolve(); await fixture.dispose(); }
});
await check('instrumented-saved-path-has-no-save-cleanup-and-observes-both-real-business-continuations', async () => {
  const fixture = productFixture();
  try {
    await fixture.session.accept(transferId);
    fixture.channel.receive(production.encodeFileChunk(transferId, 0, new Uint8Array([1]))); await flush();
    assert.equal(fixture.continuation, 1);
    fixture.channel.receive({ type: 'file-end', sizeBytes: 1, sha256: createHash('sha256').update(new Uint8Array([1])).digest('hex') });
    await flush(); await fixture.transferCleanup; await flush();
    assert.equal(fixture.continuation, 2); assert.equal(fixture.saveCleanup, undefined);
    assert.equal(release(fixture.core, fixture.owner), true); fixture.core.stop();
    assert.equal(fixture.core.snapshot().complete, true); report.productSaved = fixture.core.snapshot();
  } finally { await fixture.dispose(); }
});
await check('instrumented-native-abort-rejection-makes-both-cleanup-boundaries-invalid-and-retains-budget', async () => {
  const failure = new Error('native abort fixture'), fixture = productFixture({ abort: () => Promise.reject(failure) });
  try {
    await fixture.session.accept(transferId);
    const cancellation = fixture.session.cancel(transferId);
    await assert.rejects(cancellation, error => error === failure); await flush();
    assert.equal(fixture.abortPromise, fixture.saveCleanup);
    assert.equal(fixture.core.snapshot().failures.cleanup, 2);
    assert.equal(release(fixture.core, fixture.owner), true); fixture.core.stop();
    assert.equal(fixture.core.snapshot().complete, false); assert.equal(fixture.core.snapshot().owners[0].tombstone, true);
    assert.equal(fixture.cleanupErrors, 1);
  } finally { await assert.rejects(fixture.dispose(), error => error === failure); }
});

for (const source of report.sources) {
  const data = await readFile(source.path);
  assert.equal(data.byteLength, source.sizeBytes); assert.equal(createHash('sha256').update(data).digest('hex'), source.sha256);
}
const reportPath = path.join(out, 'report.json');
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ reportPath, passed: report.passed, checks: report.checks.length }));
if (!report.passed) process.exitCode = 1;
