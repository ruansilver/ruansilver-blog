import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { buildFileV4Product } from './transfer-file-v4-product.mjs';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

function observeReads({ probe }) {
  const stats = window.__catalogProbe = { slices: 0, wholeReads: 0, replacedHellos: 0 };
  const slice = File.prototype.slice;
  File.prototype.slice = function(...args) { stats.slices++; return Reflect.apply(slice, this, args); };
  const arrayBuffer = File.prototype.arrayBuffer;
  File.prototype.arrayBuffer = function(...args) { stats.wholeReads++; return Reflect.apply(arrayBuffer, this, args); };
  if (probe) {
    // Deliberate API-boundary probe, NOT a production v5 implementation.
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function(data) {
      if (this.label === 'transfer-file-v1' && typeof data === 'string') {
        const frame = JSON.parse(data);
        if (frame.type === 'file-hello') { data = JSON.stringify({ ...frame, version: 5 }); stats.replacedHellos++; }
      }
      return Reflect.apply(send, this, [data]);
    };
  }
}

async function snapshot(page) {
  return page.evaluate(() => {
    const owner = window.__catalogOwner();
    return { draftIds: owner.fileDraft.entries().map(entry => entry.sourceId), sourceCount: owner.fileDispatch?.size,
      sources: Array.from(owner.fileSources.keys(), id => owner.fileDispatch?.get(id)),
      received: owner.fileRequests?.records(), capabilities: Array.from(owner.fileCapabilities),
      rows: owner.view.messages.filter(message => message.file).map(message => ({ id: message.id, file: message.file })),
      counters: window.__catalogProbe, reservedBytes: window.__catalogResources.usedBytes,
      frames: window.__downloadProbe.frames, binaryBytes: window.__downloadProbe.binaryBytes,
      downloads: window.__downloadProbe.downloads, pickerCalls: window.__downloadProbe.pickerCalls,
      iframes: document.querySelectorAll('iframe').length,
      beforeUnload: window.__downloadProbe.beforeUnload.size };
  });
}

