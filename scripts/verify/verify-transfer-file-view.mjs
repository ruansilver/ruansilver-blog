import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, resolve, relative, join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const output = resolve(`output/s015-file-view/run-${process.pid}`);
const dist = resolve('dist');
const baseline = process.argv.includes('--baseline');
const report = { method: 'isolated production view/controller in real Chrome; controlled room/RTC boundary, no native transport, picker or saved file',
  baseline, checks: [], failures: [], screenshots: [], fileActions: [], controllerProgress: [], pageErrors: [], resources: {} };
const bundle = await build({ stdin: { contents: `export { mountTransferPage } from './src/lib/transfer/transfer-controller.ts';
export { renderMessages, updateRoomMembers, formatFileSize${baseline ? '' : ', updateFileMessage'} } from './src/lib/transfer/transfer-view.ts';`,
  resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
// Keep the real controller, view, draft and request/dispatch owner. Only the
// external room/RTC boundary and monotonic clock are controlled for these
// presentation observations; this is not native RTC or download evidence.
const controllerBundle = baseline ? null : await build({ stdin: { contents:
  `export { mountTransferPage } from './src/lib/transfer/transfer-controller.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'browser', plugins: [{ name: 'progress-controller-observation', setup(builder) {
    builder.onResolve({ filter: /^\.\/(room-session|rtc-session|transfer-view|file-progress)$/ }, (args) =>
      args.importer.endsWith('/transfer-controller.ts') ? { path: args.path.slice(2), namespace: 'progress-fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'progress-fixture' }, ({ path }) => {
      if (path === 'room-session') return { loader: 'js', contents: `
        export function readResumableRoomCode() { return null; }
        export function createRoomSession(callbacks) { window.__progressRoom = callbacks;
          return { dispose() {}, sendSignal() { return true; } }; }` };
      if (path === 'rtc-session') return { loader: 'js', contents: `
        export function createRtcSession(selfId, signal, callbacks) {
          const transfers = new Map();
          const files = { ready: () => true, generations: () => ({ local: 'fixture-local', remote: 'fixture-remote' }),
            cancel: () => Promise.resolve(),
            offer(memberId, file, identity) {
              const event = { ...identity, memberId, transferId: crypto.randomUUID(), direction: 'send', state: 'offered',
                name: file.name, sizeBytes: file.size, mediaType: file.type, writtenBytes: 0, sourceGeneration: 'fixture-local' };
              transfers.set(memberId, event); callbacks.file(event); return event.transferId;
            } };
          window.__progressRtc = { callbacks, transfers, emit(memberId, state, writtenBytes) {
            const previous = transfers.get(memberId); const event = { ...previous, state, writtenBytes };
            transfers.set(memberId, event); callbacks.file(event);
          } };
          return { files, members() {}, receive() {}, signalFailed() {}, signalingRestored() {}, dispose: () => Promise.resolve() };
        }` };
      const source = JSON.stringify(resolve(`src/lib/transfer/${path}.ts`));
      if (path === 'file-progress') return { loader: 'js', resolveDir: process.cwd(), contents: `
        import { sampleFileProgress as sample } from ${source};
        export function sampleFileProgress(...args) { window.__progressSampleCalls++; return sample(...args); }` };
      return { loader: 'js', resolveDir: process.cwd(), contents: `
        export * from ${source};
        import { renderMessages as render } from ${source};
        export function renderMessages(root, view) { window.__progressView = view; return render(root, view); }` };
    });
  } }] });
let browser;
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/fixture-module.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(bundle.outputFiles[0].text); return; }
    if (path === '/progress-controller.js' && controllerBundle) { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(controllerBundle.outputFiles[0].text); return; }
    const file = resolve(dist, '.' + (path.endsWith('/') ? path + 'index.html' : path));
    if (relative(dist, file).startsWith('..')) throw new Error();
    res.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' }); res.end(await readFile(file));
  } catch { res.writeHead(404); res.end(); }
});
async function check(id, run) {
  try { await run(); report.checks.push(id); console.log('PASS ' + id); }
  catch (error) { report.failures.push({ stage: id, name: error.name, message: error.message, stack: error.stack }); console.log('FAIL ' + id + ' ' + error.name); }
}
try {
  await mkdir(output, { recursive: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  report.resources.port = server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    window.__forbidden = 0;
    const forbid = () => { window.__forbidden++; throw new DOMException('Forbidden in view test', 'NotSupportedError'); };
    window.showSaveFilePicker = forbid;
    File.prototype.arrayBuffer = forbid;
    URL.createObjectURL = forbid;
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push({ name: error.name }));
  await page.goto(`http://127.0.0.1:${server.address().port}/transfer/`);
  await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.controllerReady === 'true');
  await page.evaluate(async () => {
    document.dispatchEvent(new Event('astro:before-swap'));
    window.api = await import('/fixture-module.js');
    window.reset = (messages) => {
      window.cleanup?.();
      window.root = document.querySelector('#transfer-app');
      window.chat = { screen: 'chat', roomCode: '000001', selfId: 'self', connection: 'connected',
        members: [{ id: 'self', name: 'A', connection: 'connected' }, { id: 'peer', name: 'B', connection: 'connected' }], messages };
      window.cleanup = window.api.mountTransferPage(window.root, window.chat);
    };
    window.fileMessage = (id = 'file-1', file = {}) => ({ id, senderId: 'peer', senderName: 'B',
      file: { name: 'sample.bin', size: 1000, progress: 10, phase: 'transferring',
        receivers: [{ id: 'peer', name: 'B', progress: 10, complete: false }], ...file } });
  });
  await check('stable-rows-on-progress-and-text', async () => {
    assert.equal(await page.evaluate(() => {
      reset([fileMessage()]);
      const row = root.querySelector('[data-message-id]');
      const refs = [row, row.querySelector('[data-file-content]'), row.querySelector('details'), row.querySelector('summary'), row.querySelector('[data-action="cancel-file"]'), row.querySelector('progress')];
      refs[2].open = true; refs[4].focus();
      chat.messages[0].file.progress = 90;
      chat.messages[0].file.receivers[0].progress = 90;
      api.renderMessages(root, chat);
      chat.messages.push({ id: 'text-1', senderId: 'peer', senderName: 'B', text: 'fixture' });
      api.renderMessages(root, chat);
      const next = root.querySelector('[data-message-id]');
      return refs.every((node) => node.isConnected) && next === row && refs[2].open && document.activeElement === refs[4]
        && next.querySelector('progress') === refs[5] && refs[5].value === 90;
    }), true);
  });
  await check('close-removes-model-and-stays-closed', async () => {
    await page.evaluate(() => reset([fileMessage('file-1', { phase: 'delivered' })]));
    await page.locator('[data-action="close-file"]').click();
    assert.equal(await page.evaluate(() => { api.renderMessages(root, chat); return chat.messages.length === 0 && !root.querySelector('[data-message-id]'); }), true);
    await page.evaluate(() => { const message = fileMessage('combined', { phase: 'delivered' }); message.text = 'fixture'; reset([message]); });
    await page.locator('[data-action="close-file"]').click();
    assert.equal(await page.evaluate(() => { api.renderMessages(root, chat); return chat.messages.length === 1 && !chat.messages[0].file && Boolean(root.querySelector('.transfer-message-text')) && !root.querySelector('[data-file-content]'); }), true);
  });
  if (!baseline) {
    await check('all-states-zero-byte-and-confirmation', async () => {
      assert.equal(await page.evaluate(() => {
        const phases = ['waiting', 'offered', 'opening', 'transferring', 'waiting-delivered', 'delivering', 'delivered', 'rejected', 'cancelled', 'failed'];
        reset([fileMessage()]);
        const row = root.querySelector('[data-message-id]');
        for (const phase of phases) {
          Object.assign(chat.messages[0].file, { phase, size: 0, progress: NaN, direction: 'receive', transferId: 'transfer-1', memberId: 'peer' });
          api.updateFileMessage(root, chat.messages[0]);
          const text = row.querySelector('[data-file-status]').textContent;
          if ((phase === 'delivered' ? text !== '' || !row.querySelector('[data-file-status]').hidden : !text)
            || /NaN|Infinity/.test(row.textContent) || row.dataset.filePhase !== phase) return false;
          if ((phase === 'waiting-delivered' || phase === 'delivering' || phase === 'transferring') && /已完成|已保存$/.test(text)) return false;
        }
        return row.dataset.transferId === 'transfer-1' && row.dataset.memberId === 'peer' && row.dataset.direction === 'receive';
      }), true);
    });
    await check('partial-delivered-retains-target-identity-with-empty-success-text', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('mixed', { phase: 'failed', direction: 'send', retryable: true, receivers: [
          { id: 'delivered', name: '同名', phase: 'delivered', progress: 100, complete: true },
          { id: 'failed', name: '同名', phase: 'failed', progress: 30, complete: false },
        ] })]);
        const row = root.querySelector('[data-message-id]'), delivered = row.querySelector('[data-receiver-id=delivered]');
        return row.querySelector('summary').textContent === '接收详情' && delivered.querySelector('.transfer-meta').textContent === ''
          && delivered.querySelector('progress').value === 100
          && row.querySelector('[data-receiver-id=failed] .transfer-meta').textContent === '传输失败'
          && !/已保存|已完成/.test(row.textContent);
      }), true);
    });
    await check('file-type-full-name-real-bytes-speed-and-phase-visibility', async () => {
      const observation = await page.evaluate(() => {
        const name = '项目原始资料与最终交付版本'.repeat(8) + '.pdf';
        reset([fileMessage('metrics', { name, size: 8192, totalBytes: 16384, writtenBytes: 4096,
          mediaType: 'application/pdf', speedBytesPerSecond: 2048, path: 'relay', receivers: [] })]);
        const message = chat.messages[0], row = root.querySelector('[data-message-id]');
        const filename = row.querySelector('[data-file-name]');
        const icon = row.querySelector('[data-file-icon]');
        const bytes = row.querySelector('[data-file-bytes]');
        const speed = row.querySelector('[data-file-speed]');
        const path = row.querySelector('[data-file-path]');
        const before = { name: filename.getAttribute('aria-label'), title: filename.title,
          accessibleText: filename.textContent,
          type: icon.dataset.fileType, hasSvg: Boolean(icon.querySelector('svg path')),
          byteText: bytes.textContent, expectedBytes: '合计 ' + api.formatFileSize(4096) + ' / ' + api.formatFileSize(16384),
          speedVisible: !speed.hidden && speed.textContent.endsWith('/s'), path: path.textContent };
        const phases = ['waiting', 'offered', 'opening', 'waiting-delivered', 'delivering', 'delivered', 'failed', 'cancelled'];
        const hidden = phases.every((phase) => {
          message.file.phase = phase; api.updateFileMessage(root, message);
          return row.querySelector('[data-file-speed]').hidden;
        });
        return { name, before, hidden, sameNodes: filename === row.querySelector('[data-file-name]')
          && bytes === row.querySelector('[data-file-bytes]') && path === row.querySelector('[data-file-path]') };
      });
      assert.equal(observation.before.name, observation.name);
      assert.equal(observation.before.title, observation.name);
      assert.equal(observation.before.accessibleText, observation.name);
      assert.ok(observation.before.type && observation.before.hasSvg);
      assert.equal(observation.before.byteText, observation.before.expectedBytes);
      assert.equal(observation.before.speedVisible, true);
      assert.equal(observation.before.path, '中继');
      assert.equal(observation.hidden && observation.sameNodes, true);
    });
    await check('receiver-byte-speed-and-path-differences-update-in-place', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('targets', { direction: 'send', path: 'mixed', size: 8192, receivers: [
          { id: 'a', name: '同名 · aaaa', transferId: 'a-first', phase: 'transferring', progress: 50,
            writtenBytes: 4096, speedBytesPerSecond: 2048, path: 'direct', complete: false },
          { id: 'b', name: '同名 · bbbb', transferId: 'b-first', phase: 'waiting-delivered', progress: 100,
            writtenBytes: 8192, speedBytesPerSecond: 4096, path: 'relay', complete: false },
        ] })]);
        const message = chat.messages[0], row = root.querySelector('[data-message-id]');
        const details = row.querySelector('details'); details.open = true;
        const a = row.querySelector('[data-receiver-id="a"]'), b = row.querySelector('[data-receiver-id="b"]');
        if (!a.querySelector('[data-receiver-bytes]').textContent.includes(api.formatFileSize(4096))
          || !b.querySelector('[data-receiver-bytes]').textContent.includes(api.formatFileSize(8192))
          || a.querySelector('[data-receiver-speed]').hidden || !b.querySelector('[data-receiver-speed]').hidden
          || a.querySelector('[data-receiver-path]').textContent !== '直连'
          || b.querySelector('[data-receiver-path]').textContent !== '中继') return false;
        message.file.receivers[0].path = 'unknown';
        message.file.receivers[0].writtenBytes = 5120;
        message.file.receivers.reverse(); api.updateFileMessage(root, message);
        return details.open && a === row.querySelector('[data-receiver-id="a"]')
          && b === row.querySelector('[data-receiver-id="b"]')
          && a.querySelector('[data-receiver-path]').textContent === '路径未知'
          && a.querySelector('[data-receiver-bytes]').textContent.includes(api.formatFileSize(5120));
      }), true);
    });
    await check('offer-has-no-picker-warning-or-active-transfer-hint', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('file-1', { phase: 'offered', direction: 'receive' })]);
        const row = root.querySelector('[data-message-id]');
        const visible = (action) => !row.querySelector(`[data-action="${action}"]`).hidden;
        if (!visible('accept-file') || !visible('reject-file') || row.textContent.includes('选择已有文件会立即清空它')
          || row.textContent.includes('传输中请保持此页面')) return false;
        Object.assign(chat.messages[0].file, { phase: 'failed', retryable: true }); api.updateFileMessage(root, chat.messages[0]);
        if (visible('retry-file') || visible('accept-file')) return false;
        chat.messages[0].file.direction = 'send'; api.updateFileMessage(root, chat.messages[0]);
        if (!visible('retry-file')) return false;
        chat.messages[0].file.cleanup = 'pending'; api.updateFileMessage(root, chat.messages[0]);
        if (!row.querySelector('[data-action="retry-file"]').disabled) return false;
        chat.messages[0].file.cleanup = 'failed'; api.updateFileMessage(root, chat.messages[0]);
        return row.textContent.includes('清理失败') && row.querySelector('[data-action="retry-file"]').disabled;
      }), true);
    });
    await check('receive-actions-follow-terminal-state-admission-and-cleanup', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('receive', { phase: 'delivered', direction: 'receive', receivers: [] })]);
        const message = chat.messages[0], row = root.querySelector('[data-message-id]');
        const action = (name) => row.querySelector(`[data-action="${name}"]`);
        const available = (name) => !action(name).hidden && !action(name).disabled;
        const update = (values) => { Object.assign(message.file, values); api.updateFileMessage(root, message); };
        for (const phase of ['delivered', 'failed', 'rejected', 'cancelled']) {
          update({ phase, requestable: true, cleanup: undefined, requestHint: undefined });
          if (available('redownload-file') !== (phase === 'delivered')
            || available('retry-file') !== (phase !== 'delivered')
            || available('accept-file') || available('reject-file') || available('cancel-file') || !available('close-file')) return false;
          update({ requestable: false });
          if (!action('redownload-file').hidden || !action('retry-file').hidden) return false;
          for (const cleanup of ['pending', 'failed']) {
            update({ requestable: true, cleanup });
            if (available('redownload-file') || available('retry-file') || !available('close-file')) return false;
          }
        }
        for (const phase of ['waiting', 'offered', 'opening', 'transferring', 'waiting-delivered', 'delivering']) {
          update({ phase, requestable: true, cleanup: undefined });
          if (!action('redownload-file').hidden || !action('retry-file').hidden) return false;
        }
        update({ phase: 'delivered', requestable: false, requestHint: '原发送者不在当前房间，请原发送者重新发送' });
        return row.querySelector('[data-file-hint]').textContent.includes('请原发送者重新发送')
          && !available('redownload-file') && !available('retry-file');
      }), true);
    });
    await check('receive-actions-retain-focus-and-44px-targets', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('receive', { phase: 'delivered', direction: 'receive', receivers: [] })]);
        const message = chat.messages[0], row = root.querySelector('[data-message-id]');
        const action = (name) => row.querySelector(`[data-action="${name}"]`);
        const update = (values) => { Object.assign(message.file, values); api.updateFileMessage(root, message); };
        const meetsTarget = (button) => { const rect = button.getBoundingClientRect(); return rect.width >= 44 && rect.height >= 44; };
        update({ requestable: true, requestHint: undefined });
        const redownload = action('redownload-file'); redownload.focus();
        update({ progress: 100 });
        if (document.activeElement !== redownload || !meetsTarget(redownload)) return false;
        update({ phase: 'waiting', requestable: false });
        const cancel = action('cancel-file');
        if (document.activeElement !== cancel || !meetsTarget(cancel)) return false;
        update({ phase: 'failed', requestable: true });
        const retry = action('retry-file');
        if (document.activeElement !== retry || !meetsTarget(retry)) return false;
        update({ saveWarning: '请检查下载设置后重试' });
        if (document.activeElement !== retry) return false;
        update({ requestable: false });
        return document.activeElement === action('close-file') && row === root.querySelector('[data-message-id]');
      }), true);
    });
    await check('native-commit-warning-is-not-part-of-download-view', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('file-1', { phase: 'cancelled', direction: 'receive', committed: false })]);
        const row = root.querySelector('[data-message-id]');
        chat.messages[0].file.committed = true; api.updateFileMessage(root, chat.messages[0]);
        return row.dataset.filePhase === 'cancelled' && row.querySelector('[data-file-status]').textContent === '已取消'
          && !row.querySelector('[data-file-hint]').textContent.includes('已提交到所选文件');
      }), true);
    });
    await check('terminal-cleanup-still-allows-model-close', async () => {
      for (const cleanup of ['pending', 'failed']) {
        await page.evaluate((cleanup) => reset([fileMessage('file-1', { phase: 'failed', direction: 'send', retryable: true, cleanup })]), cleanup);
        await page.locator('[data-action="close-file"]').click();
        assert.equal(await page.evaluate(() => { api.renderMessages(root, chat); return !chat.messages.length && !root.querySelector('[data-message-id]'); }), true);
      }
    });
    await check('same-name-receiver-identity-and-removal', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('one'), fileMessage('two')]);
        const one = root.querySelector('[data-message-id="one"]'), two = root.querySelector('[data-message-id="two"]');
        const details = one.querySelector('details'), summary = details.querySelector('summary'); details.open = true;
        chat.messages[0].file.receivers.push({ id: 'other', name: 'B', progress: 1, complete: false }); api.updateFileMessage(root, chat.messages[0]);
        const receiver = details.querySelector('[data-receiver-id="peer"]');
        chat.messages[0].file.receivers.reverse(); api.updateFileMessage(root, chat.messages[0]);
        if (receiver !== details.querySelector('[data-receiver-id="peer"]') || details.querySelector('summary') !== summary) return false;
        chat.messages.splice(1, 1); api.renderMessages(root, chat);
        return one.isConnected && !two.isConnected && details.open && root.querySelectorAll('[data-message-id]').length === 1;
      }), true);
    });
    await check('focus-moves-when-current-action-expires', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage()]);
        root.querySelector('[data-action="cancel-file"]').focus();
        chat.messages[0].file.phase = 'delivered'; api.updateFileMessage(root, chat.messages[0]);
        return document.activeElement === root.querySelector('[data-action="close-file"]');
      }), true);
    });
    await check('waiting-has-only-cancel-and-preserves-focused-action', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('waiting', { phase: 'waiting', direction: 'receive', transferId: undefined,
          requestId: 'request-1', requestSequence: 1, requestGeneration: 'generation-1', receivers: [] })]);
        const row = root.querySelector('[data-message-id]'), cancel = row.querySelector('[data-action="cancel-file"]');
        cancel.focus();
        if (row.dataset.transferId || row.querySelector('[data-file-status]').textContent !== '等待原发送者响应'
          || cancel.hidden || cancel.disabled || row.querySelector('[data-action="close-file"]').hidden === false
          || !row.querySelector('[data-action="accept-file"]').hidden || !row.querySelector('[data-action="retry-file"]').hidden
          || !row.querySelector('[data-action="redownload-file"]').hidden) return false;
        chat.messages[0].file.phase = 'opening'; api.updateFileMessage(root, chat.messages[0]);
        if (document.activeElement !== cancel) return false;
        Object.assign(chat.messages[0].file, { phase: 'failed', cleanup: 'pending' }); api.updateFileMessage(root, chat.messages[0]);
        return document.activeElement === row.querySelector('[data-action="close-file"]')
          && !row.querySelector('[data-action="close-file"]').disabled;
      }), true);
    });
    await check('progress-has-no-child-list-mutations', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage()]);
        const row = root.querySelector('[data-message-id]');
        const observer = new MutationObserver(() => {}); observer.observe(row, { childList: true, subtree: true });
        for (let i = 11; i <= 100; i++) { chat.messages[0].file.progress = i; chat.messages[0].file.receivers[0].progress = i; api.updateFileMessage(root, chat.messages[0]); }
        const removedElements = observer.takeRecords().some((record) => [...record.removedNodes].some((node) => node.nodeType === Node.ELEMENT_NODE)); observer.disconnect();
        return !removedElements && row.querySelector('progress').value === 100 && row.dataset.filePhase === 'transferring';
      }), true);
    });
    await check('manual-scroll-draft-focus-and-latest', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage(), ...Array.from({ length: 40 }, (_, i) => ({ id: 't' + i, senderId: 'peer', senderName: 'B', text: 'fixture '.repeat(20) }))]);
        const stream = root.querySelector('[data-message-stream]'), input = root.querySelector('textarea');
        stream.scrollTop = 25; input.value = 'draft'; input.focus(); const scroll = stream.scrollTop;
        chat.messages[0].file.progress = 70; api.updateFileMessage(root, chat.messages[0]);
        chat.messages.push({ id: 'last', senderId: 'peer', senderName: 'B', text: 'fixture' }); api.renderMessages(root, chat);
        return scroll > 0 && Math.abs(stream.scrollTop - scroll) < 1 && input.value === 'draft' && document.activeElement === input
          && !root.querySelector('[data-action="latest"]').hidden;
      }), true);
    });
    await check('local-height-changes-preserve-bottom-or-manual-scroll', async () => {
      assert.equal(await page.evaluate(() => {
        const text = Array.from({ length: 40 }, (_, i) => ({ id: 't' + i, senderId: 'peer', senderName: 'B', text: 'fixture '.repeat(20) }));
        reset([...text, fileMessage('last', { phase: 'failed', direction: 'receive', receivers: [] })]);
        const stream = root.querySelector('[data-message-stream]'); stream.scrollTop = stream.scrollHeight;
        const last = chat.messages.at(-1); last.file.committed = true; api.updateFileMessage(root, last);
        if (stream.scrollHeight - stream.scrollTop - stream.clientHeight >= 2 || !root.querySelector('[data-action="latest"]').hidden) return false;
        stream.scrollTop = 25; const before = stream.scrollTop;
        last.file.cleanup = 'failed'; api.updateFileMessage(root, last);
        return Math.abs(stream.scrollTop - before) < 1 && !root.querySelector('[data-action="latest"]').hidden;
      }), true);
    });
    await check('text-is-literal-and-order-is-reconciled', async () => {
      assert.equal(await page.evaluate(() => {
        reset([fileMessage('one', { name: '<img src=x onerror=alert(1)>' }), fileMessage('two')]);
        const one = root.querySelector('[data-message-id="one"]');
        chat.messages.reverse(); api.renderMessages(root, chat);
        return !root.querySelector('[data-message-stream] img') && root.querySelector('[data-message-stream]').lastElementChild === one;
      }), true);
    });
    for (const theme of ['dark', 'light']) for (const width of [320, 390, 1440]) await check(`layout-${theme}-${width}`, async () => {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
        reset([fileMessage('download', { name: '再次下载.pdf', size: 2048, writtenBytes: 2048, mediaType: 'application/pdf',
            path: 'direct', phase: 'delivered', direction: 'receive', receivers: [] }),
          fileMessage('retry', { name: '接收重试.png', size: 4096, writtenBytes: 1536, mediaType: 'image/png',
            path: 'relay', phase: 'failed', direction: 'receive', receivers: [] }),
          fileMessage('waiting', { name: '等待源.bin', size: 8192, writtenBytes: 0, mediaType: 'application/octet-stream',
            path: 'unknown', phase: 'waiting', direction: 'receive', transferId: undefined, receivers: [] }),
          fileMessage('file-1', { name: '跨设备交付设计资料'.repeat(5) + '.pdf', mediaType: 'application/pdf',
            path: 'unknown', phase: 'offered', direction: 'receive' }),
          fileMessage('file-2', { name: '多接收端资料.zip', size: 8192, totalBytes: 16384, writtenBytes: 10240,
            mediaType: 'application/zip', path: 'mixed', speedBytesPerSecond: 4096,
            phase: 'transferring', direction: 'send', retryable: true,
            receivers: [
              { id: 'direct', name: '访客 · 0001', transferId: 'direct-attempt', phase: 'transferring',
                progress: 75, writtenBytes: 6144, speedBytesPerSecond: 3072, path: 'direct', complete: false },
              { id: 'relay', name: '访客 · 0002', transferId: 'relay-attempt', phase: 'transferring',
                progress: 50, writtenBytes: 4096, speedBytesPerSecond: 1024, path: 'relay', complete: false },
            ] })]);
        // This view-only mount has no request owner. Inject the confirmed
        // presentation input after mount's production admission refresh.
        for (const message of chat.messages.slice(0, 2)) {
          Object.assign(message.file, { requestable: true, requestHint: undefined }); api.updateFileMessage(root, message);
        }
        root.querySelector('[data-message-stream]').scrollTop = 0;
      }, theme);
      const path = join(output, `${theme}-${width}.png`);
      await page.screenshot({ path, animations: 'disabled' });
      const observation = await page.evaluate(() => {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        function color(value) {
          context.clearRect(0, 0, 1, 1); context.fillStyle = value; context.fillRect(0, 0, 1, 1);
          return [...context.getImageData(0, 0, 1, 1).data];
        }
        function over(front, back) {
          const alpha = front[3] / 255;
          return back.map((value, index) => front[index] * alpha + value * (1 - alpha));
        }
        function background(element) {
          return element ? over(color(getComputedStyle(element).backgroundColor), background(element.parentElement))
            : color(getComputedStyle(root).getPropertyValue('--bg')).slice(0, 3);
        }
        function luminance(rgb) {
          return rgb.map((byte) => { const n = byte / 255; return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4; })
            .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
        }
        function contrast(element, foreground = getComputedStyle(element).color, on = element) {
          const bg = background(on), a = luminance(bg), b = luminance(over(color(foreground), bg));
          return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
        }
        const targets = [['download', 'redownload-file'], ['retry', 'retry-file'], ['waiting', 'cancel-file']].map(([id, action]) => {
          const row = root.querySelector(`[data-message-id="${id}"]`);
          const button = row.querySelector(`[data-action="${action}"]`);
          const status = row.querySelector('[data-file-status]');
          const { width, height } = button.getBoundingClientRect();
          return { action, width, height, available: !button.hidden && !button.disabled, contrast: contrast(button),
            focusContrast: contrast(button, getComputedStyle(root).getPropertyValue('--transfer-accent'), button.parentElement),
            statusContrast: status.hidden ? null : contrast(status) };
        });
        const cards = [...root.querySelectorAll('[data-file-content]')].map((content) => {
          const identity = content.querySelector('.transfer-file-identity');
          const actions = content.querySelector('.transfer-file-actions');
          const meter = content.querySelector('progress');
          const name = content.querySelector('[data-file-name]');
          const start = name.querySelector('[data-file-name-start]');
          return { radius: getComputedStyle(content).borderRadius, progressHeight: getComputedStyle(meter).height,
            completeName: name.title === name.textContent && name.getAttribute('aria-label') === name.textContent,
            ellipsis: getComputedStyle(start).textOverflow === 'ellipsis' && getComputedStyle(name).whiteSpace === 'nowrap',
            actionOwnLine: actions.getBoundingClientRect().top >= identity.getBoundingClientRect().bottom - 1,
            height: content.getBoundingClientRect().height };
        });
        return { targets, cards, noOverflow: document.documentElement.scrollWidth <= innerWidth
          && [...root.querySelectorAll('[data-file-content]')].every((row) => row.scrollWidth <= row.clientWidth + 1) };
      });
      assert.equal(observation.noOverflow, true);
      assert.ok(observation.cards.every((card) => card.radius === '12px' && card.progressHeight === '4px'
        && card.completeName && card.ellipsis), JSON.stringify(observation.cards));
      if (width <= 640) assert.ok(observation.cards.every((card) => card.actionOwnLine), JSON.stringify(observation.cards));
      else assert.equal(observation.cards[0].height, 64);
      for (const target of observation.targets) {
        assert.ok(target.available && target.width >= 44 && target.height >= 44, JSON.stringify(target));
        assert.ok(target.contrast >= (target.action === 'cancel-file' ? 3 : 4.5) && target.focusContrast >= 3, JSON.stringify(target));
        assert.ok(target.statusContrast === null || target.statusContrast >= 4.5, JSON.stringify(target));
      }
      const composer = page.getByRole('textbox', { name: '输入消息' });
      await composer.fill('尚未发送');
      await page.locator('[data-file-input="file"]').setInputFiles({
        name: 'draft.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2, 3]),
      });
      const row = page.locator('[data-message-id="download"]');
      await row.getByRole('button', { name: '关闭文件' }).focus();
      await page.keyboard.press('Shift+Tab');
      assert.equal(await row.getByRole('button', { name: '再次下载文件' }).evaluate((button) =>
        button.matches(':focus-visible') && getComputedStyle(button).outlineWidth === '2px'
        && getComputedStyle(button).outlineStyle === 'solid'), true);
      observation.retained = await page.evaluate(() => {
        const input = root.querySelector('textarea'), draft = root.querySelector('[data-pending-files] li');
        const first = root.querySelector('[data-message-id="download"]');
        const adjacent = root.querySelector('[data-message-id="waiting"]');
        const message = chat.messages[0];
        for (const [phase, action] of [['waiting', 'cancel-file'], ['failed', 'retry-file'], ['delivered', 'redownload-file']]) {
          Object.assign(message.file, { phase, requestable: phase !== 'waiting' });
          api.updateFileMessage(root, message);
          if (document.activeElement?.dataset.action !== action) return false;
        }
        return { draftValue: input.value, draftVisible: Boolean(draft?.textContent.includes('draft.bin')),
          draftSame: draft === root.querySelector('[data-pending-files] li'),
          firstSame: first === root.querySelector('[data-message-id="download"]'),
          adjacentSame: adjacent === root.querySelector('[data-message-id="waiting"]') };
      });
      assert.equal(observation.retained.draftValue, '尚未发送', JSON.stringify(observation.retained));
      assert.equal(observation.retained.draftVisible && observation.retained.draftSame, true, JSON.stringify(observation.retained));
      assert.equal(observation.retained.firstSame && observation.retained.adjacentSame, true, JSON.stringify(observation.retained));
      report.screenshots.push({ path, theme, width }); report.fileActions.push({ theme, width, ...observation });
    });
    await check('controller-confirms-per-target-bytes-and-refreshes-path-without-sampling', async () => {
      const observation = await page.evaluate(async () => {
        cleanup();
        const api = await import('/progress-controller.js');
        const originalNow = Object.getOwnPropertyDescriptor(performance, 'now');
        window.__progressAt = 0; window.__progressSampleCalls = 0;
        Object.defineProperty(performance, 'now', { configurable: true, value: () => window.__progressAt });
        const snapshots = [];
        const snapshot = (label) => {
          const message = window.__progressView.messages.find(({ file }) => file?.direction === 'send');
          const entry = { label, file: structuredClone(message.file), sampleCalls: window.__progressSampleCalls };
          snapshots.push(entry); return entry;
        };
        try {
          window.cleanup = api.mountTransferPage(root);
          root.querySelector('[data-action="create"]').click();
          window.__progressRoom.joined({ roomCode: '000001', memberId: 'self', members: [
            { memberId: 'self', displayName: '我' }, { memberId: 'target-a', displayName: '同名' },
            { memberId: 'target-b', displayName: '同名' },
          ] });
          const { callbacks, emit } = window.__progressRtc;
          callbacks.states(new Map([['target-a', 'connected'], ['target-b', 'connected']]));
          callbacks.paths(new Map([['target-a', 'direct'], ['target-b', 'relay']]));
          for (const memberId of ['target-a', 'target-b']) callbacks.fileCapability({ memberId, ready: true });
          const data = new DataTransfer(); data.items.add(new File([new Uint8Array(8192)], '实际字节.bin', { type: 'application/octet-stream' }));
          const input = root.querySelector('[data-file-input="file"]'); input.files = data.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          root.querySelector('[data-action="send"]').click();
          window.__progressAt = 100;
          emit('target-a', 'transferring', 0); emit('target-b', 'transferring', 0);
          window.__progressAt = 600;
          emit('target-a', 'transferring', 2000); emit('target-b', 'transferring', 500);
          const active = snapshot('two-target-active');
          const row = root.querySelector('[data-direction="send"]');
          const details = row.querySelector('details'); details.open = true;
          const receiver = row.querySelector('[data-receiver-id="target-a"]');
          window.__progressAt = 5000;
          callbacks.paths(new Map([['target-a', 'relay'], ['target-b', 'direct']]));
          const paths = snapshot('paths-only');
          window.__progressAt = 6000;
          emit('target-a', 'transferring', 2000); emit('target-b', 'transferring', 500);
          const duplicate = snapshot('duplicate-ack');
          callbacks.states(new Map([['target-a', 'disconnected'], ['target-b', 'connected']]));
          const disconnected = snapshot('target-a-disconnected');
          const sameNodes = details.open && receiver === row.querySelector('[data-receiver-id="target-a"]')
            && row === root.querySelector('[data-direction="send"]');
          return { active, paths, duplicate, disconnected, sameNodes, snapshots };
        } finally {
          window.cleanup?.();
          if (originalNow) Object.defineProperty(performance, 'now', originalNow); else delete performance.now;
        }
      });
      const byId = (entry, id) => entry.file.receivers.find((receiver) => receiver.id === id);
      assert.equal(byId(observation.active, 'target-a').speedBytesPerSecond, 4000);
      assert.equal(byId(observation.active, 'target-b').speedBytesPerSecond, 1000);
      assert.equal(observation.active.file.writtenBytes, 2500);
      assert.equal(observation.active.file.totalBytes, 16384);
      assert.equal(observation.active.file.speedBytesPerSecond, 5000);
      assert.equal(observation.active.file.path, 'mixed');
      assert.equal(observation.paths.sampleCalls, observation.active.sampleCalls);
      assert.equal(byId(observation.paths, 'target-a').path, 'relay');
      assert.equal(byId(observation.paths, 'target-b').path, 'direct');
      assert.equal(observation.paths.file.speedBytesPerSecond, observation.active.file.speedBytesPerSecond);
      assert.equal(observation.duplicate.file.speedBytesPerSecond, observation.active.file.speedBytesPerSecond);
      assert.equal(byId(observation.disconnected, 'target-a').path, 'unknown');
      assert.equal(byId(observation.disconnected, 'target-b').path, 'direct');
      assert.equal(observation.disconnected.file.path, 'unknown');
      assert.equal(observation.sameNodes, true);
      report.controllerProgress.push(...observation.snapshots);
    });
    await check('controller-receive-attempts-reset-and-ignore-old-transfer-events', async () => {
      const observation = await page.evaluate(async () => {
        const api = await import('/progress-controller.js');
        const originalNow = Object.getOwnPropertyDescriptor(performance, 'now');
        window.__progressAt = 0; window.__progressSampleCalls = 0;
        Object.defineProperty(performance, 'now', { configurable: true, value: () => window.__progressAt });
        try {
          window.cleanup = api.mountTransferPage(root);
          root.querySelector('[data-action="create"]').click();
          window.__progressRoom.joined({ roomCode: '000001', memberId: 'self', members: [
            { memberId: 'self', displayName: '我' }, { memberId: 'target-a', displayName: '发送者' },
          ] });
          const { callbacks } = window.__progressRtc;
          callbacks.states(new Map([['target-a', 'connected']]));
          callbacks.paths(new Map([['target-a', 'direct']]));
          const first = { memberId: 'target-a', direction: 'receive', sourceId: 'received-source', sourceGeneration: 'fixture-remote',
            sourceSlot: 0, sourceRevision: 1, requestId: null, requestSequence: null, requestGeneration: null,
            transferId: 'receive-first', state: 'offered', name: '再次下载.bin', sizeBytes: 4096,
            mediaType: 'application/octet-stream', writtenBytes: 0 };
          const send = (event, atMs) => { window.__progressAt = atMs; callbacks.file(event); };
          const current = () => window.__progressView.messages.find(({ file }) => file?.direction === 'receive');
          send(first, 0); const row = root.querySelector('[data-direction="receive"]'), displayedAtMs = current().displayedAtMs;
          send({ ...first, state: 'transferring' }, 100);
          send({ ...first, state: 'transferring', writtenBytes: 1024 }, 350);
          const active = structuredClone(current().file);
          send({ ...first, state: 'transferring', writtenBytes: 1024 }, 1350);
          const duplicate = structuredClone(current().file);
          const calls = window.__progressSampleCalls;
          callbacks.paths(new Map([['target-a', 'relay']]));
          const paths = { file: structuredClone(current().file), sampleCalls: window.__progressSampleCalls, previousSampleCalls: calls };
          send({ ...first, state: 'delivered', writtenBytes: 4096 }, 1500);
          await Promise.resolve(); await Promise.resolve();
          const delivered = structuredClone(current().file);
          const next = { ...first, transferId: 'receive-next' };
          send(next, 2000); const offered = structuredClone(current().file);
          send({ ...next, state: 'transferring' }, 2100);
          send({ ...next, state: 'transferring', writtenBytes: 2048 }, 2350);
          const nextActive = structuredClone(current().file);
          send({ ...first, state: 'transferring', writtenBytes: 3000 }, 2500);
          const afterOldEvent = structuredClone(current().file);
          callbacks.states(new Map([['target-a', 'disconnected']]));
          return { active, duplicate, paths, delivered, offered, nextActive, afterOldEvent,
            disconnected: structuredClone(current().file),
            stableRow: row === root.querySelector('[data-direction="receive"]') && current().displayedAtMs === displayedAtMs };
        } finally {
          window.cleanup?.();
          if (originalNow) Object.defineProperty(performance, 'now', originalNow); else delete performance.now;
        }
      });
      assert.equal(observation.active.writtenBytes, 1024);
      assert.equal(observation.active.speedBytesPerSecond, 4096);
      assert.equal(observation.duplicate.speedBytesPerSecond, 4096);
      assert.equal(observation.paths.sampleCalls, observation.paths.previousSampleCalls);
      assert.equal(observation.paths.file.path, 'relay');
      assert.equal(observation.paths.file.speedBytesPerSecond, 4096);
      assert.equal(observation.delivered.speedBytesPerSecond, undefined);
      assert.equal(observation.offered.transferId, 'receive-next');
      assert.equal(observation.offered.writtenBytes, 0);
      assert.equal(observation.offered.speedBytesPerSecond, undefined);
      assert.equal(observation.nextActive.speedBytesPerSecond, 8192);
      assert.deepEqual(observation.afterOldEvent, observation.nextActive);
      assert.equal(observation.disconnected.path, 'unknown');
      assert.equal(observation.stableRow, true);
      report.controllerProgress.push({ label: 'receive-attempt-reset', ...observation });
    });
    await check('no-file-api-or-page-errors', async () => {
      assert.equal(await page.evaluate(() => window.__forbidden), 0); assert.equal(report.pageErrors.length, 0);
    });
  }
  await page.evaluate(() => window.cleanup?.());
} catch (error) { report.failures.push({ stage: 'setup-or-cleanup', name: error.name }); }
finally {
  await browser?.close();
  report.resources.browserConnected = browser?.isConnected() ?? false;
  await new Promise((done) => server.close(done)); report.resources.serverListening = server.listening;
  await mkdir(output, { recursive: true }); await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ checks: report.checks.length, failures: report.failures, output }));
if (report.failures.length) process.exitCode = 1;
