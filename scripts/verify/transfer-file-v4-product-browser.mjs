import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { buildFileV4Product } from './transfer-file-v4-product.mjs';
import { buildObservedFileProduct, observeFileProductReads } from './transfer-file-product-observer.mjs';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { exitHistoricalTransferRoom, exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import { processIdentity } from './transfer-process-sampler-client.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const hints = ['双方文件传输版本不一致，请双方刷新页面后重新加入', '收到的文件传输数据异常，请双方退出房间后重新加入'];

// Transparent platform observation. No UUID, hello, deadline, state or event is replaced.
function observeMixed() {
  const s = window.__mixed = { pcs: [], channels: [], frames: [], channelEvents: [], joins: [],
    reads: { slice: 0, arrayBuffer: 0, stream: 0 }, interactions: [], timers: new Map(), streams: 0, writers: 0, objectUrls: 0, selections: [], actions: [], fileIds: new WeakMap(), nextFileId: 0 };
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
  s.fileIdentity = file => {
    if (!s.fileIds.has(file)) s.fileIds.set(file, ++s.nextFileId);
    return s.fileIds.get(file);
  };
  document.addEventListener('change', event => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'file') s.selections.push({
      trusted: event.isTrusted, files: Array.from(event.target.files, file => ({ identity: s.fileIdentity(file), name: file.name, size: file.size })) });
  }, true);
  document.addEventListener('click', event => {
    const control = event.target instanceof Element && event.target.closest('[data-action]');
    if (control) s.actions.push({ action: control.dataset.action, trusted: event.isTrusted, active: navigator.userActivation.isActive });
  }, true);
  const timeout = window.setTimeout, clear = window.clearTimeout;
  window.setTimeout = function(callback, delay, ...args) {
    if (typeof callback !== 'function') return timeout.call(this, callback, delay, ...args);
    const id = timeout.call(this, function(...values) { s.timers.delete(id); return Reflect.apply(callback, this, values); }, delay, ...args);
    if ([100, 250, 5000, 10000, 15000, 30000].includes(delay)) s.timers.set(id, delay);
    return id;
  };
  window.clearTimeout = function(id) { s.timers.delete(id); return clear.call(this, id); };
  document.addEventListener('pointermove', event => s.interactions.push({ trusted: event.isTrusted,
    pointerType: event.pointerType, visible: document.visibilityState === 'visible', atMs: Date.now(), frameCount: s.frames.length }), true);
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

async function snapshot(page) {
  return page.evaluate(() => {
    const s = window.__mixed, p = window.__downloadProbe, owner = window.__catalogOwner();
    return { joins: s.joins, frames: s.frames, channelEvents: s.channelEvents, interactions: s.interactions,
      selections: s.selections, actions: s.actions, reads: s.reads, counters: window.__catalogCounters,
      streams: s.streams, writers: s.writers, objectUrls: s.objectUrls, timers: Array.from(s.timers.values()),
      pcs: s.pcs.map(pc => ({ state: pc.connectionState, signaling: pc.signalingState })),
      channels: s.channels.map(({ channel, pcIndex, origin }, index) => ({ index, pcIndex, origin,
        label: channel.label, protocol: channel.protocol, ordered: channel.ordered,
        maxRetransmits: channel.maxRetransmits, maxPacketLifeTime: channel.maxPacketLifeTime, state: channel.readyState })),
      reservedBytes: window.__catalogResources.usedBytes, downloads: p.downloads, transfers: p.transfers,
      binaryBytes: p.binaryBytes, channelFailures: p.channelFailures, pickerCalls: p.pickerCalls, protecting: p.beforeUnload.size,
      iframes: document.querySelectorAll('iframe').length,
      product: { screen: owner.view.screen, selfId: owner.view.selfId, capabilities: Array.from(owner.fileCapabilities),
        messages: owner.view.messages ?? [],
        drafts: owner.fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, identity: s.fileIdentity(file), name: file.name, size: file.size })),
        sourceCount: owner.fileSources.size,
        sources: Array.from(owner.fileSources.keys(), id => (owner.fileSender ?? owner.fileDispatch)?.get(id)),
        received: (owner.fileReceiver ?? owner.fileRequests)?.records() ?? [],
        fileActivity: owner.fileActivity?.size ?? null, requestActivity: owner.requestActivity?.size ?? null,
        notice: document.querySelector('[data-compose-notice]')?.textContent,
        draftRows: [...document.querySelectorAll('[data-pending-files] li')].map(row => ({ text: row.textContent,
          sourceId: row.querySelector('[data-remove-file]')?.dataset.removeFile })),
      } };
  });
}

