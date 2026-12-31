import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export async function openProductFileChooser(page) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: '添加附件', exact: true }).click(),
  ]);
  assert.equal(chooser.isMultiple(), true);
  assert.equal(await chooser.element().getAttribute('data-file-input'), 'file');
  assert.equal(await page.locator('.transfer-attachment-dialog').count(), 0);
  return chooser;
}

// A local unconfigured TURN service can still require a warning after a successful send.
export async function assertNoSubmitNotice(read) {
  const state = await read(() => ({
    notice: document.querySelector('[data-compose-notice]').textContent,
    hidden: document.querySelector('[data-notice-panel]').hidden,
    turnHidden: document.querySelector('[data-turn-protection]').hidden,
  }));
  assert.equal(state.notice, '');
  assert.equal(state.hidden, state.turnHidden);
}

// Read-only page sampling must not grant transient user activation.
export async function createReadOnlyProductEvaluator(context, page) {
  const session = await context.newCDPSession(page);
  return async (fn, argument = null) => {
    const result = await session.send('Runtime.evaluate', {
      expression: `(${fn.toString()})(${JSON.stringify(argument)})`, returnByValue: true, awaitPromise: true, userGesture: false,
    });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
}
// Functional evidence captures the actual painted viewport, as in the existing
// product-browser helper. Remote font completion is observed, not fabricated.
export async function captureProductViewport({ page, path: file, evaluate, captures }) {
  const session = await page.context().newCDPSession(page);
  const read = evaluate ?? (async fn => {
    const r = await session.send('Runtime.evaluate', { expression: `(${fn.toString()})()`, returnByValue: true, awaitPromise: true, userGesture: false });
    assert.equal(r.exceptionDetails, undefined); return r.result.value;
  });
  const inspect = () => read(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio,
    visual: { width: visualViewport?.width ?? innerWidth, height: visualViewport?.height ?? innerHeight, scale: visualViewport?.scale ?? 1 },
    pageWidth: document.documentElement.scrollWidth, pageHeight: document.documentElement.scrollHeight,
    fonts: { status: document.fonts.status, loading: Array.from(document.fonts).filter(f => f.status === 'loading').map(f => ({ family: f.family, weight: f.weight })) } }));
  let timer;
  try {
    await read(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const before = await inspect();
    assert.ok(before.pageWidth <= before.width && before.pageHeight <= before.height, 'viewport covers product page shell');
    const capture = await Promise.race([
      session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Current viewport capture timed out')), 20000); }),
    ]);
    const png = Buffer.from(capture.data, 'base64'), dimensions = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    // Browser zoom can leave a fractional CSS viewport while innerHeight is
    // truncated. The rendered surface still includes that final device pixel.
    assert.equal(dimensions.width, Math.round(before.visual.width * before.scale * before.visual.scale));
    assert.equal(dimensions.height, Math.round(before.visual.height * before.scale * before.visual.scale));
    const after = await inspect();
    assert.equal(after.width, before.width); assert.equal(after.height, before.height);
    assert.deepEqual(after.visual, before.visual);
    assert.ok(after.pageWidth <= after.width && after.pageHeight <= after.height);
    await writeFile(file, png);
    const evidence = { file, method: 'CDP actual rendered viewport after two animation frames; font status recorded separately', before, after, png: dimensions };
    captures?.push(evidence); return evidence;
  } finally { clearTimeout(timer); await session.detach(); }
}
export async function waitForProductObservation(predicate, label, timeoutMs = 30000) {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) { const value = await predicate(); if (value) return value; await sleep(100); }
  throw new Error('Product queue timed out: ' + label);
}
export function observeProductInputsAndText() {
  window.__queueInputs = []; window.__queueText = [];
  window.__queueReadActivity = [];
  document.addEventListener('pointermove', event => window.__queueReadActivity.push({ type: event.type, pointerType: event.pointerType,
    trusted: event.isTrusted, at: performance.now(), visible: document.visibilityState, focused: document.hasFocus() }), true);
  for (const type of ['pointerdown', 'pointerup', 'keydown', 'click']) document.addEventListener(type, event => {
    window.__queueInputs.push({ type, trusted: event.isTrusted, at: performance.now(), active: navigator.userActivation.isActive,
      action: event.target?.closest?.('[data-action]')?.dataset.action,
      key: event.key, code: event.code, repeat: event.repeat,
      target: { tag: event.target?.tagName, id: event.target?.id, label: event.target?.getAttribute?.('aria-label') },
      valueLength: typeof event.target?.value === 'string' ? event.target.value.length : undefined });
  }, true);
  const PC = window.RTCPeerConnection;
  const watch = channel => {
    if (channel.label !== 'transfer-text-v1') return;
    const channelId = window.__downloadProbe.channels.indexOf(channel);
    const record = (data, direction) => { if (typeof data === 'string') window.__queueText.push({ ...JSON.parse(data), channelId, direction }); };
    const send = channel.send;
    channel.send = function(data) { const result = Reflect.apply(send, this, [data]); record(data, 'sent'); return result; };
    channel.addEventListener('message', event => record(event.data, 'received'));
  };
  window.RTCPeerConnection = class extends PC {
    constructor(...args) { super(...args); this.addEventListener('datachannel', event => watch(event.channel)); }
    createDataChannel(...args) { const channel = super.createDataChannel(...args); watch(channel); return channel; }
  };
}

