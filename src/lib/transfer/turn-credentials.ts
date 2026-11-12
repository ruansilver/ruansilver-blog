export interface TurnCredentials {
  iceServers: RTCIceServer[];
  // The backend's application deadline bounds this page's relay permission.
  expiresAtMs: number;
  refreshAfterMs: number;
}
export interface TurnState {
  available: boolean;
  reason: string;
  expiresAtMs: number | null;
}
export type TurnCredentialSource = (signal: AbortSignal) => Promise<TurnCredentials>;

export const TURN_STUN_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];
// The provider request permits 10 seconds, followed by room reauthorization.
const REQUEST_TIMEOUT_MS = 15000;
const RETRY_AFTER_MS = 30000;
const HARD_PROTECTION_REASONS = new Set(['turn-budget-exhausted', 'turn-safety-reserve', 'turn-disabled',
  'turn-not-configured', 'turn-analytics-unavailable', 'turn-billing-unavailable',
  'turn-history-unavailable', 'turn-usage-stale']);

export function turnLeaseRequiresStop(state: TurnState, nowMs = Date.now()): boolean {
  return (!state.available && HARD_PROTECTION_REASONS.has(state.reason))
    || state.expiresAtMs === null || state.expiresAtMs <= nowMs;
}

export class TurnCredentialFailure extends Error {
  constructor(public code: string) { super(code); }
}

export async function fetchTurnCredentials(identity: {
  roomCode: string; memberId: string; rtcGeneration: string | undefined;
}, signal: AbortSignal): Promise<TurnCredentials> {
  const response = await fetch('/api/transfer/turn/credentials', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(identity),
  });
  const value = await response.json();
  if (!response.ok || value.available === false) {
    throw new TurnCredentialFailure(typeof value.error === 'string' ? value.error
      : typeof value.reason === 'string' ? value.reason : 'turn-unavailable');
  }
  const remainingMs = value.expiresAtMs - Date.now();
  if (!Array.isArray(value.iceServers) || !value.iceServers.length || value.iceServers.length > 8
    || !Number.isSafeInteger(value.expiresAtMs) || remainingMs < 1000 || remainingMs > 48 * 60 * 60 * 1000
    || !Number.isSafeInteger(value.refreshAfterMs) || value.refreshAfterMs < 1000 || value.refreshAfterMs >= remainingMs) {
    throw new TurnCredentialFailure('turn-response-invalid');
  }
  const iceServers: RTCIceServer[] = value.iceServers.map((server: RTCIceServer) => {
    if (!server || typeof server !== 'object' || Array.isArray(server)) throw new TurnCredentialFailure('turn-response-invalid');
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    if (!urls.length || urls.length > 8 || urls.some((url) => typeof url !== 'string'
      || !/^(?:stun:stun|turns?:turn)\.cloudflare\.com:\d+(?:\?transport=(?:udp|tcp))?$/.test(url))
      || (urls.some((url) => url.startsWith('turn')) && (typeof server.username !== 'string'
        || !server.username || server.username.length > 1024 || typeof server.credential !== 'string'
        || !server.credential || server.credential.length > 2048))) {
      throw new TurnCredentialFailure('turn-response-invalid');
    }
    return { urls, ...(typeof server.username === 'string' ? { username: server.username, credential: server.credential } : {}) };
  });
  if (!iceServers.some((server) => (Array.isArray(server.urls) ? server.urls : [server.urls]).some((url) => url.startsWith('turn')))) {
    throw new TurnCredentialFailure('turn-response-invalid');
  }
  return { iceServers, expiresAtMs: value.expiresAtMs, refreshAfterMs: value.refreshAfterMs };
}

