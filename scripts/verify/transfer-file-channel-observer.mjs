import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';

export function observeChannelReads() {
  window.__channelCounts = { reads: 0, opens: 0, changes: [], handoffs: [], preparations: [], requests: [], slotNavigations: [] };
  for (const method of ['slice', 'arrayBuffer']) {
    const original = File.prototype[method];
    File.prototype[method] = function(...args) { window.__channelCounts.reads++; return Reflect.apply(original, this, args); };
  }
}
// Delay the actual SW consumption reply, retaining its original callback/event.
// Cancellation must still settle the real preparation and stream cleanup.
export function observeChannelPreparation() {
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
export function observeChannelWriter() {
  const probe = window.__channelWriter = { armed: null, writers: [], held: false, released: false };
  const releases = [];
  probe.release = () => {
    if (probe.released) return;
    probe.released = true; releases.splice(0).forEach(resolve => resolve());
  };
  const getWriter = WritableStream.prototype.getWriter;
  const closed = Object.getOwnPropertyDescriptor(WritableStreamDefaultWriter.prototype, 'closed').get;
  WritableStream.prototype.getWriter = function(...args) {
    const writer = Reflect.apply(getWriter, this, args);
    if (!probe.armed) return writer;
    const mode = probe.armed; probe.armed = null;
    const item = { mode, writes: 0, nativeWrittenBytes: 0, released: false, settlements: [] };
    probe.writers.push(item);
    const gate = new Promise(resolve => { if (probe.released) resolve(); else releases.push(resolve); });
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
    if (mode === 'accept' || mode === 'release-failed') Object.defineProperty(writer, 'closed', {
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
      item.releaseCalls = (item.releaseCalls ?? 0) + 1;
      if (mode === 'release-failed') {
        item.releaseFailure = 'SecurityError'; item.nativeReleaseCalled = false;
        throw new DOMException('Injected releaseLock failure before original operation', 'SecurityError');
      }
      item.nativeReleaseCalled = true;
      const result = Reflect.apply(release, this, args); item.released = true; return result;
    };
    return writer;
  };
}
export async function channelSnapshot(page) {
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
export const contentFrames = state => state.frames.filter(frame => ['file-source-request', 'file-offer', 'file-accept', 'file-delivered'].includes(frame.type));
export async function messageRow(page, id) {
  return page.locator('[data-message-id="' + await page.evaluate(id => CSS.escape(id), id) + '"]');
}
export async function waitChannelIdle(page) {
  await page.waitForFunction(() => {
    const owner = window.__channelOwner();
    return !owner.fileReceiver.activeCount && !owner.fileActivity.size && !owner.requestActivity.size
      && !window.__downloadProbe.beforeUnload.size;
  });
}

export async function buildChannelObserver() {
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
        if (args.path.endsWith('file-download.ts')) append('slot.frame.src = `${DOWNLOAD_SCOPE}${token}`;',
          '\nwindow.__channelCounts.slotNavigations.push({ token, name, slotIndex: frames.indexOf(slot), busy: frames.map(s => s.busy), connected: slot.frame.isConnected });');
        return { loader: 'ts', contents };
      });
    } }],
  });
  const inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    path: file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  return { bundle, inputs };
}