function verifyIsolation(states, active = true) {
  for (const state of states) {
    assert.ok(state.frames.filter(entry => entry.label === 'transfer-file-v1').every(entry => entry.frame.type === 'file-hello'));
    assert.deepEqual(state.reads, { slice: 0, arrayBuffer: 0, stream: 0 });
    assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    for (const key of ['streams', 'writers', 'objectUrls', 'binaryBytes', 'pickerCalls', 'iframes', 'protecting', 'reservedBytes']) assert.equal(state[key], 0, key);
    assert.deepEqual(state.downloads, []); assert.deepEqual(state.transfers, {});
    assert.equal(state.product.sourceCount, 0); assert.deepEqual(state.product.sources, []); assert.deepEqual(state.product.received, []);
    assert.ok(state.product.messages.every(message => !message.file));
    if (active) {
      assert.equal(state.channels.length, 2);
      assert.equal(state.channels.filter(channel => channel.state === 'open').length, 1);
      assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].state, 'connected');
    }
  }
}

async function receipt(page, id) {
  return page.evaluate(id => window.__catalogOwner().view.messages.find(m => m.id === id)?.textReceipt, id);
}

async function sendText(pages, index, text, members) {
  const page = pages[index], peer = pages[1 - index];
  await page.getByLabel('输入消息', { exact: true }).fill(text);
  await page.getByLabel('输入消息', { exact: true }).press('Enter');
  await page.waitForFunction(text => window.__catalogOwner().view.messages.some(m => m.text === text
    && m.textReceipt?.recipients.length === 1 && m.textReceipt.recipients[0].status === 'confirmed'), text);
  const message = await page.evaluate(text => window.__catalogOwner().view.messages.find(m => m.text === text).textReceipt, text);
  await peer.waitForFunction(id => window.__catalogOwner().view.messages.some(m => m.id === id), message.id);
  assert.equal(message.id, `${members[index].memberId}:${members[index].rtcGeneration}:${message.sequence}`);
  assert.equal(message.recipients[0].memberId, members[1 - index].memberId);
  assert.equal(message.recipients[0].rtcGeneration, members[1 - index].rtcGeneration);
  assert.ok(Number.isSafeInteger(message.recipients[0].peerConnectionId));
  assert.equal(message.recipients[0].textReadSupported, true);
  const states = await Promise.all(pages.map(snapshot));
  const matching = (i, direction, type) => states[i].frames.filter(e => e.label === 'transfer-text-v1'
    && e.direction === direction && e.frame.type === type && e.frame.sequence === message.sequence);
  const lists = [matching(index, 'sent', 'text'), matching(1 - index, 'received', 'text'),
    matching(1 - index, 'sent', 'text-ack'), matching(index, 'received', 'text-ack')];
  lists.forEach(list => assert.equal(list.length, 1));
  const [sent, received, ackSent, ackReceived] = lists.map(list => list[0]);
  assert.equal(sent.frame.text, text); assert.deepEqual(sent.frame, received.frame);
  assert.deepEqual(ackReceived.frame, { type: 'text-ack', sequence: message.sequence });
  assert.deepEqual(ackSent.frame, ackReceived.frame);
  assert.ok(received.trusted && ackReceived.trusted);
  assert.equal(sent.channelIndex, ackReceived.channelIndex); assert.equal(received.channelIndex, ackSent.channelIndex);
  return { index, message, sent, received, ackSent, ackReceived };
}

