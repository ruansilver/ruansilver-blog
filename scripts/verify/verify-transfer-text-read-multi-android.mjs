import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { startAndroidVerificationProcess as start } from './android-verification-process.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

const out = resolve(process.argv[2] || 'output/transfer-read-multi-android-' + Date.now());
await mkdir(out, { recursive: true });
const stateRoot = await mkdtemp(join(tmpdir(), 'transfer-read-multi-android-'));
const readyPath = join(out, 'room-ready.json');
const report = { startedAt: new Date().toISOString(), checks: [], cleanup: {},
  boundary: 'Physical Android ADB tap/swipe/text input with two independent desktop contexts in one local system Chrome. Real local Pages/DO/RTC. Desktop mouse activity is separately identified. Receipt target identities come from the rendered product model; frame metadata checks member/sequence/digest but does not independently bind every frame to a native channel instance. The reconstructed old read only tests the closed-channel send barrier, not a late callback delivered to the product. No CDP touch, artificial read capture, production Access or three-device claim.' };
const exec = promisify(execFile), serial = process.env.ANDROID_SERIAL || '3a8ed65';
const adb = async (...args) => (await exec('adb', ['-s', serial, ...args], { timeout: 25000 })).stdout.trim();
let driver, backend, stage = 'preflight';
const command = (op, options = {}) => driver.request({ op, ...options });
const peer = (index, op, options = {}) => backend.request({ peer: index, op, ...options });
const call = (fn, arg = null) => command('eval', { expression: '(' + fn.toString() + ')(' + JSON.stringify(arg) + ')' });
const digest = text => createHash('sha256').update(JSON.stringify(text)).digest('hex');
const check = text => { report.checks.push(text); console.log('PASS ANDROID MULTI READ: ' + text); };

function readPhone() {
  return { screen: document.querySelector('#transfer-app')?.dataset.screen, memberId: window.__mesh.selfId,
    epoch: performance.timeOrigin, members: window.__mesh.members.map(({ memberId }) => memberId),
    peers: window.__mesh.pairs.map(({ index, remoteMemberId, pc, channels }) => ({ index, remoteMemberId,
      connection: pc.connectionState, valid: window.__mesh.validChannels(channels) })),
    frames: window.__mesh.frames.filter(frame => frame.channelKind === 'text'), errors: window.__mesh.errors,
    messageIds: Array.from(document.querySelectorAll('[data-message-id]'), row => row.dataset.messageId),
    messages: Array.from(document.querySelectorAll('[data-message-id].is-own:has(.transfer-message-text)'), row => ({
      id: row.dataset.messageId, targets: Array.from(row.querySelectorAll('[data-receipt-target]'), target => ({
        identity: JSON.parse(target.dataset.receiptTarget), memberId: target.dataset.memberId,
        ack: target.querySelector('[data-receipt-ack]').dataset.receiptAck,
        read: target.querySelector('[data-receipt-read]').dataset.receiptRead,
      })),
    })), activity: window.__multiReadActivity ?? [],
  };
}
const phone = () => call(readPhone);
const textFrames = (state, { type, direction, memberId, sequence, hash }) => state.frames.filter(frame => frame.type === type
  && frame.direction === direction && (memberId === undefined || frame.remoteMemberId === memberId)
  && (sequence === undefined || frame.sequence === sequence) && (hash === undefined || frame.textSha256 === hash));

