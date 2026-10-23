// The prefix is optional on input and case-insensitive; the suffix is 12 digits.
// A room code selects a room and never serves as an authentication credential.
export function normalizeRoomCode(value) {
  if (typeof value !== 'string') return null;
  const suffix = value.trim().replace(/^room-/i, '');
  return /^\d{12}$/.test(suffix) ? `Room-${suffix}` : null;
}

export function generateRoomCode() {
  // Rejection sampling avoids modulo bias. 256 has 25 complete sets of 10.
  let digits = '';
  while (digits.length < 12) {
    for (const byte of crypto.getRandomValues(new Uint8Array(24))) {
      if (byte < 250) digits += String(byte % 10);
      if (digits.length === 12) break;
    }
  }
  return `Room-${digits}`;
}
