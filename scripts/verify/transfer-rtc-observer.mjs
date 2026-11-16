import { rtcFrameMetadata } from './transfer-rtc-frame-metadata.mjs';

// Installed only in isolated RTC verification contexts.
export function observeRtc() {
  const observed = window.__rtc = { pcs: [], channels: [], sockets: [], frames: [], states: [], dropAcks: false, throwText: false, holdRemote: false, releases: [], remoteStarted: 0, remoteSettled: 0, wsSends: 0 };
  function channel(channel) {
    observed.channels.push(channel);
    const send = channel.send.bind(channel);
    channel.__nativeSend = send;
    channel.send = (data) => {
      const frame = Object.assign(rtcFrameMetadata(channel, data), { direction: 'sent' });
      observed.frames.push(frame);
      if (frame.channelKind === 'text' && observed.dropAcks && frame.type === 'text-ack') { frame.outcome = 'injected-drop'; return; }
      if (frame.channelKind === 'text' && observed.throwText && frame.type === 'text') {
        frame.outcome = 'injected-throw'; throw new DOMException('Injected send failure', 'OperationError');
      }
      try { send(data); frame.outcome = 'native-send'; }
      catch (error) { frame.outcome = 'native-error'; throw error; }
    };
    channel.addEventListener('message', ({ data, isTrusted }) => {
      observed.frames.push(Object.assign(rtcFrameMetadata(channel, data), { direction: 'received', trusted: isTrusted }));
    });
  }
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) {
      super(...args); observed.pcs.push(this);
      this.addEventListener('datachannel', (event) => channel(event.channel));
      this.addEventListener('connectionstatechange', () => observed.states.push({ state: this.connectionState, atMs: Date.now() }));
    }
    createDataChannel(...args) { const result = super.createDataChannel(...args); channel(result); return result; }
    async setRemoteDescription(...args) {
      observed.remoteStarted++;
      try {
        if (observed.holdRemote) await new Promise((resolve) => observed.releases.push(resolve));
        return await super.setRemoteDescription(...args);
      } finally { observed.remoteSettled++; }
    }
  };
  const NativeWS = window.WebSocket;
  window.WebSocket = class extends NativeWS {
    constructor(...args) { super(...args); observed.sockets.push(this); }
    send(data) { observed.wsSends++; return super.send(data); }
  };
}

// One init script fixes initialization order; separate addInitScript calls have no ordering contract.
export const rtcObserverScript = `${rtcFrameMetadata}\n(${observeRtc})();`;
