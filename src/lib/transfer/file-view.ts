import type { FileSenderSnapshot, FileSenderTarget } from './file-sender';
import type { FileReceiverSnapshot } from './file-receiver';
import type { FileActionView, FileView } from './transfer-view';
import type { ConnectionPath } from './connection-view';
import { receiveFailureHint, fileChannelHint, senderFailureHint } from './file-failure-hints';

type PeerView = { name: string; ready: boolean; path?: ConnectionPath; speedBytesPerSecond?: number };
type SenderViewContext = { peer: (memberId: string) => PeerView; blocked?: string };
type ReceiverViewContext = { blocked?: string; path?: ConnectionPath; speedBytesPerSecond?: number };
const terminal = (state: string) => ['delivered', 'rejected', 'failed', 'cancelled'].includes(state);
const contentActive = (state: string) => state !== 'idle' && !terminal(state);
const cleanupBlocked = (cleanup: string) => cleanup === 'pending' || cleanup === 'failed';
const progress = (written: number, size: number, delivered: boolean) => delivered ? 100
  : size > 0 ? Math.max(0, Math.min(100, written / size * 100)) : 0;
const action = (name: FileActionView['action'], label: string, text = label, disabled = false): FileActionView =>
  ({ action: name, label, text, disabled });
const closeAction = () => action('close-file', '关闭文件', '×');
const contentLabels = {
  offered: '对方正在准备接收', opening: '正在准备下载', transferring: '传输中',
  'waiting-delivered': '等待对端接收确认', delivering: '正在交给浏览器',
  delivered: '已交给浏览器', rejected: '接收请求被拒绝', failed: '传输失败', cancelled: '传输已取消',
};

function senderTargetStatus(target: FileSenderTarget): { phase: FileView['phase']; status: string } {
  const withdrawal = target.closure === 'queued' || target.closure === 'pending' ? '正在撤回通知'
    : target.closure === 'sent' ? '等待对方确认撤回' : target.closure === 'acknowledged' ? '通知已撤回'
      : target.closure === 'cancelled' ? '通知已取消' : target.closure === 'unavailable' ? '文件连接不可用' : '';
  if (target.retrying) return { phase: 'notifying', status: withdrawal && ['queued', 'pending', 'sent'].includes(target.closure)
    ? '正在撤回旧通知，随后重新通知' : '正在重新通知对方' };
  // Delivery is historical fact even after the original source/connection closes.
  if (target.content === 'delivered') return { phase: 'delivered', status: '已交给对方浏览器' };
  if (target.content !== 'idle') return { phase: target.content,
    status: contentLabels[target.content] + (withdrawal ? ` · ${withdrawal}` : '') };
  if (target.notification === 'unavailable') return { phase: 'unavailable', status: '未能通知对方' };
  if (withdrawal) return { phase: ['queued', 'pending', 'sent'].includes(target.closure) ? 'withdrawing'
    : target.closure === 'unavailable' ? 'unavailable' : 'cancelled', status: withdrawal };
  return {
    phase: target.notification === 'notified' ? 'available'
      : target.notification === 'cancelled' ? 'cancelled' : 'notifying',
    status: { queued: '等待通知对方', pending: '正在通知对方', sent: '等待对方确认通知',
      notified: '已通知，等待对方选择', cancelled: '通知已取消' }[target.notification],
  };
}

function senderTargetHint(target: FileSenderTarget): string | undefined {
  return senderFailureHint({ ...target, state: target.content })
    ?? (target.content !== 'delivered' && (target.notification === 'unavailable' || target.closure === 'unavailable')
      ? '未能继续通知此接收方，请连接恢复后重试发送' : undefined);
}

