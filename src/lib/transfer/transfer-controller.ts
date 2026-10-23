import { renderConnectionState } from './connection-view';

// Provisional input syntax, not a server contract. S003 must align it with real room codes.
function normalizeRoomCode(value: string): string | null {
  const suffix = value.trim().replace(/^room-/i, '');
  return /^[a-zA-Z0-9]+$/.test(suffix) ? `Room-${suffix}` : null;
}

export function mountTransferPage(root: HTMLElement): () => void {
  if (root.dataset.controllerReady === 'true') return () => {};
  root.dataset.controllerReady = 'true';
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const form = root.querySelector<HTMLFormElement>('[data-join-form]')!;
  const code = root.querySelector<HTMLInputElement>('#transfer-room-code')!;
  const notice = root.querySelector<HTMLElement>('[data-room-notice]')!;
  const files = root.querySelector<HTMLInputElement>('#transfer-files')!;
  const fileList = root.querySelector<HTMLUListElement>('[data-file-list]')!;
  const dropzone = root.querySelector<HTMLElement>('[data-dropzone]')!;
  const fileNotice = root.querySelector<HTMLElement>('[data-file-notice]')!;
  const language = root.querySelector<HTMLSelectElement>('#transfer-language')!;
  const languageNotice = root.querySelector<HTMLElement>('[data-language-notice]')!;
  const paste = root.querySelector<HTMLButtonElement>('[data-paste-code]')!;
  renderConnectionState(root, 'disconnected');

  const unavailable = () => {
    notice.textContent = '房间服务尚未就绪，暂时无法创建或加入。未取得房间号或成员身份，请稍后再试。';
  };
  root.querySelector('[data-create-room]')!.addEventListener('click', unavailable, { signal });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const normalized = normalizeRoomCode(code.value);
    code.setAttribute('aria-invalid', String(!normalized));
    if (!normalized) {
      notice.textContent = '请输入房间码：Room- 后接字母或数字，也可以直接粘贴码部分。';
      code.focus();
      return;
    }
    code.value = normalized;
    unavailable();
  }, { signal });
  code.addEventListener('input', () => {
    code.removeAttribute('aria-invalid');
    notice.textContent = '';
  }, { signal });
  // Native paste remains available if clipboard permission is unavailable.
  paste.addEventListener('click', async () => {
    code.focus();
    if (!navigator.clipboard?.readText) {
      notice.textContent = '请在房间码输入框中使用系统粘贴。';
      return;
    }
    paste.disabled = true;
    try {
      const value = await navigator.clipboard.readText();
      if (signal.aborted) return;
      code.value = value.trim();
      code.removeAttribute('aria-invalid');
      notice.textContent = '已粘贴，请核对房间码后加入。';
    } catch {
      if (!signal.aborted) notice.textContent = '无法读取剪贴板，请在输入框中使用系统粘贴。';
    } finally {
      if (!signal.aborted) paste.disabled = false;
    }
  }, { signal });

  function showFiles(selected: FileList | null): void {
    fileList.replaceChildren();
    for (const file of Array.from(selected ?? [])) {
      const row = document.createElement('li');
      const name = document.createElement('strong');
      name.textContent = file.name;
      const metadata = document.createElement('span');
      metadata.textContent = `${file.size.toLocaleString()} 字节 · ${file.type || '未知类型'} · 仅本地待选`;
      row.append(name, metadata);
      fileList.append(row);
    }
    fileNotice.textContent = fileList.childElementCount
      ? '已显示文件信息，尚未发送。连接可用后才能传输；当前不读取或上传文件内容。'
      : '选择或拖入文件查看信息；当前未连接，不能发送。';
    // Keep metadata only; release File objects without reading their contents.
    files.value = '';
  }
  files.addEventListener('change', () => showFiles(files.files), { signal });
  root.querySelector('[data-clear-files]')!.addEventListener('click', () => showFiles(null), { signal });
  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    dropzone.classList.add('is-dragging');
  }, { signal });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragging'), { signal });
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-dragging');
    showFiles(event.dataTransfer?.files ?? null);
  }, { signal });
  language.addEventListener('change', () => {
    languageNotice.textContent = language.value === 'original'
      ? '显示收到的原文。此选择仅在当前页面有效。'
      : '仅设置本端接收文字的显示语言。翻译服务尚未就绪，当前仍显示原文；发送原文和文件名不变。';
  }, { signal });

  const secure = window.isSecureContext;
  const savePicker = secure && 'showSaveFilePicker' in window;
  const writable = secure && typeof (window as any).FileSystemFileHandle?.prototype?.createWritable === 'function';
  const opfs = secure && typeof navigator.storage?.getDirectory === 'function';
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const platform = ios ? 'iOS / iPadOS' : /Android/.test(navigator.userAgent) ? 'Android' : '桌面或其他设备';
  const capabilities: Record<string, string> = {
    context: secure ? '安全上下文' : '非安全上下文，保存能力受限',
    platform,
    picker: savePicker ? '检测到保存选择器，使用时仍需授权' : '未检测到保存选择器',
    writable: writable ? '检测到流式写入 API，尚未验证实际保存' : '未检测到流式写入 API',
    opfs: opfs ? '可用私有暂存 API；不等于用户已保存文件' : '未检测到私有暂存 API',
  };
  for (const [key, text] of Object.entries(capabilities)) {
    root.querySelector<HTMLElement>(`[data-capability="${key}"]`)!.textContent = text;
  }

  return () => {
    lifetime.abort();
    form.reset();
    files.value = '';
    fileList.replaceChildren();
    root.querySelector<HTMLTextAreaElement>('#transfer-message')!.value = '';
    language.value = 'original';
    languageNotice.textContent = '显示收到的原文。此选择仅在当前页面有效。';
    fileNotice.textContent = '选择或拖入文件查看信息；当前未连接，不能发送。';
    notice.textContent = '';
    paste.disabled = false;
    dropzone.classList.remove('is-dragging');
    delete root.dataset.controllerReady;
  };
}
