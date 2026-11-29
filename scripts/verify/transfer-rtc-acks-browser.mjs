import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import { messageVisibleText, normalizeMessageText } from './message-markdown-text.mjs';
import { verifyRtcOriginal } from './transfer-rtc-frame-metadata.mjs';
import { blockProductFileOffers } from './transfer-file-test-helpers.mjs';
import { buildObservedFileProduct } from './transfer-file-product-observer.mjs';
import { fileDraftAdmissionObserverScript, observeFileAdmissionReservations, captureFileDraftAdmission, assertFileDraftRetained, assertNoFileAdmissionResources } from './transfer-file-draft-admission-observer.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';

// Real service/native RTC; ACK loss and synthetic late ACKs are test-only.
export async function verifyRtcAcksBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [], errors = [], pagesById = new Map();
  const report = { browser: browser.version(), checks: [], scenarios: [],
    boundary: 'S034 local six independent contexts per scenario; real signed JWT/JWKS -> Pages -> DO -> native RTC. ACK drops/native synthetic ACKs/old-channel DOM events explicitly marked. No cloud, TURN, device, precise S035 limits or S032 lifecycle claim.' };
  let productScript;
  report.productObservation = 'Current complete product with existing read-only owner/resource instrumentation; unchanged admission and native transport';
  report.browserDownloads = [];
  let stage, scenario;
  async function check(name, work) {
    stage = name; await work(); report.checks.push(name); console.log(`PASS ACK: ${name}`);
  }
  const count = (page, n) => page.waitForFunction((n) => document.querySelector('[data-member-count]')?.textContent === `${n}/6`, n);
  const selfId = async (page) => { const id = await page.evaluate(() => window.__mesh.selfId); pagesById.set(id, page); return id; };
  const sequence = (id) => Number(id.split(':').at(-1));
  async function pageFor(alias) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: alias, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context); context.setDefaultTimeout(20000);
    await context.addInitScript({ content: meshObserverScript + '\n' + fileDraftAdmissionObserverScript });
    await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route => route.fulfill({ contentType: 'text/javascript', body: productScript }));
    const page = await context.newPage(); scenario.pages.push({ page, alias });
    page.on('download', () => report.browserDownloads.push({ alias, atMs: Date.now() }));
    page.on('pageerror', (error) => errors.push({ alias, name: error.name }));
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      let frame; try { frame = JSON.parse(payload); } catch { errors.push({ alias, name: 'NonJsonWS' }); return; }
      if (frame.type === 'rtc-signal' ? !readRtcSignal(frame, 'targetMemberId') : !['join', 'resume', 'leave', 'rename'].includes(frame.type)) {
        errors.push({ alias, name: 'UnexpectedWSSchema' });
      }
    }));
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
    await observeFileAdmissionReservations(page);
    return page;
  }
  async function join(page, code) {
    await page.getByLabel('房间码', { exact: true }).fill(code);
  }
  async function exit(page) {
    await exitTransferRoom(page);
  }
  async function closed(page) {
    await page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed'
      && channels.every((dc) => dc.readyState === 'closed')));
  }
  async function mesh(group) {
    await Promise.all(group.map((page) => count(page, 6)));
    const ids = (await Promise.all(group.map(selfId))).sort(); assert.equal(new Set(ids).size, 6);
    await Promise.all(group.map((page) => page.waitForFunction((ids) => {
      const state = window.__mesh, live = state.pairs.filter(({ pc }) => pc.connectionState !== 'closed');
      return document.querySelector('#transfer-app')?.dataset.connection === 'connected'
        && JSON.stringify(state.members.map(({ memberId }) => memberId).sort()) === JSON.stringify(ids)
        && live.length === 5 && live.every(({ remoteMemberId, pc, channels }) => ids.includes(remoteMemberId)
          && pc.connectionState === 'connected' && window.__mesh.validChannels(channels));
    }, ids)));
    for (const page of group) assert.equal(await page.evaluate((ids) => {
      const state = window.__mesh, live = state.pairs.filter(({ pc }) => pc.connectionState !== 'closed');
      return !state.errors.length && new Set(live.map(({ remoteMemberId }) => remoteMemberId)).size === 5
        && live.every(({ remoteMemberId, createdChannels, channels }) => remoteMemberId !== state.selfId && ids.includes(remoteMemberId)
          && createdChannels === 2 * Number(state.selfId < remoteMemberId) && window.__mesh.validChannels(channels));
    }, ids), true);
    scenario.barriers ??= []; scenario.barriers.push({ ids, endpointCount: 30, atMs: Date.now() });
  }
  async function fresh(kind) {
    scenario = { kind, pages: [] }; report.scenarios.push(scenario);
    const group = await Promise.all(Array.from({ length: 6 }, (_, i) => pageFor(`acks-${kind}-${i}`)));
    await group[0].getByRole('button', { name: '创建房间', exact: true }).click(); await count(group[0], 1);
    const code = await readTransferRoomCode(group[0]);
    await Promise.all(group.slice(1).map((page) => join(page, code)));
    await check(`${kind}: fresh six-member native mesh`, () => mesh(group));
    return { group, code };
  }
  async function drop(page, remoteId, value = true) {
    await page.evaluate(({ remoteId, value }) => { window.__mesh.faults[remoteId] = { dropAcks: value }; }, { remoteId, value });
  }
  async function ack(page, remoteId, number) {
    const receiver = pagesById.get(remoteId), senderId = await selfId(page);
    const before = await receiver.evaluate(({ senderId, number }) => window.__mesh.frames.filter((f) => f.channelKind === 'text' && f.type === 'text-ack'
      && f.direction === 'received' && f.remoteMemberId === senderId && f.sequence === number).length, { senderId, number });
    await page.evaluate(({ remoteId, number }) => {
      const state = window.__mesh, pairs = state.pairs.filter(({ remoteMemberId, pc, channels }) => remoteMemberId === remoteId
        && pc.connectionState === 'connected' && window.__mesh.validChannels(channels));
      if (pairs.length !== 1) throw new Error('Expected unique live ACK pair');
      const saved = state.faults[remoteId]; delete state.faults[remoteId];
      try {
        pairs[0].textChannel.send(JSON.stringify({ type: 'text-ack', sequence: number }));
        state.frames.at(-1).injected = true; state.attempts.at(-1).injected = true;
      } finally { state.faults[remoteId] = saved; }
    }, { remoteId, number });
    await receiver.waitForFunction(({ senderId, number, before }) => window.__mesh.frames.filter((f) => f.channelKind === 'text' && f.type === 'text-ack'
      && f.direction === 'received' && f.remoteMemberId === senderId && f.sequence === number).length > before, { senderId, number, before });
  }
  async function delivery(page, id, statuses) {
    await page.waitForFunction(({ id, statuses }) => {
      const parts = [...document.querySelectorAll(`[data-message-id="${id}"] [data-receipt-ack]`)];
      return parts.length === 5 && Object.entries(statuses).every(([status, n]) => parts.filter(p => p.textContent === status).length === n);
    }, { id, statuses });
    const snapshot = await page.evaluate(id => [...document.querySelectorAll(`[data-message-id="${id}"] [data-receipt-target]`)].map(item => ({
      memberId: item.dataset.memberId, label: item.querySelector('.transfer-receipt-name').textContent,
      status: item.querySelector('[data-receipt-ack]').textContent, read: item.querySelector('[data-receipt-read]').textContent,
    })), id);
    (scenario.deliverySnapshots ??= []).push({ messageId: id, atMs: Date.now(), recipients: snapshot });
  }
  async function target(page, id, memberId, status) {
    scenario.targetAttempt = { messageId: id, memberId, status, startedAtMs: Date.now() };
    await page.waitForFunction(({ id, memberId, status }) => {
      return document.querySelector(`[data-message-id="${id}"] [data-receipt-target][data-member-id="${memberId}"] [data-receipt-ack]`)?.textContent === status;
    }, { id, memberId, status }, { timeout: 4000 }).catch(async error => {
      scenario.targetAttempt.observation = await page.evaluate(({ id, memberId }) => {
        const note = document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`);
        return { memberInCurrentRoster: window.__mesh.members.some(m => m.memberId === memberId), rowExists: Boolean(note),
          statuses: [...(note?.querySelectorAll('[data-receipt-ack]') ?? [])].map(p => p.textContent) };
      }, { id, memberId });
      throw error;
    });
    scenario.targetAttempt.passed = true;
    (scenario.targetSnapshots ??= []).push({ messageId: id, memberId, status, atMs: Date.now() });
  }
  async function send(source, recipients, text, statuses) {
    const ownBefore = await source.locator('[data-message-id].is-own').count();
    const startedAtMs = Date.now();
    await source.getByLabel('输入消息').fill(text); await source.getByLabel('输入消息').press('Enter');
    assert.equal(await source.getByLabel('输入消息').inputValue(), '');
    assert.equal(await source.locator('[data-message-id].is-own').count(), ownBefore + 1);
    const id = await source.locator('[data-message-id].is-own').last().getAttribute('data-message-id');
    await Promise.all(recipients.map(async (page) => {
      const row = page.locator(`[data-message-id="${id}"]`); await row.waitFor();
      assert.equal(normalizeMessageText(await row.locator('.transfer-message-text').textContent()), messageVisibleText(text)); assert.equal(await row.count(), 1);
      await verifyRtcOriginal(page, { sequence: Number(id.split(':').at(-1)), remoteMemberId: await selfId(source), text });
    }));
    await delivery(source, id, statuses);
    scenario.sends ??= []; scenario.sends.push({ messageId: id, sourceId: await selfId(source), targetIds: await Promise.all(recipients.map(selfId)),
      textBytes: Buffer.byteLength(text), startedAtMs, observedAtMs: Date.now(), statuses });
    return id;
  }
  async function rename(page, group, name) {
    await page.getByRole('button', { name: /^成员，/ }).click();
    await page.getByRole('button', { name: '修改我的昵称' }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill(name); await page.getByRole('button', { name: '保存', exact: true }).click();
    const id = await selfId(page);
    await Promise.all(group.map((p) => p.waitForFunction(({ id, name }) => window.__mesh.members.find((m) => m.memberId === id)?.displayName === name, { id, name })));
    await page.getByRole('button', { name: '关闭成员', exact: true }).click();
  }
  async function collect() {
    scenario.traffic = await Promise.all(scenario.pages.map(async ({ page, alias }) => {
      try { return { alias, ...await page.evaluate(() => {
        const s = window.__mesh;
        return { selfId: s.selfId, fileAdmissionBlockedOffers: window.__fileOfferFixture?.blockedOffers ?? 0, memberIds: s.members.map((m) => m.memberId), errors: s.errors,
          pairs: s.pairs.map(({ index, remoteMemberId, pc, channels }) => ({ index, remoteMemberId, connection: pc.connectionState,
            channels: channels.map((dc) => dc.readyState) })), frames: s.frames, attempts: s.attempts, apiCalls: s.apiCalls,
          injectedOldEvents: s.injectedOldEvents ?? [], burst: s.burst };
      }) }; } catch { return { alias, observationUnavailable: true }; }
    }));
  }
  async function finish(group) {
    await check(`${scenario.kind}: each native text is sent once per target and sequence`, async () => {
      for (const { page } of scenario.pages) assert.equal(await page.evaluate(() => {
        const sent = window.__mesh.frames.filter((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'sent' && !f.injected);
        return sent.length === new Set(sent.map((f) => `${f.remoteMemberId}:${f.sequence}`)).size;
      }), true);
    });
    await check(`${scenario.kind}: all native resources close before context teardown`, async () => {
      for (const page of group.slice(1)) await exit(page);
      await count(group[0], 1); await Promise.all(scenario.pages.map(({ page }) => closed(page))); await exit(group[0]);
      scenario.closedFileBudgets = await Promise.all(scenario.pages.map(({ page }) => page.evaluate(() => window.__catalogResources.usedBytes)));
      assert.ok(scenario.closedFileBudgets.every(bytes => bytes === 0));
    });
    await collect(); assert.ok(scenario.traffic.every((s) => !s.observationUnavailable && !s.errors.length));
    const closing = scenario.pages.map(({ page }) => page.context()); delete scenario.pages;
    await Promise.all(closing.map((context) => context.close()));
  }
  try {
    productScript = await buildObservedFileProduct(report, false);
    {
      let { group, code } = await fresh('names-replacement');
      const [source, other, , , , victim] = group, sourceId = await selfId(source), victimId = await selfId(victim), otherId = await selfId(other);
      await source.setViewportSize({ width: 1440, height: 480 });
      const confirmed = await send(source, group.slice(1), 'confirmed original 🌏', { '已确认接收': 5 });
      const reverse = await send(victim, group.slice(0, 5), 'sender original 🌏', { '已确认接收': 5 });
      await drop(victim, sourceId);
      const pending = await send(source, group.slice(1), 'waiting original 🌏', { '已确认接收': 4, '等待确认': 1 });
      report.fileAdmissionInjection = await blockProductFileOffers(source);
      await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata only') });
      scenario.fileDraft = await captureFileDraftAdmission(source);
      await source.getByLabel('输入消息').fill('  retained draft\n🌏  ');
      // Establish the same reading gesture as a user. A bare scrollTop write
      // during composer/font resizing can be restored as layout movement.
      await source.evaluate(() => document.fonts.ready);
      await source.locator('[data-message-stream]').hover();
      await source.mouse.wheel(0, -2000);
      await source.waitForFunction(() => document.querySelector('[data-message-stream]').scrollTop === 0
        && document.querySelector('[data-action=latest]').hidden === false);
      await source.evaluate(() => {
        const s = window.__mesh; s.retainedRows = [...document.querySelectorAll('[data-message-id]')];
        s.retainedInput = document.querySelector('textarea'); s.retainedFile = document.querySelector('[data-pending-files] li');
        s.retainedStream = document.querySelector('[data-message-stream]'); s.retainedScroll = s.retainedStream.scrollTop;
        s.retainedDistance = s.retainedStream.scrollHeight - s.retainedStream.scrollTop - s.retainedStream.clientHeight;
      });
      assert.ok(await source.evaluate(() => window.__mesh.retainedDistance >= 80), 'Reading fixture must start at least 80px above the latest messages');
      await check('frozen receipt identities survive rename and duplicate names while message headers refresh', async () => {
        const beforeLabels = await source.locator('[data-receipt-target] .transfer-receipt-name').allTextContents();
        await rename(victim, group, 'same-name');
        await target(source, confirmed, victimId, '已确认接收'); await target(source, pending, victimId, '等待确认');
        await rename(other, group, 'same-name');
        for (const id of [confirmed, pending]) await target(source, id, otherId, '已确认接收');
        await target(source, confirmed, victimId, '已确认接收'); await target(source, pending, victimId, '等待确认');
        assert.equal(await source.locator(`[data-message-id="${reverse}"] .transfer-sender`).textContent(), `same-name · ${victimId.slice(-4)}`);
        assert.deepEqual(await source.locator('[data-receipt-target] .transfer-receipt-name').allTextContents(), beforeLabels);
      });
      await check('waiting exit and same-name replacement keep old ID result and no history', async () => {
        // Select by authoritative victim ID, never roster or array position.
        await source.evaluate((id) => { window.__mesh.oldPair = window.__mesh.pairs.find((p) => p.remoteMemberId === id && p.pc.connectionState === 'connected'); }, victimId);
        const survivors = group.slice(0, 5);
        const survivorIds = await Promise.all(survivors.map(selfId));
        await Promise.all(survivors.map((page) => page.evaluate((ids) => {
          window.__mesh.healthy = window.__mesh.pairs.filter((p) => ids.includes(p.remoteMemberId) && p.pc.connectionState === 'connected')
            .map((pair) => ({ pair, pc: pair.pc, dc: pair.textChannel }));
        }, survivorIds)));
        await target(source, pending, victimId, '等待确认');
        const sentAtMs = await source.evaluate((n) => window.__mesh.frames.find((f) => f.direction === 'sent' && f.channelKind === 'text' && f.type === 'text' && f.sequence === n).atMs, sequence(pending));
        const exitAtMs = Date.now(); assert.ok(exitAtMs - sentAtMs < 10000);
        await exit(victim); await closed(victim); await Promise.all(survivors.map((p) => count(p, 5)));
        await delivery(source, pending, { '已确认接收': 4, '未确认接收': 1 });
        const settledAtMs = Date.now(); assert.ok(settledAtMs - sentAtMs < 10000);
        scenario.exitSettlement = { messageId: pending, victimId, sentAtMs, exitAtMs, settledAtMs };
        await target(source, confirmed, victimId, '已确认接收'); await target(source, pending, victimId, '未确认接收');
        assert.equal(await source.getByLabel('输入消息').inputValue(), '  retained draft\n🌏  ');
        scenario.exitRetention = await source.evaluate(() => {
          const s = window.__mesh;
          return { rowsConnected: s.retainedRows.every(row => row.isConnected), focusRetained: document.activeElement === s.retainedInput,
            originalScrollTop: s.retainedScroll, currentScrollTop: s.retainedStream.scrollTop, initialDistance: s.retainedDistance,
            currentDistance: s.retainedStream.scrollHeight - s.retainedStream.scrollTop - s.retainedStream.clientHeight };
        });
        assert.equal(await source.evaluate(() => window.__mesh.retainedRows.every((r) => r.isConnected)
          && document.activeElement === window.__mesh.retainedInput
          && window.__mesh.retainedStream.scrollTop === window.__mesh.retainedScroll), true);
        const newcomer = await pageFor('acks-same-name-new-id'); await join(newcomer, code); group = [...survivors, newcomer];
        await mesh(group); await rename(newcomer, group, 'same-name');
        const newId = await selfId(newcomer); assert.notEqual(newId, victimId);
        assert.equal(await newcomer.locator('[data-message-id]').count(), 0);
        await target(source, confirmed, victimId, '已确认接收'); await target(source, pending, victimId, '未确认接收');
        assert.equal(await source.getByLabel('输入消息').inputValue(), '  retained draft\n🌏  ');
        assert.equal(await source.evaluate(() => window.__mesh.retainedRows.every((r) => r.isConnected)
          && document.activeElement === window.__mesh.retainedInput
          && window.__mesh.retainedStream.scrollTop === window.__mesh.retainedScroll
          && window.__mesh.retainedFile === document.querySelector('[data-pending-files] li')), true);
        await drop(newcomer, sourceId);
        const next = await send(source, group.slice(1), 'new member only receives new original', { '已确认接收': 4, '等待确认': 1 });
        await source.evaluate((number) => {
          const s = window.__mesh;
          s.oldPair.textChannel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'text-ack', sequence: number }) }));
          s.frames.at(-1).injected = true; s.frames.at(-1).kind = 'closed-channel-dom-event';
          (s.injectedOldEvents ??= []).push({ remoteMemberId: s.oldPair.remoteMemberId, sequence: number, atMs: Date.now(), kind: 'closed-channel-dom-event' });
        }, sequence(next));
        await ack(other, sourceId, sequence(next));
        await target(source, next, newId, '等待确认');
        await ack(newcomer, sourceId, sequence(next)); await delivery(source, next, { '已确认接收': 5 });
        scenario.replacement = { oldId: victimId, newId, oldMessageId: pending, newMessageId: next };
        for (const page of survivors) assert.equal(await page.evaluate(() => window.__mesh.healthy.length === 4
          && window.__mesh.healthy.every(({ pair, pc, dc }) => pair.pc === pc && pair.textChannel === dc && pc.connectionState === 'connected' && dc.readyState === 'open')), true);
        assert.equal(await source.getByLabel('输入消息').inputValue(), '');
        scenario.fileAdmission = await assertFileDraftRetained(source, 1);
        scenario.fileResources = await assertNoFileAdmissionResources(group);
        // Explicit submission re-renders the draft list. Its actual File and
        // source identity are checked above; the text input must stay mounted.
        assert.equal(await source.evaluate(() => window.__mesh.retainedInput === document.querySelector('textarea')), true);
      });
      await finish(group);
    }
    {
      const { group } = await fresh('timeout-identity');
      const source = group[0], other = group[1], victim = group[5], sourceId = await selfId(source), victimId = await selfId(victim);
      await drop(victim, sourceId);
      const id = await send(source, group.slice(1), 'timeout original', { '已确认接收': 4, '等待确认': 1 });
      await check('different peer and wrong sequence cannot confirm target; real ten-second timeout', async () => {
        await ack(other, sourceId, sequence(id)); await ack(victim, sourceId, sequence(id) + 1000);
        await target(source, id, victimId, '等待确认');
        await delivery(source, id, { '已确认接收': 4, '未确认接收': 1 });
        const timeoutAtMs = Date.now();
        const sentAtMs = await source.evaluate((number) => window.__mesh.frames.find((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'sent' && f.sequence === number).atMs, sequence(id));
        scenario.timeout = { messageId: id, sentAtMs, timeoutAtMs, elapsedMs: timeoutAtMs - sentAtMs };
        assert.ok(timeoutAtMs - sentAtMs >= 10000, `ACK timeout must not be early: ${timeoutAtMs - sentAtMs}ms`);
        assert.ok(timeoutAtMs - sentAtMs < 16000, `ACK timeout observation is delayed: ${timeoutAtMs - sentAtMs}ms`);
      });
      await check('late same-peer ACK stays unconfirmed and cannot settle later sequence', async () => {
        const next = await send(source, group.slice(1), 'later original', { '已确认接收': 4, '等待确认': 1 });
        await ack(victim, sourceId, sequence(id));
        // A later valid ACK is an ordered native barrier after the stale ACK.
        await target(source, next, victimId, '等待确认');
        await ack(victim, sourceId, sequence(next)); await delivery(source, next, { '已确认接收': 5 });
        await target(source, id, victimId, '未确认接收');
        scenario.late = { oldMessageId: id, currentMessageId: next, targetId: victimId };
      });
      await finish(group);
    }
    {
      const { group } = await fresh('pending-capacity');
      const source = group[0], victim = group[5], sourceId = await selfId(source), victimId = await selfId(victim);
      await drop(victim, sourceId);
      report.fileAdmissionInjection = await blockProductFileOffers(source);
      await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata only') });
      scenario.fileDraft = await captureFileDraftAdmission(source);
      await check('32 simultaneous pending broadcasts establish before first ten-second timeout', async () => {
        await source.evaluate(() => {
          const input = document.querySelector('textarea'), burst = window.__mesh.burst = [];
          for (let i = 0; i < 32; i++) {
            input.value = `burst ${i} 🌏`;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            const submittedAtMs = Date.now(); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            burst.push({ submittedAtMs, messageId: document.querySelector('[data-message-id].is-own:last-child')?.dataset.messageId,
              inputCleared: input.value === '' });
          }
        });
        await source.waitForFunction(() => {
          const rows = [...document.querySelectorAll('[data-message-id].is-own [data-message-delivery]')];
          return rows.length === 32 && rows.every((r) => {
            const p = [...r.querySelectorAll('[data-receipt-ack]')]; return p.length === 5 && p.filter(s => s.textContent === '已确认接收').length === 4 && p.filter(s => s.textContent === '等待确认').length === 1;
          });
        });
        const burst = await source.evaluate(() => window.__mesh.burst);
        assert.ok(burst.every((b) => b.inputCleared && b.messageId));
        assert.equal(new Set(burst.map((b) => b.messageId)).size, 32);
        scenario.capacity = { firstSubmitAtMs: burst[0].submittedAtMs, lastSubmitAtMs: burst.at(-1).submittedAtMs,
          allPendingObservedAtMs: Date.now(), count: 32, victimId };
        assert.ok(scenario.capacity.allPendingObservedAtMs - scenario.capacity.firstSubmitAtMs < 10000);
        for (const item of burst) await delivery(source, item.messageId, { '已确认接收': 4, '等待确认': 1 });
      });
      await check('33rd text is busy with exact draft and explicitly blocked File retained; zero text sends to all five', async () => {
        const before = await source.evaluate(() => window.__mesh.frames.filter((f) => f.direction === 'sent' && f.channelKind === 'text' && f.type === 'text').length);
        const draft = '  busy draft\n🌏  '; await source.getByLabel('输入消息').fill(draft); await source.getByLabel('输入消息').press('Enter');
        scenario.capacity.busyAtMs = Date.now();
        assert.ok(scenario.capacity.busyAtMs - scenario.capacity.firstSubmitAtMs < 10000);
        assert.equal(await source.getByLabel('输入消息').inputValue(), draft);
        assert.equal(await source.locator('[data-notice-source="text-submit"]').textContent(), '等待中的消息较多，请稍后重试');
        scenario.capacity.fileAdmission = await assertFileDraftRetained(source, 33);
        scenario.capacity.fileResources = await assertNoFileAdmissionResources(group);
        assert.ok(await source.evaluate(() => window.__fileOfferFixture.blockedOffers > 0));
        assert.equal(await source.locator('[data-message-id].is-own').count(), 32);
        assert.equal(await source.locator('[data-pending-files] li').count(), 1);
        assert.equal(await source.evaluate(() => window.__mesh.frames.filter((f) => f.direction === 'sent' && f.channelKind === 'text' && f.type === 'text').length), before);
        for (const page of group.slice(1)) {
          await page.waitForFunction(() => document.querySelectorAll('[data-message-id]').length === 32);
          assert.equal(await page.evaluate((sourceId) => window.__mesh.frames.filter((f) => f.remoteMemberId === sourceId && f.channelKind === 'text' && f.type === 'text' && f.direction === 'received').length, sourceId), 32);
        }
        scenario.capacity.nativeSendCountAtBusy = before; assert.equal(before, 160);
      });
      await check('one valid ACK frees one slot; busy does not consume sequence and stale ACKs do not cross it', async () => {
        await ack(victim, sourceId, 1);
        await delivery(source, await source.evaluate(() => window.__mesh.burst[0].messageId), { '已确认接收': 5 });
        const next = await send(source, group.slice(1), 'freed slot original', { '已确认接收': 4, '等待确认': 1 });
        assert.equal(sequence(next), 33);
        scenario.capacity.releasedAtMs = Date.now(); assert.ok(scenario.capacity.releasedAtMs - scenario.capacity.firstSubmitAtMs < 10000);
        await ack(victim, sourceId, 1); await ack(victim, sourceId, 1000); await target(source, next, victimId, '等待确认');
        for (let n = 2; n <= 33; n++) await ack(victim, sourceId, n);
        await source.waitForFunction(() => [...document.querySelectorAll('[data-message-id].is-own [data-message-delivery]')]
          .every((r) => [...r.querySelectorAll('[data-receipt-ack]')].length === 5 && [...r.querySelectorAll('[data-receipt-ack]')].every(p => p.textContent === '已确认接收')));
        scenario.capacity.allConfirmedAtMs = Date.now(); assert.ok(scenario.capacity.allConfirmedAtMs - scenario.capacity.firstSubmitAtMs < 10000);
        for (const page of group.slice(1)) assert.equal(await page.locator('[data-message-id]').count(), 33);
        const frames = await source.evaluate(() => window.__mesh.frames.filter((f) => f.direction === 'sent' && f.channelKind === 'text' && f.type === 'text'));
        assert.equal(frames.length, 165);
        for (let n = 1; n <= 33; n++) assert.equal(new Set(frames.filter((f) => f.sequence === n).map((f) => f.remoteMemberId)).size, 5);
        scenario.capacity.finalFileAdmission = await assertFileDraftRetained(source, 34);
        scenario.capacity.finalFileResources = await assertNoFileAdmissionResources(group);
      });
      await finish(group);
    }
    assert.deepEqual(errors, []); assert.deepEqual(report.browserDownloads, []); report.passed = true; return report;
  } catch (error) {
    report.passed = false; report.failure = { stage, name: error.name, message: error.message, location: error.stack?.split('\n').slice(1).find(line => /\.mjs:\d+:\d+/.test(line))?.trim() };
    throw new Error(`ACK verification failed at ${stage} (${error.name}); metadata report retained`);
  } finally {
    if (scenario?.pages) { await collect(); delete scenario.pages; }
    await Promise.allSettled(contexts.map((context) => context.close()));
    try { await browser.close(); }
    finally { await writeFile(path.join(out, 'rtc-acks-browser-report.json'), JSON.stringify(report, null, 2)); }
  }
}
