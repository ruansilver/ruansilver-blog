import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { buildFileV4Product } from './transfer-file-v4-product.mjs';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { exitHistoricalTransferRoom } from './transfer-room-controls.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const oldHint = '收到的文件传输数据异常，请双方退出房间后重新加入';
const newHint = '双方文件传输版本不一致，请双方刷新页面后重新加入';

// Transparent observers only: no member sorting, hello replacement, gates,
// synthetic events, private peer access, or changes to production deadlines.
function observeMixed() {
  const s = window.__mixed = { pcs: [], channels: [], frames: [], channelEvents: [], joins: [],
    reads: { slice: 0, arrayBuffer: 0, stream: 0 }, interactions: [], timers: new Map() };
  for (const name of Object.keys(s.reads)) {
    const original = File.prototype[name];
    File.prototype[name] = function(...args) { s.reads[name]++; return Reflect.apply(original, this, args); };
  }
  const timeout = window.setTimeout, clear = window.clearTimeout;
  window.setTimeout = function(callback, delay, ...args) {
    if (typeof callback !== 'function') return timeout.call(this, callback, delay, ...args);
    const id = timeout.call(this, function(...values) { s.timers.delete(id); return Reflect.apply(callback, this, values); }, delay, ...args);
    if ([100, 250, 5000, 10000, 15000, 30000].includes(delay)) s.timers.set(id, delay);
    return id;
  };
  window.clearTimeout = function(id) { s.timers.delete(id); return clear.call(this, id); };
  document.addEventListener('pointermove', event => s.interactions.push({ trusted: event.isTrusted,
    pointerType: event.pointerType, visible: document.visibilityState === 'visible', atMs: Date.now() }), true);
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', event => {
        const frame = JSON.parse(event.data);
        if (['join-accepted', 'resume-accepted'].includes(frame.type)) s.joins.push({
          memberId: frame.memberId, members: frame.members, trusted: event.isTrusted });
      });
    }
  };
  const PC = window.RTCPeerConnection;
  const watch = (pc, channel, origin) => {
    const pcIndex = s.pcs.indexOf(pc), channelIndex = s.channels.length;
    const item = { channel, pcIndex, origin }; s.channels.push(item);
    const record = (data, direction, trusted) => {
      const frame = typeof data === 'string' ? JSON.parse(data) : { type: 'binary', sizeBytes: data.byteLength ?? data.size };
      s.frames.push({ direction, trusted, frame, channelIndex, pcIndex, label: channel.label, atMs: Date.now(),
        textChannels: s.channels.flatMap((entry, index) => entry.channel.label === 'transfer-text-v1'
          ? [{ index, pcIndex: entry.pcIndex, state: entry.channel.readyState }] : []) });
    };
    const send = channel.send;
    channel.send = function(data) { const result = Reflect.apply(send, this, [data]); record(data, 'sent'); return result; };
    channel.addEventListener('message', event => record(event.data, 'received', event.isTrusted));
    for (const type of ['open', 'close', 'error']) channel.addEventListener(type, event =>
      s.channelEvents.push({ type, channelIndex, pcIndex, trusted: event.isTrusted, atMs: Date.now() }));
  };
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); s.pcs.push(this); this.addEventListener('datachannel', event => watch(this, event.channel, 'received')); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); watch(this, channel, 'created'); return channel; }
  };
}

