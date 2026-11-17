import assert from 'node:assert/strict';

// Delay one original 200 response until after cancellation and the next real
// accept click. A cancelled navigation must never spend that click's native
// download allowance. No response, stream, RTC frame or browser policy changes.
export async function holdCancelledDownloadNavigation({ source, receiver, until, registerCleanup }) {
  const worker = receiver.context().serviceWorkers().find(item => new URL(item.url()).pathname === '/transfer/download/worker.js');
  assert.ok(worker);
  const session = await receiver.context().newCDPSession(receiver);
  const requests = new Map(), events = [];
  session.on('Network.requestWillBeSent', event => {
    if (!event.request.url.includes('/transfer/download/')) return;
    requests.set(event.requestId, event.request.url);
    events.push({ kind: 'request', url: event.request.url, frameId: event.frameId, loaderId: event.loaderId, atMs: Date.now() });
  });
  session.on('Network.loadingFailed', event => {
    const url = requests.get(event.requestId);
    if (url) events.push({ kind: 'cancelled', url, errorText: event.errorText, cancelled: event.canceled, atMs: Date.now() });
  });
  await session.send('Network.enable');
  let disposed = false;
  const dispose = async () => {
    if (disposed) return; disposed = true;
    await Promise.allSettled([
      source.evaluate(() => window.__cancelledNavigationSource?.restore()),
      receiver.evaluate(() => window.__cancelledNavigationReceiver?.restore()),
      worker.evaluate(() => self.__cancelledNavigationResponse?.restore()),
    ]);
    await session.detach().catch(() => {});
  };
  // Register before installing any hook; teardown restores even a failed gate.
  registerCleanup(dispose);
  await worker.evaluate(() => {
    const prototype = FetchEvent.prototype, respondWith = prototype.respondWith;
    const state = self.__cancelledNavigationResponse = {};
    state.restore = () => { prototype.respondWith = respondWith; state.release?.(); };
    prototype.respondWith = function(response) {
      if (!new URL(this.request.url).pathname.startsWith('/transfer/download/')) return Reflect.apply(respondWith, this, [response]);
      prototype.respondWith = respondWith;
      state.url = this.request.url;
      const gate = new Promise(resolve => { state.release = () => { state.releasedAtMs ??= Date.now(); resolve(); }; });
      return Reflect.apply(respondWith, this, [Promise.resolve(response).then(async original => {
        state.status = original.status; state.heldAtMs = Date.now(); await gate; return original;
      })]);
    };
  });
  await source.evaluate(() => {
    const channel = window.__downloadProbe.channels.findLast(item => item.label === 'transfer-file-v1' && item.readyState === 'open');
    const send = channel.send;
    const state = window.__cancelledNavigationSource = {};
    state.restore = () => { channel.send = send; state.release?.(); };
    channel.send = function(data) {
      const frame = typeof data === 'string' ? JSON.parse(data) : null;
      if (frame?.type !== 'file-source-reject' || frame.reason !== 'unavailable') return Reflect.apply(send, this, [data]);
      channel.send = send; state.heldAtMs = Date.now();
      state.release = () => { state.release = null; state.releasedAtMs = Date.now(); return Reflect.apply(send, channel, [data]); };
    };
  });
  let response;
  return {
    async releaseRejection() {
      response = await until(async () => worker.evaluate(() => {
        const state = self.__cancelledNavigationResponse;
        return state.status === 200 && { url: state.url, status: state.status, heldAtMs: state.heldAtMs };
      }), 15000);
      await source.waitForFunction(() => typeof window.__cancelledNavigationSource?.release === 'function', null, { polling: 100 });
      await source.evaluate(() => window.__cancelledNavigationSource.release());
    },
    async afterCleanup() {
      // While the original headers are still held, ERR_ABORTED can only be
      // cancellation, not Chrome's ordinary navigation-to-download handoff.
      await until(() => events.find(event => event.kind === 'cancelled' && event.url === response.url && event.cancelled), 15000);
      await receiver.evaluate(() => {
        const prototype = HTMLIFrameElement.prototype, descriptor = Object.getOwnPropertyDescriptor(prototype, 'src');
        const state = window.__cancelledNavigationReceiver = {};
        state.restore = () => { Object.defineProperty(prototype, 'src', descriptor); state.release?.(); };
        Object.defineProperty(prototype, 'src', { ...descriptor, set(value) {
          if (!String(value).startsWith('/transfer/download/')) return Reflect.apply(descriptor.set, this, [value]);
          Object.defineProperty(prototype, 'src', descriptor);
          state.url = new URL(value, location.href).href; state.heldAtMs = Date.now();
          state.release = () => { state.release = null; state.releasedAtMs = Date.now(); return Reflect.apply(descriptor.set, this, [value]); };
        } });
      });
    },
    async afterAccept() {
      await receiver.waitForFunction(() => typeof window.__cancelledNavigationReceiver?.release === 'function', null, { polling: 100 });
      const next = await receiver.evaluate(() => ({ url: window.__cancelledNavigationReceiver.url,
        heldAtMs: window.__cancelledNavigationReceiver.heldAtMs, click: window.__downloadProbe.clicks.at(-1) }));
      assert.deepEqual({ action: next.click.action, trusted: next.click.trusted, active: next.click.active },
        { action: 'accept-file', trusted: true, active: true });
      await worker.evaluate(() => self.__cancelledNavigationResponse.release());
      const releasedAtMs = await worker.evaluate(() => self.__cancelledNavigationResponse.releasedAtMs);
      await receiver.evaluate(() => window.__cancelledNavigationReceiver.release());
      return { response: { ...response, releasedAtMs }, next, native: events,
        scope: 'Original unavailable response held through cleanup and the next trusted accept; cancellation observed before releasing its headers. Next native navigation and system SHA remain required.' };
    },
    dispose,
  };
}
