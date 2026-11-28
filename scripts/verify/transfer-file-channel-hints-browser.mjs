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

function observeChannelReads() {
  window.__channelCounts = { reads: 0, opens: 0, changes: [] };
  for (const method of ['slice', 'arrayBuffer']) {
    const original = File.prototype[method];
    File.prototype[method] = function(...args) { window.__channelCounts.reads++; return Reflect.apply(original, this, args); };
  }
}
async function channelSnapshot(page) {
  return page.evaluate(() => {
    const owner = window.__channelOwner(), probe = window.__downloadProbe;
    return { selfId: owner.view.selfId, sources: Array.from(owner.fileSources.keys(), id => owner.fileSender?.get(id)),
      received: owner.fileReceiver?.records() ?? [], bindings: Array.from(owner.incomingSources.values(), item => item.snapshot),
      rows: (owner.view.messages ?? []).filter(m => m.file).map(({ id, file }) => ({ id, file })),
      activeCount: owner.fileReceiver?.activeCount ?? 0, fileActivity: owner.fileActivity.size, requestActivity: owner.requestActivity.size,
      reservedBytes: window.__channelResources.resources.usedBytes, protecting: probe.beforeUnload.size,
      ...window.__channelCounts, frames: probe.frames, downloads: probe.downloads, binaryBytes: probe.binaryBytes,
      transfers: probe.transfers, clicks: probe.clicks, pickerCalls: probe.pickerCalls,
      fault: { calls: window.__channelHintProbe.calls, failedFrame: window.__channelHintProbe.failedFrame,
        diagnostics: window.__channelHintProbe.diagnostics } };
  });
}
const contentFrames = state => state.frames.filter(frame => ['file-source-request', 'file-offer', 'file-accept', 'file-delivered'].includes(frame.type));
async function messageRow(page, id) {
  return page.locator('[data-message-id="' + await page.evaluate(id => CSS.escape(id), id) + '"]');
}
async function waitChannelIdle(page) {
  await page.waitForFunction(() => {
    const owner = window.__channelOwner();
    return !owner.fileReceiver.activeCount && !owner.fileActivity.size && !owner.requestActivity.size
      && !window.__downloadProbe.beforeUnload.size;
  });
}