function freezeReceiptTargets(message, expectedMembers) {
  assert.ok(message?.id && Array.isArray(message.targets));
  assert.equal(new Set(expectedMembers).size, expectedMembers.length);
  assert.deepEqual(message.targets.map(target => target.memberId).sort(), [...expectedMembers].sort());
  const identities = message.targets.map(target => {
    assert.equal(target.identity.length, 3);
    const [memberId, rtcGeneration, peerConnectionId] = target.identity;
    assert.equal(memberId, target.memberId);
    assert.ok(typeof rtcGeneration === 'string' && rtcGeneration.length > 0);
    assert.ok(Number.isSafeInteger(peerConnectionId) && peerConnectionId > 0);
    assert.equal(target.ack, 'confirmed');
    return Object.freeze([...target.identity]);
  }).sort((a, b) => a[0].localeCompare(b[0]));
  return Object.freeze({ id: message.id, members: Object.freeze([...expectedMembers].sort()), identities: Object.freeze(identities) });
}
function assertFrozenReceipt(state, frozen) {
  const message = state.messages.find(message => message.id === frozen.id);
  assert.ok(message, 'the exact original message remains');
  assert.deepEqual(freezeReceiptTargets(message, frozen.members), frozen);
  return message;
}
const nativeTap = async selector => {
  const point = await call(selector => {
    const element = document.querySelector(selector);
    if (!element) throw Error('Missing native target: ' + selector);
    element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const rect = element.getBoundingClientRect(), viewport = visualViewport;
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    if (!element.checkVisibility() || element.disabled || !element.contains(document.elementFromPoint(x, y))
      || y < viewport.offsetTop || y >= viewport.offsetTop + viewport.height) throw Error('Native target is covered');
    return { x, y };
  }, selector);
  return command('nativeTapCss', point);
};
const hideIme = async () => {
  if ((await adb('shell', 'dumpsys', 'input_method')).includes('mInputShown=true')) await command('back');
  await until(() => call(() => visualViewport.height > 500), 'portrait IME hidden');
};
const swipe = async () => {
  await hideIme();
  const point = await call(() => {
    const rect = document.querySelector('[data-message-stream]').getBoundingClientRect();
    return { x1: rect.x + rect.width / 2, x2: rect.x + rect.width / 2,
      y1: rect.y + rect.height / 2 + 35, y2: rect.y + rect.height / 2 - 65, durationMs: 500 };
  });
  return command('nativeSwipeCss', point);
};

