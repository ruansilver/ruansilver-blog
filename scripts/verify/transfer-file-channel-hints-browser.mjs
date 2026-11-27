import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { observeProduct } from './transfer-file-product-download-browser.mjs';
import { readTransferRoomCode, exitTransferRoom } from './transfer-room-controls.mjs';

const cases = [
  ['handshake-timeout', '文件连接确认超时，请双方退出房间后重新加入'],
  ['version-mismatch', '双方文件传输版本不一致，请双方刷新页面后重新加入'],
  ['resource-busy', '本页文件处理容量暂时占用，请等待清理完成后重新加入房间'],
  ['invalid-frame', '收到的文件传输数据异常，请双方退出房间后重新加入'],
  ['channel-closed', '文件连接已关闭，请双方退出房间后重新加入'],
  ['channel-error', '文件连接发生错误，请双方退出房间后重新加入'],
  ['connection-interrupted', '文件连接已中断，请连接恢复后重新加入房间'],
  ['channel-unavailable', '文件连接暂时不可用，请双方退出房间后重新加入'],
];

// Exercise the actual controller/RTC/session graph. Only platform boundaries
// are injected; capability callbacks and UI view models are never fabricated.
export async function verifyFileChannelHintsBrowser({ base, signed, out }) {
  out = path.join(out, 'file-channel-hints');
  await mkdir(out, { recursive: true });
  const pageSource = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = pageSource.match(/<script>([\s\S]*?)<\/script>/)[1]
    + '\nimport { fileResources, FILE_PAGE_PAYLOAD_BYTES_MAX } from "../lib/transfer/file-resources"; window.__channelResources = { resources: fileResources, maxBytes: FILE_PAGE_PAYLOAD_BYTES_MAX };';
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true });
  const inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    path: file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  const report = { startedAt: new Date().toISOString(), inputs, checks: [], pageErrors: [], screenshots: [],
    scope: 'Actual local Pages/DO and production controller/RTC/session. Browser API failure injection; headless system Chrome with separate contexts. Playwright captures downloads for length/SHA, not independent external Chrome acceptance.' };
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--proxy-bypass-list=<-loopback>'] });
  report.browser = browser.version();
  try {
    const selected = process.env.TRANSFER_CHANNEL_HINT_CASES?.split(',');
    if (selected) assert.ok(selected.every(kind => cases.some(item => item[0] === kind)), 'Unknown channel hint case');
    for (const [kind, hint] of cases.filter(item => !selected || selected.includes(item[0]))) {
      report.stage = kind; console.log('CHANNEL_HINT_STAGE ' + kind);
      const contexts = [], pages = [];
      try {
        for (const role of ['source', 'receiver', ...(kind === 'channel-error' ? ['successful-receiver'] : [])]) {
          const context = await browser.newContext({ acceptDownloads: true, hasTouch: kind === 'channel-error' && role === 'source', extraHTTPHeaders: {
            'Cf-Access-Jwt-Assertion': await signed({ sub: 'channel-hints-' + kind + '-' + role }),
          } });
          contexts.push(context);
          await context.addInitScript(observeProduct);
          await context.addInitScript(({ kind, role }) => {
            const probe = window.__channelHintProbe = { pcs: [], diagnostics: [], calls: 0 };
            const PC = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends PC { constructor(...args) { super(...args); probe.pcs.push(this); } };
            const error = console.error;
            console.error = function(...args) {
              if (args[0] === 'Transfer file channel unavailable') probe.diagnostics.push(args[1]);
              return Reflect.apply(error, this, args);
            };
            if (role !== 'source' || !['handshake-timeout', 'version-mismatch'].includes(kind)) return;
            const send = RTCDataChannel.prototype.send;
            RTCDataChannel.prototype.send = function(data) {
              if (this.label === 'transfer-file-v1' && typeof data === 'string' && JSON.parse(data).type === 'file-hello') {
                probe.calls++;
                if (kind === 'handshake-timeout') return;
                data = JSON.stringify({ version: 3, type: 'file-hello' });
              }
              return Reflect.apply(send, this, [data]);
            };
          }, { kind, role });
          await context.route('**/_astro/transfer.astro_astro_type_script_index_0_lang.*.js', route =>
            route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
          const page = await context.newPage(); pages.push(page);
          page.setDefaultTimeout(25000);
          page.on('pageerror', error => report.pageErrors.push({ kind, role, name: error.name, message: error.message }));
          await page.goto(base + '/transfer/');
          await page.waitForSelector('#transfer-app[data-controller-ready=true]');
        }
        const [source, receiver, good] = pages;
        if (kind === 'resource-busy') await receiver.evaluate(() => {
          const api = window.__channelResources;
          window.__channelReservation = api.resources.reserve(api.maxBytes - api.resources.usedBytes);
          if (!window.__channelReservation) throw new Error('Cannot reserve actual file budget');
          window.__channelHintProbe.calls++;
        });
        await source.getByRole('button', { name: '创建房间', exact: true }).click();
        await source.waitForSelector('#transfer-app[data-screen=chat]');
        const roomCode = await readTransferRoomCode(source);
        for (const page of pages.slice(1)) await page.getByLabel('房间码', { exact: true }).fill(roomCode);
        for (const page of pages) await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected');
        const early = ['handshake-timeout', 'version-mismatch', 'resource-busy'].includes(kind);
        let row, outgoing, previous;
        const bytes = Buffer.from('channel hint real download');
        const download = async page => {
          const promise = page.waitForEvent('download');
          await page.locator('[data-direction=receive][data-file-phase=offered] [data-action=accept-file]').click();
          const target = await promise;
          assert.equal(await target.failure(), null);
          const actual = await readFile(await target.path());
          assert.deepEqual(actual, bytes);
          await page.waitForFunction(() => [...document.querySelectorAll('[data-direction=receive]')].every(item => item.dataset.filePhase === 'delivered'));
          return { sizeBytes: actual.length, sha256: createHash('sha256').update(actual).digest('hex') };
        };
        const sendFile = async name => {
          await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
          await source.getByRole('button', { name: '发送', exact: true }).click();
          for (const page of pages.slice(1)) await page.locator('[data-direction=receive][data-file-phase=offered]').waitFor();
        };
        if (!early) {
          for (const page of pages) await page.waitForFunction(() => window.__downloadProbe.frames.some(frame => frame.type === 'file-hello' && frame.direction === 'received'));
          await sendFile('already-delivered.bin');
          const delivered = [];
          for (const page of pages.slice(1)) delivered.push(await download(page));
          await source.waitForFunction(() => document.querySelector('[data-direction=send]')?.dataset.filePhase === 'delivered');
          previous = await source.locator('[data-direction=send]').getAttribute('data-message-id');
          report.checks.push({ kind, deliveredBeforeFailure: delivered });
          await sendFile('active-transfer.bin');
          row = receiver.locator('[data-direction=receive][data-file-phase=offered]');
          row = receiver.locator('[data-message-id="' + await row.getAttribute('data-message-id') + '"]');
          outgoing = source.locator('[data-direction=send]').last();
          if (good) await download(good);
          await receiver.evaluate(kind => {
            const probe = window.__channelHintProbe;
            const offer = window.__downloadProbe.frames.filter(frame => frame.type === 'file-offer' && frame.direction === 'received').at(-1);
            const channel = window.__downloadProbe.channels[offer.channelId];
            probe.calls++;
            if (kind === 'invalid-frame') channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ version: 4, type: 'private-invalid-frame' }) }));
            else if (kind === 'channel-closed') channel.close();
            else if (kind === 'channel-error') channel.dispatchEvent(new Event('error'));
            else if (kind === 'connection-interrupted') {
              for (const pc of probe.pcs) {
                Object.defineProperty(pc, 'connectionState', { configurable: true, value: 'disconnected' });
                pc.dispatchEvent(new Event('connectionstatechange'));
                delete pc.connectionState;
                pc.dispatchEvent(new Event('connectionstatechange'));
              }
            } else if (kind === 'channel-unavailable') {
              channel.send = () => { throw new DOMException('private-channel-sentinel', 'NetworkError'); };
            }
          }, kind);
          if (kind === 'channel-unavailable') await row.locator('[data-action=accept-file]').click();
        }
        report.stage = kind + ':stopped';
        await receiver.waitForFunction(() => window.__downloadProbe.channels.some(item => item.label === 'transfer-file-v1' && item.readyState === 'closed'));
        await receiver.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0);
        const actual = await receiver.locator('[data-compose-notice]').textContent();
        const diagnostics = await receiver.evaluate(() => window.__channelHintProbe.diagnostics);
        report.checks.push({ kind, hint, actual, diagnostics });
        assert.ok(actual.includes(hint), JSON.stringify({ kind, actual, hint }));
        assert.deepEqual(diagnostics, [{ reason: kind }]);
        assert.doesNotMatch(JSON.stringify(diagnostics), /private|message|cause|memberId|generation/);
        if (!early) {
          await source.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0);
          assert.equal(await row.getAttribute('data-file-phase'), 'failed');
          assert.ok((await row.locator('[data-file-hint]').textContent()).includes(hint));
          await outgoing.locator('summary').click();
          const targets = await outgoing.locator('.transfer-receiver').evaluateAll(items => items.map(item => ({
            status: item.querySelector('.transfer-meta').textContent, hint: item.querySelector('[data-receiver-hint]')?.textContent,
          })));
          report.checks.push({ kind, targets });
          assert.ok(targets.some(target => target.hint?.includes('文件连接已关闭')));
          if (good) assert.ok(targets.some(target => target.status === '' && target.hint === ''));
          const old = source.locator('[data-message-id="' + previous + '"]');
          assert.equal(await old.getAttribute('data-file-phase'), 'delivered');
          assert.equal(await old.locator('[data-file-hint]').textContent(), '');
          assert.ok((await old.locator('[data-receiver-hint]').allTextContents()).every(text => text === ''));
          if (good) {
            for (const theme of ['dark', 'light']) for (const width of [320, 1280]) {
              await source.setViewportSize({ width, height: 1000 });
              await source.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
              await outgoing.scrollIntoViewIfNeeded();
              const file = `channel-targets-${theme}-${width}.png`;
              await source.screenshot({ path: path.join(out, file) });
              const bounds = await source.evaluate(() => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth }));
              assert.ok(bounds.scroll <= bounds.viewport, JSON.stringify(bounds));
              report.screenshots.push({ file, theme, width, bounds });
            }
            // Native details is operable by keyboard and touch, without hover.
            await outgoing.locator('summary').focus(); await source.keyboard.press('Enter');
            assert.equal(await outgoing.locator('details').getAttribute('open'), null);
            await source.keyboard.press('Enter'); assert.notEqual(await outgoing.locator('details').getAttribute('open'), null);
            await outgoing.locator('summary').tap(); assert.equal(await outgoing.locator('details').getAttribute('open'), null);
            await outgoing.locator('summary').tap(); assert.notEqual(await outgoing.locator('details').getAttribute('open'), null);
            for (const theme of ['dark', 'light']) for (const width of [320, 1280]) {
              await receiver.setViewportSize({ width, height: 1000 });
              await receiver.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
              await row.scrollIntoViewIfNeeded();
              const file = `channel-receive-${theme}-${width}.png`;
              await receiver.screenshot({ path: path.join(out, file) });
              const bounds = await receiver.evaluate(() => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth }));
              assert.ok(bounds.scroll <= bounds.viewport, JSON.stringify(bounds));
              report.screenshots.push({ file, theme, width, bounds });
            }
            report.checks.push({ kind, detailsKeyboardAndEmulatedTouch: true });
          }
        }
        for (const [index, page] of [source, receiver].entries()) {
          const text = 'channel-text-survives-' + kind + '-' + index;
          await page.getByLabel('输入消息', { exact: true }).fill(text);
          await page.getByRole('button', { name: '发送', exact: true }).click();
          await [receiver, source][index].getByText(text, { exact: true }).waitFor();
          await page.waitForFunction(() => [...document.querySelectorAll('[data-message-delivery]')].at(-1)?.querySelector('[data-receipt-ack]')?.dataset.receiptAck === 'confirmed');
        }
        report.checks.push({ kind, bidirectionalTextAcknowledged: true });
        await receiver.evaluate(() => window.__channelReservation?.release());
        for (const page of pages) await exitTransferRoom(page);
        // A new room mount must not reuse the old warning or stopped owner.
        if (!early) {
          await source.getByRole('button', { name: '创建房间', exact: true }).click();
          await source.waitForSelector('#transfer-app[data-screen=chat]');
          await receiver.getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(source));
          for (const page of [source, receiver]) await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected');
          await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'new-room.bin', mimeType: 'application/octet-stream', buffer: bytes });
          await source.getByRole('button', { name: '发送', exact: true }).click();
          await receiver.locator('[data-direction=receive][data-file-phase=offered]').waitFor();
          const recovered = await download(receiver);
          assert.doesNotMatch(await receiver.locator('[data-compose-notice]').textContent(), /文件连接|版本不一致/);
          report.checks.push({ kind, recovered });
          if (kind === 'channel-error') {
            await source.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0);
            await source.evaluate(() => {
              const channel = window.__downloadProbe.channels.findLast(item => item.label === 'transfer-file-v1' && item.readyState === 'open');
              const send = channel.send;
              channel.send = function(data) {
                if (typeof data === 'string' && JSON.parse(data).type === 'file-offer') return;
                return Reflect.apply(send, this, [data]);
              };
            });
            const requested = receiver.locator('[data-direction=receive]');
            await requested.locator('[data-action=redownload-file]').click();
            await receiver.waitForFunction(() => document.querySelector('[data-direction=receive]')?.dataset.filePhase === 'waiting');
            await receiver.evaluate(() => window.__downloadProbe.channels.findLast(item => item.label === 'transfer-file-v1' && item.readyState === 'open').dispatchEvent(new Event('error')));
            await receiver.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0);
            assert.equal(await requested.getAttribute('data-file-phase'), 'cancelled');
            const requestHint = await requested.locator('[data-file-hint]').textContent();
            assert.ok(requestHint.includes(hint), requestHint);
            report.checks.push({ kind, waitingRequestInterrupted: true, requestHint });
          }
          await exitTransferRoom(source);
          await receiver.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'joined');
          const afterDeparture = await receiver.locator('[data-compose-notice]').textContent();
          assert.doesNotMatch(afterDeparture, /文件连接|版本不一致/);
          report.checks.push({ kind, departedCapabilityCleared: true, afterDeparture });
          await exitTransferRoom(receiver);
        }
        console.log('PASS channel-hint-' + kind);
      } catch (error) {
        report.failedPages = await Promise.all(pages.map(page => page.evaluate(() => ({
          connection: document.querySelector('#transfer-app')?.dataset.connection,
          notice: document.querySelector('[data-compose-notice]')?.textContent,
          protection: window.__downloadProbe.beforeUnload.size,
          rows: [...document.querySelectorAll('[data-file-phase]')].map(row => ({ phase: row.dataset.filePhase, hint: row.querySelector('[data-file-hint]')?.textContent })),
          diagnostics: window.__channelHintProbe.diagnostics,
        })).catch(() => null)));
        throw error;
      } finally { for (const context of contexts) await context.close(); }
    }
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
    return report;
  } catch (error) { report.failure = { name: error.name, message: error.message, stack: error.stack }; throw error;
  } finally {
    await browser.close();
    report.cleanup = { browserConnected: browser.isConnected() };
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