// Presentation only: no File reads, resource ownership, or transfer admission.
// The caller supplies current peer readiness and global cleanup/admission blocks.
export function senderFileView(snapshot: FileSenderSnapshot, metadata: Pick<FileView, 'name' | 'size' | 'mediaType'>,
  context: SenderViewContext): FileView {
  const receivers = snapshot.targets.map(target => {
    const peer = context.peer(target.memberId), state = senderTargetStatus(target);
    const canCancel = !snapshot.closing && (target.retrying || (!cleanupBlocked(target.cleanup)
      && (contentActive(target.content) || (target.content === 'idle' && target.closure === 'none'
        && !['cancelled', 'unavailable'].includes(target.notification)))));
    const canRetry = snapshot.hasSource && !snapshot.closing && !context.blocked && peer.ready && !target.retrying
      && !cleanupBlocked(target.cleanup) && target.content !== 'delivered' && !contentActive(target.content)
      && (target.closure !== 'none' || ['cancelled', 'unavailable'].includes(target.notification)
        || (terminal(target.content) && target.cleanup === 'complete'));
    const actions: FileActionView[] = [];
    if (canCancel) actions.push(action('cancel-file', target.retrying ? '取消重试' : target.content === 'idle' ? '取消通知' : '取消传输'));
    if (canRetry) actions.push(action('retry-file', '重新通知', '重试'));
    return { id: target.memberId, transferId: target.transferId, name: peer.name, ...state, actions,
      cleanup: target.cleanup, hint: senderTargetHint(target),
      writtenBytes: target.content === 'idle' ? undefined : target.writtenBytes,
      speedBytesPerSecond: target.content === 'transferring' ? peer.speedBytesPerSecond : undefined,
      path: target.content === 'idle' ? undefined : peer.path,
      progress: progress(target.writtenBytes, metadata.size, target.content === 'delivered'), complete: target.content === 'delivered' };
  });
  const active = snapshot.targets.some(target => contentActive(target.content));
  const allDelivered = receivers.length > 0 && receivers.every(receiver => receiver.complete);
  const phases = new Set(receivers.map(receiver => receiver.phase));
  const phase = allDelivered ? 'delivered' : receivers.some(receiver => receiver.phase === 'transferring') ? 'transferring'
    : phases.size === 1 ? receivers[0].phase : receivers.length ? 'partial' : 'unavailable';
  const counts = new Map<string, number>();
  for (const receiver of receivers) counts.set(receiver.status, (counts.get(receiver.status) ?? 0) + 1);
  const status = receivers.length === 1 ? receivers[0].status : Array.from(counts, ([label, count]) => `${label} ${count} 人`).join('；') || '没有接收方';
  const actions: FileActionView[] = [];
  if (receivers.some(receiver => receiver.actions.some(item => item.action === 'cancel-file')))
    actions.push(action('cancel-file', '取消未完成的发送', '取消'));
  if (receivers.some(receiver => receiver.actions.some(item => item.action === 'retry-file')))
    actions.push(action('retry-file', '重新通知未完成的接收方', '重试'));
  actions.push(closeAction());
  const paths = receivers.filter(receiver => receiver.path).map(receiver => receiver.path!);
  const speeds = receivers.filter(receiver => receiver.phase === 'transferring').map(receiver => receiver.speedBytesPerSecond);
  return { ...metadata, sourceId: snapshot.sourceId, direction: 'send', phase, status, active, actions, receivers,
    progress: receivers.length ? receivers.reduce((sum, receiver) => sum + receiver.progress, 0) / receivers.length : 0,
    writtenBytes: snapshot.targets.some(target => target.content !== 'idle')
      ? snapshot.targets.reduce((sum, target) => sum + target.writtenBytes, 0) : undefined,
    totalBytes: metadata.size * receivers.length,
    speedBytesPerSecond: speeds.length && speeds.every(speed => speed !== undefined) ? speeds.reduce((sum, speed) => sum! + speed!, 0) : undefined,
    path: paths.length ? paths.includes('unknown') ? 'unknown' : paths.every(path => path === paths[0]) ? paths[0] : 'mixed' : undefined,
    cleanup: snapshot.targets.some(target => target.cleanup === 'failed') ? 'failed'
      : snapshot.targets.some(target => target.cleanup === 'pending') ? 'pending' : undefined,
    requestHint: context.blocked,
    saveWarning: receivers.length === 1 ? receivers[0].hint
      : receivers.some(receiver => receiver.hint) ? '有接收方未完成，请展开接收详情查看提示' : undefined };
}

