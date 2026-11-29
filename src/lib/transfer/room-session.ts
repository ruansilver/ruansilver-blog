import { TEXT_READ_VERSION } from './text-read-protocol.mjs';
import { normalizeRoomCode, isLegacyRoomCode } from './room-code.mjs';
import { RTC_SIGNAL_MAX_BYTES, isMemberId, isRtcSignalPayload, readRtcSignal } from './rtc-signal.mjs';

export type RoomFailure = 'full' | 'expired' | 'unauthorized' | 'unavailable';
export interface RoomMember { memberId: string; displayName: string; rtcGeneration?: string; isOnline?: boolean; textReadVersion?: 1; }
export interface JoinedRoom { roomCode: string; memberId: string; members: RoomMember[]; }
export type RenameResult = 'accepted' | 'invalid-display-name' | 'timeout' | 'unavailable';
export type RtcSignalPayload = { description: { type: 'offer' | 'answer'; sdp: string } }
  | { candidate: RTCIceCandidateInit | null };
export type RtcSignal = RtcSignalPayload & { fromMemberId: string; fromRtcGeneration?: string; targetRtcGeneration?: string };
export type RtcSignalError = { targetMemberId: string | null; error: 'invalid-signal' | 'target-unavailable' };
export interface RoomSession {
  dispose: (preserveResume?: boolean) => void;
  rename: (displayName: string) => Promise<RenameResult>;
  sendSignal: (targetMemberId: string, payload: RtcSignalPayload) => boolean;
}

const RESUME_STORAGE_KEY = 'rs-transfer-resume';
const RESUME_GRACE_MS = 120000;
const AUTHORIZATION_MAX_MS = 3600000;
const RESUME_ATTEMPTS_MAX = 12;
type SavedResume = { roomCode: string; memberId: string | null; resumeTokens: string[]; expiresAtMs: number; state: 'active' | 'suspended' };
const isResumeToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(value);

function readSavedResume(onLegacy?: () => void): SavedResume | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(RESUME_STORAGE_KEY) ?? 'null');
    if (value && typeof value.roomCode === 'string' && normalizeRoomCode(value.roomCode) === value.roomCode && (value.memberId === null || isMemberId(value.memberId))
      && Array.isArray(value.resumeTokens) && value.resumeTokens.length > 0 && value.resumeTokens.length <= RESUME_ATTEMPTS_MAX + 1
      && value.resumeTokens.every(isResumeToken) && new Set(value.resumeTokens).size === value.resumeTokens.length && Number.isSafeInteger(value.expiresAtMs)
      && (value.state === 'active' || value.state === 'suspended')
      && value.expiresAtMs > Date.now() && value.expiresAtMs <= Date.now() + AUTHORIZATION_MAX_MS + RESUME_GRACE_MS) return value;
    sessionStorage.removeItem(RESUME_STORAGE_KEY);
    if (isLegacyRoomCode(value?.roomCode)) onLegacy?.();
  } catch { /* Storage may be unavailable in a protected browser context. */ }
  return null;
}

export function readResumableRoomCode(sharedRoomCode?: string, onLegacy?: () => void): string | null {
  const saved = readSavedResume(onLegacy);
  return saved?.state === 'suspended' && (!sharedRoomCode || saved.roomCode === sharedRoomCode) ? saved.roomCode : null;
}

function readMembers(value: unknown): RoomMember[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 6) return null;
  const members: RoomMember[] = [];
  for (const item of value) {
    if (!item || typeof item.memberId !== 'string' || !item.memberId || typeof item.displayName !== 'string'
      || !item.displayName || members.some(({ memberId }) => memberId === item.memberId)) return null;
    if (item.rtcGeneration !== undefined && (typeof item.rtcGeneration !== 'string' || !item.rtcGeneration || item.rtcGeneration.length > 128)) return null;
    if (item.isOnline !== undefined && typeof item.isOnline !== 'boolean') return null;
    members.push({ memberId: item.memberId, displayName: item.displayName,
      ...(item.rtcGeneration === undefined ? {} : { rtcGeneration: item.rtcGeneration }),
      ...(item.isOnline === undefined ? {} : { isOnline: item.isOnline }),
      ...(item.textReadVersion === TEXT_READ_VERSION ? { textReadVersion: TEXT_READ_VERSION } : {}) });
  }
  return members;
}

