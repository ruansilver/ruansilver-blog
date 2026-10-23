import { createMemberDialog, formatFileSize, renderTransferView, type ChatView, type TransferView } from './transfer-view';

// Provisional UI syntax; S018 must align this with the confirmed service contract.
export function normalizeRoomCode(value: string): string | null {
  const suffix = value.trim().replace(/^room-/i, '');
  return /^[a-zA-Z0-9]+$/.test(suffix) ? `Room-${suffix}` : null;
}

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
  renderTransferView(root, view);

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
    pendingFiles = [];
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
  function requestRoom(): void {
    // S017 is a gateway probe, not a room service. Do not invoke it as create/join.
    changeView({ screen: 'error', reason: 'unavailable' });
  }
  function submitMessage(): void {
    // UI layout cannot confer a working transport; leave the draft intact on failure.
    if (pendingFiles.length || root.querySelector<HTMLTextAreaElement>('textarea')?.value.trim()) {
      showComposeNotice('暂时无法发送，请稍后重试');
    }
  }
  async function copyText(text: string, button: HTMLButtonElement, share: boolean): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      if (signal.aborted || !button.isConnected) return;
      if (share) button.textContent = '已复制';
      else button.title = '已复制房间码';
    } catch {
      if (!signal.aborted) showComposeNotice('复制失败，请选择房间码后使用系统复制');
    }
  }

  root.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-join-form]')) return;
    event.preventDefault();
    const code = form.querySelector<HTMLInputElement>('input')!;
    const normalized = normalizeRoomCode(code.value);
    code.setAttribute('aria-invalid', String(!normalized));
    if (!normalized) {
      root.querySelector('#transfer-room-notice')!.textContent = '请输入有效房间码：Room- 后接字母或数字';
      code.focus();
      return;
    }
    code.value = normalized;
    requestRoom();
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
    if (event.target instanceof HTMLInputElement && event.target.matches('[data-rename-input]') && event.key === 'Enter') {
      event.preventDefault();
      const note = document.createElement('p');
      note.className = 'transfer-notice';
      note.setAttribute('role', 'status');
      note.textContent = '暂时无法修改昵称';
      event.target.parentElement?.querySelector('[role="status"]')?.remove();
      event.target.parentElement?.append(note);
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
    if (action === 'create' || action === 'join-shared') requestRoom();
    if (action === 'back') {
      if (view.screen === 'error' && view.reason === 'expired') requestRoom();
      else changeView({ screen: 'lobby', ...(sharedRoomCode ? { sharedRoomCode } : {}) });
    }
    if (action === 'exit') changeView({ screen: 'lobby' });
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
      const input = document.createElement('input');
      input.type = 'text';
      input.dataset.renameInput = '';
      input.setAttribute('aria-label', '我的昵称');
      input.value = view.members.find(({ id }) => id === (view as ChatView).selfId)?.name ?? '';
      target.replaceWith(input);
      input.focus();
      input.select();
    }
    if (action === 'more') {
      const menu = document.createElement('dialog');
      menu.className = 'transfer-dialog transfer-menu';
      menu.setAttribute('aria-label', '更多操作');
      menu.innerHTML = '<header><h2>更多</h2><button type="button" class="transfer-icon-button" aria-label="关闭菜单" data-action="close-dialog">×</button></header><button class="transfer-text-button" type="button" data-action="share">分享</button><label>显示语言<select aria-label="翻译显示语言" data-language title="仅当前页面有效"><option value="original">原文</option><option value="en">EN</option><option value="zh">中</option></select></label><button class="transfer-text-button" type="button" data-action="exit">退出</button>';
      menu.querySelector('select')!.value = root.querySelector<HTMLSelectElement>('[data-language]')?.value ?? 'original';
      openDialog(menu, target);
    }
    if (action === 'latest') {
      const stream = root.querySelector<HTMLElement>('[data-message-stream]')!;
      stream.scrollTop = stream.scrollHeight;
      target.hidden = true;
    }
    if (action === 'cancel-file' || action === 'retry-file') showComposeNotice('暂时无法操作此传输');
    if (action === 'close-file') target.closest('[data-message-id]')?.remove();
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
    lifetime.abort();
    closeDialog();
    pendingFiles = [];
    root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea').forEach((input) => { input.value = ''; });
    root.replaceChildren();
    root.dataset.screen = 'lobby';
    delete root.dataset.controllerReady;
  };
}
