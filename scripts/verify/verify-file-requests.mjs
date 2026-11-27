import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { connect } from 'node:net';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { setupFileRequests as setup } from './file-requests-fixture.mjs';
import { verifyRtcFileLifecycle } from './file-requests-rtc-lifecycle.mjs';

const out = `output/s027-file-requests/run-${process.pid}`;
await mkdir(out, { recursive: true });
const results = [], samples = [], groups = [], sinks = new Map();
const ids = ['12345678-1234-4234-8234-123456789abc', '22345678-1234-4234-8234-123456789abc', '32345678-1234-4234-8234-123456789abc'];
const report = { results, samples, groups, scope: 'Real RTC, production request/session/dispatch/integrity/reservation and host files. Identity, record turnover, prepared sinks, member replacement, cleanup barriers and synchronous reentry. Actual production SW downloads use verify-file-request-download.mjs.' };
let browser, server, port, pages = [], contexts = [], stage = 'start', groupNumber = 0;
const execute = promisify(execFile);
const pattern = (size, offset, seed) => Buffer.from(Uint8Array.from({ length: size }, (_, i) => ((offset + i) * 31 + Math.floor((offset + i) / 251) + seed) & 255));
function oracle(sizeBytes, seed) {
  const hash = createHash('sha256');
  for (let offset = 0; offset < sizeBytes; offset += 65536) hash.update(pattern(Math.min(65536, sizeBytes - offset), offset, seed));
  return hash.digest('hex');
}
async function check(name, work) {
  stage = name;
  await work();
  results.push({ name, passed: true, method: 'isolated-Chrome-contexts-native-RTC-production-streaming' });
  console.log(`PASS ${name}`);
}


