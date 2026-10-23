import { jsonResponse } from '../../server/transfer/http-response.mjs';
import { DurableObject } from 'cloudflare:workers';
import { verifyAccess, failureResponse } from '../../server/transfer/access.mjs';

// This is an authenticated transport probe, not a room or membership service.
export class TransferRoom extends DurableObject {
  requestWindows = new Map();

  getActiveProbeSockets() {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN && socket.deserializeAttachment().expiresAt > Date.now());
  }

  async fetch(request) {
    try {
      // Reverify at the private binding boundary; no forwarded identity is trusted.
      const identity = await verifyAccess(request, this.env);
      const subject = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity.sub))))
        .map((byte) => byte.toString(16).padStart(2, '0')).join('');
      const now = Date.now();
      for (const [key, value] of this.requestWindows) if (value.until <= now) this.requestWindows.delete(key);
      let bucket = this.requestWindows.get(subject);
      if (!bucket) {
        if (this.requestWindows.size >= 256) return jsonResponse({ error: 'probe-rate-limited' }, 429);
        bucket = { count: 0, until: now + 10000 };
        this.requestWindows.set(subject, bucket);
      }
      if (++bucket.count > 20) return jsonResponse({ error: 'probe-rate-limited' }, 429);
      const path = new URL(request.url).pathname;
      if (path === '/api/transfer/probe') return jsonResponse({ service: 'transfer-probe', authenticated: true, connections: this.getActiveProbeSockets().length });
      if (path !== '/api/transfer/ws') return jsonResponse({ error: 'not-found' }, 404);
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return jsonResponse({ error: 'websocket-required' }, 426);
      const activeSockets = this.getActiveProbeSockets();
      if (activeSockets.length >= 16 || activeSockets.filter((socket) => socket.deserializeAttachment().subject === subject).length >= 2) return jsonResponse({ error: 'probe-connection-limit' }, 429);
      const [client, server] = Object.values(new WebSocketPair());
      const expiresAt = Math.min(identity.expiresAt, now + 60000);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ subject, expiresAt, window: now, count: 0 });
      // Compute from accepted sockets before the first storage await: concurrent
      // handshakes cannot overwrite an earlier expiry with a later one.
      await this.ctx.storage.setAlarm(Math.min(...this.getActiveProbeSockets().map((socket) => socket.deserializeAttachment().expiresAt)));
      server.send(JSON.stringify({ type: 'probe-ready' }));
      return new Response(null, { status: 101, webSocket: client });
    } catch (error) {
      return failureResponse(error);
    }
  }

  webSocketMessage(socket, message) {
    const state = socket.deserializeAttachment();
    if (Date.now() >= state.expiresAt) return socket.close(1008, 'probe-expired');
    if (typeof message !== 'string') return socket.close(1003, 'text-only');
    if (new TextEncoder().encode(message).byteLength > 1024) return socket.close(1009, 'message-too-large');
    if (Date.now() - state.window >= 1000) { state.window = Date.now(); state.count = 0; }
    if (++state.count > 10) return socket.close(1008, 'probe-rate-limited');
    socket.serializeAttachment(state);
    // No echo, broadcast, chat, file payload or per-chunk progress in this DO.
    if (message !== '{"type":"ping"}') return socket.close(1008, 'unsupported-probe');
    socket.send('{"type":"pong"}');
  }

  // A peer may omit a close code (1005), which cannot be sent on the wire.
  webSocketClose(socket) { socket.close(1000, ''); }
  webSocketError(socket) { socket.close(1011, 'probe-closed'); }

  async alarm() {
    let next = Infinity;
    for (const socket of this.ctx.getWebSockets()) {
      const { expiresAt } = socket.deserializeAttachment();
      if (expiresAt <= Date.now()) socket.close(1008, 'probe-expired');
      else if (socket.readyState === WebSocket.OPEN) next = Math.min(next, expiresAt);
    }
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
  }
}

// The Worker has no public proxy to its DO namespace, even with forged headers.
export default { fetch() { return jsonResponse({ error: 'not-found' }, 404); } };