async function readAfterInteraction(pages, record) {
  const { index, message } = record, peer = pages[1 - index], sender = pages[index];
  const before = await snapshot(peer);
  // A genuine visible in-room mouse movement invokes the product's own capture.
  const box = await peer.locator('[data-message-stream]').boundingBox();
  await peer.mouse.move(box.x + 12, box.y + 20);
  await peer.mouse.move(box.x + 20, box.y + 30);
  await sender.waitForFunction(id => window.__catalogOwner().view.messages.find(m => m.id === id)
    ?.textReceipt?.recipients[0].readStatus === 'read', message.id);
  const states = await Promise.all(pages.map(snapshot));
  const reads = states.map((s, i) => s.frames.filter(e => e.label === 'transfer-text-v1' && e.frame.type === 'text-read'
    && e.frame.sequence === message.sequence && e.direction === (i === index ? 'received' : 'sent')));
  reads.forEach(list => assert.equal(list.length, 1));
  assert.ok(reads[index][0].trusted);
  assert.equal(reads[index][0].channelIndex, record.sent.channelIndex);
  assert.equal(reads[1 - index][0].channelIndex, record.received.channelIndex);
  const events = states[1 - index].interactions.slice(before.interactions.length);
  assert.ok(events.some(e => e.trusted && e.pointerType === 'mouse' && e.visible && e.frameCount > 0));
  const final = await receipt(sender, message.id);
  assert.deepEqual(final.recipients.map(({ readStatus, ...target }) => target),
    message.recipients.map(({ readStatus, ...target }) => target));
  return { final, sent: reads[1 - index][0], received: reads[index][0], interactions: events };
}

async function textRounds(pages, result, members) {
  const records = [];
  for (let index = 0; index < 2; index++) {
    for (let round = 0; round < 2; round++) {
      const receiver = pages[1 - index];
      const start = await snapshot(receiver);
      const record = await sendText(pages, index, `完整混版 ${result.attempt} ${index} 第${round + 1}条`, members);
      // Wait beyond the real 100ms read aggregation window. This observation
      // does not trigger capture and must not turn prior activity into new read.
      await receiver.waitForFunction(({ sequence, after }) => {
        const e = window.__mixed.frames.find(e => e.direction === 'received' && e.frame.type === 'text' && e.frame.sequence === sequence);
        return e && Date.now() - e.atMs >= after;
      }, { sequence: record.message.sequence, after: 350 }, { polling: 20 });
      const unread = await receipt(pages[index], record.message.id), state = await snapshot(receiver);
      assert.equal(unread.recipients[0].readStatus, 'unread');
      assert.equal(state.interactions.length, start.interactions.length, 'No intervening receiving-page interaction');
      assert.ok(!state.frames.some(e => e.direction === 'sent' && e.frame.type === 'text-read' && e.frame.sequence >= record.message.sequence));
      record.unread = unread;
      record.read = await readAfterInteraction(pages, record);
      records.push(record);
    }
  }
  return records;
}

