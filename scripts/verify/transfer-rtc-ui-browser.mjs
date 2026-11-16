import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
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

// Actual service/native RTC and product UI. Only one ACK's native send is
// temporarily held in memory; simulated visualViewport is explicitly separate.
export async function verifyRtcUiBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [], pages = [], errors = [], expected = new Map();
  const report = { browser: browser.version(), checks: [], barriers: [], broadcasts: [], layouts: [], screenshots: [],
    boundary: 'S037 local independent Chrome contexts, actual JWT/JWKS -> Pages -> DO -> native RTC. Real product messages and legal names; synthetic test input only. ACK gate delays actual native send without injecting receive events. Simulated keyboard viewport, no device/cloud/TURN/file/resume claim.' };
  let stage;
  async function check(name, work) { stage = name; await work(); report.checks.push(name); console.log(`PASS RTC UI: ${name}`); }
  const count = (page, n) => page.waitForFunction((n) => document.querySelector('[data-member-count]')?.textContent === `${n}/6`, n);
  const selfId = (page) => page.evaluate(() => window.__mesh.selfId);
  async function pageFor(alias, keyboard = false) {
    const context = await browser.newContext({ viewport: { width: keyboard ? 390 : 1440, height: keyboard ? 844 : 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: alias, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context); context.setDefaultTimeout(20000);
    await context.addInitScript({ content: `${meshObserverScript}\n(${observeUiGenerations})();` });
    if (keyboard) await context.addInitScript(() => {
      const viewport = new EventTarget(); Object.assign(viewport, { height: 844, offsetTop: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport }); window.__testViewport = viewport;
    });
    const page = await context.newPage(); pages.push({ page, alias }); expected.set(page, new Map());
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
      const parts = document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)?.textContent.split('；');
      return parts?.length === 5 && parts.filter((p) => p.endsWith('：已确认接收')).length === n;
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
      const stream = document.querySelector('[data-message-stream]'); stream.scrollTop = 0;
      window.__mesh.retained = { stream, scroll: stream.scrollTop, rows: [...stream.children], input: document.querySelector('textarea'),
        file: document.querySelector('[data-pending-files] li'), form: document.querySelector('[data-rename-form]'),
        editor: document.querySelector('[data-rename-input]'), active: document.activeElement, editing,
        inputValue: document.querySelector('textarea').value, fileText: document.querySelector('[data-pending-files] li')?.textContent,
        editorValue: document.querySelector('[data-rename-input]')?.value };
    }, editing);
  }
  async function retained(page, rows = true) {
    assert.equal(await page.evaluate((rows) => {
      const r = window.__mesh.retained;
      return r.stream === document.querySelector('[data-message-stream]') && r.scroll === r.stream.scrollTop
        && r.input === document.querySelector('textarea') && r.file === document.querySelector('[data-pending-files] li')
        && r.input.value === r.inputValue && r.file?.textContent === r.fileText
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
        const s = window.__mesh, rows = [...document.querySelectorAll('[data-member-id]')];
        return rows.length === 6 && rows.every((row) => {
          const id = row.dataset.memberId, label = row.querySelector('[data-member-status]').textContent;
          return id === s.selfId ? label === '本机' : label === '全部连通'
            && s.pairs.some((p) => p.remoteMemberId === id && p.pc.connectionState === 'connected' && p.textChannel?.readyState === 'open');
        });
      }), true);
    }
    await check('self status identifies this device and five remote labels match actual native connections', async () => {
      await watcher.getByRole('button', { name: /^成员，/ }).click(); await memberStatuses();
      await watcher.getByRole('button', { name: '关闭成员', exact: true }).click();
    });
    await check('members dialog and mobile menu restore trigger focus and animation lock', async () => {
      for (const name of ['成员，6/6', '更多']) {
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
    await watcher.getByRole('button', { name: /^成员，/ }).click(); await watcher.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await watcher.getByLabel('我的昵称', { exact: true }).fill('unsubmitted editor'); await retain(watcher, true);
    await check('remote duplicate names refresh old signatures and delivery without disturbing active edit', async () => {
      const name = '相同昵称🌏'; await rename(sender, group, name); await rename(other, group, name);
      const id = await selfId(sender);
      assert.equal(await watcher.locator(`[data-message-id="${historical}"] .transfer-sender`).textContent(), `${name} · ${id.slice(-4)}`);
      const delivery = await watcher.locator(`[data-message-id="${ownHistorical}"] [data-message-delivery]`).textContent();
      for (const page of [sender, other]) assert.ok(delivery.includes(`${name} · ${(await selfId(page)).slice(-4)}：已确认接收`));
      await retained(watcher); assert.equal(await watcher.getByLabel('我的昵称', { exact: true }).inputValue(), 'unsubmitted editor');
      assert.equal(await watcher.getByLabel('输入消息').inputValue(), '  retained draft\n🌏  ');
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
    await check('real long five-target delivery and menus fit 390 and 320 in both themes', async () => {
      const id = await broadcast(watcher, group, 'long current recipients');
      const result = await watcher.locator(`[data-message-id="${id}"] [data-message-delivery]`).textContent();
      assert.equal(result.split('；').length, 5); assert.ok(result.split('；').every((part) => part.startsWith(`${longName} · `)));
      for (const width of [390, 320]) {
        await watcher.setViewportSize({ width, height: 844 });
        for (const theme of ['dark', 'light']) {
          await watcher.evaluate((theme) => document.documentElement.dataset.theme = theme, theme);
          await watcher.locator('[data-message-stream]').evaluate((s) => { s.scrollTop = s.scrollHeight; });
          await layout(watcher, 'chat'); await screenshot(watcher, `native-ui-${width}-${theme}`);
          await watcher.getByRole('button', { name: /^成员，/ }).click(); await memberStatuses(); await layout(watcher, 'members');
          await screenshot(watcher, `native-members-${width}-${theme}`); await watcher.getByRole('button', { name: '关闭成员', exact: true }).click();
          await watcher.getByRole('button', { name: '更多', exact: true }).click(); await layout(watcher, 'more');
          await watcher.getByRole('button', { name: '关闭菜单', exact: true }).click();
          assert.equal(await watcher.getByRole('button', { name: '更多', exact: true }).evaluate((el) => document.activeElement === el), true);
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
          frames: s.frames, attempts: s.attempts, apiCalls: s.apiCalls, signals: s.signals, states: s.states };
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
