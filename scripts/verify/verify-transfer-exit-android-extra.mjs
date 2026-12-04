import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { startAndroidVerificationProcess as start } from './android-verification-process.mjs';
import { observeAndroidRoomExit } from './transfer-android-observer.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { observeRoomOwners, assertReleasedOwners, readCurrentRoom } from './transfer-file-queue-room-product-browser.mjs';
import { observeOriginalConsumption } from './transfer-file-queue-generation-product-browser.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { observeCancellationWriter } from './transfer-file-queue-cancellation-product-browser.mjs';
import { observeChannelWriter } from './transfer-file-channel-observer.mjs';
import { observeCleanupOperations } from './transfer-file-queue-cleanup-product-browser.mjs';
import { failNextWrite } from './transfer-file-catalog-product-failure-ui.mjs';

const modes = ['file-draft', 'sender-writing', 'double-error', 'reentry-late'];
const exec = promisify(execFile);
const serial = process.env.ANDROID_SERIAL || '3a8ed65';
const nativePicker = process.env.TRANSFER_ANDROID_NATIVE_PICKER === '1';
const adb = async (...args) => (await exec('adb', ['-s', serial, ...args], { timeout: 25000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();

function readState() {
  const owner = window.__catalogOwner();
  return { screen: owner.view.screen, member: owner.view.selfId, room: owner.view.roomCode, epoch: performance.timeOrigin,
    records: owner.fileReceiver?.records() ?? [], sources: Array.from(owner.fileSources.keys(), id => owner.fileSender?.get(id)),
    bytes: window.__catalogResources.usedBytes, slots: window.__catalogSlots?.() ?? [],
    protecting: window.__downloadProbe.beforeUnload.size, frames: window.__downloadProbe.frames,
    downloads: window.__downloadProbe.downloads, counters: window.__catalogCounters,
    draft: { text: document.querySelector('textarea')?.value ?? '', files: owner.fileDraft.entries().length },
    fileInputs: Array.from(document.querySelectorAll('[data-file-input]'), input => input.files.length),
    sourceReads: window.__extraSourceReads ?? [], sealed: owner.fileCleanupFailed, exit: window.__androidExit };
}

function observeAndroidSourceReads() {
  const slice = File.prototype.slice, reads = window.__extraSourceReads = [];
  File.prototype.slice = function(...args) {
    const entry = { name: this.name, fileSize: this.size, lastModified: this.lastModified, range: args, atMs: performance.now() };
    reads.push(entry);
    try {
      const blob = Reflect.apply(slice, this, args), arrayBuffer = blob.arrayBuffer;
      blob.arrayBuffer = function(...args) {
        const promise = Reflect.apply(arrayBuffer, this, args);
        void promise.then(buffer => { entry.result = { sizeBytes: buffer.byteLength }; }, error => {
          entry.error = { name: error.name, message: error.message, code: error.code };
        });
        return promise;
      };
      return blob;
    } catch (error) { entry.error = { name: error.name, message: error.message, code: error.code }; throw error; }
  };
}

// This connection only intercepts the chooser opened by an actual ADB tap.
// Its files are real device paths; selecting them through CDP is recorded as
// automation and is not an Android DocumentsUI acceptance result.
async function connectChooser(out) {
  const report = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'));
  const targets = await fetch('http://127.0.0.1:' + report.ports.forward + '/json/list').then(r => r.json());
  const target = targets.find(t => t.id === report.target.id && t.url === report.androidUrl);
  assert.ok(target?.webSocketDebuggerUrl, 'Only attach to the driver-owned Android task page');
  const socket = new WebSocket(target.webSocketDebuggerUrl), pending = new Map(), events = [];
  let sequence = 0;
  socket.on('message', raw => {
    const message = JSON.parse(raw);
    if (message.method === 'Page.fileChooserOpened') events.push(message.params);
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    message.error ? item.reject(Error(message.error.message)) : item.resolve(message.result);
  });
  socket.on('close', () => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error('Chooser transport closed')); }
    pending.clear();
  });
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: ' + method)); }, 20000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  try {
    await send('Page.enable');
    await send('Page.setInterceptFileChooserDialog', { enabled: true });
  } catch (error) { socket.close(); throw error; }
  return { send, events, async close() {
    try { await send('Page.setInterceptFileChooserDialog', { enabled: false }); }
    finally { socket.close(); }
  } };
}

