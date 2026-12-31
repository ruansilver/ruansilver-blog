import { captureMessageScroll, restoreMessageScroll } from './message-scroll';
import { memberConnectionLabel, renderConnectionState, type ConnectionPath, type ConnectionState } from './connection-view';
import type { TranslationDisplay, TranslationTarget } from './translation-client';
import type { TextMessageReceipt } from './text-receipts';
import { renderTextReceipt } from './text-receipt-view';
import { renderMessageMarkdown } from './message-markdown';
import { hasMessageContent } from './message-markdown-parser.mjs';

// UI presentation inputs. The controller maps confirmed room membership here;
// message/file transport remains separate from isolated presentation fixtures.
export interface MemberView { id: string; name: string; connection: ConnectionState; path?: ConnectionPath; }
export interface FileActionView {
  action: 'accept-file' | 'decline-file' | 'cancel-file' | 'retry-file' | 'redownload-file' | 'close-file';
  label: string; text: string; disabled?: boolean;
}
export interface FileView {
  name: string; size: number; progress: number;
  mediaType?: string; writtenBytes?: number; totalBytes?: number; speedBytesPerSecond?: number; path?: ConnectionPath | 'mixed';
  // complete is retained for older isolated display fixtures; transport uses delivered.
  phase: 'waiting' | 'offered' | 'opening' | 'transferring' | 'waiting-delivered' | 'delivering' | 'delivered' | 'rejected' | 'failed' | 'complete' | 'cancelled'
    | 'notifying' | 'available' | 'declined' | 'queued' | 'ready' | 'withdrawing' | 'unavailable' | 'partial';
  // Explicit presentation separates catalog notification from content activity.
  status?: string; active?: boolean; actions?: FileActionView[];
  memberId?: string; transferId?: string; direction?: 'send' | 'receive';
  sourceId?: string; sourceGeneration?: string; sourceSlot?: number; sourceRevision?: number;
  sourceSequence?: number; intentId?: string;
  requestId?: string | null; requestSequence?: number | null; requestGeneration?: string | null;
  retryable?: boolean; cleanup?: 'pending' | 'failed';
  requestable?: boolean; sourceUnavailable?: boolean; requestHint?: string;
  receivers?: { id?: string; transferId?: string; name: string; progress: number; complete: boolean;
    phase?: string; status?: string; actions?: FileActionView[]; cleanup?: 'none' | 'pending' | 'complete' | 'failed'; hint?: string;
    writtenBytes?: number; speedBytesPerSecond?: number; path?: ConnectionPath }[];
  saveWarning?: string;
}
export interface MessageView { id: string; senderId: string; senderName: string; text?: string; file?: FileView; delivery?: string; textReceipt?: TextMessageReceipt; translation?: TranslationDisplay; translationTarget?: TranslationTarget; displayedAtMs?: number; system?: 'joined' | 'left'; }
export interface ChatView {
  screen: 'chat'; roomCode: string; selfId: string; connection: ConnectionState;
  members: MemberView[]; messages: MessageView[];
}
type RoomEntry = { roomCode?: string; sharedRoomCode?: string; notice?: string };
export type TransferView = (({ screen: 'lobby' } | { screen: 'connecting' }
  | { screen: 'error'; reason: 'full' | 'expired' | 'unauthorized' | 'unavailable' }) & RoomEntry) | ChatView;

export const lobbyMarkup = `<div class="transfer-entry"><section class="transfer-lobby" aria-label="加入房间">
  ${['tl', 'tr', 'bl', 'br'].map((corner) => `<span class="transfer-lobby-corner ${corner}" aria-hidden="true"></span>`).join('')}
  <header><h1>TRANSFER</h1><p>把文字和文件，带到另一端。</p></header>
  <button class="transfer-button transfer-primary" type="button" data-action="create">创建房间</button>
  <div class="transfer-divider"><span>或</span></div>
  <form data-join-form novalidate>
    <label for="transfer-room-code">房间码</label>
    <div class="transfer-code-entry">
      <input id="transfer-room-code" aria-label="房间码" aria-describedby="transfer-code-help transfer-room-notice" name="room" type="text" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" />
      <div class="transfer-code-slots" aria-hidden="true">${Array.from({ length: 6 }, () => '<span data-code-slot></span>').join('')}</div>
    </div>
  <div class="transfer-entry-status"><p id="transfer-room-notice" data-connection-label class="transfer-notice" role="status" aria-live="polite" aria-atomic="true"></p><button class="transfer-text-button" type="button" data-action="back" hidden>取消</button></div>
    <div class="transfer-code-tools"><p id="transfer-code-help">输满六位自动加入</p><button class="transfer-text-button" type="button" data-action="room-keyboard" aria-expanded="false" aria-controls="transfer-code-keypad">屏幕键盘</button></div>
    <div id="transfer-code-keypad" class="transfer-code-keypad" hidden role="group" aria-label="房间码数字键盘">
      ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((digit) => `<button class="transfer-button" type="button" data-room-digit="${digit}" aria-label="数字 ${digit}">${digit}</button>`).join('')}
      <button class="transfer-button transfer-code-edit" type="button" data-action="room-clear" aria-label="清空房间码"><span aria-hidden="true">×</span></button>
      <button class="transfer-button" type="button" data-room-digit="0" aria-label="数字 0">0</button>
      <button class="transfer-button transfer-code-edit" type="button" data-action="room-delete" aria-label="删除房间码数字"><span aria-hidden="true">⌫</span></button>
    </div>
    <span class="transfer-visually-hidden" data-room-code-status role="status" aria-live="polite" aria-atomic="true"></span>
  </form>
</section><div class="transfer-lobby-notes"><p>最多6人同时在线。</p><p>不保存聊天记录。</p></div></div>`;

