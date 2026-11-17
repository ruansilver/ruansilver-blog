import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

const project = process.cwd();
const require = createRequire(resolve(project, 'package.json'));
const { build } = require('esbuild');
const sourcePath = resolve(project, 'src/lib/transfer/file-requests.ts');
const source = await readFile(sourcePath, 'utf8');
const out = resolve(project, `output/s029-file-request-lifecycle/run-${process.pid}`);
await mkdir(out, { recursive: true });
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const report = {
  scope: 'Production file-requests and file-dispatch bundled from the working tree. RTC files and the session synchronous factory/cancellation seam are isolated doubles. Sink methods are counters and injected promises. Source deadlines are captured at exactly 15000ms and fired explicitly. Real RTC, actual bytes, production downloads, native cleanup and payload reservations are covered by separate browser/session verification.',
  source: { path: 'src/lib/transfer/file-requests.ts', bytes: Buffer.byteLength(source), sha256: hash(source) },
  inputs: [], results: [], fixtures: [], variants: [],
};
for (const path of ['src/lib/transfer/file-requests.ts', 'src/lib/transfer/file-dispatch.ts',
  'scripts/verify/verify-file-request-lifecycle.mjs']) {
  const bytes = await readFile(resolve(project, path));
  report.inputs.push({ path, bytes: bytes.length, sha256: hash(bytes) });
}