async function scenario({ mode, out, report }) {
  await mkdir(out, { recursive: true });
  const stateRoot = await mkdtemp(join(tmpdir(), 'transfer-android-extra-'));
  const readyPath = join(out, 'ready.json');
  const result = { mode, checks: [], cleanup: {}, boundary: 'Physical Android ADB taps; local Pages/DO/native RTC/default SW. Explicit writer fault/settlement gates and original consumed-callback replay. '
    + (nativePicker ? 'File selection waits for the actual Android system picker; trusted change and original File reads are observed.'
      : 'File input uses a trusted ADB button followed by CDP selection of actual device files; no claim of physical DocumentsUI selection.') };
  report.cases.push(result);
  const backend = start(['scripts/verify/verify-transfer-rooms.mjs', '--android-room'], {
    readyPrefix: 'TRANSFER_ANDROID_ROOM ', replyPrefix: 'TRANSFER_ANDROID_PEER ',
    onRun: run => { result.backend = run; },
    env: { ...process.env, TRANSFER_VERIFY_STATE_ROOT: stateRoot, TRANSFER_ANDROID_FILE_OBSERVER: '1' },
  });
  let driver, chooser, deviceInputDirectory, ownsInputDirectory = false, stage = 'backend';
  const physicalInputs = result.physicalInputs = [], completedDownloads = [];
  const peer = (op, options = {}) => backend.request({ op, ...options });
  const command = (op, options = {}) => driver.request({ op, ...options });
  const read = (fn, argument = null) => command('eval', { expression: '(' + fn.toString() + ')(' + JSON.stringify(argument) + ')' });
  const state = () => read(readState);
  const owners = label => read(label => window.__roomOwnerSamples[label](), label);
  const record = sourceId => read(id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), sourceId);
  const check = label => result.checks.push(label);
  const downloadCandidates = async file => {
    assert.match(file.name, /^[a-zA-Z0-9._-]+$/, 'Generated task download name must be safe and exact');
    const extension = file.name.lastIndexOf('.');
    const prefix = extension > 0 ? file.name.slice(0, extension) : file.name;
    // Only list this task filename family. The broad suffix also catches
    // Chrome collision names and temporary files, without reading their bytes.
    const output = await adb('shell', 'find', '/sdcard/Download', '-maxdepth', '1', '-iname', "'" + prefix + "*'", '-print');
    return { prefix, paths: output ? output.split('\n').sort() : [] };
  };
  const captureDownloadBaseline = async (label, batch) => {
    const baseline = { label, at: new Date().toISOString(), files: [] };
    for (const file of batch.files) baseline.files.push({ ...file, ...await downloadCandidates(file) });
    (result.downloadBaselines ??= []).push(baseline);
    await writeFile(join(out, 'download-baselines.json'), JSON.stringify(result.downloadBaselines, null, 2) + '\n');
    for (const file of baseline.files) assert.deepEqual(file.paths, [], 'Preexisting download candidates for ' + file.name);
    return baseline;
  };
  const tap = async selector => {
    if ((await adb('shell', 'dumpsys', 'input_method')).includes('mInputShown=true')) {
      await command('back');
      await until(async () => !(await adb('shell', 'dumpsys', 'input_method')).includes('mInputShown=true'), 'native keyboard closes before CSS-to-screen mapping');
      await until(() => read(() => visualViewport.height > 500), 'portrait viewport returns after native keyboard');
    }
    const point = await read(async selector => {
      const element = document.querySelector(selector);
      if (!element) throw Error('Missing native target: ' + selector);
      const dialog = element.closest('dialog[open]');
      if (dialog) await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
      element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const r = element.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (element.disabled || !element.checkVisibility() || !element.contains(document.elementFromPoint(x, y))) throw Error('Covered or disabled native target: ' + selector);
      return { x, y };
    }, selector);
    return command('nativeTapCss', point);
  };
  const action = async (sourceId, label) => {
    const selector = await read(({ sourceId, label }) => {
      const message = window.__catalogOwner().view.messages.find(m => m.file?.sourceId === sourceId && m.file.direction === 'receive');
      const row = document.querySelector('[data-message-id=' + JSON.stringify(message?.id) + ']');
      const button = [...(row?.querySelectorAll('button') ?? [])].find(b => b.getAttribute('aria-label') === label);
      if (!button) throw Error('Missing file action: ' + label);
      return '[data-message-id=' + JSON.stringify(message.id) + '] [data-action=' + JSON.stringify(button.dataset.action) + ']';
    }, { sourceId, label });
    return tap(selector);
  };
  const joined = () => until(() => read(() => window.__catalogOwner().view.screen === 'chat'
    && window.__productPeers().length === 1 && window.__productPeers().every(p => window.__catalogOwner().rtc.files.ready(p.memberId))), 'current native Android v5 handshake');
  const settled = label => until(async () => {
    const owner = await owners(label);
    return ['sender', 'receiver', 'rtc'].every(key => owner.disposals[key]?.state === 'complete') && owner;
  }, label + ' original disposal promises');
  const exit = async (label, expectedLeaves) => {
    const before = await state(); await command('snapshot', { name: label + '-before-exit' });
    await tap('.transfer-chat-bar [data-action=exit]');
    await until(() => read(() => window.__catalogOwner().view.screen === 'lobby'), 'one native exit returns to lobby');
    const after = await state(), dialogs = await command('exitDialogObservation');
    assert.deepEqual(dialogs, []); assert.equal(after.epoch, before.epoch);
    assert.equal(after.exit.leaves, expectedLeaves); assert.equal(after.exit.clicks.length, expectedLeaves);
    assert.ok(after.exit.clicks.every(c => c.trusted && c.active));
    for (const key of ['pagehide', 'swaps', 'appConfirmations']) assert.equal(after.exit[key], 0);
    assert.equal(after.protecting, 0); assert.deepEqual(after.draft, { text: '', files: 0 });
    assert.ok(after.fileInputs.every(count => count === 0));
    await until(async () => !(await peer('status')).members.some(m => m.memberId === before.member), 'peer observes the departed Android member');
    const retired = await owners(label);
    assert.deepEqual(retired.attached, { rtc: false, sender: false, receiver: false });
    assert.ok(retired.channels.flat().every(value => value === 'closed'));
    assert.ok(retired.disposals.receiver.after.every(r => !r.available && !['queued', 'ready'].includes(r.state)));
    check(label + ': one trusted exit, unique leave, zero app/native confirmation and synchronous wait revocation');
    return { before, after, owner: retired, dialogs };
  };
  async function selectDeviceFiles() {
    deviceInputDirectory = nativePicker ? '/sdcard/Download' : '/sdcard/Download/ruansilver-s011-extra-' + process.pid + '-' + mode;
    result.deviceInputDirectory = deviceInputDirectory;
    if (!nativePicker) {
      assert.equal(await adb('shell', 'test', '!', '-e', deviceInputDirectory).then(() => true, () => false), true, 'Unique task input directory must not exist');
      await adb('shell', 'mkdir', deviceInputDirectory); ownsInputDirectory = true;
    }
    const sizes = mode === 'sender-writing' ? [8 * 1024 * 1024 + 37, 32771] : [65539, 32771];
    for (const [index, sizeBytes] of sizes.entries()) {
      const name = 's011-extra-' + (nativePicker ? process.pid + '-' : '') + mode + '-' + index + '.bin', bytes = Buffer.alloc(sizeBytes, 71 + index);
      const localPath = join(stateRoot, name), devicePath = deviceInputDirectory + '/' + name;
      assert.equal(await adb('shell', 'test', '!', '-e', devicePath).then(() => true, () => false), true, 'Never overwrite a preexisting device file');
      await writeFile(localPath, bytes); await adb('push', localPath, devicePath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      assert.equal((await adb('shell', 'sha256sum', devicePath)).split(/\s/)[0], sha256);
      physicalInputs.push({ name, sizeBytes, sha256, devicePath });
      if (nativePicker) physicalInputs.at(-1).mediaScan = await adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file://' + devicePath);
    }
    await read(() => {
      window.__extraFileInputs = [];
      window.__extraFileClicks = [];
      document.addEventListener('click', event => {
        const target = event.target.closest?.('[data-action=attach],[data-attachment=file]');
        if (target) window.__extraFileClicks.push({ kind: target.dataset.attachment ?? target.dataset.action,
          trusted: event.isTrusted, active: navigator.userActivation.isActive });
      }, true);
      document.addEventListener('change', event => {
        if (!event.target.matches?.('[data-file-input]')) return;
        window.__extraFileInputs.push({ trusted: event.isTrusted, files: Array.from(event.target.files, f => ({ name: f.name, sizeBytes: f.size })) });
      }, true);
    });
    if (!nativePicker) chooser = await connectChooser(out);
    try {
      await tap('[data-action=attach]');
      await tap('dialog[open] [data-attachment=file]');
      let opened;
      if (nativePicker) {
        opened = { method: 'Android system picker', interception: false, timeoutMs: 180000 };
        console.log('ANDROID_NATIVE_PICKER_WAIT ' + JSON.stringify({ mode, directory: deviceInputDirectory,
          files: physicalInputs.map(({ name, sizeBytes, sha256 }) => ({ name, sizeBytes, sha256 })), timeoutMs: opened.timeoutMs }));
      } else {
        opened = await until(() => chooser.events[0], 'trusted Android file chooser event');
        assert.equal(opened.mode, 'selectMultiple'); assert.ok(opened.backendNodeId);
        await chooser.send('DOM.setFileInputFiles', { backendNodeId: opened.backendNodeId, files: physicalInputs.map(f => f.devicePath) });
      }
      await until(() => read(() => window.__catalogOwner().fileDraft.entries().length === 2), 'two physical File objects in Android draft', nativePicker ? 180000 : 30000);
      result.selection = await read(() => ({ events: window.__extraFileInputs,
        draft: window.__catalogOwner().fileDraft.entries().map(({ sourceId, file }) => ({ sourceId, name: file.name, sizeBytes: file.size })),
        clicks: window.__extraFileClicks }));
      result.selection.chooser = opened; result.selection.inputs = physicalInputs;
      assert.equal(result.selection.events.length, 1); assert.equal(result.selection.events[0].trusted, true);
      assert.deepEqual(result.selection.events[0].files, physicalInputs.map(({ name, sizeBytes }) => ({ name, sizeBytes })));
      assert.equal(new Set(result.selection.draft.map(f => f.sourceId)).size, 2);
      assert.deepEqual(result.selection.clicks, [{ kind: 'attach', trusted: true, active: true }, { kind: 'file', trusted: true, active: true }]);
    } finally { if (chooser) { await chooser.close(); chooser = null; } }
  }
  try {
    const ready = await backend.ready(180000);
    result.observedScriptSha256 = ready.fileProduct.scriptSha256;
    await writeFile(readyPath, JSON.stringify(ready), { mode: 0o600 });
    stage = 'driver'; driver = start(['scripts/verify/verify-transfer-rooms-android.mjs', out, readyPath]);
    await driver.ready(120000); await tap('[data-action=join-shared]'); await joined();
    await read(observeAndroidRoomExit); await command('exitDialogObservation', { active: true });
    await read(() => { window.__extraExitSockets = window.__mesh.sockets.slice(); });
    result.joined = await state();
    if (mode === 'file-draft' || mode === 'sender-writing') {
      stage = 'physical-file-draft'; await selectDeviceFiles();
      if (mode === 'file-draft') {
        assert.equal((await state()).counters.slices, 0); assert.equal((await state()).counters.wholeReads, 0);
        await read(observeRoomOwners, 'draft'); result.exit = await exit('draft', 1);
        result.settled = await settled('draft'); assertReleasedOwners([result.settled]);
        check('unsubmitted physical file draft releases both entries with zero content reads');
      } else {
        stage = 'native-sender'; await read(observeAndroidSourceReads); await tap('[data-action=send]');
        await until(() => read(() => window.__catalogOwner().fileSources.size === 2
          && [...window.__catalogOwner().fileSources.keys()].every(id => window.__catalogOwner().fileSender.get(id)?.targets.every(t => t.notification === 'notified'))), 'both sender sources notified');
        await read(observeRoomOwners, 'sender');
        result.receivingPeer = await peer('file-receive', { sourceId: result.selection.draft[0].sourceId, holdWrite: true });
        result.sending = await state();
        assert.ok(result.sending.sources.some(s => s.sourceId === result.selection.draft[0].sourceId
          && s.targets.some(t => t.transferId === result.receivingPeer.record.transferId && t.content === 'transferring')));
        assert.ok(result.sending.frames.some(f => f.type === 'file-offer' && f.direction === 'sent'
          && f.transferId === result.receivingPeer.record.transferId && f.requestId === result.receivingPeer.record.request.requestId));
        result.exit = await exit('sender', 1); result.settled = await settled('sender'); assertReleasedOwners([result.settled]);
        result.peerPending = await peer('file-receive-status');
        assert.ok(result.peerPending.records.some(r => r.cleanup === 'pending'));
        await peer('release-file');
        result.peerSettled = await until(async () => {
          const observed = await peer('file-receive-status');
          return observed.records.every(r => !['pending', 'failed'].includes(r.cleanup)) && observed.slots.every(s => !s.busy) && observed;
        }, 'departed sender does not hide peer writer cleanup');
        check('active Android sender releases both source File responsibilities while peer cleanup settles independently');
      }
    } else {
      stage = 'native-receiver'; result.batch = await peer('send-files', { count: 3 });
      await captureDownloadBaseline('old', result.batch);
      const [active, ...waiting] = result.batch.files;
      await until(() => read(() => window.__catalogOwner().fileReceiver.records().length === 3), 'three current directory entries');
      await read(observeRoomOwners, 'old');
      if (mode === 'double-error') {
        await read(observeChannelWriter); await read(observeCleanupOperations);
        await read(() => { window.__channelWriter.armed = 'release-failed'; });
        await failNextWrite({ evaluate: read });
      } else {
        await read(observeOriginalConsumption); await read(holdProductWriteSettlement); await read(observeCancellationWriter);
      }
      await action(active.sourceId, '接收文件');
      await until(() => read(mode => mode === 'double-error' ? window.__failureUiWrite?.hits === 1 : !!window.__releaseMultiWrite, mode), 'actual receiver writer boundary');
      result.active = await record(active.sourceId); assert.equal(result.active.state, 'transferring');
      for (const file of waiting) {
        await action(file.sourceId, '接收文件');
        const queued = await record(file.sourceId); assert.equal(queued.state, 'queued');
        assert.ok(queued.intentId); assert.equal(queued.request, undefined); assert.equal(queued.transferId, undefined);
      }
      if (mode === 'double-error') {
        stage = 'double-error'; await read(() => window.__failureUiWrite.release());
        await until(() => read(() => window.__channelWriter.held), 'native writer.closed rejected before releaseLock');
        result.pending = await read(() => window.__queueCleanupEvidence());
        await read(() => window.__channelWriter.release());
        await until(async () => (await record(active.sourceId)).cleanup === 'failed', 'write and cleanup failures published independently');
        result.failed = { record: await record(active.sourceId), evidence: await read(() => window.__queueCleanupEvidence()) };
        assert.equal(result.failed.record.errorName, 'QuotaExceededError'); assert.equal(result.failed.record.errorStage, 'receive-write');
        assert.equal(result.failed.evidence.writer[0].releaseFailure, 'SecurityError');
        assert.ok(result.failed.evidence.boundaries.some(b => b.transferId === result.active.transferId && b.name === 'AggregateError'
          && b.cause === 'QuotaExceededError' && b.errors.includes('QuotaExceededError') && b.errors.includes('SecurityError')));
        result.exit = await exit('old', 1);
        await until(() => read(() => window.__roomOwnerSamples.old().disposals.receiver.state === 'failed'), 'original failed receiver disposal');
        result.retained = { owner: await owners('old'), page: await state() };
        assert.ok(result.retained.page.bytes > 0); assert.equal(result.retained.page.slots.filter(s => s.busy).length, 1);
        assert.equal(result.retained.owner.received[0].cleanup, 'failed');
        check('direct exit preserves original write and cleanup errors and their charged failed responsibility');
      } else {
        stage = 'reentry-with-retired-write';
        await read(() => { window.__extraOldWrite = { release: window.__releaseMultiWrite, gate: window.__multiWrite, writer: window.__cancellationWriter }; });
        result.exit = await exit('old', 1);
        assert.equal(result.exit.owner.disposals.receiver.state, 'pending'); assert.ok(result.exit.after.bytes > 0);
        assert.equal(result.exit.owner.received.length, 1);
        for (const key of ['source', 'memberId', 'request', 'intentId', 'transferId']) assert.deepEqual(result.exit.owner.received[0][key], result.active[key]);
        const oldSlot = result.exit.after.slots.findIndex(s => s.busy); assert.ok(oldSlot >= 0);
        // The room-code keypad is part of the product and every digit is an ADB tap.
        for (const digit of ready.roomCode) await tap('[data-room-digit=' + JSON.stringify(digit) + ']');
        await joined();
        result.rejoined = await state(); assert.notEqual(result.rejoined.member, result.joined.member);
        assert.equal(result.rejoined.room, result.joined.room); assert.equal(result.rejoined.epoch, result.joined.epoch);
        assert.deepEqual(result.rejoined.records, []); assert.deepEqual(result.rejoined.slots, result.exit.after.slots);
        assert.equal(result.rejoined.bytes - result.joined.bytes, result.exit.after.bytes);
        await read(observeRoomOwners, 'fresh');
        // Add new socket leave observation while retaining the original click/page evidence.
        result.freshSocket = await read(() => {
          const previous = window.__extraExitSockets;
          const fresh = window.__mesh.sockets.filter(socket => !previous.includes(socket));
          if (fresh.length !== 1 || fresh[0].readyState !== WebSocket.OPEN || previous.some(socket => socket.readyState !== WebSocket.CLOSED)) {
            throw Error('Expected exactly one new open room socket and all original sockets closed');
          }
          const socket = fresh[0], send = socket.send, proof = window.__androidExit;
          socket.send = function(data) { const result = Reflect.apply(send, this, [data]);
            if (typeof data === 'string' && JSON.parse(data).type === 'leave') proof.leaves++; return result; };
          return { previous: previous.length, newOpenSockets: fresh.length };
        });
        result.freshBatch = await peer('send-files', { count: 3 }); const [first, second, unused] = result.freshBatch.files;
        const freshBaseline = await captureDownloadBaseline('fresh', result.freshBatch);
        await until(() => read(() => window.__catalogOwner().fileReceiver.records().length === 3), 'new-member-only directory');
        await read(() => { delete window.__releaseMultiWrite; }); await read(holdProductWriteSettlement);
        await action(first.sourceId, '接收文件');
        await until(() => read(() => !!window.__releaseMultiWrite), 'new owner has distinct held native write');
        await action(second.sourceId, '接收文件');
        result.current = await read(readCurrentRoom); assert.equal((await record(second.sourceId)).state, 'queued');
        assert.equal(result.current.slots.filter(s => s.busy).length, 2);
        const currentFirst = result.current.records.find(r => r.source.sourceId === first.sourceId);
        assert.equal(currentFirst.state, 'transferring');
        const registrations = result.current.downloads.filter(d => d.type === 'register' && d.name === first.name);
        assert.equal(registrations.length, 1); const [registered] = registrations;
        assert.equal(registered.sizeBytes, first.sizeBytes); assert.ok(registered.token);
        assert.ok(result.current.slots.some(slot => slot.busy && slot.src.endsWith(registered.token)));
        assert.ok(result.current.content.some(frame => frame.type === 'file-offer' && frame.direction === 'received'
          && frame.sourceId === first.sourceId && frame.requestId === currentFirst.request.requestId && frame.transferId === currentFirst.transferId));
        result.downloadBinding = { source: currentFirst.source, memberId: currentFirst.memberId,
          intentId: currentFirst.intentId, request: currentFirst.request, transferId: currentFirst.transferId, registered };
        result.replay = await read(() => window.__replayGenerationConsumption('new-member-active'));
        assert.equal(result.replay.trusted, true); assert.deepEqual(await read(readCurrentRoom), result.current);
        await read(() => window.__extraOldWrite.release()); result.oldSettled = await settled('old'); assertReleasedOwners([result.oldSettled]);
        result.afterOld = await read(readCurrentRoom);
        const { slots, bytes, ...after } = result.afterOld, { slots: beforeSlots, bytes: beforeBytes, ...before } = result.current;
        assert.deepEqual(after, before); assert.equal(bytes + result.exit.after.bytes, beforeBytes);
        assert.deepEqual(slots, beforeSlots.map((slot, i) => i === oldSlot ? { ...slot, busy: false } : slot));
        assert.equal(await read(() => window.__multiWrite.released), false);
        check('old consumed callback and original write settlement preserve the new member, queue, token and notices');
        await read(() => window.__releaseMultiWrite());
        const delivered = await until(async () => { const current = await record(first.sourceId); return current.state === 'delivered' && current; }, 'new-owner delivery after its own write settlement');
        for (const key of ['source', 'memberId', 'intentId', 'request', 'transferId']) assert.deepEqual(delivered[key], result.downloadBinding[key]);
        assert.equal(delivered.writtenBytes, first.sizeBytes); result.delivered = delivered;
        await until(async () => (await record(second.sourceId)).state === 'ready', 'only new owner promotes its waiting head');
        const readyBefore = await read(readCurrentRoom);
        result.readyReplay = await read(() => window.__replayGenerationConsumption('new-member-ready'));
        assert.deepEqual(await read(readCurrentRoom), readyBefore);
        const readySecond = await record(second.sourceId); assert.equal(readySecond.state, 'ready');
        assert.equal(readySecond.request, undefined); assert.equal(readySecond.transferId, undefined);
        await action(second.sourceId, '取消等待');
        const cancelledSecond = await until(async () => { const current = await record(second.sourceId); return current.state === 'cancelled' && current; }, 'native cancel keeps the original waiting intent cancelled');
        for (const key of ['source', 'memberId', 'intentId', 'request', 'transferId']) assert.deepEqual(cancelledSecond[key], readySecond[key]);
        assert.equal(cancelledSecond.cleanup, 'none'); result.cancelledWait = { before: readySecond, after: cancelledSecond };
        assert.equal((await record(unused.sourceId)).state, 'idle');
        const devicePath = '/sdcard/Download/' + first.name;
        const baseline = freshBaseline.files.find(file => file.sourceId === first.sourceId);
        assert.ok(baseline); assert.deepEqual(baseline.paths, []);
        let observedCandidates;
        await until(async () => {
          observedCandidates = await downloadCandidates(first);
          if (observedCandidates.paths.length !== 1 || observedCandidates.paths[0] !== devicePath) return false;
          try { return Number(await adb('shell', 'stat', '-c', '%s', devicePath)) === first.sizeBytes; } catch { return false; }
        }, 'one new exact Android download without collision suffix or temporary sibling');
        const added = observedCandidates.paths.filter(path => !baseline.paths.includes(path));
        assert.deepEqual(added, [devicePath]);
        const downloaded = { devicePath, sizeBytes: Number(await adb('shell', 'stat', '-c', '%s', devicePath)),
          sha256: (await adb('shell', 'sha256sum', devicePath)).split(/\s/)[0], name: first.name,
          candidateObservation: { baseline: baseline.paths, after: observedCandidates.paths, added, prefix: baseline.prefix }, binding: result.downloadBinding };
        assert.equal(downloaded.sha256, first.sha256); completedDownloads.push(downloaded); result.download = downloaded;
        result.freshExit = await exit('fresh', 2); result.freshSettled = await settled('fresh'); assertReleasedOwners([result.freshSettled]);
        assert.deepEqual(await owners('old'), result.oldSettled);
        check('new download has independent physical size/SHA and both generations settle their original owners');
      }
    }
    result.final = await state();
    if (mode !== 'double-error') { assert.equal(result.final.bytes, 0); assert.ok(result.final.slots.every(slot => !slot.busy)); }
    await command('snapshot', { name: mode + '-final' }); result.passed = true;
  } catch (error) {
    result.passed = false; result.failure = { stage, message: error.message, stack: error.stack };
    if (driver) {
      try { result.failureState = await state(); } catch {}
      if (mode === 'sender-writing') try { result.peerFailureState = await peer('file-receive-status'); }
      catch (error) { result.peerFailureObservationError = error.message; }
      try { await command('snapshot', { name: 'failure' }); } catch {}
    }
  } finally {
    if (chooser) try { await chooser.close(); } catch (error) { result.cleanup.chooserError = error.message; result.passed = false; }
    if (driver) {
      try { await read(() => { window.__extraOldWrite?.release(); window.__releaseMultiWrite?.(); window.__failureUiWrite?.release(); window.__channelWriter?.release(); }); } catch {}
      try {
        result.cleanup.driver = await driver.finish({ op: 'finish', passed: result.passed, review: result.boundary }, 60000);
        assert.equal(result.cleanup.driver.code, 0); assert.equal(result.cleanup.driver.finished?.passed, true);
      } catch (error) { result.cleanup.driverError = error.message; result.passed = false; }
    }
    try {
      result.cleanup.backend = await backend.finish({ op: 'finish' }, 60000); assert.equal(result.cleanup.backend.code, 0);
    } catch (error) { result.cleanup.backendError = error.message; result.passed = false; }
    result.cleanup.files = [];
    for (const file of [...physicalInputs, ...completedDownloads]) {
      try {
        if (file.binding) assert.deepEqual((await downloadCandidates(file)).paths, [file.devicePath], 'Only the verified new download may exist before cleanup');
        assert.equal((await adb('shell', 'sha256sum', file.devicePath)).split(/\s/)[0], file.sha256);
        assert.equal(Number(await adb('shell', 'stat', '-c', '%s', file.devicePath)), file.sizeBytes);
        await adb('shell', 'rm', file.devicePath); result.cleanup.files.push({ ...file, removed: true });
      } catch (error) { result.cleanup.files.push({ ...file, removed: false, error: error.message }); result.passed = false; }
    }
    if (ownsInputDirectory) try { await adb('shell', 'rmdir', deviceInputDirectory); }
    catch (error) { result.cleanup.inputDirectoryError = error.message; result.passed = false; }
    result.cleanup.downloadCandidates = [];
    for (const file of [...(result.batch?.files ?? []), ...(result.freshBatch?.files ?? [])]) {
      try {
        const candidates = await downloadCandidates(file);
        result.cleanup.downloadCandidates.push({ name: file.name, ...candidates });
        if (candidates.paths.length) result.passed = false;
      } catch (error) { result.cleanup.downloadCandidates.push({ name: file.name, error: error.message }); result.passed = false; }
    }
    if (result.cleanup.backend?.code === 0) { await rm(stateRoot, { recursive: true, force: true }); result.cleanup.stateRootRemoved = true; }
    await rm(readyPath, { force: true });
    await writeFile(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    await writeFile(join(out, 'backend.log'), backend.log);
    if (driver) await writeFile(join(out, 'driver.log'), driver.log);
  }
  if (!result.passed) throw Error(mode + ': ' + (result.failure?.message ?? 'cleanup failed'));
  console.log('PASS ANDROID EXTRA ' + mode);
}

export async function verifyAndroidExitExtra(args = process.argv.slice(2)) {
  if (args.includes('--help')) {
    console.log('Usage: node scripts/verify/verify-transfer-exit-android-extra.mjs [output-directory] [--mode=' + modes.join('|') + ']\nPhysical Android only. Serial defaults to 3a8ed65. TRANSFER_ANDROID_NATIVE_PICKER=1 waits up to 180 seconds for actual system file selection; default is the explicit CDP path-selection control. Run exclusively after the original nine-state suite.'); return;
  }
  const mode = args.find(a => a.startsWith('--mode='))?.slice(7);
  assert.ok(!mode || modes.includes(mode), 'Unknown extra exit scenario');
  assert.ok(args.every(a => !a.startsWith('--') || a.startsWith('--mode=')), 'Unknown option');
  const out = resolve(args.find(a => !a.startsWith('--')) || 'output/v24-s011/android/extra-' + Date.now());
  const report = { startedAt: new Date().toISOString(), platform: 'physical-android', serial, cases: [] };
  await mkdir(out, { recursive: true });
  const listing = (await exec('adb', ['devices', '-l'], { timeout: 25000 })).stdout;
  const line = listing.split('\n').find(line => line.startsWith(serial + '\t') || line.startsWith(serial + ' '));
  report.preflight = { serial, state: line?.trim().split(/\s+/)[1] ?? 'absent', backendStarted: false, deviceMutated: false };
  await writeFile(join(out, 'preflight.json'), JSON.stringify(report.preflight, null, 2) + '\n');
  assert.equal(report.preflight.state, 'device', 'Required Android device unavailable; no backend or device mutation started');
  try { for (const selected of mode ? [mode] : modes) await scenario({ mode: selected, out: join(out, selected), report }); report.passed = true; }
  catch (error) { report.passed = false; report.failure = error.message; process.exitCode = 1; console.error(error); }
  finally { report.finishedAt = new Date().toISOString(); await writeFile(join(out, 'matrix.json'), JSON.stringify(report, null, 2) + '\n'); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await verifyAndroidExitExtra();
