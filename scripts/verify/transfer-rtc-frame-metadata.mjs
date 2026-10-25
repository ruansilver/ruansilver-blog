// Classification for isolated observers, not a second protocol validator.
// Never retain the input string, file name, payload or parsed frame.
export function rtcFrameMetadata(channel, data) {
  const channelKind = channel.label === 'transfer-text-v1' && channel.protocol === 'transfer-text-v1' ? 'text'
    : channel.label === 'transfer-file-v1' && channel.protocol === 'transfer-file-v1' ? 'file' : 'other';
  let frame = null;
  if (channelKind !== 'other' && typeof data === 'string') {
    try { frame = JSON.parse(data); } catch { /* Invalid wire data is still observable. */ }
  }
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength ?? data.size;
  const type = channelKind === 'text' ? (['text', 'text-ack'].includes(frame?.type) ? frame.type : frame ? 'unknown' : 'non-json')
    : channelKind === 'file' ? (typeof data !== 'string' ? 'file-binary'
      : ['file-offer', 'file-accept', 'file-ack', 'file-end', 'file-saved', 'file-reject', 'file-cancel'].includes(frame?.type) ? frame.type : 'unknown-file')
      : 'unrecognized-channel';
  return { channelKind, channelLabel: channel.label, channelProtocol: channel.protocol, type,
    sequence: channelKind === 'text' && ['text', 'text-ack'].includes(type) && Number.isSafeInteger(frame?.sequence) ? frame.sequence : null,
    bytes, atMs: Date.now() };
}
