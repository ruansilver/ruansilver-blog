// Shared by the browser and server; codes select rooms, never authorize access.
export function normalizeRoomCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim();
  return /^\d{6}$/.test(code) ? code : null;
}

// Recognition only: an old code must never be shortened or routed to a new room.
export function isLegacyRoomCode(value) {
  return typeof value === 'string' && /^(?:room-)?\d{12}$/i.test(value.trim());
}
