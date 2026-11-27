// This capability is declared only after the room server advertises support.
// A missing version means unknown support, never a negative read receipt.
export const TEXT_READ_VERSION = 1;

export function isTextReadFrame(frame) {
  return frame && typeof frame === 'object' && !Array.isArray(frame)
    && Object.keys(frame).sort().join(',') === 'sequence,type'
    && frame.type === 'text-read' && Number.isSafeInteger(frame.sequence) && frame.sequence > 0;
}
