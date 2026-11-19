import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const out = resolve(process.argv[2] || 'output/s093/exit-' + Date.now());
await mkdir(out, { recursive: true });
const stateRoot = await mkdtemp(join(tmpdir(), 'transfer-s093-'));
const readyPath = join(out, 'room-ready.json');
const report = { startedAt: new Date().toISOString(), checks: [], files: [], cleanup: {} };
const save = () => writeFile(join(out, 'matrix.json'), JSON.stringify(report, null, 2) + '\n');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timeout: ' + label)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
function start(args, { readyPrefix, replyPrefix, env } = {}) {
  const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = deferred(), exit = deferred();
  let pending, log = '', exited = false;
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', data => { log += data; });
  createInterface({ input: child.stdout }).on('line', line => {
    log += line + '\n';
    if (line.startsWith('TRANSFER_RUN ')) report.backendRun = JSON.parse(line.slice(13));
    if (readyPrefix !== undefined && !line.startsWith(readyPrefix) && !line.startsWith(replyPrefix)) return;
    let data;
    try {
      data = JSON.parse(readyPrefix !== undefined
        ? line.slice(line.startsWith(readyPrefix) ? readyPrefix.length : replyPrefix.length) : line);
    } catch { return; }
    if (readyPrefix !== undefined ? line.startsWith(readyPrefix) : data.ready) ready.resolve(data);
    if (pending && typeof data.ok === 'boolean' && (data.op === pending.op || !data.op)) {
      const item = pending; pending = null;
      if (data.ok) item.resolve(data.result);
      else item.reject(Error(item.op + ': ' + (data.error ?? data.name)));
    }
  });
  child.once('close', (code, signal) => {
    exited = true;
    pending?.reject(Error('Process exited: ' + (signal ?? code)));
    exit.resolve({ code, signal });
  });
  child.once('error', error => { ready.reject(error); pending?.reject(error); });
  return {
    pid: child.pid, get log() { return log; },
    async ready(ms) {
      return bounded(Promise.race([ready.promise, exit.promise.then(({code, signal}) => {
        throw Error('Process exited before ready: ' + (signal ?? code));
      })]), ms, 'process ready');
    },
    async request(command) {
      assert.ok(!pending && !exited, 'Only one request per running child');
      const item = pending = { ...deferred(), op: command.op };
      child.stdin.write(JSON.stringify(command) + '\n');
      try { return await bounded(item.promise, 35000, command.op); }
      finally { if (pending === item) pending = null; }
    },
    async finish(command, ms) {
      if (!exited) child.stdin.end(JSON.stringify(command) + '\n');
      try { return await bounded(exit.promise, ms, 'process cleanup'); }
      catch (error) { child.kill('SIGTERM'); throw error; }
    },
  };
}

const backend = start(['scripts/verify/verify-transfer-rooms.mjs', '--android-room'], {
  readyPrefix: 'TRANSFER_ANDROID_ROOM ', replyPrefix: 'TRANSFER_ANDROID_PEER ',
  env: { ...process.env, TRANSFER_VERIFY_STATE_ROOT: stateRoot },
});
report.backendPid = backend.pid;
const peer = (op, options) => backend.request({ op, ...options });
const room = '#transfer-app';
const stream = '[data-message-stream]';
const more = 'dialog[open][aria-label="更多操作"]';
const confirmation = 'dialog[open].transfer-exit-dialog';
const cancel = confirmation + ' [data-action=close-dialog]';
const confirm = confirmation + ' [data-confirm-exit]';
const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
let driver, ready;
const command = (op, options) => driver.request({ op, ...options });
const evaluate = expression => command('eval', { expression });
const call = (fn, ...args) => evaluate('(' + fn + ')(...' + JSON.stringify(args) + ')');
const touch = selector => command('touch', { selector });
const snapshot = name => command('snapshot', { name });
const wait = (condition, ms = 18000) => evaluate('(async()=>{const end=performance.now()+' + ms + ';do{if(' + condition + ')return true;await new Promise(r=>setTimeout(r,100));}while(performance.now()<end);throw Error(' + JSON.stringify('Timed out: ' + condition) + ');})()');
const exists = selector => wait('!!' + select(selector));
const file = transferId => '[data-direction=receive][data-transfer-id=' + JSON.stringify(transferId) + ']';
const settle = () => evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');