export function formatFileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const unit = Math.min(4, Math.floor(Math.log10(bytes) / 3));
  return `${Number((bytes / 1000 ** unit).toFixed(1))} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
}

export function memberLabel(member: MemberView, members: MemberView[]): string {
  return members.filter(({ name }) => name === member.name).length > 1
    ? `${member.name} · ${member.id.slice(-4)}` : member.name;
}

export function renderLanguageSegments(className = ''): string {
  return `<div class="transfer-language-segments ${className}" role="group" aria-label="翻译显示语言">${[
    ['original', '原文'], ['en', 'EN'], ['zh', '中'],
  ].map(([language, label]) => `<button class="transfer-text-button" type="button" data-language="${language}" aria-pressed="${language === 'original'}">${label}</button>`).join('')}</div>`;
}

function updateMemberAvatar(avatar: HTMLElement, name: string): void {
  setText(avatar, Array.from(name.trim())[0]?.toLocaleUpperCase() ?? '?');
  let hash = 0;
  for (const character of name) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0;
  const color = `oklch(0.72 0.09 ${hash % 360})`;
  if (avatar.style.backgroundColor !== color) avatar.style.backgroundColor = color;
}

function updateMemberPresence(root: HTMLElement, chat: ChatView): void {
  const presence = root.querySelector<HTMLElement>('[data-action="members"]')!;
  setText(presence.querySelector('[data-member-count]')!, `${chat.members.length}/6`);
  const label = `成员，${chat.members.length}/6`;
  if (presence.getAttribute('aria-label') !== label) presence.setAttribute('aria-label', label);
  const avatars = presence.querySelector<HTMLElement>('.transfer-member-avatars')!;
  const existing = new Map(Array.from(avatars.children, (item) => [(item as HTMLElement).dataset.memberAvatar, item]));
  for (const [index, member] of chat.members.slice(0, 3).entries()) {
    let avatar = existing.get(member.id) as HTMLElement | undefined;
    if (!avatar) {
      avatar = document.createElement('span');
      avatar.className = 'transfer-member-avatar';
      avatar.dataset.memberAvatar = member.id;
    }
    updateMemberAvatar(avatar, member.name);
    if (avatars.children[index] !== avatar) avatars.insertBefore(avatar, avatars.children[index] ?? null);
    existing.delete(member.id);
  }
  for (const avatar of existing.values()) avatar.remove();
}

function setText(node: Element, text: string): void {
  if (node.textContent === text) return;
  if (node.childNodes.length === 1 && node.firstChild?.nodeType === Node.TEXT_NODE) node.firstChild.nodeValue = text;
  else node.textContent = text;
}

const filePathLabels = { direct: '直连', relay: '中继', unknown: '路径未知', mixed: '混合路径' };

function fileType(name: string, mediaType = ''): string {
  const extension = name.split('.').pop()?.toLocaleLowerCase() ?? '';
  if (mediaType.startsWith('image/') || /^(avif|bmp|gif|heic|jpeg|jpg|png|svg|webp)$/.test(extension)) return 'image';
  if (mediaType.startsWith('video/') || /^(avi|mkv|mov|mp4|webm)$/.test(extension)) return 'video';
  if (mediaType.startsWith('audio/') || /^(aac|flac|m4a|mp3|ogg|wav)$/.test(extension)) return 'audio';
  if (/^(7z|bz2|gz|rar|tar|tgz|zip)$/.test(extension) || /(?:zip|compressed|archive)/.test(mediaType)) return 'archive';
  if (/^(c|cpp|css|go|h|html|java|js|json|md|mjs|py|rs|sh|sql|toml|ts|tsx|xml|yaml|yml)$/.test(extension)) return 'code';
  if (mediaType.startsWith('text/') || /^(csv|doc|docx|odt|pdf|ppt|pptx|rtf|txt|xls|xlsx)$/.test(extension)) return 'document';
  return 'file';
}

function fileBytes(writtenBytes: number | undefined, size: number): string {
  return Number.isFinite(writtenBytes) ? formatFileSize(Math.max(0, writtenBytes!)) + ' / ' + formatFileSize(size) : formatFileSize(size);
}

function fileProgressLabel(percent: number): string {
  if (!Number.isFinite(percent)) return '等待进度';
  if (percent >= 100) return '100%';
  return `${Math.min(99, Math.max(0, Math.round(percent)))}%`;
}

function fileSpeed(speedBytesPerSecond: number | undefined, phase?: string): string {
  return phase === 'transferring' && Number.isFinite(speedBytesPerSecond) && speedBytesPerSecond! >= 0
    ? formatFileSize(Math.round(speedBytesPerSecond!)) + ' /s' : '';
}

function createFileContent(): HTMLElement {
  const content = document.createElement('div');
  content.className = 'transfer-file-content';
  content.dataset.fileContent = '';
  content.innerHTML = `<div class="transfer-file-line"><span class="transfer-file-type" data-file-icon data-file-type aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5"/><path data-file-type-detail/></svg></span><div class="transfer-file-identity"><strong data-file-name><span data-file-name-start></span><span data-file-name-end><span></span></span></strong><div class="transfer-file-facts"><span class="transfer-meta" data-file-size></span><span data-file-bytes></span><span data-file-path></span><span data-file-speed></span><span data-file-recipient>发给 <bdi data-file-peer></bdi></span><span class="transfer-file-phase" data-file-status></span></div></div>
    <div class="transfer-file-meter"><progress max="100"></progress><span class="transfer-meta" data-file-percent></span></div>
    <div class="transfer-file-actions"></div></div>
    <p class="transfer-file-hint" data-file-hint></p>`;
  const actions = content.querySelector('.transfer-file-actions')!;
  for (const [action, label, text] of [
    ['accept-file', '接收文件', '接收'], ['reject-file', '拒绝文件', '拒绝'], ['cancel-file', '取消传输', '×'],
    ['retry-file', '重试文件', '重试'], ['redownload-file', '再次下载文件', '再次下载'], ['close-file', '关闭文件', '×'],
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = ['accept-file', 'reject-file', 'redownload-file', 'retry-file'].includes(action) ? 'transfer-text-button' : 'transfer-icon-button';
    button.dataset.action = action;
    button.setAttribute('aria-label', label);
    button.textContent = text;
    actions.append(button);
  }
  return content;
}

function updateFileActions(container: Element, actions: FileActionView[], memberId?: string): void {
  const existing = new Map(Array.from(container.querySelectorAll<HTMLButtonElement>('[data-action]'), button => [button.dataset.action, button]));
  for (const [index, action] of actions.entries()) {
    let button = existing.get(action.action);
    if (!button) { button = document.createElement('button'); button.type = 'button'; button.dataset.action = action.action; }
    button.hidden = false; button.disabled = Boolean(action.disabled);
    button.className = action.action === 'close-file' ? 'transfer-icon-button' : 'transfer-text-button';
    button.setAttribute('aria-label', action.label); button.title = action.label; setText(button, action.text);
    if (memberId) button.dataset.memberId = memberId; else delete button.dataset.memberId;
    if (container.children[index] !== button) container.insertBefore(button, container.children[index] ?? null);
    existing.delete(action.action);
  }
  // Retain hidden buttons so rapid progress updates preserve DOM identity.
  for (const button of existing.values()) button.hidden = true;
}

function updateFileRow(row: HTMLElement, file: FileView): void {
  const focused = row.contains(document.activeElement) ? document.activeElement : null;
  const focusedTarget = focused?.closest<HTMLElement>('[data-receiver-id]')?.dataset.receiverId;
  row.classList.add('transfer-file-message');
  row.dataset.filePhase = file.phase;
  if (file.actions) row.dataset.filePresentation = 'catalog'; else delete row.dataset.filePresentation;
  for (const key of ['memberId', 'transferId', 'direction'] as const) {
    if (file[key]) row.dataset[key] = file[key]; else delete row.dataset[key];
  }
  let content = row.querySelector<HTMLElement>('[data-file-content]');
  if (!content) { content = createFileContent(); row.append(content); }
  const name = content.querySelector('strong')!;
  const characters = Array.from(file.name), suffixLength = characters.length > 24 ? 12 : 0;
  setText(name.querySelector('[data-file-name-start]')!, characters.slice(0, suffixLength ? -suffixLength : undefined).join(''));
  const suffix = name.querySelector<HTMLElement>('[data-file-name-end]')!;
  setText(suffix.firstElementChild!, suffixLength ? characters.slice(-suffixLength).join('') : ''); suffix.hidden = !suffixLength;
  name.title = file.name; name.setAttribute('aria-label', file.name);
  const type = fileType(file.name, file.mediaType);
  const icon = content.querySelector<HTMLElement>('[data-file-type]')!; icon.dataset.fileType = type;
  const detail = icon.querySelector('[data-file-type-detail]')!;
  const iconPaths: Record<string, string> = { image: 'M8 17l3-4 2 2 2-2 2 4zM9 10h.01', video: 'M8 11l6 4-6 3z',
    audio: 'M13 10v7M13 10l3 1M13 17c0 1-3 2-3 0s3-1 3 0', archive: 'M11 10h2M11 13h2M11 16h2M11 19h2',
    code: 'M10 12l-2 3 2 3M14 12l2 3-2 3', document: 'M8 12h8M8 15h8M8 18h5', file: 'M8 15h8' };
  if (detail.getAttribute('d') !== iconPaths[type]) detail.setAttribute('d', iconPaths[type]);
  const size = content.querySelector<HTMLElement>('[data-file-size]')!;
  const aggregate = file.totalBytes !== undefined && file.totalBytes > file.size;
  size.hidden = Number.isFinite(file.writtenBytes) && !aggregate; setText(size, formatFileSize(file.size));
  const bytes = content.querySelector<HTMLElement>('[data-file-bytes]')!;
  bytes.hidden = !Number.isFinite(file.writtenBytes);
  setText(bytes, (aggregate ? '合计 ' : '') + fileBytes(file.writtenBytes, file.totalBytes ?? file.size));
  const path = content.querySelector<HTMLElement>('[data-file-path]')!;
  path.hidden = !file.path; setText(path, file.path ? filePathLabels[file.path] : '');
  const speed = content.querySelector<HTMLElement>('[data-file-speed]')!;
  const speedText = fileSpeed(file.speedBytesPerSecond, file.phase);
  speed.hidden = !speedText; setText(speed, speedText);
  const progress = content.querySelector('progress')!;
  if (Number.isFinite(file.progress)) progress.value = Math.max(0, Math.min(100, file.progress));
  else progress.removeAttribute('value');
  progress.setAttribute('aria-label', `${file.name}传输进度`);
  setText(content.querySelector('[data-file-percent]')!, fileProgressLabel(file.progress));
  content.querySelector<HTMLElement>('.transfer-file-meter')!.hidden = file.phase !== 'transferring';
  const receivers = file.receivers ?? [];
  const single = file.direction !== 'receive' && receivers.length === 1 ? receivers[0] : undefined;
  content.querySelector<HTMLElement>('[data-file-recipient]')!.hidden = !single;
  setText(content.querySelector('[data-file-peer]')!, single?.name ?? '');
  const status = content.querySelector<HTMLElement>('[data-file-status]')!;
  status.hidden = file.status === undefined && (file.phase === 'transferring' || file.phase === 'delivered');
  setText(status, file.status ?? { waiting: '等待原发送者响应', offered: file.direction === 'send' ? '等待对方接收' : '等待接收', opening: '正在准备下载',
    transferring: '传输中', 'waiting-delivered': '等待对端接收确认', delivering: '正在交给浏览器',
    delivered: '', complete: '已完成', rejected: '已拒绝', failed: '传输失败', cancelled: '已取消',
    notifying: '正在通知', available: '等待选择接收', declined: '暂不接收', queued: '已选择，正在排队', ready: '可以下载，点击继续',
    withdrawing: '正在撤回通知', unavailable: '文件不可用', partial: '各接收方状态不同' }[file.phase]);
  const active = file.active ?? ['waiting', 'offered', 'opening', 'transferring', 'waiting-delivered', 'delivering'].includes(file.phase);
  const receiveOffer = file.phase === 'offered' && file.direction === 'receive';
  if (file.actions) updateFileActions(content.querySelector('.transfer-file-actions')!, file.actions);
  else for (const button of content.querySelectorAll<HTMLButtonElement>('.transfer-file-actions [data-action]')) {
    const action = button.dataset.action;
    button.hidden = action === 'decline-file' ? true : action === 'accept-file' || action === 'reject-file' ? !receiveOffer
      : action === 'cancel-file' ? !active || receiveOffer
        : action === 'retry-file' ? !((file.direction === 'send' ? file.retryable : file.requestable) && ['failed', 'cancelled', 'rejected'].includes(file.phase))
          : action === 'redownload-file' ? !(file.direction === 'receive' && file.phase === 'delivered' && file.requestable)
            : active;
    button.disabled = Boolean(file.cleanup) && action !== 'close-file';
  }
  const hint = content.querySelector<HTMLElement>('[data-file-hint]')!;
  const waiting = file.phase === 'queued' || file.phase === 'ready';
  const activityHint = waiting ? (file.requestHint ? '' : '等待下载期间请保持此页面打开。')
    : active && !receiveOffer ? '传输中请保持此页面打开并保持前台，锁屏或休眠可能中断传输。' : '';
  const cleanup = file.cleanup ?? single?.cleanup;
  const notes = [...new Set([activityHint,
    cleanup === 'pending' ? '正在清理传输资源' : cleanup === 'failed' ? '传输资源清理失败，请退出房间后重试' : '',
    file.saveWarning ?? single?.hint ?? '', file.requestHint ?? ''].filter(Boolean))];
  hint.hidden = !notes.length;
  setText(hint, notes.join('；'));
  let details = content.querySelector<HTMLDetailsElement>('details');
  if (receivers.length < 2) {
    details?.remove();
    details = null;
  } else if (!details) {
    details = document.createElement('details'); details.className = 'transfer-receivers';
    details.append(document.createElement('summary')); content.insertBefore(details, hint);
  }
  if (details) {
    setText(details.querySelector('summary')!, '接收详情');
    const existing = new Map(Array.from(details.querySelectorAll<HTMLElement>('[data-receiver-id]'), (item) => [item.dataset.receiverId, item]));
    for (const [index, receiver] of receivers.entries()) {
      // Legacy fixtures lack IDs; their stable position is unrelated to names.
      const id = receiver.id ?? `fixture-${index}`;
      let item = existing.get(id);
      if (!item) {
        item = document.createElement('div'); item.className = 'transfer-receiver'; item.dataset.receiverId = id;
        item.innerHTML = '<span></span><span class="transfer-meta"></span><div class="transfer-receiver-facts"><span data-receiver-bytes></span><span data-receiver-path></span><span data-receiver-speed></span></div><progress max="100"></progress><p data-receiver-hint></p>';
      }
      setText(item.firstElementChild!, receiver.name);
      if (receiver.transferId) item.dataset.transferId = receiver.transferId; else delete item.dataset.transferId;
      const state = receiver.phase && ({ queued: '等待发送', unavailable: '未发送', offered: '等待接收', opening: '正在准备下载',
        transferring: fileProgressLabel(receiver.progress), 'waiting-delivered': '等待接收确认', delivering: '正在交给浏览器',
        delivered: '', rejected: '已拒绝', cancelled: '已取消', failed: '传输失败' } as Record<string, string>)[receiver.phase];
      setText(item.querySelector('.transfer-meta')!, (receiver.status ?? state ?? (receiver.complete ? '' : fileProgressLabel(receiver.progress)))
        + (receiver.cleanup === 'pending' ? ' · 正在清理' : receiver.cleanup === 'failed' ? ' · 清理失败' : ''));
      const receiverBytes = item.querySelector<HTMLElement>('[data-receiver-bytes]')!;
      receiverBytes.hidden = !Number.isFinite(receiver.writtenBytes);
      setText(receiverBytes, fileBytes(receiver.writtenBytes, file.size));
      const receiverPath = item.querySelector<HTMLElement>('[data-receiver-path]')!;
      receiverPath.hidden = !receiver.path; setText(receiverPath, receiver.path ? filePathLabels[receiver.path] : '');
      const receiverSpeed = item.querySelector<HTMLElement>('[data-receiver-speed]')!;
      const receiverSpeedText = fileSpeed(receiver.speedBytesPerSecond, receiver.phase);
      receiverSpeed.hidden = !receiverSpeedText; setText(receiverSpeed, receiverSpeedText);
      item.querySelector<HTMLElement>('.transfer-receiver-facts')!.hidden = receiverBytes.hidden && receiverPath.hidden && receiverSpeed.hidden;
      const meter = item.querySelector('progress')!;
      meter.hidden = receiver.actions !== undefined && receiver.phase !== 'transferring';
      if (receiver.complete) meter.value = 100;
      else if (Number.isFinite(receiver.progress)) meter.value = Math.max(0, Math.min(100, receiver.progress));
      else meter.removeAttribute('value');
      meter.setAttribute('aria-label', `${receiver.name}接收进度`);
      const receiverHint = item.querySelector<HTMLElement>('[data-receiver-hint]')!;
      const receiverNotes = [receiver.hint, receiver.cleanup === 'failed' ? '本机传输资源清理失败，请退出房间后重试' : ''].filter(Boolean);
      receiverHint.hidden = !receiverNotes.length;
      setText(receiverHint, receiverNotes.join('；'));
      let actions = item.querySelector<HTMLElement>('.transfer-receiver-actions');
      if (receiver.actions && !actions) {
        actions = document.createElement('div'); actions.className = 'transfer-receiver-actions'; item.append(actions);
      }
      if (actions) { actions.hidden = !receiver.actions?.length; updateFileActions(actions, receiver.actions ?? [], id); }
      if (details.children[index + 1] !== item) details.insertBefore(item, details.children[index + 1] ?? null);
      existing.delete(id);
    }
    for (const item of existing.values()) item.remove();
  }
  // Reordering a retained action button can blur it even while it stays usable.
  if (focused instanceof HTMLElement && focused.isConnected && !focused.closest('[hidden]')
    && !focused.matches(':disabled') && document.activeElement !== focused) focused.focus({ preventScroll: true });
  if (focused && (!focused.isConnected || (focused instanceof HTMLButtonElement && (focused.hidden || focused.disabled)))) {
    const usable = (button: HTMLButtonElement) => !button.hidden && !button.disabled && !button.closest('[hidden]');
    const target = Array.from(content.querySelectorAll<HTMLElement>('[data-receiver-id]')).find(item => item.dataset.receiverId === focusedTarget);
    const next = (target && Array.from(target.querySelectorAll<HTMLButtonElement>('[data-action]')).find(usable))
      || Array.from(content.querySelectorAll<HTMLButtonElement>('.transfer-file-actions [data-action]')).find(usable);
    if (next) next.focus({ preventScroll: true });
    else { row.tabIndex = -1; row.focus({ preventScroll: true }); }
  }
}

function updateMessageHeader(row: HTMLElement, message: MessageView, chat: ChatView, groupStart: boolean): void {
  const own = message.senderId === chat.selfId;
  row.classList.toggle('is-own', own);
  row.dataset.groupStart = String(groupStart);
  let header = row.querySelector<HTMLElement>('.transfer-message-header');
  if (!header) {
    header = document.createElement('div'); header.className = 'transfer-message-header';
    const sender = document.createElement('span'); sender.className = 'transfer-sender';
    const time = document.createElement('time'); time.className = 'transfer-message-time';
    header.append(sender, time); row.prepend(header);
    const avatar = document.createElement('span'); avatar.className = 'transfer-message-avatar';
    avatar.setAttribute('aria-hidden', 'true'); row.prepend(avatar);
  }
  header.hidden = !groupStart;
  const member = chat.members.find(({ id }) => id === message.senderId);
  const name = member?.name ?? message.senderName;
  const sender = header.querySelector<HTMLElement>('.transfer-sender')!;
  setText(sender, member ? memberLabel(member, chat.members) : name); sender.hidden = own;
  const time = header.querySelector('time')!;
  const date = new Date(message.displayedAtMs!);
  time.dateTime = date.toISOString();
  setText(time, `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`);
  const avatar = row.querySelector<HTMLElement>('.transfer-message-avatar')!;
  avatar.hidden = own || !groupStart;
  updateMemberAvatar(avatar, name);
}

function updateMessageRow(row: HTMLElement, message: MessageView, chat: ChatView, groupStart: boolean): void {
  if (message.system) {
    row.className = 'transfer-message transfer-system-message';
    setText(row, `${message.senderName} ${message.system === 'joined' ? '加入了房间' : '离开了房间'}`);
    return;
  }
  const focused = row.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  updateMessageHeader(row, message, chat, groupStart);
  const body = message.translation?.state === 'translated' ? message.translation.text : message.text;
  let content = row.querySelector<HTMLElement>(':scope > .transfer-message-text');
  if (typeof body === 'string' && hasMessageContent(body)) {
    if (!content) { content = document.createElement('div'); content.className = 'transfer-message-text'; row.insertBefore(content, row.querySelector('[data-file-content]')); }
    renderMessageMarkdown(content, body);
  } else content?.remove();
  let actions = row.querySelector<HTMLElement>(':scope > .transfer-message-actions');
  if (content?.isConnected || content?.parentElement === row) {
    if (!actions) {
      actions = document.createElement('div'); actions.className = 'transfer-message-actions';
      const copy = document.createElement('button');
      copy.type = 'button'; copy.className = 'transfer-icon-button transfer-message-copy';
      copy.dataset.action = 'copy-message'; copy.setAttribute('aria-label', '复制消息');
      const icon = document.createElement('span'); icon.className = 'transfer-code-copy-icon'; icon.setAttribute('aria-hidden', 'true');
      const tooltip = document.createElement('span'); tooltip.className = 'transfer-copy-tooltip'; tooltip.setAttribute('role', 'tooltip'); tooltip.textContent = '复制消息';
      copy.append(icon, tooltip);
      const more = document.createElement('button');
      more.type = 'button'; more.className = 'transfer-icon-button transfer-message-copy transfer-message-more';
      more.dataset.action = 'message-more'; more.setAttribute('aria-label', '更多消息操作'); more.setAttribute('aria-haspopup', 'dialog');
      const moreIcon = document.createElement('span'); moreIcon.className = 'transfer-code-copy-icon'; moreIcon.setAttribute('aria-hidden', 'true');
      const moreTooltip = document.createElement('span'); moreTooltip.className = 'transfer-copy-tooltip';
      moreTooltip.setAttribute('role', 'tooltip'); moreTooltip.textContent = '更多消息操作';
      more.append(moreIcon, moreTooltip); actions.append(copy, more); row.append(actions);
    }
  } else { actions?.remove(); row.removeAttribute('data-message-actions-open'); }
  renderTextReceipt(row, message.textReceipt, message.delivery);
  let original = row.querySelector<HTMLDetailsElement>('[data-translation-original]');
  if (message.translation?.state === 'translated' && typeof message.text === 'string' && hasMessageContent(message.text)) {
    if (!original) {
      original = document.createElement('details');
      original.dataset.translationOriginal = '';
      original.className = 'transfer-translation-original';
      const summary = document.createElement('summary');
      summary.textContent = '原文';
      const text = document.createElement('div');
      text.className = 'transfer-message-text';
      original.append(summary, text);
      row.insertBefore(original, row.querySelector('[data-file-content]'));
    }
    renderMessageMarkdown(original.querySelector<HTMLElement>('.transfer-message-text')!, message.text);
  } else original?.remove();
  let translationFeedback = row.querySelector<HTMLElement>('[data-translation-feedback]');
  if (message.translation && message.translation.state !== 'translated') {
    if (!translationFeedback) {
      translationFeedback = document.createElement('div');
      translationFeedback.dataset.translationFeedback = '';
      translationFeedback.className = 'transfer-translation-feedback';
      const translationStatus = document.createElement('p');
      translationStatus.dataset.translationStatus = '';
      translationStatus.className = 'transfer-meta';
      translationStatus.setAttribute('role', 'status');
      translationFeedback.append(translationStatus);
      row.insertBefore(translationFeedback, row.querySelector('[data-file-content]'));
    }
    const pending = message.translation.state === 'pending';
    setText(translationFeedback.querySelector('[data-translation-status]')!, pending ? '正在翻译，先显示原文' : '翻译失败，已显示原文');
    let retry = translationFeedback.querySelector<HTMLButtonElement>('[data-action="retry-translation"]');
    if (!message.system && hasMessageContent(message.text) && message.translationTarget) {
      if (!pending && !retry) {
        retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'transfer-text-button';
        retry.dataset.action = 'retry-translation';
        retry.setAttribute('aria-label', '重试翻译');
        translationFeedback.append(retry);
      }
      if (retry) { retry.disabled = pending; setText(retry, pending ? '重试中' : '重试'); }
    } else retry?.remove();
  } else translationFeedback?.remove();
  if (focused && (!focused.isConnected || focused.closest('[hidden]') || focused.matches(':disabled'))) {
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
  }
  if (message.file) updateFileRow(row, message.file);
  else {
    row.querySelector('[data-file-content]')?.remove(); row.classList.remove('transfer-file-message');
    for (const key of ['filePhase', 'memberId', 'transferId', 'direction']) delete row.dataset[key];
  }
}

// Progress updates touch only this message. Structural changes use renderMessages.
export function updateFileMessage(root: HTMLElement, message: MessageView): void {
  const stream = root.querySelector<HTMLElement>('[data-message-stream]');
  if (!stream) return;
  const scroll = captureMessageScroll(root);
  const row = Array.from(root.querySelectorAll<HTMLElement>('[data-message-id]')).find((row) => row.dataset.messageId === message.id);
  if (row && message.file) updateFileRow(row, message.file);
  restoreMessageScroll(root, scroll);
}

export function renderMessages(root: HTMLElement, chat: ChatView): void {
  const stream = root.querySelector<HTMLElement>('[data-message-stream]')!;
  const scroll = captureMessageScroll(root);
  const focused = stream.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const existing = new Map(Array.from(stream.querySelectorAll<HTMLElement>('[data-message-id],[data-system-id]'), (row) => [row.dataset.messageId ?? row.dataset.systemId, row]));
  const messages = chat.messages.filter((message) => message.system || message.file || message.textReceipt || message.delivery
    || message.translation && message.translation.state !== 'translated'
    || hasMessageContent(message.translation?.state === 'translated' ? message.translation.text : message.text)
    || message.translation?.state === 'translated' && typeof message.text === 'string' && hasMessageContent(message.text));
  for (const message of messages) {
    if (!Number.isFinite(message.displayedAtMs) || !Number.isFinite(new Date(message.displayedAtMs!).getTime())) message.displayedAtMs = Date.now();
  }
  const wanted = new Set(messages.map(({ id }) => id));
  for (const [id, row] of existing) if (!wanted.has(id!)) { row.remove(); existing.delete(id); }
  if (messages.length) stream.querySelector('[data-empty-messages]')?.remove();
  let inserted = false;
  for (const [index, message] of messages.entries()) {
    let row = existing.get(message.id);
    if (!row) {
      row = document.createElement('article'); row.className = 'transfer-message';
      row.dataset.messageEnter = '';
      inserted = true;
      if (message.system) row.dataset.systemId = message.id; else row.dataset.messageId = message.id;
    }
    const previous = messages[index - 1];
    const differenceMs = previous ? message.displayedAtMs! - previous.displayedAtMs! : 0;
    const groupStart = !previous || Boolean(previous.system) || Boolean(message.system)
      || previous.senderId !== message.senderId || differenceMs < 0 || differenceMs >= 300000;
    updateMessageRow(row, message, chat, groupStart);
    if (stream.children[index] !== row) stream.insertBefore(row, stream.children[index] ?? null);
  }
  if (!messages.length) {
    let empty = stream.querySelector<HTMLElement>('[data-empty-messages]');
    if (!empty) { empty = document.createElement('p'); empty.dataset.emptyMessages = ''; empty.className = 'transfer-empty'; stream.append(empty); }
    const alone = !chat.members.some(({ id }) => id !== chat.selfId);
    setText(empty, alone ? '等待另一端加入' : '还没有消息');
    if (alone) { const hint = document.createElement('span'); hint.textContent = '分享房间链接，邀请其他成员加入。'; empty.append(hint); }
  }
  if (focused?.isConnected && !focused.closest('[hidden]') && !focused.matches(':disabled') && document.activeElement !== focused) focused.focus({ preventScroll: true });
  restoreMessageScroll(root, scroll, inserted);
}

export function updateRoomCodeSlots(root: HTMLElement, input: HTMLInputElement): void {
  const caret = Math.min(5, input.selectionStart ?? input.value.length);
  for (const [index, slot] of Array.from(root.querySelectorAll<HTMLElement>('[data-code-slot]')).entries()) {
    setText(slot, /^\d{0,6}$/.test(input.value) ? input.value[index] ?? '' : '');
    slot.dataset.active = String(index === caret);
    slot.dataset.selected = String(index >= (input.selectionStart ?? 0) && index < (input.selectionEnd ?? 0));
  }
}

export function renderTransferView(root: HTMLElement, view: TransferView): void {
  root.dataset.screen = view.screen;
  root.dataset.connection = 'disconnected';
  if (view.screen !== 'chat') {
    const shared = Boolean(view.sharedRoomCode);
    const currentShared = root.querySelector('[data-action="join-shared"]') !== null;
    if (!root.querySelector('.transfer-entry') || currentShared !== shared) {
      root.innerHTML = lobbyMarkup;
      if (shared) {
        const form = root.querySelector('form')!;
        form.before(form.querySelector('.transfer-entry-status')!);
        form.remove();
        root.querySelector('.transfer-divider')!.remove();
        root.querySelector<HTMLButtonElement>('[data-action="create"]')!.dataset.action = 'join-shared';
      }
    }
    const pending = view.screen === 'connecting';
    const joining = Boolean(view.roomCode || shared);
    root.dataset.connection = pending ? 'connecting' : view.screen === 'error' ? 'failed' : 'disconnected';
    const card = root.querySelector<HTMLElement>('.transfer-lobby')!;
    card.setAttribute('aria-busy', String(pending));
    card.dataset.entryPending = pending ? joining ? 'join' : 'create' : '';
    const primary = card.querySelector<HTMLButtonElement>('.transfer-primary')!;
    const primaryText = shared ? `加入 ${view.sharedRoomCode}` : '创建房间';
    primary.textContent = pending && (!joining || shared) ? shared ? '加入中…' : '创建中…' : primaryText;
    card.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach(control => { control.disabled = pending; });
    const input = card.querySelector<HTMLInputElement>('#transfer-room-code');
    if (input && view.roomCode !== undefined && input.value !== view.roomCode) input.value = view.roomCode;
    const cancel = card.querySelector<HTMLButtonElement>('[data-action="back"]')!;
    cancel.hidden = view.screen === 'lobby';
    cancel.textContent = pending ? '取消' : '返回';
    cancel.disabled = false;
    const notice = card.querySelector<HTMLElement>('#transfer-room-notice')!;
    const errors = {
      full: '房间已满（6/6）。请等待成员退出，或创建新房间。',
      expired: `没有找到房间${view.roomCode ? ` ${view.roomCode}` : ''}。检查号码，或创建新房间。`,
      unauthorized: '授权已过期。请刷新页面重新授权。',
      unavailable: '暂时无法连接。请稍后重新输入房间码，或创建新房间。',
    };
    notice.textContent = pending ? joining ? '加入中…' : '正在创建房间…'
      : view.screen === 'error' ? errors[view.reason] : view.notice ?? '';
    notice.dataset.level = view.screen === 'error' ? 'error' : 'info';
    if (input) {
      input.setAttribute('aria-invalid', String(view.screen === 'error'));
      updateRoomCodeSlots(root, input);
    }
    return;
  }
  root.innerHTML = `<section class="transfer-chat" aria-label="房间聊天">
    <header class="transfer-chat-bar">
      <div class="transfer-room-identity"><span class="transfer-dot" aria-hidden="true"></span><button class="transfer-room-code transfer-text-button" type="button" data-action="copy-code" aria-label="复制房间号" title="复制房间号"><span class="transfer-room-label">房间</span> <span data-room-code-value></span></button><span class="transfer-connection-label" data-connection-label aria-live="polite"></span></div>
      <button class="transfer-icon-button transfer-share" type="button" data-action="share" aria-label="分享房间"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 .1l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7M14 11a5 5 0 0 0-7-.1l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7"/></svg></button>
      ${renderLanguageSegments('transfer-desktop')}
      <button class="transfer-icon-button transfer-language-trigger transfer-mobile" type="button" data-action="language" aria-label="翻译显示语言" aria-haspopup="dialog"><span data-language-label>原文</span></button>
      <button class="transfer-presence transfer-text-button" type="button" data-action="members" aria-haspopup="dialog" aria-describedby="transfer-connection-detail"><span class="transfer-member-avatars" aria-hidden="true"></span><span data-member-count></span></button>
      <span id="transfer-connection-detail" class="transfer-visually-hidden"></span>
      <button class="transfer-icon-button transfer-exit" type="button" data-action="exit" aria-label="退出房间"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5H5v14h4M9 12h12m-4-4 4 4-4 4"/></svg><span class="transfer-exit-tooltip" role="tooltip">退出房间</span></button>
      <p class="transfer-action-feedback" data-action-feedback role="status" aria-live="polite" hidden></p>
    </header>
    <div class="transfer-timeline"><div class="transfer-message-stream" data-message-stream role="log" aria-label="消息" aria-live="polite" tabindex="0"></div><button class="transfer-button transfer-latest" type="button" data-action="latest" hidden>回到最新 ↓</button><span class="transfer-copy-status" data-code-copy-status role="status" aria-live="polite" aria-atomic="true"></span></div>
    <footer class="transfer-composer"><div class="transfer-compose-context"><ul class="transfer-pending" data-pending-files aria-label="待发送文件"></ul><div class="transfer-notice-panel" data-notice-panel hidden><div id="transfer-notice-lines" class="transfer-notice-lines" data-notice-lines><p class="transfer-notice" data-turn-protection role="status" aria-live="polite" hidden></p><div data-compose-notice></div></div><button class="transfer-text-button" type="button" data-action="toggle-notices" aria-controls="transfer-notice-lines" aria-expanded="false" hidden>展开提示</button></div></div><div class="transfer-input-row"><div class="transfer-compose-field"><button class="transfer-icon-button transfer-attach" type="button" aria-label="添加附件" data-action="attach">＋</button><input class="transfer-file-input" data-file-input="file" type="file" multiple tabindex="-1" aria-label="选择文件" /><input class="transfer-file-input" data-file-input="album" type="file" accept="image/*" multiple tabindex="-1" aria-label="选择相册照片" /><input class="transfer-file-input" data-file-input="camera" type="file" accept="image/*" capture="environment" tabindex="-1" aria-label="拍照附件" /><textarea aria-label="输入消息" placeholder="输入消息…" rows="1"></textarea><button class="transfer-icon-button transfer-send" type="button" aria-label="发送" data-action="send" disabled><span aria-hidden="true">↑</span></button></div></div></footer>
  </section>`;
  root.querySelector('[data-room-code-value]')!.textContent = view.roomCode;
  root.querySelector('[data-action="copy-code"]')!.setAttribute('aria-label', `复制房间号 ${view.roomCode}`);
  updateMemberPresence(root, view);
  renderConnectionState(root, view.connection, view);
  renderMessages(root, view);
}

export function createMemberDialog(chat: ChatView): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.className = 'transfer-dialog transfer-member-dialog';
  dialog.setAttribute('aria-labelledby', 'transfer-member-title');
  dialog.innerHTML = `<header><h2 id="transfer-member-title">成员</h2><button class="transfer-icon-button" type="button" aria-label="关闭成员" data-action="close-dialog">×</button></header><ul></ul>`;
  renderMemberList(dialog, chat);
  return dialog;
}

function renderMemberList(dialog: HTMLElement, chat: ChatView): void {
  const list = dialog.querySelector('ul')!;
  const focused = dialog.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const existing = new Map(Array.from(list.children, (item) => [(item as HTMLElement).dataset.memberId, item]));
  for (const [id, item] of existing) {
    if (!chat.members.some((member) => member.id === id)) { item.remove(); existing.delete(id); }
  }
  for (const [index, member] of chat.members.entries()) {
    let item = existing.get(member.id) as HTMLLIElement | undefined;
    if (!item) {
      item = document.createElement('li');
      item.dataset.memberId = member.id;
      const identity = document.createElement('div');
      identity.className = 'transfer-member-identity';
      const name = document.createElement(member.id === chat.selfId ? 'button' : 'span');
      if (name instanceof HTMLButtonElement) {
        name.className = 'transfer-text-button';
        name.type = 'button';
        name.dataset.action = 'edit-name';
        name.setAttribute('aria-label', '修改我的昵称');
      }
      const status = document.createElement('span');
      status.className = 'transfer-meta';
      status.dataset.memberStatus = '';
      const id = document.createElement('span');
      id.className = 'transfer-meta transfer-member-id';
      id.textContent = `${member.id === chat.selfId ? '你 · ' : ''}ID ${member.id.slice(-8)}`;
      id.title = member.id;
      identity.append(name, id);
      item.append(identity, status);
    }
    setText(item.querySelector('.transfer-member-identity')!.firstElementChild!, memberLabel(member, chat.members));
    setText(item.querySelector('[data-member-status]')!, member.id === chat.selfId ? '本机' : memberConnectionLabel(member));
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
    existing.delete(member.id);
  }
  for (const item of existing.values()) item.remove();
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

// Connection observations leave message headers, reading state and the composer untouched.
export function updateRoomConnection(root: HTMLElement, chat: ChatView): void {
  renderConnectionState(root, chat.connection, chat);
  const dialog = root.querySelector<HTMLElement>('.transfer-member-dialog');
  if (dialog) renderMemberList(dialog, chat);
}

// Membership updates preserve composer, file metadata, focus and open dialogs.
export function updateRoomMembers(root: HTMLElement, chat: ChatView): void {
  const scroll = captureMessageScroll(root);
  updateMemberPresence(root, chat);
  updateRoomConnection(root, chat);
  // Membership and nickname changes update only the existing group headers.
  for (const row of root.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const message = chat.messages.find(({ id }) => id === row.dataset.messageId);
    if (message && !message.system) updateMessageHeader(row, message, chat, row.dataset.groupStart === 'true');
  }
  if (!root.querySelector('[data-message-id]')) { renderMessages(root, chat); return; }
  restoreMessageScroll(root, scroll);
}

export function updateMessageReceipt(root: HTMLElement, message: MessageView): void {
  const row = Array.from(root.querySelectorAll<HTMLElement>('[data-message-id]')).find(row => row.dataset.messageId === message.id);
  if (!row) return;
  const scroll = captureMessageScroll(root);
  renderTextReceipt(row, message.textReceipt, message.delivery);
  restoreMessageScroll(root, scroll);
}

// Compatibility for isolated legacy display fixtures, never a production
// source of structured receipt facts.
export function updateMessageDelivery(root: HTMLElement, id: string, text: string): void {
  const scroll = captureMessageScroll(root);
  const row = Array.from(root.querySelectorAll<HTMLElement>('[data-message-id]')).find((row) => row.dataset.messageId === id);
  const delivery = row?.querySelector<HTMLElement>('[data-message-delivery]');
  if (delivery && !delivery.querySelector('[data-receipt-trigger]')) setText(delivery, text);
  restoreMessageScroll(root, scroll);
}
