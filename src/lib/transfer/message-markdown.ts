import { isMessageMarkdownNestingLimited, parseMessageMarkdown, MESSAGE_MARKDOWN_MAX_BYTES, MESSAGE_MARKDOWN_MAX_NODES } from './message-markdown-parser.mjs';
import type { Token } from 'markdown-it';
import { tokenizeWith } from '@speed-highlight/core/tokenize';
import { js, ts, json, bash, py, jsdoc, todo, regex } from '@speed-highlight/core/languages';
export type MessageClipboardContent = Readonly<{ text: string; html: string }>;
const sources = new WeakMap<HTMLElement, MessageClipboardContent>();
const codeSources = new WeakMap<HTMLElement, string>();

export function getMessageClipboardContent(body: HTMLElement): MessageClipboardContent | undefined {
  return sources.get(body);
}

export function getMessageCode(block: HTMLElement): string | undefined {
  return codeSources.get(block);
}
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

const codeLanguages = new Map([
  ['js', { label: 'JavaScript', grammar: js }], ['javascript', { label: 'JavaScript', grammar: js }],
  ['ts', { label: 'TypeScript', grammar: ts }], ['typescript', { label: 'TypeScript', grammar: ts }],
  ['json', { label: 'JSON', grammar: json }],
  ['sh', { label: 'Bash', grammar: bash }], ['bash', { label: 'Bash', grammar: bash }], ['shell', { label: 'Bash', grammar: bash }],
  ['py', { label: 'Python', grammar: py }], ['python', { label: 'Python', grammar: py }],
]);
const tokenClasses = new Map([
  ['kwd', 'transfer-syntax-keyword'], ['oper', 'transfer-syntax-keyword'],
  ['str', 'transfer-syntax-string'], ['num', 'transfer-syntax-number'],
  ['bool', 'transfer-syntax-number'], ['null', 'transfer-syntax-number'],
  ['cmnt', 'transfer-syntax-comment'], ['func', 'transfer-syntax-function'],
]);

function appendCode(token: Token, parent: Node, budget: { remaining: number }): void {
  // Fixed wrappers and the plain-text fallback are included in the node budget.
  if ((budget.remaining -= 11) < 0) throw new Error('Message Markdown node budget exceeded');
  const block = document.createElement('div'); block.className = 'transfer-code';
  const head = document.createElement('div'); head.className = 'transfer-code-head';
  const language = token.info.trim().split(/\s+/, 1)[0];
  const known = codeLanguages.get(language.toLowerCase());
  const label = document.createElement('span');
  label.className = 'transfer-code-language'; label.dataset.codeLanguage = language;
  label.textContent = known?.label ?? (language || '代码');
  const copy = document.createElement('button');
  copy.type = 'button'; copy.className = 'transfer-icon-button transfer-code-copy';
  copy.dataset.action = 'copy-message-code'; copy.setAttribute('aria-label', '复制代码');
  const icon = document.createElement('span');
  icon.className = 'transfer-code-copy-icon'; icon.setAttribute('aria-hidden', 'true');
  const tooltip = document.createElement('span');
  tooltip.className = 'transfer-copy-tooltip'; tooltip.setAttribute('role', 'tooltip');
  tooltip.textContent = '复制代码';
  copy.append(icon, tooltip); head.append(label, copy);
  const pre = document.createElement('pre'); pre.tabIndex = 0; pre.setAttribute('aria-label', '代码块');
  const code = document.createElement('code');
  // Bound synchronous grammar work. Long code remains fully readable as text.
  const canHighlight = token.content.length <= 8192 && token.content.split('\n').every((line) => line.length <= 2048);
  if (known && canHighlight) {
    const fragment = document.createDocumentFragment();
    let remaining = budget.remaining;
    let exceeded = false;
    try {
      tokenizeWith(token.content, known.grammar, (text, type) => {
        if (!text) return;
        const className = type ? tokenClasses.get(type) : undefined;
        remaining -= className ? 2 : 1;
        if (remaining < 0) { exceeded = true; throw new Error('Code token node budget exceeded'); }
        if (className) {
          const span = document.createElement('span'); span.className = className; span.textContent = text; fragment.append(span);
        } else fragment.append(document.createTextNode(text));
      }, { languages: { js, py, jsdoc, todo, regex } });
      if (exceeded || fragment.textContent !== token.content) throw new Error('Code token text mismatch');
      code.append(fragment); budget.remaining = remaining;
    } catch { code.textContent = token.content; }
  } else code.textContent = token.content;
  pre.append(code); block.append(head, pre); parent.appendChild(block);
  codeSources.set(block, token.content);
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
      if (--budget.remaining < 0) throw new Error('Message Markdown node budget exceeded');
      const code = document.createElement('code'); code.textContent = token.content; current.appendChild(code); continue;
    }
    if (token.type === 'fence' || token.type === 'code_block') {
      appendCode(token, current, budget); continue;
    }
    if (token.type === 'hr') { current.appendChild(document.createElement('hr')); continue; }
    if (token.nesting === -1 && (openTags[token.type.replace(/_close$/, '_open')] || token.type === 'heading_close')) {
      if (stack.length < 2) throw new Error('Unbalanced Message Markdown');
      stack.pop(); continue;
    }
    const tag = token.type === 'heading_open' && /^h[1-6]$/.test(token.tag) ? token.tag : openTags[token.type];
    if (!tag) throw new Error('Unsupported Message Markdown token');
    const href = token.attrGet('href');
    const url = tag === 'a' && typeof href === 'string' ? linkUrl(href) : null;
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