export async function verifyFileV4ProductBrowser({ base, signed, out }) {
  out = path.join(out, 'file-v4-product'); await mkdir(out, { recursive: true });
  const report = { startedAt: new Date().toISOString(), checks: [], attempts: [], errors: [], current: {},
    scope: 'Complete current product entry versus pinned complete v4 script graph; current static page shell/CSS and local signed JWT/Pages/DO. Two independent headless system Chrome processes/profiles per attempt. Transparent observers only; no forced roles, gates, synthetic hello, private owner actions, deadline changes or download interception. No same-version delivery, physical devices, personal profile, cloud or TURN claim.' };
  const currentScript = await buildObservedFileProduct(report.current, false);
  report.current.scriptSha256 = sha256(currentScript);
  report.current.entry = { path: 'src/pages/transfer.astro', sha256: sha256(await readFile('src/pages/transfer.astro')) };
  report.current.lockfileSha256 = sha256(await readFile('package-lock.json'));
  const frozen = await buildFileV4Product(path.join(out, 'v4'), { observe: true, contentCounters: true });
  report.historical = frozen.manifest;
  const scripts = [currentScript, frozen.script], roles = new Set();
  const fixtures = [];
  for (let index = 0; index < 2; index++) {
    const directory = path.join(out, 'selected-files', String(index)); await mkdir(directory, { recursive: true });
    const file = path.join(directory, '保留的同名附件.bin');
    await writeFile(file, index ? 'never read' : ''); fixtures.push(file);
  }
  const check = name => { report.checks.push({ name, passed: true }); console.log('PASS ' + name); };
  try {
    for (let attempt = 0; attempt < 16 && roles.size < 2; attempt++) {
      const result = { attempt, requests: [], downloads: [], loadedScripts: [], browsers: [] }, owned = [], pages = [];
      report.attempts.push(result); report.stage = `attempt-${attempt}-join`;
      try {
        for (let index = 0; index < 2; index++) {
          const server = await chromium.launchServer({ channel: 'chrome', headless: true,
            args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
          const resources = { index, process: await processIdentity(server.process().pid, `v${index ? 4 : 5}-chrome`),
            port: Number(new URL(server.wsEndpoint()).port) };
          owned.push({ server, resources }); result.browsers.push(resources);
          const args = (await readFile(`/proc/${server.process().pid}/cmdline`, 'utf8')).split('\0');
          resources.profile = args.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
          assert.ok(resources.process && resources.profile);
          const browser = await chromium.connect(server.wsEndpoint()); owned[index].browser = browser;
          resources.version = browser.version();
          const context = await browser.newContext({ viewport: { width: 1280, height: 1000 },
            extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: `v4-product-${process.pid}-${attempt}-${index}` }) } });
          owned[index].context = context;
          await context.addInitScript({ content: `(${observeProduct})(); (${observeFileProductReads})(); (${observeMixed})();` });
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', async route => {
            result.loadedScripts.push({ index, url: new URL(route.request().url()).pathname, sha256: sha256(scripts[index]) });
            await route.fulfill({ contentType: 'text/javascript', body: scripts[index] });
          });
          const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(20000);
          page.on('pageerror', error => report.errors.push({ attempt, index, message: error.message }));
          page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/transfer/download/')) result.requests.push({ index, path: new URL(request.url()).pathname }); });
          page.on('download', download => result.downloads.push({ index, name: download.suggestedFilename() }));
          const loaded = page.waitForResponse(response => /\/_astro\/transfer\.astro_astro_type_script_index_0_lang\..*\.js$/.test(new URL(response.url()).pathname));
          const html = await page.goto(base + '/transfer/');
          resources.pageSha256 = sha256(await html.body());
          await page.waitForSelector('#transfer-app[data-controller-ready=true]');
          resources.loadedSha256 = sha256(await (await loaded).body()); assert.equal(resources.loadedSha256, sha256(scripts[index]));
          resources.stylesheets = await Promise.all((await page.locator('link[rel=stylesheet]').evaluateAll(links =>
            links.map(link => new URL(link.href).pathname))).map(async file => ({ path: file,
            sha256: sha256(await readFile(path.join('dist', file))), source: 'current dist; not historical CSS' })));
        }
        assert.equal(result.loadedScripts.length, 2);
        await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
        await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
        await pages[1].getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(pages[0]));
        for (const page of pages) await page.waitForFunction(() => Array.from(window.__catalogOwner().fileCapabilities.values()).some(value => value.reason)
          && window.__mixed.channels.some(({ channel }) => channel.label === 'transfer-file-v1' && channel.readyState === 'closed')
          && window.__mixed.channels.some(({ channel }) => channel.label === 'transfer-text-v1' && channel.readyState === 'open')
          && window.__catalogResources.usedBytes === 0);
        const initial = result.initial = await Promise.all(pages.map(snapshot));
        const members = initial.map(s => s.joins[0].members.find(m => m.memberId === s.joins[0].memberId));
        result.members = members;
        result.role = initial[0].channels.find(c => c.label === 'transfer-file-v1').origin === 'created' ? 'initiator' : 'responder';
        assert.equal(result.role, members[0].memberId < members[1].memberId ? 'initiator' : 'responder');
        assert.equal(initial[1].channels.find(c => c.label === 'transfer-file-v1').origin, result.role === 'initiator' ? 'received' : 'created');
        result.reasons = initial.map((s, i) => s.product.capabilities.find(([id]) => id === members[1 - i].memberId)?.[1].reason);
        result.bothHellos = initial.every(s => s.frames.some(e => e.label === 'transfer-file-v1' && e.direction === 'received' && e.trusted && e.frame.type === 'file-hello'));
        verifyIsolation(initial);
        if (result.bothHellos) {
          assert.deepEqual(result.reasons, ['version-mismatch', 'invalid-frame']);
          for (const [index, state] of initial.entries()) {
            const hellos = state.frames.filter(e => e.label === 'transfer-file-v1'); assert.equal(hellos.length, 2);
            const sent = hellos.find(e => e.direction === 'sent').frame;
            assert.equal(sent.version, index ? 4 : 5); assert.ok(sent.generation);
            assert.deepEqual(sent, initial[1 - index].frames.find(e => e.label === 'transfer-file-v1' && e.direction === 'received').frame);
            assert.equal(state.joins[0].trusted, true); assert.equal(members[index].textReadVersion, 1);
            assert.ok(state.product.notice.includes(hints[index]));
            assert.equal(state.channelFailures[0].reason, result.reasons[index]);
          }
          check(`${result.role}-${attempt}-real-both-hellos-and-product-hints`);
        } else {
          assert.ok(result.reasons.includes('channel-closed')); result.closeRace = true;
        }
        for (const state of initial) for (const channel of state.channels) {
          assert.equal(channel.ordered, true); assert.equal(channel.protocol, channel.label);
          assert.equal(channel.maxRetransmits, null); assert.equal(channel.maxPacketLifeTime, null);
        }
        report.stage = `attempt-${attempt}-files`;
        result.admission = [];
        for (const [index, page] of pages.entries()) {
          // A remote Playwright upload batch flattens basenames. Separate
          // chooser actions retain two distinct same-name physical files.
          for (const file of fixtures) {
            const choosing = page.waitForEvent('filechooser');
            await page.getByRole('button', { name: '添加附件', exact: true }).click();
            // Only the pinned v4 peer still opens the source panel on a desktop click.
            if (index === 1) await page.getByRole('button', { name: '文件', exact: true }).click();
            await (await choosing).setFiles(file);
          }
          const selected = await snapshot(page); assert.equal(selected.product.drafts.length, 2);
          assert.equal(new Set(selected.product.drafts.map(d => d.sourceId)).size, 2);
          assert.deepEqual(selected.product.drafts.map(d => d.size), [0, 10]);
          assert.equal(selected.selections.length, 2); assert.ok(selected.selections.every(e => e.trusted));
          assert.deepEqual(selected.product.drafts.map(({ identity, name, size }) => ({ identity, name, size })), selected.selections.flatMap(e => e.files));
          for (let repeat = 0; repeat < 2; repeat++) await page.getByRole('button', { name: '发送', exact: true }).click();
          const after = await snapshot(page);
          assert.deepEqual(after.product.drafts, selected.product.drafts);
          assert.deepEqual(after.product.draftRows, selected.product.draftRows);
          assert.ok(after.actions.filter(e => e.action === 'send').slice(-2).every(e => e.trusted && e.active));
          assert.equal(after.product.notice, initial[index].product.notice);
          result.admission.push({ selected, after });
          await page.screenshot({ path: path.join(out, `${attempt}-${result.role}-v${index ? 4 : 5}-draft.png`), fullPage: true });
        }
        verifyIsolation(await Promise.all(pages.map(snapshot)));
        check(`${result.role}-${attempt}-two-files-repeat-submit-retains-original-drafts-zero-content`);
        report.stage = `attempt-${attempt}-text`;
        result.text = await textRounds(pages, result, members);
        result.final = await Promise.all(pages.map(snapshot)); verifyIsolation(result.final);
        for (const [index, state] of result.final.entries()) {
          assert.deepEqual(state.channels, initial[index].channels); assert.deepEqual(state.pcs, initial[index].pcs);
          assert.deepEqual(state.joins, initial[index].joins);
          assert.deepEqual(state.product.drafts, result.admission[index].selected.product.drafts);
          await pages[index].screenshot({ path: path.join(out, `${attempt}-${result.role}-v${index ? 4 : 5}-receipts.png`), fullPage: true });
        }
        assert.deepEqual(result.requests, []); assert.deepEqual(result.downloads, []);
        check(`${result.role}-${attempt}-two-rounds-bidirectional-exact-ACK-read-and-unread-boundaries`);
        if (result.bothHellos) roles.add(result.role);
      } catch (error) {
        result.failure = { name: error.name, message: error.message, stack: error.stack };
        result.failureStates = await Promise.all(pages.map(page => snapshot(page).catch(e => ({ error: e.message }))));
        throw error;
      } finally {
        result.cleanup = [];
        try {
          // scripts[0] is current source; scripts[1] is the hash-checked fixed v4 graph.
          for (const [index, page] of pages.entries()) if (await page.locator('#transfer-app[data-screen=chat]').count()) {
            await (index === 0 ? exitTransferRoom : exitHistoricalTransferRoom)(page);
          }
          for (const page of pages) {
            await page.waitForFunction(() => window.__catalogResources?.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0
              && window.__mixed.timers.size === 0 && window.__mixed.pcs.every(pc => pc.connectionState === 'closed')
              && window.__mixed.channels.every(({ channel }) => channel.readyState === 'closed'));
            const state = await snapshot(page); verifyIsolation([state], false);
            assert.deepEqual(state.product.drafts, []); assert.deepEqual(state.product.capabilities, []);
            if (state.product.fileActivity !== null) assert.equal(state.product.fileActivity, 0);
            if (state.product.requestActivity !== null) assert.equal(state.product.requestActivity, 0);
            result.cleanup.push(state);
          }
        } finally {
          const failures = [];
          for (const { server, browser, context, resources } of owned) {
            for (const close of [() => context?.close(), () => browser?.close(), () => server.close()]) {
              try { await close(); } catch (error) { failures.push(error); }
            }
            if (resources.profile) resources.profileRemoved = await stat(resources.profile).then(() => false, e => { if (e.code === 'ENOENT') return true; throw e; });
            const current = resources.process && await processIdentity(resources.process.pid, resources.process.role);
            resources.processEnded = !!resources.process && (!current || current.startTicks !== resources.process.startTicks);
            resources.closed = resources.profileRemoved && resources.processEnded;
            if (!resources.closed) failures.push(new Error(`Chrome ${resources.index} cleanup incomplete`));
          }
          assert.equal(failures.length, 0, failures.map(error => error.message).join('; '));
        }
      }
    }
    assert.deepEqual([...roles].sort(), ['initiator', 'responder'], 'Both natural roles must receive both real hellos');
    assert.deepEqual(report.errors, []);
    check('all-attempts-owned-resources-released'); report.passed = true;
  } catch (error) {
    report.failure = { name: error.name, message: error.message, stack: error.stack }; throw error;
  } finally {
    await rm(path.join(out, 'selected-files'), { recursive: true, force: true }); report.selectedFilesRemoved = true;
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return { passed: true, checks: report.checks.length, report: 'file-v4-product/report.json', scope: report.scope };
}
