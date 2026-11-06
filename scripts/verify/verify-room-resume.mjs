import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { RoomMembership } from '../../workers/transfer-room/room-membership.mjs';

// Production membership and Access verification run against a serialized DO
// fixture. Advancing this process's clock does not certify real elapsed time.
const startedAtMs = performance.now();
const NativeDate = globalThis.Date;
const NativeResponse = globalThis.Response;
const NativeWebSocket = globalThis.WebSocket;
const NativeWebSocketPair = globalThis.WebSocketPair;
const initialTimeMs = NativeDate.now();
let nowMs = initialTimeMs;
const servers = [];
const results = [];
let stage = 'setup';

class FixtureDate extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [nowMs])); }
  static now() { return nowMs; }
}

class FixtureSocket {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = FixtureSocket.OPEN;
  frames = [];
  attachment = null;
  closures = [];
  serializeAttachment(value) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  send(value) {
    if (this.readyState !== FixtureSocket.OPEN) throw new Error('fixture socket is closed');
    this.frames.push(JSON.parse(value));
  }
  close(code, reason) {
    this.closures.push({ code, reason });
    this.readyState = FixtureSocket.CLOSED;
  }
}

class FixtureSocketPair {
  constructor() {
    const client = new FixtureSocket();
    const server = new FixtureSocket();
    client.server = server;
    return { 0: client, 1: server };
  }
}

function fixtureResponse(body, options = {}) {
  if (options.status === 101) return { status: 101, webSocket: options.webSocket };
  return new NativeResponse(body, options);
}
fixtureResponse.prototype = NativeResponse.prototype;
Object.setPrototypeOf(fixtureResponse, NativeResponse);

function createContext() {
  const values = new Map();
  const sockets = [];
  let queue = Promise.resolve();
  const context = {
    values, sockets, alarmAtMs: null, serializedCalls: 0,
    failures: { put: 0, setAlarm: 0, deleteAll: 0 },
    storage: {
      get: async (key) => structuredClone(values.get(key)),
      put: async (key, value) => {
        failStorageOperation('put');
        values.set(key, structuredClone(value));
      },
      delete: async (key) => values.delete(key),
      deleteAll: async () => {
        failStorageOperation('deleteAll');
        values.clear();
        context.alarmAtMs = null;
      },
      setAlarm: async (value) => {
        failStorageOperation('setAlarm');
        context.alarmAtMs = Number(value);
      },
      deleteAlarm: async () => { context.alarmAtMs = null; },
      getAlarm: async () => context.alarmAtMs,
      transaction: async (work) => {
        const originalValues = structuredClone([...values]);
        const originalAlarmAtMs = context.alarmAtMs;
        try { return await work(context.storage); }
        catch (error) {
          values.clear();
          for (const [key, value] of originalValues) values.set(key, value);
          context.alarmAtMs = originalAlarmAtMs;
          throw error;
        }
      },
    },
    getWebSockets: () => sockets,
    acceptWebSocket: (socket) => { sockets.push(socket); },
    blockConcurrencyWhile(work) {
      context.serializedCalls++;
      const operation = queue.then(work);
      queue = operation.catch(() => {});
      return operation;
    },
  };
  function failStorageOperation(operation) {
    if (!context.failures[operation]) return;
    context.failures[operation]--;
    throw new Error(`fixture storage ${operation} failure`);
  }
  return context;
}

const frame = (socket, type) => socket.frames.findLast((item) => item.type === type);
const nextResumeToken = (socket) => frame(socket, 'join-required')?.nextResumeToken;
const send = (fixture, socket, value) => fixture.room.webSocketMessage(socket, JSON.stringify(value));
const storedRoom = (fixture) => fixture.context.values.get('room');
const records = (fixture) => storedRoom(fixture)?.members ?? [];
const advance = (durationMs) => { nowMs += durationMs; };
const signal = (targetMemberId) => ({ type: 'rtc-signal', targetMemberId, candidate: null });

function assertResumeToken(value, message = 'resume credential contains 32 random bytes encoded as hexadecimal') {
  assert.ok(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), message);
}