// One mount owns one session. Disposing removes callbacks before closing the socket.
// Access is supplied by the same-origin protected path; no JWT enters this module.
export function createRoomSession(callbacks: {
  joined: (room: JoinedRoom) => void;
  members: (members: RoomMember[]) => void;
  failed: (reason: RoomFailure) => void;
  signal?: (signal: RtcSignal) => void;
  signalFailed?: (error: RtcSignalError) => void;
  signaling?: (state: 'connected' | 'reconnecting') => void;
}, inputRoomCode?: string): RoomSession {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let socket: WebSocket | null = null;
  let socketLifetime: AbortController | null = null;
  let roomCode = normalizeRoomCode(inputRoomCode) ?? undefined;
  const saved = readSavedResume();
  const restoring = saved?.state === 'suspended' && saved.roomCode === roomCode ? saved : null;
  let resumeCandidates: string[] = restoring ? [...restoring.resumeTokens] : [];
  let selfId: string | null = restoring?.memberId ?? null;
  let joined = false;
  let textReadVersion: 1 | undefined;
  let accepted = false;
  let memberIds = new Set<string>();
  let memberGenerations = new Map<string, string | undefined>();
  let diagnosing = false;
  let renameTimedOut = false;
  let pendingRename: { name: string; resolve: (result: RenameResult) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = setTimeout(() => fail('unavailable'), 15000);
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let rotationTimer: ReturnType<typeof setTimeout> | null = null;
  let authorizationTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempts = 0;
  let authorizationExpiresAtMs = 0;
  let lastRotatedAuthorizationAtMs = 0;
  let fallbackUsed = false;
  function saveResume(expiresAtMs: number, state: SavedResume['state'] = 'active'): void {
    try {
      if (resumeCandidates.length && roomCode) sessionStorage.setItem(RESUME_STORAGE_KEY,
        JSON.stringify({ roomCode, memberId: selfId, resumeTokens: resumeCandidates, expiresAtMs, state }));
      else sessionStorage.removeItem(RESUME_STORAGE_KEY);
    } catch { /* In-memory recovery still works when sessionStorage is blocked. */ }
  }
  function finishRename(result: RenameResult): void {
    if (!pendingRename) return;
    clearTimeout(pendingRename.timer);
    const { resolve } = pendingRename;
    pendingRename = null;
    resolve(result);
  }
  function rename(displayName: string): Promise<RenameResult> {
    // Without request IDs, a late error must not settle a newer command.
    if (renameTimedOut) return Promise.resolve('timeout');
    if (signal.aborted || diagnosing || !accepted || !selfId || socket?.readyState !== WebSocket.OPEN || pendingRename) {
      return Promise.resolve('unavailable');
    }
    return new Promise((resolve) => {
      pendingRename = { name: displayName.normalize('NFC').trim(), resolve,
        timer: setTimeout(() => { renameTimedOut = true; finishRename('timeout'); }, 5000) };
      try { socket!.send(JSON.stringify({ type: 'rename', displayName })); }
      catch { finishRename('unavailable'); }
    });
  }
  function sendSignal(targetMemberId: string, payload: RtcSignalPayload): boolean {
    if (signal.aborted || diagnosing || !accepted || !selfId || targetMemberId === selfId || !memberIds.has(targetMemberId)
      || !isMemberId(targetMemberId) || !isRtcSignalPayload(payload) || socket?.readyState !== WebSocket.OPEN) return false;
    const fromRtcGeneration = memberGenerations.get(selfId), targetRtcGeneration = memberGenerations.get(targetMemberId);
    const frame = JSON.stringify({ type: 'rtc-signal', targetMemberId, ...payload,
      ...(fromRtcGeneration && targetRtcGeneration ? { fromRtcGeneration, targetRtcGeneration } : {}) });
    // Bound the native WS queue as well as each individual frame. No retry queue.
    if (new TextEncoder().encode(frame).byteLength > RTC_SIGNAL_MAX_BYTES || socket.bufferedAmount > 256 * 1024) return false;
    try { socket.send(frame); return true; } catch { return false; }
  }
  function detachSocket(): void {
    const previous = socket;
    socket = null;
    accepted = false;
    socketLifetime?.abort();
    socketLifetime = null;
    if (timeout !== null) clearTimeout(timeout);
    timeout = null;
    if (previous) { try { previous.close(1000, 'signaling-rotation'); } catch {} }
  }
  function dispose(preserveResume = false): void {
    if (signal.aborted) return;
    if (preserveResume && resumeCandidates.length) saveResume(Date.now() + RESUME_GRACE_MS, 'suspended');
    else { resumeCandidates = []; saveResume(0); }
    lifetime.abort();
    memberIds.clear();
    memberGenerations.clear();
    finishRename('unavailable');
    for (const timer of [retryTimer, recoveryTimer, rotationTimer, authorizationTimer]) if (timer !== null) clearTimeout(timer);
    retryTimer = null; recoveryTimer = null; rotationTimer = null; authorizationTimer = null;
    if (socket && !preserveResume) {
      if (socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: 'leave' })); } catch {}
      }
    }
    detachSocket();
  }
  function fail(reason: RoomFailure): void {
    if (signal.aborted) return;
    dispose();
    callbacks.failed(reason);
  }
  async function httpFailure(response: Response): Promise<RoomFailure> {
    if (response.status === 401 || response.status === 403) return 'unauthorized';
    if (response.status === 410) {
      try { if ((await response.json()).error === 'room-expired') return 'expired'; } catch {}
    }
    return 'unavailable';
  }
  function beginRecovery(): void {
    if (recoveryTimer !== null || !resumeCandidates.length) return;
    recoveryTimer = setTimeout(() => fail('unavailable'), RESUME_GRACE_MS);
    callbacks.signaling?.('reconnecting');
  }
  function retry(): void {
    if (signal.aborted) return;
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    detachSocket();
    diagnosing = false;
    finishRename('unavailable');
    if (rotationTimer !== null) clearTimeout(rotationTimer);
    rotationTimer = null;
    if (!resumeCandidates.length || retryAttempts >= RESUME_ATTEMPTS_MAX) return fail('unavailable');
    beginRecovery();
    const delayMs = Math.min(10000, 250 * 2 ** retryAttempts++);
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delayMs);
  }
  async function diagnose(path: string, current: () => boolean): Promise<void> {
    if (!current() || diagnosing) return;
    diagnosing = true;
    accepted = false;
    beginRecovery();
    finishRename('unavailable');
    if (timeout !== null) clearTimeout(timeout);
    timeout = setTimeout(retry, 5000);
    // Browser WebSocket errors hide the handshake HTTP status. A normal GET to
    // the existing protected path can classify 401/410; 426 means only "exists".
    // It cannot prove capacity or membership and never initializes a room.
    try {
      const response = await fetch(path, { signal: socketLifetime!.signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
      const reason = await httpFailure(response);
      if (!current()) return;
      if (reason === 'unauthorized' || reason === 'expired') fail(reason);
      else retry();
    } catch { if (current()) retry(); }
  }
  function scheduleAuthorization(): void {
    if (authorizationTimer !== null) clearTimeout(authorizationTimer);
    // Recovery never extends the authorization of the current data path.
    // Only an accepted, freshly protected handshake can replace this deadline.
    const timer = setTimeout(() => {
      if (signal.aborted || authorizationTimer !== timer) return;
      authorizationTimer = null;
      // Elapsed timer time can reach its target before a wall clock deadline
      // after a clock correction. Recheck without repeating signaling rotation.
      if (Date.now() < authorizationExpiresAtMs) scheduleAuthorization();
      else fail('unauthorized');
    }, Math.max(1, authorizationExpiresAtMs - Date.now()));
    authorizationTimer = timer;
  }
  function scheduleRotation(): void {
    if (!authorizationExpiresAtMs) return;
    const remainingMs = authorizationExpiresAtMs - Date.now();
    scheduleAuthorization();
    if (!resumeCandidates.length) return;
    // A new handshake can renew the lease while an unchanged JWT must still
    // expire. Avoid a tight rotation loop when that JWT is near its deadline.
    const delayMs = authorizationExpiresAtMs <= lastRotatedAuthorizationAtMs
      ? Math.max(1, remainingMs + 50) : Math.max(1, remainingMs - Math.min(30000, remainingMs / 2));
    rotationTimer = setTimeout(() => {
      rotationTimer = null;
      lastRotatedAuthorizationAtMs = authorizationExpiresAtMs;
      retry();
    }, delayMs);
  }
  function connect(): void {
    if (signal.aborted) return;
    try {
      diagnosing = false;
      accepted = false;
      let commandSent = false;
      const resumeToken = resumeCandidates[0] ?? null;
      const resuming = resumeToken !== null;
      let nextResumeToken: string | null = null;
      let declaredTextReadVersion: 1 | undefined;
      const path = `/api/transfer/rooms/${roomCode}/ws`;
      const url = new URL(path, location.origin);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const currentSocket = new WebSocket(url);
      socket = currentSocket;
      socketLifetime = new AbortController();
      const options = { signal: socketLifetime.signal };
      const current = () => !signal.aborted && socket === currentSocket && !options.signal.aborted;
      if (timeout !== null) clearTimeout(timeout);
      timeout = setTimeout(() => { if (current()) retry(); }, 15000);
      currentSocket.addEventListener('message', (event) => {
        if (!current() || diagnosing) return;
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'join-required' && !commandSent) {
            if (data.nextResumeToken !== undefined) {
              const candidate = data.nextResumeToken;
              if (!isResumeToken(candidate) || resumeCandidates.includes(candidate)
                || resumeCandidates.length >= RESUME_ATTEMPTS_MAX + 1) return fail('unavailable');
              nextResumeToken = candidate;
              // Record the server-issued candidate before a send can commit
              // remotely and then throw or lose the acceptance reply.
              resumeCandidates.unshift(candidate);
              saveResume(Math.max(Date.now(), authorizationExpiresAtMs) + RESUME_GRACE_MS);
            }
            // Freeze capability for a surviving RTC owner. A new page may choose
            // again because its resume explicitly rebuilds the RTC generation.
            declaredTextReadVersion = data.textReadVersion === TEXT_READ_VERSION
              ? joined ? textReadVersion : TEXT_READ_VERSION : undefined;
            const capabilities = declaredTextReadVersion ? { textReadVersion: declaredTextReadVersion } : {};
            commandSent = true;
            try {
              currentSocket.send(JSON.stringify({ ...capabilities, ...(resuming ? { type: 'resume', resumeToken,
                ...(!joined ? { rebuildRtc: true } : {}) } : { type: 'join' }),
              ...(nextResumeToken ? { nextResumeToken } : {}) }));
            } catch { retry(); }
          } else if (data.type === (resuming ? 'resume-accepted' : 'join-accepted') && commandSent && !accepted) {
            const members = readMembers(data.members);
            if (data.roomCode !== roomCode || typeof data.memberId !== 'string'
              || (selfId && data.memberId !== selfId) || !members?.some(({ memberId }) => memberId === data.memberId)) return fail('unavailable');
            if (data.resumeToken !== undefined && (!isResumeToken(data.resumeToken)
              || !Number.isSafeInteger(data.authorizationExpiresAtMs) || data.authorizationExpiresAtMs <= Date.now()
              || data.authorizationExpiresAtMs > Date.now() + AUTHORIZATION_MAX_MS + 1000)) return fail('unavailable');
            if (resuming && !isResumeToken(data.resumeToken)) return fail('unavailable');
            if (nextResumeToken && data.resumeToken !== nextResumeToken) return fail('unavailable');
            selfId = data.memberId;
            if (!joined) textReadVersion = declaredTextReadVersion;
            resumeCandidates = data.resumeToken ? [data.resumeToken] : [];
            authorizationExpiresAtMs = data.authorizationExpiresAtMs ?? 0;
            accepted = true;
            memberIds = new Set(members.map(({ memberId }) => memberId));
            memberGenerations = new Map(members.map(member => [member.memberId, member.rtcGeneration]));
            if (timeout !== null) clearTimeout(timeout);
            timeout = null;
            if (recoveryTimer !== null) clearTimeout(recoveryTimer);
            recoveryTimer = null;
            retryAttempts = 0;
            renameTimedOut = false;
            saveResume(authorizationExpiresAtMs + RESUME_GRACE_MS);
            scheduleRotation();
            if (joined) callbacks.members(members);
            else { joined = true; callbacks.joined({ roomCode: roomCode!, memberId: selfId!, members }); }
            callbacks.signaling?.('connected');
          } else if (data.type === 'resume-rejected' && commandSent && resuming && !accepted) {
            resumeCandidates = resumeCandidates.filter(candidate => candidate !== resumeToken && candidate !== nextResumeToken);
            saveResume(Math.max(Date.now(), authorizationExpiresAtMs) + RESUME_GRACE_MS);
            if (resumeCandidates.length) retry();
            else if (!joined && !fallbackUsed) {
              // A refreshed page owns no surviving RTC or history. A rejected
              // token may fall back to a new admission under the normal cap.
              selfId = null;
              fallbackUsed = true;
              saveResume(0);
              detachSocket();
              connect();
            } else fail('unavailable');
          } else if (data.type === 'peer-list' && accepted && selfId) {
            const members = readMembers(data.members);
            if (!members?.some(({ memberId }) => memberId === selfId)) return fail('unavailable');
            memberIds = new Set(members.map(({ memberId }) => memberId));
            memberGenerations = new Map(members.map(member => [member.memberId, member.rtcGeneration]));
            callbacks.members(members);
            if (pendingRename && members.find(({ memberId }) => memberId === selfId)?.displayName === pendingRename.name) {
              finishRename('accepted');
            }
          } else if (data.type === 'rtc-signal' && accepted && selfId) {
            const received = readRtcSignal(data, 'fromMemberId');
            if (received && received.fromMemberId !== selfId && memberIds.has(received.fromMemberId)) callbacks.signal?.(received);
          } else if (data.type === 'rtc-signal-error' && accepted && selfId) {
            if ((data.targetMemberId === null || isMemberId(data.targetMemberId))
              && ['invalid-signal', 'target-unavailable'].includes(data.error)) callbacks.signalFailed?.(data);
          } else if (data.type === 'error') {
            if (data.error === 'room-full') fail('full');
            else if (data.error === 'invalid-display-name') finishRename('invalid-display-name');
          }
        } catch { fail('unavailable'); }
      }, options);
      currentSocket.addEventListener('error', () => { void diagnose(path, current); }, options);
      currentSocket.addEventListener('close', (event) => {
        if (!current()) return;
        if (event.code === 1008 && event.reason === 'authorization-expired' && !resumeCandidates.length) fail('unauthorized');
        else if (event.code === 1008 && event.reason === 'room-expired') fail('expired');
        else if (event.code === 1008 && event.reason === 'room-full') fail('full');
        else void diagnose(path, current);
      }, options);
    } catch { retry(); }
  }
  async function start(): Promise<void> {
    if (inputRoomCode !== undefined && !roomCode) return fail(isLegacyRoomCode(inputRoomCode) ? 'expired' : 'unavailable');
    try {
      if (!roomCode) {
        const response = await fetch('/api/transfer/rooms', {
          method: 'POST', signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        });
        if (signal.aborted) return;
        if (response.status !== 201) return fail(await httpFailure(response));
        const data = await response.json();
        roomCode = normalizeRoomCode(data.roomCode) ?? undefined;
        if (!roomCode) return fail('unavailable');
      }
      if (!signal.aborted) connect();
    } catch { fail('unavailable'); }
  }
  queueMicrotask(() => { if (!signal.aborted) void start(); });
  return { dispose, rename, sendSignal };
}
