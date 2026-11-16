import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';

// Served only by verify-file-download. Each job owns its controller and source
// gate. A trusted deliver action stands in for an independently ready source.
export const concurrencyHtml = `<!doctype html><title>Download concurrency verification</title>
<button id="receive">Receive</button><button id="cancel">Cancel selected</button><button id="deliver">Deliver selected</button>
<script type="module">
import * as api from '/module.js';
const owners = new Map(), registrations = new Map();
window.jobs = []; window.entries = []; window.config = {};
window.configure = config => { window.config = config; };
const mark = (job, phase, event) => job.samples.push({ phase, atMs: performance.now(),
 isTrusted: event?.isTrusted, isActive: navigator.userActivation.isActive });
const originalPost = ServiceWorker.prototype.postMessage;
ServiceWorker.prototype.postMessage = function(message, transfer) {
 if (message?.type === 'register') {
  const job = window.jobs.findLast(job => job.name === message.name && !job.token);
  if (job) { job.token = message.token; mark(job, 'register'); }
 }
 return Reflect.apply(originalPost, this, [message, transfer]);
};
document.querySelector('#receive').onclick = async event => {
 const job = { name: window.config.name, phase: 'opening', samples: [], writes: [], sizeBytes: 262145 };
 const index = window.jobs.push(job) - 1, controller = new AbortController();
 let releaseSource, rejectSource, sink;
 const source = new Promise((resolve, reject) => { releaseSource = resolve; rejectSource = reject; });
 void source.catch(() => {});
 const onAbort = () => rejectSource(controller.signal.reason);
 controller.signal.addEventListener('abort', onAbort, { once: true });
 owners.set(index, { controller, releaseSource }); mark(job, 'click', event);
 try {
  mark(job, 'open-call'); sink = await api.openFileDownload(job.name, job.sizeBytes, controller.signal);
  job.phase = 'waiting-source'; mark(job, 'open-ready');
  await source; controller.signal.throwIfAborted(); mark(job, 'source-ready');
  for (let offset = 0; offset < job.sizeBytes;) {
   const bytes = new Uint8Array(Math.min(256 * 1024, job.sizeBytes - offset));
   for (let i = 0; i < bytes.length; i++) bytes[i] = ((offset + i) * 31 + 17) % 256;
   job.writes.push(bytes.length); await sink.write(offset, bytes); offset += bytes.length;
  }
  await sink.close(); job.phase = 'delivered';
 } catch (error) {
  job.error = { name: error.name, message: error.message }; job.phase = 'error'; controller.abort(error);
  try { await sink?.abort(); } catch (error) { job.cleanupError = { name: error.name, message: error.message }; }
 } finally {
  controller.signal.removeEventListener('abort', onAbort);
  job.state = sink?.state; job.writtenBytes = sink?.writtenBytes;
  mark(job, 'terminal'); owners.delete(index);
 }
};
document.querySelector('#cancel').onclick = event => {
 const index = window.config.index; mark(window.jobs[index], 'cancel', event); owners.get(index).controller.abort();
};
document.querySelector('#deliver').onclick = event => {
 const index = window.config.index; mark(window.jobs[index], 'deliver', event); owners.get(index).releaseSource();
};
window.registerPending = async token => {
 const worker = (await navigator.serviceWorker.getRegistration('/transfer/download/')).active;
 const channel = new MessageChannel(), stream = new TransformStream(), writer = stream.writable.getWriter();
 const record = { token: token ?? crypto.randomUUID(), messages: [], registeredAtMs: performance.now(), closed: false };
 window.entries.push(record); registrations.set(record.token, { writer, port: channel.port1, worker });
 void writer.closed.then(() => { record.closed = true; record.closedAtMs = performance.now(); }, error => {
  record.closed = true; record.closedAtMs = performance.now(); record.error = { name: error?.name, message: error?.message };
 });
 let timer;
 const response = new Promise((resolve, reject) => {
  timer = setTimeout(() => reject(new DOMException('Pending registration reply timed out', 'TimeoutError')), 15000);
  channel.port1.onmessage = event => {
   if (event.data.version !== 1 || event.data.token !== record.token) { reject(new Error('Invalid registration reply')); return; }
   record.messages.push(event.data.type); resolve(event.data.type);
  };
 });
 worker.postMessage({ version: 1, type: 'register', token: record.token, name: 'pending.bin', sizeBytes: 1,
  stream: stream.readable }, [stream.readable, channel.port2]);
 try { record.response = await response; return record; }
 finally { clearTimeout(timer); if (!record.response) channel.port1.close(); }
};
window.removePending = async token => {
 const worker = (await navigator.serviceWorker.getRegistration('/transfer/download/')).active;
 worker.postMessage({ version: 1, type: 'remove', token });
};
window.closePendingPorts = () => { for (const entry of registrations.values()) entry.port.close(); registrations.clear(); };
await api.prepareFileDownload(); window.ready = true;
</script>`;

