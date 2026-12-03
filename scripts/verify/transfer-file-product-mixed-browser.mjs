import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { exitHistoricalTransferRoom, exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import { processIdentity } from './transfer-process-sampler-client.mjs';

const exec = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const revisions = { 2: '19a17d87f667a1aa4c7a27ede02ff0063c14ddd2', 3: '37deb5688d2230e8b8013e7a47b1631b154c370d' };

// Observe native endpoints and platform resource creation. No historical module
// is rewritten, and no hello, ACK, UUID, deadline or close event is synthesized.
function observeMixedProduct() {
  const s = window.__mixedProduct = { pcs: [], channels: [], frames: [], events: [], joins: [],
    reads: { slice: 0, arrayBuffer: 0, stream: 0 }, streams: 0, writers: 0, objectUrls: 0 };
  for (const name of Object.keys(s.reads)) {
    const original = File.prototype[name];
    File.prototype[name] = function(...args) { s.reads[name]++; return Reflect.apply(original, this, args); };
  }
  const Stream = window.TransformStream;
  window.TransformStream = class extends Stream { constructor(...args) { super(...args); s.streams++; } };
  const getWriter = WritableStream.prototype.getWriter;
  WritableStream.prototype.getWriter = function(...args) { s.writers++; return Reflect.apply(getWriter, this, args); };
  const objectUrl = URL.createObjectURL;
  URL.createObjectURL = function(...args) { s.objectUrls++; return Reflect.apply(objectUrl, this, args); };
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
  const watch = (pc, channel, origin) => {
    const pcIndex = s.pcs.indexOf(pc), channelIndex = s.channels.length;
    s.channels.push({ channel, pcIndex, origin });
    const record = (data, direction, trusted) => s.frames.push({ channelIndex, pcIndex, label: channel.label,
      direction, trusted, atMs: Date.now(), frame: typeof data === 'string' ? JSON.parse(data)
        : { type: 'binary', sizeBytes: data.byteLength ?? data.size } });
    const send = channel.send;
    channel.send = function(data) { const result = Reflect.apply(send, this, [data]); record(data, 'sent'); return result; };
    channel.addEventListener('message', event => record(event.data, 'received', event.isTrusted));
    for (const type of ['open', 'close', 'error']) channel.addEventListener(type, event =>
      s.events.push({ type, channelIndex, pcIndex, trusted: event.isTrusted, atMs: Date.now() }));
  };
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); s.pcs.push(this); this.addEventListener('datachannel', event => watch(this, event.channel, 'received')); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); watch(this, channel, 'created'); return channel; }
  };
}

async function snapshot(page) {
  return page.evaluate(() => {
    const s = window.__mixedProduct, p = window.__downloadProbe;
    return { joins: s.joins, frames: s.frames, events: s.events,
      pcs: s.pcs.map(pc => ({ state: pc.connectionState, signaling: pc.signalingState })),
      channels: s.channels.map(({ channel, pcIndex, origin }, index) => ({ index, pcIndex, origin,
        label: channel.label, protocol: channel.protocol, state: channel.readyState, ordered: channel.ordered,
        maxRetransmits: channel.maxRetransmits, maxPacketLifeTime: channel.maxPacketLifeTime })),
      reads: s.reads, streams: s.streams, writers: s.writers, objectUrls: s.objectUrls,
      downloads: p.downloads, binaryBytes: p.binaryBytes, transfers: p.transfers,
      channelFailures: p.channelFailures, pickerCalls: p.pickerCalls, protecting: p.beforeUnload.size,
      iframes: document.querySelectorAll('iframe').length, fileRows: document.querySelectorAll('[data-file-phase]').length,
      drafts: [...document.querySelectorAll('[data-pending-files] li')].map(row => ({ text: row.textContent,
        sourceId: row.querySelector('[data-remove-file]')?.dataset.removeFile })),
      notice: document.querySelector('[data-compose-notice]')?.textContent,
    };
  });
}

function assertNoContent(state) {
  assert.ok(state.frames.filter(entry => entry.label === 'transfer-file-v1').every(entry => entry.frame.type === 'file-hello'));
  assert.deepEqual(state.reads, { slice: 0, arrayBuffer: 0, stream: 0 });
  for (const key of ['streams', 'writers', 'objectUrls', 'binaryBytes', 'pickerCalls', 'iframes', 'fileRows', 'protecting']) assert.equal(state[key], 0, key);
  assert.deepEqual(state.downloads, []); assert.deepEqual(state.transfers, {});
}

