import assert from 'node:assert/strict';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { observeFileProductReads } from './transfer-file-product-observer.mjs';

// Additional platform counters for the text regressions. All operations still
// call the original platform methods; the existing File.type fault is separate.
function observeDraftPlatform() {
  const state = window.__draftPlatform = { selectedFiles: [], reservations: [], streams: 0, writers: 0, objectUrls: 0, streamReads: 0, workerRegistrations: 0 };
  document.addEventListener('change', event => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'file') state.selectedFiles = [...event.target.files];
  }, true);
  const Stream = window.TransformStream;
  window.TransformStream = class extends Stream { constructor(...args) { super(...args); state.streams++; } };
  for (const [target, method, counter] of [[WritableStream.prototype, 'getWriter', 'writers'],
    [URL, 'createObjectURL', 'objectUrls'], [File.prototype, 'stream', 'streamReads'],
    [ServiceWorkerContainer.prototype, 'register', 'workerRegistrations']]) {
    const original = target[method];
    target[method] = function(...args) { state[counter]++; return Reflect.apply(original, this, args); };
  }
}
export const fileDraftAdmissionObserverScript = `(${observeProduct})(); (${observeFileProductReads})(); (${observeDraftPlatform})();`;

export async function observeFileAdmissionReservations(page) {
  await page.evaluate(() => {
    const reserve = window.__catalogResources.reserve;
    window.__catalogResources.reserve = function(bytes) {
      const result = Reflect.apply(reserve, this, [bytes]);
      window.__draftPlatform.reservations.push({ bytes, granted: Boolean(result) });
      return result;
    };
  });
}

// Preserve the actual selected File, source identity and sender result. This
// observes submit without replacing the original admission implementation.
export async function captureFileDraftAdmission(page) {
  await page.waitForFunction(() => {
    const owner = window.__catalogOwner();
    return owner.view.members.filter(member => member.id !== owner.view.selfId && owner.rtc.files.ready(member.id)).length === 5;
  });
  const initial = await page.evaluate(() => {
    const owner = window.__catalogOwner(), entries = owner.fileDraft.entries();
    if (entries.length !== 1 || window.__draftAdmission) throw new Error('Expected one fresh file draft');
    const [{ sourceId, file }] = entries, sender = owner.fileSender;
    const state = window.__draftAdmission = { sourceId, file, input: document.querySelector('textarea'),
      row: document.querySelector('[data-pending-files] li'), calls: [], selectedFileMatches: file === window.__draftPlatform.selectedFiles[0] };
    const submit = sender.submit;
    sender.submit = function(entries, memberIds) {
      const reads = window.__fileOfferFixture.blockedOffers;
      const sameEntry = entries.length === 1 && entries[0].sourceId === sourceId && entries[0].file === file;
      const result = Reflect.apply(submit, this, [entries, memberIds]);
      state.calls.push({ sourceId, sameEntry, memberIds: [...memberIds],
        readyIds: memberIds.filter(id => owner.rtc.files.ready(id)),
        metadataGetterThrows: window.__fileOfferFixture.blockedOffers - reads,
        admitted: [...result.admitted], retained: result.retained.map(entry => ({ ...entry })),
        senderOwnsSource: Boolean(sender.get(sourceId)) });
      return result;
    };
    return { sourceId, selectedFileMatches: state.selectedFileMatches,
      domSourceId: state.row.querySelector('[data-remove-file]').dataset.removeFile };
  });
  assert.equal(initial.selectedFileMatches, true);
  assert.equal(initial.domSourceId, initial.sourceId);
  return initial;
}

