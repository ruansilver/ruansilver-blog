import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startAndroidVerificationProcess as start } from './android-verification-process.mjs';
import { observeAndroidRoomExit } from './transfer-android-observer.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';
import { observeRoomOwners, assertReleasedOwners } from './transfer-file-queue-room-product-browser.mjs';
import { holdProductWriteSettlement } from './transfer-file-multi-product-browser.mjs';
import { observeChannelPreparation, observeChannelWriter } from './transfer-file-channel-observer.mjs';

const modes = ['idle', 'draft', 'notified', 'ready', 'writing', 'cleanup-pending', 'preparing', 'waiting-request', 'cleanup-failed'];
const exec = promisify(execFile);
const serial = process.env.ANDROID_SERIAL || '3a8ed65';
const adb = async (...args) => (await exec('adb', ['-s', serial, ...args], { timeout: 25000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();

async function devicePreflight() {
  const listing = (await exec('adb', ['devices', '-l'], { timeout: 25000 })).stdout;
  const line = listing.split('\n').find(line => line.startsWith(serial + '\t') || line.startsWith(serial + ' '));
  const state = line?.trim().split(/\s+/)[1] ?? 'absent';
  const result = { serial, state, backendStarted: false, deviceMutated: false };
  if (state === 'device') Object.assign(result, { model: await adb('shell', 'getprop', 'ro.product.model'),
    android: await adb('shell', 'getprop', 'ro.build.version.release'),
    chrome: (await adb('shell', 'dumpsys', 'package', 'com.android.chrome')).match(/versionName=(\S+)/)?.[1] });
  return result;
}

function readState() {
  const owner = window.__catalogOwner();
  return { screen: owner.view.screen, member: owner.view.selfId, records: owner.fileReceiver?.records() ?? [],
    epoch: performance.timeOrigin, bytes: window.__catalogResources.usedBytes, slots: window.__catalogSlots?.() ?? [],
    protecting: window.__downloadProbe.beforeUnload.size, requests: owner.requestActivity.size, activities: owner.fileActivity.size,
    counters: window.__catalogCounters, frames: window.__downloadProbe.frames, binaryBytes: window.__downloadProbe.binaryBytes,
    downloads: window.__downloadProbe.downloads, preparations: window.__catalogPreparations ?? [], handoffs: window.__catalogHandoffs ?? [],
    writer: window.__channelWriter && { held: window.__channelWriter.held, released: window.__channelWriter.released, writers: window.__channelWriter.writers },
    draft: { text: document.querySelector('textarea')?.value ?? '', files: owner.fileDraft.entries().length },
    sealed: owner.fileCleanupFailed, exit: window.__androidExit };
}
function pureWait(record, state) {
  assert.equal(record.state, state); assert.ok(record.intentId);
  assert.equal(record.request, undefined); assert.equal(record.transferId, undefined); assert.equal(record.cleanup, 'none');
}

async function scenario({ mode, out, desktop, report }) {
  await mkdir(out, { recursive: true });
  const stateRoot = await mkdtemp(join(tmpdir(), 'transfer-v5-android-'));
  const readyPath = join(out, 'ready.json');
  const result = { mode, boundary: desktop ? 'Desktop harness validation only; no Android input or hardware coverage' : 'Physical Android ADB tap; actual Pages/DO/native RTC/default SW', cleanup: {} };
  report.cases.push(result);
  let driver, stage = 'backend';
  const backend = start(['scripts/verify/verify-transfer-rooms.mjs', '--android-room'], {
    readyPrefix: 'TRANSFER_ANDROID_ROOM ', replyPrefix: 'TRANSFER_ANDROID_PEER ',
    onRun: run => { result.backend = run; },
    env: { ...process.env, TRANSFER_VERIFY_STATE_ROOT: stateRoot, TRANSFER_ANDROID_FILE_OBSERVER: '1' },
  });
  const peer = (op, options = {}) => backend.request({ op, ...options });
  const command = (op, options = {}) => driver.request({ op, ...options });
  const read = (fn, argument = null) => command('eval', { expression: '(' + fn.toString() + ')(' + JSON.stringify(argument) + ')' });
  const state = () => read(readState);
  const record = sourceId => read(id => window.__catalogOwner().fileReceiver.records().find(r => r.source.sourceId === id), sourceId);
  const nativeTap = async selector => {
    const point = await read(selector => {
      const element = document.querySelector(selector);
      if (!element) throw Error('Missing native target: ' + selector);
      element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const r = element.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (element.disabled || !element.checkVisibility() || !element.contains(document.elementFromPoint(x, y))) throw Error('Covered or disabled native target: ' + selector);
      return { x, y };
    }, selector);
    return command('nativeTapCss', point);
  };
  const action = async (sourceId, name) => {
    const selector = await read(({ sourceId, name }) => {
      const file = window.__catalogOwner().view.messages.find(m => m.file?.sourceId === sourceId && m.file.direction === 'receive');
      const row = document.querySelector('[data-message-id=' + JSON.stringify(file.id) + ']');
      const button = [...row.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === name);
      if (!button) throw Error('Missing action: ' + name);
      return '[data-message-id=' + JSON.stringify(file.id) + '] [data-action=' + JSON.stringify(button.dataset.action) + ']';
    }, { sourceId, name });
    return nativeTap(selector);
  };
  try {
    const ready = await backend.ready(180000);
    result.observedScriptSha256 = ready.fileProduct.scriptSha256;
    await writeFile(readyPath, JSON.stringify(ready), { mode: 0o600 });
    stage = 'driver';
    if (desktop) {
      const { createAndroidExitDesktopDriver } = await import('./transfer-android-exit-desktop-driver.mjs');
      driver = await createAndroidExitDesktopDriver(ready, out);
    } else {
      driver = start(['scripts/verify/verify-transfer-rooms-android.mjs', out, readyPath]);
      await driver.ready(120000);
    }
    stage = 'join';
    await nativeTap('[data-action=join-shared]');
    await until(() => read(() => window.__catalogOwner().view.screen === 'chat' && window.__productPeers().length === 1
      && window.__productPeers().every(p => window.__catalogOwner().rtc.files.ready(p.memberId))), 'native file handshake');
    await read(observeAndroidRoomExit); await read(observeRoomOwners, 'android');
    await command('exitDialogObservation', { active: true });
    result.joined = await state();
    if (mode === 'draft') {
      await nativeTap('textarea');
      if (desktop) await command('typeText', { text: 'S011_native_exit_draft' });
      else {
        await adb('shell', 'input', 'text', 'S011_native_exit_draft');
        if ((await adb('shell', 'dumpsys', 'input_method')).includes('mInputShown=true')) await command('back');
      }
      await until(() => read(() => document.querySelector('textarea').value === 'S011_native_exit_draft'), 'actual draft input');
    }
    stage = 'source-and-state';
    if (!['idle', 'draft'].includes(mode)) {
      result.batch = await peer('send-files', { count: 3 });
      const [active, ...waiting] = result.batch.files;
      await until(() => read(() => window.__catalogOwner().fileReceiver.records().length === 3), 'v5 directory');
      result.directory = await state();
      assert.equal(result.directory.counters.sinks, 0); assert.equal(result.directory.binaryBytes, 0);
      assert.deepEqual(result.directory.downloads, []); assert.deepEqual(result.directory.handoffs, []);
      assert.ok(result.directory.records.every(r => r.state === 'idle' && !r.request && !r.transferId));
      if (mode !== 'notified') {
        if (['preparing', 'waiting-request'].includes(mode)) {
          await peer('hold-offer', { sourceId: active.sourceId });
          await read(observeChannelWriter);
          await read(() => { window.__channelWriter.armed = 'accept'; });
          if (mode === 'preparing') { await read(observeChannelPreparation); await read(() => { window.__channelPreparation.armed = true; }); }
        } else {
          if (mode === 'cleanup-failed') { await read(observeChannelWriter); await read(() => { window.__channelWriter.armed = 'release-failed'; }); }
          await read(holdProductWriteSettlement);
        }
        await action(active.sourceId, '接收文件');
        if (['preparing', 'waiting-request'].includes(mode)) {
          await until(async () => (await peer('file-status')).offer?.held, 'exact native offer held');
          await until(() => read(mode => mode === 'preparing' ? window.__channelPreparation.held
            : window.__catalogPreparations?.[0]?.state === 'fulfilled', mode), 'native SW preparation boundary');
          result.active = await record(active.sourceId); assert.equal(result.active.state, 'waiting');
          assert.ok(result.active.request && result.active.intentId); assert.equal(result.active.transferId, undefined);
          assert.deepEqual((await state()).handoffs, []);
        } else {
          await until(() => read(() => !!window.__releaseMultiWrite), 'actual writer.write settled under gate');
          result.active = await record(active.sourceId); assert.equal(result.active.state, 'transferring');
          assert.ok(result.active.request && result.active.transferId && result.active.intentId);
        }
        for (const file of waiting) { await action(file.sourceId, '接收文件'); pureWait(await record(file.sourceId), 'queued'); }
        result.queued = await state();
        if (mode === 'ready') {
          await read(() => window.__releaseMultiWrite());
          await until(async () => (await record(waiting[0].sourceId)).state === 'ready', 'completed original download promotes queue');
          pureWait(await record(waiting[0].sourceId), 'ready'); pureWait(await record(waiting[1].sourceId), 'queued');
          const delivered = await record(active.sourceId);
          assert.equal(delivered.state, 'delivered'); assert.equal(delivered.writtenBytes, active.sizeBytes);
        } else if (mode === 'cleanup-pending' || mode === 'cleanup-failed') {
          await action(active.sourceId, '取消接收');
          await until(async () => (await record(active.sourceId)).cleanup === 'pending', 'original cancellation cleanup pending');
          if (mode === 'cleanup-failed') {
            await read(() => { window.__channelWriter.release(); window.__releaseMultiWrite(); });
            await until(async () => (await record(active.sourceId)).cleanup === 'failed', 'actual releaseLock failure retained');
            assert.equal((await state()).sealed, true);
          }
        }
      }
    }
    stage = 'direct-exit';
    result.before = await state();
    result.ownerBefore = await read(() => window.__roomOwnerSamples.android());
    await command('snapshot', { name: mode + '-before' });
    await nativeTap('.transfer-chat-bar [data-action=exit]');
    await until(() => read(() => window.__catalogOwner().view.screen === 'lobby'
      && window.__roomOwnerSamples.android().channels.flat().every(s => s === 'closed')), 'single exit and native closed channels');
    result.after = await state();
    result.ownerAfter = await read(() => window.__roomOwnerSamples.android());
    result.dialogs = await command('exitDialogObservation');
    assert.deepEqual(result.dialogs, []);
    assert.deepEqual(result.after.exit, { leaves: 1, pagehide: 0, swaps: 0, clicks: [{ trusted: true, active: true }], appConfirmations: 0 });
    assert.equal(result.after.epoch, result.before.epoch); assert.equal(result.after.protecting, 0);
    assert.deepEqual(result.after.draft, { text: '', files: 0 });
    assert.deepEqual(result.ownerAfter.attached, { rtc: false, sender: false, receiver: false });
    assert.ok(result.ownerAfter.disposals.receiver.after.every(r => !r.available && !['queued', 'ready'].includes(r.state)));
    if (['writing', 'cleanup-pending', 'preparing', 'waiting-request'].includes(mode)) {
      assert.equal(result.ownerAfter.disposals.receiver.state, 'pending');
      assert.equal(result.ownerAfter.received.length, 1);
      const retained = result.ownerAfter.received[0];
      assert.equal(retained.cleanup, 'pending');
      for (const key of ['source', 'memberId', 'request', 'intentId', 'transferId']) assert.deepEqual(retained[key], result.active[key]);
      assert.equal(result.after.slots.filter(slot => slot.busy).length, 1);
      if (['writing', 'cleanup-pending'].includes(mode)) assert.ok(result.after.bytes > 0);
      await read(() => { window.__channelPreparation?.release?.(); window.__channelWriter?.release(); window.__releaseMultiWrite?.(); });
      if (['preparing', 'waiting-request'].includes(mode)) result.retiredOffer = await peer('release-file');
    }
    if (mode === 'cleanup-failed') {
      await until(() => read(() => window.__roomOwnerSamples.android().disposals.receiver.state === 'failed'), 'original receiver disposal failure');
      result.failed = { owner: await read(() => window.__roomOwnerSamples.android()), page: await state() };
      assert.ok(result.failed.page.bytes > 0); assert.equal(result.failed.page.slots.filter(slot => slot.busy).length, 1);
      assert.ok(result.failed.owner.received.some(r => r.cleanup === 'failed'));
    } else {
      await until(() => read(() => ['sender', 'receiver', 'rtc'].every(k => window.__roomOwnerSamples.android().disposals[k]?.state === 'complete')), 'original owners settle');
      result.settled = { owner: await read(() => window.__roomOwnerSamples.android()), page: await state() };
      assertReleasedOwners([result.settled.owner]);
      assert.equal(result.settled.page.bytes, 0); assert.ok(result.settled.page.slots.every(slot => !slot.busy));
    }
    await until(async () => !(await peer('status')).members.some(member => member.memberId === result.before.member), 'desktop observes departed member');
    await command('snapshot', { name: mode + '-after' });
    result.passed = true;
  } catch (error) {
    result.passed = false; result.failure = { stage, message: error.message, stack: error.stack };
    if (driver) {
      try { result.failureState = await state(); } catch {}
      try { await command('snapshot', { name: 'failure' }); } catch {}
    }
  } finally {
    if (driver) {
      try { await read(() => { window.__channelPreparation?.release?.(); window.__channelWriter?.release(); window.__releaseMultiWrite?.(); }); } catch {}
      try { result.cleanup.driver = await driver.finish({ op: 'finish', passed: result.passed, review: result.boundary }, 60000); }
      catch (error) { result.cleanup.driverError = error.message; result.passed = false; }
    }
    try { result.cleanup.backend = await backend.finish({ op: 'finish' }, 60000); }
    catch (error) { result.cleanup.backendError = error.message; result.passed = false; }
    if (result.cleanup.backend?.code === 0) { await rm(stateRoot, { recursive: true, force: true }); result.cleanup.stateRootRemoved = true; }
    await rm(readyPath, { force: true });
    await writeFile(join(out, 'backend.log'), backend.log);
    if (result.cleanup.backend?.code !== 0 || result.cleanup.driver?.code !== 0
      || result.cleanup.driver?.finished?.passed !== true) result.passed = false;
    await writeFile(join(out, 'case.json'), JSON.stringify(result, null, 2) + '\n');
  }
  if (!result.passed) throw Error(mode + ': ' + (result.failure?.message ?? 'cleanup failed'));
  console.log('PASS V5 EXIT ' + mode + (desktop ? ' (desktop harness only)' : ' (physical Android)'));
}

export async function verifyAndroidExit(args = process.argv.slice(2)) {
  if (args.includes('--help')) {
    console.log('Usage: node scripts/verify/verify-transfer-exit-android.mjs [output-directory] [--mode=' + modes.join('|') + '] [--preflight|--desktop-check]\nDefault runs physical Android ADB input. --preflight reads device facts only; --desktop-check validates the same scenario harness on an isolated system Chrome and never counts as Android acceptance.');
    return;
  }
  const desktop = args.includes('--desktop-check'), preflight = args.includes('--preflight');
  assert.ok(!(desktop && preflight), 'Select one mode');
  const selected = args.find(a => a.startsWith('--mode='))?.slice(7);
  assert.ok(!selected || modes.includes(selected), 'Unknown exit scenario');
  assert.ok(args.every(a => !a.startsWith('--') || ['--desktop-check', '--preflight'].includes(a) || a.startsWith('--mode=')), 'Unknown option');
  const out = resolve(args.find(a => !a.startsWith('--')) || 'output/v24-s011/android/exit-' + Date.now());
  const report = { startedAt: new Date().toISOString(), platform: desktop ? 'desktop-harness-check' : 'physical-android', cases: [] };
  await mkdir(out, { recursive: true });
  if (!desktop) {
    report.preflight = await devicePreflight();
    await writeFile(join(out, 'preflight.json'), JSON.stringify(report.preflight, null, 2) + '\n');
    if (preflight) { console.log(JSON.stringify(report.preflight)); return; }
    assert.equal(report.preflight.state, 'device', 'Required Android ' + serial + ' is ' + report.preflight.state + '; no backend, device mutation or desktop fallback was started');
  }
  try { for (const mode of selected ? [selected] : modes) await scenario({ mode, out: join(out, mode), desktop, report }); report.passed = true; }
  catch (error) { report.passed = false; report.failure = error.message; process.exitCode = 1; console.error(error); }
  finally {
    if (desktop) { const { closeAndroidExitDesktopDisplay } = await import('./transfer-android-exit-desktop-driver.mjs'); report.displayCleanup = await closeAndroidExitDesktopDisplay(); }
    report.finishedAt = new Date().toISOString(); await writeFile(join(out, 'matrix.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await verifyAndroidExit();
