export interface ImmersiveDialogOptions {
  openEvent: string;
  closeEvent: string;
}

function visibleDialogs(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-immersive-dialog]'))
    .filter((dialog) => !dialog.hidden);
}

function focusables(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(
    'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
  )).filter((element) => !element.hidden && element.offsetParent !== null);
}

export function openImmersiveDialog(
  dialog: HTMLElement,
  trigger: HTMLElement | null,
  options: ImmersiveDialogOptions,
): void {
  const otherDialogs = visibleDialogs().filter((item) => item !== dialog);
  otherDialogs.forEach((item) => {
    item.hidden = true;
    delete item.dataset.returnFocusId;
  });
  dialog.dataset.returnFocusId = trigger?.id ?? '';
  dialog.hidden = false;
  document.documentElement.classList.add('rs-lock');
  focusables(dialog)[0]?.focus();
  document.dispatchEvent(new CustomEvent(options.openEvent));
}

export function closeImmersiveDialog(
  dialog: HTMLElement,
  options: ImmersiveDialogOptions,
): void {
  if (dialog.hidden) return;
  const returnFocusId = dialog.dataset.returnFocusId;
  dialog.hidden = true;
  delete dialog.dataset.returnFocusId;
  if (!visibleDialogs().length) document.documentElement.classList.remove('rs-lock');
  document.dispatchEvent(new CustomEvent(options.closeEvent));
  if (returnFocusId) document.getElementById(returnFocusId)?.focus();
}

export function handleImmersiveDialogKeydown(event: KeyboardEvent): void {
  const dialog = visibleDialogs().at(-1);
  if (!dialog) return;
  if (event.key === 'Tab') {
    const items = focusables(dialog);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  }
}

export function cleanupImmersiveDialogs(app: HTMLElement): void {
  app.querySelectorAll<HTMLElement>('[data-immersive-dialog]').forEach((dialog) => {
    dialog.hidden = true;
    delete dialog.dataset.returnFocusId;
  });
  if (app.isConnected) document.documentElement.classList.remove('rs-lock');
}

export function mountImmersiveSettings(app: HTMLElement, signal: AbortSignal): void {
  const settings = app.querySelector<HTMLElement>('#immersive-settings');
  if (!settings) return;
  const events = { openEvent: 'immersive-settings:open', closeEvent: 'immersive-settings:close' };

  app.addEventListener('click', event => {
    const target = event.target as Element | null;
    const opener = target?.closest<HTMLElement>('[data-open-immersive-settings]');
    if (opener && settings.hidden) {
      event.preventDefault();
      openImmersiveDialog(settings, opener, events);
    } else if (target?.closest('[data-close-immersive-settings]')) {
      event.preventDefault();
      closeImmersiveDialog(settings, events);
    }
  }, { signal });
  document.addEventListener('keydown', event => {
    if (settings.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeImmersiveDialog(settings, events);
    } else {
      handleImmersiveDialogKeydown(event);
    }
  }, { signal });
}
