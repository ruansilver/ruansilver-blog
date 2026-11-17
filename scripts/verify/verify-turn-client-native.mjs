import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const out = path.resolve('output/turn-client-native', `run-${process.pid}`);
await mkdir(out, { recursive: true });
const compiled = await build({ stdin: { contents: `export {createRtcSession} from './src/lib/transfer/rtc-session.ts';
  export {TurnCredentialFailure} from './src/lib/transfer/turn-credentials.ts';`, resolveDir: process.cwd() }, bundle: true, write: false,
  format: 'esm', platform: 'browser' });
const report = { method: 'Two isolated Chrome contexts with real host-only RTC/DataChannels. A test source supplies empty ICE servers and a getStats wrapper classifies the selected host candidate as relay to trigger production renewal and application-lease protection. Cloudflare allocations, credentials and billing are covered by separate live-service reports.', checks: [], passed: false };
const server = createServer((request, response) => {
  if (request.url === '/client.js') { response.writeHead(200, { 'Content-Type': 'text/javascript' }); response.end(compiled.outputFiles[0].text); }
  else { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end('<!doctype html><html><head><meta charset="utf-8"></head><body><h1>RTC native renewal verification</h1><script type="module">import{createRtcSession,TurnCredentialFailure}from"/client.js";window.createRtcSession=createRtcSession;window.TurnCredentialFailure=TurnCredentialFailure;</script></body></html>'); }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
report.runtime = { pid: process.pid, serverPort: server.address().port };
let browser;
const contexts = [], pages = [];
const routeTails = [Promise.resolve(), Promise.resolve()];
const errors = [];

function setup({ selfId, remoteId, credentialRefreshMs = 3600000, credentialTtlMs = 7200000, receiveFiles = false }) {
  const nativeNow = Date.now.bind(Date), NativePC = window.RTCPeerConnection;
  const state = window.fixture = { selfId, remoteId, offsetMs: 0, canSignal: true, dropAnswers: 0,
    forceRelay: false, pcs: [], channels: [], offers: [], answers: [], signals: [], text: [], sent: [], turn: [],
    credentialCalls: 0, rollbacks: 0, textNumber: 0, files: [], fileParts: [], receivedBytes: 0, denyCredentials: false, failureReason: null,
    selectedPairEvents: 0, observedTransports: new WeakSet(), paths: [], pathReads: 0, hideStats: false };
  Date.now = () => nativeNow() + state.offsetMs;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) { super(...args); state.pcs.push(this); this.addEventListener('datachannel', (event) => state.channels.push(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); state.channels.push(channel); return channel; }
    async createOffer(options) { const value = await super.createOffer(options); state.offers.push({ options, sdp: value.sdp }); return value; }
    async createAnswer(options) { const value = await super.createAnswer(options); state.answers.push(value.sdp); return value; }
    async setLocalDescription(value) {
      await super.setLocalDescription(value); if (value.type === 'rollback') state.rollbacks++;
      const ice = this.sctp?.transport?.iceTransport;
      if (ice && !state.observedTransports.has(ice)) {
        state.observedTransports.add(ice); ice.addEventListener('selectedcandidatepairchange', () => state.selectedPairEvents++);
      }
    }
    async getStats(...args) {
      state.pathReads++;
      const reports = await super.getStats(...args);
      if (state.hideStats) return new Map();
      if (!state.forceRelay) return reports;
      return new Map([...reports].map(([id, value]) => [id, value.type === 'local-candidate' ? { ...value, candidateType: 'relay' } : value]));
    }
  };
  state.nativeStats = async () => [...(await NativePC.prototype.getStats.call(state.pcs[0])).values()]
    .filter((item) => item.type === 'local-candidate' || item.type === 'remote-candidate')
    .map(({ type, candidateType, protocol }) => ({ type, candidateType, protocol }));
  state.rtc = window.createRtcSession(selfId, (_target, payload) => {
    if (!state.canSignal) return false;
    const signal = { ...payload, fromMemberId: selfId, fromRtcGeneration: `generation-${selfId}`, targetRtcGeneration: `generation-${remoteId}` };
    state.signals.push(signal);
    if (payload.description?.type === 'answer' && state.dropAnswers > 0) { state.dropAnswers--; return true; }
    void window.routeSignal(signal);
    return true;
  }, {
    states() {}, paths: (paths) => state.paths.push(Object.fromEntries(paths)), text: (value) => state.text.push(value), sent: (value) => state.sent.push(value),
    file: (event) => {
      state.files.push(event);
      if (receiveFiles && event.direction === 'receive' && event.state === 'offered') {
        let sinkState = 'open';
        void state.rtc.files.accept(remoteId, event.transferId, async (_offer, signal) => ({
          get state() { return sinkState; }, get writtenBytes() { return state.receivedBytes; },
          get committed() { return sinkState === 'delivered'; },
          async write(offset, bytes) {
            if (offset !== state.receivedBytes) throw new Error('Unexpected file offset');
            if (Math.floor((offset + bytes.length) / 262144) > Math.floor(offset / 262144)) {
              await new Promise((resolve) => setTimeout(resolve, 2500));
            }
            if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
            state.fileParts.push(bytes.slice()); state.receivedBytes += bytes.length;
          },
          async close() {
            const bytes = await new Blob(state.fileParts).arrayBuffer();
            const digest = await crypto.subtle.digest('SHA-256', bytes);
            state.fileDigest = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
            sinkState = 'delivered'; return { sizeBytes: bytes.byteLength };
          },
          async abort() { sinkState = 'aborted'; },
        })).catch((error) => { state.fileError = error.message; });
      }
    },
    turn: (value) => state.turn.push(value),
    turnSource: async () => {
      if (++state.credentialCalls === 1) await new Promise((resolve) => { state.start = resolve; });
      if (state.denyCredentials) throw state.failureReason ? new window.TurnCredentialFailure(state.failureReason) : new Error('Fixture temporary credential failure');
      return { iceServers: [], expiresAtMs: Date.now() + credentialTtlMs, refreshAfterMs: credentialRefreshMs };
    },
  }, `generation-${selfId}`);
  state.members = [{ memberId: selfId, rtcGeneration: `generation-${selfId}` }, { memberId: remoteId, rtcGeneration: `generation-${remoteId}` }];
  state.rtc.members(state.members);
  state.refresh = () => { state.offsetMs += 3600010; document.dispatchEvent(new Event('visibilitychange')); };
  state.fragment = () => state.pcs[0].remoteDescription.sdp.match(/^a=ice-ufrag:([^\r\n]+)/m)?.[1];
  state.beginTraffic = () => {
    state.initialPC = state.pcs[0]; state.initialChannels = [...state.channels];
    state.traffic = setInterval(() => state.rtc.sendText(`native renewal ${selfId} ${++state.textNumber}`), 50);
  };
}
async function check(name, work) { await work(); report.checks.push({ name, passed: true }); console.log(`PASS ${name}`); }
async function stable(page, minimumOffers = 0) {
  await page.waitForFunction((count) => {
    const f = window.fixture, pc = f.pcs[0];
    const fragment = (sdp) => sdp?.match(/^a=ice-ufrag:([^\r\n]+)/m)?.[1];
    return pc?.signalingState === 'stable' && pc?.connectionState === 'connected' && f.offers.length >= count
      && (!f.offers.length || fragment(pc.localDescription?.sdp) === fragment(f.offers.at(-1).sdp));
  }, minimumOffers, { timeout: 20000 });
}
async function receive(page, signal) {
  await page.evaluate(async (value) => { window.fixture.rtc.receive(value); for (let i = 0; i < 20; i++) await Promise.resolve(); }, signal);
}
async function openPair(configuration = {}) {
  for (let i = 0; i < 2; i++) {
    const context = await browser.newContext(); contexts.push(context);
    const page = await context.newPage(); page.setDefaultTimeout(20000); pages.push(page);
    page.on('pageerror', (error) => errors.push({ side: i, name: error.name, message: error.message }));
    await page.exposeFunction('routeSignal', (signal) => {
      const target = 1 - i;
      routeTails[target] = routeTails[target].then(() => receive(pages[target], signal)).catch((error) => errors.push({ side: target, message: error.message }));
      return routeTails[target];
    });
    await page.goto(origin); await page.waitForFunction(() => typeof window.createRtcSession === 'function');
    await page.evaluate(setup, { selfId: i ? 'z' : 'a', remoteId: i ? 'a' : 'z', ...configuration });
  }
  await Promise.all(pages.map((page) => page.evaluate(() => window.fixture.start())));
}
async function closePair() {
  const disposal = await Promise.allSettled(pages.map((page) => page.evaluate(async () => {
    const f = window.fixture;
    clearInterval(f?.traffic); await f?.rtc.dispose();
    const snapshots = f.paths.length, reads = f.pathReads;
    f.pcs[0]?.sctp?.transport?.iceTransport?.dispatchEvent(new Event('selectedcandidatepairchange'));
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 1100));
    return { snapshots, afterSnapshots: f.paths.length, reads, afterReads: f.pathReads,
      allClosed: f.pcs.every((pc) => pc.connectionState === 'closed') };
  })));
  await Promise.allSettled(contexts.splice(0).map((context) => context.close()));
  await Promise.allSettled(routeTails); pages.length = 0;
  routeTails[0] = routeTails[1] = Promise.resolve();
  report.disposals ??= [];
  report.disposals.push(...disposal.map((result) => result.status === 'fulfilled' ? result.value : { error: result.reason.message }));
  for (const result of disposal) {
    if (result.status === 'rejected') throw result.reason;
    const item = result.value;
    assert.equal(item.afterSnapshots, item.snapshots); assert.equal(item.afterReads, item.reads); assert.equal(item.allClosed, true);
  }
}
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browserVersion = browser.version();
  await openPair();
  await check('Native host pair connects with both original channels and bidirectional traffic', async () => {
    await Promise.all(pages.map((page) => stable(page)));
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.channels.length === 2
      && window.fixture.channels.every((channel) => channel.readyState === 'open'))));
    await Promise.all(pages.map((page) => page.evaluate(() => window.fixture.beginTraffic())));
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.sent.some((message) => message.recipients.every((recipient) => recipient.status === 'confirmed')))));
    report.actualCandidates = await pages[0].evaluate(() => window.fixture.nativeStats());
  });
  await check('Native getStats publishes direct paths for both real selected host pairs', async () => {
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.paths.at(-1)?.[window.fixture.remoteId] === 'direct')));
    report.nativePaths = await Promise.all(pages.map((page) => page.evaluate(async () => ({
      latest: window.fixture.paths.at(-1), candidates: await window.fixture.nativeStats(),
    }))));
    assert.ok(report.actualCandidates.every((candidate) => candidate.candidateType === 'host'));
  });
  await check('Native periodic observation tracks controlled relay and missing stats without a route event', async () => {
    await pages[0].evaluate(() => { window.fixture.forceRelay = true; });
    await pages[0].waitForFunction(() => window.fixture.paths.at(-1)?.z === 'relay');
    await pages[0].evaluate(() => { window.fixture.hideStats = true; });
    await pages[0].waitForFunction(() => window.fixture.paths.at(-1)?.z === 'unknown');
    await pages[0].evaluate(() => { window.fixture.forceRelay = false; window.fixture.hideStats = false; });
    await pages[0].waitForFunction(() => window.fixture.paths.at(-1)?.z === 'direct');
    report.controlledPaths = await pages[0].evaluate(() => window.fixture.paths);
  });
  const fragments = [await pages[0].evaluate(() => window.fixture.fragment())];
  await check('Native renewal changes real answer ICE fragment and preserves PC/DC objects', async () => {
    await pages[0].evaluate(() => { window.fixture.forceRelay = true; window.fixture.refresh(); });
    await stable(pages[0], 2); fragments.push(await pages[0].evaluate(() => window.fixture.fragment()));
    assert.notEqual(fragments[1], fragments[0]);
    await pages[0].waitForFunction(() => window.fixture.paths.at(-1)?.z === 'relay');
  });
  await check('Native failed signaling renewal rolls back and recovers after transport resumes', async () => {
    await pages[0].evaluate(() => { window.fixture.canSignal = false; window.fixture.refresh(); });
    await pages[0].waitForFunction(() => window.fixture.rollbacks === 1 && window.fixture.pcs[0].signalingState === 'stable');
    await pages[0].evaluate(() => { window.fixture.canSignal = true; });
    await stable(pages[0], 4); fragments.push(await pages[0].evaluate(() => window.fixture.fragment()));
    assert.notEqual(fragments[2], fragments[1]);
  });
  let previousAnswer;
  await check('Native missing answer retries the same SDP and receiver reuses the cached answer', async () => {
    const answersBefore = await pages[1].evaluate(() => window.fixture.answers.length);
    await pages[1].evaluate(() => { window.fixture.dropAnswers = 1; });
    await pages[0].evaluate(() => window.fixture.refresh());
    await pages[1].waitForFunction((count) => window.fixture.answers.length === count + 1 && window.fixture.dropAnswers === 0, answersBefore);
    previousAnswer = await pages[1].evaluate(() => window.fixture.signals.filter((signal) => signal.description?.type === 'answer').at(-1));
    await stable(pages[0], 5);
    assert.equal(await pages[0].evaluate(() => window.fixture.offers.length), 5);
    assert.equal(await pages[1].evaluate(() => window.fixture.answers.length), answersBefore + 1);
    fragments.push(await pages[0].evaluate(() => window.fixture.fragment()));
    assert.notEqual(fragments[3], fragments[2]);
  });
  await check('Native next restart ignores a prior answer and accepts its own real answer', async () => {
    await pages[1].evaluate(() => { window.fixture.dropAnswers = 1; });
    const answersBefore = await pages[1].evaluate(() => window.fixture.answers.length);
    await pages[0].evaluate(() => window.fixture.refresh());
    await pages[1].waitForFunction((count) => window.fixture.answers.length === count + 1 && window.fixture.dropAnswers === 0, answersBefore);
    const currentAnswer = await pages[1].evaluate(() => window.fixture.signals.filter((signal) => signal.description?.type === 'answer').at(-1));
    await receive(pages[0], previousAnswer);
    assert.equal(await pages[0].evaluate(() => window.fixture.pcs[0].signalingState), 'have-local-offer');
    assert.equal(await pages[0].evaluate(() => window.fixture.fragment()), fragments[3]);
    await receive(pages[0], currentAnswer); await stable(pages[0], 6);
    fragments.push(await pages[0].evaluate(() => window.fixture.fragment()));
    assert.notEqual(fragments[4], fragments[3]);
    await receive(pages[0], currentAnswer); await stable(pages[0], 6);
  });
  await check('Continuous acknowledged traffic keeps exact native PC/DC identities throughout restarts', async () => {
    report.sides = await Promise.all(pages.map((page) => page.evaluate(() => {
      const f = window.fixture;
      return { samePC: f.initialPC === f.pcs[0] && f.pcs.length === 1,
        sameChannels: f.channels.length === 2 && f.channels.every((channel, i) => channel === f.initialChannels[i] && channel.readyState === 'open'),
        received: f.text.length, confirmed: f.sent.filter((message) => message.recipients.every((recipient) => recipient.status === 'confirmed')).length,
        offers: f.offers.length, answers: f.answers.length, rollbacks: f.rollbacks, selectedPairEvents: f.selectedPairEvents,
        pathSnapshots: f.paths, statsReads: f.pathReads };
    })));
    assert.ok(report.sides.every((side) => side.samePC && side.sameChannels && side.received > 20 && side.confirmed > 20));
    assert.ok(report.sides.every((side) => side.selectedPairEvents > 0));
    assert.deepEqual(errors, []);
  });
  report.answerIceFragments = fragments;
  await closePair();
  await check('Native one-MiB file survives real-time renewals and signaling recovery with independent hash agreement', async () => {
    await openPair({ credentialRefreshMs: 2000, receiveFiles: true });
    await Promise.all(pages.map((page) => stable(page)));
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.rtc.files.ready(window.fixture.remoteId))));
    await Promise.all(pages.map((page) => page.evaluate(() => window.fixture.beginTraffic())));
    await pages[0].evaluate(() => {
      const f = window.fixture; f.forceRelay = true;
      const bytes = Uint8Array.from({ length: 1048576 }, (_, i) => (i * 31 + Math.floor(i / 251)) & 255);
      f.fileId = f.rtc.files.offer(f.remoteId, new File([bytes], 'native-renewal-fixture.bin'));
    });
    await pages[1].waitForFunction(() => window.fixture.receivedBytes >= 262144);
    await pages[0].evaluate(() => { window.fixture.canSignal = false; });
    await pages[0].waitForFunction(() => window.fixture.rollbacks >= 1);
    assert.equal(await pages[0].evaluate(() => window.fixture.files.some((event) => event.state === 'delivered')), false);
    await pages[0].evaluate(() => { window.fixture.canSignal = true; });
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.files.some((event) => event.state === 'delivered'), null, { timeout: 30000 })));
    const digest = createHash('sha256').update(Buffer.from(Uint8Array.from({ length: 1048576 }, (_, i) => (i * 31 + Math.floor(i / 251)) & 255))).digest('hex');
    report.file = await pages[1].evaluate(() => ({ sizeBytes: window.fixture.receivedBytes, sha256: window.fixture.fileDigest,
      delivered: window.fixture.files.some((event) => event.direction === 'receive' && event.state === 'delivered'),
      failure: window.fixture.fileError ?? null }));
    report.file.sourceSha256 = digest; report.file.sink = 'Injected bounded browser byte sink with 2500ms delay per 256KiB boundary';
    assert.equal(report.file.sizeBytes, 1048576); assert.equal(report.file.sha256, digest); assert.equal(report.file.delivered, true);
    assert.equal(report.file.failure, null);
    const identities = await Promise.all(pages.map((page) => page.evaluate(() => {
      const f = window.fixture;
      return { samePC: f.pcs.length === 1 && f.pcs[0] === f.initialPC,
        sameChannels: f.channels.length === 2 && f.channels.every((channel, i) => channel === f.initialChannels[i] && channel.readyState === 'open'),
        offers: f.offers.length, rollbacks: f.rollbacks, confirmed: f.sent.filter((message) => message.recipients.every((recipient) => recipient.status === 'confirmed')).length };
    })));
    report.file.identities = identities;
    assert.ok(identities.every((item) => item.samePC && item.sameChannels && item.confirmed > 5));
    assert.ok(identities[0].offers >= 3 && identities[0].rollbacks >= 1); assert.deepEqual(errors, []);
  });
  await check('Native signaling restoration refreshes a failed lease immediately and leaves healthy leases cached', async () => {
    await pages[0].evaluate(() => { window.fixture.denyCredentials = true; });
    await pages[0].waitForFunction(() => window.fixture.turn.at(-1)?.available === false);
    const before = await pages[0].evaluate(() => ({ calls: window.fixture.credentialCalls, offers: window.fixture.offers.length }));
    await pages[0].evaluate(() => {
      window.fixture.denyCredentials = false;
      window.fixture.rtc.signalingRestored(); window.fixture.rtc.signalingRestored();
    });
    await pages[0].waitForFunction((count) => window.fixture.credentialCalls === count + 1
      && window.fixture.turn.at(-1)?.available === true, before.calls);
    await stable(pages[0], before.offers + 1);
    const after = await pages[0].evaluate(async () => {
      const f = window.fixture; f.rtc.signalingRestored();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      return { calls: f.credentialCalls, samePC: f.pcs.length === 1 && f.pcs[0] === f.initialPC,
        sameChannels: f.channels.length === 2 && f.channels.every((channel, i) => channel === f.initialChannels[i] && channel.readyState === 'open') };
    });
    assert.equal(after.calls, before.calls + 1); assert.equal(after.samePC, true); assert.equal(after.sameChannels, true);
  });
  await closePair();
  await check('Native explicit budget protection closes selected relay PC and both channels immediately', async () => {
    await openPair(); await Promise.all(pages.map((page) => stable(page)));
    await pages[0].evaluate(() => {
      const f = window.fixture; f.forceRelay = true; f.denyCredentials = true; f.failureReason = 'turn-budget-exhausted'; f.refresh();
    });
    await pages[0].waitForFunction(() => window.fixture.turn.at(-1)?.reason === 'turn-budget-exhausted'
      && window.fixture.pcs[0].connectionState === 'closed' && window.fixture.channels.every((channel) => channel.readyState === 'closed'));
  });
  await closePair();
  await check('Native verified host path keeps acknowledged traffic under explicit budget protection', async () => {
    await openPair(); await Promise.all(pages.map((page) => stable(page)));
    await pages[0].evaluate(() => { const f = window.fixture; f.denyCredentials = true; f.failureReason = 'turn-budget-exhausted'; f.refresh(); });
    await pages[0].waitForFunction(() => window.fixture.turn.at(-1)?.reason === 'turn-budget-exhausted');
    const sent = await pages[0].evaluate(() => window.fixture.rtc.sendText('host survives explicit relay protection'));
    await pages[0].waitForFunction((id) => window.fixture.sent.some((message) => message.id === id
      && message.recipients.every((recipient) => recipient.status === 'confirmed')), sent.message.id);
    assert.equal(await pages[0].evaluate(() => window.fixture.pcs[0].connectionState), 'connected');
  });
  await check('Native selected-pair event rechecks a protected connected path without a connection state transition', async () => {
    const before = await pages[0].evaluate(() => {
      const f = window.fixture, pc = f.pcs[0], ice = pc.sctp.transport.iceTransport;
      const result = { connection: pc.connectionState, supportsEvent: 'onselectedcandidatepairchange' in ice };
      f.forceRelay = true; ice.dispatchEvent(new Event('selectedcandidatepairchange'));
      return result;
    });
    assert.equal(before.connection, 'connected'); assert.equal(before.supportsEvent, true);
    await pages[0].waitForFunction(() => window.fixture.pcs[0].connectionState === 'closed');
  });
  await closePair();
  await check('Native transient failure retains relay to its real-time application deadline then closes it', async () => {
    await openPair({ credentialRefreshMs: 1000, credentialTtlMs: 3500 }); await Promise.all(pages.map((page) => stable(page)));
    await pages[0].evaluate(() => { window.fixture.forceRelay = true; window.fixture.denyCredentials = true; });
    await pages[0].waitForFunction(() => window.fixture.turn.at(-1)?.available === false);
    assert.equal(await pages[0].evaluate(() => window.fixture.pcs[0].connectionState), 'connected');
    await pages[0].waitForFunction(() => window.fixture.turn.some((event) => event.reason === 'turn-credentials-expired')
      && window.fixture.pcs[0].connectionState === 'closed');
  });
  await closePair();
  await check('Native verified host path continues after the application relay deadline', async () => {
    await openPair({ credentialRefreshMs: 1000, credentialTtlMs: 3500 }); await Promise.all(pages.map((page) => stable(page)));
    await Promise.all(pages.map((page) => page.evaluate(() => { window.fixture.denyCredentials = true; })));
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.fixture.turn.some((event) => event.reason === 'turn-credentials-expired'))));
    const sent = await pages[0].evaluate(() => window.fixture.rtc.sendText('host survives application relay expiry'));
    await pages[0].waitForFunction((id) => window.fixture.sent.some((message) => message.id === id
      && message.recipients.every((recipient) => recipient.status === 'confirmed')), sent.message.id);
    assert.equal(await pages[0].evaluate(() => window.fixture.pcs[0].connectionState), 'connected');
  });
  assert.deepEqual(errors, []);
  report.passed = true;
} catch (error) {
  report.failure = { name: error.name, message: error.message, stack: error.stack };
  report.diagnostic = await Promise.all(pages.map((page) => page.evaluate(() => ({
    files: window.fixture.files, receivedBytes: window.fixture.receivedBytes,
    digest: window.fixture.fileDigest, error: window.fixture.fileError, paths: window.fixture.paths,
  })).catch(() => ({ closed: true }))));
}
finally {
  try { await closePair(); }
  catch (error) { report.passed = false; report.cleanupFailure = { name: error.name, message: error.message }; }
  const cleanup = await Promise.allSettled([browser?.close(), new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))]);
  for (const result of cleanup) if (result.status === 'rejected') {
    report.passed = false; report.cleanupFailure = { name: result.reason.name, message: result.reason.message };
  }
  report.cleanup = { browserClosed: !browser?.isConnected(), serverClosed: !server.listening };
  await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json'), failure: report.failure }));
if (!report.passed) process.exitCode = 1;
