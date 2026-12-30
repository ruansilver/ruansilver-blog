import { getMessageCode, getMessageClipboardContent, getMessageSelectionClipboardContent } from './message-markdown';

function copyWithSelection(text: string, root: HTMLElement, html?: string): 'rich' | 'plain' | null {
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const input = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? focused : null;
  const inputSelection = input && input.selectionStart !== null
    ? { start: input.selectionStart, end: input.selectionEnd!, direction: input.selectionDirection } : null;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
  const anchor = selection?.anchorNode, focus = selection?.focusNode;
  const anchorOffset = selection?.anchorOffset ?? 0, focusOffset = selection?.focusOffset ?? 0;
  const scrolls = new Map<Element, { top: number; left: number }>();
  for (const node of [focused, anchor?.parentElement, focus?.parentElement, root.querySelector('[data-message-stream]')]) {
    for (let element = node; element; element = element.parentElement) {
      scrolls.set(element, { top: element.scrollTop, left: element.scrollLeft });
    }
  }
  const field = document.createElement('textarea');
  field.value = text; field.readOnly = true; field.tabIndex = -1;
  if (html === undefined) field.dataset.codeCopyField = '';
  else field.dataset.messageCopyField = '';
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;';
  let rich = false;
  const onCopy = (event: ClipboardEvent) => {
    if (document.activeElement !== field || !event.clipboardData) return;
    try {
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
      if (html !== undefined) {
        event.clipboardData.setData('text/html', html);
        rich = event.clipboardData.getData('text/html') === html;
      }
    } catch { /* Default textarea copy or the already-written plain format remains. */ }
  };
  try {
    document.body.append(field);
    field.focus({ preventScroll: true }); field.select();
    if (document.activeElement !== field) return null;
    document.addEventListener('copy', onCopy);
    return document.execCommand('copy') ? rich ? 'rich' : 'plain' : null;
  } catch { return null; }
  finally {
    document.removeEventListener('copy', onCopy);
    field.remove();
    if (focused?.isConnected) focused.focus({ preventScroll: true });
    if (selection) {
      selection.removeAllRanges();
      for (const range of ranges) {
        if (range.startContainer.isConnected && range.endContainer.isConnected) selection.addRange(range);
      }
      if (ranges.length === 1 && anchor?.isConnected && focus?.isConnected) {
        selection.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
      }
    }
    if (input?.isConnected && inputSelection) input.setSelectionRange(inputSelection.start, inputSelection.end, inputSelection.direction ?? undefined);
    for (const [element, position] of scrolls) {
      element.scrollTop = position.top; element.scrollLeft = position.left;
    }
  }
}

