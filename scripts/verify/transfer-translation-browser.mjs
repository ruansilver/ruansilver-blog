import { exitTransferRoom, getTranslationLanguage, readTransferRoomCode, setTranslationLanguage } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { processIdentity } from './transfer-process-sampler-client.mjs';
import { messageVisibleText } from './message-markdown-text.mjs';

const translatedText = (language, text) => `${language === 'zh' ? '译文中' : 'English translation'}\n\n${text}`;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function deferred() {
  let resolvePromise;
  const promise = new Promise((done) => { resolvePromise = done; });
  return { promise, resolve: resolvePromise };
}

async function waitForHeldResponse(promise) {
  let timer;
  try {
    await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Held translation response timed out')), 20000);
    })]);
  } finally { clearTimeout(timer); }
}

function portClosed(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') resolve(true);
      else reject(error);
    });
  });
}

export async function verifyTranslationBrowser({ base, signed, out }) {
  const report = {
    checks: [], messages: [], meshes: [], screenshots: [], resources: {}, messageResourceRequests: [],
    boundary: 'Real RS256/JWKS -> Pages -> independent room DO -> six product BrowserContexts -> native RTC/DataChannel originals and ACKs. Only exact GET /api/transfer/translation and POST /api/transfer/translate use page.route fixtures. Synthetic translations verify display, cache and cancellation. No live-provider quality or capacity claim. Product file and saved-file acceptance belongs to the standard native scenarios.',
  };
  const endpoints = [], contexts = [], openContexts = new Set(), errors = [], heldResponses = new Set();
  let server, browser, stage = 'browser-startup';
  const check = async (name, work) => {
    stage = name;
    await work();
    report.checks.push(name);
    console.log(`PASS TRANSLATION: ${name}`);
  };
  const count = (page, value) => page.waitForFunction((value) => document.querySelector('[data-member-count]')?.textContent === `${value}/6`, value);
  const selfId = (page) => page.evaluate(() => window.__mesh.selfId);
  const row = (page, id) => page.locator(`[data-message-id="${id}"]`);
  const closed = (page) => page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed'
    && channels.every((channel) => channel.readyState === 'closed')));

  async function pageFor(index) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: `translation-six-${index}`, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context);
    openContexts.add(context);
    context.on('close', () => openContexts.delete(context));
    context.setDefaultTimeout(20000);
    await context.addInitScript({ content: meshObserverScript });
    await context.addInitScript(() => {
      window.__translationProbe = { requests: [], unhandled: [], textHashes: [] };
      window.addEventListener('unhandledrejection', () => window.__translationProbe.unhandled.push('unhandledrejection'));
      const originalFetch = window.fetch;
      window.fetch = (input, init = {}) => {
        const pathname = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
        if (!['/api/transfer/translation', '/api/transfer/translate'].includes(pathname)) return originalFetch(input, init);
        const request = { pathname, method: init.method || 'GET', credentials: init.credentials, cache: init.cache,
          hasSignal: Boolean(init.signal), aborted: false };
        window.__translationProbe.requests.push(request);
        init.signal?.addEventListener('abort', () => { request.aborted = true; }, { once: true });
        return originalFetch(input, init);
      };
      const observe = (channel) => {
        if (channel.label !== 'transfer-text-v1') return;
        const hash = async (data, direction) => {
          const frame = JSON.parse(data); if (frame.type !== 'text') return;
          const bytes = new TextEncoder().encode(frame.text);
          const digest = await crypto.subtle.digest('SHA-256', bytes);
          const textSha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
          const remoteMemberId = window.__mesh.pairs.find(({ channels }) => channels.includes(channel))?.remoteMemberId;
          window.__translationProbe.textHashes.push({ direction, sequence: frame.sequence, remoteMemberId, textSha256, bytes: bytes.length });
        };
        const send = channel.send.bind(channel);
        channel.send = (data) => { const result = send(data); void hash(data, 'sent'); return result; };
        channel.addEventListener('message', ({ data }) => { void hash(data, 'received'); });
      };
      const NativePC = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends NativePC {
        constructor(...args) { super(...args); this.addEventListener('datachannel', ({ channel }) => observe(channel)); }
        createDataChannel(...args) { const channel = super.createDataChannel(...args); observe(channel); return channel; }
      };
    });
    await context.route('https://message-resource.invalid/**', async (route) => {
      report.messageResourceRequests.push({ index, url: route.request().url() }); await route.abort();
    });
    const page = await context.newPage();
    const endpoint = { page, index, language: 'original', requests: [], failures: new Map() };
    endpoints.push(endpoint);
    page.on('pageerror', (error) => errors.push({ index, name: error.name }));
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      const frame = JSON.parse(payload);
      if (frame.type === 'rtc-signal' ? !readRtcSignal(frame, 'targetMemberId') : !['join', 'resume', 'leave', 'rename'].includes(frame.type)) {
        errors.push({ index, name: 'Unexpected outbound WS schema' });
      }
    }));
    await page.route(`${base}/api/transfer/translation`, async (route) => {
      assert.equal(route.request().method(), 'GET');
      await route.fulfill({ json: { revision: 1, available: true }, headers: { 'Cache-Control': 'no-store' } });
    });
    await page.route(`${base}/api/transfer/translate`, async (route) => {
      assert.equal(route.request().method(), 'POST');
      const body = route.request().postDataJSON();
      assert.equal(body.revision, 1);
      assert.ok(['zh', 'en'].includes(body.targetLanguage));
      assert.equal(typeof body.text, 'string');
      endpoint.requests.push({ language: body.targetLanguage, textSha256: sha256(body.text), bytes: Buffer.byteLength(body.text) });
      const hold = endpoint.hold?.text === body.text ? endpoint.hold : undefined;
      if (hold) {
        endpoint.hold = undefined;
        hold.started.resolve();
        await hold.released.promise;
      }
      try {
        const status = endpoint.failures.get(body.text) || 200;
        await route.fulfill({ status, json: status === 200 ? { revision: 1, text: translatedText(body.targetLanguage, body.text) }
          : { error: 'private fixture service diagnostic must stay hidden' }, headers: { 'Cache-Control': 'no-store' } });
      } finally {
        if (hold) { heldResponses.delete(hold); hold.done.resolve(); }
      }
    });
    const assets = [];
    const observeAsset = response => {
      const url = new URL(response.url());
      if (url.origin !== base || !/^\/_astro\/[^/]+\.(js|css)$/.test(url.pathname)) return;
      assets.push(response);
    };
    page.on('response', observeAsset);
    const html = await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
    page.off('response', observeAsset);
    assert.ok(assets.some(response => response.url().endsWith('.js')));
    const hashes = {};
    for (const response of [html, ...assets]) {
      const file = response === html ? '/transfer/index.html' : new URL(response.url()).pathname;
      hashes[file] = sha256(await response.body());
      assert.equal(hashes[file], sha256(await readFile('dist' + file)), file);
    }
    (report.pageAssets ??= []).push(hashes);
    return endpoint;
  }

  async function join(page, code) {
    await page.getByLabel('房间码', { exact: true }).fill(code);
  }

  async function exit(page) {
    await exitTransferRoom(page);
  }

  async function mesh(label) {
    await Promise.all(endpoints.map(({ page }) => count(page, 6)));
    const ids = (await Promise.all(endpoints.map(({ page }) => selfId(page)))).sort();
    assert.equal(new Set(ids).size, 6);
    await Promise.all(endpoints.map(async ({ page }) => {
      await count(page, 6);
      await page.waitForFunction((ids) => {
        const live = window.__mesh.pairs.filter(({ pc }) => pc.connectionState !== 'closed');
        return document.querySelector('#transfer-app')?.dataset.connection === 'connected' && live.length === 5
          && JSON.stringify(window.__mesh.members.map(({ memberId }) => memberId).sort()) === JSON.stringify(ids)
          && live.every(({ pc, channels }) => pc.connectionState === 'connected' && window.__mesh.validChannels(channels));
      }, ids);
    }));
    report.meshes.push({ label, pairCount: 15, endpointCount: 30, memberIds: ids });
  }

  async function language(endpoint, value) {
    await setTranslationLanguage(endpoint.page, value);
    endpoint.language = value;
  }

  async function display(page, id, text, { original, failed = false, pending = false } = {}) {
    await page.waitForFunction(({ id, text, failed, pending, original }) => {
      const element = document.querySelector(`[data-message-id="${id}"]`);
      const status = element?.querySelector('[data-translation-status]')?.textContent || '';
      const visible = (node) => {
        const content = node?.cloneNode(true);
        content?.querySelectorAll('.transfer-code-head').forEach((head) => head.remove());
        return content?.textContent.replace(/\s+/g, ' ').trim();
      };
      return visible(element?.querySelector(':scope > .transfer-message-text')) === text
        && (!failed || status === '翻译失败，已显示原文')
        && (!pending || status === '正在翻译，先显示原文')
        && (original === undefined || visible(element?.querySelector('[data-translation-original] .transfer-message-text')) === original);
    }, { id, text: messageVisibleText(text), failed, pending, original: original === undefined ? undefined : messageVisibleText(original) });
  }

  async function broadcast(source, text, { pending = [], failed = [], skipped = [], translated = true } = {}) {
    await source.page.getByLabel('输入消息', { exact: true }).fill(text);
    await source.page.getByLabel('输入消息', { exact: true }).press('Enter');
    const id = await source.page.locator('[data-message-id].is-own').last().getAttribute('data-message-id');
    const sourceId = await selfId(source.page);
    const targets = await Promise.all(endpoints.filter((endpoint) => endpoint !== source).map(async (endpoint) => {
      const shouldTranslate = translated && !skipped.includes(endpoint.index) && endpoint.language !== 'original';
      const waiting = pending.includes(endpoint.index), failure = failed.includes(endpoint.index);
      const textExpected = shouldTranslate && !waiting && !failure ? translatedText(endpoint.language, text) : text;
      await display(endpoint.page, id, textExpected, { failed: failure, pending: waiting,
        ...(shouldTranslate && !waiting && !failure ? { original: text } : {}) });
      return { index: endpoint.index, memberId: await selfId(endpoint.page), originalEqual: true };
    }));
    await display(source.page, id, text);
    await source.page.waitForFunction((id) => {
      const parts = [...document.querySelectorAll(`[data-message-id="${id}"] [data-receipt-ack]`)];
      return parts.length === 5 && parts.every(part => part.dataset.receiptAck === 'confirmed');
    }, id);
    report.messages.push({ id, sourceIndex: source.index, sourceId, targets, textSha256: sha256(text), bytes: Buffer.byteLength(text) });
    return id;
  }

  function hold(endpoint, text) {
    const response = { text, started: deferred(), released: deferred(), done: deferred() };
    endpoint.hold = response;
    heldResponses.add(response);
    return response;
  }

  const sentTextCounts = () => Promise.all(endpoints.map(({ page }) => page.evaluate(() => window.__mesh.frames
    .filter((frame) => frame.channelKind === 'text' && frame.type === 'text' && frame.direction === 'sent').length)));
  // Trusted menu pointer movement can legitimately send text-read receipts.
  // Compare all other text-channel traffic and account for reads separately.
  const nonReadFrames = () => Promise.all(endpoints.map(({ page }) => page.evaluate(() => window.__mesh.frames
    .filter((frame) => frame.channelKind === 'text' && frame.type !== 'text-read'))));
  const retry = (endpoint, id) => row(endpoint.page, id).getByRole('button', { name: '重试翻译', exact: true }).click();

  async function single(endpoint, id, targetLanguage) {
    const element = row(endpoint.page, id);
    await element.scrollIntoViewIfNeeded(); await element.hover();
    await element.getByRole('button', { name: '更多消息操作', exact: true }).click();
    const menu = endpoint.page.getByRole('dialog', { name: '消息操作', exact: true });
    assert.deepEqual(await menu.locator('[data-message-language]:visible').allTextContents(), ['EN', '中']);
    await menu.locator(`[data-message-language="${targetLanguage}"]`).click();
  }

  async function holdManualRetry(endpoint, text) {
    endpoint.failures.set(text, 502);
    const id = await broadcast(endpoints[0], text, { failed: [endpoint.index] });
    endpoint.failures.delete(text);
    const held = hold(endpoint, text);
    await retry(endpoint, id);
    await waitForHeldResponse(held.started.promise);
    await display(endpoint.page, id, text, { pending: true });
    const requestIndex = await endpoint.page.evaluate(() => window.__translationProbe.requests.length - 1);
    return { id, held, requestIndex };
  }

  async function holdOwnTranslation(endpoint, text) {
    const id = await broadcast(endpoint, text), held = hold(endpoint, text);
    await single(endpoint, id, 'en'); await waitForHeldResponse(held.started.promise);
    await display(endpoint.page, id, text, { pending: true });
    const requestIndex = await endpoint.page.evaluate(() => window.__translationProbe.requests.length - 1);
    return { id, held, requestIndex };
  }

  async function navigate(page, url) {
    await page.evaluate((url) => {
      window.__translationNavigation = 'same-document';
      const link = document.createElement('a'); link.href = url; document.body.append(link); link.click();
    }, url);
    await page.waitForURL(`**${url}`);
    assert.equal(await page.evaluate(() => window.__translationNavigation), 'same-document');
  }

  try {
    server = await chromium.launchServer({ channel: 'chrome', headless: true,
      args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
    report.resources.browserRoot = await processIdentity(server.process().pid, 'browser');
    report.resources.browserPort = Number(new URL(server.wsEndpoint()).port);
    const args = (await readFile(`/proc/${server.process().pid}/cmdline`, 'utf8')).split('\0');
    report.resources.profile = args.find((argument) => argument.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
    assert.ok(report.resources.browserRoot && report.resources.profile);
    browser = await chromium.connect(server.wsEndpoint());
    report.browser = browser.version();
    for (let index = 0; index < 6; index++) await pageFor(index);
    let code;
    await check('Six actual signed product members establish fifteen native pairs and thirty endpoints', async () => {
      await endpoints[0].page.getByRole('button', { name: '创建房间', exact: true }).click();
      await count(endpoints[0].page, 1);
      code = await readTransferRoomCode(endpoints[0].page);
      for (const endpoint of endpoints.slice(1)) await join(endpoint.page, code);
      await mesh('six-initial');
    });
    const languages = ['original', 'zh', 'en', 'original', 'en', 'zh'];
    await check('Six independent language choices retain exact originals across all thirty directed recipients', async () => {
      for (const endpoint of endpoints) await language(endpoint, languages[endpoint.index]);
      assert.deepEqual(await Promise.all(endpoints.map(({ page }) => getTranslationLanguage(page))), languages);
      for (const endpoint of endpoints) await broadcast(endpoint, `真实原文 ${endpoint.index}，English！🙂\nAPI \`const x = 1;\` https://example.test/a?x=1&y=2`);
    });
    await check('Translated rows reveal exact original details and preserve punctuation, protected text and markup as text', async () => {
      const message = report.messages[0];
      const details = row(endpoints[1].page, message.id).locator('[data-translation-original]');
      await details.getByText('原文', { exact: true }).click();
      assert.equal(await details.getAttribute('open'), '');
      const text = '你好 <img src=x onerror="window.__translationUnsafe=true"> English！🙂';
      await broadcast(endpoints[0], text);
      for (const endpoint of endpoints) {
        assert.equal(await endpoint.page.locator('.transfer-message-text img, .transfer-message-text script').count(), 0);
        assert.equal(await endpoint.page.evaluate(() => window.__translationUnsafe), undefined);
      }
    });
    await check('Markdown originals and translations retain headings, lists, code and links with no active remote content', async () => {
      const text = '## 结构化消息 English\n\n段落 **重点** 和 *强调*、`roomCode`。\n\n- 第一项\n  - 子项\n\n[说明](https://example.test/guide)\n\n~~~js\nconst roomCode = "000000";\n~~~\n\n![远程图片](https://message-resource.invalid/image.png)\n\n<img src="https://message-resource.invalid/html.png" onerror="window.__translationUnsafe=true">';
      const id = await broadcast(endpoints[0], text);
      for (const endpoint of endpoints) {
        const body = row(endpoint.page, id).locator(':scope > .transfer-message-text');
        assert.equal(await body.getByRole('heading', { name: '结构化消息 English', exact: true }).count(), 1);
        assert.equal(await body.locator('ul ul li').textContent(), '子项');
        assert.equal(await body.locator('strong').textContent(), '重点');
        assert.equal(await body.locator('em').textContent(), '强调');
        assert.equal(await body.locator('p code').textContent(), 'roomCode');
        assert.equal(await body.locator('pre code').textContent(), 'const roomCode = "000000";\n');
        const link = body.getByRole('link', { name: '说明', exact: true });
        assert.equal(await link.getAttribute('href'), 'https://example.test/guide');
        assert.equal(await link.getAttribute('target'), '_blank');
        assert.equal(await link.getAttribute('rel'), 'noopener noreferrer nofollow');
        if (endpoint.language !== 'original') {
          const original = row(endpoint.page, id).locator('[data-translation-original]');
          await original.locator('summary').click();
          assert.equal(await original.locator('h2').textContent(), '结构化消息 English');
          assert.equal(await original.locator('pre code').textContent(), 'const roomCode = "000000";\n');
        }
        assert.equal(await row(endpoint.page, id).locator('img,script,iframe,object,embed').count(), 0);
        assert.equal(await endpoint.page.evaluate(() => window.__translationUnsafe), undefined);
      }
      assert.deepEqual(report.messageResourceRequests, []);
      report.markdownMessage = { id, textSha256: sha256(text), bytes: Buffer.byteLength(text), structuredOnAllSixEndpoints: true };
    });
    await check('Switching original then back uses cached POST results without rebroadcasting text', async () => {
      const endpoint = endpoints[2], before = endpoint.requests.length, frames = await sentTextCounts();
      await language(endpoint, 'original');
      assert.equal(await endpoint.page.locator('[data-translation-original]').count(), 0);
      await language(endpoint, 'en');
      const first = report.messages[0];
      const original = `真实原文 0，English！🙂\nAPI \`const x = 1;\` https://example.test/a?x=1&y=2`;
      await display(endpoint.page, first.id, translatedText('en', original), { original });
      await endpoint.page.waitForFunction(() => !document.querySelector('[data-translation-status]'));
      assert.equal(endpoint.requests.length, before);
      assert.deepEqual(await sentTextCounts(), frames);
    });
    await check('Punctuation-only and protected code messages skip all model POST calls', async () => {
      const counts = endpoints.map((endpoint) => endpoint.requests.length);
      await broadcast(endpoints[0], '!!!，。！？…🙂 12345', { translated: false });
      await broadcast(endpoints[0], '`const x = 1;` https://example.test API', { translated: false });
      assert.deepEqual(endpoints.map((endpoint) => endpoint.requests.length), counts);
    });
    await check('Both inline delimiter orders skip every translation request and keep mixed code on automatic and single targets', async () => {
      const [sender, , receiver] = endpoints;
      const counts = () => Promise.all(endpoints.map(({ page }) => page.evaluate(() => window.__translationProbe.requests.length)));
      for (const [code, visible] of [['`  a``中文  `', ' a``中文 '], ['``  a`中文  ``', ' a`中文 ']]) {
        const before = await counts();
        const pure = await broadcast(sender, code, { translated: false });
        await single(sender, pure, 'en');
        assert.deepEqual(await counts(), before);
        for (const endpoint of [receiver, sender]) {
          assert.equal(await row(endpoint.page, pure).locator('code').textContent(), visible);
          assert.equal(await row(endpoint.page, pure).locator('[data-translation-feedback],details').count(), 0);
        }
        const text = '前文 English ' + code + ' 后文';
        const mixed = await broadcast(sender, text);
        await single(sender, mixed, 'en');
        await display(sender.page, mixed, translatedText('en', text), { original: text });
        for (const endpoint of [receiver, sender]) {
          const message = row(endpoint.page, mixed);
          assert.equal(await message.locator(':scope > .transfer-message-text code').textContent(), visible);
          assert.equal(await message.locator('[data-translation-original] code').textContent(), visible);
          assert.equal(endpoint.requests.at(-1).textSha256, sha256(text));
        }
      }
    });
    await check('Explicit own and peer targets remain independent of original headers and never resend native originals or ACKs', async () => {
      const source = endpoints[0], peer = endpoints[1], text = '单条目标 independent 中文 English！';
      const previous = [source.language, peer.language];
      await language(source, 'original'); await language(peer, 'original');
      const id = await broadcast(source, text), frames = await nonReadFrames();
      await single(source, id, 'en'); await display(source.page, id, translatedText('en', text), { original: text });
      await single(peer, id, 'zh'); await display(peer.page, id, translatedText('zh', text), { original: text });
      assert.equal(await getTranslationLanguage(source.page), 'original'); assert.equal(await getTranslationLanguage(peer.page), 'original');
      assert.deepEqual(source.requests.at(-1), { language: 'en', textSha256: sha256(text), bytes: Buffer.byteLength(text) });
      assert.deepEqual(peer.requests.at(-1), { language: 'zh', textSha256: sha256(text), bytes: Buffer.byteLength(text) });
      await language(source, 'original'); await language(peer, 'original');
      await display(source.page, id, text); await display(peer.page, id, text);
      assert.equal(await row(source.page, id).locator('[data-translation-original]').count(), 0);
      assert.equal(await row(peer.page, id).locator('[data-translation-original]').count(), 0);
      assert.deepEqual(await nonReadFrames(), frames);
      await language(source, previous[0]); await language(peer, previous[1]);
      report.singleTranslation = { id, own: 'en', peer: 'zh', originalHeaders: true, extraTextOrAckFrames: 0 };
    });
    await check('Own explicit failure retries its saved target and a newer explicit target excludes the held native response', async () => {
      const endpoint = endpoints[0], previous = endpoint.language, text = '本人失败 explicit retry 中文 English！';
      await language(endpoint, 'original');
      const id = await broadcast(endpoint, text), frames = await nonReadFrames();
      endpoint.failures.set(text, 502); await single(endpoint, id, 'en'); await display(endpoint.page, id, text, { failed: true });
      endpoint.failures.delete(text);
      const held = hold(endpoint, text); await retry(endpoint, id); await waitForHeldResponse(held.started.promise);
      const requestIndex = await endpoint.page.evaluate(() => window.__translationProbe.requests.length - 1);
      await display(endpoint.page, id, text, { pending: true });
      assert.equal(endpoint.requests.at(-1).language, 'en'); assert.equal(await getTranslationLanguage(endpoint.page), 'original');
      await single(endpoint, id, 'zh'); await display(endpoint.page, id, translatedText('zh', text), { original: text });
      await endpoint.page.waitForFunction(index => window.__translationProbe.requests[index].aborted, requestIndex);
      held.released.resolve(); await waitForHeldResponse(held.done.promise);
      await display(endpoint.page, id, translatedText('zh', text), { original: text });
      assert.deepEqual(await nonReadFrames(), frames); await language(endpoint, previous);
    });
    await check('Same-language explicit selection clears its old native task and head selection clears a held own override', async () => {
      const endpoint = endpoints[0], previous = endpoint.language, text = '仅含中文的原文';
      await language(endpoint, 'original');
      const id = await broadcast(endpoint, text, { skipped: endpoints.filter(item => item.language === 'zh').map(item => item.index) }), frames = await nonReadFrames(), held = hold(endpoint, text);
      await single(endpoint, id, 'en'); await waitForHeldResponse(held.started.promise);
      const requestIndex = await endpoint.page.evaluate(() => window.__translationProbe.requests.length - 1);
      await single(endpoint, id, 'zh');
      await endpoint.page.waitForFunction(index => window.__translationProbe.requests[index].aborted, requestIndex);
      held.released.resolve(); await waitForHeldResponse(held.done.promise);
      await display(endpoint.page, id, text);
      assert.equal(await row(endpoint.page, id).locator('[data-translation-feedback],[data-translation-original]').count(), 0);
      const text2 = '头部撤销 own held 中文 English！', id2 = await broadcast(endpoint, text2), held2 = hold(endpoint, text2);
      await single(endpoint, id2, 'en'); await waitForHeldResponse(held2.started.promise);
      const index2 = await endpoint.page.evaluate(() => window.__translationProbe.requests.length - 1);
      await language(endpoint, 'en');
      await endpoint.page.waitForFunction(index => window.__translationProbe.requests[index].aborted, index2);
      held2.released.resolve(); await waitForHeldResponse(held2.done.promise);
      await display(endpoint.page, id2, text2);
      assert.equal(await row(endpoint.page, id2).locator('[data-translation-original]').count(), 0);
      // The second broadcast is independently included in the final authoritative frame audit.
      assert.ok((await nonReadFrames())[0].length >= frames[0].length); await language(endpoint, previous);
    });
    await check('429 and 502 manual retries update the original row once without new RTC text or ACKs', async () => {
      const text = '## 服务失败 Chinese 中文！\n\n- **保留这一行** 和 `roomCode`\n\n[说明](https://example.test/retry)\n\n```js\nconst value = 1;\n```';
      endpoints[4].failures.set(text, 429);
      endpoints[5].failures.set(text, 502);
      const id = await broadcast(endpoints[0], text, { failed: [4, 5] });
      const frames = await nonReadFrames();
      const rows = await Promise.all(endpoints.map(({ page }) => page.locator('[data-message-id]').count()));
      const delivery = await row(endpoints[0].page, id).locator('[data-receipt-ack]').allTextContents();
      for (const endpoint of endpoints.slice(4)) await row(endpoint.page, id).evaluate((element) => { window.__manualRetryRow = element; });
      const again = hold(endpoints[4], text);
      await retry(endpoints[4], id);
      await waitForHeldResponse(again.started.promise);
      await display(endpoints[4].page, id, text, { pending: true });
      again.released.resolve(); await waitForHeldResponse(again.done.promise);
      await display(endpoints[4].page, id, text, { failed: true });
      endpoints[4].failures.clear();
      endpoints[5].failures.clear();
      for (const endpoint of endpoints.slice(4)) {
        const before = endpoint.requests.length;
        const held = hold(endpoint, text);
        await row(endpoint.page, id).getByRole('button', { name: '重试翻译', exact: true }).evaluate((button) => {
          button.click(); button.click(); button.click();
        });
        await waitForHeldResponse(held.started.promise);
        await display(endpoint.page, id, text, { pending: true });
        assert.equal(await row(endpoint.page, id).getByRole('button', { name: '重试翻译', exact: true }).isDisabled(), true);
        assert.equal(endpoint.requests.length, before + 1);
        assert.deepEqual(endpoint.requests.at(-1), { language: endpoint.language, textSha256: sha256(text), bytes: Buffer.byteLength(text) });
        held.released.resolve(); await waitForHeldResponse(held.done.promise);
        await display(endpoint.page, id, translatedText(endpoint.language, text), { original: text });
        assert.equal(await row(endpoint.page, id).evaluate((element) => element === window.__manualRetryRow), true);
        assert.equal(await row(endpoint.page, id).getByRole('button', { name: '重试翻译', exact: true }).count(), 0);
      }
      assert.deepEqual(await nonReadFrames(), frames);
      assert.deepEqual(await Promise.all(endpoints.map(({ page }) => page.locator('[data-message-id]').count())), rows);
      assert.deepEqual(await row(endpoints[0].page, id).locator('[data-receipt-ack]').allTextContents(), delivery);
      report.manualRetry = { id, sameRow: true, originalPreserved: true, duplicatePosts: 0, extraTextOrAckFrames: 0, repeatedFailureRecoverable: true };
      for (const endpoint of endpoints) assert.doesNotMatch(await endpoint.page.locator('#transfer-app').textContent(), /private fixture service diagnostic/);
    });
    await check('Language switch during manual retry aborts the old result and uses the current target', async () => {
      const endpoint = endpoints[1], text = '语言切换 held 中文 English！';
      const { id, held, requestIndex } = await holdManualRetry(endpoint, text);
      const frames = await nonReadFrames();
      await language(endpoint, 'en');
      await display(endpoint.page, id, translatedText('en', text), { original: text });
      await endpoint.page.waitForFunction((index) => window.__translationProbe.requests[index].aborted, requestIndex);
      held.released.resolve();
      await waitForHeldResponse(held.done.promise);
      await display(endpoint.page, id, translatedText('en', text), { original: text });
      assert.deepEqual(endpoint.requests.at(-1), { language: 'en', textSha256: sha256(text), bytes: Buffer.byteLength(text) });
      assert.deepEqual(await nonReadFrames(), frames);
    });
    await check('Room exit during manual retry prevents late output from filling the lobby or new member', async () => {
      const endpoint = endpoints[5], text = '退出房间 late 中文 English！';
      const { id, held, requestIndex } = await holdManualRetry(endpoint, text);
      const own = await holdOwnTranslation(endpoint, '本人退出 explicit held 中文 English！');
      const oldMemberId = await selfId(endpoint.page);
      await exit(endpoint.page);
      await endpoint.page.waitForSelector('#transfer-app[data-screen="lobby"]');
      await closed(endpoint.page);
      await Promise.all(endpoints.slice(0, 5).map(({ page }) => count(page, 5)));
      await endpoint.page.waitForFunction((index) => window.__translationProbe.requests[index].aborted, requestIndex);
      await endpoint.page.waitForFunction(index => window.__translationProbe.requests[index].aborted, own.requestIndex);
      held.released.resolve(); own.held.released.resolve();
      await waitForHeldResponse(held.done.promise); await waitForHeldResponse(own.held.done.promise);
      assert.equal(await endpoint.page.locator('[data-message-id]').count(), 0);
      await join(endpoint.page, code);
      endpoint.language = 'original';
      await mesh('rejoined-new-member');
      assert.notEqual(await selfId(endpoint.page), oldMemberId);
      assert.equal(await getTranslationLanguage(endpoint.page), 'original');
      assert.equal(await endpoint.page.locator('[data-message-id]').count(), 0);
      assert.equal(await row(endpoint.page, id).count(), 0);
      const calls = endpoint.requests.length;
      await broadcast(endpoints[0], '重入之后 text 中文！');
      assert.equal(endpoint.requests.length, calls);
    });
    await check('Soft navigation disposes a held manual retry and preserves the new page from late output', async () => {
      const endpoint = endpoints[2], text = '软导航 late retry 中文 English！';
      const { id, held, requestIndex } = await holdManualRetry(endpoint, text);
      const own = await holdOwnTranslation(endpoint, '本人软导航 explicit held 中文 English！');
      await navigate(endpoint.page, '/about/');
      await closed(endpoint.page);
      await Promise.all(endpoints.filter((item) => item !== endpoint).map(({ page }) => count(page, 5)));
      await endpoint.page.waitForFunction((index) => window.__translationProbe.requests[index].aborted, requestIndex);
      await endpoint.page.waitForFunction(index => window.__translationProbe.requests[index].aborted, own.requestIndex);
      await navigate(endpoint.page, '/transfer/');
      await endpoint.page.waitForSelector('#transfer-app[data-controller-ready="true"][data-screen="lobby"]');
      held.released.resolve(); own.held.released.resolve(); await waitForHeldResponse(held.done.promise); await waitForHeldResponse(own.held.done.promise);
      assert.equal(await row(endpoint.page, own.id).count(), 0);
      assert.equal(await row(endpoint.page, id).count(), 0);
      assert.equal(await endpoint.page.getByRole('button', { name: '重试翻译', exact: true }).count(), 0);
      await join(endpoint.page, code);
      endpoint.language = 'original';
      await mesh('soft-navigation-new-member');
      assert.equal(await getTranslationLanguage(endpoint.page), 'original');
      assert.equal(await row(endpoint.page, id).count(), 0);
    });
    await check('Every received original and ACK crosses its authoritative native channel exactly once', async () => {
      const frames = await Promise.all(endpoints.map(({ page }) => page.evaluate(() => window.__mesh.frames)));
      const hashes = await Promise.all(endpoints.map(({ page }) => page.evaluate(() => window.__translationProbe.textHashes)));
      report.readReceipts = frames.map(rows => {
        const reads = rows.filter(frame => frame.type === 'text-read');
        assert.ok(reads.every(frame => frame.sequence !== null && (frame.direction === 'sent' || frame.trusted)));
        return reads.length;
      });
      for (const message of report.messages) {
        const sequence = Number(message.id.split(':').at(-1));
        for (const target of message.targets) {
          for (const [index, remoteMemberId, type, direction] of [
            [message.sourceIndex, target.memberId, 'text', 'sent'],
            [message.sourceIndex, target.memberId, 'text-ack', 'received'],
            [target.index, message.sourceId, 'text', 'received'],
            [target.index, message.sourceId, 'text-ack', 'sent'],
          ]) {
            const matches = frames[index].filter((frame) => frame.channelKind === 'text' && frame.remoteMemberId === remoteMemberId
              && frame.sequence === sequence && frame.type === type && frame.direction === direction);
            assert.equal(matches.length, 1);
            if (direction === 'received') assert.equal(matches[0].trusted, true);
            if (type === 'text') {
              const originals = hashes[index].filter((frame) => frame.remoteMemberId === remoteMemberId && frame.sequence === sequence && frame.direction === direction);
              assert.equal(originals.length, 1);
              assert.equal(originals[0].textSha256, message.textSha256);
              assert.equal(originals[0].bytes, message.bytes);
            }
          }
        }
      }
      report.directedMessages = report.messages.reduce((count, message) => count + message.targets.length, 0);
      report.rtcOriginalHashes = hashes;
    });
    await check('Wide and narrow translated product screenshots retain readable originals and page-local language controls', async () => {
      for (const width of [1440, 390]) {
        const page = endpoints[1].page;
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const screenshot = path.join(out, `translation-product-${width}.png`);
        await page.screenshot({ path: screenshot });
        report.screenshots.push(screenshot);
      }
    });
    await check('All six endpoints release every native peer and channel before browser teardown', async () => {
      for (const endpoint of endpoints.slice(1)) await exit(endpoint.page);
      await count(endpoints[0].page, 1);
      await exit(endpoints[0].page);
      await Promise.all(endpoints.map(({ page }) => closed(page)));
      for (const endpoint of endpoints) {
        const observation = await endpoint.page.evaluate(() => ({ errors: window.__mesh.errors, unhandled: window.__translationProbe.unhandled,
          requests: window.__translationProbe.requests }));
        assert.deepEqual(observation.errors, []);
        assert.deepEqual(observation.unhandled, []);
        assert.ok(observation.requests.every((request) => request.credentials === 'same-origin' && request.cache === 'no-store' && request.hasSignal));
      }
      assert.deepEqual(errors, []);
    });
    report.translationRequests = endpoints.map(({ index, requests }) => ({ index, posts: requests }));
    report.passed = true;
    return report;
  } catch (error) {
    report.passed = false;
    report.failure = { stage, name: error.name, source: error.stack?.split('\n').slice(1).find((line) => /\.mjs:\d+:\d+/.test(line))?.trim() };
    throw new Error(`Translation browser verification failed at ${stage} (${error.name}); metadata report retained`);
  } finally {
    for (const response of heldResponses) response.released.resolve();
    const cleanupErrors = [];
    if (browser?.isConnected()) {
      try {
        const cdp = await browser.newBrowserCDPSession();
        const processes = (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
        report.resources.browserProcesses = (await Promise.all(processes.map((item) => processIdentity(item.id, item.type)))).filter(Boolean);
        await cdp.detach();
      } catch (error) { cleanupErrors.push({ action: 'process-identities', name: error.name }); }
    }
    for (const context of contexts) {
      try { await context.close(); } catch (error) { cleanupErrors.push({ action: 'context-close', name: error.name }); }
    }
    if (browser) { try { await browser.close(); } catch (error) { cleanupErrors.push({ action: 'browser-close', name: error.name }); } }
    if (server) { try { await server.close(); } catch (error) { cleanupErrors.push({ action: 'browser-server-close', name: error.name }); } }
    if (report.resources.browserRoot) {
      const previous = report.resources.browserRoot;
      const remaining = await processIdentity(previous.pid, 'browser');
      report.resources.browserRootExited = !remaining || remaining.startTicks !== previous.startTicks;
      report.resources.processExits = await Promise.all((report.resources.browserProcesses || []).map(async (previous) => {
        const current = await processIdentity(previous.pid, previous.role);
        return { ...previous, exited: !current || current.startTicks !== previous.startTicks };
      }));
      report.resources.browserTreeExited = report.resources.processExits.every((item) => item.exited);
      report.resources.browserPortClosed = await portClosed(report.resources.browserPort);
      if (report.resources.browserRootExited && report.resources.browserTreeExited && report.resources.profile) {
        await rm(report.resources.profile, { recursive: true, force: true });
        report.resources.profileRemoved = await stat(report.resources.profile).then(() => false, (error) => {
          if (error.code === 'ENOENT') return true;
          throw error;
        });
      }
      if (!report.resources.browserRootExited || !report.resources.browserTreeExited || !report.resources.browserPortClosed || !report.resources.profileRemoved) {
        cleanupErrors.push({ action: 'owned-resource-postcheck', name: 'IncompleteCleanup' });
      }
    }
    report.resources.contextCount = contexts.length;
    report.resources.contextsRemaining = openContexts.size;
    report.resources.cleanupErrors = cleanupErrors;
    if (cleanupErrors.length) report.passed = false;
    await writeFile(path.join(out, 'translation-browser-report.json'), `${JSON.stringify(report, null, 2)}\n`);
    if (cleanupErrors.length) throw new Error('Translation browser cleanup failed; metadata report retained');
  }
}
