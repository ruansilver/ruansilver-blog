import { connectionLabels, renderConnectionState, type ConnectionState } from './connection-view';

// UI presentation inputs. The controller maps confirmed room membership here;
// message/file transport remains separate from isolated presentation fixtures.
export interface MemberView { id: string; name: string; connection: ConnectionState; }
export interface FileView {
  name: string; size: number; progress: number; phase: 'transferring' | 'failed' | 'complete' | 'cancelled';
  receivers?: { name: string; progress: number; complete: boolean }[];
  saveWarning?: string;
}
export interface MessageView { id: string; senderId: string; senderName: string; text?: string; file?: FileView; delivery?: string; }
export interface ChatView {
  screen: 'chat'; roomCode: string; selfId: string; connection: ConnectionState;
  members: MemberView[]; messages: MessageView[];
}
export type TransferView = { screen: 'lobby'; sharedRoomCode?: string }
  | { screen: 'connecting' } | { screen: 'error'; reason: 'full' | 'expired' | 'unauthorized' | 'unavailable' }
  | ChatView;

export const lobbyMarkup = `<section class="transfer-lobby" aria-label="加入房间">
  <header><h1>TRANSFER</h1><p>把文字和文件，带到另一端。</p></header>
  <button class="transfer-button transfer-primary" type="button" data-action="create">创建房间</button>
  <div class="transfer-divider"><span>或</span></div>
  <form data-join-form novalidate>
    <input id="transfer-room-code" aria-label="房间码" aria-describedby="transfer-room-notice" name="room" placeholder="输入房间码" autocomplete="off" autocapitalize="off" spellcheck="false" />
    <button class="transfer-button transfer-join" type="submit">加入</button>
  </form>
  <p id="transfer-room-notice" class="transfer-notice" role="status" aria-live="polite"></p>
</section>`;