// Export only the semantic nodes we constructed, never live UI or computed
// theme styles. This shares the parser, link policy and fallback with display.
function clipboardHtml(fragment: DocumentFragment): string {
  const output = document.createElement('div');
  output.style.cssText = 'color:#1f2328;background-color:#ffffff;font-family:system-ui,sans-serif;font-size:16px;line-height:1.65;text-align:left;';
  const styles: Record<string, string> = {
    p: 'margin:0 0 12px;white-space:pre-wrap;', li: 'white-space:pre-wrap;',
    ul: 'margin:12px 0;padding-left:1.6em;', ol: 'margin:12px 0;padding-left:1.6em;',
    blockquote: 'margin:12px 0;padding-left:16px;border-left:3px solid #d0d7de;',
    code: 'font-family:ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;',
    pre: 'background:#f6f8fa;color:#1f2328;font-family:ui-monospace,Menlo,Consolas,monospace;white-space:pre;padding:12px;',
    a: 'color:#0969da;text-decoration:underline;',
  };
  function append(node: Node, parent: Node): void {
    if (node.nodeType === Node.TEXT_NODE) { parent.appendChild(node.cloneNode()); return; }
    if (!(node instanceof HTMLElement)) return;
    if (node.classList.contains('transfer-code')) {
      const pre = document.createElement('pre'), code = document.createElement('code');
      pre.style.cssText = styles.pre;
      code.style.cssText = 'font-family:ui-monospace,Menlo,Consolas,monospace;white-space:pre;';
      code.textContent = codeSources.get(node)!;
      pre.append(code); parent.appendChild(pre); return;
    }
    const tag = node.localName;
    if (tag === 'span') { for (const child of node.childNodes) append(child, parent); return; }
    if (!/^(?:p|h[1-6]|ul|ol|li|blockquote|em|strong|a|code|hr)$/.test(tag)) return;
    const element = document.createElement(tag);
    if (styles[tag]) element.style.cssText = styles[tag];
    if (/^h[1-6]$/.test(tag)) element.style.cssText = 'margin:16px 0 8px;font-weight:700;line-height:1.5;';
    if (node instanceof HTMLAnchorElement) {
      const url = linkUrl(node.getAttribute('href'));
      if (url) { element.setAttribute('href', url.href); element.setAttribute('rel', 'noopener noreferrer nofollow'); }
    }
    if (node instanceof HTMLOListElement) element.setAttribute('start', String(node.start));
    for (const child of node.childNodes) append(child, element);
    parent.appendChild(element);
  }
  for (const node of fragment.childNodes) append(node, output);
  return output.outerHTML;
}

export function renderMessageMarkdown(container: HTMLElement, source: string): void {
  if (sources.get(container)?.text === source) return;
  const fragment = document.createDocumentFragment();
  try {
    // The live contracts are 8KiB originals and 32KiB translations. Larger
    // isolated inputs remain readable without asking the parser to process them.
    if (new TextEncoder().encode(source).byteLength > MESSAGE_MARKDOWN_MAX_BYTES) throw new Error('Message Markdown byte limit exceeded');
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
    } else appendTokens(tokens, fragment, { remaining: MESSAGE_MARKDOWN_MAX_NODES });
  } catch {
    const paragraph = document.createElement('p'); paragraph.textContent = source;
    fragment.replaceChildren(paragraph);
  }
  const html = clipboardHtml(fragment);
  container.replaceChildren(fragment);
  sources.set(container, Object.freeze({ text: source, html })); // Removed rows are collectible.
}