export function observeProductFiles() {
  const ids = new WeakMap(); let nextId = 0;
  const identity = file => { if (!ids.has(file)) ids.set(file, ++nextId); return ids.get(file); };
  const describe = file => ({ identity: identity(file), name: file.name, size: file.size, type: file.type });
  const state = window.__batchFiles = { changes: [], events: [], reads: [], describe };
  for (const type of ['change', 'paste', 'dragenter', 'dragover', 'drop']) document.addEventListener(type, event => {
    const files = event.type === 'change' ? event.target instanceof HTMLInputElement && event.target.type === 'file' && event.target.files
      : event.clipboardData?.files ?? event.dataTransfer?.files;
    if (!files) return;
    const input = { type, trusted: event.isTrusted, active: navigator.userActivation.isActive, at: performance.now(),
      target: event.target.tagName, files: Array.from(files, describe) };
    state.events.push(input);
    if (type === 'change') state.changes.push(input);
  }, true);
  for (const method of ['slice', 'arrayBuffer', 'stream']) {
    const original = File.prototype[method];
    File.prototype[method] = function(...args) {
      state.reads.push({ method, ...describe(this) });
      return Reflect.apply(original, this, args);
    };
  }
}

// Synthetic paste/drop exercise the page's event handlers, not an OS clipboard
// or a physical drag. Keep these explicit mutations separate from read sampling.
export async function dispatchProductFileInput({ context, page, files, entry, overlayScreenshot, fileNames }) {
  assert.ok(['paste', 'drop'].includes(entry));
  if (fileNames) assert.ok(fileNames.length === files.length && fileNames.every(name => typeof name === 'string'));
  const data = await Promise.all(files.map(async (file, index) => ({ name: fileNames?.[index] ?? path.basename(file),
    base64: (await readFile(file)).toString('base64'), type: 'application/octet-stream' })));
  const session = await context.newCDPSession(page);
  let objectId;
  try {
    const created = await session.send('Runtime.evaluate', {
      expression: `(${function(data) {
        const transfer = new DataTransfer();
        for (const file of data) transfer.items.add(new File([Uint8Array.from(atob(file.base64), c => c.charCodeAt(0))], file.name, { type: file.type }));
        return transfer;
      }.toString()})(${JSON.stringify(data)})`, returnByValue: false, userGesture: false,
    });
    assert.equal(created.exceptionDetails, undefined); objectId = created.result.objectId; assert.ok(objectId);
    const dispatch = async type => {
      const result = await session.send('Runtime.callFunctionOn', { objectId, arguments: [{ value: type }], returnByValue: true, userGesture: false,
        functionDeclaration: function(type) {
          const target = document.querySelector(type === 'paste' ? '#transfer-app textarea' : '#transfer-app .transfer-chat');
          const event = type === 'paste' ? new ClipboardEvent(type, { clipboardData: this, bubbles: true, cancelable: true })
            : new DragEvent(type, { dataTransfer: this, bubbles: true, cancelable: true });
          target.dispatchEvent(event);
          return { type, trusted: event.isTrusted, defaultPrevented: event.defaultPrevented,
            overlay: Boolean(document.querySelector('[data-drop-overlay]')), files: Array.from(this.files, window.__batchFiles.describe) };
        }.toString() });
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
      const event = result.result.value; assert.equal(event.trusted, false); assert.equal(event.defaultPrevented, true); return event;
    };
    const events = []; let overlayCapture;
    if (entry === 'drop') {
      events.push(await dispatch('dragenter'), await dispatch('dragover'));
      assert.ok(events.every(event => event.overlay));
      await page.locator('[data-drop-overlay]').waitFor({ state: 'visible' });
      overlayCapture = await captureProductViewport({ page, path: overlayScreenshot });
      const label = await session.send('Runtime.evaluate', { userGesture: false, returnByValue: true,
        expression: `(() => {
          const overlay = document.querySelector('[data-drop-overlay]');
          const range = document.createRange(); range.selectNodeContents(overlay);
          const box = overlay.getBoundingClientRect(), lines = [...range.getClientRects()];
          return { text: overlay.innerText, lines: lines.length, visible: lines.every(r => r.width > 0 && r.height > 0
            && r.left >= Math.max(0, box.left) && r.right <= Math.min(innerWidth, box.right)
            && r.top >= Math.max(0, box.top) && r.bottom <= Math.min(innerHeight, box.bottom)) };
        })()` });
      overlayCapture.label = label.result.value;
      assert.equal(overlayCapture.label.text, '松开添加到草稿，点击发送后通知对方');
      assert.ok(overlayCapture.label.lines && overlayCapture.label.visible);
    }
    events.push(await dispatch(entry)); assert.equal(events.at(-1).overlay, false);
    return { method: 'test API DataTransfer with original physical fixture bytes', userGesture: false,
      ...(fileNames ? { metadataOverride: { fileNames } } : {}), ...(overlayCapture ? { overlayCapture } : {}), events };
  } finally {
    if (objectId) await session.send('Runtime.releaseObject', { objectId });
    await session.detach();
  }
}
