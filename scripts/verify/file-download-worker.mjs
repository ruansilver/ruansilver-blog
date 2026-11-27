import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';

// Exercise the real worker handlers with injected browser-owned Client values
// and a controllable clock. Native browser/SPA coverage lives in diagnosis.
export async function verifyDownloadWorker(worker, pass) {
  const handlers = new Map(), timers = new Map();
  const origin = 'https://download.test';
  runInNewContext(worker.toString(), {
    self: { location: { origin }, addEventListener: (type, handler) => handlers.set(type, handler) },
    URL, ReadableStream, Response, DOMException,
    setTimeout: (callback, ms) => { const id = randomUUID(); timers.set(id, { callback, ms }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  const owner = (id = 'window-a', pathname = '/') => ({ id, url: origin + pathname, type: 'window' });
  function register(source = owner(), extra = {}, bytes) {
    const result = { replies: [], cancelled: false, closed: false, token: extra.token ?? randomUUID() };
    const stream = new ReadableStream({
      start(controller) { if (bytes) { controller.enqueue(bytes); controller.close(); } },
      cancel() { result.cancelled = true; },
    });
    const port = { postMessage: value => result.replies.push(value.type), close: () => { result.closed = true; } };
    handlers.get('message')({ source, ports: [port],
      data: { version: 1, type: 'register', token: result.token, name: 'test.bin', sizeBytes: bytes?.length ?? 1, stream, ...extra },
      waitUntil: promise => { result.lifetime = promise; },
    });
    return result;
  }
  function remove(source, token) {
    handlers.get('message')({ source, ports: [], data: { version: 1, type: 'remove', token } });
  }
  async function fetchToken(token, overrides = {}) {
    let response;
    handlers.get('fetch')({ request: { url: origin + '/transfer/download/' + token, method: 'GET', mode: 'navigate', ...overrides },
      respondWith: value => { response = value; }, waitUntil() {},
    });
    return response;
  }
  function accepted(result) { assert.deepEqual(result.replies, ['registered']); }
  async function removed(source, result) {
    remove(source, result.token); await result.lifetime;
    assert.equal(result.cancelled, true); assert.equal(result.closed, true);
  }

  for (const pathname of ['/', '/blog/example/', '/transfer/']) {
    const source = owner('navigation-owner', pathname), entry = register(source);
    accepted(entry); await removed(source, entry);
  }
  pass('worker-spa-creation-url', { boundary: 'VM Client identity; real SPA is verified separately' });

  for (const source of [null, { ...owner(), url: 'invalid' }, { ...owner(), url: 'https://other.test/transfer/' },
    { ...owner(), type: 'worker' }, { ...owner(), type: 'sharedworker' }, { ...owner(), id: '' }, { ...owner(), id: undefined }]) {
    const entry = register(source, { url: origin + '/transfer/', ownerId: 'window-a' });
    assert.deepEqual(entry.replies, ['error']); assert.equal(entry.cancelled, true); assert.equal(entry.closed, true);
  }
  pass('worker-rejects-invalid-origin-window-and-id');

  const entry = register(owner()); accepted(entry);
  remove(owner('window-b'), entry.token);
  const duplicate = register(owner('window-b'), { token: entry.token });
  assert.deepEqual(duplicate.replies, ['error']); assert.equal(entry.cancelled, false);
  await removed(owner(), entry);
  assert.equal((await fetchToken(entry.token)).status, 410);
  pass('worker-owner-isolation-duplicate-and-cancelled-token');

  const entries = Array.from({ length: 64 }, (_, index) => {
    const source = owner('owner-' + Math.floor(index / 6)), item = register(source);
    accepted(item); return { source, item };
  });
  for (const source of [owner('owner-0'), owner('extra-owner')]) {
    const overflow = register(source); assert.deepEqual(overflow.replies, ['error']); assert.equal(overflow.cancelled, true);
  }
  await removed(entries[0].source, entries[0].item);
  const reused = register(entries[0].source); accepted(reused);
  assert.equal(timers.size, 64);
  for (const { callback, ms } of [...timers.values()]) { assert.equal(ms, 30000); callback(); }
  await Promise.all([...entries.map(({ item }) => item.lifetime), reused.lifetime]);
  assert.equal(timers.size, 0);
  assert.ok(entries.every(({ item }) => item.cancelled && item.closed));
  assert.equal((await fetchToken(reused.token)).status, 410);
  pass('worker-owner-global-capacity-expiry-and-reuse', { clock: 'Injected 30000ms timeout callbacks' });

  const payload = new Uint8Array([7, 8, 9]), consumed = register(owner(), {}, payload);
  accepted(consumed);
  for (const overrides of [{ method: 'POST' }, { mode: 'cors' }, { url: origin + '/transfer/download/' + consumed.token + '?extra=1' }]) {
    assert.equal((await fetchToken(consumed.token, overrides)).status, 410);
    assert.deepEqual(consumed.replies, ['registered']);
  }
  const response = await fetchToken(consumed.token);
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), payload);
  assert.deepEqual(consumed.replies, ['registered', 'consumed']);
  assert.equal((await fetchToken(consumed.token)).status, 410);
  assert.equal(timers.size, 0);
  pass('worker-navigation-only-and-one-use-consumption');
}
