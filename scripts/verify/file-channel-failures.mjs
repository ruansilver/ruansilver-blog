import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Fault injection proves classification, not a diagnosis of a user's browser.
export async function verifyFileChannelFailures() {
  const compiled = await build({ stdin: { contents: `
    export { createFileSession } from './src/lib/transfer/file-session.ts';
    export { fileResources, FILE_PAGE_PAYLOAD_BYTES_MAX } from './src/lib/transfer/file-resources.ts';`,
  resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'node' });
  const { createFileSession, fileResources, FILE_PAGE_PAYLOAD_BYTES_MAX } = await import(
    `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
  const results = [], id = '12345678-1234-4234-8234-123456789abc';
  const check = async (name, work) => {
    const before = fileResources.usedBytes;
    await work(); assert.equal(fileResources.usedBytes, before, 'All successful cleanup must release its reservation');
    results.push({ name, passed: true, method: 'production-session-with-injected-channel-and-clock' });
    console.log(`PASS ${name}`);
  };
  class Channel extends EventTarget {
    readyState = 'open'; bufferedAmount = 0; sent = [];
    send(data) { this.sent.push(data); }
    close() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed'; this.dispatchEvent(new Event('close'));
    }
    receive(frame) {
      this.dispatchEvent(new MessageEvent('message', { data: typeof frame === 'string' || frame instanceof ArrayBuffer ? frame : JSON.stringify(frame) }));
    }
  }
  function setup({ version = 4, limit = 65536, channel = new Channel() } = {}) {
    const capabilities = [], transfers = [], errors = [];
    const owner = createFileSession('peer', channel, () => limit, {
      capability: (ready, reason) => capabilities.push({ ready, ...(reason ? { reason } : {}) }),
      transfer: (event) => transfers.push(event), cleanupError: (event) => errors.push(event),
    }, version === 4 ? { version: 4, control() {}, offered: () => true } : undefined);
    const hello = () => channel.receive(version === 4 ? { version: 4, type: 'file-hello', generation: id } : { version: 3, type: 'file-hello' });
    return { owner, channel, capabilities, transfers, errors, hello };
  }
  const failures = (s) => s.capabilities.filter(({ ready }) => !ready);
  async function stopped(s, reason) {
    assert.equal(s.owner.ready, false);
    assert.equal(s.channel.readyState, 'closed');
    assert.deepEqual(failures(s), [{ ready: false, reason }]);
    // Late events and disposal must neither replace the first cause nor publish again.
    s.channel.receive('{'); s.channel.dispatchEvent(new Event('error')); s.owner.disconnect();
    await s.owner.dispose();
    assert.deepEqual(failures(s), [{ ready: false, reason }]);
  }
  await check('channel-close-has-local-cause-and-is-idempotent', async () => {
    const s = setup(); s.hello(); s.channel.close(); await stopped(s, 'channel-closed');
  });
  await check('channel-error-keeps-first-cause-through-close', async () => {
    const s = setup(); s.hello(); s.channel.dispatchEvent(new Event('error')); await stopped(s, 'channel-error');
  });
  await check('interrupted-attempt-retains-cause-before-capability-and-never-relabels-old-result', async () => {
    const s = setup({ version: 3 }); s.hello();
    const oldId = s.owner.offer(new File([], 'first.bin'));
    s.channel.receive({ version: 3, type: 'file-cancel', transferId: oldId, reason: 'failed' });
    await s.owner.cancel(oldId);
    const old = s.transfers.at(-1);
    const nextId = s.owner.offer(new File([], 'second.bin'));
    s.channel.dispatchEvent(new Event('error'));
    const event = s.transfers.at(-1);
    assert.equal(event.transferId, nextId); assert.equal(event.state, 'failed');
    assert.equal(event.channelReason, 'channel-error');
    assert.equal(old.channelReason, undefined);
    assert.equal(s.transfers.filter(event => event.transferId === oldId && event.state === 'failed').length, 1);
    await stopped(s, 'channel-error');
  });
  await check('RTC-disconnect-reports-interruption-without-version-guess', async () => {
    const s = setup(); s.hello(); s.owner.disconnect(); await stopped(s, 'connection-interrupted');
  });
  await check('handshake-timeout-is-distinct-and-clears-timer', async () => {
    const nativeSet = globalThis.setTimeout, nativeClear = globalThis.clearTimeout, timers = new Map();
    let nextId = 1, s;
    globalThis.setTimeout = (callback, delay) => { const id = nextId++; timers.set(id, { callback, delay }); return id; };
    globalThis.clearTimeout = (id) => { timers.delete(id); };
    try {
      s = setup(); assert.equal(s.owner.ready, false); assert.equal(timers.size, 1);
      const [timerId, timer] = [...timers][0]; assert.equal(timer.delay, 10000);
      timers.delete(timerId); timer.callback(); await stopped(s, 'handshake-timeout');
      assert.equal(timers.size, 0);
    } finally { await s?.owner.dispose(); globalThis.setTimeout = nativeSet; globalThis.clearTimeout = nativeClear; }
  });
  await check('known-valid-hello-version-mismatch-only', async () => {
    for (const [version, frame] of [
      [4, { version: 2, type: 'file-hello' }], [4, { version: 3, type: 'file-hello' }],
      [3, { version: 2, type: 'file-hello' }], [3, { version: 4, type: 'file-hello', generation: id }],
    ]) {
      const s = setup({ version }); s.channel.receive(frame); await stopped(s, 'version-mismatch');
      assert.equal(s.transfers.length, 0);
    }
  });
  await check('malformed-unknown-and-oversized-frames-are-not-proven-mixed-versions', async () => {
    for (const [version, frame] of [
      [4, '{'], [4, []], [4, { version: 3, type: 'file-hello', extra: true }],
      [4, { version: 2, type: 'file-hello', extra: true }], [4, { version: 5, type: 'file-hello' }],
      [4, { version: '3', type: 'file-hello' }], [3, { version: 4, type: 'file-hello', generation: 'bad' }],
      [4, { version: 4, type: 'file-hello' }], [4, { version: 3, type: 'unknown' }],
      [4, ' '.repeat(2049)], [4, new ArrayBuffer(1)],
    ]) {
      const s = setup({ version }); s.channel.receive(frame); await stopped(s, 'invalid-frame');
    }
  });
  await check('control-resource-budget-failure-is-not-protocol-mismatch', async () => {
    const reservation = fileResources.reserve(FILE_PAGE_PAYLOAD_BYTES_MAX); assert.ok(reservation);
    try { await stopped(setup(), 'resource-busy'); } finally { reservation.release(); }
  });
  await check('unavailable-frame-limit-and-send-failure-keep-conservative-reason', async () => {
    await stopped(setup({ limit: 1 }), 'channel-unavailable');
    const channel = new Channel(); channel.send = () => { throw new DOMException('private fixture detail', 'NetworkError'); };
    const s = setup({ channel }); await stopped(s, 'channel-unavailable');
    assert.equal(JSON.stringify(s.capabilities).includes('private fixture detail'), false);
  });
  await check('ready-dispose-and-replacement-do-not-publish-false-faults', async () => {
    const old = setup(); old.hello(); assert.deepEqual(old.capabilities, [{ ready: true }]);
    await old.owner.dispose();
    const current = setup(); current.hello();
    old.channel.receive('{'); old.channel.dispatchEvent(new Event('error'));
    assert.deepEqual(old.capabilities, [{ ready: true }]);
    assert.deepEqual(current.capabilities, [{ ready: true }]); assert.equal(current.owner.ready, true);
    await current.owner.dispose(); assert.deepEqual(current.capabilities, [{ ready: true }]);
  });
  await check('remote-failed-cancel-does-not-invent-download-or-channel-cause', async () => {
    const s = setup({ version: 3 }); s.hello();
    const transferId = s.owner.offer(new File([], 'fixture.bin'));
    s.channel.receive({ version: 3, type: 'file-cancel', transferId, reason: 'failed' });
    const event = s.transfers.at(-1);
    assert.equal(event.state, 'failed'); assert.equal(event.errorStage, undefined); assert.equal(event.errorName, undefined);
    assert.equal(event.channelReason, undefined);
    assert.deepEqual(failures(s), []); assert.equal(s.owner.ready, true);
    await s.owner.dispose();
  });
  return results;
}

if (process.argv.includes('--direct')) {
  try { console.log(JSON.stringify(await verifyFileChannelFailures())); }
  catch (error) { console.error(error); process.exitCode = 1; }
}