// Exercise the actual controller/RTC/session graph. Only platform boundaries
// are injected; capability callbacks and UI view models are never fabricated.
export async function verifyFileChannelHintsBrowser({ base, signed, out }) {
  out = path.join(out, 'file-channel-hints');
  await mkdir(out, { recursive: true });
  const pageSource = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = pageSource.match(/<script>([\s\S]*?)<\/script>/)[1]
    + '\nimport { fileResources, FILE_PAGE_PAYLOAD_BYTES_MAX } from "../lib/transfer/file-resources"; window.__channelResources = { resources: fileResources, maxBytes: FILE_PAGE_PAYLOAD_BYTES_MAX };';
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true,
    plugins: [{ name: 'observe-channel-hints', setup(build) {
      build.onLoad({ filter: /(?:transfer-controller|file-download)\.ts$/ }, async args => {
        let contents = await readFile(args.path, 'utf8');
        const append = (anchor, observation) => {
          assert.equal(contents.split(anchor).length, 2, anchor);
          contents = contents.replace(anchor, anchor + observation);
        };
        if (args.path.endsWith('transfer-controller.ts')) {
          append('const notices = createComposerNotices(root);', '\nwindow.__channelOwner = () => ({ view, fileSender, fileReceiver, fileSources, incomingSources, fileActivity, requestActivity });');
          append('function receiveSourceChanged(snapshot: FileReceiverSnapshot): void {', '\nwindow.__channelCounts.changes.push({ ...snapshot, atMs: Date.now() });');
        } else append('export async function openFileDownload(suggestedName: string, sizeBytes: number, signal: AbortSignal): Promise<FileDownload> {', '\nwindow.__channelCounts.opens++;');
        return { loader: 'ts', contents };
      });
    } }],
  });
  const inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
    path: file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  const report = { startedAt: new Date().toISOString(), inputs, checks: [], states: [], pageErrors: [], screenshots: [],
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
          await context.addInitScript(observeChannelReads);
          await context.addInitScript(({ kind, role }) => {
            const probe = window.__channelHintProbe = { pcs: [], diagnostics: [], calls: 0, startedAtMs: Date.now() };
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
          const incoming = page.locator('[data-direction=receive][data-file-phase=available]');
          const id = await incoming.getAttribute('data-message-id');
          const promise = page.waitForEvent('download');
          await incoming.getByRole('button', { name: '接收文件', exact: true }).click();
          const target = await promise;
          assert.equal(await target.failure(), null);
          const actual = await readFile(await target.path());
          assert.deepEqual(actual, bytes);
          await page.waitForFunction(id => window.__channelOwner().view.messages.some(m => m.id === id && m.file?.phase === 'delivered'), id);
          await waitChannelIdle(page);
          const state = await channelSnapshot(page), file = state.rows.find(row => row.id === id).file;
          const record = state.received.find(item => item.source.sourceId === file.sourceId);
          assert.ok(record.intentId && record.request && record.transferId);
          assert.equal(record.writtenBytes, bytes.length); assert.equal(record.cleanup, 'complete');
          const offer = state.frames.find(f => f.type === 'file-offer' && f.transferId === record.transferId && f.direction === 'received');
          const request = state.frames.find(f => f.type === 'file-source-request' && f.requestId === record.request.requestId && f.direction === 'sent');
          assert.ok(offer && request);
          for (const key of ['sourceId', 'sourceGeneration', 'sourceSequence', 'name', 'sizeBytes', 'mediaType', 'requestId', 'requestGeneration', 'requestSequence'])
            assert.equal(offer[key], request[key], key);
          assert.equal(state.transfers[record.transferId].receivedBytes, bytes.length);
          assert.ok(state.clicks.at(-1).trusted && state.clicks.at(-1).active);
          assert.equal(state.pickerCalls, 0);
          return { sizeBytes: actual.length, sha256: createHash('sha256').update(actual).digest('hex'), record, offer, request };
        };
        const sendFile = async (name, destinations = pages.slice(1)) => {
          await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
          await source.getByRole('button', { name: '发送', exact: true }).click();
          for (const page of destinations) await page.locator('[data-direction=receive][data-file-phase=available]').waitFor();
          await source.waitForFunction(() => Array.from(window.__channelOwner().fileSources.keys())
            .every(id => window.__channelOwner().fileSender.get(id).targets.every(t => t.notification === 'notified')));
        };
        if (!early) {
          for (const page of pages) await page.waitForFunction(() => window.__downloadProbe.frames.some(frame => frame.type === 'file-hello' && frame.direction === 'received'));
          await sendFile('already-delivered.bin');
          const delivered = [];
          for (const page of pages.slice(1)) delivered.push(await download(page));
          await source.waitForFunction(() => document.querySelector('[data-direction=send]')?.dataset.filePhase === 'delivered');
          previous = await source.locator('[data-direction=send]').getAttribute('data-message-id');
          report.checks.push({ kind, deliveredBeforeFailure: delivered });
          const beforeNotification = await Promise.all(pages.map(channelSnapshot));
          await sendFile('unselected-directory.bin');
          row = receiver.locator('[data-direction=receive][data-file-phase=available]');
          row = await messageRow(receiver, await row.getAttribute('data-message-id'));
          outgoing = source.locator('[data-direction=send]').last();
          const unselected = await Promise.all(pages.map(channelSnapshot));
          report.states.push({ kind, beforeNotification, unselected });
          for (const [index, state] of unselected.entries()) {
            const before = beforeNotification[index];
            assert.equal(state.reads, before.reads); assert.equal(state.opens, before.opens);
            assert.equal(state.binaryBytes, before.binaryBytes); assert.equal(state.downloads.length, before.downloads.length);
            assert.equal(contentFrames(state).length, contentFrames(before).length);
            assert.equal(state.reservedBytes, before.reservedBytes); assert.equal(state.protecting, 0);
            assert.equal(state.activeCount, 0); assert.equal(state.fileActivity, 0); assert.equal(state.requestActivity, 0);
            if (index) {
              const item = state.received.at(-1);
              assert.equal(item.state, 'idle'); assert.equal(item.cleanup, 'none'); assert.equal(item.available, true);
              assert.equal(item.intentId, undefined); assert.equal(item.request, undefined); assert.equal(item.transferId, undefined);
            }
          }
          if (good) report.checks.push({ kind, independentTargetDelivery: await download(good) });
          await receiver.evaluate(kind => {
            const probe = window.__channelHintProbe;
            const add = window.__downloadProbe.frames.filter(frame => frame.type === 'file-source-add' && frame.direction === 'received').at(-1);
            const channel = window.__downloadProbe.channels[add.channelId];
            probe.calls++;
            if (kind === 'invalid-frame') channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ version: 5, type: 'private-invalid-frame' }) }));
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
              // A duplicate native catalog add requires a fresh real ACK. The
              // ACK send throws before any user selection/content owner exists.
              probe.failedFrame = 'file-source-ack';
            }
          }, kind);
          if (kind === 'channel-unavailable') await source.evaluate(() => {
            const add = window.__downloadProbe.frames.filter(f => f.type === 'file-source-add' && f.direction === 'sent').at(-1);
            const { channelId, direction, trusted, atMs, ...frame } = add;
            window.__downloadProbe.channels[channelId].send(JSON.stringify(frame));
          });
        }
        report.stage = kind + ':stopped';
        await receiver.waitForFunction(() => window.__downloadProbe.channels.some(item => item.label === 'transfer-file-v1' && item.readyState === 'closed'));
        await waitChannelIdle(receiver);
        const actual = await receiver.locator('[data-compose-notice]').textContent();
        const diagnostics = await receiver.evaluate(() => window.__channelHintProbe.diagnostics);
        report.checks.push({ kind, hint, actual, diagnostics });
        assert.ok(actual.includes(hint), JSON.stringify({ kind, actual, hint }));
        assert.deepEqual(diagnostics, [{ reason: kind }]);
        if (kind === 'handshake-timeout') assert.ok(await source.evaluate(() => Date.now()
          - window.__downloadProbe.frames.find(f => f.type === 'file-hello' && f.direction === 'sent').atMs >= 9500));
        assert.doesNotMatch(JSON.stringify(diagnostics), /private|message|cause|memberId|generation/);
        assert.ok(await (['version-mismatch', 'handshake-timeout'].includes(kind) ? source : receiver)
          .evaluate(() => window.__channelHintProbe.calls > 0));
        if (early) {
          const states = await Promise.all(pages.map(channelSnapshot));
          report.states.push({ kind, stopped: states });
          for (const state of states) {
            assert.equal(state.reads, 0); assert.equal(state.opens, 0); assert.equal(state.binaryBytes, 0);
            assert.equal(state.downloads.length, 0); assert.equal(contentFrames(state).length, 0);
            assert.equal(state.activeCount, 0); assert.equal(state.protecting, 0);
          }
        }
        if (!early) {
          await source.waitForFunction(() => window.__downloadProbe.channelFailures.some(d => d.reason === 'channel-closed'));
          const stopped = report.states.at(-1).stopped = await Promise.all(pages.map(channelSnapshot));
          const before = report.states.at(-1).unselected[1], after = stopped[1];
          assert.equal(after.reads, before.reads); assert.equal(after.opens, before.opens);
          assert.equal(after.binaryBytes, before.binaryBytes); assert.equal(after.downloads.length, before.downloads.length);
          assert.equal(contentFrames(after).length, contentFrames(before).length);
          assert.equal(after.reservedBytes, before.reservedBytes - 32768);
          const oldSource = before.received.at(-1), unavailable = after.bindings.find(b => b.source.sourceId === oldSource.source.sourceId);
          assert.deepEqual(unavailable.source, oldSource.source); assert.equal(unavailable.state, 'idle');
          assert.equal(unavailable.available, false); assert.equal(unavailable.channelReason, kind);
          assert.equal(unavailable.cleanup, 'none'); assert.equal(unavailable.intentId, undefined);
          assert.equal(unavailable.request, undefined); assert.equal(unavailable.transferId, undefined);
          assert.equal(await row.getByRole('button', { name: '接收文件', exact: true }).count(), 0);
          assert.ok(stopped[0].reads > 0);
          if (good) {
            assert.equal(stopped[2].reservedBytes, report.states.at(-1).unselected[2].reservedBytes);
            assert.equal(stopped[2].received.at(-1).state, 'delivered');
          }
          await source.waitForFunction(() => window.__downloadProbe.beforeUnload.size === 0);
          assert.equal(await row.getAttribute('data-file-phase'), 'unavailable');
          assert.ok((await row.locator('[data-file-hint]').textContent()).includes(hint));
          await outgoing.locator('summary').click();
          const targets = await outgoing.locator('.transfer-receiver').evaluateAll(items => items.map(item => ({
            status: item.querySelector('.transfer-meta').textContent, hint: item.querySelector('[data-receiver-hint]')?.textContent,
          })));
          report.checks.push({ kind, targets });
          assert.ok(targets.some(target => target.hint?.includes('文件连接已关闭')));
          if (good) assert.ok(targets.some(target => target.status === '已交给对方浏览器' && target.hint === ''));
          const old = await messageRow(source, previous);
          assert.equal(await old.getAttribute('data-file-phase'), 'delivered');
          assert.equal(await old.locator('[data-file-hint]').textContent(), '');
          assert.ok((await old.locator('[data-receiver-hint]').allTextContents()).every(text => text === ''));
          if (good) {
            for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
              await source.setViewportSize({ width, height: 1000 });
              await source.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
              await outgoing.scrollIntoViewIfNeeded();
              const file = `channel-targets-${theme}-${width}.png`;
              await source.screenshot({ path: path.join(out, file) });
              const bounds = await outgoing.evaluate(row => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth, row: row.getBoundingClientRect().toJSON() }));
              assert.ok(bounds.scroll <= bounds.viewport, JSON.stringify(bounds));
              assert.ok(bounds.row.top >= 0 && bounds.row.bottom <= 1000, JSON.stringify(bounds));
              report.screenshots.push({ file, theme, width, bounds });
            }
            // Native details is operable by keyboard and touch, without hover.
            await outgoing.locator('summary').focus(); await source.keyboard.press('Enter');
            assert.equal(await outgoing.locator('details').getAttribute('open'), null);
            await source.keyboard.press('Enter'); assert.notEqual(await outgoing.locator('details').getAttribute('open'), null);
            await outgoing.locator('summary').tap(); assert.equal(await outgoing.locator('details').getAttribute('open'), null);
            await outgoing.locator('summary').tap(); assert.notEqual(await outgoing.locator('details').getAttribute('open'), null);
            for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
              await receiver.setViewportSize({ width, height: 1000 });
              await receiver.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
              await row.scrollIntoViewIfNeeded();
              const file = `channel-receive-${theme}-${width}.png`;
              await receiver.screenshot({ path: path.join(out, file) });
              const bounds = await row.evaluate(row => ({ viewport: innerWidth, scroll: document.documentElement.scrollWidth, row: row.getBoundingClientRect().toJSON() }));
              assert.ok(bounds.scroll <= bounds.viewport, JSON.stringify(bounds));
              assert.ok(bounds.row.top >= 0 && bounds.row.bottom <= 1000, JSON.stringify(bounds));
              report.screenshots.push({ file, theme, width, bounds });
            }
            report.checks.push({ kind, detailsKeyboardAndEmulatedTouch: true });
          }
        }
        for (const [index, page] of [source, receiver].entries()) {
          const target = [receiver, source][index];
          const text = 'channel-text-survives-' + kind + '-' + index;
          await page.getByLabel('输入消息', { exact: true }).fill(text);
          await page.getByRole('button', { name: '发送', exact: true }).click();
          await target.getByText(text, { exact: true }).waitFor();
          await page.waitForFunction(text => window.__channelOwner().view.messages.some(m => m.text === text
            && m.textReceipt?.recipients.length && m.textReceipt.recipients.every(t => t.status === 'confirmed')), text);
          const beforeRead = await page.evaluate(text => window.__channelOwner().view.messages.find(m => m.text === text).textReceipt, text);
          assert.ok(beforeRead.recipients.every(t => t.readStatus === 'unread'));
          await target.bringToFront(); await target.mouse.move(30, 50); await target.mouse.move(80, 90);
          const targetId = (await channelSnapshot(target)).selfId;
          await page.waitForFunction(({ text, targetId }) => window.__channelOwner().view.messages.find(m => m.text === text)
            ?.textReceipt.recipients.some(t => t.memberId === targetId && t.readStatus === 'read'), { text, targetId });
          const afterRead = await page.evaluate(text => window.__channelOwner().view.messages.find(m => m.text === text).textReceipt, text);
          assert.equal(afterRead.id, beforeRead.id);
          report.checks.push({ kind, text, beforeRead, afterRead, bidirectionalTextAcknowledged: true });
        }
        await receiver.evaluate(() => window.__channelReservation?.release());
        for (const page of pages) await exitTransferRoom(page);
        for (const page of pages) assert.equal((await channelSnapshot(page)).reservedBytes, 0);
        // A new room mount must not reuse the old warning or stopped owner.
        if (!early) {
          await source.getByRole('button', { name: '创建房间', exact: true }).click();
          await source.waitForSelector('#transfer-app[data-screen=chat]');
          await receiver.getByLabel('房间码', { exact: true }).fill(await readTransferRoomCode(source));
          for (const page of [source, receiver]) await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'connected');
          await source.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'new-room.bin', mimeType: 'application/octet-stream', buffer: bytes });
          await source.getByRole('button', { name: '发送', exact: true }).click();
          await receiver.locator('[data-direction=receive][data-file-phase=available]').waitFor();
          const recovered = await download(receiver);
          assert.doesNotMatch(await receiver.locator('[data-compose-notice]').textContent(), /文件连接|版本不一致/);
          report.checks.push({ kind, recovered });
          // Selected-content and waiting-request interruption are exercised
          // separately from this unselected-directory suite (2.4 S078).
          await exitTransferRoom(source);
          await receiver.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.connection === 'joined');
          const afterDeparture = await receiver.locator('[data-compose-notice]').textContent();
          assert.doesNotMatch(afterDeparture, /文件连接|版本不一致/);
          report.checks.push({ kind, departedCapabilityCleared: true, afterDeparture });
          await exitTransferRoom(receiver);
        }
        console.log('PASS channel-hint-' + kind);
      } catch (error) {
        report.failedStates = await Promise.all(pages.map(page => channelSnapshot(page).catch(() => null)));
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
