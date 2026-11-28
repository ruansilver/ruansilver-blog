import { FILE_CHANNEL_HINTS, fileChannelHint } from './file-failure-hints';
import { createComposerNotices } from './composer-notices';
import { createMessageCopy } from './message-copy';
import { createMessageReceiptDetails } from './message-receipt-details';
import { createPanelHistory } from './panel-history';
import { captureMessageScroll, restoreMessageScroll, recordMessageScroll, scrollToLatestMessage, markMessageScrollGesture } from './message-scroll';
import { createMemberDialog, formatFileSize, memberLabel, renderLanguageSegments, renderMessages, renderTransferView, updateRoomCodeSlots, updateFileMessage, updateMessageReceipt, updateRoomConnection, updateRoomMembers, type ChatView, type FileView, type MessageView, type TransferView } from './transfer-view';
import { normalizeRoomCode, isLegacyRoomCode } from './room-code.mjs';
import { hasMessageContent } from './message-markdown-parser.mjs';
import { createRoomSession, readResumableRoomCode, type RoomMember, type RoomSession } from './room-session';
import { createRtcSession } from './rtc-session';
import { applyTextRead, mergeTextReceipt } from './text-receipts';
import { createFileDraft } from './file-draft';
import { sampleFileProgress, type FileProgressSample } from './file-progress';
import { createFileSender, type FileSenderSnapshot } from './file-sender';
import { createFileReceiver, fileReceiverKey, type FileReceiverSnapshot } from './file-receiver';
import { senderFileView, receiverFileView } from './file-view';
import type { FileTransfer, FileChannelFailureReason } from './file-session';
import type { ConnectionPath, ConnectionState } from './connection-view';
import { ScreenWakeLockController } from '../immersive-pages/screen-wake-lock';
import { createTranslationClient, type TranslationLanguage } from './translation-client';
import { fetchTurnCredentials, turnLeaseRequiresStop } from './turn-credentials';
export { normalizeRoomCode } from './room-code.mjs';

const LEGACY_ROOM_HINT = '旧版房间码已失效，请创建新房间或输入新的六位房间码加入。';
const ROOM_KEYBOARD_PREFERENCE_KEY = 'rs-transfer-keyboard';
const INVALID_ROOM_HINT = '请输入六位数字房间码，检查号码后重试。';
function fileMediaType(file: File): string {
  try { return file.type; } catch { return ''; }
}

export function detectFileDownloadCapabilities() {
  const secure = window.isSecureContext;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return {
    secure,
    platform: ios ? 'ios' : /Android/.test(navigator.userAgent) ? 'android' : 'other',
    streaming: secure && Boolean(navigator.serviceWorker) && typeof TransformStream === 'function'
      && typeof MessageChannel === 'function' && typeof crypto.randomUUID === 'function',
  };
}

