import { messageVisibleText, normalizeMessageText } from './message-markdown-text.mjs';
import { verifyRtcOriginal } from './transfer-rtc-frame-metadata.mjs';
import { blockProductFileOffers } from './transfer-file-test-helpers.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';
import { meshObserverScript } from './transfer-rtc-mesh-observer.mjs';

// Faults exist only in isolated test contexts. Production has no test hook.
export async function verifyRtcFaultsBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const report = { browser: browser.version(), checks: [], scenarios: [], directions: [],
    boundary: 'S033 local six independent BrowserContexts, actual signed JWT/JWKS -> Pages -> DO and native RTC. Explicit per-target injections; metadata only. ACK identity/32 pending and precise limits remain S034/S035; complete lifecycle/UI remains S032. No cloud/TURN/device claim.' };
  const errors = [], contexts = [];
  let stage, scenario;
  async function check(name, work) {
    stage = name; await work(); report.checks.push(name); console.log(`PASS FAULT: ${name}`);
  }
  const count = (page, n) => page.waitForFunction((n) => document.querySelector('[data-member-count]')?.textContent === `${n}/6`, n);
  const selfId = (page) => page.evaluate(() => window.__mesh.selfId);
  async function pageFor(alias) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: alias, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context); context.setDefaultTimeout(25000);
    await context.addInitScript({ content: meshObserverScript });
    const page = await context.newPage(); scenario.pages.push({ page, alias });
    page.on('pageerror', (error) => errors.push({ alias, name: error.name }));
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      const frame = JSON.parse(payload);
      if (frame.type === 'rtc-signal' ? !readRtcSignal(frame, 'targetMemberId') : !['join', 'resume', 'leave', 'rename'].includes(frame.type)) {
        errors.push({ alias, name: 'Unexpected outbound WS schema' });
      }
    }));
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
    return page;
  }
  async function join(page, code) {
    await page.getByLabel('房间码', { exact: true }).fill(code);
  }
  async function exit(page) {
    if (await page.getByRole('button', { name: '更多', exact: true }).isVisible()) await page.getByRole('button', { name: '更多', exact: true }).click();
    await page.getByRole('button', { name: '退出房间', exact: true }).click();
  }
  async function closed(page) {
    await page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed'
      && channels.every((dc) => dc.readyState === 'closed')));
  }
  async function snapshot(page) {
    return page.evaluate(() => {
      const state = window.__mesh;
      return { selfId: state.selfId, fileAdmissionBlockedOffers: window.__fileOfferFixture?.blockedOffers ?? 0, memberIds: state.members.map(({ memberId }) => memberId), errors: state.errors,
        pairs: state.pairs.map(({ index, remoteMemberId, pc, channels, createdChannels }) => ({ index, remoteMemberId,
          connection: pc.connectionState, signaling: pc.signalingState, createdChannels,
          channels: channels.map((dc) => ({ ready: dc.readyState, ordered: dc.ordered, retries: dc.maxRetransmits,
            lifetime: dc.maxPacketLifeTime, label: dc.label, protocol: dc.protocol })) })),
        signals: state.signals, frames: state.frames, attempts: state.attempts, apiCalls: state.apiCalls, states: state.states };
    });
  }
  async function fullMesh(group) {
    await Promise.all(group.map((page) => count(page, 6)));
    const ids = (await Promise.all(group.map(selfId))).sort();
    assert.equal(new Set(ids).size, 6);
    await Promise.all(group.map((page) => page.waitForFunction((ids) => {
      const state = window.__mesh, live = state.pairs.filter(({ pc }) => pc.connectionState !== 'closed');
      return document.querySelector('#transfer-app')?.dataset.connection === 'connected'
        && JSON.stringify(state.members.map(({ memberId }) => memberId).sort()) === JSON.stringify(ids)
        && live.length === 5 && live.every(({ remoteMemberId, pc, channels }) => remoteMemberId
          && pc.connectionState === 'connected' && window.__mesh.validChannels(channels));
    }, ids)));
    const observations = await Promise.all(group.map(snapshot));
    for (const state of observations) {
      assert.deepEqual(state.errors, []);
      assert.deepEqual(state.pairs.map(({ remoteMemberId }) => remoteMemberId).sort(), ids.filter((id) => id !== state.selfId));
      for (const pair of state.pairs) {
        assert.equal(pair.createdChannels, 2 * Number(state.selfId < pair.remoteMemberId));
        assert.deepEqual([...pair.channels].sort((a, b) => a.label.localeCompare(b.label)), ['transfer-file-v1', 'transfer-text-v1'].map((label) => ({ ready: 'open', ordered: true, retries: null, lifetime: null, label, protocol: label })));
        assert.deepEqual(state.signals.filter((f) => f.remoteMemberId === pair.remoteMemberId && ['offer', 'answer'].includes(f.type))
          .map(({ type }) => type), [state.selfId < pair.remoteMemberId ? 'offer' : 'answer']);
      }
    }
    scenario.initialMesh = { pairCount: 15, endpointCount: 30, observations };
  }
  // Save the actual references, not an array position. Old closed entries stay
  // in the observer and are deliberately present in the SDP replacement case.
  async function rememberHealthy(group, sourceId, victimId) {
    const ids = await Promise.all(group.map(selfId));
    await Promise.all(group.map((page) => page.evaluate(({ ids, sourceId, victimId }) => {
      window.__mesh.healthy = window.__mesh.pairs.filter((pair) => ids.includes(pair.remoteMemberId) && pair.pc.connectionState === 'connected'
        && !([sourceId, victimId].includes(window.__mesh.selfId) && [sourceId, victimId].includes(pair.remoteMemberId)))
        .map((pair) => ({ pair, pc: pair.pc, dc: pair.textChannel }));
    }, { ids, sourceId, victimId })));
  }
  async function healthyUnchanged(group) {
    for (const page of group) assert.equal(await page.evaluate(() => window.__mesh.healthy.every(({ pair, pc, dc }) =>
      window.__mesh.pairs.includes(pair) && pair.pc === pc && pair.textChannel === dc && pc.connectionState === 'connected' && dc.readyState === 'open')), true);
  }
  async function selectTarget(page, targetId) {
    return page.evaluate((targetId) => {
      const matches = window.__mesh.pairs.filter(({ remoteMemberId, pc, channels }) => remoteMemberId === targetId
        && pc.connectionState === 'connected' && window.__mesh.validChannels(channels));
      if (matches.length !== 1) throw new Error('Target must have exactly one live native pair');
      window.__mesh.target = matches[0]; return matches[0].index;
    }, targetId);
  }
  async function delivery(page, messageId, statuses) {
    await page.waitForFunction(({ messageId, statuses }) => {
      const note = document.querySelector(`[data-message-id="${messageId}"] [data-message-delivery]`)?.textContent;
      if (!note) return false;
      const parts = note.split('；');
      return parts.length === 5 && Object.entries(statuses).every(([status, n]) => parts.filter((part) => part.endsWith(`：${status}`)).length === n);
    }, { messageId, statuses });
  }
  async function targetDelivery(page, messageId, targetId, status) {
    assert.equal(await page.evaluate(({ messageId, targetId, status }) => {
      const members = window.__mesh.members, member = members.find(({ memberId }) => memberId === targetId);
      const label = members.filter(({ displayName }) => displayName === member.displayName).length > 1
        ? `${member.displayName} · ${targetId.slice(-4)}` : member.displayName;
      return document.querySelector(`[data-message-id="${messageId}"] [data-message-delivery]`)?.textContent.split('；').includes(`${label}：${status}`);
    }, { messageId, targetId, status }), true);
  }
  async function broadcast(source, recipients, text, statuses) {
    const ownBefore = await source.locator('[data-message-id].is-own').count();
    const input = source.getByLabel('输入消息'); await input.fill(text); await input.press('Enter');
    await source.waitForFunction((n) => document.querySelectorAll('[data-message-id].is-own').length === n, ownBefore + 1);
    assert.equal(await input.inputValue(), '');
    const id = await source.locator('[data-message-id].is-own').last().getAttribute('data-message-id');
    const sourceId = await selfId(source);
    assert.ok(id.startsWith(`${sourceId}:`));
    for (const page of recipients) {
      const row = page.locator(`[data-message-id="${id}"]`); await row.waitFor();
      assert.equal(normalizeMessageText(await row.locator('.transfer-message-text').textContent()), messageVisibleText(text));
      await verifyRtcOriginal(page, { sequence: Number(id.split(':').at(-1)), remoteMemberId: await selfId(source), text });
      assert.equal(await row.count(), 1);
      report.directions.push({ sourceId, targetId: await selfId(page), messageId: id });
    }
    await delivery(source, id, statuses);
    return id;
  }
  async function nativeCount(page, messageId, remoteId, type, direction) {
    return page.evaluate(({ number, remoteId, type, direction }) => window.__mesh.frames.filter((frame) =>
      frame.sequence === number && frame.remoteMemberId === remoteId && frame.channelKind === 'text' && frame.type === type && frame.direction === direction).length,
    { number: Number(messageId.split(':').at(-1)), remoteId, type, direction });
  }
  async function confirmDirections(source, recipients, id) {
    const sourceId = await selfId(source);
    for (const target of recipients) {
      const targetId = await selfId(target);
      assert.equal(await nativeCount(source, id, targetId, 'text', 'sent'), 1);
      assert.equal(await nativeCount(source, id, targetId, 'text-ack', 'received'), 1);
      assert.equal(await nativeCount(target, id, sourceId, 'text', 'received'), 1);
      assert.equal(await nativeCount(target, id, sourceId, 'text-ack', 'sent'), 1);
      let observation = report.directions.find((item) => item.messageId === id && item.targetId === targetId);
      if (!observation) { observation = { sourceId, targetId, messageId: id }; report.directions.push(observation); }
      observation.confirmed = true;
    }
  }
  async function collect() {
    scenario.traffic = await Promise.all(scenario.pages.map(async ({ page, alias }) => {
      try { return { alias, ...await snapshot(page) }; }
      catch { return { alias, observationUnavailable: true }; }
    }));
  }
  try {
    for (const kind of ['bad-sdp', 'bad-ice', 'channel-close', 'backpressure', 'max-message-size', 'send-throw', 'ack-drop', 'non-json', 'unknown-frame', 'all-unavailable']) {
      scenario = { kind, pages: [] }; report.scenarios.push(scenario);
      let group = await Promise.all(Array.from({ length: 6 }, (_, i) => pageFor(`fault-${kind}-${i}`)));
      const source = group[0]; let victim = group[5];
      await source.getByRole('button', { name: '创建房间', exact: true }).click(); await count(source, 1);
      const code = await source.locator('[data-action="copy-code"]').textContent();
      await Promise.all(group.slice(1).map((page) => join(page, code)));
      await check(`${kind}: fresh six native endpoints each have five authoritative open pairs`, () => fullMesh(group));
      const sourceId = await selfId(source), originalVictimId = await selfId(victim);
      const healthy = group.slice(0, 5), recipients = healthy.slice(1);
      let objectGroup = kind === 'bad-sdp' ? healthy : group;
      await rememberHealthy(objectGroup, sourceId, originalVictimId);
      report.fileAdmissionInjection = await blockProductFileOffers(source);
      await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata only') });
      scenario.sourceId = sourceId;
      await check(`${kind}: injection selects the authoritative target and retains native outcomes`, async () => {
        if (kind === 'bad-sdp') {
          await exit(victim); await closed(victim); await Promise.all(healthy.map((page) => count(page, 5)));
          victim = await pageFor('fault-bad-sdp-replacement');
          await victim.evaluate((id) => { window.__mesh.faults[id] = { badSdp: true }; }, sourceId);
          await join(victim, code); group = [...healthy, victim];
          await Promise.all(group.map((page) => count(page, 6)));
          scenario.replacedMemberId = originalVictimId;
        }
        const victimId = await selfId(victim); scenario.targetId = victimId;
        assert.notEqual(victimId, sourceId);
        if (kind !== 'bad-sdp') scenario.selectedPairIndex = await selectTarget(source, victimId);
        if (kind === 'bad-ice') await victim.evaluate((id) => window.__mesh.sockets.find((socket) => socket.readyState === WebSocket.OPEN).send(JSON.stringify({
          type: 'rtc-signal', targetMemberId: id, candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: 'not-a-real-mid', sdpMLineIndex: 65535 },
        })), sourceId);
        if (kind === 'channel-close') await source.evaluate(() => window.__mesh.target.textChannel.close());
        if (kind === 'backpressure' || kind === 'max-message-size') await source.evaluate((kind) => {
          const pair = window.__mesh.target;
          Object.defineProperty(kind === 'backpressure' ? pair.textChannel : pair.pc.sctp,
            kind === 'backpressure' ? 'bufferedAmount' : 'maxMessageSize', { configurable: true, get: () => kind === 'backpressure' ? 262144 : 1 });
        }, kind);
        if (kind === 'send-throw') await source.evaluate((id) => { window.__mesh.faults[id] = { throwText: true }; }, victimId);
        if (kind === 'ack-drop') {
          await selectTarget(victim, sourceId);
          await victim.evaluate((id) => { window.__mesh.faults[id] = { dropAcks: true }; }, sourceId);
        }
        if (['non-json', 'unknown-frame'].includes(kind)) {
          await selectTarget(victim, sourceId);
          await victim.evaluate((kind) => window.__mesh.target.textChannel.send(kind === 'non-json' ? '{' : JSON.stringify({ type: 'unexpected', sequence: 999 })), kind);
        }
        if (kind === 'all-unavailable') await source.evaluate(() => {
          for (const { pc } of window.__mesh.pairs.filter(({ pc }) => pc.connectionState === 'connected')) {
            Object.defineProperty(pc.sctp, 'maxMessageSize', { configurable: true, get: () => 1 });
          }
        });
        if (['bad-sdp', 'bad-ice'].includes(kind)) {
          const operation = kind === 'bad-sdp' ? 'setRemoteDescription' : 'addIceCandidate';
          await source.waitForFunction(({ id, operation }) => window.__mesh.apiCalls.some((call) => call.remoteMemberId === id
            && call.operation === operation && call.outcome === 'rejected'), { id: victimId, operation });
          const failures = await source.evaluate(() => window.__mesh.apiCalls.filter(({ outcome }) => outcome === 'rejected'));
          assert.ok(failures.length > 0); assert.ok(failures.every((call) => call.remoteMemberId === victimId));
          assert.ok(failures.some((call) => call.operation === operation && typeof call.name === 'string'));
          scenario.nativeRejections = failures;
          if (kind === 'bad-sdp') assert.equal(await victim.evaluate((id) => window.__mesh.attempts.filter((attempt) =>
            attempt.remoteMemberId === id && attempt.outcome === 'injected-bad-sdp').length, sourceId), 1);
          assert.deepEqual(await source.evaluate(() => window.__mesh.errors), []);
        }
        if (['bad-sdp', 'bad-ice', 'channel-close', 'non-json', 'unknown-frame'].includes(kind)) {
          await source.waitForSelector('#transfer-app[data-connection="partial"]');
          await source.waitForFunction((id) => window.__mesh.pairs.filter(({ remoteMemberId }) => remoteMemberId === id)
            .every(({ pc }) => pc.connectionState === 'closed'), victimId);
        }
        // Every unaffected pair is ready before the reverse-direction checks.
        if (kind === 'bad-sdp') {
          const ids = (await Promise.all(group.map(selfId))).sort();
          await Promise.all(group.map((page) => page.waitForFunction(({ ids, sourceId, victimId }) => {
            const state = window.__mesh;
            if (JSON.stringify(state.members.map(({ memberId }) => memberId).sort()) !== JSON.stringify(ids)) return false;
            const wanted = ids.filter((id) => id !== state.selfId
              && !([sourceId, victimId].includes(state.selfId) && [sourceId, victimId].includes(id)));
            const pairs = state.pairs.filter(({ remoteMemberId, pc }) => wanted.includes(remoteMemberId) && pc.connectionState !== 'closed');
            return JSON.stringify(pairs.map(({ remoteMemberId }) => remoteMemberId).sort()) === JSON.stringify(wanted)
              && pairs.every(({ pc, channels }) => pc.connectionState === 'connected' && window.__mesh.validChannels(channels));
          }, { ids, sourceId, victimId })));
          await healthyUnchanged(healthy);
          await rememberHealthy(group, sourceId, victimId); objectGroup = group;
        }
      });
      if (kind === 'all-unavailable') {
        await check('all-unavailable: no native send or fake local success; exact draft and attachment survive; restored explicit send reaches five', async () => {
          const before = await Promise.all(group.map((page) => page.locator('[data-message-id]').count()));
          const sentBefore = await source.evaluate(() => window.__mesh.frames.filter(({ direction, channelKind }) => channelKind === 'text' && direction === 'sent').length);
          const draft = '  exact draft 🌏\nconst code = 1;  ';
          const input = source.getByLabel('输入消息'); await input.fill(draft); await input.press('Enter');
          assert.equal(await input.inputValue(), draft);
          assert.match(await source.locator('[data-compose-notice]').textContent(), /暂时无法发送/);
          assert.match(await source.locator('[data-pending-files]').textContent(), /unsent.txt/);
          assert.deepEqual(await Promise.all(group.map((page) => page.locator('[data-message-id]').count())), before);
          assert.equal(await source.evaluate(() => window.__mesh.frames.filter(({ direction, channelKind }) => channelKind === 'text' && direction === 'sent').length), sentBefore);
          scenario.completeFailure = { draftRetained: true, attachmentRetained: true, addedLocalMessages: 0, nativeSends: 0 };
          await source.evaluate(() => { for (const { pc } of window.__mesh.pairs) delete pc.sctp.maxMessageSize; });
          const id = await broadcast(source, group.slice(1), draft, { '已确认接收': 5 });
          await confirmDirections(source, group.slice(1), id); await healthyUnchanged(objectGroup);
        });
      } else {
        await check(`${kind}: four healthy targets confirm once; target result is truthful and originals are not retried`, async () => {
          const ackDrop = kind === 'ack-drop', targets = ackDrop ? group.slice(1) : recipients;
          const statuses = { '已确认接收': 4, [ackDrop ? '等待确认' : '未发送']: 1 };
          const id = await broadcast(source, targets, '  partial original 🌏\nconst code = 1;  ', statuses);
          scenario.partialMessageId = id;
          await confirmDirections(source, recipients, id);
          assert.match(await source.locator('[data-pending-files]').textContent(), /unsent.txt/);
          const victimId = await selfId(victim);
          await targetDelivery(source, id, victimId, ackDrop ? '等待确认' : '未发送');
          if (ackDrop) {
            assert.equal(await nativeCount(source, id, victimId, 'text', 'sent'), 1);
            assert.equal(await nativeCount(source, id, victimId, 'text-ack', 'received'), 0);
            await delivery(source, id, { '已确认接收': 4, '未确认接收': 1 });
            await targetDelivery(source, id, victimId, '未确认接收');
          } else {
            assert.equal(await victim.locator(`[data-message-id="${id}"]`).count(), 0);
            assert.equal(await nativeCount(source, id, victimId, 'text', 'sent'), 0);
          }
          if (kind === 'send-throw') assert.equal(await source.evaluate((id) => window.__mesh.attempts.filter((attempt) =>
            attempt.remoteMemberId === id && attempt.outcome === 'injected-throw').length, victimId), 1);
          if (['backpressure', 'max-message-size', 'ack-drop'].includes(kind)) {
            await source.evaluate((kind) => {
              const pair = window.__mesh.target;
              if (kind === 'backpressure') delete pair.textChannel.bufferedAmount;
              if (kind === 'max-message-size') delete pair.pc.sctp.maxMessageSize;
            }, kind);
            await victim.evaluate(() => { window.__mesh.faults = {}; });
            const next = await broadcast(source, group.slice(1), 'subsequent explicit original', { '已确认接收': 5 });
            await confirmDirections(source, group.slice(1), next);
            assert.equal(await nativeCount(source, id, victimId, 'text', 'sent'), Number(ackDrop));
            await delivery(source, id, { '已确认接收': 4, [ackDrop ? '未确认接收' : '未发送']: 1 });
          }
          // Four other sources actively use their original channel back to the
          // source. Their path to the victim remains healthy except SDP setup.
          for (const page of recipients) {
            await page.getByLabel('输入消息').fill('reverse healthy original 🌏');
            await page.getByLabel('输入消息').press('Enter');
            const reverseId = await page.locator('[data-message-id].is-own').last().getAttribute('data-message-id');
            const row = source.locator(`[data-message-id="${reverseId}"]`); await row.waitFor();
            assert.equal(await row.locator('.transfer-message-text').textContent(), 'reverse healthy original 🌏');
            await page.waitForFunction(({ id }) => document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)?.textContent
              .split('；').every((part) => part.endsWith('：已确认接收')), { id: reverseId });
            await confirmDirections(page, [source], reverseId);
          }
          await confirmDirections(source, recipients, id); await healthyUnchanged(objectGroup);
          scenario.partialResult = { messageId: id, confirmedTargetIds: await Promise.all(recipients.map(selfId)),
            failedTargetId: victimId, failedStatus: ackDrop ? 'unconfirmed' : 'unavailable' };
        });
      }
      scenario.preservedEndpointCount = (await Promise.all(objectGroup.map((page) => page.evaluate(() => window.__mesh.healthy.length))))
        .reduce((sum, n) => sum + n, 0);
      assert.equal(scenario.preservedEndpointCount, 28);
      await check(`${kind}: native PC/DC resources close before browser context teardown`, async () => {
        for (const page of group.slice(1)) await exit(page);
        await count(source, 1); await Promise.all(scenario.pages.map(({ page }) => closed(page))); await exit(source);
      });
      await collect();
      assert.ok(scenario.traffic.every((page) => !page.observationUnavailable));
      for (const page of scenario.traffic) assert.deepEqual(page.errors, []);
      // Do not serialize Page handles; all retained observations are metadata.
      const closing = scenario.pages.map(({ page }) => page.context()); delete scenario.pages;
      await Promise.all(closing.map((context) => context.close()));
    }
    assert.deepEqual(errors, []); report.passed = true; return report;
  } catch (error) {
    // Node assertion stacks can include value diffs before their stack frames.
    // Keep only metadata even when an exact-original assertion fails.
    report.passed = false; report.failure = { stage, name: error.name };
    throw new Error(`Fault verification failed at ${stage} (${error.name}); metadata report retained`);
  } finally {
    if (scenario?.pages) { await collect(); delete scenario.pages; }
    await Promise.allSettled(contexts.map((context) => context.close()));
    try { await browser.close(); }
    finally { await writeFile(path.join(out, 'rtc-faults-browser-report.json'), JSON.stringify(report, null, 2)); }
  }
}
