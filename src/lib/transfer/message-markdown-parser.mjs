import MarkdownIt from 'markdown-it';

// Shared syntax for display and translation's protected code spans. No plugins,
// HTML, automatic links, remote media or blog-specific Markdoc extensions.
export const MESSAGE_MARKDOWN_MAX_NESTING = 20;
const parser = new MarkdownIt('commonmark', {
  html: false, linkify: false, typographer: false, maxNesting: MESSAGE_MARKDOWN_MAX_NESTING,
});

export function parseMessageMarkdown(text) {
  return parser.parse(text, {});
}

export function isMessageMarkdownNestingLimited(tokens) {
  return tokens.some((token) => token.nesting === 1 && token.level >= MESSAGE_MARKDOWN_MAX_NESTING - 1);
}
