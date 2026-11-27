import { createComposerNotices } from './composer-notices';
import { createMessageCopy } from './message-copy';
import { createPanelHistory } from './panel-history';
import { captureMessageScroll, restoreMessageScroll, recordMessageScroll, scrollToLatestMessage, markMessageScrollGesture } from './message-scroll';
import { createMemberDialog, formatFileSize, memberLabel, renderLanguageSegments, renderMessages, renderTransferView, updateRoomCodeSlots, updateFileMessage, updateMessageDelivery, updateRoomConnection, updateRoomMembers, type ChatView, type FileView, type MessageView, type TransferView } from './transfer-view';
import { normalizeRoomCode, isLegacyRoomCode } from './room-code.mjs';
import { hasMessageContent } from './message-markdown-parser.mjs';
import { createRoomSession, readResumableRoomCode, type RoomMember, type RoomSession } from './room-session';
import { createRtcSession, type TextSend } from './rtc-session';
import { applyTextRead, mergeTextReceipt } from './text-receipts';
import { createFileDraft } from './file-draft';
import { sampleFileProgress, type FileProgressSample } from './file-progress';
import { FILE_DISPATCH_SOURCES_MAX, type FileDispatchSnapshot, type FileDispatchTarget } from './file-dispatch';
import { createFileRequests, type FileRequestSnapshot, type ReceivedFileSource } from './file-requests';
import { openFileDownload, fileDownloadErrorStage } from './file-download';
import type { FileTransfer, FileChannelFailureReason } from './file-session';
import type { ConnectionPath, ConnectionState } from './connection-view';
import { ScreenWakeLockController } from '../immersive-pages/screen-wake-lock';
import { createTranslationClient, type TranslationLanguage } from './translation-client';
import { fetchTurnCredentials, turnLeaseRequiresStop } from './turn-credentials';
export { normalizeRoomCode } from './room-code.mjs';