async function disposeGroup() {
  if (!pages.length) return;
  const observations = [];
  for (const page of pages) {
    observations.push(await page.evaluate(async () => {
      const s = window.fixture;
      for (const gate of Object.values(s.gates)) gate.release();
      const cleanup = await Promise.allSettled([s.owner?.dispose(), s.rtc.dispose()]);
      return { selfId: s.selfId, legacy: s.legacy, states: s.states, capabilities: s.capabilities,
        events: s.events, requests: s.requests, controls: s.controls, errors: s.errors, stats: s.stats,
        expectedCleanupFailure: s.fault.expectedCleanupFailure,
        cleanup: cleanup.map(result => result.status === 'fulfilled' ? { status: result.status }
          : { status: result.status, name: result.reason?.name }),
        records: s.owner?.records(), usedBytes: window.module.fileResources?.usedBytes,
        channels: s.channels.map(({ channel, memberId }) => ({ memberId, label: channel.label, state: channel.readyState })) };
    }));
  }
  for (const snapshot of observations) {
    if (snapshot.expectedCleanupFailure) {
      assert.ok(snapshot.usedBytes > 0, 'Failed native cleanup retains its production reservation');
      assert.ok(snapshot.cleanup.some(result => result.status === 'rejected'));
      assert.ok(snapshot.errors.some(error => error.name === 'AbortCleanupError'));
    } else {
      assert.equal(snapshot.usedBytes, 0, 'Every normal document releases production reservations after disposal');
      assert.equal(snapshot.errors.length, 0);
      assert.ok(snapshot.cleanup.every(result => result.status === 'fulfilled'));
    }
    assert.ok(snapshot.channels.every(({ state }) => state === 'closed' || state === 'closing'));
  }
  groups.push({ groupNumber, observations });
  for (const context of contexts) await context.close();
  contexts = [];
  pages = [];
}
async function group({ count = 2, legacyIndex = null } = {}) {
  await disposeGroup();
  groupNumber++;
  const members = ids.slice(0, count);
  for (let index = 0; index < count; index++) {
    const context = await browser.newContext(); contexts.push(context);
    const page = await context.newPage(); pages.push(page);
    page.setDefaultTimeout(15000);
    page.on('pageerror', (error) => report.pageErrors = [...report.pageErrors ?? [], { groupNumber, index, name: error.name, message: error.message }]);
    await page.exposeBinding('hostOpen', async (_, id) => {
      assert.ok(!sinks.has(id), 'One physical sink per transfer');
      const path = `${out}/${id}.bin`;
      sinks.set(id, { path, handle: await open(path, 'wx'), writtenBytes: 0 });
    });
    await page.exposeBinding('hostWrite', async (_, id, binary) => {
      const bytes = Buffer.from(binary, 'base64'), sink = sinks.get(id);
      assert.ok(bytes.length <= 256 * 1024);
      assert.ok(sink?.handle);
      await sink.handle.write(bytes);
      sink.writtenBytes += bytes.length;
    });
    await page.exposeBinding('hostClose', async (_, id) => {
      const sink = sinks.get(id);
      if (sink?.handle) { await sink.handle.close(); sink.handle = null; }
    });
    await page.exposeBinding('relaySignal', async (_, target, payload) => {
      const targetIndex = members.indexOf(target);
      assert.notEqual(targetIndex, -1);
      await pages[targetIndex].evaluate(({ fromMemberId, payload }) => window.fixture.rtc.receive({ fromMemberId, ...payload }), { fromMemberId: ids[index], payload }).catch(() => {});
    });
    await page.goto(`http://127.0.0.1:${port}/${index === legacyIndex ? '?legacy=1' : ''}`);
    await page.waitForFunction(() => window.module);
    await page.evaluate(setup, { selfId: ids[index], members, legacy: index === legacyIndex });
  }
  await Promise.all(pages.map((page) => page.evaluate((members) => window.fixture.rtc.members(members.map((memberId) => ({ memberId, name: 'fixture' }))), members)));
  await Promise.all(pages.map((page, index) => page.waitForFunction(({ members, mixed }) => {
    const s = window.fixture;
    return members.filter((id) => id !== s.selfId).every((id) => s.states[id] === 'connected' && (mixed || s.rtc.files.ready(id)))
      && s.channels.length === (members.length - 1) * 2
      && s.channels.filter(({ channel }) => channel.label === 'transfer-text-v1').every(({ channel }) => channel.readyState === 'open');
  }, { members, mixed: legacyIndex !== null })));
}
async function waitEvent(index, transferId, states) {
  await pages[index].waitForFunction(({ transferId, states }) => window.fixture.events.some((event) => event.transferId === transferId && states.includes(event.state)), { transferId, states });
}
async function submit(sourceIndex, targetIndices, sourceId, sizeBytes = 262145, seed = 0, name = 'same-name.bin') {
  const targets = targetIndices.map((index) => ids[index]);
  const admitted = await pages[sourceIndex].evaluate((input) => window.fixture.submit(input), { sourceId, targets, sizeBytes, seed, name });
  assert.deepEqual(admitted.admitted, [sourceId]);
  const transfers = [];
  for (const targetIndex of targetIndices) {
    await pages[targetIndex].waitForFunction(({ sourceId, memberId }) => window.fixture.events.some((event) => event.direction === 'receive' && event.state === 'offered' && event.sourceId === sourceId && event.memberId === memberId), { sourceId, memberId: ids[sourceIndex] });
    transfers.push(await pages[targetIndex].evaluate(({ sourceId, memberId }) => window.fixture.events.find((event) => event.direction === 'receive' && event.state === 'offered' && event.sourceId === sourceId && event.memberId === memberId).transferId, { sourceId, memberId: ids[sourceIndex] }));
  }
  return transfers;
}
async function verifyDelivered(sourceIndex, targetIndex, transferId, sizeBytes, seed, sourceId, requestId = null) {
  await Promise.all([waitEvent(sourceIndex, transferId, ['delivered']), waitEvent(targetIndex, transferId, ['delivered'])]);
  const sink = sinks.get(transferId);
  assert.ok(sink);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(sink.path)) digest.update(chunk);
  const sha256 = digest.digest('hex');
  assert.equal(sha256, oracle(sizeBytes, seed));
  assert.equal((await stat(sink.path)).size, sizeBytes);
  const snapshots = await Promise.all([sourceIndex, targetIndex].map((index) => pages[index].evaluate(() => window.fixture.stats)));
  for (const stats of snapshots) {
    assert.ok(stats.maxReadBytes <= 1024 * 1024 && stats.maxWriteBytes <= 256 * 1024 && stats.maxFrameBytes <= 16384);
    assert.equal(stats.receivedChunks, stats.trustedChunks);
  }
  await pages[sourceIndex].waitForFunction(({ sourceId, memberId }) => window.fixture.owner.dispatch.get(sourceId)?.targets.find((target) => target.memberId === memberId)?.cleanup === 'complete', { sourceId, memberId: ids[targetIndex] });
  samples.push({ groupNumber, sourceIndex, targetIndex, sourceId, requestId, transferId, sizeBytes, seed, sha256, snapshots });
}
async function first(sourceIndex, targetIndex, sourceId, sizeBytes = 262145, seed = 0, name) {
  const [transferId] = await submit(sourceIndex, [targetIndex], sourceId, sizeBytes, seed, name);
  await pages[targetIndex].evaluate(({ memberId, transferId }) => window.fixture.acceptFirst(memberId, transferId), { memberId: ids[sourceIndex], transferId });
  await verifyDelivered(sourceIndex, targetIndex, transferId, sizeBytes, seed, sourceId);
  return transferId;
}
async function beginRequest(sourceIndex, targetIndex, sourceId) {
  const snapshot = await pages[targetIndex].evaluate(({ memberId, sourceId }) => window.fixture.owner.request(memberId, sourceId), { memberId: ids[sourceIndex], sourceId });
  assert.equal(snapshot.state, 'waiting');
  return snapshot;
}
async function waitRequestOffer(sourceIndex, targetIndex, requestId) {
  await pages[targetIndex].waitForFunction(({ memberId, requestId }) => {
    const request = window.fixture.owner.getRequest(memberId);
    return request?.requestId === requestId && request.state === 'offered';
  }, { memberId: ids[sourceIndex], requestId });
  return pages[targetIndex].evaluate((memberId) => window.fixture.owner.getRequest(memberId), ids[sourceIndex]);
}
async function again(sourceIndex, targetIndex, sourceId, sizeBytes = 262145, seed = 0) {
  const pending = await beginRequest(sourceIndex, targetIndex, sourceId);
  const offered = await waitRequestOffer(sourceIndex, targetIndex, pending.requestId);
  await pages[targetIndex].evaluate(({ memberId, requestId, transferId }) => window.fixture.acceptRequest(memberId, requestId, transferId), { memberId: ids[sourceIndex], requestId: pending.requestId, transferId: offered.transferId });
  await verifyDelivered(sourceIndex, targetIndex, offered.transferId, sizeBytes, seed, sourceId, pending.requestId);
  return offered;
}
async function retryFirst(sourceId, sizeBytes, seed) {
  const transferId = await pages[0].evaluate(({ sourceId, memberId }) => {
    const s = window.fixture;
    if (!s.owner.dispatch.retry(sourceId, memberId)) throw new Error('Ordinary sender retry was refused');
    return s.owner.dispatch.get(sourceId).targets.find(target => target.memberId === memberId).transferId;
  }, { sourceId, memberId: ids[1] });
  await waitEvent(1, transferId, ['offered']);
  await pages[1].evaluate(({ memberId, transferId }) => window.fixture.acceptFirst(memberId, transferId), { memberId: ids[0], transferId });
  await verifyDelivered(0, 1, transferId, sizeBytes, seed, sourceId);
  return transferId;
}
async function textBothDirections() {
  for (const sourceIndex of [0, 1]) {
    const result = await pages[sourceIndex].evaluate(() => window.fixture.rtc.sendText('mixed-version file isolation'));
    assert.ok(result.message);
    await pages[sourceIndex].waitForFunction((id) => window.fixture.sent.some((event) => event.id === id && event.recipients.every((recipient) => recipient.status === 'confirmed')), result.message.id);
    assert.ok(await pages[1 - sourceIndex].evaluate(() => window.fixture.text.length > 0));
  }
}
async function legacyBundle() {
  const revision = '99ede83e6ba7574d78d549fc1eb09458dc6f86fc';
  const directory = `${out}/legacy/src/lib/transfer`;
  await mkdir(directory, { recursive: true });
  const inputs = [];
  for (const name of ['rtc-session.ts', 'file-session.ts', 'file-protocol.ts', 'file-download.ts', 'file-sink.ts', 'file-resources.ts', 'turn-credentials.ts']) {
    const { stdout } = await execute('git', ['show', `${revision}:src/lib/transfer/${name}`]);
    await writeFile(`${directory}/${name}`, stdout);
    inputs.push({ name, sha256: createHash('sha256').update(stdout).digest('hex') });
  }
  report.legacyReference = { revision, inputs, scope: 'Exact committed production v3 source, bundled in ignored test output' };
  const compiled = await build({ stdin: { contents: `export {createRtcSession} from './${directory}/rtc-session.ts'; export {fileResources} from './${directory}/file-resources.ts';`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  return compiled.outputFiles[0].text;
}

try {
  report.inputHead = (await execute('git', ['rev-parse', 'HEAD'])).stdout.trim();
  report.inputs = [];
  for (const path of ['src/lib/transfer/file-download.ts', 'src/lib/transfer/file-protocol.ts', 'src/lib/transfer/file-session.ts', 'src/lib/transfer/file-dispatch.ts', 'src/lib/transfer/file-requests.ts', 'src/lib/transfer/rtc-session.ts', 'scripts/verify/verify-file-requests.mjs', 'scripts/verify/file-requests-fixture.mjs', 'scripts/verify/file-requests-rtc-lifecycle.mjs']) {
    report.inputs.push({ path, sha256: createHash('sha256').update(await readFile(path)).digest('hex') });
  }
  const compiled = await build({ stdin: { contents: "export {createRtcSession} from './src/lib/transfer/rtc-session.ts'; export {openFileDownload} from './src/lib/transfer/file-download.ts'; export {createFileRequests} from './src/lib/transfer/file-requests.ts'; export {fileResources} from './src/lib/transfer/file-resources.ts'; export {encodeFileControl, decodeFileControl, FILE_CHUNK_BYTES_MAX} from './src/lib/transfer/file-protocol.ts';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  const legacy = await legacyBundle();
  server = createServer((request, response) => {
    const script = request.url === '/module.js' || request.url === '/legacy.js';
    response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    if (script) response.end(request.url === '/legacy.js' ? legacy : compiled.outputFiles[0].text);
    else response.end(`<script type="module">import * as module from '${request.url === '/?legacy=1' ? '/legacy.js' : '/module.js'}'; window.module=module;</script>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browserVersion = browser.version();
  await check('v4-strict-fields-nullable-first-offer-and-version-isolation', async () => {
    await group();
    report.protocol = await pages[0].evaluate(() => {
      const { encodeFileControl, decodeFileControl, FILE_CHUNK_BYTES_MAX } = window.module;
      const sourceId = crypto.randomUUID(), transferId = crypto.randomUUID(), requestId = crypto.randomUUID(), generation = crypto.randomUUID();
      const first = { version: 4, type: 'file-offer', transferId, sourceId, sourceSlot: 0, sourceRevision: 1,
        sourceGeneration: generation, requestId: null,
        requestSequence: null, requestGeneration: null, name: 'strict.bin', sizeBytes: 1,
        mediaType: 'application/octet-stream', chunkBytes: FILE_CHUNK_BYTES_MAX };
      const request = { version: 4, type: 'file-source-request', sourceId, requestId, requestSequence: 1, requestGeneration: generation };
      const offer = { ...first, requestId, requestSequence: 1, requestGeneration: generation };
      const frames = [{ version: 4, type: 'file-hello', generation }, first,
        { ...first, sourceSlot: 31, sourceRevision: Number.MAX_SAFE_INTEGER }, request, offer,
        ...['unavailable', 'busy', 'metadata'].map((reason) => ({ ...request, type: 'file-source-reject', reason }))];
      for (const frame of frames) {
        if (JSON.stringify(decodeFileControl(encodeFileControl(frame), 4)) !== JSON.stringify(frame)) throw new Error('v4 roundtrip differs');
      }
      const missingSourceFields = ['sourceSlot', 'sourceRevision', 'sourceGeneration'].map(field => {
        const frame = { ...first }; delete frame[field]; return frame;
      });
      const oldPrototype = { ...first };
      for (const field of ['sourceSlot', 'sourceRevision', 'sourceGeneration']) delete oldPrototype[field];
      const malformed = [oldPrototype, ...missingSourceFields, { ...first, requestId }, { ...first, requestSequence: 1 }, { ...offer, requestSequence: 0 },
        { ...offer, requestGeneration: null }, { ...request, extra: true }, { ...request, requestSequence: Number.MAX_SAFE_INTEGER + 1 },
        { ...request, type: 'file-source-reject', reason: 'unknown' }, { version: 4, type: 'file-hello' },
        { ...first, sourceId: 'invalid' }, { ...offer, name: '../invalid' }, { ...offer, mediaType: '\n' }, { ...offer, sizeBytes: -1 },
        ...[-1, 32, 0.5].map(sourceSlot => ({ ...first, sourceSlot })),
        ...[0, -1, Number.MAX_SAFE_INTEGER + 1].map(sourceRevision => ({ ...first, sourceRevision })),
        { ...first, sourceGeneration: null }];
      let rejected = 0;
      for (const frame of malformed) {
        let encodingRejected = false;
        try { encodeFileControl(frame); } catch (error) { if (error.name === 'DataError') encodingRejected = true; else throw error; }
        if (!encodingRejected) throw new Error('Invalid v4 frame encoded');
        try { decodeFileControl(JSON.stringify(frame), 4); } catch (error) { if (error.name === 'DataError') { rejected++; continue; } throw error; }
        throw new Error('Invalid v4 frame accepted');
      }
      for (const [frame, version] of [[first, 3], [{ version: 3, type: 'file-hello' }, 4], [{ version: 3, type: 'file-hello', generation }, 3]]) {
        try { decodeFileControl(JSON.stringify(frame), version); } catch (error) { if (error.name === 'DataError') { rejected++; continue; } throw error; }
        throw new Error('Cross-version frame accepted');
      }
      return { roundtrips: frames.length, rejected, defaultVersion: 3, explicitPrototypeVersion: 4 };
    });
    assert.equal(report.protocol.rejected, 26);
  });
  await check('stable-source-fresh-request-and-transfer-identities-real-bytes', async () => {
    await group();
    const sourceId = randomUUID(), firstId = await first(0, 1, sourceId);
    const second = await again(0, 1, sourceId);
    assert.notEqual(second.transferId, firstId);
    assert.equal(second.sourceId, sourceId);
    const third = await again(0, 1, sourceId);
    assert.notEqual(third.requestId, second.requestId);
    assert.notEqual(third.transferId, second.transferId);
  });
  await check('duplicate-request-reply-and-accept-have-one-offer-and-sink', async () => {
    const sourceId = samples[0].sourceId;
    await pages[0].evaluate(() => { window.fixture.fault.holdOffers = true; });
    const request = await beginRequest(0, 1, sourceId);
    await pages[0].waitForFunction(() => window.fixture.heldOffers.length === 1);
    const wire = await pages[1].evaluate((requestId) => window.fixture.controls.find(({ direction, frame }) => direction === 'send' && frame.type === 'file-source-request' && frame.requestId === requestId).frame, request.requestId);
    await pages[1].evaluate(({ memberId, wire }) => { window.fixture.rawSend(memberId, wire); window.fixture.rawSend(memberId, wire); }, { memberId: ids[0], wire });
    await pages[0].waitForFunction((requestId) => window.fixture.controls.filter(({ direction, frame }) => direction === 'receive' && frame.type === 'file-source-request' && frame.requestId === requestId).length === 3, request.requestId);
    assert.equal(await pages[0].evaluate(() => window.fixture.heldOffers.length), 1);
    await pages[0].evaluate(() => {
      const s = window.fixture, held = s.heldOffers[0];
      s.fault.holdOffers = false;
      s.rawSend(held.memberId, held.frame); s.rawSend(held.memberId, held.frame);
    });
    const offered = await waitRequestOffer(0, 1, request.requestId);
    const calls = await pages[1].evaluate(async ({ memberId, requestId, transferId }) => {
      const s = window.fixture, previous = s.factoryCalls;
      const first = s.acceptRequest(memberId, requestId, transferId);
      const second = s.acceptRequest(memberId, requestId, transferId);
      const outcomes = await Promise.allSettled([first, second]);
      return { count: s.factoryCalls - previous, outcomes: outcomes.map((result) => result.status) };
    }, { memberId: ids[0], requestId: request.requestId, transferId: offered.transferId });
    assert.equal(calls.count, 1);
    assert.deepEqual(calls.outcomes, ['fulfilled', 'rejected']);
    await verifyDelivered(0, 1, offered.transferId, 262145, 0, sourceId, request.requestId);
    assert.equal(await pages[1].evaluate((transferId) => window.fixture.events.filter((event) => event.transferId === transferId && event.state === 'offered').length, offered.transferId), 1);
  });
  await check('old-request-replay-after-more-than-retired-transfer-window', async () => {
    const sourceId = samples[0].sourceId;
    const oldWire = await pages[1].evaluate(() => window.fixture.controls.find(({ direction, frame }) => direction === 'send' && frame.type === 'file-source-request').frame);
    for (let index = 0; index < 3; index++) await again(0, 1, sourceId);
    const offers = await pages[0].evaluate(() => window.fixture.controls.filter(({ direction, frame }) => direction === 'send' && frame.type === 'file-offer').length);
    const previous = await pages[0].evaluate((requestId) => window.fixture.controls.filter(({ direction, frame }) => direction === 'receive' && frame.requestId === requestId && frame.type === 'file-source-request').length, oldWire.requestId);
    await pages[1].evaluate(({ memberId, frame }) => window.fixture.rawSend(memberId, frame), { memberId: ids[0], frame: oldWire });
    await pages[0].waitForFunction(({ requestId, previous }) => window.fixture.controls.filter(({ direction, frame }) => direction === 'receive' && frame.requestId === requestId && frame.type === 'file-source-request').length === previous + 1, { requestId: oldWire.requestId, previous });
    assert.equal(await pages[0].evaluate(() => window.fixture.controls.filter(({ direction, frame }) => direction === 'send' && frame.type === 'file-offer').length), offers);
  });
  await check('sender-retry-after-request-opening-failure-clears-request-identity', async () => {
    await group();
    const sourceId = randomUUID(), initialId = await first(0, 1, sourceId, 131073, 13);
    const pending = await beginRequest(0, 1, sourceId);
    const offered = await waitRequestOffer(0, 1, pending.requestId);
    const failureName = await pages[1].evaluate(async ({ memberId, requestId }) => {
      try {
        await window.fixture.owner.accept(memberId, requestId, () => Promise.reject(new DOMException('fixture', 'NotAllowedError')));
      } catch (error) { return error.name; }
      return 'fulfilled';
    }, { memberId: ids[0], requestId: pending.requestId });
    assert.equal(failureName, 'NotAllowedError');
    await pages[1].waitForFunction(({ memberId, requestId }) => {
      const current = window.fixture.owner.getRequest(memberId);
      return current?.requestId === requestId && current.state === 'failed';
    }, { memberId: ids[0], requestId: pending.requestId });
    await pages[0].waitForFunction(({ sourceId, memberId }) => {
      const target = window.fixture.owner.dispatch.get(sourceId)?.targets.find((target) => target.memberId === memberId);
      return target?.state === 'failed' && target.cleanup === 'complete';
    }, { sourceId, memberId: ids[1] });
    const retry = await pages[0].evaluate(({ sourceId, memberId }) => window.fixture.owner.dispatch.retry(sourceId, memberId), { sourceId, memberId: ids[1] });
    assert.equal(retry, true);
    await pages[1].waitForFunction(({ sourceId, excluded }) => window.fixture.events.some((event) => event.direction === 'receive'
      && event.sourceId === sourceId && event.state === 'offered' && !excluded.includes(event.transferId)), { sourceId, excluded: [initialId, offered.transferId] });
    const retriedOffer = await pages[1].evaluate(({ sourceId, excluded }) => window.fixture.controls.find(({ direction, frame }) => direction === 'receive'
      && frame.type === 'file-offer' && frame.sourceId === sourceId && !excluded.includes(frame.transferId)).frame, { sourceId, excluded: [initialId, offered.transferId] });
    assert.equal(retriedOffer.requestId, null);
    assert.equal(retriedOffer.requestSequence, null);
    assert.equal(retriedOffer.requestGeneration, null);
    assert.notEqual(retriedOffer.transferId, offered.transferId);
    await pages[1].evaluate(({ memberId, transferId }) => window.fixture.acceptFirst(memberId, transferId), { memberId: ids[0], transferId: retriedOffer.transferId });
    await verifyDelivered(0, 1, retriedOffer.transferId, 131073, 13, sourceId);
  });
  await check('matched-offered-callback-can-synchronously-accept-installed-incoming', async () => {
    await group();
    const sourceId = randomUUID(); await first(0, 1, sourceId, 131075, 23);
    const previousCalls = await pages[1].evaluate(() => { window.fixture.fault.acceptOnOffered = true; return window.fixture.factoryCalls; });
    const pending = await beginRequest(0, 1, sourceId);
    await pages[1].waitForFunction(({ memberId, requestId }) => {
      const current = window.fixture.owner.getRequest(memberId);
      return current?.requestId === requestId && current.state === 'delivered';
    }, { memberId: ids[0], requestId: pending.requestId });
    const accepted = await pages[1].evaluate(async (memberId) => {
      await window.fixture.reentrantAccept;
      return { request: window.fixture.owner.getRequest(memberId), calls: window.fixture.factoryCalls,
        error: window.fixture.reentrantError ?? null };
    }, ids[0]);
    assert.equal(accepted.calls - previousCalls, 1);
    assert.equal(accepted.error, null);
    assert.equal(accepted.request.requestId, pending.requestId);
    await verifyDelivered(0, 1, accepted.request.transferId, 131075, 23, sourceId, pending.requestId);
  });
  await check('same-name-distinct-sources-and-same-receiver-busy-isolation', async () => {
    await group();
    const firstSource = randomUUID(), secondSource = randomUUID();
    await first(0, 1, firstSource, 65537, 7, 'identical.bin');
    await first(0, 1, secondSource, 65539, 19, 'identical.bin');
    assert.equal((await pages[1].evaluate(() => window.fixture.owner.records())).length, 2);
    await pages[0].evaluate(() => { window.fixture.fault.holdOffers = true; });
    const request = await beginRequest(0, 1, firstSource);
    await pages[0].waitForFunction(() => window.fixture.heldOffers.length === 1);
    const busy = await pages[1].evaluate(({ memberId, sourceId }) => {
      try { window.fixture.owner.request(memberId, sourceId); return false; } catch { return true; }
    }, { memberId: ids[0], sourceId: secondSource });
    assert.equal(busy, true);
    assert.equal((await pages[1].evaluate((memberId) => window.fixture.owner.getRequest(memberId), ids[0])).requestId, request.requestId);
    await pages[0].evaluate(() => { const held = window.fixture.heldOffers[0]; window.fixture.fault.holdOffers = false; window.fixture.rawSend(held.memberId, held.frame); });
    const offered = await waitRequestOffer(0, 1, request.requestId);
    await pages[1].evaluate(({ memberId, requestId, transferId }) => window.fixture.acceptRequest(memberId, requestId, transferId), { memberId: ids[0], requestId: request.requestId, transferId: offered.transferId });
    await verifyDelivered(0, 1, offered.transferId, 65537, 7, firstSource, request.requestId);
    await again(0, 1, secondSource, 65539, 19);
  });
  await check('same-source-two-receivers-only-requested-target-retransfers', async () => {
    await group({ count: 3 });
    const sourceId = randomUUID(), transfers = await submit(0, [1, 2], sourceId, 524289, 29);
    for (let index = 0; index < 2; index++) {
      await pages[index + 1].evaluate(({ memberId, transferId }) => window.fixture.acceptFirst(memberId, transferId), { memberId: ids[0], transferId: transfers[index] });
    }
    await Promise.all(transfers.map((transferId, index) => verifyDelivered(0, index + 1, transferId, 524289, 29, sourceId)));
    const otherCount = await pages[2].evaluate(() => window.fixture.events.length);
    await again(0, 1, sourceId, 524289, 29);
    assert.equal(await pages[2].evaluate(() => window.fixture.events.length), otherCount);
    await again(0, 2, sourceId, 524289, 29);
  });
  for (const field of ['sourceId', 'sourceSlot', 'sourceRevision', 'sourceGeneration', 'requestId', 'requestSequence', 'requestGeneration', 'name', 'sizeBytes', 'mediaType']) {
    await check(`mismatched-reply-${field}-never-opens-sink`, async () => {
      await group();
      const sourceId = randomUUID(); await first(0, 1, sourceId, 32769, 3);
      await pages[0].evaluate(() => { window.fixture.fault.holdOffers = true; });
      const pending = await beginRequest(0, 1, sourceId);
      await pages[0].waitForFunction(() => window.fixture.heldOffers.length === 1);
      const original = await pages[0].evaluate(() => window.fixture.heldOffers[0].frame);
      const changes = { sourceId: randomUUID(), sourceSlot: (original.sourceSlot + 1) % 32,
        sourceRevision: original.sourceRevision + 1, sourceGeneration: randomUUID(), requestId: randomUUID(),
        requestSequence: original.requestSequence + 1, requestGeneration: randomUUID(),
        name: 'different.bin', sizeBytes: original.sizeBytes + 1, mediaType: 'text/plain' };
      const changed = { ...original, [field]: changes[field] };
      const factoryCalls = await pages[1].evaluate(() => window.fixture.factoryCalls);
      await pages[0].evaluate(({ memberId, frame }) => window.fixture.rawSend(memberId, frame), { memberId: ids[1], frame: changed });
      await pages[1].waitForFunction((transferId) => window.fixture.controls.some(({ direction, frame }) => direction === 'receive' && frame.type === 'file-offer' && frame.transferId === transferId), original.transferId);
      const current = await pages[1].evaluate((memberId) => window.fixture.owner.getRequest(memberId), ids[0]);
      assert.equal(current.requestId, pending.requestId);
      assert.equal(current.transferId, undefined);
      assert.equal(current.state, ['sourceSlot', 'sourceRevision', 'name', 'sizeBytes', 'mediaType'].includes(field) ? 'failed' : 'waiting');
      assert.equal(await pages[1].evaluate(() => window.fixture.factoryCalls), factoryCalls);
      await pages[1].evaluate(({ memberId, requestId }) => window.fixture.owner.cancelRequest(memberId, requestId), { memberId: ids[0], requestId: pending.requestId });
    });
  }
  await check('wrong-member-reply-preserves-current-request', async () => {
    await group({ count: 3 });
    const sourceId = randomUUID(); await first(0, 1, sourceId, 32769, 4);
    await pages[0].evaluate(() => { window.fixture.fault.holdOffers = true; });
    const pending = await beginRequest(0, 1, sourceId);
    await pages[0].waitForFunction(() => window.fixture.heldOffers.length === 1);
    const wire = await pages[0].evaluate(() => window.fixture.heldOffers[0].frame);
    await pages[2].evaluate(({ memberId, frame }) => window.fixture.rawSend(memberId, frame), { memberId: ids[1], frame: wire });
    await pages[1].waitForFunction(({ transferId, memberId }) => window.fixture.controls.some(({ direction, memberId: sender, frame }) => direction === 'receive' && sender === memberId && frame.transferId === transferId), { transferId: wire.transferId, memberId: ids[2] });
    const current = await pages[1].evaluate((memberId) => window.fixture.owner.getRequest(memberId), ids[0]);
    assert.equal(current.requestId, pending.requestId); assert.equal(current.state, 'waiting');
    await pages[1].evaluate(({ memberId, requestId }) => window.fixture.owner.cancelRequest(memberId, requestId), { memberId: ids[0], requestId: pending.requestId });
  });
  await check('unknown-source-and-stale-request-generation-have-determined-results', async () => {
    await group();
    const generation = await pages[1].evaluate((memberId) => window.fixture.rtc.files.generations(memberId).local, ids[0]);
    const request = { version: 4, type: 'file-source-request', sourceId: randomUUID(), requestId: randomUUID(), requestSequence: 1, requestGeneration: generation };
    await pages[1].evaluate(({ memberId, frame }) => window.fixture.rtc.files.sendSourceControl(memberId, frame), { memberId: ids[0], frame: request });
    await pages[1].waitForFunction((requestId) => window.fixture.controls.some(({ direction, frame }) => direction === 'receive' && frame.type === 'file-source-reject' && frame.requestId === requestId && frame.reason === 'unavailable'), request.requestId);
    const stale = { ...request, requestId: randomUUID(), requestSequence: 2, requestGeneration: randomUUID() };
    await pages[1].evaluate(({ memberId, frame }) => window.fixture.rtc.files.sendSourceControl(memberId, frame), { memberId: ids[0], frame: stale });
    await pages[0].waitForFunction((requestId) => window.fixture.controls.some(({ direction, frame }) => direction === 'receive' && frame.requestId === requestId), stale.requestId);
    assert.equal(await pages[0].evaluate(() => window.fixture.controls.filter(({ direction, frame }) => direction === 'send' && frame.type === 'file-offer').length), 0);
  });
  await check('closed-source-rejects-request-with-available-recovery-feedback', async () => {
    await group();
    const sourceId = randomUUID(); await first(0, 1, sourceId, 32769, 8);
    await pages[0].evaluate((sourceId) => window.fixture.owner.closeSource(sourceId), sourceId);
    const pending = await beginRequest(0, 1, sourceId);
    await pages[1].waitForFunction(({ memberId, requestId }) => {
      const current = window.fixture.owner.getRequest(memberId);
      return current?.requestId === requestId && current.state === 'rejected' && current.reason === 'unavailable';
    }, { memberId: ids[0], requestId: pending.requestId });
  });
  await check('source-capacity-32-and-per-peer-queue-remain-bounded', async () => {
    await group();
    const admitted = await pages[0].evaluate((memberId) => {
      const s = window.fixture;
      return s.owner.submit(Array.from({ length: 33 }, () => ({ sourceId: crypto.randomUUID(), file: s.makeFile({ sizeBytes: 1 }) })), [memberId]);
    }, ids[1]);
    assert.equal(admitted.admitted.length, 32); assert.equal(admitted.retained.length, 1);
    await pages[1].waitForFunction(() => window.fixture.events.some((event) => event.state === 'offered'));
    assert.equal(await pages[0].evaluate(() => window.fixture.owner.dispatch.size), 32);
    assert.equal(await pages[0].evaluate(() => window.fixture.controls.filter(({ direction, frame }) => direction === 'send' && frame.type === 'file-offer').length), 1);
    assert.equal(await pages[0].evaluate(() => window.fixture.stats.reads), 0);
  });
  await check('33-real-sources-close-and-old-first-retry-reply-request-stay-revoked', async () => {
    await group();
    const sourceId = randomUUID();
    await first(0, 1, sourceId, 32769, 91);
    await again(0, 1, sourceId, 32769, 91);
    const oldOffers = await pages[0].evaluate(() => window.fixture.controls
      .filter(({ direction, frame }) => direction === 'send' && frame.type === 'file-offer').map(({ frame }) => frame));
    const oldRequest = await pages[1].evaluate(() => window.fixture.controls
      .find(({ direction, frame }) => direction === 'send' && frame.type === 'file-source-request').frame);
    const history = [];
    for (let index = 0; index < 33; index++) {
      const currentId = index === 0 ? sourceId : randomUUID();
      if (index) await first(0, 1, currentId, 32769, 91 + index);
      await pages[1].evaluate(({ memberId, sourceId }) => window.fixture.owner.closeReceivedSource(memberId, sourceId), { memberId: ids[0], sourceId: currentId });
      await pages[0].evaluate(sourceId => window.fixture.owner.closeSource(sourceId), currentId);
      const sizes = await Promise.all(pages.map(page => page.evaluate(() => ({ records: window.fixture.owner.records().length, sources: window.fixture.owner.dispatch.size }))));
      assert.ok(sizes.every(size => size.records === 0 && size.sources === 0));
      history.push({ index, sourceId: currentId, sizes });
    }
    const offeredBefore = await pages[1].evaluate(() => window.fixture.events.filter(event => event.state === 'offered').length);
    const replays = [oldOffers[0], { ...oldOffers[0], transferId: randomUUID() }, oldOffers[1],
      { ...oldOffers[0], transferId: randomUUID(), sourceGeneration: randomUUID() }];
    for (const frame of replays) {
      await pages[0].evaluate(({ memberId, frame }) => window.fixture.rawSend(memberId, frame), { memberId: ids[1], frame });
      await pages[1].waitForFunction(transferId => window.fixture.controls.some(({ direction, frame }) =>
        direction === 'send' && frame.type === 'file-reject' && frame.transferId === transferId && frame.reason === 'declined'), frame.transferId);
    }
    const offerCount = await pages[0].evaluate(() => window.fixture.controls.filter(({ direction, frame }) => direction === 'send' && frame.type === 'file-offer').length);
    const requestCount = await pages[0].evaluate(requestId => window.fixture.controls.filter(({ direction, frame }) => direction === 'receive' && frame.requestId === requestId).length, oldRequest.requestId);
    await pages[1].evaluate(({ memberId, frame }) => window.fixture.rawSend(memberId, frame), { memberId: ids[0], frame: oldRequest });
    await pages[0].waitForFunction(({ requestId, count }) => window.fixture.controls.filter(({ direction, frame }) => direction === 'receive' && frame.requestId === requestId).length > count,
      { requestId: oldRequest.requestId, count: requestCount });
    assert.equal(await pages[0].evaluate(() => window.fixture.controls.filter(({ direction, frame }) => direction === 'send' && frame.type === 'file-offer').length), offerCount);
    assert.equal(await pages[1].evaluate(() => window.fixture.events.filter(event => event.state === 'offered').length), offeredBefore);
    report.recordTurnover = { history, replays, oldRequest, offeredBefore };
  });
  await check('32-live-records-reject-33rd-and-same-slot-retry-recovers-after-close', async () => {
    await group();
    const retained = [];
    for (let index = 0; index < 32; index++) {
      const sourceId = randomUUID();
      await first(0, 1, sourceId, 1025, index);
      await pages[0].evaluate(sourceId => window.fixture.owner.closeSource(sourceId), sourceId);
      retained.push(sourceId);
    }
    assert.equal(await pages[1].evaluate(() => window.fixture.owner.records().length), 32);
    const extra = randomUUID();
    await pages[0].evaluate(input => window.fixture.submit(input), { sourceId: extra, targets: [ids[1]], sizeBytes: 32769, seed: 201 });
    await pages[0].waitForFunction(sourceId => window.fixture.owner.dispatch.get(sourceId)?.targets[0]?.state === 'rejected'
      && window.fixture.owner.dispatch.get(sourceId).targets[0].cleanup === 'complete', extra);
    assert.equal(await pages[1].evaluate(sourceId => window.fixture.owner.records().some(record => record.sourceId === sourceId), extra), false);
    const firstOffer = await pages[0].evaluate(sourceId => window.fixture.controls.find(({ direction, frame }) => direction === 'send' && frame.type === 'file-offer' && frame.sourceId === sourceId).frame, extra);
    await pages[1].evaluate(({ memberId, sourceId }) => window.fixture.owner.closeReceivedSource(memberId, sourceId), { memberId: ids[0], sourceId: retained[0] });
    const retryId = await retryFirst(extra, 32769, 201);
    const retryOffer = await pages[0].evaluate(transferId => window.fixture.controls.find(({ direction, frame }) => direction === 'send' && frame.transferId === transferId).frame, retryId);
    assert.equal(retryOffer.sourceSlot, firstOffer.sourceSlot);
    assert.equal(retryOffer.sourceRevision, firstOffer.sourceRevision);
    assert.equal(retryOffer.sourceGeneration, firstOffer.sourceGeneration);
    assert.equal(await pages[1].evaluate(() => window.fixture.owner.records().length), 32);
    report.recordCapacity = { firstOffer, retryOffer, retained };
  });
  for (const refusal of ['busy', 'budget']) {
    await check(`first-${refusal}-before-registration-retries-after-newer-source`, async () => {
      await group();
      let blocker;
      if (refusal === 'busy') {
        const generation = await pages[0].evaluate(memberId => window.fixture.rtc.files.generations(memberId).local, ids[1]);
        blocker = { version: 4, type: 'file-offer', sourceId: randomUUID(), transferId: randomUUID(),
          sourceSlot: 31, sourceRevision: 1, sourceGeneration: generation, requestId: null, requestSequence: null, requestGeneration: null,
          name: 'held-first.bin', sizeBytes: 1, mediaType: '', chunkBytes: 16356 };
        await pages[0].evaluate(({ memberId, frame }) => window.fixture.rawSend(memberId, frame), { memberId: ids[1], frame: blocker });
        await waitEvent(1, blocker.transferId, ['offered']);
      } else {
        await pages[1].evaluate(() => { const resources = window.module.fileResources; window.fixture.budgetHold = resources.reserve(128 * 1024 * 1024 - resources.usedBytes); });
      }
      const sourceId = randomUUID();
      await pages[0].evaluate(input => window.fixture.submit(input), { sourceId, targets: [ids[1]], sizeBytes: 32769, seed: 211 });
      await pages[0].waitForFunction(sourceId => window.fixture.owner.dispatch.get(sourceId)?.targets[0]?.state === 'rejected'
        && window.fixture.owner.dispatch.get(sourceId).targets[0].cleanup === 'complete', sourceId);
      assert.equal(await pages[1].evaluate(sourceId => window.fixture.owner.records().some(record => record.sourceId === sourceId), sourceId), false);
      if (blocker) await pages[1].evaluate(({ memberId, transferId }) => window.fixture.rtc.files.cancel(memberId, transferId), { memberId: ids[0], transferId: blocker.transferId });
      else await pages[1].evaluate(() => window.fixture.budgetHold.release());
      await first(0, 1, randomUUID(), 32769, 212);
      await retryFirst(sourceId, 32769, 211);
    });
  }
  await check('record-close-awaits-real-first-opening-and-root-disposal', async () => {
    await group();
    const sourceId = randomUUID();
    const [transferId] = await submit(0, [1], sourceId);
    await pages[1].evaluate(({ memberId, transferId, sourceId }) => {
      const s = window.fixture;
      s.lateStats = { aborts: 0, writes: 0, closes: 0, closeSettled: false, rootSettled: false };
      void s.rtc.files.accept(memberId, transferId, () => new Promise(resolve => { s.releaseRecordOpening = resolve; })).catch(error => { s.lateStats.acceptError = error.name; });
      s.recordClose = s.owner.closeReceivedSource(memberId, sourceId);
      s.lateStats.sameClose = s.recordClose === s.owner.closeReceivedSource(memberId, sourceId);
      void s.recordClose.then(() => { s.lateStats.closeSettled = true; });
      s.recordRoot = Promise.allSettled([s.owner.dispose(), s.rtc.dispose()]).then(results => { s.lateStats.rootSettled = true; s.lateStats.rootResults = results.map(result => result.status); });
    }, { memberId: ids[0], transferId, sourceId });
    const held = await pages[1].evaluate(() => ({ stats: window.fixture.lateStats, records: window.fixture.owner.records(), usedBytes: window.module.fileResources.usedBytes }));
    assert.equal(held.stats.sameClose, true);
    assert.equal(held.stats.closeSettled, false);
    assert.equal(held.stats.rootSettled, false);
    assert.equal(held.records.length, 0);
    assert.ok(held.usedBytes > 0);
    await pages[1].evaluate(async () => {
      const s = window.fixture;
      s.releaseRecordOpening({ writtenBytes: 0, async write() { s.lateStats.writes++; }, async close() { s.lateStats.closes++; return { sizeBytes: 0 }; }, async abort() { s.lateStats.aborts++; } });
      await Promise.all([s.recordClose, s.recordRoot]);
    });
    const done = await pages[1].evaluate(() => ({ stats: window.fixture.lateStats, usedBytes: window.module.fileResources.usedBytes }));
    assert.equal(done.stats.aborts, 1);
    assert.equal(done.stats.writes, 0);
    assert.equal(done.stats.closes, 0);
    assert.deepEqual(done.stats.rootResults, ['fulfilled', 'fulfilled']);
    assert.equal(done.usedBytes, 0);
    report.recordLateOpening = { held, done };
  });
  for (const fault of ['throw', 'dispose', 'decline']) {
    await check(`offer-callback-${fault}-releases-unadmitted-reservation`, async () => {
      await group();
      await pages[1].evaluate((fault) => { window.fixture.fault.offered = fault; }, fault);
      const sourceId = randomUUID();
      const admitted = await pages[0].evaluate((input) => window.fixture.submit(input), { sourceId, targets: [ids[1]], sizeBytes: 1, seed: 0 });
      assert.deepEqual(admitted.admitted, [sourceId]);
      await pages[1].waitForFunction(() => window.fixture.controls.some(({ direction, frame }) => direction === 'receive' && frame.type === 'file-offer'));
      await pages[0].waitForFunction(() => window.fixture.events.some((event) => event.direction === 'send' && ['rejected', 'failed'].includes(event.state)));
      assert.equal(await pages[1].evaluate(() => window.fixture.events.filter((event) => event.state === 'offered').length), 0);
      assert.equal(await pages[1].evaluate(() => window.fixture.factoryCalls), 0);
      await disposeGroup();
    });
  }
  await check('cancel-removes-queued-source-request-before-native-send-and-new-action-recovers', async () => {
    await group();
    const sourceId = randomUUID();
    await first(0, 1, sourceId);
    await pages[1].evaluate(() => { window.fixture.fault.blockSourceRequests = true; });
    const pending = await beginRequest(0, 1, sourceId);
    await pages[1].waitForFunction(() => window.fixture.blockedSourceRequests > 0);
    await pages[1].evaluate(async ({ memberId, requestId }) => {
      const s = window.fixture;
      await s.owner.cancelRequest(memberId, requestId);
      s.fault.blockSourceRequests = false;
      s.channels.find(({ channel }) => channel.label === 'transfer-file-v1').channel.dispatchEvent(new Event('bufferedamountlow'));
    }, { memberId: ids[0], requestId: pending.requestId });
    // The next successful file action is an ordered-channel barrier. Any stale
    // queued request would precede it and would occupy the source's send slot.
    await again(0, 1, sourceId);
    assert.equal(await pages[0].evaluate(requestId => window.fixture.controls.filter(({ direction, frame }) =>
      direction === 'receive' && frame.type === 'file-source-request' && frame.requestId === requestId).length, pending.requestId), 0);
  });
  for (const action of ['first', 'request-before-offer', 'request-after-offer', 'request-manual-accept']) {
    await check(`download-preparation-stage-${action}-and-recovery`, async () => {
      await group();
      const sourceId = randomUUID();
      let transferId;
      if (action === 'first') [transferId] = await submit(0, [1], sourceId);
      else await first(0, 1, sourceId);
      await pages[1].evaluate(({ memberId, sourceId, transferId, action }) => {
        const s = window.fixture;
        s.restoreRegister = navigator.serviceWorker.register;
        navigator.serviceWorker.register = () => action === 'request-after-offer'
          ? new Promise((_resolve, reject) => { s.rejectRegistration = reject; })
          : Promise.reject(new DOMException('Injected download registration refusal', 'SecurityError'));
        s.fault.blockSourceRequests = action === 'request-before-offer';
        if (action === 'first') void s.rtc.files.accept(memberId, transferId).catch(() => {});
        else s.owner.request(memberId, sourceId, action === 'request-manual-accept' ? undefined
          : (source, signal) => window.module.openFileDownload(source.name, source.sizeBytes, signal));
      }, { memberId: ids[0], sourceId, transferId, action });
      if (action === 'request-after-offer') {
        await pages[1].waitForFunction(memberId => window.fixture.owner.getRequest(memberId)?.state === 'opening'
          && window.fixture.rejectRegistration, ids[0]);
        await pages[1].evaluate(() => window.fixture.rejectRegistration(new DOMException('Injected download registration refusal', 'SecurityError')));
      } else if (action === 'request-manual-accept') {
        await pages[1].waitForFunction(memberId => window.fixture.owner.getRequest(memberId)?.state === 'offered', ids[0]);
        await pages[1].evaluate(memberId => {
          const s = window.fixture;
          return s.owner.accept(memberId, s.owner.getRequest(memberId).requestId).catch(() => {});
        }, ids[0]);
      }
      await pages[1].waitForFunction(({ memberId, transferId, action }) => action === 'first'
        ? window.fixture.events.some(event => event.transferId === transferId && event.state === 'failed')
        : window.fixture.owner.getRequest(memberId)?.state === 'failed', { memberId: ids[0], transferId, action });
      const failure = await pages[1].evaluate(({ memberId, transferId, action }) => action === 'first'
        ? window.fixture.events.findLast(event => event.transferId === transferId && event.state === 'failed')
        : window.fixture.owner.getRequest(memberId), { memberId: ids[0], transferId, action });
      assert.equal(failure.errorName, 'SecurityError');
      assert.equal(failure.errorStage, 'download-worker-register');
      if (action === 'request-before-offer' || action === 'request-after-offer') assert.equal(failure.failureStage, 'download-prepare');
      await pages[1].evaluate(async ({ memberId, transferId, action }) => {
        const s = window.fixture;
        if (action === 'first') await s.rtc.files.cancel(memberId, transferId);
        else await s.owner.cancelRequest(memberId, s.owner.getRequest(memberId).requestId);
        navigator.serviceWorker.register = s.restoreRegister;
        s.fault.blockSourceRequests = false;
        s.channels.find(({ channel }) => channel.label === 'transfer-file-v1').channel.dispatchEvent(new Event('bufferedamountlow'));
      }, { memberId: ids[0], transferId, action });
      if (action !== 'request-before-offer') await pages[0].waitForFunction(sourceId =>
        window.fixture.owner.dispatch.get(sourceId).targets[0].cleanup === 'complete', sourceId);
      const remote = await pages[0].evaluate(sourceId => window.fixture.events.filter(event => event.sourceId === sourceId), sourceId);
      assert.ok(remote.every(event => !event.errorStage && event.errorName !== 'SecurityError'), 'v4 does not claim the remote download cause');
      report.preparationFaults ??= []; report.preparationFaults.push({ action, failure, remote });
      if (action === 'first') await retryFirst(sourceId, 262145, 0);
      else await again(0, 1, sourceId);
    });
  }
  await check('prepared-opening-rejection-after-session-handoff-releases-and-recovers', async () => {
    await group();
    const sourceId = randomUUID();
    await first(0, 1, sourceId);
    await pages[1].evaluate(({ memberId, sourceId }) => {
      const s = window.fixture;
      s.owner.request(memberId, sourceId, () => new Promise((_resolve, reject) => { s.rejectOpening = reject; }));
    }, { memberId: ids[0], sourceId });
    await pages[1].waitForFunction(memberId => window.fixture.owner.getRequest(memberId)?.state === 'opening', ids[0]);
    await pages[1].evaluate(() => window.fixture.rejectOpening(new DOMException('Injected opening refusal', 'NotAllowedError')));
    await pages[1].waitForFunction(memberId => window.fixture.owner.getRequest(memberId)?.state === 'failed', ids[0]);
    assert.equal(await pages[1].evaluate(memberId => window.fixture.owner.getRequest(memberId).errorName, ids[0]), 'NotAllowedError');
    assert.equal(await pages[1].evaluate(memberId => window.fixture.owner.getRequest(memberId).errorStage, ids[0]), 'receive-prepare');
    await pages[1].evaluate(async memberId => {
      const s = window.fixture;
      await s.owner.cancelRequest(memberId, s.owner.getRequest(memberId).requestId);
    }, ids[0]);
    await pages[0].waitForFunction(sourceId => window.fixture.owner.dispatch.get(sourceId).targets[0].cleanup === 'complete', sourceId);
    await again(0, 1, sourceId);
  });
  for (const failureStage of ['write', 'close']) {
    await check(`prepared-${failureStage}-and-abort-failure-retain-original-error-and-production-reservation`, async () => {
      await group();
      const sourceId = randomUUID();
      await first(0, 1, sourceId);
      await pages[1].evaluate(({ memberId, sourceId, failureStage }) => {
        const s = window.fixture;
        s.fault.expectedCleanupFailure = true;
        s.owner.request(memberId, sourceId, async () => {
          let writtenBytes = 0;
          return {
            get writtenBytes() { return writtenBytes; },
            async write(_offset, bytes) {
              if (failureStage === 'write') throw new DOMException('Injected write refusal', 'QuotaExceededError');
              writtenBytes += bytes.length;
            },
            async close() { throw new DOMException('Injected close refusal', 'QuotaExceededError'); },
            async abort() { throw new DOMException('Injected cleanup refusal', 'AbortCleanupError'); },
          };
        });
      }, { memberId: ids[0], sourceId, failureStage });
      await pages[1].waitForFunction(memberId => window.fixture.requests.some(request => request.memberId === memberId && request.state === 'failed')
        && window.fixture.errors.some(error => error.name === 'AbortCleanupError'), ids[0]);
      const observation = await pages[1].evaluate(({ memberId, sourceId }) => {
        const s = window.fixture;
        let admission;
        try { s.owner.request(memberId, sourceId); admission = 'accepted'; } catch (error) { admission = error.name; }
        return { request: s.requests.findLast(request => request.memberId === memberId && request.state === 'failed'), admission, usedBytes: window.module.fileResources.usedBytes,
          ready: s.rtc.files.ready(memberId), events: s.events, errors: s.errors };
      }, { memberId: ids[0], sourceId });
      assert.equal(observation.request.errorName, 'QuotaExceededError');
      assert.equal(observation.request.errorStage, `receive-${failureStage}`);
      assert.equal(observation.admission, 'InvalidStateError');
      assert.equal(observation.ready, false);
      assert.ok(observation.usedBytes > 0);
      assert.ok(observation.events.some(event => event.state === 'failed' && event.errorName === 'QuotaExceededError'
        && event.errorStage === `receive-${failureStage}`));
      report.cleanupFaults ??= [];
      report.cleanupFaults.push({ failureStage, observation });
      await disposeGroup();
    });
  }
  await verifyRtcFileLifecycle({ check, group, getPages: () => pages, ids, first, again, report });
  for (const legacyIndex of [0, 1]) {
    await check(`v3-v4-mixed-legacy-index-${legacyIndex}-text-isolation-and-file-capability`, async () => {
      await group({ legacyIndex });
      await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.channels.filter(({ channel }) => channel.label === 'transfer-file-v1').every(({ channel }) => channel.readyState === 'closed'))));
      await textBothDirections();
      const outcomes = [];
      for (let index = 0; index < 2; index++) {
        const outcome = await pages[index].evaluate((memberId) => {
          const s = window.fixture;
          let first, request;
          try { s.rtc.files.offer(memberId, s.makeFile({ sizeBytes: 1 })); first = 'accepted'; } catch (error) { first = error.name; }
          if (s.legacy) request = 'unsupported-api';
          else {
            try { s.rtc.files.sendSourceControl(memberId, { version: 4, type: 'file-source-request', sourceId: crypto.randomUUID(), requestId: crypto.randomUUID(), requestSequence: 1, requestGeneration: crypto.randomUUID() }); request = 'accepted'; }
            catch (error) { request = error.name; }
          }
          return { memberId, legacy: s.legacy, ready: s.rtc.files.ready(memberId), first, request, state: s.states[memberId] };
        }, ids[1 - index]);
        assert.equal(outcome.ready, false); assert.equal(outcome.first, 'InvalidStateError'); assert.equal(outcome.state, 'connected');
        assert.equal(outcome.request, index === legacyIndex ? 'unsupported-api' : 'InvalidStateError');
        outcomes.push(outcome);
      }
      const current = await pages[1 - legacyIndex].evaluate(() => ({
        failures: window.fixture.capabilities.filter((event) => !event.ready),
        hellos: window.fixture.controls.filter((event) => event.direction === 'receive' && event.frame.type === 'file-hello').map((event) => event.frame.version),
      }));
      assert.deepEqual(current.failures, [{ memberId: ids[legacyIndex], ready: false,
        reason: current.hellos.includes(3) ? 'version-mismatch' : 'channel-closed' }]);
      report.mixedVersion ??= []; report.mixedVersion.push({ legacyIndex, outcomes, current });
      await textBothDirections();
    });
  }
  await disposeGroup();
  assert.equal((report.pageErrors ?? []).length, 0);
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = { stage, name: error.name, message: error.message, stack: error.stack };
  console.error(`File request verification failed at ${stage}: ${error.name} ${error.message}`);
  process.exitCode = 1;
} finally {
  if (pages.length) {
    try { await disposeGroup(); }
    catch (error) { report.cleanupFailure = { name: error.name, message: error.message }; report.passed = false; process.exitCode = 1; }
  }
  for (const context of contexts) await context.close().catch(() => {});
  if (browser) await browser.close();
  for (const sink of sinks.values()) if (sink.handle) { await sink.handle.close(); sink.handle = null; }
  if (server) await new Promise((resolve) => server.close(resolve));
  report.cleanup = { browserConnected: browser?.isConnected() ?? false, openHostHandles: [...sinks.values()].filter((sink) => sink.handle).length,
    port, portClosed: port ? await new Promise((resolve) => { const socket = connect(port, '127.0.0.1'); socket.on('error', () => resolve(true)); socket.on('connect', () => { socket.destroy(); resolve(false); }); }) : true };
  await writeFile(`${out}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Report ${out}/report.json`);
}