// Public module host. Only fileCatalog opts into production v5; the legacy
// sourceRequests/controller path is not modified or used for the new endpoint.
function startModule() {
  const s = window.__v5 = { text: [], sent: [], reads: [], capabilities: [], files: [], catalog: [], requests: [],
    stopped: [], errors: [], states: {}, sinkCalls: 0 };
  s.room = window.modules.createRoomSession({
    joined(room) {
      s.id = room.memberId; s.code = room.roomCode; s.members = room.members;
      s.generation = room.members.find(member => member.memberId === s.id).rtcGeneration;
      s.rtc = window.modules.createRtcSession(s.id, (id, payload) => s.room.sendSignal(id, payload), {
        states: states => { s.states = Object.fromEntries(states); },
        text: message => s.text.push(message), sent: message => s.sent.push(structuredClone(message)),
        textRead: receipt => s.reads.push(receipt), file: event => s.files.push(event),
        fileCapability: event => s.capabilities.push({ ...event, atMs: Date.now() }),
        fileCleanupError: event => s.errors.push(event),
        fileCatalog: {
          received: (memberId, event) => s.catalog.push({ memberId, event }),
          changed: (memberId, event) => s.catalog.push({ memberId, event }),
          stopped: memberId => s.stopped.push(memberId),
          requested: (memberId, request) => s.requests.push({ memberId, request }),
          requestChanged: (memberId, event) => s.requests.push({ memberId, event }),
          requestReleased: (memberId, request) => s.requests.push({ memberId, request }),
        },
      }, s.generation);
      s.rtc.members(room.members);
    },
    members(members) { s.members = members; s.rtc?.members(members); },
    signal(signal) { s.rtc?.receive(signal); }, signalFailed(error) { s.rtc?.signalFailed(error); },
    failed(reason) { s.errors.push(reason); },
  });
  s.stop = async () => { s.room.dispose(); await s.rtc?.dispose(); };
}

async function snapshot(page) {
  return page.evaluate(() => {
    const s = window.__mixed, p = window.__downloadProbe, v5 = window.__v5, old = window.__catalogOwner?.();
    return { joins: s.joins, frames: s.frames, channelEvents: s.channelEvents, interactions: s.interactions,
      pcs: s.pcs.map(pc => ({ state: pc.connectionState, signaling: pc.signalingState })),
      channels: s.channels.map(({ channel, pcIndex, origin }, index) => ({ index, pcIndex, origin,
        label: channel.label, protocol: channel.protocol, ordered: channel.ordered,
        maxRetransmits: channel.maxRetransmits, maxPacketLifeTime: channel.maxPacketLifeTime,
        state: channel.readyState, bufferedAmount: channel.bufferedAmount })),
      reads: s.reads, timers: Array.from(s.timers.values()),
      reservedBytes: (window.modules?.fileResources ?? window.__catalogResources).usedBytes,
      downloads: p.downloads, channelFailures: p.channelFailures, pickerCalls: p.pickerCalls, beforeUnload: p.beforeUnload.size,
      iframes: document.querySelectorAll('iframe').length,
      ...(v5 ? { module: { id: v5.id, generation: v5.generation, members: v5.members, states: v5.states,
        capabilities: v5.capabilities, files: v5.files, catalog: v5.catalog, requests: v5.requests,
        sent: v5.sent, text: v5.text, receipts: v5.reads, stopped: v5.stopped, errors: v5.errors, sinkCalls: v5.sinkCalls } }
        : { product: { screen: old.view.screen, selfId: old.view.selfId, capabilities: Array.from(old.fileCapabilities),
          messages: old.view.messages, drafts: old.fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, name: file.name, size: file.size })),
          sourceCount: old.fileDispatch?.size ?? 0, received: old.fileRequests?.records() ?? [] } }),
    };
  });
}

function verifyFileIsolation(states) {
  for (const state of states) {
    const fileFrames = state.frames.filter(entry => entry.label === 'transfer-file-v1');
    assert.ok(fileFrames.every(entry => entry.frame.type === 'file-hello'), 'No catalog, request, offer, or binary may cross versions');
    assert.deepEqual(state.reads, { slice: 0, arrayBuffer: 0, stream: 0 });
    assert.deepEqual(state.downloads, []); assert.equal(state.pickerCalls, 0); assert.equal(state.iframes, 0);
    assert.equal(state.reservedBytes, 0); // No payload or control reservation remains after file shutdown.
    assert.equal(state.channels.filter(channel => channel.state === 'open').length, 1);
    assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].state, 'connected');
  }
  assert.deepEqual(states[0].module.catalog, []); assert.deepEqual(states[0].module.requests, []);
  assert.deepEqual(states[0].module.files, []); assert.equal(states[0].module.sinkCalls, 0);
  assert.equal(states[1].product.sourceCount, 0); assert.deepEqual(states[1].product.received, []);
  assert.ok(states[1].product.messages.every(message => !message.file));
}

