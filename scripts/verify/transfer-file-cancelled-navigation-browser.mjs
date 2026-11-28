import assert from 'node:assert/strict';

// Delay one original 200 response until after cancellation and the next real
// receive action. A cancelled navigation must never spend that click's native
// download allowance. No response, stream, RTC frame or browser policy changes.
export async function holdCancelledDownloadNavigation({ receiver, until, registerCleanup }) {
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
  let response, cancellation;
  return {
    async beforeCancellation() {
      response = await until(async () => worker.evaluate(() => {
        const state = self.__cancelledNavigationResponse;
        return state.status === 200 && { url: state.url, status: state.status, heldAtMs: state.heldAtMs };
      }), 15000);
      return response;
    },
    async afterCleanup() {
      // While the original headers are still held, ERR_ABORTED can only be
      // cancellation, not Chrome's ordinary navigation-to-download handoff.
      cancellation = await until(() => events.find(event => event.kind === 'cancelled' && event.url === response.url
        && event.cancelled && event.errorText === 'net::ERR_ABORTED'), 15000);
      assert.equal(await worker.evaluate(() => self.__cancelledNavigationResponse.releasedAtMs), undefined);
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
    async afterAccept(action) {
      await receiver.waitForFunction(() => typeof window.__cancelledNavigationReceiver?.release === 'function', null, { polling: 100 });
      const next = await receiver.evaluate(() => ({ url: window.__cancelledNavigationReceiver.url,
        heldAtMs: window.__cancelledNavigationReceiver.heldAtMs, click: window.__downloadProbe.clicks.at(-1) }));
      assert.deepEqual({ action: next.click.action, trusted: next.click.trusted, active: next.click.active },
        { action, trusted: true, active: true });
      assert.equal(await worker.evaluate(() => self.__cancelledNavigationResponse.releasedAtMs), undefined);
      await worker.evaluate(() => self.__cancelledNavigationResponse.release());
      const releasedAtMs = await worker.evaluate(() => self.__cancelledNavigationResponse.releasedAtMs);
      next.releasedAtMs = await receiver.evaluate(() => {
        window.__cancelledNavigationReceiver.release(); return window.__cancelledNavigationReceiver.releasedAtMs;
      });
      assert.notEqual(next.url, response.url);
      assert.ok(response.heldAtMs <= next.heldAtMs && next.heldAtMs <= releasedAtMs && releasedAtMs <= next.releasedAtMs);
      return { response: { ...response, releasedAtMs }, cancellation, next, native: events,
        scope: 'Original 200 response held through waiting cancellation and the next trusted receive action; cancellation observed before releasing its headers. Next native navigation and system SHA remain required.' };
    },
    dispose,
  };
}
