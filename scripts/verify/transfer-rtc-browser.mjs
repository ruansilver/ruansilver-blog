import { exitTransferRoom, readTransferRoomCode, setTranslationLanguage } from './transfer-room-controls.mjs';
import { messageVisibleText, normalizeMessageText } from './message-markdown-text.mjs';
import { verifyRtcOriginal } from './transfer-rtc-frame-metadata.mjs';
import { blockProductFileOffers } from './transfer-file-test-helpers.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { rtcObserverScript } from './transfer-rtc-observer.mjs';
import { verifyFileChannelObservation } from './transfer-rtc-file-observation.mjs';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';

function observeRoomMetadata() {
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(data);
        if (['join-accepted', 'resume-accepted'].includes(frame.type)) window.__rtc.room = {
          memberId: frame.memberId, acceptance: frame.type,
          rtcGeneration: frame.members.find(member => member.memberId === frame.memberId).rtcGeneration,
        };
        if (frame.members) window.__rtc.members = frame.members;
      });
    }
  };
}

// All happy-path traffic uses the actual product and native browser RTC. The
// observer records sizes/states only. Deliberate faults below are labelled.
export async function verifyRtcBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [], pages = [], errors = [], signals = [];
  const report = { browser: browser.version(), checks: [], screenshots: [],
    boundary: 'Local real signed JWT/JWKS -> Pages -> independent DO; native direct RTC in independent BrowserContexts. Three-member partial-failure probe is not the complete six-member S029 matrix. No cloud/TURN/physical-device claim.' };
  let stage;
  async function check(name, work) { stage = name; await work(); report.checks.push(name); console.log(`PASS RTC: ${name}`); }
  async function pageFor(sub, lifetimeSeconds = 900) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub, exp: Math.floor(Date.now() / 1000) + lifetimeSeconds }) } });
    contexts.push(context); context.setDefaultTimeout(20000);
    await context.addInitScript({ content: `${rtcObserverScript}\n(${observeRoomMetadata})();` });
    const page = await context.newPage(); pages.push(page);
    page.on('pageerror', (error) => errors.push(error.name));
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      const frame = JSON.parse(payload);
      if (frame.type === 'rtc-signal') {
        assert.ok(readRtcSignal(frame, 'targetMemberId'));
        signals.push({ type: frame.description?.type ?? (frame.candidate === null ? 'ice-end' : 'candidate'), bytes: Buffer.byteLength(payload), atMs: Date.now() });
      } else assert.ok(['join', 'resume', 'leave', 'rename'].includes(frame.type));
    }));
    return page;
  }
  const open = async (page) => {
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
  };
  const count = (page, number) => page.waitForFunction((number) => document.querySelector('[data-member-count]')?.textContent === `${number}/6`, number);
  const connected = (page) => page.waitForSelector('#transfer-app[data-connection="connected"]');
  const messages = async (page) => (await page.locator('.transfer-message-text').allTextContents()).map(normalizeMessageText);
  async function assertMessages(page, originals) {
    assert.deepEqual(await messages(page), originals.map(messageVisibleText));
    const rows = await page.locator('[data-message-id]:has(.transfer-message-text)').evaluateAll((rows) => rows.map((row) => ({
      id: row.dataset.messageId, direction: row.classList.contains('is-own') ? 'sent' : 'received' })));
    for (const [index, row] of rows.entries()) await verifyRtcOriginal(page, { observer: '__rtc',
      sequence: Number(row.id.split(':').at(-1)), direction: row.direction, text: originals[index] });
  }
  const messageCount = (page, number) => page.waitForFunction((number) => document.querySelectorAll('.transfer-message-text').length === number, number);
  const send = async (page, text) => { await page.getByLabel('输入消息').fill(text); await page.getByLabel('输入消息').press('Enter'); };
  const exit = async (page) => { await exitTransferRoom(page); };
  const join = async (page, code) => {
    await open(page); await page.getByLabel('房间码', { exact: true }).fill(code);
     await count(page, 2);
  };
  async function closed(page) {
    await page.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
      && window.__rtc.channels.every((channel) => channel.readyState === 'closed'));
  }
  const twoWayOriginal = '<img src=x onerror="window.__injected=1">\n你好 English 🙂 é\nconst x = `https://example.org/a?x=1&y=2`;';
  let a, b, c, code;
  try {
    a = await pageFor('rtc-a'); await open(a);
    await a.getByRole('button', { name: '创建房间', exact: true }).click(); await count(a, 1);
    code = await readTransferRoomCode(a);
    await check('native single-member send failure preserves exact draft and unsent attachment', async () => {
      await a.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata only') });
      await send(a, '  原文草稿 🌏\ncode();  ');
      assert.equal(await a.getByLabel('输入消息').inputValue(), '  原文草稿 🌏\ncode();  ');
      assert.match(await a.locator('[data-compose-notice]').textContent(), /暂时无法发送/);
      assert.equal(await a.locator('.transfer-message-text').count(), 0);
    });
    b = await pageFor('rtc-b'); await join(b, code);
    await check('two independent product browsers establish one native reliable ordered text and file channel per pair', async () => {
      await Promise.all([connected(a), connected(b)]);
      for (const page of [a, b]) {
        await page.waitForFunction(() => window.__rtc.channels.length === 2
          && ['transfer-text-v1', 'transfer-file-v1'].every((label) => window.__rtc.channels.filter((dc) => dc.label === label && dc.protocol === label && dc.readyState === 'open').length === 1));
        const state = await page.evaluate(() => ({ pcs: window.__rtc.pcs.map((pc) => ({ connection: pc.connectionState, signaling: pc.signalingState })),
          channels: window.__rtc.channels.map((channel) => ({ ready: channel.readyState, ordered: channel.ordered, retries: channel.maxRetransmits,
            lifetime: channel.maxPacketLifeTime, label: channel.label, protocol: channel.protocol })) }));
        assert.deepEqual(state.pcs, [{ connection: 'connected', signaling: 'stable' }]);
        assert.deepEqual([...state.channels].sort((a, b) => a.label.localeCompare(b.label)), ['transfer-file-v1', 'transfer-text-v1'].map((label) => ({ ready: 'open', ordered: true, retries: null, lifetime: null, label, protocol: label })));
        (report.nativeConnections ??= []).push(state);
      }
      assert.equal(await a.getByLabel('输入消息').inputValue(), '  原文草稿 🌏\ncode();  ');
      assert.match(await a.locator('[data-pending-files]').textContent(), /unsent.txt/);
    });
    await check('native file control and binary observation preserve the text channel', async () => {
      report.fileObservation = await verifyFileChannelObservation(a, b, 'rtc');
    });
    await check('bidirectional exact Unicode/multiline/code/URL/literal HTML; receiver ACK is distinct from send', async () => {
      await a.getByLabel('输入消息').press('Enter'); await messageCount(b, 1);
      await setTranslationLanguage(b, 'en');
      await send(b, twoWayOriginal); await messageCount(a, 2);
      await assertMessages(a, ['  原文草稿 🌏\ncode();  ', twoWayOriginal]);
      await assertMessages(b, ['  原文草稿 🌏\ncode();  ', twoWayOriginal]);
      assert.equal(await a.locator('.transfer-message-text img').count(), 0);
      assert.equal(await a.evaluate(() => window.__injected), undefined);
      await a.waitForFunction(() => document.querySelector('[data-message-delivery] [data-receipt-ack]')?.dataset.receiptAck === 'confirmed');
      assert.equal(await a.locator('[data-compose-notice]').textContent(), '');
      assert.equal(await a.locator('[data-direction=send] details').count(), 0);
      assert.equal(await a.locator('[data-direction=send] [data-file-peer]').isVisible(), true);
      assert.equal(await a.locator('[data-pending-files] li').count(), 0);
      assert.equal(await a.locator('[data-direction=send]').count(), 1);
      await b.locator('[data-direction=receive][data-file-phase=available]').waitFor();
      const shot = path.join(out, 'native-two-way-text.png'); await a.screenshot({ path: shot }); report.screenshots.push(shot);
    });
    await check('actual browser paste and repeated product sends preserve source order', async () => {
      await a.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await a.evaluate(() => navigator.clipboard.writeText('粘贴\n🌏 clipboard'));
      await a.getByLabel('输入消息').focus(); await a.keyboard.press('Control+V');
      assert.equal(await a.getByLabel('输入消息').inputValue(), '粘贴\n🌏 clipboard');
      await a.getByLabel('输入消息').press('Enter');
      for (let index = 0; index < 8; index++) await send(a, `ordered-${index}`);
      await messageCount(b, 11);
      await assertMessages(b, ['  原文草稿 🌏\ncode();  ', twoWayOriginal,
        '粘贴\n🌏 clipboard', ...Array.from({ length: 8 }, (_, index) => `ordered-${index}`)]);
    });
    await check('authoritative rename updates old message signature without losing editor/draft/file/scroll', async () => {
      report.fileAdmissionInjection = await blockProductFileOffers(a);
      await a.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('independently blocked actual File') });
      await a.getByLabel('输入消息').fill('keep draft');
      // Establish actual reading after the previous sends and composer layout
      // settle; a raw scrollTop write can race the pending following restore.
      await a.evaluate(async () => {
        await document.fonts.ready;
        const stream = document.querySelector('[data-message-stream]');
        await Promise.all(stream.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {})));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      await a.locator('[data-message-stream]').hover(); await a.mouse.wheel(0, -10000);
      await a.waitForFunction(() => document.querySelector('[data-message-stream]').scrollTop === 0);
      await a.evaluate(() => { const stream = document.querySelector('[data-message-stream]');
        window.__rtc.originalMessageNode = stream.firstElementChild; window.__rtc.scrollTop = stream.scrollTop;
        window.__rtc.renameReading = [];
        window.__rtc.noteRenameReading = phase => window.__rtc.renameReading.push({ phase, top: stream.scrollTop,
          height: stream.scrollHeight, viewport: stream.clientHeight, at: performance.now() });
        window.__rtc.noteRenameReading('captured');
        stream.addEventListener('scroll', () => window.__rtc.noteRenameReading('scroll'), { passive: true }); });
      await a.getByRole('button', { name: '成员，2/6', exact: true }).click();
      await a.getByRole('button', { name: '修改我的昵称', exact: true }).click();
      await a.getByLabel('我的昵称', { exact: true }).fill('unsubmitted edit');
      await b.getByRole('button', { name: '成员，2/6', exact: true }).click();
      await b.getByRole('button', { name: '修改我的昵称', exact: true }).click();
      await b.getByLabel('我的昵称', { exact: true }).fill('名字🌏');
      await b.getByRole('button', { name: '保存', exact: true }).click();
      await a.waitForFunction(() => document.querySelectorAll('.transfer-message-text')[1]?.closest('article').querySelector('.transfer-sender')?.textContent === '名字🌏');
      report.renameReading = await a.evaluate(() => { window.__rtc.noteRenameReading('renamed'); return window.__rtc.renameReading; });
      assert.equal(await a.getByLabel('我的昵称', { exact: true }).inputValue(), 'unsubmitted edit');
      assert.equal(await a.getByLabel('我的昵称', { exact: true }).evaluate((input) => input === document.activeElement), true);
      assert.equal(await a.evaluate(() => document.querySelector('[data-message-stream]').firstElementChild === window.__rtc.originalMessageNode), true);
      assert.equal(await a.evaluate(() => document.querySelector('[data-message-stream]').scrollTop === window.__rtc.scrollTop), true);
      assert.equal(await a.getByLabel('输入消息').inputValue(), 'keep draft');
      assert.match(await a.locator('[data-pending-files]').textContent(), /unsent.txt/);
      await a.getByRole('button', { name: '取消', exact: true }).click();
      await a.getByRole('button', { name: '关闭成员', exact: true }).click();
      await b.getByRole('button', { name: '关闭成员', exact: true }).click();
    });
    await check('UTF-8 text boundary and escaped wire expansion are bounded without trimming original', async () => {
      const before = await b.locator('.transfer-message-text').count();
      await send(a, '🌏'.repeat(2048)); await messageCount(b, before + 1);
      await send(a, '🌏'.repeat(2048) + 'x');
      assert.match(await a.locator('[data-compose-notice]').textContent(), /8 KiB/);
      assert.equal(await a.getByLabel('输入消息').inputValue(), '🌏'.repeat(2048) + 'x');
      assert.equal(await b.locator('.transfer-message-text').count(), before + 1);
      await send(a, '\u0001'.repeat(8192)); await messageCount(b, before + 2);
      assert.equal((await messages(b)).at(-1), messageVisibleText('\u0001'.repeat(8192)));
      const id = await b.locator('[data-message-id]:has(.transfer-message-text)').last().getAttribute('data-message-id');
      await verifyRtcOriginal(b, { observer: '__rtc', sequence: Number(id.split(':').at(-1)), text: '\u0001'.repeat(8192) });
    });
    await check('injected missing ACK yields unconfirmed rather than delivery success', async () => {
      await b.evaluate(() => { window.__rtc.dropAcks = true; });
      await send(a, 'ack deliberately withheld');
      await b.getByText('ack deliberately withheld', { exact: true }).waitFor();
      await a.waitForFunction(() => Array.from(document.querySelectorAll('[data-message-delivery]')).at(-1)?.querySelector('[data-receipt-ack=unconfirmed]'), null, { timeout: 15000 });
      await b.evaluate(() => { window.__rtc.dropAcks = false; });
    });
    await check('injected native backpressure and negotiated-size constraints preserve completely unsent text', async () => {
      const before = await a.locator('.transfer-message-text').count();
      for (const constraint of ['buffer', 'size']) {
        await a.evaluate((constraint) => {
          const pc = window.__rtc.pcs.find((pc) => pc.connectionState === 'connected');
          const channel = window.__rtc.channels.find((channel) => channel.readyState === 'open' && channel.label === 'transfer-text-v1' && channel.protocol === 'transfer-text-v1');
          Object.defineProperty(constraint === 'buffer' ? channel : pc.sctp, constraint === 'buffer' ? 'bufferedAmount' : 'maxMessageSize', { configurable: true, get: () => constraint === 'buffer' ? 999999 : 1 });
        }, constraint);
        await send(a, `blocked by ${constraint}`);
        assert.equal(await a.getByLabel('输入消息').inputValue(), `blocked by ${constraint}`);
        assert.equal(await a.locator('.transfer-message-text').count(), before);
        await a.evaluate((constraint) => {
          const pc = window.__rtc.pcs.find((pc) => pc.connectionState === 'connected');
          const channel = window.__rtc.channels.find((channel) => channel.readyState === 'open' && channel.label === 'transfer-text-v1' && channel.protocol === 'transfer-text-v1');
          if (constraint === 'buffer') delete channel.bufferedAmount; else delete pc.sctp.maxMessageSize;
        }, constraint);
      }
    });
    c = await pageFor('rtc-c');
    await open(c); await c.getByLabel('房间码', { exact: true }).fill(code);
    await check('new member receives no history and accepts first source sequence greater than one', async () => {
      await Promise.all([connected(a), connected(b), connected(c)]);
      assert.equal(await c.locator('.transfer-message-text').count(), 0);
      await send(a, 'new member only'); await messageCount(c, 1);
      await assertMessages(c, ['new member only']);
    });
    await check('injected shape-valid but native-rejected ICE affects only its pair, preserving healthy text path', async () => {
      await a.getByRole('button', { name: '成员，3/6', exact: true }).click();
      const id = await a.locator('.transfer-member-id').filter({ hasText: '你 · ID' }).getAttribute('title');
      await a.getByRole('button', { name: '关闭成员', exact: true }).click();
      await c.evaluate((id) => window.__rtc.sockets.find((socket) => socket.readyState === WebSocket.OPEN).send(JSON.stringify({
        type: 'rtc-signal', targetMemberId: id, candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: 'not-a-real-mid', sdpMLineIndex: 65535 },
      })), id);
      await a.waitForSelector('#transfer-app[data-connection="partial"]');
      const before = await b.locator('.transfer-message-text').count();
      await send(a, 'healthy after rejected ICE'); await messageCount(b, before + 1);
      await assertMessages(c, ['new member only']);
      await count(a, 3);
    });
    await check('native remaining peer channel close preserves partial connectivity and explicit per-target result', async () => {
      await c.evaluate(() => { for (const channel of window.__rtc.channels) channel.close(); });
      await a.waitForSelector('#transfer-app[data-connection="partial"]');
      await b.waitForSelector('#transfer-app[data-connection="partial"]');
      const before = await b.locator('.transfer-message-text').count();
      await send(a, 'partial result'); await messageCount(b, before + 1);
      await a.waitForFunction(() => { const note = Array.from(document.querySelectorAll('[data-message-delivery]')).at(-1); return note?.querySelector('[data-receipt-ack=confirmed]') && note.querySelector('[data-receipt-ack=unavailable]'); });
      await assertMessages(c, ['new member only']);
      assert.equal(await a.getByLabel('输入消息').inputValue(), '');
      assert.match(await a.locator('[data-pending-files]').textContent(), /unsent.txt/);
      const shot = path.join(out, 'native-partial-result.png'); await a.screenshot({ path: shot }); report.screenshots.push(shot);
    });
    await check('injected duplicate/retrograde sequences do not append or misattribute messages', async () => {
      const before = await a.locator('.transfer-message-text').count();
      await b.evaluate(() => {
        const channel = window.__rtc.channels.find((channel) => channel.readyState === 'open' && channel.label === 'transfer-text-v1' && channel.protocol === 'transfer-text-v1');
        channel.__nativeSend(JSON.stringify({ type: 'text', sequence: 1000, text: 'bound identity' }));
        channel.__nativeSend(JSON.stringify({ type: 'text', sequence: 1000, text: 'duplicate' }));
        channel.__nativeSend(JSON.stringify({ type: 'text', sequence: 999, text: 'retrograde' }));
        channel.__nativeSend(JSON.stringify({ type: 'text', sequence: 1001, text: 'ordered barrier' }));
      });
      await messageCount(a, before + 2);
      assert.deepEqual((await messages(a)).slice(-2), ['bound identity', 'ordered barrier']);
      assert.equal(await a.locator('.transfer-sender').last().textContent(), '名字🌏');
    });
    await check('injected send exception produces complete failure with intact draft/file and no fake local message', async () => {
      const before = await a.locator('.transfer-message-text').count();
      await a.evaluate(() => { window.__rtc.throwText = true; });
      await send(a, 'retain on total failure');
      report.sendException = {
        draft: await a.getByLabel('输入消息').inputValue(),
        messageCount: await a.locator('.transfer-message-text').count(),
        before,
        notice: await a.locator('[data-compose-notice]').textContent(),
        pendingFiles: await a.locator('[data-pending-files]').textContent(),
      };
      assert.equal(await a.getByLabel('输入消息').inputValue(), 'retain on total failure');
      assert.equal(await a.locator('.transfer-message-text').count(), before);
      assert.match(await a.locator('[data-compose-notice]').textContent(), /连接已失效，请退出房间后重新加入再发送/);
      assert.match(await a.locator('[data-pending-files]').textContent(), /unsent.txt/);
      await a.evaluate(() => { window.__rtc.throwText = false; });
    });
    await exit(c); await exit(b); await count(a, 1); await Promise.all([closed(a), closed(b), closed(c)]);
    const d = await pageFor('rtc-replacement');
    let reordered = false;
    await d.routeWebSocket('**/api/transfer/rooms/*/ws', (route) => {
      const server = route.connectToServer(); let description;
      server.onMessage((message) => {
        const frame = JSON.parse(message);
        if (frame.type === 'rtc-signal' && frame.description) { description = message; return; }
        if (description && frame.type === 'rtc-signal' && 'candidate' in frame) {
          route.send(message); route.send(description); description = null; reordered = true; return;
        }
        route.send(message);
      });
    });
    await join(d, code);
    await check('network-reordered actual ICE before SDP connects; replacement has no history', async () => {
      await Promise.all([connected(a), connected(d)]); assert.equal(reordered, true);
      await assertMessages(d, []);
      await send(a, 'replacement receives new only'); await messageCount(d, 1);
      await assertMessages(d, ['replacement receives new only']);
    });
    const other = await pageFor('rtc-other-room'); await open(other);
    await other.getByRole('button', { name: '创建房间', exact: true }).click(); await count(other, 1);
    await check('separate actual room remains isolated from text', async () => {
      await send(a, 'same room only'); await messageCount(d, 2);
      await assertMessages(other, []); await exit(other);
    });
    await check('actual soft navigation disposes native resources; return and rejoin have no history', async () => {
      await d.evaluate(() => { window.__navigationSentinel = true; const link = document.createElement('a'); link.href = '/about/'; document.body.append(link); link.click(); });
      await d.waitForURL('**/about/'); await count(a, 1); await closed(d);
      assert.equal(await d.evaluate(() => window.__navigationSentinel), true);
      await d.evaluate(() => { const link = document.createElement('a'); link.href = '/transfer/'; document.body.append(link); link.click(); });
      await d.waitForURL('**/transfer/');
      await d.getByLabel('房间码', { exact: true }).fill(code);
      await connected(d); await assertMessages(d, []);
    });
    await check('refresh drops messages and old native peer; new session receives no replay', async () => {
      const before = await d.evaluate(() => window.__rtc.room);
      await a.evaluate(() => { window.__beforeReload = { pc: window.__rtc.pcs.at(-1), channels: window.__rtc.channels.filter(channel => channel.readyState === 'open') }; });
      await d.reload({ waitUntil: 'domcontentloaded' }); await count(a, 2);
      await Promise.all([connected(a), connected(d)]);
      const after = await d.evaluate(() => window.__rtc.room);
      assert.equal(after.memberId, before.memberId); assert.equal(after.acceptance, 'resume-accepted');
      assert.notEqual(after.rtcGeneration, before.rtcGeneration);
      await a.waitForFunction(() => window.__beforeReload.pc.connectionState === 'closed'
        && window.__beforeReload.channels.every(channel => channel.readyState === 'closed')
        && window.__rtc.pcs.at(-1) !== window.__beforeReload.pc);
      assert.equal(await d.locator('.transfer-message-text').count(), 0);
      await send(d, 'actual refreshed realm original'); await messageCount(d, 1);
      await a.waitForFunction(() => [...document.querySelectorAll('.transfer-message-text')].at(-1)?.textContent === 'actual refreshed realm original');
      report.reload = { before, after, oldNativeObjectsRetired: true, newOriginalReceived: true };
    });
    await check('synthetic pagehide disposes RTC; late original events cannot append or send', async () => {
      await d.evaluate(() => { window.dispatchEvent(new Event('pagehide')); });
      const memberId = await d.evaluate(() => window.__rtc.room.memberId);
      await count(a, 2); await closed(d);
      await a.waitForFunction(id => window.__rtc.members.some(member => member.memberId === id && member.isOnline === false), memberId);
      const before = signals.length;
      await d.evaluate(() => { for (const pc of window.__rtc.pcs) pc.dispatchEvent(new RTCPeerConnectionIceEvent('icecandidate', { candidate: null }));
        for (const channel of window.__rtc.channels) channel.dispatchEvent(new MessageEvent('message', { data: '{"type":"text","sequence":9999,"text":"late"}' })); });
      assert.equal(signals.length, before);
      assert.equal(await d.locator('.transfer-message-text').count(), 0);
      await d.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await Promise.all([connected(a), connected(d)]);
      assert.equal(await d.evaluate(() => window.__rtc.room.memberId), memberId);
      await exit(d); await count(a, 1); await closed(d);
    });
    const held = await pageFor('rtc-held-description'); await join(held, code);
    await Promise.all([connected(a), connected(held)]);
    await check('injected forged sender schema closes native pair without adding forged text', async () => {
      await held.evaluate(() => window.__rtc.channels.find((channel) => channel.readyState === 'open' && channel.label === 'transfer-text-v1' && channel.protocol === 'transfer-text-v1').__nativeSend(
        JSON.stringify({ type: 'text', sequence: 1, text: 'forged', senderId: 'another-member' })));
      await a.waitForSelector('#transfer-app[data-connection="failed"]');
      await count(a, 2);
      assert.equal((await messages(a)).includes('forged'), false);
      await exit(held); await count(a, 1); await closed(held);
    });
    const delayed = await pageFor('rtc-late-description'); await open(delayed);
    await delayed.evaluate(() => { window.__rtc.holdRemote = true; });
    await delayed.getByLabel('房间码', { exact: true }).fill(code);
    await check('injected delayed native SDP completion after exit cannot resurrect or send', async () => {
      await delayed.waitForFunction(() => window.__rtc.releases.length > 0);
      await exit(delayed); await count(a, 1); await closed(delayed);
      const before = await delayed.evaluate(() => window.__rtc.wsSends);
      await delayed.evaluate(() => { for (const release of window.__rtc.releases) release(); });
      await delayed.waitForFunction(() => window.__rtc.remoteSettled === window.__rtc.remoteStarted);
      assert.equal(await delayed.evaluate(() => window.__rtc.wsSends), before);
      assert.equal(await delayed.locator('#transfer-app').getAttribute('data-screen'), 'lobby');
    });
    const expiring = await pageFor('rtc-real-expiring', 12); await join(expiring, code);
    await check('actual signed JWT expiry after native connection disposes RTC and disables old sends', async () => {
      await Promise.all([connected(a), connected(expiring)]);
      await expiring.waitForSelector('#transfer-app[data-screen="error"]', { timeout: 35000 });
      assert.match(await expiring.locator('[data-connection-label]').textContent(), /授权已过期.*刷新/);
      const expiredId = await expiring.evaluate(() => window.__rtc.room.memberId);
      await a.waitForFunction(id => !window.__rtc.members.some(member => member.memberId === id && member.isOnline !== false), expiredId);
      await Promise.all([closed(a), closed(expiring)]);
      const denied = await fetch(`${base}/api/transfer/rooms/${code}/ws`, { headers: {
        'Cf-Access-Jwt-Assertion': await signed({ sub: 'rtc-real-expiring', exp: Math.floor(Date.now() / 1000) - 1 }),
      } });
      assert.equal(denied.status, 401); await denied.body?.cancel();
      report.expiredAuthorization = { memberId: expiredId, deniedStatus: denied.status,
        reservation: await a.evaluate(id => window.__rtc.members.find(member => member.memberId === id)?.isOnline === false, expiredId) };
      const before = await expiring.evaluate(() => window.__rtc.wsSends);
      await expiring.evaluate(() => { for (const pc of window.__rtc.pcs) pc.dispatchEvent(new RTCPeerConnectionIceEvent('icecandidate', { candidate: null })); });
      assert.equal(await expiring.evaluate(() => window.__rtc.wsSends), before);
    });
    await exit(a); await closed(a);
    assert.deepEqual(errors, []);
    report.signals = signals;
    report.traffic = await Promise.all([a, b, c].map((page) => page.evaluate(() => ({ frames: window.__rtc.frames, states: window.__rtc.states, fileAdmissionBlockedOffers: window.__fileOfferFixture?.blockedOffers ?? 0 }))));
    report.passed = true;
    return report;
  } catch (error) {
    report.passed = false;
    const location = error.stack?.split('\n').find(line => /transfer-rtc-browser\.mjs:\d+:\d+/.test(line))?.trim();
    const scalar = value => ['number', 'boolean'].includes(typeof value) ? value : undefined;
    report.failure = { stage, name: error.name, location, actual: scalar(error.actual), expected: scalar(error.expected) };
    throw new Error(`RTC verification failed (${error.name}); see metadata report`);
  }
  finally {
    await Promise.all(contexts.map((context) => context.close())); await browser.close();
    await writeFile(path.join(out, 'rtc-browser-report.json'), JSON.stringify(report, null, 2));
  }
}
