// Connection presentation is independent of membership and the backend wire protocol.
export type ConnectionState = 'disconnected' | 'connecting' | 'joined' | 'partial' | 'connected' | 'failed' | 'full' | 'expired';
export const connectionLabels: Record<ConnectionState, string> = {
  disconnected: '未连接', connecting: '连接中', joined: '等待连通', partial: '部分连通',
  connected: '全部连通', failed: '连接失败', full: '房间已满', expired: '房间已失效',
};

export function renderConnectionState(root: HTMLElement, state: ConnectionState): void {
  root.dataset.connection = state;
  const label = root.querySelector<HTMLElement>('[data-connection-label]');
  if (label) label.textContent = state === 'connected' ? '' : connectionLabels[state];
  const presence = root.querySelector<HTMLElement>('[data-action="members"]');
  if (presence) presence.title = connectionLabels[state];
}