export async function assertFileDraftRetained(page, submissions) {
  const result = await page.evaluate(() => {
    const owner = window.__catalogOwner(), state = window.__draftAdmission, entries = owner.fileDraft.entries();
    const row = document.querySelector('[data-pending-files] li');
    return { sourceId: state.sourceId, selectedFileMatches: state.selectedFileMatches, draftCount: entries.length,
      sameFile: entries[0]?.file === state.file, sameSourceId: entries[0]?.sourceId === state.sourceId,
      sameInput: document.querySelector('textarea') === state.input,
      sameDraftRow: row === state.row, domSourceId: row?.querySelector('[data-remove-file]')?.dataset.removeFile,
      senderOwnsSource: Boolean(owner.fileSender.get(state.sourceId)), controllerHasSource: owner.fileSources.has(state.sourceId),
      calls: state.calls, notice: document.querySelector('[data-notice-source="file-submit"]')?.textContent };
  });
  assert.equal(result.draftCount, 1);
  for (const key of ['selectedFileMatches', 'sameFile', 'sameSourceId', 'sameInput']) assert.equal(result[key], true, key);
  assert.equal(result.domSourceId, result.sourceId);
  assert.equal(result.senderOwnsSource, false); assert.equal(result.controllerHasSource, false);
  if (submissions !== undefined) assert.equal(result.calls.length, submissions);
  assert.ok(result.calls.length > 0);
  for (const call of result.calls) {
    assert.equal(call.sameEntry, true); assert.equal(call.sourceId, result.sourceId);
    assert.equal(call.metadataGetterThrows, 1); assert.equal(call.senderOwnsSource, false);
    assert.equal(call.memberIds.length, 5); assert.equal(call.readyIds.length, 5);
    assert.deepEqual(call.admitted, []);
    assert.deepEqual(call.retained, [{ sourceId: result.sourceId, reason: 'metadata', errorName: 'OperationError' }]);
  }
  assert.equal(result.notice, '部分附件尚未提交，已保留，请检查文件信息或连接后重试');
  return result;
}

export async function assertNoFileAdmissionResources(pages) {
  const snapshots = await Promise.all(pages.map(page => page.evaluate(() => {
    const owner = window.__catalogOwner(), probe = window.__downloadProbe, platform = window.__draftPlatform;
    return { selfId: window.__mesh.selfId, counters: { ...window.__catalogCounters },
      frames: probe.frames, transfers: probe.transfers, binaryBytes: probe.binaryBytes, downloads: probe.downloads,
      pickerCalls: probe.pickerCalls, protecting: probe.beforeUnload.size,
      streams: platform.streams, writers: platform.writers, objectUrls: platform.objectUrls,
      streamReads: platform.streamReads, workerRegistrations: platform.workerRegistrations,
      sources: owner.fileSources.size, received: owner.fileReceiver.records().length,
      fileActivity: owner.fileActivity.size, requestActivity: owner.requestActivity.size,
      reservations: platform.reservations, readyPeers: owner.view.members.filter(member => member.id !== owner.view.selfId && owner.rtc.files.ready(member.id)).length,
      reservedBytes: window.__catalogResources.usedBytes, iframes: document.querySelectorAll('iframe').length,
      fileRows: owner.view.messages.filter(message => message.file).length };
  })));
  for (const state of snapshots) {
    assert.deepEqual(state.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
    assert.ok(state.frames.every(frame => frame.type === 'file-hello'), 'Only the real file handshake is allowed');
    assert.deepEqual(state.transfers, {}); assert.deepEqual(state.downloads, []);
    // file-session reserves 32 KiB per open peer for control traffic before any
    // user source exists. Keep this distinct from content/payload allocations.
    assert.equal(state.readyPeers, 5);
    assert.ok(state.reservations.length >= 5 && state.reservations.every(item => item.bytes === 32768 && item.granted));
    assert.equal(state.reservedBytes, state.readyPeers * 32768);
    for (const key of ['binaryBytes', 'pickerCalls', 'protecting', 'streams', 'writers', 'objectUrls', 'streamReads',
      'workerRegistrations', 'sources', 'received', 'fileActivity', 'requestActivity', 'iframes', 'fileRows']) assert.equal(state[key], 0, key);
  }
  return snapshots;
}
