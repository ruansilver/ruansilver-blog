// Shared by the browser and server; codes select rooms, never authorize access.
export function normalizeRoomCode(value) {
  if (typeof value !== 'string') return null;
  const suffix = value.trim().replace(/^room-/i, '');
  return /^\d{12}$/.test(suffix) ? `Room-${suffix}` : null;
}
