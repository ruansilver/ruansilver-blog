import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SAMPLER_LINE_BYTES, TransferProcessSamplerClient, processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';
import { ownedSampleQuality } from './transfer-product-measurement-browser.mjs';

const out = path.resolve('output/transfer-process-sampler-client', `run-${process.pid}`);
await mkdir(out, { recursive: true });
const report = { passed: true, checks: [] };
async function check(name, work) {
  try { await work(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
function fixture(source) {
  return new TransferProcessSamplerClient(spawn(process.execPath, ['-e', source], { stdio: ['pipe', 'pipe', 'pipe'] }));
}
const roots = [await processIdentity(process.pid, 'Node-driver')];
const progress = { phase: 'fixture', boundary: 'tick', atMs: performance.now(), realms: [] };
await check('real-service-single-slot-unbounded-producer-backpressure-and-actual-stop-return', async () => {
  const client = await startTransferProcessSampler(path.join(out, 'normal'), roots);
  try {
    const first = client.request('sample', { progress });
    const rejected = [];
    for (let index = 0; index < 10000; index++) rejected.push(client.request('mark', { progress }).then(() => false, error => error.message === 'sampler-request-capacity'));
    assert.ok((await Promise.all(rejected)).every(Boolean));
    const sample = await first;
    assert.ok(sample.groups['Node-driver'].ownedCount >= 1);
    assert.equal(sample.groups.sampler.ownedCount, 1);
    await client.request('mark', { progress: { ...progress, boundary: 'end' } });
    const stopping = client.stop();
    assert.equal(stopping, client.stop());
    const result = await stopping;
    assert.equal(result.transportComplete, true);
    assert.equal(result.receipt.writerClose, 'completed');
    assert.equal(result.metrics.pendingPeak, 1);
    assert.equal(result.metrics.rejectedRequests, 10000);
    assert.equal(result.exit.code, 0);
    const prepared = JSON.parse((await readFile(path.join(out, 'normal/receipt.jsonl'), 'utf8')).trim());
    assert.equal(prepared.status, 'prepared'); assert.equal(prepared.complete, null);
    report.normal = result;
  } finally { await client.stop(); }
});
await check('real-service-preserves-six-realms-through-mark-sample-and-stop', async () => {
  const client = await startTransferProcessSampler(path.join(out, 'six-realms'), roots);
  const realms = Array.from({ length: 6 }, (_, index) => ({ realmId: `fixture-realm-${index}`, memberId: `fixture-member-${index}`, nowMs: index }));
  try {
    await client.request('mark', { progress: { ...progress, realms } });
    await client.request('sample', { progress: { ...progress, realms } });
    const result = await client.stop();
    assert.equal(result.transportComplete, true);
    assert.equal(result.receipt.samples, 1);
    assert.equal(result.metrics.pendingPeak, 1);
    assert.equal(result.exit.code, 0);
    const events = (await readFile(path.join(out, 'six-realms/events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const recorded = events.filter(event => event.event === 'progress');
    assert.equal(recorded.length, 2);
    for (const event of recorded) assert.deepEqual(event.realms, realms);
    report.sixRealms = { realmCount: realms.length, progressEvents: recorded.length, result };
  } finally { await client.stop(); }
});
await check('real-service-rejects-seventh-realm-before-writing-progress-and-waits', async () => {
  const client = await startTransferProcessSampler(path.join(out, 'seven-realms'), roots);
  try {
    const realms = Array.from({ length: 7 }, (_, index) => ({ realmId: `fixture-realm-${index}` }));
    await assert.rejects(client.request('sample', { progress: { ...progress, realms } }), /sampler-realm-capacity/);
    const result = await client.stop();
    assert.equal(result.transportComplete, false);
    assert.equal(result.exit.code, 1);
    assert.equal(result.failure, 'sampler-realm-capacity');
    const events = (await readFile(path.join(out, 'seven-realms/events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.filter(event => event.event === 'progress').length, 0);
    report.seventhRealm = { realmCount: realms.length, progressEvents: 0, result };
  } finally { await client.stop(); }
});
await check('zero-samples-cannot-certify-measurement', async () => {
  const client = await startTransferProcessSampler(path.join(out, 'zero'), roots);
  const result = await client.stop();
  assert.equal(result.receipt.samples, 0); assert.equal(result.complete, false);
});
await check('oversized-request-is-rejected-before-write-without-consuming-sequence', async () => {
  const client = await startTransferProcessSampler(path.join(out, 'request-cap'), roots);
  try {
    await assert.rejects(client.request('mark', { progress: { ...progress, huge: 'x'.repeat(SAMPLER_LINE_BYTES) } }), /request-line-capacity/);
    assert.equal(client.sequence, 1);
    await client.request('sample', { progress });
    assert.equal((await client.stop()).transportComplete, true);
  } finally { await client.stop(); }
});
await check('unterminated-oversized-response-fails-with-bounded-buffer-and-wait', async () => {
  const client = fixture(`process.stdin.once('data', () => process.stdout.write('x'.repeat(65537))); process.stdin.on('end', () => process.exit(0));`);
  await assert.rejects(client.request('sample'), /response-line-capacity/);
  const result = await client.stop();
  assert.equal(result.complete, false); assert.ok(result.metrics.responseBytesPeak <= SAMPLER_LINE_BYTES);
});
await check('unsolicited-second-response-fails-instead-of-queuing', async () => {
  const client = fixture(`process.stdin.once('data', () => process.stdout.write('{"id":1,"ok":true,"result":{}}\\n{"id":1,"ok":true,"result":{}}\\n'.replaceAll('\\\\n','\\n'))); process.stdin.on('end', () => process.exit(0));`);
  await client.request('sample');
  const result = await client.stop();
  assert.match(result.failure, /unsolicited-response/); assert.equal(result.complete, false);
});
await check('child-exit-before-response-retains-exact-exit', async () => {
  const client = fixture(`process.stdin.once('data', () => process.exit(7));`);
  await assert.rejects(client.request('sample'), /(?:exited|ended)-before-response/);
  const result = await client.stop();
  assert.equal(result.exit.code, 7); assert.equal(result.complete, false);
});
await check('service-rejects-unbounded-input-line-and-exits', async () => {
  const child = spawn('python3', ['scripts/verify/transfer-process-sampler-service.py'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let bytes = 0;
  child.stdout.on('data', value => { bytes += value.length; });
  child.stderr.resume();
  const exited = new Promise(resolve => child.once('close', resolve));
  child.stdin.on('error', () => {});
  child.stdin.end('x'.repeat(SAMPLER_LINE_BYTES + 1));
  assert.equal(await exited, 1); assert.ok(bytes <= SAMPLER_LINE_BYTES);
});
for (const failure of ['write', 'close']) {
  await check(`service-${failure}-failure-propagates-original-failure-and-waits`, async () => {
    const source = `import importlib.util,sys\nsys.dont_write_bytecode=True\nspec=importlib.util.spec_from_file_location('service','scripts/verify/transfer-process-sampler-service.py')\nm=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\ndef factory(*args):\n s=m.module.Sampler(*args)\n def fail(*args): raise OSError('fixture disk failure')\n s.writer.${failure === 'write' ? 'write' : 'close'}=fail\n return s\nsys.exit(m.serve(sys.stdin.buffer,sys.stdout.buffer,factory))\n`;
    const client = new TransferProcessSamplerClient(spawn('python3', ['-c', source], { stdio: ['pipe', 'pipe', 'pipe'] }));
    await client.request('init', { outputRoot: path.join(out, failure), roots });
    if (failure === 'write') await assert.rejects(client.request('sample', { progress }), /sampler-write/);
    else await client.request('sample', { progress });
    const result = await client.stop();
    assert.equal(result.complete, false); assert.match(result.failure, /sampler-write/); assert.equal(result.exit.code, 1);
  });
}
await check('invalid-root-start-failure-closes-service-before-rethrow', async () => {
  await assert.rejects(startTransferProcessSampler(path.join(out, 'bad-root'), [{ ...roots[0], startTicks: '0' }]), error => {
    assert.equal(error.sampler.exit.code, 1); assert.equal(error.sampler.complete, false);
    return /root-identity-mismatch/.test(error.message);
  });
});
await check('stdout-ended-before-response-does-not-hang-the-owner', async () => {
  const client = fixture(`process.stdin.once('data', () => process.stdout.end()); process.stdin.on('end', () => process.exit(0));`);
  let settled = false;
  const pending = client.request('sample').then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 200));
  const settledBeforeGuard = settled;
  if (!settled) client.fail(new Error('fixture-hang-guard'));
  await pending;
  await client.stop();
  assert.equal(settledBeforeGuard, true);
});
await check('stop-during-request-drains-single-slot-and-refuses-new-producers', async () => {
  const client = await startTransferProcessSampler(path.join(out, 'stop-inflight'), roots);
  const sampling = client.request('sample', { progress });
  const stopping = client.stop();
  await assert.rejects(client.request('mark', { progress }));
  await sampling;
  const result = await stopping;
  assert.equal(result.receipt?.status, 'completed');
  assert.equal(result.exit.code, 0);
});
await check('raw-incomplete-receipt-remains-incomplete-after-protocol-close', async () => {
  const client = fixture(`let n=0; process.stdin.on('data', () => { n++; process.stdout.write(JSON.stringify({id:n,ok:true,result:{complete:false,status:'completed',writerClose:'completed',samples:1,incompleteSamples:1}})+'\\n'); }); process.stdin.on('end',()=>process.exit(0));`);
  const result = await client.stop();
  assert.equal(result.complete, false);
  assert.equal(result.receipt.incompleteSamples, 1);
});
await check('phase-sampling-failure-waits-for-owned-work-before-return', async () => {
  const source = await readFile('scripts/verify/transfer-product-measurement-browser.mjs', 'utf8');
  const start = source.indexOf('  async function runPhase('), end = source.indexOf('\n  async function runCalibration(', start);
  let captures = 0, release, workDone = false, returned = false;
  const work = new Promise(resolve => { release = resolve; });
  const run = new Function('report', 'progress', 'wait', 'let phase, sampleId = "fixture"; ' + source.slice(start, end) + '; return runPhase;')(
    { phases: [], scheduling: { ticks: 0, lateCycles: 0, missedCycles: 0, maxLatenessMs: 0 } }, async () => { if (++captures === 2) throw new Error('sampling-fixture-failed'); }, milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  const result = run('fixture', async () => { await work; workDone = true; }).catch(error => { returned = true; return error; });
  await new Promise(resolve => setTimeout(resolve, 20));
  const returnedBeforeWork = returned;
  release();
  const error = await result;
  assert.equal(returnedBeforeWork, false); assert.equal(workDone, true); assert.match(error.message, /sampling-fixture-failed/);
});
await check('page-heap-sampling-keeps-four-scalars-and-reuses-the-target-session', async () => {
  const source = await readFile('scripts/verify/transfer-product-measurement-browser.mjs', 'utf8');
  const start = source.indexOf('  async function progress('), end = source.indexOf('\n  async function runPhase(', start);
  const heapUsage = { usedSize: 10, totalSize: 20, embedderHeapUsedSize: 3, backingStorageSize: 4, ignored: { retained: true } };
  let reads = 0, captured;
  const pages = [{ evaluate: async () => ({ realm: { realmId: 'fixture-realm' }, value: {
    exact: true, counts: {}, state: { valid: true, retainedDirections: 0,
      fileAcks: { current: [], counts: {} }, textAcks: { counts: {} } } } }) }];
  const heapSessions = [{ isolateId: 'fixture-isolate', session: { send: async method => {
    assert.equal(method, 'Runtime.getHeapUsage'); reads++; return heapUsage;
  } } }];
  const report = { heapMeasurement: { reads: 0 }, phases: [] };
  const sampler = { request: async (operation, payload) => { assert.equal(operation, 'mark'); captured = payload; return {}; } };
  const progress = new Function('assert', 'pages', 'heapSessions', 'report', 'sampler',
    'const delayCase = false; let phase = "fixture", sampleId = null; ' + source.slice(start, end) + '; return progress;')(
    assert, pages, heapSessions, report, sampler);
  for (let index = 0; index < 10; index++) await progress('tick');
  assert.equal(reads, 10); assert.equal(report.heapMeasurement.reads, 10);
  const actual = captured.progress.realms[0].heapUsage;
  assert.deepEqual(Object.keys(actual), ['isolateId', 'startedAtMs', 'finishedAtMs', 'usedSize', 'totalSize', 'embedderHeapUsedSize', 'backingStorageSize']);
  assert.equal(actual.isolateId, 'fixture-isolate'); assert.ok(actual.finishedAtMs >= actual.startedAtMs);
  for (const key of ['usedSize', 'totalSize', 'embedderHeapUsedSize', 'backingStorageSize']) assert.equal(actual[key], heapUsage[key]);
  for (const invalid of [undefined, NaN, Infinity, -1]) {
    heapUsage.usedSize = invalid;
    await assert.rejects(progress('tick'), /four finite nonnegative byte scalars/);
  }
  heapSessions.length = 0;
  await progress('tick');
  assert.equal(captured.progress.realms[0].heapUsage, null); assert.equal(report.heapMeasurement.reads, 10);
});
await check('owned-memory-gaps-remain-incomplete-even-with-all-process-roles-present', () => {
  const summary = { total: { ownedCount: 20, missingMemoryCount: 20, missingCpuCount: 0, missingIoCount: 0 }, complete: false, errors: { permission: 20 } };
  const quality = ownedSampleQuality(summary);
  assert.equal(quality.ownedMetricsComplete, false); assert.equal(quality.memoryMissing, 20);
  summary.total.missingMemoryCount = 0;
  assert.equal(ownedSampleQuality(summary).ownedMetricsComplete, true);
  assert.equal(ownedSampleQuality(summary).rawComplete, false);
});
await check('stdout-ending-between-requests-cannot-leave-stop-pending', async () => {
  const client = fixture(`process.stdin.once('data', () => { process.stdout.end(JSON.stringify({id:1,ok:true,result:{}})+'\\n'); }); process.stdin.on('end',()=>process.exit(0));`);
  await client.request('sample');
  await new Promise(resolve => setTimeout(resolve, 50));
  let settled = false;
  const stopping = client.stop().then(result => { settled = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 200));
  const settledBeforeGuard = settled;
  if (!settled) client.fail(new Error('fixture-between-request-hang-guard'));
  const result = await stopping;
  assert.equal(settledBeforeGuard, true); assert.equal(result.transportComplete, false);
});
await check('browser-identity-read-failure-retains-unknown-and-preserves-profile', async () => {
  const source = await readFile('scripts/verify/transfer-product-measurement-browser.mjs', 'utf8');
  const start = source.indexOf('    async function cleanup('), end = source.indexOf('\n    if (sampler) await cleanup', start);
  const postStart = source.indexOf('    const browserRoot = report.resources.browserRoot;', end);
  const postEnd = source.indexOf('    report.pageErrors = pageErrors;', postStart);
  let removed = false;
  const report = { resources: { cleanupFailures: [], browserRoot: { pid: 1, startTicks: '1' }, profile: '/fixture', browserTreeExited: true } };
  const run = new Function('report', 'processIdentity', 'rm', 'return (async () => {' + source.slice(start, end) + source.slice(postStart, postEnd) + '})();');
  await run(report, async () => { throw new Error('EACCES-fixture'); }, async () => { removed = true; });
  assert.equal(report.resources.browserRootExited, null); assert.equal(removed, false);
  assert.equal(report.resources.cleanupFailures.length, 1);
});
await check('single-slot-includes-pending-write-callback-after-response', async () => {
  const client = fixture(`process.stdin.on('data', bytes => { const request=JSON.parse(bytes); process.stdout.write(JSON.stringify({id:request.id,ok:true,result:{status:'completed',writerClose:'completed',samples:1,complete:true}})+'\\n'); }); process.stdin.on('end',()=>process.exit(0));`);
  const write = client.child.stdin.write.bind(client.child.stdin);
  let release, delayFirst = true;
  client.child.stdin.write = (line, callback) => write(line, error => {
    if (delayFirst) { delayFirst = false; release = () => callback(error); } else callback(error);
  });
  const first = client.request('sample');
  while (!release || client.pending) await new Promise(resolve => setTimeout(resolve, 5));
  const rejected = await client.request('mark').then(() => false, error => /request-capacity/.test(error.message));
  release();
  await first;
  await client.stop();
  assert.equal(rejected, true);
});
await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
