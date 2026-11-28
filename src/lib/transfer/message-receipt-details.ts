// Read-only tooltip content, shared by hover, keyboard focus and tap. Native
// popovers escape the scroll container and own outside-click dismissal.
export function createMessageReceiptDetails(root: HTMLElement, signal: AbortSignal) {
  let active: { button: HTMLButtonElement; panel: HTMLElement; pinned: boolean } | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelClose = () => { if (closeTimer !== null) clearTimeout(closeTimer); closeTimer = null; };
  function close() {
    cancelClose();
    const previous = active; active = null;
    if (!previous) return;
    observer.disconnect();
    previous.button.setAttribute('aria-expanded', 'false');
    if (previous.panel.matches(':popover-open')) previous.panel.hidePopover();
  }
  function position() {
    if (!active) return;
    const { button, panel } = active;
    const anchor = button.getBoundingClientRect(), stream = button.closest('[data-message-stream]')?.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? innerWidth, height = viewport?.height ?? innerHeight;
    if (!button.isConnected || !panel.isConnected || !anchor.width || !anchor.height
      || stream && (anchor.bottom <= stream.top || anchor.top >= stream.bottom)) { close(); return; }
    panel.style.maxWidth = `${Math.max(0, width - 16)}px`;
    const above = Math.max(0, anchor.top - top - 12);
    const below = Math.max(0, top + height - anchor.bottom - 12);
    // Measure the content without temporarily expanding the scrolling panel:
    // expansion would clamp scrollTop on every captured scroll event.
    const contentHeight = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
    const placeAbove = contentHeight <= above || above >= below;
    // Long member lists scroll on the roomier side of the trigger. Clamping a
    // viewport-height panel alone could cover its own toggle on short screens.
    panel.style.maxHeight = `${placeAbove ? above : below}px`;
    const bounds = panel.getBoundingClientRect();
    const y = placeAbove ? anchor.top - bounds.height - 4 : anchor.bottom + 4;
    panel.style.left = `${Math.max(left + 8, Math.min(anchor.right - bounds.width, left + width - bounds.width - 8))}px`;
    panel.style.top = `${Math.max(top + 8, Math.min(y, top + height - bounds.height - 8))}px`;
  }
  const observer = new ResizeObserver(position);
  function open(button: HTMLButtonElement) {
    cancelClose();
    if (signal.aborted || !root.isConnected || !button.isConnected) return;
    if (active?.button === button) return;
    close();
    const panel = button.parentElement!.querySelector<HTMLElement>('[data-receipt-details]')!;
    active = { button, panel, pinned: false };
    panel.showPopover();
    button.setAttribute('aria-expanded', 'true');
    position(); if (active) observer.observe(panel);
  }
  function leave() {
    cancelClose();
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (active && !active.pinned && document.activeElement !== active.button
        && !active.button.matches(':hover') && !active.panel.matches(':hover')) close();
    }, 140);
  }
  root.addEventListener('pointerover', event => {
    if (event.pointerType !== 'mouse') return;
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLButtonElement>('[data-receipt-trigger]');
    if (button) open(button);
    else if (active?.panel.contains(target)) cancelClose();
  }, { signal });
  root.addEventListener('pointerout', event => {
    if (event.pointerType === 'mouse' && active) leave();
  }, { signal });
  root.addEventListener('focusin', event => {
    if (event.target instanceof HTMLButtonElement && event.target.matches('[data-receipt-trigger]')) open(event.target);
  }, { signal });
  root.addEventListener('focusout', event => {
    // Tapping read-only panel content can focus the enclosing message stream.
    // Keep a click-pinned panel open until an explicit dismiss/toggle instead.
    if (active?.button === event.target) leave();
  }, { signal });
  root.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-receipt-trigger]') : null;
    if (!button) return;
    event.preventDefault(); // Hover/focus may have opened it before this tap.
    if (active?.button === button && active.pinned) close();
    else { open(button); if (active) active.pinned = true; }
  }, { signal });
  root.addEventListener('toggle', event => {
    if (active?.panel === event.target && !active.panel.matches(':popover-open')) close();
  }, { signal, capture: true });
  document.addEventListener('keydown', event => {
    // Keyboard traversal leaves the details without changing normal Tab order.
    if (event.key === 'Tab' && active) { close(); return; }
    if (event.key !== 'Escape' || !active) return;
    // A tooltip never takes focus; Escape leaves keyboard focus on its trigger.
    event.preventDefault(); close();
  }, { signal });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') close(); }, { signal });
  root.addEventListener('scroll', position, { signal, capture: true, passive: true });
  window.addEventListener('resize', position, { signal, passive: true });
  window.visualViewport?.addEventListener('resize', position, { signal, passive: true });
  window.visualViewport?.addEventListener('scroll', position, { signal, passive: true });
  signal.addEventListener('abort', close, { once: true });
  return { close };
}
