export { normalizeRoomCode, isLegacyRoomCode } from '../../src/lib/transfer/room-code.mjs';

export function generateRoomCode() {
  // Rejection sampling avoids modulo bias. 256 has 25 complete sets of 10.
  let digits = '';
  while (digits.length < 6) {
    for (const byte of crypto.getRandomValues(new Uint8Array(12))) {
      if (byte < 250) digits += String(byte % 10);
      if (digits.length === 6) break;
    }
  }
  return digits;
}