const FILE_DOWNLOAD_FAILURE_HINTS = new Map([
  ['NotSupportedError', '当前浏览器不支持流式下载文件'],
  ['NotAllowedError', '浏览器未允许下载，请检查下载设置后重试'],
  ['FileBudgetError', '文件处理容量暂时占用，请等待当前文件清理完成后重试'],
  ['TimeoutError', '此次文件操作超时，请稍后重试'],
]);
function receiveFailureHint(errorName?: string, errorStage?: FileTransfer['errorStage']): string | undefined {
  const timedOut = errorName === 'TimeoutError';
  if (errorStage === 'download-capability') return '当前浏览器不支持流式下载文件';
  if (errorStage === 'download-slot') return '本页下载任务已满，请等待当前下载或清理完成后重试';
  if (errorStage === 'download-worker-register') return timedOut
    ? '本机下载服务注册超时，请重试下载' : '本机下载服务注册失败，请检查浏览器权限后重试';
  if (errorStage === 'download-worker-activate') return timedOut
    ? '本机下载服务启动超时，请重试下载' : '本机下载服务启动失败，请重试下载';
  if (errorStage === 'download-stream-register') return timedOut
    ? '本机下载流准备超时，请重试下载' : '本机下载流准备失败，请重试下载';
  if (errorStage === 'download-consume') return timedOut
    ? '浏览器未及时开始接收下载，请检查下载设置和下载记录后重试'
    : '浏览器未能开始接收下载，请检查下载设置和下载记录后重试';
  if (errorStage === 'receive-prepare') return timedOut
    ? '本机下载准备超时，请重试下载' : '本机下载准备失败，请检查下载设置后重试';
  if (errorStage === 'receive-write') return errorName === 'NotAllowedError'
    ? '浏览器未允许写入下载，请检查下载设置后重试' : '文件写入失败，请检查浏览器下载记录和保存位置后重试';
  if (errorStage === 'receive-verify') return '接收文件校验失败，请重试下载';
  if (errorStage === 'receive-close') return '文件下载交付未完成，请重试下载并检查浏览器下载记录';
  if (errorStage === 'receive-transfer') return '文件传输确认未完成，请检查浏览器下载记录和传输状态';
  return FILE_DOWNLOAD_FAILURE_HINTS.get(errorName ?? '');
}
const LEGACY_ROOM_HINT = '旧版房间码已失效，请创建新房间或输入新的六位房间码加入。';
const ROOM_KEYBOARD_PREFERENCE_KEY = 'rs-transfer-keyboard';
const INVALID_ROOM_HINT = '请输入六位数字房间码，检查号码后重试。';
const FILE_CHANNEL_HINTS: Record<FileChannelFailureReason, string> = {
  'handshake-timeout': '文件连接确认超时，请双方退出房间后重新加入',
  'version-mismatch': '双方文件传输版本不一致，请双方刷新页面后重新加入',
  'invalid-frame': '收到的文件传输数据异常，请双方退出房间后重新加入',
  'channel-closed': '文件连接已关闭，请双方退出房间后重新加入',
  'channel-error': '文件连接发生错误，请双方退出房间后重新加入',
  'connection-interrupted': '文件连接已中断，请连接恢复后重新加入房间',
  'resource-busy': '本页文件处理容量暂时占用，请等待清理完成后重新加入房间',
  'channel-unavailable': '文件连接暂时不可用，请双方退出房间后重新加入',
};
function fileChannelHint(reason?: FileChannelFailureReason): string {
  return reason && Object.hasOwn(FILE_CHANNEL_HINTS, reason) ? FILE_CHANNEL_HINTS[reason] : FILE_CHANNEL_HINTS['channel-unavailable'];
}
function receiverFailureHint(target: FileDispatchTarget): string | undefined {
  if (target.state === 'delivered') return undefined;
  if (target.errorStage === 'source-read') return '本机源文件读取失败，请重试；若仍失败，请重新选择文件发送';
  if (target.channelReason) return fileChannelHint(target.channelReason);
  if (target.errorName === 'FileBudgetError') return FILE_DOWNLOAD_FAILURE_HINTS.get('FileBudgetError');
  if (target.state === 'failed') return target.errorStage === 'source-transfer'
    ? '本机文件发送未完成，请检查连接后重试' : '对方接收未完成，请对方查看此文件的提示后重试';
  if (target.state === 'unavailable') return '未能通知此接收方，请连接恢复后重试发送';
  return undefined;
}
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
  let fileRequests: ReturnType<typeof createFileRequests> | null = null;
  let fileDispatch: ReturnType<typeof createFileRequests>['dispatch'] | null = null;
  const fileSources = new Map<string, { name: string; size: number; mediaType: string;
    samples: Map<string, FileProgressSample>; snapshot?: FileDispatchSnapshot }>();
  const incomingProgress = new WeakMap<FileView, FileProgressSample>();
  // Failure evidence belongs to this attempt, never the source or a later retry.
  const incomingFailures = new WeakMap<FileView, Pick<FileTransfer, 'errorName' | 'errorStage'>>();
  const incomingCleanups = new Map<string, Promise<void>>();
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
  const requestActivity = new Map<string, { snapshot: FileRequestSnapshot; source: ReceivedFileSource;
    message?: MessageView; attempt?: FileView; cleanup: Promise<void> | null }>();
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
    const protecting = fileActivity.size > 0 || requestActivity.size > 0;
    if (protecting !== protectingLeave) {
      protectingLeave = protecting;
      if (protecting) window.addEventListener('beforeunload', beforeUnload);
      else window.removeEventListener('beforeunload', beforeUnload);
    }
    const desired = Array.from(fileActivity.values()).some(({ state }) =>
      ['opening', 'transferring', 'waiting-delivered', 'delivering'].includes(state))
      || Array.from(requestActivity.values()).some(({ snapshot }) => !terminalFile(snapshot.state));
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
      const pending = fileDraft.entries().map(({ sourceId }) => fileDispatch?.get(sourceId));
      const queued = pending.filter(snapshot => snapshot?.targets.some(({ state }) => state === 'queued')).length;
      const messages = queued ? [queued + ' 份附件已排队，将依次发送，可移除'] : [];
      if (fileDraft.size > queued) messages.push(pending.some(snapshot => !snapshot) && fileDispatch && fileDispatch.size >= FILE_DISPATCH_SOURCES_MAX
        ? '文件记录已达32份，请关闭旧文件记录后重试' : '附件尚未提交，已保留，可稍后重试或移除');
      notices.set('file-submit', messages.join('；'), fileDraft.size > queued ? 'warn' : 'info');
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
  const fileProgress = (written: number, size: number, delivered: boolean) => delivered ? 100 : size ? written / size * 100 : 0;
  const sourceMessageId = (sourceId: string) => `file-source:${sourceId}`;
  const incomingMessageId = (event: FileTransfer) => `file-receive:${event.memberId}:${event.sourceGeneration}:${event.sourceId}`;
  function sameFileSource(file: FileView, source: Pick<FileView, 'memberId' | 'sourceId' | 'sourceGeneration' | 'sourceSlot' | 'sourceRevision'>): boolean {
    return file.memberId === source.memberId && file.sourceId === source.sourceId
      && file.sourceGeneration === source.sourceGeneration && file.sourceSlot === source.sourceSlot
      && file.sourceRevision === source.sourceRevision;
  }
  function sameFileRequest(file: FileView, request: Pick<FileView, 'requestId' | 'requestSequence' | 'requestGeneration'>): boolean {
    return (file.requestId ?? null) === (request.requestId ?? null)
      && (file.requestSequence ?? null) === (request.requestSequence ?? null)
      && (file.requestGeneration ?? null) === (request.requestGeneration ?? null);
  }
  function receiveRequestSource(file: FileView): ReceivedFileSource | undefined {
    return fileRequests?.records().find((source) => sameFileSource(file, source)
      && source.name === file.name && source.sizeBytes === file.size);
  }
  function receiveRequestBlock(file: FileView): string | undefined {
    if (fileCleanupFailed) return '传输资源清理失败，请退出房间后重试';
    if (!detectFileDownloadCapabilities().streaming) return '当前浏览器不支持流式下载文件';
    if (view.screen !== 'chat' || !view.members.some(({ id }) => id === file.memberId)) return '原发送者已离开，请原发送者重新发送';
    const source = receiveRequestSource(file);
    if (!source) return '文件源已失效，请原发送者重新发送';
    if (!rtcSession?.files.ready(source.memberId)) return '文件连接不可用，请等待连接恢复或请原发送者重新发送';
    const request = fileRequests?.getRequest(source.memberId);
    if ((request && !terminalFile(request.state))
      || Array.from(requestActivity.values()).some((activity) => activity.source.memberId === source.memberId
        && activity.source.sourceGeneration === source.sourceGeneration)
      || Array.from(fileActivity.values()).some((activity) => activity.direction === 'receive'
        && activity.memberId === source.memberId && activity.sourceGeneration === source.sourceGeneration)) {
      return '此发送者仍有文件待处理，请等待传输或清理完成后重试';
    }
    return undefined;
  }
  function refreshReceiveFileActions(): void {
    if (view.screen !== 'chat') return;
    for (const message of view.messages) {
      const file = message.file;
      if (file?.direction !== 'receive') continue;
      const hint = terminalFile(file.phase) && !file.cleanup && !file.sourceUnavailable ? receiveRequestBlock(file) : undefined;
      const requestable = terminalFile(file.phase) && !file.cleanup && !file.sourceUnavailable && !hint;
      if (file.requestHint === hint && file.requestable === requestable) continue;
      file.requestHint = hint;
      file.requestable = requestable;
      updateFileMessage(root, message);
    }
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
  function retainReceiveFailure(file: FileView, errorName?: string, errorStage?: FileTransfer['errorStage']): void {
    if (!errorName && !errorStage) return;
    const known = incomingFailures.get(file);
    // A late generic rejection cannot erase a precise transfer callback.
    if (known?.errorStage && !errorStage) return;
    incomingFailures.set(file, { errorName, errorStage });
    file.saveWarning = receiveFailureHint(errorName, errorStage) ?? file.saveWarning
      ?? '此次文件操作未完成，请查看传输状态';
  }
  function retainChannelFailure(file: FileView, reason?: FileChannelFailureReason): void {
    if (!reason || file.phase === 'delivered' || file.phase === 'complete') return;
    const known = incomingFailures.get(file);
    // A transport interruption is less specific than a proven local download
    // failure. Its hint belongs only to this interrupted attempt.
    if (known?.errorStage && known.errorStage !== 'receive-transfer') return;
    file.saveWarning = fileChannelHint(reason);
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
  function sourcePath(paths: ConnectionPath[]): FileView['path'] {
    return !paths.length || paths.includes('unknown') ? 'unknown' : paths.every((path) => path === paths[0]) ? paths[0] : 'mixed';
  }
  function refreshFilePaths(): void {
    if (view.screen !== 'chat') return;
    for (const message of view.messages) {
      const file = message.file;
      if (!file) continue;
      const paths = file.receivers?.map((receiver) => {
        const path = receiver.id ? filePath(receiver.id) : 'unknown';
        const changed = receiver.path !== path;
        receiver.path = path;
        return { path, changed };
      });
      const path = file.direction === 'send' ? sourcePath(paths?.map(({ path }) => path) ?? [])
        : file.memberId ? filePath(file.memberId) : 'unknown';
      if (file.path === path && !paths?.some(({ changed }) => changed)) continue;
      file.path = path;
      updateFileMessage(root, message);
    }
  }
  function updateSource(snapshot: FileDispatchSnapshot): void {
    if (view.screen !== 'chat') return;
    const source = fileSources.get(snapshot.sourceId);
    if (!source) return; // Closed sources cannot be revived by late cleanup.
    source.snapshot = snapshot;
    if (snapshot.submitted) {
      const size = fileDraft.size;
      fileDraft.remove(snapshot.sourceId);
      if (fileDraft.size !== size) renderPendingFiles();
    }
    if (!snapshot.submitted) {
      refreshFileSubmitNotice();
      if (!snapshot.hasSource) fileSources.delete(snapshot.sourceId);
      return;
    }
    const targets = snapshot.targets;
    const atMs = performance.now();
    for (const target of targets) source.samples.set(target.memberId, sampleFileProgress(source.samples.get(target.memberId),
      target.transferId ?? '', target.writtenBytes, target.state, atMs));
    const active = targets.filter(({ state }) => !terminalFile(state));
    const delivered = targets.filter(({ state }) => state === 'delivered').length;
    const phase = active.length ? active.some(({ state }) => state === 'transferring') ? 'transferring'
      : active.some(({ state }) => state === 'waiting-delivered') ? 'waiting-delivered' : 'offered'
      : delivered === targets.length ? 'delivered' : targets.every(({ state }) => state === 'rejected') ? 'rejected'
        : targets.every(({ state }) => state === 'cancelled') ? 'cancelled' : 'failed';
    const receiverHints = targets.map(receiverFailureHint);
    const id = sourceMessageId(snapshot.sourceId);
    let message = view.messages.find((message) => message.id === id);
    const isNew = !message;
    message ??= { id, senderId: view.selfId, senderName: '我', displayedAtMs: Date.now() };
    const speeds = targets.filter(({ state }) => state === 'transferring')
      .map(({ memberId }) => source.samples.get(memberId)?.speedBytesPerSecond);
    message.file = { name: source.name, size: source.size, mediaType: source.mediaType, direction: 'send', phase,
      writtenBytes: targets.reduce((sum, target) => sum + target.writtenBytes, 0), totalBytes: source.size * targets.length,
      speedBytesPerSecond: speeds.length && speeds.every((speed) => speed !== undefined)
        ? speeds.reduce((sum, speed) => sum! + speed!, 0) : undefined,
      path: sourcePath(targets.map(({ memberId }) => filePath(memberId))),
      progress: targets.reduce((sum, t) => sum + fileProgress(t.writtenBytes, source.size, t.state === 'delivered'), 0) / targets.length,
      retryable: snapshot.hasSource && targets.some((t) => terminalFile(t.state) && t.state !== 'delivered'
        && t.cleanup === 'complete' && rtcSession?.files.ready(t.memberId)
        && view.screen === 'chat' && view.members.some(({ id }) => id === t.memberId)),
      ...(!active.length && targets.some(({ cleanup }) => cleanup === 'failed') ? { cleanup: 'failed' as const }
        : !active.length && targets.some(({ cleanup }) => cleanup === 'pending') ? { cleanup: 'pending' as const } : {}),
      saveWarning: receiverHints.some(Boolean) ? '有接收方未完成，请展开接收详情查看提示' : undefined,
      receivers: targets.map((target, index) => ({ id: target.memberId, transferId: target.transferId, hint: receiverHints[index],
        name: fileMemberLabel(target.memberId), phase: target.state, cleanup: target.cleanup,
        writtenBytes: target.writtenBytes, speedBytesPerSecond: target.state === 'transferring'
          ? source.samples.get(target.memberId)?.speedBytesPerSecond : undefined, path: filePath(target.memberId),
        progress: fileProgress(target.writtenBytes, source.size, target.state === 'delivered'), complete: target.state === 'delivered' })) };
    if (isNew) { view.messages.push(message); renderMessages(root, view); }
    else updateFileMessage(root, message);
  }
  function receiveFile(event: FileTransfer): void {
    if (view.screen !== 'chat') return;
    if (event.errorStage && event.errorName) reportFileFailure(event.errorStage, event.errorName);
    if (event.direction === 'send' || !event.sourceId || !event.sourceGeneration) return;
    const id = incomingMessageId(event);
    let message = view.messages.find((message) => message.id === id);
    const isNew = !message;
    if (message && !message.file) return; // A mixed row may retain text after its file is closed.
    if (message?.file) {
      const file = message.file;
      if (!sameFileSource(file, event)) return;
      if (event.requestId != null) {
        // Waiting has no transfer yet. Only this request's admitted offer can
        // attach one; old offers and terminals cannot replace its attempt.
        if (!sameFileRequest(file, event) || (file.transferId ? file.transferId !== event.transferId : event.state !== 'offered')) return;
      } else if (file.transferId === event.transferId) {
        if (!sameFileRequest(file, event)) return;
      } else if (event.state !== 'offered' || !terminalFile(file.phase)) return;
    }
    if (!message) {
      if (event.state !== 'offered' || event.requestId != null || !view.members.some(({ id }) => id === event.memberId)) return;
      message = { id, senderId: event.memberId, senderName: fileMemberLabel(event.memberId), displayedAtMs: Date.now() };
      view.messages.push(message);
    }
    const sameAttempt = message.file && sameFileRequest(message.file, event)
      && (message.file.transferId === event.transferId || (event.requestId != null && !message.file.transferId));
    const attempt = sameAttempt ? message.file! : {} as FileView;
    retainReceiveFailure(attempt, event.errorName, event.errorStage);
    const sample = sampleFileProgress(incomingProgress.get(attempt), event.transferId, event.writtenBytes, event.state, performance.now());
    incomingProgress.set(attempt, sample);
    Object.assign(attempt, { name: event.name, size: event.sizeBytes, memberId: event.memberId,
      mediaType: event.mediaType, writtenBytes: event.writtenBytes, speedBytesPerSecond: sample.speedBytesPerSecond, path: filePath(event.memberId),
      sourceId: event.sourceId, sourceGeneration: event.sourceGeneration,
      sourceSlot: event.sourceSlot, sourceRevision: event.sourceRevision,
      requestId: event.requestId, requestSequence: event.requestSequence, requestGeneration: event.requestGeneration,
      transferId: event.transferId, direction: 'receive', phase: event.state,
      progress: fileProgress(event.writtenBytes, event.sizeBytes, event.state === 'delivered'),
      saveWarning: attempt.saveWarning });
    retainChannelFailure(attempt, event.channelReason);
    message.file = attempt;
    const cleanupKey = `${event.memberId}:${event.transferId}`;
    if (event.requestId == null && terminalFile(event.state) && !incomingCleanups.has(cleanupKey)) {
      const generation = operationGeneration;
      const currentMessage = message;
      message.file.cleanup = 'pending';
      // Capture in the terminal callback, before RTC removes this peer.
      const cleanup = rtcSession!.files.cancel(event.memberId, event.transferId);
      incomingCleanups.set(cleanupKey, cleanup);
      const settled = (failed: boolean) => {
        if (generation !== operationGeneration || signal.aborted) return;
        if (incomingCleanups.get(cleanupKey) === cleanup) incomingCleanups.delete(cleanupKey);
        if (view.screen !== 'chat' || !view.messages.includes(currentMessage)
          || currentMessage.file !== attempt) return;
        attempt.cleanup = failed ? 'failed' : undefined;
        updateFileMessage(root, currentMessage);
        refreshReceiveFileActions();
      };
      observeFileWork('receive-cleanup', () => cleanup.then(() => settled(false)), () => settled(true));
    }
    if (isNew) renderMessages(root, view); else updateFileMessage(root, message);
    refreshReceiveFileActions();
  }
  function stopRoom(preserveResume = false): void {
    operationGeneration++;
    messageCopy.reset();
    notices.reset();
    translationClient.reset();
    currentLanguage = 'original';
    fileActivity.clear();
    requestActivity.clear();
    fileCleanupFailed = false;
    updateFileActivity();
    const requests = fileRequests, rtc = rtcSession, room = roomSession;
    fileRequests = null; fileDispatch = null; rtcSession = null; roomSession = null;
    if (view.screen === 'chat') for (const message of view.messages) delete message.textReceipt;
    fileSources.clear(); incomingCleanups.clear();
    fileDraft.clear();
    peerStates.clear();
    peerPaths.clear();
    fileCapabilities.clear();
    peerRtcGenerations.clear();
    // Revoke callbacks first, capture outbound cancellation while peers exist,
    // then observe the root barrier including retired incoming owners.
    if (requests) observeFileWork('dispatch-dispose', () => requests.dispose());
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
        let owner: ReturnType<typeof createFileRequests>;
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
            item.delivery = deliveryText(message, view);
            updateMessageDelivery(root, message.id, item.delivery);
          },
          textRead: (receipt) => {
            if (!current() || view.screen !== 'chat') return;
            applyTextRead(view.messages.flatMap(message => message.textReceipt ? [message.textReceipt] : []), receipt);
          },
          file: (event) => {
            if (!current()) return;
            trackFileActivity(event, rtc.files);
            receiveFile(event);
            // transfer() can accept a prepared request and synchronously reenter.
            owner.transfer(event);
          },
          fileStopped: (memberId, reason) => {
            // Channel shutdown can dispose native callbacks before their final
            // event is published. Capture each old activity's actual cleanup
            // now, while its session is still addressable by transfer ID.
            const stopping = current() ? Array.from(fileActivity.values()).filter((activity) => activity.memberId === memberId) : [];
            for (const activity of stopping) {
              if (!current()) break;
              const stopped = { ...activity, state: 'cancelled' as const, channelReason: reason };
              trackFileActivity(stopped, rtc.files);
              if (!current() || view.screen !== 'chat') continue;
              const message = view.messages.find(({ file }) => file?.direction === 'receive'
                && file.memberId === memberId && file.transferId === activity.transferId);
              if (message?.file && !terminalFile(message.file.phase)) receiveFile(stopped);
            }
            return owner?.removeMember(memberId, reason) ?? Promise.resolve();
          },
          sourceRequests: {
            control: (memberId, frame) => owner.control(memberId, frame),
            offered: (memberId, offer) => owner.offered(memberId, offer),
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
            refreshReceiveFileActions();
          },
        }, room.members.find(member => member.memberId === room.memberId)?.rtcGeneration);
        rtcSession = rtc;
        owner = createFileRequests(rtc.files, {
          changed: () => {},
          requestActivity: (snapshot, cleanup) => {
            if (!current()) return;
            const key = JSON.stringify([generation, snapshot.memberId, snapshot.sourceId,
              snapshot.requestGeneration, snapshot.requestSequence, snapshot.requestId]);
            let activity = requestActivity.get(key);
            if (!activity) {
              // Initial waiting is synchronous, before request() returns or
              // prepares its sink. Retain this source even after peer removal.
              const source = owner.records().find(({ memberId, sourceId }) =>
                memberId === snapshot.memberId && sourceId === snapshot.sourceId);
              if (!source || terminalFile(snapshot.state)) return;
              const message = view.screen === 'chat' ? view.messages.find(({ file }) =>
                file?.direction === 'receive' && sameFileSource(file, source)) : undefined;
              const attempt: FileView | undefined = message?.file ? { name: source.name, size: source.sizeBytes, mediaType: source.mediaType,
                writtenBytes: 0, path: filePath(source.memberId),
                memberId: source.memberId, sourceId: source.sourceId, sourceGeneration: source.sourceGeneration,
                sourceSlot: source.sourceSlot, sourceRevision: source.sourceRevision, direction: 'receive',
                requestId: snapshot.requestId, requestSequence: snapshot.requestSequence,
                requestGeneration: snapshot.requestGeneration, phase: 'waiting', progress: 0 } : undefined;
              // Bind before prepare runs, retaining the message and its first
              // displayed time while revoking every field of the old attempt.
              if (message && attempt) message.file = attempt;
              activity = { snapshot: { ...snapshot }, source, message, attempt, cleanup: null };
              requestActivity.set(key, activity);
            }
            if (activity.cleanup) return;
            activity.snapshot = { ...snapshot };
            const { message, attempt } = activity;
            const currentAttempt = () => current() && view.screen === 'chat' && message && view.messages.includes(message)
              && message.file === attempt && attempt && sameFileSource(attempt, activity!.source) && sameFileRequest(attempt, snapshot);
            if (currentAttempt()) {
              attempt!.phase = snapshot.state;
              if (snapshot.transferId) attempt!.transferId = snapshot.transferId;
              if (snapshot.failureStage === 'source-wait' && snapshot.errorName === 'TimeoutError') {
                attempt!.saveWarning = '原发送者未及时响应，请稍后重试';
              } else if (snapshot.reason) attempt!.saveWarning = snapshot.reason === 'busy' ? '原发送者正在处理其他传输，请稍后重试'
                : '文件源不可用，请原发送者重新发送';
              else retainReceiveFailure(attempt!, snapshot.errorName, snapshot.errorStage);
              retainChannelFailure(attempt!, snapshot.channelReason);
              if (snapshot.errorStage && snapshot.errorName) reportFileFailure(snapshot.errorStage, snapshot.errorName);
              if (snapshot.reason === 'unavailable' || snapshot.reason === 'metadata') attempt!.sourceUnavailable = true;
            }
            if (terminalFile(snapshot.state) && cleanup) {
              // Observe the original request barrier. A terminal snapshot can
              // precede a late prepared sink and must not release protection.
              activity.cleanup = cleanup;
              if (currentAttempt()) attempt!.cleanup = 'pending';
              const owned = activity;
              void cleanup.then(() => {
                if (!current() || requestActivity.get(key) !== owned) return;
                requestActivity.delete(key);
                if (currentAttempt()) { attempt!.cleanup = undefined; updateFileMessage(root, message!); }
                updateFileActivity();
              }, () => {
                // The owner reports the failure and closes admission. Keep
                // protection until the user confirms leaving this mount.
                if (currentAttempt()) { attempt!.cleanup = 'failed'; updateFileMessage(root, message!); }
              });
            }
            if (currentAttempt()) updateFileMessage(root, message!);
            updateFileActivity();
          },
          sourceChanged: (snapshot) => { if (current()) updateSource(snapshot); },
          cleanupError: () => { if (current()) {
            fileCleanupFailed = true;
            notices.set('file-cleanup', '传输资源清理失败，请退出房间后重试', 'error');
            refreshReceiveFileActions();
          } },
        });
        fileRequests = owner;
        fileDispatch = owner.dispatch;
        rtc.members(room.members);
      },
      members: (members) => {
        if (!current() || view.screen !== 'chat') return;
        const selfId = view.selfId;
        const previousMembers = view.members;
        const departed = previousMembers.filter(({ id }) => id !== selfId && !members.some(({ memberId }) => memberId === id));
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
          message.delivery = deliveryText(sent, view);
          updateMessageDelivery(root, message.id, message.delivery);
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
  function deliveryText(message: TextSend, chat: ChatView): string {
    const labels = { queued: '等待确认', confirmed: '已确认接收', unconfirmed: '未确认接收', unavailable: '未发送' };
    return message.recipients.map(({ memberId, status }) => {
      const member = chat.members.find(({ id }) => id === memberId);
      return `${member ? memberLabel(member, chat.members) : `ID ${memberId.slice(-8)}`}：${labels[status]}`;
    }).join('；');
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
          textReceipt: mergeTextReceipt(undefined, result.message, textRecipientLabel),
          delivery: deliveryText(result.message, view) });
        renderMessages(root, view);
        input.value = '';
        fitComposer();
        notices.set('text-submit', '逐端接收结果见消息下方');
      } else notices.set('text-submit', result?.error === 'too-long' ? '文字超过 8 KiB，请分段发送' : result?.error === 'busy'
        ? '等待中的消息较多，请稍后重试' : view.connection === 'failed'
          ? '连接已失效，请退出房间后重新加入再发送' : '暂时无法发送，请稍后重试', 'error');
    }
    if (fileDraft.size) {
      const selfId = view.selfId;
      const recipients = view.members.filter(({ id }) => id !== selfId);
      if (!recipients.some(({ id }) => rtcSession?.files.ready(id))) {
        fileSubmitFeedback = 'capability';
        updateSendButton();
        refreshFileSubmitNotice();
        return;
      }
      const entries = fileDraft.entries();
      for (const { sourceId, file } of entries) if (!fileSources.has(sourceId)) fileSources.set(sourceId, {
        name: file.name, size: file.size, mediaType: fileMediaType(file), samples: new Map(),
      });
      fileDispatch?.submit(entries, recipients.map(({ id }) => id));
      for (const { sourceId } of entries) if (!fileDispatch?.get(sourceId)) fileSources.delete(sourceId);
      if (fileDraft.size) {
        fileSubmitFeedback = 'pending';
        refreshFileSubmitNotice();
      }
      else notices.set('file-submit', '附件已提交，逐端结果见文件行');
    }
    updateSendButton();
  }
  function actOnFile(action: string, target: HTMLElement): void {
    if (view.screen !== 'chat') return;
    const id = target.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
    const message = view.messages.find((message) => message.id === id);
    if (!message?.file) return;
    const file = message.file;
    const sourceId = id?.startsWith('file-source:') ? id.slice('file-source:'.length) : undefined;
    if (action === 'close-file') {
      notices.set('file-submit', '');
      refreshFileSubmitNotice();
      const hadFocus = Boolean(target.closest('[data-message-id]')?.contains(document.activeElement));
      // Revoke the model before cleanup callbacks. No historical tombstone Set.
      if (hasMessageContent(message.text)) delete message.file;
      else view.messages = view.messages.filter((item) => item !== message);
      if (sourceId) {
        fileSources.delete(sourceId);
        fileDraft.remove(sourceId);
        if (fileDispatch) observeFileWork('source-close', () => fileDispatch!.close(sourceId));
      } else if (file.memberId && file.sourceId && fileRequests) {
        const owner = fileRequests;
        // A historical row may outlive this member's file-channel generation.
        // Closing it must not revoke a newer record with the same source ID.
        if (owner.records().some((source) => source.memberId === file.memberId && source.sourceId === file.sourceId
          && source.sourceGeneration === file.sourceGeneration && source.sourceSlot === file.sourceSlot
          && source.sourceRevision === file.sourceRevision)) {
          observeFileWork('receive-close', () => owner.closeReceivedSource(file.memberId!, file.sourceId!));
        }
      }
      renderMessages(root, view);
      if (hadFocus) root.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true });
      return;
    }
    if (sourceId && fileDispatch) {
      const snapshot = fileSources.get(sourceId)?.snapshot;
      if (!snapshot) return;
      let retryBlocked = false;
      for (const member of snapshot.targets) {
        if (!view.members.some(({ id }) => id === member.memberId)) continue;
        if (action === 'cancel-file' && !terminalFile(member.state)) {
          observeFileWork('source-cancel', () => fileDispatch!.cancel(sourceId, member.memberId));
        }
        if (action === 'retry-file' && rtcSession?.files.ready(member.memberId)
          && terminalFile(member.state) && member.state !== 'delivered' && member.cleanup === 'complete') {
          // Explicit new IDs; never re-send delivered targets. Another source may
          // have acquired this peer's slot since this row became retryable.
          if (!fileDispatch.retry(sourceId, member.memberId)) retryBlocked = true;
        }
      }
      if (action === 'retry-file') {
        notices.set('file-submit', retryBlocked ? '此接收方仍有文件待处理，请稍后重试' : '', 'warn');
        if (!retryBlocked) refreshFileSubmitNotice();
      }
      return;
    }
    if ((action === 'redownload-file' && file.phase === 'delivered')
      || (action === 'retry-file' && ['failed', 'cancelled', 'rejected'].includes(file.phase))) {
      if (file.direction !== 'receive' || file.cleanup || file.sourceUnavailable || signal.aborted) return;
      const owner = fileRequests, source = receiveRequestSource(file);
      const blocked = receiveRequestBlock(file);
      if (!owner || !source || blocked) { refreshReceiveFileActions(); return; }
      try {
        // requestActivity installs the new attempt synchronously before prepare.
        // Keep this call inside the trusted click; never refill from its return.
        owner.request(source.memberId, source.sourceId, (captured, requestSignal) =>
          openFileDownload(captured.name, captured.sizeBytes, requestSignal));
      } catch (error) {
        reportFileFailure('receive-request', error instanceof Error ? error.name : 'Error');
        if (message.file === file) {
          file.saveWarning = '此次文件请求未能开始，请等待当前传输清理完成后重试';
          updateFileMessage(root, message);
          refreshReceiveFileActions();
        }
      }
      return;
    }
    if (action === 'cancel-file' && file.memberId && file.requestId && fileRequests && !terminalFile(file.phase)) {
      const owner = fileRequests;
      const request = owner.getRequest(file.memberId);
      if (request && sameFileRequest(file, request) && owner.records().some((source) => sameFileSource(file, source))) {
        observeFileWork('receive-cancel', () => owner.cancelRequest(file.memberId!, file.requestId!));
      }
      return;
    }
    if (!file.memberId || !file.transferId || !rtcSession || !view.members.some(({ id }) => id === file.memberId)) return;
    const rtc = rtcSession, generation = operationGeneration;
    const failed = (error: unknown) => {
      if (operationGeneration !== generation || signal.aborted || view.screen !== 'chat' || !view.messages.includes(message)
        || message.file !== file) return;
      if (action === 'accept-file') {
        retainReceiveFailure(file, error instanceof Error ? error.name : 'Error', fileDownloadErrorStage(error));
      } else if (!file.saveWarning) {
        file.saveWarning = action === 'reject-file' ? '拒绝接收未完成，请检查传输状态后重试'
          : '取消传输未完成，请等待资源清理后重试';
      }
      updateFileMessage(root, message);
    };
    // The final click calls accept directly, retaining native user activation.
    // Its default factory starts the production browser download sink.
    if (action === 'accept-file' && file.phase === 'offered') {
      // A budget refusal leaves this same offer available for another click.
      incomingFailures.delete(file);
      file.saveWarning = undefined;
      observeFileWork('receive-accept', () => rtc.files.accept(file.memberId!, file.transferId!), failed);
    }
    if (action === 'reject-file' && file.phase === 'offered') {
      observeFileWork('receive-reject', () => rtc.files.reject(file.memberId!, file.transferId!), failed);
    }
    if (action === 'cancel-file' && !terminalFile(file.phase)) {
      observeFileWork('receive-cancel', () => rtc.files.cancel(file.memberId!, file.transferId!), failed);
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
      // An admitted but not submitted source still belongs to the draft.
      // Removing it must also revoke its queued dispatch responsibility.
      if (fileDispatch) observeFileWork('draft-remove', () => fileDispatch!.close(sourceId));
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
    if (action && ['accept-file', 'reject-file', 'cancel-file', 'retry-file', 'redownload-file', 'close-file'].includes(action)) actOnFile(action, target);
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