export async function verifyFileCatalogBaselineBrowser({ base, signed, out }) {
  out = path.join(out, 'file-catalog-baseline');
  await mkdir(out, { recursive: true });
  const frozen = await buildFileV4Product(path.join(out, 'v4'), { observe: true });
  const report = { startedAt: new Date().toISOString(), historical: frozen.manifest, checks: [], cases: [], errors: [],
    scope: 'Pinned v4 production frontend, local Pages/DO, native RTC and isolated contexts of system Chrome. Expected baseline defects, not acceptance of REQ-006. v5 hello is an explicit send-boundary probe; no new/new compatibility claim.' };
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  const check = (name, details = {}) => { report.checks.push({ name, passed: true, ...details }); console.log('PASS ' + name); };
  async function group(name, work, probeIndex = -1) {
    const contexts = [], pages = [];
    report.stage = name;
    try {
      for (let index = 0; index < 2; index++) {
        const context = await browser.newContext({ extraHTTPHeaders: {
          'Cf-Access-Jwt-Assertion': await signed({ sub: `catalog-baseline-${process.pid}-${name}-${index}` }),
        } });
        contexts.push(context);
        await context.addInitScript(observeProduct);
        await context.addInitScript(observeReads, { probe: index === probeIndex });
        await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
          route.fulfill({ contentType: 'text/javascript', body: frozen.script }));
        const page = await context.newPage(); pages.push(page); page.setDefaultTimeout(25000);
        page.on('pageerror', error => report.errors.push({ name, index, message: error.message }));
        await page.goto(base + '/transfer/');
        await page.waitForSelector('#transfer-app[data-controller-ready=true]');
      }
      await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
      await pages[0].waitForSelector('#transfer-app[data-screen=chat]');
      await pages[1].getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(pages[0]));
      for (const page of pages) await page.waitForSelector('#transfer-app[data-connection=connected]');
      await work(pages);
    } finally {
      const cleanup = [];
      try {
        for (const page of pages) {
          if (await page.locator('#transfer-app[data-screen=chat]').count()) await exitTransferRoom(page);
          await page.waitForFunction(() => window.__catalogResources.usedBytes === 0 && window.__downloadProbe.beforeUnload.size === 0);
          cleanup.push({ resources: await page.evaluate(() => window.__catalogResources.usedBytes),
            openChannels: await page.evaluate(() => window.__downloadProbe.channels.filter(channel => channel.readyState !== 'closed').length) });
        }
        assert.ok(cleanup.every(item => item.resources === 0 && item.openChannels === 0));
      } finally { for (const context of contexts) await context.close(); }
      (report.cleanup ??= []).push({ name, contextsClosed: contexts.length, observations: cleanup });
    }
  }
  async function textBothDirections(pages, name) {
    for (const [index, page] of pages.entries()) {
      const text = `catalog ${name} ${index}`;
      await page.getByLabel('输入消息').fill(text);
      await page.getByLabel('输入消息').press('Enter');
      await page.waitForFunction(text => window.__catalogOwner().view.messages.some(message => message.text === text
        && message.textReceipt?.recipients.length && message.textReceipt.recipients.every(target => target.status === 'confirmed')), text);
      await pages[1 - index].waitForFunction(text => window.__catalogOwner().view.messages.some(message => message.text === text), text);
    }
    check(name + '-text-ACK-both-directions');
  }
  try {
    for (const count of [2, 33, 40]) await group(`batch-${count}`, async pages => {
      const [sender, receiver] = pages;
      for (const page of pages) await page.waitForFunction(() => Array.from(window.__catalogOwner().fileCapabilities.values()).some(value => value.ready));
      await sender.getByLabel('选择文件', { exact: true }).setInputFiles(Array.from({ length: count }, (_, index) => ({
        name: index < 2 ? 'same-name.bin' : `catalog-${index}.bin`, mimeType: 'application/octet-stream', buffer: Buffer.from(`file ${index}`),
      })));
      const drafted = await snapshot(sender);
      assert.equal(drafted.draftIds.length, count);
      assert.equal(new Set(drafted.draftIds).size, count);
      await sender.getByRole('button', { name: '发送', exact: true }).click();
      await receiver.locator('[data-direction=receive][data-file-phase=offered]').waitFor();
      await textBothDirections(pages, `batch-${count}`);
      const initial = await Promise.all(pages.map(snapshot));
      const [sent, received] = initial;
      assert.equal(sent.sourceCount, Math.min(count, 32));
      assert.equal(sent.draftIds.length, count - 1);
      assert.equal(sent.sources.filter(source => source.submitted).length, 1);
      assert.equal(sent.sources.filter(source => source.targets.every(target => target.state === 'queued')).length, Math.min(count, 32) - 1);
      assert.equal(received.received.length, 1);
      assert.equal(sent.rows.length, 1); assert.equal(received.rows.length, 1);
      assert.equal(received.frames.filter(frame => frame.type === 'file-offer' && frame.direction === 'received' && frame.trusted).length, 1);
      for (const state of initial) {
        assert.equal(state.counters.slices, 0); assert.equal(state.counters.wholeReads, 0);
        assert.equal(state.binaryBytes, 0); assert.equal(state.downloads.length, 0);
        assert.equal(state.pickerCalls, 0); assert.equal(state.iframes, 0);
      }
      await sender.getByRole('button', { name: '发送', exact: true }).click();
      const repeated = await snapshot(sender);
      assert.deepEqual(repeated.sources, sent.sources);
      assert.deepEqual(repeated.draftIds, sent.draftIds);
      assert.equal(repeated.frames.filter(frame => frame.type === 'file-offer' && frame.direction === 'sent').length, 1);
      await sender.screenshot({ path: path.join(out, `batch-${count}-sender.png`), fullPage: true });
      await receiver.screenshot({ path: path.join(out, `batch-${count}-receiver.png`), fullPage: true });
      check(`batch-${count}-only-first-visible-zero-read-and-idempotent-submit`, {
        admitted: sent.sourceCount, draftRemaining: sent.draftIds.length, remoteRecords: received.received.length,
        neverAdmitted: drafted.draftIds.filter(id => !sent.sources.some(source => source.sourceId === id)).length,
      });
      // Counterfactual: changing only the first offer's terminal state releases
      // the second. This locates the gate, rather than relying on a quiet wait.
      await receiver.getByRole('button', { name: '拒绝文件', exact: true }).click();
      await receiver.waitForFunction(() => window.__catalogOwner().fileRequests.records().length === 2);
      const advanced = await Promise.all(pages.map(snapshot));
      assert.equal(advanced[0].draftIds.length, count - 2);
      assert.equal(advanced[1].received[1].name, 'same-name.bin');
      assert.notEqual(advanced[1].received[0].sourceId, advanced[1].received[1].sourceId);
      assert.equal(advanced[0].counters.slices, 0);
      check(`batch-${count}-reject-first-unblocks-second-distinct-identity`);
      report.cases.push({ count, initial, repeated, advanced });
    });
    for (const probeIndex of [0, 1]) await group(`v5-hello-probe-${probeIndex}`, async pages => {
      for (const page of pages) await page.waitForFunction(() => window.__downloadProbe.channels.some(channel =>
        channel.label === 'transfer-file-v1' && channel.readyState === 'closed'));
      await textBothDirections(pages, `v5-probe-${probeIndex}`);
      const states = await Promise.all(pages.map(snapshot));
      assert.equal(states[probeIndex].counters.replacedHellos, 1);
      assert.ok(states[1 - probeIndex].capabilities.some(([, value]) => !value.ready && value.reason === 'invalid-frame'));
      assert.ok(states.every(state => state.downloads.length === 0 && state.rows.length === 0));
      const oldHint = '收到的文件传输数据异常，请双方退出房间后重新加入';
      assert.ok((await pages[1 - probeIndex].locator('#transfer-app').innerText()).includes(oldHint));
      check(`v4-rejects-v5-hello-role-${probeIndex}-file-only`, { oldReason: 'invalid-frame', oldHint, probeOnly: true });
      report.cases.push({ probeIndex, states });
    }, probeIndex);
    assert.deepEqual(report.errors, []);
    report.passed = true;
  } catch (error) {
    report.failure = { name: error.name, message: error.message, stack: error.stack };
    throw error;
  } finally {
    await browser.close();
    report.browserClosed = true; report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  return { passed: true, checks: report.checks.length, report: 'file-catalog-baseline/report.json', scope: report.scope };
}