// Appended to the unchanged worker bytes only in this verification mode.
// Delegates to native methods and records their actual completion. These
// observations identify pending registrations separately from response readers.
export const workerObservation = `
const resourceEvents = [], resourceReaders = [], streamTokens = new WeakMap(), portTokens = new WeakMap();
const resourceMark = (type, token, detail = {}) => resourceEvents.push({ type, token, atMs: performance.now(), ...detail });
self.addEventListener('message', event => {
 const message = event.data;
 if (message?.type === 'register') {
  if (event.ports[0]) portTokens.set(event.ports[0], message.token);
  if (message.stream instanceof ReadableStream) streamTokens.set(message.stream, message.token);
  resourceMark('registration-observed', message.token, { accepted: pending.has(message.token), ownerId: event.source?.id });
 } else if (message?.type === 'remove') resourceMark('remove-observed', message.token, { ownerId: event.source?.id });
});
const nativePortClose = MessagePort.prototype.close;
MessagePort.prototype.close = function() {
 const token = portTokens.get(this); if (token) resourceMark('worker-port-close', token);
 return Reflect.apply(nativePortClose, this, []);
};
const nativeStreamCancel = ReadableStream.prototype.cancel;
ReadableStream.prototype.cancel = function(reason) {
 const token = streamTokens.get(this), result = Reflect.apply(nativeStreamCancel, this, [reason]);
 if (token) {
  resourceMark('pending-cancel-start', token);
  void result.then(() => resourceMark('pending-cancel-settled', token), error => resourceMark('pending-cancel-error', token, { name: error?.name }));
 }
 return result;
};
const nativeGetReader = ReadableStream.prototype.getReader;
ReadableStream.prototype.getReader = function(...args) {
 const reader = Reflect.apply(nativeGetReader, this, args), token = streamTokens.get(this);
 if (!token) return reader;
 const record = { token, readsStarted: 0, readsSettled: 0, cancelled: false, released: false };
 resourceReaders.push(record); resourceMark('reader-acquired', token);
 const read = reader.read.bind(reader), cancel = reader.cancel.bind(reader), release = reader.releaseLock.bind(reader);
 reader.read = (...args) => {
  record.readsStarted++;
  return read(...args).then(value => { record.readsSettled++; return value; }, error => {
   record.readsSettled++; record.readError = error?.name; throw error;
  });
 };
 reader.cancel = (...args) => { record.cancelled = true; resourceMark('reader-cancel', token); return cancel(...args); };
 reader.releaseLock = () => { const result = release(); record.released = true; resourceMark('reader-released', token); return result; };
 return reader;
};
globalThis.downloadResources = () => ({ pending: [...pending].map(([token, entry]) => ({ token, ownerId: entry.ownerId })),
 readers: resourceReaders, events: resourceEvents });
`;

