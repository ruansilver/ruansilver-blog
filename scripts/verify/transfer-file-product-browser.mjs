import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { rtcObserverScript } from './transfer-rtc-observer.mjs';
import { installFileVisibilityProbe } from './transfer-file-visibility.mjs';

// Actual product, signed server path and native RTC. Picker/handle I/O and
// CDP file drag are explicit injections; small samples have independent host hashes.
export async function verifyFileProductBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [], pages = [], errors = [], handles = new Map(), roomRequests = [];
  const expectedHostFallback = new Set();
  const report = { checks: [], samples: [], entries: [], faults: [], lateClose: [], lateSaveOpen: [], lateRead: [], lateWrite: [], crossRoom: [], softNavigation: [], reload: [], realClose: [], closedRowCleanup: [], rootBarriers: [], independence: {}, concurrency: {}, boundary: 'Real JWT/JWKS -> Pages -> independent DO -> actual product pages/native RTC. Injected picker/handle writing host test files; no native GTK authorization, physical device, 20GB or total-memory claim.' };
  let stage = 'setup', sinkSequence = 0;
  const check = async (name, work) => { stage = name; await work(); report.checks.push(name); console.log(`PASS FILE PRODUCT: ${name}`); };
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const data = Buffer.from(Array.from({ length: 16356 * 3 + 17 }, (_, i) => (i * 71 + 3) % 256));
  async function hostOperation(sink, stage, work) {
    const op = sink.operations[stage] ??= { started: 0, settled: 0, rejected: 0 };
    op.started++; op.startedAtMs = Date.now();
    try { return await work(); }
    catch (error) { op.rejected++; throw error; }
    finally { op.settled++; op.settledAtMs = Date.now(); }
  }
  const hostState = (sink) => ({ operations: structuredClone(sink.operations), writtenBytes: sink.writtenBytes,
    closeCount: sink.closeCount, abortCount: sink.abortCount, handleClosed: sink.handle === null, atMs: Date.now() });
  async function registerHostBindings(page) {
    await page.exposeFunction('__productSinkOpen', async () => {
      const id = ++sinkSequence, filePath = path.join(out, `product-sink-${id}.bin`);
      const sink = { handle: null, filePath, writtenBytes: 0, closeCount: 0, abortCount: 0, operations: {} };
      handles.set(id, sink);
      await hostOperation(sink, 'open', async () => { sink.handle = await open(filePath, 'wx'); });
      return id;
    });
    await page.exposeFunction('__productSinkWrite', async (id, bytes) => {
      const sink = handles.get(id), buffer = Buffer.from(bytes);
      await hostOperation(sink, 'write', async () => {
        const result = await sink.handle.write(buffer, 0, buffer.length, sink.writtenBytes);
        assert.equal(result.bytesWritten, buffer.length); sink.writtenBytes += result.bytesWritten;
      });
    });
    await page.exposeFunction('__productSinkClose', async (id) => {
      const sink = handles.get(id);
      await hostOperation(sink, 'close', async () => { await sink.handle.close(); sink.closeCount++; sink.handle = null; });
    });
    await page.exposeFunction('__productSinkAbort', async (id) => {
      const sink = handles.get(id);
      await hostOperation(sink, 'abort', async () => { if (sink.handle) await sink.handle.close(); sink.handle = null; sink.abortCount++; });
    });
    await page.exposeFunction('__productSinkSize', async (id) => {
      const sink = handles.get(id); return hostOperation(sink, 'size', async () => (await stat(sink.filePath)).size);
    });
  }
  async function pageFor(sub, { width = 1440, height = 900, theme } = {}) {
    const context = await browser.newContext({ viewport: { width, height },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context);
    context.on('page', page => page.on('dialog', async dialog => {
      assert.ok(['confirm', 'beforeunload'].includes(dialog.type()));
      if (dialog.type() === 'confirm') assert.equal(dialog.message(), '仍有文件传输或资源清理未完成，离开会取消传输。确定离开？');
      (report.leaveDialogs ??= []).push({ type: dialog.type(), accepted: true });
      await dialog.accept();
    }));
    context.setDefaultTimeout(20000);
    await context.addInitScript({ content: rtcObserverScript });
    await context.addInitScript(installFileVisibilityProbe);
    if (theme) await context.addInitScript((theme) => localStorage.setItem('rs-theme', theme), theme);
    const page = await context.newPage(); pages.push(page);
    const requests = new WeakMap(), pageIndex = pages.length - 1;
    page.on('request', (request) => {
      if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/transfer/rooms') return;
      const event = { pageIndex, startedAtMs: Date.now() }; roomRequests.push(event); requests.set(request, event);
    });
    page.on('response', (response) => {
      const event = requests.get(response.request());
      if (event) Object.assign(event, { status: response.status(), responseAtMs: Date.now() });
    });
    page.on('requestfinished', (request) => { const event = requests.get(request); if (event) event.finishedAtMs = Date.now(); });
    page.on('requestfailed', (request) => { const event = requests.get(request); if (event) event.failedAtMs = Date.now(); });
    page.on('pageerror', (error) => errors.push(error.name));
    await registerHostBindings(page);
    await context.addInitScript(() => {
      window.__productSave = { realmId: crypto.randomUUID(), calls: [], receiveClick: false, clickedTransferId: null, fileFrames: [], reads: [], selectedCount: 0, entries: [],
        holdReads: {}, readReleases: {},
        holdSaveOperations: {}, saveOperationReleases: {}, holdBeforeSaveOperations: {}, beforeSaveOperationReleases: {}, rtcEvents: [], roomEvents: [], beforeUnload: [],
        holdWrites: {}, writeStarted: 0, writeSettled: 0, writeReleases: {}, holdCloses: {}, closeReleases: {}, faults: {}, readFaults: {}, diagnostics: [], diagnosticEvents: [], unexpectedDiagnostics: 0, unhandled: [] };
      const observed = window.__productSave, selected = new WeakMap();
      // Observe the native path requested by Page.close(runBeforeUnload).
      // This listener records metadata; product cleanup still runs on pagehide.
      window.addEventListener('beforeunload', (event) => { observed.beforeUnload.push({ trusted: event.isTrusted, atMs: Date.now() }); });
      const consoleError = console.error;
      console.error = (...args) => {
        if (args[0] === 'Transfer file operation failed') {
          const value = args[1];
          const valid = args.length === 2 && value && Object.keys(value).sort().join(',') === 'name,stage'
            && typeof value.stage === 'string' && typeof value.name === 'string';
          observed.diagnostics.push(valid ? { stage: value.stage, name: value.name } : { invalidShape: true });
          observed.diagnosticEvents.push({ ...observed.diagnostics.at(-1), atMs: Date.now() });
        } else observed.unexpectedDiagnostics++;
        consoleError(...args);
      };
      window.addEventListener('unhandledrejection', () => observed.unhandled.push('unhandledrejection'));
      const ObservedWS = window.WebSocket;
      window.WebSocket = class extends ObservedWS {
        constructor(...args) {
          super(...args);
          for (const type of ['open', 'error', 'close']) this.addEventListener(type, (event) => observed.roomEvents.push({
            type, readyState: this.readyState, code: event.code, trusted: event.isTrusted, atMs: Date.now() }));
          this.addEventListener('message', ({ data }) => {
            const frame = JSON.parse(data);
            observed.roomEvents.push({ type: frame.type, memberCount: frame.members?.length, atMs: Date.now() });
            if (frame.type === 'join-accepted') observed.selfId = frame.memberId;
            if (frame.type === 'join-accepted' || frame.type === 'peer-list') observed.members = frame.members;
          });
        }
      };
      const registerFiles = (files, entry, event) => {
        if (!event.target.closest?.('#transfer-app')) return;
        for (const file of files ?? []) {
          let selectedId = selected.get(file);
          if (!selectedId) selected.set(file, selectedId = ++observed.selectedCount);
          observed.entries.push({ selectedId, entry, trusted: event.isTrusted, type: file.type, sizeBytes: file.size, atMs: Date.now() });
          // Only the current small entry sample needs a temporary strong reference.
          if (observed.captureEntryFile) observed.entryFile = file;
        }
      };
      document.addEventListener('change', (event) => {
        if (event.target instanceof HTMLInputElement && event.target.type === 'file') registerFiles(event.target.files, 'select', event);
      }, true);
      document.addEventListener('paste', (event) => registerFiles(event.clipboardData?.files, 'paste', event), true);
      document.addEventListener('drop', (event) => registerFiles(event.dataTransfer?.files, 'drop', event), true);
      const slice = File.prototype.slice;
      File.prototype.slice = function(start, end, ...rest) {
        const selectedId = selected.get(this), blob = slice.call(this, start, end, ...rest);
        const read = { selectedId, start, end, started: 0, settled: 0, rejected: 0 };
        observed.reads.push(read);
        const arrayBuffer = blob.arrayBuffer.bind(blob);
        blob.arrayBuffer = async () => {
          read.started++; read.startedAtMs = Date.now();
          try {
            if (observed.readFaults[selectedId]) throw new DOMException('private read diagnostic sentinel', observed.readFaults[selectedId]);
            const buffer = await arrayBuffer();
            if (observed.holdReads[selectedId]) await new Promise((resolve) => { observed.readReleases[selectedId] = resolve; });
            return buffer;
          } catch (error) { read.rejected++; throw error; }
          finally { read.settled++; read.settledAtMs = Date.now(); }
        };
        return blob;
      };
      // Product-only passive metadata; never retain name, body, raw JSON or payload.
      const fileFrame = (data) => {
        if (typeof data === 'string') {
          const frame = JSON.parse(data);
          return Object.fromEntries(['type', 'transferId', 'chunkBytes', 'sizeBytes', 'writtenBytes', 'sha256']
            .filter((key) => key in frame).map((key) => [key, frame[key]]));
        }
        const view = new DataView(data), hex = [...new Uint8Array(data, 4, 16)].map((v) => v.toString(16).padStart(2, '0')).join('');
        return { type: 'file-binary', transferId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
          offsetBytes: Number(view.getBigUint64(20)), payloadBytes: data.byteLength - 28 };
      };
      const observeFileChannel = (channel) => {
        for (const type of ['open', 'close', 'error']) channel.addEventListener(type, (event) => observed.rtcEvents.push({
          kind: 'channel', label: channel.label, type, trusted: event.isTrusted, readyState: channel.readyState, atMs: Date.now() }));
        if (channel.label !== 'transfer-file-v1' || channel.protocol !== 'transfer-file-v1') return;
        const send = channel.send.bind(channel);
        channel.send = (data) => {
          if (typeof data === 'string') {
            const frame = JSON.parse(data);
            if (frame.type === 'file-end' && observed.corruptEnd === frame.transferId) {
              frame.sha256 = '0'.repeat(64); data = JSON.stringify(frame);
            }
          }
          const frame = { ...fileFrame(data), direction: 'sent', atMs: Date.now() };
          send(data); observed.fileFrames.push(frame);
        };
        channel.addEventListener('message', ({ data, isTrusted }) => observed.fileFrames.push({
          ...fileFrame(data), direction: 'received', trusted: isTrusted, atMs: Date.now() }));
      };
      const ObservedPC = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends ObservedPC {
        constructor(...args) {
          super(...args);
          for (const type of ['connectionstatechange', 'iceconnectionstatechange']) this.addEventListener(type, (event) => observed.rtcEvents.push({
            kind: 'pc', type, trusted: event.isTrusted, connectionState: this.connectionState, iceConnectionState: this.iceConnectionState, atMs: Date.now() }));
          this.addEventListener('datachannel', ({ channel }) => observeFileChannel(channel));
        }
        createDataChannel(...args) { const channel = super.createDataChannel(...args); observeFileChannel(channel); return channel; }
      };
      const addEventListener = EventTarget.prototype.addEventListener;
      // A browser may checkpoint microtasks between capture and bubble
      // listeners. Scope the probe to the actual product click listener call.
      EventTarget.prototype.addEventListener = function(type, listener, options) {
        if (type === 'click' && this instanceof Element && this.id === 'transfer-app' && typeof listener === 'function') {
          return addEventListener.call(this, type, function(event) {
            window.__productSave.receiveClick = Boolean(event.target.closest?.('[data-action=accept-file]'));
            window.__productSave.clickedTransferId = event.target.closest?.('[data-direction=receive]')?.dataset.transferId;
            try { return listener.call(this, event); }
            finally { window.__productSave.receiveClick = false; window.__productSave.clickedTransferId = null; }
          }, options);
        }
        return addEventListener.call(this, type, listener, options);
      };
      window.showSaveFilePicker = async () => {
        const transferId = observed.clickedTransferId;
        const offered = document.querySelector(`[data-direction=receive][data-transfer-id="${transferId}"]`);
        const call = { transferId, clickStack: window.__productSave.receiveClick, active: navigator.userActivation.isActive,
          warningVisible: Boolean(offered?.querySelector('[data-file-hint]')?.textContent.includes('立即清空')), operations: {} };
        // Historical warningVisible means text presence only. The new evidence
        // is opt-in per retained preflight, measured here before the first await.
        const preflight = observed.warningPreflight;
        if (preflight?.transferId === transferId) {
          call.warningEvidence = { preflight: preflight.record,
            sameRow: offered === preflight.row, sameHint: offered?.querySelector('[data-file-hint]') === preflight.hint,
            sameButton: offered?.querySelector('[data-action=accept-file]') === preflight.button,
            textComplete: preflight.hint.textContent === '请选择新文件名；选择已有文件会立即清空它，取消传输不能恢复原文件。',
            buttonEnabled: !preflight.button.disabled,
            phase: offered?.dataset.filePhase, theme: document.documentElement.dataset.theme,
            viewport: { width: innerWidth, height: innerHeight },
            hint: window.__fileVisibility(preflight.hint), button: window.__fileVisibility(preflight.button), atMs: Date.now() };
          observed.warningPreflight = null;
        }
        window.__productSave.calls.push(call);
        const fault = observed.faults[transferId] ?? {};
        const operation = async (stage, work) => {
          const counts = call.operations[stage] ??= { started: 0, settled: 0, rejected: 0 };
          counts.started++;
          counts.startedAtMs = Date.now();
          try {
            const beforeKey = `${transferId}:${stage}`;
            if (observed.holdBeforeSaveOperations[beforeKey]) await new Promise((resolve) => { observed.beforeSaveOperationReleases[beforeKey] = resolve; });
            if (fault[stage]) throw new DOMException('private save diagnostic sentinel', fault[stage]);
            const value = await work(), key = `${transferId}:${stage}`;
            if (observed.holdSaveOperations[key]) await new Promise((resolve) => { observed.saveOperationReleases[key] = resolve; });
            return value;
          } catch (error) { counts.rejected++; throw error; }
          finally { counts.settled++; counts.settledAtMs = Date.now(); }
        };
        return operation('picker', async () => {
          const id = call.sinkId = await window.__productSinkOpen();
          return {
          createWritable: async () => operation('createWritable', async () => ({
            write: async (bytes) => operation('write', async () => {
              observed.writeStarted++;
              try {
                if (observed.holdWrites[transferId]) await new Promise((resolve) => { observed.writeReleases[transferId] = resolve; });
                await window.__productSinkWrite(id, Array.from(bytes));
              } finally { observed.writeSettled++; }
            }),
            close: async () => operation('close', async () => {
              if (observed.holdCloses[transferId]) await new Promise((resolve) => { observed.closeReleases[transferId] = resolve; });
              await window.__productSinkClose(id);
            }),
            abort: async () => operation('abort', () => window.__productSinkAbort(id)),
          })),
          getFile: async () => operation('getFile', async () => ({ size: await window.__productSinkSize(id) + (fault.sizeMismatch ? 1 : 0) })),
          };
        });
      };
    });
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    return page;
  }
  const outgoing = (page) => page.locator('[data-direction=send]').last();
  const offered = (page) => page.locator('[data-direction=receive][data-file-phase=offered]').last();
  const waitPhase = (page, id, phase) => page.waitForFunction(({ id, phase }) =>
    document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === phase, { id, phase });
  const choose = async (page, buffer = data) => {
    await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'sample.bin', mimeType: 'application/octet-stream', buffer });
    return page.evaluate(() => window.__productSave.selectedCount);
  };
  const send = (page) => page.getByRole('button', { name: '发送', exact: true }).click();
  const exit = (page) => page.getByRole('button', { name: '退出房间', exact: true }).click();
  const rowFor = (page, id) => page.locator(`[data-message-id="${id}"]`);
  const offers = (page) => page.evaluate(() => window.__productSave.fileFrames.filter((f) => f.direction === 'sent' && f.type === 'file-offer'));
  async function barrier(source, target) {
    const text = `barrier-${Date.now()}`;
    await source.getByLabel('输入消息').fill(text); await send(source);
    await target.getByText(text, { exact: true }).waitFor();
    await source.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent.endsWith('：已确认接收'));
  }
  async function saved(source, target, sourceId, receiverId, expected, allSaved = true) {
    if (allSaved) await waitPhase(source, sourceId, 'saved');
    await waitPhase(target, receiverId, 'saved');
    const transferId = await target.locator(`[data-message-id="${receiverId}"]`).getAttribute('data-transfer-id');
    await source.waitForFunction(({ sourceId, transferId }) => [...document.querySelectorAll(`[data-message-id="${sourceId}"] [data-receiver-id]`)]
      .some((node) => node.dataset.transferId === transferId && node.querySelector('.transfer-meta')?.textContent === '已保存'), { sourceId, transferId });
    const calls = await target.evaluate(() => window.__productSave.calls);
    const matching = calls.filter((call) => call.transferId === transferId); assert.equal(matching.length, 1);
    const call = matching[0], sink = handles.get(call.sinkId);
    assert.equal(call.clickStack, true); assert.equal(call.active, true); assert.equal(call.warningVisible, true);
    assert.equal(sink.closeCount, 1); assert.equal(sink.abortCount, 0); assert.equal(sink.handle, null);
    const actual = await readFile(sink.filePath);
    assert.equal(actual.length, expected.length); assert.equal(hash(actual), hash(expected));
    const traffic = await source.evaluate((id) => window.__productSave.fileFrames.filter((frame) => frame.transferId === id), transferId);
    const remote = await target.evaluate((id) => window.__productSave.fileFrames.filter((frame) => frame.transferId === id), transferId);
    const sent = traffic.filter((f) => f.direction === 'sent'), received = traffic.filter((f) => f.direction === 'received');
    const offer = sent.find((f) => f.type === 'file-offer');
    assert.ok(offer && offer.chunkBytes > 0 && offer.chunkBytes <= 16356); assert.equal(offer.sizeBytes, expected.length);
    const chunks = sent.filter((f) => f.type === 'file-binary');
    const expectedChunks = Array.from({ length: Math.ceil(expected.length / offer.chunkBytes) }, (_, i) => ({
      offsetBytes: i * offer.chunkBytes, payloadBytes: Math.min(offer.chunkBytes, expected.length - i * offer.chunkBytes) }));
    const block = ({ offsetBytes, payloadBytes }) => ({ offsetBytes, payloadBytes });
    assert.deepEqual(chunks.map(block), expectedChunks);
    assert.deepEqual(remote.filter((f) => f.direction === 'received' && f.type === 'file-binary').map(block), expectedChunks);
    assert.ok(remote.filter((f) => f.direction === 'received').every((f) => f.trusted));
    assert.deepEqual(received.filter((f) => f.type === 'file-ack').map((f) => f.writtenBytes), expectedChunks.map((f) => f.offsetBytes + f.payloadBytes));
    for (const [frames, type] of [[sent, 'file-end'], [received, 'file-saved']]) {
      const ends = frames.filter((f) => f.type === type); assert.equal(ends.length, 1);
      assert.equal(ends[0].sizeBytes, expected.length); assert.equal(ends[0].sha256, hash(expected));
    }
    assert.equal(received.filter((f) => f.type === 'file-accept').length, 1);
    assert.equal(sent.filter((f) => f.type === 'file-offer').length, 1);
    report.samples.push({ sourceId, receiverId, transferId, chunkBytes: offer.chunkBytes, chunks: expectedChunks,
      sizeBytes: expected.length, sha256: hash(actual),
      sinkId: call.sinkId, closeCount: sink.closeCount, injectedSave: true, synchronousClick: call.clickStack, warningVisible: call.warningVisible });
  }
  // Keep exact DOM references in the page; serialized records contain only the
  // comparisons, identities and measurements needed to audit the UI behavior.
  async function retainFileUi(page, id, key, scrollUp = false) {
    await page.evaluate(({ id, key, scrollUp }) => {
      const row = document.querySelector(`[data-message-id="${id}"]`), stream = document.querySelector('[data-message-stream]');
      const input = document.querySelector('textarea');
      input.focus({ preventScroll: true }); input.setSelectionRange(2, 9, 'backward');
      if (scrollUp) stream.scrollTop = 0;
      const targets = [...row.querySelectorAll('[data-receiver-id]')];
      (window.__fileUi ??= {})[key] = { row, content: row.querySelector('[data-file-content]'), progress: row.querySelector('progress'),
        details: row.querySelector('details'), summary: row.querySelector('summary'), targets,
        targetProgress: targets.map((node) => node.querySelector('progress')), stream, input,
        pending: [...document.querySelectorAll('[data-pending-files] li')],
        pendingText: [...document.querySelectorAll('[data-pending-files] li')].map((node) => node.textContent),
        value: input.value, start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection,
        scrollTop: stream.scrollTop, detailsOpen: row.querySelector('details')?.open };
    }, { id, key, scrollUp });
  }
  async function fileUi(page, id, key) {
    return page.evaluate(({ id, key }) => {
      const r = window.__fileUi[key], row = document.querySelector(`[data-message-id="${id}"]`);
      const stream = document.querySelector('[data-message-stream]'), input = document.querySelector('textarea');
      const targets = [...row.querySelectorAll('[data-receiver-id]')], active = document.activeElement;
      const pending = [...document.querySelectorAll('[data-pending-files] li')];
      const actionableFocus = active instanceof HTMLElement && active.isConnected && active !== document.body
        && !active.closest('[hidden]') && !active.matches(':disabled') && active.getClientRects().length > 0;
      return { id, key, phase: row.dataset.filePhase, progress: row.querySelector('progress').value,
        nodes: { row: row === r.row, content: row.querySelector('[data-file-content]') === r.content,
          progress: row.querySelector('progress') === r.progress, details: row.querySelector('details') === r.details,
          summary: row.querySelector('summary') === r.summary, stream: stream === r.stream, textarea: input === r.input,
          targets: targets.length === r.targets.length && targets.every((node, i) => node === r.targets[i]
            && node.querySelector('progress') === r.targetProgress[i]),
          pending: pending.length === r.pending.length && pending.every((node, i) => node === r.pending[i]) },
        detailsOpen: row.querySelector('details')?.open, originalDetailsOpen: r.detailsOpen,
        draftRetained: input.value === r.value, pendingRetained: pending.every((node, i) => node.textContent === r.pendingText[i]),
        selectionRetained: input.selectionStart === r.start && input.selectionEnd === r.end && input.selectionDirection === r.direction,
        textareaFocused: active === input, actionableFocus, focusAction: active?.dataset?.action ?? active?.tagName,
        scrollTop: stream.scrollTop, originalScrollTop: r.scrollTop, scrollHeight: stream.scrollHeight, clientHeight: stream.clientHeight,
        latestHidden: document.querySelector('[data-action=latest]').hidden, summary: row.querySelector('summary')?.textContent,
        hint: row.querySelector('[data-file-hint]').textContent,
        targets: targets.map((node) => ({ memberId: node.dataset.receiverId, transferId: node.dataset.transferId,
          status: node.querySelector('.transfer-meta').textContent, progress: node.querySelector('progress').value })),
        buttons: [...row.querySelectorAll('[data-action]')].filter((node) => !node.hidden).map((node) => ({ action: node.dataset.action, disabled: node.disabled })), atMs: Date.now() };
    }, { id, key });
  }
  function assertFileUi(state, { focus = true, scroll = true } = {}) {
    assert.ok(Object.values(state.nodes).every(Boolean), JSON.stringify(state.nodes));
    assert.equal(state.detailsOpen, state.originalDetailsOpen);
    assert.equal(state.draftRetained, true); assert.equal(state.pendingRetained, true); assert.equal(state.selectionRetained, true);
    if (focus) assert.equal(state.textareaFocused, true);
    if (scroll) assert.equal(state.scrollTop, state.originalScrollTop);
  }
  async function fileUiScreenshot(page, screenshot) {
    // Capture the actual painted fallback/loaded-font frame. Playwright's
    // screenshot helper waits for unrelated document.fonts.ready; it can hang
    // while the product and its warning are already visibly rendered.
    const deadlineAtMs = Date.now() + 20000;
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const fonts = await page.evaluate(() => ({ status: document.fonts.status,
      loading: [...document.fonts].filter((f) => f.status === 'loading').map((f) => f.family), atMs: Date.now() }));
    const session = await page.context().newCDPSession(page);
    let captureTimer;
    try {
      const capture = await Promise.race([
        session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true }),
        new Promise((_, reject) => { captureTimer = setTimeout(() => reject(Object.assign(
          new Error('Current rendered frame capture exceeded the existing 20s deadline'), { name: 'TimeoutError' })), Math.max(0, deadlineAtMs - Date.now())); }),
      ]);
      await writeFile(path.join(out, screenshot), Buffer.from(capture.data, 'base64'));
      (report.narrowScreen.captures ??= []).push({ screenshot, method: 'CDP current rendered viewport after two animation frames',
        fonts, deadlineMs: 20000, atMs: Date.now() });
    } catch (error) {
      report.screenshotFailure = { screenshot, name: error.name, fonts, atMs: Date.now() };
      throw error;
    } finally { clearTimeout(captureTimer); await session.detach(); }
  }
  async function visibleWarning(page, receiverId, label) {
    await rowFor(page, receiverId).evaluate((row) => {
      const hint = row.querySelector('[data-file-hint]'), button = row.querySelector('[data-action=accept-file]');
      const stream = row.closest('[data-message-stream]'), h = hint.getBoundingClientRect(), b = button.getBoundingClientRect();
      const s = stream.getBoundingClientRect();
      // Scroll only the existing product stream, centering the entire warning/button span.
      stream.scrollTop += (Math.min(h.top, b.top) + Math.max(h.bottom, b.bottom)) / 2 - (s.top + s.bottom) / 2;
    });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const screenshot = `s082-${label}-before-receive.png`;
    const preflight = await rowFor(page, receiverId).evaluate((row, screenshot) => {
      const hint = row.querySelector('[data-file-hint]'), button = row.querySelector('[data-action=accept-file]');
      const record = { receiverId: row.dataset.messageId, transferId: row.dataset.transferId, phase: row.dataset.filePhase,
        theme: document.documentElement.dataset.theme, viewport: { width: innerWidth, height: innerHeight },
        textComplete: hint.textContent === '请选择新文件名；选择已有文件会立即清空它，取消传输不能恢复原文件。',
        hint: window.__fileVisibility(hint), button: window.__fileVisibility(button), buttonEnabled: !button.disabled,
        screenshot, atMs: Date.now() };
      window.__productSave.warningPreflight = { transferId: row.dataset.transferId, row, hint, button, record };
      return record;
    }, screenshot);
    report.narrowScreen.preflights.push(preflight);
    await fileUiScreenshot(page, screenshot);
    assert.ok(preflight.textComplete && preflight.buttonEnabled, label);
    assert.equal(preflight.hint.visible, true, `${label} warning: ${preflight.hint.reasons}`);
    assert.equal(preflight.button.visible, true, `${label} button: ${preflight.button.reasons}`);
  }
  async function assertVisibleFactory(page, transferId) {
    const call = await page.evaluate((id) => window.__productSave.calls.find((c) => c.transferId === id), transferId);
    const e = call.warningEvidence;
    report.narrowScreen.factories.push({ transferId, clickStack: call.clickStack, active: call.active, evidence: e });
    assert.ok(call.clickStack && call.active && e.sameRow && e.sameHint && e.sameButton && e.textComplete && e.buttonEnabled);
    assert.ok(e.preflight.atMs <= e.atMs && e.hint.visible && e.button.visible);
    assert.equal(e.phase, 'offered'); assert.equal(e.theme, e.preflight.theme); assert.deepEqual(e.viewport, e.preflight.viewport);
    assert.deepEqual(e.hint.rect, e.preflight.hint.rect); assert.deepEqual(e.button.rect, e.preflight.button.rect);
  }
  async function narrowSnapshot(page, id, label) {
    const row = rowFor(page, id), buttons = row.locator('button:visible');
    const record = { label, id, buttons: [] }; report.narrowScreen.states.push(record);
    for (const button of await buttons.all()) {
      await button.scrollIntoViewIfNeeded();
      const state = await button.evaluate((node) => ({ action: node.dataset.action, disabled: node.disabled, ...window.__fileVisibility(node) }));
      record.buttons.push(state); assert.equal(state.visible, true, `${label} ${state.action}: ${state.reasons}`);
    }
    if (await row.locator('[data-file-hint]').isVisible()) await row.locator('[data-file-hint]').scrollIntoViewIfNeeded();
    Object.assign(record, await row.evaluate((row) => {
      const stream = row.closest('[data-message-stream]'), content = row.querySelector('[data-file-content]'), card = content.getBoundingClientRect();
      const nodes = [...row.querySelectorAll('strong,[data-file-size],[data-receiver-id],.transfer-meta,button,summary,[data-file-hint]')]
        .filter((node) => node.getClientRects().length && !node.closest('[hidden]'));
      return { phase: row.dataset.filePhase, transferId: row.dataset.transferId, theme: document.documentElement.dataset.theme,
        width: innerWidth, height: innerHeight, detailsOpen: row.querySelector('details')?.open,
        summary: row.querySelector('summary')?.textContent, hint: row.querySelector('[data-file-hint]').textContent,
        documentWidth: document.documentElement.scrollWidth, streamWidth: stream.clientWidth, streamScrollWidth: stream.scrollWidth,
        card: { left: card.left, right: card.right, clientWidth: content.clientWidth, scrollWidth: content.scrollWidth },
        horizontal: nodes.map((node) => { const r = node.getBoundingClientRect(); return { tag: node.tagName, action: node.dataset.action,
          left: r.left, right: r.right, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth }; }), atMs: Date.now() };
    }));
    record.screenshot = `s082-${label}.png`; await fileUiScreenshot(page, record.screenshot);
    assert.ok(record.documentWidth <= record.width && record.streamScrollWidth <= record.streamWidth + 1);
    assert.ok(record.card.left >= 0 && record.card.right <= record.width && record.card.scrollWidth <= record.card.clientWidth + 1);
    assert.ok(record.horizontal.every((r) => r.left >= record.card.left - 1 && r.right <= record.card.right + 1
      && (!r.clientWidth || r.scrollWidth <= r.clientWidth + 1)), JSON.stringify(record.horizontal));
    return record;
  }
  async function visibilityControls(page) {
    const controls = await page.evaluate(() => {
      const root = document.createElement('div');
      root.style.cssText = 'position:fixed;left:30px;top:110px;width:200px;height:80px;z-index:2147483646;background:white;color:black;font:16px/24px sans-serif;overflow:visible';
      const warning = document.createElement('p'); warning.textContent = '立即清空且取消无法恢复'; warning.style.cssText = 'margin:0;width:190px';
      root.append(warning); document.body.append(root);
      const result = [], read = (kind) => result.push({ kind, textPresent: warning.textContent.includes('立即清空'), ...window.__fileVisibility(warning) });
      try {
        read('visible-control'); root.hidden = true; read('hidden-ancestor'); root.hidden = false;
        root.style.display = 'none'; read('display-none-ancestor'); root.style.display = 'block';
        root.style.visibility = 'hidden'; read('visibility-hidden-ancestor'); root.style.visibility = 'visible';
        root.style.opacity = '0'; read('transparent-ancestor'); root.style.opacity = '1';
        root.style.top = '-200px'; read('outside-viewport'); root.style.top = '110px';
        root.style.overflow = 'auto'; root.style.height = '12px'; read('scroll-clipping'); root.style.height = '80px'; root.style.overflow = 'visible';
        const cover = document.createElement('div'); cover.style.cssText = 'position:absolute;inset:0;background:black;z-index:1';
        root.append(cover); read('occluded');
        cover.style.height = '8px'; cover.style.bottom = 'auto'; read('partial-top-occlusion');
        cover.style.height = '80px'; cover.style.pointerEvents = 'none'; cover.dataset.dropOverlay = ''; read('product-pointer-none-overlay');
        cover.remove(); read('restored-control');
        const button = document.createElement('button'); button.textContent = '接收';
        button.style.cssText = 'border:0;border-radius:8px;width:60px;height:44px'; root.append(button);
        result.push({ kind: 'rounded-button-control', textPresent: true, ...window.__fileVisibility(button) });
      } finally { root.remove(); }
      return result;
    });
    report.narrowScreen.controls = controls;
    assert.ok(controls.every((c) => c.textPresent));
    assert.ok(controls.filter((c) => c.kind.endsWith('control')).every((c) => c.visible));
    assert.ok(controls.filter((c) => !c.kind.endsWith('control')).every((c) => !c.visible));
  }
  async function navigate(page, url) {
    await page.evaluate((url) => {
      const s = window.__productSave;
      if (!window.__softNavigation) {
        window.__softNavigation = { product: s, rtc: window.__rtc, pcs: [...window.__rtc.pcs],
          channels: [...window.__rtc.channels], events: [] };
        for (const type of ['astro:before-swap', 'astro:after-swap', 'astro:page-load']) {
          document.addEventListener(type, () => window.__softNavigation.events.push({ type, path: location.pathname, atMs: Date.now() }));
        }
      }
      window.__navigationSentinel = s.realmId;
      const link = document.createElement('a'); link.href = url; document.body.append(link); link.click();
    }, url);
    await page.waitForURL(`**${url}`);
    await page.waitForFunction((url) => location.pathname === url
      && window.__softNavigation?.events.some((event) => event.type === 'astro:page-load' && event.path === url)
      && (url === '/about/' ? !document.querySelector('#transfer-app')
        : document.querySelector('#transfer-app[data-controller-ready=true][data-screen=lobby]')), url);
    const result = await page.evaluate(() => {
      const n = window.__softNavigation, s = window.__productSave;
      return { path: location.pathname, realmId: s.realmId, sentinel: window.__navigationSentinel,
        sameProductObserver: n.product === s, sameRtcObserver: n.rtc === window.__rtc,
        sameOldPcs: n.pcs.every((pc, i) => pc === window.__rtc.pcs[i]),
        sameOldChannels: n.channels.every((dc, i) => dc === window.__rtc.channels[i]),
        originalPcCount: n.pcs.length, originalChannelCount: n.channels.length, events: n.events, atMs: Date.now() };
    });
    assert.equal(result.realmId, result.sentinel);
    for (const key of ['sameProductObserver', 'sameRtcObserver', 'sameOldPcs', 'sameOldChannels']) assert.equal(result[key], true);
    assert.equal(result.originalPcCount, 1); assert.equal(result.originalChannelCount, 2);
    return result;
  }
  let a, b;
  try {
    const nativeState = () => ({
      pcs: window.__rtc.pcs.map((pc) => ({ connectionState: pc.connectionState, iceConnectionState: pc.iceConnectionState })),
      channels: window.__rtc.channels.map((dc) => ({ label: dc.label, readyState: dc.readyState })),
      events: window.__productSave.rtcEvents, atMs: Date.now(),
    });
    for (const mode of ['same-room', 'cross-room']) {
      await check(`closed row late cleanup error: ${mode}`, async () => {
        const source = await pageFor(`closed-error-source-${mode}`), owner = await pageFor(`closed-error-owner-${mode}`);
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const oldRoomCode = await source.locator('[data-action=copy-code]').textContent();
        await owner.getByLabel('房间码', { exact: true }).fill(oldRoomCode);
        await owner.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, owner].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const bytes = Buffer.from([29, 61, 97]), selectedId = await choose(source, bytes);
        await send(source); await offered(owner).waitFor();
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(owner).getAttribute('data-message-id');
        const transferId = await offered(owner).getAttribute('data-transfer-id'), ids = { sourceId, receiverId, transferId };
        // The default picker captures this object: install the fault before accept.
        await owner.evaluate((id) => {
          window.__productSave.holdWrites[id] = true;
          window.__productSave.faults[id] = { abort: 'SecurityError' };
        }, transferId);
        await offered(owner).getByRole('button', { name: '接收文件', exact: true }).click();
        await owner.waitForFunction((id) => {
          const s = window.__productSave, op = s.calls.find((c) => c.transferId === id)?.operations.write;
          return op?.started === 1 && op.settled === 0 && Boolean(s.writeReleases[id]);
        }, transferId);
        const snapshot = ({ sourceId, receiverId, transferId }) => {
          const s = window.__productSave, row = document.querySelector(`[data-message-id="${receiverId}"]`);
          return { realmId: s.realmId, memberId: s.selfId, screen: document.querySelector('#transfer-app')?.dataset.screen,
            receiverRows: document.querySelectorAll(`[data-message-id="${receiverId}"]`).length,
            oldTransferRows: document.querySelectorAll(`[data-transfer-id="${transferId}"]`).length,
            phase: row?.dataset.filePhase, progress: row?.querySelector('progress')?.value,
            cleaning: Boolean(row?.querySelector('[data-file-hint]')?.textContent.includes('正在清理')),
            rows: [...document.querySelectorAll('[data-direction]')].map((node) => ({ messageId: node.dataset.messageId,
              transferId: node.dataset.transferId, phase: node.dataset.filePhase, progress: node.querySelector('progress')?.value })),
            notice: document.querySelector('[data-compose-notice]')?.textContent,
            call: s.calls.find((c) => c.transferId === transferId), heldKeys: Object.keys(s.writeReleases),
            reads: s.reads, frames: s.fileFrames.filter((f) => f.transferId === transferId),
            diagnostics: s.diagnostics, diagnosticEvents: s.diagnosticEvents,
            unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics, atMs: Date.now() };
        };
        const before = await owner.evaluate(snapshot, ids), sourceBefore = await source.evaluate(snapshot, ids);
        const nativeBefore = { owner: await owner.evaluate(nativeState), source: await source.evaluate(nativeState) };
        const sink = handles.get(before.call.sinkId);
        assert.equal(selectedId, 1); assert.ok(before.call.clickStack && before.call.active && before.call.warningVisible);
        assert.equal(sink.writtenBytes, 0); assert.ok(sink.handle);
        assert.deepEqual(before.heldKeys, [transferId]); assert.deepEqual(before.diagnostics, []);
        const cancelAtMs = await owner.evaluate(() => Date.now());
        await rowFor(owner, receiverId).getByRole('button', { name: '取消传输', exact: true }).click();
        await Promise.all([waitPhase(owner, receiverId, 'cancelled'), waitPhase(source, sourceId, 'cancelled')]);
        await owner.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"] [data-file-hint]`)?.textContent.includes('正在清理'), receiverId);
        const cancelled = await owner.evaluate(snapshot, ids);
        assert.equal(cancelled.cleaning, true); assert.equal(cancelled.call.operations.write.settled, 0);
        const closeRowAtMs = await owner.evaluate(() => Date.now());
        await rowFor(owner, receiverId).getByRole('button', { name: '关闭文件', exact: true }).click();
        await rowFor(owner, receiverId).waitFor({ state: 'detached' });
        const closed = await owner.evaluate(snapshot, ids);
        assert.equal(closed.receiverRows, 0); assert.equal(closed.oldTransferRows, 0);
        assert.equal(closed.call.operations.write.settled, 0); assert.equal(closed.memberId, before.memberId);
        assert.equal(closed.realmId, before.realmId); assert.equal(closed.screen, 'chat');
        let exitAtMs, exited, joined, newcomer, newPeerMemberId;
        const newSamples = [];
        async function healthyNewRoom(from, to, data, phase) {
          const selectedId = await choose(from, data); await send(from); await offered(to).waitFor();
          const sourceId = await outgoing(from).getAttribute('data-message-id'), receiverId = await offered(to).getAttribute('data-message-id');
          await offered(to).getByRole('button', { name: '接收文件', exact: true }).click();
          await saved(from, to, sourceId, receiverId, data);
          const sample = report.samples.at(-1);
          assert.notEqual(sample.transferId, transferId); assert.notEqual(sample.sinkId, before.call.sinkId);
          await barrier(from, to); await barrier(to, from);
          newSamples.push({ ...sample, selectedId, phase, textAckBothDirections: true });
        }
        if (mode === 'cross-room') {
          exitAtMs = await owner.evaluate(() => Date.now()); await exit(owner);
          await owner.waitForSelector('#transfer-app[data-screen=lobby]');
          await source.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
          exited = await owner.evaluate(snapshot, ids);
          assert.equal(exited.call.operations.write.settled, 0); assert.deepEqual(exited.diagnostics, []);
          newcomer = await pageFor('closed-error-newcomer');
          await owner.getByRole('button', { name: '创建房间', exact: true }).click();
          await owner.waitForSelector('#transfer-app[data-screen=chat]');
          const newRoomCode = await owner.locator('[data-action=copy-code]').textContent(); assert.notEqual(newRoomCode, oldRoomCode);
          await newcomer.getByLabel('房间码', { exact: true }).fill(newRoomCode);
          await newcomer.getByRole('button', { name: '加入', exact: true }).click();
          await Promise.all([owner, newcomer].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
          joined = await owner.evaluate(snapshot, ids); newPeerMemberId = await newcomer.evaluate(() => window.__productSave.selfId);
          assert.equal(new Set([before.memberId, sourceBefore.memberId, joined.memberId, newPeerMemberId]).size, 4);
          assert.equal(joined.realmId, before.realmId); assert.deepEqual(joined.rows, []); assert.equal(joined.notice, '');
          await healthyNewRoom(owner, newcomer, Buffer.from([131, 151]), 'before-release');
        }
        const held = await owner.evaluate(snapshot, ids), peerHeld = newcomer ? await newcomer.evaluate(snapshot, ids) : undefined;
        assert.equal(held.call.operations.write.settled, 0); assert.deepEqual(held.heldKeys, [transferId]);
        const releaseAtMs = await owner.evaluate((id) => {
          const s = window.__productSave, release = s.writeReleases[id], atMs = Date.now();
          delete s.holdWrites[id]; delete s.writeReleases[id]; release(); return atMs;
        }, transferId);
        const expectedStages = ['receive-cleanup', 'receive-cancel', 'receive-close', mode === 'same-room' ? 'file-cleanup' : 'rtc-dispose'];
        await owner.waitForFunction(({ transferId, expectedStages }) => {
          const s = window.__productSave, call = s.calls.find((c) => c.transferId === transferId);
          return call?.operations.abort?.rejected === 1 && Object.values(call.operations).every((op) => op.started === op.settled)
            && expectedStages.every((stage) => s.diagnostics.some((d) => d.stage === stage && d.name === 'SecurityError'));
        }, { transferId, expectedStages });
        const settled = await owner.evaluate(snapshot, ids), peerSettled = newcomer ? await newcomer.evaluate(snapshot, ids) : undefined;
        assert.deepEqual(settled.rows, held.rows); assert.equal(settled.notice, held.notice); assert.equal(settled.receiverRows, 0);
        assert.deepEqual(settled.diagnostics.map((d) => d.stage).sort(), [...expectedStages].sort());
        if (mode === 'same-room') {
          assert.equal(settled.memberId, before.memberId); assert.equal(settled.screen, 'chat');
          assert.ok(settled.diagnosticEvents.some((d) => d.stage === 'file-cleanup' && d.atMs >= releaseAtMs));
          exitAtMs = await owner.evaluate(() => Date.now()); await exit(owner);
          await owner.waitForSelector('#transfer-app[data-screen=lobby]');
          await owner.waitForFunction(() => window.__productSave.diagnostics.some((d) => d.stage === 'rtc-dispose' && d.name === 'SecurityError'));
          exited = await owner.evaluate(snapshot, ids);
          assert.ok(exited.diagnosticEvents.find((d) => d.stage === 'rtc-dispose').atMs >= exitAtMs);
        } else {
          assert.deepEqual(peerSettled.rows, peerHeld.rows); assert.equal(peerSettled.notice, peerHeld.notice);
          assert.ok(!settled.diagnostics.some((d) => d.stage === 'file-cleanup'));
          await healthyNewRoom(newcomer, owner, Buffer.from([173, 193, 211]), 'after-release');
        }
        const result = await owner.evaluate(snapshot, ids), sourceAfter = await source.evaluate(snapshot, ids);
        const peerAfter = newcomer ? await newcomer.evaluate(snapshot, ids) : undefined;
        // pc.close() is synchronous; native DataChannel close events can follow
        // in a later task. Observe actual closure before asserting final state.
        const nativeClosingObservation = await owner.evaluate(nativeState);
        await owner.waitForFunction(() => window.__rtc.pcs[0].connectionState === 'closed'
          && window.__rtc.channels.slice(0, 2).every((dc) => dc.readyState === 'closed'));
        const nativeAfter = { owner: await owner.evaluate(nativeState), source: await source.evaluate(nativeState) };
        const operations = result.call.operations, actual = await readFile(sink.filePath);
        for (const [op, counts] of Object.entries(operations)) {
          assert.equal(counts.started, 1); assert.equal(counts.settled, 1); assert.equal(counts.rejected, op === 'abort' ? 1 : 0);
        }
        assert.deepEqual(Object.keys(operations).sort(), ['picker', 'createWritable', 'write', 'abort'].sort());
        assert.deepEqual(actual, bytes); assert.equal(sink.closeCount, 0); assert.equal(sink.abortCount, 0); assert.ok(sink.handle);
        assert.equal(result.realmId, before.realmId); assert.equal(result.receiverRows, 0); assert.deepEqual(result.heldKeys, []);
        for (const state of [result, sourceAfter, ...(peerAfter ? [peerAfter] : [])]) {
          assert.deepEqual(state.unhandled, []); assert.equal(state.unexpectedDiagnostics, 0);
          assert.ok(state.diagnostics.every((d) => Object.keys(d).sort().join(',') === 'name,stage' && d.name === 'SecurityError'));
          assert.equal(state.frames.filter((f) => f.atMs >= releaseAtMs && ['file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
          assert.equal(state.frames.filter((f) => ['file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
        }
        assert.deepEqual(sourceAfter.diagnostics, []); if (peerAfter) assert.deepEqual(peerAfter.diagnostics, []);
        assert.equal(sourceAfter.frames.filter((f) => f.direction === 'sent' && f.type === 'file-binary').length, 1);
        assert.equal(operations.write.startedAtMs <= cancelAtMs && cancelAtMs <= cancelled.atMs && cancelled.atMs <= closeRowAtMs
          && closeRowAtMs <= closed.atMs && closed.atMs <= releaseAtMs && releaseAtMs <= operations.write.settledAtMs
          && operations.write.settledAtMs <= operations.abort.startedAtMs && operations.abort.settledAtMs <= result.atMs, true);
        const rootEvent = result.diagnosticEvents.find((d) => d.stage === 'rtc-dispose');
        assert.ok(rootEvent && rootEvent.atMs >= exitAtMs && rootEvent.atMs >= operations.abort.settledAtMs);
        assert.equal(nativeAfter.owner.pcs[0].connectionState, 'closed');
        assert.ok(nativeAfter.owner.channels.slice(0, 2).every((dc) => dc.readyState === 'closed'));
        if (newcomer) assert.equal(nativeAfter.owner.pcs[1].connectionState, 'connected');
        expectedHostFallback.add(before.call.sinkId);
        report.closedRowCleanup.push({ mode, selectedId, sourceId, receiverId, transferId, sourceMemberId: sourceBefore.memberId,
          receiverMemberId: before.memberId, sinkId: before.call.sinkId, newPeerMemberId, before, sourceBefore, cancelled, closed,
          held, settled, exited, joined, result, sourceAfter, peerHeld, peerSettled, peerAfter, newSamples,
          cancelAtMs, closeRowAtMs, exitAtMs, releaseAtMs, operations, nativeBefore, nativeClosingObservation, nativeAfter,
          sizeBytes: actual.length, sha256: hash(actual), hostWrittenBytes: sink.writtenBytes,
          hostCloseCount: sink.closeCount, hostAbortCount: sink.abortCount, hostHandleClosed: false, fixtureFallbackExpected: true });
        if (newcomer) { await exit(newcomer); await exit(owner); }
        await exit(source);
        await Promise.all([source, owner, ...(newcomer ? [newcomer] : [])].map((page) => page.context().close()));
      });
    }
    for (const action of ['exit', 'soft-navigation']) for (const heldStage of ['picker', 'createWritable']) {
      await check(`${action === 'exit' ? 'cross room save open' : 'soft navigation started'}: ${heldStage}`, async () => {
        const source = await pageFor(`cross-open-source-${action}-${heldStage}`), owner = await pageFor(`cross-open-owner-${action}-${heldStage}`);
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const oldRoomCode = await source.locator('[data-action=copy-code]').textContent();
        await owner.getByLabel('房间码', { exact: true }).fill(oldRoomCode);
        await owner.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, owner].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        if (action === 'soft-navigation') { await barrier(source, owner); await barrier(owner, source); }
        const selectedId = await choose(source, Buffer.from([31, 53, 73]));
        await send(source); await offered(owner).waitFor();
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(owner).getAttribute('data-message-id');
        const transferId = await offered(owner).getAttribute('data-transfer-id'), key = `${transferId}:${heldStage}`;
        await owner.evaluate((key) => { window.__productSave.holdSaveOperations[key] = true; }, key);
        await offered(owner).getByRole('button', { name: '接收文件', exact: true }).click();
        await owner.waitForFunction(({ transferId, heldStage, key }) => {
          const s = window.__productSave, call = s.calls.find((c) => c.transferId === transferId);
          return call?.operations[heldStage]?.started === 1 && call.operations[heldStage].settled === 0 && Boolean(s.saveOperationReleases[key]);
        }, { transferId, heldStage, key });
        const snapshot = ({ sourceId, receiverId, transferId }) => {
          const s = window.__productSave;
          return { realmId: s.realmId, memberId: s.selfId, path: location.pathname, appPresent: Boolean(document.querySelector('#transfer-app')),
            messageCount: document.querySelectorAll('[data-message-id]').length, call: s.calls.find((c) => c.transferId === transferId),
            reads: s.reads, selectedCount: s.selectedCount, heldKeys: Object.keys(s.saveOperationReleases),
            oldRows: document.querySelectorAll(`[data-message-id="${sourceId}"], [data-message-id="${receiverId}"], [data-transfer-id="${transferId}"]`).length,
            rows: [...document.querySelectorAll('[data-direction]')].map((row) => ({ messageId: row.dataset.messageId,
              transferId: row.dataset.transferId, phase: row.dataset.filePhase, progress: row.querySelector('progress')?.value })),
            notice: document.querySelector('[data-compose-notice]')?.textContent,
            frames: s.fileFrames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics,
            unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics, atMs: Date.now() };
        };
        const ids = { sourceId, receiverId, transferId }, before = await owner.evaluate(snapshot, ids);
        const sourceBefore = await source.evaluate(snapshot, ids), sink = handles.get(before.call.sinkId);
        const nativeBefore = { source: await source.evaluate(nativeState), owner: await owner.evaluate(nativeState) };
        assert.equal(selectedId, 1); assert.equal(sourceBefore.selectedCount, 1); assert.deepEqual(sourceBefore.reads, []);
        assert.ok(before.call.clickStack && before.call.active && before.call.warningVisible && sink.handle);
        for (const state of Object.values(nativeBefore)) {
          assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].connectionState, 'connected');
          assert.equal(state.channels.length, 2); assert.ok(state.channels.every((dc) => dc.readyState === 'open'));
        }
        const triggerAtMs = await owner.evaluate(() => Date.now());
        const navigation = [];
        if (action === 'exit') { await exit(owner); await owner.waitForSelector('#transfer-app[data-screen=lobby]'); }
        else navigation.push(await navigate(owner, '/about/'));
        await source.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
        await owner.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
          && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
        await source.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
          && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
        const survivor = await source.evaluate(() => ({ memberIds: window.__productSave.members.map((m) => m.memberId),
          memberCount: document.querySelector('[data-member-count]')?.textContent, atMs: Date.now() }));
        assert.equal(survivor.memberCount, '1/6'); assert.ok(!survivor.memberIds.includes(before.memberId));
        const exited = await owner.evaluate(snapshot, ids);
        assert.equal(exited.realmId, before.realmId); assert.equal(exited.oldRows, 0);
        assert.equal(exited.call.operations[heldStage].settled, 0);
        const newcomer = await pageFor(`cross-open-newcomer-${action}-${heldStage}`);
        if (action === 'soft-navigation') {
          assert.equal(exited.path, '/about/'); assert.equal(exited.appPresent, false);
          navigation.push(await navigate(owner, '/transfer/'));
          const returned = navigation.at(-1).returned = await owner.evaluate(snapshot, ids);
          assert.equal(returned.path, '/transfer/'); assert.equal(returned.appPresent, true);
          assert.deepEqual(returned.rows, []); assert.equal(returned.messageCount, 0); assert.equal(returned.oldRows, 0);
        }
        await owner.getByRole('button', { name: '创建房间', exact: true }).click();
        await owner.waitForSelector('#transfer-app[data-screen=chat]');
        const newRoomCode = await owner.locator('[data-action=copy-code]').textContent();
        assert.notEqual(newRoomCode, oldRoomCode);
        await newcomer.getByLabel('房间码', { exact: true }).fill(newRoomCode);
        await newcomer.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([owner, newcomer].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const joined = await owner.evaluate(snapshot, ids), newPeerMemberId = await newcomer.evaluate(() => window.__productSave.selfId);
        assert.equal(joined.realmId, before.realmId); assert.notEqual(joined.memberId, before.memberId);
        assert.notEqual(joined.memberId, sourceBefore.memberId); assert.notEqual(newPeerMemberId, sourceBefore.memberId);
        assert.equal(joined.oldRows, 0); assert.equal(joined.messageCount, 0); assert.deepEqual(joined.rows, []); assert.equal(joined.notice, '');
        const newSamples = [];
        async function healthyNewRoom(from, to, bytes, phase) {
          const selectedId = await choose(from, bytes);
          await send(from); await offered(to).waitFor();
          const sourceId = await outgoing(from).getAttribute('data-message-id'), receiverId = await offered(to).getAttribute('data-message-id');
          await offered(to).getByRole('button', { name: '接收文件', exact: true }).click();
          await saved(from, to, sourceId, receiverId, bytes);
          const sample = report.samples.at(-1);
          assert.notEqual(sample.transferId, transferId); assert.notEqual(sample.sourceId, ids.sourceId); assert.notEqual(sample.sinkId, before.call.sinkId);
          await barrier(from, to); await barrier(to, from);
          newSamples.push({ ...sample, selectedId, phase, sourceMemberId: await from.evaluate(() => window.__productSave.selfId),
            receiverMemberId: await to.evaluate(() => window.__productSave.selfId), textAckBothDirections: true });
        }
        await healthyNewRoom(owner, newcomer, Buffer.from([83, 101, 127]), 'before-release');
        const held = await owner.evaluate(snapshot, ids), peerHeld = await newcomer.evaluate(snapshot, ids);
        assert.equal(held.call.operations[heldStage].started, 1); assert.equal(held.call.operations[heldStage].settled, 0);
        assert.deepEqual(held.heldKeys, [key]); assert.equal(held.oldRows, 0); assert.equal(peerHeld.oldRows, 0);
        const releaseAtMs = await owner.evaluate((key) => {
          const s = window.__productSave, release = s.saveOperationReleases[key], atMs = Date.now();
          delete s.saveOperationReleases[key]; delete s.holdSaveOperations[key]; release(); return atMs;
        }, key);
        await owner.waitForFunction(({ transferId, heldStage }) => {
          const s = window.__productSave, call = s.calls.find((c) => c.transferId === transferId);
          return Object.values(call.operations).every((op) => op.started === op.settled)
            && (heldStage === 'picker' || call.operations.abort?.settled === 1)
            && s.diagnostics.some((d) => d.stage === 'receive-accept' && d.name === 'AbortError');
        }, { transferId, heldStage });
        const settled = await owner.evaluate(snapshot, ids), peerSettled = await newcomer.evaluate(snapshot, ids);
        assert.equal(settled.messageCount, held.messageCount); assert.equal(peerSettled.messageCount, peerHeld.messageCount);
        assert.equal(settled.notice, held.notice); assert.deepEqual(settled.rows, held.rows);
        assert.equal(peerSettled.notice, peerHeld.notice); assert.deepEqual(peerSettled.rows, peerHeld.rows);
        await healthyNewRoom(newcomer, owner, Buffer.from([139, 157]), 'after-release');
        const result = await owner.evaluate(snapshot, ids), sourceAfter = await source.evaluate(snapshot, ids), peerAfter = await newcomer.evaluate(snapshot, ids);
        const nativeAfter = { owner: await owner.evaluate(nativeState), source: await source.evaluate(nativeState), newcomer: await newcomer.evaluate(nativeState) };
        const actual = await readFile(sink.filePath), operations = result.call.operations;
        report[action === 'exit' ? 'crossRoom' : 'softNavigation'].push({ heldStage, navigation, survivor, selectedId, sourceId, receiverId, transferId, sourceMemberId: sourceBefore.memberId,
          receiverMemberId: before.memberId, sinkId: before.call.sinkId, newMemberId: joined.memberId, newPeerMemberId,
          before, sourceBefore, exited, joined, held, peerHeld, settled, peerSettled, result, sourceAfter, peerAfter, newSamples,
          triggerAtMs, releaseAtMs, observedAtMs: result.atMs, nativeBefore, nativeAfter, operations,
          roomChanged: true, sameRealm: true, action, fixtureFallbackExpected: heldStage === 'picker',
          closeCount: sink.closeCount, abortCount: sink.abortCount, hostHandleClosed: sink.handle === null, sizeBytes: actual.length, sha256: hash(actual) });
        assert.equal(result.realmId, before.realmId); assert.equal(result.memberId, joined.memberId);
        assert.equal(result.oldRows, 0); assert.equal(peerAfter.oldRows, 0); assert.deepEqual(result.heldKeys, []);
        assert.deepEqual(result.diagnostics, [{ stage: 'receive-accept', name: 'AbortError' }]);
        for (const state of [result, sourceAfter, peerAfter]) {
          assert.deepEqual(state.unhandled, []); assert.equal(state.unexpectedDiagnostics, 0);
          assert.equal(state.frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
        }
        assert.deepEqual(sourceAfter.diagnostics, []); assert.deepEqual(peerAfter.diagnostics, []); assert.deepEqual(sourceAfter.reads, []);
        for (const op of Object.values(operations)) assert.ok(op.started === op.settled && !op.rejected);
        assert.equal(operations.picker.started, 1); assert.equal(operations.createWritable?.started ?? 0, heldStage === 'picker' ? 0 : 1);
        assert.equal(operations.abort?.started ?? 0, heldStage === 'picker' ? 0 : 1);
        for (const op of ['write', 'close', 'getFile']) assert.equal(operations[op]?.started ?? 0, 0);
        assert.ok(before.call.operations[heldStage].startedAtMs <= triggerAtMs && triggerAtMs <= exited.atMs
          && exited.atMs <= joined.atMs && joined.atMs <= held.atMs && held.atMs <= releaseAtMs
          && releaseAtMs <= operations[heldStage].settledAtMs && operations[heldStage].settledAtMs <= result.atMs);
        assert.equal(actual.length, 0); assert.equal(sink.closeCount, 0); assert.equal(sink.abortCount, heldStage === 'picker' ? 0 : 1);
        assert.equal(sink.handle === null, heldStage !== 'picker');
        assert.equal(nativeAfter.owner.pcs.length, 2); assert.equal(nativeAfter.owner.pcs[0].connectionState, 'closed');
        assert.equal(nativeAfter.owner.pcs[1].connectionState, 'connected');
        assert.ok(nativeAfter.owner.channels.slice(0, 2).every((dc) => dc.readyState === 'closed'));
        assert.ok(nativeAfter.owner.channels.slice(2).every((dc) => dc.readyState === 'open'));
        assert.ok(nativeAfter.owner.events.every((event) => event.trusted));
        assert.ok(nativeAfter.owner.events.some((event) => event.kind === 'channel' && event.type === 'close' && event.atMs >= triggerAtMs && event.atMs <= joined.atMs));
        if (heldStage === 'picker') expectedHostFallback.add(before.call.sinkId);
        await exit(source); await exit(newcomer); await exit(owner);
        await Promise.all([source, owner, newcomer].map((page) => page.context().close()));
      });
    }
    for (const action of ['exit', 'soft-navigation']) for (const heldStage of ['read', 'write', 'close']) {
      await check(`${action === 'exit' ? 'cross room started' : 'soft navigation started'}: ${heldStage}`, async () => {
        const source = await pageFor(`cross-source-${action}-${heldStage}`), target = await pageFor(`cross-target-${action}-${heldStage}`);
        const owner = heldStage === 'read' ? source : target, oldPeer = heldStage === 'read' ? target : source;
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const oldRoomCode = await source.locator('[data-action=copy-code]').textContent();
        await target.getByLabel('房间码', { exact: true }).fill(oldRoomCode);
        await target.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        if (action === 'soft-navigation') { await barrier(source, target); await barrier(target, source); }
        const bytes = Buffer.from([31, 53, 73]), selectedId = await choose(source, bytes);
        if (heldStage === 'read') await source.evaluate((id) => { window.__productSave.holdReads[id] = true; }, selectedId);
        await send(source); await offered(target).waitFor();
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
        const transferId = await offered(target).getAttribute('data-transfer-id');
        if (heldStage !== 'read') await target.evaluate(({ heldStage, transferId }) => {
          window.__productSave[heldStage === 'write' ? 'holdWrites' : 'holdCloses'][transferId] = true;
        }, { heldStage, transferId });
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        const ids = { heldStage, selectedId, sourceId, receiverId, transferId };
        await owner.waitForFunction(({ heldStage, selectedId, transferId }) => {
          const s = window.__productSave;
          if (heldStage === 'read') {
            const reads = s.reads.filter((r) => r.selectedId === selectedId);
            return reads.length === 1 && reads[0].started === 1 && reads[0].settled === 0 && Boolean(s.readReleases[selectedId]);
          }
          const op = s.calls.find((c) => c.transferId === transferId)?.operations[heldStage];
          return op?.started === 1 && op.settled === 0 && Boolean(s[heldStage === 'write' ? 'writeReleases' : 'closeReleases'][transferId]);
        }, ids);
        const snapshot = ({ heldStage, selectedId, sourceId, receiverId, transferId }) => {
          const s = window.__productSave;
          return { realmId: s.realmId, memberId: s.selfId, path: location.pathname, appPresent: Boolean(document.querySelector('#transfer-app')),
            messageCount: document.querySelectorAll('[data-message-id]').length, selectedCount: s.selectedCount,
            selectedReads: s.reads.filter((r) => r.selectedId === selectedId), reads: s.reads,
            call: s.calls.find((c) => c.transferId === transferId), matchingCalls: s.calls.filter((c) => c.transferId === transferId).length,
            heldKeys: Object.keys(s[heldStage === 'read' ? 'readReleases' : heldStage === 'write' ? 'writeReleases' : 'closeReleases']),
            oldRows: document.querySelectorAll(`[data-message-id="${sourceId}"], [data-message-id="${receiverId}"], [data-transfer-id="${transferId}"]`).length,
            rows: [...document.querySelectorAll('[data-direction]')].map((row) => ({ messageId: row.dataset.messageId,
              transferId: row.dataset.transferId, phase: row.dataset.filePhase, progress: row.querySelector('progress')?.value })),
            notice: document.querySelector('[data-compose-notice]')?.textContent,
            frames: s.fileFrames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics,
            unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics, atMs: Date.now() };
        };
        const before = await owner.evaluate(snapshot, ids), sourceBefore = await source.evaluate(snapshot, ids), receiverBefore = await target.evaluate(snapshot, ids);
        const call = receiverBefore.call, sink = handles.get(call.sinkId);
        const nativeBefore = { owner: await owner.evaluate(nativeState), oldPeer: await oldPeer.evaluate(nativeState) };
        assert.equal(selectedId, 1); assert.equal(sourceBefore.selectedCount, 1); assert.equal(sourceBefore.selectedReads.length, 1);
        assert.deepEqual([sourceBefore.selectedReads[0].start, sourceBefore.selectedReads[0].end,
          sourceBefore.selectedReads[0].started, sourceBefore.selectedReads[0].settled], [0, bytes.length, 1, heldStage === 'read' ? 0 : 1]);
        assert.equal(receiverBefore.matchingCalls, 1); assert.ok(call.clickStack && call.active && call.warningVisible && sink.handle);
        assert.equal(sink.writtenBytes, heldStage === 'close' ? bytes.length : 0); assert.equal(sink.closeCount, 0);
        for (const state of Object.values(nativeBefore)) {
          assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].connectionState, 'connected');
          assert.equal(state.channels.length, 2); assert.ok(state.channels.every((dc) => dc.readyState === 'open'));
        }
        const triggerAtMs = await owner.evaluate(() => Date.now());
        const navigation = [];
        if (action === 'exit') { await exit(owner); await owner.waitForSelector('#transfer-app[data-screen=lobby]'); }
        else navigation.push(await navigate(owner, '/about/'));
        await oldPeer.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
        await Promise.all([owner, oldPeer].map((page) => page.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
          && window.__rtc.channels.every((dc) => dc.readyState === 'closed'))));
        if (heldStage === 'read') await target.waitForFunction((id) => {
          const call = window.__productSave.calls.find((c) => c.transferId === id);
          return call.operations.abort?.settled === 1 && Object.values(call.operations).every((op) => op.started === op.settled);
        }, transferId);
        const survivor = await oldPeer.evaluate(() => ({ memberIds: window.__productSave.members.map((m) => m.memberId),
          memberCount: document.querySelector('[data-member-count]')?.textContent, atMs: Date.now() }));
        assert.equal(survivor.memberCount, '1/6'); assert.ok(!survivor.memberIds.includes(before.memberId));
        const exited = await owner.evaluate(snapshot, ids);
        const newcomer = await pageFor(`cross-newcomer-${action}-${heldStage}`);
        if (action === 'soft-navigation') {
          assert.equal(exited.path, '/about/'); assert.equal(exited.appPresent, false);
          navigation.push(await navigate(owner, '/transfer/'));
          const returned = navigation.at(-1).returned = await owner.evaluate(snapshot, ids);
          assert.equal(returned.path, '/transfer/'); assert.equal(returned.appPresent, true);
          assert.deepEqual(returned.rows, []); assert.equal(returned.messageCount, 0); assert.equal(returned.oldRows, 0);
        }
        await owner.getByRole('button', { name: '创建房间', exact: true }).click();
        await owner.waitForSelector('#transfer-app[data-screen=chat]');
        const newRoomCode = await owner.locator('[data-action=copy-code]').textContent(); assert.notEqual(newRoomCode, oldRoomCode);
        await newcomer.getByLabel('房间码', { exact: true }).fill(newRoomCode);
        await newcomer.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([owner, newcomer].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const joined = await owner.evaluate(snapshot, ids), newPeerMemberId = await newcomer.evaluate(() => window.__productSave.selfId);
        assert.equal(new Set([sourceBefore.memberId, receiverBefore.memberId, joined.memberId, newPeerMemberId]).size, 4);
        assert.equal(joined.messageCount, 0); assert.deepEqual(joined.rows, []); assert.equal(joined.notice, '');
        const newSamples = [];
        async function healthyNewRoom(from, to, bytes, phase) {
          const selectedId = await choose(from, bytes); await send(from); await offered(to).waitFor();
          const sourceId = await outgoing(from).getAttribute('data-message-id'), receiverId = await offered(to).getAttribute('data-message-id');
          await offered(to).getByRole('button', { name: '接收文件', exact: true }).click();
          await saved(from, to, sourceId, receiverId, bytes);
          const sample = report.samples.at(-1);
          assert.notEqual(sample.transferId, transferId); assert.notEqual(sample.sourceId, ids.sourceId); assert.notEqual(sample.sinkId, call.sinkId);
          await barrier(from, to); await barrier(to, from);
          newSamples.push({ ...sample, selectedId, phase, sourceMemberId: await from.evaluate(() => window.__productSave.selfId),
            receiverMemberId: await to.evaluate(() => window.__productSave.selfId), textAckBothDirections: true });
        }
        await healthyNewRoom(owner, newcomer, Buffer.from([83, 101, 127]), 'before-release');
        const held = await owner.evaluate(snapshot, ids), peerHeld = await newcomer.evaluate(snapshot, ids);
        const operation = (state) => heldStage === 'read' ? state.selectedReads[0] : state.call.operations[heldStage];
        for (const state of [before, exited, joined, held]) {
          assert.equal(state.realmId, before.realmId); assert.deepEqual([operation(state).started, operation(state).settled], [1, 0]);
          assert.deepEqual(state.heldKeys, [String(heldStage === 'read' ? selectedId : transferId)]);
        }
        for (const state of [exited, joined, held, peerHeld]) assert.equal(state.oldRows, 0);
        const releaseAtMs = await owner.evaluate(({ heldStage, selectedId, transferId }) => {
          const s = window.__productSave, id = heldStage === 'read' ? selectedId : transferId;
          const releases = s[heldStage === 'read' ? 'readReleases' : heldStage === 'write' ? 'writeReleases' : 'closeReleases'];
          const holds = s[heldStage === 'read' ? 'holdReads' : heldStage === 'write' ? 'holdWrites' : 'holdCloses'];
          const release = releases[id], atMs = Date.now(); delete releases[id]; delete holds[id]; release(); return atMs;
        }, ids);
        await owner.waitForFunction(({ heldStage, selectedId, transferId }) => {
          const s = window.__productSave;
          if (heldStage === 'read') return s.reads.filter((r) => r.selectedId === selectedId).every((r) => r.started === r.settled);
          const call = s.calls.find((c) => c.transferId === transferId);
          return call.operations[heldStage].settled === 1 && Object.values(call.operations).every((op) => op.started === op.settled)
            && (heldStage === 'close' || call.operations.abort?.settled === 1);
        }, ids);
        const settled = await owner.evaluate(snapshot, ids), peerSettled = await newcomer.evaluate(snapshot, ids);
        assert.equal(settled.messageCount, held.messageCount); assert.equal(peerSettled.messageCount, peerHeld.messageCount);
        assert.deepEqual(settled.rows, held.rows); assert.equal(settled.notice, held.notice);
        assert.deepEqual(peerSettled.rows, peerHeld.rows); assert.equal(peerSettled.notice, peerHeld.notice);
        await healthyNewRoom(newcomer, owner, Buffer.from([139, 157]), 'after-release');
        const result = await owner.evaluate(snapshot, ids), sourceAfter = await source.evaluate(snapshot, ids), receiverAfter = await target.evaluate(snapshot, ids);
        const peerAfter = await newcomer.evaluate(snapshot, ids), operations = receiverAfter.call.operations, actual = await readFile(sink.filePath);
        const nativeAfter = { owner: await owner.evaluate(nativeState), oldPeer: await oldPeer.evaluate(nativeState), newcomer: await newcomer.evaluate(nativeState) };
        report[action === 'exit' ? 'crossRoom' : 'softNavigation'].push({ heldStage, navigation, survivor, ownerDirection: heldStage === 'read' ? 'send' : 'receive', selectedId, sourceId, receiverId, transferId,
          sourceMemberId: sourceBefore.memberId, receiverMemberId: receiverBefore.memberId, sinkId: call.sinkId, newMemberId: joined.memberId, newPeerMemberId,
          before, sourceBefore, receiverBefore, exited, joined, held, peerHeld, settled, peerSettled, result, sourceAfter, receiverAfter, peerAfter,
          newSamples, triggerAtMs, releaseAtMs, observedAtMs: result.atMs, nativeBefore, nativeAfter, operations,
          roomChanged: true, sameRealm: true, action, fixtureFallbackExpected: false, closeCount: sink.closeCount, abortCount: sink.abortCount,
          hostHandleClosed: sink.handle === null, sizeBytes: actual.length, sha256: hash(actual) });
        assert.equal(result.realmId, before.realmId); assert.equal(result.memberId, joined.memberId); assert.deepEqual(result.heldKeys, []);
        assert.deepEqual([operation(result).started, operation(result).settled, operation(result).rejected], [1, 1, 0]);
        assert.ok(operation(before).startedAtMs <= triggerAtMs && triggerAtMs <= exited.atMs && exited.atMs <= joined.atMs
          && joined.atMs <= held.atMs && held.atMs <= releaseAtMs && releaseAtMs <= operation(result).settledAtMs && operation(result).settledAtMs <= result.atMs);
        assert.equal(sourceAfter.selectedReads.length, 1); assert.deepEqual([sourceAfter.selectedReads[0].started, sourceAfter.selectedReads[0].settled], [1, 1]);
        for (const state of [result, sourceAfter, receiverAfter, peerAfter]) {
          if (state !== (heldStage === 'read' ? receiverAfter : sourceAfter)) assert.equal(state.oldRows, 0);
          assert.deepEqual(state.diagnostics, []); assert.deepEqual(state.unhandled, []); assert.equal(state.unexpectedDiagnostics, 0);
          assert.equal(state.frames.filter((f) => f.atMs >= triggerAtMs && f.direction === 'sent'
            && ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
          assert.equal(state.frames.filter((f) => f.type === 'file-saved').length, 0);
          if (heldStage !== 'close') assert.equal(state.frames.filter((f) => ['file-ack', 'file-end'].includes(f.type)).length, 0);
          if (heldStage === 'read') assert.equal(state.frames.filter((f) => f.type === 'file-binary').length, 0);
        }
        for (const op of Object.values(operations)) assert.ok(op.started === op.settled && !op.rejected);
        for (const op of ['picker', 'createWritable']) assert.equal(operations[op].started, 1);
        assert.equal(operations.write?.started ?? 0, heldStage === 'read' ? 0 : 1);
        assert.equal(operations.close?.started ?? 0, heldStage === 'close' ? 1 : 0);
        assert.equal(operations.abort?.started ?? 0, heldStage === 'close' ? 0 : 1); assert.equal(operations.getFile?.started ?? 0, 0);
        assert.equal(sink.closeCount, heldStage === 'close' ? 1 : 0); assert.equal(sink.abortCount, heldStage === 'close' ? 0 : 1); assert.equal(sink.handle, null);
        assert.equal(actual.length, heldStage === 'read' ? 0 : bytes.length); assert.equal(hash(actual), hash(heldStage === 'read' ? Buffer.alloc(0) : bytes));
        assert.equal(nativeAfter.owner.pcs.length, 2); assert.deepEqual(nativeAfter.owner.pcs.map((pc) => pc.connectionState), ['closed', 'connected']);
        assert.equal(nativeAfter.owner.channels.length, 4); assert.ok(nativeAfter.owner.channels.slice(0, 2).every((dc) => dc.readyState === 'closed'));
        assert.ok(nativeAfter.owner.channels.slice(2).every((dc) => dc.readyState === 'open'));
        assert.ok(nativeAfter.oldPeer.pcs.every((pc) => pc.connectionState === 'closed'));
        assert.deepEqual(nativeAfter.newcomer.pcs.map((pc) => pc.connectionState), ['connected']);
        assert.ok(nativeAfter.owner.events.every((event) => event.trusted));
        assert.ok(nativeAfter.owner.events.some((event) => event.kind === 'channel' && event.type === 'close' && event.atMs >= triggerAtMs && event.atMs <= joined.atMs));
        await exit(oldPeer); await exit(newcomer); await exit(owner);
        await Promise.all([source, target, newcomer].map((page) => page.context().close()));
      });
    }
    for (const action of ['reload', 'close']) for (const heldStage of ['picker', 'createWritable', 'read', 'write', 'close']) {
      await check(`${action} started: ${heldStage}`, async () => {
        const source = await pageFor(`${action}-source-${heldStage}`), target = await pageFor(`${action}-target-${heldStage}`);
        let owner = heldStage === 'read' ? source : target;
        const oldPeer = heldStage === 'read' ? target : source;
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const oldRoomCode = await source.locator('[data-action=copy-code]').textContent();
        await target.getByLabel('房间码', { exact: true }).fill(oldRoomCode);
        await target.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        await barrier(source, target); await barrier(target, source);
        const bytes = Buffer.from([31, 53, 73]), selectedId = await choose(source, bytes);
        if (heldStage === 'read') await source.evaluate((id) => { window.__productSave.holdReads[id] = true; }, selectedId);
        await send(source); await offered(target).waitFor();
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
        const transferId = await offered(target).getAttribute('data-transfer-id'), key = `${transferId}:${heldStage}`;
        await target.evaluate(({ heldStage, transferId, key }) => {
          const s = window.__productSave;
          if (['picker', 'createWritable'].includes(heldStage)) s.holdSaveOperations[key] = true;
          if (heldStage === 'write') s.holdWrites[transferId] = true;
          if (heldStage === 'close') s.holdCloses[transferId] = true;
        }, { heldStage, transferId, key });
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await owner.waitForFunction(({ heldStage, selectedId, transferId, key }) => {
          const s = window.__productSave, op = heldStage === 'read' ? s.reads.find((r) => r.selectedId === selectedId)
            : s.calls.find((c) => c.transferId === transferId)?.operations[heldStage];
          const release = heldStage === 'read' ? s.readReleases[selectedId] : heldStage === 'write' ? s.writeReleases[transferId]
            : heldStage === 'close' ? s.closeReleases[transferId] : s.saveOperationReleases[key];
          return op?.started === 1 && op.settled === 0 && Boolean(release);
        }, { heldStage, selectedId, transferId, key });
        const snapshot = ({ selectedId, sourceId, receiverId, transferId }) => {
          const s = window.__productSave;
          return { realmId: s.realmId, memberId: s.selfId, atMs: Date.now(),
            call: s.calls.find((c) => c.transferId === transferId) ?? null,
            matchingCalls: s.calls.filter((c) => c.transferId === transferId).length,
            selectedReads: s.reads.filter((r) => r.selectedId === selectedId), selectedCount: s.selectedCount,
            frames: s.fileFrames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics,
            unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics,
            oldRows: document.querySelectorAll(`[data-message-id="${sourceId}"], [data-message-id="${receiverId}"], [data-transfer-id="${transferId}"]`).length,
            rows: [...document.querySelectorAll('[data-direction]')].map((row) => ({ messageId: row.dataset.messageId,
              transferId: row.dataset.transferId, phase: row.dataset.filePhase })),
            messageCount: document.querySelectorAll('[data-message-id]').length, notice: document.querySelector('[data-compose-notice]')?.textContent ?? null,
            roomNotice: document.querySelector('#transfer-room-notice')?.textContent ?? null,
            pcs: window.__rtc.pcs.map((pc) => ({ connectionState: pc.connectionState })),
            channels: window.__rtc.channels.map((dc) => ({ label: dc.label, readyState: dc.readyState })) };
        };
        const ids = { selectedId, sourceId, receiverId, transferId };
        const sourceBefore = await source.evaluate(snapshot, ids), receiverBefore = await target.evaluate(snapshot, ids);
        const before = heldStage === 'read' ? sourceBefore : receiverBefore, call = receiverBefore.call, sink = handles.get(call.sinkId);
        const identity = { ...ids, sourceMemberId: sourceBefore.memberId, receiverMemberId: receiverBefore.memberId,
          sinkId: call.sinkId, heldStage, ownerMemberId: before.memberId, oldRealmId: before.realmId };
        const operation = (s) => heldStage === 'read' ? s.selectedReads[0] : s.call.operations[heldStage];
        assert.equal(selectedId, 1); assert.equal(sourceBefore.selectedCount, 1);
        assert.equal(receiverBefore.matchingCalls, 1); assert.equal(sourceBefore.matchingCalls, 0);
        assert.equal(sourceBefore.selectedReads.length, ['picker', 'createWritable'].includes(heldStage) ? 0 : 1);
        if (sourceBefore.selectedReads.length) assert.deepEqual([sourceBefore.selectedReads[0].selectedId,
          sourceBefore.selectedReads[0].start, sourceBefore.selectedReads[0].end, sourceBefore.selectedReads[0].started,
          sourceBefore.selectedReads[0].settled], [selectedId, 0, bytes.length, 1, heldStage === 'read' ? 0 : 1]);
        assert.ok(call.clickStack && call.active && call.warningVisible);
        assert.deepEqual([operation(before).started, operation(before).settled, operation(before).rejected], [1, 0, 0]);
        for (const state of [sourceBefore, receiverBefore]) {
          assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].connectionState, 'connected');
          assert.equal(state.channels.length, 2); assert.ok(state.channels.every((dc) => dc.readyState === 'open'));
        }
        const hostBefore = hostState(sink);
        assert.equal(hostBefore.operations.open.settled, 1);
        assert.equal(hostBefore.writtenBytes, heldStage === 'close' ? bytes.length : 0);
        const storageKey = action === 'reload' ? 's078-pagehide' : 's079-close-pagehide';
        let metadataPage, closeObservation;
        if (action === 'close') {
          metadataPage = await owner.context().newPage(); pages.push(metadataPage);
          metadataPage.on('pageerror', (error) => errors.push(error.name));
          assert.equal(metadataPage.context(), owner.context());
          await metadataPage.goto(`${base}/404.html`, { waitUntil: 'domcontentloaded' });
          await metadataPage.evaluate((key) => localStorage.removeItem(key), storageKey);
        }
        // Registered after product cleanup; only synchronous safe metadata survives realm loss.
        await owner.evaluate(({ identity, storageKey, action }) => {
          const observed = window.__productSave, pcs = [...window.__rtc.pcs], channels = [...window.__rtc.channels];
          const storage = action === 'reload' ? sessionStorage : localStorage;
          storage.removeItem(storageKey);
          window.addEventListener('pagehide', (event) => {
            const { selectedId, transferId } = identity;
            const state = { identity, realmId: observed.realmId, memberId: observed.selfId, trusted: event.isTrusted, beforeUnload: observed.beforeUnload,
              persisted: event.persisted, atMs: Date.now(), call: observed.calls.find((c) => c.transferId === transferId) ?? null,
              selectedReads: observed.reads.filter((r) => r.selectedId === selectedId),
              frames: observed.fileFrames.filter((f) => f.transferId === transferId), diagnostics: observed.diagnostics,
              unhandled: observed.unhandled, unexpectedDiagnostics: observed.unexpectedDiagnostics,
              pcs: pcs.map((pc) => ({ connectionState: pc.connectionState })),
              channels: channels.map((dc) => ({ label: dc.label, readyState: dc.readyState })) };
            storage.setItem(storageKey, JSON.stringify(state));
          }, { once: true });
        }, { identity, storageKey, action });
        const triggerAtMs = await owner.evaluate(() => Date.now());
        assert.ok(hostBefore.operations.open.settledAtMs <= triggerAtMs);
        if (action === 'reload') await owner.reload({ waitUntil: 'domcontentloaded' });
        else {
          await Promise.all([owner.waitForEvent('close'), owner.close({ runBeforeUnload: true })]);
          closeObservation = { eventObserved: true, pageClosed: owner.isClosed(), sameContext: metadataPage.context() === owner.context(), atMs: Date.now() };
          assert.ok(closeObservation.pageClosed && closeObservation.sameContext);
        }
        const metadataOwner = metadataPage ?? owner;
        await metadataOwner.waitForFunction(({ identity, storageKey, action }) => {
          const storage = action === 'reload' ? sessionStorage : localStorage;
          const text = storage.getItem(storageKey), state = text ? JSON.parse(text) : null;
          return state?.trusted && Object.entries(identity).every(([key, value]) => state.identity[key] === value)
            && state.memberId === identity.ownerMemberId && state.realmId === identity.oldRealmId;
        }, { identity, storageKey, action });
        const pagehide = await metadataOwner.evaluate(({ storageKey, action }) => {
          const storage = action === 'reload' ? sessionStorage : localStorage;
          const value = JSON.parse(storage.getItem(storageKey)); storage.removeItem(storageKey); return value;
        }, { storageKey, action });
        assert.ok(await metadataOwner.evaluate(({ storageKey, action }) =>
          (action === 'reload' ? sessionStorage : localStorage).getItem(storageKey) === null, { storageKey, action }));
        if (action === 'close') {
          assert.ok(pagehide.atMs <= closeObservation.atMs);
          assert.equal(pagehide.beforeUnload.length, 1); assert.ok(pagehide.beforeUnload[0].trusted);
          assert.ok(triggerAtMs <= pagehide.beforeUnload[0].atMs && pagehide.beforeUnload[0].atMs <= pagehide.atMs);
          // Exposed functions belong to a Page; explicitly register them on the replacement tab.
          owner = metadataPage;
          await registerHostBindings(owner);
          await owner.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
        }
        await owner.waitForSelector('#transfer-app[data-controller-ready=true][data-screen=lobby]');
        assert.ok(pagehide.trusted && !pagehide.persisted); assert.deepEqual(pagehide.identity, identity);
        assert.deepEqual([operation(pagehide).started, operation(pagehide).settled, operation(pagehide).rejected], [1, 0, 0]);
        assert.ok(operation(before).startedAtMs <= triggerAtMs && triggerAtMs <= pagehide.atMs);
        assert.equal(pagehide.pcs.length, 1); assert.ok(pagehide.pcs.every((pc) => pc.connectionState === 'closed'));
        assert.equal(pagehide.channels.length, 2); assert.ok(pagehide.channels.every((dc) => ['closing', 'closed'].includes(dc.readyState)));
        const fresh = await owner.evaluate(({ storageKey, action }) => ({ realmId: window.__productSave.realmId, calls: window.__productSave.calls,
          reads: window.__productSave.reads, frames: window.__productSave.fileFrames, selectedCount: window.__productSave.selectedCount,
          pcs: window.__rtc.pcs.length, channels: window.__rtc.channels.length,
          held: [window.__productSave.readReleases, window.__productSave.saveOperationReleases,
            window.__productSave.writeReleases, window.__productSave.closeReleases].map((value) => Object.keys(value)),
          snapshotRemoved: (action === 'reload' ? sessionStorage : localStorage).getItem(storageKey) === null }), { storageKey, action });
        assert.notEqual(fresh.realmId, before.realmId); assert.ok(fresh.snapshotRemoved);
        for (const field of ['calls', 'reads', 'frames']) assert.deepEqual(fresh[field], []);
        assert.deepEqual(fresh.held, [[], [], [], []]); assert.equal(fresh.selectedCount, 0); assert.equal(fresh.pcs, 0); assert.equal(fresh.channels, 0);
        const lobby = await owner.evaluate(snapshot, ids);
        assert.equal(lobby.messageCount, 0); assert.equal(lobby.oldRows, 0); assert.deepEqual(lobby.rows, []);
        assert.equal(lobby.notice, null); assert.equal(lobby.roomNotice, '');
        await oldPeer.waitForFunction((oldMemberId) => document.querySelector('[data-member-count]')?.textContent === '1/6'
          && !window.__productSave.members.some((member) => member.memberId === oldMemberId)
          && window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
          && window.__rtc.channels.every((dc) => dc.readyState === 'closed'), before.memberId);
        const peerRowId = heldStage === 'read' ? receiverId : sourceId;
        await oldPeer.waitForFunction((id) => ['failed', 'cancelled'].includes(document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase), peerRowId);
        if (heldStage === 'read') await oldPeer.waitForFunction((id) => {
          const ops = window.__productSave.calls.find((c) => c.transferId === id)?.operations;
          return ops?.abort?.settled === 1 && Object.values(ops).every((op) => op.started === op.settled);
        }, transferId);
        const peerTerminal = await oldPeer.evaluate(snapshot, ids), survivor = await oldPeer.evaluate(() => ({
          memberIds: window.__productSave.members.map((member) => member.memberId),
          memberCount: document.querySelector('[data-member-count]')?.textContent, atMs: Date.now() }));
        assert.equal(survivor.memberCount, '1/6'); assert.ok(!survivor.memberIds.includes(before.memberId));
        const hostAfterUnload = hostState(sink);
        if (heldStage === 'read') assert.ok(triggerAtMs <= hostAfterUnload.operations.abort.startedAtMs
          && hostAfterUnload.operations.abort.settledAtMs <= hostAfterUnload.atMs);
        const newcomer = await pageFor(`${action}-newcomer-${heldStage}`);
        await owner.getByRole('button', { name: '创建房间', exact: true }).click();
        await owner.waitForSelector('#transfer-app[data-screen=chat]');
        const newRoomCode = await owner.locator('[data-action=copy-code]').textContent(); assert.notEqual(newRoomCode, oldRoomCode);
        await newcomer.getByLabel('房间码', { exact: true }).fill(newRoomCode);
        await newcomer.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([owner, newcomer].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const joined = await owner.evaluate(snapshot, ids), newPeerMemberId = await newcomer.evaluate(() => window.__productSave.selfId);
        assert.equal(new Set([sourceBefore.memberId, receiverBefore.memberId, joined.memberId, newPeerMemberId]).size, 4);
        assert.equal(joined.realmId, fresh.realmId); assert.equal(joined.messageCount, 0); assert.equal(joined.oldRows, 0);
        assert.deepEqual(joined.rows, []); assert.equal(joined.notice, '');
        const newSamples = [];
        for (const [from, to, expected, phase] of [[owner, newcomer, Buffer.from([83, 101, 127]), `${action}-new-owner-send`],
          [newcomer, owner, Buffer.from([139, 157]), `${action}-new-owner-receive`]]) {
          const selectedId = await choose(from, expected); await send(from); await offered(to).waitFor();
          const sourceId = await outgoing(from).getAttribute('data-message-id'), receiverId = await offered(to).getAttribute('data-message-id');
          await offered(to).getByRole('button', { name: '接收文件', exact: true }).click(); await saved(from, to, sourceId, receiverId, expected);
          const sample = report.samples.at(-1);
          assert.notEqual(sample.transferId, transferId); assert.notEqual(sample.sinkId, call.sinkId); assert.notEqual(sample.sourceId, ids.sourceId);
          await barrier(from, to); await barrier(to, from);
          newSamples.push({ ...sample, selectedId, phase, sourceMemberId: await from.evaluate(() => window.__productSave.selfId),
            receiverMemberId: await to.evaluate(() => window.__productSave.selfId), textAckBothDirections: true });
        }
        const result = await owner.evaluate(snapshot, ids), peerAfter = await oldPeer.evaluate(snapshot, ids), newPeerAfter = await newcomer.evaluate(snapshot, ids);
        const hostAfter = hostState(sink), actual = await readFile(sink.filePath), nativeAfter = { oldPeer: await oldPeer.evaluate(nativeState),
          owner: await owner.evaluate(nativeState), newcomer: await newcomer.evaluate(nativeState) };
        assert.deepEqual(hostAfter.operations, hostAfterUnload.operations); assert.equal(hostAfter.closeCount, 0);
        assert.equal(hostAfter.abortCount, heldStage === 'read' ? 1 : 0); assert.equal(hostAfter.handleClosed, heldStage === 'read');
        assert.equal(actual.length, heldStage === 'close' ? bytes.length : 0); assert.equal(hash(actual), hash(heldStage === 'close' ? bytes : Buffer.alloc(0)));
        for (const op of Object.values(hostAfter.operations)) assert.ok(op.started === op.settled && op.rejected === 0);
        assert.equal(hostAfter.operations.open.started, 1); assert.equal(hostAfter.operations.write?.started ?? 0, heldStage === 'close' ? 1 : 0);
        assert.equal(hostAfter.operations.close?.started ?? 0, 0); assert.equal(hostAfter.operations.abort?.started ?? 0, heldStage === 'read' ? 1 : 0);
        assert.equal(hostAfter.operations.size?.started ?? 0, 0);
        for (const state of [pagehide, peerAfter, result, newPeerAfter]) {
          assert.deepEqual(state.diagnostics, []); assert.deepEqual(state.unhandled, []); assert.equal(state.unexpectedDiagnostics, 0);
          assert.equal(state.frames.filter((f) => f.direction === 'sent' && f.atMs >= triggerAtMs
            && ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
          assert.equal(state.frames.filter((f) => f.type === 'file-saved').length, 0);
          if (heldStage !== 'close') assert.equal(state.frames.filter((f) => ['file-ack', 'file-end'].includes(f.type)).length, 0);
          if (['picker', 'createWritable', 'read'].includes(heldStage)) assert.equal(state.frames.filter((f) => f.type === 'file-binary').length, 0);
        }
        for (const state of [result, newPeerAfter]) assert.equal(state.oldRows, 0);
        assert.deepEqual(peerAfter.rows, peerTerminal.rows); assert.equal(peerAfter.notice, peerTerminal.notice);
        assert.equal(result.realmId, fresh.realmId); assert.equal(result.memberId, joined.memberId);
        for (const name of ['owner', 'newcomer']) {
          assert.deepEqual(nativeAfter[name].pcs.map((pc) => pc.connectionState), ['connected']);
          assert.equal(nativeAfter[name].channels.length, 2); assert.ok(nativeAfter[name].channels.every((dc) => dc.readyState === 'open'));
        }
        assert.ok(nativeAfter.oldPeer.events.every((event) => event.trusted));
        assert.ok(nativeAfter.oldPeer.events.some((event) => event.kind === 'channel' && event.type === 'close' && event.atMs >= triggerAtMs));
        const fixtureFallbackExpected = heldStage !== 'read';
        if (fixtureFallbackExpected) expectedHostFallback.add(call.sinkId);
        report[action === 'reload' ? 'reload' : 'realClose'].push({ ...identity, action, closeObservation, ownerDirection: heldStage === 'read' ? 'send' : 'receive',
          before, sourceBefore, receiverBefore, pagehide, fresh, lobby, survivor, peerTerminal, peerAfter, joined, result, newPeerAfter,
          newMemberId: joined.memberId, newPeerMemberId, newSamples, nativeAfter, hostBefore, hostAfterUnload, ...(action === 'reload' ? { hostAfterReload: hostAfterUnload } : { hostAfterClose: hostAfterUnload }), hostAfter,
          triggerAtMs, observedAtMs: result.atMs, oldRealmUnavailable: true, asyncSettlementUnobservable: true,
          fixtureFallbackExpected, sizeBytes: actual.length, sha256: hash(actual) });
        await exit(oldPeer); await exit(newcomer); await exit(owner);
        await Promise.all([source, target, newcomer].map((page) => page.context().close()));
      });
    }
    for (const heldStage of ['picker', 'createWritable']) for (const action of ['peer-exit', 'peer-pc-close', 'peer-reload', 'peer-close']) {
      await check(`late save open: ${heldStage} / ${action}`, async () => {
        const source = await pageFor(`late-open-source-${heldStage}-${action}`), target = await pageFor(`late-open-target-${heldStage}-${action}`);
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        await target.getByLabel('房间码', { exact: true }).fill(await source.locator('[data-action=copy-code]').textContent());
        await target.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const selectedId = await choose(source, Buffer.from([13, 27, 43]));
        await send(source); await offered(target).waitFor();
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
        const transferId = await offered(target).getAttribute('data-transfer-id'), key = `${transferId}:${heldStage}`;
        await target.evaluate((key) => { window.__productSave.holdSaveOperations[key] = true; }, key);
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await target.waitForFunction(({ transferId, heldStage, key }) => {
          const s = window.__productSave, call = s.calls.find((c) => c.transferId === transferId);
          return call?.operations[heldStage]?.started === 1 && call.operations[heldStage].settled === 0 && Boolean(s.saveOperationReleases[key]);
        }, { transferId, heldStage, key });
        const before = await target.evaluate((id) => ({ call: window.__productSave.calls.find((c) => c.transferId === id),
          memberId: window.__productSave.selfId, atMs: Date.now() }), transferId);
        const original = await source.evaluate(() => ({ memberId: window.__productSave.selfId, reads: window.__productSave.reads,
          selectedCount: window.__productSave.selectedCount }));
        assert.equal(selectedId, 1); assert.equal(original.selectedCount, 1); assert.deepEqual(original.reads, []);
        assert.ok(before.call.clickStack && before.call.active && before.call.warningVisible);
        assert.ok(handles.get(before.call.sinkId).handle);
        const nativeBefore = { source: await source.evaluate(nativeState), owner: await target.evaluate(nativeState) };
        for (const state of Object.values(nativeBefore)) {
          assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].connectionState, 'connected');
          assert.equal(state.channels.length, 2); assert.ok(state.channels.every((dc) => dc.readyState === 'open'));
        }
        const triggerAtMs = await target.evaluate(() => Date.now());
        let nativeClose;
        if (action === 'peer-exit') await exit(source);
        if (action === 'peer-reload') await source.reload({ waitUntil: 'domcontentloaded' });
        if (action === 'peer-close') await source.close({ runBeforeUnload: true });
        if (action === 'peer-pc-close') nativeClose = await source.evaluate(() => {
          const pc = window.__rtc.pcs[0], before = pc.connectionState, invokedAtMs = Date.now(); pc.close();
          return { before, after: pc.connectionState, invokedAtMs, returnedAtMs: Date.now() };
        });
        if (action !== 'peer-pc-close') await target.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
        await target.waitForFunction((id) => ['failed', 'cancelled'].includes(document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase), receiverId);
        await target.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
          && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
        const terminalPhase = await rowFor(target, receiverId).getAttribute('data-file-phase');
        assert.equal(await target.locator('[data-member-count]').textContent(), action === 'peer-pc-close' ? '2/6' : '1/6');
        const held = await target.evaluate(({ transferId, heldStage }) => window.__productSave.calls.find((c) => c.transferId === transferId).operations[heldStage], { transferId, heldStage });
        assert.equal(held.started, 1); assert.equal(held.settled, 0);
        const releaseAtMs = await target.evaluate((key) => {
          const s = window.__productSave, releaseAtMs = Date.now(), release = s.saveOperationReleases[key];
          delete s.saveOperationReleases[key]; delete s.holdSaveOperations[key]; release(); return releaseAtMs;
        }, key);
        await target.waitForFunction(({ transferId, receiverId }) => {
          const s = window.__productSave, call = s.calls.find((c) => c.transferId === transferId);
          const row = document.querySelector(`[data-message-id="${receiverId}"]`);
          return Object.values(call.operations).every((op) => op.started === op.settled)
            && s.diagnostics.length === 1 && !row?.querySelector('[data-file-hint]')?.textContent.includes('正在清理');
        }, { transferId, receiverId });
        const result = await target.evaluate(({ transferId, receiverId }) => {
          const s = window.__productSave, row = document.querySelector(`[data-message-id="${receiverId}"]`);
          return { call: s.calls.find((c) => c.transferId === transferId), callCount: s.calls.length,
            rowCount: document.querySelectorAll(`[data-message-id="${receiverId}"]`).length, phase: row?.dataset.filePhase,
            committedHint: Boolean(row?.querySelector('[data-file-hint]')?.textContent.includes('写入已提交')),
            frames: s.fileFrames.filter((f) => f.transferId === transferId), heldCount: Object.keys(s.saveOperationReleases).length,
            diagnostics: s.diagnostics, unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics, observedAtMs: Date.now() };
        }, { transferId, receiverId });
        const sourceAfter = ['peer-reload', 'peer-close'].includes(action) ? { oldRealmUnavailable: true } : await source.evaluate((id) => ({
          frames: window.__productSave.fileFrames.filter((f) => f.transferId === id), reads: window.__productSave.reads,
          diagnostics: window.__productSave.diagnostics, unhandled: window.__productSave.unhandled,
          unexpectedDiagnostics: window.__productSave.unexpectedDiagnostics }), transferId);
        const nativeAfter = { owner: await target.evaluate(nativeState), source: sourceAfter.oldRealmUnavailable
          ? { oldRealmUnavailable: true } : await source.evaluate(nativeState) };
        const sink = handles.get(result.call.sinkId), actual = await readFile(sink.filePath);
        report.lateSaveOpen.push({ heldStage, action, selectedId, sourceId, receiverId, transferId, sourceMemberId: original.memberId,
          receiverMemberId: before.memberId, sinkId: result.call.sinkId, before: before.call.operations, operations: result.call.operations,
          triggerAtMs, releaseAtMs, observedAtMs: result.observedAtMs, terminalPhase, ...result,
          nativeBefore, nativeAfter, nativeClose, sourceAfter, fixtureFallbackExpected: heldStage === 'picker',
          closeCount: sink.closeCount, abortCount: sink.abortCount, hostHandleClosed: sink.handle === null, sizeBytes: actual.length, sha256: hash(actual) });
        assert.equal(result.callCount, 1); assert.equal(result.rowCount, 1); assert.equal(result.phase, terminalPhase);
        assert.equal(result.committedHint, false); assert.equal(result.heldCount, 0);
        assert.deepEqual(result.diagnostics, [{ stage: 'receive-accept', name: 'AbortError' }]);
        assert.equal(result.unexpectedDiagnostics, 0); assert.deepEqual(result.unhandled, []);
        assert.equal(result.call.operations.picker.started, 1);
        for (const op of Object.values(result.call.operations)) assert.ok(op.started === op.settled && !op.rejected);
        assert.ok(before.call.operations[heldStage].startedAtMs <= triggerAtMs && triggerAtMs <= releaseAtMs
          && releaseAtMs <= result.call.operations[heldStage].settledAtMs && result.call.operations[heldStage].settledAtMs <= result.observedAtMs);
        assert.equal(result.call.operations.createWritable?.started ?? 0, heldStage === 'picker' ? 0 : 1);
        assert.equal(result.call.operations.abort?.started ?? 0, heldStage === 'picker' ? 0 : 1);
        for (const operation of ['write', 'close', 'getFile']) assert.equal(result.call.operations[operation]?.started ?? 0, 0);
        assert.equal(sink.closeCount, 0); assert.equal(sink.abortCount, heldStage === 'picker' ? 0 : 1);
        assert.equal(sink.handle === null, heldStage !== 'picker'); assert.equal(actual.length, 0);
        assert.equal(result.frames.filter((f) => ['file-accept', 'file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
        if (!sourceAfter.oldRealmUnavailable) {
          assert.deepEqual(sourceAfter.reads, []); assert.deepEqual(sourceAfter.diagnostics, []);
          assert.equal(sourceAfter.unexpectedDiagnostics, 0); assert.deepEqual(sourceAfter.unhandled, []);
          assert.equal(sourceAfter.frames.filter((f) => ['file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
        }
        assert.ok(nativeAfter.owner.events.some((event) => event.kind === 'channel' && event.type === 'close' && event.trusted && event.atMs >= triggerAtMs));
        assert.ok(nativeAfter.owner.events.every((event) => event.trusted));
        if (nativeClose) { assert.equal(nativeClose.before, 'connected'); assert.equal(nativeClose.after, 'closed'); }
        if (heldStage === 'picker') expectedHostFallback.add(result.call.sinkId);
        // Whole-PC close keeps both members joined; release their room slots explicitly.
        if (action === 'peer-pc-close') await exit(source);
        await exit(target);
        await Promise.all([source, target].map((page) => page.context().close()));
      });
    }
    for (const action of ['peer-exit', 'peer-pc-close', 'peer-reload', 'peer-close']) {
      await check(`late original File read: ${action}`, async () => {
        const source = await pageFor(`late-read-source-${action}`), target = await pageFor(`late-read-target-${action}`);
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        await target.getByLabel('房间码', { exact: true }).fill(await source.locator('[data-action=copy-code]').textContent());
        await target.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const bytes = Buffer.from([19, 37, 61]), selectedId = await choose(source, bytes);
        await source.evaluate((id) => { window.__productSave.holdReads[id] = true; }, selectedId);
        await send(source); await offered(target).waitFor();
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
        const transferId = await offered(target).getAttribute('data-transfer-id');
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await source.waitForFunction((id) => {
          const s = window.__productSave, reads = s.reads.filter((r) => r.selectedId === id);
          return reads.length === 1 && reads[0].started === 1 && reads[0].settled === 0 && Boolean(s.readReleases[id]);
        }, selectedId);
        const ownerState = ({ selectedId, sourceId, transferId }) => {
          const s = window.__productSave, row = document.querySelector(`[data-message-id="${sourceId}"]`);
          return { memberId: s.selfId, selectedCount: s.selectedCount, reads: s.reads, heldCount: Object.keys(s.readReleases).length,
            rowCount: document.querySelectorAll(`[data-message-id="${sourceId}"]`).length, phase: row?.dataset.filePhase,
            progress: row?.querySelector('progress')?.value, cleaning: Boolean(row?.textContent.includes('正在清理')),
            frames: s.fileFrames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics,
            unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics, observedAtMs: Date.now(),
            selectedReads: s.reads.filter((r) => r.selectedId === selectedId) };
        };
        const ids = { selectedId, sourceId, transferId }, before = await source.evaluate(ownerState, ids);
        const receiverBefore = await target.evaluate((id) => ({ memberId: window.__productSave.selfId,
          call: window.__productSave.calls.find((c) => c.transferId === id), frames: window.__productSave.fileFrames.filter((f) => f.transferId === id) }), transferId);
        assert.equal(before.selectedCount, 1); assert.equal(selectedId, 1); assert.equal(before.reads.length, 1);
        assert.equal(before.reads[0].start, 0); assert.equal(before.reads[0].end, bytes.length); assert.equal(before.progress, 0);
        for (const stage of ['picker', 'createWritable']) assert.deepEqual(
          [receiverBefore.call.operations[stage].started, receiverBefore.call.operations[stage].settled], [1, 1]);
        assert.ok(receiverBefore.call.clickStack && receiverBefore.call.active && receiverBefore.call.warningVisible);
        assert.equal(before.frames.filter((f) => f.direction === 'received' && f.type === 'file-accept' && f.trusted).length, 1);
        const nativeBefore = { owner: await source.evaluate(nativeState), receiver: await target.evaluate(nativeState) };
        for (const state of Object.values(nativeBefore)) {
          assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].connectionState, 'connected');
          assert.equal(state.channels.length, 2); assert.ok(state.channels.every((dc) => dc.readyState === 'open'));
        }
        const realmLost = ['peer-reload', 'peer-close'].includes(action);
        let metadataPage;
        if (action === 'peer-close') {
          metadataPage = await target.context().newPage();
          await metadataPage.goto(`${base}/404.html`, { waitUntil: 'domcontentloaded' });
        }
        if (realmLost) await target.evaluate(({ transferId, action }) => {
          window.addEventListener('pagehide', (event) => {
            const s = window.__productSave, snapshot = { trusted: event.isTrusted, persisted: event.persisted, atMs: Date.now(), beforeUnload: s.beforeUnload,
              memberId: s.selfId, call: s.calls.find((c) => c.transferId === transferId),
              frames: s.fileFrames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics,
              unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics,
              pcs: window.__rtc.pcs.map((pc) => ({ connectionState: pc.connectionState })),
              channels: window.__rtc.channels.map((dc) => ({ label: dc.label, readyState: dc.readyState })) };
            // Synchronous safe metadata survives realm loss; it is never evidence of async settlement.
            (action === 'peer-reload' ? sessionStorage : localStorage).setItem('s072-read-pagehide', JSON.stringify(snapshot));
          }, { once: true });
        }, { transferId, action });
        const triggerAtMs = await source.evaluate(() => Date.now());
        let nativeClose;
        if (action === 'peer-exit') await exit(target);
        if (action === 'peer-reload') await target.reload({ waitUntil: 'domcontentloaded' });
        if (action === 'peer-close') await Promise.all([target.waitForEvent('close'), target.close({ runBeforeUnload: true })]);
        if (action === 'peer-pc-close') nativeClose = await target.evaluate(() => {
          const pc = window.__rtc.pcs[0], before = pc.connectionState, invokedAtMs = Date.now(); pc.close();
          return { before, after: pc.connectionState, invokedAtMs, returnedAtMs: Date.now() };
        });
        if (action !== 'peer-pc-close') await source.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
        await source.waitForFunction((id) => ['failed', 'cancelled'].includes(document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase), sourceId);
        await source.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
          && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
        const terminal = await source.evaluate(ownerState, ids);
        assert.equal(terminal.selectedReads.length, 1); assert.equal(terminal.selectedReads[0].settled, 0); assert.equal(terminal.cleaning, true);
        const memberCount = await source.locator('[data-member-count]').textContent();
        assert.equal(memberCount, action === 'peer-pc-close' ? '2/6' : '1/6');
        let receiverAfter, pagehide;
        if (realmLost) {
          await (metadataPage ?? target).waitForFunction(({ action, memberId, transferId, sinkId }) => {
            const storage = action === 'peer-reload' ? sessionStorage : localStorage;
            const text = storage.getItem('s072-read-pagehide'), snapshot = text ? JSON.parse(text) : null;
            return snapshot?.trusted && snapshot.memberId === memberId
              && snapshot.call?.transferId === transferId && snapshot.call.sinkId === sinkId;
          }, { action, memberId: receiverBefore.memberId, transferId, sinkId: receiverBefore.call.sinkId });
          pagehide = await (metadataPage ?? target).evaluate((action) => {
            const storage = action === 'peer-reload' ? sessionStorage : localStorage, text = storage.getItem('s072-read-pagehide');
            storage.removeItem('s072-read-pagehide'); return text ? JSON.parse(text) : null;
          }, action);
          assert.ok(pagehide?.trusted); assert.equal(pagehide.memberId, receiverBefore.memberId);
          if (action === 'peer-close') {
            assert.equal(pagehide.beforeUnload.length, 1); assert.ok(pagehide.beforeUnload[0].trusted);
            assert.ok(triggerAtMs <= pagehide.beforeUnload[0].atMs && pagehide.beforeUnload[0].atMs <= pagehide.atMs);
          }
          assert.ok(pagehide.pcs.every((pc) => pc.connectionState === 'closed'));
          assert.ok(pagehide.channels.every((dc) => ['closing', 'closed'].includes(dc.readyState)));
          receiverAfter = { oldRealmUnavailable: true, pagehide, asyncSettlementUnobservable: true };
        } else {
          await target.waitForFunction((id) => {
            const call = window.__productSave.calls.find((c) => c.transferId === id);
            return call.operations.abort?.settled === 1 && Object.values(call.operations).every((op) => op.started === op.settled);
          }, transferId);
          receiverAfter = await target.evaluate((id) => ({ call: window.__productSave.calls.find((c) => c.transferId === id),
            frames: window.__productSave.fileFrames.filter((f) => f.transferId === id), diagnostics: window.__productSave.diagnostics,
            unhandled: window.__productSave.unhandled, unexpectedDiagnostics: window.__productSave.unexpectedDiagnostics }), transferId);
        }
        const releaseAtMs = await source.evaluate((id) => {
          const s = window.__productSave, release = s.readReleases[id], atMs = Date.now();
          delete s.readReleases[id]; delete s.holdReads[id]; release(); return atMs;
        }, selectedId);
        await source.waitForFunction(({ selectedId, sourceId }) => {
          const s = window.__productSave, reads = s.reads.filter((r) => r.selectedId === selectedId);
          return reads.length === 1 && reads[0].settled === 1 && !document.querySelector(`[data-message-id="${sourceId}"]`)?.textContent.includes('正在清理');
        }, ids);
        const result = await source.evaluate(ownerState, ids), nativeAfter = { owner: await source.evaluate(nativeState),
          receiver: realmLost ? { oldRealmUnavailable: true } : await target.evaluate(nativeState) };
        const call = receiverBefore.call, sink = handles.get(call.sinkId), actual = await readFile(sink.filePath);
        const fixtureFallbackExpected = realmLost && sink.handle !== null;
        if (fixtureFallbackExpected) expectedHostFallback.add(call.sinkId);
        report.lateRead.push({ action, selectedId, sourceId, receiverId, transferId, sourceMemberId: before.memberId,
          receiverMemberId: receiverBefore.memberId, sinkId: call.sinkId, call, before, terminal, result, receiverBefore, receiverAfter,
          triggerAtMs, releaseAtMs, observedAtMs: result.observedAtMs, memberCount, nativeBefore, nativeAfter, nativeClose,
          fixtureFallbackExpected, hostHandleClosed: sink.handle === null, closeCount: sink.closeCount, abortCount: sink.abortCount,
          sizeBytes: actual.length, sha256: hash(actual) });
        assert.equal(result.rowCount, 1); assert.equal(result.phase, terminal.phase); assert.equal(result.progress, terminal.progress);
        assert.equal(result.progress, 0); assert.equal(result.cleaning, false); assert.equal(result.heldCount, 0);
        assert.equal(result.reads.length, 1); assert.equal(result.selectedReads.length, 1);
        assert.deepEqual([result.reads[0].started, result.reads[0].settled, result.reads[0].rejected], [1, 1, 0]);
        assert.ok(result.reads[0].startedAtMs <= triggerAtMs && triggerAtMs <= releaseAtMs
          && releaseAtMs <= result.reads[0].settledAtMs && result.reads[0].settledAtMs <= result.observedAtMs);
        assert.equal(sink.closeCount, 0); assert.equal(actual.length, 0);
        if (!realmLost) { assert.equal(sink.abortCount, 1); assert.equal(sink.handle, null); }
        for (const state of [result, receiverAfter.oldRealmUnavailable ? pagehide : receiverAfter]) {
          assert.deepEqual(state.diagnostics, []); assert.deepEqual(state.unhandled, []); assert.equal(state.unexpectedDiagnostics, 0);
          assert.equal(state.frames.filter((f) => ['file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
        }
        assert.ok(nativeAfter.owner.events.some((event) => event.kind === 'channel' && event.type === 'close' && event.trusted && event.atMs >= triggerAtMs));
        assert.ok(nativeAfter.owner.events.every((event) => event.trusted));
        if (nativeClose) { assert.equal(nativeClose.before, 'connected'); assert.equal(nativeClose.after, 'closed'); }
        if (action === 'peer-pc-close') await exit(target);
        await exit(source);
        await Promise.all([source, target].map((page) => page.context().close()));
      });
    }

    for (const action of ['peer-exit', 'peer-pc-close', 'peer-reload', 'peer-close']) {
      await check(`late sink write: ${action}`, async () => {
        const source = await pageFor(`late-write-source-${action}`), target = await pageFor(`late-write-target-${action}`);
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        await target.getByLabel('房间码', { exact: true }).fill(await source.locator('[data-action=copy-code]').textContent());
        await target.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const bytes = Buffer.from([23, 47, 71]), selectedId = await choose(source, bytes);
        await send(source); await offered(target).waitFor();
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
        const transferId = await offered(target).getAttribute('data-transfer-id');
        await target.evaluate((id) => { window.__productSave.holdWrites[id] = true; }, transferId);
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await target.waitForFunction((id) => {
          const s = window.__productSave, call = s.calls.find((c) => c.transferId === id);
          return call?.operations.write?.started === 1 && call.operations.write.settled === 0 && Boolean(s.writeReleases[id]);
        }, transferId);
        const ownerState = ({ transferId, receiverId }) => {
          const s = window.__productSave, row = document.querySelector(`[data-message-id="${receiverId}"]`);
          return { memberId: s.selfId, call: s.calls.find((c) => c.transferId === transferId), callCount: s.calls.length,
            rowCount: document.querySelectorAll(`[data-message-id="${receiverId}"]`).length, phase: row?.dataset.filePhase,
            progress: row?.querySelector('progress')?.value, cleaning: Boolean(row?.textContent.includes('正在清理')),
            committedHint: Boolean(row?.textContent.includes('写入已提交')), heldIds: Object.keys(s.writeReleases),
            started: s.writeStarted, settled: s.writeSettled, frames: s.fileFrames.filter((f) => f.transferId === transferId),
            diagnostics: s.diagnostics, unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics, observedAtMs: Date.now() };
        };
        const ids = { transferId, receiverId }, before = await target.evaluate(ownerState, ids);
        const original = await source.evaluate(() => ({ memberId: window.__productSave.selfId,
          selectedCount: window.__productSave.selectedCount, reads: window.__productSave.reads }));
        assert.equal(selectedId, 1); assert.equal(original.selectedCount, 1); assert.equal(original.reads.length, 1);
        assert.deepEqual([original.reads[0].selectedId, original.reads[0].start, original.reads[0].end,
          original.reads[0].started, original.reads[0].settled, original.reads[0].rejected], [selectedId, 0, bytes.length, 1, 1, 0]);
        assert.ok(before.call.clickStack && before.call.active && before.call.warningVisible);
        const sink = handles.get(before.call.sinkId);
        assert.ok(sink.handle); assert.equal(sink.writtenBytes, 0); assert.equal((await readFile(sink.filePath)).length, 0);
        assert.equal(before.progress, 0); assert.deepEqual(before.heldIds, [transferId]);
        const nativeBefore = { source: await source.evaluate(nativeState), owner: await target.evaluate(nativeState) };
        for (const state of Object.values(nativeBefore)) {
          assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].connectionState, 'connected');
          assert.equal(state.channels.length, 2); assert.ok(state.channels.every((dc) => dc.readyState === 'open'));
        }
        const triggerAtMs = await target.evaluate(() => Date.now());
        let nativeClose;
        if (action === 'peer-exit') await exit(source);
        if (action === 'peer-reload') await source.reload({ waitUntil: 'domcontentloaded' });
        if (action === 'peer-close') await source.close({ runBeforeUnload: true });
        if (action === 'peer-pc-close') nativeClose = await source.evaluate(() => {
          const pc = window.__rtc.pcs[0], before = pc.connectionState, invokedAtMs = Date.now(); pc.close();
          return { before, after: pc.connectionState, invokedAtMs, returnedAtMs: Date.now() };
        });
        if (action !== 'peer-pc-close') await target.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
        await target.waitForFunction((id) => ['failed', 'cancelled'].includes(document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase), receiverId);
        await target.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
          && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
        const terminal = await target.evaluate(ownerState, ids);
        assert.equal(terminal.call.operations.write.started, 1); assert.equal(terminal.call.operations.write.settled, 0);
        assert.equal(terminal.cleaning, true); assert.equal(terminal.progress, 0); assert.equal(sink.writtenBytes, 0);
        const memberCount = await target.locator('[data-member-count]').textContent();
        assert.equal(memberCount, action === 'peer-pc-close' ? '2/6' : '1/6');
        const releaseAtMs = await target.evaluate((id) => {
          const s = window.__productSave, release = s.writeReleases[id], atMs = Date.now();
          delete s.holdWrites[id]; delete s.writeReleases[id]; release(); return atMs;
        }, transferId);
        await target.waitForFunction(({ transferId, receiverId }) => {
          const s = window.__productSave, call = s.calls.find((c) => c.transferId === transferId);
          return call.operations.abort?.settled === 1 && Object.values(call.operations).every((op) => op.started === op.settled)
            && !document.querySelector(`[data-message-id="${receiverId}"]`)?.textContent.includes('正在清理');
        }, ids);
        const result = await target.evaluate(ownerState, ids);
        const sourceAfter = ['peer-reload', 'peer-close'].includes(action) ? { oldRealmUnavailable: true } : await source.evaluate((id) => ({
          reads: window.__productSave.reads, frames: window.__productSave.fileFrames.filter((f) => f.transferId === id),
          diagnostics: window.__productSave.diagnostics, unhandled: window.__productSave.unhandled,
          unexpectedDiagnostics: window.__productSave.unexpectedDiagnostics }), transferId);
        const nativeAfter = { owner: await target.evaluate(nativeState), source: sourceAfter.oldRealmUnavailable
          ? { oldRealmUnavailable: true } : await source.evaluate(nativeState) };
        const actual = await readFile(sink.filePath);
        report.lateWrite.push({ action, selectedId, sourceId, receiverId, transferId, sourceMemberId: original.memberId,
          receiverMemberId: before.memberId, sinkId: before.call.sinkId, before, terminal, result, original, sourceAfter,
          triggerAtMs, releaseAtMs, observedAtMs: result.observedAtMs, memberCount, nativeBefore, nativeAfter, nativeClose,
          fixtureFallbackExpected: false, hostHandleClosed: sink.handle === null, closeCount: sink.closeCount, abortCount: sink.abortCount,
          sizeBytes: actual.length, sha256: hash(actual) });
        assert.equal(result.callCount, 1); assert.equal(result.rowCount, 1); assert.equal(result.phase, terminal.phase);
        assert.equal(result.progress, terminal.progress); assert.equal(result.progress, 0); assert.equal(result.cleaning, false);
        assert.equal(result.committedHint, false); assert.deepEqual(result.heldIds, []);
        assert.deepEqual([result.started, result.settled], [1, 1]);
        for (const op of Object.values(result.call.operations)) assert.ok(op.started === op.settled && !op.rejected);
        assert.equal(result.call.operations.write.started, 1); assert.equal(result.call.operations.abort.started, 1);
        for (const operation of ['close', 'getFile']) assert.equal(result.call.operations[operation]?.started ?? 0, 0);
        assert.ok(before.call.operations.write.startedAtMs <= triggerAtMs && triggerAtMs <= releaseAtMs
          && releaseAtMs <= result.call.operations.write.settledAtMs && result.call.operations.write.settledAtMs <= result.observedAtMs);
        assert.equal(sink.closeCount, 0); assert.equal(sink.abortCount, 1); assert.equal(sink.handle, null);
        assert.equal(actual.length, bytes.length); assert.equal(hash(actual), hash(bytes));
        assert.equal(result.frames.filter((f) => f.type === 'file-binary' && f.direction === 'received' && f.trusted).length, 1);
        for (const state of [result, ...(!sourceAfter.oldRealmUnavailable ? [sourceAfter] : [])]) {
          assert.deepEqual(state.diagnostics, []); assert.deepEqual(state.unhandled, []); assert.equal(state.unexpectedDiagnostics, 0);
          assert.equal(state.frames.filter((f) => ['file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
          assert.equal(state.frames.filter((f) => f.atMs >= triggerAtMs && f.direction === 'sent' && f.type === 'file-binary').length, 0);
        }
        assert.ok(nativeAfter.owner.events.some((event) => event.kind === 'channel' && event.type === 'close' && event.trusted && event.atMs >= triggerAtMs));
        assert.ok(nativeAfter.owner.events.every((event) => event.trusted));
        if (nativeClose) { assert.equal(nativeClose.before, 'connected'); assert.equal(nativeClose.after, 'closed'); }
        if (action === 'peer-pc-close') await exit(source);
        await exit(target);
        await Promise.all([source, target].map((page) => page.context().close()));
      });
    }

    for (const action of ['peer-exit', 'cancel-retained', 'cancel-closed', 'peer-reload', 'peer-close', 'file-channel-close', 'peer-pc-close']) {
      await check(`late close: ${action}`, async () => {
        const source = await pageFor(`late-close-source-${action}`), target = await pageFor(`late-close-target-${action}`);
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        await target.getByLabel('房间码', { exact: true }).fill(await source.locator('[data-action=copy-code]').textContent());
        await target.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        const bytes = Buffer.from([17, 29, 41]), selectedId = await choose(source, bytes);
        await send(source); await offered(target).waitFor();
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
        const transferId = await offered(target).getAttribute('data-transfer-id');
        await target.evaluate((id) => { window.__productSave.holdCloses[id] = true; }, transferId);
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await target.waitForFunction((id) => {
          const call = window.__productSave.calls.find((c) => c.transferId === id);
          return call?.operations.close?.started === 1 && call.operations.close.settled === 0 && Boolean(window.__productSave.closeReleases[id]);
        }, transferId);
        const before = await target.evaluate((id) => ({ call: window.__productSave.calls.find((c) => c.transferId === id),
          memberId: window.__productSave.selfId, atMs: Date.now() }), transferId);
        const original = await source.evaluate(() => ({ memberId: window.__productSave.selfId, reads: window.__productSave.reads }));
        assert.equal(original.reads.length, 1);
        assert.ok(original.reads.every((r) => r.selectedId === selectedId && r.started === 1 && r.settled === 1 && !r.rejected));
        assert.ok(before.call.clickStack && before.call.active && before.call.warningVisible);
        assert.equal(handles.get(before.call.sinkId).closeCount, 0);
        const nativeBefore = action === 'peer-pc-close' ? { source: await source.evaluate(nativeState), owner: await target.evaluate(nativeState) } : undefined;
        if (nativeBefore) for (const state of Object.values(nativeBefore)) {
          assert.equal(state.pcs.length, 1); assert.equal(state.pcs[0].connectionState, 'connected');
          assert.equal(state.channels.length, 2); assert.ok(state.channels.every((dc) => dc.readyState === 'open'));
        }
        const triggerAtMs = await target.evaluate(() => Date.now());
        let nativeClose;
        if (action.startsWith('cancel-')) {
          await rowFor(target, receiverId).getByRole('button', { name: '取消传输', exact: true }).click();
          await waitPhase(target, receiverId, 'cancelled'); await waitPhase(source, sourceId, 'cancelled');
          if (action === 'cancel-closed') await rowFor(target, receiverId).getByRole('button', { name: '关闭文件', exact: true }).click();
        } else if (action === 'file-channel-close') {
          await source.evaluate(() => window.__rtc.channels.find((dc) => dc.label === 'transfer-file-v1').close());
          await waitPhase(target, receiverId, 'failed');
        } else if (action === 'peer-pc-close') {
          nativeClose = await source.evaluate(() => {
            const pc = window.__rtc.pcs[0], before = pc.connectionState, invokedAtMs = Date.now(); pc.close();
            return { before, after: pc.connectionState, invokedAtMs, returnedAtMs: Date.now() };
          });
          await waitPhase(target, receiverId, 'failed');
          await target.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
            && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
          assert.equal(await target.locator('[data-member-count]').textContent(), '2/6');
          assert.match(await rowFor(target, receiverId).textContent(), /正在清理/);
        } else {
          if (action === 'peer-exit') await exit(source);
          if (action === 'peer-reload') await source.reload({ waitUntil: 'domcontentloaded' });
          if (action === 'peer-close') await source.close({ runBeforeUnload: true });
          await target.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
          await target.waitForFunction((id) => ['failed', 'cancelled'].includes(document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase), receiverId);
        }
        const terminalPhase = action === 'cancel-closed' ? null : await rowFor(target, receiverId).getAttribute('data-file-phase');
        const releaseAtMs = await target.evaluate((id) => {
          const observed = window.__productSave, release = observed.closeReleases[id];
          delete observed.closeReleases[id]; release(); return Date.now();
        }, transferId);
        await target.waitForFunction((id) => window.__productSave.calls.find((c) => c.transferId === id)?.operations.close?.settled === 1, transferId);
        if (action.startsWith('cancel-') || action === 'file-channel-close') {
          await barrier(source, target); await barrier(target, source);
        }
        // A following browser task observes the product continuations after the native close microtasks.
        const result = await target.evaluate(({ transferId, receiverId }) => {
          const s = window.__productSave, row = document.querySelector(`[data-message-id="${receiverId}"]`);
          return { call: s.calls.find((c) => c.transferId === transferId), callCount: s.calls.filter((c) => c.transferId === transferId).length, phase: row?.dataset.filePhase,
            rowCount: document.querySelectorAll(`[data-message-id="${receiverId}"]`).length,
            committedHint: Boolean(row?.querySelector('[data-file-hint]')?.textContent.includes('写入已提交')),
            cleanupPending: Boolean(row?.querySelector('[data-file-hint]')?.textContent.includes('正在清理')),
            frames: s.fileFrames.filter((f) => f.transferId === transferId), diagnostics: s.diagnostics, unhandled: s.unhandled, unexpectedDiagnostics: s.unexpectedDiagnostics,
            heldCloses: Object.keys(s.closeReleases).length, observedAtMs: Date.now() };
        }, { transferId, receiverId });
        const sourceAfter = ['peer-reload', 'peer-close'].includes(action) ? { oldRealmUnavailable: true } : await source.evaluate((id) => ({
          frames: window.__productSave.fileFrames.filter((f) => f.transferId === id), diagnostics: window.__productSave.diagnostics,
          unhandled: window.__productSave.unhandled, unexpectedDiagnostics: window.__productSave.unexpectedDiagnostics }), transferId);
        const sink = handles.get(result.call.sinkId), actual = await readFile(sink.filePath);
        const nativeAfter = nativeBefore ? { source: await source.evaluate(nativeState), owner: await target.evaluate(nativeState) } : undefined;
        report.lateClose.push({ action, selectedId, sourceId, receiverId, transferId, sourceMemberId: original.memberId,
          receiverMemberId: before.memberId, sinkId: result.call.sinkId, before: before.call.operations,
          operations: result.call.operations, triggerAtMs, releaseAtMs, observedAtMs: result.observedAtMs,
          nativeBefore, nativeAfter, nativeClose,
          terminalPhase, phase: result.phase, rowCount: result.rowCount, committedHint: result.committedHint, cleanupPending: result.cleanupPending,
          closeCount: sink.closeCount, abortCount: sink.abortCount, hostHandleClosed: sink.handle === null,
          sizeBytes: actual.length, sha256: hash(actual), reads: original.reads, sourceAfter,
          framesAfterTrigger: result.frames.filter((f) => f.atMs >= triggerAtMs) });
        assert.equal(sink.closeCount, 1); assert.equal(sink.abortCount, 0); assert.equal(sink.handle, null);
        assert.equal(hash(actual), hash(bytes)); assert.equal(actual.length, bytes.length);
        assert.equal(result.call.operations.close.started, 1); assert.equal(result.call.operations.close.rejected, 0);
        assert.equal(result.call.operations.getFile?.started ?? 0, 0); assert.equal(result.call.operations.abort?.started ?? 0, 0);
        assert.ok(Object.values(result.call.operations).every((op) => op.started === op.settled && !op.rejected));
        assert.ok(before.call.operations.close.startedAtMs <= triggerAtMs && triggerAtMs <= releaseAtMs
          && releaseAtMs <= result.call.operations.close.settledAtMs && result.call.operations.close.settledAtMs <= result.observedAtMs);
        assert.equal(result.heldCloses, 0); assert.equal(result.callCount, 1); assert.equal(result.unexpectedDiagnostics, 0);
        assert.deepEqual(result.unhandled, []); assert.deepEqual(result.diagnostics, []);
        if (!sourceAfter.oldRealmUnavailable) {
          assert.deepEqual(sourceAfter.unhandled, []); assert.deepEqual(sourceAfter.diagnostics, []); assert.equal(sourceAfter.unexpectedDiagnostics, 0);
          assert.equal(sourceAfter.frames.filter((f) => f.atMs >= triggerAtMs && f.direction === 'sent'
            && ['file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
        }
        assert.equal(result.frames.filter((f) => f.atMs >= triggerAtMs && f.direction === 'sent'
          && ['file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
        assert.equal(result.frames.filter((f) => f.type === 'file-saved').length, 0);
        assert.equal(result.cleanupPending, false);
        assert.equal(result.rowCount, action === 'cancel-closed' ? 0 : 1);
        assert.equal(result.committedHint, action !== 'cancel-closed');
        if (action !== 'cancel-closed') { assert.ok(['cancelled', 'failed'].includes(terminalPhase)); assert.equal(result.phase, terminalPhase); }
        if (nativeClose) {
          assert.equal(nativeClose.before, 'connected'); assert.equal(nativeClose.after, 'closed');
          assert.ok(nativeAfter.owner.events.some((event) => event.kind === 'channel' && event.type === 'close' && event.trusted && event.atMs >= triggerAtMs));
          assert.ok(nativeAfter.owner.events.every((event) => event.trusted));
          await exit(source);
        }
        await exit(target);
        await Promise.all([source, target].map((page) => page.context().close()));
      });
    }
    const capacitySource = await pageFor('capacity-source'), capacityTarget = await pageFor('capacity-target');
    await capacitySource.getByRole('button', { name: '创建房间', exact: true }).click();
    await capacitySource.waitForSelector('#transfer-app[data-screen=chat]');
    await capacityTarget.getByLabel('房间码', { exact: true }).fill(await capacitySource.locator('[data-action=copy-code]').textContent());
    await capacityTarget.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([capacitySource, capacityTarget].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
    let capacityIds, capacityFirst, capacityExtra;
    await check('32 actual Files: one offer and 31 admitted queued drafts have an accurate waiting notice', async () => {
      await capacitySource.getByLabel('选择文件', { exact: true }).setInputFiles(Array.from({ length: 32 }, (_, i) => ({
        name: `capacity-${i}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.from([i]) })));
      capacityIds = await capacitySource.locator('[data-remove-file]').evaluateAll((nodes) => nodes.map((node) => `file-source:${node.dataset.removeFile}`));
      assert.equal(new Set(capacityIds).size, 32);
      await send(capacitySource); await offered(capacityTarget).waitFor();
      report.capacity = await capacitySource.evaluate(() => ({
        pending: document.querySelectorAll('[data-pending-files] li').length,
        sourceRows: document.querySelectorAll('[data-direction=send]').length,
        notice: document.querySelector('[data-compose-notice]').textContent,
        sentOffers: window.__productSave.fileFrames.filter((f) => f.direction === 'sent' && f.type === 'file-offer').length,
      }));
      assert.equal(await capacitySource.locator('[data-pending-files] li').count(), 31);
      assert.equal(await capacitySource.locator('[data-direction=send]').count(), 1);
      assert.equal(await capacityTarget.locator('[data-direction=receive]').count(), 1);
      assert.match(await capacitySource.locator('[data-compose-notice]').textContent(), /31.*排队/);
      assert.doesNotMatch(await capacitySource.locator('[data-compose-notice]').textContent(), /已达32份/);
    });
    await check('first save automatically offers the next admitted original File without another send click', async () => {
      capacityFirst = await offered(capacityTarget).getAttribute('data-message-id');
      await offered(capacityTarget).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(capacitySource, capacityTarget, capacityIds[0], capacityFirst, Buffer.from([0]));
      await capacityTarget.waitForFunction(() => document.querySelectorAll('[data-direction=receive]').length === 2);
      await capacitySource.waitForFunction(() => document.querySelectorAll('[data-pending-files] li').length === 30);
      assert.equal((await offers(capacitySource)).length, 2);
      assert.equal(await capacitySource.evaluate(() => window.__productSave.selectedCount), 32);
    });
    await check('mixed submission distinguishes 30 already queued originals from an unadmitted 33rd File', async () => {
      const selectedId = await choose(capacitySource, Buffer.from([233]));
      capacityExtra = { selectedId, sourceId: await capacitySource.locator('[data-remove-file]').last().getAttribute('data-remove-file') };
      await send(capacitySource); await barrier(capacitySource, capacityTarget);
      assert.equal((await offers(capacitySource)).length, 2);
      assert.equal(await capacitySource.locator('[data-pending-files] li').count(), 31);
      // barrier sends only text while the same draft is present, exercising repeated submit too.
      const notice = await capacitySource.locator('[data-compose-notice]').textContent();
      assert.match(notice, /30.*排队/); assert.match(notice, /已达32份/);
      assert.equal(await capacitySource.evaluate((id) => window.__productSave.reads.filter((r) => r.selectedId === id).length, selectedId), 0);
      report.capacity.mixed = { queued: 30, unadmitted: 1, notice, noExtraOffer: true };
    });
    await check('all 32 retained source records count toward capacity; queued originals advance exactly once', async () => {
      for (let i = 1; i < 32; i++) {
        await offered(capacityTarget).waitFor();
        await offered(capacityTarget).getByRole('button', { name: '拒绝文件', exact: true }).click();
        await waitPhase(capacitySource, capacityIds[i], 'rejected');
      }
      await capacitySource.waitForFunction(() => document.querySelectorAll('[data-pending-files] li').length === 1);
      const sourceIds = await capacitySource.locator('[data-direction=send]').evaluateAll((nodes) => nodes.map((node) => node.dataset.messageId));
      assert.deepEqual(sourceIds, capacityIds);
      const frames = await offers(capacitySource); assert.equal(frames.length, 32);
      assert.equal(new Set(frames.map((f) => f.transferId)).size, 32);
      assert.equal(await capacityTarget.locator('[data-direction=receive]').count(), 32);
      await send(capacitySource);
      assert.equal(await capacitySource.locator('[data-compose-notice]').textContent(), '文件记录已达32份，请关闭旧文件记录后重试');
      assert.equal((await offers(capacitySource)).length, 32);
      assert.equal(await capacitySource.evaluate((id) => window.__productSave.reads.filter((r) => r.selectedId === id).length, capacityExtra.selectedId), 0);
      report.capacity.originalSourceIds = sourceIds; report.capacity.originalTransferIds = frames.map((f) => f.transferId);
      report.capacity.processed = { saved: 1, rejected: 31, stillHeldSources: 32, pendingUnadmitted: 1 };
    });
    await check('closing a terminal source releases one slot; only explicit send reads and saves the retained 33rd File', async () => {
      await rowFor(capacitySource, capacityIds[0]).getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await rowFor(capacitySource, capacityIds[0]).count(), 0);
      // The reverse text barrier does not submit the sender draft.
      await barrier(capacityTarget, capacitySource);
      assert.equal((await offers(capacitySource)).length, 32);
      assert.equal(await capacityTarget.locator('[data-direction=receive]').count(), 32);
      assert.equal(await capacitySource.evaluate((id) => window.__productSave.reads.filter((r) => r.selectedId === id).length, capacityExtra.selectedId), 0);
      assert.equal(await capacitySource.locator('[data-remove-file]').getAttribute('data-remove-file'), capacityExtra.sourceId);
      await send(capacitySource); await offered(capacityTarget).waitFor();
      const receiverId = await offered(capacityTarget).getAttribute('data-message-id');
      await offered(capacityTarget).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(capacitySource, capacityTarget, `file-source:${capacityExtra.sourceId}`, receiverId, Buffer.from([233]));
      assert.equal((await offers(capacitySource)).length, 33);
      assert.equal(await capacitySource.locator('[data-pending-files] li').count(), 0);
      assert.equal(await capacitySource.locator('[data-direction=send]').count(), 32);
      assert.equal(await capacitySource.evaluate((id) => window.__productSave.reads.filter((r) => r.selectedId === id).length, capacityExtra.selectedId), 1);
      report.capacity.released = { ...capacityExtra, noAutomaticOffer: true, originalFileReadOnce: true };
    });
    await exit(capacityTarget); await exit(capacitySource);
    const multiSource = await pageFor('multi-source'), multiB = await pageFor('multi-b'), multiC = await pageFor('multi-c');
    await multiSource.getByRole('button', { name: '创建房间', exact: true }).click();
    await multiSource.waitForSelector('#transfer-app[data-screen=chat]');
    const multiCode = await multiSource.locator('[data-action=copy-code]').textContent();
    async function joinMulti(page) {
      await page.getByLabel('房间码', { exact: true }).fill(multiCode);
      await page.getByRole('button', { name: '加入', exact: true }).click();
    }
    async function connected(group) {
      for (const page of group) await page.waitForFunction((count) => document.querySelector('#transfer-app')?.dataset.connection === 'connected'
        && document.querySelector('[data-member-count]')?.textContent === `${count}/6`, group.length);
    }
    async function rename(page, group) {
      await page.getByRole('button', { name: /^成员，/ }).click();
      await page.getByRole('button', { name: '修改我的昵称' }).click();
      await page.getByLabel('我的昵称', { exact: true }).fill('same-target');
      await page.getByRole('button', { name: '保存', exact: true }).click();
      const id = await page.evaluate(() => window.__productSave.selfId);
      for (const other of group) await other.waitForFunction((id) => window.__productSave.members.find((m) => m.memberId === id)?.displayName === 'same-target', id);
      await page.getByRole('button', { name: '关闭成员', exact: true }).click();
      return id;
    }
    await joinMulti(multiB); await connected([multiSource, multiB]);
    await joinMulti(multiC); await connected([multiSource, multiB, multiC]);
    const bMemberId = await rename(multiB, [multiSource, multiB, multiC]);
    const cMemberId = await rename(multiC, [multiSource, multiB, multiC]);
    const multiBytes = Buffer.alloc(16356 * 2 + 7, 41), sameNameBytes = Buffer.from([19, 39, 59]);
    let firstMultiId, secondMultiId, bReceiveId, cRejectedId, cCancelledId, bTransferId, cOldTransferId, bSavedBaseline;
    report.multitarget = { bMemberId, cMemberId };
    function targetCounts(page) { return page.evaluate(() => ({
      offers: window.__productSave.fileFrames.filter((f) => f.direction === 'received' && f.type === 'file-offer').length,
      sinks: window.__productSave.calls.length, rows: document.querySelectorAll('[data-direction=receive]').length,
    })); }
    report.fileUi = { observations: [], focus: [], scroll: [] };
    await check('file UI: real acknowledged messages make a scrollable stream', async () => {
      for (let i = 0; i < 8; i++) {
        const text = `file-ui-scroll-${i}\n${'实际原文 English 🌏\n'.repeat(5)}`;
        await multiB.getByLabel('输入消息').fill(text); await send(multiB);
        await multiSource.getByText(text, { exact: true }).waitFor();
        await multiB.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent
          .split('；').every((part) => part.endsWith('：已确认接收')));
      }
      assert.equal(await multiSource.locator('[data-message-stream]').evaluate((s) => s.scrollHeight - s.clientHeight > 48), true);
    });
    await check('three members: saved count stays 1/2 when the other same-name member rejects', async () => {
      await choose(multiSource, multiBytes); await send(multiSource);
      await Promise.all([multiB, multiC].map((page) => offered(page).waitFor()));
      firstMultiId = await outgoing(multiSource).getAttribute('data-message-id');
      const row = rowFor(multiSource, firstMultiId);
      await row.locator('summary').click();
      await row.evaluate((row) => { window.__multiNodes = { row, details: row.querySelector('details'), targets: [...row.querySelectorAll('[data-receiver-id]')] }; });
      bReceiveId = await offered(multiB).getAttribute('data-message-id');
      cRejectedId = await offered(multiC).getAttribute('data-message-id');
      bTransferId = await offered(multiB).getAttribute('data-transfer-id');
      cOldTransferId = await offered(multiC).getAttribute('data-transfer-id');
      assert.notEqual(bTransferId, cOldTransferId);
      const labels = await row.locator('[data-receiver-id] > span:first-child').allTextContents();
      assert.equal(new Set(labels).size, 2); assert.ok(labels.every((name) => name.includes('same-target')));
      await multiSource.getByLabel('选择文件', { exact: true }).setInputFiles([
        { name: 'unsent-ui.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([97, 98]) },
        { name: 'remove-ui.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([101]) },
      ]);
      report.fileUi.unsent = await multiSource.evaluate(() => ({ selectedIds: window.__productSave.entries.slice(-2).map((e) => e.selectedId),
        sourceIds: [...document.querySelectorAll('[data-pending-files] button')].map((b) => b.dataset.removeFile) }));
      await multiSource.getByLabel('输入消息').fill('  未发送 draft 🌏\n keep exact  ');
      await retainFileUi(multiSource, firstMultiId, 'mixed', true);
      await offered(multiB).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(multiSource, multiB, firstMultiId, bReceiveId, multiBytes, false);
      const mixed = await fileUi(multiSource, firstMultiId, 'mixed'); assertFileUi(mixed);
      assert.equal(mixed.latestHidden, false); report.fileUi.observations.push(mixed);
      bSavedBaseline = await targetCounts(multiB); assert.deepEqual(bSavedBaseline, { offers: 1, sinks: 1, rows: 1 });
      assert.equal(await row.locator('summary').textContent(), '接收详情 · 1/2 完成');
      assert.equal(await row.getAttribute('data-file-phase'), 'offered');
      await offered(multiC).getByRole('button', { name: '拒绝文件', exact: true }).click();
      await waitPhase(multiSource, firstMultiId, 'failed');
      const rejected = await fileUi(multiSource, firstMultiId, 'mixed'); assertFileUi(rejected);
      assert.ok(rejected.buttons.some((b) => b.action === 'retry-file' && !b.disabled)); report.fileUi.observations.push(rejected);
      assert.match(await row.locator('[data-file-hint]').textContent(), /1\/2 个接收方已保存/);
      report.multitarget.first = { sourceId: firstMultiId, bTransferId, rejectedTransferId: cOldTransferId, savedCount: 1, total: 2 };
    });
    await check('retry and cancel affect only unsaved member; nonterminal written progress never counts as saved', async () => {
      const row = rowFor(multiSource, firstMultiId);
      await row.getByRole('button', { name: '重试文件', exact: true }).click(); await offered(multiC).waitFor();
      const retryId = await offered(multiC).getAttribute('data-transfer-id'); assert.notEqual(retryId, cOldTransferId);
      cCancelledId = await offered(multiC).getAttribute('data-message-id');
      await multiC.evaluate((id) => { window.__productSave.holdWrites[id] = true; }, retryId);
      await offered(multiC).getByRole('button', { name: '接收文件', exact: true }).click();
      await multiC.waitForFunction((id) => Boolean(window.__productSave.writeReleases[id]), retryId);
      await multiC.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'receiver-unsent.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([99]) });
      await multiC.getByLabel('输入消息').fill('  receiver 未发送 🌏\n keep  ');
      await retainFileUi(multiC, cCancelledId, 'receive-progress', true);
      await retainFileUi(multiSource, firstMultiId, 'first-ack', true);
      await multiC.evaluate((id) => { const s = window.__productSave, release = s.writeReleases[id]; delete s.writeReleases[id]; release(); }, retryId);
      await multiC.waitForFunction((id) => window.__productSave.writeStarted === 2 && Boolean(window.__productSave.writeReleases[id]), retryId);
      await multiSource.waitForFunction(({ id, memberId }) => {
        const row = document.querySelector(`[data-message-id="${id}"] [data-receiver-id="${memberId}"]`);
        return row?.querySelector('progress')?.value > 0 && row.querySelector('progress').value < 100;
      }, { id: firstMultiId, memberId: cMemberId });
      for (const [page, id, key] of [[multiSource, firstMultiId, 'first-ack'], [multiC, cCancelledId, 'receive-progress']]) {
        const state = await fileUi(page, id, key); assertFileUi(state); report.fileUi.observations.push(state);
      }
      const ack = await multiSource.evaluate((id) => window.__productSave.fileFrames.filter((f) => f.transferId === id && f.direction === 'received' && f.type === 'file-ack'), retryId);
      const actualOffer = (await offers(multiSource)).find((f) => f.transferId === retryId);
      assert.deepEqual(ack.map((f) => f.writtenBytes), [actualOffer.chunkBytes]); report.fileUi.firstAck = { actualOffer, ack };
      assert.equal(await row.locator('summary').textContent(), '接收详情 · 1/2 完成');
      await row.getByRole('button', { name: '取消传输', exact: true }).click();
      await multiC.evaluate((id) => { const s = window.__productSave, release = s.writeReleases[id]; delete s.holdWrites[id]; delete s.writeReleases[id]; release(); }, retryId);
      await waitPhase(multiC, cCancelledId, 'cancelled'); await waitPhase(multiSource, firstMultiId, 'failed');
      const cancelled = await fileUi(multiSource, firstMultiId, 'first-ack'); assertFileUi(cancelled, { focus: false, scroll: false });
      assert.equal(cancelled.actionableFocus, true); assert.ok(['retry-file', 'close-file'].includes(cancelled.focusAction)); report.fileUi.focus.push(cancelled);
      await row.getByRole('button', { name: '重试文件', exact: true }).click(); await offered(multiC).waitFor();
      const finalId = await offered(multiC).getAttribute('data-transfer-id'); assert.notEqual(finalId, retryId);
      const receiverId = await offered(multiC).getAttribute('data-message-id');
      await multiC.evaluate((id) => { window.__productSave.holdCloses[id] = true; }, finalId);
      await offered(multiC).getByRole('button', { name: '接收文件', exact: true }).click();
      await multiC.waitForFunction((id) => Boolean(window.__productSave.closeReleases[id]), finalId);
      const waiting = await fileUi(multiSource, firstMultiId, 'first-ack');
      assert.equal(waiting.phase, 'waiting-saved'); assert.equal(waiting.summary, '接收详情 · 1/2 完成');
      assertFileUi(waiting, { focus: false, scroll: false }); report.fileUi.observations.push(waiting);
      await multiSource.locator('[data-message-stream]').evaluate((stream) => { stream.scrollTop = 0; });
      await multiSource.getByRole('button', { name: /^回到最新/ }).waitFor();
      report.fileUi.scroll.push(await fileUi(multiSource, firstMultiId, 'first-ack'));
      await multiSource.getByRole('button', { name: /^回到最新/ }).click();
      const latest = await fileUi(multiSource, firstMultiId, 'first-ack');
      report.fileUi.scroll.push(latest); assert.equal(latest.actionableFocus, true);
      assert.ok(latest.scrollHeight - latest.scrollTop - latest.clientHeight < 2); assert.equal(latest.latestHidden, true);
      await multiC.evaluate((id) => { const s = window.__productSave; delete s.holdCloses[id]; const release = s.closeReleases[id]; delete s.closeReleases[id]; release(); }, finalId);
      await saved(multiSource, multiC, firstMultiId, receiverId, multiBytes);
      const complete = await fileUi(multiSource, firstMultiId, 'first-ack'); assertFileUi(complete, { focus: false, scroll: false });
      assert.equal(complete.actionableFocus, true); assert.ok(complete.scrollHeight - complete.scrollTop - complete.clientHeight < 2);
      report.fileUi.observations.push(complete);
      assert.equal(await row.locator(`[data-receiver-id="${bMemberId}"]`).getAttribute('data-transfer-id'), bTransferId);
      assert.equal((await offers(multiSource)).filter((frame) => frame.transferId === bTransferId).length, 1);
      assert.equal(await multiB.evaluate((id) => window.__productSave.calls.filter((c) => c.transferId === id).length, bTransferId), 1);
      assert.deepEqual(await targetCounts(multiB), bSavedBaseline);
      assert.equal(await row.locator('summary').textContent(), '接收详情 · 2/2 完成');
      assert.equal(await row.evaluate((row) => row === window.__multiNodes.row && row.querySelector('details') === window.__multiNodes.details
        && row.querySelector('details').open && [...row.querySelectorAll('[data-receiver-id]')].every((node, i) => node === window.__multiNodes.targets[i])), true);
      const cancelledCall = await multiC.evaluate((id) => window.__productSave.calls.find((c) => c.transferId === id), retryId);
      assert.equal(handles.get(cancelledCall.sinkId).abortCount, 1); assert.equal(handles.get(cancelledCall.sinkId).closeCount, 0);
      report.multitarget.first = { ...report.multitarget.first, cancelledRetryId: retryId, finalRetryId: finalId,
        savedTargetUnchanged: true, rowDetailsAndTargetsRetained: true, progressBeforeCancelNotSaved: true };
    });
    await check('file UI: submitted and removed composer buttons keep an actionable focus', async () => {
      // Remove only the independent unsent draft, then send a real text using
      // the button whose last content is consumed by the product.
      const unsubmitted = await multiSource.evaluate((ids) => ({ reads: window.__productSave.reads.filter((r) => ids.includes(r.selectedId)),
        offeredSources: [...document.querySelectorAll('[data-direction=send]')].map((row) => row.dataset.messageId) }), report.fileUi.unsent.selectedIds);
      assert.deepEqual(unsubmitted.reads, []);
      assert.ok(report.fileUi.unsent.sourceIds.every((id) => !unsubmitted.offeredSources.includes(`file-source:${id}`)));
      await multiSource.getByRole('button', { name: '移除 remove-ui.bin', exact: true }).click();
      const removed = await multiSource.evaluate(() => ({ action: document.activeElement?.dataset.action, tag: document.activeElement?.tagName }));
      report.fileUi.focus.push({ operation: 'remove-pending', ...removed });
      assert.equal(removed.tag, 'TEXTAREA');
      await multiSource.getByLabel('输入消息').fill('file-ui-send-focus'); await send(multiSource);
      await multiB.getByText('file-ui-send-focus', { exact: true }).waitFor();
      const submitted = await multiSource.evaluate(() => ({ tag: document.activeElement?.tagName, sendCount: document.querySelectorAll('[data-action=send]').length }));
      report.fileUi.focus.push({ operation: 'send', ...submitted }); assert.equal(submitted.tag, 'TEXTAREA'); assert.equal(submitted.sendCount, 0);
      const sourceId = `file-source:${report.fileUi.unsent.sourceIds[0]}`;
      for (const [i, page] of [multiB, multiC].entries()) {
        await offered(page).waitFor(); const receiverId = await offered(page).getAttribute('data-message-id');
        await offered(page).getByRole('button', { name: '接收文件', exact: true }).click();
        await saved(multiSource, page, sourceId, receiverId, Buffer.from([97, 98]), i === 1); report.samples.at(-1).s081UiOnly = true;
      }
      const reads = await multiSource.evaluate((id) => window.__productSave.reads.filter((r) => r.selectedId === id), report.fileUi.unsent.selectedIds[0]);
      assert.equal(reads.length, 2); assert.ok(reads.every((r) => r.start === 0 && r.end === 2 && r.settled === 1));
      report.fileUi.unsent = { ...report.fileUi.unsent, unsubmitted, reads, explicitSubmitSourceId: sourceId, originalBytesSavedToBoth: true };
    });
    await check('same-name different-content Files keep separate source, transfer, sink and hash identities', async () => {
      await choose(multiSource, sameNameBytes); await send(multiSource);
      await Promise.all([multiB, multiC].map((page) => offered(page).waitFor()));
      secondMultiId = await outgoing(multiSource).getAttribute('data-message-id'); assert.notEqual(secondMultiId, firstMultiId);
      const row = rowFor(multiSource, secondMultiId); await row.locator('summary').click();
      await row.evaluate((row) => { window.__oldPartialNodes = { row, details: row.querySelector('details'), targets: [...row.querySelectorAll('[data-receiver-id]')] }; });
      assert.equal(await row.locator('[data-file-content] strong').textContent(), await rowFor(multiSource, firstMultiId).locator('[data-file-content] strong').textContent());
      const receiverId = await offered(multiB).getAttribute('data-message-id');
      await offered(multiB).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(multiSource, multiB, secondMultiId, receiverId, sameNameBytes, false);
      await offered(multiC).getByRole('button', { name: '拒绝文件', exact: true }).click();
      await waitPhase(multiSource, secondMultiId, 'failed');
      const first = report.samples.find((s) => s.sourceId === firstMultiId), second = report.samples.at(-1);
      assert.notEqual(first.transferId, second.transferId); assert.notEqual(first.sinkId, second.sinkId); assert.notEqual(first.sha256, second.sha256);
      report.multitarget.sameName = { firstSourceId: firstMultiId, secondSourceId: secondMultiId, distinctIdentitiesAndHashes: true };
    });
    await check('same-name newcomer receives no history, cannot inherit old member targets, and saves a new File', async () => {
      await exit(multiC); await multiC.context().close();
      await connected([multiSource, multiB]);
      const before = (await offers(multiSource)).length;
      const newcomer = await pageFor('multi-newcomer'); await joinMulti(newcomer);
      await connected([multiSource, multiB, newcomer]);
      const newcomerId = await rename(newcomer, [multiSource, multiB, newcomer]); assert.notEqual(newcomerId, cMemberId);
      await barrier(multiSource, newcomer);
      assert.equal(await newcomer.locator('[data-direction=receive]').count(), 0); assert.equal((await offers(multiSource)).length, before);
      assert.deepEqual(await targetCounts(newcomer), { offers: 0, sinks: 0, rows: 0 });
      for (const id of [firstMultiId, secondMultiId]) {
        const row = rowFor(multiSource, id);
        assert.equal(await row.locator(`[data-receiver-id="${cMemberId}"]`).count(), 1);
        assert.equal(await row.locator(`[data-receiver-id="${newcomerId}"]`).count(), 0);
        assert.match(await row.locator(`[data-receiver-id="${cMemberId}"] > span:first-child`).textContent(), /^ID /);
      }
      assert.equal(await rowFor(multiSource, secondMultiId).evaluate((row) => row === window.__oldPartialNodes.row
        && row.querySelector('details') === window.__oldPartialNodes.details && row.querySelector('details').open
        && [...row.querySelectorAll('[data-receiver-id]')].every((node, i) => node === window.__oldPartialNodes.targets[i])), true);
      const currentBytes = Buffer.from([11, 21, 31, 41]);
      await choose(multiSource, currentBytes); await send(multiSource);
      await Promise.all([multiB, newcomer].map((page) => offered(page).waitFor()));
      const sourceId = await outgoing(multiSource).getAttribute('data-message-id');
      for (const [i, page] of [multiB, newcomer].entries()) {
        const receiverId = await offered(page).getAttribute('data-message-id');
        await offered(page).getByRole('button', { name: '接收文件', exact: true }).click();
        await saved(multiSource, page, sourceId, receiverId, currentBytes, i === 1);
      }
      await rowFor(multiSource, secondMultiId).getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await rowFor(multiSource, secondMultiId).count(), 0); assert.equal(await rowFor(multiSource, firstMultiId).count(), 1);
      const closedFocus = await multiSource.evaluate(() => ({ tag: document.activeElement?.tagName, connected: document.activeElement?.isConnected }));
      report.fileUi.focus.push({ operation: 'close-file', ...closedFocus }); assert.equal(closedFocus.tag, 'TEXTAREA');
      report.multitarget.newcomer = { oldMemberId: cMemberId, newMemberId: newcomerId, noHistory: true,
        oldTargetNodesRetained: true, currentSourceId: sourceId, currentSavedTargets: 2, closedPartialSourceOnly: true };
      await exit(newcomer); await exit(multiB); await exit(multiSource);
    });
    for (const abortFails of [false, true]) {
      await check(`file UI: three members retain mixed saved result during cleanup ${abortFails ? 'failure' : 'completion'}`, async () => {
        const source = await pageFor(`ui-cleanup-source-${abortFails}`), good = await pageFor(`ui-cleanup-good-${abortFails}`), target = await pageFor(`ui-cleanup-target-${abortFails}`);
        await source.getByRole('button', { name: '创建房间', exact: true }).click(); await source.waitForSelector('#transfer-app[data-screen=chat]');
        const code = await source.locator('[data-action=copy-code]').textContent();
        for (const page of [good, target]) {
          await page.getByLabel('房间码', { exact: true }).fill(code); await page.getByRole('button', { name: '加入', exact: true }).click();
        }
        await connected([source, good, target]);
        await choose(source, multiBytes); await send(source);
        await Promise.all([good, target].map((page) => offered(page).waitFor()));
        const sourceId = await outgoing(source).getAttribute('data-message-id'), goodId = await offered(good).getAttribute('data-message-id');
        const receiverId = await offered(target).getAttribute('data-message-id'), transferId = await offered(target).getAttribute('data-transfer-id');
        await rowFor(source, sourceId).locator('summary').click();
        await offered(good).getByRole('button', { name: '接收文件', exact: true }).click(); await saved(source, good, sourceId, goodId, multiBytes, false);
        report.samples.at(-1).s081UiOnly = true;
        const goodCounts = await targetCounts(good);
        await target.evaluate(({ transferId, abortFails }) => {
          const s = window.__productSave; s.holdWrites[transferId] = true; s.holdBeforeSaveOperations[`${transferId}:abort`] = true;
          if (abortFails) s.faults[transferId] = { abort: 'SecurityError' };
        }, { transferId, abortFails });
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await target.waitForFunction((id) => Boolean(window.__productSave.writeReleases[id]), transferId);
        await target.getByLabel('输入消息').fill('  cleanup draft 🌏\n retained  ');
        await target.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'cleanup-unsent.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([7]) });
        await retainFileUi(target, receiverId, 'cleanup'); await retainFileUi(source, sourceId, 'cleanup');
        await target.evaluate((id) => { const s = window.__productSave; const release = s.writeReleases[id]; delete s.writeReleases[id]; release(); }, transferId);
        await target.waitForFunction((id) => window.__productSave.writeStarted === 2 && Boolean(window.__productSave.writeReleases[id]), transferId);
        await source.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === 'transferring', sourceId);
        const progressing = await fileUi(source, sourceId, 'cleanup'); assertFileUi(progressing); assert.equal(progressing.summary, '接收详情 · 1/2 完成');
        await rowFor(target, receiverId).getByRole('button', { name: '取消传输', exact: true }).click();
        await waitPhase(source, sourceId, 'failed');
        const pending = await fileUi(target, receiverId, 'cleanup'); assertFileUi(pending, { focus: false, scroll: false });
        assert.match(pending.hint, /正在清理传输资源/); assert.equal(pending.actionableFocus, true); assert.equal(pending.focusAction, 'close-file');
        assert.deepEqual(pending.buttons, [{ action: 'close-file', disabled: false }]);
        await target.evaluate((id) => { const s = window.__productSave, release = s.writeReleases[id]; delete s.holdWrites[id]; delete s.writeReleases[id]; release(); }, transferId);
        await target.waitForFunction((id) => Boolean(window.__productSave.beforeSaveOperationReleases[`${id}:abort`]), transferId);
        const abortPending = await fileUi(target, receiverId, 'cleanup'); assert.match(abortPending.hint, /正在清理传输资源/);
        await target.evaluate((id) => { const s = window.__productSave, key = `${id}:abort`, release = s.beforeSaveOperationReleases[key]; delete s.holdBeforeSaveOperations[key]; delete s.beforeSaveOperationReleases[key]; release(); }, transferId);
        await target.waitForFunction(({ id, abortFails }) => {
          const hint = document.querySelector(`[data-message-id="${id}"] [data-file-hint]`)?.textContent;
          return abortFails ? hint?.includes('清理失败') : !hint?.includes('正在清理');
        }, { id: receiverId, abortFails });
        const settled = await fileUi(target, receiverId, 'cleanup'); assertFileUi(settled, { focus: false, scroll: false }); assert.equal(settled.actionableFocus, true);
        assert.equal(settled.phase, 'cancelled'); assert.equal(settled.focusAction, 'close-file');
        assert.deepEqual(settled.buttons, [{ action: 'close-file', disabled: false }]);
        const mixed = await fileUi(source, sourceId, 'cleanup'); assertFileUi(mixed); assert.equal(mixed.summary, '接收详情 · 1/2 完成'); assert.match(mixed.hint, /1\/2 个接收方已保存/);
        assert.deepEqual(await targetCounts(good), goodCounts);
        const call = await target.evaluate((id) => window.__productSave.calls.find((c) => c.transferId === id), transferId), sink = handles.get(call.sinkId);
        assert.equal(sink.closeCount, 0);
        if (abortFails) { expectedHostFallback.add(call.sinkId); assert.equal(sink.abortCount, 0); assert.match(settled.hint, /清理失败，请退出房间后重试/); }
        else { assert.equal(sink.abortCount, 1); assert.equal(sink.handle, null); }
        report.fileUi.observations.push({ operation: 'mixed-cleanup', abortFails, transferId, sourceId, receiverId, sinkId: call.sinkId, progressing, pending, abortPending, settled, mixed,
          ownership: 'Source cleanup describes its local sender; target cleanup describes its own sink. No remote-cleanup protocol frame.', host: hostState(sink) });
        for (const page of [target, good, source]) await exit(page);
        for (const page of [target, good, source]) await page.context().close();
      });
    }
    a = await pageFor('file-product-a');
    await a.getByRole('button', { name: '创建房间', exact: true }).click();
    await a.waitForSelector('#transfer-app[data-screen=chat]');
    const code = await a.locator('[data-action=copy-code]').textContent();
    await check('alone: actual File and exact text remain completely unsubmitted', async () => {
      await choose(a); await a.getByLabel('输入消息').fill('  exact original 🌏\n  '); await send(a);
      assert.equal(await a.getByLabel('输入消息').inputValue(), '  exact original 🌏\n  ');
      assert.equal(await a.locator('[data-pending-files] li').count(), 1);
      assert.equal(await a.locator('[data-message-id]').count(), 0);
    });
    b = await pageFor('file-product-b');
    await b.getByLabel('房间码', { exact: true }).fill(code); await b.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([a, b].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
    await check('unified submit consumes only successful offer; real multi-block bytes, saved and text ACK', async () => {
      await send(a); await offered(b).waitFor();
      assert.equal(await a.locator('[data-pending-files] li').count(), 0);
      assert.equal(await outgoing(a).count(), 1);
      assert.equal(await b.evaluate(() => window.__productSave.calls.length), 0);
      const sourceId = await outgoing(a).getAttribute('data-message-id'), receiverId = await offered(b).getAttribute('data-message-id');
      await offered(b).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(a, b, sourceId, receiverId, data);
      await a.waitForFunction(() => document.querySelector('[data-message-delivery]')?.textContent.includes('已确认接收'));
      assert.equal(await b.locator('.transfer-message-text').textContent(), '  exact original 🌏\n  ');
      await a.locator(`[data-message-id="${sourceId}"] summary`).click();
      assert.match(await a.locator(`[data-message-id="${sourceId}"] .transfer-receiver`).textContent(), /已保存/);
    });
    await check('opposite direction zero-byte File saves with independent empty digest', async () => {
      await choose(b, Buffer.alloc(0)); await send(b); await offered(a).waitFor();
      const sourceId = await outgoing(b).getAttribute('data-message-id'), receiverId = await offered(a).getAttribute('data-message-id');
      await offered(a).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(b, a, sourceId, receiverId, Buffer.alloc(0));
    });
    await check('reject then explicit retry changes transfer ID, retains source row/details, saves once', async () => {
      await choose(a, Buffer.from([4])); await send(a); await offered(b).waitFor();
      const row = outgoing(a), sourceId = await row.getAttribute('data-message-id');
      const oldId = await offered(b).getAttribute('data-transfer-id');
      await row.locator('summary').click();
      await row.evaluate((row) => { window.__retainedProductRow = row; window.__retainedProductDetails = row.querySelector('details'); });
      await offered(b).getByRole('button', { name: '拒绝文件', exact: true }).click();
      await row.getByRole('button', { name: '重试文件', exact: true }).click();
      await offered(b).waitFor(); assert.notEqual(await offered(b).getAttribute('data-transfer-id'), oldId);
      assert.equal(await row.evaluate((row) => row === window.__retainedProductRow && row.querySelector('details') === window.__retainedProductDetails && row.querySelector('details').open), true);
      const receiverId = await offered(b).getAttribute('data-message-id');
      await offered(b).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(a, b, sourceId, receiverId, Buffer.from([4]));
    });
    await check('admitted queued source stays draft; removing it prevents later offer when slot frees', async () => {
      await choose(a, Buffer.from([5])); await choose(a, Buffer.from([6])); await choose(a, Buffer.from([7])); await send(a); await offered(b).waitFor();
      assert.equal(await a.locator('[data-pending-files] li').count(), 2);
      const firstSourceId = await outgoing(a).getAttribute('data-message-id'), firstTransferId = await offered(b).getAttribute('data-transfer-id');
      await offered(b).getByRole('button', { name: '拒绝文件', exact: true }).click();
      await b.waitForFunction((id) => [...document.querySelectorAll('[data-direction=receive][data-file-phase=offered]')]
        .some((row) => row.dataset.transferId !== id), firstTransferId);
      await a.waitForFunction(() => document.querySelectorAll('[data-pending-files] li').length === 1);
      await a.locator(`[data-message-id="${firstSourceId}"]`).getByRole('button', { name: '重试文件', exact: true }).click();
      assert.match(await a.locator('[data-compose-notice]').textContent(), /仍有文件待处理/);
      const before = await b.locator('[data-direction=receive]').count();
      await a.locator('[data-pending-files] button').click();
      await offered(b).getByRole('button', { name: '拒绝文件', exact: true }).click();
      await outgoing(a).getByRole('button', { name: '重试文件', exact: true }).waitFor();
      await a.getByLabel('输入消息').fill('queue barrier'); await send(a);
      await b.getByText('queue barrier', { exact: true }).waitFor();
      await a.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent.includes('已确认接收'));
      assert.equal(await b.locator('[data-direction=receive]').count(), before);
      assert.equal(await a.locator('[data-pending-files] li').count(), 0);
    });
    await check('cancel and close use real peer operation and remove both visible terminal rows', async () => {
      await choose(b, Buffer.from([7])); await send(b); await offered(a).waitFor();
      const row = outgoing(b), id = await row.getAttribute('data-message-id'), receiveId = await offered(a).getAttribute('data-message-id');
      await row.getByRole('button', { name: '取消传输', exact: true }).click();
      await waitPhase(a, receiveId, 'cancelled');
      await row.getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await b.locator(`[data-message-id="${id}"]`).count(), 0);
      await a.locator(`[data-message-id="${receiveId}"]`).getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await a.locator(`[data-message-id="${receiveId}"]`).count(), 0);
    });
    for (const [direction, source, target, chunkBytes] of [['a-to-b', a, b, report.samples[0].chunkBytes], ['b-to-a', b, a, report.samples[1].chunkBytes]]) {
      for (const sizeBytes of [0, 1, chunkBytes - 1, chunkBytes, chunkBytes + 1, chunkBytes * 9 + 37]) {
        await check(`${direction}: actual File ${sizeBytes} bytes matches native chunks, ACKs and independent hash`, async () => {
          const bytes = Buffer.from(Array.from({ length: sizeBytes }, (_, i) => (i * 37 + sizeBytes) % 256));
          await choose(source, bytes); await send(source); await offered(target).waitFor();
          const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
          await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
          await saved(source, target, sourceId, receiverId, bytes);
          // These are the requested exact boundaries, verified against the offer,
          // never inferred from a protocol constant in place of real negotiation.
          assert.equal(report.samples.at(-1).chunkBytes, chunkBytes);
          report.samples.at(-1).direction = direction;
        });
      }
    }
    await check('both directions held in native transfer; text ACK and opposite save remain independent', async () => {
      const ab = Buffer.alloc(16356 * 2 + 3, 21), ba = Buffer.alloc(16356 * 2 + 5, 89);
      await choose(a, ab); await send(a); await choose(b, ba); await send(b);
      const aId = await outgoing(a).getAttribute('data-message-id'), bId = await outgoing(b).getAttribute('data-message-id');
      const aReceive = await offered(a).getAttribute('data-message-id'), bReceive = await offered(b).getAttribute('data-message-id');
      const aTransfer = await offered(a).getAttribute('data-transfer-id'), bTransfer = await offered(b).getAttribute('data-transfer-id');
      for (const [page, id] of [[a, aTransfer], [b, bTransfer]]) await page.evaluate((id) => { window.__productSave.holdWrites[id] = true; }, id);
      await offered(a).getByRole('button', { name: '接收文件', exact: true }).click();
      await offered(b).getByRole('button', { name: '接收文件', exact: true }).click();
      for (const [page, id] of [[a, aTransfer], [b, bTransfer]]) await page.waitForFunction((id) => Boolean(window.__productSave.writeReleases[id]), id);
      const held = await Promise.all([a, b].map((page) => page.evaluate(() => ({
        started: window.__productSave.writeStarted, settled: window.__productSave.writeSettled,
        phases: [...document.querySelectorAll('[data-file-phase=transferring]')].map((row) => row.dataset.direction), atMs: Date.now() }))));
      assert.ok(held.every((h) => h.started - h.settled === 1 && h.phases.includes('send') && h.phases.includes('receive')));
      const original = '  file write paused 🌏\n  exact original  ';
      await a.getByLabel('输入消息').fill(original); await send(a); await b.waitForFunction((text) => [...document.querySelectorAll('.transfer-message-text')].some((node) => node.textContent === text), original);
      await a.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent.includes('已确认接收'));
      await a.evaluate((id) => { const s = window.__productSave, release = s.writeReleases[id]; delete s.holdWrites[id]; delete s.writeReleases[id]; release(); }, aTransfer);
      await saved(b, a, bId, aReceive, ba);
      assert.equal(await b.locator(`[data-message-id="${bReceive}"]`).getAttribute('data-file-phase'), 'transferring');
      assert.equal(await a.locator(`[data-message-id="${aId}"]`).getAttribute('data-file-phase'), 'transferring');
      const releasedOneAtMs = Date.now();
      await b.evaluate((id) => { const s = window.__productSave, release = s.writeReleases[id]; delete s.holdWrites[id]; delete s.writeReleases[id]; release(); }, bTransfer);
      await saved(a, b, aId, bReceive, ab);
      report.concurrency = { injectedWriteGate: true, held, textConfirmedWhileBothHeld: true,
        oppositeSavedWhileWriteStillHeld: true, releasedOneAtMs, allSavedAtMs: Date.now() };
    });
    await check('32 pending texts make text busy while file still offers, consumes and saves once', async () => {
      await b.evaluate(() => { window.__rtc.dropAcks = true; });
      const beforeFileOffers = await a.evaluate(() => window.__productSave.fileFrames.filter((f) => f.direction === 'sent' && f.type === 'file-offer').length);
      const before = await a.evaluate(() => window.__rtc.frames.filter((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'sent' && f.outcome === 'native-send').length);
      const burst = await a.evaluate(() => {
        const input = document.querySelector('textarea'), rows = [];
        for (let i = 0; i < 32; i++) {
          input.value = `pending ${i}`; input.dispatchEvent(new Event('input', { bubbles: true }));
          const submittedAtMs = Date.now(); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
          rows.push({ submittedAtMs, cleared: input.value === '', id: [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.closest('[data-message-id]').dataset.messageId });
        }
        return rows;
      });
      assert.ok(burst.every((item) => item.cleared && item.id)); assert.equal(new Set(burst.map((item) => item.id)).size, 32);
      const ids = burst.map((item) => item.id);
      await a.waitForFunction((ids) => ids.every((id) => document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)?.textContent.endsWith('：等待确认')), ids);
      await b.waitForFunction((count) => window.__rtc.frames.filter((f) => f.channelKind === 'text' && f.type === 'text-ack' && f.outcome === 'injected-drop').length === count, 32);
      const bytes = Buffer.from([1, 8, 9]), selectedId = await choose(a, bytes), draft = '  busy exact 🌏\n  ';
      await a.getByLabel('输入消息').fill(draft); await send(a); const busyAtMs = Date.now();
      assert.ok(busyAtMs - burst[0].submittedAtMs < 10000);
      assert.equal(await a.getByLabel('输入消息').inputValue(), draft);
      assert.equal(await a.locator('[data-pending-files] li').count(), 0);
      assert.equal(await a.locator('[data-compose-notice]').textContent(), '等待中的消息较多，请稍后重试；附件已提交，逐端结果见文件行');
      assert.equal(await a.evaluate(() => window.__rtc.frames.filter((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'sent' && f.outcome === 'native-send').length), before + 32);
      await offered(b).waitFor(); const sourceId = await outgoing(a).getAttribute('data-message-id'), receiverId = await offered(b).getAttribute('data-message-id');
      await offered(b).getByRole('button', { name: '接收文件', exact: true }).click(); await saved(a, b, sourceId, receiverId, bytes);
      // Explicitly replay the 32 dropped ACK sequences on the same native channel.
      // No timer mocking; normal ACKs for the subsequent text remain automatic.
      const sequences = await a.evaluate(() => window.__rtc.frames.filter((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'sent' && f.outcome === 'native-send').slice(-32).map((f) => f.sequence));
      await b.evaluate((sequences) => {
        window.__rtc.dropAcks = false;
        const channel = window.__rtc.channels.find((dc) => dc.label === 'transfer-text-v1');
        for (const sequence of sequences) channel.send(JSON.stringify({ type: 'text-ack', sequence }));
      }, sequences);
      await a.waitForFunction((ids) => ids.every((id) => document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)?.textContent.endsWith('：已确认接收')), ids);
      await send(a); await b.waitForFunction((text) => [...document.querySelectorAll('.transfer-message-text')].some((node) => node.textContent === text), draft);
      await a.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent.endsWith('：已确认接收'));
      const lastSequence = await a.evaluate(() => window.__rtc.frames.filter((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'sent' && f.outcome === 'native-send').at(-1).sequence);
      assert.equal(lastSequence, sequences.at(-1) + 1);
      assert.equal(await a.evaluate((id) => window.__productSave.reads.filter((r) => r.selectedId === id).length, selectedId), 1);
      assert.equal(await a.evaluate(() => window.__productSave.fileFrames.filter((f) => f.direction === 'sent' && f.type === 'file-offer').length), beforeFileOffers + 1);
      assert.ok(Date.now() - burst[0].submittedAtMs < 10000);
      report.independence.textBusy = { burst, busyAtMs, allConfirmedAtMs: Date.now(), sequences, lastSequence,
        fileTransferId: report.samples.at(-1).transferId, selectedId, originalFileReadOnce: true, ackRelease: 'explicit replay of 32 dropped real ACK sequences; next text ACK automatic' };
    });
    await check('file-only admission blocked: text succeeds, same unsubmitted File remains until explicit resubmit', async () => {
      await b.evaluate(() => {
        const descriptor = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'bufferedAmount');
        window.__productSave.restoreBufferedAmount = () => Object.defineProperty(RTCDataChannel.prototype, 'bufferedAmount', descriptor);
        Object.defineProperty(RTCDataChannel.prototype, 'bufferedAmount', { ...descriptor, get() {
          return this.label === 'transfer-file-v1' && this.protocol === 'transfer-file-v1' ? 999999 : descriptor.get.call(this);
        } });
      });
      const countOffers = () => b.evaluate(() => window.__productSave.fileFrames.filter((f) => f.direction === 'sent' && f.type === 'file-offer').length);
      const beforeOffers = await countOffers(), beforeRows = await a.locator('[data-direction=receive]').count();
      const bytes = Buffer.from([74, 5, 63, 10]), selectedId = await choose(b, bytes);
      const original = '  text sent with file blocked 🌏\n  ';
      await b.getByLabel('输入消息').fill(original); await send(b); await a.waitForFunction((text) => [...document.querySelectorAll('.transfer-message-text')].some((node) => node.textContent === text), original);
      await b.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent.endsWith('：已确认接收'));
      assert.equal(await b.getByLabel('输入消息').inputValue(), '');
      assert.equal(await b.locator('[data-pending-files] li').count(), 1);
      assert.equal(await countOffers(), beforeOffers); assert.equal(await a.locator('[data-direction=receive]').count(), beforeRows);
      assert.equal(await b.evaluate((id) => window.__productSave.reads.filter((r) => r.selectedId === id).length, selectedId), 0);
      assert.equal(await b.locator('[data-compose-notice]').textContent(), '逐端接收结果见消息下方；附件尚未提交，已保留，可稍后重试或移除');
      await b.locator('[data-pending-files] li').evaluate((node) => { window.__retainedPendingNode = node; });
      await b.evaluate(() => window.__productSave.restoreBufferedAmount());
      // A real round trip is a causal barrier after restoring the getter. It
      // changes no draft/dispatch state and cannot trigger a second file offer.
      await a.getByLabel('输入消息').fill('restored file admission barrier'); await send(a);
      await b.getByText('restored file admission barrier', { exact: true }).waitFor();
      assert.equal(await countOffers(), beforeOffers);
      assert.equal(await b.locator('[data-pending-files] li').evaluate((node) => node === window.__retainedPendingNode), true);
      await send(b); await offered(a).waitFor();
      const sourceId = await outgoing(b).getAttribute('data-message-id'), receiverId = await offered(a).getAttribute('data-message-id');
      await offered(a).getByRole('button', { name: '接收文件', exact: true }).click(); await saved(b, a, sourceId, receiverId, bytes);
      assert.equal(await countOffers(), beforeOffers + 1);
      assert.equal(await b.evaluate((id) => window.__productSave.reads.filter((r) => r.selectedId === id).length, selectedId), 1);
      assert.equal(await b.locator('[data-pending-files] li').count(), 0);
      report.independence.fileBlocked = { method: 'reversible file-only bufferedAmount getter', selectedId,
        noReadBeforeExplicitResubmit: true, sameOriginalFileReadOnce: true, noAutomaticOffer: true };
    });
    const faultCases = [
      { kind: 'picker-cancel', fault: { picker: 'AbortError' }, stage: 'receive-accept', name: 'AbortError' },
      { kind: 'picker-denied', fault: { picker: 'NotAllowedError' }, stage: 'receive-accept', name: 'NotAllowedError' },
      { kind: 'create-writable', fault: { createWritable: 'NotAllowedError' }, stage: 'receive-accept', name: 'NotAllowedError' },
      { kind: 'source-read', read: 'NotFoundError', stage: 'source-read', name: 'NotFoundError' },
      { kind: 'unknown-read-name', read: 'private-name-sentinel', stage: 'source-read', name: 'Error' },
      { kind: 'sink-write', fault: { write: 'QuotaExceededError' }, stage: 'receive-write', name: 'QuotaExceededError' },
      { kind: 'sink-close', fault: { close: 'InvalidStateError' }, stage: 'receive-close', name: 'InvalidStateError' },
      { kind: 'get-file', fault: { getFile: 'NotFoundError' }, stage: 'receive-get-file', name: 'NotFoundError', committed: true },
      { kind: 'saved-size', fault: { sizeMismatch: true }, stage: 'receive-size-check', name: 'DataError', committed: true },
      { kind: 'hash-mismatch', corruptEnd: true, stage: 'receive-verify', name: 'DataError' },
      { kind: 'write-and-abort', fault: { write: 'QuotaExceededError', abort: 'SecurityError' }, stage: 'receive-write', name: 'AggregateError', cleanup: true },
      { kind: 'cancel-and-abort', fault: { abort: 'SecurityError' }, cleanup: true, cancel: true },
    ];
    for (const scenario of faultCases) await check(`product fault: ${scenario.kind}`, async () => {
      const source = await pageFor(`fault-source-${scenario.kind}`), target = await pageFor(`fault-target-${scenario.kind}`);
      await source.getByRole('button', { name: '创建房间', exact: true }).click();
      await source.waitForSelector('#transfer-app[data-screen=chat]');
      await target.getByLabel('房间码', { exact: true }).fill(await source.locator('[data-action=copy-code]').textContent());
      await target.getByRole('button', { name: '加入', exact: true }).click();
      await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
      const bytes = Buffer.alloc(16356 + 5, 53), selectedId = await choose(source, bytes);
      if (scenario.read) await source.evaluate(({ selectedId, name }) => { window.__productSave.readFaults[selectedId] = name; }, { selectedId, name: scenario.read });
      await send(source); await offered(target).waitFor();
      const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
      const transferId = await offered(target).getAttribute('data-transfer-id');
      if (scenario.corruptEnd) await source.evaluate((id) => { window.__productSave.corruptEnd = id; }, transferId);
      await target.evaluate(({ id, fault, cancel }) => {
        window.__productSave.faults[id] = fault ?? {};
        if (cancel) window.__productSave.holdWrites[id] = true;
      }, { id: transferId, fault: scenario.fault, cancel: scenario.cancel });
      await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
      if (scenario.cancel) {
        await target.waitForFunction((id) => Boolean(window.__productSave.writeReleases[id]), transferId);
        await rowFor(target, receiverId).getByRole('button', { name: '取消传输', exact: true }).click();
        await target.evaluate((id) => { const s = window.__productSave, release = s.writeReleases[id]; delete s.holdWrites[id]; delete s.writeReleases[id]; release(); }, transferId);
      }
      await waitPhase(source, sourceId, scenario.cancel ? 'cancelled' : 'failed');
      await waitPhase(target, receiverId, scenario.cancel ? 'cancelled' : 'failed');
      if (scenario.cleanup) await target.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"] [data-file-hint]`)?.textContent.includes('清理失败'), receiverId);
      // A real text ACK proves the failure has been observed without breaking text.
      await barrier(source, target); await barrier(target, source);
      const observations = await Promise.all([source, target].map((page) => page.evaluate((id) => ({
        frames: window.__productSave.fileFrames.filter((frame) => frame.transferId === id),
        reads: window.__productSave.reads, calls: window.__productSave.calls.filter((call) => call.transferId === id),
        diagnostics: window.__productSave.diagnostics, unexpectedDiagnostics: window.__productSave.unexpectedDiagnostics, unhandled: window.__productSave.unhandled,
      }), transferId)));
      const [local, remote] = observations, call = remote.calls[0];
      assert.equal(remote.calls.length, 1); assert.equal(call.transferId, transferId);
      assert.equal(call.clickStack, true); assert.equal(call.active, true);
      for (const observation of observations) {
        assert.deepEqual(observation.unhandled, []);
        assert.equal(observation.unexpectedDiagnostics, 0);
        assert.ok(observation.frames.filter((f) => f.direction === 'received').every((f) => f.trusted));
        assert.equal(observation.frames.filter((f) => f.type === 'file-saved').length, 0);
        assert.ok(observation.diagnostics.every((d) => !d.invalidShape && !JSON.stringify(d).includes('private')));
        assert.ok(observation.reads.every((read) => read.started === read.settled));
      }
      for (const counts of Object.values(call.operations)) assert.equal(counts.started, counts.settled);
      for (const [page, id] of [[source, sourceId], [target, receiverId]]) {
        assert.equal(await rowFor(page, id).getAttribute('data-file-phase'), scenario.cancel ? 'cancelled' : 'failed');
      }
      const count = (operation) => call.operations[operation]?.started ?? 0;
      const sink = handles.get(call.sinkId);
      const fallbackExpected = Boolean(scenario.fault?.createWritable || scenario.cleanup);
      assert.equal(Boolean(sink?.handle), fallbackExpected);
      if (fallbackExpected) expectedHostFallback.add(call.sinkId);
      assert.equal(count('picker'), 1);
      assert.equal(count('createWritable'), scenario.fault?.picker ? 0 : 1);
      for (const operation of ['picker', 'createWritable', 'write', 'close', 'getFile', 'abort']) {
        assert.equal(call.operations[operation]?.rejected ?? 0, scenario.fault?.[operation] ? 1 : 0);
      }
      if (scenario.fault?.picker || scenario.fault?.createWritable) {
        assert.equal(local.reads.length, 0); assert.equal(count('write'), 0); assert.equal(count('close'), 0); assert.equal(count('getFile'), 0); assert.equal(count('abort'), 0);
        assert.equal(remote.frames.filter((f) => f.type === 'file-accept').length, 0);
      } else {
        assert.equal(local.reads[0].selectedId, selectedId);
        if (scenario.read) {
          assert.equal(local.reads.length, 1); assert.equal(local.reads[0].rejected, 1);
          assert.equal(local.frames.filter((f) => ['file-binary', 'file-end', 'file-ack'].includes(f.type)).length, 0);
          assert.equal(count('write'), 0);
        }
        if (scenario.fault?.write) {
          assert.equal(count('write'), 1); assert.equal(sink.writtenBytes, 0);
          assert.equal(await rowFor(target, receiverId).locator('progress').getAttribute('value'), '0');
          assert.equal(remote.frames.filter((f) => f.type === 'file-ack').length, 0);
          assert.equal(local.frames.filter((f) => f.type === 'file-end').length, 0);
        }
        const finishAttempt = scenario.fault?.close || scenario.committed;
        assert.equal(count('close'), finishAttempt ? 1 : 0);
        assert.equal(count('getFile'), scenario.committed ? 1 : 0);
        assert.equal(count('abort'), scenario.committed ? 0 : 1);
        assert.equal(sink.closeCount, scenario.committed ? 1 : 0);
        assert.equal(sink.abortCount, scenario.committed || scenario.cleanup ? 0 : 1);
        if (finishAttempt || scenario.corruptEnd) {
          assert.equal(sink.writtenBytes, bytes.length);
          assert.equal(remote.frames.filter((f) => f.direction === 'sent' && f.type === 'file-ack').at(-1).writtenBytes, bytes.length);
          const end = remote.frames.find((f) => f.direction === 'received' && f.type === 'file-end');
          assert.equal(end.sha256, scenario.corruptEnd ? '0'.repeat(64) : hash(bytes));
        }
      }
      const committedHint = (await rowFor(target, receiverId).locator('[data-file-hint]').textContent()).includes('写入已提交');
      assert.equal(committedHint, Boolean(scenario.committed));
      if (scenario.committed) {
        assert.match(await rowFor(target, receiverId).locator('[data-file-hint]').textContent(), /已提交.*不能/);
        assert.equal((await stat(sink.filePath)).size, bytes.length);
      }
      const diagnostics = observations.flatMap((o) => o.diagnostics);
      report.faults.push({ kind: scenario.kind, selectedId, sourceId, receiverId, transferId, sinkId: call.sinkId,
        operations: call.operations, diagnostics, reads: local.reads, sourceFrames: local.frames, targetFrames: remote.frames,
        expectedCommitted: Boolean(scenario.committed), committedHint, textAckBothDirections: true,
        hostWrittenBytes: sink?.writtenBytes ?? 0, hostCloseCount: sink?.closeCount ?? 0, hostAbortCount: sink?.abortCount ?? 0,
        hostFallbackRequired: Boolean(sink?.handle) });
      if (scenario.stage) assert.ok((scenario.read ? local : remote).diagnostics.some((d) => d.stage === scenario.stage && d.name === scenario.name), 'actual product stage/name diagnostic is missing');
      if (scenario.cleanup) assert.ok(remote.diagnostics.some((d) => d.stage === 'file-cleanup' && d.name === 'SecurityError'));
      if (!scenario.cleanup) {
        await source.evaluate(() => { window.__productSave.readFaults = {}; window.__productSave.corruptEnd = null; });
        await choose(source, Buffer.from([67, 79])); await send(source); await offered(target).waitFor();
        const healthyId = await outgoing(source).getAttribute('data-message-id'), healthyReceiveId = await offered(target).getAttribute('data-message-id');
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await saved(source, target, healthyId, healthyReceiveId, Buffer.from([67, 79]));
        report.faults.at(-1).normalSaveRecovered = true;
      }
      await exit(target); await exit(source);
      await Promise.all([source, target].map((page) => page.context().close()));
    });
    await check('cleanup failure recovery uses a new room; new native transfer saves normally', async () => {
      // Fresh room/peer ownership is required after a cleanup failure closes file admission.
      const source = await pageFor('fault-recovery-source'), target = await pageFor('fault-recovery-target');
      await source.getByRole('button', { name: '创建房间', exact: true }).click();
      await source.waitForSelector('#transfer-app[data-screen=chat]');
      await target.getByLabel('房间码', { exact: true }).fill(await source.locator('[data-action=copy-code]').textContent());
      await target.getByRole('button', { name: '加入', exact: true }).click();
      await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
      const bytes = Buffer.from([83, 96, 117]);
      await choose(source, bytes); await send(source); await offered(target).waitFor();
      const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
      await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(source, target, sourceId, receiverId, bytes);
      report.cleanupFailureRecovery = { newRoomAndPeer: true, transferId: report.samples.at(-1).transferId };
      await exit(target); await exit(source);
      await Promise.all([source, target].map((page) => page.context().close()));
    });
    await check('missing picker is an explicit product failure without automatic fallback', async () => {
      await b.evaluate(() => { delete window.showSaveFilePicker; });
      await choose(a, Buffer.from([8])); await send(a); await offered(b).waitFor();
      const id = await offered(b).getAttribute('data-message-id');
      await offered(b).getByRole('button', { name: '接收文件', exact: true }).click();
      await waitPhase(b, id, 'failed');
      assert.match(await b.locator(`[data-message-id="${id}"] [data-file-hint]`).textContent(), /不支持直接保存/);
    });
    await check('explicit exit revokes an offered File and closes both native channels/PCs', async () => {
      await choose(b, Buffer.from([9])); await send(b); await offered(a).waitFor();
      await exit(b); await a.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
      await exit(a);
      for (const page of [a, b]) await page.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
        && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
      // Injected abort/createWritable failures can leave test-owned host handles.
      // The finalizer reports and closes these separately from product cleanup.
      assert.deepEqual([...handles].filter(([, sink]) => sink.handle).map(([id]) => id), [...expectedHostFallback]);
      for (const page of [a, b]) {
        const channels = await page.evaluate(() => window.__rtc.channels.map((dc) => ({ label: dc.label, protocol: dc.protocol })));
        assert.deepEqual(channels.map(({ label }) => label).sort(), ['transfer-file-v1', 'transfer-text-v1']);
        assert.ok(channels.every((dc) => dc.protocol === dc.label));
        const counts = await page.evaluate(() => ({
          nativeSent: window.__rtc.frames.filter((f) => f.channelKind === 'file' && f.direction === 'sent' && f.outcome === 'native-send').length,
          nativeReceived: window.__rtc.frames.filter((f) => f.channelKind === 'file' && f.direction === 'received').length,
          productSent: window.__productSave.fileFrames.filter((f) => f.direction === 'sent').length,
          productReceived: window.__productSave.fileFrames.filter((f) => f.direction === 'received').length,
          held: Object.keys(window.__productSave.writeReleases).length,
          unsettled: window.__productSave.writeStarted - window.__productSave.writeSettled,
        }));
        assert.equal(counts.nativeSent, counts.productSent); assert.equal(counts.nativeReceived, counts.productReceived);
        assert.equal(counts.held, 0); assert.equal(counts.unsettled, 0);
      }
    });
    for (const kind of ['bidirectional', 'retired-incoming']) {
      await check(`root barrier: ${kind} waits for every started responsibility`, async () => {
        const owner = await pageFor(`root-owner-${kind}`), peer = await pageFor(`root-peer-${kind}`);
        await owner.getByRole('button', { name: '创建房间', exact: true }).click();
        await owner.waitForSelector('#transfer-app[data-screen=chat]');
        const oldRoomCode = await owner.locator('[data-action=copy-code]').textContent();
        async function join(page, code) {
          await page.getByLabel('房间码', { exact: true }).fill(code);
          await page.getByRole('button', { name: '加入', exact: true }).click();
          await Promise.all([owner, page].map((p) => p.waitForSelector('#transfer-app[data-connection=connected]')));
        }
        await join(peer, oldRoomCode);
        const identities = [];
        async function offer(source, target, bytes) {
          const selectedId = await choose(source, bytes); await send(source); await offered(target).waitFor();
          const identity = { selectedId, sourceId: await outgoing(source).getAttribute('data-message-id'),
            receiverId: await offered(target).getAttribute('data-message-id'), transferId: await offered(target).getAttribute('data-transfer-id'),
            sourceMemberId: await source.evaluate(() => window.__productSave.selfId),
            receiverMemberId: await target.evaluate(() => window.__productSave.selfId) };
          identities.push(identity); return identity;
        }
        const snapshot = (ids) => {
          const s = window.__productSave, refs = window.__rootRefs;
          return { atMs: Date.now(), realmId: s.realmId, memberId: s.selfId, selectedCount: s.selectedCount,
            memberCount: document.querySelector('[data-member-count]')?.textContent,
            screen: document.querySelector('#transfer-app')?.dataset.screen,
            notice: document.querySelector('[data-compose-notice]')?.textContent,
            messageIds: [...document.querySelectorAll('[data-message-id]')].map((row) => row.dataset.messageId),
            rows: [...document.querySelectorAll('[data-direction]')].map((row) => ({ messageId: row.dataset.messageId,
              transferId: row.dataset.transferId, direction: row.dataset.direction, phase: row.dataset.filePhase })),
            calls: s.calls.filter((c) => ids.includes(c.transferId)), reads: s.reads,
            frames: s.fileFrames.filter((f) => ids.includes(f.transferId)),
            diagnostics: s.diagnostics, diagnosticEvents: s.diagnosticEvents, unhandled: s.unhandled,
            unexpectedDiagnostics: s.unexpectedDiagnostics,
            heldReads: Object.keys(s.readReleases), heldSave: Object.keys(s.saveOperationReleases),
            heldBeforeSave: Object.keys(s.beforeSaveOperationReleases),
            sameProductObserver: refs?.product === s, sameRtcObserver: refs?.rtc === window.__rtc,
            sameOldPcs: refs?.pcs.every((pc, i) => pc === window.__rtc.pcs[i]),
            sameOldChannels: refs?.channels.every((dc, i) => dc === window.__rtc.channels[i]),
            pcs: window.__rtc.pcs.map((pc) => ({ connectionState: pc.connectionState })),
            channels: window.__rtc.channels.map((dc) => ({ label: dc.label, readyState: dc.readyState })) };
        };
        async function remember(page) {
          await page.evaluate(() => { window.__rootRefs = { product: window.__productSave, rtc: window.__rtc,
            pcs: [...window.__rtc.pcs], channels: [...window.__rtc.channels] }; });
        }
        async function accept(target, id) {
          await rowFor(target, id.receiverId).getByRole('button', { name: '接收文件', exact: true }).click();
        }
        async function waitFailure(id) {
          await owner.waitForFunction((id) => {
            const s = window.__productSave, call = s.calls.find((c) => c.transferId === id);
            return call?.operations.abort?.rejected === 1 && Object.values(call.operations).every((op) => op.started === op.settled)
              && ['file-cleanup', 'receive-cleanup'].every((stage) => s.diagnostics.some((d) => d.stage === stage && d.name === 'SecurityError'));
          }, id.transferId);
        }
        let heldIdentity, failedIdentity, third, history, retirement, causalProof;
        if (kind === 'bidirectional') {
          heldIdentity = await offer(owner, peer, Buffer.from([11, 23, 41]));
          await owner.evaluate((id) => { window.__productSave.holdReads[id] = true; }, heldIdentity.selectedId);
          await accept(peer, heldIdentity);
          await owner.waitForFunction((id) => window.__productSave.reads.some((r) => r.selectedId === id && r.started === 1 && r.settled === 0)
            && Boolean(window.__productSave.readReleases[id]), heldIdentity.selectedId);
          failedIdentity = await offer(peer, owner, Buffer.from([53, 71, 89]));
        } else {
          // A only receives Files in this scenario, including all new-room probes.
          heldIdentity = await offer(peer, owner, Buffer.from([31, 47, 67]));
          await owner.evaluate((id) => { window.__productSave.holdSaveOperations[`${id}:createWritable`] = true;
            window.__productSave.holdBeforeSaveOperations[`${id}:abort`] = true; }, heldIdentity.transferId);
          await accept(owner, heldIdentity);
          await owner.waitForFunction((id) => {
            const s = window.__productSave, op = s.calls.find((c) => c.transferId === id)?.operations.createWritable;
            return op?.started === 1 && op.settled === 0 && Boolean(s.saveOperationReleases[`${id}:createWritable`]);
          }, heldIdentity.transferId);
          await remember(owner);
          const peerExitAtMs = await owner.evaluate(() => Date.now()); await exit(peer);
          await owner.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6'
            && window.__rtc.pcs[0].connectionState === 'closed' && window.__rtc.channels.slice(0, 2).every((dc) => dc.readyState === 'closed'));
          retirement = { peerExitAtMs, state: await owner.evaluate(snapshot, identities.map((i) => i.transferId)) };
          assert.equal(retirement.state.calls[0].operations.createWritable.settled, 0);
          third = await pageFor('root-history-peer'); await join(third, oldRoomCode);
          failedIdentity = await offer(third, owner, Buffer.from([101, 127, 151]));
        }
        await owner.evaluate((id) => { window.__productSave.faults[id] = { write: 'QuotaExceededError', abort: 'SecurityError' }; }, failedIdentity.transferId);
        await accept(owner, failedIdentity); await waitFailure(failedIdentity);
        const failureObservedAtMs = await owner.evaluate(() => Date.now());
        if (third) {
          // Completed I/O + real ACK tasks precede C's actual membership removal.
          await barrier(third, owner); await barrier(owner, third);
          history = await owner.evaluate(snapshot, identities.map((i) => i.transferId));
          const historyExitAtMs = await owner.evaluate(() => Date.now()); await exit(third);
          await owner.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6'
            && window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
            && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
          const taskBoundaryAtMs = await owner.evaluate(() => new Promise((resolve) => {
            const channel = new MessageChannel(); channel.port1.onmessage = () => {
              channel.port1.close(); channel.port2.close(); resolve(Date.now());
            }; channel.port2.postMessage(null);
          }));
          causalProof = { directSetCountObserved: false, historyExitAtMs, taskBoundaryAtMs,
            basis: 'C I/O and cleanup diagnostics settled before real text ACK tasks. After C membership removal, a subsequent MessageChannel task follows the microtask checkpoint. releaseFiles synchronously registers C dispose; already-settled I/O/history leaves only finite Promise.allSettled -> rejection -> Set.delete/fileCleanupFailure reactions. No unresolved C I/O remains. Private Set count was not directly sampled.' };
        }
        await remember(owner); await remember(peer); if (third) await remember(third);
        const ids = identities.map((i) => i.transferId), before = await owner.evaluate(snapshot, ids);
        const peerBefore = await peer.evaluate(snapshot, ids), thirdBefore = third ? await third.evaluate(snapshot, ids) : undefined;
        const failedCall = before.calls.find((c) => c.transferId === failedIdentity.transferId), failedSink = handles.get(failedCall.sinkId);
        assert.equal(failedCall.operations.write.rejected, 1); assert.equal(failedCall.operations.abort.rejected, 1);
        assert.equal(failedSink.writtenBytes, 0); assert.ok(failedSink.handle); expectedHostFallback.add(failedCall.sinkId);
        assert.equal(before.diagnostics.filter((d) => d.stage === 'rtc-dispose').length, 0);
        const exitAtMs = await owner.evaluate(() => Date.now()); await exit(owner);
        await owner.waitForSelector('#transfer-app[data-screen=lobby]');
        const exited = await owner.evaluate(snapshot, ids);
        const newcomer = await pageFor(`root-newcomer-${kind}`);
        await owner.getByRole('button', { name: '创建房间', exact: true }).click();
        await owner.waitForSelector('#transfer-app[data-screen=chat]');
        const newRoomCode = await owner.locator('[data-action=copy-code]').textContent(); assert.notEqual(newRoomCode, oldRoomCode);
        await join(newcomer, newRoomCode);
        const joined = await owner.evaluate(snapshot, ids), newSamples = [];
        assert.deepEqual(joined.rows, []); assert.deepEqual(joined.messageIds, []);
        assert.equal(joined.notice, ''); assert.notEqual(joined.memberId, before.memberId);
        const healthy = async (phase) => {
          const bytes = Buffer.from(phase === 'before-release' ? [163, 181] : [199, 223, 241]);
          const source = kind === 'bidirectional' && phase === 'before-release' ? owner : newcomer;
          const target = source === owner ? newcomer : owner;
          const selectedId = await choose(source, bytes); await send(source); await offered(target).waitFor();
          const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
          await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
          await saved(source, target, sourceId, receiverId, bytes);
          await barrier(owner, newcomer); await barrier(newcomer, owner);
          newSamples.push({ ...report.samples.at(-1), selectedId, phase, textAckBothDirections: true });
        };
        await healthy('before-release');
        const held = await owner.evaluate(snapshot, ids);
        const assertPending = (state) => {
          assert.equal(state.diagnostics.filter((d) => d.stage === 'rtc-dispose').length, 0);
          if (kind === 'bidirectional') assert.equal(state.reads.find((r) => r.selectedId === heldIdentity.selectedId).settled, 0);
          else assert.equal(state.calls.find((c) => c.transferId === heldIdentity.transferId).operations.createWritable.settled, 0);
        };
        for (const state of [before, exited, joined, held]) assertPending(state);
        const releaseAtMs = await owner.evaluate(({ kind, id, selectedId }) => {
          const s = window.__productSave, atMs = Date.now();
          if (kind === 'bidirectional') { const release = s.readReleases[selectedId]; delete s.readReleases[selectedId]; delete s.holdReads[selectedId]; release(); }
          else { const key = `${id}:createWritable`, release = s.saveOperationReleases[key]; delete s.saveOperationReleases[key]; delete s.holdSaveOperations[key]; release(); }
          return atMs;
        }, { kind, id: heldIdentity.transferId, selectedId: heldIdentity.selectedId });
        let abortHeld, abortReleaseAtMs, hostBeforeAbort;
        if (kind === 'retired-incoming') {
          await owner.waitForFunction((id) => {
            const s = window.__productSave, call = s.calls.find((c) => c.transferId === id);
            return call?.operations.createWritable.settled === 1 && call.operations.abort?.started === 1
              && call.operations.abort.settled === 0 && Boolean(s.beforeSaveOperationReleases[`${id}:abort`]);
          }, heldIdentity.transferId);
          await barrier(newcomer, owner); await barrier(owner, newcomer);
          abortHeld = await owner.evaluate(snapshot, ids);
          hostBeforeAbort = hostState(handles.get(abortHeld.calls.find((c) => c.transferId === heldIdentity.transferId).sinkId));
          assert.equal(hostBeforeAbort.operations.abort?.started ?? 0, 0); assert.equal(hostBeforeAbort.abortCount, 0);
          assert.equal(hostBeforeAbort.handleClosed, false);
          assert.equal(abortHeld.diagnostics.filter((d) => d.stage === 'rtc-dispose').length, 0);
          abortReleaseAtMs = await owner.evaluate((id) => {
            const s = window.__productSave, key = `${id}:abort`, release = s.beforeSaveOperationReleases[key], atMs = Date.now();
            delete s.beforeSaveOperationReleases[key]; delete s.holdBeforeSaveOperations[key]; release(); return atMs;
          }, heldIdentity.transferId);
        }
        await owner.waitForFunction(() => window.__productSave.diagnostics.some((d) => d.stage === 'rtc-dispose' && d.name === 'SecurityError'));
        const settled = await owner.evaluate(snapshot, ids), rootEvent = settled.diagnosticEvents.find((d) => d.stage === 'rtc-dispose');
        assert.deepEqual(settled.rows, held.rows); assert.equal(settled.notice, held.notice);
        let heldSettledAtMs;
        if (kind === 'bidirectional') {
          const read = settled.reads.find((r) => r.selectedId === heldIdentity.selectedId);
          assert.equal(read.started, 1); assert.equal(read.settled, 1); heldSettledAtMs = read.settledAtMs;
        } else {
          const call = settled.calls.find((c) => c.transferId === heldIdentity.transferId), sink = handles.get(call.sinkId);
          for (const stage of ['picker', 'createWritable', 'abort']) { assert.equal(call.operations[stage].started, 1); assert.equal(call.operations[stage].settled, 1); }
          assert.equal(call.operations.write?.started ?? 0, 0); assert.equal(call.operations.getFile?.started ?? 0, 0);
          assert.equal(sink.abortCount, 1); assert.equal(sink.closeCount, 0); assert.equal(sink.handle, null);
          assert.ok(sink.operations.abort.startedAtMs >= abortReleaseAtMs); heldSettledAtMs = call.operations.abort.settledAtMs;
        }
        assert.ok(exitAtMs <= releaseAtMs && releaseAtMs <= heldSettledAtMs && heldSettledAtMs <= rootEvent.atMs);
        assert.equal(settled.diagnostics.filter((d) => d.stage === 'rtc-dispose').length, 1);
        assert.equal(settled.diagnostics.filter((d) => d.stage === 'dispatch-dispose').length, 0);
        await healthy('after-release');
        const final = await owner.evaluate(snapshot, ids), peerFinal = await peer.evaluate(snapshot, ids);
        const newcomerFinal = await newcomer.evaluate(snapshot, ids), thirdFinal = third ? await third.evaluate(snapshot, ids) : undefined;
        for (const state of [final, peerFinal, newcomerFinal, ...(thirdFinal ? [thirdFinal] : [])]) {
          assert.deepEqual(state.unhandled, []); assert.equal(state.unexpectedDiagnostics, 0);
          assert.ok(state.calls.every((c) => Object.values(c.operations).every((op) => op.started === op.settled)));
          assert.ok(state.diagnostics.every((d) => Object.keys(d).sort().join(',') === 'name,stage' && ['SecurityError', 'AggregateError', 'AbortError'].includes(d.name)));
          assert.equal(state.frames.filter((f) => f.atMs >= failureObservedAtMs && ['file-binary', 'file-ack', 'file-end', 'file-saved'].includes(f.type)).length, 0);
        }
        for (const key of ['sameProductObserver', 'sameRtcObserver', 'sameOldPcs', 'sameOldChannels']) assert.equal(final[key], true);
        assert.equal(final.realmId, before.realmId); assert.notEqual(final.memberId, before.memberId);
        assert.ok(before.messageIds.every((id) => !final.messageIds.includes(id))); assert.equal(final.notice, held.notice);
        assert.ok(identities.every((id) => final.rows.every((row) => row.transferId !== id.transferId
          && row.messageId !== id.sourceId && row.messageId !== id.receiverId)));
        assert.deepEqual(final.heldReads, []); assert.deepEqual(final.heldSave, []); assert.deepEqual(final.heldBeforeSave, []);
        assert.ok(final.pcs.slice(0, -1).every((pc) => pc.connectionState === 'closed')); assert.equal(final.pcs.at(-1).connectionState, 'connected');
        assert.ok(final.channels.slice(0, -2).every((dc) => dc.readyState === 'closed')); assert.ok(final.channels.slice(-2).every((dc) => dc.readyState === 'open'));
        if (kind === 'retired-incoming') {
          assert.equal(final.selectedCount, 0); assert.deepEqual(final.reads, []);
          assert.equal(final.rows.filter((r) => r.direction === 'send').length, 0);
          assert.equal(await owner.evaluate(() => window.__productSave.fileFrames.filter((f) => f.direction === 'sent'
            && ['file-offer', 'file-binary', 'file-end'].includes(f.type)).length), 0);
        } else {
          const call = peerFinal.calls.find((c) => c.transferId === heldIdentity.transferId), sink = handles.get(call.sinkId);
          assert.equal(call.operations.abort.started, 1); assert.equal(call.operations.abort.settled, 1);
          for (const stage of ['write', 'close', 'getFile']) assert.equal(call.operations[stage]?.started ?? 0, 0);
          assert.equal(sink.abortCount, 1); assert.equal(sink.closeCount, 0); assert.equal(sink.writtenBytes, 0); assert.equal(sink.handle, null);
        }
        const sinks = [];
        for (const state of [final, peerFinal]) for (const call of state.calls) {
          const sink = handles.get(call.sinkId), actual = await readFile(sink.filePath);
          sinks.push({ transferId: call.transferId, sinkId: call.sinkId, ...hostState(sink), sizeBytes: actual.length,
            sha256: hash(actual), fixtureFallbackExpected: sink === failedSink });
        }
        report.rootBarriers.push({ kind, identities, before, peerBefore, thirdBefore, retirement, history, causalProof, exited, joined, held,
          releaseAtMs, exitAtMs, failureObservedAtMs, abortHeld, hostBeforeAbort, abortReleaseAtMs, heldSettledAtMs, rootEvent,
          settled, final, peerFinal, thirdFinal, newcomerFinal, newSamples, sinks,
          dispatchObservation: { failureDiagnostics: 0, successSettlementDirectlyObserved: false,
            responsibility: kind === 'retired-incoming' ? 'No selected File, send row, source read or outbound file-offer/binary/end at A; dispatch has no File responsibility.'
              : 'A outgoing original File read is held; dispatch observes that direction. RTC error time is separately observed after release; no claim about unobserved dispatch success time.' } });
        await exit(newcomer); await exit(owner); if (kind === 'bidirectional') await exit(peer);
        await Promise.all([owner, peer, newcomer, ...(third ? [third] : [])].map((page) => page.context().close()));
      });
    }
    for (const entry of ['select', 'paste', 'drop']) {
      await check(`file entry ${entry}: original event File through explicit submit and native saved`, async () => {
        const source = await pageFor(`entry-source-${entry}`), target = await pageFor(`entry-target-${entry}`);
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const code = await source.locator('[data-action=copy-code]').textContent();
        await target.getByLabel('房间码', { exact: true }).fill(code);
        await target.getByRole('button', { name: '加入', exact: true }).click();
        await Promise.all([source, target].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
        await source.bringToFront();
        await source.evaluate(() => { window.__productSave.captureEntryFile = true; });
        let expected, mechanism, staging;
        if (entry === 'select') {
          expected = data;
          const filePath = path.join(out, 'product-entry-select.bin'); await writeFile(filePath, expected, { flag: 'wx' });
          const chooserReady = source.waitForEvent('filechooser');
          await source.getByRole('button', { name: '添加附件', exact: true }).click();
          await source.getByRole('dialog', { name: '添加附件', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
          const chooser = await chooserReady; await chooser.setFiles(filePath);
          mechanism = 'Product attach click -> Playwright intercepted filechooser.setFiles(owned host path); no OS dialog interaction.';
        } else if (entry === 'paste') {
          // A valid small PNG; Chromium may re-encode it on the clipboard.
          const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
          await source.context().grantPermissions(['clipboard-read', 'clipboard-write']);
          staging = await source.evaluate(async (bytes) => {
            try {
              await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })]);
              return { asyncClipboardWrite: true, inputSizeBytes: bytes.length, secureContext: isSecureContext };
            } catch (error) { return { asyncClipboardWrite: false, errorName: error.name, secureContext: isSecureContext }; }
          }, [...png]);
          staging.inputSha256 = hash(png); staging.inputType = 'image/png';
          assert.equal(staging.asyncClipboardWrite, true, `Clipboard PNG write: ${staging.errorName ?? 'supported'}`);
          await source.getByLabel('输入消息').focus(); await source.keyboard.press('Control+V');
          mechanism = 'Headless Chromium Async Clipboard PNG -> actual Control+V -> browser paste File; no desktop file-manager copy or physical OS clipboard claim.';
        } else {
          expected = data.subarray(0, 16356 + 5);
          const filePath = path.join(out, 'product-entry-drop.bin'); await writeFile(filePath, expected, { flag: 'wx' });
          const session = await source.context().newCDPSession(source);
          try {
            const box = await source.getByLabel('输入消息').boundingBox(); assert.ok(box);
            const params = { x: box.x + box.width / 2, y: box.y + box.height / 2,
              data: { items: [], files: [filePath], dragOperationsMask: 1 } };
            await session.send('Input.dispatchDragEvent', { type: 'dragEnter', ...params });
            await source.locator('[data-drop-overlay]').waitFor();
            await session.send('Input.dispatchDragEvent', { type: 'dragOver', ...params });
            await session.send('Input.dispatchDragEvent', { type: 'drop', ...params });
          } finally { await session.detach(); }
          await source.locator('[data-drop-overlay]').waitFor({ state: 'detached' });
          mechanism = 'CDP Input.dispatchDragEvent dragEnter/dragOver/drop with owned host path; browser protocol injection, no OS file-manager gesture.';
        }
        await source.waitForFunction(() => window.__productSave.entries.length === 1 && Boolean(window.__productSave.entryFile)
          && document.querySelectorAll('[data-remove-file]').length === 1);
        // This separate observation read establishes the actual event File's
        // bytes, including clipboard normalization. It does not use slice().
        const eventBytes = Buffer.from(await source.evaluate(async () => {
          const s = window.__productSave, bytes = Array.from(new Uint8Array(await s.entryFile.arrayBuffer()));
          s.captureEntryFile = false; delete s.entryFile; return bytes;
        }));
        if (expected) assert.deepEqual(eventBytes, expected); else expected = eventBytes;
        await barrier(target, source); // A real native ACK/task barrier before submit.
        const before = await source.evaluate(() => ({ entries: window.__productSave.entries, reads: window.__productSave.reads,
          frames: window.__productSave.fileFrames, calls: window.__productSave.calls.length,
          pending: document.querySelectorAll('[data-remove-file]').length,
          inputCleared: document.querySelector('input[type=file]').value === '',
          temporaryFileReleased: !window.__productSave.entryFile && !window.__productSave.captureEntryFile }));
        assert.equal(before.entries.length, 1); assert.equal(before.entries[0].entry, entry);
        assert.equal(before.entries[0].selectedId, 1); assert.equal(before.entries[0].sizeBytes, expected.length);
        if (entry === 'paste') assert.equal(before.entries[0].type, 'image/png');
        assert.equal(before.entries[0].trusted, true); assert.ok(expected.length > 0);
        assert.deepEqual(before.reads, []); assert.deepEqual(before.frames, []); assert.equal(before.calls, 0);
        assert.equal(before.pending, 1); assert.ok(before.inputCleared && before.temporaryFileReleased);
        assert.equal(await target.locator('[data-direction=receive]').count(), 0);
        await send(source); await offered(target).waitFor();
        assert.equal(await source.locator('[data-remove-file]').count(), 0);
        const sourceId = await outgoing(source).getAttribute('data-message-id'), receiverId = await offered(target).getAttribute('data-message-id');
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await saved(source, target, sourceId, receiverId, expected);
        const sample = report.samples.at(-1);
        const reads = await source.evaluate(() => window.__productSave.reads);
        assert.deepEqual(reads.map(({ selectedId, start, end, started, settled, rejected }) => ({ selectedId, start, end, started, settled, rejected })),
          sample.chunks.map(({ offsetBytes, payloadBytes }) => ({ selectedId: 1, start: offsetBytes, end: offsetBytes + payloadBytes, started: 1, settled: 1, rejected: 0 })));
        await barrier(source, target);
        assert.equal((await offers(source)).length, 1);
        assert.equal(await source.evaluate(() => window.__productSave.reads.length), reads.length);
        assert.equal(await target.evaluate(() => window.__productSave.calls.length), 1);
        report.entries.push({ entry, mechanism, staging, event: before.entries[0], sourceId, receiverId, transferId: sample.transferId,
          sizeBytes: expected.length, eventFileSha256: hash(eventBytes), hostSha256: sample.sha256, selectedId: 1, reads,
          observationRead: 'One separate arrayBuffer read of the exact event File before submit, never slice; released before product submit.',
          originalFileIdentity: 'Every production File.slice receiver resolves to the same event-registered WeakMap ID.',
          before, submittedDraftConsumed: true, noAutomaticResendAfterNativeTextAck: true });
        await exit(target); await exit(source);
        await Promise.all([source, target].map((page) => page.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
          && window.__rtc.channels.every((dc) => dc.readyState === 'closed'))));
        await Promise.all([source, target].map((page) => page.context().close()));
      });
    }
    report.narrowScreen = { controls: [], combinations: [], preflights: [], factories: [], states: [],
      boundary: 'Actual File/native RTC at emulated viewports, injected picker/handle and explicit write/abort gates. No physical mobile/native picker claim. Historical warningVisible remains text presence.' };
    for (const theme of ['dark', 'light']) for (const width of [320, 390]) for (const abortFails of [false, true]) {
      const label = `${theme}-${width}-${abortFails ? 'abort-failed' : 'abort-complete'}`;
      await check(`narrow file UI: ${label}`, async () => {
        const options = { width, height: 844, theme };
        const source = await pageFor(`narrow-source-${label}`, options), good = await pageFor(`narrow-good-${label}`, options), target = await pageFor(`narrow-target-${label}`, options);
        for (const page of [source, good, target]) assert.deepEqual(await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, width: innerWidth, height: innerHeight })), { theme, width, height: 844 });
        if (!report.narrowScreen.controls.length) await visibilityControls(target);
        await source.getByRole('button', { name: '创建房间', exact: true }).click(); await source.waitForSelector('#transfer-app[data-screen=chat]');
        const code = await source.locator('[data-action=copy-code]').textContent();
        for (const page of [good, target]) {
          await page.getByLabel('房间码', { exact: true }).fill(code); await page.getByRole('button', { name: '加入', exact: true }).click();
        }
        await connected([source, good, target]);
        const longMemberName = '窄屏同名成员标签用于实际边界检查' ;
        for (const page of [source, good, target]) {
          await page.getByRole('button', { name: /^成员，/ }).click(); await page.getByRole('button', { name: '修改我的昵称' }).click();
          await page.getByLabel('我的昵称', { exact: true }).fill(longMemberName); await page.getByRole('button', { name: '保存', exact: true }).click();
          await page.waitForFunction((name) => window.__productSave.members.find((m) => m.memberId === window.__productSave.selfId)?.displayName === name, longMemberName);
          await page.getByRole('button', { name: '关闭成员', exact: true }).click();
        }
        for (const page of [source, good, target]) await page.waitForFunction((name) => window.__productSave.members.every((m) => m.displayName === name), longMemberName);
        const bytes = Buffer.alloc(16356 * 2 + 7, 41), fileName = `${'长文件名称边界-English-🌏-'.repeat(7)}.bin`;
        await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: fileName, mimeType: 'application/octet-stream', buffer: bytes });
        await send(source); await Promise.all([good, target].map((page) => offered(page).waitFor()));
        const sourceId = await outgoing(source).getAttribute('data-message-id'), goodId = await offered(good).getAttribute('data-message-id');
        const receiverId = await offered(target).getAttribute('data-message-id'), transferId = await offered(target).getAttribute('data-transfer-id');
        await rowFor(source, sourceId).locator('summary').click();
        const offeredState = await narrowSnapshot(target, receiverId, `${label}-offered`);
        assert.deepEqual(offeredState.buttons.map(({ action, disabled }) => ({ action, disabled })), [{ action: 'accept-file', disabled: false }, { action: 'reject-file', disabled: false }]);
        await visibleWarning(good, goodId, `${label}-good`);
        await offered(good).getByRole('button', { name: '接收文件', exact: true }).click();
        await saved(source, good, sourceId, goodId, bytes, false); report.samples.at(-1).s082NarrowOnly = true;
        const goodTransferId = await rowFor(good, goodId).getAttribute('data-transfer-id');
        await assertVisibleFactory(good, goodTransferId);
        const goodCounts = await targetCounts(good);
        const mixed = await narrowSnapshot(source, sourceId, `${label}-mixed-offered`);
        assert.equal(mixed.summary, '接收详情 · 1/2 完成'); assert.equal(mixed.detailsOpen, true);
        await target.evaluate(({ transferId, abortFails }) => {
          const s = window.__productSave; s.holdWrites[transferId] = true; s.holdBeforeSaveOperations[`${transferId}:abort`] = true;
          if (abortFails) s.faults[transferId] = { abort: 'SecurityError' };
        }, { transferId, abortFails });
        await visibleWarning(target, receiverId, `${label}-target`);
        await offered(target).getByRole('button', { name: '接收文件', exact: true }).click();
        await target.waitForFunction((id) => Boolean(window.__productSave.writeReleases[id]), transferId);
        await assertVisibleFactory(target, transferId);
        await rowFor(target, receiverId).getByRole('button', { name: '取消传输', exact: true }).click();
        await waitPhase(source, sourceId, 'failed');
        const pending = await narrowSnapshot(target, receiverId, `${label}-cleanup-pending`);
        assert.match(pending.hint, /正在清理传输资源/); assert.deepEqual(pending.buttons.map(({ action, disabled }) => ({ action, disabled })), [{ action: 'close-file', disabled: false }]);
        const sourcePending = await narrowSnapshot(source, sourceId, `${label}-mixed-pending`);
        assert.equal(sourcePending.summary, '接收详情 · 1/2 完成'); assert.equal(sourcePending.detailsOpen, true);
        assert.ok(sourcePending.buttons.some((b) => b.action === 'retry-file' && !b.disabled));
        await target.evaluate((id) => { const s = window.__productSave, release = s.writeReleases[id]; delete s.holdWrites[id]; delete s.writeReleases[id]; release(); }, transferId);
        await target.waitForFunction((id) => Boolean(window.__productSave.beforeSaveOperationReleases[`${id}:abort`]), transferId);
        await target.evaluate((id) => { const s = window.__productSave, key = `${id}:abort`, release = s.beforeSaveOperationReleases[key]; delete s.holdBeforeSaveOperations[key]; delete s.beforeSaveOperationReleases[key]; release(); }, transferId);
        await target.waitForFunction(({ id, abortFails }) => {
          const hint = document.querySelector(`[data-message-id="${id}"] [data-file-hint]`)?.textContent;
          return abortFails ? hint?.includes('清理失败') : !hint?.includes('正在清理');
        }, { id: receiverId, abortFails });
        const settled = await narrowSnapshot(target, receiverId, `${label}-cleanup-settled`);
        if (abortFails) assert.match(settled.hint, /清理失败，请退出房间后重试/);
        assert.equal(settled.phase, 'cancelled');
        assert.deepEqual(await targetCounts(good), goodCounts);
        const call = await target.evaluate((id) => window.__productSave.calls.find((c) => c.transferId === id), transferId), sink = handles.get(call.sinkId);
        assert.equal(sink.closeCount, 0);
        if (abortFails) { expectedHostFallback.add(call.sinkId); assert.equal(sink.abortCount, 0); }
        else { assert.equal(sink.abortCount, 1); assert.equal(sink.handle, null); }
        report.narrowScreen.combinations.push({ theme, width, height: 844, abortFails, sourceId, receiverId, transferId, goodTransferId,
          sinkId: call.sinkId, fileNameCharacters: Array.from(fileName).length, memberNameCharacters: Array.from(longMemberName).length,
          savedCount: 1, total: 2, goodTargetUnchanged: true, host: hostState(sink) });
        await rowFor(target, receiverId).getByRole('button', { name: '关闭文件', exact: true }).click();
        assert.equal(await rowFor(target, receiverId).count(), 0);
        for (const page of [target, good, source]) {
          await page.getByRole('button', { name: '更多', exact: true }).click();
          await page.getByRole('dialog', { name: '更多操作' }).getByRole('button', { name: '退出房间', exact: true }).click();
        }
        for (const page of [target, good, source]) await page.context().close();
      });
    }
    assert.deepEqual([...handles].filter(([, sink]) => sink.handle).map(([id]) => id), [...expectedHostFallback]);
    assert.deepEqual(errors, []); report.passed = true; return report;
  } catch (error) {
    report.passed = false; report.failure = { stage, name: error.name,
      assertionLine: Number(error.stack?.match(/transfer-file-product-browser\.mjs:(\d+)/)?.[1]) || undefined };
    report.failureObservations = await Promise.all(pages.filter((page) => !page.isClosed()).map((page) => page.evaluate(() => ({
      screen: document.querySelector('#transfer-app')?.dataset.screen, connection: document.querySelector('#transfer-app')?.dataset.connection,
      memberCount: document.querySelector('[data-member-count]')?.textContent,
      pcs: window.__rtc.pcs.map((pc) => ({ connection: pc.connectionState, ice: pc.iceConnectionState, signaling: pc.signalingState })),
      channels: window.__rtc.channels.map((dc) => ({ label: dc.label, readyState: dc.readyState })),
      sockets: window.__rtc.sockets.map((ws) => ({ readyState: ws.readyState })),
      roomEvents: window.__productSave.roomEvents, observedAtMs: Date.now(),
    })).catch(() => ({ observationUnavailable: true }))));
    throw new Error(`File product verification failed at ${stage} (${error.name})`);
  } finally {
    report.roomRequests = roomRequests;
    report.traffic = [];
    for (const page of pages) if (!page.isClosed()) report.traffic.push(await page.evaluate(() => ({
      frames: window.__rtc.frames, fileFrames: window.__productSave.fileFrames, reads: window.__productSave.reads, calls: window.__productSave.calls, channelCount: window.__rtc.channels.length,
    })).catch(() => ({ observationUnavailable: true })));
    await Promise.allSettled(contexts.map((context) => context.close()));
    report.hostFallback = [];
    for (const [sinkId, sink] of handles) if (sink.handle) {
      await sink.handle.close(); sink.handle = null; report.hostFallback.push({ sinkId, closedByTestFinally: true });
    }
    await browser.close();
    await writeFile(path.join(out, 'file-product-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
}
