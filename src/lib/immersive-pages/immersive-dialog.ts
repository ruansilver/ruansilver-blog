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
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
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

export function cleanupImmersiveDialogs(): void {
  document.querySelectorAll<HTMLElement>('[data-immersive-dialog]').forEach((dialog) => {
    dialog.hidden = true;
    delete dialog.dataset.returnFocusId;
  });
  document.documentElement.classList.remove('rs-lock');
}
