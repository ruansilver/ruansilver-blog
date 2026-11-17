import { getMessageCode } from './message-markdown';

function copyWithSelection(text: string, root: HTMLElement): boolean {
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
  field.dataset.codeCopyField = ''; field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;';
  const onCopy = (event: ClipboardEvent) => {
    if (document.activeElement !== field || !event.clipboardData) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  };
  try {
    document.body.append(field);
    field.focus({ preventScroll: true }); field.select();
    if (document.activeElement !== field) return false;
    document.addEventListener('copy', onCopy);
    return document.execCommand('copy');
  } catch { return false; }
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

export function createCodeCopy(root: HTMLElement, signal: AbortSignal) {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let button: HTMLButtonElement | null = null;
  let status: HTMLElement | null = null;
  let isCurrent: (() => boolean) | null = null;

  function reset(): void {
    generation++;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    button?.removeAttribute('data-copy-result');
    const tooltip = button?.querySelector('.transfer-copy-tooltip');
    if (tooltip) tooltip.textContent = '复制代码';
    if (status) { status.textContent = ''; status.removeAttribute('data-copy-result'); }
    button = null; status = null; isCurrent = null;
  }

  async function copy(target: HTMLButtonElement): Promise<void> {
    const row = target.closest<HTMLElement>('[data-message-id]');
    const block = target.closest<HTMLElement>('.transfer-code');
    const body = block?.closest<HTMLElement>('.transfer-message-text');
    const text = block ? getMessageCode(block) : undefined;
    if (!row || !block || !body || text === undefined || !root.contains(target) || signal.aborted) return;
    reset();
    const attempt = generation, messageId = row.dataset.messageId;
    const current = () => !signal.aborted && generation === attempt && root.contains(target)
      && target.closest('[data-message-id]') === row && row.dataset.messageId === messageId
      && row.contains(body) && body.contains(block) && block.contains(target)
      && getMessageCode(block) === text;
    button = target; isCurrent = current;
    status = root.querySelector<HTMLElement>('[data-code-copy-status]');
    let copied = false;
    try {
      // The platform call happens in the trusted click before the first await.
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      if (!current()) return;
      copied = copyWithSelection(text, root);
    }
    if (!current()) return;
    target.dataset.copyResult = copied ? 'success' : 'failure';
    target.querySelector('.transfer-copy-tooltip')!.textContent = copied ? '已复制' : '复制失败';
    if (status) {
      status.dataset.copyResult = copied ? 'success' : 'failure';
      status.textContent = copied ? '代码已复制' : '复制失败，请手动选中代码后使用系统复制';
    }
    timer = setTimeout(reset, 1500);
  }

  // Content replacement invalidates visible feedback as well as pending work.
  const observer = new MutationObserver(() => { if (isCurrent && !isCurrent()) reset(); });
  observer.observe(root, { childList: true, subtree: true });
  root.addEventListener('pointerdown', (event) => {
    if (event.button === 0 && event.target instanceof Element && event.target.closest('[data-action="copy-message-code"]')) {
      // Pointer copying keeps the current editor focus and native selection.
      event.preventDefault();
    }
  }, { signal });
  signal.addEventListener('abort', () => { reset(); observer.disconnect(); }, { once: true });
  return { copy, reset };
}