async function historicalProduct(out, version) {
  const revision = revisions[version], directory = path.join(out, 'historical-v' + version);
  const { stdout } = await exec('git', ['ls-tree', '-r', '--name-only', revision, 'src/lib/transfer']);
  const inputs = [];
  for (const file of [...stdout.trim().split('\n'), 'src/lib/immersive-pages/screen-wake-lock.ts', 'src/pages/transfer.astro']) {
    const { stdout: bytes } = await exec('git', ['show', revision + ':' + file], { encoding: 'buffer' });
    const target = path.join(directory, file); await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes); inputs.push({ path: file, sizeBytes: bytes.length, sha256: sha256(bytes) });
  }
  const entry = path.join(directory, 'src/pages/transfer-entry.ts');
  const page = await readFile(path.join(directory, 'src/pages/transfer.astro'), 'utf8');
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  await writeFile(entry, script);
  const bundle = await build({ entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true });
  const bundleInputs = await Promise.all(Object.keys(bundle.metafile.inputs).map(async file => {
    const bytes = await readFile(file);
    // Every project input must come from this pinned tree; dependencies are
    // the current installed, separately hashed packages, not historical claims.
    const historical = path.relative(directory, path.resolve(file));
    assert.ok(!historical.startsWith('..') || file.includes('node_modules/'), file);
    return { path: file, sizeBytes: bytes.length, sha256: sha256(bytes) };
  }));
  return { script: bundle.outputFiles[0].text, manifest: { version, revision, inputs, bundleInputs,
    entrySha256: sha256(script), bundleSha256: sha256(bundle.outputFiles[0].text) } };
}

async function sendExactText(pages, index, version, attempt, round, members) {
  const text = `mixed-v${version}-v5-${attempt}-${round}-${index}`;
  const page = pages[index], peer = pages[1 - index];
  await page.getByLabel('输入消息', { exact: true }).fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.waitForFunction(text => window.__mixedProduct.frames.some(entry => entry.direction === 'sent'
    && entry.label === 'transfer-text-v1' && entry.frame.type === 'text' && entry.frame.text === text), text);
  const sent = (await snapshot(page)).frames.filter(entry => entry.direction === 'sent' && entry.frame.type === 'text' && entry.frame.text === text);
  assert.equal(sent.length, 1);
  const sequence = sent[0].frame.sequence, sender = members[index];
  const messageId = `${sender.memberId}:${sender.rtcGeneration}:${sequence}`;
  await peer.locator('[data-message-id]').filter({ hasText: text }).waitFor();
  await page.waitForFunction(({ messageId, current }) => {
    const row = [...document.querySelectorAll('[data-message-id]')].find(row => row.dataset.messageId === messageId);
    const receipt = row?.querySelector('[data-message-delivery]');
    if (current) {
      const targets = [...(receipt?.querySelectorAll('[data-receipt-ack]') ?? [])];
      return targets.length === 1 && targets[0].dataset.receiptAck === 'confirmed';
    }
    return receipt?.textContent.endsWith('：已确认接收');
  }, { messageId, current: index === 0 });
  const states = await Promise.all(pages.map(snapshot));
  const frames = states.map(state => state.frames.filter(entry => entry.label === 'transfer-text-v1' && entry.frame.sequence === sequence));
  const received = frames[1 - index].filter(entry => entry.direction === 'received' && entry.frame.type === 'text');
  const ackSent = frames[1 - index].filter(entry => entry.direction === 'sent' && entry.frame.type === 'text-ack');
  const ackReceived = frames[index].filter(entry => entry.direction === 'received' && entry.frame.type === 'text-ack');
  for (const list of [received, ackSent, ackReceived]) assert.equal(list.length, 1);
  assert.deepEqual(received[0].frame, sent[0].frame);
  assert.deepEqual(ackReceived[0].frame, { type: 'text-ack', sequence });
  assert.deepEqual(ackSent[0].frame, ackReceived[0].frame);
  assert.equal(received[0].trusted, true); assert.equal(ackReceived[0].trusted, true);
  assert.equal(ackReceived[0].channelIndex, sent[0].channelIndex); assert.equal(ackSent[0].channelIndex, received[0].channelIndex);
  const dom = await Promise.all(pages.map(page => page.locator('[data-message-id]').evaluateAll((rows, messageId) => {
    const row = rows.find(row => row.dataset.messageId === messageId), receipt = row?.querySelector('[data-message-delivery]');
    return { messageId: row?.dataset.messageId, text: row?.querySelector('.transfer-message-text')?.textContent,
      receipt: receipt?.textContent, targets: [...(receipt?.querySelectorAll('[data-receipt-target]') ?? [])].map(target => ({
        identity: JSON.parse(target.dataset.receiptTarget), ack: target.querySelector('[data-receipt-ack]')?.dataset.receiptAck })) };
  }, messageId)));
  for (const row of dom) { assert.equal(row.messageId, messageId); assert.equal(row.text, text); }
  if (index === 0) {
    assert.equal(dom[0].targets.length, 1);
    assert.deepEqual(dom[0].targets[0].identity.slice(0, 2), [members[1].memberId, members[1].rtcGeneration]);
    assert.ok(Number.isSafeInteger(dom[0].targets[0].identity[2])); assert.equal(dom[0].targets[0].ack, 'confirmed');
  }
  return { senderId: sender.memberId, recipientId: members[1 - index].memberId, messageId, sequence, text, dom,
    sent: sent[0], received: received[0], ackSent: ackSent[0], ackReceived: ackReceived[0] };
}

