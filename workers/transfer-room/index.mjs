import { DurableObject } from 'cloudflare:workers';
import { jsonResponse } from '../../server/transfer/http-response.mjs';
import { TransferProbe } from './probe.mjs';
import { RoomMembership } from './room-membership.mjs';
import { TranslationService } from './translation.mjs';
import { TurnService } from './turn.mjs';
import { TURN_ADMIN_PATH, TURN_CREDENTIALS_PATH } from '../../server/transfer/turn-contract.mjs';

// Keep the existing class/migration identity. Probe and room state have distinct
// lifecycles and never share a namespace name in the gateway.
export class TransferRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.probe = new TransferProbe(ctx, env);
    this.room = new RoomMembership(ctx, env);
    this.translation = new TranslationService(ctx, env);
    this.turn = new TurnService(ctx, env);
  }
  fetch(request) {
    const path = new URL(request.url).pathname;
    if ([TURN_ADMIN_PATH, `${TURN_ADMIN_PATH}/refresh`, `${TURN_ADMIN_PATH}/settings`, TURN_CREDENTIALS_PATH].includes(path)) {
      return this.turn.fetch(request);
    }
    if (['/api/transfer/admin/translation', '/api/transfer/admin/translation/models',
      '/api/transfer/translation', '/api/transfer/translate'].includes(path)) return this.translation.fetch(request);
    return path === '/api/transfer/probe' || path === '/api/transfer/ws'
      ? this.probe.fetch(request) : this.room.fetch(request);
  }
  webSocketMessage(socket, message) {
    return socket.deserializeAttachment()?.kind === 'room'
      ? this.room.webSocketMessage(socket, message) : this.probe.webSocketMessage(socket, message);
  }
  webSocketClose(socket) {
    return socket.deserializeAttachment()?.kind === 'room'
      ? this.room.disconnect(socket) : this.probe.webSocketClose(socket);
  }
  webSocketError(socket) {
    return socket.deserializeAttachment()?.kind === 'room'
      ? this.room.disconnect(socket) : this.probe.webSocketError(socket);
  }
  async alarm() {
    if (await this.ctx.storage.get('turn-budget-instance')) return this.turn.alarm();
    if (!await this.room.alarm()) await this.probe.alarm();
  }
}

// Public Worker access cannot reach the private namespace, even with a valid JWT.
export default { fetch() { return jsonResponse({ error: 'not-found' }, 404); } };
