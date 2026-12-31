import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { verifyMemberBrowser } from './transfer-member-browser.mjs';
import { verifyRoomLifecycleBrowser } from './transfer-room-lifecycle-browser.mjs';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';
import { TEXT_READ_VERSION } from '../../src/lib/transfer/text-read-protocol.mjs';

// Called by the real JWT/JWKS + Pages/DO harness. No auth bypass or UI chat fixture.
export async function verifyRoomBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [];
  const report = { browser: browser.version(), checks: [], screenshots: [], boundary: 'Local real Pages/DO and independent BrowserContexts, including six-member membership. RTC semantics updated; complete six-member text matrix belongs to S029. No cloud/physical-device acceptance.' };
  const errors = [];
  const sentFrames = [];
  let stage;
  async function check(name, run) {
    stage = name;
    await run(); report.checks.push(name); console.log(`PASS browser: ${name}`);
  }
  async function pageFor(sub, token) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: token === null ? {} : { 'Cf-Access-Jwt-Assertion': token ?? await signed({ sub, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context);
    await context.addInitScript(() => {
      window.__membershipReplay = { listeners: [], lastSnapshot: null };
      const add = WebSocket.prototype.addEventListener;
      WebSocket.prototype.addEventListener = function(type, listener, options) {
        if (type === 'message') {
          window.__membershipReplay.listeners.push({ socket: this, listener });
          add.call(this, 'message', event => {
            try { if (JSON.parse(event.data).type === 'peer-list') window.__membershipReplay.lastSnapshot = event.data; } catch {}
          });
        }
        return add.call(this, type, listener, options);
      };
    });
    context.setDefaultTimeout(20000);
    const page = await context.newPage();
    page.roomSockets = [];
    page.on('websocket', (socket) => {
      page.roomSockets.push(socket);
      socket.on('framesent', ({ payload }) => sentFrames.push(JSON.parse(payload)));
    });
    page.on('pageerror', (error) => errors.push(error.message));
    return page;
  }
  async function open(page, suffix = '') {
    await page.goto(`${base}/transfer/${suffix}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
  }
  const screen = (page, value) => page.waitForSelector(`#transfer-app[data-screen="${value}"]`);
  const count = (page, number) => page.waitForFunction((number) => document.querySelector('[data-member-count]')?.textContent === `${number}/6`, number);
  async function joinCode(page, code) {
    await open(page); await page.getByLabel('房间码', { exact: true }).fill(code);
  }
  async function enterPageCode(page, code) {
    const input = page.getByLabel('房间码', { exact: true });
    const requests = [], socketsBefore = page.roomSockets.length;
    const observe = (request) => { if (/\/api\/transfer\/rooms(?:\/|$)/.test(new URL(request.url()).pathname)) requests.push(request.url()); };
    const entry = { code, inputPath: 'page-keypad', steps: [] };
    (report.keypadJoins ??= []).push(entry);
    page.on('request', observe);
    try {
      assert.equal(await input.inputValue(), '');
      if (await page.locator('#transfer-code-keypad').isHidden()) await page.getByRole('button', { name: '屏幕键盘', exact: true }).click();
      assert.equal(await input.getAttribute('inputmode'), 'none');
      for (const [index, digit] of [...code].entries()) {
        await page.getByRole('button', { name: `数字 ${digit}`, exact: true }).click();
        assert.equal(await input.inputValue(), code.slice(0, index + 1));
        const state = { digits: index + 1, screen: await page.locator('#transfer-app').getAttribute('data-screen'),
          roomRequests: requests.length, sockets: page.roomSockets.length - socketsBefore };
        entry.steps.push(state);
        if (index < 5) assert.deepEqual(state, { digits: index + 1, screen: 'lobby', roomRequests: 0, sockets: 0 }, 'First five page digits make no request');
      }
      assert.equal(await page.getByRole('button', { name: '加入', exact: true }).count(), 0);
      return entry;
    } finally { page.off('request', observe); }
  }
  async function exit(page) {
    await exitTransferRoom(page);
  }

  let first, second, third, roomCode, shareUrl;
  try {
    await check('old invitation recovers by explicit create and refresh resumes the new room', async () => {
      const recovered = await pageFor('browser-old-invitation');
      await open(recovered, '?room=Room-123456789012');
      assert.match(await recovered.locator('#transfer-room-notice').textContent(), /旧版房间码已失效/);
      assert.equal(recovered.roomSockets.length, 0);
      await recovered.getByRole('button', { name: '创建房间', exact: true }).click();
      await screen(recovered, 'chat');
      assert.equal(new URL(recovered.url()).searchParams.has('room'), false);
      const before = await recovered.evaluate(() => JSON.parse(sessionStorage.getItem('rs-transfer-resume')));
      assert.match(before.roomCode, /^\d{6}$/);
      await recovered.reload({ waitUntil: 'domcontentloaded' }); await screen(recovered, 'chat');
      const after = await recovered.evaluate(() => JSON.parse(sessionStorage.getItem('rs-transfer-resume')));
      assert.equal(after.roomCode, before.roomCode); assert.equal(after.memberId, before.memberId);
      await exit(recovered); await recovered.context().close();
    });
    await check('a new explicit invitation wins over a suspended room; a cancelled join stays on the invitation', async () => {
      const host = await pageFor('browser-invite-host'), guest = await pageFor('browser-invite-guest');
      for (const page of [host, guest]) {
        await open(page);
        await page.locator('[data-action="create"]').click();
        await screen(page, 'chat');
      }
      const code = await readTransferRoomCode(host), previous = await readTransferRoomCode(guest);
      assert.notEqual(previous, code);
      const sockets = guest.roomSockets.length;
      const invitation = '?room=' + code;
      await open(guest, invitation);
      const join = guest.getByRole('button', { name: '加入 ' + code, exact: true });
      await join.waitFor();
      assert.deepEqual(await guest.evaluate(() => {
        const saved = JSON.parse(sessionStorage.getItem('rs-transfer-resume'));
        return [saved.roomCode, saved.state];
      }), [previous, 'suspended']);
      assert.equal(guest.roomSockets.length, sockets);
      await open(guest, '?room=123456789012');
      assert.match(await guest.locator('#transfer-room-notice').textContent(), /旧版房间码已失效/);
      assert.equal(guest.roomSockets.length, sockets);
      await open(guest, invitation);
      await guest.evaluate(() => {
        document.querySelector('[data-action="join-shared"]').click();
        document.querySelector('[data-action="back"]').click();
      });
      await join.waitFor();
      assert.equal(new URL(guest.url()).search, invitation);
      await join.click(); await screen(guest, 'chat');
      const id = await guest.evaluate(() => JSON.parse(sessionStorage.getItem('rs-transfer-resume')).memberId);
      await guest.reload({ waitUntil: 'domcontentloaded' }); await screen(guest, 'chat');
      assert.equal(new URL(guest.url()).search, invitation);
      assert.equal(await readTransferRoomCode(guest), code);
      assert.equal(await guest.evaluate(() => JSON.parse(sessionStorage.getItem('rs-transfer-resume')).memberId), id);
      await exit(guest); await count(host, 1);
      await guest.reload({ waitUntil: 'domcontentloaded' }); await screen(guest, 'lobby');
      await guest.locator('[data-action="create"]').waitFor();
      assert.equal(await guest.evaluate(() => sessionStorage.getItem('rs-transfer-resume') === null), true);
      await exit(host);
      await Promise.all([host.context().close(), guest.context().close()]);
    });
    first = await pageFor('browser-first');
    await check('invalid/short/alphabetic codes are rejected without any room request', async () => {
      await open(first);
      await first.getByRole('button', { name: '屏幕键盘', exact: true }).click();
      const requests = [];
      first.on('request', (request) => { if (request.url().includes('/api/transfer')) requests.push(request.url()); });
      for (const value of ['Room-abc', '12345', '1234567', '123456789012', 'Room-123456789012', '１２３４５６７８９０１２', '<script>']) {
        const input = first.getByLabel('房间码', { exact: true });
        await input.fill(value);
        assert.equal(await input.inputValue(), value, 'Native invalid input is never truncated or filtered');
        if (['123456789012', 'Room-123456789012'].includes(value)) {
          await input.evaluate((element) => element.setSelectionRange(element.value.length, element.value.length));
          await first.getByRole('button', { name: '数字 1', exact: true }).click();
          assert.equal(await input.inputValue(), value, 'A page digit cannot shorten or remap a legacy code');
        }
        await input.press('Enter');
        assert.equal(await input.inputValue(), value);
        assert.equal(await input.getAttribute('aria-invalid'), 'true');
      }
      assert.deepEqual(requests, []);
    });
    await check('product create sends one empty POST and only confirmed membership enters chat', async () => {
      const creates = [];
      first.on('request', (request) => { if (new URL(request.url()).pathname === '/api/transfer/rooms') creates.push(request); });
      const frames = [];
      first.on('websocket', (socket) => socket.on('framesent', ({ payload }) => frames.push(JSON.parse(payload))));
      await first.getByRole('button', { name: '创建房间', exact: true }).click();
      await screen(first, 'chat'); await count(first, 1);
      roomCode = await readTransferRoomCode(first);
      assert.match(roomCode, /^\d{6}$/);
      assert.equal(creates.length, 1); assert.equal(creates[0].method(), 'POST'); assert.equal(creates[0].postData(), null);
      assert.equal(frames.length, 1);
      assert.equal(frames[0].type, 'join');
      assert.ok(typeof frames[0].nextResumeToken === 'string' && /^[a-f0-9]{64}$/.test(frames[0].nextResumeToken));
      assert.equal(await first.locator('.transfer-system-message').count(), 0);
      assert.equal(await first.locator('#transfer-app').getAttribute('data-connection'), 'joined');
      assert.equal(await first.locator('[data-connection-label]').textContent(), '等待成员加入');
      const state = await first.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
      assert.doesNotMatch(JSON.stringify(state.local), /eyJ|memberId|roomCode|resumeToken/);
      assert.ok(Object.keys(state.session).every(key => key === 'rs-transfer-resume'));
      assert.ok(JSON.parse(state.session['rs-transfer-resume']).roomCode === roomCode);
      const shot = path.join(out, 'real-one-member.png'); await first.screenshot({ path: shot }); report.screenshots.push(shot);
    });
    await check('existing HTTP diagnostic returns readable 426 and exposes no member data', async () => {
      const result = await first.evaluate(async (code) => {
        const response = await fetch(`/api/transfer/rooms/${code}/ws`);
        return { status: response.status, body: await response.json(), upgrade: response.headers.get('Upgrade'), cache: response.headers.get('Cache-Control') };
      }, roomCode);
      const network = await first.request.get(`${base}/api/transfer/rooms/${roomCode}/ws`);
      report.diagnostic426 = { browser: result, networkUpgrade: network.headers().upgrade ?? null };
      // The local Pages/workerd forwarding path removes this hop-by-hop header;
      // the application-level response is checked in the Node fixture separately.
      assert.deepEqual({ status: result.status, body: result.body, cache: result.cache },
        { status: 426, body: { error: 'websocket-required' }, cache: 'no-store' });
      await count(first, 1);
    });
    await check('page keypad and repeated Enter keep one real join connecting until its acknowledgement', async () => {
      const gated = await pageFor('browser-ack-gated');
      let release;
      let held;
      let sockets = 0, joins = 0;
      const received = new Promise((resolve) => { held = resolve; });
      await gated.routeWebSocket('**/api/transfer/rooms/*/ws', (route) => {
        sockets++;
        const server = route.connectToServer();
        const buffered = [];
        let paused = true;
        release = () => { paused = false; for (const message of buffered) route.send(message); };
        route.onMessage((message) => { if (JSON.parse(message).type === 'join') joins++; server.send(message); });
        server.onMessage((message) => {
          const data = JSON.parse(message);
          if (paused && ['join-accepted', 'peer-list'].includes(data.type)) {
            buffered.push(message); if (data.type === 'join-accepted') held();
          } else route.send(message);
        });
      });
      await open(gated);
      await gated.evaluate(() => {
        window.__oldJoinForm = document.querySelector('[data-join-form]');
        window.__oldJoinInput = document.querySelector('#transfer-room-code');
        window.__oldDigitButton = document.querySelector('[data-room-digit]');
      });
      const keypadEntry = await enterPageCode(gated, roomCode);
      await gated.evaluate(() => {
        window.__oldDigitButton.click();
        window.__oldJoinInput.dispatchEvent(new Event('input', { bubbles: true }));
        window.__oldJoinInput.dispatchEvent(new Event('change', { bubbles: true }));
        window.__oldJoinForm.requestSubmit();
      });
      await gated.keyboard.press('Enter');
      keypadEntry.afterRepeatedEnter = await gated.locator('#transfer-app').getAttribute('data-screen');
      assert.equal(keypadEntry.afterRepeatedEnter, 'connecting', 'Repeated Enter must not activate cancellation while joining');
      assert.equal(await gated.locator('#transfer-room-notice').evaluate((element) => element === document.activeElement), true);
      assert.equal(await gated.evaluate(() => window.__oldJoinInput === document.querySelector('#transfer-room-code')), true);
      assert.equal(await gated.getByLabel('房间码', { exact: true }).isDisabled(), true);
      await gated.keyboard.press('Tab');
      assert.equal(await gated.getByRole('button', { name: '取消', exact: true }).evaluate((element) => element === document.activeElement), true, 'Explicit cancellation stays keyboard reachable');
      let timer;
      try { await Promise.race([received, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('real ack not received')), 15000); })]); }
      finally { clearTimeout(timer); }
      await count(first, 2);
      assert.equal(await gated.locator('#transfer-app').getAttribute('data-screen'), 'connecting');
      assert.equal(await gated.locator('.transfer-chat').count(), 0);
      assert.equal(sockets, 1); assert.equal(joins, 1);
      keypadEntry.inFlight = { sockets, joins, serverMembers: 2, screen: 'connecting' };
      await gated.evaluate(() => {
        window.__entryAnimations = [];
        document.getElementById('transfer-app').addEventListener('animationstart', event => {
          if (event.animationName === 'transfer-room-enter') window.__entryAnimations.push({
            name: event.animationName, duration: getComputedStyle(event.target).animationDuration,
          });
        });
      });
      release(); await screen(gated, 'chat'); await count(gated, 2);
      await gated.waitForFunction(() => window.__entryAnimations.length === 1
        && !document.querySelector('.transfer-chat').hasAttribute('data-room-enter'));
      assert.deepEqual(await gated.evaluate(() => window.__entryAnimations), [{ name: 'transfer-room-enter', duration: '0.2s' }]);
      await gated.emulateMedia({ reducedMotion: 'reduce' });
      await gated.emulateMedia({ reducedMotion: 'no-preference' });
      assert.equal(await gated.evaluate(() => window.__entryAnimations.length), 1);
      keypadEntry.roomEntryAnimation = { count: 1, duration: '0.2s', flagCleaned: true, mediaChangeDidNotReplay: true };
      assert.equal(await gated.evaluate(() => JSON.parse(sessionStorage.getItem('rs-transfer-resume')).roomCode), roomCode);
      keypadEntry.afterAcknowledgement = { screen: 'chat', serverMembers: 2, canonicalRoomCode: roomCode };
      await exit(gated); await count(first, 1);
    });
    assert.equal(await first.locator('.transfer-system-message').count(), 2);
    await check('independent browser joins canonical code; membership keeps draft, attachments and focus', async () => {
      await first.getByLabel('输入消息').fill('local draft');
      await first.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'metadata-only.txt', mimeType: 'text/plain', buffer: Buffer.from('not transferred') });
      await first.getByLabel('输入消息').focus();
      second = await pageFor('browser-second');
      await second.emulateMedia({ reducedMotion: 'reduce' });
      await open(second);
      const keypadEntry = await enterPageCode(second, roomCode);
      await screen(second, 'chat');
      assert.equal(await second.locator('.transfer-chat').getAttribute('data-room-enter'), null);
      assert.equal(await second.locator('.transfer-chat').evaluate(el => el.getAnimations().length), 0);
      keypadEntry.reducedMotionEntry = { animations: 0, noPendingFlag: true };
      await count(first, 2); await count(second, 2);
      assert.equal(await second.evaluate(() => JSON.parse(sessionStorage.getItem('rs-transfer-resume')).roomCode), roomCode);
      keypadEntry.afterAcknowledgement = { screen: 'chat', serverMembers: 2, canonicalRoomCode: roomCode };
      assert.equal(await first.getByLabel('输入消息').inputValue(), 'local draft');
      assert.match(await first.locator('[data-pending-files]').textContent(), /metadata-only/);
      assert.equal(await first.getByLabel('输入消息').evaluate((element) => element === document.activeElement), true);
      await first.waitForSelector('#transfer-app[data-connection="connected"]');
      await second.waitForSelector('#transfer-app[data-connection="connected"]');
      keypadEntry.afterRtc = { first: 'connected', second: 'connected' };
      assert.equal(await first.locator('.transfer-system-message').count(), 3);
      assert.equal(await second.locator('.transfer-system-message').count(), 0);
      assert.match(await first.locator('.transfer-system-message').last().textContent(), /加入了房间/);
      await first.getByRole('button', { name: '成员，2/6', exact: true }).click();
      await second.getByRole('button', { name: '成员，2/6', exact: true }).click();
      const identities = (page) => page.locator('.transfer-member-id').evaluateAll((items) => items.map((item) => item.title).sort());
      assert.deepEqual(await identities(first), await identities(second));
      assert.equal(new Set(await identities(first)).size, 2);
      assert.match(await first.getByRole('dialog', { name: '成员', exact: true }).textContent(), /你 · ID/);
      await second.getByRole('button', { name: '关闭成员', exact: true }).click();
    });
    await check('real clipboard share contains only room code; third browser joins and open member dialog updates', async () => {
      await second.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await second.getByRole('button', { name: '分享房间', exact: true }).click();
      shareUrl = await second.evaluate(() => navigator.clipboard.readText());
      assert.equal(shareUrl, `${base}/transfer/?room=${roomCode}`);
      third = await pageFor('browser-third'); await open(third, `?room=${roomCode}`);
      await third.getByRole('button', { name: `加入 ${roomCode}`, exact: true }).click();
      await screen(third, 'chat'); await count(first, 3); await count(second, 3); await count(third, 3);
      assert.equal(await first.getByRole('dialog', { name: '成员', exact: true }).isVisible(), true);
      assert.equal(await first.locator('.transfer-member-dialog li').count(), 3);
      await first.getByRole('button', { name: '关闭成员', exact: true }).click();
      const shot = path.join(out, 'real-three-members.png'); await first.screenshot({ path: shot }); report.screenshots.push(shot);
    });
    await check('unified product submit sends text and notifies the actual attachment to current peers', async () => {
      await first.waitForSelector('#transfer-app[data-connection="connected"]');
      await first.getByLabel('输入消息').press('Enter');
      await second.getByText('local draft', { exact: true }).waitFor();
      assert.equal(await first.locator('[data-compose-notice]').textContent(), '');
      assert.equal(await first.getByLabel('输入消息').inputValue(), '');
      assert.equal(await first.locator('[data-pending-files] li').count(), 0);
      assert.equal(await first.locator('.transfer-message-text').count(), 1);
      assert.equal(await first.locator('[data-direction=send]').count(), 1);
      await second.locator('[data-direction=receive][data-file-phase=available]').waitFor();
    });
    await check('real text failure retains the draft and coarse Enter inserts a newline before button send', async () => {
      const input = first.getByLabel('输入消息', { exact: true });
      const send = first.getByRole('button', { name: '发送', exact: true });
      const tooLong = 'x'.repeat(8193);
      await input.fill(tooLong);
      await send.click();
      assert.match(await first.locator('[data-compose-notice]').textContent(), /超过 8 KiB/);
      assert.equal(await input.inputValue(), tooLong);
      const cdp = await first.context().newCDPSession(first);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      await first.waitForFunction(() => matchMedia('(pointer: coarse)').matches);
      await input.fill('触屏第一行');
      await input.press('Enter');
      await input.pressSequentially('触屏第二行');
      assert.equal(await input.inputValue(), '触屏第一行\n触屏第二行');
      await send.click();
      await second.locator('.transfer-message-text').filter({ hasText: '触屏第一行' }).waitFor();
      assert.equal(await first.locator('[data-compose-notice]').textContent(), '');
      assert.equal(await input.inputValue(), '');
      assert.equal(await send.isDisabled(), true);
      assert.equal(await input.evaluate(element => element.getBoundingClientRect().height), 44);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await cdp.detach();
    });
    await check('real TURN risk survives input and signaling recovery clears only its own warning', async () => {
      await first.waitForFunction(() => document.querySelector('[data-turn-protection]')?.textContent.includes('中继'));
      const turn = await first.locator('[data-turn-protection]').textContent();
      await first.evaluate(() => {
        const socket = window.__membershipReplay.listeners.at(-1).socket;
        socket.close(1000, 'reading-recovery-check');
      });
      await first.waitForFunction(() => document.getElementById('transfer-app').dataset.signaling === 'reconnecting');
      assert.match(await first.locator('[data-compose-notice]').textContent(), /恢复房间连接/);
      await first.getByLabel('输入消息').fill('恢复时保留的草稿');
      assert.equal(await first.locator('[data-turn-protection]').textContent(), turn);
      await first.waitForFunction(() => document.getElementById('transfer-app').dataset.signaling === 'connected');
      assert.doesNotMatch(await first.locator('[data-compose-notice]').textContent(), /恢复房间连接/);
      assert.equal(await first.locator('[data-turn-protection]').textContent(), turn);
      assert.equal(await first.getByLabel('输入消息').inputValue(), '恢复时保留的草稿');
      report.noticeRecovery = { layer: 'real local Pages/DO, original room socket close and resume',
        turnRiskPreserved: true, signalingSourceCleared: true, inputPreserved: true };
    });
    await check('duplicate service snapshots, nicknames and connection updates preserve system rows and first-display time', async () => {
      const before = await first.locator('.transfer-system-message').allTextContents();
      assert.equal(before.length, 4); assert.equal(await third.locator('.transfer-system-message').count(), 0);
      const body = first.locator('.transfer-message-text').first();
      await body.evaluate(node => { window.__stableMessageBody = node.firstChild;
        const row = node.closest('[data-message-id]'); window.__stableMessageTime = row.querySelector('time').dateTime; });
      await first.evaluate(() => {
        const replay = window.__membershipReplay;
        for (let index = 0; index < 3; index++) for (const entry of replay.listeners) {
          entry.listener.call(entry.socket, new MessageEvent('message', { data: replay.lastSnapshot }));
        }
      });
      await second.getByRole('button', { name: '成员，3/6', exact: true }).click();
      await second.getByRole('button', { name: '修改我的昵称', exact: true }).click();
      await second.getByLabel('我的昵称', { exact: true }).fill('更新昵称');
      await second.getByRole('button', { name: '保存', exact: true }).click();
      await second.locator('[data-rename-form]').waitFor({ state: 'detached' });
      await second.getByRole('button', { name: '关闭成员', exact: true }).click();
      await first.getByRole('button', { name: '成员，3/6', exact: true }).click();
      await first.getByRole('dialog', { name: '成员', exact: true }).getByText('更新昵称', { exact: true }).waitFor();
      await first.getByRole('button', { name: '关闭成员', exact: true }).click();
      assert.deepEqual(await first.locator('.transfer-system-message').allTextContents(), before);
      assert.equal(await body.evaluate(node => node.firstChild === window.__stableMessageBody
        && node.closest('[data-message-id]').querySelector('time').dateTime === window.__stableMessageTime), true);
      const empty = '```js\n\n```';
      await first.getByLabel('输入消息', { exact: true }).fill(empty);
      assert.equal(await first.getByRole('button', { name: '发送', exact: true }).isDisabled(), true);
      const countBefore = await second.locator('.transfer-message-text').count();
      await first.getByLabel('输入消息', { exact: true }).press('Enter');
      assert.equal(await second.locator('.transfer-message-text').count(), countBefore);
      // v5 decline is local. It neither consumes content nor blocks notification
      // of other sources; the whole batch leaves the draft in one submission.
      await Promise.all([second, third].map(page => page.getByRole('button', { name: '暂不接收文件', exact: true }).click()));
      await first.getByLabel('选择文件', { exact: true }).setInputFiles([
        { name: 'empty-code-attachment.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment') },
        { name: 'second-attachment.txt', mimeType: 'text/plain', buffer: Buffer.from('second attachment') },
      ]);
      await first.getByRole('button', { name: '发送', exact: true }).click();
      for (const page of [second, third]) for (const name of ['empty-code-attachment.txt', 'second-attachment.txt']) {
        const row = page.locator('[data-direction=receive][data-file-phase=available]').filter({ hasText: name });
        await row.waitFor();
        await row.getByRole('button', { name: '暂不接收文件', exact: true }).click();
      }
      assert.equal(await second.locator('.transfer-message-text').count(), countBefore);
      assert.equal(await first.locator('[data-pending-files] li').count(), 0);
      assert.equal(await first.locator('[data-compose-notice]').textContent(), '');
      await first.getByLabel('输入消息', { exact: true }).fill('');
      report.messageMembership = { initialBaseline: true, realJoins: 3, duplicateServiceSnapshots: 3,
        nicknameAndConnectionStable: true, timestampAndBodyStable: true, emptyTextFiltered: true, attachmentIndependent: true,
        submittedAttachments: 2, recipientsPerAttachment: 2, wholeBatchNotified: true, localDecline: true };
    });
    await check('explicit notification retry coexists with another unselected catalog and clears prior submit feedback', async () => {
      const row = first.locator('[data-direction=send]').filter({ hasText: 'metadata-only.txt' });
      await first.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'independent-unselected.txt', mimeType: 'text/plain', buffer: Buffer.from('independent') });
      await first.getByRole('button', { name: '发送', exact: true }).click();
      const recipients = [second, third];
      for (const page of recipients) await page.locator('[data-direction=receive][data-file-phase=available]').filter({ hasText: 'independent-unselected.txt' }).waitFor();
      const details = row.locator('details');
      await details.locator('summary').click();
      const cancels = details.getByRole('button', { name: '取消通知', exact: true });
      assert.equal(await cancels.count(), 2);
      while (await cancels.count()) await cancels.first().click();
      for (const page of recipients) await page.locator('[data-direction=receive]').filter({ hasText: 'metadata-only.txt' }).filter({ hasText: '文件源已失效' }).waitFor();
      const oldRows = await Promise.all(recipients.map(page => page.locator('[data-direction=receive]').filter({ hasText: 'metadata-only.txt' }).getAttribute('data-message-id')));
      const retries = details.getByRole('button', { name: '重新通知', exact: true });
      await retries.first().waitFor();
      assert.equal(await retries.count(), 2);
      while (await retries.count()) await retries.first().click();
      const newRows = [];
      for (const page of recipients) {
        const current = page.locator('[data-direction=receive][data-file-phase=available]').filter({ hasText: 'metadata-only.txt' });
        await current.waitFor(); newRows.push(await current.getAttribute('data-message-id'));
        await page.locator('[data-direction=receive][data-file-phase=available]').filter({ hasText: 'independent-unselected.txt' }).waitFor();
        await current.getByRole('button', { name: '暂不接收文件', exact: true }).click();
      }
      assert.ok(newRows.every((id, index) => id !== oldRows[index]));
      assert.doesNotMatch(await first.locator('[data-compose-notice]').textContent(), /此接收方仍有文件待处理/);
      report.fileRetryNotice = { layer: 'real local v5 RTC catalog close and fresh explicit retry with another unselected source',
        previousBusyGuard: 'superseded by whole-batch catalog notification; not required before retry',
        oldRows, newRows, otherCatalogUnaffected: true, successfulRetryCleared: true };
    });
    await check('explicit exit updates peers; last exit expires old code and re-create sends POST', async () => {
      await exit(third); await screen(third, 'lobby'); await count(first, 2);
      assert.equal(await first.locator('.transfer-system-message').count(), 5);
      assert.match((await first.locator('.transfer-system-message').allTextContents()).at(-1), /离开了房间/);
      await third.evaluate(() => {
        const replay = window.__membershipReplay;
        for (const entry of replay.listeners) entry.listener.call(entry.socket, new MessageEvent('message', { data: replay.lastSnapshot }));
      });
      assert.equal(await third.locator('[data-message-id]').count(), 0);
      assert.equal(await third.locator('[data-system-id]').count(), 0);
      assert.equal(await third.locator('#transfer-app').getAttribute('data-screen'), 'lobby');
      report.messageMembership.realLeave = true; report.messageMembership.lateSnapshotAfterExitIgnored = true;
      await second.getByRole('button', { name: '成员，2/6', exact: true }).click();
      await second.getByRole('button', { name: '修改我的昵称', exact: true }).focus();
      await exit(first); await screen(first, 'lobby'); await count(second, 1);
      assert.equal(await second.getByRole('button', { name: '修改我的昵称', exact: true }).evaluate((element) => element === document.activeElement), true);
      await second.getByRole('button', { name: '关闭成员', exact: true }).click();
      await exit(second); await screen(second, 'lobby');
      await joinCode(second, roomCode); await screen(second, 'error');
      assert.match(await second.locator('[data-connection-label]').textContent(), /没有找到房间/);
      const created = second.waitForRequest((request) => new URL(request.url()).pathname === '/api/transfer/rooms' && request.method() === 'POST');
      await second.getByRole('button', { name: '创建房间', exact: true }).click(); await created;
      await screen(second, 'chat');
      assert.notEqual(await readTransferRoomCode(second), roomCode);
      await exit(second);
    });
    await check('real browser handshake hides HTTP status; ordinary fetch classifies nonexistent and unauthenticated', async () => {
      const observed = await first.evaluate((code) => new Promise((resolve) => {
        let errorStatus;
        const socket = new WebSocket(`${location.origin.replace('http:', 'ws:')}/api/transfer/rooms/${code}/ws`);
        socket.onerror = (event) => { errorStatus = { type: event.constructor.name, status: event.status ?? null }; };
        socket.onclose = (event) => resolve({ error: errorStatus, code: event.code, reason: event.reason });
      }), roomCode);
      assert.deepEqual(observed, { error: { type: 'Event', status: null }, code: 1006, reason: '' });
      report.browserHandshake = observed;
      await joinCode(first, '000000'); await screen(first, 'error');
      assert.match(await first.locator('[data-connection-label]').textContent(), /没有找到房间/);
      const anonymous = await pageFor('none', null); await joinCode(anonymous, roomCode); await screen(anonymous, 'error');
      assert.match(await anonymous.locator('[data-connection-label]').textContent(), /授权已过期.*刷新/);
      await anonymous.getByRole('button', { name: '返回', exact: true }).click(); await screen(anonymous, 'lobby');
      assert.equal(await anonymous.getByLabel('房间码', { exact: true }).inputValue(), '');
      assert.equal(await anonymous.getByLabel('房间码', { exact: true }).getAttribute('inputmode'), 'numeric');
      assert.equal(await anonymous.locator('#transfer-code-keypad').isHidden(), true);
      const invalid = await pageFor('invalid', 'not-a-signed-jwt'); await joinCode(invalid, roomCode); await screen(invalid, 'error');
      assert.match(await invalid.locator('[data-connection-label]').textContent(), /授权已过期.*刷新/);
      const unknownKey = await pageFor('unknown', await signed({}, { header: { kid: 'unknown-key' } }));
      await joinCode(unknownKey, roomCode); await screen(unknownKey, 'error');
      assert.match(await unknownKey.locator('[data-connection-label]').textContent(), /授权已过期.*刷新/);
      const parts = (await signed({ sub: 'browser-bad-signature' })).split('.');
      parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
      const forged = await pageFor('forged', parts.join('.'));
      await joinCode(forged, roomCode); await screen(forged, 'error');
      assert.match(await forged.locator('[data-connection-label]').textContent(), /授权已过期.*刷新/);
    });
    await check('service/unknown HTTP failures remain unavailable and never claim membership', async () => {
      const unavailable = await pageFor('browser-unavailable');
      let response = { status: 503, json: { error: 'room-binding-unavailable' } };
      await unavailable.route('**/api/transfer/rooms', (route) => route.fulfill(response));
      await open(unavailable); await unavailable.getByRole('button', { name: '创建房间', exact: true }).click();
      await screen(unavailable, 'error'); assert.match(await unavailable.locator('[data-connection-label]').textContent(), /暂时无法连接/);
      assert.equal(await unavailable.locator('.transfer-chat').count(), 0);
      response = { status: 410, contentType: 'text/html', body: '<p>Unknown upstream response</p>' };
      await unavailable.getByRole('button', { name: '返回', exact: true }).click();
      await screen(unavailable, 'lobby');
      assert.equal(await unavailable.getByLabel('房间码', { exact: true }).getAttribute('inputmode'), 'numeric');
      assert.equal(await unavailable.locator('#transfer-code-keypad').isHidden(), true);
      await unavailable.getByRole('button', { name: '创建房间', exact: true }).click();
      await screen(unavailable, 'error'); assert.match(await unavailable.locator('[data-connection-label]').textContent(), /暂时无法连接/);
    });
    await check('cancelled delayed create cannot open a late session; synchronous double click creates once', async () => {
      const cancelled = await pageFor('browser-cancelled');
      let release, arrived;
      const reached = new Promise((resolve) => { arrived = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      let posts = 0, sockets = 0;
      cancelled.on('websocket', () => sockets++);
      await cancelled.route('**/api/transfer/rooms', async (route) => {
        posts++; const response = await route.fetch(); arrived(); await gate;
        try { await route.fulfill({ response }); } catch {}
      });
      await open(cancelled);
      await cancelled.evaluate(() => { const button = document.querySelector('[data-action="create"]'); button.click(); button.click(); });
      await reached; await screen(cancelled, 'connecting');
      await cancelled.getByRole('button', { name: '取消', exact: true }).click();
      release(); await cancelled.unrouteAll({ behavior: 'wait' });
      await screen(cancelled, 'lobby'); assert.equal(posts, 1); assert.equal(sockets, 0);
    });
    await Promise.all(contexts.map((context) => context.close()));
    const helpers = { base, out, report, check, pageFor, open, screen, count, joinCode, exit };
    await verifyMemberBrowser(helpers);
    await verifyRoomLifecycleBrowser(helpers);
    for (const frame of sentFrames) {
      if (frame.type === 'rtc-signal') { assert.ok(readRtcSignal(frame, 'targetMemberId')); continue; }
      const keys = { join: ['type', 'nextResumeToken', 'textReadVersion'], resume: ['type', 'resumeToken', 'nextResumeToken', 'rebuildRtc', 'textReadVersion'],
        leave: ['type'], rename: ['type', 'displayName'] }[frame.type];
      assert.ok(keys && Object.keys(frame).every(key => keys.includes(key)), JSON.stringify({ type: frame.type, keys: Object.keys(frame) }));
      if (Object.hasOwn(frame, 'textReadVersion')) assert.equal(frame.textReadVersion, TEXT_READ_VERSION);
    }
    report.checkedClientFrames = sentFrames.length;
    assert.deepEqual(errors, []);
    report.passed = true;
    return report;
  } catch (error) {
    const location = error.stack?.split('\n').slice(1).find(line => /\.mjs:\d+:\d+/.test(line))?.trim();
    const scalar = value => ['number', 'boolean'].includes(typeof value) ? value : undefined;
    report.passed = false;
    report.failure = { stage, name: error.name, location, actual: scalar(error.actual), expected: scalar(error.expected) };
    throw new Error(`Room browser verification failed (${error.name}); see metadata report`);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await browser.close();
    await writeFile(path.join(out, 'browser-report.json'), JSON.stringify(report, null, 2));
  }
}
