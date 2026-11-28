import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

const cases = [
  ['handshake-timeout', '文件连接确认超时，请双方退出房间后重新加入'],
  ['version-mismatch', '双方文件传输版本不一致，请双方刷新页面后重新加入'],
  ['resource-busy', '本页文件处理容量暂时占用，请等待清理完成后重新加入房间'],
  ['invalid-frame', '收到的文件传输数据异常，请双方退出房间后重新加入'],
  ['channel-closed', '文件连接已关闭，请双方退出房间后重新加入'],
  ['channel-error', '文件连接发生错误，请双方退出房间后重新加入'],
  ['connection-interrupted', '文件连接已中断，请连接恢复后重新加入房间'],
  ['channel-unavailable', '文件连接暂时不可用，请双方退出房间后重新加入'],
];

function observeChannelReads() {
  window.__channelCounts = { reads: 0, opens: 0, changes: [], handoffs: [], preparations: [], requests: [] };
  for (const method of ['slice', 'arrayBuffer']) {
    const original = File.prototype[method];
    File.prototype[method] = function(...args) { window.__channelCounts.reads++; return Reflect.apply(original, this, args); };
  }
}
// Delay the actual SW consumption reply, retaining its original callback/event.
// Cancellation must still settle the real preparation and stream cleanup.
function observeChannelPreparation() {
  const probe = window.__channelPreparation = { armed: false, held: false, released: false };
  const descriptor = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', { ...descriptor, set(callback) {
    return Reflect.apply(descriptor.set, this, [typeof callback !== 'function' ? callback : function(event) {
      if (probe.armed && event.data?.type === 'consumed') {
        probe.armed = false; probe.held = true; probe.token = event.data.token;
        probe.release = () => { probe.released = true; Reflect.apply(callback, this, [event]); };
        return;
      }
      return Reflect.apply(callback, this, [event]);
    }]);
  } });
}
// Gate settlement only after the actual browser stream operation. The real
// download/SW and original writer still own bytes, errors and cleanup.
function observeChannelWriter() {
  const probe = window.__channelWriter = { armed: null, writers: [], held: false, released: false };
  const getWriter = WritableStream.prototype.getWriter;
  const closed = Object.getOwnPropertyDescriptor(WritableStreamDefaultWriter.prototype, 'closed').get;
  WritableStream.prototype.getWriter = function(...args) {
    const writer = Reflect.apply(getWriter, this, args);
    if (!probe.armed) return writer;
    const mode = probe.armed; probe.armed = null;
    const item = { mode, writes: 0, nativeWrittenBytes: 0, released: false, settlements: [] };
    probe.writers.push(item);
    const gate = new Promise(resolve => { probe.release = () => { probe.released = true; resolve(); }; });
    const wait = async (operation, label) => {
      try {
        const result = await operation;
        item.settlements.push({ label, status: 'fulfilled' }); probe.held = true;
        await gate; return result;
      } catch (error) {
        item.settlements.push({ label, status: 'rejected', name: error.name }); probe.held = true;
        await gate; throw error;
      }
    };
    if (mode === 'accept') Object.defineProperty(writer, 'closed', {
      get() { return wait(Reflect.apply(closed, writer, []), 'closed'); },
    });
    const write = writer.write;
    writer.write = function(bytes) {
      item.writes++;
      const operation = Reflect.apply(write, this, [bytes]).then(result => {
        item.nativeWrittenBytes += bytes.byteLength; return result;
      });
      return mode === 'write' ? wait(operation, 'write') : operation;
    };
    const release = writer.releaseLock;
    writer.releaseLock = function(...args) {
      const result = Reflect.apply(release, this, args); item.released = true; return result;
    };
    return writer;
  };
}
async function channelSnapshot(page) {
  return page.evaluate(() => {
    const owner = window.__channelOwner(), probe = window.__downloadProbe;
    return { selfId: owner.view.selfId, sources: Array.from(owner.fileSources.keys(), id => owner.fileSender?.get(id)),
      received: owner.fileReceiver?.records() ?? [], bindings: Array.from(owner.incomingSources.values(), item => item.snapshot),
      rows: (owner.view.messages ?? []).filter(m => m.file).map(({ id, file }) => ({ id, file })),
      activeCount: owner.fileReceiver?.activeCount ?? 0, fileActivity: owner.fileActivity.size, requestActivity: owner.requestActivity.size,
      reservedBytes: window.__channelResources.resources.usedBytes, protecting: probe.beforeUnload.size,
      ...window.__channelCounts, frames: probe.frames, downloads: probe.downloads, binaryBytes: probe.binaryBytes,
      transfers: probe.transfers, clicks: probe.clicks, pickerCalls: probe.pickerCalls,
      writer: window.__channelWriter ? { writers: window.__channelWriter.writers, held: window.__channelWriter.held, released: window.__channelWriter.released } : null,
      slots: window.__channelSlots?.() ?? [],
      preparation: window.__channelPreparation ? { held: window.__channelPreparation.held,
        released: window.__channelPreparation.released, token: window.__channelPreparation.token } : null,
      fault: { calls: window.__channelHintProbe.calls, failedFrame: window.__channelHintProbe.failedFrame,
        heldOffer: window.__channelHintProbe.heldOffer,
        diagnostics: window.__channelHintProbe.diagnostics } };
  });
}
const contentFrames = state => state.frames.filter(frame => ['file-source-request', 'file-offer', 'file-accept', 'file-delivered'].includes(frame.type));
async function messageRow(page, id) {
  return page.locator('[data-message-id="' + await page.evaluate(id => CSS.escape(id), id) + '"]');
}
async function waitChannelIdle(page) {
  await page.waitForFunction(() => {
    const owner = window.__channelOwner();
    return !owner.fileReceiver.activeCount && !owner.fileActivity.size && !owner.requestActivity.size
      && !window.__downloadProbe.beforeUnload.size;
  });
}

