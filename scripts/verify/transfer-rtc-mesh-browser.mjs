import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { readRtcSignal } from '../../src/lib/transfer/rtc-signal.mjs';

// Installed only in isolated test contexts. SDP is used for identity matching
// in memory; snapshots contain no SDP, candidate, token, address or text.
function observeMesh() {
  const state = window.__mesh = { selfId: null, members: [], pairs: [], signals: [], frames: [], errors: [], states: [] };
  const descriptions = new Map();
  function bind(pair, id) {
    if (pair.remoteMemberId && pair.remoteMemberId !== id) throw new Error('Ambiguous observed peer');
    pair.remoteMemberId = id;
  }
  function channel(pair, dc, created) {
    pair.channels.push(dc); pair.createdChannels += Number(created);
    const send = dc.send.bind(dc);
    dc.send = (data) => {
      send(data);
      const frame = JSON.parse(data);
      state.frames.push({ direction: 'sent', remoteMemberId: pair.remoteMemberId, type: frame.type,
        sequence: frame.sequence, bytes: new TextEncoder().encode(data).byteLength, atMs: Date.now() });
    };
    dc.addEventListener('message', ({ data }) => {
      const frame = JSON.parse(data);
      state.frames.push({ direction: 'received', remoteMemberId: pair.remoteMemberId, type: frame.type,
        sequence: frame.sequence, bytes: new TextEncoder().encode(data).byteLength, atMs: Date.now() });
    });
  }
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) {
      super(...args);
      this.observedPair = { index: state.pairs.length, remoteMemberId: null, pc: this, channels: [], createdChannels: 0 };
      state.pairs.push(this.observedPair);
      this.addEventListener('datachannel', ({ channel: dc }) => channel(this.observedPair, dc, false));
      this.addEventListener('connectionstatechange', () => state.states.push({ pairIndex: this.observedPair.index,
        remoteMemberId: this.observedPair.remoteMemberId, state: this.connectionState, atMs: Date.now() }));
    }
    createDataChannel(...args) { const dc = super.createDataChannel(...args); channel(this.observedPair, dc, true); return dc; }
    setRemoteDescription(description) {
      const id = descriptions.get(description.sdp);
      if (!id) throw new Error('Missing authoritative description');
      bind(this.observedPair, id);
      descriptions.delete(description.sdp);
      return super.setRemoteDescription(description);
    }
  };
  const NativeWS = window.WebSocket;
  window.WebSocket = class extends NativeWS {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.type === 'join-accepted') state.selfId = frame.memberId;
        if (frame.type === 'join-accepted' || frame.type === 'peer-list') state.members = frame.members;
        if (frame.type === 'rtc-signal' && frame.description) descriptions.set(frame.description.sdp, frame.fromMemberId);
        if (frame.type === 'rtc-signal-error') state.errors.push({ type: frame.type, targetMemberId: frame.targetMemberId });
      });
    }
    send(data) {
      const frame = JSON.parse(data);
      if (frame.type === 'rtc-signal' && frame.description) {
        const pairs = state.pairs.filter(({ pc }) => pc.localDescription?.sdp === frame.description.sdp);
        if (pairs.length !== 1) throw new Error('Ambiguous local description');
        bind(pairs[0], frame.targetMemberId);
      }
      super.send(data);
      if (frame.type === 'rtc-signal') state.signals.push({ remoteMemberId: frame.targetMemberId,
        type: frame.description?.type ?? (frame.candidate === null ? 'ice-end' : 'candidate'),
        bytes: new TextEncoder().encode(data).byteLength, atMs: Date.now() });
    }
  };
}