function installProbe() {
  const root = document.querySelector('#transfer-app'), input = root.querySelector('textarea');
  const stream = root.querySelector('[data-message-stream]');
  input.value = 'S093 fixture draft: keep this across every cancellation';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const mesh = window.__mesh;
  window.__s093 = { root, input, stream, rows: [...stream.querySelectorAll('[data-message-id]')], selfId: mesh.selfId,
    sockets: mesh.sockets.slice(), pairs: mesh.pairs.map(pair => ({ pair, pc: pair.pc, channels: pair.channels.slice() })),
    preparations: 0, swaps: 0 };
  document.addEventListener('astro:before-preparation', () => window.__s093.preparations++);
  document.addEventListener('astro:before-swap', () => window.__s093.swaps++);
  return true;
}

async function probePage(transferId) {
  const f = window.__s093, mesh = window.__mesh, root = document.querySelector('#transfer-app');
  const more = root.querySelector('dialog[open][aria-label="更多操作"]');
  const confirmation = root.querySelector('dialog[open].transfer-exit-dialog');
  const row = f.stream.querySelector('[data-direction=receive][data-transfer-id="' + transferId + '"]');
  const bytes = new TextEncoder().encode(f.input.value);
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');
  const owner = history.state?.__rsTransferPanel;
  return { url: location.href, screen: root.dataset.screen, connection: root.dataset.connection,
    locked: document.documentElement.classList.contains('rs-lock'), owner,
    menu: more && { same: f.more === more, exitFocus: f.exit === document.activeElement, top: more.scrollTop,
      max: more.scrollHeight - more.clientHeight, grips: more.querySelectorAll('.transfer-dialog-grip').length },
    confirmation: !!confirmation, cancelFocus: !!confirmation && confirmation.querySelector('[data-action=close-dialog]') === document.activeElement,
    sameRoot: root === f.root, sameInput: f.input === root.querySelector('textarea'), sameStream: f.stream === root.querySelector('[data-message-stream]'),
    retainedRows: f.rows.every(row => row.isConnected), draftSha256: hash, scrollTop: f.stream.scrollTop,
    preparations: f.preparations, swaps: f.swaps, selfId: mesh.selfId, sameSelf: f.selfId === mesh.selfId,
    sockets: mesh.sockets.map(s => s.readyState), sameSockets: mesh.sockets.length === f.sockets.length && f.sockets.every((s, n) => s === mesh.sockets[n]),
    pairs: f.pairs.map(({ pc, channels }) => ({ state: pc.connectionState, channels: channels.map(c => ({ label: c.label, state: c.readyState })) })),
    samePairs: mesh.pairs.length === f.pairs.length && f.pairs.every(({pair, pc, channels}, n) =>
      mesh.pairs[n] === pair && pair.pc === pc && pair.channels.length === channels.length && channels.every((c, i) => c === pair.channels[i])),
    leaves: window.__s089.sockets.filter(event => event.direction === 'out' && event.type === 'leave').length,
    protected: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
    width: innerWidth, height: innerHeight, vv: visualViewport.height,
    file: row && { phase: row.dataset.filePhase, stableRow: row === f.fileRow, memberId: row.dataset.memberId, messageId: row.dataset.messageId,
      name: row.querySelector('[data-file-name]')?.getAttribute('aria-label'), progress: row.querySelector('progress')?.value,
      bytesText: row.querySelector('[data-file-bytes]')?.textContent },
    nativeBinaryFrames: mesh.frames.filter(frame => frame.direction === 'received' && frame.channelKind === 'file' && frame.type === 'file-binary' && frame.trusted),
  };
}
const probe = offer => call(probePage, offer?.transferId ?? 'none');

