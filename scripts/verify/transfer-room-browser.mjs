import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { verifyMemberBrowser } from './transfer-member-browser.mjs';
import { verifyRoomLifecycleBrowser } from './transfer-room-lifecycle-browser.mjs';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';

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
    await page.getByRole('button', { name: '加入', exact: true }).click();
  }
  async function exit(page) {
    const approve = async (dialog) => {
      assert.equal(dialog.type(), 'confirm');
      assert.match(dialog.message(), /离开会取消传输/);
      await dialog.accept();
    };
    page.on('dialog', approve);
    try { await page.getByRole('button', { name: '退出房间', exact: true }).click(); }
    finally { page.off('dialog', approve); }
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
    first = await pageFor('browser-first');
    await check('invalid/short/alphabetic codes are rejected without any room request', async () => {
      await open(first);
      const requests = [];
      first.on('request', (request) => { if (request.url().includes('/api/transfer')) requests.push(request.url()); });
      for (const value of ['Room-abc', '12345', 'Room-123456', '123456789012', 'Room-123456789012', '１２３４５６７８９０１２', '<script>']) {
        await first.getByLabel('房间码', { exact: true }).fill(value);
        await first.getByRole('button', { name: '加入', exact: true }).click();
        assert.equal(await first.getByLabel('房间码', { exact: true }).getAttribute('aria-invalid'), 'true');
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
      roomCode = await first.locator('[data-action="copy-code"]').textContent();
      assert.match(roomCode, /^\d{6}$/);
      assert.equal(creates.length, 1); assert.equal(creates[0].method(), 'POST'); assert.equal(creates[0].postData(), null);
      assert.equal(frames.length, 1);
      assert.equal(frames[0].type, 'join');
      assert.ok(typeof frames[0].nextResumeToken === 'string' && /^[a-f0-9]{64}$/.test(frames[0].nextResumeToken));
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
    await check('withheld real join acknowledgement keeps product connecting until released', async () => {
      const gated = await pageFor('browser-ack-gated');
      let release;
      let held;
      const received = new Promise((resolve) => { held = resolve; });
      await gated.routeWebSocket('**/api/transfer/rooms/*/ws', (route) => {
        const server = route.connectToServer();
        const buffered = [];
        let paused = true;
        release = () => { paused = false; for (const message of buffered) route.send(message); };
        server.onMessage((message) => {
          const data = JSON.parse(message);
          if (paused && ['join-accepted', 'peer-list'].includes(data.type)) {
            buffered.push(message); if (data.type === 'join-accepted') held();
          } else route.send(message);
        });
      });
      await open(gated, `?room=${roomCode}`);
      await gated.getByRole('button', { name: `加入 ${roomCode}`, exact: true }).click();
      let timer;
      try { await Promise.race([received, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('real ack not received')), 15000); })]); }
      finally { clearTimeout(timer); }
      await count(first, 2);
      assert.equal(await gated.locator('#transfer-app').getAttribute('data-screen'), 'connecting');
      assert.equal(await gated.locator('.transfer-chat').count(), 0);
      release(); await screen(gated, 'chat'); await exit(gated); await count(first, 1);
    });
    await check('independent browser joins canonical code; membership keeps draft, attachments and focus', async () => {
      await first.getByLabel('输入消息').fill('local draft');
      await first.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'metadata-only.txt', mimeType: 'text/plain', buffer: Buffer.from('not transferred') });
      await first.getByLabel('输入消息').focus();
      second = await pageFor('browser-second');
      await joinCode(second, ` ${roomCode} `); await screen(second, 'chat');
      await count(first, 2); await count(second, 2);
      assert.equal(await first.getByLabel('输入消息').inputValue(), 'local draft');
      assert.match(await first.locator('[data-pending-files]').textContent(), /metadata-only/);
      assert.equal(await first.getByLabel('输入消息').evaluate((element) => element === document.activeElement), true);
      await first.waitForSelector('#transfer-app[data-connection="connected"]');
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
      await second.getByRole('button', { name: '分享', exact: true }).click();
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
    await check('unified product submit sends text and offers the actual attachment to current peers', async () => {
      await first.waitForSelector('#transfer-app[data-connection="connected"]');
      await first.getByLabel('输入消息').press('Enter');
      await second.getByText('local draft', { exact: true }).waitFor();
      assert.match(await first.locator('[data-compose-notice]').textContent(), /附件已提交/);
      assert.equal(await first.getByLabel('输入消息').inputValue(), '');
      assert.equal(await first.locator('[data-pending-files] li').count(), 0);
      assert.equal(await first.locator('.transfer-message-text').count(), 1);
      assert.equal(await first.locator('[data-direction=send]').count(), 1);
      await second.locator('[data-direction=receive][data-file-phase=offered]').waitFor();
    });
    await check('explicit exit updates peers; last exit expires old code and re-create sends POST', async () => {
      await exit(third); await screen(third, 'lobby'); await count(first, 2);
      await second.getByRole('button', { name: '成员，2/6', exact: true }).click();
      await second.getByRole('button', { name: '修改我的昵称', exact: true }).focus();
      await exit(first); await screen(first, 'lobby'); await count(second, 1);
      assert.equal(await second.getByRole('button', { name: '修改我的昵称', exact: true }).evaluate((element) => element === document.activeElement), true);
      await second.getByRole('button', { name: '关闭成员', exact: true }).click();
      await exit(second); await screen(second, 'lobby');
      await joinCode(second, roomCode); await screen(second, 'error');
      assert.equal(await second.locator('[data-connection-label]').textContent(), '房间已失效');
      const created = second.waitForRequest((request) => new URL(request.url()).pathname === '/api/transfer/rooms' && request.method() === 'POST');
      await second.getByRole('button', { name: '重新创建', exact: true }).click(); await created;
      await screen(second, 'chat');
      assert.notEqual(await second.locator('[data-action="copy-code"]').textContent(), roomCode);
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
      assert.equal(await first.locator('[data-connection-label]').textContent(), '房间已失效');
      const anonymous = await pageFor('none', null); await joinCode(anonymous, roomCode); await screen(anonymous, 'error');
      assert.equal(await anonymous.locator('[data-connection-label]').textContent(), '授权已过期');
      const invalid = await pageFor('invalid', 'not-a-signed-jwt'); await joinCode(invalid, roomCode); await screen(invalid, 'error');
      assert.equal(await invalid.locator('[data-connection-label]').textContent(), '授权已过期');
      const unknownKey = await pageFor('unknown', await signed({}, { header: { kid: 'unknown-key' } }));
      await joinCode(unknownKey, roomCode); await screen(unknownKey, 'error');
      assert.equal(await unknownKey.locator('[data-connection-label]').textContent(), '授权已过期');
      const parts = (await signed({ sub: 'browser-bad-signature' })).split('.');
      parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
      const forged = await pageFor('forged', parts.join('.'));
      await joinCode(forged, roomCode); await screen(forged, 'error');
      assert.equal(await forged.locator('[data-connection-label]').textContent(), '授权已过期');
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
      const keys = { join: ['type', 'nextResumeToken'], resume: ['type', 'resumeToken', 'nextResumeToken', 'rebuildRtc'],
        leave: ['type'], rename: ['type', 'displayName'] }[frame.type];
      assert.ok(keys && Object.keys(frame).every(key => keys.includes(key)));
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
