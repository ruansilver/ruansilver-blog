import { normalizeRoomCode } from './room-code.mjs';
import { RTC_SIGNAL_MAX_BYTES, isMemberId, isRtcSignalPayload, readRtcSignal } from './rtc-signal.mjs';

export type RoomFailure = 'full' | 'expired' | 'unauthorized' | 'unavailable';
export interface RoomMember { memberId: string; displayName: string; }
export interface JoinedRoom { roomCode: string; memberId: string; members: RoomMember[]; }
export type RenameResult = 'accepted' | 'invalid-display-name' | 'timeout' | 'unavailable';
export type RtcSignalPayload = { description: { type: 'offer' | 'answer'; sdp: string } }
  | { candidate: RTCIceCandidateInit | null };
export type RtcSignalError = { targetMemberId: string | null; error: 'invalid-signal' | 'target-unavailable' };
export interface RoomSession {
  dispose: () => void;
  rename: (displayName: string) => Promise<RenameResult>;
  sendSignal: (targetMemberId: string, payload: RtcSignalPayload) => boolean;
}

function readMembers(value: unknown): RoomMember[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 6) return null;
  const members: RoomMember[] = [];
  for (const item of value) {
    if (!item || typeof item.memberId !== 'string' || !item.memberId || typeof item.displayName !== 'string'
      || !item.displayName || members.some(({ memberId }) => memberId === item.memberId)) return null;
    members.push({ memberId: item.memberId, displayName: item.displayName });
  }
  return members;
}

// One mount owns one session. Disposing removes callbacks before closing the socket.
// Access is supplied by the same-origin protected path; no JWT enters this module.
export function createRoomSession(callbacks: {
  joined: (room: JoinedRoom) => void;
  members: (members: RoomMember[]) => void;
  failed: (reason: RoomFailure) => void;
  signal?: (signal: RtcSignalPayload & { fromMemberId: string }) => void;
  signalFailed?: (error: RtcSignalError) => void;
}, inputRoomCode?: string): RoomSession {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let socket: WebSocket | null = null;
  let selfId: string | null = null;
  let memberIds = new Set<string>();
  let diagnosing = false;
  let joinSent = false;
  let renameTimedOut = false;
  let pendingRename: { name: string; resolve: (result: RenameResult) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = setTimeout(() => fail('unavailable'), 15000);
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
    if (signal.aborted || diagnosing || !selfId || socket?.readyState !== WebSocket.OPEN || pendingRename) {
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
    if (signal.aborted || diagnosing || !selfId || targetMemberId === selfId || !memberIds.has(targetMemberId)
      || !isMemberId(targetMemberId) || !isRtcSignalPayload(payload) || socket?.readyState !== WebSocket.OPEN) return false;
    const frame = JSON.stringify({ type: 'rtc-signal', targetMemberId, ...payload });
    // Bound the native WS queue as well as each individual frame. No retry queue.
    if (new TextEncoder().encode(frame).byteLength > RTC_SIGNAL_MAX_BYTES || socket.bufferedAmount > 256 * 1024) return false;
    try { socket.send(frame); return true; } catch { return false; }
  }
  function dispose(): void {
    if (signal.aborted) return;
    lifetime.abort();
    memberIds.clear();
    finishRename('unavailable');
    if (timeout !== null) clearTimeout(timeout);
    timeout = null;
    if (socket) {
      if (socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: 'leave' })); } catch {}
      }
      try { socket.close(1000, 'left'); } catch {}
      socket = null;
    }
  }
  function fail(reason: RoomFailure): void {
    if (signal.aborted) return;
    dispose();
    callbacks.failed(reason);
  }
  async function httpFailure(response: Response): Promise<RoomFailure> {
    try {
      const data = await response.json();
      if (response.status === 401 && ['access-required', 'access-invalid'].includes(data.error)) return 'unauthorized';
      if (response.status === 410 && data.error === 'room-expired') return 'expired';
    } catch {}
    return 'unavailable';
  }
  async function diagnose(path: string): Promise<void> {
    if (signal.aborted || diagnosing) return;
    diagnosing = true;
    finishRename('unavailable');
    if (timeout !== null) clearTimeout(timeout);
    timeout = setTimeout(() => fail('unavailable'), 5000);
    // Browser WebSocket errors hide the handshake HTTP status. A normal GET to
    // the existing protected path can classify 401/410; 426 means only "exists".
    // It cannot prove capacity or membership and never initializes a room.
    try {
      const response = await fetch(path, { signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
      fail(await httpFailure(response));
    } catch { fail('unavailable'); }
  }
  async function start(): Promise<void> {
    try {
      let roomCode = inputRoomCode;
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
      if (signal.aborted) return;
      const path = `/api/transfer/rooms/${roomCode}/ws`;
      const url = new URL(path, location.origin);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url);
      socket.addEventListener('message', (event) => {
        if (signal.aborted || diagnosing) return;
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'join-required' && !joinSent && !selfId) {
            joinSent = true;
            socket!.send(JSON.stringify({ type: 'join' }));
          } else if (data.type === 'join-accepted' && joinSent && !selfId) {
            const members = readMembers(data.members);
            if (data.roomCode !== roomCode || typeof data.memberId !== 'string'
              || !members?.some(({ memberId }) => memberId === data.memberId)) return fail('unavailable');
            selfId = data.memberId;
            memberIds = new Set(members.map(({ memberId }) => memberId));
            if (timeout !== null) clearTimeout(timeout);
            timeout = null;
            callbacks.joined({ roomCode: roomCode!, memberId: selfId!, members });
          } else if (data.type === 'peer-list' && selfId) {
            const members = readMembers(data.members);
            if (!members?.some(({ memberId }) => memberId === selfId)) return fail('unavailable');
            memberIds = new Set(members.map(({ memberId }) => memberId));
            callbacks.members(members);
            if (pendingRename && members.find(({ memberId }) => memberId === selfId)?.displayName === pendingRename.name) {
              finishRename('accepted');
            }
          } else if (data.type === 'rtc-signal' && selfId) {
            const received = readRtcSignal(data, 'fromMemberId');
            if (received && received.fromMemberId !== selfId && memberIds.has(received.fromMemberId)) callbacks.signal?.(received);
          } else if (data.type === 'rtc-signal-error' && selfId) {
            if ((data.targetMemberId === null || isMemberId(data.targetMemberId))
              && ['invalid-signal', 'target-unavailable'].includes(data.error)) callbacks.signalFailed?.(data);
          } else if (data.type === 'error') {
            if (data.error === 'room-full') fail('full');
            else if (data.error === 'invalid-display-name') finishRename('invalid-display-name');
          }
        } catch { fail('unavailable'); }
      }, { signal });
      socket.addEventListener('error', () => { void diagnose(path); }, { signal });
      socket.addEventListener('close', (event) => {
        if (event.code === 1008 && event.reason === 'authorization-expired') fail('unauthorized');
        else if (event.code === 1008 && event.reason === 'room-expired') fail('expired');
        else if (event.code === 1008 && event.reason === 'room-full') fail('full');
        else void diagnose(path);
      }, { signal });
    } catch { fail('unavailable'); }
  }
  queueMicrotask(() => { if (!signal.aborted) void start(); });
  return { dispose, rename, sendSignal };
}