function retained(before, after) {
  for (const key of ['sameRoot', 'sameInput', 'sameStream', 'retainedRows', 'sameSelf', 'sameSockets', 'samePairs']) {
    assert.equal(after[key], true, key);
  }
  for (const key of ['url', 'selfId', 'draftSha256', 'leaves']) assert.equal(after[key], before[key], key);
  assert.equal(after.preparations, 0);
  assert.equal(after.swaps, 0);
  assert.equal(after.screen, 'chat');
  assert.equal(after.connection, 'connected');
  assert.ok(before.scrollTop > 0 && Math.abs(after.scrollTop - before.scrollTop) < 1, 'reading position');
  assert.deepEqual(after.sockets, [1]);
  assert.equal(after.pairs.length, 1);
  assert.equal(after.pairs[0].state, 'connected');
  assert.equal(after.pairs[0].channels.length, 2);
  assert.ok(after.pairs[0].channels.every(channel => channel.state === 'open'));
}
function restored(before, after, expectedPhase) {
  retained(before, after);
  assert.ok(after.protected && after.locked && !after.confirmation);
  assert.ok(after.menu?.same && after.menu.exitFocus && after.menu.grips === 1, 'original menu and exit button focus');
  assert.ok(after.owner?.panel && after.owner.id === before.owner?.id, 'menu history owner');
  assert.ok(Math.abs(after.menu.top - before.menu.top) < 1, 'menu scroll');
  assert.ok(after.file?.stableRow && after.file.phase === expectedPhase, 'original file row and phase');
}
async function protection(label, offer) {
  const before = await probe(offer);
  assert.ok(before.protected, 'beforeunload listener must be active');
  const native = await command('cancelReload');
  assert.deepEqual(native, { type: 'beforeunload', accepted: false, sameDocument: true });
  const after = await probe(offer);
  retained(before, after);
  assert.ok(after.protected && after.file.stableRow);
  report.checks.push({ label, native, before, after });
}
async function sendFile(hold = false) {
  const startedAtMs = Date.now();
  const offer = { ...await peer('send-file', { hold }), startedAtMs };
  report.files.push(offer);
  const row = file(offer.transferId);
  await exists(row + '[data-file-phase=offered]');
  await evaluate('window.__s093.fileRow=' + select(row) + ';true');
  const offered = await probe(offer);
  assert.equal(offered.file.name, offer.name);
  assert.equal(offered.file.phase, 'offered');
  assert.ok(offered.file.stableRow && offered.protected);
  return offer;
}
async function readingPosition() {
  await settle();
  await call(() => {
    const stream = window.__s093.stream;
    stream.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    stream.scrollTop = 120;
    stream.dispatchEvent(new Event('scroll'));
    return true;
  });
  await wait('Math.abs(' + select(stream) + '.scrollTop-120)<1');
}
async function openMore() {
  await touch('.transfer-chat-bar [data-action=more]');
  await exists(more);
  await call(async selector => {
    const dialog = document.querySelector(selector);
    await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
    return true;
  }, more);
  await call(selector => {
    const f = window.__s093;
    f.more = document.querySelector(selector);
    f.exit = f.more.querySelector('[data-action=exit]');
    f.exit.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    return true;
  }, more);
  await settle();
}
async function openConfirmation(offer) {
  const before = await probe(offer);
  assert.ok(before.protected && before.locked && before.menu?.same);
  if (before.menu.max > 0) assert.ok(before.menu.top > 0, 'nonzero position when menu actually overflows');
  await touch(more + ' [data-action=exit]');
  await exists(confirmation);
  await call(async selector => {
    const dialog = document.querySelector(selector);
    await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
    return true;
  }, confirmation);
  const opened = await probe(offer);
  assert.ok(opened.confirmation && opened.cancelFocus && opened.locked);
  return { before, opened };
}
async function nativeDismiss(method) {
  const point = await call((selector, method) => {
    const dialog = document.querySelector(selector), rect = dialog.getBoundingClientRect();
    const grip = dialog.querySelector('.transfer-dialog-grip');
    const gripRect = grip.getBoundingClientRect();
    window.__s093.pointer = null;
    document.addEventListener('pointerdown', event => {
      window.__s093.pointer = { trusted: event.isTrusted, targetDialog: event.target === dialog,
        outside: event.clientY < rect.top, grip: grip.contains(event.target) };
    }, { once: true, capture: true });
    return { x: method === 'backdrop' ? innerWidth / 2 : gripRect.x + gripRect.width / 2,
      y: method === 'backdrop' ? Math.max(3, rect.top - 24) : gripRect.y + gripRect.height / 2,
      dpr: devicePixelRatio, top: screen.height - innerHeight, height: innerHeight };
  }, confirmation, method);
  const x = Math.round(point.x * point.dpr), y = Math.round((point.top + point.y) * point.dpr);
  if (method === 'backdrop') await command('nativeScreenTap', { x, y });
  else {
    assert.ok(point.y + 110 < point.height, 'swipe must fit in the viewport');
    await command('nativeSwipe', { x1: x, y1: y, x2: x, y2: y + Math.round(110 * point.dpr), durationMs: 350 });
  }
  const hit = await evaluate('window.__s093.pointer');
  assert.ok(hit?.trusted && (method === 'backdrop' ? hit.targetDialog && hit.outside : hit.grip), 'native hit: ' + JSON.stringify(hit));
  return { point, hit };
}
async function cancelConfirmation(offer, phase, method) {
  const entry = { phase, method, ...(await openConfirmation(offer)) };
  if (method === 'button') await touch(cancel);
  else if (method === 'back') entry.native = await command('panelBack', { imeVisible: false });
  else entry.native = await nativeDismiss(method);
  await exists(more);
  await call(async selector => {
    const dialog = document.querySelector(selector);
    await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
    return true;
  }, more);
  await settle();
  entry.after = await probe(offer);
  restored(entry.before, entry.after, phase);
  assert.ok(Date.now() - offer.startedAtMs < 120000, 'test exceeded original file activity deadline');
  report.checks.push(entry);
  await save();
  console.log('PASS ' + phase + ' ' + method);
}