export async function verifyFileProductMixedBrowser({ base, signed, out, report, check, stage, observeProduct }) {
  report.mixedProducts ??= [];
  report.mixedInputs = [];
  for (const version of [2, 3]) {
    const historical = await historicalProduct(out, version); report.mixedInputs.push(historical.manifest);
    const roles = new Set();
    for (let attempt = 0; roles.size < 2 && attempt < 12; attempt++) {
      stage(`mixed-v${version}-v5-product-${attempt}`);
      const result = { historicalVersion: version, currentVersion: 5, revision: revisions[version], attempt, text: [], requests: [], browserDownloads: [], pageErrors: [],
        scope: 'Pinned complete historical product script graph versus current v5 production dist script. Current page shell/CSS/local Pages/DO and separately hashed installed dependencies. Isolated system Chrome; no personal profile, cloud, TURN or physical download claim.' };
      report.mixedProducts.push(result);
      let server, browser;
      const contexts = [], pages = [];
      try {
        server = await chromium.launchServer({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
        result.process = await processIdentity(server.process().pid, 'mixed-chrome');
        result.port = Number(new URL(server.wsEndpoint()).port);
        const args = (await readFile(`/proc/${server.process().pid}/cmdline`, 'utf8')).split('\0');
        result.profile = args.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
        assert.ok(result.process && result.profile);
        browser = await chromium.connect(server.wsEndpoint()); result.browser = browser.version();
        for (const [index, productVersion] of [5, version].entries()) {
          const context = await browser.newContext({ extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: `mixed-${process.pid}-${version}-${attempt}-${productVersion}` }) } });
          contexts.push(context);
          await context.addInitScript({ content: `(${observeProduct})(); (${observeMixedProduct})();` });
          context.on('request', request => { if (new URL(request.url()).pathname.startsWith('/transfer/download/')) result.requests.push({ index, url: request.url() }); });
          if (index) await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
            route.fulfill({ contentType: 'text/javascript', body: historical.script }));
          const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(20000);
          page.on('pageerror', error => result.pageErrors.push({ index, message: error.message }));
          page.on('download', download => result.browserDownloads.push({ index, name: download.suggestedFilename() }));
          const loaded = page.waitForResponse(response => /\/_astro\/transfer\.astro_astro_type_script_index_0_lang\..*\.js$/.test(new URL(response.url()).pathname));
          await page.goto(base + '/transfer/'); await page.waitForSelector('#transfer-app[data-controller-ready=true]');
          const response = await loaded;
          const script = { path: new URL(response.url()).pathname, sha256: sha256(await response.body()) };
          if (index) assert.equal(script.sha256, historical.manifest.bundleSha256);
          else assert.equal(script.sha256, sha256(await readFile(path.join('dist', script.path))));
          (result.loadedScripts ??= []).push(script);
        }
        await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
        await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
        await pages[1].getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(pages[0]));
        if (version === 2) await pages[1].getByLabel('房间码', { exact: true }).press('Enter');
        for (const page of pages) await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected'
          && window.__mixedProduct.channels.some(({ channel }) => channel.label === 'transfer-file-v1' && channel.readyState === 'closed')
          && window.__mixedProduct.events.some(event => event.type === 'close'));
        const initial = result.initial = await Promise.all(pages.map(snapshot));
        const members = initial.map(state => {
          assert.equal(state.joins.length, 1); assert.equal(state.joins[0].trusted, true);
          const self = state.joins[0].members.find(member => member.memberId === state.joins[0].memberId);
          assert.match(self.memberId, /^[0-9a-f-]{36}$/); assert.ok(self.rtcGeneration); return self;
        });
        result.members = members;
        const role = result.currentRole = members[0].memberId < members[1].memberId ? 'initiator' : 'responder';
        for (const [index, state] of initial.entries()) {
          assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].state, 'connected');
          assert.equal(state.channels.length, 2);
          const file = state.channels.find(channel => channel.label === 'transfer-file-v1');
          assert.equal(file.origin, (index === 0 ? role === 'initiator' : role === 'responder') ? 'created' : 'received');
          assert.equal(file.state, 'closed');
          assert.ok(state.events.some(event => event.channelIndex === file.index && event.type === 'close' && event.trusted));
          assert.equal(state.channels.find(channel => channel.label === 'transfer-text-v1').state, 'open');
          for (const channel of state.channels) {
            assert.equal(channel.protocol, channel.label); assert.equal(channel.ordered, true);
            assert.equal(channel.maxRetransmits, null); assert.equal(channel.maxPacketLifeTime, null);
          }
          const sent = state.frames.filter(entry => entry.label === file.label && entry.direction === 'sent');
          assert.equal(sent.length, 1); assert.equal(sent[0].frame.version, index ? version : 5);
          const received = state.frames.filter(entry => entry.label === file.label && entry.direction === 'received');
          assert.ok(received.length <= 1);
          if (received.length) {
            assert.equal(received[0].trusted, true);
            assert.deepEqual(received[0].frame, initial[1 - index].frames.find(entry => entry.label === file.label && entry.direction === 'sent').frame);
          }
        }
        result.bothHellosReceived = initial.every(state => state.frames.some(entry => entry.label === 'transfer-file-v1' && entry.direction === 'received'));
        assert.equal(initial[0].channelFailures.length, 1);
        result.currentReason = initial[0].channelFailures[0].reason;
        const currentReceived = initial[0].frames.some(entry => entry.label === 'transfer-file-v1' && entry.direction === 'received');
        assert.equal(result.currentReason, currentReceived ? 'version-mismatch' : 'channel-closed');
        result.closeRace = !result.bothHellosReceived;
        result.hints = [currentReceived ? '双方文件传输版本不一致，请双方刷新页面后重新加入' : '文件连接已关闭，请双方退出房间后重新加入',
          '文件协议不兼容或不可用，请双方刷新后重试'];
        result.drafts = [];
        for (const [index, page] of pages.entries()) {
          await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'blocked.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1]) });
          const before = await snapshot(page); assert.equal(before.drafts.length, 1); assert.ok(before.drafts[0].sourceId);
          await page.getByRole('button', { name: '发送', exact: true }).click();
          const after = await snapshot(page);
          assert.ok(after.notice.includes(result.hints[index]), after.notice);
          assert.deepEqual(after.drafts, before.drafts); result.drafts.push(before.drafts);
          assertNoContent(after);
        }
        // Two messages per direction make a stale "last receipt" insufficient.
        for (let round = 0; round < 2; round++) for (let index = 0; index < 2; index++) result.text.push(await sendExactText(pages, index, version, attempt, round, members));
        result.final = await Promise.all(pages.map(snapshot));
        for (const [index, state] of result.final.entries()) {
          assertNoContent(state); assert.deepEqual(state.channels, initial[index].channels);
          assert.deepEqual(state.drafts, result.drafts[index]); assert.ok(state.notice.includes(result.hints[index]));
          await pages[index].screenshot({ path: path.join(out, `mixed-v${version}-v5-${attempt}-${role}-${index}.png`), fullPage: true });
        }
        assert.deepEqual(result.requests, []); assert.deepEqual(result.browserDownloads, []); assert.deepEqual(result.pageErrors, []);
        if (result.bothHellosReceived) roles.add(role);
        check(`mixed-v${version}-v5-${role}-${result.closeRace ? 'close-race' : 'both-hellos'}-exact-text-and-zero-content`);
        // The first endpoint loads current dist; only the second loads the pinned v2/v3 bundle.
        await exitTransferRoom(pages[0]);
        await exitHistoricalTransferRoom(pages[1]);
        for (const page of pages) await page.waitForFunction(() => window.__mixedProduct.pcs.every(pc => pc.connectionState === 'closed')
          && window.__mixedProduct.channels.every(({ channel }) => channel.readyState === 'closed') && window.__downloadProbe.beforeUnload.size === 0);
        result.disposed = await Promise.all(pages.map(snapshot));
        result.passed = true;
      } catch (error) {
        result.failure = { name: error.name, message: error.message, stack: error.stack };
        result.failureStates = await Promise.all(pages.map(page => snapshot(page).catch(error => ({ error: error.message }))));
        throw error;
      } finally {
        for (const context of contexts) await context.close();
        await browser?.close(); await server?.close();
        result.contextsClosed = contexts.length;
        if (result.process) {
          const remaining = await processIdentity(result.process.pid, 'mixed-chrome');
          result.processExited = !remaining || remaining.startTicks !== result.process.startTicks;
          assert.ok(result.processExited);
        }
        if (result.profile) {
          result.profileRemoved = await stat(result.profile).then(() => false, error => { if (error.code === 'ENOENT') return true; throw error; });
          assert.ok(result.profileRemoved);
        }
      }
    }
    assert.deepEqual([...roles].sort(), ['initiator', 'responder'], 'Both real UUID roles must receive both hellos; close races do not satisfy this gate');
  }
}
