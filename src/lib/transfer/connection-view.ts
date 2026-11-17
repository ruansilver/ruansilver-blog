// Connection presentation is independent of membership and the backend wire protocol.
export type ConnectionState = 'disconnected' | 'connecting' | 'joined' | 'partial' | 'connected' | 'failed' | 'full' | 'expired';
export type ConnectionPath = 'direct' | 'relay' | 'unknown';
export const connectionLabels: Record<ConnectionState, string> = {
  disconnected: '未连接', connecting: '连接中', joined: '等待连通', partial: '部分连通',
  connected: '全部连通', failed: '连接失败', full: '房间已满', expired: '房间已失效',
};

interface ConnectionMember { id: string; connection: ConnectionState; path?: ConnectionPath; }
interface RoomConnections { selfId: string; members: ConnectionMember[]; }

export function memberConnectionLabel(member: ConnectionMember): '直连' | '中继' | '路径未知' | '连接中' | '离线' {
  if (member.connection === 'connected') {
    return member.path === 'direct' ? '直连' : member.path === 'relay' ? '中继' : '路径未知';
  }
  return ['disconnected', 'failed', 'full', 'expired'].includes(member.connection) ? '离线' : '连接中';
}

function roomConnectionSummary(room: RoomConnections): { text: string; description: string } {
  const members = room.members.filter(({ id }) => id !== room.selfId);
  if (!members.length) return { text: '等待成员加入', description: '等待成员加入' };
  const counts = { '直连': 0, '中继': 0, '路径未知': 0, '连接中': 0, '离线': 0 };
  for (const member of members) counts[memberConnectionLabel(member)]++;
  const known = counts['直连'] + counts['中继'];
  let text: string;
  if (known) {
    const path = counts['直连'] && counts['中继'] ? '混合路径' : counts['直连'] ? '直连' : '中继';
    text = `${known < members.length ? '部分' : ''}${path}`;
  } else if (counts['路径未知']) {
    text = counts['路径未知'] === members.length ? '路径未知' : '部分连通 · 路径未知';
  } else if (counts['连接中']) {
    text = counts['离线'] ? '连接中 · 部分离线' : '连接中';
  } else text = '离线';
  const description = `${members.length} 位其他成员，${Object.entries(counts).map(([label, count]) => `${label} ${count}`).join('，')}`;
  return { text, description };
}

export function renderConnectionState(root: HTMLElement, state: ConnectionState, room?: RoomConnections): void {
  if (root.dataset.connection !== state) root.dataset.connection = state;
  let text = state === 'connected' ? '' : connectionLabels[state];
  if (root.dataset.screen === 'chat') {
    if (state === 'connected') text = connectionLabels[state];
    if (state === 'connecting') text = '正在恢复连接';
    if (state === 'disconnected') text = '连接已断开，暂时无法收发';
    if (state === 'failed') text = '连接失败，请退出房间后重新加入';
    if (state === 'joined' && root.querySelector('[data-member-count]')?.textContent === '1/6') text = '等待成员加入';
  }
  const summary = room ? roomConnectionSummary(room) : { text, description: text || connectionLabels[state] };
  const label = root.querySelector<HTMLElement>('[data-connection-label]');
  if (label && label.textContent !== summary.text) label.textContent = summary.text;
  const detail = root.querySelector<HTMLElement>('#transfer-connection-detail');
  if (detail && detail.textContent !== summary.description) detail.textContent = summary.description;
  const presence = root.querySelector<HTMLElement>('[data-action="members"]');
  const title = summary.text === summary.description ? summary.description : `${summary.text}。${summary.description}`;
  if (presence && presence.title !== title) presence.title = title;
}
