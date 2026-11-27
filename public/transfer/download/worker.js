// Only virtual, same-origin download navigations are handled. No file storage,
// network forwarding or whole-file buffering; the browser owns final saving.
const pending = new Map();
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCOPE = '/transfer/download/';
const PENDING_TIMEOUT_MS = 30_000;
const OWNER_PENDING_MAX = 6;
const PENDING_MAX = 64;

function remove(token, cancel = true) {
  const entry = pending.get(token);
  if (!entry) return;
  pending.delete(token); clearTimeout(entry.timer);
  if (cancel) void entry.stream.cancel(new DOMException('Download registration expired', 'AbortError')).catch(() => {}).finally(entry.done);
  else entry.done();
  entry.port.close();
}

// Keep old event owners through active responses. Do not claim unrelated pages
// or force an update over their download streams.
self.addEventListener('message', event => {
  const message = event.data;
  const source = event.source;
  const port = event.ports[0];
  const reply = type => port?.postMessage({ version: 1, type, token: message?.token });
  let sourceUrl;
  try { sourceUrl = new URL(source?.url); } catch { /* Reject non-window senders. */ }
  // Client.url is the document's creation URL, not its current SPA route.
  // Trust the same-origin window identity; removal remains bound to its id.
  if (!source || source.type !== 'window' || sourceUrl?.origin !== self.location.origin
    || typeof source.id !== 'string' || !source.id || message?.version !== 1 || !TOKEN.test(message.token)) {
    reply('error'); port?.close();
    if (message?.stream instanceof ReadableStream && !message.stream.locked) void message.stream.cancel().catch(() => {});
    return;
  }
  if (message.type === 'remove') {
    if (pending.get(message.token)?.ownerId === source.id) remove(message.token);
    return;
  }
  if (message.type !== 'register' || !port) {
    reply('error'); port?.close();
    if (message.stream instanceof ReadableStream && !message.stream.locked) void message.stream.cancel().catch(() => {});
    return;
  }
  const ownerCount = [...pending.values()].filter(item => item.ownerId === source.id).length;
  if (pending.has(message.token) || pending.size >= PENDING_MAX || ownerCount >= OWNER_PENDING_MAX
    || !(message.stream instanceof ReadableStream) || message.stream.locked
    || !Number.isSafeInteger(message.sizeBytes) || message.sizeBytes < 0
    || typeof message.name !== 'string' || !message.name || message.name.length > 255
    || /[/\\\u0000-\u001f\u007f]/.test(message.name)) {
    reply('error'); port.close();
    if (message.stream instanceof ReadableStream && !message.stream.locked) void message.stream.cancel().catch(() => {});
    return;
  }
  let done;
  const lifetime = new Promise(resolve => { done = resolve; });
  const timer = setTimeout(() => remove(message.token), PENDING_TIMEOUT_MS);
  pending.set(message.token, { stream: message.stream, name: message.name, sizeBytes: message.sizeBytes,
    ownerId: source.id, port, timer, done });
  event.waitUntil(lifetime);
  reply('registered');
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE) || url.pathname === `${SCOPE}worker.js`) return;
  const token = url.pathname.slice(SCOPE.length);
  if (!TOKEN.test(token)) return;
  const entry = pending.get(token);
  if (event.request.method !== 'GET' || event.request.mode !== 'navigate' || !entry || url.search) {
    event.respondWith(new Response('Download expired', { status: 410, headers: { 'Cache-Control': 'no-store' } }));
    return;
  }
  // One use: a second navigation cannot obtain another copy of the stream.
  pending.delete(token); clearTimeout(entry.timer); entry.done();
  const encodedName = encodeURIComponent(entry.name.toWellFormed()).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const reader = entry.stream.getReader();
  let finished;
  const lifetime = new Promise(resolve => { finished = resolve; });
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) { controller.close(); reader.releaseLock(); finished(); }
        else controller.enqueue(result.value);
      } catch (error) { controller.error(error); reader.releaseLock(); finished(); }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); }
      finally { reader.releaseLock(); finished(); }
    },
  }, { highWaterMark: 0 });
  event.waitUntil(lifetime);
  event.respondWith(new Response(body, { headers: {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
    'Content-Length': String(entry.sizeBytes), 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  } }));
  entry.port.postMessage({ version: 1, type: 'consumed', token }); entry.port.close();
});
