import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { rtcObserverScript } from './transfer-rtc-observer.mjs';

// Actual product, signed server path and native RTC. Only the picker/handle I/O
// is injected; small deterministic samples are independently read on the host.
export async function verifyFileProductBrowser({ base, signed, out }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  const contexts = [], pages = [], errors = [], handles = new Map();
  const report = { checks: [], samples: [], boundary: 'Real JWT/JWKS -> Pages -> independent DO -> actual product pages/native RTC. Injected picker/handle writing host test files; no native GTK authorization, physical device, 20GB or total-memory claim.' };
  let stage = 'setup', sinkSequence = 0;
  const check = async (name, work) => { stage = name; await work(); report.checks.push(name); console.log(`PASS FILE PRODUCT: ${name}`); };
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const data = Buffer.from(Array.from({ length: 16356 * 3 + 17 }, (_, i) => (i * 71 + 3) % 256));
  async function pageFor(sub) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': await signed({ sub, exp: Math.floor(Date.now() / 1000) + 900 }) } });
    contexts.push(context); context.setDefaultTimeout(20000);
    await context.addInitScript({ content: rtcObserverScript });
    const page = await context.newPage(); pages.push(page);
    page.on('pageerror', (error) => errors.push(error.name));
    await page.exposeFunction('__productSinkOpen', async () => {
      const id = ++sinkSequence, filePath = path.join(out, `product-sink-${id}.bin`);
      handles.set(id, { handle: await open(filePath, 'wx'), filePath, writtenBytes: 0, closeCount: 0, abortCount: 0 });
      return id;
    });
    await page.exposeFunction('__productSinkWrite', async (id, bytes) => {
      const sink = handles.get(id), buffer = Buffer.from(bytes);
      const result = await sink.handle.write(buffer, 0, buffer.length, sink.writtenBytes);
      assert.equal(result.bytesWritten, buffer.length); sink.writtenBytes += result.bytesWritten;
    });
    await page.exposeFunction('__productSinkClose', async (id) => {
      const sink = handles.get(id); await sink.handle.close(); sink.closeCount++; sink.handle = null;
    });
    await page.exposeFunction('__productSinkAbort', async (id) => {
      const sink = handles.get(id); if (sink.handle) await sink.handle.close(); sink.handle = null; sink.abortCount++;
    });
    await page.exposeFunction('__productSinkSize', async (id) => (await stat(handles.get(id).filePath)).size);
    await context.addInitScript(() => {
      window.__productSave = { calls: [], receiveClick: false };
      const addEventListener = EventTarget.prototype.addEventListener;
      // A browser may checkpoint microtasks between capture and bubble
      // listeners. Scope the probe to the actual product click listener call.
      EventTarget.prototype.addEventListener = function(type, listener, options) {
        if (type === 'click' && this instanceof Element && this.id === 'transfer-app' && typeof listener === 'function') {
          return addEventListener.call(this, type, function(event) {
            window.__productSave.receiveClick = Boolean(event.target.closest?.('[data-action=accept-file]'));
            try { return listener.call(this, event); }
            finally { window.__productSave.receiveClick = false; }
          }, options);
        }
        return addEventListener.call(this, type, listener, options);
      };
      window.showSaveFilePicker = async () => {
        const offered = document.querySelector('[data-direction=receive][data-file-phase=offered]');
        const call = { clickStack: window.__productSave.receiveClick, active: navigator.userActivation.isActive,
          warningVisible: Boolean(offered?.querySelector('[data-file-hint]')?.textContent.includes('立即清空')) };
        window.__productSave.calls.push(call);
        const id = call.sinkId = await window.__productSinkOpen();
        return {
          createWritable: async () => ({
            write: async (bytes) => window.__productSinkWrite(id, Array.from(bytes)),
            close: async () => window.__productSinkClose(id), abort: async () => window.__productSinkAbort(id),
          }),
          getFile: async () => ({ size: await window.__productSinkSize(id) }),
        };
      };
    });
    await page.goto(`${base}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready=true]');
    return page;
  }
  const outgoing = (page) => page.locator('[data-direction=send]').last();
  const offered = (page) => page.locator('[data-direction=receive][data-file-phase=offered]').last();
  const waitPhase = (page, id, phase) => page.waitForFunction(({ id, phase }) =>
    document.querySelector(`[data-message-id="${id}"]`)?.dataset.filePhase === phase, { id, phase });
  const choose = (page, buffer = data) => page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'sample.bin', mimeType: 'application/octet-stream', buffer });
  const send = (page) => page.getByRole('button', { name: '发送', exact: true }).click();
  const exit = (page) => page.getByRole('button', { name: '退出房间', exact: true }).click();
  async function saved(source, target, sourceId, receiverId, expected) {
    await waitPhase(source, sourceId, 'saved'); await waitPhase(target, receiverId, 'saved');
    const calls = await target.evaluate(() => window.__productSave.calls);
    const call = calls.at(-1), sink = handles.get(call.sinkId);
    assert.equal(call.clickStack, true); assert.equal(call.active, true); assert.equal(call.warningVisible, true);
    assert.equal(sink.closeCount, 1); assert.equal(sink.abortCount, 0); assert.equal(sink.handle, null);
    const actual = await readFile(sink.filePath);
    assert.equal(actual.length, expected.length); assert.equal(hash(actual), hash(expected));
    report.samples.push({ sourceId, receiverId, sizeBytes: expected.length, sha256: hash(actual),
      sinkId: call.sinkId, closeCount: sink.closeCount, injectedSave: true, synchronousClick: call.clickStack, warningVisible: call.warningVisible });
  }
  let a, b;
  try {
    a = await pageFor('file-product-a');
    await a.getByRole('button', { name: '创建房间', exact: true }).click();
    await a.waitForSelector('#transfer-app[data-screen=chat]');
    const code = await a.locator('[data-action=copy-code]').textContent();
    await check('alone: actual File and exact text remain completely unsubmitted', async () => {
      await choose(a); await a.getByLabel('输入消息').fill('  exact original 🌏\n  '); await send(a);
      assert.equal(await a.getByLabel('输入消息').inputValue(), '  exact original 🌏\n  ');
      assert.equal(await a.locator('[data-pending-files] li').count(), 1);
      assert.equal(await a.locator('[data-message-id]').count(), 0);
    });
    b = await pageFor('file-product-b');
    await b.getByLabel('房间码', { exact: true }).fill(code); await b.getByRole('button', { name: '加入', exact: true }).click();
    await Promise.all([a, b].map((page) => page.waitForSelector('#transfer-app[data-connection=connected]')));
    await check('unified submit consumes only successful offer; real multi-block bytes, saved and text ACK', async () => {
      await send(a); await offered(b).waitFor();
      assert.equal(await a.locator('[data-pending-files] li').count(), 0);
      assert.equal(await outgoing(a).count(), 1);
      assert.equal(await b.evaluate(() => window.__productSave.calls.length), 0);
      const sourceId = await outgoing(a).getAttribute('data-message-id'), receiverId = await offered(b).getAttribute('data-message-id');
      await offered(b).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(a, b, sourceId, receiverId, data);
      await a.waitForFunction(() => document.querySelector('[data-message-delivery]')?.textContent.includes('已确认接收'));
      assert.equal(await b.locator('.transfer-message-text').textContent(), '  exact original 🌏\n  ');
      await a.locator(`[data-message-id="${sourceId}"] summary`).click();
      assert.match(await a.locator(`[data-message-id="${sourceId}"] .transfer-receiver`).textContent(), /已保存/);
    });
    await check('opposite direction zero-byte File saves with independent empty digest', async () => {
      await choose(b, Buffer.alloc(0)); await send(b); await offered(a).waitFor();
      const sourceId = await outgoing(b).getAttribute('data-message-id'), receiverId = await offered(a).getAttribute('data-message-id');
      await offered(a).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(b, a, sourceId, receiverId, Buffer.alloc(0));
    });
    await check('reject then explicit retry changes transfer ID, retains source row/details, saves once', async () => {
      await choose(a, Buffer.from([4])); await send(a); await offered(b).waitFor();
      const row = outgoing(a), sourceId = await row.getAttribute('data-message-id');
      const oldId = await offered(b).getAttribute('data-transfer-id');
      await row.locator('summary').click();
      await row.evaluate((row) => { window.__retainedProductRow = row; window.__retainedProductDetails = row.querySelector('details'); });
      await offered(b).getByRole('button', { name: '拒绝文件', exact: true }).click();
      await row.getByRole('button', { name: '重试文件', exact: true }).click();
      await offered(b).waitFor(); assert.notEqual(await offered(b).getAttribute('data-transfer-id'), oldId);
      assert.equal(await row.evaluate((row) => row === window.__retainedProductRow && row.querySelector('details') === window.__retainedProductDetails && row.querySelector('details').open), true);
      const receiverId = await offered(b).getAttribute('data-message-id');
      await offered(b).getByRole('button', { name: '接收文件', exact: true }).click();
      await saved(a, b, sourceId, receiverId, Buffer.from([4]));
    });
    await check('admitted queued source stays draft; removing it prevents later offer when slot frees', async () => {
      await choose(a, Buffer.from([5])); await choose(a, Buffer.from([6])); await choose(a, Buffer.from([7])); await send(a); await offered(b).waitFor();
      assert.equal(await a.locator('[data-pending-files] li').count(), 2);
      const firstSourceId = await outgoing(a).getAttribute('data-message-id'), firstTransferId = await offered(b).getAttribute('data-transfer-id');
      await offered(b).getByRole('button', { name: '拒绝文件', exact: true }).click();
      await b.waitForFunction((id) => [...document.querySelectorAll('[data-direction=receive][data-file-phase=offered]')]
        .some((row) => row.dataset.transferId !== id), firstTransferId);
      await a.waitForFunction(() => document.querySelectorAll('[data-pending-files] li').length === 1);
      await a.locator(`[data-message-id="${firstSourceId}"]`).getByRole('button', { name: '重试文件', exact: true }).click();
      assert.match(await a.locator('[data-compose-notice]').textContent(), /仍有文件待处理/);
      const before = await b.locator('[data-direction=receive]').count();
      await a.locator('[data-pending-files] button').click();
      await offered(b).getByRole('button', { name: '拒绝文件', exact: true }).click();
      await outgoing(a).getByRole('button', { name: '重试文件', exact: true }).waitFor();
      await a.getByLabel('输入消息').fill('queue barrier'); await send(a);
      await b.getByText('queue barrier', { exact: true }).waitFor();
      await a.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.textContent.includes('已确认接收'));
      assert.equal(await b.locator('[data-direction=receive]').count(), before);
      assert.equal(await a.locator('[data-pending-files] li').count(), 0);
    });
    await check('cancel and close use real peer operation and remove both visible terminal rows', async () => {
      await choose(b, Buffer.from([7])); await send(b); await offered(a).waitFor();
      const row = outgoing(b), id = await row.getAttribute('data-message-id'), receiveId = await offered(a).getAttribute('data-message-id');
      await row.getByRole('button', { name: '取消传输', exact: true }).click();
      await waitPhase(a, receiveId, 'cancelled');
      await row.getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await b.locator(`[data-message-id="${id}"]`).count(), 0);
      await a.locator(`[data-message-id="${receiveId}"]`).getByRole('button', { name: '关闭文件', exact: true }).click();
      assert.equal(await a.locator(`[data-message-id="${receiveId}"]`).count(), 0);
    });
    await check('missing picker is an explicit product failure without automatic fallback', async () => {
      await b.evaluate(() => { delete window.showSaveFilePicker; });
      await choose(a, Buffer.from([8])); await send(a); await offered(b).waitFor();
      const id = await offered(b).getAttribute('data-message-id');
      await offered(b).getByRole('button', { name: '接收文件', exact: true }).click();
      await waitPhase(b, id, 'failed');
      assert.match(await b.locator(`[data-message-id="${id}"] [data-file-hint]`).textContent(), /不支持直接保存/);
    });
    await check('explicit exit revokes an offered File and closes both native channels/PCs', async () => {
      await choose(b, Buffer.from([9])); await send(b); await offered(a).waitFor();
      await exit(b); await a.waitForFunction(() => document.querySelector('[data-member-count]')?.textContent === '1/6');
      await exit(a);
      for (const page of [a, b]) await page.waitForFunction(() => window.__rtc.pcs.every((pc) => pc.connectionState === 'closed')
        && window.__rtc.channels.every((dc) => dc.readyState === 'closed'));
      assert.ok([...handles.values()].every((sink) => !sink.handle));
    });
    assert.deepEqual(errors, []); report.passed = true; return report;
  } catch (error) {
    report.passed = false; report.failure = { stage, name: error.name };
    throw new Error(`File product verification failed at ${stage} (${error.name})`);
  } finally {
    report.traffic = [];
    for (const page of pages) if (!page.isClosed()) report.traffic.push(await page.evaluate(() => ({
      frames: window.__rtc.frames, calls: window.__productSave.calls, channelCount: window.__rtc.channels.length,
    })).catch(() => ({ observationUnavailable: true })));
    await Promise.allSettled(contexts.map((context) => context.close()));
    for (const sink of handles.values()) if (sink.handle) await sink.handle.close();
    await browser.close();
    await writeFile(path.join(out, 'file-product-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
}
