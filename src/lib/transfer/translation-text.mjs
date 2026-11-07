// Pure text rules shared by the receiving page and the server. Protected spans
// never depend on model fidelity. The response must retain their exact markers.
const protectedSpans = new RegExp([
  /\[RS_[a-f\d]{32}_\d+\]/.source,
  /`{3,}[^\n]*\n[\s\S]*?`{3,}/.source,
  /`[^`\n]+`/.source,
  /https?:\/\/[^\s<>"'，。！？；（）【】]+/.source,
  /\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/.source,
  /^\s*(?:\$ |(?:git|npm|npx|node|python3?|curl|ssh|docker|kubectl|pip|pnpm|yarn|sudo) )[^\n]+/.source,
  // Explicit protocol terms keep ordinary uppercase prose translatable.
  /\b(?:HTTP|HTTPS|TCP|UDP|RTC|ICE|STUN|TURN|API|URL|URI|JSON|JWT|JWK|JWKS|HTML|CSS|SQL|SSH|TLS|SSL|DNS|IP|IPv4|IPv6|CPU|GPU|RAM|WASM|ASCII|UTF-8|SHA-256|SDK|CLI)\b/.source,
  /\b(?=[A-Z\d_-]*[A-Z])(?=[A-Z\d_-]*\d)[A-Z\d_-]+\b/.source,
  /\b[A-Z][a-z\d]+(?:[A-Z][A-Za-z\d]*)+\b/.source,
  /\b[a-z]+(?:[A-Z][A-Za-z\d]*)+\b/.source,
  /\b[a-zA-Z]\w*_\w+\b/.source,
  /\b[A-Za-z]\w*(?:\.[A-Za-z]\w*)+\b/.source,
].join('|'), 'gm');

export function protectTranslationText(text) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const values = [];
  const protectedText = text.replace(protectedSpans, (value) => {
    const marker = `[RS_${nonce}_${values.length}]`;
    values.push({ marker, value });
    return marker;
  });
  return { text: protectedText, values };
}

export function restoreTranslationText(text, protectedText) {
  let result = text;
  for (const { marker, value } of protectedText.values) {
    if (result.split(marker).length !== 2) return null;
    // A callback keeps literal replacement strings such as $& unchanged.
    result = result.replace(marker, () => value);
  }
  const markers = result.match(/\[RS_[a-f\d]{32}_\d+\]/g) ?? [];
  const originalMarkers = protectedText.values.flatMap(({ value }) => value.match(/\[RS_[a-f\d]{32}_\d+\]/g) ?? []);
  if (markers.sort().join('\n') !== originalMarkers.sort().join('\n')) return null;
  return result;
}

export function needsTranslation(text, targetLanguage) {
  const remaining = text.replace(protectedSpans, '');
  if (!/\p{L}/u.test(remaining)) return false;
  if (targetLanguage === 'en' && !/[^\x00-\x7f]/.test(remaining)) return false;
  if (targetLanguage === 'zh' && /\p{Script=Han}/u.test(remaining)
    && !/\p{Script=Latin}|\p{Script=Cyrillic}|\p{Script=Arabic}|\p{Script=Hangul}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(remaining)
    && !/[,!?;:]/u.test(remaining)) return false;
  return true;
}
