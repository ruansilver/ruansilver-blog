export class TranslationFailure extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function normalizeTranslationBaseUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\\?#]/u.test(value)
      || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/iu.test(value)) throw new Error();
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const labels = hostname.split('.');
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || labels.length < 2 || hostname.length > 253 || hostname.endsWith('.')
      || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
      || !/[a-z]/u.test(labels.at(-1))
      || /(?:^|\.)(?:localhost|local|internal)$/u.test(hostname)) throw new Error();
    const path = url.pathname.replace(/\/+$/u, '');
    if (/\/(?:models|chat\/completions)$/u.test(path)
      || path.split('/').some((part) => /^v\d+$/u.test(part) && part !== 'v1')) throw new Error();
    url.pathname = path.endsWith('/v1') ? path : `${path}/v1`;
    return url.toString().replace(/\/$/u, '');
  } catch {
    throw new TranslationFailure(400, 'translation-base-url-invalid');
  }
}

export async function readTranslationJson(request, maxBytes = 16384) {
  if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new TranslationFailure(415, 'translation-content-type-invalid');
  }
  let reader;
  let timer;
  try {
    if (!request.body || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error();
    reader = request.body.getReader();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new TranslationFailure(400, 'translation-request-invalid')), 1000);
    });
    const deadlineAtMs = Date.now() + 1000;
    const bytes = new Uint8Array(maxBytes);
    let size = 0;
    for (;;) {
      if (Date.now() >= deadlineAtMs) throw new TranslationFailure(400, 'translation-request-invalid');
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error();
      size += value.byteLength;
      if (size > maxBytes) throw new TranslationFailure(413, 'translation-request-too-large');
      bytes.set(value, size - value.byteLength);
    }
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch (error) {
    if (error instanceof TranslationFailure) throw error;
    throw new TranslationFailure(400, 'translation-request-invalid');
  } finally {
    clearTimeout(timer);
    reader?.cancel().catch(() => {});
  }
}

function decodeBase64(value) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) throw new Error();
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (encodeBase64(bytes) !== value) throw new Error();
  return bytes;
}

function encodeBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

export function readTranslationKeyring(env) {
  try {
    const keyring = JSON.parse(env.TRANSLATION_KEYRING);
    if (!keyring || typeof keyring !== 'object' || Array.isArray(keyring)
      || typeof keyring.active !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(keyring.active)
      || !keyring.keys || typeof keyring.keys !== 'object' || Array.isArray(keyring.keys)
      || !Object.hasOwn(keyring.keys, keyring.active)) throw new Error();
    for (const [keyId, key] of Object.entries(keyring.keys)) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(keyId) || decodeBase64(key).byteLength !== 32) throw new Error();
    }
    return { active: keyring.active, keys: keyring.keys };
  } catch {
    throw new TranslationFailure(503, 'translation-key-unavailable');
  }
}

function encryptionParameters(iv, revision) {
  if ((typeof revision !== 'string' && typeof revision !== 'number') || !String(revision)) throw new Error();
  return { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`ruansilver-translation:${revision}`) };
}

export async function sealTranslationKey(apiKey, revision, env) {
  try {
    if (typeof apiKey !== 'string' || !apiKey.trim() || new TextEncoder().encode(apiKey).byteLength > 8192) throw new Error();
    const keyring = readTranslationKeyring(env);
    const key = await crypto.subtle.importKey('raw', decodeBase64(keyring.keys[keyring.active]), 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(encryptionParameters(iv, revision), key, new TextEncoder().encode(apiKey));
    return { keyId: keyring.active, iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)) };
  } catch {
    throw new TranslationFailure(503, 'translation-key-unavailable');
  }
}

export async function openTranslationKey(envelope, revision, env) {
  try {
    const keyring = readTranslationKeyring(env);
    if (!envelope || !Object.hasOwn(keyring.keys, envelope.keyId)) throw new Error();
    const iv = decodeBase64(envelope.iv);
    if (iv.byteLength !== 12 || typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length > 11000) throw new Error();
    const key = await crypto.subtle.importKey('raw', decodeBase64(keyring.keys[envelope.keyId]), 'AES-GCM', false, ['decrypt']);
    const plaintext = await crypto.subtle.decrypt(encryptionParameters(iv, revision), key, decodeBase64(envelope.ciphertext));
    const apiKey = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    if (!apiKey.trim()) throw new Error();
    return apiKey;
  } catch {
    throw new TranslationFailure(503, 'translation-key-unavailable');
  }
}

export async function requireTranslationAdmin(request, fetcher = fetch) {
  const authorization = request.headers.get('Authorization');
  if (!authorization || !/^Bearer [!-~]{1,4096}$/u.test(authorization)) {
    throw new TranslationFailure(401, 'github-auth-required');
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();
  const timer = setTimeout(abort, 5000);
  let response;
  try {
    if (controller.signal.aborted) throw new Error();
    response = await fetcher('https://api.github.com/repos/ruansilver/ruansilver', {
      headers: { Authorization: authorization, Accept: 'application/vnd.github+json',
        'User-Agent': 'ruansilver-admin', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'manual', signal: controller.signal,
    });
    if (response.status === 401) throw new TranslationFailure(401, 'github-auth-invalid');
    if (response.status === 429 || (response.status === 403
      && (response.headers.get('X-RateLimit-Remaining') === '0' || response.headers.has('Retry-After')))) {
      throw new TranslationFailure(503, 'github-permissions-unavailable');
    }
    if (response.status === 403 || response.status === 404) throw new TranslationFailure(403, 'translation-admin-required');
    if (!response.ok) throw new TranslationFailure(503, 'github-permissions-unavailable');
    let repository;
    try { repository = await readTranslationJson(response, 65536); }
    catch { throw new TranslationFailure(503, 'github-permissions-unavailable'); }
    if (controller.signal.aborted) throw new Error();
    if (repository.permissions?.push !== true) throw new TranslationFailure(403, 'translation-admin-required');
  } catch (error) {
    if (error instanceof TranslationFailure) throw error;
    throw new TranslationFailure(503, 'github-permissions-unavailable');
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
    response?.body?.cancel().catch(() => {});
  }
}
