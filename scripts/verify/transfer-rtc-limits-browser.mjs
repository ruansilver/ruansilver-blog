import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';
import { messageVisibleText, normalizeMessageText } from './message-markdown-text.mjs';
import { verifyRtcOriginal } from './transfer-rtc-frame-metadata.mjs';
import { blockProductFileOffers } from './transfer-file-test-helpers.mjs';
import { buildObservedFileProduct } from './transfer-file-product-observer.mjs';
import { fileDraftAdmissionObserverScript, observeFileAdmissionReservations, captureFileDraftAdmission, assertFileDraftRetained, assertNoFileAdmissionResources } from './transfer-file-draft-admission-observer.mjs';
import { build } from 'esbuild';
import { verifyRtcQueueLimits } from './transfer-rtc-queue-limits.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';

// Native product transport; getters and adversarial raw sends are test-only.
export async function verifyRtcLimitsBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [], errors = [];
  const report = { browser: browser.version(), checks: [], scenarios: [],
    boundary: 'S035 local signed JWT/JWKS -> Pages -> DO/native RTC. Raw native adversarial frames, getter injections and imported-production-module queue fixtures are distinct. Service budgets remain enabled. No cloud/device/TURN/S032 claim.' };
  let productScript;
  report.productObservation = 'Current complete product with existing read-only owner/resource instrumentation; unchanged admission and native transport';
  report.browserDownloads = [];
  let stage, scenario;
  async function check(name, work) {
    stage = name; await work(); report.checks.push(name); console.log(`PASS limits: ${name}`);
  }
  const count = (page, n) => page.waitForFunction((n) => document.querySelector('[data-member-count]')?.textContent === `${n}/6`, n);
  const selfId = (page) => page.evaluate(() => window.__mesh.selfId);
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
    const group = await Promise.all(Array.from({ length: 6 }, (_, i) => pageFor(`limits-${kind}-${i}`)));
    await group[0].getByRole('button', { name: '创建房间', exact: true }).click(); await count(group[0], 1);
    const code = await readTransferRoomCode(group[0]);
    await Promise.all(group.slice(1).map((page) => join(page, code)));
    await check(`${kind}: fresh six-member native mesh`, () => mesh(group));
    return { group, code };
  }
  async function delivery(page, id, statuses) {
    await page.waitForFunction(({ id, statuses }) => {
      const parts = [...document.querySelectorAll(`[data-message-id="${id}"] [data-receipt-ack]`)].map(item => item.textContent);
      return parts?.length === 5 && Object.entries(statuses).every(([status, n]) => parts.filter((p) => p === status).length === n);
    }, { id, statuses });
    const snapshot = await page.evaluate(id => [...document.querySelectorAll(`[data-message-id="${id}"] [data-receipt-target]`)].map(item => ({
      memberId: item.dataset.memberId, label: item.querySelector('.transfer-receipt-name').textContent,
      status: item.querySelector('[data-receipt-ack]').textContent,
    })), id);
    (scenario.deliverySnapshots ??= []).push({ messageId: id, atMs: Date.now(), recipients: snapshot });
  }
  async function send(source, recipients, text, statuses) {
    const ownBefore = await source.locator('[data-message-id].is-own:has(.transfer-message-text)').count();
    const startedAtMs = Date.now();
    await source.getByLabel('输入消息').fill(text); await source.getByLabel('输入消息').press('Enter');
    assert.equal(await source.getByLabel('输入消息').inputValue(), '');
    assert.equal(await source.locator('[data-message-id].is-own:has(.transfer-message-text)').count(), ownBefore + 1);
    const id = await source.locator('[data-message-id].is-own:has(.transfer-message-text)').last().getAttribute('data-message-id');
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
  async function collect() {
    scenario.traffic = await Promise.all(scenario.pages.map(async ({ page, alias }) => {
      try { return { alias, ...await page.evaluate(() => {
        const s = window.__mesh;
        return { selfId: s.selfId, fileAdmissionBlockedOffers: window.__fileOfferFixture?.blockedOffers ?? 0, memberIds: s.members.map((m) => m.memberId), errors: s.errors,
          pairs: s.pairs.map(({ index, remoteMemberId, pc, channels }) => ({ index, remoteMemberId, connection: pc.connectionState,
            channels: channels.map((dc) => dc.readyState) })), frames: s.frames, attempts: s.attempts, apiCalls: s.apiCalls,
          receiveProbe: s.receiveProbe, injectedGetters: s.injectedGetters };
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
  async function reject(source, text, notice) {
    const before = await source.evaluate(() => ({ sends: window.__mesh.frames.filter((f) => f.channelKind === 'text').length, attempts: window.__mesh.attempts.filter((f) => f.channelKind === 'text').length,
      rows: document.querySelectorAll('[data-message-id].is-own:has(.transfer-message-text)').length }));
    await source.getByLabel('输入消息').fill(text); await source.getByLabel('输入消息').press('Enter');
    assert.equal(await source.getByLabel('输入消息').inputValue(), text);
    assert.equal(await source.locator('[data-notice-source="text-submit"]').textContent(), notice);
    (scenario.fileAdmissions ??= []).push(await assertFileDraftRetained(source));
    scenario.fileResources = await assertNoFileAdmissionResources(scenario.pages.map(({ page }) => page));
    assert.equal(await source.locator('[data-pending-files] li').count(), 1);
    assert.ok(await source.evaluate(() => window.__fileOfferFixture.blockedOffers > 0));
    assert.deepEqual(await source.evaluate(() => ({ sends: window.__mesh.frames.filter((f) => f.channelKind === 'text').length, attempts: window.__mesh.attempts.filter((f) => f.channelKind === 'text').length,
      rows: document.querySelectorAll('[data-message-id].is-own:has(.transfer-message-text)').length })), before);
    (scenario.rejections ??= []).push({ textBytes: Buffer.byteLength(text), atMs: Date.now(),
      nativeSendDelta: 0, attemptDelta: 0, draftAndAttachmentRetained: true });
  }
  async function preserve(group, broken = []) {
    for (const page of group) assert.equal(await page.evaluate((broken) => window.__mesh.saved
      .filter(({ pair }) => !broken.includes([window.__mesh.selfId, pair.remoteMemberId].sort().join(':')))
      .every(({ pair, pc, dc }) => pair.pc === pc && pair.textChannel === dc && pc.connectionState === 'connected' && dc.readyState === 'open'), broken), true);
  }
  async function save(group) {
    await Promise.all(group.map((p) => p.evaluate(() => {
      window.__mesh.saved = window.__mesh.pairs.filter((p) => p.pc.connectionState === 'connected')
        .map((pair) => ({ pair, pc: pair.pc, dc: pair.textChannel }));
    })));
  }
  async function raw(source, remoteId, sizes, utf8 = false) {
    return source.evaluate(({ remoteId, sizes, utf8 }) => {
      const p = window.__mesh.pairs.find((p) => p.remoteMemberId === remoteId && p.pc.connectionState === 'connected');
      return sizes.map((size, i) => {
        const json = JSON.stringify(utf8 ? { type: 'text', sequence: 1000 + i, text: '界' } : { type: 'text-ack', sequence: 1000 + i });
        const data = json + ' '.repeat(size - new TextEncoder().encode(json).byteLength);
        const meta = { bytes: new TextEncoder().encode(data).byteLength, stringLength: data.length, sequence: 1000 + i, atMs: Date.now() };
        p.textChannel.send(data); return meta;
      });
    }, { remoteId, sizes, utf8 });
  }
  async function probe(receiver, sourceId) {
    // Product listener runs first. This observes acceptance/closure per actual native event.
    await receiver.evaluate((sourceId) => {
      const p = window.__mesh.pairs.find((p) => p.remoteMemberId === sourceId && p.pc.connectionState === 'connected');
      const observations = window.__mesh.receiveProbe = [];
      p.textChannel.addEventListener('message', (event) => observations.push({
        sourceId, sequence: JSON.parse(event.data).sequence, atMs: Date.now(), bytes: new TextEncoder().encode(event.data).byteLength, stringLength: event.data.length,
        trusted: event.isTrusted, channelStateAfterProduct: p.textChannel.readyState, pcStateAfterProduct: p.pc.connectionState,
      }));
    }, sourceId);
    // Idle beyond the production window makes the first next event reset that window.
    await receiver.evaluate(() => new Promise((r) => setTimeout(r, 1100)));
  }
  try {
    productScript = await buildObservedFileProduct(report, false);
    {
      const { group } = await fresh('send-boundaries'), [source, victim] = group, victimId = await selfId(victim);
      await save(group);
      report.fileAdmissionInjection = await blockProductFileOffers(source);
      await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata only') });
      scenario.fileDraft = await captureFileDraftAdmission(source);
      await check('8192 UTF-8 bytes preserve multibyte and whitespace; 8193 retain draft and attachment', async () => {
        const text = ' \n' + '界'.repeat(2730); assert.equal(Buffer.byteLength(text), 8192);
        await send(source, group.slice(1), text, { '已确认接收': 5 });
        await reject(source, text + 'x', '文字超过 8 KiB，请分段发送');
      });
      await check('worst legal JSON escaping at 8192 bytes reaches five native peers unchanged', async () => {
        const text = 'x' + '\u0001'.repeat(8191);
        await send(source, group.slice(1), text, { '已确认接收': 5 });
        report.sendWire = { maximumTextBytes: 8192,
          worstCaseBoundBytes: 6 * 8192 + Buffer.byteLength(JSON.stringify({ type: 'text', sequence: Number.MAX_SAFE_INTEGER, text: '' })),
          frameLimitBytes: 53248, overLimitProductInput: 'unreachable: at most 6 output bytes per input byte plus bounded envelope' };
        assert.ok(report.sendWire.worstCaseBoundBytes < 53248);
      });
      for (const kind of ['maxMessageSize', 'bufferedAmount']) {
        for (const extra of [0, 1]) await check(kind + (extra ? ': one beyond refused only for target' : ': equality allowed'), async () => {
          const text = 'precise boundary';
          const next = await source.evaluate(() => Math.max(...window.__mesh.frames.filter((f) => f.direction === 'sent' && f.channelKind === 'text' && f.type === 'text').map((f) => f.sequence)) + 1);
          const wire = Buffer.byteLength(JSON.stringify({ type: 'text', sequence: next, text }));
          await source.evaluate(({ victimId, kind, wire, extra }) => {
            const s = window.__mesh, p = s.pairs.find((p) => p.remoteMemberId === victimId && p.pc.connectionState === 'connected');
            const value = kind === 'maxMessageSize' ? wire - extra : 262144 - wire + extra;
            Object.defineProperty(kind === 'maxMessageSize' ? p.pc.sctp : p.textChannel, kind, { configurable: true, get: () => value });
            (s.injectedGetters ??= []).push({ kind, memberId: victimId, value, wire, atMs: Date.now() });
          }, { victimId, kind, wire, extra });
          const id = await send(source, extra ? group.slice(2) : group.slice(1), text,
            extra ? { '已确认接收': 4, '未发送': 1 } : { '已确认接收': 5 });
          assert.ok(scenario.sends.at(-1).messageId === id);
          const frames = await source.evaluate((n) => window.__mesh.frames.filter((f) => f.channelKind === 'text' && f.type === 'text' && f.direction === 'sent' && f.sequence === n), sequence(id));
          assert.ok(frames.every((f) => f.bytes === wire));
          assert.equal(frames.some((f) => f.remoteMemberId === victimId), !extra);
          await source.evaluate(({ victimId, kind }) => {
            const p = window.__mesh.pairs.find((p) => p.remoteMemberId === victimId && p.pc.connectionState === 'connected');
            delete (kind === 'maxMessageSize' ? p.pc.sctp : p.textChannel)[kind];
          }, { victimId, kind });
          if (extra) await send(source, group.slice(1), 'explicit submit after restoration', { '已确认接收': 5 });
        });
      }
      await check('all five refused: no native attempt or local row; draft and attachment stay', async () => {
        await source.evaluate(() => window.__mesh.pairs.forEach((p) => Object.defineProperty(p.pc.sctp, 'maxMessageSize', { configurable: true, get: () => 1 })));
        await reject(source, '  retained all-target draft\n🌏  ', '暂时无法发送，请稍后重试');
        await source.evaluate(() => window.__mesh.pairs.forEach((p) => { delete p.pc.sctp.maxMessageSize; }));
        await send(source, group.slice(1), '  retained all-target draft\n🌏  ', { '已确认接收': 5 });
      });
      scenario.finalFileAdmission = await assertFileDraftRetained(source);
      scenario.finalFileResources = await assertNoFileAdmissionResources(group);
      await preserve(group); await finish(group);
    }
    for (const mode of ['frame-equal', 'frame-string-over', 'frame-utf8-over', 'rate-count', 'rate-bytes-equal', 'rate-bytes-over']) {
      const { group } = await fresh(mode), [source, victim] = group;
      const sourceId = await selfId(source), victimId = await selfId(victim);
      await save(group);
      const broken = !['frame-equal', 'rate-bytes-equal'].includes(mode);
      await check(mode + ': precise native receive boundary with isolated cause', async () => {
        await probe(victim, sourceId);
        const sizes = mode === 'rate-count' ? Array(129).fill(40)
          : mode.startsWith('rate-bytes') ? [53248, 53248, 53248, 53248, mode.endsWith('equal') ? 49152 : 49153]
          : [mode === 'frame-equal' ? 53248 : 53249];
        scenario.rawNativeSends = await raw(source, victimId, sizes, mode === 'frame-utf8-over');
        await victim.waitForFunction((n) => window.__mesh.receiveProbe.length === n, sizes.length);
        const observed = await victim.evaluate(() => window.__mesh.receiveProbe);
        assert.ok(observed.every((o) => o.trusted)); assert.deepEqual(observed.map((o) => o.bytes), sizes);
        assert.ok(observed.at(-1).atMs - observed[0].atMs < 1000);
        assert.ok(observed.slice(0, -1).every((o) => o.channelStateAfterProduct === 'open'));
        assert.equal(observed.at(-1).channelStateAfterProduct === 'open', !broken);
        if (mode === 'frame-utf8-over') assert.ok(observed[0].stringLength <= 53248);
        if (mode === 'frame-string-over') assert.equal(observed[0].stringLength, 53249);
        scenario.precision = { sourceId, victimId, sameProductionWindow: true, firstAtMs: observed[0].atMs, lastAtMs: observed.at(-1).atMs,
          totalFrames: sizes.length, totalBytes: sizes.reduce((a, b) => a + b, 0), lastAccepted: !broken,
          cause: mode, injection: 'raw native send only; real time; no synthetic event or clock' };
        if (broken) {
          await victim.waitForFunction((id) => window.__mesh.pairs.find((p) => p.remoteMemberId === id).pc.connectionState === 'closed', sourceId);
          await source.waitForFunction((id) => window.__mesh.pairs.find((p) => p.remoteMemberId === id).pc.connectionState === 'closed', victimId);
        }
        if (mode === 'rate-bytes-equal') {
          await probe(victim, sourceId); await raw(source, victimId, [53248, 53248, 53248, 53248, 49152]);
          await victim.waitForFunction(() => window.__mesh.receiveProbe.length === 5);
          const second = await victim.evaluate(() => window.__mesh.receiveProbe);
          assert.ok(second.every((o) => o.channelStateAfterProduct === 'open' && o.trusted));
          assert.ok(second[0].atMs - observed[0].atMs >= 1000 && second.at(-1).atMs - second[0].atMs < 1000);
          scenario.resetWindow = { firstAtMs: second[0].atMs, lastAtMs: second.at(-1).atMs, frames: 5, bytes: 262144 };
        }
        // Byte-window scenario is full; only other four receive the immediate health message.
        if (!broken) await source.evaluate(() => new Promise((r) => setTimeout(r, 1100)));
        await send(source, broken ? group.slice(2) : group.slice(1), 'health after adversarial receive',
          broken ? { '已确认接收': 4, '未发送': 1 } : { '已确认接收': 5 });
      });
      await preserve(group, broken ? [[sourceId, victimId].sort().join(':')] : []); await finish(group);
    }
    await check('imported production module: separate early ICE and in-flight queue limits', async () => {
      const compiled = await build({ entryPoints: ['src/lib/transfer/rtc-session.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
      const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64');
      report.queueFixtures = await verifyRtcQueueLimits({ browser, moduleUrl });
    });
    assert.deepEqual(errors, []); assert.deepEqual(report.browserDownloads, []); report.passed = true; return report;
  } catch (error) {
    report.passed = false; report.failure = { stage, name: error.name, message: error.message, location: error.stack?.split('\n').slice(1).find(line => /\.mjs:\d+:\d+/.test(line))?.trim() };
    throw new Error('Limits verification failed at ' + stage + ' (' + error.name + '); metadata report retained');
  } finally {
    if (scenario?.pages) { await collect(); delete scenario.pages; }
    await Promise.allSettled(contexts.map((c) => c.close()));
    try { await browser.close(); }
    finally { await writeFile(path.join(out, 'rtc-limits-browser-report.json'), JSON.stringify(report, null, 2)); }
  }
}
