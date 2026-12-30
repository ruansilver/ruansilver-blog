const MAX_BASE_URL_LENGTH = 2048;

export function parseTranslationBaseUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > MAX_BASE_URL_LENGTH || /[\u0000-\u0020\\?#]/u.test(value)
      || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/iu.test(value)) return null;
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const labels = hostname.split('.');
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || labels.length < 2 || hostname.length > 253 || hostname.endsWith('.')
      || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
      || !/[a-z]/u.test(labels.at(-1))
      || /(?:^|\.)(?:localhost|local|internal)$/u.test(hostname)) return null;
    const path = url.pathname.replace(/\/+$/u, '');
    if (/\/(?:models|chat\/completions)$/u.test(path)
      || path.split('/').some((part) => /^v\d+$/u.test(part) && part !== 'v1')) return null;
    url.pathname = path.endsWith('/v1') ? path : `${path}/v1`;
    return url.href.length <= MAX_BASE_URL_LENGTH ? url.href : null;
  } catch {
    return null;
  }
}