export async function verifyRtcMeshBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [], pages = [], errors = [], expected = new Map();
  const report = { browser: browser.version(), checks: [], meshes: [], directions: [], screenshots: [],
    boundary: 'S030 local six independent BrowserContexts, real signed JWT/JWKS -> Pages -> DO, native direct RTC. No fault injection. S031/S032 faults/lifecycle and cloud/TURN/physical devices remain unverified. Screenshot text is synthetic test input.' };
  let stage;
  async function check(name, work) { stage = name; await work(); report.checks.push(name); console.log(`PASS MESH: ${name}`); }
  async function pageFor(alias) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub: alias, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context); context.setDefaultTimeout(25000);
    await context.addInitScript(observeMesh);
    const page = await context.newPage(); pages.push({ page, alias });
    page.on('pageerror', (error) => errors.push({ alias, name: error.name }));
    page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
      const frame = JSON.parse(payload);
      if (frame.type === 'rtc-signal' ? !readRtcSignal(frame, 'targetMemberId') : !['join', 'leave', 'rename'].includes(frame.type)) {
        errors.push({ alias, name: 'Unexpected outbound WS schema' });
      }
    }));
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
    expected.set(page, new Map());
    return page;
  }
  const count = (page, n) => page.waitForFunction((n) => document.querySelector('[data-member-count]')?.textContent === `${n}/6`, n);
  const selfId = (page) => page.evaluate(() => window.__mesh.selfId);
  const exit = async (page) => {
    if (await page.getByRole('button', { name: '更多', exact: true }).isVisible()) {
      await page.getByRole('button', { name: '更多', exact: true }).click();
    }
    await page.getByRole('button', { name: '退出房间', exact: true }).click();
  };
  async function join(page, code) {
    await page.getByLabel('房间码', { exact: true }).fill(code);
    await page.getByRole('button', { name: '加入', exact: true }).click();
  }
  async function create(page) {
    await page.getByRole('button', { name: '创建房间', exact: true }).click(); await count(page, 1);
    return page.locator('[data-action="copy-code"]').textContent();
  }
  async function snapshot(page) {
    return page.evaluate(() => ({ selfId: window.__mesh.selfId,
      memberIds: window.__mesh.members.map(({ memberId }) => memberId).sort(), errors: window.__mesh.errors,
      pairs: window.__mesh.pairs.map(({ index, remoteMemberId, pc, channels, createdChannels }) => ({ index, remoteMemberId,
        connection: pc.connectionState, signaling: pc.signalingState, createdChannels,
        channels: channels.map((dc) => ({ ready: dc.readyState, ordered: dc.ordered, retries: dc.maxRetransmits,
          lifetime: dc.maxPacketLifeTime, label: dc.label, protocol: dc.protocol })) })) }));
  }
  async function mesh(group, label) {
    await Promise.all(group.map((page) => count(page, group.length)));
    const ids = (await Promise.all(group.map(selfId))).sort();
    assert.equal(new Set(ids).size, group.length);
    await Promise.all(group.map(async (page) => {
      await count(page, group.length);
      await page.waitForFunction((ids) => {
        const state = window.__mesh;
        const live = state.pairs.filter(({ pc }) => pc.connectionState !== 'closed');
        return document.querySelector('#transfer-app')?.dataset.connection === 'connected'
          && JSON.stringify(state.members.map(({ memberId }) => memberId).sort()) === JSON.stringify(ids)
          && live.length === ids.length - 1 && live.every(({ remoteMemberId, pc, channels }) => remoteMemberId
            && pc.connectionState === 'connected' && pc.signalingState === 'stable'
            && channels.length === 1 && channels[0].readyState === 'open');
      }, ids);
    }));
    const observations = await Promise.all(group.map(snapshot));
    for (const state of observations) {
      assert.deepEqual(state.memberIds, ids); assert.deepEqual(state.errors, []);
      const live = state.pairs.filter(({ connection }) => connection !== 'closed');
      assert.deepEqual(live.map(({ remoteMemberId }) => remoteMemberId).sort(), ids.filter((id) => id !== state.selfId));
      for (const pair of live) {
        assert.equal(pair.createdChannels, Number(state.selfId < pair.remoteMemberId));
        assert.deepEqual(pair.channels, [{ ready: 'open', ordered: true, retries: null, lifetime: null,
          label: 'transfer-text-v1', protocol: 'transfer-text-v1' }]);
        const descriptions = await group[observations.indexOf(state)].evaluate((id) => window.__mesh.signals
          .filter((frame) => frame.remoteMemberId === id && ['offer', 'answer'].includes(frame.type)).map(({ type }) => type), pair.remoteMemberId);
        assert.deepEqual(descriptions, [state.selfId < pair.remoteMemberId ? 'offer' : 'answer']);
      }
    }
    report.meshes.push({ label, pairCount: group.length * (group.length - 1) / 2,
      endpointCount: observations.reduce((sum, state) => sum + state.pairs.filter(({ connection }) => connection === 'connected').length, 0), observations });
    return observations;
  }
  async function broadcast(source, group, text, paste = false) {
    const input = source.getByLabel('输入消息');
    if (paste) {
      await source.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await source.evaluate((text) => navigator.clipboard.writeText(text), text);
      await input.focus(); await source.keyboard.press('Control+V');
      assert.equal(await input.inputValue(), text);
    } else await input.fill(text);
    await input.press('Enter');
    assert.equal(await input.inputValue(), '');
    const id = await source.locator('[data-message-id].is-own').last().getAttribute('data-message-id');
    assert.ok(id.startsWith(`${await selfId(source)}:`));
    for (const page of group) expected.get(page).set(id, text);
    await Promise.all(group.map(async (page) => {
      await page.locator(`[data-message-id="${id}"]`).waitFor();
      assert.equal(await page.locator(`[data-message-id="${id}"] .transfer-message-text`).textContent(), text);
    }));
    await source.waitForFunction(({ id, targets }) => {
      const note = document.querySelector(`[data-message-id="${id}"] [data-message-delivery]`)?.textContent ?? '';
      return note.split('；').length === targets && note.split('；').every((part) => part.endsWith('：已确认接收'));
    }, { id, targets: group.length - 1 });
    const sourceId = await selfId(source);
    for (const page of group.filter((page) => page !== source)) report.directions.push({ sourceId, targetId: await selfId(page), messageId: id, confirmed: true });
  }
  async function verifyMessages(group) {
    for (const page of group) {
      const rows = await page.locator('[data-message-id]').evaluateAll((rows) => rows.map((row) => ({
        id: row.dataset.messageId, text: row.querySelector('.transfer-message-text')?.textContent })));
      assert.equal(rows.length, expected.get(page).size); assert.equal(new Set(rows.map(({ id }) => id)).size, rows.length);
      for (const row of rows) assert.equal(row.text, expected.get(page).get(row.id));
      const sourceIds = new Set(rows.map(({ id }) => id.split(':')[0]));
      for (const sourceId of sourceIds) {
        const numbers = rows.filter(({ id }) => id.startsWith(`${sourceId}:`)).map(({ id }) => Number(id.split(':')[1]));
        assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b));
      }
      assert.equal(await page.locator('.transfer-message-text img, .transfer-message-text script').count(), 0);
      assert.equal(await page.evaluate(() => window.__injected), undefined);
    }
  }
  async function closed(page) {
    await page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed'
      && channels.every((dc) => dc.readyState === 'closed')));
  }
  async function rename(page, name) {
    await page.getByRole('button', { name: '成员，6/6', exact: true }).click();
    await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill(name);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.waitForFunction((name) => window.__mesh.members.find(({ memberId }) => memberId === window.__mesh.selfId)?.displayName === name, name);
    await page.getByRole('button', { name: '关闭成员', exact: true }).click();
  }
  try {
    for (const concurrent of [false, true]) {
      const mode = concurrent ? 'concurrent' : 'sequential';
      const group = await Promise.all(Array.from({ length: 6 }, (_, i) => pageFor(`mesh-${mode}-${i}`)));
      const code = await create(group[0]);
      await check(`${mode}: six product joins create fifteen native pairs and thirty live endpoints`, async () => {
        if (concurrent) await Promise.all(group.slice(1).map((page) => join(page, code)));
        else for (const [i, page] of group.slice(1).entries()) { await join(page, code); await count(page, i + 2); }
        await mesh(group, `${mode}-initial`);
      });
      const originals = ['  你好 English 🌏 é\n多行  ', 'const x = `https://example.org/a?x=1&y=2`;',
        '<img src=x onerror="window.__injected=1">', '日本語 العربية 🙂', 'line1\n\nline3', '实际粘贴\n🌏 clipboard'];
      await check(`${mode}: every source broadcasts exact original to all five recipients with five ACKs`, async () => {
        await group[0].getByLabel('翻译显示语言').selectOption('en');
        for (const [i, page] of group.entries()) await broadcast(page, group, originals[i], i === 5);
        await verifyMessages(group);
      });
      await check(`${mode}: six concurrent senders preserve per-source order and uniqueness`, async () => {
        await Promise.all(group.map(async (page, source) => {
          for (let sequence = 0; sequence < 6; sequence++) await broadcast(page, group, `parallel-${source}-${sequence}\n原文🙂`);
        }));
        await verifyMessages(group); await mesh(group, `${mode}-after-text`);
      });
      if (!concurrent) {
        await check('six members: duplicate names update old signatures without rebuilding editor or message nodes', async () => {
          const watcher = group[0], renamed = group[1];
          await watcher.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'unsent.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata only') });
          await watcher.getByLabel('输入消息').fill('keep exact draft 🌏');
          await watcher.getByRole('button', { name: '成员，6/6', exact: true }).click();
          await watcher.getByRole('button', { name: '修改我的昵称', exact: true }).click();
          await watcher.getByLabel('我的昵称', { exact: true }).fill('unsubmitted edit');
          await watcher.evaluate(() => { const stream = document.querySelector('[data-message-stream]'); stream.scrollTop = 0;
            window.__mesh.originalNode = stream.firstElementChild; window.__mesh.scrollTop = stream.scrollTop; });
          await rename(renamed, '同名🌏'); await rename(group[2], '同名🌏');
          const id = await selfId(renamed);
          await watcher.waitForFunction((id) => document.querySelector(`[data-message-id^="${id}:"] .transfer-sender`)?.textContent.startsWith('同名🌏 · '), id);
          const names = await watcher.locator('[data-member-id] .transfer-member-identity > :first-child').allTextContents();
          const duplicates = names.filter((name) => name.startsWith('同名🌏'));
          assert.equal(duplicates.length, 2); assert.equal(new Set(duplicates).size, 2);
          assert.equal(await watcher.getByLabel('我的昵称', { exact: true }).inputValue(), 'unsubmitted edit');
          assert.equal(await watcher.getByLabel('我的昵称', { exact: true }).evaluate((input) => input === document.activeElement), true);
          assert.equal(await watcher.evaluate(() => document.querySelector('[data-message-stream]').firstElementChild === window.__mesh.originalNode), true);
          assert.equal(await watcher.evaluate(() => document.querySelector('[data-message-stream]').scrollTop === window.__mesh.scrollTop), true);
          assert.equal(await watcher.getByLabel('输入消息').inputValue(), 'keep exact draft 🌏');
          assert.match(await watcher.locator('[data-pending-files]').textContent(), /unsent.txt/);
          await watcher.getByRole('button', { name: '取消', exact: true }).click();
          await watcher.getByRole('button', { name: '关闭成员', exact: true }).click();
        });
        await check('full room rejects seventh; replacement has new identity and no history; survivor objects stay live', async () => {
          const seventh = await pageFor('mesh-seventh'); await join(seventh, code);
          await seventh.waitForSelector('#transfer-app[data-screen="error"]');
          assert.equal(await seventh.locator('[data-connection-label]').textContent(), '房间已满');
          await mesh(group, 'seventh-rejected');
          const departed = group.pop(), departedId = await selfId(departed);
          const before = await Promise.all(group.map(snapshot));
          await exit(departed); await closed(departed);
          await Promise.all(group.map(async (page) => { await count(page, 5);
            await page.waitForFunction((id) => window.__mesh.pairs.filter(({ remoteMemberId }) => remoteMemberId === id)
              .every(({ pc, channels }) => pc.connectionState === 'closed' && channels.every((dc) => dc.readyState === 'closed')), departedId); }));
          const replacement = await pageFor('mesh-replacement'); await join(replacement, code); group.push(replacement);
          const after = await mesh(group, 'replacement');
          assert.notEqual(await selfId(replacement), departedId); assert.equal(await replacement.locator('[data-message-id]').count(), 0);
          for (const [i, state] of before.entries()) {
            const survivors = state.pairs.filter(({ remoteMemberId }) => remoteMemberId !== departedId);
            for (const pair of survivors) assert.deepEqual(after[i].pairs.find(({ index }) => index === pair.index), pair);
          }
          await broadcast(group[0], group, 'new member receives future only');
          assert.equal(await replacement.locator('[data-message-id]').count(), 1);
          assert.ok(Number((await replacement.locator('[data-message-id]').getAttribute('data-message-id')).split(':')[1]) > 1);
          await verifyMessages(group);
          report.departed = { memberId: departedId, observations: await snapshot(departed) };
        });
        await check('another actual room receives no six-member broadcast', async () => {
          const other = await pageFor('mesh-other-room'); await create(other);
          await broadcast(group[3], group, 'same room only');
          assert.equal(await other.locator('[data-message-id]').count(), 0); await exit(other); await closed(other);
        });
        await group[0].setViewportSize({ width: 390, height: 844 });
        const shot = path.join(out, 'native-six-member-text.png');
        await group[0].screenshot({ path: shot }); report.screenshots.push(shot);
      }
      await check(`${mode}: every departed endpoint closes PC and channel before context teardown`, async () => {
        for (const page of group.slice(1)) await exit(page);
        await count(group[0], 1); await Promise.all(group.map(closed)); await exit(group[0]);
      });
    }
    await check('all received originals and every target ACK match the authoritative native channel exactly once', async () => {
      for (const { page } of pages) {
        const { selfId: id, frames } = await page.evaluate(() => ({ selfId: window.__mesh.selfId, frames: window.__mesh.frames }));
        for (const messageId of expected.get(page).keys()) {
          const [sourceId, sequenceText] = messageId.split(':');
          const sequence = Number(sequenceText);
          const directions = report.directions.filter((item) => item.messageId === messageId && (sourceId === id || item.targetId === id));
          for (const { targetId } of directions) {
            const remoteMemberId = sourceId === id ? targetId : sourceId;
            for (const type of ['text', 'text-ack']) {
              const direction = (type === 'text') === (sourceId === id) ? 'sent' : 'received';
              assert.equal(frames.filter((frame) => frame.remoteMemberId === remoteMemberId && frame.type === type
                && frame.sequence === sequence && frame.direction === direction).length, 1);
            }
          }
        }
      }
    });
    assert.deepEqual(errors, []); report.passed = true;
    return report;
  } catch (error) {
    // Assertion diffs may contain originals. Keep the diagnosis metadata-only.
    report.passed = false; report.failure = { stage, name: error.name };
    throw new Error(`Mesh verification failed at ${stage} (${error.name}); metadata report retained`);
  } finally {
    report.traffic = await Promise.all(pages.map(async ({ page, alias }) => {
      try { return { alias, ...await snapshot(page), ...await page.evaluate(() => ({ signals: window.__mesh.signals,
        frames: window.__mesh.frames, states: window.__mesh.states })) }; }
      catch { return { alias, observationUnavailable: true }; }
    }));
    await Promise.allSettled(contexts.map((context) => context.close()));
    try { await browser.close(); }
    finally { await writeFile(path.join(out, 'rtc-mesh-browser-report.json'), JSON.stringify(report, null, 2)); }
  }
}
