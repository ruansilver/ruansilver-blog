import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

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
  const type = channelKind === 'text' ? (['text', 'text-ack', 'text-read'].includes(frame?.type) ? frame.type : frame ? 'unknown' : 'non-json')
    : channelKind === 'file' ? (typeof data !== 'string' ? 'file-binary'
      : ['file-offer', 'file-accept', 'file-ack', 'file-end', 'file-saved', 'file-reject', 'file-cancel'].includes(frame?.type) ? frame.type : 'unknown-file')
      : 'unrecognized-channel';
  const metadata = { channelKind, channelLabel: channel.label, channelProtocol: channel.protocol, type,
    sequence: channelKind === 'text' && ['text', 'text-ack', 'text-read'].includes(type) && Number.isSafeInteger(frame?.sequence) ? frame.sequence : null,
    bytes, atMs: Date.now() };
  if (channelKind === 'text' && type === 'text' && typeof frame.text === 'string') {
    metadata.textBytes = new TextEncoder().encode(frame.text).length;
    // JSON string encoding preserves individual UTF-16 code units, including
    // lone surrogates that TextEncoder(source) converts to U+FFFD.
    const digestBytes = new TextEncoder().encode(JSON.stringify(frame.text));
    // The returned object is retained by the observer. Digest completion adds
    // safe metadata without retaining the parsed frame or delaying native send.
    void Promise.resolve().then(() => crypto.subtle.digest('SHA-256', digestBytes)).then((digest) => {
      metadata.textSha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }).catch((error) => { metadata.textHashError = error.name; });
  }
  return metadata;
}

export async function verifyRtcOriginal(page, { observer = '__mesh', sequence, remoteMemberId, direction = 'received', text }) {
  await page.waitForFunction(({ observer, sequence, remoteMemberId, direction }) => {
    const frames = window[observer].frames.filter((frame) => frame.channelKind === 'text' && frame.type === 'text'
      && frame.sequence === sequence && frame.direction === direction
      && (remoteMemberId === undefined || frame.remoteMemberId === remoteMemberId));
    if (frames.some((frame) => frame.textHashError)) throw new Error('RTC original digest failed');
    return frames.length > 0 && frames.every((frame) => frame.textSha256);
  }, { observer, sequence, remoteMemberId, direction });
  const frames = await page.evaluate(({ observer, sequence, remoteMemberId, direction }) => window[observer].frames
    .filter((frame) => frame.channelKind === 'text' && frame.type === 'text' && frame.sequence === sequence
      && frame.direction === direction && (remoteMemberId === undefined || frame.remoteMemberId === remoteMemberId))
    .map(({ textSha256, textBytes }) => ({ textSha256, textBytes })), { observer, sequence, remoteMemberId, direction });
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], { textSha256: createHash('sha256').update(JSON.stringify(text)).digest('hex'), textBytes: Buffer.byteLength(text) });
}
