import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { dispatchProductFileInput, observeProductFiles } from './transfer-file-product-inputs.mjs';
import { createHash } from 'node:crypto';
import { fileCatalogUiChecks } from './transfer-file-catalog-ui-checks.mjs';
import { observeNativeProductDownloads, snapshotFileProduct } from './transfer-file-product-observer.mjs';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';

export async function observeAdmissionPage(page, base, report, index) {
  const response = report.observedScript && page.waitForResponse('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js');
  await page.goto(base + '/transfer/');
  await page.waitForSelector('#transfer-app[data-controller-ready=true]');
  if (response) {
    const sha256 = createHash('sha256').update(await (await response).body()).digest('hex');
    report.observedScript.responses.push({ index, sha256 });
    assert.equal(sha256, report.observedScript.sha256);
  }
}

const admission = (page, memberId) => page.evaluate(id => ({
  peer: window.__productPeers().find(peer => peer.memberId === id),
  cleanup: window.__productFileCleanup(), reservations: window.__reservationCalls,
  busySlots: (window.__catalogSlots?.() ?? []).filter(slot => slot.busy).length,
}), memberId);
const fileRow = (page, name) => page.locator('[data-direction=receive]').filter({ hasText: name });

function expectedFile(name) {
  return { sizeBytes: Buffer.byteLength(name), sha256: createHash('sha256').update(name).digest('hex') };
}

// pages[1] is A (the restricted owner), pages[2] is C. Keep the actual Chrome
// download index for C when adapting the UI helper's sender-first ordering.
export async function oldAttachments({ pages, ids, downloadPages, items, report, snapshot, prefix }) {
  const [, a, c] = pages, names = [prefix + '-first.bin', prefix + '-repeat.bin'];
  const checks = name => fileCatalogUiChecks({ pages: [a, pages[0], c], ids: [ids[1], ids[0], ids[2]],
    downloadPages, items, report, snapshot, expected: expectedFile(name) });
  const scenario = (report.admission ??= {})[prefix] = { prefix, attempts: [], sources: [] };
  const before = await snapshot(a);
  for (const name of names) scenario.sources.push(await checks(name).send(name, Buffer.from(name)));
  const ready = await snapshot(a), receiver = await snapshot(c);
  scenario.initial = await admission(a, ids[2]);
  const channel = scenario.initial.peer.fileChannelId;
  const frames = ready.frames.filter(frame => frame.channelId === channel);
  assert.deepEqual(frames.filter(f => f.type === 'file-hello' && f.version === 5).map(f => f.direction).sort(), ['received', 'sent']);
  assert.deepEqual(before.counters, { slices: 0, wholeReads: 0, integrity: 0, sinks: 0 });
  assert.deepEqual(ready.counters, before.counters);
  assert.deepEqual(receiver.counters, before.counters);
  assert.equal(receiver.binaryBytes, 0); assert.equal(receiver.iframes, 0);
  assert.equal(ready.reservedBytes, before.reservedBytes);
  for (const sourceId of scenario.sources) {
    const add = frames.find(f => f.type === 'file-source-add' && f.sourceId === sourceId);
    assert.ok(add && frames.some(f => f.type === 'file-source-ack' && f.direction === 'received'
      && f.catalogSequence === add.catalogSequence && f.sourceGeneration === add.sourceGeneration));
    assert.equal(receiver.received.filter(r => r.source.sourceId === sourceId && r.available && r.state === 'idle').length, 1);
  }
  async function download(name, action) {
    await c.bringToFront();
    const previous = (await items(2)).map(item => item.id);
    await fileRow(c, name).getByRole('button', { name: action, exact: true }).click();
    await checks(name).finishDownload(2, name, previous);
  }
  await download(names[1], '接收文件');
  scenario.delivered = report.downloads.at(-1).file;
  return {
    afterDelivery: await Promise.all(pages.map(snapshot)),
    async probe(cleanup) {
      for (const [index, sourceId] of scenario.sources.entries()) {
        const start = await snapshot(a), remote = await snapshot(c);
        const owner = await admission(a, ids[2]), target = await admission(c, ids[1]);
        assert.deepEqual(owner.peer, scenario.initial.peer);
        assert.deepEqual(owner.cleanup, cleanup);
        assert.ok(start.reservedBytes < 100 * 1024 * 1024);
        const source = start.sources.find(s => s.sourceId === sourceId);
        assert.ok(source.hasSource && source.targets.some(t => t.memberId === ids[2] && t.closure === 'none' && t.notification === 'notified'));
        const prior = remote.received.find(r => r.source.sourceId === sourceId);
        assert.equal(prior.state, index ? 'delivered' : 'idle');
        if (index) assert.equal(prior.transferId, scenario.delivered.transferId);
        const row = fileRow(c, names[index]);
        await c.bringToFront();
        await row.getByRole('button', { name: index ? '再次下载文件' : '接收文件', exact: true }).click();
        await c.waitForFunction(({ sourceId, old }) => window.__catalogOwner().fileReceiver.records().some(r =>
          r.source.sourceId === sourceId && r.request && r.request.requestId !== old && r.cleanup === 'complete'),
        { sourceId, old: prior.request?.requestId }, { timeout: 10000 });
        const end = await snapshot(a), received = await snapshot(c);
        const result = received.received.find(r => r.source.sourceId === sourceId);
        const localFrames = end.frames.slice(start.frames.length).filter(f => f.channelId === channel);
        const requests = localFrames.filter(f => f.type === 'file-source-request' && f.direction === 'received');
        assert.equal(requests.length, 1); assert.equal(requests[0].requestId, result.request.requestId);
        assert.equal(requests[0].sourceId, sourceId);
        const remoteFrames = received.frames.slice(remote.frames.length);
        const final = await admission(a, ids[2]), remoteFinal = await admission(c, ids[1]);
        assert.deepEqual(final.peer, owner.peer);
        assert.deepEqual(final.cleanup, cleanup);
        assert.equal(final.busySlots, owner.busySlots);
        assert.deepEqual(remoteFinal.peer, target.peer);
        assert.equal(remoteFinal.busySlots, 0);
        assert.equal(received.requestActivity, 0);
        const gesture = await c.evaluate(() => window.__downloadProbe.clicks.at(-1));
        assert.ok(gesture.active && gesture.trusted);
        scenario.attempts.push({ sourceId, owner, gesture, request: requests[0], state: result.state, reason: result.reason,
          transferId: result.transferId ?? null, targetSlots: remoteFinal.busySlots,
          hint: await row.locator('[data-file-hint]').textContent(), reservedBytes: start.reservedBytes,
          rejects: remoteFrames.filter(f => f.type === 'file-source-reject' && f.requestId === result.request.requestId && f.reason === 'busy').length,
          starts: { offers: localFrames.filter(f => f.type === 'file-offer').length,
            accepts: remoteFrames.filter(f => f.type === 'file-accept').length,
            reads: end.counters.slices + end.counters.wholeReads - start.counters.slices - start.counters.wholeReads,
            reservations: final.reservations - owner.reservations + remoteFinal.reservations - target.reservations } });
      }
    },
    async retry() {
      for (const name of names) await download(name, '重试接收文件');
    },
  };
}

