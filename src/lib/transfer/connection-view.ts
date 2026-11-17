// Connection presentation is independent of membership and the backend wire protocol.
export type ConnectionState = 'disconnected' | 'connecting' | 'joined' | 'partial' | 'connected' | 'failed' | 'full' | 'expired';
export type ConnectionPath = 'direct' | 'relay' | 'unknown';
export const connectionLabels: Record<ConnectionState, string> = {
  disconnected: '未连接', connecting: '连接中', joined: '等待连通', partial: '部分连通',
  connected: '全部连通', failed: '连接失败', full: '房间已满', expired: '房间已失效',
};

export function renderConnectionState(root: HTMLElement, state: ConnectionState): void {
  root.dataset.connection = state;
  let text = state === 'connected' ? '' : connectionLabels[state];
  if (root.dataset.screen === 'chat') {
    if (state === 'connected') text = connectionLabels[state];
    if (state === 'connecting') text = '正在恢复连接';
    if (state === 'disconnected') text = '连接已断开，暂时无法收发';
    if (state === 'failed') text = '连接失败，请退出房间后重新加入';
    if (state === 'joined' && root.querySelector('[data-member-count]')?.textContent === '1/6') text = '等待成员加入';
  }
  const label = root.querySelector<HTMLElement>('[data-connection-label]');
  if (label) label.textContent = text;
  const presence = root.querySelector<HTMLElement>('[data-action="members"]');
  if (presence) presence.title = text || connectionLabels[state];
}
