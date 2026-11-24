import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { startAndroidVerificationProcess as start } from './android-verification-process.mjs';

const out = resolve(process.argv[2] || 'output/s091/device-' + Date.now());
const phase = process.argv[3];
assert.ok(!phase || ['copy', 'intents', 'room'].includes(phase));
await mkdir(out, { recursive: true });
const stateRoot = await mkdtemp(join(tmpdir(), 'transfer-s091-'));
const readyPath = join(out, 'room-ready.json');
const report = { startedAt: new Date().toISOString(), checks: [], cleanup: {}, phase: phase ?? 'all' };
const exec = promisify(execFile);
const serial = process.env.ANDROID_SERIAL || '3a8ed65';
const runAdb = (args, encoding = 'utf8') => exec('adb', ['-s', serial, ...args], { encoding, timeout: 20000, maxBuffer: 12 * 1024 * 1024 });
const adb = async (...args) => (await runAdb(args)).stdout.trim();
const nativeScreenshot = async name => {
  assert.match(name, /^[a-z0-9-]+$/);
  const path = join(out, name + '.png');
  await writeFile(path, (await runAdb(['exec-out', 'screencap', '-p'], 'buffer')).stdout);
  return path;
};

const backend = start(['scripts/verify/verify-transfer-rooms.mjs', '--android-room'], {
  readyPrefix: 'TRANSFER_ANDROID_ROOM ', replyPrefix: 'TRANSFER_ANDROID_PEER ',
  onRun: run => { report.backendRun = run; },
  env: { ...process.env, TRANSFER_VERIFY_STATE_ROOT: stateRoot },
});
const peer = (op, options) => backend.request({ op, ...options });
let driver;
const command = (op, options) => driver.request({ op, ...options });
const evaluate = expression => command('eval', { expression });
const call = (fn, ...args) => evaluate('(' + fn + ')(...' + JSON.stringify(args) + ')');
const touch = selector => command('touch', { selector });
const snapshot = name => command('snapshot', { name });
const wait = (condition, ms = 14000) => call(async (condition, ms) => {
  const end = performance.now() + ms;
  do {
    if (eval(condition)) return true;
    await new Promise(resolve => setTimeout(resolve, 80));
  } while (performance.now() < end);
  throw Error('Timed out: ' + condition);
}, condition, ms);

function installRoomProbe() {
  const root = document.querySelector('#transfer-app');
  const input = root.querySelector('textarea');
  const stream = root.querySelector('[data-message-stream]');
  input.value = 'S091 local verification draft';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  stream.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
  stream.scrollTop = 120;
  stream.dispatchEvent(new Event('scroll'));
  const mesh = window.__mesh;
  const state = window.__s091room = { root, input, stream, rows: [...stream.querySelectorAll('[data-message-id]')],
    selfId: mesh.selfId, sockets: mesh.sockets.slice(), pairs: mesh.pairs.map(pair => ({ pair, pc: pair.pc, channels: pair.channels.slice() })), swaps: 0 };
  document.addEventListener('astro:before-swap', () => state.swaps++);
  return true;
}
const probe = () => call(() => {
  const root = document.querySelector('#transfer-app'), recorded = window.__s091room, mesh = window.__mesh;
  const focus = document.activeElement, dialog = root.querySelector('dialog[open]');
  const same = (a, b) => a.length === b.length && a.every((item, index) => item === b[index]);
  return {
    url: location.href, screen: root.dataset.screen, connection: root.dataset.connection, selfId: mesh.selfId,
    sameRoot: root === recorded.root, sameInput: root.querySelector('textarea') === recorded.input,
    sameStream: root.querySelector('[data-message-stream]') === recorded.stream, retainedRows: recorded.rows.every(row => recorded.stream.contains(row)),
    sameSelf: mesh.selfId === recorded.selfId, sameSockets: same(recorded.sockets, mesh.sockets),
    samePairs: same(recorded.pairs.map(item => item.pair), mesh.pairs) && recorded.pairs.every(({ pair, pc, channels }) => pair.pc === pc && same(channels, pair.channels)),
    sockets: mesh.sockets.map(socket => socket.readyState), pairs: mesh.pairs.map(({ pc, channels }) => ({ state: pc.connectionState,
      channels: channels.map(({ label, readyState }) => ({ label, state: readyState })) })),
    leaves: window.__s089.sockets.filter(event => event.direction === 'out' && event.type === 'leave').length, swaps: recorded.swaps,
    draft: recorded.input.value, draftSelection: [recorded.input.selectionStart, recorded.input.selectionEnd],
    pending: root.querySelector('[data-pending-files]')?.textContent ?? '', scrollTop: recorded.stream.scrollTop,
    focus: { tag: focus?.tagName, action: focus?.dataset.action, attachment: focus?.dataset.attachment,
      label: focus?.getAttribute('aria-label'), inDialog: !!focus?.closest('dialog[open]') },
    dialog: dialog?.getAttribute('aria-label') || dialog?.getAttribute('aria-labelledby') || null,
    locked: document.documentElement.classList.contains('rs-lock'), owner: history.state?.__rsTransferPanel, visibility: document.visibilityState,
  };
});
function retained(before, after) {
  for (const key of ['sameRoot', 'sameInput', 'sameStream', 'retainedRows', 'sameSelf', 'sameSockets', 'samePairs']) assert.equal(after[key], true, key);
  for (const key of ['url', 'selfId', 'draft', 'pending', 'leaves', 'swaps']) assert.deepEqual(after[key], before[key], key);
  assert.deepEqual(after.draftSelection, before.draftSelection);
  assert.equal(after.screen, 'chat');
  assert.equal(after.connection, 'connected');
  assert.ok(before.scrollTop > 0 && Math.abs(after.scrollTop - before.scrollTop) < 1,
    'Reading position: ' + before.scrollTop + ' -> ' + after.scrollTop);
  assert.deepEqual(after.sockets, [1]);
  assert.equal(after.pairs.length, 1);
  assert.equal(after.pairs[0].state, 'connected');
  assert.equal(after.pairs[0].channels.length, 2);
  assert.ok(after.pairs[0].channels.every(channel => channel.state === 'open'));
}