async function compile(contents, name) {
  const result = await build({
    stdin: { contents, sourcefile: sourcePath, resolveDir: dirname(sourcePath), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node',
  });
  const code = `${result.outputFiles[0].text}\n// isolated variant ${name}\n`;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

const production = await compile(source, 'production');
assert.equal(production.FILE_SOURCE_REQUEST_TIMEOUT_MS, 15_000);
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
const timers = new Set();
globalThis.setTimeout = (callback, milliseconds, ...args) => {
  if (milliseconds !== 15_000) return nativeSetTimeout(callback, milliseconds, ...args);
  const timer = { requestTimer: true, milliseconds, callback: () => callback(...args) };
  timers.add(timer);
  return timer;
};
globalThis.clearTimeout = (timer) => {
  if (timer?.requestTimer) timers.delete(timer);
  else nativeClearTimeout(timer);
};

const fixtures = [];
const domError = (name) => new DOMException(`injected ${name}`, name);
function deferred() {
  let resolveValue, reject;
  const promise = new Promise((yes, no) => { resolveValue = yes; reject = no; });
  return { promise, resolve: resolveValue, reject };
}
async function drain() { await nextTurn(); }
function makeSink(abortError) {
  const stats = { abortCalls: 0, writeCalls: 0, closeCalls: 0 };
  return {
    stats,
    value: {
      writtenBytes: 0,
      async write() { stats.writeCalls++; },
      async close() { stats.closeCalls++; return { sizeBytes: 1 }; },
      async abort() { stats.abortCalls++; if (abortError) throw abortError; },
    },
  };
}

function fixture(module = production, label = 'fixture', observeRequests = false) {
  const f = {
    label, sent: [], snapshots: [], activities: [], cleanupErrors: [], transfers: new Map(), openings: [], offers: [],
    stats: { accepts: 0, factories: 0, cancellations: 0, controlRevocations: 0 }, faults: {}, onChanged: null,
  };
  const sourceIdentities = new Map();
  const generations = { local: 'local-generation', remote: 'remote-generation' };
  f.generations = generations;
  const transferKey = (memberId, transferId) => `${memberId}:${transferId}`;
  const event = (t, state) => ({ ...t.offer, memberId: t.memberId, direction: 'receive', state, writtenBytes: 0 });
  function cancelTransfer(t) {
    if (t.cleanup) return t.cleanup;
    const done = deferred();
    t.cleanup = done.promise;
    void t.cleanup.catch(() => {});
    t.live = false;
    const opening = t.opening;
    t.lifetime.abort();
    f.owner.transfer(event(t, 'cancelled'));
    void (async () => {
      let sink;
      try { sink = await opening; }
      catch (error) { if (error instanceof AggregateError) throw error; }
      await sink?.abort();
    })().then(done.resolve, done.reject);
    return t.cleanup;
  }
  const files = {
    ready: () => true,
    generations: () => ({ ...generations }),
    sendSourceControl(memberId, frame) {
      if (f.faults.sendError) throw f.faults.sendError;
      const entry = { memberId, frame: { ...frame }, revoked: false, revocations: 0 };
      f.sent.push(entry);
      if (f.faults.cancelDuringSend) void f.owner.cancelRequest(memberId, frame.requestId);
      if (f.faults.disposeDuringSend) f.sendDisposal = f.owner.dispose();
      if (f.faults.noRevoke) return undefined;
      return () => { entry.revoked = true; entry.revocations++; f.stats.controlRevocations++; };
    },
    offer(memberId, file, identity) {
      if (!f.faults.allowOutbound) throw new Error('Outbound File ownership is outside this isolated fixture');
      const transferId = randomUUID();
      f.offers.push({ memberId, transferId, identity });
      f.owner.transfer({ memberId, transferId, direction: 'send', state: 'offered', writtenBytes: 0,
        name: file.name, sizeBytes: file.size, mediaType: file.type });
      return transferId;
    },
    accept(memberId, transferId, factory) {
      f.stats.accepts++;
      const t = f.transfers.get(transferKey(memberId, transferId));
      if (!t || !t.live || t.opening) return Promise.reject(domError('InvalidStateError'));
      if (f.faults.budget) return Promise.reject(domError('FileBudgetError'));
      const opened = deferred();
      t.opening = opened.promise;
      void t.opening.catch(() => {});
      f.stats.factories++;
      try { Promise.resolve(factory(t.offer, t.lifetime.signal)).then(opened.resolve, opened.reject); }
      catch (error) { opened.reject(error); }
      f.owner.transfer(event(t, 'opening'));
      const operation = t.opening.then(() => {
        if (t.live) f.owner.transfer(event(t, 'transferring'));
      });
      void operation.catch(() => {});
      return operation;
    },
    cancel(memberId, transferId) {
      f.stats.cancellations++;
      if (f.faults.cancelGate?.transferId === transferId) return f.faults.cancelGate.promise;
      const t = f.transfers.get(transferKey(memberId, transferId));
      const cleanup = t ? cancelTransfer(t) : Promise.resolve();
      f.onCancel?.();
      return cleanup;
    },
  };
  f.owner = module.createFileRequests(files, {
    changed(snapshot) { f.snapshots.push({ ...snapshot }); f.onChanged?.(snapshot); },
    requestActivity: observeRequests ? (snapshot, cleanup) => {
      f.activities.push({ snapshot: { ...snapshot }, cleanup });
      f.onActivity?.(snapshot, cleanup);
    } : undefined,
    cleanupError(error) { f.cleanupErrors.push({ ...error }); },
  });
  f.introduce = (memberId = 'member', sourceId = 'source', changes = {}) => {
    const key = `${memberId}:${sourceId}`;
    if (!sourceIdentities.has(key)) {
      const index = Array.from(sourceIdentities.keys()).filter((key) => key.startsWith(`${memberId}:`)).length;
      sourceIdentities.set(key, { sourceSlot: index % 32, sourceRevision: Math.floor(index / 32) + 1, sourceGeneration: generations.remote });
    }
    const first = { version: 4, type: 'file-offer', sourceId, transferId: randomUUID(),
      ...sourceIdentities.get(key),
      requestId: null, requestSequence: null, requestGeneration: null,
      name: 'source.bin', sizeBytes: 1, mediaType: 'application/octet-stream', ...changes };
    f.lastAdmission = f.owner.offered(memberId, first);
    if (f.lastAdmission) f.transfers.set(transferKey(memberId, first.transferId), {
      memberId, offer: first, live: true, opening: null, cleanup: null, lifetime: new AbortController(),
    });
    return first;
  };
  f.prepareDeferred = (sink = makeSink()) => {
    const opening = deferred();
    f.openings.push({ opening, sink });
    return { ...opening, sink, prepare: () => opening.promise };
  };
  f.reply = (memberId, request, changes = {}) => {
    const offer = { version: 4, type: 'file-offer', transferId: randomUUID(),
      ...sourceIdentities.get(`${memberId}:${request.sourceId}`),
      sourceId: request.sourceId, requestId: request.requestId,
      requestSequence: request.requestSequence, requestGeneration: request.requestGeneration,
      name: 'source.bin', sizeBytes: 1, mediaType: 'application/octet-stream', ...changes };
    const admitted = f.owner.offered(memberId, offer);
    if (admitted) {
      const t = { memberId, offer, live: true, opening: null, cleanup: null, lifetime: new AbortController() };
      f.transfers.set(transferKey(memberId, offer.transferId), t);
      f.owner.transfer(event(t, 'offered'));
    }
    return { admitted, offer };
  };
  f.reject = (memberId, request, reason = 'busy') => f.owner.control(memberId, {
    version: 4, type: 'file-source-reject', sourceId: request.sourceId, requestId: request.requestId,
    requestSequence: request.requestSequence, requestGeneration: request.requestGeneration, reason,
  });
  f.start = (prepare, memberId = 'member') => {
    f.introduce(memberId);
    return f.owner.request(memberId, 'source', prepare);
  };
  f.finish = async () => {
    for (const { opening, sink } of f.openings) opening.resolve(sink.value);
    let cleanupError;
    try { await f.owner.dispose(); } catch (error) { cleanupError = error.name; }
    const sessionResults = await Promise.allSettled([...f.transfers.values()].map(cancelTransfer));
    if (!f.faults.noRevoke) for (const control of f.sent) assert.equal(control.revocations, 1, `${label} control must be revoked once`);
    report.fixtures.push({ label, stats: f.stats, snapshots: f.snapshots, cleanupErrors: f.cleanupErrors,
      activities: f.activities.map(({ snapshot, cleanup }) => ({ ...snapshot, hasCleanupBarrier: cleanup !== null })),
      controls: f.sent, cleanupError, rejectedSessionCleanups: sessionResults.filter((result) => result.status === 'rejected').length });
  };
  fixtures.push(f);
  return f;
}

async function check(name, work) {
  const fixtureStart = fixtures.length;
  try {
    await work();
    report.results.push({ name, passed: true });
  } catch (error) {
    report.results.push({ name, passed: false, error: { name: error.name, message: error.message, stack: error.stack } });
    throw error;
  } finally {
    for (const f of fixtures.slice(fixtureStart)) await f.finish();
    assert.equal(timers.size, 0, `Request timer leaked after ${name}`);
  }
}

async function gateOutcome(module, label) {
  const f = fixture(module, label);
  for (let index = 0; index < 4; index++) {
    const memberId = `old-${index}`;
    f.start(f.prepareDeferred().prepare, memberId);
    void f.owner.removeMember(memberId);
  }
  const current = [];
  for (let index = 0; index < 5; index++) current.push(f.start(f.prepareDeferred().prepare, `current-${index}`));
  void f.owner.cancelRequest('current-0', current[0].requestId);
  const offerAdmitted = f.reply('current-1', current[1]).admitted;
  f.reject('current-2', current[2]);
  const rejectProcessed = f.owner.getRequest('current-2').state === 'rejected';
  return { offerAdmitted, rejectProcessed };
}
async function disposalOutcome(module, label) {
  const f = fixture(module, label);
  const sink = makeSink();
  let nested;
  f.start((_source, signal) => {
    signal.addEventListener('abort', () => { nested = f.owner.dispose(); }, { once: true });
    return Promise.resolve(sink.value);
  });
  const outer = f.owner.dispose();
  await outer;
  assert.equal(sink.stats.abortCalls, 1);
  return { samePromise: outer === nested };
}

let failure;
try {
  await check('request-activity-starts-before-prepare-and-send-with-independent-snapshot', async () => {
    const f = fixture(production, 'activity-before-resources', true);
    const sink = makeSink();
    f.onActivity = (snapshot, cleanup) => {
      assert.equal(snapshot.transferId, undefined);
      assert.equal(cleanup, null);
      // Observation receives a copy; accidental mutation cannot revoke an owner.
      snapshot.state = 'failed';
    };
    const request = f.start(() => {
      assert.equal(f.activities.length, 1);
      assert.equal(f.activities[0].snapshot.state, 'waiting');
      assert.equal(f.sent.length, 0);
      assert.equal(f.owner.getRequest('member').state, 'waiting');
      f.onActivity = null;
      return Promise.resolve(sink.value);
    });
    assert.equal(request.state, 'waiting');
    assert.equal(f.sent.length, 1);
    assert.equal(f.activities[0].snapshot.requestId, request.requestId);
    assert.equal(f.activities[0].snapshot.requestGeneration, request.requestGeneration);
    assert.equal(f.activities[0].snapshot.requestSequence, request.requestSequence);
    await f.owner.cancelRequest('member', request.requestId);
  });
  for (const revoke of ['cancel', 'remove', 'dispose']) {
    await check(`initial-activity-${revoke}-reentry-starts-no-resource-or-control`, async () => {
      const f = fixture(production, `activity-initial-${revoke}`, true);
      let operation, preparations = 0;
      f.onActivity = (snapshot) => {
        f.onActivity = null;
        operation = revoke === 'cancel' ? f.owner.cancelRequest(snapshot.memberId, snapshot.requestId)
          : revoke === 'remove' ? f.owner.removeMember(snapshot.memberId) : f.owner.dispose();
      };
      const request = f.start(() => { preparations++; return Promise.resolve(makeSink().value); });
      assert.equal(request.state, 'cancelled');
      assert.equal(preparations, 0);
      assert.equal(f.sent.length, 0);
      assert.equal(timers.size, 0);
      const terminal = f.activities.at(-1);
      assert.equal(terminal.snapshot.requestId, request.requestId);
      assert.equal(terminal.snapshot.state, 'cancelled');
      assert.ok(terminal.cleanup instanceof Promise);
      if (revoke === 'cancel') assert.equal(terminal.cleanup, operation);
      if (revoke === 'dispose') assert.equal(f.snapshots.length, 0, 'Display changed stays suppressed during dispose');
      await Promise.all([operation, terminal.cleanup]);
    });
  }
  for (const revoke of ['cancel', 'dispose']) {
    await check(`activity-observes-prepare-${revoke}-with-original-late-sink-barrier`, async () => {
      const f = fixture(production, `activity-prepare-${revoke}`, true);
      const opening = f.prepareDeferred();
      let operation;
      const request = f.start(() => {
        const current = f.activities[0].snapshot;
        operation = revoke === 'cancel' ? f.owner.cancelRequest('member', current.requestId) : f.owner.dispose();
        return opening.promise;
      });
      const activity = f.activities.at(-1);
      assert.equal(activity.snapshot.requestId, request.requestId);
      assert.equal(activity.snapshot.state, 'cancelled');
      assert.equal(f.sent.length, 0);
      let settled = false;
      void activity.cleanup.then(() => { settled = true; });
      await drain();
      assert.equal(settled, false);
      opening.resolve(opening.sink.value);
      await Promise.all([operation, activity.cleanup]);
      assert.equal(settled, true);
      assert.equal(opening.sink.stats.abortCalls, 1);
    });
  }
  for (const state of ['offered', 'opening']) {
    for (const revoke of ['cancel', 'remove', 'dispose']) {
      await check(`activity-${state}-${revoke}-reentry-keeps-single-sink-owner`, async () => {
        const f = fixture(production, `activity-${state}-${revoke}`, true);
        const opening = f.prepareDeferred();
        let operation;
        f.onActivity = (snapshot) => {
          if (snapshot.state !== state) return;
          f.onActivity = null;
          operation = revoke === 'cancel' ? f.owner.cancelRequest(snapshot.memberId, snapshot.requestId)
            : revoke === 'remove' ? f.owner.removeMember(snapshot.memberId) : f.owner.dispose();
        };
        const request = f.start(opening.prepare);
        assert.equal(f.reply('member', request).admitted, true);
        const activity = f.activities.at(-1);
        assert.equal(activity.snapshot.state, 'cancelled');
        assert.equal(activity.snapshot.requestId, request.requestId);
        assert.ok(activity.cleanup instanceof Promise);
        assert.equal(f.stats.factories, state === 'offered' ? 0 : 1);
        // The display callback must observe reentrant cancellation, not the old phase.
        assert.equal(f.snapshots.some(snapshot => snapshot.state === state), false);
        let settled = false;
        void activity.cleanup.then(() => { settled = true; });
        await drain();
        assert.equal(settled, false);
        opening.resolve(opening.sink.value);
        await Promise.all([operation, activity.cleanup]);
        assert.equal(opening.sink.stats.abortCalls, 1);
        assert.equal(f.activities.at(-1).snapshot.state, 'cancelled');
      });
    }
  }
  for (const outcome of ['busy', 'unavailable', 'metadata', 'timeout', 'prepare-reject', 'prepare-throw', 'send-error']) {
    await check(`activity-${outcome}-exposes-cleanup-before-late-sink-settles`, async () => {
      const f = fixture(production, `activity-${outcome}`, true);
      const opening = f.prepareDeferred();
      if (outcome === 'send-error') f.faults.sendError = domError('NetworkError');
      const request = f.start(outcome === 'prepare-throw'
        ? () => { throw domError('NotAllowedError'); } : opening.prepare);
      if (outcome === 'busy' || outcome === 'unavailable') f.reject('member', request, outcome);
      if (outcome === 'metadata') assert.equal(f.reply('member', request, { sizeBytes: 2 }).admitted, false);
      if (outcome === 'timeout') {
        const deadline = [...timers][0];
        assert.equal(deadline.milliseconds, 15_000);
        timers.delete(deadline); deadline.callback();
      }
      if (outcome === 'prepare-reject') opening.reject(domError('NotAllowedError'));
      await drain();
      const activity = f.activities.at(-1);
      assert.equal(activity.snapshot.requestId, request.requestId);
      assert.equal(activity.snapshot.state, ['busy', 'unavailable'].includes(outcome) ? 'rejected' : 'failed');
      assert.equal(activity.snapshot.transferId, undefined);
      assert.ok(activity.cleanup instanceof Promise);
      let settled = false;
      void activity.cleanup.then(() => { settled = true; });
      await drain();
      if (!outcome.startsWith('prepare-')) {
        assert.equal(settled, false);
        opening.resolve(opening.sink.value);
      }
      await activity.cleanup;
      assert.equal(settled, true);
      assert.equal(f.owner.getRequest('member').state, activity.snapshot.state);
      if (!outcome.startsWith('prepare-')) assert.equal(opening.sink.stats.abortCalls, 1);
      if (outcome === 'timeout') {
        assert.equal(activity.snapshot.errorName, 'TimeoutError');
        assert.equal(activity.snapshot.failureStage, 'source-wait');
      }
      if (['busy', 'unavailable', 'metadata'].includes(outcome)) assert.equal(activity.snapshot.reason, outcome);
    });
  }
  await check('delivered-activity-observes-original-native-cleanup-without-state-mutation', async () => {
    const f = fixture(production, 'activity-delivered', true);
    const request = f.start(() => Promise.resolve(makeSink().value));
    const { offer } = f.reply('member', request);
    await drain();
    const gate = deferred();
    f.faults.cancelGate = { transferId: offer.transferId, promise: gate.promise };
    f.owner.transfer({ ...offer, memberId: 'member', direction: 'receive', state: 'delivered', writtenBytes: 1 });
    const activity = f.activities.at(-1);
    assert.equal(activity.snapshot.state, 'delivered');
    assert.equal(activity.snapshot.transferId, offer.transferId);
    let settled = false;
    void activity.cleanup.then(() => { settled = true; });
    await drain();
    assert.equal(settled, false);
    // Duplicate native terminal notifications never replace the original barrier.
    f.owner.transfer({ ...offer, memberId: 'member', direction: 'receive', state: 'failed', writtenBytes: 1 });
    assert.equal(f.activities.at(-1), activity);
    gate.resolve();
    await activity.cleanup;
    assert.equal(f.owner.getRequest('member').state, 'delivered');
    assert.equal(f.snapshots.at(-1).state, 'delivered');
  });
  for (const handed of [false, true]) {
    await check(`activity-cleanup-rejection-${handed ? 'after' : 'before'}-handoff-keeps-original-error-and-seals-admission`, async () => {
      const f = fixture(production, `activity-cleanup-failure-${handed}`, true);
      const cleanupError = domError('AbortCleanupError');
      const sink = makeSink(cleanupError);
      const request = f.start(() => Promise.resolve(sink.value));
      if (handed) { assert.equal(f.reply('member', request).admitted, true); await drain(); }
      const operation = f.owner.cancelRequest('member', request.requestId);
      const activity = f.activities.at(-1);
      assert.equal(activity.cleanup, operation);
      await assert.rejects(activity.cleanup, (error) => error === cleanupError);
      assert.equal(f.owner.getRequest('member').state, 'cancelled');
      assert.throws(() => f.owner.request('member', 'source'), { name: 'InvalidStateError' });
      await assert.rejects(f.owner.dispose(), (error) => error === cleanupError);
      assert.equal(sink.stats.abortCalls, 1);
    });
  }
  await check('ordinary-offer-cannot-replace-live-request-or-pending-cleanup', async () => {
    const f = fixture(production, 'ordinary-offer-admission');
    const first = f.introduce();
    const opening = f.prepareDeferred();
    const request = f.owner.request('member', 'source', opening.prepare);
    const retry = { ...first, transferId: randomUUID() };
    assert.equal(f.owner.offered('member', retry), false);
    assert.equal(f.owner.offered('member', { ...retry, sourceId: 'other', sourceSlot: 1 }), false);
    const cleanup = f.owner.cancelRequest('member', request.requestId);
    assert.equal(f.owner.offered('member', retry), false);
    opening.resolve(opening.sink.value);
    await cleanup;
    assert.equal(f.owner.offered('member', retry), true);
    assert.equal(f.owner.records().length, 1);
  });
  await check('ordinary-offer-stays-blocked-after-request-cleanup-failure', async () => {
    const f = fixture(production, 'ordinary-offer-failed-cleanup');
    const first = f.introduce();
    const sink = makeSink(domError('SecurityError'));
    const request = f.owner.request('member', 'source', () => Promise.resolve(sink.value));
    await assert.rejects(f.owner.cancelRequest('member', request.requestId), { name: 'SecurityError' });
    assert.equal(f.owner.offered('member', { ...first, transferId: randomUUID() }), false);
  });
  await check('removed-activity-retains-old-barrier-through-same-id-generation-replacement', async () => {
    const f = fixture(production, 'activity-removed-generation', true);
    const opening = f.prepareDeferred();
    const previous = f.start(opening.prepare);
    const removal = f.owner.removeMember('member');
    const activity = f.activities.at(-1);
    assert.equal(f.owner.getRequest('member'), undefined);
    assert.equal(activity.snapshot.requestId, previous.requestId);
    assert.equal(activity.snapshot.requestGeneration, previous.requestGeneration);
    f.generations.local = 'replacement-local'; f.generations.remote = 'replacement-remote';
    f.introduce('member', 'source', { sourceGeneration: f.generations.remote });
    assert.equal(f.lastAdmission, true);
    const current = f.owner.request('member', 'source', () => Promise.resolve(makeSink().value));
    const before = f.owner.getRequest('member');
    assert.notEqual(current.requestId, previous.requestId);
    assert.notEqual(current.requestGeneration, previous.requestGeneration);
    let settled = false;
    void activity.cleanup.then(() => { settled = true; });
    await drain();
    assert.equal(settled, false);
    opening.resolve(opening.sink.value);
    await Promise.all([removal, activity.cleanup]);
    assert.equal(opening.sink.stats.abortCalls, 1);
    assert.deepEqual(f.owner.getRequest('member'), before);
    await f.owner.cancelRequest('member', current.requestId);
  });
  await check('close-received-source-revokes-before-late-opening-and-root-waits', async () => {
    const f = fixture(production, 'record-close-late-opening');
    const opening = f.prepareDeferred();
    const request = f.start(opening.prepare);
    const cleanup = f.owner.closeReceivedSource('member', 'source');
    assert.equal(f.owner.closeReceivedSource('member', 'source'), cleanup);
    assert.equal(f.owner.records().length, 0);
    assert.equal(f.owner.getRequest('member').state, 'cancelled');
    assert.equal(f.reply('member', request).admitted, false);
    assert.throws(() => f.owner.request('member', 'source'), { name: 'InvalidStateError' });
    let settled = false;
    const disposal = f.owner.dispose().then(() => { settled = true; });
    await drain();
    assert.equal(settled, false);
    opening.resolve(opening.sink.value);
    await Promise.all([cleanup, disposal]);
    assert.equal(opening.sink.stats.abortCalls, 1);
  });
  await check('closing-record-holds-32-capacity-until-current-first-transfer-cleans', async () => {
    const f = fixture(production, 'record-capacity');
    const offers = Array.from({ length: 32 }, (_, index) => f.introduce('member', `source-${index}`));
    assert.equal(f.owner.records().length, 32);
    const extra = f.introduce('member', 'extra');
    assert.equal(f.lastAdmission, false);
    const gate = deferred();
    f.faults.cancelGate = { ...gate, transferId: offers[0].transferId };
    const closing = f.owner.closeReceivedSource('member', 'source-0');
    assert.equal(f.owner.records().length, 31);
    assert.equal(f.owner.offered('member', { ...extra, transferId: randomUUID() }), false);
    gate.resolve();
    await closing;
    assert.equal(f.owner.offered('member', { ...extra, transferId: randomUUID() }), true);
    assert.equal(f.owner.records().length, 32);
    assert.equal(f.owner.offered('member', { ...offers[0], transferId: randomUUID() }), false);
  });
  await check('record-close-captures-old-request-before-synchronous-peer-replacement', async () => {
    const f = fixture(production, 'close-reentrant-replacement');
    const opening = f.prepareDeferred();
    f.start(opening.prepare);
    let replacement;
    f.onCancel = () => {
      f.onCancel = null;
      void f.owner.removeMember('member');
      f.generations.local = 'new-local-generation';
      f.generations.remote = 'new-remote-generation';
      f.introduce('member', 'source', { sourceGeneration: f.generations.remote });
      assert.equal(f.lastAdmission, true);
      replacement = f.owner.request('member', 'source');
    };
    const cleanup = f.owner.closeReceivedSource('member', 'source');
    assert.ok(replacement);
    assert.equal(f.owner.getRequest('member').requestId, replacement.requestId);
    assert.equal(f.owner.getRequest('member').state, 'waiting');
    let settled = false;
    void cleanup.then(() => { settled = true; });
    await drain();
    assert.equal(settled, false);
    opening.resolve(opening.sink.value);
    await cleanup;
    assert.equal(opening.sink.stats.abortCalls, 1);
    assert.equal(f.owner.getRequest('member').state, 'waiting');
    assert.equal(f.owner.records().length, 1);
  });
  await check('33-sequential-records-close-with-bounded-slot-replay-protection', async () => {
    const f = fixture(production, '33-record-turnover');
    const old = [];
    for (let index = 0; index < 40; index++) {
      const first = f.introduce('member', `source-${index}`);
      assert.equal(f.lastAdmission, true);
      old.push(first);
      assert.equal(f.owner.records().length, 1);
      await f.owner.closeReceivedSource('member', first.sourceId);
      assert.equal(f.owner.records().length, 0);
    }
    for (const first of old) {
      assert.equal(f.owner.offered('member', first), false);
      assert.equal(f.owner.offered('member', { ...first, transferId: randomUUID() }), false);
    }
  });
  await check('closing-old-slot-version-does-not-close-the-new-source', async () => {
    const f = fixture(production, 'old-slot-close');
    const old = f.introduce();
    const next = f.introduce('member', 'replacement', { sourceSlot: old.sourceSlot, sourceRevision: old.sourceRevision + 1 });
    assert.equal(f.lastAdmission, true);
    await f.owner.closeReceivedSource('member', old.sourceId);
    assert.equal(f.owner.offered('member', { ...next, transferId: randomUUID() }), true);
    assert.equal(f.owner.offered('member', { ...old, transferId: randomUUID() }), false);
    assert.equal(f.owner.offered('member', { ...next, sourceGeneration: randomUUID(), transferId: randomUUID() }), false);
  });
  await check('record-close-captures-current-ordinary-retry-transfer', async () => {
    const f = fixture(production, 'current-retry-close');
    const first = f.introduce();
    const retry = { ...first, transferId: randomUUID() };
    assert.equal(f.owner.offered('member', retry), true);
    const gate = deferred();
    f.faults.cancelGate = { ...gate, transferId: retry.transferId };
    const closing = f.owner.closeReceivedSource('member', first.sourceId);
    let settled = false;
    void closing.then(() => { settled = true; });
    await drain();
    assert.equal(settled, false);
    gate.resolve();
    await closing;
  });
  await check('record-cleanup-failure-seals-admission-and-root-retains-error', async () => {
    const f = fixture(production, 'record-close-failure');
    f.faults.allowOutbound = true;
    f.owner.submit([{ sourceId: 'outbound', file: new File(['a'], 'outbound.bin') }], ['member']);
    const outbound = f.offers[0];
    f.owner.transfer({ memberId: 'member', transferId: outbound.transferId, direction: 'send', state: 'failed',
      writtenBytes: 0, name: 'outbound.bin', sizeBytes: 1, mediaType: '' });
    await drain();
    const first = f.introduce();
    const failure = domError('AbortCleanupError');
    f.faults.cancelGate = { transferId: first.transferId, promise: Promise.reject(failure) };
    await assert.rejects(f.owner.closeReceivedSource('member', first.sourceId), error => error === failure);
    assert.equal(f.owner.records().length, 0);
    assert.equal(f.cleanupErrors[0].name, 'AbortCleanupError');
    assert.equal(f.owner.offered('member', { ...first, transferId: randomUUID() }), false);
    assert.throws(() => f.owner.submit([{ sourceId: 'blocked', file: new File(['a'], 'blocked.bin') }], ['member']), { name: 'InvalidStateError' });
    f.owner.dispatch.retry('outbound', 'member');
    assert.equal(f.offers.length, 1);
    await assert.rejects(f.owner.dispose(), error => error === failure);
  });
  await check('prepared-factory-starts-before-request-and-hands-off-once', async () => {
    const f = fixture(production, 'one-handoff');
    const sink = makeSink();
    let preparations = 0;
    const request = f.start((sourceRecord, signal) => {
      preparations++;
      assert.equal(f.sent.length, 0);
      assert.equal(sourceRecord.name, 'source.bin');
      assert.equal(signal.aborted, false);
      return Promise.resolve(sink.value);
    });
    assert.equal(preparations, 1);
    assert.equal(f.sent.length, 1);
    const reply = f.reply('member', request);
    assert.equal(reply.admitted, true);
    assert.equal(f.sent[0].revoked, true);
    assert.equal(f.sent[0].revocations, 1);
    await drain();
    assert.equal(f.owner.getRequest('member').state, 'transferring');
    assert.equal(f.stats.factories, 1);
    assert.equal(f.reply('member', request).admitted, false);
    await assert.rejects(f.owner.accept('member', request.requestId), { name: 'InvalidStateError' });
    assert.equal(f.stats.factories, 1);
    assert.equal(sink.stats.abortCalls, 0);
    await f.owner.dispose();
    assert.equal(sink.stats.abortCalls, 1);
    assert.equal(sink.stats.writeCalls, 0);
  });
  await check('preparation-synchronously-cancels-with-zero-source-request', async () => {
    const f = fixture(production, 'prepare-sync-cancel');
    const sink = makeSink();
    let cleanup;
    const request = f.start(() => {
      cleanup = f.owner.cancelRequest('member', f.owner.getRequest('member').requestId);
      return Promise.resolve(sink.value);
    });
    assert.equal(request.state, 'cancelled');
    assert.equal(f.sent.length, 0);
    await cleanup;
    assert.equal(sink.stats.abortCalls, 1);
    const next = f.owner.request('member', 'source', () => Promise.resolve(makeSink().value));
    assert.notEqual(next.requestId, request.requestId);
    assert.equal(f.reply('member', next).admitted, true);
  });
  await check('preparation-synchronously-disposes-and-cleans-late-sink', async () => {
    const f = fixture(production, 'prepare-sync-dispose');
    const sink = makeSink();
    const opening = f.prepareDeferred(sink);
    let disposal;
    const request = f.start(() => { disposal = f.owner.dispose(); return opening.promise; });
    assert.equal(request.state, 'cancelled');
    assert.equal(f.sent.length, 0);
    let settled = false;
    void disposal.then(() => { settled = true; });
    await drain();
    assert.equal(settled, false);
    opening.resolve(sink.value);
    await disposal;
    assert.equal(sink.stats.abortCalls, 1);
  });
  await check('ordinary-opening-rejection-preserves-error-and-allows-new-action', async () => {
    const f = fixture(production, 'opening-reject');
    f.start(() => Promise.reject(domError('NotAllowedError')));
    await drain();
    assert.equal(f.owner.getRequest('member').state, 'failed');
    assert.equal(f.owner.getRequest('member').errorName, 'NotAllowedError');
    assert.equal(f.cleanupErrors.length, 0);
    const next = f.owner.request('member', 'source', () => Promise.resolve(makeSink().value));
    assert.equal(f.reply('member', next).admitted, true);
  });
  await check('synchronous-preparation-throw-fails-through-observed-promise', async () => {
    const f = fixture(production, 'prepare-throw');
    f.start(() => { throw new TypeError('injected prepare failure'); });
    await drain();
    assert.equal(f.owner.getRequest('member').errorName, 'TypeError');
    assert.equal(f.owner.getRequest('member').state, 'failed');
    assert.equal(f.cleanupErrors.length, 0);
  });
  await check('cancel-before-reply-waits-for-late-sink-and-rejects-late-offer', async () => {
    const f = fixture(production, 'cancel-late-opening');
    const opening = f.prepareDeferred();
    const request = f.start(opening.prepare);
    const cleanup = f.owner.cancelRequest('member', request.requestId);
    assert.equal(f.sent[0].revoked, true);
    assert.equal(f.sent[0].revocations, 1);
    assert.equal(f.owner.getRequest('member').state, 'cancelled');
    assert.throws(() => f.owner.request('member', 'source'), { name: 'InvalidStateError' });
    opening.resolve(opening.sink.value);
    await cleanup;
    assert.equal(opening.sink.stats.abortCalls, 1);
    assert.equal(f.reply('member', request).admitted, false);
    assert.equal(f.stats.factories, 0);
  });
  for (const state of ['offered', 'opening']) {
    await check(`synchronous-changed-${state}-cancel-cleans-one-owner`, async () => {
      const f = fixture(production, `changed-${state}-cancel`);
      const sink = makeSink();
      let cleanup;
      f.onChanged = (snapshot) => {
        if (snapshot.state === state && !cleanup) cleanup = f.owner.cancelRequest('member', snapshot.requestId);
      };
      const request = f.start(() => Promise.resolve(sink.value));
      assert.equal(f.reply('member', request).admitted, true);
      await cleanup;
      assert.equal(f.owner.getRequest('member').state, 'cancelled');
      assert.equal(sink.stats.abortCalls, 1);
      assert.equal(f.stats.factories, state === 'opening' ? 1 : 0);
    });
  }
  await check('accept-budget-rejection-keeps-prepared-sink-with-request', async () => {
    const f = fixture(production, 'accept-budget');
    const sink = makeSink();
    f.faults.budget = true;
    const request = f.start(() => Promise.resolve(sink.value));
    assert.equal(f.reply('member', request).admitted, true);
    await drain();
    assert.equal(f.owner.getRequest('member').state, 'failed');
    assert.equal(f.owner.getRequest('member').errorName, 'FileBudgetError');
    assert.equal(f.stats.factories, 0);
    assert.equal(sink.stats.abortCalls, 1);
    f.faults.budget = false;
    const next = f.owner.request('member', 'source', () => Promise.resolve(makeSink().value));
    assert.equal(f.reply('member', next).admitted, true);
  });
  await check('source-control-send-failure-aborts-prepared-sink', async () => {
    const f = fixture(production, 'source-send-failure');
    const sink = makeSink();
    f.faults.sendError = domError('NotSupportedError');
    const request = f.start(() => Promise.resolve(sink.value));
    assert.equal(request.state, 'failed');
    assert.equal(request.errorName, 'NotSupportedError');
    assert.equal(f.sent.length, 0);
    await drain();
    assert.equal(sink.stats.abortCalls, 1);
  });
  await check('send-synchronous-cancel-revokes-returned-control-closure', async () => {
    const f = fixture(production, 'send-reentrant-cancel');
    const sink = makeSink();
    f.faults.cancelDuringSend = true;
    const request = f.start(() => Promise.resolve(sink.value));
    assert.equal(request.state, 'cancelled');
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].revoked, true);
    assert.equal(f.sent[0].revocations, 1);
    await drain();
    assert.equal(sink.stats.abortCalls, 1);
    assert.equal(f.cleanupErrors.length, 0);
  });
  await check('send-synchronous-dispose-clears-returned-control-and-request-timer', async () => {
    const f = fixture(production, 'send-reentrant-dispose');
    const sink = makeSink();
    f.faults.disposeDuringSend = true;
    const request = f.start(() => Promise.resolve(sink.value));
    assert.equal(request.state, 'cancelled');
    assert.equal(f.sent[0].revoked, true);
    assert.equal(f.sent[0].revocations, 1);
    assert.equal(timers.size, 0);
    await f.sendDisposal;
    assert.equal(sink.stats.abortCalls, 1);
    assert.equal(f.owner.records().length, 0);
  });
  await check('matched-offer-opening-callback-dispose-retains-zero-request-timers', async () => {
    const f = fixture(production, 'opening-reentrant-dispose');
    const sink = makeSink();
    let disposal;
    f.onChanged = (snapshot) => {
      if (snapshot.state === 'opening' && !disposal) disposal = f.owner.dispose();
    };
    const request = f.start(() => Promise.resolve(sink.value));
    assert.equal(f.reply('member', request).admitted, true);
    assert.equal(timers.size, 0);
    await disposal;
    assert.equal(sink.stats.abortCalls, 1);
    assert.equal(f.stats.factories, 1);
    assert.equal(f.owner.records().length, 0);
  });
  await check('void-control-return-remains-compatible-with-existing-callers', async () => {
    const f = fixture(production, 'void-control-return');
    const sink = makeSink();
    f.faults.noRevoke = true;
    const request = f.start(() => Promise.resolve(sink.value));
    await f.owner.cancelRequest('member', request.requestId);
    assert.equal(sink.stats.abortCalls, 1);
    assert.equal(f.cleanupErrors.length, 0);
  });
  await check('source-rejection-cleans-prepared-sink-and-retains-reason', async () => {
    const f = fixture(production, 'source-reject');
    const sink = makeSink();
    const request = f.start(() => Promise.resolve(sink.value));
    f.reject('member', request, 'unavailable');
    assert.equal(f.sent[0].revoked, true);
    assert.equal(f.sent[0].revocations, 1);
    await drain();
    assert.equal(f.owner.getRequest('member').state, 'rejected');
    assert.equal(f.owner.getRequest('member').reason, 'unavailable');
    assert.equal(sink.stats.abortCalls, 1);
  });
  await check('metadata-mismatch-cleans-before-session-admission', async () => {
    const f = fixture(production, 'metadata-mismatch');
    const sink = makeSink();
    const request = f.start(() => Promise.resolve(sink.value));
    assert.equal(f.reply('member', request, { name: 'different.bin' }).admitted, false);
    await drain();
    assert.equal(f.owner.getRequest('member').state, 'failed');
    assert.equal(f.owner.getRequest('member').reason, 'metadata');
    assert.equal(f.owner.getRequest('member').errorName, 'DataError');
    assert.equal(sink.stats.abortCalls, 1);
    assert.equal(f.stats.factories, 0);
  });
  await check('15000ms-deadline-stays-fixed-through-invalid-reply-and-late-offer', async () => {
    const f = fixture(production, 'source-deadline');
    const sink = makeSink();
    const before = new Set(timers);
    const request = f.start(() => Promise.resolve(sink.value));
    const deadline = [...timers].find((timer) => !before.has(timer));
    assert.equal(deadline.milliseconds, 15_000);
    assert.equal(f.reply('member', request, { requestId: randomUUID() }).admitted, false);
    assert.equal([...timers].filter((timer) => !before.has(timer)).length, 1);
    assert.equal(timers.has(deadline), true);
    timers.delete(deadline); deadline.callback();
    await drain();
    assert.equal(f.owner.getRequest('member').errorName, 'TimeoutError');
    assert.equal(sink.stats.abortCalls, 1);
    assert.equal(f.reply('member', request).admitted, false);
    const next = f.owner.request('member', 'source', () => Promise.resolve(makeSink().value));
    assert.notEqual(next.requestId, request.requestId);
    assert.equal(f.reply('member', next).admitted, true);
  });
  for (const handed of [false, true]) {
    await check(`prepare-timeout-${handed ? 'after' : 'before'}-offer-retains-known-failure-stage`, async () => {
      const f = fixture(production, `prepare-timeout-${handed}`, true);
      const opening = f.prepareDeferred();
      const request = f.start(opening.prepare);
      if (handed) assert.equal(f.reply('member', request).admitted, true);
      opening.reject(domError('TimeoutError'));
      await drain();
      const snapshot = f.owner.getRequest('member');
      assert.equal(snapshot.state, 'failed');
      assert.equal(snapshot.errorName, 'TimeoutError');
      assert.equal(snapshot.failureStage, 'download-prepare');
      await f.activities.at(-1).cleanup;
      assert.equal(f.cleanupErrors.length, 0);
      const next = f.owner.request('member', 'source', () => Promise.resolve(makeSink().value));
      assert.notEqual(next.requestId, request.requestId);
      assert.equal(next.failureStage, undefined);
      assert.equal(f.reply('member', next).admitted, true);
    });
  }
  for (const [errorStage, errorName] of [['receive-write', 'QuotaExceededError'], ['receive-verify', 'DataError'],
    ['receive-close', 'OperationError'], ['receive-transfer', 'InvalidStateError']]) {
    await check(`session-${errorStage}-retains-local-stage-through-cleanup-and-isolates-retry`, async () => {
      const f = fixture(production, errorStage, true);
      const request = f.start(() => Promise.resolve(makeSink().value));
      const { offer } = f.reply('member', request);
      await drain();
      const failed = { ...offer, memberId: 'member', direction: 'receive', state: 'failed',
        writtenBytes: 1, errorName, errorStage };
      f.owner.transfer(failed);
      const snapshot = f.owner.getRequest('member');
      assert.equal(snapshot.errorName, errorName);
      assert.equal(snapshot.errorStage, errorStage);
      assert.equal(snapshot.failureStage, undefined);
      const activity = f.activities.at(-1);
      assert.equal(activity.snapshot.errorStage, errorStage);
      assert.ok(activity.cleanup instanceof Promise);
      f.owner.transfer({ ...failed, errorStage: 'receive-write', errorName: 'Error' });
      assert.deepEqual(f.owner.getRequest('member'), snapshot);
      assert.equal(f.activities.at(-1), activity);
      await activity.cleanup;
      const next = f.owner.request('member', 'source', () => Promise.resolve(makeSink().value));
      assert.notEqual(next.requestId, request.requestId);
      for (const field of ['errorName', 'errorStage', 'failureStage']) assert.equal(next[field], undefined);
      const fresh = f.reply('member', next);
      await drain();
      const beforeLate = f.owner.getRequest('member');
      f.owner.transfer(failed);
      assert.deepEqual(f.owner.getRequest('member'), beforeLate);
      assert.notEqual(fresh.offer.transferId, offer.transferId);
    });
  }
  await check('session-timeout-does-not-claim-source-or-download-prepare-failure', async () => {
    const f = fixture(production, 'session-timeout', true);
    const request = f.start(() => Promise.resolve(makeSink().value));
    const { offer } = f.reply('member', request);
    await drain();
    f.owner.transfer({ ...offer, memberId: 'member', direction: 'receive', state: 'failed',
      writtenBytes: 0, errorName: 'TimeoutError' });
    const snapshot = f.owner.getRequest('member');
    assert.equal(snapshot.errorName, 'TimeoutError');
    assert.equal(snapshot.failureStage, undefined);
    await f.activities.at(-1).cleanup;
  });
  await check('opening-rejection-after-factory-handoff-cleans-session-barrier', async () => {
    const f = fixture(production, 'handoff-opening-rejection');
    const opening = f.prepareDeferred();
    const request = f.start(opening.prepare);
    assert.equal(f.reply('member', request).admitted, true);
    assert.equal(f.stats.factories, 1);
    opening.reject(domError('NotAllowedError'));
    await drain();
    assert.equal(f.owner.getRequest('member').state, 'failed');
    assert.equal(f.owner.getRequest('member').errorName, 'NotAllowedError');
    assert.equal(f.cleanupErrors.length, 0);
    const next = f.owner.request('member', 'source', () => Promise.resolve(makeSink().value));
    assert.equal(f.reply('member', next).admitted, true);
  });
  for (const handed of [false, true]) {
    await check(`sink-abort-failure-${handed ? 'after' : 'before'}-handoff-seals-admission`, async () => {
      const f = fixture(production, `abort-failure-${handed}`);
      const failure = domError('AbortCleanupError');
      const sink = makeSink(failure);
      const request = f.start(() => Promise.resolve(sink.value));
      if (handed) { assert.equal(f.reply('member', request).admitted, true); await drain(); }
      const cleanup = f.owner.cancelRequest('member', request.requestId);
      await assert.rejects(cleanup, (error) => error === failure);
      await drain();
      assert.equal(sink.stats.abortCalls, 1);
      assert.equal(f.cleanupErrors.length, 1);
      assert.equal(f.cleanupErrors[0].name, 'AbortCleanupError');
      assert.throws(() => f.owner.request('member', 'source'), { name: 'InvalidStateError' });
      await assert.rejects(f.owner.dispose(), (error) => error === failure);
    });
  }
  await check('accept-error-and-prepared-sink-cleanup-error-remain-distinct', async () => {
    const f = fixture(production, 'accept-and-abort-dual-failure');
    const cleanupFailure = domError('AbortCleanupError');
    const sink = makeSink(cleanupFailure);
    f.faults.budget = true;
    let acceptance;
    f.onChanged = (snapshot) => {
      if (snapshot.state === 'offered') {
        acceptance = f.owner.accept('member', snapshot.requestId);
        void acceptance.catch(() => {});
      }
    };
    const request = f.start(() => Promise.resolve(sink.value));
    assert.equal(f.reply('member', request).admitted, true);
    await assert.rejects(acceptance, (error) => error instanceof AggregateError
      && error.errors[0].name === 'FileBudgetError' && error.errors[1] === cleanupFailure
      && error.cause === error.errors[0]);
    assert.equal(f.owner.getRequest('member').errorName, 'FileBudgetError');
    assert.equal(f.cleanupErrors[0].name, 'AbortCleanupError');
    assert.equal(sink.stats.abortCalls, 1);
  });
  await check('sink-abort-reentrant-cancel-returns-original-cleanup-promise', async () => {
    const f = fixture(production, 'abort-reentrant-cancel');
    const sink = makeSink();
    let request, nested;
    sink.value.abort = async () => {
      sink.stats.abortCalls++;
      nested = f.owner.cancelRequest('member', request.requestId);
    };
    request = f.start(() => Promise.resolve(sink.value));
    const cleanup = f.owner.cancelRequest('member', request.requestId);
    await cleanup;
    assert.equal(nested, cleanup);
    assert.equal(sink.stats.abortCalls, 1);
  });
  await check('aggregate-opening-cleanup-failure-preserves-both-errors', async () => {
    const f = fixture(production, 'aggregate-opening-cleanup');
    const original = domError('NotAllowedError');
    const cleanup = domError('AbortCleanupError');
    const aggregate = new AggregateError([original, cleanup], 'injected dual failure', { cause: original });
    f.start(() => Promise.reject(aggregate));
    await drain();
    assert.equal(f.owner.getRequest('member').errorName, 'AggregateError');
    assert.equal(f.cleanupErrors[0].name, 'AggregateError');
    await assert.rejects(f.owner.dispose(), (error) => error === aggregate && error.errors[0] === original && error.errors[1] === cleanup);
    assert.throws(() => f.owner.request('member', 'source'), { name: 'InvalidStateError' });
  });
  await check('remove-member-then-root-dispose-awaits-late-prepared-sink', async () => {
    const f = fixture(production, 'removed-owner-late-sink');
    const opening = f.prepareDeferred();
    f.start(opening.prepare);
    const removed = f.owner.removeMember('member');
    const disposal = f.owner.dispose();
    let settled = false;
    void disposal.then(() => { settled = true; });
    await drain();
    assert.equal(settled, false);
    assert.equal(f.owner.records().length, 0);
    opening.resolve(opening.sink.value);
    await Promise.all([removed, disposal]);
    assert.equal(opening.sink.stats.abortCalls, 1);
  });
  await check('remove-member-waits-closing-record-after-request-cleanup-rejects', async () => {
    const f = fixture(production, 'member-combined-barrier');
    const first = f.introduce();
    const closing = deferred();
    f.faults.cancelGate = { transferId: first.transferId, promise: closing.promise };
    const recordCleanup = f.owner.closeReceivedSource('member', first.sourceId);
    f.introduce('member', 'other-source');
    const failedSink = makeSink(domError('AbortCleanupError'));
    f.owner.request('member', 'other-source', () => Promise.resolve(failedSink.value));
    let settled = false;
    const removed = f.owner.removeMember('member');
    void removed.then(() => { settled = true; }, () => { settled = true; });
    await drain();
    const held = { settled, abortCalls: failedSink.stats.abortCalls };
    closing.resolve();
    await recordCleanup;
    await assert.rejects(removed, { name: 'AbortCleanupError' });
    assert.deepEqual(held, { settled: false, abortCalls: 1 });
  });
  await check('manual-request-and-explicit-accept-factory-remain-compatible', async () => {
    const f = fixture(production, 'manual-request-accept');
    const sink = makeSink();
    const request = f.start();
    assert.equal(f.reply('member', request).admitted, true);
    assert.equal(f.owner.getRequest('member').state, 'offered');
    assert.equal(f.stats.factories, 0);
    await f.owner.accept('member', request.requestId, () => Promise.resolve(sink.value));
    assert.equal(f.owner.getRequest('member').state, 'transferring');
    assert.equal(f.stats.factories, 1);
    await f.owner.cancelRequest('member', request.requestId);
    assert.equal(sink.stats.abortCalls, 1);
  });
  await check('controlled-delete-only-variant-reproduces-closed-source-revival', async () => {
    const condition = 'slot.sourceId !== offer.sourceId || slot.closed';
    assert.ok(source.includes(condition), 'Closed-slot diagnosis anchor changed');
    const oldSource = source.replace(condition, 'slot.sourceId !== offer.sourceId || false');
    const old = await compile(oldSource, 'delete-only-record-close');
    const f = fixture(old, 'delete-only-record-close');
    const first = f.introduce();
    await f.owner.closeReceivedSource('member', first.sourceId);
    const replayAdmitted = f.owner.offered('member', { ...first, transferId: randomUUID() });
    assert.equal(replayAdmitted, true);
    report.variants.push({ name: 'delete-only-record-close', sha256: hash(oldSource), result: { replayAdmitted } });
  });
  await check('cleanup-capacity-gate-permits-existing-matching-offer-and-reject', async () => {
    assert.deepEqual(await gateOutcome(production, 'cleanup-capacity-fixed'), { offerAdmitted: true, rejectProcessed: true });
  });
  await check('root-dispose-is-the-same-promise-during-abort-listener-reentry', async () => {
    assert.deepEqual(await disposalOutcome(production, 'dispose-reentry-fixed'), { samePromise: true });
  });
  await check('controlled-pre-fix-capacity-variant-reproduces-dropped-replies', async () => {
    const from = '(starting && cleanups.size >= FILE_DISPATCH_PEERS_MAX)';
    assert.equal(source.includes(from), true, 'Capacity diagnosis anchor changed');
    const oldSource = source.replace(from, 'cleanups.size >= FILE_DISPATCH_PEERS_MAX');
    const old = await compile(oldSource, 'pre-fix-capacity');
    const result = await gateOutcome(old, 'cleanup-capacity-pre-fix');
    assert.deepEqual(result, { offerAdmitted: false, rejectProcessed: false });
    report.variants.push({ name: 'pre-fix-capacity', sha256: hash(oldSource), result });
  });
  await check('controlled-pre-fix-dispose-variant-reproduces-different-root-promises', async () => {
    const start = source.indexOf('  function dispose(): Promise<void> {');
    const end = source.indexOf('\n  return { dispatch, control, offered', start);
    assert.ok(start >= 0 && end > start, 'Disposal diagnosis anchors changed');
    const oldDispose = `  function dispose(): Promise<void> {
    if (disposal) return disposal;
    disposed = true;
    const currentCleanups = Array.from(peers, ([memberId, owner]) => owner.request
      ? cancelRequest(memberId, owner.request.snapshot.requestId) : Promise.resolve());
    peers.clear(); received.clear();
    disposal = Promise.allSettled([...currentCleanups, ...cleanups.keys(), dispatch.dispose(), cleanupFailure]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    });
    void disposal.catch(() => {});
    return disposal;
  }`;
    const oldSource = source.slice(0, start) + oldDispose + source.slice(end);
    const old = await compile(oldSource, 'pre-fix-dispose');
    const result = await disposalOutcome(old, 'dispose-reentry-pre-fix');
    assert.deepEqual(result, { samePromise: false });
    report.variants.push({ name: 'pre-fix-dispose', sha256: hash(oldSource), result });
  });
} catch (error) {
  failure = error;
} finally {
  globalThis.setTimeout = nativeSetTimeout;
  globalThis.clearTimeout = nativeClearTimeout;
  report.pendingRequestTimers = timers.size;
  report.passed = !failure && report.results.every((result) => result.passed) && timers.size === 0;
  await writeFile(resolve(out, 'lifecycle.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ passed: report.passed, checks: report.results.length, fixtures: report.fixtures.length,
  variants: report.variants, pendingRequestTimers: report.pendingRequestTimers, report: resolve(out, 'lifecycle.json') }, null, 2));
if (failure) { console.error(failure); process.exitCode = 1; }
