import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { exitTransferRoom } from './transfer-room-controls.mjs';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Optional second desktop context for the physical Android text matrix. The
// original Android launcher remains a one-peer launcher unless opted in.
export async function createAndroidTextPeers({ browser, firstPage, firstErrors, base, roomCode, token }) {
  const extraContext = await browser.newContext({ viewport: { width: 1440, height: 900 },
    extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } });
  extraContext.setDefaultTimeout(20000);
  await extraContext.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await extraContext.addInitScript({ content: meshObserverScript });
  const extraPage = await extraContext.newPage(), extraErrors = [];
  extraPage.on('pageerror', error => extraErrors.push({ name: error.name }));
  const peers = await Promise.all([firstPage, extraPage].map(async (page, index) => {
    const session = await page.context().newCDPSession(page);
    const read = async (fn, arg = null) => {
      const result = await session.send('Runtime.evaluate', { expression: '(' + fn.toString() + ')(' + JSON.stringify(arg) + ')',
        returnByValue: true, awaitPromise: true, userGesture: false });
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    return { page, session, read, errors: index ? extraErrors : firstErrors };
  }));
  await extraPage.goto(base + '/transfer/?room=' + roomCode, { waitUntil: 'domcontentloaded' });
  await extraPage.waitForSelector('#transfer-app[data-controller-ready=true]');
  await extraPage.locator('[data-action=join-shared]').click();
  await until(() => peers[1].read(() => document.querySelector('#transfer-app')?.dataset.screen === 'chat' && !!window.__mesh.selfId), 'second desktop membership');

  const status = async peer => ({ ...await peer.read(() => ({
    screen: document.querySelector('#transfer-app')?.dataset.screen, selfId: window.__mesh.selfId,
    members: window.__mesh.members.map(({ memberId }) => memberId), epoch: performance.timeOrigin,
    peers: window.__mesh.pairs.map(({ index, remoteMemberId, pc, channels }) => ({ index, remoteMemberId,
      connection: pc.connectionState, channels: channels.map(channel => channel.readyState) })),
    frames: window.__mesh.frames.filter(frame => frame.channelKind === 'text'), errors: window.__mesh.errors,
    messageIds: Array.from(document.querySelectorAll('[data-message-id]'), row => row.dataset.messageId),
    messages: Array.from(document.querySelectorAll('[data-message-id].is-own:has(.transfer-message-text)'), row => ({
      id: row.dataset.messageId, targets: Array.from(row.querySelectorAll('[data-receipt-target]'), target => ({
        identity: JSON.parse(target.dataset.receiptTarget), memberId: target.dataset.memberId,
        ack: target.querySelector('[data-receipt-ack]').dataset.receiptAck,
        read: target.querySelector('[data-receipt-read]').dataset.receiptRead,
      })),
    })),
  })), pageErrors: peer.errors });

  return {
    async command(command) {
      assert.ok([0, 1].includes(command.peer), 'Select one known desktop text peer');
      const peer = peers[command.peer], { page, read } = peer;
      if (command.op === 'status') return status(peer);
      if (command.op === 'send') {
        assert.ok(typeof command.text === 'string' && command.text.length > 0 && command.text.length <= 1000);
        const hash = createHash('sha256').update(JSON.stringify(command.text)).digest('hex');
        await page.getByLabel('输入消息', { exact: true }).fill(command.text);
        await page.getByRole('button', { name: '发送', exact: true }).click();
        await until(() => read(hash => window.__mesh.frames.some(frame => frame.type === 'text' && frame.direction === 'sent' && frame.textSha256 === hash), hash), 'desktop sent exact text');
        return { textSha256: hash, state: await status(peer) };
      }
      if (command.op === 'read-text') {
        assert.ok(typeof command.memberId === 'string' && Number.isSafeInteger(command.sequence));
        await page.bringToFront();
        const box = await page.locator('[data-message-stream]').boundingBox();
        await page.mouse.move(box.x + 20, box.y + 20);
        await page.mouse.move(box.x + 60, box.y + 40, { steps: 5 });
        await until(() => read(({ memberId, sequence }) => window.__mesh.frames.some(frame => frame.type === 'text-read'
          && frame.direction === 'sent' && frame.remoteMemberId === memberId && frame.sequence === sequence), command), 'desktop exact read boundary');
        return status(peer);
      }
      if (command.op === 'retain-read') {
        assert.ok(typeof command.memberId === 'string' && Number.isSafeInteger(command.sequence));
        return read(({ memberId, sequence }) => {
          const pair = window.__mesh.pairs.find(pair => pair.remoteMemberId === memberId && pair.pc.connectionState === 'connected');
          if (!pair?.textChannel) throw Error('Missing native text channel');
          const channel = pair.textChannel, send = channel.send, data = JSON.stringify({ type: 'text-read', sequence });
          window.__retiredAndroidRead = () => {
            const result = { pairIndex: pair.index, memberId, sequence, readyState: channel.readyState, sent: false };
            if (channel.readyState !== 'closed') throw Error('Original channel must be closed before replay');
            try { Reflect.apply(send, channel, [data]); result.sent = true; }
            catch (error) { result.error = error.name; }
            return result;
          };
          return { pairIndex: pair.index, memberId, sequence, readyState: channel.readyState };
        }, command);
      }
      if (command.op === 'replay-retired-read') return read(() => window.__retiredAndroidRead());
      if (command.op === 'leave') {
        const before = await status(peer);
        // Mouse travel to Exit would itself read the pending text. Focus is
        // setup only; the actual action is a trusted browser Enter key.
        const dialogs = [];
        const dismiss = async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); };
        page.on('dialog', dismiss);
        await read(() => {
          window.__textPeerExitClicks = [];
          document.addEventListener('click', event => {
            if (event.target.closest?.('.transfer-chat-bar [data-action=exit]'))
              window.__textPeerExitClicks.push({ trusted: event.isTrusted, active: navigator.userActivation.isActive });
          }, { capture: true, once: true });
        });
        try {
          await page.locator('.transfer-chat-bar [data-action=exit]').focus();
          await page.keyboard.press('Enter');
          await until(() => read(() => document.querySelector('#transfer-app')?.dataset.screen === 'lobby'), 'keyboard exit');
          assert.deepEqual(dialogs, []);
          assert.deepEqual(await read(() => window.__textPeerExitClicks), [{ trusted: true, active: true }]);
          assert.equal(await read(() => document.querySelectorAll('.transfer-exit-dialog,[data-confirm-exit]').length), 0);
        } finally { page.off('dialog', dismiss); }
        await until(() => read(() => document.querySelector('#transfer-app')?.dataset.screen === 'lobby'
          && window.__mesh.pairs.every(pair => pair.pc.connectionState === 'closed')), 'desktop native channels closed');
        return { before, after: await status(peer), input: 'Desktop focus setup and trusted Enter without mouse movement', dialogs };
      }
      if (command.op === 'rejoin') {
        assert.equal((await status(peer)).screen, 'lobby');
        await page.getByLabel('房间码', { exact: true }).fill(roomCode);
        await until(() => read(() => document.querySelector('#transfer-app')?.dataset.screen === 'chat'), 'desktop rejoined');
        return status(peer);
      }
      throw Error('Unknown multi-peer text command');
    },
    async finish() {
      const result = [];
      for (const peer of peers) {
        if ((await status(peer)).screen === 'chat') await exitTransferRoom(peer.page);
        await until(() => peer.read(() => window.__mesh.pairs.every(pair => pair.pc.connectionState === 'closed')), 'desktop text owner cleanup');
        const state = await status(peer);
        assert.deepEqual(state.errors, []); assert.deepEqual(state.pageErrors, []);
        result.push(state);
        await peer.session.detach();
      }
      await extraContext.close();
      return { peers: result, extraContextClosed: true };
    },
  };
}
