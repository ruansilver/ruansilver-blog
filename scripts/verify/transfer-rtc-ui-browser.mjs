import { exitTransferRoom, getTranslationLanguage, readTransferRoomCode, setTranslationLanguage } from './transfer-room-controls.mjs';
import { messageVisibleText, normalizeMessageText } from './message-markdown-text.mjs';
import { verifyRtcOriginal } from './transfer-rtc-frame-metadata.mjs';
import { blockProductFileOffers } from './transfer-file-test-helpers.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';
import { verifyRoomPanelHistory } from './transfer-history-ui.mjs';

function observeUiGenerations() {
  window.__uiGenerations = {};
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(data);
        for (const member of frame.members ?? []) {
          const previous = window.__uiGenerations[member.memberId];
          if (previous && previous !== member.rtcGeneration) window.__mesh.errors.push({ type: 'unexpected-ui-rtc-generation' });
          window.__uiGenerations[member.memberId] = member.rtcGeneration;
        }
      });
    }
  };
}

function observeUiPaths() {
  const NativePC = window.RTCPeerConnection;
  const state = window.__mesh;
  state.pathModes = {};
  state.pathReads = [];
  window.RTCPeerConnection = class extends NativePC {
    constructor(configuration) { super({ ...configuration, iceServers: [] }); }
    setConfiguration(configuration) { super.setConfiguration({ ...configuration, iceServers: [] }); }
    async getStats(...args) {
      const reports = await super.getStats(...args);
      const mode = state.pathModes[this.observedPair.remoteMemberId] ?? 'native';
      state.pathReads.push({ remoteMemberId: this.observedPair.remoteMemberId, mode, atMs: Date.now() });
      if (mode === 'unknown') return new Map();
      if (mode === 'relay') return new Map([...reports].map(([id, value]) =>
        [id, value.type === 'local-candidate' ? { ...value, candidateType: 'relay' } : value]));
      return reports;
    }
  };
  state.nativeSelectedPaths = async () => Promise.all(state.pairs.filter(({ pc }) => pc.connectionState === 'connected').map(async ({ pc, remoteMemberId }) => {
    const reports = await NativePC.prototype.getStats.call(pc);
    const transport = [...reports.values()].find((item) => item.type === 'transport' && item.selectedCandidatePairId);
    const pair = transport && reports.get(transport.selectedCandidatePairId);
    const local = pair && reports.get(pair.localCandidateId), remote = pair && reports.get(pair.remoteCandidateId);
    return { remoteMemberId, selected: Boolean(pair), localType: local?.candidateType, remoteType: remote?.candidateType,
      localProtocol: local?.protocol, remoteProtocol: remote?.protocol };
  }));
}

