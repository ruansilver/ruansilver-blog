export interface ImmersiveCursorController {
  setEnabled: (enabled: boolean) => void;
  hide: () => void;
}

export function mountImmersiveCursor(
  app: HTMLElement,
  cursor: HTMLElement | null,
  initiallyEnabled: boolean,
  signal: AbortSignal,
): ImmersiveCursorController {
  const finePointer = matchMedia('(pointer: fine)');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let desired = initiallyEnabled;
  let enabled = false;

  const sync = (): void => {
    enabled = desired && finePointer.matches && !reducedMotion.matches;
    app.classList.toggle('immersive-cursor-disabled', !enabled);
    if (!enabled && cursor) cursor.style.opacity = '0';
  };
  const move = (event: Event): void => {
    if (!enabled || !cursor) return;
    if (document.hidden || document.documentElement.classList.contains('rs-lock')) {
      cursor.style.opacity = '0';
      return;
    }
    const pointer = event as PointerEvent;
    if (pointer.pointerType === 'touch') return;
    cursor.style.transform = `translate3d(${pointer.clientX}px, ${pointer.clientY}px, 0)`;
    cursor.style.opacity = '1';
  };
  const leave = (): void => {
    if (cursor) cursor.style.opacity = '0';
  };

  window.addEventListener('pointermove', move, { passive: true, signal });
  window.addEventListener('pointerleave', leave, { passive: true, signal });
  finePointer.addEventListener('change', sync, { signal });
  reducedMotion.addEventListener('change', sync, { signal });
  sync();

  return {
    setEnabled(next: boolean): void {
      desired = next;
      sync();
    },
    hide: leave,
  };
}
