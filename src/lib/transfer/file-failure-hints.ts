import type { FileTransfer, FileChannelFailureReason } from './file-session';

export const FILE_DOWNLOAD_FAILURE_HINTS = new Map([
  ['NotSupportedError', '当前浏览器不支持流式下载文件'],
  ['NotAllowedError', '浏览器未允许下载，请检查下载设置后重试'],
  ['FileBudgetError', '文件处理容量暂时占用，请等待当前文件清理完成后重试'],
  ['TimeoutError', '此次文件操作超时，请稍后重试'],
]);
export function receiveFailureHint(errorName?: string, errorStage?: FileTransfer['errorStage']): string | undefined {
  const timedOut = errorName === 'TimeoutError';
  if (errorStage === 'download-capability') return '当前浏览器不支持流式下载文件';
  if (errorStage === 'download-slot') return '本页下载任务已满，请等待当前下载或清理完成后重试';
  if (errorStage === 'download-worker-register') return timedOut
    ? '本机下载服务注册超时，请重试下载' : '本机下载服务注册失败，请检查浏览器权限后重试';
  if (errorStage === 'download-worker-activate') return timedOut
    ? '本机下载服务启动超时，请重试下载' : '本机下载服务启动失败，请重试下载';
  if (errorStage === 'download-stream-register') return timedOut
    ? '本机下载流准备超时，请重试下载' : '本机下载流准备失败，请重试下载';
  if (errorStage === 'download-consume') return timedOut
    ? '浏览器未及时开始接收下载，请检查下载设置和下载记录后重试'
    : '浏览器未能开始接收下载，请检查下载设置和下载记录后重试';
  if (errorStage === 'receive-prepare') return timedOut
    ? '本机下载准备超时，请重试下载' : '本机下载准备失败，请检查下载设置后重试';
  if (errorStage === 'receive-write') return errorName === 'NotAllowedError'
    ? '浏览器未允许写入下载，请检查下载设置后重试' : '文件写入失败，请检查浏览器下载记录和保存位置后重试';
  if (errorStage === 'receive-verify') return '接收文件校验失败，请重试下载';
  if (errorStage === 'receive-close') return '文件下载交付未完成，请重试下载并检查浏览器下载记录';
  if (errorStage === 'receive-transfer') return '文件传输确认未完成，请检查浏览器下载记录和传输状态';
  return FILE_DOWNLOAD_FAILURE_HINTS.get(errorName ?? '');
}
export const FILE_CHANNEL_HINTS: Record<FileChannelFailureReason, string> = {
  'handshake-timeout': '文件连接确认超时，请双方退出房间后重新加入',
  'version-mismatch': '双方文件传输版本不一致，请双方刷新页面后重新加入',
  'invalid-frame': '收到的文件传输数据异常，请双方退出房间后重新加入',
  'channel-closed': '文件连接已关闭，请双方退出房间后重新加入',
  'channel-error': '文件连接发生错误，请双方退出房间后重新加入',
  'connection-interrupted': '文件连接已中断，请连接恢复后重新加入房间',
  'resource-busy': '本页文件处理容量暂时占用，请等待清理完成后重新加入房间',
  'channel-unavailable': '文件连接暂时不可用，请双方退出房间后重新加入',
};
export function fileChannelHint(reason?: FileChannelFailureReason): string {
  return reason && Object.hasOwn(FILE_CHANNEL_HINTS, reason) ? FILE_CHANNEL_HINTS[reason] : FILE_CHANNEL_HINTS['channel-unavailable'];
}

export function senderFailureHint(target: { state: string; errorName?: string;
  errorStage?: FileTransfer['errorStage']; channelReason?: FileChannelFailureReason }): string | undefined {
  if (target.state === 'delivered') return undefined;
  if (target.errorStage === 'source-read') return '本机源文件读取失败，请重试；若仍失败，请重新选择文件发送';
  if (target.channelReason) return fileChannelHint(target.channelReason);
  if (target.errorName === 'FileBudgetError') return FILE_DOWNLOAD_FAILURE_HINTS.get('FileBudgetError');
  if (target.state === 'failed') return target.errorStage === 'source-transfer'
    ? '本机文件发送未完成，请检查连接后重试' : '对方接收未完成，请对方查看此文件的提示后重试';
  if (target.state === 'unavailable') return '未能通知此接收方，请连接恢复后重试发送';
  return undefined;
}