export async function verifyDownloadConcurrency({ context, page, downloadsPage, chromePid, out, report, items, until, pass, diskHash, expected }) {
  const sessions = [], documents = [], samples = [];
  let sampler;
  const worker = context.serviceWorkers().find(worker => worker.url().endsWith('/transfer/download/worker.js'));
  assert.ok(worker);
  const resources = () => worker.evaluate(() => globalThis.downloadResources());
  async function attach(target) {
    const session = await context.newCDPSession(target); sessions.push(session);
    target.on('pageerror', error => report.pageErrors.push(error.message));
    const read = async expression => {
      const result = await session.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: false });
      assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const document = { page: target, read }; documents.push(document);
    await until(() => read('window.ready')); return document;
  }
  async function sample(phase) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const value = await sampler.request('sample', { progress: { phase, boundary: phase, atMs: Date.now(), realms: [] } });
      samples.push({ phase, attempt, ...value });
      const stableErrors = Object.entries(value.errors).some(([name, count]) => count > 0 && !['disappeared', 'race', 'reused'].includes(name));
      if (value.complete || stableErrors || attempt === 3) return value;
      // Preserve the incomplete row and take a fresh snapshot at this same
      // held phase when process exits race the non-atomic /proc scan.
      await sleep(50);
    }
  }
  async function start(document, name) {
    const index = await document.read('window.jobs.length');
    await document.read(`window.configure(${JSON.stringify({ name })})`);
    await document.page.bringToFront(); await document.page.locator('#receive').click();
    const job = await until(() => document.read(`(() => { const job = window.jobs[${index}];
      return job && (job.phase === 'waiting-source' || job.phase === 'error') ? job : null; })()`));
    assert.equal(job.samples[0].isTrusted, true); assert.equal(job.samples[0].isActive, true);
    return { index, job, document };
  }
  async function finish(operation, action) {
    const { document, index } = operation;
    await document.read(`window.configure(${JSON.stringify({ index })})`);
    await document.page.bringToFront(); await document.page.locator(`#${action}`).click();
    const job = await until(() => document.read(`(() => { const job = window.jobs[${index}];
      return job.samples.some(sample => sample.phase === 'terminal') ? job : null; })()`));
    assert.equal(job.samples.find(sample => sample.phase === action).isTrusted, true);
    assert.equal(job.state, action === 'cancel' ? 'aborted' : 'delivered');
    if (action === 'deliver') {
      assert.deepEqual(job.writes, [262144, 1]);
      const item = await until(async () => (await items()).find(item => item.fileName === job.name && item.state === 2));
      assert.deepEqual(await diskHash(item.filePath), { sizeBytes: job.sizeBytes, sha256: expected(job.sizeBytes) });
    } else {
      assert.deepEqual(job.writes, []);
      await until(async () => (await items()).some(item => item.fileName === job.name && [1, 5].includes(item.state)));
    }
    return job;
  }
  async function register(document, token) {
    return document.read(`window.registerPending(${token ? JSON.stringify(token) : ''})`);
  }
  async function remove(document, token) {
    await document.read(`window.removePending(${JSON.stringify(token)})`);
  }
  report.concurrency = { observations: [], samples, boundaries: {
    sourceReadiness: 'Per-job fixture gate released by a trusted deliver action; production source protocol is covered in later steps.',
    worker: 'Original worker bytes with appended native-method observers and a read-only pending snapshot.',
    rejectedRegistration: 'The observer maps streams and ports after the production message handler. Synchronous refusal cleanup is observed through the page writer.closed promise.',
    gestures: 'Locator clicks; configuration and page observations use raw CDP Runtime.evaluate userGesture=false.',
    processMemory: 'Independent non-atomic RSS/PSS process sampler; application reservations are covered by file-window/session reports.',
    pendingTimeoutMs: 30000,
  } };
  const observation = (name, value) => report.concurrency.observations.push({ name, ...value });
  try {
    sampler = await startTransferProcessSampler(path.join(out, 'process-samples'), [
      await processIdentity(process.pid, 'Node-driver'), await processIdentity(chromePid, 'browser'),
    ]);
    const first = await attach(page); await sample('baseline');
    const active = [];
    for (let index = 0; index < 6; index++) {
      // Chrome's per-gesture download throttle has a one-second window. Keep
      // each independently trusted action outside the preceding window.
      await sleep(1100);
      const operation = await start(first, `concurrent-${index}.bin`);
      assert.equal(operation.job.phase, 'waiting-source'); active.push(operation);
    }
    const overflow = await start(first, 'concurrent-overflow.bin');
    assert.equal(overflow.job.error.name, 'QuotaExceededError'); assert.equal(overflow.job.token, undefined);
    assert.equal(await first.read('document.querySelectorAll("iframe[data-transfer-download]").length'), 6);
    const six = await resources(); assert.equal(six.pending.length, 0);
    assert.equal(six.readers.filter(reader => !reader.released).length, 6);
    await sample('six-consumed-source-waiters'); observation('six-slots-and-seventh-rejected', { jobs: await first.read('window.jobs'), worker: six });
    pass('concurrency-six-consumed-slots-seventh-rejected');

    const secondPage = await context.newPage(); await secondPage.goto(page.url());
    const second = await attach(secondPage);
    await sleep(1100); const other = await start(second, 'other-owner.bin');
    assert.equal(other.job.phase, 'waiting-source');
    assert.equal(await second.read('document.querySelectorAll("iframe[data-transfer-download]").length'), 1);
    assert.equal((await resources()).readers.filter(reader => !reader.released).length, 7);
    await finish(other, 'cancel');
    const cancelled = await finish(active[0], 'cancel');
    await until(async () => (await resources()).readers.filter(reader => !reader.released).length === 5);
    await sleep(1100); const afterCancel = await start(first, 'reopen-after-cancel.bin');
    assert.equal(afterCancel.job.phase, 'waiting-source');
    await finish(afterCancel, 'deliver');
    const delivered = await finish(active[1], 'deliver');
    await sleep(1100); const afterDelivery = await start(first, 'reopen-after-delivery.bin');
    await finish(afterDelivery, 'deliver');
    for (const operation of active.slice(2)) await finish(operation, 'cancel');
    await until(async () => (await resources()).readers.every(reader => reader.released && reader.readsStarted === reader.readsSettled));
    const settled = await resources();
    assert.equal(settled.pending.length, 0);
    for (const reader of settled.readers) {
      assert.ok(settled.events.some(event => event.type === 'worker-port-close' && event.token === reader.token));
    }
    observation('independent-owner-and-terminal-reuse', { cancelled, delivered, jobs: await first.read('window.jobs'),
      secondOwner: await second.read('window.jobs'), worker: settled });
    await sample('all-response-readers-settled'); pass('concurrency-independent-owner-cancel-deliver-reuse');

    await sleep(1100); const browserCancelled = await start(first, 'browser-reader-cancel.bin');
    const item = await until(async () => (await items()).find(item => item.fileName === browserCancelled.job.name && item.state === 0));
    await downloadsPage.bringToFront();
    const rowIndex = await downloadsPage.locator('downloads-item').evaluateAll((elements, id) => elements.findIndex(element => element.data?.id === id), item.id);
    assert.ok(rowIndex >= 0);
    const row = downloadsPage.locator('downloads-item').nth(rowIndex);
    await row.locator('#more-actions').click(); await row.locator('#cancel').click();
    await until(async () => (await resources()).readers.some(reader => reader.token === browserCancelled.job.token && reader.cancelled && reader.released));
    await first.read(`window.configure(${JSON.stringify({ index: browserCancelled.index })})`);
    await first.page.bringToFront(); await first.page.locator('#deliver').click();
    const cancelledJob = await until(() => first.read(`(() => { const job = window.jobs[${browserCancelled.index}];
      return job.samples.some(sample => sample.phase === 'terminal') ? job : null; })()`));
    assert.equal(cancelledJob.phase, 'error'); assert.equal(cancelledJob.state, 'failed');
    observation('native-browser-reader-cancel', { job: cancelledJob, worker: await resources() });
    pass('concurrency-native-browser-reader-cancel');

    await sleep(1100); const lifetimeActive = await start(first, 'active-beyond-pending-expiry.bin');
    assert.equal(lifetimeActive.job.phase, 'waiting-source');

    // Eleven real window clients share the same real worker. Streams stay
    // unconsumed, so registration limits are exercised directly.
    while (documents.length < 11) {
      const target = await context.newPage(); await target.goto(page.url()); await attach(target);
    }
    const entries = [];
    for (let index = 0; index < 64; index++) {
      const document = documents[Math.floor(index / 6)], entry = await register(document);
      assert.equal(entry.response, 'registered'); entries.push({ document, ...entry });
    }
    const full = await resources(); assert.equal(full.pending.length, 64);
    assert.equal(full.readers.filter(reader => !reader.released).length, 1);
    const counts = Object.values(Object.groupBy(full.pending, entry => entry.ownerId)).map(entries => entries.length);
    assert.equal(counts.length, 11); assert.ok(counts.every(count => count <= 6));
    const rejected = await register(documents[10]); assert.equal(rejected.response, 'error');
    await until(() => documents[10].read(`window.entries.find(entry => entry.token === ${JSON.stringify(rejected.token)})?.closed`));
    observation('global-64-and-65th-rejected', { worker: full, ownerCounts: counts, rejected });
    await sample('global-64-pending'); pass('concurrency-worker-global-64-eleven-owners');

    const victim = entries[0];
    const removeEvents = full.events.filter(event => event.type === 'remove-observed' && event.token === victim.token).length;
    await remove(documents[1], victim.token);
    await until(async () => (await resources()).events.filter(event => event.type === 'remove-observed' && event.token === victim.token).length > removeEvents);
    assert.equal((await resources()).pending.length, 64);
    assert.ok((await resources()).pending.some(entry => entry.token === victim.token));
    await remove(victim.document, victim.token);
    await until(async () => (await resources()).pending.length === 63);
    await until(() => victim.document.read(`window.entries.find(entry => entry.token === ${JSON.stringify(victim.token)})?.closed`));
    const replacement = await register(victim.document); assert.equal(replacement.response, 'registered');
    assert.equal((await resources()).pending.length, 64);
    observation('owner-remove-isolation-and-replacement', { victim: victim.token, replacement, worker: await resources() });
    pass('concurrency-worker-owner-remove-isolation-and-replacement');
    for (const entry of [...entries.slice(1), { document: victim.document, ...replacement }]) await remove(entry.document, entry.token);
    await until(async () => (await resources()).pending.length === 0);
    await until(async () => (await resources()).events.filter(event => event.type === 'pending-cancel-settled').length === 65);
    for (const document of documents) {
      await until(() => document.read('window.entries.every(entry => entry.closed)'));
      await document.read('window.closePendingPorts()');
    }
    await sample('pending-cancelled-and-ports-closed');

    const expires = await register(first);
    assert.equal(expires.response, 'registered');
    const expiryStart = Date.now();
    await until(() => first.read(`window.entries.find(entry => entry.token === ${JSON.stringify(expires.token)})?.closed`), 40000);
    const expired = await first.read(`window.entries.find(entry => entry.token === ${JSON.stringify(expires.token)})`);
    assert.ok(expired.closedAtMs - expired.registeredAtMs >= 29500);
    const afterExpiry = await resources(); assert.equal(afterExpiry.pending.length, 0);
    assert.ok(afterExpiry.events.some(event => event.type === 'pending-cancel-settled' && event.token === expires.token));
    assert.ok(afterExpiry.events.some(event => event.type === 'worker-port-close' && event.token === expires.token));
    assert.equal(afterExpiry.readers.filter(reader => !reader.released).length, 1);
    assert.equal(await first.read(`window.jobs[${lifetimeActive.index}].phase`), 'waiting-source');
    const afterLongWait = await finish(lifetimeActive, 'deliver');
    const readyAtMs = afterLongWait.samples.find(sample => sample.phase === 'open-ready').atMs;
    assert.ok(afterLongWait.samples.find(sample => sample.phase === 'source-ready').atMs - readyAtMs >= 30000);
    const fresh = await register(first); assert.equal(fresh.response, 'registered');
    await remove(first, fresh.token);
    await until(() => first.read('window.entries.every(entry => entry.closed)'));
    await until(async () => (await resources()).pending.length === 0);
    await until(async () => {
      const state = await resources();
      return state.events.some(event => event.type === 'pending-cancel-settled' && event.token === fresh.token)
        && state.events.some(event => event.type === 'worker-port-close' && event.token === fresh.token);
    });
    observation('real-30-second-expiry-and-new-registration', { expired, elapsedWallMs: Date.now() - expiryStart, fresh, afterLongWait, worker: await resources() });
    await sample('real-time-expiry-and-recovery'); pass('concurrency-worker-real-30-second-expiry-and-recovery');
    report.concurrency.finalWorker = await resources();
    assert.equal(report.concurrency.finalWorker.pending.length, 0);
    assert.ok(report.concurrency.finalWorker.readers.every(reader => reader.released && reader.readsStarted === reader.readsSettled));
    report.concurrency.retainedFrames = await Promise.all(documents.map(document => document.read('document.querySelectorAll("iframe[data-transfer-download]").length')));
    assert.ok(report.concurrency.retainedFrames.every(count => count <= 6));
    const allJobs = (await Promise.all(documents.map(document => document.read('window.jobs')))).flat();
    const tokens = allJobs.filter(job => job.token).map(job => job.token);
    assert.equal(tokens.length, 11); assert.equal(new Set(tokens).size, 11);
    assert.equal(report.downloadRequests.length, 11);
    for (const token of tokens) {
      assert.equal(report.downloadRequests.filter(request => request.url.endsWith(token)).length, 1);
      assert.equal(report.concurrency.finalWorker.readers.filter(reader => reader.token === token).length, 1);
    }
    const finalItems = await items();
    assert.equal(finalItems.length, 11); assert.equal(finalItems.filter(item => item.state === 2).length, 4);
    assert.equal(finalItems.filter(item => [1, 5].includes(item.state)).length, 7);
    const deliveredNames = allJobs.filter(job => job.state === 'delivered').map(job => job.name).sort();
    const files = await until(async () => {
      const names = await readdir(path.join(out, 'downloads'));
      return names.some(name => name.endsWith('.crdownload')) ? null : names.sort();
    });
    assert.deepEqual(files, deliveredNames);
    report.concurrency.downloadSummary = { tokens, deliveredNames, filesBeforeCleanup: files, complete: 4, interruptedOrCancelled: 7 };
    report.concurrency.resourceCoverage = samples.map(sample => ({ phase: sample.phase, attempt: sample.attempt, complete: sample.complete, errors: sample.errors }));
    for (const phase of ['baseline', 'six-consumed-source-waiters', 'global-64-pending']) {
      assert.ok(samples.some(sample => sample.phase === phase && sample.complete), `Incomplete process samples: ${phase}`);
    }
  } catch (error) {
    report.concurrency.failure = { name: error.name, message: error.message, stack: error.stack };
    report.concurrency.failureWorker = await resources().catch(error => ({ error: error.message }));
    report.concurrency.failureDocuments = await Promise.all(documents.map(document => document.read('({jobs:window.jobs,entries:window.entries})').catch(error => ({ error: error.message }))));
    throw error;
  } finally {
    report.concurrency.cleanupErrors = [];
    const clean = async (action, work) => {
      try { await work(); }
      catch (error) { report.concurrency.cleanupErrors.push({ action, name: error.name, message: error.message }); }
    };
    for (const document of documents) await clean('close-pending-ports', () => document.read('window.closePendingPorts()'));
    for (const session of sessions) await clean('detach-CDP-session', () => session.detach());
    if (sampler) {
      await clean('stop-process-sampler', async () => { report.concurrency.sampler = await sampler.stop(); });
    }
    for (const document of documents.slice(1)) await clean('close-owned-document', () => document.page.close());
  }
  assert.deepEqual(report.concurrency.cleanupErrors, []);
  assert.equal(report.concurrency.sampler.transportComplete, true);
  assert.ok(samples.some(sample => sample.complete));
}