const api = { evaluate, call, touch, snapshot, nativeScreenshot, wait, command, peer, adb, report, retained, probe };
let stage = 'launch';
try {
  const ready = await backend.ready(180000);
  report.room = { url: ready.androidUrl, roomCode: ready.roomCode };
  await writeFile(readyPath, JSON.stringify(ready), { mode: 0o600 });
  driver = start(['scripts/verify/verify-transfer-rooms-android.mjs', out, readyPath]);
  await driver.ready(120000);
  stage = 'join';
  await touch('[data-action=join-shared]');
  await wait('document.querySelector("#transfer-app").dataset.connection === "connected" && __mesh.pairs.length === 1 && __mesh.validChannels(__mesh.pairs[0].channels)');
  for (let n = 1; n <= 12; n++) await peer('send', { text: 'Reading fixture ' + n + '\nThe room keeps this reading position across Android system actions.' });
  await wait('document.querySelectorAll("[data-message-id] .transfer-message-text").length >= 12');
  await evaluate('document.fonts.ready.then(()=>true)');
  await call(installRoomProbe);
  await wait('Math.abs(__s091room.stream.scrollTop - 120) < 1');
  report.initial = await probe();
  report.peerBefore = await peer('status');
  retained(report.initial, report.initial);
  report.checks.push({ label: 'real room with local draft and active text/file channels' });
  if (!phase || phase === 'copy') {
    stage = 'copy';
    const { verifyCopy } = await import('./verify-transfer-copy-android.mjs');
    await verifyCopy(api);
  }
  if (!phase || phase === 'intents') {
    stage = 'intents';
    const { verifyIntents } = await import('./verify-transfer-intents-android.mjs');
    await verifyIntents(api);
  }
  report.peerAfter = await peer('status');
  assert.equal(report.peerAfter.selfId, report.peerBefore.selfId);
  assert.deepEqual(report.peerAfter.errors, []);
  assert.deepEqual(report.peerAfter.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = { stage, message: error.message, stack: error.stack };
  console.error(stage, error);
  if (driver) {
    try { await nativeScreenshot('99-failure'); } catch {}
    try { report.failureObservation = await probe(); } catch {}
  }
} finally {
  if (driver) {
    try { report.cleanup.driver = await driver.finish({ op: 'finish', passed: report.passed, review: 'S091 native selection and system entry points' }, 60000); }
    catch (error) { report.cleanup.driverError = error.message; }
  }
  try { report.cleanup.backend = await backend.finish({ op: 'finish' }, 90000); }
  catch (error) { report.cleanup.backendError = error.message; }
  if (report.cleanup.backend?.code === 0) {
    await rm(stateRoot, { recursive: true, force: true });
    report.cleanup.stateRootRemoved = stateRoot;
  }
  await rm(readyPath, { force: true });
  report.cleanup.readyFileRemoved = true;
  if (report.cleanup.backend?.code !== 0 || report.cleanup.driver?.code !== 0) report.passed = false;
  report.finishedAt = new Date().toISOString();
  await writeFile(join(out, 'backend.log'), backend.log);
  if (driver) await writeFile(join(out, 'driver.log'), driver.log);
  await writeFile(join(out, 'matrix.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, out, failure: report.failure }));
  process.exitCode = report.passed ? 0 : 1;
}
