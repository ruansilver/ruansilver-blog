import { verifyAccess, failureResponse } from '../../server/transfer/access.mjs';
import { jsonResponse } from '../../server/transfer/http-response.mjs';
import { hasEmptyRequestBody } from '../../server/transfer/request-body.mjs';
import { generateRoomCode, normalizeRoomCode } from '../../server/transfer/room-code.mjs';
import { RTC_SIGNAL_MAX_BYTES, isMemberId, readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';

const PENDING_TIMEOUT_MS = 5000;
const EMPTY_ROOM_TIMEOUT_MS = 120000;
const MEMBER_LEASE_MS = 3600000;
const MAX_MEMBERS = 6;
const MAX_PENDING = 12;

export class RoomMembership {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  sockets() {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN && socket.deserializeAttachment()?.kind === 'room');
  }

  members() {
    return this.sockets().filter((socket) => {
      const state = socket.deserializeAttachment();
      return state.phase === 'joined' && state.expiresAtMs > Date.now();
    });
  }

  memberList() {
    const members = this.members().map((socket) => {
      const { memberId, displayName } = socket.deserializeAttachment();
      return { memberId, displayName };
    });
    return members.map((member) => ({
      ...member,
      label: members.filter(({ displayName }) => displayName === member.displayName).length > 1
        ? `${member.displayName} · ${member.memberId.slice(-4)}` : member.displayName,
    }));
  }

  send(socket, value) {
    try { socket.send(JSON.stringify(value)); return true; }
    catch { this.close(socket, 'connection-closed'); return false; }
  }

  close(socket, reason) {
    const state = socket.deserializeAttachment();
    if (state?.kind === 'room') socket.serializeAttachment({ ...state, phase: 'left' });
    try { socket.close(reason === 'left' ? 1000 : reason === 'connection-closed' ? 1011 : 1008, reason); } catch {}
  }

  broadcastMembers() {
    // Failed recipients are removed before the final snapshot is sent to survivors.
    // At most 6 recipients can fail; no unbounded retry queue.
    for (let pass = 0; pass <= MAX_MEMBERS; pass++) {
      const snapshot = { type: 'peer-list', members: this.memberList() };
      let failed = false;
      for (const socket of this.members()) if (!this.send(socket, snapshot)) failed = true;
      if (!failed) break;
    }
  }

  async destroy() {
    for (const socket of this.sockets()) this.close(socket, 'room-expired');
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async schedule(room) {
    const deadlines = this.sockets().filter((socket) => socket.deserializeAttachment().phase !== 'left')
      .map((socket) => socket.deserializeAttachment().expiresAtMs);
    if (!room.hasJoined) deadlines.push(room.emptyExpiresAtMs);
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.min(...deadlines));
    else await this.ctx.storage.deleteAlarm();
  }

  async reconcile() {
    const room = await this.ctx.storage.get('room');
    if (!room) return null;
    let changed = false;
    for (const socket of this.sockets()) {
      const state = socket.deserializeAttachment();
      if (state.phase !== 'left' && state.expiresAtMs <= Date.now()) {
        changed ||= state.phase === 'joined';
        this.close(socket, state.phase === 'pending' ? 'join-timeout' : 'authorization-expired');
      }
    }
    if ((room.hasJoined && !this.members().length) || (!room.hasJoined && room.emptyExpiresAtMs <= Date.now())) {
      await this.destroy();
      return null;
    }
    if (changed) this.broadcastMembers();
    if (room.hasJoined && !this.members().length) {
      await this.destroy();
      return null;
    }
    return room;
  }

  async allocate(request, subject) {
    if (!this.env.TRANSFER_ROOM) return jsonResponse({ error: 'room-binding-unavailable' }, 503);
    // A single private allocator gives creation a durable, bounded global window.
    // Subject hashes and counters are deleted at the end of the 60s window.
    const now = Date.now();
    let window = await this.ctx.storage.get('allocation-window');
    if (!window || window.untilAtMs <= now) window = { untilAtMs: now + 60000, count: 0, subjects: {} };
    if (window.count >= 60 || (window.subjects[subject] ?? 0) >= 6) return jsonResponse({ error: 'creation-rate-limited' }, 429);
    window.count++;
    window.subjects[subject] = (window.subjects[subject] ?? 0) + 1;
    await this.ctx.storage.put('allocation-window', window);
    await this.ctx.storage.setAlarm(window.untilAtMs);
    for (let attempt = 0; attempt < 6; attempt++) {
      const roomCode = generateRoomCode();
      const url = new URL(request.url);
      url.pathname = `/internal/transfer/rooms/${roomCode}`;
      const stub = this.env.TRANSFER_ROOM.get(this.env.TRANSFER_ROOM.idFromName(`room:${roomCode}`));
      const response = await stub.fetch(new Request(url, {
        method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': request.headers.get('Cf-Access-Jwt-Assertion') },
      }));
      if (response.status !== 409) return response;
    }
    return jsonResponse({ error: 'room-allocation-unavailable' }, 503);
  }

  async fetch(request) {
    try {
      const identity = await verifyAccess(request, this.env);
      const subject = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity.sub))))
        .map((byte) => byte.toString(16).padStart(2, '0')).join('');
      const url = new URL(request.url);
      if (url.search || !await hasEmptyRequestBody(request)) return jsonResponse({ error: 'invalid-request' }, 400);
      if (url.pathname === '/api/transfer/rooms' && request.method === 'POST') return await this.allocate(request, subject);
      const create = url.pathname.match(/^\/internal\/transfer\/rooms\/(Room-\d{12})$/);
      if (create && request.method === 'POST') {
        // No external route forwards here. The allocator alone chooses the code.
        if (await this.ctx.storage.get('room')) return jsonResponse({ error: 'room-code-collision' }, 409);
        const room = { roomCode: create[1], hasJoined: false, emptyExpiresAtMs: Date.now() + EMPTY_ROOM_TIMEOUT_MS };
        await this.ctx.storage.put('room', room);
        await this.schedule(room);
        return jsonResponse({ roomCode: room.roomCode }, 201);
      }
      const match = url.pathname.match(/^\/api\/transfer\/rooms\/([^/]+)\/ws$/);
      const roomCode = match && normalizeRoomCode(match[1]);
      if (!roomCode || request.method !== 'GET') return jsonResponse({ error: 'not-found' }, 404);
      const room = await this.reconcile();
      if (!room || room.roomCode !== roomCode) return jsonResponse({ error: 'room-expired' }, 410);
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        const response = jsonResponse({ error: 'websocket-required' }, 426);
        response.headers.set('Upgrade', 'websocket');
        return response;
      }
      const pending = this.sockets().filter((socket) => socket.deserializeAttachment().phase === 'pending');
      if (pending.length >= MAX_PENDING) return jsonResponse({ error: 'pending-limit' }, 429);
      // HTTP/handshake churn is bounded per room/isolate; this is separate from
      // the durable creation quota and is not a cloud-account budget guarantee.
      this.requestWindows ??= new Map();
      const now = Date.now();
      for (const [key, value] of this.requestWindows) if (value.untilAtMs <= now) this.requestWindows.delete(key);
      let bucket = this.requestWindows.get(subject);
      if (!bucket) {
        if (this.requestWindows.size >= 64) return jsonResponse({ error: 'room-rate-limited' }, 429);
        bucket = { count: 0, untilAtMs: now + 10000 };
        this.requestWindows.set(subject, bucket);
      }
      if (++bucket.count > 30) return jsonResponse({ error: 'room-rate-limited' }, 429);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({
        kind: 'room', phase: 'pending', subject,
        authorizationExpiresAtMs: Math.min(identity.expiresAt, now + MEMBER_LEASE_MS),
        expiresAtMs: Math.min(identity.expiresAt, now + PENDING_TIMEOUT_MS), windowAtMs: now, count: 0,
      });
      await this.schedule(room);
      this.send(server, { type: 'join-required' });
      return new Response(null, { status: 101, webSocket: client });
    } catch (error) {
      return failureResponse(error);
    }
  }

  async webSocketMessage(socket, message) {
    const room = await this.reconcile();
    const state = socket.deserializeAttachment();
    if (!room || socket.readyState !== WebSocket.OPEN || state.phase === 'left') return;
    const sizeBytes = typeof message === 'string' ? new TextEncoder().encode(message).byteLength : Infinity;
    if (sizeBytes > (state.phase === 'joined' ? RTC_SIGNAL_MAX_BYTES : 1024)) {
      this.close(socket, 'invalid-message');
      return this.release(socket);
    }
    let data;
    try { data = JSON.parse(message); } catch {
      this.close(socket, 'invalid-message');
      return this.release(socket);
    }
    if (state.phase === 'joined' && data?.type === 'rtc-signal') {
      await this.forwardSignal(socket, state, data, sizeBytes);
      const current = await this.reconcile();
      if (current) await this.schedule(current);
      return;
    }
    if (sizeBytes > 1024) {
      this.close(socket, 'invalid-message');
      return this.release(socket);
    }
    const now = Date.now();
    if (now - state.windowAtMs >= 1000) { state.windowAtMs = now; state.count = 0; }
    if (++state.count > 10) {
      this.close(socket, 'room-rate-limited');
      return this.release(socket);
    }
    socket.serializeAttachment(state);
    const validKeys = (keys) => data && typeof data === 'object' && !Array.isArray(data) &&
      Object.keys(data).every((key) => keys.includes(key));
    if (state.phase === 'pending') {
      if (!validKeys(['type']) || data.type !== 'join') {
        this.close(socket, 'join-required');
        return this.release(socket);
      }
      if (this.members().length >= MAX_MEMBERS) {
        this.send(socket, { type: 'error', error: 'room-full' });
        this.close(socket, 'room-full');
        return this.release(socket);
      }
      // No external await between capacity check and attachment reservation.
      // UUID suffixes are distinct among current members, including renames.
      let memberId;
      do { memberId = crypto.randomUUID(); }
      while (this.members().some((peer) => peer.deserializeAttachment().memberId.slice(-4) === memberId.slice(-4)));
      const displayName = `成员 ${memberId.slice(-4)}`;
      socket.serializeAttachment({
        ...state, phase: 'joined', memberId, displayName, expiresAtMs: state.authorizationExpiresAtMs,
      });
      if (!room.hasJoined) {
        room.hasJoined = true;
        await this.ctx.storage.put('room', room);
      }
      this.send(socket, {
        type: 'join-accepted', roomCode: room.roomCode, memberId, displayName, members: this.memberList(),
      });
      this.broadcastMembers();
    } else if (validKeys(['type']) && data.type === 'ping') {
      this.send(socket, { type: 'pong' });
    } else if (validKeys(['type']) && data.type === 'leave') {
      this.send(socket, { type: 'left' });
      return this.release(socket);
    } else if (validKeys(['type', 'displayName']) && data.type === 'rename') {
      const name = typeof data.displayName === 'string' ? data.displayName.normalize('NFC').trim() : '';
      if (!name || Array.from(name).length > 24 || /[\p{Cc}\p{Cf}]/u.test(name)) {
        this.send(socket, { type: 'error', error: 'invalid-display-name' });
      } else {
        socket.serializeAttachment({ ...state, displayName: name });
        this.broadcastMembers();
      }
    } else if (validKeys(['type']) && data.type === 'join') {
      this.send(socket, { type: 'error', error: 'already-joined' });
    } else {
      // Identity selectors and chat/file payloads have no authority.
      this.send(socket, { type: 'error', error: 'unsupported-message' });
    }
    const current = await this.reconcile();
    if (current) await this.schedule(current);
  }

  forwardSignal(socket, state, data, sizeBytes) {
    // Only counters survive hibernation; SDP/ICE is never attached or stored.
    const now = Date.now();
    const budget = state.signalBudget ?? {};
    for (const [key, durationMs] of [['second', 1000], ['minute', 60000]]) {
      if (!budget[key] || now - budget[key].atMs >= durationMs) budget[key] = { atMs: now, count: 0, bytes: 0 };
      budget[key].count++;
      budget[key].bytes += sizeBytes;
    }
    socket.serializeAttachment({ ...state, signalBudget: budget });
    if (budget.second.count > 64 || budget.second.bytes > 256 * 1024
      || budget.minute.count > 256 || budget.minute.bytes > 1024 * 1024) {
      this.close(socket, 'signal-rate-limited');
      return this.release(socket);
    }
    const signal = readRtcSignal(data, 'targetMemberId');
    const targetMemberId = isMemberId(data.targetMemberId) ? data.targetMemberId : null;
    const error = (reason) => {
      if (!this.send(socket, { type: 'rtc-signal-error', targetMemberId, error: reason })) this.broadcastMembers();
    };
    if (!signal) { error('invalid-signal'); return; }
    const target = this.members().find((peer) => peer !== socket
      && peer.deserializeAttachment().memberId === signal.targetMemberId);
    if (!target) { error('target-unavailable'); return; }
    const { targetMemberId: _, ...payload } = signal;
    if (!this.send(target, { type: 'rtc-signal', fromMemberId: state.memberId, ...payload })) {
      error('target-unavailable');
      // send() already marks the failed target left; reconcile alone cannot
      // discover that transition and would leave survivors with a stale list.
      this.broadcastMembers();
    }
  }

  async release(socket) {
    this.close(socket, 'left');
    const room = await this.reconcile();
    if (room) {
      this.broadcastMembers();
      // A failed send may remove the last remaining peer.
      const current = await this.reconcile();
      if (current) await this.schedule(current);
    }
  }

  async alarm() {
    const allocation = await this.ctx.storage.get('allocation-window');
    if (allocation) {
      if (allocation.untilAtMs <= Date.now()) await this.ctx.storage.deleteAll();
      else await this.ctx.storage.setAlarm(allocation.untilAtMs);
      return true;
    }
    if (!await this.ctx.storage.get('room')) return false;
    const room = await this.reconcile();
    if (room) await this.schedule(room);
    return true;
  }
}
