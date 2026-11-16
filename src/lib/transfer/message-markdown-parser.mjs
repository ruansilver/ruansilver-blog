import MarkdownIt from 'markdown-it';

// Shared syntax for display and translation's protected code spans. No plugins,
// HTML, automatic links, remote media or blog-specific Markdoc extensions.
export const MESSAGE_MARKDOWN_MAX_NESTING = 20;
export const MESSAGE_MARKDOWN_MAX_BYTES = 32768;
export const MESSAGE_MARKDOWN_MAX_NODES = 8192;
const parser = new MarkdownIt('commonmark', {
  html: false, linkify: false, typographer: false, maxNesting: MESSAGE_MARKDOWN_MAX_NESTING,
});

export function parseMessageMarkdown(text) {
  return parser.parse(text, {});
}

export function isMessageMarkdownNestingLimited(tokens) {
  return tokens.some((token) => token.nesting === 1 && token.level >= MESSAGE_MARKDOWN_MAX_NESTING - 1);
}

// Match the visible leaves of the same safe syntax used by the renderer.
// Unknown or limited input is preserved for its literal-source fallback.
export function hasMessageContent(source) {
  if (!source?.trim()) return false;
  if (new TextEncoder().encode(source).byteLength > MESSAGE_MARKDOWN_MAX_BYTES) return true;
  try {
    const tokens = parseMessageMarkdown(source);
    if (isMessageMarkdownNestingLimited(tokens)) return true;
    const pending = [...tokens];
    let remaining = MESSAGE_MARKDOWN_MAX_NODES;
    let visible = false;
    const structural = /^(?:paragraph|heading|bullet_list|ordered_list|list_item|blockquote|em|strong|link)_(?:open|close)$/;
    while (pending.length) {
      if (--remaining < 0) return true;
      const token = pending.pop();
      if (token.type === 'inline') pending.push(...(token.children ?? []));
      else if (['text', 'image', 'code_inline', 'fence', 'code_block'].includes(token.type)) visible ||= Boolean(token.content.trim());
      else if (token.type === 'hr') visible = true;
      else if (!structural.test(token.type) && !['softbreak', 'hardbreak'].includes(token.type)) return true;
    }
    return visible;
  } catch { return true; }
}