// Real v5 add/ACK pairs on both new connections. No request, preparation or
// content allocation may accompany a draft or either directory operation.
export async function verifyNewMemberFiles({ pages, report, cleanup, label, out }) {
  const [sender, restricted] = pages;
  const ids = await Promise.all(pages.map(page => page.evaluate(() => window.__catalogOwner().view.selfId)));
  const snapshot = () => Promise.all(pages.map(snapshotFileProduct));
  const reservations = () => Promise.all(pages.map(page => page.evaluate(() => window.__reservationCalls)));
  const initial = await snapshot(), calls = await reservations();
  const sample = (report.newMember ??= {})[label] = { ids, cleanup, entries: [] };
  const owner = await admission(restricted, ids[0]);
  assert.deepEqual(owner.cleanup, cleanup);
  await sender.bringToFront();
  for (const sequence of [1, 2]) {
    const name = label + '-' + sequence + '.bin';
    if (label === 'five' && sequence === 1) {
      const input = path.join(out, name);
      await writeFile(input, name);
      const drop = suffix => dispatchProductFileInput({ context: sender.context(), page: sender, files: [input], entry: 'drop',
        overlayScreenshot: path.join(out, 'drop-' + suffix + '.png') });
      await sender.setViewportSize({ width: 568, height: 320 });
      sample.shortScreen = await drop('short');
      const remove = sender.getByRole('button', { name: '移除 ' + name, exact: true });
      const removed = await remove.getAttribute('data-remove-file');
      await remove.click();
      assert.deepEqual((await snapshotFileProduct(sender)).draft, []);
      await sender.setViewportSize({ width: 320, height: 568 });
      sample.narrowScreen = await drop('narrow');
      assert.notEqual(await remove.getAttribute('data-remove-file'), removed);
      await sender.setViewportSize({ width: 1040, height: 800 });
    } else {
      await sender.getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(name) });
    }
    const draft = await snapshotFileProduct(sender);
    assert.equal(draft.draft.length, 1);
    const [sourceId] = draft.draft;
    assert.ok(!draft.frames.some(f => f.sourceId === sourceId));
    for (const page of pages.slice(1)) assert.equal(await fileRow(page, name).count(), 0);
    if (sequence === 1) await sender.getByRole('button', { name: '发送', exact: true }).click();
    else await sender.getByLabel('输入消息').press('Enter');
    await sender.waitForFunction(id => window.__catalogOwner().fileSender.get(id)?.targets.every(t => t.notification === 'notified'), sourceId);
    const states = await snapshot(), source = states[0].sources.find(s => s.sourceId === sourceId);
    assert.deepEqual(source.targets.map(t => t.memberId).sort(), ids.slice(1).sort());
    assert.deepEqual(states[0].draft, []);
    const entry = { sourceId, name, targets: [] }; sample.entries.push(entry);
    for (const i of [1, 2]) {
      const { peer } = await admission(pages[i], ids[0]);
      const target = source.targets.find(t => t.memberId === ids[i]);
      const frames = states[i].frames.filter(f => f.channelId === peer.fileChannelId);
      const hello = frames.filter(f => f.type === 'file-hello' && f.version === 5);
      assert.deepEqual(hello.map(f => f.direction).sort(), ['received', 'sent']);
      assert.equal(hello.find(f => f.direction === 'received').generation, target.source.sourceGeneration);
      const channel = (await admission(sender, ids[i])).peer.fileChannelId;
      for (const [index, direction] of [[0, 'sent'], [i, 'received']]) {
        const pair = states[index].frames.filter(f => f.channelId === (index ? peer.fileChannelId : channel)
          && f.catalogSequence === sequence && f.sourceGeneration === target.source.sourceGeneration);
        assert.deepEqual(pair.map(f => f.type), ['file-source-add', 'file-source-ack']);
        assert.equal(pair[0].direction, direction); assert.notEqual(pair[1].direction, direction);
        assert.equal(pair[0].sourceId, sourceId); assert.equal(pair[0].sourceSequence, target.source.sourceSequence);
      }
      const records = states[i].received.filter(r => r.source.sourceId === sourceId);
      assert.equal(records.length, 1); assert.equal(records[0].memberId, ids[0]);
      assert.deepEqual(records[0].source, target.source);
      assert.ok(records[0].available && records[0].state === 'idle' && !records[0].intentId);
      const row = fileRow(pages[i], name), rowId = await row.getAttribute('data-message-id');
      assert.equal(await row.count(), 1);
      assert.equal(rowId, 'file-receive:' + JSON.stringify([ids[0], target.source.sourceGeneration, sourceId, target.source.sourceSequence]));
      const disabled = await row.getByRole('button', { name: '接收文件', exact: true }).isDisabled();
      assert.equal(disabled, i === 1 && cleanup.failed);
      if (disabled) assert.match(await row.innerText(), /传输资源清理失败，请退出房间后重试/);
      entry.targets.push({ peer, channel, target, rowId, disabled, hello });
    }
    for (const [i, state] of states.entries()) {
      assert.deepEqual(state.counters, initial[i].counters);
      assert.equal(state.binaryBytes, initial[i].binaryBytes);
      assert.equal(state.reservedBytes, initial[i].reservedBytes);
      assert.ok(state.frames.slice(initial[i].frames.length).every(f => ['file-source-add', 'file-source-ack'].includes(f.type)));
    }
    assert.deepEqual(await reservations(), calls);
    assert.deepEqual((await admission(restricted, ids[0])).cleanup, cleanup);
  }
  return sample;
}

