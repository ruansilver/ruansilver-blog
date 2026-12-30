import { isMessageMarkdownNestingLimited, parseMessageMarkdown } from './message-markdown-parser.mjs';

// Pure text rules shared by the receiving page and the server. Protected spans
// never depend on model fidelity. The response must retain their exact markers.
const protectedSpans = new RegExp([
  /\[RS_[a-f\d]{32}_\d+\]/.source,
  /https?:\/\/[^\s<>"'`，。！？；、（）【】]+/.source,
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

function* inlineCodes(children, offset = 0) {
  for (const child of children) {
    if (child.type === 'code_inline') yield [offset + child.inlineStart, child];
    // Image labels are tokenized separately, starting just after "![".
    if (child.type === 'image') yield* inlineCodes(child.children, offset + child.inlineStart + 2);
  }
}

function addInlineCodeRanges(token, source, start, ranges) {
  // Block parsing removes quote prefixes and indentation but preserves the
  // order of literal backticks. Map their positions back to the untouched text.
  const ticks = Array.from(source.matchAll(/`/g), match => start + match.index);
  let cursor = 0, tick = 0;
  for (const [pos, code] of inlineCodes(token.children)) {
    if (!token.content.startsWith(code.markup, pos)) return false;
    while (cursor < pos) {
      if (token.content[cursor] === '`') tick++;
      cursor++;
    }
    const count = 2 * code.markup.length + (code.content.match(/`/g)?.length ?? 0);
    const last = ticks[tick + count - 1];
    if (last === undefined) return false;
    ranges.push([ticks[tick], last + 1]);
  }
  return true;
}

function protectedRanges(text) {
  const tokens = parseMessageMarkdown(text);
  // At the parser's block limit code tokens can be omitted. Preserve the whole
  // message instead of sending potentially unprotected code to the model.
  if (isMessageMarkdownNestingLimited(tokens)) return [[0, text.length]];
  const offsets = [0];
  for (const match of text.matchAll(/\r\n?|\n/g)) offsets.push(match.index + match[0].length);
  offsets.push(text.length);
  // CommonMark supplies whole code-block source lines, including tilde fences,
  // longer delimiters, nested lists/quotes and unclosed fences. Keep them exact.
  const ranges = tokens.filter((token) => ['fence', 'code_block'].includes(token.type))
    .map((token) => [offsets[token.map[0]], offsets[token.map[1]] ?? text.length]);
  for (const token of tokens) {
    if (token.type !== 'inline' || !token.content.includes('`')) continue;
    const start = offsets[token.map[0]];
    const source = text.slice(start, offsets[token.map[1]]);
    if (!addInlineCodeRanges(token, source, start, ranges)) return [[0, text.length]];
  }
  // Hide code before scanning for commands. A line inside multiline code
  // starting with e.g. "npm " must not protect prose after the closing ticks.
  const spans = ranges.length ? text.split('') : null;
  for (const [start, end] of ranges) {
    for (let index = start; index < end; index++) {
      if (text[index] !== '\n' && text[index] !== '\r') spans[index] = '`';
    }
  }
  for (const match of (spans?.join('') ?? text).matchAll(protectedSpans)) {
    let value = match[0];
    if (/^https?:\/\//.test(value)) {
      // A Markdown link's closing ')' is syntax, while balanced URL parentheses
      // belong to its destination. Leave only unmatched trailing closers exposed.
      let depth = 0;
      for (let index = 0; index < value.length; index++) {
        if (value[index] === '(') depth++;
        else if (value[index] === ')') {
          if (depth === 0) { value = value.slice(0, index); break; }
          depth--;
        }
      }
    }
    ranges.push([match.index, match.index + value.length]);
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const separate = [];
  for (const range of ranges) {
    if (!separate.length || range[0] >= separate.at(-1)[1]) separate.push(range);
    else separate.at(-1)[1] = Math.max(separate.at(-1)[1], range[1]);
  }
  return separate;
}

function replaceProtectedSpans(text, replacement) {
  let result = '', offset = 0;
  for (const [start, end] of protectedRanges(text)) {
    result += text.slice(offset, start) + replacement(text.slice(start, end)); offset = end;
  }
  return result + text.slice(offset);
}

export function protectTranslationText(text) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const values = [];
  const protectedText = replaceProtectedSpans(text, (value) => {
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
  const remaining = replaceProtectedSpans(text, () => '');
  if (!/\p{L}/u.test(remaining)) return false;
  if (targetLanguage === 'en' && !/[^\x00-\x7f]/.test(remaining)) return false;
  if (targetLanguage === 'zh' && /\p{Script=Han}/u.test(remaining)
    && !/\p{Script=Latin}|\p{Script=Cyrillic}|\p{Script=Arabic}|\p{Script=Hangul}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(remaining)
    && !/[,!?;:]/u.test(remaining)) return false;
  return true;
}
