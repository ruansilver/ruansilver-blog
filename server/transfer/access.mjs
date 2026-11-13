import { jsonResponse } from './http-response.mjs';
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';

export class AccessFailure extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

let cachedKeySet;

export async function hashAccessSubject(identity) {
  const value = JSON.stringify([identity.issuer, identity.audience, identity.sub]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Only service configuration chooses keys. JWT jku/jwk/x5u and identity headers
// never select a key or establish an identity. Loopback is for isolated fixtures.
function readAccessConfiguration(request, env) {
  try {
    const issuer = new URL(env.ACCESS_ISSUER);
    const local = (url) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    const production = issuer.protocol === 'https:' && issuer.hostname.endsWith('.cloudflareaccess.com');
    const fixture = issuer.protocol === 'http:' && local(issuer) && local(new URL(request.url));
    if ((!production && !fixture) || issuer.username || issuer.password || issuer.search || issuer.hash || issuer.pathname !== '/') throw new Error();
    if (typeof env.ACCESS_AUD !== 'string' || !env.ACCESS_AUD.trim() || env.ACCESS_AUD.length > 256) throw new Error();
    return { issuer: issuer.origin, audience: env.ACCESS_AUD };
  } catch {
    throw new AccessFailure(503, 'access-not-configured');
  }
}

export async function verifyAccess(request, env) {
  const config = readAccessConfiguration(request, env);
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) throw new AccessFailure(401, 'access-required');
  if (token.length > 8192) throw new AccessFailure(401, 'access-invalid');
  let header;
  try { header = decodeProtectedHeader(token); }
  catch { throw new AccessFailure(401, 'access-invalid'); }
  try {
    if (header.alg !== 'RS256' || !header.kid || header.jku || header.jwk || header.x5u) throw new Error();
    if (cachedKeySet?.issuer !== config.issuer) {
      cachedKeySet = {
        issuer: config.issuer,
        keys: createRemoteJWKSet(new URL(`${config.issuer}/cdn-cgi/access/certs`), {
          timeoutDuration: 3000, cooldownDuration: 5000, cacheMaxAge: 300000,
        }),
      };
    }
    const { payload } = await jwtVerify(token, cachedKeySet.keys, {
      issuer: config.issuer, audience: config.audience, algorithms: ['RS256'],
      requiredClaims: ['iss', 'aud', 'exp', 'sub'],
    });
    if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 256) throw new Error();
    return { sub: payload.sub, expiresAt: payload.exp * 1000, issuer: config.issuer, audience: config.audience };
  } catch (error) {
    // A broken key service must not be confused with an authentication success.
    if (error instanceof TypeError || ['ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID', 'ERR_JOSE_GENERIC'].includes(error.code)) {
      throw new AccessFailure(503, 'access-keys-unavailable');
    }
    throw new AccessFailure(401, 'access-invalid');
  }
}

export function failureResponse(error) {
  const known = error instanceof AccessFailure;
  return jsonResponse({ error: known ? error.code : 'service-unavailable' }, known ? error.status : 503);
}
