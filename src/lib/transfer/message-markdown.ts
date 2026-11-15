import { isMessageMarkdownNestingLimited, parseMessageMarkdown } from './message-markdown-parser.mjs';
import type MarkdownIt from 'markdown-it';

type Token = ReturnType<MarkdownIt['parse']>[number];
const sources = new WeakMap<HTMLElement, string>();
const openTags: Record<string, string> = {
  paragraph_open: 'p', bullet_list_open: 'ul', ordered_list_open: 'ol', list_item_open: 'li',
  blockquote_open: 'blockquote', em_open: 'em', strong_open: 'strong', link_open: 'a',
};

function linkUrl(value: string | null): URL | null {
  // Chat messages have no content-relative URL base. Only explicit web/email
  // destinations become links; no source-provided attributes reach the DOM.
  if (!value || !/^(?:https?:\/\/|mailto:)/i.test(value) || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

function appendTokens(tokens: Token[], parent: Node, budget: { remaining: number }): void {
  const stack: Node[] = [parent];
  for (const token of tokens) {
    if (--budget.remaining < 0) throw new Error('Message Markdown node budget exceeded');
    if (token.hidden) continue; // Tight-list paragraphs have no wrapper.
    const current = stack[stack.length - 1];
    if (token.type === 'inline') { appendTokens(token.children ?? [], current, budget); continue; }
    if (token.type === 'text' || token.type === 'image') {
      current.appendChild(document.createTextNode(token.content)); continue;
    }
    if (token.type === 'softbreak' || token.type === 'hardbreak') {
      current.appendChild(document.createTextNode('\n')); continue;
    }
    if (token.type === 'code_inline') {
      const code = document.createElement('code'); code.textContent = token.content; current.appendChild(code); continue;
    }
    if (token.type === 'fence' || token.type === 'code_block') {
      const pre = document.createElement('pre');
      pre.tabIndex = 0; pre.setAttribute('aria-label', '代码块');
      const code = document.createElement('code'); code.textContent = token.content;
      pre.append(code); current.appendChild(pre); continue;
    }
    if (token.type === 'hr') { current.appendChild(document.createElement('hr')); continue; }
    if (token.nesting === -1 && (openTags[token.type.replace(/_close$/, '_open')] || token.type === 'heading_close')) {
      if (stack.length < 2) throw new Error('Unbalanced Message Markdown');
      stack.pop(); continue;
    }
    const tag = token.type === 'heading_open' && /^h[1-6]$/.test(token.tag) ? token.tag : openTags[token.type];
    if (!tag) throw new Error('Unsupported Message Markdown token');
    const url = tag === 'a' ? linkUrl(token.attrGet('href')) : null;
    const element = document.createElement(tag === 'a' && !url ? 'span' : tag);
    if (url) {
      const link = element as HTMLAnchorElement;
      link.href = url.href;
      link.rel = 'noopener noreferrer nofollow'; link.referrerPolicy = 'no-referrer';
      if (url.protocol !== 'mailto:') link.target = '_blank';
    }
    if (tag === 'ol') {
      const start = Number(token.attrGet('start') ?? 1);
      if (Number.isSafeInteger(start) && start > 0 && start <= 999999999) (element as HTMLOListElement).start = start;
    }
    current.appendChild(element); stack.push(element);
  }
  if (stack.length !== 1) throw new Error('Unbalanced Message Markdown');
}

export function renderMessageMarkdown(container: HTMLElement, source: string): void {
  if (sources.get(container) === source) return;
  const fragment = document.createDocumentFragment();
  try {
    // The live contracts are 8KiB originals and 32KiB translations. Larger
    // isolated inputs remain readable without asking the parser to process them.
    if (new TextEncoder().encode(source).byteLength > 32768) throw new Error('Message Markdown byte limit exceeded');
    const tokens = parseMessageMarkdown(source) as Token[];
    // The parser skips remaining block lines at maxNesting instead of throwing.
    // Fall back before that boundary so deeply nested messages never lose text.
    if (isMessageMarkdownNestingLimited(tokens)) throw new Error('Message Markdown nesting limit reached');
    // Preserve ordinary chat's exact whitespace, including pasted indentation.
    // Markdown formatting still uses the parsed structure whenever it is present.
    const inline = tokens.length === 3 && tokens[0].type === 'paragraph_open' && tokens[1].type === 'inline' ? tokens[1] : null;
    if (inline?.children?.every((child) => ['text', 'softbreak'].includes(child.type))
      && inline.children.map((child) => child.type === 'softbreak' ? '\n' : child.content).join('') === source.trim()) {
      const paragraph = document.createElement('p'); paragraph.textContent = source; fragment.append(paragraph);
    } else appendTokens(tokens, fragment, { remaining: 8192 });
  } catch {
    const paragraph = document.createElement('p'); paragraph.textContent = source;
    fragment.replaceChildren(paragraph);
  }
  container.replaceChildren(fragment);
  sources.set(container, source); // One source per live container; removed rows are collectible.
}
