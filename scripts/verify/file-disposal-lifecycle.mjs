import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';

// Production owners, with explicit deterministic PC/channel/read/sink gates.
// These checks do not claim native RTC, picker, disk, or total-memory evidence.
export async function verifyFileDisposalLifecycle() {
  const modules = await Promise.all(['file-session', 'rtc-session'].map(async (name) => {
    const compiled = await build({ entryPoints: [`src/lib/transfer/${name}.ts`], bundle: true, write: false, format: 'esm', platform: 'node' });
    return import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
  }));
  const [{ createFileSession }, { createRtcSession }] = modules;
  const results = [];
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  async function until(predicate, label) {
    const deadline = performance.now() + 5000;
    while (!predicate()) { assert.ok(performance.now() < deadline, label); await tick(); }
  }
  const gate = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
  const id = '12345678-1234-4234-8234-123456789abc';
  const offer = { version: 2, type: 'file-offer', transferId: id, name: 'fixture.bin', sizeBytes: 0, mediaType: '', chunkBytes: 16356 };
  function observe(promise) {
    const state = { settled: false, error: null };
    state.done = promise.then(() => { state.settled = true; }, (error) => { state.settled = true; state.error = error; });
    return state;
  }
  class Channel extends EventTarget {
    constructor(label = 'transfer-file-v1') { super(); this.label = this.protocol = label; }
    ordered = true; maxRetransmits = null; maxPacketLifeTime = null;
    readyState = 'open'; bufferedAmount = 0; sent = [];
    send(data) { this.sent.push(data); }
    close() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed'; this.dispatchEvent(new Event('close'));
    }
    receive(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
  }
  function heldFile(held, stats) {
    const file = new File(['x'], 'fixture.bin');
    file.slice = () => ({ async arrayBuffer() {
      stats.started++; await held.promise; stats.finished++; return new Uint8Array([1]).buffer;
    } });
    return file;
  }
  function fileOwner() {
    const channel = new Channel(), events = [], errors = [];
    const owner = createFileSession('peer', channel, () => 65536, {
      transfer: ({ name, ...event }) => events.push(event), cleanupError: (event) => errors.push(event),
    });
    channel.receive({ version: 2, type: 'file-hello' });
    return { owner, channel, events, errors };
  }
  async function check(name, work) {
    try {
      await work(); results.push({ name, passed: true, method: 'production-owners-deterministic-PC-channel-read-sink-gates' });
      console.log(`PASS ${name}`);
    } catch (error) {
      results.push({ name, passed: false, failure: { stage: name, name: error.name, message: error.message } });
      console.log(`FAIL ${name} (${error.name}) ${error.message}`);
    }
  }
  for (const holdRead of [false, true]) await check(`file-dispose-in-abort-reaction-retains-failure-held-read-${holdRead}`, async () => {
    const s = fileOwner(), aborted = gate(), held = gate(), stats = { started: 0, finished: 0 };
    const failure = new Error('original sink abort rejection');
    let disposal, state, aborts = 0;
    try {
      if (holdRead) {
        const transferId = s.owner.offer(heldFile(held, stats));
        s.channel.receive({ version: 2, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 }); await tick();
        await until(() => stats.started === 1, 'Held source read starts');
        assert.equal(stats.started, 1);
      }
      // Register before the production await. Its microtask takes the disposal
      // snapshot after the sink is cleared and before cleanup's outer catch.
      void aborted.promise.catch(() => {
        void Promise.resolve().then(() => { disposal = s.owner.dispose(); state = observe(disposal); });
      });
      s.channel.receive(offer);
      await s.owner.accept(id, async () => ({ abort() { aborts++; return aborted.promise; } }));
      const cleanup = s.owner.cancel(id), result = observe(cleanup);
      assert.equal(s.owner.cancel(id), cleanup);
      await tick(); assert.equal(aborts, 1);
      aborted.reject(failure); await result.done; await tick();
      assert.ok(disposal); assert.equal(s.owner.dispose(), disposal);
      assert.equal(result.error, failure); assert.equal(s.errors.length, 1);
      if (holdRead) { assert.equal(state.settled, false); assert.equal(stats.finished, 0); }
      held.resolve(); await state.done;
      assert.equal(state.error, failure); assert.equal(stats.finished, Number(holdRead));
      assert.equal(s.errors.length, 1); assert.equal(aborts, 1);
    } finally { aborted.resolve(); held.resolve(); await s.owner.dispose().catch(() => {}); }
  });
  await check('file-dispose-waits-for-held-read-after-opposite-cleanup-fails', async () => {
    const s = fileOwner(), held = gate(), stats = { started: 0, finished: 0 };
    const failure = new DOMException('fixture', 'OperationError');
    try {
      const transferId = s.owner.offer(heldFile(held, stats));
      s.channel.receive({ version: 2, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 }); await tick();
      await until(() => stats.started === 1, 'Opposite held source read starts');
      s.channel.receive(offer);
      await s.owner.accept(id, async () => ({ abort: async () => { throw failure; } }));
      const state = observe(s.owner.dispose());
      const sent = s.channel.sent.length, events = s.events.length;
      await tick(); await tick();
      assert.equal(s.errors.length, 1); assert.equal(stats.started, 1); assert.equal(stats.finished, 0);
      assert.equal(state.settled, false);
      held.resolve(); await state.done;
      assert.equal(state.error, failure); assert.equal(stats.finished, 1);
      assert.equal(s.channel.sent.length, sent); assert.equal(s.events.length, events);
    } finally { held.resolve(); await s.owner.dispose().catch(() => {}); }
  });
  await check('file-dispose-waits-for-late-factory-and-sink-abort-after-read-cleanup-fails', async () => {
    const s = fileOwner(), factory = gate(), aborted = gate(), readFailure = gate(); let aborts = 0, reads = 0;
    const failure = new AggregateError([], 'fixture');
    try {
      s.channel.receive(offer);
      const acceptance = observe(s.owner.accept(id, () => factory.promise));
      const file = new File(['x'], 'fixture.bin');
      file.slice = () => ({ arrayBuffer: async () => { reads++; await readFailure.promise; throw failure; } });
      const transferId = s.owner.offer(file);
      s.channel.receive({ version: 2, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 });
      await until(() => reads === 1, 'Faulting source read starts before disposal');
      const state = observe(s.owner.dispose());
      const sent = s.channel.sent.length, events = s.events.length;
      readFailure.resolve();
      await tick(); await tick(); assert.equal(state.settled, false);
      factory.resolve({ abort: async () => { aborts++; await aborted.promise; } });
      await tick(); assert.equal(aborts, 1); assert.equal(state.settled, false);
      aborted.resolve(); await Promise.all([state.done, acceptance.done]);
      assert.equal(state.error, failure); assert.equal(s.errors.length, 1);
      assert.equal(s.channel.sent.length, sent); assert.equal(s.events.length, events);
    } finally {
      factory.resolve({ abort: async () => { aborts++; } }); aborted.resolve(); readFailure.resolve();
      await s.owner.dispose().catch(() => {});
    }
  });
  await check('file-dispose-close-reentry-and-repeat-share-the-same-promise', async () => {
    const s = fileOwner(); let reentrant, aborts = 0;
    try {
      s.channel.receive(offer);
      await s.owner.accept(id, async () => ({ abort: async () => { aborts++; } }));
      s.channel.addEventListener('close', () => { reentrant = s.owner.dispose(); }, { once: true });
      const outer = s.owner.dispose(); await outer;
      assert.equal(outer, reentrant); assert.equal(s.owner.dispose(), outer); assert.equal(aborts, 1);
    } finally { await s.owner.dispose().catch(() => {}); }
  });

  const native = globalThis.RTCPeerConnection;
  class PeerConnection extends EventTarget {
    connectionState = 'connected'; signalingState = 'stable'; sctp = { maxMessageSize: 65536 };
    channels = []; closes = 0; onClose = null;
    constructor() { super(); pcs.push(this); }
    createDataChannel(label) {
      const channel = new Channel(label); this.channels.push(channel);
      if (label === 'transfer-file-v1') queueMicrotask(() => channel.receive({ version: 2, type: 'file-hello' }));
      return channel;
    }
    async createOffer() { return { type: 'offer', sdp: 'fixture' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    close() { this.closes++; this.connectionState = 'closed'; const hook = this.onClose; this.onClose = null; hook?.(); }
  }
  const pcs = [];
  function rtcOwner() {
    const events = [], errors = [], states = [], signals = [];
    const rtc = createRtcSession('a', (target) => { signals.push(target); return true; }, {
      states: (value) => states.push([...value]), text() {}, sent() {},
      file: ({ name, ...event }) => events.push(event), fileCleanupError: (event) => errors.push(event),
    });
    return { rtc, events, errors, states, signals };
  }
  globalThis.RTCPeerConnection = PeerConnection;
  try {
    for (const holdRead of [false, true]) await check(`RTC-dispose-in-abort-reaction-retains-failure-held-read-${holdRead}`, async () => {
      const s = rtcOwner(), aborted = gate(), held = gate(), stats = { started: 0, finished: 0 };
      const failure = new Error('original RTC sink abort rejection');
      let disposal, state, aborts = 0;
      try {
        s.rtc.members([{ memberId: 'a' }, { memberId: 'z-peer' }]); await tick();
        const channel = pcs.at(-1).channels[1];
        if (holdRead) {
          const transferId = s.rtc.files.offer('z-peer', heldFile(held, stats));
          channel.receive({ version: 2, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 }); await tick();
          await until(() => stats.started === 1, 'RTC held source read starts');
          assert.equal(stats.started, 1);
        }
        void aborted.promise.catch(() => {
          void Promise.resolve().then(() => { disposal = s.rtc.dispose(); state = observe(disposal); });
        });
        channel.receive(offer);
        await s.rtc.files.accept('z-peer', id, async () => ({ abort() { aborts++; return aborted.promise; } }));
        const cleanup = s.rtc.files.cancel('z-peer', id), result = observe(cleanup);
        assert.equal(s.rtc.files.cancel('z-peer', id), cleanup);
        await tick(); assert.equal(aborts, 1);
        aborted.reject(failure); await result.done; await tick();
        assert.ok(disposal); assert.equal(s.rtc.dispose(), disposal);
        assert.equal(result.error, failure); assert.equal(s.errors.length, 1);
        if (holdRead) { assert.equal(state.settled, false); assert.equal(stats.finished, 0); }
        held.resolve(); await state.done;
        assert.equal(state.error, failure); assert.equal(stats.finished, Number(holdRead));
        assert.equal(s.errors.length, 1); assert.equal(aborts, 1);
      } finally { aborted.resolve(); held.resolve(); await s.rtc.dispose().catch(() => {}); }
    });
    await check('RTC-retired-late-commit-corrects-terminal-metadata-only-while-root-alive', async () => {
      for (const revokeRoot of [false, true]) {
        const s = rtcOwner(), held = gate(); let committed = false, closeStarted = 0;
        try {
          s.rtc.members([{ memberId: 'a' }, { memberId: 'z-peer' }]); await tick();
          const channel = pcs.at(-1).channels[1]; channel.receive(offer);
          await s.rtc.files.accept('z-peer', id, async () => ({
            get committed() { return committed; }, abort: async () => {},
            close: async () => { closeStarted++; await held.promise; committed = true; return { sizeBytes: 0 }; },
          }));
          channel.receive({ version: 2, type: 'file-end', transferId: id, sizeBytes: 0,
            sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
          await tick(); assert.equal(closeStarted, 1); assert.equal(committed, false);
          s.rtc.members([{ memberId: 'a' }]);
          const events = s.events.length, sent = channel.sent.length;
          assert.equal(s.events.at(-1).state, 'failed'); assert.equal(s.events.at(-1).committed, false);
          const disposal = revokeRoot ? observe(s.rtc.dispose()) : null;
          await tick(); if (disposal) assert.equal(disposal.settled, false);
          held.resolve(); await tick(); await tick();
          if (disposal) await disposal.done;
          assert.equal(committed, true); assert.equal(channel.sent.length, sent);
          assert.equal(s.events.length, events + (revokeRoot ? 0 : 1));
          if (!revokeRoot) { assert.equal(s.events.at(-1).state, 'failed'); assert.equal(s.events.at(-1).committed, true); }
          assert.deepEqual(s.errors, []);
        } finally { held.resolve(); await s.rtc.dispose(); }
      }
    });
    await check('RTC-dispose-waits-for-other-peer-held-read-after-cleanup-fails', async () => {
      const s = rtcOwner(), held = gate(), stats = { started: 0, finished: 0 };
      const failure = new DOMException('fixture', 'OperationError');
      try {
        s.rtc.members([{ memberId: 'a' }, { memberId: 'z-fail' }, { memberId: 'z-held' }]); await tick();
        const [failedPC, heldPC] = pcs.slice(-2);
        failedPC.channels[1].receive(offer);
        await s.rtc.files.accept('z-fail', id, async () => ({ abort: async () => { throw failure; } }));
        const transferId = s.rtc.files.offer('z-held', heldFile(held, stats));
        heldPC.channels[1].receive({ version: 2, type: 'file-accept', transferId, writtenBytes: 0, sendLimitBytes: 1 }); await tick();
        await until(() => stats.started === 1, 'Other peer held source read starts');
        const state = observe(s.rtc.dispose());
        const events = s.events.length, states = s.states.length, signals = s.signals.length;
        const sent = pcs.reduce((n, pc) => n + pc.channels.reduce((n, dc) => n + dc.sent.length, 0), 0);
        await tick(); await tick();
        assert.equal(s.errors.length, 1); assert.equal(stats.started, 1); assert.equal(stats.finished, 0);
        assert.equal(state.settled, false);
        assert.throws(() => s.rtc.files.offer('z-held', new File([], 'fixture.bin')), { name: 'InvalidStateError' });
        held.resolve(); await state.done;
        assert.equal(state.error, failure); assert.equal(stats.finished, 1);
        assert.equal(s.events.length, events); assert.equal(s.states.length, states); assert.equal(s.signals.length, signals);
        assert.equal(pcs.reduce((n, pc) => n + pc.channels.reduce((n, dc) => n + dc.sent.length, 0), 0), sent);
      } finally { held.resolve(); await s.rtc.dispose().catch(() => {}); }
    });
    await check('RTC-dispose-keeps-retired-late-factory-through-historical-cleanup-failure', async () => {
      const s = rtcOwner(), factory = gate(), aborted = gate(); let aborts = 0;
      const failure = new DOMException('fixture', 'OperationError');
      try {
        s.rtc.members([{ memberId: 'a' }, { memberId: 'z-held' }, { memberId: 'z-fail' }]); await tick();
        const [heldPC, failedPC] = pcs.slice(-2);
        heldPC.channels[1].receive(offer);
        const acceptance = observe(s.rtc.files.accept('z-held', id, () => factory.promise));
        s.rtc.members([{ memberId: 'a' }, { memberId: 'z-fail' }]);
        failedPC.channels[1].receive(offer);
        await s.rtc.files.accept('z-fail', id, async () => ({ abort: async () => { throw failure; } }));
        await assert.rejects(s.rtc.files.cancel('z-fail', id), (error) => error === failure);
        // Retire the failed peer too: root must retain its historical error
        // after that cleanup has left the active cleanup Set.
        s.rtc.members([{ memberId: 'a' }]);
        await tick(); await tick();
        assert.deepEqual(s.states.at(-1), []);
        const state = observe(s.rtc.dispose()); const events = s.events.length;
        await tick(); await tick(); assert.equal(state.settled, false);
        factory.resolve({ abort: async () => { aborts++; await aborted.promise; } });
        await tick(); assert.equal(aborts, 1); assert.equal(state.settled, false);
        aborted.resolve(); await Promise.all([state.done, acceptance.done]);
        assert.equal(state.error, failure); assert.equal(s.errors.length, 1); assert.equal(s.events.length, events);
      } finally {
        factory.resolve({ abort: async () => { aborts++; } }); aborted.resolve();
        await s.rtc.dispose().catch(() => {});
      }
    });
    await check('RTC-dispose-native-close-reentry-and-repeat-share-the-same-promise', async () => {
      const s = rtcOwner(); let reentrant;
      try {
        s.rtc.members([{ memberId: 'a' }, { memberId: 'z-peer' }]); await tick();
        const pc = pcs.at(-1);
        pc.onClose = () => { reentrant = s.rtc.dispose(); };
        const outer = s.rtc.dispose(); await outer;
        assert.equal(outer, reentrant); assert.equal(s.rtc.dispose(), outer); assert.equal(pc.closes, 1);
      } finally { await s.rtc.dispose().catch(() => {}); }
    });
  } finally { globalThis.RTCPeerConnection = native; }
  return results;
}

if (process.argv.includes('--direct')) {
  const out = `output/s052-disposal/run-${process.pid}`;
  await mkdir(out, { recursive: true });
  const results = await verifyFileDisposalLifecycle();
  const report = { pid: process.pid, results, passed: results.every(({ passed }) => passed), resources: { nativePCGlobalRestored: true } };
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
  console.log(`REPORT ${out}/report.json`);
  if (!report.passed) process.exitCode = 1;
}