// Exercise the actual controller/RTC/session graph. Only platform boundaries
// are injected; capability callbacks and UI view models are never fabricated.
export async function verifyFileChannelHintsBrowser({ base, signed, out, active = false, waiting = false }) {
  assert.ok(!(active && waiting), 'Run active and waiting separately');
  out = path.join(out, waiting ? 'file-channel-waiting' : active ? 'file-channel-active' : 'file-channel-hints');
  await mkdir(out, { recursive: true });
  const pageSource = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = pageSource.match(/<script>([\s\S]*?)<\/script>/)[1]
    + '\nimport { fileResources, FILE_PAGE_PAYLOAD_BYTES_MAX } from "../lib/transfer/file-resources"; window.__channelResources = { resources: fileResources, maxBytes: FILE_PAGE_PAYLOAD_BYTES_MAX };';
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true,
    plugins: [{ name: 'observe-channel-hints', setup(build) {
      build.onLoad({ filter: /(?:transfer-controller|file-download|file-receiver|file-content)\.ts$/ }, async args => {
        let contents = await readFile(args.path, 'utf8');
        const append = (anchor, observation) => {
          assert.equal(contents.split(anchor).length, 2, anchor);
          contents = contents.replace(anchor, anchor + observation);
        };
        if (args.path.endsWith('transfer-controller.ts')) {
          append('const notices = createComposerNotices(root);', '\nwindow.__channelOwner = () => ({ view, fileSender, fileReceiver, fileSources, incomingSources, fileActivity, requestActivity });');
          append('function receiveSourceChanged(snapshot: FileReceiverSnapshot): void {', '\nwindow.__channelCounts.changes.push({ ...snapshot, atMs: Date.now() });');
        } else if (args.path.endsWith('file-receiver.ts')) {
          append('attempt.handed = true;', '\nwindow.__channelCounts.handoffs.push({ source: view.source, intentId: view.intentId, request: view.request, transferId: view.transferId });');
          append('attempt.opening = new Promise<FileSink>((yes, no) => { resolve = yes; reject = no; });',
            '\nconst observation = { intentId: attempt.intentId, state: "pending" }; window.__channelCounts.preparations.push(observation); void attempt.opening.then(() => { observation.state = "fulfilled"; }, error => { observation.state = "rejected"; observation.errorName = error.name; });');
        } else if (args.path.endsWith('file-content.ts')) {
          append('local = p;', '\nwindow.__channelCounts.requests.push({ event: "created", request: p.request });');
          append('p.timer = null; p.revoke?.(); p.revoke = null;', '\nwindow.__channelCounts.requests.push({ event: "released", request: p.request, timerCleared: p.timer === null });');
        } else append('export async function openFileDownload(suggestedName: string, sizeBytes: number, signal: AbortSignal): Promise<FileDownload> {', '\nwindow.__channelCounts.opens++; window.__channelSlots = () => frames.map(s => ({ busy: s.busy, src: s.frame.getAttribute("src"), connected: s.frame.isConnected }));');
        return { loader: 'ts', contents };
      });
    } }],
  });
  const inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    path: file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  const report = { active, waiting, startedAt: new Date().toISOString(), inputs, checks: [], states: [], pageErrors: [], screenshots: [],
    scope: 'Actual local Pages/DO and production controller/RTC/session. Browser API failure injection; headless system Chrome with separate contexts. Playwright captures downloads for length/SHA, not independent external Chrome acceptance.' };
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  try {
    const allowed = waiting ? cases.filter(item => ['channel-error', 'channel-unavailable'].includes(item[0])) : active ? cases.slice(3) : cases;
    const selected = process.env.TRANSFER_CHANNEL_HINT_CASES?.split(',') ?? allowed.map(item => item[0]);
    assert.ok(selected.length && selected.every(kind => allowed.some(item => item[0] === kind)), 'Unknown channel hint case for this suite');
    for (const [kind, hint] of cases.filter(item => !selected || selected.includes(item[0]))) {
      report.stage = kind; console.log('CHANNEL_HINT_STAGE ' + kind);
      const contexts = [], pages = [];
      try {
        for (const role of ['source', 'receiver', ...(kind === 'channel-error' ? ['successful-receiver'] : [])]) {
          const context = await browser.newContext({ acceptDownloads: true, hasTouch: kind === 'channel-error' && role === 'source', extraHTTPHeaders: {
            'Cf-Access-Jwt-Assertion': await signed({ sub: 'channel-hints-' + kind + '-' + role }),
          } });
          contexts.push(context);
          await context.addInitScript(observeProduct);
          await context.addInitScript(observeChannelReads);
          if (active || waiting) await context.addInitScript(observeChannelWriter);
          if (waiting) await context.addInitScript(observeChannelPreparation);
          await context.addInitScript(({ kind, role }) => {
            const probe = window.__channelHintProbe = { pcs: [], diagnostics: [], calls: 0, startedAtMs: Date.now() };
            const PC = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends PC { constructor(...args) { super(...args); probe.pcs.push(this); } };
            const error = console.error;
            console.error = function(...args) {
              if (args[0] === 'Transfer file channel unavailable') probe.diagnostics.push(args[1]);
              return Reflect.apply(error, this, args);
            };
            if (role !== 'source' || !['handshake-timeout', 'version-mismatch'].includes(kind)) return;
            const send = RTCDataChannel.prototype.send;
            RTCDataChannel.prototype.send = function(data) {
              if (this.label === 'transfer-file-v1' && typeof data === 'string' && JSON.parse(data).type === 'file-hello') {
                probe.calls++;
                if (kind === 'handshake-timeout') return;
                data = JSON.stringify({ version: 3, type: 'file-hello' });
              }
              return Reflect.apply(send, this, [data]);
            };
          }, { kind, role });
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
            route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
          const page = await context.newPage(); pages.push(page);
          page.setDefaultTimeout(25000);
          page.on('pageerror', error => report.pageErrors.push({ kind, role, name: error.name, message: error.message }));
          await page.goto(base + '/transfer/');
          await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
        const [source, receiver, good] = pages;
        if (kind === 'resource-busy') await receiver.evaluate(() => {
          const api = window.__channelResources;
          window.__channelReservation = api.resources.reserve(api.maxBytes - api.resources.usedBytes);
          if (!window.__channelReservation) throw new Error('Cannot reserve actual file budget');
          window.__channelHintProbe.calls++;
        });
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const roomCode = await readTransferRoomCode(source);
        for (const page of pages.slice(1)) await page.getByLabel('房间码', { exact: true }).fill(roomCode);
        for (const page of pages) await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected');
        const early = ['handshake-timeout', 'version-mismatch', 'resource-busy'].includes(kind);
        let row, outgoing, previous;
        const bytes = active || waiting ? Buffer.alloc(512 * 1024, 73) : Buffer.from('channel hint real download');
        const download = async page => {
          const incoming = page.locator('[data-direction=receive][data-file-phase=available]');
          const id = await incoming.getAttribute('data-message-id');
          const promise = page.waitForEvent('download');
          await incoming.getByRole('button', { name: '接收文件', exact: true }).click();
          const target = await promise;
          assert.equal(await target.failure(), null);
          const actual = await readFile(await target.path());
          assert.deepEqual(actual, bytes);
          await page.waitForFunction(id => window.__channelOwner().view.messages.some(m => m.id === id && m.file?.phase === 'delivered'), id);
          await waitChannelIdle(page);
          const state = await channelSnapshot(page), file = state.rows.find(row => row.id === id).file;
          const record = state.received.find(item => item.source.sourceId === file.sourceId);
          assert.ok(record.intentId && record.request && record.transferId);
          assert.equal(record.writtenBytes, bytes.length); assert.equal(record.cleanup, 'complete');
          const offer = state.frames.find(f => f.type === 'file-offer' && f.transferId === record.transferId && f.direction === 'received');
          const request = state.frames.find(f => f.type === 'file-source-request' && f.requestId === record.request.requestId && f.direction === 'sent');
          assert.ok(offer && request);
          for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType', 'requestId', 'requestGeneration', 'requestSequence'])
            assert.equal(offer[key], request[key], key);
          assert.equal(state.transfers[record.transferId].receivedBytes, bytes.length);
          assert.ok(state.clicks.at(-1).trusted && state.clicks.at(-1).active);
          assert.equal(state.pickerCalls, 0);
          return { sizeBytes: actual.length, sha256: createHash('sha256').update(actual).digest('hex'), record, offer, request };
        };
        const sendFile = async (name, destinations = pages.slice(1)) => {
          await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
          await source.getByRole('button', { name: '发送', exact: true }).click();
          for (const page of destinations) await page.locator('[data-direction=receive][data-file-phase=available]').waitFor();
          await source.waitForFunction(() => Array.from(window.__channelOwner().fileSources.keys())
            .every(id => window.__channelOwner().fileSender.get(id).targets.every(t => t.notification === 'notified')));
        };
        if (!early) {
          for (const page of pages) await page.waitForFunction(() => window.__downloadProbe.frames.some(frame => frame.type === 'file-hello' && frame.direction === 'received'));
          await sendFile('already-delivered.bin');
          const delivered = [];
          for (const page of pages.slice(1)) delivered.push(await download(page));
          await source.waitForFunction(() => document.querySelector('[data-direction=send]')?.dataset.filePhase === 'delivered');
          previous = await source.locator('[data-direction=send]').getAttribute('data-message-id');
          report.checks.push({ kind, deliveredBeforeFailure: delivered });
          const beforeNotification = await Promise.all(pages.map(channelSnapshot));
          await sendFile(active || waiting ? 'selected-download.bin' : 'unselected-directory.bin');
          row = receiver.locator('[data-direction=receive][data-file-phase=available]');
          row = await messageRow(receiver, await row.getAttribute('data-message-id'));
          outgoing = source.locator('[data-direction=send]').last();
          const unselected = await Promise.all(pages.map(channelSnapshot));
          report.states.push({ kind, beforeNotification, unselected });
          for (const [index, state] of unselected.entries()) {
            const before = beforeNotification[index];
            assert.equal(state.reads, before.reads); assert.equal(state.opens, before.opens);
            assert.equal(state.binaryBytes, before.binaryBytes); assert.equal(state.downloads.length, before.downloads.length);
            assert.equal(contentFrames(state).length, contentFrames(before).length);
            assert.equal(state.reservedBytes, before.reservedBytes); assert.equal(state.protecting, 0);
            assert.equal(state.activeCount, 0); assert.equal(state.fileActivity, 0); assert.equal(state.requestActivity, 0);
            if (index) {
              const item = state.received.at(-1);
              assert.equal(item.state, 'idle'); assert.equal(item.cleanup, 'none'); assert.equal(item.available, true);
              assert.equal(item.intentId, undefined); assert.equal(item.request, undefined); assert.equal(item.transferId, undefined);
            }
          }
          if (good) {
            report.checks.push({ kind, independentTargetDelivery: await download(good) });
            report.states.at(-1).successfulTarget = await channelSnapshot(good);
          }
          if (waiting) {
            report.states.at(-1).beforeSelectionSource = await channelSnapshot(source);
            if (kind === 'channel-error') await source.evaluate(() => {
              const add = window.__downloadProbe.frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent').at(-1);
              for (const channel of window.__downloadProbe.channels.filter(c => c.label === 'transfer-file-v1')) {
                const send = channel.send;
                channel.send = function(data) {
                  const frame = typeof data === 'string' ? JSON.parse(data) : null;
                  if (frame?.type === 'file-offer' && frame.sourceId === add.sourceId) {
                    window.__channelHintProbe.heldOffer = frame; return;
                  }
                  return Reflect.apply(send, this, [data]);
                };
              }
            });
            await receiver.evaluate(kind => {
              window.__channelWriter.armed = 'accept';
              window.__channelPreparation.armed = kind === 'channel-error';
              if (kind !== 'channel-unavailable') return;
              const add = window.__downloadProbe.frames.filter(f => f.type === 'file-source-add' && f.direction === 'received').at(-1);
              const channel = window.__downloadProbe.channels[add.channelId], send = channel.send;
              channel.send = function(data) {
                if (typeof data === 'string' && JSON.parse(data).type === 'file-source-request') {
                  window.__channelHintProbe.calls++; window.__channelHintProbe.failedFrame = JSON.parse(data);
                  throw new DOMException('private-channel-sentinel', 'NetworkError');
                }
                return Reflect.apply(send, this, [data]);
              };
            }, kind);
            await row.getByRole('button', { name: '接收文件', exact: true }).click();
            if (kind === 'channel-error') {
              await source.waitForFunction(() => window.__channelHintProbe.heldOffer);
              await receiver.waitForFunction(() => window.__channelPreparation.held);
            } else await receiver.waitForFunction(() => window.__channelWriter.held);
            const state = report.states.at(-1).selected = await channelSnapshot(receiver);
            const sourceState = report.states.at(-1).selectedSource = await channelSnapshot(source);
            const binding = state.bindings.at(-1), request = binding.request ?? state.fault.failedFrame;
            assert.ok(binding.intentId && request); assert.equal(binding.transferId, undefined);
            assert.equal(state.handoffs.length, unselected[1].handoffs.length);
            assert.equal(state.preparations.at(-1).intentId, binding.intentId);
            assert.equal(state.preparations.at(-1).state, 'pending');
            assert.ok(state.clicks.at(-1).trusted && state.clicks.at(-1).active);
            assert.equal(state.opens, unselected[1].opens + 1);
            assert.equal(state.writer.writers.length, 1); assert.equal(state.writer.writers[0].writes, 0);
            assert.equal(state.slots.filter(s => s.busy).length, 1);
            assert.equal(state.binaryBytes, unselected[1].binaryBytes);
            assert.equal(sourceState.reads, report.states.at(-1).beforeSelectionSource.reads);
            const receivedFrames = contentFrames(state).slice(contentFrames(unselected[1]).length);
            const remoteFrames = contentFrames(sourceState).slice(contentFrames(report.states.at(-1).beforeSelectionSource).length);
            if (kind === 'channel-error') {
              assert.equal(binding.state, 'waiting'); assert.equal(binding.cleanup, 'none');
              assert.deepEqual(receivedFrames.map(f => [f.type, f.direction]), [['file-source-request', 'sent']]);
              assert.ok(remoteFrames.some(f => f.type === 'file-source-request' && f.direction === 'received'));
              const offer = sourceState.fault.heldOffer;
              for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType', 'requestId', 'requestGeneration', 'requestSequence']) {
                assert.equal(offer[key], request[key], key); assert.equal(receivedFrames[0][key], request[key], key);
              }
              assert.equal(state.preparation.held, true);
              assert.ok(state.downloads.some(d => d.type === 'register' && d.token === state.preparation.token));
            } else {
              // A synchronous send failure disposes content before request()
              // returns or publishes sent. The receiver has intent but no
              // accepted request; the attempted identity is observed at send.
              assert.equal(binding.request, undefined);
              assert.equal(state.fault.failedFrame.type, 'file-source-request');
              for (const [key, value] of Object.entries(binding.source)) assert.equal(request[key], value, key);
              const events = state.requests.filter(e => e.request.requestId === request.requestId);
              assert.deepEqual(events.map(e => e.event), ['created', 'released']);
              for (const event of events) assert.deepEqual(event.request, request);
              assert.equal(events[1].timerCleared, true);
              assert.ok(!state.changes.some(c => c.intentId === binding.intentId && c.state === 'waiting'));
              assert.deepEqual(receivedFrames, []); assert.deepEqual(remoteFrames, []);
            }
          }
          if (active) {
            await receiver.evaluate(kind => {
              window.__channelWriter.armed = kind === 'channel-unavailable' ? 'accept' : 'write';
              if (kind === 'channel-unavailable') {
                const add = window.__downloadProbe.frames.filter(f => f.type === 'file-source-add' && f.direction === 'received').at(-1);
                const channel = window.__downloadProbe.channels[add.channelId], send = channel.send;
                channel.send = function(data) {
                  if (typeof data === 'string' && JSON.parse(data).type === 'file-accept') {
                    window.__channelHintProbe.calls++;
                    window.__channelHintProbe.failedFrame = JSON.parse(data);
                    throw new DOMException('private-channel-sentinel', 'NetworkError');
                  }
                  return Reflect.apply(send, this, [data]);
                };
              }
            }, kind);
            await row.getByRole('button', { name: '接收文件', exact: true }).click();
            await receiver.waitForFunction(() => window.__channelWriter.held);
            const selectedState = await channelSnapshot(receiver);
            report.states.at(-1).selected = selectedState;
            const binding = selectedState.bindings.at(-1), request = binding.request;
            assert.ok(binding.intentId && request && binding.transferId);
            assert.equal(selectedState.handoffs.at(-1).intentId, binding.intentId);
            assert.deepEqual(selectedState.handoffs.at(-1).request, request);
            assert.deepEqual(selectedState.handoffs.at(-1).source, binding.source);
            assert.equal(selectedState.handoffs.at(-1).transferId, binding.transferId);
            const sent = selectedState.frames.find(f => f.type === 'file-source-request' && f.direction === 'sent' && f.requestId === request.requestId);
            const offer = selectedState.frames.find(f => f.type === 'file-offer' && f.direction === 'received' && f.transferId === binding.transferId);
            assert.ok(sent && offer);
            for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType', 'requestId', 'requestGeneration', 'requestSequence']) {
              assert.equal(offer[key], sent[key], key); assert.equal(request[key], sent[key], key);
            }
            assert.ok(selectedState.clicks.at(-1).trusted && selectedState.clicks.at(-1).active);
            assert.equal(selectedState.writer.writers.length, 1);
            assert.equal(selectedState.slots.filter(s => s.busy).length, 1);
            assert.ok(selectedState.downloads.some(d => d.type === 'register' && d.name === 'selected-download.bin'));
            if (kind === 'channel-unavailable') {
              assert.equal(selectedState.fault.failedFrame.type, 'file-accept');
              assert.equal(selectedState.fault.failedFrame.transferId, binding.transferId);
              assert.equal(selectedState.transfers[binding.transferId], undefined);
              assert.equal(selectedState.writer.writers[0].writes, 0);
            } else {
              assert.equal(binding.state, 'transferring');
              assert.ok(selectedState.writer.writers[0].nativeWrittenBytes > 0);
              assert.ok(selectedState.transfers[binding.transferId].receivedBytes > 0);
              assert.ok(selectedState.frames.some(f => f.type === 'file-accept' && f.direction === 'sent' && f.transferId === binding.transferId));
            }
          }
          if ((!active && !waiting) || kind !== 'channel-unavailable') await receiver.evaluate(kind => {
            const probe = window.__channelHintProbe;
            const add = window.__downloadProbe.frames.filter(frame => frame.type === 'file-source-add' && frame.direction === 'received').at(-1);
            const channel = window.__downloadProbe.channels[add.channelId];
            probe.calls++;
            if (kind === 'invalid-frame') channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ version: 5, type: 'private-invalid-frame' }) }));
            else if (kind === 'channel-closed') channel.close();
            else if (kind === 'channel-error') channel.dispatchEvent(new Event('error'));
            else if (kind === 'connection-interrupted') {
              for (const pc of probe.pcs) {
                Object.defineProperty(pc, 'connectionState', { configurable: true, value: 'disconnected' });
                pc.dispatchEvent(new Event('connectionstatechange'));
                delete pc.connectionState;
                pc.dispatchEvent(new Event('connectionstatechange'));
              }
            } else if (kind === 'channel-unavailable') {
              channel.send = () => { throw new DOMException('private-channel-sentinel', 'NetworkError'); };
              // A duplicate native catalog add requires a fresh real ACK. The
              // ACK send throws before any user selection/content owner exists.
              probe.failedFrame = 'file-source-ack';
            }
          }, kind);
          if (!active && !waiting && kind === 'channel-unavailable') await source.evaluate(() => {
            const add = window.__downloadProbe.frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent').at(-1);
            const { channelId, direction, trusted, atMs, ...frame } = add;
            window.__downloadProbe.channels[channelId].send(JSON.stringify(frame));
          });
        }
        report.stage = kind + ':stopped';
        await receiver.waitForFunction(() => window.__downloadProbe.channels.some(item => item.label === 'transfer-file-v1' && item.readyState === 'closed'));
        if (active || waiting) {
          await receiver.waitForFunction(() => window.__channelOwner().fileReceiver.records().some(r => r.cleanup === 'pending' && r.channelReason));
          const pending = await channelSnapshot(receiver);
          report.states.at(-1).pending = pending;
          const item = pending.received.at(-1);
          assert.equal(item.state, waiting ? 'cancelled' : 'failed'); assert.equal(item.cleanup, 'pending'); assert.equal(item.channelReason, kind);
          assert.equal(item.available, false); assert.equal(pending.protecting, 1); assert.equal(pending.activeCount, 1);
          assert.equal(pending.fileActivity, waiting ? 0 : 1);
          if (waiting) {
            assert.equal(pending.reservedBytes, report.states.at(-1).unselected[1].reservedBytes - 32768);
            assert.equal(pending.preparations.at(-1).state, 'pending');
            assert.equal(pending.writer.writers[0].writes, 0);
            assert.equal(pending.handoffs.length, report.states.at(-1).unselected[1].handoffs.length);
          } else {
            assert.ok(pending.reservedBytes > report.states.at(-1).unselected[1].reservedBytes);
            if (kind !== 'channel-unavailable') assert.equal(pending.reservedBytes, report.states.at(-1).selected.reservedBytes - 32768);
          }
          assert.equal(pending.requestActivity, 1);
          assert.equal(item.intentId, report.states.at(-1).selected.bindings.at(-1).intentId);
          assert.deepEqual(item.request, report.states.at(-1).selected.bindings.at(-1).request);
          assert.equal(pending.writer.writers[0].released, false);
          assert.equal(pending.slots.filter(s => s.busy).length, 1);
          if (!waiting || kind === 'channel-error') assert.ok(pending.downloads.some(d => d.type === 'remove'
            && d.token === pending.downloads.find(d => d.name === 'selected-download.bin').token));
          if (kind === 'channel-error') {
            for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
              await receiver.setViewportSize({ width, height: 1000 });
              await receiver.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
              await row.scrollIntoViewIfNeeded();
              const file = `channel-pending-${theme}-${width}.png`;
              await receiver.screenshot({ path: path.join(out, file) });
              const bounds = await row.evaluate(row => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth, row: row.getBoundingClientRect().toJSON() }));
              assert.ok(bounds.scroll <= bounds.viewport && bounds.row.top >= 0 && bounds.row.bottom <= 1000, JSON.stringify(bounds));
              report.screenshots.push({ file, theme, width, bounds, cleanup: 'pending' });
            }
            const held = report.states.at(-1).pendingAfterScreenshots = await channelSnapshot(receiver);
            assert.equal(held.activeCount, 1); assert.equal(held.reservedBytes, pending.reservedBytes);
            assert.equal(held.received.at(-1).cleanup, 'pending'); assert.equal(held.writer.writers[0].released, false);
            assert.equal(held.protecting, 1);
          }
          if (waiting && kind === 'channel-error') {
            await receiver.evaluate(() => window.__channelPreparation.release());
            const late = report.states.at(-1).afterLateConsumption = await channelSnapshot(receiver);
            assert.equal(late.preparation.released, true);
            assert.equal(late.preparations.at(-1).state, 'pending');
            assert.equal(late.received.at(-1).cleanup, 'pending');
            assert.equal(late.activeCount, 1); assert.equal(late.requestActivity, 1); assert.equal(late.protecting, 1);
            assert.equal(late.reservedBytes, pending.reservedBytes);
            assert.equal(late.slots.filter(s => s.busy).length, 1);
            assert.equal(late.writer.writers[0].released, false);
          }
          await receiver.evaluate(() => window.__channelWriter.release());
        }
        await waitChannelIdle(receiver);
        const actual = await receiver.locator('[data-compose-notice]').textContent();
        const diagnostics = await receiver.evaluate(() => window.__channelHintProbe.diagnostics);
        report.checks.push({ kind, hint, actual, diagnostics });
        assert.ok(actual.includes(hint), JSON.stringify({ kind, actual, hint }));
        assert.deepEqual(diagnostics, [{ reason: kind }]);
        if (kind === 'handshake-timeout') assert.ok(await source.evaluate(() => Date.now()
          - window.__downloadProbe.frames.find(f => f.type === 'file-hello' && f.direction === 'sent').atMs >= 9500));
        assert.doesNotMatch(JSON.stringify(diagnostics), /private|message|cause|memberId|generation/);
        assert.ok(await (['version-mismatch', 'handshake-timeout'].includes(kind) ? source : receiver)
          .evaluate(() => window.__channelHintProbe.calls > 0));
        if (early) {
          const states = await Promise.all(pages.map(channelSnapshot));
          report.states.push({ kind, stopped: states });
          for (const state of states) {
            assert.equal(state.reads, 0); assert.equal(state.opens, 0); assert.equal(state.binaryBytes, 0);
            assert.equal(state.downloads.length, 0); assert.equal(contentFrames(state).length, 0);
            assert.equal(state.activeCount, 0); assert.equal(state.protecting, 0);
          }
        }
        if (!early) {
          await source.waitForFunction(() => window.__downloadProbe.channelFailures.some(d => d.reason === 'channel-closed'));
          const stopped = report.states.at(-1).stopped = await Promise.all(pages.map(channelSnapshot));
          const before = report.states.at(-1).unselected[1], after = stopped[1];
          if (!active && !waiting) {
            assert.equal(after.reads, before.reads); assert.equal(after.opens, before.opens);
            assert.equal(after.binaryBytes, before.binaryBytes); assert.equal(after.downloads.length, before.downloads.length);
            assert.equal(contentFrames(after).length, contentFrames(before).length);
          }
          assert.equal(after.reservedBytes, before.reservedBytes - 32768);
          const oldSource = before.received.at(-1), unavailable = after.bindings.find(b => b.source.sourceId === oldSource.source.sourceId);
          assert.deepEqual(unavailable.source, oldSource.source);
          assert.equal(unavailable.available, false); assert.equal(unavailable.channelReason, kind);
          if (active || waiting) {
            assert.equal(unavailable.state, waiting ? 'cancelled' : 'failed'); assert.equal(unavailable.cleanup, 'complete');
            assert.equal(unavailable.intentId, report.states.at(-1).selected.bindings.at(-1).intentId);
            assert.equal(after.writer.writers[0].released, true);
            assert.equal(after.slots.filter(s => s.busy).length, 0);
            assert.equal(after.activeCount, 0); assert.equal(after.fileActivity, 0); assert.equal(after.requestActivity, 0);
            if (waiting) {
              assert.equal(after.preparations.at(-1).state, 'rejected');
              assert.equal(after.handoffs.length, before.handoffs.length);
              assert.equal(after.binaryBytes, before.binaryBytes);
              assert.equal(after.writer.writers[0].writes, 0);
              const attempted = report.states.at(-1).selected.bindings.at(-1).request ?? after.fault.failedFrame;
              assert.ok(after.requests.some(e => e.event === 'released' && e.timerCleared && e.request.requestId === attempted.requestId));
            }
          } else {
            assert.equal(unavailable.state, 'idle'); assert.equal(unavailable.cleanup, 'none');
            assert.equal(unavailable.intentId, undefined); assert.equal(unavailable.request, undefined); assert.equal(unavailable.transferId, undefined);
          }
          assert.equal(await row.getByRole('button', { name: '接收文件', exact: true }).count(), 0);
          assert.ok(stopped[0].reads > 0);
          if (good) {
            assert.equal(stopped[2].reservedBytes, report.states.at(-1).unselected[2].reservedBytes);
            assert.equal(stopped[2].received.at(-1).state, 'delivered');
            assert.deepEqual(stopped[2].received, report.states.at(-1).successfulTarget.received);
            assert.deepEqual(contentFrames(stopped[2]), contentFrames(report.states.at(-1).successfulTarget));
            assert.deepEqual(stopped[2].downloads, report.states.at(-1).successfulTarget.downloads);
          }
          await source.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0);
          assert.equal(await row.getAttribute('data-file-phase'), active ? 'failed' : waiting ? 'cancelled' : 'unavailable');
          assert.ok((await row.locator('[data-file-hint]').textContent()).includes(hint));
          await outgoing.locator('summary').click();
          const targets = await outgoing.locator('.transfer-receiver').evaluateAll(items => items.map(item => ({
            status: item.querySelector('.transfer-meta').textContent, hint: item.querySelector('[data-receiver-hint]')?.textContent,
          })));
          report.checks.push({ kind, targets });
          assert.ok(targets.some(target => target.hint?.includes('文件连接已关闭')));
          if (good) assert.ok(targets.some(target => target.status === '已交给对方浏览器' && target.hint === ''));
          const old = await messageRow(source, previous);
          assert.equal(await old.getAttribute('data-file-phase'), 'delivered');
          for (const state of stopped.slice(1)) assert.equal(state.bindings[0].state, 'delivered');
          assert.equal(await old.locator('[data-file-hint]').textContent(), '');
          assert.ok((await old.locator('[data-receiver-hint]').allTextContents()).every(text => text === ''));
          if (good) {
            for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
              await source.setViewportSize({ width, height: 1000 });
              await source.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
              await outgoing.scrollIntoViewIfNeeded();
              const file = `channel-targets-${theme}-${width}.png`;
              await source.screenshot({ path: path.join(out, file) });
              const bounds = await outgoing.evaluate(row => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth, row: row.getBoundingClientRect().toJSON() }));
              assert.ok(bounds.scroll <= bounds.viewport, JSON.stringify(bounds));
              assert.ok(bounds.row.top >= 0 && bounds.row.bottom <= 1000, JSON.stringify(bounds));
              report.screenshots.push({ file, theme, width, bounds });
            }
            // Native details is operable by keyboard and touch, without hover.
            await outgoing.locator('summary').focus(); await source.keyboard.press('Enter');
            assert.equal(await outgoing.locator('details').getAttribute('open'), null);
            await source.keyboard.press('Enter'); assert.notEqual(await outgoing.locator('details').getAttribute('open'), null);
            await outgoing.locator('summary').tap(); assert.equal(await outgoing.locator('details').getAttribute('open'), null);
            await outgoing.locator('summary').tap(); assert.notEqual(await outgoing.locator('details').getAttribute('open'), null);
            for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
              await receiver.setViewportSize({ width, height: 1000 });
              await receiver.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
              await row.scrollIntoViewIfNeeded();
              const file = `channel-receive-${theme}-${width}.png`;
              await receiver.screenshot({ path: path.join(out, file) });
              const bounds = await row.evaluate(row => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth, row: row.getBoundingClientRect().toJSON() }));
              assert.ok(bounds.scroll <= bounds.viewport, JSON.stringify(bounds));
              assert.ok(bounds.row.top >= 0 && bounds.row.bottom <= 1000, JSON.stringify(bounds));
              report.screenshots.push({ file, theme, width, bounds });
            }
            report.checks.push({ kind, detailsKeyboardAndEmulatedTouch: true });
          }
        }
        for (const [index, page] of [source, receiver].entries()) {
          const target = [receiver, source][index];
          const text = 'channel-text-survives-' + kind + '-' + index;
          await page.getByLabel('输入消息', { exact: true }).fill(text);
          await page.getByRole('button', { name: '发送', exact: true }).click();
          await target.getByText(text, { exact: true }).waitFor();
          await page.waitForFunction(text => window.__channelOwner().view.messages.some(m => m.text === text
            && m.textReceipt?.recipients.length && m.textReceipt.recipients.every(t => t.status === 'confirmed')), text);
          const beforeRead = await page.evaluate(text => window.__channelOwner().view.messages.find(m => m.text === text).textReceipt, text);
          assert.ok(beforeRead.recipients.every(t => t.readStatus === 'unread'));
          await target.bringToFront(); await target.mouse.move(30, 50); await target.mouse.move(80, 90);
          const targetId = (await channelSnapshot(target)).selfId;
          await page.waitForFunction(({ text, targetId }) => window.__channelOwner().view.messages.find(m => m.text === text)
            ?.textReceipt.recipients.some(t => t.memberId === targetId && t.readStatus === 'read'), { text, targetId });
          const afterRead = await page.evaluate(text => window.__channelOwner().view.messages.find(m => m.text === text).textReceipt, text);
          assert.equal(afterRead.id, beforeRead.id);
          report.checks.push({ kind, text, beforeRead, afterRead, bidirectionalTextAcknowledged: true });
        }
        await receiver.evaluate(() => window.__channelReservation?.release());
        for (const page of pages) await exitTransferRoom(page);
        for (const page of pages) assert.equal((await channelSnapshot(page)).reservedBytes, 0);
        // A new room mount must not reuse the old warning or stopped owner.
        if (!early) {
          await source.getByRole('button', { name: '创建房间', exact: true }).click();
          await source.waitForSelector('#transfer-app[data-screen=chat]');
          await receiver.getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(source));
          for (const page of [source, receiver]) await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected');
          await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'new-room.bin', mimeType: 'application/octet-stream', buffer: bytes });
          await source.getByRole('button', { name: '发送', exact: true }).click();
          await receiver.locator('[data-direction=receive][data-file-phase=available]').waitFor();
          const recovered = await download(receiver);
          assert.equal(recovered.record.channelReason, undefined);
          assert.equal(recovered.record.errorStage, undefined);
          if (active || waiting) {
            const old = report.states.find(s => s.kind === kind).selected.bindings.at(-1);
            assert.notEqual(recovered.record.intentId, old.intentId);
            assert.notEqual(recovered.record.request.requestId, (old.request ?? report.states.find(s => s.kind === kind).selected.fault.failedFrame).requestId);
            assert.notEqual(recovered.record.source.sourceGeneration, old.source.sourceGeneration);
            assert.notEqual(recovered.record.transferId, old.transferId);
            assert.equal((await channelSnapshot(receiver)).slots.filter(s => s.busy).length, 0);
          }
          assert.doesNotMatch(await receiver.locator('[data-compose-notice]').textContent(), /文件连接|版本不一致/);
          report.checks.push({ kind, recovered });
          // Cross-owner late preparation/cleanup keeps its separate scope (S083).
          await exitTransferRoom(source);
          await receiver.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'joined');
          const afterDeparture = await receiver.locator('[data-compose-notice]').textContent();
          assert.doesNotMatch(afterDeparture, /文件连接|版本不一致/);
          report.checks.push({ kind, departedCapabilityCleared: true, afterDeparture });
          await exitTransferRoom(receiver);
        }
        console.log('PASS channel-hint-' + kind);
      } catch (error) {
        report.failedStates = await Promise.all(pages.map(page => channelSnapshot(page).catch(() => null)));
        report.failedPages = await Promise.all(pages.map(page => page.evaluate(() => ({
          connection: document.querySelector('#transfer-app')?.dataset.connection,
          notice: document.querySelector('[data-compose-notice]')?.textContent,
          protection: window.__downloadProbe.beforeUnload.size,
          rows: [...document.querySelectorAll('[data-file-phase]')].map(row => ({ phase: row.dataset.filePhase, hint: row.querySelector('[data-file-hint]')?.textContent })),
          diagnostics: window.__channelHintProbe.diagnostics,
        })).catch(() => null)));
        throw error;
      } finally { for (const context of contexts) await context.close(); }
    }
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
    return report;
  } catch (error) { report.failure = { name: error.name, message: error.message, stack: error.stack }; throw error;
  } finally {
    await browser.close();
    report.cleanup = { browserConnected: browser.isConnected() };
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