// The initial view is a display input for isolated UI tests and future service integration.
// Production calls this without chat data and cannot fabricate room membership.
export function mountTransferPage(root: HTMLElement, initialView?: TransferView): (reason?: 'leave' | 'pagehide') => void {
  if (root.dataset.controllerReady === 'true') return () => {};
  root.dataset.controllerReady = 'true';
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const messageCopy = createMessageCopy(root, signal);
  const receiptDetails = createMessageReceiptDetails(root, signal);
  const sharedRoomInput = new URL(location.href).searchParams.get('room');
  const sharedRoomCode = normalizeRoomCode(sharedRoomInput);
  const sharedRoomNotice = sharedRoomInput !== null && !sharedRoomCode
    ? isLegacyRoomCode(sharedRoomInput) ? LEGACY_ROOM_HINT : '分享链接中的房间码无效，请创建新房间或输入六位房间码加入。' : '';
  let view: TransferView = initialView ?? { screen: 'lobby', notice: sharedRoomNotice, ...(sharedRoomCode ? { sharedRoomCode } : {}) };
  const fileDraft = createFileDraft();
  let dialog: HTMLDialogElement | null = null;
  let dialogLifetime: AbortController | null = null;
  let dialogTrigger: HTMLElement | null = null;
  let dialogDismiss: (() => void) | null = null;
  let shareGeneration = 0;
  const panelHistory = createPanelHistory(signal, (panelTraversal) => closeDialog(false, panelTraversal));
  let dragDepth = 0;
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let viewportFrame: number | null = null;
  let composerFrame: number | null = null;
  let isComposing = false;
  let roomSession: RoomSession | null = null;
  let rtcSession: ReturnType<typeof createRtcSession> | null = null;
  const notices = createComposerNotices(root);
  let fileSubmitFeedback: 'none' | 'capability' | 'pending' = 'none';
  let fileSender: ReturnType<typeof createFileSender> | null = null;
  let fileReceiver: ReturnType<typeof createFileReceiver> | null = null;
  const fileSources = new Map<string, { name: string; size: number; mediaType: string;
    samples: Map<string, FileProgressSample>; snapshot?: FileSenderSnapshot }>();
  // Only catalog receipt registers display ownership. Closing a row removes
  // this binding; later preparation/cleanup callbacks cannot recreate it.
  const incomingSources = new Map<string, { snapshot: FileReceiverSnapshot; sample?: FileProgressSample; blocked?: string; startFailed?: boolean }>();
  let peerStates = new Map<string, ConnectionState>();
  let peerPaths = new Map<string, ConnectionPath>();
  const fileCapabilities = new Map<string, { ready: boolean; reason?: FileChannelFailureReason }>();
  const peerRtcGenerations = new Map<string, string | undefined>();
  let lastSubmittedRoomCode: string | null = null;
  let roomCodeComposing = false;
  let roomCodeDrag: { pointerId: number; start: number } | null = null;
  let roomCodeSelection: { value: string; start: number; end: number } | null = null;
  let operationGeneration = 0;
  let translationRenderGeneration: number | null = null;
  let currentLanguage: TranslationLanguage = 'original';
  const translationClient = createTranslationClient({ update: (id, translation, task) => {
    if (signal.aborted || view.screen !== 'chat') return;
    const message = view.messages.find((item) => item.id === id && !item.system
      && item.text === task.text && hasMessageContent(item.text));
    if (!message) return;
    message.translationTarget = task.targetLanguage;
    message.translation = translation;
    const generation = operationGeneration;
    if (translationRenderGeneration === generation) return;
    translationRenderGeneration = generation;
    queueMicrotask(() => {
      if (translationRenderGeneration === generation) translationRenderGeneration = null;
      if (!signal.aborted && operationGeneration === generation && view.screen === 'chat') renderMessages(root, view);
    });
  } });
  const fileActivity = new Map<string, FileTransfer & { cleanup?: Promise<void> }>();
  // Includes preparation without a transfer ID and failures after row closure.
  const requestActivity = new Map<string, FileReceiverSnapshot>();
  let fileCleanupFailed = false;
  const wakeLock = new ScreenWakeLockController(null, null);
  let wakeDesired = false;
  let hasTrustedGesture = false;
  let protectingLeave = false;
  wakeLock.initialize();
  function beforeUnload(event: BeforeUnloadEvent): void {
    event.preventDefault();
    event.returnValue = '';
  }
  function updateFileActivity(): void {
    refreshReceiveFileActions();
    const protecting = fileCleanupFailed || fileActivity.size > 0 || requestActivity.size > 0;
    if (protecting !== protectingLeave) {
      protectingLeave = protecting;
      if (protecting) window.addEventListener('beforeunload', beforeUnload);
      else window.removeEventListener('beforeunload', beforeUnload);
    }
    const desired = Array.from(fileActivity.values()).some(({ state }) =>
      ['opening', 'transferring', 'waiting-delivered', 'delivering'].includes(state))
      || Array.from(requestActivity.values()).some(snapshot => receiverActive(snapshot));
    if (desired === wakeDesired) return;
    wakeDesired = desired;
    if (hasTrustedGesture || !desired) wakeLock.setDesired(desired);
    else wakeLock.restoreDesired(true);
  }
  function trackFileActivity(event: FileTransfer,
    files: ReturnType<typeof createRtcSession>['files']): void {
    const key = `${event.direction}:${event.memberId}:${event.transferId}`;
    let activity = fileActivity.get(key);
    if (terminalFile(event.state)) {
      if (!activity || activity.cleanup) return;
      activity.state = event.state;
      // Capture the original owner before RTC removes this peer. Closed rows
      // still protect started I/O until its existing cleanup barrier settles.
      activity.cleanup = files.cancel(event.memberId, event.transferId);
      const owned = activity;
      const settled = () => {
        if (fileActivity.get(key) !== owned) return;
        fileActivity.delete(key);
        updateFileActivity();
      };
      void activity.cleanup.then(settled, () => {
        // Failed cleanup retains leave protection. The terminal state releases
        // Wake Lock, while fileCleanupError keeps the failure observable.
      });
    } else {
      if (!activity) {
        activity = { ...event };
        fileActivity.set(key, activity);
      }
      if (!activity.cleanup) Object.assign(activity, event);
    }
    updateFileActivity();
  }
  function confirmLeave(): boolean {
    return !protectingLeave || window.confirm('仍有文件传输或资源清理未完成，离开会取消传输。确定离开？');
  }
  const approvedNavigationSources = new WeakSet<Element>();
  const isHashNavigation = (from: URL, to: URL) => from.origin === to.origin
    && from.pathname === to.pathname && from.search === to.search && Boolean(to.hash) && from.href !== to.href;
  // Astro's preventDefault on before-preparation requests a full reload. Cancel
  // the original link click instead, before its delegated router sees it.
  document.addEventListener('click', (event) => {
    if (!protectingLeave || event.defaultPrevented || event.button !== 0
      || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
    if (!link || link.hasAttribute('download') || link.hasAttribute('data-astro-reload')
      || (link.target && link.target !== '_self')) return;
    const to = new URL(link.href, location.href);
    // The site's RSS destination uses Astro's non-HTML/native fallback.
    if (to.origin !== location.origin || to.pathname === '/rss.xml' || isHashNavigation(new URL(location.href), to)) return;
    if (confirmLeave()) approvedNavigationSources.add(link);
    else event.preventDefault();
  }, { signal, capture: true });
  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  navigation?.addEventListener('navigate', (event) => {
    const { navigationType, destination, hashChange } = event as Event & {
      navigationType?: string; destination?: { url: string; sameDocument: boolean }; hashChange?: boolean;
    };
    if (panelHistory.isTraversal(event) || !protectingLeave || !event.cancelable || navigationType !== 'traverse' || !destination?.sameDocument
      || hashChange) return;
    if (!confirmLeave()) event.preventDefault();
  }, { signal });
  document.addEventListener('astro:before-preparation', (event) => {
    if (!protectingLeave || !event.cancelable || event.defaultPrevented) return;
    const { sourceElement, navigationType, from, to } = event as Event & {
      sourceElement?: Element; navigationType?: string; from?: URL; to?: URL;
    };
    if (sourceElement && approvedNavigationSources.delete(sourceElement)) return;
    if (from && to && isHashNavigation(from, to)) return;
    // A browser may disallow cancelling history traversal. Preserve its policy.
    if (navigationType === 'traverse') return;
    // Programmatic navigation uses the native beforeunload confirmation once.
    event.preventDefault();
  }, { signal });
  const activateWakeLock = (event: Event) => {
    if (!event.isTrusted) return;
    hasTrustedGesture = true;
    wakeLock.activateAfterUserGesture();
  };
  root.addEventListener('pointerdown', activateWakeLock, { signal, capture: true });
  root.addEventListener('keydown', activateWakeLock, { signal, capture: true });
  document.addEventListener('visibilitychange', () => wakeLock.handleVisibilityChange(), { signal });
  const viewport = window.visualViewport;
  const navigationElement = document.querySelector<HTMLElement>('.nav');
  const coarsePointer = window.matchMedia('(pointer: coarse)');
  const shortEntryViewport = window.matchMedia('(height < 520px)');
  let roomKeyboardPreference: 'page' | 'system' | null = null;
  try {
    const saved = localStorage.getItem(ROOM_KEYBOARD_PREFERENCE_KEY);
    if (saved === 'page' || saved === 'system') roomKeyboardPreference = saved;
  } catch { /* Unavailable storage leaves the environment default active. */ }
  const mobileLayout = window.matchMedia('(max-width: 640px)');
  const shortLandscape = window.matchMedia('(max-height: 500px) and (orientation: landscape)');
  let observedInput: HTMLTextAreaElement | null = null;
  let observedInputWidth = 0;
  const composerObserver = new ResizeObserver((entries) => {
    const entry = entries.find(({ target }) => target === observedInput);
    if (!entry || entry.contentRect.width === observedInputWidth) return;
    observedInputWidth = entry.contentRect.width;
    scheduleComposerFit();
  });
  const timelineObserver = new ResizeObserver(() => {
    if (!signal.aborted) { notices.refresh(); restoreMessageScroll(root); }
  });
  renderTransferView(root, view);
  syncLanguageControls();
  syncRoomKeyboard();
  observeComposer();
  function syncRoomKeyboard(): void {
    if (signal.aborted) return;
    const input = root.querySelector<HTMLInputElement>('#transfer-room-code');
    const keypad = root.querySelector<HTMLElement>('#transfer-code-keypad');
    const toggle = root.querySelector<HTMLButtonElement>('[data-action="room-keyboard"]');
    if (!input || !keypad || !toggle) return;
    const pageKeyboard = roomKeyboardPreference === 'page'
      || (roomKeyboardPreference === null && (coarsePointer.matches || shortEntryViewport.matches));
    input.inputMode = pageKeyboard ? 'none' : 'numeric';
    if (!pageKeyboard && keypad.contains(document.activeElement)) toggle.focus({ preventScroll: true });
    keypad.hidden = !pageKeyboard;
    toggle.textContent = pageKeyboard ? '使用系统键盘' : '屏幕键盘';
    toggle.setAttribute('aria-expanded', String(pageKeyboard));
  }
  function fitComposer(): void {
    if (signal.aborted) return;
    const input = root.querySelector<HTMLTextAreaElement>('textarea');
    const composer = root.querySelector<HTMLElement>('.transfer-composer');
    const field = root.querySelector<HTMLElement>('.transfer-compose-field');
    if (!input || !composer || !field) return;
    const scroll = captureMessageScroll(root);
    const style = getComputedStyle(input);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    const lineHeight = parseFloat(style.lineHeight);
    const maxRows = shortLandscape.matches ? 1 : mobileLayout.matches ? 5 : 8;
    const composerStyle = getComputedStyle(composer);
    const fieldStyle = getComputedStyle(field);
    const available = parseFloat(composerStyle.maxHeight)
      - parseFloat(composerStyle.paddingTop) - parseFloat(composerStyle.paddingBottom)
      - parseFloat(composerStyle.borderTopWidth) - parseFloat(composerStyle.borderBottomWidth)
      - parseFloat(fieldStyle.paddingTop) - parseFloat(fieldStyle.paddingBottom)
      - parseFloat(fieldStyle.borderTopWidth) - parseFloat(fieldStyle.borderBottomWidth);
    const maxHeight = Math.max(44, Math.min(lineHeight * maxRows + padding + border, available));
    const scrollTop = input.scrollTop;
    input.style.height = '0px';
    const contentHeight = input.scrollHeight + border;
    input.style.height = `${Math.max(44, Math.min(contentHeight, maxHeight))}px`;
    input.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden';
    input.scrollTop = scrollTop;
    notices.refresh();
    restoreMessageScroll(root, scroll);
  }
  function scheduleComposerFit(): void {
    if (signal.aborted || composerFrame !== null) return;
    composerFrame = requestAnimationFrame(() => { composerFrame = null; fitComposer(); });
  }
  function observeComposer(): void {
    composerObserver.disconnect();
    timelineObserver.disconnect();
    const stream = root.querySelector<HTMLElement>('[data-message-stream]');
    if (stream) timelineObserver.observe(stream);
    observedInput = root.querySelector<HTMLTextAreaElement>('textarea');
    observedInputWidth = 0;
    if (observedInput) composerObserver.observe(observedInput);
    fitComposer();
  }
  function fitVisibleViewport(): void {
    if (signal.aborted) return;
    const scroll = captureMessageScroll(root);
    const zoomed = viewport && viewport.scale > 1.01;
    const height = (!zoomed && viewport?.height) || window.innerHeight;
    const top = (!zoomed && viewport?.offsetTop) || 0;
    const navigationBounds = navigationElement?.getBoundingClientRect();
    const navigationOverlap = navigationBounds
      ? Math.max(0, Math.min(navigationBounds.bottom, top + height) - Math.max(navigationBounds.top, top))
      : 0;
    root.style.setProperty('--transfer-viewport-height', `${height}px`);
    root.style.setProperty('--transfer-viewport-top', `${top}px`);
    root.style.setProperty('--transfer-nav-overlap', `${navigationOverlap}px`);
    fitComposer();
    restoreMessageScroll(root, scroll);
  }
  function scheduleViewportFit(): void {
    if (viewportFrame !== null) return;
    viewportFrame = requestAnimationFrame(() => { viewportFrame = null; fitVisibleViewport(); });
  }
  const navigationObserver = new ResizeObserver(scheduleViewportFit);
  if (navigationElement) navigationObserver.observe(navigationElement, { box: 'border-box' });
  window.addEventListener('resize', scheduleViewportFit, { signal });
  viewport?.addEventListener('resize', scheduleViewportFit, { signal });
  viewport?.addEventListener('scroll', scheduleViewportFit, { signal });
  coarsePointer.addEventListener('change', scheduleComposerFit, { signal });
  coarsePointer.addEventListener('change', syncRoomKeyboard, { signal });
  shortEntryViewport.addEventListener('change', syncRoomKeyboard, { signal });
  mobileLayout.addEventListener('change', scheduleComposerFit, { signal });
  shortLandscape.addEventListener('change', scheduleComposerFit, { signal });
  document.fonts.addEventListener('loadingdone', scheduleComposerFit, { signal });
  void document.fonts.ready.then(scheduleComposerFit);
  fitVisibleViewport();

  function clearFeedback(): void {
    if (feedbackTimer !== null) clearTimeout(feedbackTimer);
    feedbackTimer = null;
    for (const feedback of root.querySelectorAll<HTMLElement>('[data-action-feedback]')) {
      feedback.textContent = '';
      feedback.hidden = true;
    }
  }
  function showActionFeedback(text: string): void {
    clearFeedback();
    const feedback = dialog?.querySelector<HTMLElement>('[data-action-feedback]')
      ?? root.querySelector<HTMLElement>('[data-action-feedback]');
    if (!feedback) return;
    feedback.textContent = text;
    feedback.hidden = false;
    feedbackTimer = setTimeout(clearFeedback, 2800);
  }

  function closeDialog(releaseHistory = true, restoreContext = false): void {
    shareGeneration++;
    if (releaseHistory) panelHistory.close();
    if (!dialog) return;
    const restore = restoreContext ? dialogDismiss : null;
    dialogDismiss = null;
    dialogLifetime?.abort();
    dialogLifetime = null;
    dialog.close();
    dialog.remove();
    dialog = null;
    document.documentElement.classList.remove('rs-lock');
    const focusTarget = dialogTrigger?.isConnected && dialogTrigger.checkVisibility()
      ? dialogTrigger : root.querySelector<HTMLElement>('.transfer-chat-bar [data-action="more"]');
    dialogTrigger = null;
    if (!signal.aborted) {
      if (restore) restore();
      else focusTarget?.focus({ preventScroll: true });
    }
  }
  function openDialog(next: HTMLDialogElement, trigger: HTMLElement, dismiss?: () => void): void {
    const returnFocus = dialog?.contains(trigger) ? dialogTrigger ?? trigger : trigger;
    closeDialog(false);
    receiptDetails.close();
    dialog = next;
    dialogLifetime = new AbortController();
    dialogTrigger = returnFocus;
    dialogDismiss = dismiss ?? null;
    const dialogSignal = dialogLifetime.signal;
    delete next.dataset.dragging;
    next.style.removeProperty('--transfer-dialog-drag');
    const grip = next.querySelector<HTMLElement>('.transfer-dialog-grip') ?? document.createElement('div');
    grip.className = 'transfer-dialog-grip';
    grip.setAttribute('aria-hidden', 'true');
    grip.replaceChildren(document.createElement('span'));
    next.prepend(grip);
    root.append(dialog);
    const outsidePanel = (event: MouseEvent) => {
      const bounds = next.getBoundingClientRect();
      return event.clientX < bounds.left || event.clientX > bounds.right
        || event.clientY < bounds.top || event.clientY > bounds.bottom;
    };
    let backdropPointer: number | null = null;
    let backdropClick = false;
    next.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary) resetDrag();
      backdropClick = false;
      backdropPointer = event.isPrimary && event.button === 0 && event.target === next && outsidePanel(event)
        ? event.pointerId : null;
    }, { signal: dialogSignal });
    next.addEventListener('pointerup', (event) => {
      backdropClick = event.pointerId === backdropPointer && event.target === next && outsidePanel(event);
      backdropPointer = null;
    }, { signal: dialogSignal });
    next.addEventListener('pointercancel', () => { backdropPointer = null; backdropClick = false; }, { signal: dialogSignal });
    next.addEventListener('click', (event) => {
      if (backdropClick && event.target === next && outsidePanel(event)) closeDialog(true, true);
      backdropClick = false;
    }, { signal: dialogSignal });
    let drag: { pointerId: number; x: number; y: number } | null = null;
    const resetDrag = () => {
      drag = null;
      delete next.dataset.dragging;
      next.style.removeProperty('--transfer-dialog-drag');
    };
    grip.addEventListener('pointerdown', (event) => {
      if (!mobileLayout.matches || !event.isPrimary || event.button !== 0) return;
      drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      next.dataset.dragging = '';
      grip.setPointerCapture(event.pointerId);
    }, { signal: dialogSignal });
    grip.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (!mobileLayout.matches) { resetDrag(); return; }
      next.style.setProperty('--transfer-dialog-drag', `${Math.max(0, event.clientY - drag.y)}px`);
    }, { signal: dialogSignal });
    grip.addEventListener('pointerup', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      resetDrag();
      // Match the site's image viewer dismissal distance and direction bias.
      if (mobileLayout.matches && dy > 80 && dy > Math.abs(dx) * 1.4) closeDialog(true, true);
    }, { signal: dialogSignal });
    grip.addEventListener('pointercancel', resetDrag, { signal: dialogSignal });
    grip.addEventListener('lostpointercapture', resetDrag, { signal: dialogSignal });
    mobileLayout.addEventListener('change', resetDrag, { signal: dialogSignal });
    next.addEventListener('close', () => {
      if (dialog === next && !next.open) closeDialog(true, true);
    }, { signal: dialogSignal });
    next.addEventListener('cancel', (event) => { event.preventDefault(); closeDialog(true, true); }, { signal: dialogSignal });
    dialog.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab') return;
      const controls = Array.from(next.querySelectorAll<HTMLElement>('button, input, textarea, select, a[href], [tabindex]'))
        .filter((element) => element.tabIndex >= 0 && !element.matches(':disabled') && element.checkVisibility());
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }, { signal: dialogSignal });
    document.documentElement.classList.add('rs-lock');
    dialog.showModal();
    panelHistory.show();
  }
  function openMessageMenu(trigger: HTMLButtonElement): void {
    if (view.screen !== 'chat') return;
    const messageId = trigger.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
    const message = view.messages.find(({ id }) => id === messageId);
    if (!message || message.system || typeof message.text !== 'string' || !hasMessageContent(message.text)) return;
    const originalText = message.text;
    const prepared = messageCopy.prepareOriginal(trigger, originalText);
    const generation = operationGeneration;
    const isCurrent = () => !signal.aborted && operationGeneration === generation && view.screen === 'chat'
      && view.messages.includes(message) && message.id === messageId && message.text === originalText
      && root.contains(trigger) && trigger.closest<HTMLElement>('[data-message-id]')?.dataset.messageId === messageId;
    messageCopy.reset();
    const menu = document.createElement('dialog');
    menu.className = 'transfer-dialog transfer-menu transfer-message-menu';
    menu.setAttribute('aria-labelledby', 'transfer-message-menu-title');
    menu.innerHTML = `<header><h2 id="transfer-message-menu-title">消息操作</h2><button type="button" class="transfer-icon-button" aria-label="关闭消息操作" data-action="close-dialog">×</button></header><button class="transfer-text-button" type="button" data-action="copy-original" ${prepared ? '' : 'disabled'}>复制原文</button><button class="transfer-text-button" type="button" data-action="translate-message" aria-expanded="false" aria-controls="transfer-message-targets">翻译此条</button><div id="transfer-message-targets" class="transfer-language-segments" role="group" aria-label="此条翻译目标" hidden>${[
      ['en', 'EN'], ['zh', '中'],
    ].map(([language, label]) => `<button class="transfer-text-button" type="button" data-message-language="${language}" aria-pressed="${message.translationTarget === language}">${label}</button>`).join('')}</div>`;
    openDialog(menu, trigger);
    menu.querySelector('[data-action="copy-original"]')!.addEventListener('click', () => {
      if (dialog !== menu) return;
      const valid = isCurrent() && prepared?.isCurrent();
      // close() removes modal inert synchronously; Back runs in a later microtask.
      closeDialog();
      if (valid) void prepared!.copy();
    }, { signal: dialogLifetime!.signal });
    menu.querySelector('[data-action="translate-message"]')!.addEventListener('click', (event) => {
      if (dialog !== menu || !isCurrent()) return;
      (event.currentTarget as HTMLButtonElement).setAttribute('aria-expanded', 'true');
      menu.querySelector<HTMLElement>('#transfer-message-targets')!.hidden = false;
      menu.querySelector<HTMLButtonElement>('[data-message-language]')!.focus();
    }, { signal: dialogLifetime!.signal });
    for (const button of menu.querySelectorAll<HTMLButtonElement>('[data-message-language]')) {
      button.addEventListener('click', () => {
        if (dialog !== menu) return;
        const valid = isCurrent();
        closeDialog();
        if (valid) translateMessage(message, button.dataset.messageLanguage as 'en' | 'zh');
      }, { signal: dialogLifetime!.signal });
    }
  }
  function translateMessage(message: MessageView, language: 'en' | 'zh'): void {
    if (view.screen !== 'chat' || message.system || !hasMessageContent(message.text)) return;
    messageCopy.reset();
    const previous = message.translation;
    const task = translationClient.enqueue({ id: message.id, text: message.text! }, language);
    // Skipped work publishes no update. A synchronous newer update still owns
    // its display; never overwrite it with the enqueue return snapshot.
    if (!task && message.translation === previous) {
      delete message.translation;
      delete message.translationTarget;
      renderMessages(root, view);
    }
  }
  function requestExit(trigger: HTMLElement): void {
    if (view.screen !== 'chat' || dialog?.classList.contains('transfer-exit-dialog')) return;
    if (!protectingLeave) { stopRoom(); changeView({ screen: 'lobby' }); return; }
    const generation = operationGeneration;
    const previous = dialog;
    const previousTrigger = dialogTrigger ?? trigger;
    const previousScrollTop = previous?.scrollTop ?? 0;
    const confirmation = document.createElement('dialog');
    confirmation.className = 'transfer-dialog transfer-exit-dialog';
    confirmation.setAttribute('aria-labelledby', 'transfer-exit-title');
    confirmation.setAttribute('aria-describedby', 'transfer-exit-description');
    confirmation.innerHTML = '<header><h2 id="transfer-exit-title">退出房间？</h2></header><p id="transfer-exit-description">仍有文件传输或资源清理未完成。退出将取消传输，并继续清理占用的资源。</p><div class="transfer-exit-actions"><button class="transfer-text-button" type="button" data-action="close-dialog" autofocus>取消</button><button class="transfer-text-button transfer-danger" type="button" data-confirm-exit>确认退出</button></div>';
    openDialog(confirmation, trigger, () => {
      if (operationGeneration !== generation || view.screen !== 'chat' || !previous) return;
      openDialog(previous, previousTrigger);
      previous.scrollTop = previousScrollTop;
      syncLanguageControls();
      trigger.focus({ preventScroll: true });
    });
    confirmation.querySelector('[data-confirm-exit]')!.addEventListener('click', () => {
      if (signal.aborted || operationGeneration !== generation || dialog !== confirmation || view.screen !== 'chat') return;
      stopRoom();
      changeView({ screen: 'lobby' });
    }, { signal: dialogLifetime!.signal });
  }
  function syncLanguageControls(): void {
    for (const button of root.querySelectorAll<HTMLButtonElement>('button[data-language]')) {
      button.setAttribute('aria-pressed', String(button.dataset.language === currentLanguage));
    }
    const label = { original: '原文', en: 'EN', zh: '中' }[currentLanguage];
    for (const node of root.querySelectorAll<HTMLElement>('[data-language-label]')) node.textContent = label;
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-action="language"]')) {
      button.setAttribute('aria-description', `当前显示${label}`);
    }
  }
  function setLanguage(language: TranslationLanguage): void {
    if (view.screen !== 'chat') return;
    messageCopy.reset();
    currentLanguage = language;
    syncLanguageControls();
    notices.set('translation', language === 'original' ? '' : '已启用翻译，收到的文字将提交第三方翻译服务。');
    for (const message of view.messages) { delete message.translation; delete message.translationTarget; }
    renderMessages(root, view);
    const selfId = view.selfId;
    translationClient.setLanguage(language, view.messages
      .filter((message) => !message.system && message.senderId !== selfId && hasMessageContent(message.text))
      .map((message) => ({ id: message.id, text: message.text! })));
  }
  function changeView(next: TransferView): void {
    closeDialog();
    clearFeedback();
    fileDraft.clear();
    roomCodeSelection = null;
    roomCodeDrag = null;
    roomCodeComposing = false;
    isComposing = false;
    if (view.screen === 'chat' && next.screen === 'lobby') lastSubmittedRoomCode = null;
    const enteringRoom = view.screen !== 'chat' && next.screen === 'chat';
    receiptDetails.close();
    view = next;
    notices.reset();
    fileSubmitFeedback = 'none';
    renderTransferView(root, view);
    syncLanguageControls();
    syncRoomKeyboard();
    if (enteringRoom && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      root.querySelector<HTMLElement>('.transfer-chat')!.dataset.roomEnter = '';
    }
    observeComposer();
    // Repeated Enter after submitting must not activate the new Cancel button.
    const focusTarget = root.querySelector<HTMLElement>(next.screen === 'connecting'
      ? '#transfer-room-notice' : '#transfer-room-code, .transfer-primary');
    if (next.screen === 'connecting' && focusTarget) focusTarget.tabIndex = -1;
    focusTarget?.focus();
  }
  function finishRoomEntryAnimation(event: AnimationEvent): void {
    if (event.animationName === 'transfer-room-enter' && event.target instanceof HTMLElement) {
      delete event.target.dataset.roomEnter;
    }
  }
  root.addEventListener('animationend', finishRoomEntryAnimation, { signal });
  root.addEventListener('animationcancel', finishRoomEntryAnimation, { signal });
  function updateFileCapabilityNotice(): void {
    const failures = Array.from(fileCapabilities).filter(([, capability]) => !capability.ready);
    notices.set('file-capability', failures.map(([memberId, capability]) =>
      `${fileMemberLabel(memberId)}：${fileChannelHint(capability.reason)}`).join('；'), 'warn');
    refreshFileSubmitNotice();
  }
  function refreshFileSubmitNotice(): void {
    if (!fileDraft.size) {
      fileSubmitFeedback = 'none';
      notices.set('file-submit', '');
    } else if (fileSubmitFeedback === 'capability') {
      const selfId = view.screen === 'chat' ? view.selfId : null;
      const ready = view.screen === 'chat' && view.members.some(({ id }) => id !== selfId && rtcSession?.files.ready(id));
      notices.set('file-submit', ready || Array.from(fileCapabilities.values()).some(capability => !capability.ready)
        ? '' : '正在确认文件传输能力，请稍后重试', 'warn');
      if (ready) fileSubmitFeedback = 'none';
    } else if (fileSubmitFeedback === 'pending') {
      notices.set('file-submit', '部分附件尚未提交，已保留，请检查文件信息或连接后重试', 'warn');
    }
  }
  function updateSendButton(): void {
    const button = root.querySelector<HTMLButtonElement>('[data-action="send"]');
    if (!button) return;
    const canSend = fileDraft.size > 0 || hasMessageContent(root.querySelector<HTMLTextAreaElement>('textarea')?.value);
    if (!canSend && document.activeElement === button) root.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true });
    button.disabled = !canSend;
  }
  function renderPendingFiles(): void {
    const scroll = captureMessageScroll(root);
    const list = root.querySelector<HTMLElement>('[data-pending-files]')!;
    const hadFocus = list.contains(document.activeElement);
    list.replaceChildren();
    for (const { sourceId, file } of fileDraft.entries()) {
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = file.name;
      const size = document.createElement('span');
      size.className = 'transfer-meta';
      size.textContent = formatFileSize(file.size);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'transfer-icon-button';
      remove.dataset.removeFile = sourceId;
      remove.setAttribute('aria-label', `移除 ${file.name}`);
      remove.textContent = '×';
      row.append(name, size, remove);
      list.append(row);
    }
    updateSendButton();
    refreshFileSubmitNotice();
    restoreMessageScroll(root, scroll);
    if (hadFocus) root.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true });
  }
  function selectFiles(files: FileList | File[]): void {
    if (signal.aborted || view.screen !== 'chat') return;
    fileDraft.add(files);
    renderPendingFiles();
  }
  const terminalFile = (state: string) => ['delivered', 'rejected', 'cancelled', 'failed', 'unavailable'].includes(state);
  const receiverActive = (snapshot: FileReceiverSnapshot) => !['idle', 'declined'].includes(snapshot.state) && !terminalFile(snapshot.state);
  const sourceMessageId = (sourceId: string) => `file-source:${sourceId}`;
  const incomingMessageId = (snapshot: FileReceiverSnapshot) => `file-receive:${fileReceiverKey(snapshot.memberId, snapshot.source)}`;
  function receiveRequestBlock(snapshot: FileReceiverSnapshot): string | undefined {
    if (fileCleanupFailed) return '传输资源清理失败，请退出房间后重试';
    if (receiverActive(snapshot)) return undefined;
    if (!detectFileDownloadCapabilities().streaming) return '当前浏览器不支持流式下载文件';
    if (view.screen !== 'chat' || !view.members.some(({ id }) => id === snapshot.memberId)) return '原发送者已离开，请原发送者重新发送';
    if (!snapshot.available) return '文件源已失效，请原发送者重新发送';
    if (!rtcSession?.files.ready(snapshot.memberId)) return '文件连接不可用，请等待连接恢复或请原发送者重新发送';
    if (Array.from(requestActivity.values()).some(activity => activity.memberId === snapshot.memberId)
      || Array.from(fileActivity.values()).some(activity => activity.direction === 'receive' && activity.memberId === snapshot.memberId)) {
      return '此发送者仍有文件待处理，请等待传输或清理完成后重试';
    }
    return undefined;
  }
  function refreshReceiveFileActions(): void {
    if (view.screen !== 'chat') return;
    for (const binding of incomingSources.values()) {
      if (binding.blocked !== receiveRequestBlock(binding.snapshot)) updateIncomingSource(binding.snapshot);
    }
  }
  function refreshReceiveStartNotice(): void {
    // Failures belong to the existing full-identity display bindings. Sending
    // a draft or selecting another file cannot resolve these failed starts.
    const failed = Array.from(incomingSources.values()).filter(binding => binding.startFailed);
    notices.set('file-receive', failed.map(({ snapshot }) =>
      `${snapshot.source.name}：此次文件请求未能开始，请等待当前传输清理完成后重试`).join('；'), 'warn');
  }
  function reportFileFailure(stage: string, errorName: string): void {
    // Both fields are closed categories, never messages, filenames or payloads.
    stage = ['download-capability', 'download-slot', 'download-worker-register', 'download-worker-activate',
      'download-stream-register', 'download-consume', 'receive-prepare',
      'source-read', 'source-transfer', 'receive-write', 'receive-verify', 'receive-close',
      'receive-transfer', 'file-cleanup', 'receive-cleanup', 'dispatch-dispose', 'rtc-dispose',
      'member-remove', 'source-close', 'source-cancel', 'receive-accept', 'receive-reject', 'receive-cancel', 'receive-request', 'draft-remove'].includes(stage) ? stage : 'file-transfer';
    const name = ['AbortError', 'NotSupportedError', 'InvalidStateError', 'DataError', 'NotAllowedError',
      'QuotaExceededError', 'TimeoutError', 'FileBudgetError', 'DataCloneError',
      'NotFoundError', 'NotReadableError', 'OperationError', 'SecurityError', 'AggregateError', 'TypeError', 'Error'].includes(errorName) ? errorName : 'Error';
    console.error('Transfer file operation failed', { stage, name });
  }
  function observeFileWork(stage: string, work: () => Promise<unknown>, failed?: (error: unknown) => void): void {
    const report = (error: unknown) => {
      reportFileFailure(stage, error instanceof Error ? error.name : 'Error');
      failed?.(error);
    };
    try { void work().then(undefined, report); } catch (error) { report(error); }
  }
  function fileMemberLabel(memberId: string): string {
    if (view.screen !== 'chat') return `ID ${memberId.slice(-8)}`;
    const member = view.members.find(({ id }) => id === memberId);
    return member ? memberLabel(member, view.members) : `ID ${memberId.slice(-8)}`;
  }
  function filePath(memberId: string): ConnectionPath {
    return view.screen === 'chat' && view.members.some(({ id }) => id === memberId) && peerStates.get(memberId) === 'connected'
      ? peerPaths.get(memberId) ?? 'unknown' : 'unknown';
  }
  function refreshFilePaths(): void {
    if (view.screen !== 'chat') return;
    for (const source of fileSources.values()) if (source.snapshot) updateSource(source.snapshot);
    for (const { snapshot } of incomingSources.values()) updateIncomingSource(snapshot);
  }
  function sourceView(snapshot: FileSenderSnapshot): FileView | undefined {
    const source = fileSources.get(snapshot.sourceId);
    if (!source) return;
    return senderFileView(snapshot, { name: source.name, size: source.size, mediaType: source.mediaType }, {
      blocked: fileCleanupFailed ? '传输资源清理失败，请退出房间后重试' : undefined,
      peer: memberId => ({ name: fileMemberLabel(memberId), ready: Boolean(rtcSession?.files.ready(memberId)),
        path: filePath(memberId), speedBytesPerSecond: source.samples.get(memberId)?.speedBytesPerSecond }),
    });
  }
  function updateSource(snapshot: FileSenderSnapshot): void {
    if (view.screen !== 'chat') return;
    const source = fileSources.get(snapshot.sourceId);
    if (!source) return;
    source.snapshot = snapshot;
    // An admitted source belongs in the conversation even while its directory
    // notification is queued or fails for one of the frozen target members.
    const draftSize = fileDraft.size;
    fileDraft.remove(snapshot.sourceId);
    if (fileDraft.size !== draftSize) renderPendingFiles();
    const id = sourceMessageId(snapshot.sourceId);
    let message = view.messages.find(message => message.id === id);
    const isNew = !message;
    message ??= { id, senderId: view.selfId, senderName: '我', displayedAtMs: Date.now() };
    message.file = sourceView(snapshot);
    if (isNew) { view.messages.push(message); renderMessages(root, view); }
    else updateFileMessage(root, message);
  }
  function updateIncomingSource(snapshot: FileReceiverSnapshot): void {
    if (view.screen !== 'chat') return;
    const key = fileReceiverKey(snapshot.memberId, snapshot.source), binding = incomingSources.get(key);
    if (!binding) return;
    binding.snapshot = snapshot;
    if (!snapshot.available && binding.startFailed) {
      delete binding.startFailed;
      refreshReceiveStartNotice();
    }
    binding.blocked = receiveRequestBlock(snapshot);
    const id = incomingMessageId(snapshot);
    let message = view.messages.find(message => message.id === id);
    const isNew = !message;
    message ??= { id, senderId: snapshot.memberId, senderName: fileMemberLabel(snapshot.memberId), displayedAtMs: Date.now() };
    message.file = receiverFileView(snapshot, { blocked: binding.blocked,
      path: filePath(snapshot.memberId), speedBytesPerSecond: binding.sample?.speedBytesPerSecond });
    if (isNew) { view.messages.push(message); renderMessages(root, view); }
    else updateFileMessage(root, message);
  }
  function receiveSourceChanged(snapshot: FileReceiverSnapshot): void {
    const key = fileReceiverKey(snapshot.memberId, snapshot.source);
    const binding = incomingSources.get(key);
    if (binding) binding.sample = sampleFileProgress(binding.sample, snapshot.transferId ?? snapshot.intentId ?? '',
      snapshot.writtenBytes, snapshot.state, performance.now());
    if (receiverActive(snapshot) || snapshot.cleanup === 'pending' || snapshot.cleanup === 'failed') requestActivity.set(key, snapshot);
    else requestActivity.delete(key);
    if (snapshot.errorStage && snapshot.errorName) reportFileFailure(snapshot.errorStage, snapshot.errorName);
    updateIncomingSource(snapshot);
    updateFileActivity();
  }
  function stopRoom(preserveResume = false): void {
    receiptDetails.close();
    operationGeneration++;
    messageCopy.reset();
    notices.reset();
    translationClient.reset();
    currentLanguage = 'original';
    fileActivity.clear();
    requestActivity.clear();
    fileCleanupFailed = false;
    updateFileActivity();
    const sender = fileSender, receiver = fileReceiver, rtc = rtcSession, room = roomSession;
    fileSender = null; fileReceiver = null; rtcSession = null; roomSession = null;
    if (view.screen === 'chat') for (const message of view.messages) delete message.textReceipt;
    fileSources.clear(); incomingSources.clear();
    fileDraft.clear();
    peerStates.clear();
    peerPaths.clear();
    fileCapabilities.clear();
    peerRtcGenerations.clear();
    // Revoke callbacks first, capture outbound cancellation while peers exist,
    // then observe the root barrier including retired incoming owners.
    if (sender) observeFileWork('dispatch-dispose', () => sender.dispose());
    if (receiver) observeFileWork('receive-cleanup', () => receiver.dispose());
    if (rtc) observeFileWork('rtc-dispose', () => rtc.dispose());
    room?.dispose(preserveResume);
    delete root.dataset.signaling;
    delete root.dataset.turn;
  }
  function requestRoom(roomCode?: string): void {
    if (roomSession || signal.aborted) return;
    const generation = ++operationGeneration;
    const current = () => !signal.aborted && operationGeneration === generation;
    const memberViews = (members: RoomMember[]) => members.map(({ memberId, displayName }) => ({
      id: memberId, name: displayName, connection: peerStates.get(memberId) ?? 'joined' as ConnectionState,
      path: peerPaths.get(memberId) ?? 'unknown',
    }));
    const entry = { ...(roomCode ? { roomCode } : {}),
      ...(!root.querySelector('#transfer-room-code') && sharedRoomCode ? { sharedRoomCode } : {}) };
    changeView({ screen: 'connecting', ...entry });
    roomSession = createRoomSession({
      joined: (room) => {
        if (!current()) return;
        if (sharedRoomNotice) {
          const url = new URL(location.href);
          if (url.searchParams.get('room') === sharedRoomInput) {
            url.searchParams.delete('room');
            history.replaceState(history.state, '', url);
          }
        }
        changeView({ screen: 'chat', roomCode: room.roomCode, selfId: room.memberId,
          connection: 'joined', members: memberViews(room.members), messages: [] });
        for (const member of room.members) peerRtcGenerations.set(member.memberId, member.rtcGeneration);
        // Each RTC mount retains its own coordinator through retired cleanup.
        // Its callbacks must never resolve an owner from a later room mount.
        let sender: ReturnType<typeof createFileSender>;
        let receiver: ReturnType<typeof createFileReceiver>;
        const rtc = createRtcSession(room.memberId, (id, payload) => current() && Boolean(roomSession?.sendSignal(id, payload)), {
          turnSource: (credentialSignal) => fetchTurnCredentials({ roomCode: room.roomCode, memberId: room.memberId,
            rtcGeneration: room.members.find(member => member.memberId === room.memberId)?.rtcGeneration }, credentialSignal),
          turn: (state) => {
            if (!current() || view.screen !== 'chat') return;
            root.dataset.turn = state.available ? 'available' : 'unavailable';
            if (state.available) {
              notices.set('turn', '');
              return;
            }
            let turnNotice = /budget|quota|protect|reserve|disabled/.test(state.reason) ? '中继额度保护已生效。'
              : /analytics|billing|history|usage-stale/.test(state.reason) ? '中继用量暂时无法核实。'
              : /limit/.test(state.reason) ? '中继请求已达上限，稍后会自动重试。'
              : state.reason === 'turn-credentials-expired' ? '中继使用期限已到。' : '中继暂时不可用。';
            const mustStopRelay = turnLeaseRequiresStop(state);
            turnNotice += mustStopRelay ? '中继连接已暂停，经中继传输的文件可能中断，直连传输可继续。'
              : '正在重试，中继授权到期后相关文件传输可能中断。';
            notices.set('turn', turnNotice, mustStopRelay ? 'error' : 'warn');
          },
          states: (states) => {
            if (!current() || view.screen !== 'chat') return;
            peerStates = states;
            for (const [id, state] of states) if (state !== 'connected') {
              // A transient RTC state change does not repair a stopped file
              // channel. Keep its reason until this peer is replaced or ready.
              if (fileCapabilities.get(id)?.ready) fileCapabilities.delete(id);
              peerPaths.delete(id);
            }
            updateFileCapabilityNotice();
            refreshReceiveFileActions();
            const connected = Array.from(states.values()).filter((state) => state === 'connected').length;
            view.connection = !states.size ? 'joined' : connected === states.size ? 'connected' : connected ? 'partial'
              : Array.from(states.values()).every((state) => state === 'failed') ? 'failed'
                : Array.from(states.values()).some((state) => state === 'disconnected') ? 'disconnected' : 'joined';
            for (const member of view.members) {
              member.connection = states.get(member.id) ?? 'joined';
              if (member.connection !== 'connected') member.path = 'unknown';
            }
            updateRoomConnection(root, view);
            refreshFilePaths();
            for (const source of fileSources.values()) if (source.snapshot) updateSource(source.snapshot);
          },
          paths: (paths) => {
            if (!current() || view.screen !== 'chat') return;
            peerPaths = paths;
            for (const member of view.members) member.path = paths.get(member.id) ?? 'unknown';
            updateRoomConnection(root, view);
            refreshFilePaths();
          },
          text: (message) => {
            if (!current() || view.screen !== 'chat') return;
            const member = view.members.find(({ id }) => id === message.senderId);
            if (!member || !hasMessageContent(message.text)) return;
            view.messages.push({ ...message, senderName: memberLabel(member, view.members), displayedAtMs: Date.now() });
            renderMessages(root, view);
            translationClient.enqueue(message);
          },
          sent: (message) => {
            if (!current() || view.screen !== 'chat') return;
            const item = view.messages.find(({ id }) => id === message.id);
            if (!item) return;
            item.textReceipt = mergeTextReceipt(item.textReceipt, message, textRecipientLabel);
            updateMessageReceipt(root, item);
          },
          textRead: (receipt) => {
            if (!current() || view.screen !== 'chat') return;
            const changed = applyTextRead(view.messages.flatMap(message => message.textReceipt ? [message.textReceipt] : []), receipt);
            for (const textReceipt of changed) {
              const message = view.messages.find(message => message.textReceipt === textReceipt);
              if (message) updateMessageReceipt(root, message);
            }
          },
          file: (event) => {
            if (current()) trackFileActivity(event, rtc.files);
            sender.transfer(event);
            receiver.transfer(event);
          },
          fileStopped: (memberId, reason) => {
            // No generation is supplied. A late old stop must not revoke a
            // ready replacement; the owners check their captured generations.
            if (rtc.files.ready(memberId)) {
              sender?.stopped(memberId, reason); receiver?.stopped(memberId, reason);
              return Promise.resolve();
            }
            if (current()) for (const activity of Array.from(fileActivity.values())) {
              if (activity.memberId === memberId) trackFileActivity({ ...activity, state: 'cancelled', channelReason: reason }, rtc.files);
            }
            // Capture both barriers before RTC disconnects/removes the peer.
            const operations = [sender?.removeMember(memberId, reason), receiver?.removeMember(memberId, reason)];
            return Promise.allSettled(operations).then(results => {
              for (const result of results) if (result.status === 'rejected') throw result.reason;
            });
          },
          fileCatalog: {
            received: (memberId, event) => {
              const key = fileReceiverKey(memberId, event.source);
              const registering = current() && event.operation === 'add' && !incomingSources.has(key);
              if (registering) incomingSources.set(key, { snapshot: { memberId, source: event.source,
                available: true, state: 'idle', writtenBytes: 0, cleanup: 'none' } });
              if (!receiver.received(memberId, event) && registering) incomingSources.delete(key);
            },
            changed: (memberId, event) => { sender.catalogChanged(memberId, event); },
            stopped: (memberId, reason) => { sender.stopped(memberId, reason); receiver.stopped(memberId, reason); },
            requested: (memberId, request) => { sender.requested(memberId, request); },
            requestChanged: (memberId, event) => { receiver.requestChanged(memberId, event); },
            requestReleased: (memberId, request) => { sender.requestReleased(memberId, request); },
          },
          fileCapability: ({ memberId, ready, reason }) => {
            if (!current() || view.screen !== 'chat') return;
            const knownReason = reason && Object.hasOwn(FILE_CHANNEL_HINTS, reason) ? reason : 'channel-unavailable';
            fileCapabilities.set(memberId, { ready, ...(!ready ? { reason: knownReason } : {}) });
            if (!ready) console.error('Transfer file channel unavailable', { reason: knownReason });
            updateFileCapabilityNotice();
            refreshReceiveFileActions();
            for (const source of fileSources.values()) if (source.snapshot) updateSource(source.snapshot);
          },
          fileCleanupError: (event) => {
            if (!current() || view.screen !== 'chat') return;
            fileCleanupFailed = true;
            reportFileFailure('file-cleanup', event.name);
            notices.set('file-cleanup', '传输资源清理失败，请退出房间后重试', 'error');
            const message = view.messages.find(({ file }) => file?.direction === 'receive'
              && file.memberId === event.memberId && file.transferId === event.transferId);
            if (message?.file) { message.file.cleanup = 'failed'; updateFileMessage(root, message); }
            refreshFilePaths(); updateFileActivity();
          },
        }, room.members.find(member => member.memberId === room.memberId)?.rtcGeneration);
        rtcSession = rtc;
        const cleanupError = (event: { name: string }) => {
          if (!current()) return;
          fileCleanupFailed = true;
          reportFileFailure('file-cleanup', event.name);
          notices.set('file-cleanup', '传输资源清理失败，请退出房间后重试', 'error');
          refreshFilePaths(); updateFileActivity();
        };
        sender = createFileSender(rtc.files, {
          changed: snapshot => {
            if (!current()) return;
            // Only owner events supply progress observations. Path, capability
            // and other view refreshes reuse these samples without sampling.
            const source = fileSources.get(snapshot.sourceId);
            if (source) for (const target of snapshot.targets) source.samples.set(target.memberId,
              sampleFileProgress(source.samples.get(target.memberId), target.transferId ?? '',
                target.writtenBytes, target.content, performance.now()));
            updateSource(snapshot);
          }, cleanupError,
        });
        receiver = createFileReceiver(rtc.files, {
          changed: snapshot => { if (current()) receiveSourceChanged(snapshot); }, cleanupError,
        });
        fileSender = sender; fileReceiver = receiver;
        rtc.members(room.members);
      },
      members: (members) => {
        if (!current() || view.screen !== 'chat') return;
        const selfId = view.selfId;
        const previousMembers = view.members;
        const departed = previousMembers.filter(({ id }) => id !== selfId && !members.some(({ memberId }) => memberId === id));
        const replacing = previousMembers.filter(({ id }) => id !== selfId && members.some(member =>
          member.memberId === id && peerRtcGenerations.get(id) !== member.rtcGeneration));
        const sender = fileSender, receiver = fileReceiver;
        for (const { id } of [...departed, ...replacing]) {
          if (sender) observeFileWork('member-remove', () => sender.removeMember(id));
          if (receiver) observeFileWork('member-remove', () => receiver.removeMember(id));
        }
        for (const { id } of departed) { fileCapabilities.delete(id); peerRtcGenerations.delete(id); }
        for (const member of members) {
          if (peerRtcGenerations.get(member.memberId) !== member.rtcGeneration) fileCapabilities.delete(member.memberId);
          peerRtcGenerations.set(member.memberId, member.rtcGeneration);
        }
        view.members = memberViews(members);
        updateFileCapabilityNotice();
        const arrived = view.members.filter(({ id }) => id !== selfId && !previousMembers.some((member) => member.id === id));
        for (const [action, changed, snapshot] of [
          ['left', departed, previousMembers], ['joined', arrived, view.members],
        ] as const) {
          for (const member of changed) view.messages.push({ id: `system-${crypto.randomUUID()}`,
            senderId: member.id, senderName: memberLabel(member, snapshot), system: action, displayedAtMs: Date.now() });
        }
        for (const message of view.messages) {
          if (message.system) continue;
          const member = view.members.find(({ id }) => id === message.senderId);
          if (member) message.senderName = memberLabel(member, view.members);
        }
        rtcSession?.members(members);
        refreshFilePaths();
        refreshReceiveFileActions();
        for (const source of fileSources.values()) if (source.snapshot) updateSource(source.snapshot);
        for (const message of view.messages) {
          const sent = message.textReceipt;
          if (!sent) continue;
          updateMessageReceipt(root, message);
        }
        updateRoomMembers(root, view);
        if (departed.length || arrived.length) renderMessages(root, view);
      },
      failed: (reason) => {
        if (!current()) return;
        stopRoom();
        changeView({ screen: 'error', reason, ...entry });
      },
      signal: (data) => { if (current()) rtcSession?.receive(data); },
      signalFailed: (error) => { if (current()) rtcSession?.signalFailed(error); },
      signaling: (state) => {
        if (!current() || view.screen !== 'chat') return;
        const recovering = root.dataset.signaling === 'reconnecting';
        root.dataset.signaling = state;
        if (state === 'reconnecting') notices.set('signaling', '正在恢复房间连接，现有传输可继续', 'warn');
        else if (recovering) {
          rtcSession?.signalingRestored();
          notices.set('signaling', '');
        }
      },
    }, roomCode);
  }
  function textRecipientLabel(memberId: string): string {
    if (view.screen !== 'chat') return `ID ${memberId.slice(-8)}`;
    const member = view.members.find(({ id }) => id === memberId);
    return member ? memberLabel(member, view.members) : `ID ${memberId.slice(-8)}`;
  }
  function submitMessage(): void {
    if (view.screen !== 'chat') return;
    const input = root.querySelector<HTMLTextAreaElement>('textarea');
    if (!input) return;
    notices.set('text-submit', '');
    notices.set('file-submit', '');
    if (hasMessageContent(input.value)) {
      const result = rtcSession?.sendText(input.value);
      if (result?.message) {
        view.messages.push({ id: result.message.id, senderId: view.selfId, senderName: '我', text: input.value, displayedAtMs: Date.now(),
          textReceipt: mergeTextReceipt(undefined, result.message, textRecipientLabel) });
        renderMessages(root, view);
        input.value = '';
        fitComposer();
        notices.set('text-submit', '查看消息下方回执，了解收到与已读状态');
      } else notices.set('text-submit', result?.error === 'too-long' ? '文字超过 8 KiB，请分段发送' : result?.error === 'busy'
        ? '等待中的消息较多，请稍后重试' : view.connection === 'failed'
          ? '连接已失效，请退出房间后重新加入再发送' : '暂时无法发送，请稍后重试', 'error');
    }
    if (fileDraft.size) {
      const selfId = view.selfId;
      const recipients = view.members.filter(({ id }) => id !== selfId);
      if (fileCleanupFailed || !fileSender || !recipients.some(({ id }) => rtcSession?.files.ready(id))) {
        fileSubmitFeedback = 'capability';
        updateSendButton();
        refreshFileSubmitNotice();
        return;
      }
      const entries = fileDraft.entries();
      for (const { sourceId, file } of entries) if (!fileSources.has(sourceId)) fileSources.set(sourceId, {
        name: file.name, size: file.size, mediaType: fileMediaType(file), samples: new Map(),
      });
      const result = fileSender.submit(entries, recipients.map(({ id }) => id));
      for (const sourceId of result.admitted) fileDraft.remove(sourceId);
      for (const { sourceId } of result.retained) if (!fileSender.get(sourceId)) fileSources.delete(sourceId);
      renderPendingFiles();
      if (fileDraft.size) {
        fileSubmitFeedback = 'pending';
        refreshFileSubmitNotice();
      }
      else notices.set('file-submit', '附件已提交，逐端结果见文件行');
    }
    updateSendButton();
  }
  function actOnFile(action: string, target: HTMLElement): void {
    if (view.screen !== 'chat' || signal.aborted) return;
    const id = target.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
    const message = view.messages.find(message => message.id === id);
    if (!message?.file) return;
    const file = message.file, sender = fileSender, receiver = fileReceiver;
    const sourceId = file.direction === 'send' ? file.sourceId : undefined;
    const received = file.direction === 'receive' ? Array.from(incomingSources.entries()).find(([, value]) => incomingMessageId(value.snapshot) === id) : undefined;
    if (action === 'close-file') {
      const hadFocus = Boolean(target.closest('[data-message-id]')?.contains(document.activeElement));
      if (hasMessageContent(message.text)) delete message.file;
      else view.messages = view.messages.filter(item => item !== message);
      if (sourceId) {
        fileSources.delete(sourceId); fileDraft.remove(sourceId);
        if (sender) observeFileWork('source-close', () => sender.close(sourceId));
      } else if (received) {
        incomingSources.delete(received[0]);
        refreshReceiveStartNotice();
        const snapshot = received[1].snapshot;
        if (receiver) observeFileWork('receive-close', () => receiver.close(snapshot.memberId, snapshot.source));
      }
      renderMessages(root, view);
      if (hadFocus) root.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true });
      return;
    }
    if (sourceId && sender) {
      const snapshot = sender.get(sourceId), memberId = target.dataset.memberId;
      const currentView = snapshot && sourceView(snapshot);
      if (!currentView) return;
      let retryBlocked = false;
      for (const member of currentView.receivers ?? []) {
        if (!member.id || (memberId && memberId !== member.id)
          || !member.actions?.some(item => item.action === action && !item.disabled)) continue;
        if (action === 'cancel-file') observeFileWork('source-cancel', () => sender.cancel(sourceId, member.id!));
        if (action === 'retry-file' && !sender.retry(sourceId, member.id)) retryBlocked = true;
      }
      if (action === 'retry-file') notices.set('file-submit', retryBlocked ? '此接收方仍有文件待处理，请稍后重试' : '', 'warn');
      return;
    }
    if (!received || !receiver) return;
    const source = received[1].snapshot, snapshot = receiver.get(source.memberId, source.source);
    if (!snapshot) return;
    const currentView = receiverFileView(snapshot, { blocked: receiveRequestBlock(snapshot) });
    if (!currentView.actions?.some(item => item.action === action && !item.disabled)) {
      // A rendered action may lose admission before this click. Reflect the
      // current reason while preserving the previous delivery/request facts.
      updateIncomingSource(snapshot);
      return;
    }
    if (action === 'decline-file') receiver.decline(snapshot.memberId, snapshot.source);
    if (action === 'cancel-file' && snapshot.intentId) observeFileWork('receive-cancel', () => receiver.cancel(snapshot.memberId, snapshot.intentId!));
    if (['accept-file', 'retry-file', 'redownload-file'].includes(action)) {
      const current = () => fileReceiver === receiver && incomingSources.get(received[0]) === received[1]
        && received[1].snapshot.available;
      try {
        // Synchronous selection retains the trusted click. The receiver starts
        // the default SW factory and alone transfers its sink to the session.
        receiver.select(snapshot.memberId, snapshot.source);
        if (current()) {
          delete received[1].startFailed;
          refreshReceiveStartNotice();
        }
      } catch (error) {
        reportFileFailure('receive-request', error instanceof Error ? error.name : 'Error');
        if (current()) {
          received[1].startFailed = true;
          refreshReceiveStartNotice();
          refreshReceiveFileActions();
        }
      }
    }
  }
  async function copyRoomCode(text: string, button: HTMLButtonElement): Promise<void> {
    clearFeedback();
    button.title = '复制房间号';
    try {
      await navigator.clipboard.writeText(text);
      if (signal.aborted || !button.isConnected) return;
      button.title = '已复制房间号';
      showActionFeedback('房间号已复制');
    } catch {
      if (!signal.aborted && button.isConnected) {
        const range = document.createRange();
        range.selectNodeContents(button.querySelector('[data-room-code-value]')!);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        showActionFeedback('复制失败，请使用系统复制');
      }
    }
  }

  function showShareFallback(url: string, button: HTMLButtonElement): void {
    if (!dialog) {
      const menu = document.createElement('dialog');
      menu.className = 'transfer-dialog transfer-menu';
      menu.setAttribute('aria-labelledby', 'transfer-share-title');
      menu.innerHTML = '<header><h2 id="transfer-share-title">分享房间</h2><button type="button" class="transfer-icon-button" aria-label="关闭分享面板" data-action="close-dialog">×</button></header>';
      openDialog(menu, button);
    }
    const fallback = document.createElement('div');
    fallback.dataset.shareFallback = '';
    fallback.className = 'transfer-share-fallback';
    const note = document.createElement('p');
    note.id = 'transfer-share-notice';
    note.className = 'transfer-notice';
    note.setAttribute('role', 'status');
    note.textContent = '复制失败，请选择下方链接后使用系统复制';
    const link = document.createElement('input');
    link.type = 'text';
    link.readOnly = true;
    link.setAttribute('aria-label', '分享链接');
    link.setAttribute('aria-describedby', note.id);
    link.value = url;
    fallback.append(note, link);
    dialog!.append(fallback);
    link.focus({ preventScroll: true });
    link.select();
  }

  async function shareRoom(button: HTMLButtonElement): Promise<void> {
    if (view.screen !== 'chat') return;
    const roomCode = view.roomCode;
    const generation = operationGeneration;
    const sourceDialog = dialog;
    const attempt = ++shareGeneration;
    const current = () => !signal.aborted && operationGeneration === generation && shareGeneration === attempt
      && view.screen === 'chat' && view.roomCode === roomCode && button.isConnected && root.contains(button)
      && dialog === sourceDialog && (!sourceDialog || sourceDialog.open);
    const link = new URL('/transfer/', location.origin);
    link.searchParams.set('room', roomCode);
    clearFeedback();
    sourceDialog?.querySelector('[data-share-fallback]')?.remove();
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      if (mobileLayout.matches && typeof navigator.share === 'function') {
        try {
          // Keep the platform call in the trusted click, before the first await.
          await navigator.share({ title: `Transfer 房间 ${roomCode}`, url: link.href });
          return;
        } catch (error) {
          if (!current() || (error instanceof Error && error.name === 'AbortError')) return;
        }
      }
      try {
        await navigator.clipboard.writeText(link.href);
        if (current()) showActionFeedback('房间链接已复制');
      } catch {
        if (current()) showShareFallback(link.href, button);
      }
    } finally {
      if (!signal.aborted && operationGeneration === generation) {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        if (!button.closest('dialog')?.querySelector('[data-share-fallback] input[readonly]')) {
          button.focus({ preventScroll: true });
        }
      }
    }
  }

  function cancelRename(form: HTMLFormElement): void {
    if (form.getAttribute('aria-busy') === 'true') return;
    const original = form.parentElement!.querySelector<HTMLButtonElement>('[data-action="edit-name"]')!;
    form.remove();
    original.hidden = false;
    original.focus();
  }
  async function submitRename(form: HTMLFormElement): Promise<void> {
    if (form.getAttribute('aria-busy') === 'true') return;
    const input = form.querySelector<HTMLInputElement>('input')!;
    const notice = form.querySelector<HTMLElement>('[role="status"]')!;
    if (!roomSession) {
      notice.textContent = '暂时无法修改昵称，原昵称已保留';
      return;
    }
    form.setAttribute('aria-busy', 'true');
    form.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach((control) => { control.disabled = true; });
    notice.textContent = '正在修改昵称';
    const result = await roomSession.rename(input.value);
    if (signal.aborted || !form.isConnected) return;
    form.removeAttribute('aria-busy');
    form.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach((control) => { control.disabled = false; });
    if (result === 'accepted') { cancelRename(form); return; }
    notice.textContent = result === 'invalid-display-name' ? '昵称需为1～24个字符，不能包含控制字符'
      : result === 'timeout' ? '修改昵称超时，请重新入房后重试' : '暂时无法修改昵称，请重试';
    input.focus();
  }

  function normalizeRoomCodeCandidate(value: string): string | null {
    const candidate = value.replace(/\s/g, '').replace(/^room-/i, '');
    return /^\d{0,6}$/.test(candidate) ? candidate : null;
  }
  function updateRoomCodeInput(input: HTMLInputElement, submitted = false): void {
    if (input.disabled || roomSession || view.screen === 'chat' || roomCodeComposing) return;
    const candidate = normalizeRoomCodeCandidate(input.value);
    if (candidate !== null && input.value !== candidate) input.value = candidate;
    const normalized = normalizeRoomCode(input.value);
    rememberRoomCodeSelection(input);
    if (normalized && normalized === lastSubmittedRoomCode) return;
    lastSubmittedRoomCode = null;
    input.removeAttribute('aria-invalid');
    const notice = root.querySelector<HTMLElement>('#transfer-room-notice')!;
    notice.textContent = '';
    notice.dataset.level = 'info';
    view = { screen: 'lobby' };
    root.dataset.screen = 'lobby';
    root.dataset.connection = 'disconnected';
    root.querySelector<HTMLButtonElement>('[data-action="back"]')!.hidden = true;
    if (candidate === null || (submitted && !normalized)) {
      input.setAttribute('aria-invalid', 'true');
      notice.dataset.level = 'error';
      notice.textContent = isLegacyRoomCode(input.value.replace(/\s/g, '')) ? LEGACY_ROOM_HINT : INVALID_ROOM_HINT;
    }
    root.querySelector('[data-room-code-status]')!.textContent = candidate === null ? '' : candidate
      ? `房间码 ${candidate.split('').join(' ')}` : '房间码已清空';
    if (!normalized) return;
    lastSubmittedRoomCode = normalized;
    requestRoom(normalized);
  }
  function getRoomCodeSelection(input: HTMLInputElement): { start: number; end: number } {
    if (document.activeElement === input) {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      roomCodeSelection = { value: input.value, start, end };
      return { start, end };
    }
    if (roomCodeSelection?.value === input.value) {
      const start = Math.min(roomCodeSelection.start, input.value.length);
      const end = Math.max(start, Math.min(roomCodeSelection.end, input.value.length));
      return { start, end };
    }
    const end = input.value.length;
    return { start: end, end };
  }
  function rememberRoomCodeSelection(input: HTMLInputElement): void {
    const start = input.selectionStart;
    const end = input.selectionEnd;
    if (start !== null && end !== null) roomCodeSelection = { value: input.value, start, end };
    updateRoomCodeSlots(root, input);
  }
  function editRoomCode(button: HTMLButtonElement): void {
    const input = root.querySelector<HTMLInputElement>('#transfer-room-code');
    if (!input || input.disabled || view.screen === 'chat') return;
    const { start, end } = getRoomCodeSelection(input);
    const digit = button.dataset.roomDigit;
    if (digit !== undefined) {
      // Keep invalid full candidates intact until the user edits or clears them.
      if (input.value.length - (end - start) >= 6) {
        root.querySelector('#transfer-room-notice')!.textContent = '请先删除或选中要替换的数字。';
        return;
      }
      input.setRangeText(digit, start, end, 'end');
      const caret = start + digit.length;
      roomCodeSelection = { value: input.value, start: caret, end: caret };
    } else if (button.dataset.action === 'room-clear') {
      input.value = '';
      roomCodeSelection = { value: '', start: 0, end: 0 };
    } else {
      const deleteStart = start === end ? Math.max(0, start - 1) : start;
      input.setRangeText('', deleteStart, end, 'end');
      roomCodeSelection = { value: input.value, start: deleteStart, end: deleteStart };
    }
    // Do not focus the input here: page keys work without opening a soft keyboard.
    updateRoomCodeInput(input);
  }
  function roomCodePointerPosition(input: HTMLInputElement, clientX: number): number {
    const bounds = input.getBoundingClientRect();
    return Math.max(0, Math.min(input.value.length, Math.round((clientX - bounds.left) / (bounds.width / 6) - .5)));
  }
  root.addEventListener('pointerdown', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.id !== 'transfer-room-code' || input.disabled || event.button !== 0 || event.pointerType === 'touch') return;
    event.preventDefault();
    input.focus();
    const position = roomCodePointerPosition(input, event.clientX);
    const start = event.shiftKey ? input.selectionStart ?? position : position;
    input.setSelectionRange(Math.min(start, position), Math.max(start, position));
    roomCodeDrag = { pointerId: event.pointerId, start };
    input.setPointerCapture(event.pointerId);
    rememberRoomCodeSelection(input);
  }, { signal });
  root.addEventListener('pointermove', (event) => {
    const input = event.target;
    if (!roomCodeDrag || roomCodeDrag.pointerId !== event.pointerId || !(input instanceof HTMLInputElement)) return;
    const end = roomCodePointerPosition(input, event.clientX);
    input.setSelectionRange(Math.min(roomCodeDrag.start, end), Math.max(roomCodeDrag.start, end));
    rememberRoomCodeSelection(input);
  }, { signal });
  root.addEventListener('lostpointercapture', () => { roomCodeDrag = null; }, { signal });
  root.addEventListener('pointerup', () => { roomCodeDrag = null; }, { signal });
  root.addEventListener('pointerdown', (event) => {
    const input = root.querySelector<HTMLInputElement>('#transfer-room-code');
    if (input && document.activeElement === input && event.target !== input) rememberRoomCodeSelection(input);
  }, { signal, capture: true });
  root.addEventListener('select', (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.id === 'transfer-room-code' && document.activeElement === input) {
      rememberRoomCodeSelection(input);
    }
  }, { signal });
  document.addEventListener('selectionchange', () => {
    const input = root.querySelector<HTMLInputElement>('#transfer-room-code');
    if (input && document.activeElement === input) rememberRoomCodeSelection(input);
  }, { signal });

  root.addEventListener('submit', (event) => {
    const form = event.target;
    if (form instanceof HTMLFormElement && form.matches('[data-rename-form]')) {
      event.preventDefault();
      void submitRename(form);
      return;
    }
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-join-form]')) return;
    event.preventDefault();
    const input = form.querySelector<HTMLInputElement>('input')!;
    updateRoomCodeInput(input, true);
    if (input.getAttribute('aria-invalid') === 'true') input.focus();
  }, { signal });
  root.addEventListener('beforeinput', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.id !== 'transfer-room-code' || input.disabled || roomCodeComposing) return;
    if (event.data === null) return;
    const { start, end } = getRoomCodeSelection(input);
    const candidate = event.inputType === 'insertReplacementText' ? event.data
      : input.value.slice(0, start) + event.data + input.value.slice(end);
    if (event.cancelable && normalizeRoomCodeCandidate(candidate) === null) {
      event.preventDefault();
      input.value = candidate;
      updateRoomCodeInput(input);
    }
  }, { signal });
  root.addEventListener('paste', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.id !== 'transfer-room-code' || input.disabled || !event.clipboardData) return;
    event.preventDefault();
    const { start, end } = getRoomCodeSelection(input);
    input.setRangeText(event.clipboardData.getData('text/plain'), start, end, 'end');
    updateRoomCodeInput(input);
  }, { signal });
  root.addEventListener('input', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === 'transfer-room-code') {
      updateRoomCodeInput(target);
    }
    if (target instanceof HTMLTextAreaElement) {
      fitComposer();
      notices.set('text-submit', '');
      updateSendButton();
    }
  }, { signal });
  root.addEventListener('change', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === 'transfer-room-code') updateRoomCodeInput(target);
    if (target instanceof HTMLInputElement && target.type === 'file' && target.files) {
      selectFiles(target.files);
      target.value = '';
    }
  }, { signal });
  root.addEventListener('compositionstart', (event) => {
    if (event.target instanceof HTMLTextAreaElement) isComposing = true;
    if (event.target instanceof HTMLInputElement && event.target.id === 'transfer-room-code') roomCodeComposing = true;
  }, { signal });
  root.addEventListener('compositionend', (event) => {
    if (event.target instanceof HTMLTextAreaElement) isComposing = false;
    if (event.target instanceof HTMLInputElement && event.target.id === 'transfer-room-code') {
      roomCodeComposing = false;
      updateRoomCodeInput(event.target);
    }
  }, { signal });
  root.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLTextAreaElement && event.key === 'Enter'
      && !isComposing && !event.isComposing && event.keyCode !== 229 && !event.shiftKey && window.matchMedia('(pointer: fine)').matches) {
      event.preventDefault();
      submitMessage();
    }
    if (event.target instanceof HTMLInputElement && event.target.matches('[data-rename-input]') && event.key === 'Escape') {
      event.preventDefault();
      cancelRename(event.target.closest('form')!);
    }
  }, { signal });
  root.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button') : null;
    if (!target || target.disabled) return;
    if (target.dataset.removeFile !== undefined) {
      const sourceId = target.dataset.removeFile;
      fileSources.delete(sourceId);
      // Revoke any synchronously admitted responsibility before removing the draft.
      if (fileSender) observeFileWork('draft-remove', () => fileSender!.close(sourceId));
      fileDraft.remove(sourceId);
      renderPendingFiles();
      return;
    }
    const action = target.dataset.action;
    if (action === 'copy-message-code' || action === 'copy-message') void messageCopy.copy(target);
    if (action === 'message-more') openMessageMenu(target);
    const language = target.dataset.language;
    if (language === 'original' || language === 'en' || language === 'zh') setLanguage(language);
    if (target.dataset.roomDigit !== undefined || action === 'room-delete' || action === 'room-clear') editRoomCode(target);
    if (action === 'room-keyboard') {
      const input = root.querySelector<HTMLInputElement>('#transfer-room-code');
      if (input) {
        const selection = getRoomCodeSelection(input);
        roomKeyboardPreference = input.inputMode === 'none' ? 'system' : 'page';
        try { localStorage.setItem(ROOM_KEYBOARD_PREFERENCE_KEY, roomKeyboardPreference); }
        catch { /* The active mount still retains the user's choice. */ }
        syncRoomKeyboard();
        if (roomKeyboardPreference === 'system') input.focus({ preventScroll: true });
        else input.blur();
        input.setSelectionRange(selection.start, selection.end);
        rememberRoomCodeSelection(input);
      }
    }
    if (action === 'create') requestRoom();
    if (action === 'join-shared' && sharedRoomCode) requestRoom(sharedRoomCode);
    if (action === 'back') {
      const input = root.querySelector<HTMLInputElement>('#transfer-room-code');
      const code = input ? '' : undefined;
      lastSubmittedRoomCode = null;
      stopRoom();
      changeView({ screen: 'lobby', ...(code !== undefined ? { roomCode: code } : {}),
        ...(!input && view.screen === 'connecting' && sharedRoomCode ? { sharedRoomCode } : {}) });
    }
    if (action === 'exit') requestExit(target);
    if (action === 'attach' && view.screen === 'chat') {
      const menu = document.createElement('dialog');
      menu.className = 'transfer-dialog transfer-menu transfer-attachment-dialog';
      menu.setAttribute('aria-labelledby', 'transfer-attachment-title');
      menu.innerHTML = '<header><h2 id="transfer-attachment-title">添加附件</h2><button type="button" class="transfer-icon-button" aria-label="关闭附件面板" data-action="close-dialog">×</button></header><button class="transfer-text-button" type="button" data-attachment="file">文件</button><button class="transfer-text-button" type="button" data-attachment="album">相册</button><button class="transfer-text-button" type="button" data-attachment="camera">拍照</button>';
      openDialog(menu, target);
    }
    const attachment = target.dataset.attachment;
    if (dialog?.contains(target) && ['file', 'album', 'camera'].includes(attachment ?? '')) {
      closeDialog();
      root.querySelector<HTMLInputElement>(`[data-file-input="${attachment}"]`)?.click();
    }
    if (action === 'send') submitMessage();
    if (action === 'toggle-notices') notices.toggle();
    if (action === 'close-dialog') closeDialog(true, true);
    if (action === 'members' && view.screen === 'chat') openDialog(createMemberDialog(view), target);
    if (action === 'copy-code' && view.screen === 'chat') void copyRoomCode(view.roomCode, target);
    if (action === 'share' && view.screen === 'chat') void shareRoom(target);
    if (action === 'edit-name' && view.screen === 'chat') {
      const form = document.createElement('form');
      form.dataset.renameForm = '';
      form.className = 'transfer-rename-form';
      const input = document.createElement('input');
      input.type = 'text';
      input.dataset.renameInput = '';
      input.setAttribute('aria-label', '我的昵称');
      input.value = view.members.find(({ id }) => id === (view as ChatView).selfId)?.name ?? '';
      input.setAttribute('aria-describedby', 'transfer-rename-notice');
      form.append(input);
      const save = document.createElement('button');
      save.type = 'submit';
      save.className = 'transfer-text-button';
      save.textContent = '保存';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'transfer-text-button';
      cancel.dataset.action = 'cancel-rename';
      cancel.textContent = '取消';
      const note = document.createElement('p');
      note.id = 'transfer-rename-notice';
      note.className = 'transfer-notice';
      note.setAttribute('role', 'status');
      form.append(save, cancel, note);
      target.hidden = true;
      target.parentElement!.append(form);
      input.focus();
      // Touch selection opens native actions that consume an extra Android Back.
      if (!coarsePointer.matches) input.select();
    }
    if (action === 'cancel-rename') cancelRename(target.closest('form')!);
    if (action === 'language' && view.screen === 'chat') {
      const menu = document.createElement('dialog');
      menu.className = 'transfer-dialog transfer-menu transfer-language-dialog';
      menu.setAttribute('aria-labelledby', 'transfer-language-title');
      menu.innerHTML = `<header><h2 id="transfer-language-title">翻译显示语言</h2><button type="button" class="transfer-icon-button" aria-label="关闭语言面板" data-action="close-dialog">×</button></header>${renderLanguageSegments()}`;
      openDialog(menu, target);
      syncLanguageControls();
    }
    if (action === 'more' && view.screen === 'chat') {
      const menu = document.createElement('dialog');
      menu.className = 'transfer-dialog transfer-menu';
      menu.setAttribute('aria-label', '更多操作');
      menu.innerHTML = '<header><h2>更多</h2><button type="button" class="transfer-icon-button" aria-label="关闭菜单" data-action="close-dialog">×</button></header><button class="transfer-text-button" type="button" data-action="share">分享</button><p class="transfer-notice" data-action-feedback role="status" aria-live="polite" hidden></p><button class="transfer-text-button transfer-menu-language" type="button" data-action="language" aria-label="翻译显示语言" aria-haspopup="dialog">翻译 <span data-language-label></span></button><button class="transfer-text-button transfer-danger" type="button" data-action="exit">退出房间</button>';
      openDialog(menu, target);
      syncLanguageControls();
    }
    if (action === 'latest') {
      const hadFocus = document.activeElement === target;
      scrollToLatestMessage(root);
      if (hadFocus) root.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true });
    }
    if (action === 'retry-translation' && !target.disabled && view.screen === 'chat') {
      const id = target.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
      const message = view.messages.find((item) => item.id === id);
      if (message?.translation?.state === 'failed' && message.translationTarget) translateMessage(message, message.translationTarget);
    }
    if (action && ['accept-file', 'decline-file', 'cancel-file', 'retry-file', 'redownload-file', 'close-file'].includes(action)) actOnFile(action, target);
  }, { signal });
  root.addEventListener('paste', (event) => {
    if (view.screen !== 'chat' || !event.clipboardData?.files.length) return;
    event.preventDefault();
    selectFiles(event.clipboardData.files);
  }, { signal });
  root.addEventListener('dragenter', (event) => {
    if (view.screen !== 'chat' || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    dragDepth++;
    if (!root.querySelector('[data-drop-overlay]')) {
      const overlay = document.createElement('div');
      overlay.className = 'transfer-drop-overlay';
      overlay.dataset.dropOverlay = '';
      overlay.textContent = '松开以发送';
      root.querySelector('.transfer-chat')!.append(overlay);
    }
  }, { signal });
  root.addEventListener('dragover', (event) => { if (view.screen === 'chat') event.preventDefault(); }, { signal });
  root.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) { dragDepth = 0; root.querySelector('[data-drop-overlay]')?.remove(); }
  }, { signal });
  root.addEventListener('drop', (event) => {
    if (view.screen !== 'chat') return;
    event.preventDefault();
    dragDepth = 0;
    root.querySelector('[data-drop-overlay]')?.remove();
    if (event.dataTransfer) selectFiles(event.dataTransfer.files);
  }, { signal });
  const captureTextReadActivity = (event: Event) => {
    if (!event.isTrusted || signal.aborted || !root.isConnected || document.visibilityState !== 'visible'
      || view.screen !== 'chat' || !roomSession) return;
    // Capture now, not in a debounce/RAF: later arrivals must wait for the
    // next interaction. RTC owns per-peer eligibility, batching and cleanup.
    rtcSession?.textReads.capture();
  };
  // The room page includes the site navigation outside the app subtree.
  document.addEventListener('pointermove', event => {
    if (event.pointerType === 'mouse') captureTextReadActivity(event);
  }, { signal, passive: true, capture: true });
  // Touch Events continue during native scrolling after pointercancel. A tap
  // or inertial scroll is not touchmove and must not grant future reads.
  document.addEventListener('touchmove', captureTextReadActivity, { signal, passive: true, capture: true });
  const markScrollGesture = (event: Event) => {
    if (event.target instanceof Element && event.target.closest('[data-message-stream]')) markMessageScrollGesture(root);
  };
  root.addEventListener('wheel', markScrollGesture, { signal, passive: true });
  root.addEventListener('touchmove', markScrollGesture, { signal, passive: true });
  root.addEventListener('pointerdown', markScrollGesture, { signal, capture: true });
  root.addEventListener('pointermove', event => { if (event.buttons) markScrollGesture(event); }, { signal, passive: true });
  root.addEventListener('keydown', (event) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) markScrollGesture(event);
  }, { signal });
  root.addEventListener('animationend', (event) => {
    if (event.target instanceof HTMLElement && event.target.matches('.transfer-message[data-message-enter]')) delete event.target.dataset.messageEnter;
  }, { signal });
  root.addEventListener('toggle', (event) => {
    if (event.target instanceof HTMLDetailsElement && event.target.closest('[data-message-stream]')) restoreMessageScroll(root);
  }, { signal, capture: true });
  root.addEventListener('scroll', (event) => {
    if (!(event.target instanceof HTMLElement) || !event.target.matches('[data-message-stream]')) return;
    recordMessageScroll(root);
  }, { signal, capture: true });

  const resumableRoomCode = !initialView && readResumableRoomCode(sharedRoomCode ?? undefined, () => {
    if (view.screen === 'lobby' && !sharedRoomNotice) root.querySelector('#transfer-room-notice')!.textContent = LEGACY_ROOM_HINT;
  });
  // An invalid explicit invitation must not silently resume a different room.
  if (resumableRoomCode && (sharedRoomInput === null || sharedRoomCode)) requestRoom(resumableRoomCode);

  return (reason) => {
    stopRoom(reason === 'pagehide');
    translationClient.dispose();
    lifetime.abort();
    void wakeLock.destroy();
    clearFeedback();
    navigationObserver.disconnect();
    composerObserver.disconnect();
    timelineObserver.disconnect();
    if (viewportFrame !== null) cancelAnimationFrame(viewportFrame);
    if (composerFrame !== null) cancelAnimationFrame(composerFrame);
    root.style.removeProperty('--transfer-viewport-height');
    root.style.removeProperty('--transfer-viewport-top');
    root.style.removeProperty('--transfer-nav-overlap');
    closeDialog();
    fileDraft.clear();
    view = { screen: 'lobby' };
    root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea').forEach((input) => { input.value = ''; });
    root.replaceChildren();
    root.dataset.screen = 'lobby';
    delete root.dataset.controllerReady;
  };
}
