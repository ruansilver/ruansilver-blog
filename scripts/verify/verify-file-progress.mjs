import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const output = `output/s015-file-progress/run-${process.pid}`;
const compiled = await build({ entryPoints: ['src/lib/transfer/file-progress.ts'],
  bundle: true, write: false, format: 'esm', platform: 'node' });
const { sampleFileProgress } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const report = { method: 'production pure progress sampler with deterministic written-byte and monotonic-time inputs; no browser, transport or file I/O',
  checks: [], samples: [], failures: [] };
let stage = 'start';
const sample = (previous, transferId, writtenBytes, phase, atMs) => {
  const next = sampleFileProgress(previous, transferId, writtenBytes, phase, atMs);
  report.samples.push({ transferId, writtenBytes, phase, atMs, sample: { ...next } });
  return next;
};
async function check(id, work) {
  stage = id;
  await work();
  report.checks.push(id);
  console.log(`PASS ${id}`);
}
try {
  await check('first-transfer-event-establishes-a-byte-time-baseline', () => {
    const value = sample(undefined, 'attempt-a', 8192, 'transferring', 100);
    assert.equal(value.transferId, 'attempt-a');
    assert.equal(value.writtenBytes, 8192);
    assert.equal(value.atMs, 100);
    assert.equal(value.transferring, true);
    assert.equal(value.speedBytesPerSecond, undefined);
  });
  await check('speed-uses-confirmed-byte-delta-and-elapsed-milliseconds', () => {
    const first = sample(undefined, 'attempt-a', 8192, 'transferring', 100);
    const second = sample(first, 'attempt-a', 12288, 'transferring', 350);
    assert.equal(second.speedBytesPerSecond, 16384);
    assert.equal(second.writtenBytes, 12288);
    assert.equal(second.atMs, 350);
    const third = sample(second, 'attempt-a', 45056, 'transferring', 1350);
    assert.equal(third.speedBytesPerSecond, 32768);
  });
  await check('duplicate-ack-keeps-the-last-real-byte-time-sample', () => {
    const first = sample(undefined, 'attempt-a', 0, 'transferring', 0);
    const second = sample(first, 'attempt-a', 1024, 'transferring', 250);
    const duplicate = sample(second, 'attempt-a', 1024, 'transferring', 750);
    assert.deepEqual(duplicate, second);
    const next = sample(duplicate, 'attempt-a', 2048, 'transferring', 1250);
    assert.equal(next.speedBytesPerSecond, 1024);
  });
  await check('non-advancing-clock-does-not-discard-unmeasured-bytes', () => {
    const first = sample(undefined, 'attempt-a', 100, 'transferring', 1000);
    const stalled = sample(first, 'attempt-a', 200, 'transferring', 1000);
    const backwards = sample(stalled, 'attempt-a', 300, 'transferring', 999);
    assert.deepEqual(stalled, first);
    assert.deepEqual(backwards, first);
    const resumed = sample(backwards, 'attempt-a', 600, 'transferring', 1250);
    assert.equal(resumed.speedBytesPerSecond, 2000);
    assert.equal(resumed.writtenBytes, 600);
  });
  await check('offered-and-opening-time-is-not-counted-in-speed', () => {
    const offered = sample(undefined, 'attempt-a', 0, 'offered', 0);
    const opening = sample(offered, 'attempt-a', 0, 'opening', 10000);
    const first = sample(opening, 'attempt-a', 100, 'transferring', 20000);
    assert.equal(offered.transferring, false);
    assert.equal(opening.speedBytesPerSecond, undefined);
    assert.equal(first.speedBytesPerSecond, undefined);
    assert.equal(sample(first, 'attempt-a', 1100, 'transferring', 20250).speedBytesPerSecond, 4000);
  });
  await check('waiting-delivery-and-all-terminal-phases-hide-speed', () => {
    const first = sample(undefined, 'attempt-a', 0, 'transferring', 0);
    const active = sample(first, 'attempt-a', 1000, 'transferring', 250);
    for (const phase of ['waiting', 'offered', 'opening', 'waiting-delivered', 'delivering', 'delivered', 'complete', 'rejected', 'failed', 'cancelled']) {
      const value = sample(active, 'attempt-a', 1000, phase, 500);
      assert.equal(value.transferring, false, phase);
      assert.equal(value.speedBytesPerSecond, undefined, phase);
    }
  });
  await check('return-to-transferring-establishes-a-fresh-phase-baseline', () => {
    let value = sample(undefined, 'attempt-a', 0, 'transferring', 0);
    value = sample(value, 'attempt-a', 1000, 'transferring', 250);
    value = sample(value, 'attempt-a', 1000, 'waiting-delivered', 500);
    value = sample(value, 'attempt-a', 1000, 'transferring', 2500);
    assert.equal(value.speedBytesPerSecond, undefined);
    assert.equal(sample(value, 'attempt-a', 2000, 'transferring', 2750).speedBytesPerSecond, 4000);
  });
  await check('new-transfer-id-isolated-from-retry-and-redownload-history', () => {
    const first = sample(undefined, 'attempt-a', 1000, 'transferring', 0);
    const previous = sample(first, 'attempt-a', 2000, 'transferring', 250);
    const retried = sample(previous, 'attempt-b', 1000, 'transferring', 500);
    assert.equal(retried.transferId, 'attempt-b');
    assert.equal(retried.speedBytesPerSecond, undefined);
    assert.equal(sample(retried, 'attempt-b', 1500, 'transferring', 750).speedBytesPerSecond, 2000);
  });
  await check('byte-counter-regression-resets-instead-of-showing-negative-speed', () => {
    const first = sample(undefined, 'attempt-a', 1000, 'transferring', 0);
    const previous = sample(first, 'attempt-a', 2000, 'transferring', 250);
    const reset = sample(previous, 'attempt-a', 100, 'transferring', 500);
    assert.equal(reset.speedBytesPerSecond, undefined);
    assert.equal(reset.writtenBytes, 100);
    assert.equal(reset.atMs, 500);
    assert.equal(sample(reset, 'attempt-a', 1100, 'transferring', 750).speedBytesPerSecond, 4000);
  });
  await check('zero-byte-file-does-not-invent-throughput', () => {
    let value = sample(undefined, 'empty', 0, 'transferring', 0);
    value = sample(value, 'empty', 0, 'transferring', 1000);
    assert.equal(value.speedBytesPerSecond, undefined);
    value = sample(value, 'empty', 0, 'delivered', 2000);
    assert.equal(value.speedBytesPerSecond, undefined);
    assert.equal(value.writtenBytes, 0);
  });
  await check('two-receivers-have-independent-byte-time-baselines', () => {
    let a = sample(undefined, 'target-a', 0, 'transferring', 0);
    let b = sample(undefined, 'target-b', 0, 'transferring', 100);
    a = sample(a, 'target-a', 2000, 'transferring', 500);
    b = sample(b, 'target-b', 500, 'transferring', 600);
    assert.equal(a.speedBytesPerSecond, 4000);
    assert.equal(b.speedBytesPerSecond, 1000);
    const completed = sample(a, 'target-a', 2000, 'delivered', 750);
    assert.equal(completed.speedBytesPerSecond, undefined);
    assert.equal(sample(b, 'target-b', 1500, 'transferring', 1100).speedBytesPerSecond, 2000);
  });
} catch (error) {
  report.failures.push({ stage, name: error.name, message: error.message, stack: error.stack });
  process.exitCode = 1;
} finally {
  await mkdir(output, { recursive: true });
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ checks: report.checks.length, failures: report.failures, output }));