function receiverHint(snapshot: FileReceiverSnapshot): string | undefined {
  if (snapshot.state === 'delivered') return undefined;
  if (snapshot.errorStage && snapshot.errorStage !== 'receive-transfer') return receiveFailureHint(snapshot.errorName, snapshot.errorStage);
  if (snapshot.channelReason) return fileChannelHint(snapshot.channelReason);
  if (snapshot.reason === 'busy') return '原发送者正在处理其他文件，请稍后重试';
  if (snapshot.reason === 'metadata') return '文件信息已变化，请原发送者重新发送';
  if (snapshot.reason === 'unavailable') return '文件源已失效，请原发送者重新发送';
  if (snapshot.failureStage === 'source-wait') return snapshot.errorName === 'TimeoutError'
    ? '等待原发送者响应超时，请重试接收' : '原发送者未能响应，请稍后重试';
  return receiveFailureHint(snapshot.errorName, snapshot.errorStage)
    ?? (snapshot.state === 'failed' ? '此次文件操作未完成，请重试接收' : undefined);
}

export function receiverFileView(snapshot: FileReceiverSnapshot, context: ReceiverViewContext = {}): FileView {
  const state = snapshot.state, source = snapshot.source;
  const queued = state === 'queued' || state === 'ready';
  const active = !['idle', 'declined'].includes(state) && !terminal(state);
  const canSelect = snapshot.available && (!active || state === 'ready') && !cleanupBlocked(snapshot.cleanup);
  const actions: FileActionView[] = [];
  if (canSelect) actions.push(state === 'ready' ? action('accept-file', '继续下载文件', '继续下载', Boolean(context.blocked))
    : state === 'delivered' ? action('redownload-file', '再次下载文件', '再次下载', Boolean(context.blocked))
    : state === 'idle' || state === 'declined' ? action('accept-file', '接收文件', '接收', Boolean(context.blocked))
      : action('retry-file', '重试接收文件', '重试', Boolean(context.blocked)));
  if (snapshot.available && state === 'idle') actions.push(action('decline-file', '暂不接收文件', '暂不接收'));
  if (active && !cleanupBlocked(snapshot.cleanup)) actions.push(queued ? action('cancel-file', '取消等待') : action('cancel-file', '取消接收', '取消'));
  actions.push(closeAction());
  const unavailable = !snapshot.available && (state === 'idle' || state === 'declined');
  const phase = unavailable ? 'unavailable' : state === 'idle' ? 'available' : state === 'declined' ? 'declined' : state === 'preparing' ? 'opening'
    : state === 'requesting' ? 'waiting' : state;
  const status = queued && context.blocked ? '当前无法下载，可取消等待'
    : unavailable ? '文件源已失效' : state === 'idle' ? '等待选择接收' : state === 'declined' ? '暂不接收，仍可选择接收'
    : state === 'queued' ? '已选择，正在排队' : state === 'ready' ? '可以下载，点击继续'
      : state === 'preparing' ? '正在准备下载' : state === 'requesting' ? '正在请求文件'
      : state === 'waiting' ? '等待原发送者响应' : state === 'offered' ? '正在准备接收'
        : state === 'cancelled' ? '接收已取消' : contentLabels[state];
  return { name: source.name, size: source.sizeBytes, mediaType: source.mediaType,
    memberId: snapshot.memberId, sourceId: source.sourceId, sourceGeneration: source.sourceGeneration,
    sourceSequence: source.sourceSequence, intentId: snapshot.intentId, transferId: snapshot.transferId,
    requestId: snapshot.request?.requestId, requestSequence: snapshot.request?.requestSequence,
    requestGeneration: snapshot.request?.requestGeneration, direction: 'receive', phase, status, active, actions,
    progress: progress(snapshot.writtenBytes, source.sizeBytes, state === 'delivered'),
    writtenBytes: state === 'idle' || state === 'declined' || queued ? undefined : snapshot.writtenBytes,
    speedBytesPerSecond: state === 'transferring' ? context.speedBytesPerSecond : undefined,
    path: state === 'idle' || state === 'declined' || queued ? undefined : context.path,
    sourceUnavailable: !snapshot.available, cleanup: cleanupBlocked(snapshot.cleanup) ? snapshot.cleanup as 'pending' | 'failed' : undefined,
    requestHint: context.blocked ?? (!snapshot.available ? '文件源已失效，请原发送者重新发送' : undefined),
    saveWarning: receiverHint(snapshot) };
}
