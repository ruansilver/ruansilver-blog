import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const source = await readFile('scripts/verify/transfer-product-bootstrap-probe.mjs', 'utf8');
const out = path.resolve('output/transfer-bootstrap-resume', `run-${process.pid}`);
await mkdir(out, { recursive: true });
const report = { passed: true, checks: [],
  scope: 'Verification-only bootstrap socket metadata and bounded native reference retention. Deterministic socket/peer fixtures, with real native RTC/File continuity exercised by the separate product long run.' };
async function check(name, work) {
  try { await work(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
class Socket extends EventTarget {
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = Socket.OPEN;
  close(code, reason) { this.readyState = Socket.CLOSING; this.closedWith = { code, reason }; }
}
const socketStart = source.indexOf("const socketDescriptor = Object.getOwnPropertyDescriptor(window, 'WebSocket');");
const socketEnd = source.indexOf('\nfunction selection(event)', socketStart);
assert.ok(socketStart >= 0 && socketEnd > socketStart);
function socketFixture() {
  const window = { WebSocket: Socket }, failures = [], counts = { socketsCreated: 0, socketsClosed: 0 };
  const run = new Function('window', 'WebSocket', 'counts', 'requireExact',
    'const originals = [], resumeAcceptances = new Array(32).fill(null); let socket = null, resumeAcceptanceCount = 0; '
      + source.slice(socketStart, socketEnd) + '; return { current: () => socket, '
      + 'metadata: () => ({ count: resumeAcceptanceCount, values: resumeAcceptances.filter(Boolean) }) };')(
    window, Socket, counts, (value, reason) => { if (!value) failures.push(reason); });
  return { ...run, window, failures, counts };
}
const acceptance = (type = 'join-accepted') => ({ type, memberId: 'self', authorizationExpiresAtMs: 1234567890,
  resumeToken: 'excluded-secret-token', members: [{ memberId: 'self', rtcGeneration: 'rtc-generation' }],
  ignored: 'excluded-extra-field' });
const receive = (socket, frame) => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));

await check('closing-socket-permits-normal-rotation-and-open-owner-still-fails', () => {
  for (const readyState of [Socket.CLOSING, Socket.CLOSED, Socket.OPEN]) {
    const fixture = socketFixture();
    const first = new fixture.window.WebSocket('ws://fixture');
    first.readyState = readyState;
    const second = new fixture.window.WebSocket('ws://fixture');
    assert.ok(first instanceof Socket); assert.ok(second instanceof Socket);
    assert.equal(fixture.current(), second);
    assert.equal(fixture.counts.socketsCreated, 2);
    assert.deepEqual(fixture.failures, readyState === Socket.OPEN ? ['single-room-socket'] : []);
    first.dispatchEvent(new Event('close'));
    first.dispatchEvent(new Event('close'));
    second.dispatchEvent(new Event('close'));
    assert.equal(fixture.counts.socketsClosed, 2);
  }
});
await check('accepted-metadata-projects-only-noncredential-fields-and-original-generation', () => {
  const fixture = socketFixture();
  const first = new fixture.window.WebSocket('ws://fixture');
  const beforeEpochMs = Date.now(), beforeMs = performance.now();
  receive(first, acceptance());
  first.readyState = Socket.CLOSING;
  const second = new fixture.window.WebSocket('ws://fixture');
  receive(second, acceptance('resume-accepted'));
  const metadata = fixture.metadata();
  assert.equal(metadata.count, 2);
  assert.deepEqual(metadata.values.map(value => value.socketGeneration), [1, 2]);
  for (const value of metadata.values) {
    assert.equal(value.memberId, 'self'); assert.equal(value.rtcGeneration, 'rtc-generation');
    assert.equal(value.authorizationExpiresAtMs, 1234567890); assert.equal(value.leaseExpiresAtMs, null);
    assert.ok(value.observedEpochMs >= beforeEpochMs); assert.ok(value.observedAtMs >= beforeMs);
    assert.deepEqual(Object.keys(value).sort(), ['type', 'socketGeneration', 'memberId', 'rtcGeneration',
      'leaseExpiresAtMs', 'authorizationExpiresAtMs', 'observedAtMs', 'observedEpochMs'].sort());
  }
  assert.equal(JSON.stringify(metadata).includes('excluded-'), false);
  assert.deepEqual(fixture.failures, []);
});
await check('metadata-ignores-nonacceptances-and-stops-at-the-fixed-capacity', () => {
  const fixture = socketFixture(), socket = new fixture.window.WebSocket('ws://fixture');
  socket.dispatchEvent(new MessageEvent('message', { data: 'invalid-json' }));
  for (const frame of [null, 1, 'other', { type: 'peer-list' }]) receive(socket, frame);
  assert.equal(fixture.metadata().count, 0);
  for (let index = 0; index < 33; index++) receive(socket, acceptance());
  assert.equal(fixture.metadata().count, 33);
  assert.equal(fixture.metadata().values.length, 32);
  assert.deepEqual(fixture.failures, ['resume-metadata-capacity']);
});

const functionsStart = source.indexOf('function resumeMetadata()');
const functionsEnd = source.indexOf('\nwindow.__transferProductBootstrap =', functionsStart);
assert.ok(functionsStart >= 0 && functionsEnd > functionsStart);
function continuityFixture() {
  const peer = { id: 'peer', pc: {}, channel: { readyState: 'open' }, fileChannel: { readyState: 'open' } };
  const transfer = { offer: { transferId: 'transfer' } };
  const peers = [peer], directions = [{ transfer }], retiringPeers = new WeakSet();
  const counts = { socketsCreated: 1 }, socket = new Socket();
  const api = new Function('peers', 'retiringPeers', 'directions', 'counts', 'socket', 'WebSocket',
    'let memberId = "self", resumeBaseline = null, resumeAcceptanceCount = 0; const resumeAcceptances = new Array(32).fill(null); '
      + source.slice(functionsStart, functionsEnd)
      + '; return { captureResumeContinuity, resumeContinuity, closeRoomSocket, setMember(value) { memberId = value; } };')(
    peers, retiringPeers, directions, counts, socket, Socket);
  return { ...api, peer, transfer, peers, directions, counts, socket, retiringPeers };
}
await check('capture-requires-current-member-native-peers-open-channels-and-transfer', () => {
  for (const fault of ['member', 'peer', 'channel', 'transfer']) {
    const fixture = continuityFixture();
    if (fault === 'member') fixture.setMember(null);
    if (fault === 'peer') fixture.peers.fill(null);
    if (fault === 'channel') fixture.peer.fileChannel.readyState = 'closed';
    if (fault === 'transfer') fixture.directions.fill(null);
    assert.equal(fixture.resumeContinuity().captured, false);
    assert.throws(() => fixture.captureResumeContinuity(), /Expected joined/);
  }
});
await check('one-reference-baseline-preserves-final-transfer-identity-after-normal-owner-release', () => {
  const fixture = continuityFixture(), captured = fixture.captureResumeContinuity();
  for (const key of ['captured', 'sameMember', 'samePeers', 'sameChannels', 'channelsOpen', 'transferIdsPreserved']) {
    assert.equal(captured[key], true);
  }
  assert.deepEqual(captured.transferIds, ['transfer']);
  assert.throws(() => fixture.captureResumeContinuity(), /already captured/);
  fixture.counts.socketsCreated = 3;
  fixture.directions.fill(null);
  const afterSaved = fixture.resumeContinuity();
  assert.equal(afterSaved.baselineSocketGeneration, 1); assert.equal(afterSaved.socketGeneration, 3);
  assert.equal(afterSaved.socketsCreated, 3); assert.equal(afterSaved.transferIdsPreserved, true);
  assert.deepEqual(afterSaved.transferIds, ['transfer']); assert.deepEqual(afterSaved.remainingTransferIds, []);
  assert.equal('peer' in captured, false); assert.equal('pc' in captured, false);
});
await check('continuity-detects-member-PC-channel-and-active-transfer-replacement', () => {
  for (const fault of ['member', 'pc', 'channel', 'retired', 'transfer', 'transfer-id']) {
    const fixture = continuityFixture(); fixture.captureResumeContinuity();
    if (fault === 'member') fixture.setMember('other');
    if (fault === 'pc') fixture.peer.pc = {};
    if (fault === 'channel') fixture.peer.channel = { readyState: 'open' };
    if (fault === 'retired') fixture.retiringPeers.add(fixture.peer);
    if (fault === 'transfer') fixture.directions[0] = { transfer: { offer: { transferId: 'transfer' } } };
    if (fault === 'transfer-id') fixture.transfer.offer.transferId = 'other';
    const result = fixture.resumeContinuity();
    const key = { member: 'sameMember', pc: 'samePeers', channel: 'sameChannels', retired: 'samePeers',
      transfer: 'transferIdsPreserved', 'transfer-id': 'transferIdsPreserved' }[fault];
    assert.equal(result[key], false, fault);
  }
});
await check('close-invokes-current-open-socket-once-with-real-clock-metadata', () => {
  const fixture = continuityFixture(), beforeMs = performance.now(), beforeEpochMs = Date.now();
  const result = fixture.closeRoomSocket();
  assert.deepEqual(fixture.socket.closedWith, { code: 4000, reason: 'verify-resume-continuity' });
  assert.equal(result.socketGeneration, 1);
  assert.ok(result.invokedAtMs >= beforeMs); assert.ok(result.invokedEpochMs >= beforeEpochMs);
  assert.throws(() => fixture.closeRoomSocket(), /Expected one open/);
});
await check('restore-releases-the-only-retained-native-reference-baseline', () => {
  const restoreStart = source.indexOf('function restore()');
  const restoreEnd = source.indexOf('\nfunction resumeMetadata()', restoreStart);
  const run = new Function('measurement', 'originals', 'document', 'window',
    'const lifecycle = { sequence: 0 }, counts = { sentinelRestores: 0 }, sources = [], directions = [], peers = []; '
      + 'let restored = false, reinstallationFailed = false, selected = [], mountOwner, mountSignal, saveSignal, socket, resumeBaseline = {}; '
      + 'function selection() {} function unhandled() {} function sameDescriptor() { return true; } function requireExact() {} '
      + source.slice(restoreStart, restoreEnd) + '; restore(); return { restored, resumeBaseline };')(
    { snapshot: () => ({ restored: true }) }, [], { removeEventListener() {} }, { removeEventListener() {} });
  assert.deepEqual(run, { restored: true, resumeBaseline: null });
});
await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