// One room member shares a credential lease across its current peer connections.
// Timers continue while hidden, and visibility restoration catches throttled timers.
export function createTurnCredentialLease(source: TurnCredentialSource,
  changed: (servers: RTCIceServer[], state: TurnState, renewed: boolean) => void) {
  let active = false;
  let disposed = false;
  let available = false;
  let protectionReason: string | null = null;
  let credentials: TurnCredentials | null = null;
  let servers = TURN_STUN_SERVERS;
  let nextRefreshAtMs = 0;
  let pending: { controller: AbortController; promise: Promise<void> } | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const lifecycle = new AbortController();

  function scheduleRefresh(): void {
    clearTimeout(refreshTimer);
    if (active && !disposed) refreshTimer = setTimeout(() => { void load(); }, Math.max(1000, nextRefreshAtMs - Date.now()));
  }
  function expire(): void {
    if (!active || disposed || !credentials || credentials.expiresAtMs > Date.now()) return;
    available = false;
    servers = TURN_STUN_SERVERS;
    changed(servers, { available: false, reason: protectionReason ?? 'turn-credentials-expired', expiresAtMs: credentials.expiresAtMs }, false);
  }
  function scheduleExpiry(): void {
    clearTimeout(expiryTimer);
    if (active && credentials) expiryTimer = setTimeout(expire, Math.max(0, credentials.expiresAtMs - Date.now()));
  }
  function load(): Promise<void> {
    if (pending) return pending.promise;
    if (!active || disposed) return Promise.resolve();
    const controller = new AbortController();
    const operation = { controller, promise: Promise.resolve() };
    pending = operation;
    operation.promise = (async () => {
      let rejectAbort: () => void = () => {};
      const aborted = new Promise<never>((_, reject) => {
        rejectAbort = () => reject(new TurnCredentialFailure('turn-unavailable'));
        controller.signal.addEventListener('abort', rejectAbort, { once: true });
      });
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const value = await Promise.race([source(controller.signal), aborted]);
        if (pending !== operation || !active || disposed || controller.signal.aborted) return;
        const renewed = credentials !== null;
        credentials = value;
        available = true;
        protectionReason = null;
        servers = value.iceServers;
        nextRefreshAtMs = Date.now() + value.refreshAfterMs;
        scheduleExpiry();
        changed(servers, { available: true, reason: '', expiresAtMs: value.expiresAtMs }, renewed);
      } catch (error) {
        if (pending !== operation || !active || disposed) return;
        available = false;
        servers = TURN_STUN_SERVERS;
        const reason = error instanceof TurnCredentialFailure ? error.code : 'turn-unavailable';
        if (HARD_PROTECTION_REASONS.has(reason)) protectionReason = reason;
        const nowMs = Date.now();
        let retryAfterMs = credentials ? RETRY_AFTER_MS : 5000;
        if (!protectionReason && credentials && credentials.expiresAtMs > nowMs) {
          retryAfterMs = Math.min(retryAfterMs, Math.max(1000, Math.floor((credentials.expiresAtMs - nowMs) / 2)));
        }
        nextRefreshAtMs = nowMs + retryAfterMs;
        // A transient error cannot authorize relay after an explicit stop.
        changed(servers, { available: false, reason: protectionReason ?? reason,
          expiresAtMs: credentials?.expiresAtMs ?? null }, false);
      } finally {
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', rejectAbort);
        if (pending === operation) { pending = null; scheduleRefresh(); }
      }
    })();
    return operation.promise;
  }
  function start(): Promise<void> {
    if (disposed) return Promise.resolve();
    active = true;
    scheduleExpiry();
    if (!credentials || nextRefreshAtMs <= Date.now() || credentials.expiresAtMs <= Date.now()) return load();
    scheduleRefresh();
    return pending?.promise ?? Promise.resolve();
  }
  function stop(): void {
    active = false;
    pending?.controller.abort();
    pending = null;
    clearTimeout(refreshTimer);
    clearTimeout(expiryTimer);
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
    if (!document.hidden && active && !disposed) {
      expire();
      if (nextRefreshAtMs <= Date.now()) void load();
    }
  }, { signal: lifecycle.signal });
  return {
    start, stop,
    refreshIfUnavailable: () => active && !disposed && (!available || !credentials || credentials.expiresAtMs <= Date.now())
      ? load() : Promise.resolve(),
    servers: () => credentials && credentials.expiresAtMs > Date.now() ? servers : TURN_STUN_SERVERS,
    dispose() { disposed = true; stop(); lifecycle.abort(); credentials = null; servers = TURN_STUN_SERVERS; },
  };
}
