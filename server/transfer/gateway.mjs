import { jsonResponse } from './http-response.mjs';
import { verifyAccess, failureResponse } from './access.mjs';

export async function transferGateway(request, env) {
  try {
    await verifyAccess(request, env);
    const url = new URL(request.url);
    if (request.headers.has('Origin') && request.headers.get('Origin') !== url.origin) return jsonResponse({ error: 'origin-denied' }, 403);
    if (request.method !== 'GET') return jsonResponse({ error: 'method-not-allowed' }, 405);
    if (url.search) return jsonResponse({ error: 'query-not-allowed' }, 400);
    if (!['/api/transfer/probe', '/api/transfer/ws'].includes(url.pathname)) return jsonResponse({ error: 'not-found' }, 404);
    if (!env.TRANSFER_ROOM) return jsonResponse({ error: 'room-binding-unavailable' }, 503);
    // Fresh allowlisted headers discard all client-supplied internal identities.
    const headers = new Headers({ 'Cf-Access-Jwt-Assertion': request.headers.get('Cf-Access-Jwt-Assertion') });
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') headers.set('Upgrade', 'websocket');
    const stub = env.TRANSFER_ROOM.get(env.TRANSFER_ROOM.idFromName('gateway-probe'));
    // Return the binding response directly, including its WebSocket on 101.
    return await stub.fetch(new Request(url, { headers }));
  } catch (error) {
    return failureResponse(error);
  }
}