export const readyPeers = page => page.waitForFunction(() => {
  const { view, rtc } = window.__catalogOwner();
  if (view.screen !== 'chat' || !rtc) return false;
  const peers = view.members.filter(m => m.id !== view.selfId);
  return peers.length === 2 && peers.every(m => rtc.files.ready(m.id));
});

// In a separate room B leaves five successive connections while A still owns
// one real slice read on each. C and the A–C catalog stay connected throughout.
export async function verifyRetiredPeers({ base, owned, downloadPages, items, report, check, out }) {
  const pages = [], ids = [];
  const snapshot = snapshotFileProduct;
  const pending = count => pages[1].waitForFunction(n => window.__productFileCleanup().pending === n, count);
  try {
    report.stage = 'busy-join';
    for (const [index, chrome] of owned.entries()) {
      const page = await chrome.context.newPage(); pages.push(page);
      if (index === 0) await page.addInitScript(observeProductFiles);
      await observeNativeProductDownloads(page, report, { index });
      page.on('pageerror', error => report.errors.push({ index, message: error.message }));
      await observeAdmissionPage(page, base, report, index);
    }
    const [b, a, c] = pages;
    await a.bringToFront(); await a.getByRole('button', { name: '创建房间', exact: true }).click();
    const code = await readTransferRoomCode(a);
    const join = async page => {
      await page.bringToFront(); await page.getByLabel('房间码', { exact: true }).fill(code);
      await page.waitForSelector('#transfer-app[data-screen=chat]');
    };
    await join(b); await join(c);
    for (const page of pages) { await readyPeers(page); ids.push(await page.evaluate(() => window.__catalogOwner().view.selfId)); }
    const old = await oldAttachments({ pages, ids, downloadPages, items, report, snapshot, prefix: 'busy' });
    const { send } = fileCatalogUiChecks({ pages: [a, b, c], ids: [ids[1], ids[0], ids[2]], report, snapshot });
    const reverse = 'reverse.bin';
    const reverseChecks = fileCatalogUiChecks({ pages: [c, a, b], ids: [ids[2], ids[1], ids[0]], downloadPages,
      items, report, snapshot, expected: expectedFile(reverse) });
    await reverseChecks.send(reverse, Buffer.from(reverse));
    await a.evaluate(() => {
      const slice = File.prototype.slice;
      window.__heldReads = [];
      File.prototype.slice = function(...args) {
        const part = Reflect.apply(slice, this, args);
        if (this.name.startsWith('retire-')) {
          const read = part.arrayBuffer.bind(part);
          part.arrayBuffer = async () => {
            const bytes = await read();
            await new Promise(resolve => window.__heldReads.push(resolve));
            return bytes;
          };
        }
        return part;
      };
    });
    const busy = report.admission.busy, retired = busy.retired = [];
    for (let n = 1; n <= 5; n++) {
      report.stage = 'busy-retire-' + n;
      const name = 'retire-' + n + '.bin';
      const sourceId = await send(name, Buffer.from('held-' + n));
      await b.bringToFront(); await fileRow(b, name).getByRole('button', { name: '接收文件', exact: true }).click();
      await a.waitForFunction(n => window.__heldReads.length === n, n);
      const memberId = await b.evaluate(() => window.__catalogOwner().view.selfId);
      const target = (await snapshot(a)).sources.find(s => s.sourceId === sourceId).targets.find(t => t.memberId === memberId);
      assert.equal(target.content, 'transferring');
      await exitTransferRoom(b);
      await pending(n);
      await b.waitForFunction(() => window.__catalogResources.usedBytes === 0);
      await a.waitForFunction(id => !window.__catalogOwner().view.members.some(m => m.id === id), memberId);
      retired.push({ memberId, sourceId, transferId: target.transferId, ...await admission(a, ids[2]) });
      await join(b); await Promise.all(pages.map(readyPeers));
      if (n < 4) continue;
      assert.deepEqual((await snapshot(b)).draft, []);
      assert.equal((await snapshot(b)).received.length, 0);
      report.stage = 'new-member-' + n;
      const sample = await verifyNewMemberFiles({ pages, report, cleanup: { failed: false, pending: n },
        label: n === 4 ? 'four' : 'five', out });
      assert.ok(!retired.some(r => r.memberId === sample.ids[0]));
      if (n === 4) {
        const input = path.join(out, 'leave-with-draft.bin');
        await writeFile(input, 'unsent');
        busy.leaveDraft = await dispatchProductFileInput({ context: b.context(), page: b, files: [input], entry: 'drop',
          overlayScreenshot: path.join(out, 'leave-draft.png') });
        [busy.unsent] = (await snapshot(b)).draft;
        assert.ok(busy.unsent);
      } else {
        assert.ok(!(await snapshot(b)).frames.some(f => f.sourceId === busy.unsent));
        for (const page of [a, c]) assert.equal(await fileRow(page, 'leave-with-draft.bin').count(), 0);
      }
      check('fresh-' + n + '-two-directories-each-target-registered-before-ACK-no-early-content');
    }
    assert.equal(new Set(retired.map(r => r.memberId)).size, 5);
    report.stage = 'busy-probe';
    await old.probe({ failed: false, pending: 5 });
    const currentB = await b.evaluate(() => window.__catalogOwner().view.selfId);
    const checks = fileCatalogUiChecks({ pages, ids: [currentB, ids[1], ids[2]], report, snapshot });
    await checks.text(1, '五个旧连接正在清理，文字仍可收发。');
    const before = await snapshot(a), owner = await admission(a, ids[2]);
    await a.bringToFront(); await fileRow(a, reverse).getByRole('button', { name: '接收文件', exact: true }).click();
    const blocked = await snapshot(a);
    busy.reverse = { frames: blocked.frames.slice(before.frames.length), sinks: blocked.counters.sinks - before.counters.sinks,
      reservations: (await admission(a, ids[2])).reservations - owner.reservations };
    assert.deepEqual(busy.reverse, { frames: [], sinks: 0, reservations: 0 });
    await a.getByText(/此次文件请求未能开始，请等待当前传输清理完成后重试/).waitFor();
    report.stage = 'busy-retry';
    await a.evaluate(() => window.__heldReads[0]());
    await pending(4);
    busy.recovered = await admission(a, ids[2]);
    assert.deepEqual(busy.recovered.cleanup, { failed: false, pending: 4 });
    assert.deepEqual(busy.recovered.peer, owner.peer);
    await old.retry();
    const fresh = report.newMember.five.entries[0];
    const freshChecks = fileCatalogUiChecks({ pages, ids: report.newMember.five.ids, downloadPages,
      items, report, snapshot, expected: expectedFile(fresh.name) });
    const prior = (await items(1)).map(item => item.id);
    await a.bringToFront();
    await fileRow(a, fresh.name).getByRole('button', { name: '接收文件', exact: true }).click();
    await freshChecks.finishDownload(1, fresh.name, prior, 1);
    assert.deepEqual((await admission(a, currentB)).cleanup, busy.recovered.cleanup);
    check('removed-readded-drop-click-submit-select-after-one-release-system-SHA');
    const previous = (await items(1)).map(item => item.id);
    await a.bringToFront(); await fileRow(a, reverse).getByRole('button', { name: '接收文件', exact: true }).click();
    await a.waitForFunction(name => window.__catalogOwner().fileReceiver.records()
      .some(r => r.source.name === name && r.state === 'delivered' && r.cleanup === 'complete'), reverse);
    assert.deepEqual((await admission(a, ids[2])).cleanup, busy.recovered.cleanup);
    // finishDownload also verifies page-wide leave protection, still held by the four reads.
    await a.evaluate(() => window.__heldReads.forEach(release => release()));
    await pending(0);
    await reverseChecks.finishDownload(1, reverse, previous);
    assert.equal((await snapshot(a)).reservedBytes, 2 * 32768);
    check('five-retired-real-reads-four-explicit-retry-system-SHA-and-text');
  } catch (error) {
    report.busyFailure = await Promise.all(pages.map(page => snapshot(page).catch(() => null)));
    throw error;
  } finally {
    await pages[1]?.evaluate(() => window.__heldReads?.forEach(release => release())).catch(() => {});
    for (const [index, page] of pages.entries()) {
      try {
        if (await page.locator('#transfer-app[data-screen=chat]').count()) { await page.bringToFront(); await exitTransferRoom(page); }
        await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && !window.__downloadProbe.beforeUnload.size
          && window.__downloadProbe.channels.every(c => c.readyState === 'closed') && !window.__catalogSlots?.().some(slot => slot.busy));
        (report.busyCleanup ??= []).push({ index, ...await admission(page, '') });
      } catch (error) { report.errors.push({ stage: 'busy-teardown', index, message: error.message }); }
      await page.close();
    }
  }
}
