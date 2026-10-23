// UI display states only. Membership must be confirmed by the room service.
export type ConnectionState = 'disconnected' | 'connecting' | 'joined' | 'partial' | 'connected' | 'failed' | 'full' | 'expired';

const presentations: Record<ConnectionState, { label: string; detail: string }> = {
  disconnected: { label: '未连接', detail: '创建房间或输入房间码后加入。当前没有房间或成员身份。' },
  connecting: { label: '连接中', detail: '正在确认房间与成员身份，尚未建立可用的数据连接。' },
  joined: { label: '已入房 · 等待连通', detail: '成员身份已确认；与其他成员的数据连接尚未全部建立。' },
  partial: { label: '部分连通', detail: '仅与部分成员建立数据连接，请检查各成员的连接状态。' },
  connected: { label: '全部连通', detail: '已与当前房间的其他成员建立数据连接。' },
  failed: { label: '连接失败', detail: '未能建立连接，请检查网络后重试。' },
  full: { label: '房间已满', detail: '房间最多容纳 6 位成员，请等待空位或创建新房间。' },
  expired: { label: '房间已失效', detail: '房间不存在或已失效，请确认房间码或重新创建。' },
};

export function renderConnectionState(root: HTMLElement, state: ConnectionState): void {
  root.dataset.connection = state;
  root.querySelector<HTMLElement>('[data-connection-label]')!.textContent = presentations[state].label;
  root.querySelector<HTMLElement>('[data-connection-detail]')!.textContent = presentations[state].detail;
}
