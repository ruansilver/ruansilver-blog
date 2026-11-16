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

const out = `output/s027-file-requests/run-${process.pid}`;
await mkdir(out, { recursive: true });
const results = [], samples = [], groups = [], sinks = new Map();
const ids = ['12345678-1234-4234-8234-123456789abc', '22345678-1234-4234-8234-123456789abc', '32345678-1234-4234-8234-123456789abc'];
const report = { results, samples, groups, scope: 'Real RTCPeerConnection, production file session/dispatch/integrity/reservation and host FileSink files. S027 explicitly accepts after a matched offer. Pre-opened production download sink handoff belongs to S028.' };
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

function setup({ selfId, members, legacy }) {
  const s = window.fixture = { selfId, members, legacy, events: [], requests: [], controls: [], text: [], sent: [], errors: [],
    pcs: [], channels: [], heldOffers: [], states: {}, capabilities: [], fault: {}, factoryCalls: 0,
    stats: { reads: 0, maxReadBytes: 0, writes: 0, maxWriteBytes: 0, closes: 0, aborts: 0,
      receivedChunks: 0, trustedChunks: 0, maxFrameBytes: 0, maxBufferedBytes: 0 } };
  const peerIds = members.filter((id) => id !== selfId);
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) {
      super(...args);
      s.pcs.push(this);
      this.addEventListener('datachannel', (event) => observe(event.channel, peerIds[s.pcs.indexOf(this)]));
    }
    createDataChannel(...args) {
      const channel = super.createDataChannel(...args);
      observe(channel, peerIds[s.pcs.indexOf(this)]);
      return channel;
    }
  };
  function observe(channel, memberId) {
    s.channels.push({ channel, memberId });
    const nativeSend = channel.send.bind(channel);
    channel.fixtureSend = nativeSend;
    channel.send = (data) => {
      if (channel.label === 'transfer-file-v1') {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength;
        s.stats.maxFrameBytes = Math.max(s.stats.maxFrameBytes, bytes);
        if (typeof data === 'string') {
          const frame = JSON.parse(data);
          s.controls.push({ direction: 'send', memberId, frame });
          if (s.fault.holdOffers && frame.type === 'file-offer' && frame.requestId) {
            s.heldOffers.push({ memberId, frame });
            return;
          }
        }
      }
      nativeSend(data);
      s.stats.maxBufferedBytes = Math.max(s.stats.maxBufferedBytes, channel.bufferedAmount);
    };
    channel.addEventListener('message', (event) => {
      if (channel.label !== 'transfer-file-v1') return;
      if (typeof event.data === 'string') s.controls.push({ direction: 'receive', memberId, frame: JSON.parse(event.data) });
      else { s.stats.receivedChunks++; s.stats.trustedChunks += Number(event.isTrusted); }
    });
  }
  s.rawSend = (memberId, frame) => {
    const entry = s.channels.find((entry) => entry.memberId === memberId && entry.channel.label === 'transfer-file-v1');
    if (!entry) throw new Error('File channel missing');
    entry.channel.fixtureSend(JSON.stringify(frame));
  };
  const callbacks = {
    states: (states) => { s.states = Object.fromEntries(states); },
    text: (event) => s.text.push(event), sent: (event) => s.sent.push(event),
    file: (event) => { s.events.push(event); s.owner?.transfer(event); },
    fileCapability: (event) => s.capabilities.push(event), fileCleanupError: (error) => s.errors.push(error),
  };
  if (!legacy) callbacks.sourceRequests = {
    control: (memberId, frame) => s.owner.control(memberId, frame),
    offered: (memberId, offer) => {
      if (s.fault.offered === 'throw') throw new DOMException('Injected offer callback failure', 'OperationError');
      if (s.fault.offered === 'dispose') { s.callbackDisposal = s.rtc.dispose(); return true; }
      if (s.fault.offered === 'decline') return false;
      return s.owner.offered(memberId, offer);
    },
  };
  s.rtc = window.module.createRtcSession(selfId, (target, payload) => { void window.relaySignal(target, payload); return true; }, callbacks);
  if (!legacy) s.owner = window.module.createFileRequests(s.rtc.files, {
    changed: (snapshot) => {
      s.requests.push(snapshot);
      if (s.fault.acceptOnOffered && snapshot.state === 'offered') {
        s.fault.acceptOnOffered = false;
        s.reentrantAccept = s.owner.accept(snapshot.memberId, snapshot.requestId, s.sinkFactory(snapshot.transferId));
        void s.reentrantAccept.catch((error) => { s.reentrantError = { name: error.name, message: error.message }; });
      }
    },
    cleanupError: (error) => s.errors.push(error),
  });
  s.makeFile = ({ sizeBytes, seed = 0, name = 'same-name.bin', mediaType = 'application/octet-stream' }) => {
    const parts = [];
    for (let offset = 0; offset < sizeBytes; offset += 65536) {
      parts.push(Uint8Array.from({ length: Math.min(65536, sizeBytes - offset) }, (_, i) => ((offset + i) * 31 + Math.floor((offset + i) / 251) + seed) & 255));
    }
    const file = new File(parts, name, { type: mediaType });
    file.arrayBuffer = () => { throw new Error('Whole File read forbidden'); };
    file.slice = (start, end) => {
      const blob = File.prototype.slice.call(file, start, end);
      return { async arrayBuffer() {
        s.stats.reads++;
        s.stats.maxReadBytes = Math.max(s.stats.maxReadBytes, end - start);
        return blob.arrayBuffer();
      } };
    };
    return file;
  };
  s.submit = ({ sourceId, targets, ...specification }) => s.owner.submit([{ sourceId, file: s.makeFile(specification) }], targets);
  s.sinkFactory = (id) => async () => {
    s.factoryCalls++;
    await window.hostOpen(id);
    let writtenBytes = 0;
    return {
      get writtenBytes() { return writtenBytes; },
      async write(offsetBytes, bytes) {
        if (offsetBytes !== writtenBytes) throw new Error('Non-contiguous write');
        s.stats.writes++;
        s.stats.maxWriteBytes = Math.max(s.stats.maxWriteBytes, bytes.byteLength);
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        await window.hostWrite(id, btoa(binary));
        writtenBytes += bytes.byteLength;
      },
      async close() { s.stats.closes++; await window.hostClose(id); return { sizeBytes: writtenBytes }; },
      async abort() { s.stats.aborts++; await window.hostClose(id); },
    };
  };
  s.acceptFirst = (memberId, transferId) => s.rtc.files.accept(memberId, transferId, s.sinkFactory(transferId));
  s.acceptRequest = (memberId, requestId, transferId) => s.owner.accept(memberId, requestId, s.sinkFactory(transferId));
}

