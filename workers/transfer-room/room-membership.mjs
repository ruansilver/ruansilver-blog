import { TEXT_READ_VERSION } from '../../src/lib/transfer/text-read-protocol.mjs';
import { verifyAccess, failureResponse, hashAccessSubject } from '../../server/transfer/access.mjs';
import { jsonResponse } from '../../server/transfer/http-response.mjs';
import { hasEmptyRequestBody } from '../../server/transfer/request-body.mjs';
import { generateRoomCode, normalizeRoomCode } from '../../server/transfer/room-code.mjs';
import { RTC_SIGNAL_MAX_BYTES, isMemberId, readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';

const PENDING_TIMEOUT_MS = 5000;
const EMPTY_ROOM_TIMEOUT_MS = 120000;
const RESUME_TIMEOUT_MS = 120000;
const MEMBER_LEASE_MS = 3600000;
const MAX_MEMBERS = 6;
const MAX_PENDING = 12;

async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function createResumeToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class RoomMembership {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  sockets() {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN && socket.deserializeAttachment()?.kind === 'room');
  }

  currentMember(socket, room = this.room) {
    const state = socket.deserializeAttachment();
    return room?.members.find((member) => member.memberId === state?.memberId && member.connectionId === state.connectionId);
  }

  members(room = this.room) {
    return this.sockets().filter((socket) => {
      const state = socket.deserializeAttachment();
      const member = this.currentMember(socket, room);
      return state.phase === 'joined' && member && !member.suspendedUntilAtMs && member.authorizationExpiresAtMs > Date.now();
    });
  }

  memberList(room = this.room) {
    const onlineIds = new Set(this.members(room).map((socket) => socket.deserializeAttachment().memberId));
    const members = (room?.members ?? []).filter((member) =>
      (member.suspendedUntilAtMs ?? member.authorizationExpiresAtMs) > Date.now())
      .map(({ memberId, displayName, rtcGeneration, textRead }) => ({ memberId, displayName, rtcGeneration,
        isOnline: onlineIds.has(memberId),
        ...(textRead?.version === TEXT_READ_VERSION && textRead.rtcGeneration === rtcGeneration
          ? { textReadVersion: TEXT_READ_VERSION } : {}) }));
    return members.map((member) => ({
      ...member,
      label: members.filter(({ displayName }) => displayName === member.displayName).length > 1
        ? `${member.displayName} · ${member.memberId.slice(-4)}` : member.displayName,
    }));
  }

  send(socket, value, room = this.room) {
    try { socket.send(JSON.stringify(value)); return true; }
    catch { this.retire(room, socket, 'connection-closed', true); return false; }
  }

  close(socket, reason) {
    const state = socket.deserializeAttachment();
    if (state?.kind === 'room') socket.serializeAttachment({ ...state, phase: 'left' });
    try { socket.close(reason === 'left' ? 1000 : reason === 'connection-closed' ? 1011 : 1008, reason); } catch {}
  }

  suspend(room, member, atMs) {
    if (member.tokenHash) {
      member.connectionId = null;
      member.suspendedUntilAtMs = atMs + RESUME_TIMEOUT_MS;
    } else room.members.splice(room.members.indexOf(member), 1);
  }

  retire(room, socket, reason, retain = false) {
    const member = this.currentMember(socket, room);
    if (member) {
      if (retain) this.suspend(room, member, Math.min(Date.now(), member.authorizationExpiresAtMs));
      else room.members.splice(room.members.indexOf(member), 1);
    }
    this.close(socket, reason);
  }

  broadcastMembers(room = this.room) {
    // A failed legacy recipient can change the snapshot. New sessions retain a
    // bounded slot so healthy RTC peers survive a temporary signaling outage.
    for (let pass = 0; pass <= MAX_MEMBERS; pass++) {
      const snapshot = { type: 'peer-list', members: this.memberList(room) };
      let failed = false;
      for (const socket of this.members(room)) if (!this.send(socket, snapshot, room)) failed = true;
      if (!failed) break;
    }
  }

  async destroy() {
    for (const socket of this.sockets()) this.close(socket, 'room-expired');
    this.room = null;
    await this.ctx.storage.deleteAll();
  }

  async schedule(room) {
    const deadlines = this.sockets().filter((socket) => socket.deserializeAttachment().phase === 'pending')
      .map((socket) => socket.deserializeAttachment().expiresAtMs);
    for (const member of room.members) deadlines.push(member.suspendedUntilAtMs ?? member.authorizationExpiresAtMs);
    if (!room.hasJoined) deadlines.push(room.emptyExpiresAtMs);
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.min(...deadlines));
    else await this.ctx.storage.deleteAlarm();
  }

  async save(room) {
    if (room.hasJoined && !room.members.length) { await this.destroy(); return null; }
    await this.ctx.storage.transaction(async () => {
      await this.ctx.storage.put('room', room);
      await this.schedule(room);
    });
    return room;
  }

  async reconcile() {
    const room = await this.ctx.storage.get('room');
    this.room = room ?? null;
    if (!room) return null;
    let changed = false;
    if (!Array.isArray(room.members)) {
      // Old attachments lack the original issuer/audience binding. Keep their
      // existing authorization without granting a new resumable credential.
      room.members = this.sockets().filter((socket) => socket.deserializeAttachment().phase === 'joined')
        .slice(0, MAX_MEMBERS).map((socket) => {
          const state = socket.deserializeAttachment();
          const connectionId = crypto.randomUUID(), rtcGeneration = crypto.randomUUID();
          socket.serializeAttachment({ ...state, connectionId, rtcGeneration });
          return { memberId: state.memberId, displayName: state.displayName, subject: state.subject,
            tokenHash: null, connectionId, authorizationExpiresAtMs: state.expiresAtMs,
            suspendedUntilAtMs: null, rtcGeneration, legacy: true };
        });
      changed = true;
    }
    const now = Date.now();
    for (const socket of this.sockets()) {
      const state = socket.deserializeAttachment();
      if (state.phase === 'pending' && state.expiresAtMs <= now) this.close(socket, 'join-timeout');
      else if (state.phase === 'joined' && !this.currentMember(socket, room)) this.close(socket, 'session-replaced');
    }
    for (const member of [...room.members]) {
      if (member.suspendedUntilAtMs) {
        if (member.suspendedUntilAtMs <= now) { room.members.splice(room.members.indexOf(member), 1); changed = true; }
        continue;
      }
      const socket = this.sockets().find((peer) => {
        const state = peer.deserializeAttachment();
        return state.phase === 'joined' && state.connectionId === member.connectionId;
      });
      if (!socket || member.authorizationExpiresAtMs <= now) {
        this.suspend(room, member, Math.min(now, member.authorizationExpiresAtMs));
        if (socket) this.close(socket, 'authorization-expired');
        if (member.suspendedUntilAtMs <= now && room.members.includes(member)) room.members.splice(room.members.indexOf(member), 1);
        changed = true;
      }
    }
    if ((!room.hasJoined && room.emptyExpiresAtMs <= now) || (room.hasJoined && !room.members.length)) {
      await this.destroy();
      return null;
    }
    if (changed) {
      this.broadcastMembers(room);
      return await this.save(room);
    }
    return room;
  }

  async allocate(request, subject) {
    if (!this.env.TRANSFER_ROOM) return jsonResponse({ error: 'room-binding-unavailable' }, 503);
    const now = Date.now();
    let window = await this.ctx.storage.get('allocation-window');
    if (!window || window.untilAtMs <= now) window = { untilAtMs: now + 60000, count: 0, subjects: {} };
    if (window.count >= 60 || (window.subjects[subject] ?? 0) >= 6) return jsonResponse({ error: 'creation-rate-limited' }, 429);
    window.count++;
    window.subjects[subject] = (window.subjects[subject] ?? 0) + 1;
    await this.ctx.storage.transaction(async () => {
      await this.ctx.storage.put('allocation-window', window);
      await this.ctx.storage.setAlarm(window.untilAtMs);
    });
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
      const subject = await hashAccessSubject(identity);
      const url = new URL(request.url);
      if (url.search || !await hasEmptyRequestBody(request)) return jsonResponse({ error: 'invalid-request' }, 400);
      return await this.ctx.blockConcurrencyWhile(() => this.fetchAuthorized(request, identity, subject, url));
    } catch (error) {
      return failureResponse(error);
    }
  }

  async fetchAuthorized(request, identity, subject, url) {
    if (identity.expiresAt <= Date.now()) return jsonResponse({ error: 'access-invalid' }, 401);
    if (url.pathname === '/api/transfer/rooms' && request.method === 'POST') return await this.allocate(request, subject);
    const turnMember = url.pathname.match(/^\/internal\/transfer\/turn\/([^/]+)\/([^/]+)$/);
    if (turnMember && request.method === 'GET') {
      const room = await this.reconcile();
      const member = room?.members.find((item) => item.subject === subject
        && item.memberId === turnMember[1] && item.rtcGeneration === turnMember[2]);
      const online = member && this.members(room).some((socket) => this.currentMember(socket, room) === member);
      // A transient signaling outage retains the member and healthy RTC paths.
      // The relay lease follows that same bounded recovery window.
      const retained = member?.suspendedUntilAtMs > Date.now() && member.authorizationExpiresAtMs > Date.now();
      if (!online && !retained) return jsonResponse({ error: 'turn-member-required' }, 403);
      return jsonResponse({ authorized: true, expiresAtMs: Math.min(member.authorizationExpiresAtMs,
        identity.expiresAt, member.suspendedUntilAtMs ?? Infinity) });
    }
    const create = url.pathname.match(/^\/internal\/transfer\/rooms\/([^/]+)$/);
    if (create && normalizeRoomCode(create[1]) === create[1] && request.method === 'POST') {
      if (await this.ctx.storage.get('room')) return jsonResponse({ error: 'room-code-collision' }, 409);
      const room = { roomCode: create[1], hasJoined: false, emptyExpiresAtMs: Date.now() + EMPTY_ROOM_TIMEOUT_MS, members: [] };
      this.room = room;
      await this.save(room);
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
    const nextResumeToken = createResumeToken();
    const nextTokenHash = await hash(nextResumeToken);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      kind: 'room', phase: 'pending', subject, connectionId: crypto.randomUUID(), nextTokenHash, textReadNegotiation: TEXT_READ_VERSION,
      authorizationExpiresAtMs: Math.min(identity.expiresAt, now + MEMBER_LEASE_MS),
      expiresAtMs: Math.min(identity.expiresAt, now + PENDING_TIMEOUT_MS), windowAtMs: now, count: 0,
    });
    await this.schedule(room);
    this.send(server, { type: 'join-required', nextResumeToken, textReadVersion: TEXT_READ_VERSION }, room);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, message) {
    return this.ctx.blockConcurrencyWhile(() => this.receive(socket, message));
  }

  async receive(socket, message) {
    const room = await this.reconcile();
    const state = socket.deserializeAttachment();
    if (!room || socket.readyState !== WebSocket.OPEN || state.phase === 'left') return;
    if (state.phase === 'joined' && !this.currentMember(socket, room)) return;
    const sizeBytes = typeof message === 'string' ? new TextEncoder().encode(message).byteLength : Infinity;
    if (sizeBytes > (state.phase === 'joined' ? RTC_SIGNAL_MAX_BYTES : 1024)) {
      this.retire(room, socket, 'invalid-message');
      this.broadcastMembers(room);
      return await this.save(room);
    }
    let data;
    try { data = JSON.parse(message); } catch {
      this.retire(room, socket, 'invalid-message');
      this.broadcastMembers(room);
      return await this.save(room);
    }
    if (state.phase === 'joined' && data?.type === 'rtc-signal') {
      this.forwardSignal(socket, state, data, sizeBytes, room);
      return await this.save(room);
    }
    if (sizeBytes > 1024) {
      this.retire(room, socket, 'invalid-message');
      this.broadcastMembers(room);
      return await this.save(room);
    }
    const now = Date.now();
    if (now - state.windowAtMs >= 1000) { state.windowAtMs = now; state.count = 0; }
    if (++state.count > 10) {
      this.retire(room, socket, 'room-rate-limited');
      this.broadcastMembers(room);
      return await this.save(room);
    }
    socket.serializeAttachment(state);
    const validKeys = (keys) => data && typeof data === 'object' && !Array.isArray(data) &&
      Object.keys(data).every((key) => keys.includes(key));
    if (state.phase === 'pending') {
      const textReadVersion = data?.textReadVersion;
      // A pending socket opened before an upgrade never advertised this field.
      if (textReadVersion !== undefined && (textReadVersion !== TEXT_READ_VERSION
        || state.textReadNegotiation !== TEXT_READ_VERSION)) {
        if (data?.type === 'resume') this.send(socket, { type: 'resume-rejected', error: 'invalid-resume' }, room);
        else this.retire(room, socket, 'join-required');
        return await this.save(room);
      }
      const nextResumeToken = data?.nextResumeToken;
      if (nextResumeToken !== undefined && (typeof nextResumeToken !== 'string'
        || !/^[a-f0-9]{64}$/.test(nextResumeToken) || !state.nextTokenHash
        || await hash(nextResumeToken) !== state.nextTokenHash)) {
        if (data?.type === 'resume') this.send(socket, { type: 'resume-rejected', error: 'invalid-resume' }, room);
        else this.retire(room, socket, 'join-required');
        return await this.save(room);
      }
      if (validKeys(['type', 'resumeToken', 'rebuildRtc', 'nextResumeToken', 'textReadVersion']) && data.type === 'resume'
        && typeof data.resumeToken === 'string' && /^[a-f0-9]{64}$/.test(data.resumeToken)
        && (data.rebuildRtc === undefined || typeof data.rebuildRtc === 'boolean')) {
        const tokenHash = await hash(data.resumeToken);
        const member = room.members.find((item) => item.tokenHash === tokenHash && item.subject === state.subject);
        const previousTextReadVersion = member?.textRead?.rtcGeneration === member?.rtcGeneration
          ? member?.textRead?.version : undefined;
        // An unchanged RTC owner cannot silently gain or lose protocol support.
        if (!member || (data.rebuildRtc !== true && previousTextReadVersion !== textReadVersion)) {
          this.send(socket, { type: 'resume-rejected', error: 'invalid-resume' }, room);
        } else await this.accept(socket, state, room, member, data.rebuildRtc === true, false, nextResumeToken, textReadVersion);
      } else if (data?.type === 'resume') this.send(socket, { type: 'resume-rejected', error: 'invalid-resume' }, room);
      else if (!validKeys(['type', 'nextResumeToken', 'textReadVersion']) || data.type !== 'join') this.retire(room, socket, 'join-required');
      else if (room.members.length >= MAX_MEMBERS) {
        this.send(socket, { type: 'error', error: 'room-full' }, room);
        this.retire(room, socket, 'room-full');
      } else {
        let memberId;
        do { memberId = crypto.randomUUID(); }
        while (room.members.some((member) => member.memberId.slice(-4) === memberId.slice(-4)));
        const member = { memberId, displayName: `成员 ${memberId.slice(-4)}`, subject: state.subject,
          tokenHash: null, connectionId: null, authorizationExpiresAtMs: state.authorizationExpiresAtMs,
          suspendedUntilAtMs: null, rtcGeneration: crypto.randomUUID(), ...(!state.connectionId ? { legacy: true } : {}) };
        await this.accept(socket, state, room, member, false, true, nextResumeToken, textReadVersion);
      }
    } else if (validKeys(['type']) && data.type === 'ping') this.send(socket, { type: 'pong' }, room);
    else if (validKeys(['type']) && data.type === 'leave') {
      // A failed acknowledgement cannot turn an explicit exit into a retained slot.
      try { socket.send(JSON.stringify({ type: 'left' })); } catch {}
      this.retire(room, socket, 'left');
      this.broadcastMembers(room);
    } else if (validKeys(['type', 'displayName']) && data.type === 'rename') {
      const name = typeof data.displayName === 'string' ? data.displayName.normalize('NFC').trim() : '';
      if (!name || Array.from(name).length > 24 || /[\p{Cc}\p{Cf}]/u.test(name)) this.send(socket, { type: 'error', error: 'invalid-display-name' }, room);
      else {
        this.currentMember(socket, room).displayName = name;
        socket.serializeAttachment({ ...state, displayName: name });
        this.broadcastMembers(room);
      }
    } else if (validKeys(['type']) && data.type === 'join') this.send(socket, { type: 'error', error: 'already-joined' }, room);
    else this.send(socket, { type: 'error', error: 'unsupported-message' }, room);
    await this.save(room);
  }

  async accept(socket, state, room, member, rebuildRtc, joining = false, nextResumeToken, textReadVersion) {
    const resumeToken = member.legacy ? null : nextResumeToken ?? createResumeToken();
    const tokenHash = resumeToken ? nextResumeToken ? state.nextTokenHash : await hash(resumeToken) : null;
    if (state.expiresAtMs <= Date.now()) { this.retire(room, socket, 'join-timeout'); return; }
    if (!joining && (member.suspendedUntilAtMs ?? member.authorizationExpiresAtMs + RESUME_TIMEOUT_MS) <= Date.now()) {
      this.send(socket, { type: 'resume-rejected', error: 'invalid-resume' }, room);
      return;
    }
    if (joining) { room.members.push(member); room.hasJoined = true; }
    const old = this.sockets().find((peer) => peer.deserializeAttachment().connectionId === member.connectionId);
    member.tokenHash = tokenHash;
    member.connectionId = state.connectionId ?? crypto.randomUUID();
    member.authorizationExpiresAtMs = state.authorizationExpiresAtMs;
    member.suspendedUntilAtMs = null;
    if (rebuildRtc) member.rtcGeneration = crypto.randomUUID();
    if (textReadVersion === TEXT_READ_VERSION) member.textRead = { version: TEXT_READ_VERSION, rtcGeneration: member.rtcGeneration };
    else delete member.textRead;
    const joinedState = { ...state, phase: 'joined', memberId: member.memberId, displayName: member.displayName,
      connectionId: member.connectionId, rtcGeneration: member.rtcGeneration, expiresAtMs: member.authorizationExpiresAtMs };
    delete joinedState.nextTokenHash;
    delete joinedState.textReadNegotiation;
    socket.serializeAttachment(joinedState);
    // Persist the one-time token replacement before exposing the new owner.
    await this.save(room);
    if (old && old !== socket) this.close(old, 'session-replaced');
    this.send(socket, { type: joining ? 'join-accepted' : 'resume-accepted', roomCode: room.roomCode,
      memberId: member.memberId, displayName: member.displayName, ...(resumeToken ? { resumeToken } : {}),
      authorizationExpiresAtMs: member.authorizationExpiresAtMs, members: this.memberList(room) }, room);
    this.broadcastMembers(room);
  }

  forwardSignal(socket, state, data, sizeBytes, room = this.room) {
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
      this.retire(room, socket, 'signal-rate-limited');
      this.broadcastMembers(room);
      return;
    }
    const signal = readRtcSignal(data, 'targetMemberId');
    const targetMemberId = isMemberId(data.targetMemberId) ? data.targetMemberId : null;
    const error = (reason) => {
      if (!this.send(socket, { type: 'rtc-signal-error', targetMemberId, error: reason }, room)) this.broadcastMembers(room);
    };
    if (!signal) { error('invalid-signal'); return; }
    const target = this.members(room).find((peer) => peer !== socket && peer.deserializeAttachment().memberId === signal.targetMemberId);
    if (!target) { error('target-unavailable'); return; }
    const fromRtcGeneration = this.currentMember(socket, room).rtcGeneration;
    const targetRtcGeneration = this.currentMember(target, room).rtcGeneration;
    if (signal.fromRtcGeneration !== undefined
      && (signal.fromRtcGeneration !== fromRtcGeneration || signal.targetRtcGeneration !== targetRtcGeneration)) {
      error('target-unavailable');
      return;
    }
    const { targetMemberId: _, ...payload } = signal;
    if (!this.send(target, { type: 'rtc-signal', fromMemberId: state.memberId, ...payload,
      fromRtcGeneration, targetRtcGeneration }, room)) {
      error('target-unavailable');
      this.broadcastMembers(room);
    }
  }

  release(socket) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const room = await this.reconcile();
      this.retire(room, socket, 'left');
      if (room) { this.broadcastMembers(room); await this.save(room); }
    });
  }

  disconnect(socket) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const room = await this.reconcile();
      this.retire(room, socket, 'connection-closed', true);
      if (room) { this.broadcastMembers(room); await this.save(room); }
    });
  }

  alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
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
    });
  }
}