async function check(name, work) {
  stage = name;
  nowMs = initialTimeMs;
  const beforeMs = performance.now();
  const observations = {};
  try {
    await work(observations);
    results.push({ name, passed: true, durationMs: performance.now() - beforeMs,
      ...(Object.keys(observations).length ? { observations } : {}) });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, passed: false, durationMs: performance.now() - beforeMs, error: error.stack,
      ...(Object.keys(observations).length ? { observations } : {}) });
    console.error(`FAIL ${name}\n${error.stack}`);
  }
}

try {
  globalThis.Date = FixtureDate;
  globalThis.Response = fixtureResponse;
  globalThis.WebSocket = FixtureSocket;
  globalThis.WebSocketPair = FixtureSocketPair;
  const keys = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...await exportJWK(keys.publicKey), kid: 'room-resume-fixture', alg: 'RS256', use: 'sig' };
  async function startIssuer() {
    const server = createServer((request, response) => {
      response.writeHead(request.url === '/cdn-cgi/access/certs' ? 200 : 404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ keys: [jwk] }));
    });
    servers.push(server);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return `http://127.0.0.1:${server.address().port}`;
  }
  const issuer = await startIssuer();
  const otherIssuer = await startIssuer();
  const defaultEnv = { ACCESS_ISSUER: issuer, ACCESS_AUD: 'room-resume-fixture' };
  async function accessToken(env, claims = {}) {
    return new SignJWT({ iss: env.ACCESS_ISSUER, aud: env.ACCESS_AUD, sub: 'member-a',
      exp: Math.floor(nowMs / 1000) + 86400, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).sign(keys.privateKey);
  }
  async function request(fixture, path, { claims, headers, method = 'GET', authorized = true } = {}) {
    const authorization = authorized ? { 'Cf-Access-Jwt-Assertion': await accessToken(fixture.env, claims) } : {};
    return fixture.room.fetch(new Request(`http://127.0.0.1${path}`, {
      method, headers: { ...authorization, ...headers },
    }));
  }
  async function createFixture(code = 'Room-123456789012') {
    const context = createContext();
    const env = { ...defaultEnv };
    const fixture = { code, context, env, room: new RoomMembership(context, env) };
    const response = await request(fixture, `/internal/transfer/rooms/${code}`, { method: 'POST' });
    assert.equal(response.status, 201, 'fixture room uses verified production creation entry');
    return fixture;
  }
  async function connect(fixture, options = {}) {
    const response = await request(fixture, `/api/transfer/rooms/${fixture.code}/ws`, {
      ...options, headers: { Upgrade: 'websocket', ...options.headers },
    });
    assert.equal(response.status, 101, 'fixture handshake passes production Access verifier');
    const socket = response.webSocket.server;
    assert.ok(frame(socket, 'join-required'), 'server requests a join or resume');
    return socket;
  }
  async function join(fixture, options = {}) {
    const socket = await connect(fixture, options);
    await send(fixture, socket, { type: 'join',
      ...(nextResumeToken(socket) ? { nextResumeToken: nextResumeToken(socket) } : {}) });
    const accepted = frame(socket, 'join-accepted');
    assert.ok(accepted, 'production join accepted');
    return { socket, accepted };
  }
  async function resume(fixture, resumeToken, { rebuildRtc, ...options } = {}) {
    const socket = await connect(fixture, options);
    const message = { type: 'resume', resumeToken,
      ...(nextResumeToken(socket) ? { nextResumeToken: nextResumeToken(socket) } : {}) };
    if (rebuildRtc !== undefined) message.rebuildRtc = rebuildRtc;
    await send(fixture, socket, message);
    return { socket, accepted: frame(socket, 'resume-accepted'), rejected: frame(socket, 'resume-rejected') };
  }
  async function fullRoom() {
    const fixture = await createFixture();
    fixture.joined = [];
    for (let index = 0; index < 6; index++) {
      fixture.joined.push(await join(fixture, { claims: { sub: `member-${index}` } }));
    }
    return fixture;
  }

  await check('resume secrets have at least 256 bits and only hashes persist', async () => {
    const fixture = await createFixture();
    const { socket, accepted } = await join(fixture);
    assertResumeToken(accepted.resumeToken);
    const expected = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accepted.resumeToken))).toString('hex');
    assert.ok(records(fixture)[0].tokenHash === expected, 'stored hash matches issued secret');
    const persisted = JSON.stringify({ values: [...fixture.context.values], attachments: fixture.context.sockets.map((item) => item.attachment) });
    assert.ok(!persisted.includes(accepted.resumeToken), 'raw resume secret is absent from persisted state');
    assert.ok(!JSON.stringify(socket.attachment).includes(accepted.resumeToken), 'raw secret is absent from attachment');
  });

  await check('online membership survives beyond the empty-room 120 second TTL', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    advance(121000);
    assert.equal(await fixture.room.alarm(), true);
    await send(fixture, original.socket, { type: 'ping' });
    assert.ok(frame(original.socket, 'pong'));
    assert.equal(records(fixture).length, 1);
    const renewed = await resume(fixture, original.accepted.resumeToken);
    assert.ok(renewed.accepted, 'online token remains usable after 120 seconds');
    assert.equal(renewed.accepted.memberId, original.accepted.memberId);
  });

  await check('full six-slot room resumes the original identity and nickname', async () => {
    const fixture = await fullRoom();
    const original = fixture.joined[0];
    await send(fixture, original.socket, { type: 'rename', displayName: '保留昵称' });
    const renewed = await resume(fixture, original.accepted.resumeToken, { claims: { sub: 'member-0' } });
    assert.ok(renewed.accepted);
    assert.equal(renewed.accepted.memberId, original.accepted.memberId);
    assert.equal(renewed.accepted.displayName, '保留昵称');
    assert.equal(renewed.accepted.members.length, 6);
    assert.equal(records(fixture).length, 6);
    assert.ok(renewed.accepted.resumeToken !== original.accepted.resumeToken, 'successful takeover rotates the secret');
    const seventh = await connect(fixture);
    await send(fixture, seventh, { type: 'join' });
    assert.equal(frame(seventh, 'error')?.error, 'room-full');
    assert.equal(records(fixture).length, 6);
  });

  await check('concurrent same-secret takeovers admit exactly one owner', async () => {
    const fixture = await fullRoom();
    const original = fixture.joined[0];
    const first = await connect(fixture, { claims: { sub: 'member-0' } });
    const second = await connect(fixture, { claims: { sub: 'member-0' } });
    await Promise.all([first, second].map((socket) => send(fixture, socket, { type: 'resume', resumeToken: original.accepted.resumeToken })));
    assert.equal([first, second].filter((socket) => frame(socket, 'resume-accepted')).length, 1);
    assert.equal([first, second].filter((socket) => frame(socket, 'resume-rejected')).length, 1);
    assert.equal(records(fixture).length, 6);
    assert.ok(fixture.context.serializedCalls > 0, 'production operations use the fixture serialization boundary');
  });

  await check('retired-owner message close error and leave callbacks cannot remove the successor', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    const peer = await join(fixture, { claims: { sub: 'member-b' } });
    const renewed = await resume(fixture, original.accepted.resumeToken);
    assert.ok(renewed.accepted);
    const before = structuredClone(records(fixture));
    const peerSignals = peer.socket.frames.filter((item) => item.type === 'rtc-signal').length;
    await send(fixture, original.socket, signal(peer.accepted.memberId));
    await send(fixture, original.socket, { type: 'rename', displayName: 'stale owner' });
    await send(fixture, original.socket, { type: 'leave' });
    await fixture.room.disconnect(original.socket);
    await fixture.room.disconnect(original.socket);
    await fixture.room.release(original.socket);
    assert.deepEqual(records(fixture), before);
    assert.equal(peer.socket.frames.filter((item) => item.type === 'rtc-signal').length, peerSignals);
    await send(fixture, renewed.socket, signal(peer.accepted.memberId));
    assert.equal(peer.socket.frames.filter((item) => item.type === 'rtc-signal').length, peerSignals + 1);
  });

  for (const boundary of ['room', 'subject', 'issuer', 'audience']) {
    await check(`resume secret is bound to the original ${boundary}`, async () => {
      const fixture = await createFixture();
      const original = await join(fixture);
      let target = fixture;
      const options = {};
      if (boundary === 'room') target = await createFixture('Room-987654321098');
      if (boundary === 'subject') options.claims = { sub: 'different-member' };
      if (boundary === 'issuer') fixture.env.ACCESS_ISSUER = otherIssuer;
      if (boundary === 'audience') fixture.env.ACCESS_AUD = 'other-authorized-audience';
      const attempt = await resume(target, original.accepted.resumeToken, options);
      assert.ok(!attempt.accepted, 'foreign authority cannot consume the original secret');
      assert.equal(attempt.rejected?.error, 'invalid-resume');
      assert.equal(records(fixture).length, 1);
      assert.equal(records(fixture)[0].memberId, original.accepted.memberId);
      fixture.env.ACCESS_ISSUER = defaultEnv.ACCESS_ISSUER;
      fixture.env.ACCESS_AUD = defaultEnv.ACCESS_AUD;
      const valid = await resume(fixture, original.accepted.resumeToken);
      assert.ok(valid.accepted, 'rejected attempt leaves original authority usable');
    });
  }

  for (const value of [undefined, '', 'invalid', '0'.repeat(64)]) {
    const label = value === undefined ? 'missing' : value === '' ? 'empty' : value.length === 64 ? 'unknown' : 'malformed';
    await check(`${label} resume secret fails without acquiring a slot`, async () => {
      const fixture = await createFixture();
      await join(fixture);
      const before = structuredClone(records(fixture));
      const rejected = await resume(fixture, value);
      assert.ok(!rejected.accepted);
      assert.equal(rejected.rejected?.error, 'invalid-resume');
      assert.deepEqual(records(fixture), before);
    });
  }

  await check('a consumed resume secret cannot be replayed', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    const renewed = await resume(fixture, original.accepted.resumeToken);
    assert.ok(renewed.accepted);
    const replay = await resume(fixture, original.accepted.resumeToken);
    assert.equal(replay.rejected?.error, 'invalid-resume');
    assert.ok(!replay.accepted);
    assert.equal(records(fixture).length, 1);
    assert.ok((await resume(fixture, renewed.accepted.resumeToken)).accepted);
  });

  await check('disconnect reserves at most 120 seconds and repeated callbacks cannot extend it', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    await join(fixture, { claims: { sub: 'member-b' } });
    const disconnectedAtMs = nowMs;
    await fixture.room.disconnect(original.socket);
    const firstDeadline = records(fixture).find((item) => item.memberId === original.accepted.memberId)?.suspendedUntilAtMs;
    assert.ok(firstDeadline > disconnectedAtMs && firstDeadline <= disconnectedAtMs + 120000);
    advance(60000);
    await fixture.room.disconnect(original.socket);
    assert.equal(records(fixture).find((item) => item.memberId === original.accepted.memberId)?.suspendedUntilAtMs, firstDeadline);
    nowMs = firstDeadline;
    await fixture.room.alarm();
    assert.ok(!records(fixture).some((item) => item.memberId === original.accepted.memberId));
    const expired = await resume(fixture, original.accepted.resumeToken);
    assert.equal(expired.rejected?.error, 'invalid-resume');
    assert.equal(records(fixture).length, 1);
  });

  await check('suspended member retains its slot and can resume before its deadline', async () => {
    const fixture = await fullRoom();
    const original = fixture.joined[0];
    await fixture.room.disconnect(original.socket);
    advance(119000);
    const stranger = await connect(fixture);
    await send(fixture, stranger, { type: 'join' });
    assert.equal(frame(stranger, 'error')?.error, 'room-full');
    const renewed = await resume(fixture, original.accepted.resumeToken, { claims: { sub: 'member-0' } });
    assert.ok(renewed.accepted);
    assert.equal(renewed.accepted.memberId, original.accepted.memberId);
    assert.equal(records(fixture).length, 6);
  });

  await check('one-hour lease stops old signaling and a freshly verified handshake renews the original member', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    advance(3500000);
    const peer = await join(fixture, { claims: { sub: 'member-b' } });
    advance(100001);
    const signalCount = peer.socket.frames.filter((item) => item.type === 'rtc-signal').length;
    await send(fixture, original.socket, signal(peer.accepted.memberId));
    assert.equal(peer.socket.frames.filter((item) => item.type === 'rtc-signal').length, signalCount);
    assert.equal(original.socket.readyState, FixtureSocket.CLOSED);
    const renewed = await resume(fixture, original.accepted.resumeToken);
    assert.ok(renewed.accepted);
    assert.equal(renewed.accepted.memberId, original.accepted.memberId);
    assert.ok(renewed.accepted.authorizationExpiresAtMs > nowMs);
    await send(fixture, renewed.socket, signal(peer.accepted.memberId));
    assert.equal(peer.socket.frames.filter((item) => item.type === 'rtc-signal').length, signalCount + 1);
  });

  await check('JWT expiry preceding the lease revokes old signaling', async () => {
    const fixture = await createFixture();
    const expiresAtSeconds = Math.floor(nowMs / 1000) + 60;
    const original = await join(fixture, { claims: { exp: expiresAtSeconds } });
    const peer = await join(fixture, { claims: { sub: 'member-b' } });
    nowMs = expiresAtSeconds * 1000 + 1;
    const signalCount = peer.socket.frames.filter((item) => item.type === 'rtc-signal').length;
    await send(fixture, original.socket, signal(peer.accepted.memberId));
    assert.equal(peer.socket.frames.filter((item) => item.type === 'rtc-signal').length, signalCount);
    assert.equal(original.socket.readyState, FixtureSocket.CLOSED);
    assert.ok((await resume(fixture, original.accepted.resumeToken)).accepted);
  });

  await check('missing and expired Access assertions fail before a WebSocket can resume', async () => {
    const fixture = await createFixture();
    await join(fixture);
    for (const options of [{ authorized: false }, { claims: { exp: Math.floor(nowMs / 1000) - 1 } }]) {
      const beforeSockets = fixture.context.sockets.length;
      const response = await request(fixture, `/api/transfer/rooms/${fixture.code}/ws`, { ...options, headers: { Upgrade: 'websocket' } });
      assert.equal(response.status, 401);
      assert.equal(fixture.context.sockets.length, beforeSockets);
      assert.equal(records(fixture).length, 1);
    }
  });

  await check('active leave deletes the resumable slot and its token authority', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    await join(fixture, { claims: { sub: 'member-b' } });
    await send(fixture, original.socket, { type: 'leave' });
    assert.equal(records(fixture).length, 1);
    assert.ok(!records(fixture).some((item) => item.memberId === original.accepted.memberId));
    assert.equal((await resume(fixture, original.accepted.resumeToken)).rejected?.error, 'invalid-resume');
  });

  await check('last explicit leave deletes the room even when the leave acknowledgement cannot be sent', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    original.socket.send = () => { throw new Error('fixture leave acknowledgement failure'); };
    await send(fixture, original.socket, { type: 'leave' });
    assert.equal(fixture.context.values.size, 0);
    assert.equal(fixture.context.alarmAtMs, null);
    assert.equal(await fixture.room.alarm(), false);
  });

  await check('last suspended member survives until its deadline then all room metadata is deleted', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    await fixture.room.disconnect(original.socket);
    const deadline = records(fixture)[0].suspendedUntilAtMs;
    nowMs = deadline - 1;
    assert.equal(await fixture.room.alarm(), true);
    assert.ok(storedRoom(fixture));
    nowMs = deadline;
    assert.equal(await fixture.room.alarm(), true);
    assert.equal(fixture.context.values.size, 0);
    assert.equal(fixture.context.alarmAtMs, null);
    assert.equal(await fixture.room.alarm(), false);
  });

  await check('concurrent repeated Alarm delivery cannot resurrect expired reservations', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    await fixture.room.disconnect(original.socket);
    nowMs = records(fixture)[0].suspendedUntilAtMs;
    const alarms = await Promise.all([fixture.room.alarm(), fixture.room.alarm(), fixture.room.alarm()]);
    assert.equal(alarms.filter(Boolean).length, 1);
    assert.equal(fixture.context.values.size, 0);
    assert.equal(fixture.context.alarmAtMs, null);
  });

  await check('refresh takeover rotates the RTC generation while ordinary WS renewal preserves it', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    const generation = original.accepted.members.find((item) => item.memberId === original.accepted.memberId)?.rtcGeneration;
    const sameRealm = await resume(fixture, original.accepted.resumeToken, { rebuildRtc: false });
    assert.ok(sameRealm.accepted);
    assert.equal(sameRealm.accepted.members.find((item) => item.memberId === original.accepted.memberId)?.rtcGeneration, generation);
    const refreshed = await resume(fixture, sameRealm.accepted.resumeToken, { rebuildRtc: true });
    assert.ok(refreshed.accepted);
    assert.ok(refreshed.accepted.members.find((item) => item.memberId === original.accepted.memberId)?.rtcGeneration !== generation);
    assert.equal(records(fixture).length, 1);
  });

  await check('legacy attachments retain only their existing authority and never acquire resume privileges', async () => {
    const fixture = await createFixture();
    const socket = new FixtureSocket();
    const memberId = '12345678-1234-4234-8234-123456789abc';
    const deadline = nowMs + 60000;
    socket.serializeAttachment({ kind: 'room', phase: 'joined', memberId, displayName: 'legacy member',
      subject: 'legacy-subject-hash', authorizationExpiresAtMs: deadline, expiresAtMs: deadline, windowAtMs: nowMs, count: 0 });
    fixture.context.sockets.push(socket);
    const room = storedRoom(fixture);
    delete room.members;
    room.hasJoined = true;
    await fixture.context.storage.put('room', room);
    await fixture.room.reconcile();
    assert.equal(records(fixture).length, 1);
    assert.equal(records(fixture)[0].memberId, memberId);
    assert.equal(records(fixture)[0].tokenHash, null);
    assert.equal(records(fixture)[0].authorizationExpiresAtMs, deadline);
    await send(fixture, socket, { type: 'ping' });
    assert.ok(frame(socket, 'pong'));
    await send(fixture, socket, { type: 'resume', resumeToken: '0'.repeat(64) });
    assert.ok(!frame(socket, 'resume-accepted'));
    assert.ok(!frame(socket, 'join-accepted'));
    assert.equal(records(fixture)[0]?.tokenHash, null);
    await fixture.room.disconnect(socket);
    assert.equal(fixture.context.values.size, 0);
  });

  await check('expired legacy attachment cannot recreate a destroyed room or extend authorization', async () => {
    const fixture = await createFixture();
    const socket = new FixtureSocket();
    socket.serializeAttachment({ kind: 'room', phase: 'joined', memberId: '12345678-1234-4234-8234-123456789abc',
      displayName: 'expired legacy', subject: 'legacy-subject-hash', expiresAtMs: nowMs - 1,
      authorizationExpiresAtMs: nowMs - 1, windowAtMs: nowMs, count: 0 });
    fixture.context.sockets.push(socket);
    const room = storedRoom(fixture);
    delete room.members;
    room.hasJoined = true;
    await fixture.context.storage.put('room', room);
    await fixture.room.reconcile();
    assert.equal(fixture.context.values.size, 0);
    await send(fixture, socket, { type: 'join' });
    await fixture.room.disconnect(socket);
    await fixture.room.release(socket);
    assert.equal(fixture.context.values.size, 0);
    assert.ok(!frame(socket, 'join-accepted'));
  });

  await check('legacy pending attachment cannot acquire a resume credential without a fresh bound handshake', async (observations) => {
    const fixture = await createFixture();
    const socket = new FixtureSocket();
    const legacySubject = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('member-a'))).toString('hex');
    socket.serializeAttachment({ kind: 'room', phase: 'pending', subject: legacySubject,
      authorizationExpiresAtMs: nowMs + 60000, expiresAtMs: nowMs + 5000, windowAtMs: nowMs, count: 0 });
    fixture.context.sockets.push(socket);
    await send(fixture, socket, { type: 'join' });
    const accepted = frame(socket, 'join-accepted');
    observations.joinAccepted = Boolean(accepted);
    observations.resumeCredentialIssued = Boolean(accepted?.resumeToken);
    observations.resumableSlots = records(fixture).filter((item) => item.tokenHash !== null).length;
    assert.ok(!accepted?.resumeToken, 'legacy pending authority must not receive a new resume credential');
    assert.ok(records(fixture).every((item) => item.tokenHash === null), 'legacy pending admission has no resumable authority');
  });

  for (const responseFailure of ['dropped', 'send-failed']) {
    await check(`${responseFailure} resume acceptance still permits recovery with the pre-issued pending challenge`, async (observations) => {
      const fixture = await createFixture();
      const original = await join(fixture);
      const replacement = await connect(fixture);
      const knownNextToken = nextResumeToken(replacement);
      assertResumeToken(knownNextToken, 'client learns the next credential before consuming its current credential');
      const originalSend = replacement.send.bind(replacement);
      replacement.send = (value) => {
        if (JSON.parse(value).type !== 'resume-accepted') return originalSend(value);
        if (responseFailure === 'send-failed') throw new Error('fixture resume acknowledgement failure');
      };
      await send(fixture, replacement, { type: 'resume', resumeToken: original.accepted.resumeToken, nextResumeToken: knownNextToken });
      observations.resumeAcceptanceDelivered = Boolean(frame(replacement, 'resume-accepted'));
      observations.originalOwnerRetired = original.socket.readyState === FixtureSocket.CLOSED;
      await fixture.room.disconnect(replacement);
      const replay = await resume(fixture, original.accepted.resumeToken);
      observations.oldCredentialRejected = Boolean(replay.rejected);
      assert.ok(!replay.accepted, 'a lost reply does not re-enable the consumed credential');
      const recovered = await resume(fixture, knownNextToken);
      observations.knownCredentialRecovered = Boolean(recovered.accepted);
      observations.retryRejected = Boolean(recovered.rejected);
      observations.retainedSlots = records(fixture).length;
      assert.ok(recovered.accepted, 'a lost response must leave the legitimate client an actionable recovery credential');
      assert.equal(recovered.accepted.memberId, original.accepted.memberId);
    });
  }

  await check('the pre-issued pending challenge is 256 bits and only its hash persists', async () => {
    const fixture = await createFixture();
    const pending = await connect(fixture);
    const proposed = nextResumeToken(pending);
    assertResumeToken(proposed);
    const expected = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(proposed))).toString('hex');
    assert.ok(pending.attachment.nextTokenHash === expected, 'pending authority stores the challenge hash');
    const persisted = JSON.stringify({ values: [...fixture.context.values], attachments: fixture.context.sockets.map((item) => item.attachment) });
    assert.ok(!persisted.includes(proposed), 'pending challenge secret is absent from persistent state');
    await send(fixture, pending, { type: 'join', nextResumeToken: proposed });
    assert.ok(frame(pending, 'join-accepted')?.resumeToken === proposed, 'accepted credential is already known to the client');
    assert.ok(records(fixture)[0].tokenHash === expected);
  });

  await check('a challenge from another pending socket cannot consume the original resume authority', async () => {
    const fixture = await createFixture();
    const original = await join(fixture);
    const first = await connect(fixture);
    const second = await connect(fixture);
    assertResumeToken(nextResumeToken(first));
    assertResumeToken(nextResumeToken(second));
    assert.ok(nextResumeToken(first) !== nextResumeToken(second));
    const before = structuredClone(records(fixture));
    await send(fixture, first, { type: 'resume', resumeToken: original.accepted.resumeToken, nextResumeToken: nextResumeToken(second) });
    assert.ok(!frame(first, 'resume-accepted'));
    assert.equal(frame(first, 'resume-rejected')?.error, 'invalid-resume');
    assert.deepEqual(records(fixture), before);
    assert.equal(original.socket.readyState, FixtureSocket.OPEN);
    const recovered = await resume(fixture, original.accepted.resumeToken);
    assert.ok(recovered.accepted);
    assert.equal(recovered.accepted.memberId, original.accepted.memberId);
  });

  await check('an existing caller without a proposed challenge retains the original join and resume wire shape', async () => {
    const fixture = await createFixture();
    const original = await connect(fixture);
    await send(fixture, original, { type: 'join' });
    const joined = frame(original, 'join-accepted');
    assert.ok(joined);
    const replacement = await connect(fixture);
    await send(fixture, replacement, { type: 'resume', resumeToken: joined.resumeToken });
    const accepted = frame(replacement, 'resume-accepted');
    assert.ok(accepted);
    assert.equal(accepted.memberId, joined.memberId);
    assertResumeToken(accepted.resumeToken);
  });

  for (const operation of ['put', 'setAlarm']) {
    await check(`creation ${operation} failure rolls back room metadata and its Alarm together`, async (observations) => {
      const context = createContext();
      const env = { ...defaultEnv };
      const fixture = { code: 'Room-123456789012', context, env, room: new RoomMembership(context, env) };
      context.failures[operation] = 1;
      const response = await request(fixture, `/internal/transfer/rooms/${fixture.code}`, { method: 'POST' });
      observations.responseStatus = response.status;
      observations.persistedKeys = context.values.size;
      observations.alarmPresent = context.alarmAtMs !== null;
      assert.equal(response.status, 503);
      assert.equal(context.values.size, 0, 'failed initial persistence leaves no room without a cleanup Alarm');
      assert.equal(context.alarmAtMs, null);
      assert.equal(await fixture.room.alarm(), false);
    });
  }

  await check('accept storage failure leaves the original credential and owner recoverable after reconstruction', async (observations) => {
    const fixture = await createFixture();
    const original = await join(fixture);
    const replacement = await connect(fixture);
    const before = structuredClone(records(fixture));
    fixture.context.failures.put = 1;
    await assert.rejects(send(fixture, replacement, { type: 'resume', resumeToken: original.accepted.resumeToken }), /fixture storage put failure/);
    observations.replyDelivered = Boolean(frame(replacement, 'resume-accepted'));
    observations.originalOwnerRetired = original.socket.readyState === FixtureSocket.CLOSED;
    assert.deepEqual(records(fixture), before, 'a failed token replacement has not committed authority');
    // The real blockConcurrencyWhile resets the object on an uncaught failure.
    // Reconstruct its JS owner while retaining the persisted fixture state.
    fixture.room = new RoomMembership(fixture.context, fixture.env);
    await fixture.room.reconcile();
    observations.uncommittedSocketClosed = replacement.readyState === FixtureSocket.CLOSED;
    const recovered = await resume(fixture, original.accepted.resumeToken);
    observations.knownCredentialRecovered = Boolean(recovered.accepted);
    assert.ok(recovered.accepted);
    assert.equal(recovered.accepted.memberId, original.accepted.memberId);
  });

  await check('failed final deleteAll retains a scheduled cleanup attempt until metadata deletion succeeds', async (observations) => {
    const fixture = await createFixture();
    const original = await join(fixture);
    const originalAlarmAtMs = fixture.context.alarmAtMs;
    fixture.context.failures.deleteAll = 1;
    await assert.rejects(send(fixture, original.socket, { type: 'leave' }), /fixture storage deleteAll failure/);
    observations.persistedKeys = fixture.context.values.size;
    observations.alarmPresent = fixture.context.alarmAtMs !== null;
    assert.ok(fixture.context.values.size > 0, 'failed deleteAll retains metadata for retry');
    assert.equal(fixture.context.alarmAtMs, originalAlarmAtMs, 'failed deletion must not remove the room cleanup Alarm first');
    fixture.room = new RoomMembership(fixture.context, fixture.env);
    await fixture.room.alarm();
    observations.recoveredAlarmAtMs = fixture.context.alarmAtMs;
    assert.ok(fixture.context.alarmAtMs !== null || fixture.context.values.size === 0);
  });
} catch (error) {
  results.push({ name: stage, passed: false, error: error.stack });
  console.error(`FAIL ${stage}\n${error.stack}`);
} finally {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  globalThis.Date = NativeDate;
  globalThis.Response = NativeResponse;
  globalThis.WebSocket = NativeWebSocket;
  if (NativeWebSocketPair === undefined) delete globalThis.WebSocketPair;
  else globalThis.WebSocketPair = NativeWebSocketPair;
}

const failed = results.filter((item) => !item.passed).length;
console.log(JSON.stringify({ suite: 'room-resume-deterministic', passed: results.length - failed, failed,
  durationMs: performance.now() - startedAtMs, productionAccess: 'RS256 plus local JWKS',
  clock: 'process-local deterministic advancement, real cross-hour acceptance remains separate',
  secrets: 'kept in process memory only', resources: 'JWKS listeners closed and process globals restored', results }, null, 2));
if (failed) process.exitCode = 1;