// Controlled stats classify real native selected pairs. ACK gating and viewport
// simulation remain distinct controls in the report.
export async function verifyRtcUiBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [], pages = [], errors = [], expected = new Map();
  const report = { browser: browser.version(), checks: [], barriers: [], broadcasts: [], layouts: [], screenshots: [],
    boundary: 'S045 independent Chrome contexts, actual JWT/JWKS -> Pages -> DO -> native RTC. Exact POST /turn/credentials has a local authorization-lifetime fixture and native PC construction/configuration uses empty ICE servers. Native selected host candidates establish direct paths for thirty endpoints. Per-member getStats controls exercise relay and unavailable classifications on these same native sessions. Exact translation metadata GET returns unavailable during EN retention. One native text-channel close exercises partial offline. ACK gating and visualViewport simulation are separate controls. Physical TURN, TURN service authorization, devices, cloud, actual file transfers and resume have dedicated scenarios.',
    credentialFixtureRequests: [] };
  let stage;
  async function check(name, work) { stage = name; await work(); report.checks.push(name); console.log(`PASS RTC UI: ${name}`); }
  const count = (page, n) => page.waitForFunction((n) => document.querySelector('[data-member-count]')?.textContent === `${n}/6`, n);
  const selfId = (page) => page.evaluate(() => window.__mesh.selfId);
  async function pageFor(alias, keyboard = false) {
    const context = await browser.newContext({ viewport: { width: keyboard ? 390 : 1440, height: keyboard ? 844 : 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: alias, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context); context.setDefaultTimeout(20000);
    await context.addInitScript({ content: `${meshObserverScript}\n(${observeUiGenerations})();\n(${observeUiPaths})();` });
    if (keyboard) await context.addInitScript(() => {
      const viewport = new EventTarget(); Object.assign(viewport, { height: 844, offsetTop: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport }); window.__testViewport = viewport;
    });
    const page = await context.newPage(); pages.push({ page, alias }); expected.set(page, new Map());
    await page.route(base + '/api/transfer/turn/credentials', async (route) => {
      assert.equal(route.request().method(), 'POST');
      const identity = route.request().postDataJSON();
      assert.match(identity.roomCode, /^\d{6}$/);
      assert.equal(typeof identity.memberId, 'string'); assert.equal(typeof identity.rtcGeneration, 'string');
      report.credentialFixtureRequests.push({ alias, memberId: identity.memberId, atMs: Date.now() });
      await route.fulfill({ json: { iceServers: [{ urls: 'turn:turn.cloudflare.com:3478?transport=udp',
        username: 'isolated-ui-path', credential: 'isolated-ui-fixture' }], expiresAtMs: Date.now() + 7200000, refreshAfterMs: 3600000 },
        headers: { 'Cache-Control': 'no-store' } });
    });
    page.on('pageerror', (error) => errors.push({ alias, name: error.name }));
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      let frame; try { frame = JSON.parse(payload); } catch { errors.push({ alias, name: 'NonJsonWS' }); return; }
      if (frame.type === 'rtc-signal' ? !readRtcSignal(frame, 'targetMemberId') : !['join', 'resume', 'leave', 'rename'].includes(frame.type)) {
        errors.push({ alias, name: 'UnexpectedWSSchema' });
      }
    }));
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]'); return page;
  }
  async function join(page, code) {
    await page.getByLabel('房间码', { exact: true }).fill(code);
  }
  async function exit(page) {
    await exitTransferRoom(page);
  }
  const closed = (page) => page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed'
    && channels.every((dc) => dc.readyState === 'closed')));
  async function mesh(group) {
    await Promise.all(group.map((page) => count(page, group.length)));
    const ids = (await Promise.all(group.map(selfId))).sort(); assert.equal(new Set(ids).size, 6);
    await Promise.all(group.map((page) => page.waitForFunction((ids) => {
      const s = window.__mesh, pairs = s.pairs.filter(({ pc }) => pc.connectionState !== 'closed');
      return document.querySelector('#transfer-app')?.dataset.connection === 'connected' && !s.errors.length
        && JSON.stringify(s.members.map((m) => m.memberId).sort()) === JSON.stringify(ids)
        && pairs.length === 5 && new Set(pairs.map((p) => p.remoteMemberId)).size === 5
        && pairs.every(({ remoteMemberId, pc, channels, createdChannels }) => ids.includes(remoteMemberId) && remoteMemberId !== s.selfId
          && pc.connectionState === 'connected' && pc.signalingState === 'stable' && window.__mesh.validChannels(channels) && createdChannels === 2 * Number(s.selfId < remoteMemberId));
    }, ids)));
    report.barriers.push({ ids, pairCount: 15, endpointCount: 30, atMs: Date.now() });
  }
  async function confirmed(page, id, n = 5) {
    await page.waitForFunction(({ id, n }) => {
      const parts = [...document.querySelectorAll(`[data-message-id="${id}"] [data-receipt-ack]`)].map(item => item.textContent);
      return parts?.length === 5 && parts.filter((p) => p === '已确认接收').length === n;
    }, { id, n });
  }
  async function broadcast(source, group, text, wait = true) {
    const sourceId = await selfId(source), startedAtMs = Date.now();
    await source.getByLabel('输入消息').fill(text); await source.getByLabel('输入消息').press('Enter');
    assert.equal(await source.getByLabel('输入消息').inputValue(), '');
    const id = await source.locator('[data-message-id].is-own:has(.transfer-message-text)').last().getAttribute('data-message-id');
    assert.ok(id.startsWith(`${sourceId}:`));
    for (const page of group) expected.get(page).set(id, text);
    await Promise.all(group.map(async (page) => {
      const row = page.locator(`[data-message-id="${id}"]`); await row.waitFor();
      assert.equal(await row.count(), 1); assert.equal(normalizeMessageText(await row.locator('.transfer-message-text').textContent()), messageVisibleText(text));
      if (page !== source) await verifyRtcOriginal(page, { sequence: Number(id.split(':').at(-1)), remoteMemberId: await selfId(source), text });
    }));
    if (wait) await confirmed(source, id);
    report.broadcasts.push({ messageId: id, sourceId, targetIds: await Promise.all(group.filter((p) => p !== source).map(selfId)),
      textBytes: Buffer.byteLength(text), startedAtMs, observedAtMs: Date.now() }); return id;
  }
  async function rename(page, group, name) {
    await page.getByRole('button', { name: /^成员，/ }).click(); await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill(name); await page.getByRole('button', { name: '保存', exact: true }).click();
    const id = await selfId(page);
    await Promise.all(group.map((p) => p.waitForFunction(({ id, name }) => window.__mesh.members.find((m) => m.memberId === id)?.displayName === name, { id, name })));
    await page.waitForSelector('[data-rename-form]', { state: 'detached' });
    await page.getByRole('button', { name: '关闭成员', exact: true }).click();
  }
  async function retain(page, editing = false) {
    await page.evaluate((editing) => {
      const stream = document.querySelector('[data-message-stream]');
      stream.scrollTop = Math.min(73, Math.max(0, stream.scrollHeight - stream.clientHeight - 80));
      window.__mesh.retained = { stream, scroll: stream.scrollTop, rows: [...stream.children], input: document.querySelector('textarea'),
        file: document.querySelector('[data-pending-files] li'), form: document.querySelector('[data-rename-form]'),
        editor: document.querySelector('[data-rename-input]'), active: document.activeElement, editing,
        inputValue: document.querySelector('textarea').value, fileText: document.querySelector('[data-pending-files] li')?.textContent,
        editorValue: document.querySelector('[data-rename-input]')?.value,
        language: document.querySelector('[data-language][aria-pressed="true"]')?.dataset.language };
    }, editing);
  }
  async function retained(page, rows = true) {
    assert.equal(await page.evaluate((rows) => {
      const r = window.__mesh.retained;
      return r.stream === document.querySelector('[data-message-stream]') && r.scroll === r.stream.scrollTop
        && r.input === document.querySelector('textarea') && r.file === document.querySelector('[data-pending-files] li')
        && r.input.value === r.inputValue && r.file?.textContent === r.fileText
        && r.language === document.querySelector('[data-language][aria-pressed="true"]')?.dataset.language
        && (!r.editing || r.editor.value === r.editorValue) && document.activeElement === r.active && (!rows || r.rows.every((node, i) => r.stream.children[i] === node))
        && (!r.editing || r.editor === document.querySelector('[data-rename-input]') && r.form === document.querySelector('[data-rename-form]'));
    }, rows), true);
  }
  async function layout(page, kind) {
    const result = await page.evaluate(() => {
      const selectors = ['html', '#transfer-app', '.transfer-chat', '[data-message-stream]', '.transfer-message', '[data-message-delivery]', 'dialog'];
      return selectors.flatMap((selector) => [...document.querySelectorAll(selector)].filter((el) => el.getClientRects().length).map((el) => {
        const rect = el.getBoundingClientRect(); return { selector, client: el.clientWidth, scroll: el.scrollWidth, left: rect.left, right: rect.right,
          fits: el.scrollWidth <= el.clientWidth + 1 && rect.left >= -1 && rect.right <= innerWidth + 1 };
      }));
    });
    report.layouts.push({ kind, viewport: page.viewportSize(), theme: await page.locator('html').getAttribute('data-theme'), measurements: result });
    assert.equal(result.every((r) => r.fits), true);
  }
  async function screenshot(page, name) {
    const file = path.join(out, `${name}.png`); await page.screenshot({ path: file }); report.screenshots.push(file);
  }
  try {
    let group = await Promise.all(Array.from({ length: 6 }, (_, i) => pageFor(`ui-${i}`, i === 0)));
    const [watcher, sender, other, , , victim] = group;
    await watcher.getByRole('button', { name: '创建房间', exact: true }).click(); await count(watcher, 1);
    const code = await readTransferRoomCode(watcher);
    await check('six actual members establish thirty current native endpoints', async () => {
      await Promise.all(group.slice(1).map((page) => join(page, code))); await mesh(group);
    });
    await check('panel Back and Forward retain actual room, native RTC, sockets and draft', async () => {
      report.panelHistory = await verifyRoomPanelHistory(watcher);
    });
    const historical = await broadcast(sender, group, '  UI original 🌏\n多行 https://example.org  ');
    const ownHistorical = await broadcast(watcher, group, 'old five-target result');
    async function memberStatuses() {
      assert.equal(await watcher.evaluate(() => {
        const s = window.__mesh, rows = [...document.querySelectorAll('.transfer-member-dialog [data-member-id]')];
        return rows.length === 6 && rows.every((row) => {
          const id = row.dataset.memberId, label = row.querySelector('[data-member-status]').textContent;
          return id === s.selfId ? label === '本机' : label === '直连'
            && s.pairs.some((p) => p.remoteMemberId === id && p.pc.connectionState === 'connected' && p.textChannel?.readyState === 'open');
        });
      }), true);
    }
    await check('self status identifies this device and five remote labels match actual native connections', async () => {
      report.nativePaths = [];
      for (const page of group) {
        await page.waitForFunction(() => document.querySelector('[data-connection-label]')?.textContent === '直连');
        await page.getByRole('button', { name: /^成员，/ }).click();
        await page.waitForFunction(() => [...document.querySelectorAll('[data-member-status]')].filter((node) => node.textContent === '直连').length === 5);
        const observation = await page.evaluate(async () => ({ selfId: window.__mesh.selfId, candidates: await window.__mesh.nativeSelectedPaths(),
          rows: [...document.querySelectorAll('.transfer-member-dialog [data-member-id]')].map((row) => ({ memberId: row.dataset.memberId, status: row.querySelector('[data-member-status]').textContent })),
          summary: document.querySelector('[data-connection-label]').textContent,
          detail: document.querySelector('#transfer-connection-detail').textContent }));
        assert.equal(observation.candidates.length, 5);
        assert.equal(observation.candidates.every((candidate) => candidate.selected && ['host', 'srflx', 'prflx'].includes(candidate.localType)
          && ['host', 'srflx', 'prflx'].includes(candidate.remoteType)), true);
        assert.equal(observation.rows.every((row) => row.status === (row.memberId === observation.selfId ? '本机' : '直连')), true);
        report.nativePaths.push(observation);
        await page.getByRole('button', { name: '关闭成员', exact: true }).click();
      }
      assert.equal(report.nativePaths.flatMap((item) => item.candidates).length, 30);
    });
    await check('members and language panels restore trigger focus and animation lock', async () => {
      for (const name of ['成员，6/6', '翻译显示语言']) {
        const trigger = watcher.getByRole('button', { name, exact: true }); await trigger.click();
        assert.equal(await watcher.locator('html').evaluate((el) => el.classList.contains('rs-lock')), true);
        await watcher.keyboard.press('Escape'); await watcher.locator('dialog').waitFor({ state: 'detached' });
        assert.equal(await trigger.evaluate((el) => document.activeElement === el), true);
        assert.equal(await watcher.locator('html').evaluate((el) => el.classList.contains('rs-lock')), false);
      }
    });
    await check('nickname cancel and input Escape preserve authority; save updates actual roster', async () => {
      const before = await watcher.evaluate(() => window.__mesh.members.find((m) => m.memberId === window.__mesh.selfId).displayName);
      await watcher.getByRole('button', { name: /^成员，/ }).click();
      for (const escape of [false, true]) {
        await watcher.getByRole('button', { name: '修改我的昵称', exact: true }).click();
        await watcher.getByLabel('我的昵称', { exact: true }).fill('not submitted');
        if (escape) await watcher.getByLabel('我的昵称', { exact: true }).press('Escape');
        else await watcher.getByRole('button', { name: '取消', exact: true }).click();
        assert.equal(await watcher.locator('[data-rename-form]').count(), 0);
        assert.equal(await watcher.getByRole('dialog', { name: '成员', exact: true }).isVisible(), true);
        assert.equal(await watcher.getByRole('button', { name: '修改我的昵称', exact: true }).evaluate((el) => document.activeElement === el), true);
      }
      assert.equal(await watcher.evaluate(() => window.__mesh.members.find((m) => m.memberId === window.__mesh.selfId).displayName), before);
      await watcher.getByRole('button', { name: '关闭成员', exact: true }).click(); await rename(watcher, group, '真实保存昵称');
    });
    // Enough actual traffic to make the message stream scrollable at all widths.
    for (let i = 0; i < 8; i++) await broadcast(sender, group, `scroll-${i}\n${'原文 English 🌏\n'.repeat(5)}`);
    report.fileAdmissionInjection = await blockProductFileOffers(watcher);
    await watcher.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata only') });
    await watcher.getByLabel('输入消息').fill('  retained draft\n🌏  ');
    let unavailableTranslationRequests = 0;
    await watcher.route(base + '/api/transfer/translation', async (route) => {
      assert.equal(route.request().method(), 'GET'); unavailableTranslationRequests++;
      await route.fulfill({ json: { revision: 1, available: false }, headers: { 'Cache-Control': 'no-store' } });
    });
    await setTranslationLanguage(watcher, 'en');
    await watcher.waitForFunction(() => {
      const statuses = [...document.querySelectorAll('[data-translation-status]')];
      return statuses.length === 9 && statuses.every((node) => node.textContent === '翻译失败，已显示原文');
    });
    assert.equal(await getTranslationLanguage(watcher), 'en');
    report.pathLanguageFixture = { metadataAvailable: false, requests: unavailableTranslationRequests };
    await watcher.getByRole('button', { name: /^成员，/ }).click(); await watcher.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await watcher.getByLabel('我的昵称', { exact: true }).fill('unsubmitted editor'); await retain(watcher, true);
    await check('remote duplicate names refresh signatures but preserve send-time receipt identities and active edit', async () => {
      const beforeReceipt = await watcher.locator(`[data-message-id="${ownHistorical}"] .transfer-receipt-name`).allTextContents();
      const name = '相同昵称🌏'; await rename(sender, group, name); await rename(other, group, name);
      const id = await selfId(sender);
      assert.equal(await watcher.locator(`[data-message-id="${historical}"] .transfer-sender`).textContent(), `${name} · ${id.slice(-4)}`);
      assert.deepEqual(await watcher.locator(`[data-message-id="${ownHistorical}"] .transfer-receipt-name`).allTextContents(), beforeReceipt);
      for (const page of [sender, other]) assert.equal(await watcher.locator(`[data-message-id="${ownHistorical}"] [data-receipt-target][data-member-id="${await selfId(page)}"] [data-receipt-ack]`).textContent(), '已确认接收');
      await retained(watcher); assert.equal(await watcher.getByLabel('我的昵称', { exact: true }).inputValue(), 'unsubmitted editor');
      assert.equal(await watcher.getByLabel('输入消息').inputValue(), '  retained draft\n🌏  ');
    });
    await check('member-ID path changes retain duplicate names, EN, active editor, nonzero reading, messages, File draft and native identities', async () => {
      const relayId = await selfId(sender), unknownId = await selfId(other);
      await watcher.evaluate(() => {
        const state = window.__mesh, stream = document.querySelector('[data-message-stream]');
        const tree = document.createTreeWalker(stream, NodeFilter.SHOW_ALL), nodes = [];
        while (tree.nextNode()) nodes.push(tree.currentNode);
        state.pathRetained = { nodes, members: [...document.querySelectorAll('.transfer-member-dialog [data-member-id]')],
          pairs: state.pairs.map((pair) => ({ pair, pc: pair.pc, channels: [...pair.channels] })), sockets: [...state.sockets],
          streamMutations: [], observer: new MutationObserver((changes) => state.pathRetained.streamMutations.push(...changes)) };
        state.pathRetained.observer.observe(stream, { subtree: true, childList: true, characterData: true, attributes: true });
      });
      assert.ok(await watcher.locator('[data-message-stream]').evaluate((stream) => stream.scrollTop) > 0);
      const cases = [
        { relay: 'relay', unknown: 'native', relayLabel: '中继', unknownLabel: '直连', summary: '混合路径', detail: '5 位其他成员，直连 4，中继 1，路径未知 0，连接中 0，离线 0' },
        { relay: 'relay', unknown: 'unknown', relayLabel: '中继', unknownLabel: '路径未知', summary: '部分混合路径', detail: '5 位其他成员，直连 3，中继 1，路径未知 1，连接中 0，离线 0' },
        { relay: 'unknown', unknown: 'unknown', relayLabel: '路径未知', unknownLabel: '路径未知', summary: '部分直连', detail: '5 位其他成员，直连 3，中继 0，路径未知 2，连接中 0，离线 0' },
        { relay: 'native', unknown: 'native', relayLabel: '直连', unknownLabel: '直连', summary: '直连', detail: '5 位其他成员，直连 5，中继 0，路径未知 0，连接中 0，离线 0' },
      ];
      report.controlledPaths = [];
      for (const entry of cases) {
        await watcher.evaluate(({ relayId, unknownId, entry }) => {
          const state = window.__mesh; state.pathModes[relayId] = entry.relay; state.pathModes[unknownId] = entry.unknown;
          for (const pair of state.pairs.filter((pair) => [relayId, unknownId].includes(pair.remoteMemberId))) {
            pair.pc.sctp.transport.iceTransport.dispatchEvent(new Event('selectedcandidatepairchange'));
          }
        }, { relayId, unknownId, entry });
        await watcher.waitForFunction(({ relayId, unknownId, entry }) =>
          document.querySelector('[data-member-id="' + relayId + '"] [data-member-status]')?.textContent === entry.relayLabel
          && document.querySelector('[data-member-id="' + unknownId + '"] [data-member-status]')?.textContent === entry.unknownLabel
          && document.querySelector('[data-connection-label]')?.textContent === entry.summary
          && document.querySelector('#transfer-connection-detail')?.textContent === entry.detail, { relayId, unknownId, entry });
        await retained(watcher);
        assert.equal(await watcher.evaluate(() => {
          const state = window.__mesh, retained = state.pathRetained;
          return retained.streamMutations.length === 0 && retained.nodes.every((node) => node.isConnected)
            && retained.members.every((node) => document.querySelector('.transfer-member-dialog [data-member-id="' + node.dataset.memberId + '"]') === node)
            && retained.pairs.length === state.pairs.length && retained.pairs.every(({ pair, pc, channels }) =>
              state.pairs.includes(pair) && pair.pc === pc && channels.every((channel, index) => pair.channels[index] === channel)
              && pc.connectionState === 'connected' && channels.every((channel) => channel.readyState === 'open'))
            && retained.sockets.length === state.sockets.length && retained.sockets.every((socket, index) => state.sockets[index] === socket && socket.readyState === WebSocket.OPEN);
        }), true);
        report.controlledPaths.push({ relayId, unknownId, ...entry, atMs: Date.now(), nativeIdentitiesRetained: true, messageMutations: 0 });
      }
      await watcher.evaluate(() => window.__mesh.pathRetained.observer.disconnect());
      report.controlledPathsNativeCandidates = await watcher.evaluate(() => window.__mesh.nativeSelectedPaths());
      await watcher.evaluate(() => {
        const state = window.__mesh;
        state.samePath = { reads: state.pathReads.length, changes: [], observer: new MutationObserver((changes) => state.samePath.changes.push(...changes)) };
        for (const node of document.querySelectorAll('.transfer-chat-bar, .transfer-member-dialog')) {
          state.samePath.observer.observe(node, { subtree: true, childList: true, characterData: true, attributes: true });
        }
      });
      await watcher.waitForFunction(() => window.__mesh.pathReads.length >= window.__mesh.samePath.reads + 5);
      report.samePathPolling = await watcher.evaluate(() => {
        const state = window.__mesh; state.samePath.observer.disconnect();
        return { additionalReads: state.pathReads.length - state.samePath.reads, mutations: state.samePath.changes.length };
      });
      assert.equal(report.samePathPolling.mutations, 0); await retained(watcher);
    });
    const victimId = await selfId(victim), survivors = group.slice(0, 5), survivorIds = await Promise.all(survivors.map(selfId));
    await Promise.all(survivors.map((p) => p.evaluate((ids) => { window.__mesh.healthy = window.__mesh.pairs.filter((p) => ids.includes(p.remoteMemberId)
      && p.pc.connectionState === 'connected').map((pair) => ({ pair, pc: pair.pc, dc: pair.textChannel })); }, survivorIds)));
    let newcomer;
    await check('leave and new identity preserve active editor, draft, attachment, focus, scroll and healthy objects', async () => {
      await exit(victim); await closed(victim); await Promise.all(survivors.map((p) => count(p, 5))); await retained(watcher);
      newcomer = await pageFor('ui-newcomer'); await join(newcomer, code); group = [...survivors, newcomer]; await mesh(group);
      await retained(watcher); assert.notEqual(await selfId(newcomer), victimId); assert.equal(await newcomer.locator('[data-message-id]').count(), 0);
      assert.equal(await newcomer.evaluate(() => window.__mesh.frames.filter((f) => f.channelKind === 'text' && f.type === 'text').length), 0);
      for (const p of survivors) assert.equal(await p.evaluate(() => window.__mesh.healthy.length === 4 && window.__mesh.healthy.every(({ pair, pc, dc }) =>
        pair.pc === pc && pair.textChannel === dc && pc.connectionState === 'connected' && dc.readyState === 'open')), true);
      await watcher.getByLabel('我的昵称', { exact: true }).press('Escape'); await watcher.getByRole('button', { name: '关闭成员', exact: true }).click();
      report.replacement = { oldId: victimId, newId: await selfId(newcomer), noHistoryBeforeFirstSend: true };
      await setTranslationLanguage(watcher, 'original');
    });
    await check('replacement initiates exact original to five authoritative targets before old members send future text', async () => {
      report.replacement.firstMessageId = await broadcast(newcomer, group, '  新人主动原文 🌏\nconst x = `<literal>`;  ');
      assert.equal(await newcomer.locator('[data-message-id]').count(), 1);
      report.replacement.futureMessageId = await broadcast(sender, group, 'old member future only');
      assert.equal(await newcomer.locator('[data-message-id]').count(), 2);
      assert.equal(await watcher.getByLabel('输入消息').inputValue(), '  retained draft\n🌏  ');
      assert.equal(await watcher.locator('[data-pending-files] li').count(), 1);
    });
    await check('new messages retain old reading position and composer; latest and near-bottom follow work', async () => {
      await watcher.getByLabel('输入消息').focus(); await retain(watcher);
      assert.equal(await watcher.locator('[data-message-stream]').evaluate((s) => s.scrollHeight - s.clientHeight >= 80), true);
      await broadcast(sender, group, 'new while reading old'); await retained(watcher, false);
      await watcher.locator('[data-action="latest"]').waitFor();
      await watcher.locator('[data-action="latest"]').click();
      await watcher.waitForFunction(() => { const s = document.querySelector('[data-message-stream]'); return s.scrollHeight - s.scrollTop - s.clientHeight < 2; });
      await broadcast(sender, group, 'near bottom follows new original');
      await watcher.waitForFunction(() => { const s = document.querySelector('[data-message-stream]'); return s.scrollHeight - s.scrollTop - s.clientHeight < 2; });
      assert.equal(await watcher.locator('[data-action="latest"]').isVisible(), false);
    });
    await check('held actual native ACK updates only delivery and preserves rows, focus, attachment and scroll', async () => {
      const watcherId = await selfId(watcher);
      await newcomer.evaluate((id) => {
        const pair = window.__mesh.pairs.filter((p) => p.remoteMemberId === id && p.pc.connectionState === 'connected');
        if (pair.length !== 1) throw new Error('Unique ACK target required');
        const dc = pair[0].textChannel, send = dc.send.bind(dc), pending = [];
        window.__mesh.ackGate = { pending, release() { dc.send = send; for (const data of pending.splice(0)) send(data); } };
        dc.send = (data) => { if (JSON.parse(data).type === 'text-ack') pending.push(data); else send(data); };
      }, watcherId);
      const id = await broadcast(watcher, group, 'real ACK gate original', false); await confirmed(watcher, id, 4);
      await newcomer.waitForFunction(() => window.__mesh.ackGate.pending.length === 1);
      await watcher.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'ack-held-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('pending attachment') });
      await watcher.getByLabel('输入消息').fill('draft after native send'); await watcher.getByLabel('输入消息').focus(); await retain(watcher);
      const releasedAtMs = Date.now(); await newcomer.evaluate(() => window.__mesh.ackGate.release()); await confirmed(watcher, id); await retained(watcher);
      report.ackGate = { messageId: id, sourceId: watcherId, targetId: await selfId(newcomer), heldNativeSends: 1, releasedAtMs, injectedReceives: 0 };
    });
    const longName = '长'.repeat(23) + '🌏'; assert.equal(Array.from(longName).length, 24);
    await check('all five real recipients accept legal twenty-four-codepoint names', async () => {
      for (const p of group.slice(1)) await rename(p, group, longName);
    });
    await check('real five-target receipt details and menus fit 320/359/360/640 in both themes', async () => {
      const id = await broadcast(watcher, group, 'long current recipients');
      const result = await watcher.locator(`[data-message-id="${id}"] .transfer-receipt-name`).allTextContents();
      assert.equal(result.length, 5); assert.ok(result.every(part => part.startsWith(`${longName} · `)));
      const receipt = watcher.locator(`[data-message-id="${id}"] [data-receipt-trigger]`);
      const details = watcher.locator(`[data-message-id="${id}"] [data-receipt-details]`);
      await watcher.locator(`[data-message-id="${id}"]`).evaluate(async row => {
        await document.fonts.ready;
        await Promise.all(row.getAnimations().map(animation => animation.finished.catch(() => {})));
      });
      // Establish the reading position through the product action before
      // focusing an offscreen row; focus() alone is not a scroll gesture.
      if (await watcher.locator('[data-action="latest"]').isVisible()) await watcher.locator('[data-action="latest"]').click();
      await watcher.waitForFunction(() => { const s = document.querySelector('[data-message-stream]'); return s.scrollHeight - s.scrollTop - s.clientHeight < 2; });
      await receipt.focus(); await details.waitFor({ state: 'visible' });
      await watcher.evaluate(id => {
        const row = document.querySelector(`[data-message-id="${id}"]`);
        window.__nativeReceipt = { row, button: row.querySelector('[data-receipt-trigger]'), panel: row.querySelector('[data-receipt-details]'),
          members: [...row.querySelectorAll('[data-receipt-target]')], top: document.querySelector('[data-message-stream]').scrollTop };
      }, id);
      await sender.locator('[data-message-stream]').hover();
      const readerId = await selfId(sender);
      await watcher.waitForFunction(({ id, readerId }) => document.querySelector(`[data-message-id="${id}"] [data-receipt-target][data-member-id="${readerId}"] [data-receipt-read]`)?.dataset.receiptRead === 'read', { id, readerId });
      report.liveReceiptRetention = await watcher.evaluate(() => {
        const saved = window.__nativeReceipt;
        return { row: saved.row.isConnected, panel: saved.panel.matches(':popover-open'), focus: saved.button === document.activeElement,
          members: saved.members.every(item => item.isConnected), before: saved.top, after: document.querySelector('[data-message-stream]').scrollTop };
      });
      const kept = report.liveReceiptRetention;
      assert.ok(kept.row && kept.panel && kept.focus && kept.members && kept.before === kept.after, JSON.stringify(kept));
      report.liveReceiptUpdate = { messageId: id, readerId, openPanelAndDomFocusScrollRetained: true };
      await watcher.keyboard.press('Escape');
      for (const width of [320, 359, 360, 640]) {
        await watcher.setViewportSize({ width, height: 844 });
        for (const theme of ['dark', 'light']) {
          await watcher.evaluate((theme) => document.documentElement.dataset.theme = theme, theme);
          await watcher.locator('[data-message-stream]').evaluate((s) => { s.scrollTop = s.scrollHeight; });
          await layout(watcher, 'chat'); await screenshot(watcher, `native-ui-${width}-${theme}`);
          await receipt.click(); await details.waitFor({ state: 'visible' });
          const receiptBounds = await details.evaluate(panel => {
            const b = panel.getBoundingClientRect();
            return { x: b.x, y: b.y, right: b.right, bottom: b.bottom,
              fits: b.x >= 0 && b.y >= 0 && b.right <= innerWidth && b.bottom <= innerHeight,
              noHorizontalOverflow: panel.scrollWidth <= panel.clientWidth };
          });
          assert.ok(receiptBounds.fits && receiptBounds.noHorizontalOverflow, JSON.stringify(receiptBounds));
          assert.equal(await details.locator('[data-receipt-target]').count(), 5);
          report.layouts.push({ kind: 'native-receipt-details', width, theme, bounds: receiptBounds });
          await screenshot(watcher, `native-receipt-${width}-${theme}`);
          await watcher.keyboard.press('Escape'); await details.waitFor({ state: 'hidden' });
          await watcher.getByRole('button', { name: /^成员，/ }).click(); await memberStatuses(); await layout(watcher, 'members');
          await screenshot(watcher, `native-members-${width}-${theme}`); await watcher.getByRole('button', { name: '关闭成员', exact: true }).click();
          await watcher.getByRole('button', { name: '翻译显示语言', exact: true }).click(); await layout(watcher, 'language');
          await watcher.getByRole('dialog', { name: '翻译显示语言', exact: true }).locator('[data-action="close-dialog"]').click();
          assert.equal(await watcher.getByRole('button', { name: '翻译显示语言', exact: true }).evaluate((el) => document.activeElement === el), true);
          assert.equal(await watcher.locator('.transfer-chat-bar [data-action="more"]').count(), 0);
          await watcher.locator('.transfer-chat-bar [data-action="exit"]').click({ trial: true });
        }
      }
    });
    await check('simulated keyboard viewport keeps real chat and member sheet within visible bounds', async () => {
      await watcher.setViewportSize({ width: 390, height: 844 });
      for (const offset of [0, 100]) {
        await watcher.evaluate((offset) => { Object.assign(window.__testViewport, { height: 480, offsetTop: offset });
          window.__testViewport.dispatchEvent(new Event('resize')); window.__testViewport.dispatchEvent(new Event('scroll')); }, offset);
        await watcher.waitForFunction((offset) => { const s = document.querySelector('#transfer-app').style;
          return s.getPropertyValue('--transfer-viewport-height') === '480px' && s.getPropertyValue('--transfer-viewport-top') === `${offset}px`; }, offset);
        await watcher.getByLabel('输入消息').focus();
        assert.equal(await watcher.getByLabel('输入消息').evaluate((el) => getComputedStyle(el).fontSize), '16px');
        await broadcast(sender, group, 'actual original during simulated viewport');
        for (const selector of ['.transfer-chat', '.transfer-member-dialog']) {
          if (selector.includes('dialog')) {
            await watcher.getByRole('button', { name: /^成员，/ }).click();
            await watcher.locator(selector).evaluate(async element => {
              await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
            });
          }
          const bounds = await watcher.locator(selector).evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
          report.layouts.push({ kind: 'simulated-keyboard', offset, selector, bounds });
          assert.ok(bounds.top >= offset - 1 && bounds.bottom <= offset + 481);
          if (selector.includes('dialog')) await watcher.getByRole('button', { name: '关闭成员', exact: true }).click();
        }
      }
      await screenshot(watcher, 'native-ui-simulated-keyboard');
    });
    await check('every recorded broadcast and ACK traverses the authoritative native channel exactly once', async () => {
      for (const item of report.broadcasts) {
        const source = await Promise.all(pages.map(async ({ page }) => ({ page, id: await selfId(page) })));
        const sourcePage = source.find((p) => p.id === item.sourceId).page, sequence = Number(item.messageId.split(':').at(-1));
        for (const targetId of item.targetIds) {
          const targetPage = source.find((p) => p.id === targetId).page;
          for (const [page, remoteId, own] of [[sourcePage, targetId, true], [targetPage, item.sourceId, false]]) {
            const frames = await page.evaluate(() => window.__mesh.frames);
            for (const type of ['text', 'text-ack']) assert.equal(frames.filter((f) => f.remoteMemberId === remoteId && f.sequence === sequence
              && f.channelKind === 'text' && f.type === type && f.direction === ((type === 'text') === own ? 'sent' : 'received')).length, 1);
          }
        }
      }
      const newcomerRows = await newcomer.locator('[data-message-id]:has(.transfer-message-text)').evaluateAll((rows) => rows.map((row) => ({ id: row.dataset.messageId, text: row.querySelector('.transfer-message-text').textContent })));
      assert.deepEqual(newcomerRows.map((r) => r.id), [...expected.get(newcomer).keys()]);
      for (const row of newcomerRows) assert.equal(normalizeMessageText(row.text), messageVisibleText(expected.get(newcomer).get(row.id)));
      for (const { page } of pages) {
        const id = await selfId(page);
        const received = await page.evaluate(() => window.__mesh.frames.filter((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'received')
          .map(f => `${f.remoteMemberId}:${window.__uiGenerations[f.remoteMemberId]}:${f.sequence}`));
        assert.deepEqual(received.sort(), [...expected.get(page).keys()].filter((messageId) => !messageId.startsWith(`${id}:`)).sort());
      }
      report.exactReceivedSets = true;
      for (const { page } of pages) assert.equal(await page.evaluate(() => {
        const sent = window.__mesh.frames.filter((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'sent');
        return sent.length === new Set(sent.map((f) => `${f.remoteMemberId}:${f.sequence}`)).size;
      }), true);
    });
    await check('one real native channel closure shows partial direct and offline with six authoritative members', async () => {
      await watcher.evaluate(() => {
        Object.assign(window.__testViewport, { height: 844, offsetTop: 0 });
        window.__testViewport.dispatchEvent(new Event('resize')); window.__testViewport.dispatchEvent(new Event('scroll'));
      });
      await watcher.getByRole('button', { name: /^成员，/ }).click();
      await watcher.getByRole('button', { name: '修改我的昵称', exact: true }).click();
      await watcher.getByLabel('我的昵称', { exact: true }).fill('offline keeps editor'); await retain(watcher, true);
      const offlineId = await selfId(newcomer);
      await watcher.evaluate((offlineId) => {
        const state = window.__mesh;
        state.offlineHealthy = state.pairs.filter((pair) => pair.pc.connectionState === 'connected' && pair.remoteMemberId !== offlineId)
          .map((pair) => ({ pair, pc: pair.pc, channels: [...pair.channels] }));
        const pair = state.pairs.find((pair) => pair.pc.connectionState === 'connected' && pair.remoteMemberId === offlineId);
        if (!pair) throw new Error('Unique current offline target required');
        state.offlineTarget = pair; pair.textChannel.close();
      }, offlineId);
      await watcher.waitForFunction((offlineId) => document.querySelector('[data-member-id="' + offlineId + '"] [data-member-status]')?.textContent === '离线'
        && document.querySelector('[data-connection-label]')?.textContent === '部分直连'
        && document.querySelector('#transfer-connection-detail')?.textContent === '5 位其他成员，直连 4，中继 0，路径未知 0，连接中 0，离线 1', offlineId);
      await count(watcher, 6); await retained(watcher);
      report.partialOffline = await watcher.evaluate(() => ({ memberIds: window.__mesh.members.map((member) => member.memberId),
        offlineId: window.__mesh.offlineTarget.remoteMemberId, offlinePc: window.__mesh.offlineTarget.pc.connectionState,
        offlineChannels: window.__mesh.offlineTarget.channels.map((channel) => channel.readyState),
        healthyIdentitiesRetained: window.__mesh.offlineHealthy.length === 4 && window.__mesh.offlineHealthy.every(({ pair, pc, channels }) =>
          pair.pc === pc && pc.connectionState === 'connected' && channels.every((channel, index) => pair.channels[index] === channel && channel.readyState === 'open')),
        summary: document.querySelector('[data-connection-label]').textContent, detail: document.querySelector('#transfer-connection-detail').textContent }));
      assert.equal(report.partialOffline.offlinePc, 'closed'); assert.deepEqual(report.partialOffline.offlineChannels, ['closed', 'closed']);
      assert.equal(report.partialOffline.healthyIdentitiesRetained, true);
      await watcher.getByLabel('我的昵称', { exact: true }).press('Escape');
      await watcher.getByRole('button', { name: '关闭成员', exact: true }).click();
    });
    await check('all owned native resources close before context teardown and old room expires', async () => {
      for (const page of group.slice(1)) await exit(page); await count(watcher, 1); await Promise.all(pages.map(({ page }) => closed(page)));
      await exit(watcher);
      const status = await watcher.evaluate(async (code) => (await fetch(`/api/transfer/rooms/${code}/ws`)).status, code);
      assert.equal(status, 410); report.oldCodeStatus = status;
    });
    assert.deepEqual(errors, []); report.passed = true; return report;
  } catch (error) {
    report.passed = false; report.failure = { stage, name: error.name, location: error.stack?.split('\n').slice(1).find(line => /\.mjs:\d+:\d+/.test(line))?.trim() };
    throw new Error(`RTC UI failed at ${stage} (${error.name}); metadata report retained`);
  } finally {
    report.errors = errors;
    report.traffic = await Promise.all(pages.map(async ({ page, alias }) => {
      try { return { alias, ...await page.evaluate(() => {
        const s = window.__mesh; return { selfId: s.selfId, fileAdmissionBlockedOffers: window.__fileOfferFixture?.blockedOffers ?? 0, memberIds: s.members.map((m) => m.memberId), errors: s.errors,
          pairs: s.pairs.map(({ index, remoteMemberId, pc, channels }) => ({ index, remoteMemberId, connection: pc.connectionState, channels: channels.map((dc) => dc.readyState) })),
          frames: s.frames, attempts: s.attempts, apiCalls: s.apiCalls, signals: s.signals, states: s.states, pathReads: s.pathReads };
      }) }; } catch { return { alias, observationUnavailable: true }; }
    }));
    if (!report.passed) report.failureCleanup = await Promise.all(pages.map(async ({ page, alias }) => {
      try {
        await page.evaluate(() => { window.__mesh.ackGate?.release(); window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })); });
        await closed(page); return { alias, syntheticPagehide: true, allOwnedResourcesClosedBeforeTeardown: true };
      } catch (error) { return { alias, syntheticPagehide: true, allOwnedResourcesClosedBeforeTeardown: false, name: error.name }; }
    }));
    await Promise.allSettled(contexts.map((c) => c.close())); await browser.close();
    await writeFile(path.join(out, 'rtc-ui-browser-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
}
