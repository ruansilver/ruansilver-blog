import MarkdownIt from 'markdown-it';

// Text oracle from the public parser, independent of the DOM renderer. Structure,
// raw RTC/request bytes, active elements and node identity have separate checks.
const parser = new MarkdownIt('commonmark', { html: false });
export const normalizeMessageText = (text) => text.replace(/\s+/g, ' ').trim();
export function messageVisibleText(source) {
  const text = (tokens) => tokens.map((token) => token.children ? text(token.children)
    : ['text', 'code_inline', 'fence', 'code_block', 'image'].includes(token.type) ? token.content
      : ['softbreak', 'hardbreak'].includes(token.type) ? '\n' : '').join('');
  return normalizeMessageText(text(parser.parse(source, {})));
}
