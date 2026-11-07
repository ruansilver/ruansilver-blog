import { TranslationFailure, normalizeTranslationBaseUrl } from './translation-contract.mjs';

const UPSTREAM_BODY_MAX_BYTES = 1024 * 1024;

export async function callTranslationUpstream(config, apiKey, resource, body, { signal, fetcher = fetch, timeoutMs = 20000 } = {}) {
  if (!['models', 'chat/completions'].includes(resource)) throw new TranslationFailure(400, 'translation-request-invalid');
  const baseUrl = normalizeTranslationBaseUrl(config.baseUrl);
  const lifetime = new AbortController();
  let reader;
  let timer;
  const deadlineAtMs = Date.now() + timeoutMs;
  const cancel = () => lifetime.abort(new TranslationFailure(499, 'translation-cancelled'));
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    const aborted = new Promise((_, reject) => {
      if (lifetime.signal.aborted) reject(lifetime.signal.reason);
      else lifetime.signal.addEventListener('abort', () => reject(lifetime.signal.reason), { once: true });
    });
    timer = setTimeout(() => lifetime.abort(new TranslationFailure(504, 'translation-timeout')), timeoutMs);
    const work = async () => {
      if (lifetime.signal.aborted) throw lifetime.signal.reason;
      const response = await fetcher(`${baseUrl}/${resource}`, {
        method: resource === 'models' ? 'GET' : 'POST', redirect: 'manual', signal: lifetime.signal,
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...(resource === 'models' ? {} : { 'Content-Type': 'application/json' }) },
        ...(resource === 'models' ? {} : { body: JSON.stringify(body) }),
      });
      if (lifetime.signal.aborted) {
        response.body?.cancel().catch(() => {});
        throw lifetime.signal.reason;
      }
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        if (response.status === 429) throw new TranslationFailure(429, 'translation-rate-limited');
        if ([401, 403].includes(response.status)) throw new TranslationFailure(502, 'translation-upstream-denied');
        throw new TranslationFailure(502, 'translation-upstream-unavailable');
      }
      if (!response.body) throw new TranslationFailure(502, 'translation-upstream-invalid');
      reader = response.body.getReader();
      const bytes = new Uint8Array(UPSTREAM_BODY_MAX_BYTES);
      let size = 0;
      for (;;) {
        if (lifetime.signal.aborted) throw lifetime.signal.reason;
        if (Date.now() >= deadlineAtMs) {
          lifetime.abort(new TranslationFailure(504, 'translation-timeout'));
          throw lifetime.signal.reason;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) throw new TranslationFailure(502, 'translation-upstream-invalid');
        size += value.byteLength;
        if (size > UPSTREAM_BODY_MAX_BYTES) throw new TranslationFailure(502, 'translation-upstream-invalid');
        bytes.set(value, size - value.byteLength);
      }
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))); }
      catch { throw new TranslationFailure(502, 'translation-upstream-invalid'); }
    };
    return await Promise.race([work(), aborted]);
  } catch (error) {
    if (lifetime.signal.aborted) throw lifetime.signal.reason;
    if (error instanceof TranslationFailure) throw error;
    throw new TranslationFailure(502, 'translation-upstream-unavailable');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    reader?.cancel().catch(() => {});
    lifetime.abort();
  }
}
