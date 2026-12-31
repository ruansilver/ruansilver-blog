import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, relative, extname, join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const baseline = process.argv.includes('--baseline');
const output = resolve(`output/s054-file-view/run-${process.pid}`), dist = resolve('dist');
const report = { method: 'production view and v5 snapshot projection in isolated Chrome; controlled snapshots, no real room, RTC or download',
  baseline, checks: [], failures: [], screenshots: [], hintObservations: [], layoutObservations: [], pageErrors: [], resources: {} };
const bundle = await build({ stdin: { contents: `export { renderTransferView, renderMessages, updateFileMessage } from './src/lib/transfer/transfer-view.ts';
${baseline ? '' : "export { senderFileView, receiverFileView } from './src/lib/transfer/file-view.ts';"}`, resolveDir: process.cwd() },
  bundle: true, write: false, metafile: true, format: 'esm', platform: 'browser' });
const sha256 = data => createHash('sha256').update(data).digest('hex');
report.inputs = await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => file !== '<stdin>').sort().map(async file =>
  ({ path: file, sha256: sha256(await readFile(file)) })));
report.bundleSha256 = sha256(bundle.outputFiles[0].contents);
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.webp': 'image/webp' };
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/catalog-view.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(bundle.outputFiles[0].text); return; }
    const file = resolve(dist, '.' + (path.endsWith('/') ? path + 'index.html' : path));
    if (relative(dist, file).startsWith('..')) throw new Error('Path outside dist');
    const data = await readFile(file); res.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' }); res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
