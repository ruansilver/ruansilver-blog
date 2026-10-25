import { createMemberDialog, formatFileSize, memberLabel, renderMessages, renderTransferView, updateMessageDelivery, updateRoomMembers, type ChatView, type TransferView } from './transfer-view';
import { normalizeRoomCode } from './room-code.mjs';
import { createRoomSession, type RoomMember, type RoomSession } from './room-session';
import { createRtcSession, type TextSend } from './rtc-session';
import type { ConnectionState } from './connection-view';
export { normalizeRoomCode } from './room-code.mjs';

export function detectFileSaveCapabilities() {
  const secure = window.isSecureContext;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return {
    secure,
    platform: ios ? 'ios' : /Android/.test(navigator.userAgent) ? 'android' : 'other',
    picker: secure && typeof (window as any).showSaveFilePicker === 'function',
    writable: secure && typeof (window as any).FileSystemFileHandle?.prototype?.createWritable === 'function',
    opfs: secure && typeof navigator.storage?.getDirectory === 'function',
  };
}

type PendingFile = { name: string; size: number; type: string };

// The initial view is a display input for isolated UI tests and future service integration.
// Production calls this without chat data and cannot fabricate room membership.
export function mountTransferPage(root: HTMLElement, initialView?: TransferView): () => void {
  if (root.dataset.controllerReady === 'true') return () => {};
  root.dataset.controllerReady = 'true';
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const sharedRoomCode = normalizeRoomCode(new URL(location.href).searchParams.get('room') ?? '');
  let view: TransferView = initialView ?? { screen: 'lobby', ...(sharedRoomCode ? { sharedRoomCode } : {}) };
  let pendingFiles: PendingFile[] = [];
  let dialog: HTMLDialogElement | null = null;
  let dialogLifetime: AbortController | null = null;
  let dialogTrigger: HTMLElement | null = null;
  let dragDepth = 0;
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let viewportFrame: number | null = null;
  let roomSession: RoomSession | null = null;
  let rtcSession: ReturnType<typeof createRtcSession> | null = null;
  let peerStates = new Map<string, ConnectionState>();
  const sentMessages = new Map<string, TextSend>();
  let operationGeneration = 0;
  const viewport = window.visualViewport;
  renderTransferView(root, view);
  function fitVisibleViewport(): void {
    if (signal.aborted) return;
    const zoomed = viewport && viewport.scale > 1.01;
    root.style.setProperty('--transfer-viewport-height', `${(!zoomed && viewport?.height) || window.innerHeight}px`);
    root.style.setProperty('--transfer-viewport-top', `${(!zoomed && viewport?.offsetTop) || 0}px`);
  }
  function scheduleViewportFit(): void {
    if (viewportFrame !== null) return;
    viewportFrame = requestAnimationFrame(() => { viewportFrame = null; fitVisibleViewport(); });
  }
  window.addEventListener('resize', scheduleViewportFit, { signal });
  viewport?.addEventListener('resize', scheduleViewportFit, { signal });
  viewport?.addEventListener('scroll', scheduleViewportFit, { signal });
  fitVisibleViewport();

  function clearFeedback(): void {
    if (feedbackTimer !== null) clearTimeout(feedbackTimer);
    feedbackTimer = null;
    const feedback = root.querySelector<HTMLElement>('[data-action-feedback]');
    if (feedback) { feedback.textContent = ''; feedback.hidden = true; }
  }
  function showActionFeedback(text: string): void {
    clearFeedback();
    const feedback = root.querySelector<HTMLElement>('[data-action-feedback]');
    if (!feedback) return;
    feedback.textContent = text;
    feedback.hidden = false;
    feedbackTimer = setTimeout(clearFeedback, 2800);
  }

  function closeDialog(): void {
    if (!dialog) return;
    dialogLifetime?.abort();
    dialogLifetime = null;
    dialog.close();
    dialog.remove();
    dialog = null;
    document.documentElement.classList.remove('rs-lock');
    dialogTrigger?.focus();
    dialogTrigger = null;
  }
  function openDialog(next: HTMLDialogElement, trigger: HTMLElement): void {
    closeDialog();
    dialog = next;
    dialogLifetime = new AbortController();
    dialogTrigger = trigger;
    root.append(dialog);
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); closeDialog(); }, { signal: dialogLifetime.signal });
    dialog.addEventListener('click', (event) => { if (event.target === dialog) closeDialog(); }, { signal: dialogLifetime.signal });
    document.documentElement.classList.add('rs-lock');
    dialog.showModal();
  }
  function changeView(next: TransferView): void {
    closeDialog();
    clearFeedback();
    pendingFiles = [];
    sentMessages.clear();
    view = next;
    renderTransferView(root, view);
    root.querySelector<HTMLElement>('#transfer-room-code, .transfer-primary')?.focus();
  }
  function showComposeNotice(text: string): void {
    const notice = root.querySelector<HTMLElement>('[data-compose-notice]');
    if (notice) notice.textContent = text;
  }
  function updateSendButton(): void {
    const slot = root.querySelector<HTMLElement>('[data-send-slot]');
    if (!slot) return;
    const canSend = pendingFiles.length || root.querySelector<HTMLTextAreaElement>('textarea')?.value.trim();
    if (canSend && !slot.firstChild) {
      slot.innerHTML = '<button class="transfer-button transfer-primary" type="button" data-action="send">发送</button>';
    } else if (!canSend) slot.replaceChildren();
  }
  function renderPendingFiles(): void {
    const list = root.querySelector<HTMLElement>('[data-pending-files]')!;
    list.replaceChildren();
    for (const [index, file] of pendingFiles.entries()) {
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = file.name;
      const size = document.createElement('span');
      size.className = 'transfer-meta';
      size.textContent = formatFileSize(file.size);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'transfer-icon-button';
      remove.dataset.removeFile = String(index);
      remove.setAttribute('aria-label', `移除 ${file.name}`);
      remove.textContent = '×';
      row.append(name, size, remove);
      list.append(row);
    }
    updateSendButton();
  }
  function selectFiles(files: FileList | File[]): void {
    // Preserve metadata behavior; no File/Blob contents, object URLs or permissions.
    pendingFiles.push(...Array.from(files, (file) => ({ name: file.name, size: file.size, type: file.type })));
    renderPendingFiles();
    const input = root.querySelector<HTMLInputElement>('input[type="file"]');
    if (input) input.value = '';
  }
  function stopRoom(): void {
    operationGeneration++;
    rtcSession?.dispose();
    rtcSession = null;
    peerStates.clear();
    roomSession?.dispose();
    roomSession = null;
  }
  function requestRoom(roomCode?: string): void {
    if (roomSession || signal.aborted) return;
    const generation = ++operationGeneration;
    const current = () => !signal.aborted && operationGeneration === generation;
    const memberViews = (members: RoomMember[]) => members.map(({ memberId, displayName }) => ({
      id: memberId, name: displayName, connection: peerStates.get(memberId) ?? 'joined' as ConnectionState,
    }));
    changeView({ screen: 'connecting' });
    roomSession = createRoomSession({
      joined: (room) => {
        if (!current()) return;
        changeView({ screen: 'chat', roomCode: room.roomCode, selfId: room.memberId,
          connection: 'joined', members: memberViews(room.members), messages: [] });
        rtcSession = createRtcSession(room.memberId, (id, payload) => current() && Boolean(roomSession?.sendSignal(id, payload)), {
          states: (states) => {
            if (!current() || view.screen !== 'chat') return;
            peerStates = states;
            const connected = Array.from(states.values()).filter((state) => state === 'connected').length;
            view.connection = !states.size ? 'joined' : connected === states.size ? 'connected' : connected ? 'partial'
              : Array.from(states.values()).every((state) => state === 'failed') ? 'failed'
                : Array.from(states.values()).some((state) => state === 'disconnected') ? 'disconnected' : 'joined';
            for (const member of view.members) member.connection = states.get(member.id) ?? 'joined';
            updateRoomMembers(root, view);
          },
          text: (message) => {
            if (!current() || view.screen !== 'chat') return;
            const member = view.members.find(({ id }) => id === message.senderId);
            if (!member) return;
            view.messages.push({ ...message, senderName: memberLabel(member, view.members) });
            renderMessages(root, view);
          },
          sent: (message) => {
            if (!current() || view.screen !== 'chat') return;
            const item = view.messages.find(({ id }) => id === message.id);
            if (!item) return;
            sentMessages.set(message.id, message);
            item.delivery = deliveryText(message, view);
            updateMessageDelivery(root, message.id, item.delivery);
          },
        });
        rtcSession.members(room.members);
      },
      members: (members) => {
        if (!current() || view.screen !== 'chat') return;
        view.members = memberViews(members);
        for (const message of view.messages) {
          const member = view.members.find(({ id }) => id === message.senderId);
          if (member) message.senderName = memberLabel(member, view.members);
        }
        rtcSession?.members(members);
        for (const message of view.messages) {
          const sent = sentMessages.get(message.id);
          if (!sent) continue;
          message.delivery = deliveryText(sent, view);
          updateMessageDelivery(root, message.id, message.delivery);
        }
        updateRoomMembers(root, view);
      },
      failed: (reason) => {
        if (!current()) return;
        rtcSession?.dispose();
        rtcSession = null;
        peerStates.clear();
        roomSession = null;
        changeView({ screen: 'error', reason });
      },
      signal: (data) => { if (current()) rtcSession?.receive(data); },
      signalFailed: (error) => { if (current()) rtcSession?.signalFailed(error); },
    }, roomCode);
  }
  function deliveryText(message: TextSend, chat: ChatView): string {
    const labels = { queued: '等待确认', confirmed: '已确认接收', unconfirmed: '未确认接收', unavailable: '未发送' };
    return message.recipients.map(({ memberId, status }) => {
      const member = chat.members.find(({ id }) => id === memberId);
      return `${member ? memberLabel(member, chat.members) : `ID ${memberId.slice(-8)}`}：${labels[status]}`;
    }).join('；');
  }
  function submitMessage(): void {
    const input = root.querySelector<HTMLTextAreaElement>('textarea');
    if (!input?.value.trim()) { if (pendingFiles.length) showComposeNotice('附件尚未发送'); return; }
    const result = rtcSession?.sendText(input.value);
    if (!result?.message || view.screen !== 'chat') {
      showComposeNotice(result?.error === 'too-long' ? '文字超过 8 KiB，请分段发送' : result?.error === 'busy'
        ? '等待中的消息较多，请稍后重试' : '暂时无法发送，请稍后重试');
      return;
    }
    sentMessages.set(result.message.id, result.message);
    view.messages.push({ id: result.message.id, senderId: view.selfId, senderName: '我', text: input.value,
      delivery: deliveryText(result.message, view) });
    renderMessages(root, view);
    input.value = '';
    input.style.height = 'auto';
    updateSendButton();
    showComposeNotice(pendingFiles.length ? '文字已提交，附件尚未发送；逐端结果见消息下方' : '逐端接收结果见消息下方');
  }
  async function copyText(text: string, button: HTMLButtonElement, share: boolean): Promise<void> {
    clearFeedback();
    dialog?.querySelector('[data-share-fallback]')?.remove();
    if (share) button.textContent = '分享';
    else button.title = '复制房间号';
    try {
      await navigator.clipboard.writeText(text);
      if (signal.aborted || !button.isConnected) return;
      if (share) button.textContent = '已复制';
      else {
        button.title = '已复制房间号';
        showActionFeedback('房间号已复制');
      }
    } catch {
      if (!signal.aborted && button.isConnected) {
        if (share && dialog?.classList.contains('transfer-menu')) {
          const fallback = document.createElement('div');
          fallback.dataset.shareFallback = '';
          fallback.className = 'transfer-share-fallback';
          const note = document.createElement('p');
          note.className = 'transfer-notice';
          note.setAttribute('role', 'status');
          note.textContent = '复制失败，请选择下方链接后使用系统复制';
          const link = document.createElement('input');
          link.type = 'text';
          link.readOnly = true;
          link.setAttribute('aria-label', '分享链接');
          link.value = text;
          fallback.append(note, link);
          dialog.append(fallback);
          link.focus();
          link.select();
          return;
        }
        if (!share && button.isConnected) {
          const range = document.createRange();
          range.selectNodeContents(button);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
        showActionFeedback('复制失败，请使用系统复制');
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

  root.addEventListener('submit', (event) => {
    const form = event.target;
    if (form instanceof HTMLFormElement && form.matches('[data-rename-form]')) {
      event.preventDefault();
      void submitRename(form);
      return;
    }
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-join-form]')) return;
    event.preventDefault();
    const code = form.querySelector<HTMLInputElement>('input')!;
    const normalized = normalizeRoomCode(code.value);
    code.setAttribute('aria-invalid', String(!normalized));
    if (!normalized) {
      root.querySelector('#transfer-room-notice')!.textContent = '请输入有效房间码：Room- 后接十二位数字';
      code.focus();
      return;
    }
    code.value = normalized;
    requestRoom(normalized);
  }, { signal });
  root.addEventListener('input', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === 'transfer-room-code') {
      target.removeAttribute('aria-invalid');
      root.querySelector('#transfer-room-notice')!.textContent = '';
      root.querySelector('.transfer-join')!.classList.toggle('is-ready', Boolean(normalizeRoomCode(target.value)));
    }
    if (target instanceof HTMLTextAreaElement) {
      target.style.height = 'auto';
      target.style.height = `${Math.min(112, target.scrollHeight)}px`;
      showComposeNotice('');
      updateSendButton();
    }
  }, { signal });
  root.addEventListener('change', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.type === 'file' && target.files) selectFiles(target.files);
    if (target instanceof HTMLSelectElement && target.matches('[data-language]')) {
      root.querySelectorAll<HTMLSelectElement>('[data-language]').forEach((select) => { select.value = target.value; });
      showComposeNotice(target.value === 'original' ? '' : '启用翻译后，文字将提交第三方；当前仍显示原文。');
    }
  }, { signal });
  root.addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLTextAreaElement && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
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
    if (!target) return;
    if (target.dataset.removeFile !== undefined) {
      pendingFiles.splice(Number(target.dataset.removeFile), 1);
      renderPendingFiles();
      return;
    }
    const action = target.dataset.action;
    if (action === 'create') requestRoom();
    if (action === 'join-shared' && sharedRoomCode) requestRoom(sharedRoomCode);
    if (action === 'back') {
      if (view.screen === 'error' && view.reason === 'expired') requestRoom();
      else { stopRoom(); changeView({ screen: 'lobby', ...(sharedRoomCode ? { sharedRoomCode } : {}) }); }
    }
    if (action === 'exit') { stopRoom(); changeView({ screen: 'lobby' }); }
    if (action === 'attach') root.querySelector<HTMLInputElement>('input[type="file"]')!.click();
    if (action === 'send') submitMessage();
    if (action === 'close-dialog') closeDialog();
    if (action === 'members' && view.screen === 'chat') openDialog(createMemberDialog(view), target);
    if (action === 'copy-code' && view.screen === 'chat') void copyText(view.roomCode, target, false);
    if (action === 'share' && view.screen === 'chat') {
      const link = new URL('/transfer/', location.origin);
      link.searchParams.set('room', view.roomCode);
      void copyText(link.href, target, true);
    }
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
      input.select();
    }
    if (action === 'cancel-rename') cancelRename(target.closest('form')!);
    if (action === 'more') {
      const menu = document.createElement('dialog');
      menu.className = 'transfer-dialog transfer-menu';
      menu.setAttribute('aria-label', '更多操作');
      menu.innerHTML = '<header><h2>更多</h2><button type="button" class="transfer-icon-button" aria-label="关闭菜单" data-action="close-dialog">×</button></header><button class="transfer-text-button" type="button" data-action="share">分享</button><label>翻译<select aria-label="翻译显示语言" data-language title="仅当前页面有效"><option value="original">原文</option><option value="en">EN</option><option value="zh">中</option></select></label><button class="transfer-text-button" type="button" data-action="exit">退出房间</button>';
      menu.querySelector('select')!.value = root.querySelector<HTMLSelectElement>('[data-language]')?.value ?? 'original';
      openDialog(menu, target);
    }
    if (action === 'latest') {
      const stream = root.querySelector<HTMLElement>('[data-message-stream]')!;
      stream.scrollTop = stream.scrollHeight;
      target.hidden = true;
    }
    if (action === 'cancel-file' || action === 'retry-file') showComposeNotice('暂时无法操作此传输');
    if (action === 'close-file') {
      if (view.screen !== 'chat') return;
      const id = target.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
      const message = view.messages.find((message) => message.id === id);
      if (!message) return;
      if (message.text) delete message.file;
      else view.messages = view.messages.filter((message) => message.id !== id);
      renderMessages(root, view);
    }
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
  root.addEventListener('scroll', (event) => {
    if (!(event.target instanceof HTMLElement) || !event.target.matches('[data-message-stream]')) return;
    const stream = event.target;
    root.querySelector<HTMLButtonElement>('[data-action="latest"]')!.hidden = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48;
  }, { signal, capture: true });

  return () => {
    stopRoom();
    lifetime.abort();
    clearFeedback();
    if (viewportFrame !== null) cancelAnimationFrame(viewportFrame);
    root.style.removeProperty('--transfer-viewport-height');
    root.style.removeProperty('--transfer-viewport-top');
    closeDialog();
    pendingFiles = [];
    sentMessages.clear();
    view = { screen: 'lobby' };
    root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea').forEach((input) => { input.value = ''; });
    root.replaceChildren();
    root.dataset.screen = 'lobby';
    delete root.dataset.controllerReady;
  };
}