async function desktopSend(index, text) {
  const before = { sender: await peer(index, 'status'), phone: await phone(), other: await peer(1 - index, 'status') };
  const expectedMembers = [before.phone.memberId, before.other.selfId];
  const sent = await peer(index, 'send', { text }), hash = sent.textSha256;
  const sender = await until(async () => {
    const state = await peer(index, 'status');
    const own = state.messages.at(-1);
    return own?.targets.length === 2 && !before.sender.messages.some(message => message.id === own.id)
      && own.targets.every(target => target.ack === 'confirmed') && state;
  }, 'desktop broadcast two exact ACKs');
  const message = sender.messages.at(-1);
  const targets = freezeReceiptTargets(message, expectedMembers);
  const received = await until(async () => {
    const state = await phone();
    const frames = textFrames(state, { type: 'text', direction: 'received', memberId: sender.selfId, hash });
    return frames.length === 1 && frames[0].textSha256 && { state, frame: frames[0] };
  }, 'Android received exact sender and digest');
  const sequence = received.frame.sequence, phoneId = received.state.memberId;
  assert.equal(phoneId, before.phone.memberId);
  assert.equal(received.state.messageIds.filter(id => id === message.id).length, 1);
  assert.deepEqual(textFrames(sender, { type: 'text', direction: 'sent', sequence, hash }).map(frame => frame.remoteMemberId).sort(), [...expectedMembers].sort());
  assert.equal(textFrames(sender, { type: 'text', direction: 'sent', memberId: phoneId, sequence, hash }).length, 1);
  assert.equal(textFrames(sender, { type: 'text-ack', direction: 'received', memberId: phoneId, sequence }).length, 1);
  assert.equal(textFrames(received.state, { type: 'text-ack', direction: 'sent', memberId: sender.selfId, sequence }).length, 1);
  const other = await peer(1 - index, 'status');
  assert.equal(other.selfId, before.other.selfId);
  assert.equal(other.messageIds.filter(id => id === message.id).length, 1);
  assert.equal(textFrames(other, { type: 'text', direction: 'received', memberId: sender.selfId, sequence, hash }).length, 1);
  assert.equal(textFrames(other, { type: 'text-ack', direction: 'sent', memberId: sender.selfId, sequence }).length, 1);
  assert.equal(textFrames(sender, { type: 'text-ack', direction: 'received', memberId: other.selfId, sequence }).length, 1);
  return { index, senderId: sender.selfId, phoneId, sequence, hash, messageId: message.id, targets, sender, received, other };
}
async function assertPhoneRead(message, expected) {
  const state = await peer(message.index, 'status');
  const own = assertFrozenReceipt(state, message.targets);
  const target = own.targets.find(target => target.memberId === message.phoneId);
  assert.equal(target?.ack, 'confirmed'); assert.equal(target?.read, expected);
  const phoneState = await phone();
  const received = textFrames(state, { type: 'text-read', direction: 'received', memberId: message.phoneId, sequence: message.sequence });
  const sent = textFrames(phoneState, { type: 'text-read', direction: 'sent', memberId: message.senderId, sequence: message.sequence });
  assert.equal(received.length, expected === 'read' ? 1 : 0); assert.equal(sent.length, received.length);
  return { target, received, sent };
}
async function waitPhoneRead(message) {
  return until(async () => {
    const state = await peer(message.index, 'status');
    return state.messages.find(item => item.id === message.messageId)?.targets
      .some(target => target.memberId === message.phoneId && target.read === 'read');
  }, 'exact Android per-sender read');
}
async function sendPhone(text) {
  const before = { phone: await phone(), peers: [await peer(0, 'status'), await peer(1, 'status')] };
  const expectedMembers = before.peers.map(peer => peer.selfId);
  await hideIme(); await nativeTap('textarea');
  await adb('shell', 'input', 'text', text);
  await until(() => call(text => document.querySelector('textarea').value === text, text), 'physical text entry');
  await hideIme(); await nativeTap('[data-action=send]'); await hideIme();
  const state = await until(async () => {
    const value = await phone(), message = value.messages.at(-1);
    return message?.targets.length === 2 && !before.phone.messages.some(old => old.id === message.id)
      && message.targets.every(target => target.ack === 'confirmed')
      && textFrames(value, { type: 'text', direction: 'sent', hash: digest(text) }).length === 2 && value;
  }, 'Android broadcast two ACKs');
  const message = state.messages.at(-1), sent = textFrames(state, { type: 'text', direction: 'sent', hash: digest(text) });
  const targets = freezeReceiptTargets(message, expectedMembers);
  assert.deepEqual(sent.map(frame => frame.remoteMemberId).sort(), [...expectedMembers].sort());
  assert.equal(new Set(sent.map(frame => frame.sequence)).size, 1);
  for (const frame of sent) assert.equal(textFrames(state, { type: 'text-ack', direction: 'received', memberId: frame.remoteMemberId,
    sequence: frame.sequence }).length, 1);
  const copies = [];
  for (const index of [0, 1]) {
    const remote = await peer(index, 'status');
    assert.equal(remote.selfId, before.peers[index].selfId);
    assert.equal(remote.messageIds.filter(id => id === message.id).length, 1);
    assert.equal(textFrames(remote, { type: 'text', direction: 'received', memberId: state.memberId, sequence: sent[0].sequence, hash: digest(text) }).length, 1);
    assert.equal(textFrames(remote, { type: 'text-ack', direction: 'sent', memberId: state.memberId, sequence: sent[0].sequence }).length, 1);
    copies.push(remote);
  }
  return { state, message, targets, sequence: sent[0].sequence, sent, copies };
}

