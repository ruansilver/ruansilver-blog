export function traceAndroidRoom() {
  window.__s089 = { events: [], sockets: [], rtc: [] };
  const record = (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('#transfer-app')) return;
    const entry = { type: event.type, atMs: performance.now(), trusted: event.isTrusted, id: target.id, action: target.dataset.action, key: event.key, keyCode: event.keyCode, isComposing: event.isComposing, inputType: event.inputType };
    const digest = (name, value) => {
      if (typeof value !== 'string') return;
      const bytes = new TextEncoder().encode(value);
      entry[name + 'Bytes'] = bytes.byteLength;
      void crypto.subtle.digest('SHA-256', bytes).then((hash) => {
        entry[name + 'Sha256'] = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      });
    };
    if ('value' in target) digest('value', target.value);
    digest('data', event.data);
    window.__s089.events.push(entry);
  };
  for (const type of ['pointerdown','click','focusin','beforeinput','input','change','compositionstart','compositionupdate','compositionend','keydown','keyup','cancel','close']) document.addEventListener(type, record, true);
  window.__s089.navigation = [];
  for (const type of ['astro:before-preparation', 'astro:before-swap', 'astro:page-load']) document.addEventListener(type, () => window.__s089.navigation.push({ type, atMs: performance.now() }));
  window.addEventListener('popstate', (event) => window.__s089.navigation.push({ type: event.type, trusted: event.isTrusted, panel: event.state?.__rsTransferPanel?.panel, atMs: performance.now() }), true);
  const OriginalWebSocket = window.WebSocket;
  window.WebSocket = class TracedWebSocket extends OriginalWebSocket { constructor(url, protocols) { super(url, protocols); const item = { url: String(url), atMs: performance.now(), state: 'created' }; window.__s089.sockets.push(item); this.addEventListener('open', () => { item.state = 'open'; }); this.addEventListener('close', () => { item.state = 'closed'; }); this.addEventListener('error', () => { item.state = 'error'; }); this.addEventListener('message', (event) => { let data; try { data = JSON.parse(event.data); } catch { data = {}; } window.__s089.sockets.push({ direction: 'in', url: String(url), atMs: performance.now(), type: data && data.type, ok: data && data.ok, error: data && data.error }); }); const originalSend = this.send.bind(this); this.send = (data) => { let parsed; try { parsed = JSON.parse(data); } catch { parsed = {}; } window.__s089.sockets.push({ direction: 'out', url: String(url), atMs: performance.now(), type: parsed && parsed.type, ok: parsed && parsed.ok, error: parsed && parsed.error }); return originalSend(data); }; } };
  const OriginalRtc = window.RTCPeerConnection;
  if (OriginalRtc) window.RTCPeerConnection = class TracedPeerConnection extends OriginalRtc { constructor(...args) { super(...args); const item = { atMs: performance.now(), state: 'new', ice: this.iceConnectionState }; window.__s089.rtc.push(item); for (const name of ['connectionstatechange','iceconnectionstatechange','signalingstatechange']) this.addEventListener(name, () => { item.state = this.connectionState; item.ice = this.iceConnectionState; item.signaling = this.signalingState; }); this.addEventListener('datachannel', (event) => window.__s089.rtc.push({ atMs: performance.now(), event: 'datachannel', label: event.channel && event.channel.label })); } };
}

export function observeAndroidRoomExit() {
  const proof = window.__androidExit = { leaves: 0, pagehide: 0, swaps: 0, clicks: [], appConfirmations: 0 };
  // Wrap the current instances: Android traceAndroidRoom binds an own send
  // method during construction, so a later prototype patch would miss it.
  for (const socket of window.__mesh.sockets) {
    const send = socket.send;
    socket.send = function(data) {
      const value = Reflect.apply(send, this, [data]);
      if (typeof data === 'string' && JSON.parse(data).type === 'leave') proof.leaves++;
      return value;
    };
  }
  addEventListener('pagehide', () => proof.pagehide++);
  document.addEventListener('astro:before-swap', () => proof.swaps++);
  document.addEventListener('click', event => {
    if (event.target.closest?.('.transfer-chat-bar [data-action=exit]')) proof.clicks.push({ trusted: event.isTrusted, active: navigator.userActivation.isActive });
  }, true);
  const observer = new MutationObserver(() => {
    if (document.querySelector('.transfer-exit-dialog,[data-confirm-exit]')) proof.appConfirmations++;
  });
  observer.observe(document.querySelector('#transfer-app'), { subtree: true, childList: true });
}