async function textBothDirections(current, old, attempt, round) {
  const text = `v5 mixed ${attempt} ${round}`;
  const sent = await current.evaluate(text => window.__v5.rtc.sendText(text), text);
  assert.ok(sent.message, JSON.stringify(sent));
  const target = sent.message.recipients[0];
  assert.equal(sent.message.recipients.length, 1); assert.equal(target.textReadSupported, true);
  await current.waitForFunction(id => window.__v5.sent.some(message => message.id === id
    && message.recipients.every(recipient => recipient.status === 'confirmed')), sent.message.id);
  await old.waitForFunction(id => window.__catalogOwner().view.messages.some(message => message.id === id), sent.message.id);
  // The old product's own trusted interaction policy performs capture.
  await old.bringToFront();
  await old.mouse.move(40 + round * 10, 40 + round * 10);
  await old.mouse.move(80 + round * 10, 65 + round * 10);
  await current.waitForFunction(({ sequence, target }) => window.__v5.reads.some(receipt =>
    receipt.sequence === sequence && receipt.memberId === target.memberId
    && receipt.rtcGeneration === target.rtcGeneration && receipt.peerConnectionId === target.peerConnectionId),
  { sequence: sent.message.sequence, target });
  const reverseText = `v4 mixed ${attempt} ${round}`;
  await old.getByLabel('输入消息').fill(reverseText);
  await old.getByLabel('输入消息').press('Enter');
  await old.waitForFunction(text => window.__catalogOwner().view.messages.some(message => message.text === text
    && message.textReceipt?.recipients.length === 1 && message.textReceipt.recipients[0].status === 'confirmed'), reverseText);
  const reverse = await old.evaluate(text => window.__catalogOwner().view.messages.find(message => message.text === text).textReceipt, reverseText);
  await current.waitForFunction(id => window.__v5.text.some(message => message.id === id), reverse.id);
  assert.equal(await current.evaluate(() => window.__v5.rtc.textReads.capture()), 1);
  await old.waitForFunction(id => window.__catalogOwner().view.messages.find(message => message.id === id)
    ?.textReceipt?.recipients[0].readStatus === 'read', reverse.id);
  const [newState, oldState] = await Promise.all([snapshot(current), snapshot(old)]);
  const reverseTarget = reverse.recipients[0];
  assert.equal(reverseTarget.memberId, newState.module.id);
  assert.equal(reverseTarget.rtcGeneration, newState.module.generation);
  assert.ok(Number.isSafeInteger(reverseTarget.peerConnectionId));
  for (const [state, message] of [[newState, sent.message], [oldState, reverse]]) {
    for (const type of ['text-ack', 'text-read']) assert.ok(state.frames.some(entry => entry.direction === 'received'
      && entry.trusted && entry.frame.type === type && entry.frame.sequence === message.sequence), `${type} must match this message`);
  }
  assert.ok(oldState.interactions.some(event => event.trusted && event.pointerType === 'mouse' && event.visible));
  return { fromV5: { ...sent.message, ack: newState.module.sent.find(message => message.id === sent.message.id),
    read: newState.module.receipts.find(receipt => receipt.sequence === sent.message.sequence && receipt.memberId === target.memberId) },
  fromV4: oldState.product.messages.find(message => message.id === reverse.id).textReceipt };
}