async function check(id, run) {
  try { await run(); report.checks.push(id); console.log('PASS ' + id); }
  catch (error) { report.failures.push({ id, name: error.name, message: error.message, stack: error.stack }); console.log('FAIL ' + id + ': ' + error.message); }
}
let browser;
try {
  await mkdir(output, { recursive: true });
  await new Promise(done => server.listen(0, '127.0.0.1', done)); report.resources.port = server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--proxy-bypass-list=<-loopback>;127.0.0.1;localhost'] });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, hasTouch: true });
  const page = await context.newPage(); page.on('pageerror', error => report.pageErrors.push({ name: error.name, message: error.message }));
  await page.goto(`http://127.0.0.1:${server.address().port}/transfer/`);
  await page.waitForFunction(() => document.querySelector('#transfer-app')?.dataset.controllerReady === 'true');
  await page.evaluate(async () => {
    document.dispatchEvent(new Event('astro:before-swap'));
    window.api = await import('/catalog-view.js'); window.root = document.querySelector('#transfer-app');
    window.chat = { screen: 'chat', roomCode: '000001', selfId: 'self', connection: 'connected',
      members: [{ id: 'self', name: '我', connection: 'connected' }, { id: 'peer-a', name: '同名 · er-a', connection: 'connected' },
        { id: 'peer-b', name: '同名 · er-b', connection: 'connected' }], messages: [] };
    window.show = (files) => {
      chat.messages = [{ id: 'text-before', senderId: 'peer-a', senderName: '同名', text: '先看资料，按需要选择文件。' },
        ...files.map((file, index) => ({ id: `file-${index}`, senderId: file.direction === 'send' ? 'self' : 'peer-a', senderName: '同名', file })),
        { id: 'text-after', senderId: 'self', senderName: '我', text: '已收到通知，稍后选择。' }];
      api.renderTransferView(root, chat);
    };
    window.update = (file, index = 0) => { const message = chat.messages.find(message => message.id === `file-${index}`); message.file = file; api.updateFileMessage(root, message); };
    window.target = (overrides = {}) => ({ memberId: 'peer-a', retrying: false, notification: 'notified', closure: 'none', content: 'idle', writtenBytes: 0, cleanup: 'none', ...overrides });
    window.outgoing = (targets = [target()], options = {}, snapshot = {}) => api.senderFileView(
      { sourceId: 'source-1', hasSource: true, closing: false, targets, ...snapshot }, { name: '实验记录.pdf', size: 4096, mediaType: 'application/pdf' },
      { peer: id => ({ name: `同名 · ${id.slice(-4)}`, ready: true, path: 'direct', speedBytesPerSecond: 1024 }), ...options });
    window.incoming = (overrides = {}, options = {}) => api.receiverFileView({ memberId: 'peer-a',
      source: { sourceId: 'source-1', sourceGeneration: 'generation-1', sourceSequence: 1, name: '实验记录.pdf', sizeBytes: 4096, mediaType: 'application/pdf' },
      available: true, state: 'idle', writtenBytes: 0, cleanup: 'none', ...overrides }, options);
    window.row = (index = 0) => root.querySelector(`[data-message-id="file-${index}"]`);
    window.visibleActions = (element) => [...element.querySelectorAll('[data-action]')].filter(button => !button.hidden)
      .map(button => ({ action: button.dataset.action, memberId: button.dataset.memberId, label: button.getAttribute('aria-label'), disabled: button.disabled }));
    window.__forbidden = 0;
    const forbid = () => { window.__forbidden++; throw new Error('Unexpected file/download work in presentation'); };
    File.prototype.arrayBuffer = forbid; File.prototype.stream = forbid; File.prototype.slice = forbid;
    URL.createObjectURL = forbid; window.showSaveFilePicker = forbid;
    navigator.serviceWorker.register = forbid; crypto.subtle.digest = forbid;
  });
  await check('view-expresses-notification-without-content-success', async () => {
    const observed = await page.evaluate(() => {
      show([{ name: 'notice.pdf', size: 4096, direction: 'send', progress: 0, phase: 'notifying', status: '等待对方确认通知', active: false,
        actions: [{ action: 'cancel-file', label: '取消通知', text: '取消通知' }, { action: 'close-file', label: '关闭文件', text: '×' }] }]);
      return { text: row().querySelector('[data-file-status]').textContent, hidden: row().querySelector('[data-file-status]').hidden,
        actions: visibleActions(row()), hint: row().querySelector('[data-file-hint]').textContent, meter: row().querySelector('.transfer-file-meter').hidden };
    });
    assert.equal(observed.text, '等待对方确认通知'); assert.equal(observed.hidden, false);
    assert.ok(observed.actions.some(action => action.label === '取消通知'));
    assert.ok(observed.meter); assert.doesNotMatch(observed.hint, /传输中|保持前台|已保存/);
  });
  if (!baseline) {
    await check('written-progress-reserves-100-percent-for-all-bytes', async () => {
      const labels = await page.evaluate(() => [0, 2048, 4095, 4096].map(writtenBytes => {
        show([incoming({ state: 'transferring', writtenBytes })]);
        return row().querySelector('[data-file-percent]').textContent;
      }));
      assert.deepEqual(labels, ['0%', '50%', '99%', '100%']);
    });
    await check('sealed-ready-action-looks-disabled-in-each-theme', async () => {
      for (const theme of ['dark', 'light']) {
        const styles = await page.evaluate(theme => {
          document.documentElement.dataset.theme = theme;
          show([incoming({ state: 'ready', intentId: 'waiting' }, { blocked: '传输资源清理失败' })]);
          return ['accept-file', 'cancel-file'].map(action => {
            const button = row().querySelector(`[data-action="${action}"]`), style = getComputedStyle(button);
            return { disabled: button.disabled, color: style.color, cursor: style.cursor };
          });
        }, theme);
        assert.deepEqual(styles.map(s => s.disabled), [true, false]);
        assert.notEqual(styles[0].color, styles[1].color);
        assert.deepEqual(styles.map(s => s.cursor), ['default', 'pointer']);
      }
    });
    await check('queued-and-ready-express-local-waiting-and-new-click-without-transfer-facts', async () => {
      const values = await page.evaluate(() => ['queued', 'ready'].map(state => {
        const file = incoming({ state, intentId: 'queue-intent' }, { path: 'direct', speedBytesPerSecond: 1024 }); show([file]);
        return { file, text: row().textContent, actions: visibleActions(row()),
          meterHidden: row().querySelector('.transfer-file-meter').hidden,
          bytesHidden: row().querySelector('[data-file-bytes]').hidden, pathHidden: row().querySelector('[data-file-path]').hidden };
      }));
      for (const value of values) {
        assert.equal(value.file.active, true); assert.equal(value.file.intentId, 'queue-intent');
        assert.equal(value.file.transferId, undefined); assert.equal(value.file.requestId, undefined);
        assert.equal(value.file.writtenBytes, undefined); assert.equal(value.file.path, undefined);
        assert.ok(value.meterHidden && value.bytesHidden && value.pathHidden);
        assert.doesNotMatch(value.text, /传输中|原发送者响应|已保存|保持前台/);
        assert.ok(value.actions.some(a => a.action === 'cancel-file' && a.label === '取消等待' && !a.disabled));
        assert.equal(value.actions.some(a => a.action === 'decline-file'), false);
      }
      assert.equal(values[0].file.status, '已选择，正在排队'); assert.equal(values[0].actions.some(a => a.action === 'accept-file'), false);
      assert.equal(values[1].file.status, '可以下载，点击继续');
      assert.ok(values[1].actions.some(a => a.action === 'accept-file' && a.label === '继续下载文件' && !a.disabled));
    });
    await check('failed-cleanup-blocks-ready-start-but-local-waiting-cancellation-stays-available', async () => {
      const values = await page.evaluate(() => ['queued', 'ready'].map(state => {
        show([incoming({ state, intentId: 'queue-intent' }, { blocked: '传输资源清理失败，请退出房间后重试' })]);
        return { text: row().textContent, actions: visibleActions(row()) };
      }));
      assert.ok(values.every(v => v.actions.some(a => a.action === 'cancel-file' && !a.disabled)));
      assert.ok(values[1].actions.some(a => a.action === 'accept-file' && a.disabled));
      assert.ok(values.every(v => v.text.includes('传输资源清理失败，请退出房间后重试')));
      for (const { text } of values) {
        assert.match(text, /当前无法下载，可取消等待/);
        assert.doesNotMatch(text, /点击继续|保持此页面打开|正在排队/);
      }
    });
    await check('notification-and-withdrawal-states-are-distinct', async () => {
      const observed = await page.evaluate(() => {
        const inputs = [target({ notification: 'queued' }), target({ notification: 'pending' }), target({ notification: 'sent' }), target(),
          target({ closure: 'queued' }), target({ closure: 'pending' }), target({ closure: 'sent' }), target({ closure: 'acknowledged' }),
          target({ notification: 'cancelled', closure: 'cancelled' }), target({ notification: 'unavailable', closure: 'unavailable' }),
          target({ closure: 'unavailable' })];
        return inputs.map(t => { const file = outgoing([t]); show([file]); return { status: file.status, phase: file.phase,
          bytes: row().querySelector('[data-file-bytes]').hidden, meter: row().querySelector('.transfer-file-meter').hidden,
          flat: !row().querySelector('details') && row().querySelector('[data-file-peer]').innerText === file.receivers[0].name,
          actions: file.receivers[0].actions.map(item => item.action), text: row().textContent }; });
      });
      assert.deepEqual(observed.map(item => item.status), ['等待通知对方', '正在通知对方', '等待对方确认通知', '已通知，等待对方选择',
        '正在撤回通知', '正在撤回通知', '等待对方确认撤回', '通知已撤回', '通知已取消', '未能通知对方', '文件连接不可用']);
      assert.ok(observed.every(item => item.flat && item.bytes && item.meter && !/NaN|Infinity|保持前台|已保存|已完成/.test(item.text)));
      assert.ok(observed.slice(0, 4).every(item => item.actions.includes('cancel-file') && !item.actions.includes('retry-file')));
      assert.ok(observed.slice(4).every(item => !item.actions.includes('cancel-file') && item.actions.includes('retry-file')));
    });
    await check('local-decline-selection-and-unavailable-directory', async () => {
      const observed = await page.evaluate(() => ['idle', 'declined', 'delivered', 'cancelled', 'rejected', 'failed'].map(state => {
        const file = incoming({ state, cleanup: state === 'idle' || state === 'declined' ? 'none' : 'complete' });
        show([file]); return { state, status: row().querySelector('[data-file-status]').textContent, actions: visibleActions(row()),
          identity: [file.memberId, file.sourceId, file.sourceGeneration, file.sourceSequence] };
      }));
      assert.ok(observed[0].actions.some(item => item.action === 'decline-file' && item.label === '暂不接收文件'));
      assert.ok(observed[1].actions.some(item => item.action === 'accept-file')); assert.ok(!observed[1].actions.some(item => item.action === 'decline-file'));
      assert.match(observed[1].status, /暂不接收/); assert.match(observed[4].status, /请求被拒绝/);
      assert.ok(observed[2].actions.some(item => item.action === 'redownload-file'));
      assert.ok(observed.slice(3).every(item => item.actions.some(action => action.action === 'retry-file')));
      assert.ok(observed.every(item => JSON.stringify(item.identity) === JSON.stringify(['peer-a', 'source-1', 'generation-1', 1])));
      const unavailable = await page.evaluate(() => { show([incoming({ available: false })]); return { actions: visibleActions(row()), text: row().textContent,
        phase: row().dataset.filePhase, status: row().querySelector('[data-file-status]').textContent }; });
      assert.deepEqual(unavailable.actions.map(item => item.action), ['close-file']); assert.match(unavailable.text, /源已失效/);
      assert.equal(unavailable.phase, 'unavailable'); assert.equal(unavailable.status, '文件源已失效');
    });
    await check('departed-sender-hint-preserves-unavailable-delivery-and-cleanup', async () => {
      const cases = await page.evaluate(() => [undefined, '原发送者已离开，请原发送者重新发送'].flatMap(blocked =>
        ['complete', 'failed'].map(cleanup => {
          const file = incoming({ state: 'delivered', available: false, cleanup, writtenBytes: 4096, transferId: 'delivered-1' }, { blocked });
          show([file]);
          return { blocked, cleanup, file, hint: row().querySelector('[data-file-hint]').textContent,
            status: row().querySelector('[data-file-status]').textContent, actions: visibleActions(row()) };
        })));
      report.hintObservations.push({ id: 'departed-sender', cases });
      for (const item of cases) {
        const hint = item.blocked ?? '文件源已失效，请原发送者重新发送';
        assert.equal(item.file.requestHint, hint);
        assert.equal(item.hint, (item.cleanup === 'failed' ? '传输资源清理失败，请退出房间后重试；' : '') + hint);
        assert.equal(item.status, '已交给浏览器'); assert.equal(item.file.phase, 'delivered'); assert.equal(item.file.progress, 100);
        assert.equal(item.file.transferId, 'delivered-1');
        assert.deepEqual(item.actions.map(action => action.action), ['close-file']);
      }
    });
    await check('receive-active-cleanup-and-global-blocks', async () => {
      const observed = await page.evaluate(() => {
        const phases = ['preparing', 'requesting', 'waiting', 'offered', 'opening', 'transferring', 'waiting-delivered', 'delivering'];
        const states = phases.map(state => { show([incoming({ state, intentId: 'intent-1', transferId: 'transfer-1', writtenBytes: 1024 })]);
          return { state, status: row().querySelector('[data-file-status]').textContent, actions: visibleActions(row()),
            meter: !row().querySelector('.transfer-file-meter').hidden }; });
        const blocks = ['pending', 'failed'].map(cleanup => { show([incoming({ state: 'cancelled', cleanup })]); return { actions: visibleActions(row()), text: row().textContent }; });
        show([incoming({}, { blocked: '此发送者仍有文件待处理，请等待清理完成' })]);
        return { states, blocks, blocked: visibleActions(row()) };
      });
      assert.ok(observed.states.every(item => item.status && item.actions.some(action => action.action === 'cancel-file')));
      assert.deepEqual(observed.states.filter(item => item.meter).map(item => item.state), ['transferring']);
      assert.ok(observed.blocks.every(item => item.actions.length === 1 && item.actions[0].action === 'close-file'));
      assert.match(observed.blocks[0].text, /正在清理/); assert.match(observed.blocks[1].text, /清理失败/);
      assert.equal(observed.blocked.find(item => item.action === 'accept-file').disabled, true);
      assert.equal(observed.blocked.find(item => item.action === 'decline-file').disabled, false);
    });
    await check('cleanup-failure-and-admission-block-share-one-inline-hint', async () => {
      const observed = await page.evaluate(() => {
        const blocked = '传输资源清理失败，请退出房间后重试';
        const file = incoming({ state: 'cancelled', cleanup: 'failed' }, { blocked });
        show([file]);
        return { file, hint: row().querySelector('[data-file-hint]').textContent, actions: visibleActions(row()) };
      });
      report.hintObservations.push({ id: 'same-cleanup', ...observed });
      assert.equal(observed.file.cleanup, 'failed');
      assert.equal(observed.file.requestHint, '传输资源清理失败，请退出房间后重试');
      assert.equal(observed.hint.split(observed.file.requestHint).length - 1, 1, observed.hint);
      assert.equal(observed.hint, observed.file.requestHint);
      assert.deepEqual(observed.actions.map(action => action.action), ['close-file']);
    });
    await check('distinct-download-errors-survive-cleanup-hint-deduplication', async () => {
      const observed = await page.evaluate(() => ['receive-prepare', 'receive-write', 'receive-verify'].map(errorStage => {
        const file = incoming({ state: 'failed', cleanup: 'failed', errorStage, errorName: 'NotAllowedError' },
          { blocked: '传输资源清理失败，请退出房间后重试' });
        show([file]);
        return { errorStage, file, hint: row().querySelector('[data-file-hint]').textContent, actions: visibleActions(row()) };
      }));
      report.hintObservations.push({ id: 'distinct-errors', cases: observed });
      for (const { file, hint, actions } of observed) {
        assert.ok(file.saveWarning); assert.notEqual(file.saveWarning, file.requestHint);
        assert.equal(hint, `${file.requestHint}；${file.saveWarning}`);
        assert.deepEqual(actions.map(action => action.action), ['close-file']);
      }
      assert.match(observed[0].hint, /本机下载准备失败/);
      assert.match(observed[1].hint, /浏览器未允许写入下载/);
      assert.match(observed[2].hint, /接收文件校验失败/);
    });
    await check('source-unavailable-is-deduplicated-without-losing-busy-or-cleanup', async () => {
      const observed = await page.evaluate(() => ['unavailable', 'busy'].map(reason => {
        const file = incoming({ state: 'rejected', available: false, reason, cleanup: 'failed' });
        show([file]);
        return { reason, file, hint: row().querySelector('[data-file-hint]').textContent, actions: visibleActions(row()) };
      }));
      report.hintObservations.push({ id: 'unavailable-and-busy', cases: observed });
      const cleanup = '传输资源清理失败，请退出房间后重试';
      assert.equal(observed[0].file.saveWarning, observed[0].file.requestHint);
      assert.equal(observed[0].hint, `${cleanup}；文件源已失效，请原发送者重新发送`);
      assert.equal(observed[1].hint, `${cleanup}；原发送者正在处理其他文件，请稍后重试；文件源已失效，请原发送者重新发送`);
      assert.ok(observed.every(item => item.actions.length === 1 && item.actions[0].action === 'close-file'));
    });
    await check('cleanup-hint-updates-preserve-focus-and-delivery-history', async () => {
      const observed = [];
      for (const state of ['cancelled', 'delivered']) for (const cleanup of ['complete', 'failed']) {
        await page.evaluate(state => {
          show([incoming({ state, cleanup: 'pending', writtenBytes: state === 'delivered' ? 4096 : 0 })]); window.savedRow = row();
        }, state);
        const close = page.locator('[data-message-id="file-0"]').getByRole('button', { name: '关闭文件', exact: true });
        await close.focus();
        const result = await page.evaluate(({ state, cleanup }) => {
          const before = row().querySelector('[data-file-hint]').textContent;
          update(incoming({ state, cleanup, writtenBytes: state === 'delivered' ? 4096 : 0 },
            { blocked: cleanup === 'failed' ? '传输资源清理失败，请退出房间后重试' : undefined }));
          const hint = row().querySelector('[data-file-hint]');
          return { state, cleanup, before, hint: hint.textContent, hidden: hint.hidden,
            status: row().querySelector('[data-file-status]').textContent, stable: row() === savedRow,
            actions: visibleActions(row()), focused: document.activeElement?.dataset.action };
        }, { state, cleanup });
        observed.push(result);
      }
      report.hintObservations.push({ id: 'updates', cases: observed });
      assert.ok(observed.every(item => item.before === '正在清理传输资源' && item.stable && item.focused === 'close-file'));
      for (const item of observed) {
        assert.equal(item.hint, item.cleanup === 'failed' ? '传输资源清理失败，请退出房间后重试' : '');
        assert.equal(item.hidden, item.cleanup === 'complete');
        if (item.cleanup === 'failed') assert.deepEqual(item.actions.map(action => action.action), ['close-file']);
        else assert.ok(item.actions.some(action => action.action === (item.state === 'delivered' ? 'redownload-file' : 'retry-file') && !action.disabled));
        if (item.state === 'delivered') assert.equal(item.status, '已交给浏览器');
      }
    });
    await check('single-sender-uses-inline-cause-and-main-actions', async () => {
      const cases = await page.evaluate(() => {
        show([outgoing()]);
        const saved = row();
        const sample = () => ({
          flat: row() === saved && !saved.querySelector('details'), peer: saved.querySelector('[data-file-peer]').innerText,
          actions: visibleActions(saved).map(item => item.action), hint: saved.querySelector('[data-file-hint]').innerText,
        });
        const cases = [sample()];
        for (const cleanup of ['complete', 'failed']) {
          update(outgoing([target({ content: 'failed', cleanup, errorStage: 'source-read' })],
            cleanup === 'failed' ? { blocked: '传输资源清理失败，请退出房间后重试' } : {}));
          cases.push(sample());
        }
        return cases;
      });
      assert.ok(cases.every(item => item.flat && item.peer === '同名 · er-a'));
      assert.deepEqual(cases.map(item => item.actions), [['cancel-file', 'close-file'], ['retry-file', 'close-file'], ['close-file']]);
      assert.equal(cases[1].hint, '本机源文件读取失败，请重试；若仍失败，请重新选择文件发送');
      assert.equal(cases[2].hint, '传输资源清理失败，请退出房间后重试；' + cases[1].hint);
      report.hintObservations.push({ id: 'single-target', cases });
    });
    await check('sender-cleanup-keeps-distinct-errors-for-each-target', async () => {
      const observed = await page.evaluate(() => {
        const file = outgoing([
          target({ content: 'failed', cleanup: 'failed', errorStage: 'source-read' }),
          target({ memberId: 'peer-b', content: 'failed', cleanup: 'failed', errorStage: 'source-read' }),
          target({ memberId: 'peer-c', content: 'failed', cleanup: 'complete', channelReason: 'channel-closed' }),
          target({ memberId: 'peer-d', content: 'delivered', cleanup: 'complete', writtenBytes: 4096 }),
        ], { blocked: '传输资源清理失败，请退出房间后重试' });
        show([file]); row().querySelector('details').open = true;
        return { file, hint: row().querySelector('[data-file-hint]').textContent,
          targets: [...row().querySelectorAll('[data-receiver-id]')].map(item => ({ id: item.dataset.receiverId,
            hint: item.querySelector('[data-receiver-hint]').textContent, hidden: item.querySelector('[data-receiver-hint]').hidden,
            status: item.querySelector('.transfer-meta').textContent, actions: visibleActions(item) })) };
      });
      report.hintObservations.push({ id: 'separate-targets', ...observed });
      assert.equal(observed.hint, `${observed.file.requestHint}；有接收方未完成，请展开接收详情查看提示`);
      for (const item of observed.targets.slice(0, 2)) {
        assert.equal(item.hint, '本机源文件读取失败，请重试；若仍失败，请重新选择文件发送；本机传输资源清理失败，请退出房间后重试');
        assert.equal(item.hidden, false); assert.match(item.status, /清理失败/); assert.deepEqual(item.actions, []);
      }
      assert.notEqual(observed.targets[0].id, observed.targets[1].id);
      assert.equal(observed.targets[2].hint, '文件连接已关闭，请双方退出房间后重新加入');
      assert.equal(observed.targets[3].hint, ''); assert.equal(observed.targets[3].hidden, true);
      assert.match(observed.targets[3].status, /已交给对方浏览器/);
    });
    await check('partial-delivery-keeps-per-target-controls-during-other-cleanup', async () => {
      const observed = await page.evaluate(() => {
        const file = outgoing([target({ content: 'delivered', cleanup: 'pending', writtenBytes: 4096 }),
          target({ memberId: 'peer-b' }), target({ memberId: 'peer-c', content: 'failed', cleanup: 'complete' })]);
        show([file]); row().querySelector('details').open = true;
        return { phase: file.phase, status: file.status, cleanup: file.cleanup,
          targets: file.receivers.map(receiver => ({ id: receiver.id, actions: receiver.actions, complete: receiver.complete })),
          actions: visibleActions(row()), texts: [...row().querySelectorAll('[data-receiver-id]')].map(item => item.textContent) };
      });
      assert.equal(observed.phase, 'partial'); assert.equal(observed.cleanup, 'pending');
      assert.equal(observed.targets[0].complete, true); assert.deepEqual(observed.targets[0].actions, []);
      assert.ok(observed.actions.some(item => item.memberId === 'peer-b' && item.action === 'cancel-file' && !item.disabled));
      assert.ok(observed.actions.some(item => item.memberId === 'peer-c' && item.action === 'retry-file' && !item.disabled));
      assert.match(observed.texts[0], /正在清理/); assert.match(observed.texts[1], /等待对方选择/); assert.match(observed.texts[2], /传输失败/);
    });
    await check('retry-cancel-close-and-success-eligibility', async () => {
      const observed = await page.evaluate(() => {
        const targets = [target({ retrying: true, closure: 'sent', content: 'failed', cleanup: 'complete' }),
          target({ content: 'cancelled', cleanup: 'pending' }), target({ content: 'failed', cleanup: 'failed' }),
          target({ content: 'transferring' }), target({ content: 'delivered', cleanup: 'complete', closure: 'unavailable' })];
        const views = targets.map(t => outgoing([t]).receivers[0]);
        return { views, closed: outgoing([targets[3]], {}, { closing: true, hasSource: false }).receivers[0].actions,
          blocked: outgoing([target({ content: 'failed', cleanup: 'complete' })], { blocked: '清理失败' }).actions,
          noTargets: outgoing([]) };
      });
      assert.deepEqual(observed.views[0].actions.map(item => item.label), ['取消重试']);
      assert.match(observed.views[0].status, /旧通知/); assert.deepEqual(observed.views[1].actions, []); assert.deepEqual(observed.views[2].actions, []);
      assert.deepEqual(observed.views[3].actions.map(item => item.label), ['取消传输']);
      assert.deepEqual(observed.views[4].actions, []); assert.match(observed.views[4].status, /已交给/);
      assert.deepEqual(observed.closed, []); assert.deepEqual(observed.blocked.map(item => item.action), ['close-file']);
      assert.equal(observed.noTargets.phase, 'unavailable'); assert.equal(observed.noTargets.progress, 0);
    });
    await check('precise-download-source-and-channel-errors', async () => {
      const observed = await page.evaluate(() => {
        const stages = ['download-capability', 'download-slot', 'download-worker-register', 'download-worker-activate', 'download-stream-register',
          'download-consume', 'receive-prepare', 'receive-write', 'receive-verify', 'receive-close', 'receive-transfer'];
        return { errors: stages.map(errorStage => incoming({ state: 'failed', cleanup: 'complete', errorName: 'TimeoutError', errorStage }).saveWarning),
          source: incoming({ state: 'failed', cleanup: 'complete', failureStage: 'source-wait', errorName: 'TimeoutError' }).saveWarning,
          busy: incoming({ state: 'rejected', reason: 'busy', cleanup: 'complete' }).saveWarning,
          metadata: incoming({ state: 'rejected', reason: 'metadata', cleanup: 'complete' }).saveWarning,
          channel: incoming({ state: 'failed', errorStage: 'receive-transfer', channelReason: 'version-mismatch', cleanup: 'complete' }).saveWarning,
          precise: incoming({ state: 'failed', errorStage: 'receive-verify', channelReason: 'channel-closed', cleanup: 'complete' }).saveWarning,
          sent: outgoing([target({ content: 'failed', errorStage: 'source-read', cleanup: 'complete' })]).receivers[0].hint };
      });
      assert.equal(observed.errors.length, 11); assert.ok(observed.errors.every(Boolean));
      assert.match(observed.errors[2], /注册超时/); assert.match(observed.errors[3], /启动超时/); assert.match(observed.errors[4], /流准备超时/);
      assert.match(observed.errors[5], /未及时开始/); assert.match(observed.errors[7], /写入失败/); assert.match(observed.errors[8], /校验失败/);
      assert.match(observed.errors[9], /交付未完成/); assert.match(observed.source, /原发送者响应超时/);
      assert.match(observed.busy, /其他文件/); assert.match(observed.metadata, /信息已变化/); assert.match(observed.channel, /版本不一致/);
      assert.match(observed.precise, /校验失败/); assert.match(observed.sent, /源文件读取失败/);
    });
    await check('zero-byte-completion-does-not-claim-disk-save', async () => {
      const observed = await page.evaluate(() => {
        const source = { sourceId: 'empty', sourceGeneration: 'generation-1', sourceSequence: 2, name: 'empty.txt', sizeBytes: 0, mediaType: 'text/plain' };
        return ['idle', 'transferring', 'delivered'].map(state => { const file = incoming({ state, source }); show([file]); return { progress: file.progress, text: row().textContent }; });
      });
      assert.deepEqual(observed.map(item => item.progress), [0, 0, 100]); assert.ok(observed.every(item => !/NaN|Infinity|已保存|下载成功|已完成/.test(item.text)));
      assert.match(observed[2].text, /已交给浏览器/);
    });
    await check('receiver-close-focus-survives-cleanup-action-reordering', async () => {
      const observed = await page.evaluate(() => {
        show([incoming({ state: 'transferring', writtenBytes: 1024 })]);
        const button = row().querySelector('[data-action=close-file]'), originalRow = row(), time = row().querySelector('time');
        button.focus();
        return ['pending', 'complete'].map(cleanup => {
          update(incoming({ state: 'failed', cleanup, errorName: 'QuotaExceededError', errorStage: 'receive-write' }));
          return { cleanup, focused: document.activeElement === button, active: document.activeElement?.tagName,
            connected: button.isConnected, hidden: button.hidden, disabled: button.disabled,
            row: row() === originalRow, time: row().querySelector('time') === time };
        });
      });
      report.focusObservations = observed;
      assert.ok(observed.every(item => item.focused && item.connected && !item.hidden && !item.disabled && item.row && item.time), JSON.stringify(observed));
    });
    await check('keyboard-target-identity-and-stable-details-focus', async () => {
      await page.evaluate(() => {
        show([outgoing([target(), target({ memberId: 'peer-b' })])]); row().querySelector('details').open = true;
        window.clicked = []; root.addEventListener('click', event => {
          const button = event.target.closest('[data-action]'); if (button) clicked.push({ action: button.dataset.action, memberId: button.dataset.memberId });
        });
        window.savedRow = row(); window.savedDetails = row().querySelector('details');
      });
      const button = page.locator('[data-receiver-id="peer-b"]').getByRole('button', { name: '取消通知' });
      await button.focus(); await page.keyboard.press('Enter');
      assert.deepEqual(await page.evaluate(() => clicked.at(-1)), { action: 'cancel-file', memberId: 'peer-b' });
      await button.tap();
      assert.deepEqual(await page.evaluate(() => clicked.at(-1)), { action: 'cancel-file', memberId: 'peer-b' });
      await page.evaluate(() => update(outgoing([target({ notification: 'sent' }), target({ memberId: 'peer-b' })])));
      assert.equal(await button.evaluate(element => document.activeElement === element), true);
      assert.equal(await page.evaluate(() => savedRow === row() && savedDetails === row().querySelector('details') && savedDetails.open), true);
      await page.evaluate(() => update(outgoing([target({ notification: 'sent' }), target({ memberId: 'peer-b', closure: 'acknowledged' })])));
      assert.equal(await page.evaluate(() => document.activeElement?.isConnected && !document.activeElement.hidden && !document.activeElement.disabled), true);
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.memberId), 'peer-b');
    });
    await check('touch-local-decline-dispatches-a-distinct-action', async () => {
      await page.evaluate(() => { show([incoming()]); window.clicked = []; });
      await page.locator('[data-message-id="file-0"]').getByRole('button', { name: '暂不接收文件' }).tap();
      assert.deepEqual(await page.evaluate(() => clicked), [{ action: 'decline-file', memberId: undefined }]);
    });
    await check('same-name-sources-remain-distinct-on-updates', async () => {
      const observation = await page.evaluate(() => {
        const first = incoming(), second = incoming({ source: { sourceId: 'source-1', sourceGeneration: 'generation-1', sourceSequence: 2,
          name: '实验记录.pdf', sizeBytes: 4096, mediaType: 'application/pdf' } });
        show([first, second]); const untouched = row(1); update(incoming({ state: 'declined' }));
        return { ids: chat.messages.filter(message => message.file).map(message => [message.file.sourceId, message.file.sourceSequence]),
          unchanged: row(1) === untouched && row(1).querySelector('[data-file-status]').textContent === '等待选择接收' };
      });
      assert.deepEqual(observation.ids, [['source-1', 1], ['source-1', 2]]); assert.ok(observation.unchanged);
    });
    for (const theme of ['dark', 'light']) for (const width of [320, 359, 360, 640, 1280]) {
      await check(`visual-and-touch-targets-${theme}-${width}`, async () => {
        await page.setViewportSize({ width, height: 1000 });
        await page.evaluate(theme => {
          document.documentElement.dataset.theme = theme;
          show([incoming(), incoming({ state: 'declined' }), outgoing([target({ content: 'delivered', writtenBytes: 4096, cleanup: 'pending' }),
            target({ memberId: 'peer-b', content: 'failed', cleanup: 'complete', errorStage: 'source-read' }), target({ memberId: 'peer-c' })]),
            incoming({ state: 'failed', cleanup: 'failed', errorStage: 'receive-verify' },
              { blocked: '传输资源清理失败，请退出房间后重试' }),
            incoming({ state: 'queued', intentId: 'queued-intent' }), incoming({ state: 'ready', intentId: 'ready-intent' })]);
          for (const details of root.querySelectorAll('details')) details.open = true;
        }, theme);
        await page.evaluate(() => document.fonts.ready);
        const metrics = await page.evaluate(() => {
          const controls = [...root.querySelectorAll('[data-file-content] button')].filter(button => !button.hidden);
          return { overflow: document.documentElement.scrollWidth > innerWidth + 1,
            names: [...root.querySelectorAll('[data-receiver-id]>span:first-child')].map(name => {
              const bounds = name.getBoundingClientRect(); return { width: bounds.width, height: bounds.height }; }),
            buttons: controls.map(button => { const rect = button.getBoundingClientRect(); const card = button.closest('[data-file-content]').getBoundingClientRect();
              return { label: button.getAttribute('aria-label'), width: rect.width, height: rect.height, inside: rect.left >= card.left - 1 && rect.right <= card.right + 1 }; }) };
        });
        assert.equal(metrics.overflow, false); assert.ok(metrics.buttons.every(button => button.width >= 43 && button.height >= 43 && button.inside), JSON.stringify(metrics));
        assert.ok(metrics.names.every(name => name.height < 48 && name.width >= 70), JSON.stringify(metrics.names));
        for (const [label, index] of [['choices', 0], ['targets', 2], ['cleanup', 3], ['queued', 4], ['ready', 5]]) {
          const selector = `[data-message-id="file-${index}"]`;
          const fileRow = page.locator(selector);
          // A stable rect can still include the entrance transform while its timeline is stalled.
          // Scroll using the final geometry; waiting only before the screenshot is too late.
          await page.waitForFunction(selector => {
            const element = document.querySelector(selector);
            return element && element.getAnimations().every(animation => animation.playState === 'finished');
          }, selector, { timeout: 5000 });
          await fileRow.scrollIntoViewIfNeeded();
          if (label === 'cleanup') await fileRow.getByRole('button', { name: '关闭文件', exact: true }).focus();
          const screenshot = `${theme}-${width}-${label}.png`;
          await page.screenshot({ path: join(output, screenshot), fullPage: true }); report.screenshots.push(screenshot);
          const bounds = await fileRow.evaluate(element => {
            const rect = element.getBoundingClientRect(), viewport = root.querySelector('[data-message-stream]').getBoundingClientRect();
            return { top: rect.top, bottom: rect.bottom, height: rect.height, viewportTop: viewport.top, viewportBottom: viewport.bottom,
              focused: element.contains(document.activeElement), hint: element.querySelector('[data-file-hint]').textContent };
          });
          report.layoutObservations.push({ screenshot, theme, width, ...bounds });
          assert.ok(bounds.top >= bounds.viewportTop - 1 && bounds.bottom <= bounds.viewportBottom + 1, JSON.stringify(bounds));
          if (label === 'cleanup') {
            assert.equal(bounds.focused, true);
            assert.equal(bounds.hint.split('传输资源清理失败，请退出房间后重试').length - 1, 1, bounds.hint);
          }
        }
      });
    }
    await check('no-file-work-download-frames-or-page-errors', async () => {
      assert.deepEqual(await page.evaluate(() => ({ forbidden: window.__forbidden, frames: document.querySelectorAll('iframe').length })), { forbidden: 0, frames: 0 });
      assert.deepEqual(report.pageErrors, []);
    });
  }
} catch (error) { report.failures.push({ id: 'setup', name: error.name, message: error.message, stack: error.stack }); }
finally {
  await browser?.close(); report.resources.browserConnected = browser?.isConnected() ?? false;
  await new Promise(done => server.close(done)); report.resources.serverListening = server.listening;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ checks: report.checks.length, failures: report.failures, output }));
if (report.failures.length) process.exitCode = 1;