async function disposeGroup() {
  if (!pages.length) return;
  const observations = [];
  for (const page of pages) {
    observations.push(await page.evaluate(async () => {
      const s = window.fixture;
      await s.owner?.dispose();
      await s.rtc.dispose();
      return { selfId: s.selfId, legacy: s.legacy, states: s.states, capabilities: s.capabilities,
        events: s.events, requests: s.requests, controls: s.controls, errors: s.errors, stats: s.stats,
        records: s.owner?.records(), usedBytes: window.module.fileResources?.usedBytes,
        channels: s.channels.map(({ channel, memberId }) => ({ memberId, label: channel.label, state: channel.readyState })) };
    }));
  }
  for (const snapshot of observations) {
    assert.equal(snapshot.usedBytes, 0, 'Every document releases production reservations after owner and RTC disposal');
    assert.equal(snapshot.errors.length, 0);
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
  for (const path of ['src/lib/transfer/file-protocol.ts', 'src/lib/transfer/file-session.ts', 'src/lib/transfer/file-dispatch.ts', 'src/lib/transfer/file-requests.ts', 'src/lib/transfer/rtc-session.ts', 'scripts/verify/verify-file-requests.mjs']) {
    report.inputs.push({ path, sha256: createHash('sha256').update(await readFile(path)).digest('hex') });
  }
  const compiled = await build({ stdin: { contents: "export {createRtcSession} from './src/lib/transfer/rtc-session.ts'; export {createFileRequests} from './src/lib/transfer/file-requests.ts'; export {fileResources} from './src/lib/transfer/file-resources.ts'; export {encodeFileControl, decodeFileControl, FILE_CHUNK_BYTES_MAX} from './src/lib/transfer/file-protocol.ts';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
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
      const first = { version: 4, type: 'file-offer', transferId, sourceId, requestId: null,
        requestSequence: null, requestGeneration: null, name: 'strict.bin', sizeBytes: 1,
        mediaType: 'application/octet-stream', chunkBytes: FILE_CHUNK_BYTES_MAX };
      const request = { version: 4, type: 'file-source-request', sourceId, requestId, requestSequence: 1, requestGeneration: generation };
      const offer = { ...first, requestId, requestSequence: 1, requestGeneration: generation };
      const frames = [{ version: 4, type: 'file-hello', generation }, first, request, offer,
        ...['unavailable', 'busy', 'metadata'].map((reason) => ({ ...request, type: 'file-source-reject', reason }))];
      for (const frame of frames) {
        if (JSON.stringify(decodeFileControl(encodeFileControl(frame), 4)) !== JSON.stringify(frame)) throw new Error('v4 roundtrip differs');
      }
      const malformed = [{ ...first, requestId }, { ...first, requestSequence: 1 }, { ...offer, requestSequence: 0 },
        { ...offer, requestGeneration: null }, { ...request, extra: true }, { ...request, requestSequence: Number.MAX_SAFE_INTEGER + 1 },
        { ...request, type: 'file-source-reject', reason: 'unknown' }, { version: 4, type: 'file-hello' },
        { ...first, sourceId: 'invalid' }, { ...offer, name: '../invalid' }, { ...offer, mediaType: '\n' }, { ...offer, sizeBytes: -1 }];
      let rejected = 0;
      for (const frame of malformed) {
        try { decodeFileControl(JSON.stringify(frame), 4); } catch (error) { if (error.name === 'DataError') { rejected++; continue; } throw error; }
        throw new Error('Invalid v4 frame accepted');
      }
      for (const [frame, version] of [[first, 3], [{ version: 3, type: 'file-hello' }, 4], [{ version: 3, type: 'file-hello', generation }, 3]]) {
        try { decodeFileControl(JSON.stringify(frame), version); } catch (error) { if (error.name === 'DataError') { rejected++; continue; } throw error; }
        throw new Error('Cross-version frame accepted');
      }
      return { roundtrips: frames.length, rejected, defaultVersion: 3, explicitPrototypeVersion: 4 };
    });
    assert.equal(report.protocol.rejected, 15);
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
  for (const field of ['sourceId', 'requestId', 'requestSequence', 'requestGeneration', 'name', 'sizeBytes', 'mediaType']) {
    await check(`mismatched-reply-${field}-never-opens-sink`, async () => {
      await group();
      const sourceId = randomUUID(); await first(0, 1, sourceId, 32769, 3);
      await pages[0].evaluate(() => { window.fixture.fault.holdOffers = true; });
      const pending = await beginRequest(0, 1, sourceId);
      await pages[0].waitForFunction(() => window.fixture.heldOffers.length === 1);
      const original = await pages[0].evaluate(() => window.fixture.heldOffers[0].frame);
      const changed = { ...original, [field]: field === 'sizeBytes' ? original.sizeBytes + 1 : field === 'requestSequence' ? original.requestSequence + 1 : ['sourceId', 'requestId', 'requestGeneration'].includes(field) ? randomUUID() : field === 'name' ? 'different.bin' : 'text/plain' };
      const factoryCalls = await pages[1].evaluate(() => window.fixture.factoryCalls);
      await pages[0].evaluate(({ memberId, frame }) => window.fixture.rawSend(memberId, frame), { memberId: ids[1], frame: changed });
      await pages[1].waitForFunction((transferId) => window.fixture.controls.some(({ direction, frame }) => direction === 'receive' && frame.type === 'file-offer' && frame.transferId === transferId), original.transferId);
      const current = await pages[1].evaluate((memberId) => window.fixture.owner.getRequest(memberId), ids[0]);
      assert.equal(current.requestId, pending.requestId);
      assert.equal(current.transferId, undefined);
      assert.equal(current.state, ['name', 'sizeBytes', 'mediaType'].includes(field) ? 'failed' : 'waiting');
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
      report.mixedVersion ??= []; report.mixedVersion.push({ legacyIndex, outcomes });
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