async function shortLandscape(offer) {
  await command('rotate', { value: 1 });
  await wait('innerWidth===780&&innerHeight===276');
  await readingPosition();
  await openMore();
  const entry = { label: 'short-landscape', ...(await openConfirmation(offer)) };
  async function focusAndMeasure(selector) {
    return call(selector => {
      const button = document.querySelector(selector);
      button.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      button.focus({ preventScroll: true });
      const r = button.getBoundingClientRect();
      return { width: r.width, height: r.height, visible: button.checkVisibility() && r.top >= 0 && r.bottom <= visualViewport.height,
        focused: document.activeElement === button, hit: button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
    }, selector);
  }
  entry.controls = [await focusAndMeasure(cancel), await focusAndMeasure(confirm)];
  assert.ok(entry.controls.every(button => button.width >= 44 && button.height >= 44 && button.visible && button.focused && button.hit), JSON.stringify(entry.controls));
  await command('panelTab');
  assert.equal(await evaluate('document.activeElement===' + select(cancel)), true);
  await command('panelTab', { shift: true });
  assert.equal(await evaluate('document.activeElement===' + select(confirm)), true);
  await snapshot('03-short-landscape');
  await touch(cancel);
  await exists(more);
  await call(async selector => {
    const dialog = document.querySelector(selector);
    await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
    return true;
  }, more);
  const after = entry.after = await probe(offer);
  restored(entry.before, after, 'offered');
  report.checks.push(entry);
  await touch(more + ' [data-action=close-dialog]');
  await wait('!document.querySelector("dialog[open]")');
  await command('rotate', { value: 0 });
  await wait('innerWidth<innerHeight');
}
const rowAction = (offer, action) => touch(file(offer.transferId) + ' [data-action=' + action + ']');
async function terminal(offer, phase) {
  await exists(file(offer.transferId) + '[data-file-phase=' + phase + ']');
  await wait('window.dispatchEvent(new Event("beforeunload",{cancelable:true}))');
}
async function transferInProgress(offer) {
  const deadline = offer.startedAtMs + 120000;
  while (Date.now() < deadline - 45000) {
    const source = await peer('file-status');
    const receiver = await probe(offer);
    if (source.gate.holding && source.wire.payloadBytes > 0 && receiver.file?.phase === 'transferring' && receiver.file.progress > 0 && receiver.nativeBinaryFrames.length) {
      assert.ok(source.wire.payloadBytes < offer.sizeBytes, 'transferred a positive subset of the file');
      assert.equal(source.transferId, offer.transferId);
      assert.ok(receiver.nativeBinaryFrames.every(frame => frame.remoteMemberId === receiver.file.memberId));
      return { source, receiver };
    }
    await delay(200);
  }
  throw Error('No held transfer with both real RTC frames and positive receiver progress');
}

let stage = 'launch';
try {
  ready = await backend.ready(180000);
  report.room = { url: ready.androidUrl, roomCode: ready.roomCode };
  await writeFile(readyPath, JSON.stringify(ready), { mode: 0o600 });
  driver = start(['scripts/verify/verify-transfer-rooms-android.mjs', out, readyPath]);
  report.driverPid = driver.pid;
  await driver.ready(120000);
  stage = 'join';
  await touch('[data-action=join-shared]');
  await wait(select(room) + '.dataset.connection==="connected"&&__mesh.pairs.length===1&&__mesh.validChannels(__mesh.pairs[0].channels)');
  for (let n = 1; n <= 12; n++) {
    await peer('send', { text: 'S093 reading fixture ' + n + '\nFile exit confirmation must retain the draft and reading position.' });
  }
  await wait('document.querySelectorAll("[data-message-id] .transfer-message-text").length>=12');
  await evaluate('document.fonts.ready.then(()=>true)');
  await call(installProbe);
  await readingPosition();
  report.initial = await probe();
  report.peerBefore = await peer('status');
  assert.equal(report.initial.protected, false);

  stage = 'offered and landscape';
  const offered = await sendFile();
  await readingPosition();
  await protection('offered protection', offered);
  await openMore();
  for (const method of ['button', 'back', 'backdrop', 'swipe']) await cancelConfirmation(offered, 'offered', method);
  await snapshot('02-offered-restored');
  await touch(more + ' [data-action=close-dialog]');
  await wait('!document.querySelector("dialog[open]")');
  await shortLandscape(offered);
  await rowAction(offered, 'reject-file');
  await terminal(offered, 'rejected');

  stage = 'transferring';
  const active = await sendFile(true);
  await rowAction(active, 'accept-file');
  report.activeBefore = await transferInProgress(active);
  await readingPosition();
  await protection('transferring protection', active);
  await openMore();
  for (const method of ['button', 'back']) await cancelConfirmation(active, 'transferring', method);
  report.activeAfter = await transferInProgress(active);
  await snapshot('04-transferring-restored');
  await touch(more + ' [data-action=close-dialog]');
  await wait('!document.querySelector("dialog[open]")');
  await rowAction(active, 'cancel-file');
  await exists(file(active.transferId) + '[data-file-phase=cancelled]');
  report.released = await peer('release-file');
  assert.equal(report.released.released, true);
  await terminal(active, 'cancelled');

  stage = 'confirmed leave';
  const last = await sendFile();
  await readingPosition();
  await openMore();
  const leaving = report.leaving = await openConfirmation(last);
  await touch(confirm);
  await wait(select(room) + '.dataset.screen==="lobby"&&__mesh.sockets.every(s=>s.readyState===3)&&__mesh.pairs.every(p=>p.pc.connectionState==="closed"&&p.channels.every(c=>c.readyState==="closed"))');
  await wait('history.state?.__rsTransferPanel?.panel!==true');
  const left = leaving.after = await probe(last);
  assert.equal(left.leaves, leaving.before.leaves + 1);
  assert.ok(!left.confirmation && !left.menu && !left.locked && !left.protected);
  assert.equal(left.preparations, 0);
  assert.equal(left.swaps, 0);
  await snapshot('05-confirmed-exit');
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
    try { report.failureObservation = await probe(report.files.at(-1)); } catch {}
    try { await snapshot('99-failure'); } catch {}
  }
} finally {
  if (driver) {
    try { report.cleanup.driver = await driver.finish({ op: 'finish', passed: report.passed, review: 'S093 native file exit confirmation' }, 60000); }
    catch (error) { report.cleanup.driverError = error.message; report.passed = false; }
  }
  try { report.cleanup.backend = await backend.finish({ op: 'finish' }, 90000); }
  catch (error) { report.cleanup.backendError = error.message; report.passed = false; }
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
  await save();
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, out, failure: report.failure }));
  process.exitCode = report.passed ? 0 : 1;
}