export async function verifyFileCatalogMixedBrowser({ base, signed, out }) {
  out = path.join(out, 'file-catalog-mixed');
  await mkdir(out, { recursive: true });
  const frozen = await buildFileV4Product(path.join(out, 'v4'), { observe: true });
  const bundle = await build({ stdin: { contents: `export { createRoomSession } from './src/lib/transfer/room-session.ts';
    export { createRtcSession } from './src/lib/transfer/rtc-session.ts';
    export { fileResources } from './src/lib/transfer/file-resources.ts';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true });
  const inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => {
    const bytes = await readFile(file); return { path: file, sizeBytes: bytes.length, sha256: sha256(bytes) };
  }));
  const report = { startedAt: new Date().toISOString(), historical: frozen.manifest,
    current: { inputs, scriptSha256: sha256(bundle.outputFiles[0].text) }, checks: [], attempts: [], errors: [],
    scope: 'Current production v5 RoomSession/RTC/catalog/content modules versus pinned complete v4 frontend; authenticated local Pages/DO and native system Chrome in isolated contexts. Historical closure observation is read-only. Current page shell/CSS/server are not historical. No complete v5 product, SW delivery, TURN, or personal-profile claim.' };
  const check = name => { report.checks.push({ name, passed: true }); console.log('PASS ' + name); };
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  const roles = new Set();
  try {
    // This is a source mapping check, explicitly separate from new-product UI.
    const controller = await readFile('src/lib/transfer/transfer-controller.ts', 'utf8');
    const hintPath = 'src/lib/transfer/file-failure-hints.ts', hintSource = await readFile(hintPath, 'utf8');
    assert.ok(controller.includes("import { FILE_CHANNEL_HINTS, fileChannelHint } from './file-failure-hints';"));
    assert.ok(controller.includes('fileChannelHint(capability.reason)'));
    assert.ok(hintSource.includes(`'version-mismatch': '${newHint}'`));
    report.currentHintMapping = { path: hintPath, sha256: sha256(hintSource),
      consumer: { path: 'src/lib/transfer/transfer-controller.ts', sha256: sha256(controller) }, hint: newHint, sourceOnly: true };
    check('current-version-hint-source-mapping');
    for (let attempt = 0; attempt < 16 && roles.size < 2; attempt++) {
      const contexts = [], pages = [];
      const result = { attempt, downloadRequests: [] }; report.attempts.push(result);
      report.stage = `attempt-${attempt}-join`;
      try {
        for (const kind of ['v5', 'v4']) {
          const context = await browser.newContext({ extraHTTPHeaders: {
            'Cf-Access-Jwt-Assertion': await signed({ sub: `file-mixed-${process.pid}-${attempt}-${kind}` }),
          } });
          contexts.push(context);
          // Use one init script to keep observer layering deterministic.
          await context.addInitScript({ content: `(${observeProduct})(); (${observeMixed})();` });
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
            route.fulfill({ contentType: 'text/javascript', body: kind === 'v4' ? frozen.script : '' }));
          if (kind === 'v5') await context.route(`${base}/file-catalog-mixed-module.js`, route =>
            route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
          const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(20000);
          page.on('pageerror', error => report.errors.push({ attempt, kind, message: error.message }));
          page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/transfer/download/')) result.downloadRequests.push(request.url()); });
          await page.goto(base + '/transfer/');
          if (kind === 'v5') {
            await page.evaluate(async () => { window.modules = await import('/file-catalog-mixed-module.js'); });
            await page.evaluate(startModule);
            await page.waitForFunction(() => window.__v5.id || window.__v5.errors.length);
            assert.deepEqual(await page.evaluate(() => window.__v5.errors), []);
          } else {
            await page.waitForSelector('#transfer-app[data-controller-ready=true]');
            await page.getByLabel('房间码', { exact: true }).fill(await pages[0].evaluate(() => window.__v5.code));
            await page.waitForSelector('#transfer-app[data-connection=connected]');
          }
        }
        const [current, old] = pages;
        await current.waitForFunction(() => window.__v5.capabilities.some(event => event.reason)
          && Object.values(window.__v5.states).includes('connected'));
        for (const page of pages) await page.waitForFunction(() => window.__mixed.channels.some(({ channel }) =>
          channel.label === 'transfer-file-v1' && channel.readyState === 'closed')
          && (window.modules?.fileResources ?? window.__catalogResources).usedBytes === 0);
        const initial = result.initial = await Promise.all(pages.map(snapshot));
        const v5Channel = initial[0].channels.find(channel => channel.label === 'transfer-file-v1');
        result.role = v5Channel.origin === 'created' ? 'initiator' : 'responder';
        const ids = initial.map(state => state.joins[0].memberId);
        assert.equal(result.role, ids[0] < ids[1] ? 'initiator' : 'responder');
        assert.equal(initial[1].channels.find(channel => channel.label === 'transfer-file-v1').origin,
          result.role === 'initiator' ? 'received' : 'created');
        const reasons = result.reasons = [initial[0].module.capabilities.find(event => event.reason)?.reason,
          initial[1].channelFailures[0]?.reason];
        assert.equal(reasons[1], initial[1].product.capabilities.find(([id]) => id === ids[0])?.[1].reason);
        const bothReceived = initial.every(state => state.frames.some(entry => entry.label === 'transfer-file-v1'
          && entry.direction === 'received' && entry.trusted && entry.frame.type === 'file-hello'));
        // Real close races are retained, never counted as version mismatch.
        if (!bothReceived) {
          assert.ok(reasons.includes('channel-closed'));
          result.closeRace = true;
          result.text = [await textBothDirections(current, old, attempt, 0)];
          verifyFileIsolation(await Promise.all(pages.map(snapshot)));
          continue;
        }
        assert.deepEqual(reasons, ['version-mismatch', 'invalid-frame']);
        for (const [index, state] of initial.entries()) {
          const hellos = state.frames.filter(entry => entry.label === 'transfer-file-v1');
          assert.equal(hellos.length, 2);
          const sentHello = hellos.find(entry => entry.direction === 'sent').frame;
          assert.equal(sentHello.version, index ? 4 : 5);
          assert.ok(sentHello.generation);
          assert.equal(hellos.find(entry => entry.direction === 'received').frame.version, index ? 5 : 4);
          assert.deepEqual(sentHello, initial[1 - index].frames.find(entry => entry.label === 'transfer-file-v1'
            && entry.direction === 'received').frame);
          assert.equal(state.joins[0].trusted, true);
          assert.ok(state.joins[0].members.every(member => member.rtcGeneration && member.textReadVersion === 1));
          for (const channel of state.channels) {
            assert.equal(channel.ordered, true); assert.equal(channel.protocol, channel.label);
            assert.equal(channel.maxRetransmits, null); assert.equal(channel.maxPacketLifeTime, null);
          }
          const textChannel = state.channels.find(channel => channel.label === 'transfer-text-v1');
          assert.ok(hellos.every(entry => entry.textChannels.some(item => item.index === textChannel.index && item.pcIndex === textChannel.pcIndex)));
        }
        assert.ok((await old.locator('#transfer-app').innerText()).includes(oldHint));
        check(`${result.role}-actual-hello-and-distinct-reasons`);
        report.stage = `attempt-${attempt}-admission`;
        result.admission = await current.evaluate(remoteId => {
          const s = window.__v5, errors = {};
          const actions = {
            catalog: () => s.rtc.files.catalog(remoteId), content: () => s.rtc.files.content(remoteId),
            offer: () => s.rtc.files.offer(remoteId, new File(['never read'], 'blocked.bin')),
            accept: () => s.rtc.files.accept(remoteId, crypto.randomUUID(), () => { s.sinkCalls++; throw new Error('Unexpected sink'); }),
          };
          for (const [name, action] of Object.entries(actions)) { try { action(); errors[name] = 'accepted'; } catch (error) { errors[name] = error.name; } }
          return { ready: s.rtc.files.ready(remoteId), errors };
        }, ids[1]);
        assert.equal(result.admission.ready, false);
        assert.deepEqual(Object.values(result.admission.errors), Array(4).fill('InvalidStateError'));
        await old.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'legacy-blocked.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('never read') });
        const drafts = (await snapshot(old)).product.drafts;
        assert.equal(drafts.length, 1);
        await old.getByRole('button', { name: '发送', exact: true }).click();
        result.afterAdmission = await Promise.all(pages.map(snapshot));
        assert.deepEqual(result.afterAdmission[1].product.drafts, drafts);
        assert.ok((await old.locator('#transfer-app').innerText()).includes(oldHint));
        verifyFileIsolation(result.afterAdmission);
        check(`${result.role}-both-file-admissions-rejected-zero-content`);
        report.stage = `attempt-${attempt}-text`;
        result.text = [];
        for (let round = 0; round < 2; round++) result.text.push(await textBothDirections(current, old, attempt, round));
        result.final = await Promise.all(pages.map(snapshot));
        verifyFileIsolation(result.final);
        for (let index = 0; index < 2; index++) {
          // bufferedAmount may retain a browser counter after close; it is not
          // an application reservation or evidence of an open native channel.
          const identity = channels => channels.map(({ bufferedAmount, ...channel }) => channel);
          assert.deepEqual(identity(result.final[index].channels), identity(initial[index].channels));
          assert.deepEqual(result.final[index].pcs, initial[index].pcs);
          assert.deepEqual(result.final[index].joins, initial[index].joins);
        }
        assert.deepEqual(result.downloadRequests, []);
        assert.deepEqual(result.final[0].module.errors, []);
        check(`${result.role}-two-rounds-exact-text-ACK-read-same-native-owner`);
        await old.screenshot({ path: path.join(out, `${attempt}-${result.role}-v4.png`), fullPage: true });
        roles.add(result.role);
      } catch (error) {
        result.failure = { name: error.name, message: error.message, stack: error.stack };
        result.failureStates = await Promise.all(pages.map(page => snapshot(page).catch(error => ({ snapshotError: error.message }))));
        throw error;
      } finally {
        const cleanup = result.cleanup = [];
        try {
          const [current, old] = pages;
          // Only this endpoint runs the fixed v4 product; the v5 module host stops below.
          if (old && await old.locator('#transfer-app[data-screen=chat]').count()) await exitHistoricalTransferRoom(old);
          if (current) await current.evaluate(() => window.__v5?.stop());
          for (const page of pages) {
            await page.waitForFunction(() => (window.modules?.fileResources ?? window.__catalogResources)?.usedBytes === 0
              && window.__downloadProbe.beforeUnload.size === 0 && window.__mixed.timers.size === 0
              && window.__mixed.pcs.every(pc => pc.connectionState === 'closed')
              && window.__mixed.channels.every(({ channel }) => channel.readyState === 'closed'));
            const state = await snapshot(page);
            cleanup.push({ reservedBytes: state.reservedBytes, beforeUnload: state.beforeUnload, timers: state.timers,
              pcs: state.pcs, channels: state.channels, iframes: state.iframes });
          }
          assert.ok(cleanup.every(state => state.iframes === 0));
        } finally { for (const context of contexts) await context.close(); result.contextsClosed = contexts.length; }
      }
    }
    assert.deepEqual([...roles].sort(), ['initiator', 'responder'], 'Both real roles must receive both hellos; close races do not pass');
    assert.deepEqual(report.errors, []);
    check('all-attempts-disposed-zero-reservations-channels-timers-protection');
    report.passed = true;
  } catch (error) {
    report.failure = { name: error.name, message: error.message, stack: error.stack }; throw error;
  } finally {
    await browser.close(); report.browserClosed = true; report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return { passed: true, checks: report.checks.length, report: 'file-catalog-mixed/report.json', scope: report.scope };
}