try {
  const devices = await adb('get-state'); assert.equal(devices, 'device');
  report.device = { serial, model: await adb('shell', 'getprop', 'ro.product.model'),
    android: await adb('shell', 'getprop', 'ro.build.version.release'),
    chrome: (await adb('shell', 'dumpsys', 'package', 'com.android.chrome')).match(/versionName=(\S+)/)?.[1] };
  stage = 'backend';
  backend = start(['scripts/verify/verify-transfer-rooms.mjs', '--android-room'], { readyPrefix: 'TRANSFER_ANDROID_ROOM ',
    replyPrefix: 'TRANSFER_ANDROID_PEER ', onRun: run => { report.backendRun = run; },
    env: { ...process.env, TRANSFER_VERIFY_STATE_ROOT: stateRoot, TRANSFER_ANDROID_TEXT_PEERS: '2' } });
  const ready = await backend.ready(180000);
  await writeFile(readyPath, JSON.stringify(ready), { mode: 0o600 });
  driver = start(['scripts/verify/verify-transfer-rooms-android.mjs', out, readyPath]);
  await driver.ready(120000); await command('rotate', { value: 0 });
  stage = 'join'; await nativeTap('[data-action=join-shared]');
  await until(async () => (await phone()).peers.filter(peer => peer.connection === 'connected' && peer.valid).length === 2, 'Android two native text peers');
  report.initial = { phone: await phone(), peers: [await peer(0, 'status'), await peer(1, 'status')] };
  assert.equal(new Set([report.initial.phone.memberId, ...report.initial.peers.map(state => state.selfId)]).size, 3);
  await call(() => {
    window.__multiReadActivity = [];
    for (const type of ['touchstart', 'touchmove', 'touchend', 'pointermove', 'pointercancel', 'click'])
      document.addEventListener(type, event => window.__multiReadActivity.push({ type, trusted: event.isTrusted,
        pointerType: event.pointerType, visible: document.visibilityState, atMs: performance.now() }), true);
  });
  stage = 'multi-sender-negative';
  const first = [];
  for (const index of [0, 1]) first.push(await desktopSend(index, 'S011 from ' + index + '\n' + 'Earlier received text waits for a physical swipe.\n'.repeat(10)));
  await delay(500); for (const message of first) await assertPhoneRead(message, 'unread');
  await nativeTap('[data-room-code-value]'); await delay(500);
  for (const message of first) await assertPhoneRead(message, 'unread');
  check('two independent senders receive Android ACKs while stationary and native taps preserve unread');
  stage = 'multi-sender-swipe'; report.firstSwipe = await swipe();
  for (const message of first) await waitPhoneRead(message);
  report.firstReads = []; for (const message of first) report.firstReads.push(await assertPhoneRead(message, 'read'));
  assert.ok((await phone()).activity.some(event => event.type === 'touchmove' && event.trusted));
  check('one physical swipe reads the prior exact sequence for each sender; both frozen target identities remain unchanged');
  const later = [];
  for (const index of [0, 1]) later.push(await desktopSend(index, 'After Android swipe from peer ' + index));
  await delay(500); await nativeTap('[data-room-code-value]'); await delay(500);
  for (const message of later) await assertPhoneRead(message, 'unread');
  await swipe(); for (const message of later) await waitPhoneRead(message);
  report.laterReads = []; for (const message of later) report.laterReads.push(await assertPhoneRead(message, 'read'));
  check('later messages from both senders wait for the next physical swipe');
  await command('snapshot', { name: 'android-three-members-read' });

  stage = 'android-broadcast-partial';
  const outgoing = report.outgoing = await sendPhone('S011_android_three_members');
  assert.ok(outgoing.message.targets.every(target => target.read === 'unread'));
  await peer(0, 'read-text', { memberId: outgoing.state.memberId, sequence: outgoing.sequence });
  await until(async () => (await phone()).messages.find(message => message.id === outgoing.message.id)?.targets
    .find(target => target.memberId === report.initial.peers[0].selfId)?.read === 'read', 'only first desktop reads');
  const partial = assertFrozenReceipt(await phone(), outgoing.targets);
  assert.equal(partial.targets.find(target => target.memberId === report.initial.peers[1].selfId).read, 'unread');
  report.partial = partial;
  await peer(1, 'read-text', { memberId: outgoing.state.memberId, sequence: outgoing.sequence });
  await until(async () => (await phone()).messages.find(message => message.id === outgoing.message.id)?.targets.every(target => target.read === 'read'), 'both desktops read');
  report.complete = await phone();
  assertFrozenReceipt(report.complete, outgoing.targets);
  for (const target of outgoing.message.targets) {
    assert.equal(textFrames(report.complete, { type: 'text-read', direction: 'received', memberId: target.memberId, sequence: outgoing.sequence }).length, 1);
  }
  check('Android broadcast preserves distinct per-target ACK, partial read and complete read');

  stage = 'retired-member';
  const frozen = report.frozen = await sendPhone('S011_frozen_old_membership');
  const oldMember = report.initial.peers[1].selfId;
  assert.equal(frozen.message.targets.find(target => target.memberId === oldMember).read, 'unread');
  report.retainedRead = await peer(1, 'retain-read', { memberId: frozen.state.memberId, sequence: frozen.sequence });
  report.leave = await peer(1, 'leave');
  await until(async () => !(await phone()).members.includes(oldMember), 'Android observes departed desktop member');
  report.afterLeave = await phone();
  assertFrozenReceipt(report.afterLeave, outgoing.targets);
  assert.equal(assertFrozenReceipt(report.afterLeave, frozen.targets).targets.find(target => target.memberId === oldMember).read, 'unread');
  report.rejoined = await peer(1, 'rejoin');
  assert.notEqual(report.rejoined.selfId, oldMember);
  await until(async () => (await phone()).peers.some(peer => peer.remoteMemberId === report.rejoined.selfId && peer.connection === 'connected' && peer.valid), 'fresh member native channels');
  report.beforeFreshSend = await phone();
  assertFrozenReceipt(report.beforeFreshSend, outgoing.targets);
  assert.equal(assertFrozenReceipt(report.beforeFreshSend, frozen.targets).targets.find(target => target.memberId === oldMember).read, 'unread');
  const fresh = report.fresh = await sendPhone('S011_fresh_membership');
  assert.ok(fresh.message.targets.some(target => target.memberId === report.rejoined.selfId));
  assert.ok(!fresh.message.targets.some(target => target.memberId === oldMember));
  assert.deepEqual(fresh.targets.identities.find(identity => identity[0] === report.initial.peers[0].selfId),
    frozen.targets.identities.find(identity => identity[0] === report.initial.peers[0].selfId));
  assert.notDeepEqual(fresh.targets.identities.find(identity => identity[0] === report.rejoined.selfId),
    frozen.targets.identities.find(identity => identity[0] === oldMember));
  report.retiredReplay = await peer(1, 'replay-retired-read');
  assert.equal(report.retiredReplay.readyState, 'closed'); assert.equal(report.retiredReplay.sent, false);
  assert.equal(report.retiredReplay.error, 'InvalidStateError');
  report.afterClosedChannelAttempt = await phone();
  assertFrozenReceipt(report.afterClosedChannelAttempt, outgoing.targets);
  assertFrozenReceipt(report.afterClosedChannelAttempt, frozen.targets);
  assertFrozenReceipt(report.afterClosedChannelAttempt, fresh.targets);
  await peer(1, 'read-text', { memberId: fresh.state.memberId, sequence: fresh.sequence });
  await until(async () => (await phone()).messages.find(message => message.id === fresh.message.id)?.targets
    .find(target => target.memberId === report.rejoined.selfId)?.read === 'read', 'new identity read receipt');
  const current = await phone();
  assertFrozenReceipt(current, outgoing.targets);
  assert.equal(assertFrozenReceipt(current, frozen.targets).targets.find(target => target.memberId === oldMember).read, 'unread');
  assert.equal(assertFrozenReceipt(current, fresh.targets).targets.find(target => target.memberId === report.initial.peers[0].selfId).read, 'unread');
  report.afterRejoin = current;
  check('member exit/rejoin preserves complete frozen receipt identities; the original closed channel rejects a reconstructed read before delivery');
  await command('snapshot', { name: 'android-membership-read-isolation' });
  stage = 'exit'; await nativeTap('.transfer-chat-bar [data-action=exit]');
  await until(async () => { const state = await phone(); return state.screen === 'lobby' && state.peers.every(peer => peer.connection === 'closed'); }, 'Android native exit cleanup');
  report.final = await phone(); assert.deepEqual(report.final.errors, []);
  report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { stage, message: error.message, stack: error.stack }; console.error(stage, error);
  if (driver) {
    try { report.failureState = await phone(); await command('snapshot', { name: 'failure' }); } catch {}
  }
} finally {
  if (driver) try { report.cleanup.driver = await driver.finish({ op: 'finish', passed: report.passed, review: report.boundary }, 60000); }
  catch (error) { report.cleanup.driverError = error.message; }
  if (backend) try { report.cleanup.backend = await backend.finish({ op: 'finish' }, 60000); }
  catch (error) { report.cleanup.backendError = error.message; }
  if (!backend || report.cleanup.backend?.code === 0) { await rm(stateRoot, { recursive: true, force: true }); report.cleanup.stateRootRemoved = true; }
  await rm(readyPath, { force: true }); report.cleanup.readyRemoved = true;
  if (backend) await writeFile(join(out, 'backend.log'), backend.log);
  if (report.cleanup.backend?.code !== 0 || report.cleanup.driver?.code !== 0 || report.cleanup.driver?.finished?.passed !== true) report.passed = false;
  report.finishedAt = new Date().toISOString();
  await writeFile(join(out, 'multi-read.json'), JSON.stringify(report, null, 2) + '\n');
  if (!report.passed) process.exitCode = 1;
}