export function createMessageCopy(root: HTMLElement, signal: AbortSignal) {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let button: HTMLButtonElement | null = null;
  let status: HTMLElement | null = null;
  let isCurrent: (() => boolean) | null = null;
  let label = '';
  let expanded: HTMLElement | null = null;
  let touchStart: { at: number; x: number; y: number } | null = null;

  function collapseActions(): void {
    expanded?.removeAttribute('data-message-actions-open');
    expanded = null;
  }

  function clearFeedback(): void {
    generation++;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    button?.removeAttribute('data-copy-result');
    const tooltip = button?.querySelector('.transfer-copy-tooltip');
    if (tooltip) tooltip.textContent = label;
    if (status) { status.textContent = ''; status.removeAttribute('data-copy-result'); }
    button = null; status = null; isCurrent = null;
  }

  function reset(): void {
    clearFeedback(); collapseActions(); touchStart = null;
  }

  function prepareOriginal(target: HTMLButtonElement, originalText: string, messageIsCurrent: () => boolean) {
    const row = target.closest<HTMLElement>('[data-message-id]');
    if (!row || !messageIsCurrent()) return;
    // A translation moves the original into details without replacing the row.
    // Only accept the renderer's cached source, never the visible translation.
    const readOriginal = () => {
      const details = row.querySelector(':scope > [data-translation-original]');
      const body = (details ?? row).querySelector<HTMLElement>(':scope > .transfer-message-text');
      return body && getMessageClipboardContent(body);
    };
    const content = readOriginal();
    if (!content || content.text !== originalText) return;
    const isCurrent = () => messageIsCurrent() && target.closest('[data-message-id]') === row
      && readOriginal()?.text === originalText;
    return { copy: () => copy(target, { content, isCurrent }) };
  }

  async function copy(target: HTMLButtonElement, original?: { content: { text: string; html: string }; isCurrent: () => boolean }): Promise<void> {
    const whole = Boolean(original) || target.dataset.action === 'copy-message';
    const row = target.closest<HTMLElement>('[data-message-id]');
    const block = target.closest<HTMLElement>('.transfer-code');
    const body = whole ? row?.querySelector<HTMLElement>(':scope > .transfer-message-text') : block?.closest<HTMLElement>('.transfer-message-text');
    const content = original?.content ?? (body && whole ? getMessageClipboardContent(body) : undefined);
    const text = whole ? content?.text : block ? getMessageCode(block) : undefined;
    if (!row || !body || text === undefined || (!whole && !block) || !root.contains(target) || signal.aborted || original && !original.isCurrent()) return;
    clearFeedback();
    if (whole && matchMedia('(hover: none)').matches) { collapseActions(); expanded = row; row.dataset.messageActionsOpen = ''; }
    const attempt = generation, messageId = row.dataset.messageId;
    const current = () => !signal.aborted && generation === attempt && root.contains(target)
      && target.closest('[data-message-id]') === row && row.dataset.messageId === messageId
      && (original ? original.isCurrent() : whole ? row.querySelector(':scope > .transfer-message-text') === body && getMessageClipboardContent(body) === content
        : row.contains(body) && body.contains(block!) && block!.contains(target) && getMessageCode(block!) === text);
    button = target; isCurrent = current;
    label = original ? '更多消息操作' : whole ? '复制消息' : '复制代码';
    status = root.querySelector<HTMLElement>('[data-code-copy-status]');
    let copied: 'rich' | 'plain' | null = null;
    try {
      // The platform call happens in the trusted click before the first await.
      if (whole) {
        await navigator.clipboard.write([new ClipboardItem({
          'text/html': new Blob([content!.html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        })]);
        copied = 'rich';
      } else { await navigator.clipboard.writeText(text); copied = 'plain'; }
    } catch {
      if (!current()) return;
      copied = copyWithSelection(text, root, content?.html);
      if (!copied && whole) {
        if (!current()) return;
        try { await navigator.clipboard.writeText(text); copied = 'plain'; } catch { /* Report the actual failure below. */ }
      }
    }
    if (!current()) return;
    target.dataset.copyResult = copied ? 'success' : 'failure';
    const plainOnly = whole && copied === 'plain';
    target.querySelector('.transfer-copy-tooltip')!.textContent = plainOnly ? '已复制纯文本' : copied ? '已复制' : '复制失败';
    if (status) {
      status.dataset.copyResult = copied ? 'success' : 'failure';
      status.textContent = plainOnly ? '已复制纯文本，未保留格式' : copied ? original ? '原文已复制' : whole ? '消息已复制' : '代码已复制'
        : whole ? '复制失败，请手动选中文字后使用系统复制' : '复制失败，请手动选中代码后使用系统复制';
    }
    timer = setTimeout(clearFeedback, 1500);
  }

  document.addEventListener('copy', (event) => {
    if (signal.aborted || !root.isConnected || event.defaultPrevented || !event.clipboardData) return;
    // The native copy target can be body even when the selection is in the
    // stream. Editors and our offscreen fallback always retain their own copy.
    const isEditor = (node: EventTarget | null) => node instanceof HTMLElement
      && (node.isContentEditable || Boolean(node.closest('input,textarea,[data-code-copy-field],[data-message-copy-field]')));
    if (isEditor(event.target) || isEditor(document.activeElement) || root.querySelector('dialog[open]')) return;
    const selection = window.getSelection(), stream = root.querySelector<HTMLElement>('[data-message-stream]');
    if (!selection || selection.isCollapsed || !stream) return;
    const content = getMessageSelectionClipboardContent(stream, selection);
    if (!content) return;
    try {
      event.clipboardData.setData('text/plain', content.text);
      event.preventDefault();
      event.clipboardData.setData('text/html', content.html);
    } catch { /* Keep an accepted plain format when HTML is unavailable. */ }
  }, { signal });

  // Content replacement invalidates visible feedback as well as pending work.
  const observer = new MutationObserver(() => { if (isCurrent && !isCurrent()) reset(); });
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-message-id'] });
  root.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch') touchStart = { at: performance.now(), x: event.clientX, y: event.clientY };
    if (event.button === 0 && event.target instanceof Element && event.target.closest('[data-action="copy-message-code"],[data-action="copy-message"]')) {
      // Pointer copying keeps the current editor focus and native selection.
      event.preventDefault();
    }
  }, { signal });
  root.addEventListener('pointercancel', () => { touchStart = null; }, { signal });
  root.addEventListener('focusin', (event) => {
    if (!matchMedia('(hover: none)').matches || !(event.target instanceof Element) || !event.target.closest('.transfer-message-actions')) return;
    const row = event.target.closest<HTMLElement>('[data-message-id]');
    collapseActions();
    if (row) { expanded = row; row.dataset.messageActionsOpen = ''; }
  }, { signal });
  root.addEventListener('click', (event) => {
    if (!matchMedia('(hover: none)').matches || !(event.target instanceof Element)) return;
    // A dialog may already be removed after restoring its message trigger.
    if (event.target.closest('dialog,button,a,input,textarea,summary,[role="button"],[data-receipt-details]')) return;
    if (!window.getSelection()?.isCollapsed) return;
    const start = touchStart; touchStart = null;
    if (start && (performance.now() - start.at >= 500 || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10)) return;
    const row = event.target.closest<HTMLElement>('[data-message-id]');
    const next = row?.querySelector('[data-action="copy-message"]') && row !== expanded ? row : null;
    collapseActions();
    if (next) { expanded = next; next.dataset.messageActionsOpen = ''; }
  }, { signal });
  signal.addEventListener('abort', () => { reset(); observer.disconnect(); }, { once: true });
  return { copy, prepareOriginal, reset };
}
