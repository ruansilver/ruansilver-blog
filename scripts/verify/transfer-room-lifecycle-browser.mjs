import { readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Network gate not reached')), 15000); })]); }
  finally { clearTimeout(timer); }
}

// A test-only raw HTTP proxy holds an actual upstream 101, while the browser's
// native WebSocket remains CONNECTING. JWT verification and DO are unmodified.
async function delayedUpgrade(base) {
  const target = new URL(base), reached = deferred(), connections = new Set();
  let release = () => {};
  const proxy = createServer((request, response) => {
    const upstream = httpRequest(new URL(request.url, base), { method: request.method,
      headers: { ...request.headers, host: target.host, ...(request.headers.origin ? { origin: base } : {}) } }, (result) => {
      response.writeHead(result.statusCode, result.headers); result.pipe(response);
    });
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(upstream);
  });
  proxy.on('connection', (socket) => { connections.add(socket); socket.on('close', () => connections.delete(socket)); });
  proxy.on('upgrade', (request, client, head) => {
    const upstream = connect(Number(target.port), target.hostname);
    connections.add(upstream); upstream.on('close', () => connections.delete(upstream));
    client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy()); upstream.on('close', () => client.destroy());
    upstream.once('connect', () => {
      const headers = { ...request.headers, host: target.host, origin: base };
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
    });
    let buffered = Buffer.alloc(0), released = false;
    upstream.on('data', (data) => {
      if (released) { if (!client.destroyed) client.write(data); return; }
      buffered = Buffer.concat([buffered, data]);
      if (buffered.includes('\r\n\r\n')) {
        const statusLine = buffered.toString('utf8', 0, buffered.indexOf('\r\n'));
        if (!/^HTTP\/1.1 101 /.test(statusLine)) {
          reached.reject(new Error(`Expected actual upstream 101, got ${statusLine}`)); upstream.destroy(); return;
        }
        reached.resolve();
      }
    });
    release = () => {
      released = true;
      if (!client.destroyed) { client.write(buffered); client.pipe(upstream); }
      buffered = Buffer.alloc(0);
    };
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${proxy.address().port}`, reached: reached.promise, release: () => release(),
    close: async () => { for (const socket of connections) socket.destroy(); await new Promise((resolve) => proxy.close(resolve)); } };
}

export async function verifyRoomLifecycleBrowser({ base, report, check, pageFor, open, screen, count, joinCode, exit }) {
  const anchor = await pageFor('lifecycle-anchor'); await open(anchor);
  await anchor.getByRole('button', { name: '创建房间', exact: true }).click(); await screen(anchor, 'chat');
  const code = await readTransferRoomCode(anchor);
  // Use the real router through an ordinary same-origin link, with a document
  // sentinel to distinguish a soft navigation from a full document replacement.
  async function navigateAway(page) {
    await page.evaluate(() => { window.__navigationSentinel = 'same-document'; const link = document.createElement('a'); link.href = '/about/'; link.id = 'lifecycle-away'; link.textContent = '离开'; document.body.append(link); link.click(); });
    await page.waitForURL('**/about/');
    assert.equal(await page.evaluate(() => window.__navigationSentinel), 'same-document');
    await page.waitForSelector('#transfer-app', { state: 'detached' });
  }
  await check('real soft navigation releases membership; repeated page events resume once with a fresh RTC realm', async () => {
    const page = await pageFor('lifecycle-navigation'); await joinCode(page, code); await screen(page, 'chat'); await count(anchor, 2);
    await navigateAway(page); await count(anchor, 1);
    await page.evaluate(() => { const link = document.createElement('a'); link.href = '/transfer/'; document.body.append(link); link.click(); });
    await page.waitForURL('**/transfer/'); await screen(page, 'lobby');
    let joins = 0;
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => { if (JSON.parse(payload).type === 'join') joins++; }));
    await page.evaluate(() => {
      for (let index = 0; index < 3; index++) { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); document.dispatchEvent(new Event('astro:page-load')); }
    });
    await page.getByLabel('房间码', { exact: true }).fill(code);
    await screen(page, 'chat'); await count(anchor, 2); assert.equal(joins, 1);
    await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); });
    await count(anchor, 2);
    await page.evaluate(() => { for (let index = 0; index < 3; index++) window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await screen(page, 'chat'); await count(anchor, 2); assert.equal(joins, 1);
    await exit(page); await count(anchor, 1); await page.context().close();
  });
  for (const action of ['cancel', 'navigate']) {
    await check(`network gate: ${action} before a delayed actual 101 cannot join or retain a member`, async () => {
      const proxy = await delayedUpgrade(base);
      const page = await pageFor(`lifecycle-late101-${action}`);
      await page.addInitScript(() => { window.__sockets = []; const Native = window.WebSocket; window.WebSocket = class extends Native { constructor(...args) { super(...args); window.__sockets.push(this); } }; });
      try {
        await page.goto(`${proxy.base}/transfer/`, { waitUntil: 'domcontentloaded' }); await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
        await page.getByLabel('房间码', { exact: true }).fill(code);
        await bounded(proxy.reached); await screen(page, 'connecting');
        assert.equal(await page.evaluate(() => window.__sockets[0].readyState), 0);
        if (action === 'cancel') await page.getByRole('button', { name: '取消', exact: true }).click();
        else await navigateAway(page);
        proxy.release();
        await page.waitForFunction(() => window.__sockets[0].readyState === 3);
        await count(anchor, 1);
        if (action === 'cancel') {
          await screen(page, 'lobby');
          assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '');
        }
      } finally { await page.context().close(); await proxy.close(); }
    });
  }
  for (const action of ['cancel', 'navigate']) {
    await check(`network gate: ${action} after real join but before delivered acknowledgement releases actual slot`, async () => {
      const page = await pageFor(`lifecycle-late-ack-${action}`), received = deferred();
      let release;
      const closed = deferred();
      await page.routeWebSocket('**/api/transfer/rooms/*/ws', (route) => {
        const server = route.connectToServer(); const buffered = []; let paused = true;
        release = () => { paused = false; for (const message of buffered) route.send(message); };
        route.onClose(() => { server.close(); closed.resolve(); });
        server.onMessage((message) => {
          const data = JSON.parse(message);
          if (paused && ['join-accepted', 'peer-list'].includes(data.type)) { buffered.push(message); if (data.type === 'join-accepted') received.resolve(); }
          else route.send(message);
        });
      });
      await joinCode(page, code); await bounded(received.promise); await count(anchor, 2); await screen(page, 'connecting');
      if (action === 'cancel') await page.getByRole('button', { name: '取消', exact: true }).click();
      else await navigateAway(page);
      await bounded(closed.promise); release(); await count(anchor, 1);
      if (action === 'cancel') {
          await screen(page, 'lobby');
          assert.equal(await page.getByLabel('房间码', { exact: true }).inputValue(), '');
        }
      await page.context().close();
    });
  }
  await check('network gate: navigating away from delayed real 201 prevents any later socket', async () => {
    const page = await pageFor('lifecycle-create-navigation'), reached = deferred(), gate = deferred(); let sockets = 0;
    page.on('websocket', () => sockets++);
    await page.route('**/api/transfer/rooms', async (route) => { const response = await route.fetch(); reached.resolve(); await gate.promise;
      try { await route.fulfill({ response }); } catch {} });
    await open(page); await page.getByRole('button', { name: '创建房间', exact: true }).click(); await bounded(reached.promise);
    await navigateAway(page); gate.resolve(); await page.unrouteAll({ behavior: 'wait' });
    assert.equal(sockets, 0); await page.context().close();
  });
  await check('network gate: rename waits for its own authoritative name, locks duplicate submits, and closes no newer editor', async () => {
    const page = await pageFor('lifecycle-rename-ack'), reached = deferred(); let release, paused = false, renameFrames = 0;
    await page.routeWebSocket('**/api/transfer/rooms/*/ws', (route) => {
      const server = route.connectToServer(), buffered = [];
      route.onMessage((message) => { if (JSON.parse(message).type === 'rename') { renameFrames++; paused = true; } server.send(message); });
      release = () => { paused = false; for (const message of buffered.splice(0)) route.send(message); };
      server.onMessage((message) => { if (paused && JSON.parse(message).type === 'peer-list') { buffered.push(message); reached.resolve(); } else route.send(message); });
    });
    await joinCode(page, code); await screen(page, 'chat'); await count(anchor, 2);
    await page.getByRole('button', { name: '成员，2/6', exact: true }).click();
    const old = await page.getByRole('button', { name: '修改我的昵称', exact: true }).textContent();
    await page.getByRole('button', { name: '修改我的昵称', exact: true }).click(); await page.getByLabel('我的昵称', { exact: true }).fill('等待确认');
    await page.locator('[data-rename-form]').evaluate((form) => { form.requestSubmit(); form.requestSubmit(); });
    await bounded(reached.promise);
    assert.equal(renameFrames, 1); assert.equal(await page.locator('[data-action="edit-name"]').textContent(), old);
    assert.equal(await page.locator('[data-rename-form]').getAttribute('aria-busy'), 'true');
    // Closing/remounting a dialog must not let the old Promise remove a new form.
    await page.getByRole('button', { name: '关闭成员', exact: true }).click();
    await page.getByRole('button', { name: '成员，2/6', exact: true }).click();
    await page.getByRole('button', { name: '修改我的昵称', exact: true }).click(); await page.getByLabel('我的昵称', { exact: true }).fill('新编辑草稿');
    release();
    await page.waitForFunction(() => document.querySelector('[data-action="edit-name"]')?.textContent === '等待确认');
    assert.equal(await page.getByLabel('我的昵称', { exact: true }).inputValue(), '新编辑草稿');
    await page.getByLabel('我的昵称', { exact: true }).press('Escape');
    await page.getByRole('button', { name: '关闭成员', exact: true }).click(); await exit(page); await count(anchor, 1); await page.context().close();
  });
  await check('network gate: rename timeout never invents success or sends an ambiguous retry; late authority stays visible', async () => {
    const page = await pageFor('lifecycle-rename-timeout'), reached = deferred(); let release, paused = false, sent = 0;
    await page.routeWebSocket('**/api/transfer/rooms/*/ws', (route) => {
      const server = route.connectToServer(), buffered = [];
      route.onMessage((message) => { if (JSON.parse(message).type === 'rename') { sent++; paused = true; } server.send(message); });
      release = () => { paused = false; for (const message of buffered) route.send(message); };
      server.onMessage((message) => { if (paused) { buffered.push(message); reached.resolve(); } else route.send(message); });
    });
    await joinCode(page, code); await screen(page, 'chat'); await count(anchor, 2);
    await page.getByRole('button', { name: '成员，2/6', exact: true }).click(); await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill('超时但服务已处理'); await page.getByRole('button', { name: '保存', exact: true }).click(); await bounded(reached.promise);
    await page.waitForFunction(() => document.querySelector('[data-rename-form] [role="status"]')?.textContent.includes('重新入房'));
    assert.notEqual(await page.locator('[data-action="edit-name"]').textContent(), '超时但服务已处理');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-rename-form] [role="status"]')?.textContent.includes('重新入房'));
    assert.equal(sent, 1); release();
    await page.waitForFunction(() => document.querySelector('[data-action="edit-name"]')?.textContent === '超时但服务已处理');
    await page.getByLabel('我的昵称', { exact: true }).press('Escape'); await page.getByRole('button', { name: '关闭成员', exact: true }).click();
    await exit(page); await count(anchor, 1); await page.context().close();
  });
  await check('network gate: abnormal WS close settles rename and resumes the same membership', async () => {
    const page = await pageFor('lifecycle-abnormal');
    let dropped = false;
    await page.routeWebSocket('**/api/transfer/rooms/*/ws', (route) => {
      const server = route.connectToServer();
      route.onMessage((message) => {
        if (!dropped && JSON.parse(message).type === 'rename') {
          dropped = true; server.close(); route.close({ code: 1011, reason: 'test-network-failure' });
        } else server.send(message);
      });
    });
    await joinCode(page, code); await screen(page, 'chat'); await count(anchor, 2);
    await page.getByRole('button', { name: '成员，2/6', exact: true }).click(); await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill('中断'); await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-rename-form] [role="status"]')?.textContent.includes('暂时无法修改昵称'));
    await page.waitForSelector('#transfer-app[data-screen="chat"][data-signaling="connected"]');
    await count(anchor, 2);
    assert.ok(dropped && page.roomSockets.length >= 2);
    await page.getByLabel('我的昵称', { exact: true }).press('Escape');
    await page.getByRole('button', { name: '关闭成员', exact: true }).click();
    await exit(page); await count(anchor, 1); await page.context().close();
  });
  report.lifecycleBoundary = 'Native delayed 101 via raw loopback proxy; delayed 201/ack and rename responses via explicit network gates. pagehide/pageshow are synthetic browser events; soft navigation is the actual Astro router. Server slots observed on a real anchor.';
  await exit(anchor); await joinCode(anchor, code); await screen(anchor, 'error');
  assert.match(await anchor.locator('[data-connection-label]').textContent(), /没有找到房间/);
  await anchor.context().close();
}
