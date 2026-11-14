import { jsonResponse } from './http-response.mjs';
import { verifyAccess, failureResponse } from './access.mjs';
import { hasEmptyRequestBody } from './request-body.mjs';
import { normalizeRoomCode, isLegacyRoomCode } from './room-code.mjs';
import { TURN_ADMIN_PATH, TURN_CREDENTIALS_PATH } from './turn-contract.mjs';

export async function transferGateway(request, env) {
  try {
    const url = new URL(request.url);
    const isTurn = [TURN_ADMIN_PATH, `${TURN_ADMIN_PATH}/settings`, `${TURN_ADMIN_PATH}/refresh`, TURN_CREDENTIALS_PATH].includes(url.pathname);
    const isAdmin = ['/api/transfer/admin/translation', '/api/transfer/admin/translation/models',
      TURN_ADMIN_PATH, `${TURN_ADMIN_PATH}/settings`, `${TURN_ADMIN_PATH}/refresh`].includes(url.pathname);
    if (!isAdmin) await verifyAccess(request, env);
    if (request.headers.has('Origin') && request.headers.get('Origin') !== url.origin) return jsonResponse({ error: 'origin-denied' }, 403);
    if (url.search) return jsonResponse({ error: 'query-not-allowed' }, 400);
    if (['/api/transfer/admin/translation', '/api/transfer/admin/translation/models',
      '/api/transfer/translation', '/api/transfer/translate'].includes(url.pathname) || isTurn) {
      if (!env.TRANSFER_ROOM) return jsonResponse({ error: 'room-binding-unavailable' }, 503);
      const headers = new Headers();
      const credentialHeader = isAdmin ? 'Authorization' : 'Cf-Access-Jwt-Assertion';
      if (request.headers.has(credentialHeader)) headers.set(credentialHeader, request.headers.get(credentialHeader));
      for (const name of ['Origin', 'Content-Type']) {
        if (request.headers.has(name)) headers.set(name, request.headers.get(name));
      }
      const stub = env.TRANSFER_ROOM.get(env.TRANSFER_ROOM.idFromName(isTurn ? 'turn-budget' : 'translation-settings'));
      return await stub.fetch(new Request(request, { headers, redirect: 'manual' }));
    }
    const isCreate = url.pathname === '/api/transfer/rooms';
    const roomMatch = url.pathname.match(/^\/api\/transfer\/rooms\/([^/]+)\/ws$/);
    const roomCode = roomMatch && normalizeRoomCode(roomMatch[1]);
    if (roomMatch && isLegacyRoomCode(roomMatch[1])) return jsonResponse({ error: 'room-expired' }, 410);
    const isProbe = ['/api/transfer/probe', '/api/transfer/ws'].includes(url.pathname);
    if (!isCreate && !roomCode && !isProbe) return jsonResponse({ error: 'not-found' }, 404);
    if (request.method !== (isCreate ? 'POST' : 'GET')) return jsonResponse({ error: 'method-not-allowed' }, 405);
    // No client-selected creation attributes, token body, or unbounded body read.
    if (!await hasEmptyRequestBody(request)) return jsonResponse({ error: 'body-not-allowed' }, 400);
    if (!env.TRANSFER_ROOM) return jsonResponse({ error: 'room-binding-unavailable' }, 503);
    const headers = new Headers({ 'Cf-Access-Jwt-Assertion': request.headers.get('Cf-Access-Jwt-Assertion') });
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') headers.set('Upgrade', 'websocket');
    if (roomCode) url.pathname = `/api/transfer/rooms/${roomCode}/ws`;
    const name = isCreate ? 'room-allocator' : roomCode ? `room:${roomCode}` : 'gateway-probe';
    const stub = env.TRANSFER_ROOM.get(env.TRANSFER_ROOM.idFromName(name));
    return await stub.fetch(new Request(url, { method: request.method, headers }));
  } catch (error) {
    return failureResponse(error);
  }
}