export function formatFileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const unit = Math.min(4, Math.floor(Math.log10(bytes) / 3));
  return `${Number((bytes / 1000 ** unit).toFixed(1))} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
}

export function memberLabel(member: MemberView, members: MemberView[]): string {
  return members.filter(({ name }) => name === member.name).length > 1
    ? `${member.name} · ${member.id.slice(-4)}` : member.name;
}

export function renderMessages(root: HTMLElement, chat: ChatView): void {
  const stream = root.querySelector<HTMLElement>('[data-message-stream]')!;
  const nearBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48;
  const previousScrollTop = stream.scrollTop;
  const expanded = new Set(Array.from(stream.querySelectorAll<HTMLElement>('[data-message-id]'))
    .filter((row) => row.querySelector('details')?.open).map((row) => row.dataset.messageId));
  stream.replaceChildren();
  for (const message of chat.messages) {
    const row = document.createElement('article');
    row.className = 'transfer-message';
    row.dataset.messageId = message.id;
    row.classList.toggle('is-own', message.senderId === chat.selfId);
    const sender = document.createElement('span');
    sender.className = 'transfer-sender';
    const member = chat.members.find(({ id }) => id === message.senderId);
    sender.textContent = message.senderId === chat.selfId ? '我' : member ? memberLabel(member, chat.members) : message.senderName;
    row.append(sender);
    if (message.text) {
      const text = document.createElement('p');
      text.className = 'transfer-message-text';
      text.textContent = message.text;
      row.append(text);
    }
    if (message.delivery) {
      const delivery = document.createElement('p');
      delivery.className = 'transfer-meta';
      delivery.dataset.messageDelivery = '';
      delivery.textContent = message.delivery;
      row.append(delivery);
    }
    if (message.file) {
      const file = message.file;
      row.classList.add('transfer-file-message');
      row.dataset.filePhase = file.phase;
      const content = document.createElement('div');
      content.className = 'transfer-file-content';
      content.dataset.fileContent = '';
      const line = document.createElement('div');
      line.className = 'transfer-file-line';
      const name = document.createElement('strong');
      name.textContent = file.name;
      const size = document.createElement('span');
      size.className = 'transfer-meta';
      size.textContent = formatFileSize(file.size);
      const identity = document.createElement('div');
      identity.className = 'transfer-file-identity';
      name.title = file.name;
      identity.append(name, size);
      line.append(identity);
      if (file.phase === 'transferring') {
        const meter = document.createElement('div');
        meter.className = 'transfer-file-meter';
        const progress = document.createElement('progress');
        progress.max = 100;
        if (Number.isFinite(file.progress)) progress.value = Math.max(0, Math.min(100, file.progress));
        progress.setAttribute('aria-label', `${file.name}传输进度`);
        const summary = document.createElement('span');
        summary.className = 'transfer-meta';
        summary.textContent = Number.isFinite(file.progress) ? `${Math.round(progress.value)}%` : '等待进度';
        meter.append(progress, summary);
        line.append(meter);
      } else {
        const phase = document.createElement('span');
        phase.className = 'transfer-file-phase';
        phase.textContent = { failed: '传输失败', complete: '已完成', cancelled: '已取消' }[file.phase];
        line.append(phase);
      }
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'transfer-icon-button';
      action.dataset.action = file.phase === 'failed' ? 'retry-file' : file.phase === 'transferring' ? 'cancel-file' : 'close-file';
      action.setAttribute('aria-label', file.phase === 'failed' ? '重试文件' : file.phase === 'transferring' ? '取消传输' : '关闭文件');
      action.textContent = file.phase === 'failed' ? '重试' : '×';
      const actions = document.createElement('div');
      actions.className = 'transfer-file-actions';
      actions.append(action);
      if (file.phase === 'failed') {
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'transfer-icon-button';
        close.dataset.action = 'close-file';
        close.setAttribute('aria-label', '关闭文件');
        close.textContent = '×';
        actions.append(close);
      }
      line.append(actions);
      content.append(line);
      if (file.receivers?.length) {
        const details = document.createElement('details');
        details.className = 'transfer-receivers';
        const summary = document.createElement('summary');
        summary.textContent = `接收详情 · ${file.receivers.filter(({ complete }) => complete).length}/${file.receivers.length} 完成`;
        details.append(summary);
        details.open = expanded.has(message.id);
        for (const receiver of file.receivers) {
          const item = document.createElement('div');
          item.className = 'transfer-receiver';
          const name = document.createElement('span');
          name.textContent = receiver.name;
          const status = document.createElement('span');
          status.className = 'transfer-meta';
          status.textContent = receiver.complete ? '已完成' : Number.isFinite(receiver.progress) ? `${Math.round(Math.max(0, Math.min(100, receiver.progress)))}%` : '等待进度';
          const progress = document.createElement('progress');
          progress.max = 100;
          if (receiver.complete) progress.value = 100;
          else if (Number.isFinite(receiver.progress)) progress.value = Math.max(0, Math.min(100, receiver.progress));
          progress.setAttribute('aria-label', `${receiver.name}接收进度`);
          item.append(name, status, progress);
          details.append(item);
        }
        content.append(details);
      }
      if (file.phase === 'transferring' || file.saveWarning) {
        const hint = document.createElement('p');
        hint.className = 'transfer-file-hint';
        hint.textContent = file.saveWarning ?? '传输中请保持此页面打开';
        content.append(hint);
      }
      row.append(content);
    }
    stream.append(row);
  }
  if (!chat.messages.length) {
    const empty = document.createElement('p');
    empty.dataset.emptyMessages = '';
    empty.className = 'transfer-empty';
    empty.textContent = chat.members.some(({ id }) => id !== chat.selfId)
      ? '还没有消息' : '等待另一端加入';
    if (!chat.members.some(({ id }) => id !== chat.selfId)) {
      const hint = document.createElement('span');
      hint.textContent = '分享房间链接，邀请其他成员加入。';
      empty.append(hint);
    }
    stream.append(empty);
  }
  if (nearBottom) stream.scrollTop = stream.scrollHeight;
  else stream.scrollTop = previousScrollTop;
  const latest = root.querySelector<HTMLButtonElement>('[data-action="latest"]')!;
  latest.hidden = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48;
}

export function renderTransferView(root: HTMLElement, view: TransferView): void {
  root.dataset.screen = view.screen;
  root.dataset.connection = 'disconnected';
  if (view.screen === 'lobby') {
    root.innerHTML = lobbyMarkup;
    if (view.sharedRoomCode) {
      root.querySelector('form')!.remove();
      root.querySelector('.transfer-divider')!.remove();
      const join = root.querySelector<HTMLButtonElement>('[data-action="create"]')!;
      join.dataset.action = 'join-shared';
      join.textContent = `加入 ${view.sharedRoomCode}`;
    }
    return;
  }
  if (view.screen === 'connecting' || view.screen === 'error') {
    const messages = { full: '房间已满', expired: '房间已失效', unauthorized: '授权已过期', unavailable: '暂时无法连接，请稍后重试' };
    root.innerHTML = `<section class="transfer-lobby transfer-state" aria-label="连接状态"><h1>TRANSFER</h1><p class="transfer-state-message" role="status"><span class="transfer-dot" aria-hidden="true"></span><span data-connection-label></span></p><button class="transfer-button transfer-primary" type="button" data-action="back"></button></section>`;
    root.dataset.connection = view.screen === 'connecting' ? 'connecting' : 'failed';
    root.querySelector('[data-connection-label]')!.textContent = view.screen === 'connecting' ? '正在连接房间' : messages[view.reason];
    root.querySelector('[data-action="back"]')!.textContent = view.screen === 'connecting' ? '取消' : view.reason === 'expired' ? '重新创建' : '返回';
    return;
  }
  root.innerHTML = `<section class="transfer-chat" aria-label="房间聊天">
    <header class="transfer-chat-bar">
      <button class="transfer-room-code transfer-text-button" type="button" data-action="copy-code" title="复制房间号"></button>
      <button class="transfer-text-button transfer-desktop" type="button" data-action="share">分享</button>
      <button class="transfer-presence transfer-text-button" type="button" data-action="members" aria-haspopup="dialog"><span class="transfer-dot" aria-hidden="true"></span><span data-member-count></span></button>
      <span class="transfer-connection-label" data-connection-label aria-live="polite"></span>
      <div class="transfer-desktop transfer-chat-actions"><label class="transfer-language-control"><span>翻译</span><select aria-label="翻译显示语言" title="仅当前页面有效" data-language><option value="original">原文</option><option value="en">EN</option><option value="zh">中</option></select></label><button class="transfer-text-button" type="button" data-action="exit" aria-label="退出房间" title="退出房间">退出</button></div>
      <button class="transfer-icon-button transfer-mobile" type="button" aria-label="更多" data-action="more" aria-haspopup="dialog">···</button>
      <p class="transfer-action-feedback" data-action-feedback role="status" aria-live="polite" hidden></p>
    </header>
    <div class="transfer-timeline"><div class="transfer-message-stream" data-message-stream role="log" aria-label="消息" aria-live="polite" tabindex="0"></div><button class="transfer-button transfer-latest" type="button" data-action="latest" hidden>回到最新 ↓</button></div>
    <footer class="transfer-composer"><ul class="transfer-pending" data-pending-files aria-label="待发送文件"></ul><p class="transfer-notice" data-compose-notice role="status" aria-live="polite"></p><div class="transfer-input-row"><button class="transfer-icon-button" type="button" aria-label="添加附件" data-action="attach">＋</button><input class="transfer-file-input" type="file" multiple tabindex="-1" aria-label="选择文件" /><textarea aria-label="输入消息" placeholder="输入消息…" rows="1"></textarea><span data-send-slot></span></div></footer>
  </section>`;
  root.querySelector('[data-action="copy-code"]')!.textContent = view.roomCode;
  root.querySelector('[data-member-count]')!.textContent = `${view.members.length}/6`;
  root.querySelector('[data-action="members"]')!.setAttribute('aria-label', `成员，${view.members.length}/6`);
  renderConnectionState(root, view.connection);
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
    item.querySelector('.transfer-member-identity')!.firstElementChild!.textContent = memberLabel(member, chat.members);
    item.querySelector('[data-member-status]')!.textContent = member.id === chat.selfId ? '本机' : connectionLabels[member.connection];
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
    existing.delete(member.id);
  }
  for (const item of existing.values()) item.remove();
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

// Membership updates preserve composer, file metadata, focus and open dialogs.
export function updateRoomMembers(root: HTMLElement, chat: ChatView): void {
  root.querySelector('[data-member-count]')!.textContent = `${chat.members.length}/6`;
  root.querySelector('[data-action="members"]')!.setAttribute('aria-label', `成员，${chat.members.length}/6`);
  renderConnectionState(root, chat.connection);
  const dialog = root.querySelector<HTMLElement>('.transfer-member-dialog');
  if (dialog) renderMemberList(dialog, chat);
  // Update names in place: renaming must not rebuild messages or disturb scroll.
  for (const row of root.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const message = chat.messages.find(({ id }) => id === row.dataset.messageId);
    if (!message) continue;
    const member = chat.members.find(({ id }) => id === message.senderId);
    row.querySelector('.transfer-sender')!.textContent = message.senderId === chat.selfId ? '我'
      : member ? memberLabel(member, chat.members) : message.senderName;
  }
  if (!chat.messages.length) renderMessages(root, chat);
}

export function updateMessageDelivery(root: HTMLElement, id: string, text: string): void {
  const row = Array.from(root.querySelectorAll<HTMLElement>('[data-message-id]')).find((row) => row.dataset.messageId === id);
  const delivery = row?.querySelector<HTMLElement>('[data-message-delivery]');
  if (delivery) delivery.textContent = text;
}
