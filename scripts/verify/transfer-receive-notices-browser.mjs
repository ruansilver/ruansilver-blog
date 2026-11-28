import assert from 'node:assert/strict';
import path from 'node:path';
import { exitTransferRoom, readTransferRoomCode } from './transfer-room-controls.mjs';

// Runs inside the real v5 activity room. Only select failure and sender
// admission are injected; directory identity, UI actions and cleanup are real.
export async function verifyReceiveStartNotices({ source, receiver, row, evidence, out }) {
  const result = evidence.noticeOwnership = { states: [], screenshots: [] };
  const names = ['notice-first.bin', 'notice-second.bin'];
  const notices = () => receiver.locator('[data-notice-source]').evaluateAll(nodes =>
    nodes.map(node => ({ source: node.dataset.noticeSource, text: node.textContent })));
  async function check(label, expected) {
    const state = { label, notices: await notices() }; result.states.push(state);
    const text = state.notices.find(item => item.source === 'file-receive')?.text ?? '';
    assert.equal(text.split('此次文件请求未能开始').length - 1, expected.length, label);
    for (const name of expected) assert.ok(text.includes(name), label + ': ' + name);
    return state;
  }
  const select = target => target.getByRole('button', { name: /^(接收文件|再次下载文件|重试接收文件)$/ }).press('Enter');
  async function fail(target) {
    const before = await receiver.evaluate(() => window.fileActivityFixture.prepareSnapshots.length);
    await select(target);
    assert.equal(await receiver.evaluate(() => window.fileActivityFixture.prepareSnapshots.length), before);
  }
  async function delivered(target) {
    await target.locator('[data-action=redownload-file]').waitFor();
    for (const page of [source, receiver]) await page.waitForFunction(() =>
      window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  }
  async function visual(stage) {
    for (const width of [320, 359, 360, 640, 1280]) for (const theme of ['dark', 'light']) {
      await receiver.setViewportSize({ width, height: 900 });
      await receiver.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      const toggle = receiver.locator('[data-action=toggle-notices]');
      if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
      const latest = receiver.locator('[data-action=latest]');
      if (await latest.isVisible()) await latest.click();
      await receiver.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const geometry = await receiver.evaluate(() => {
        const root = document.getElementById('transfer-app'), panel = root.querySelector('[data-notice-panel]');
        const bounds = node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, bottom: r.bottom }; };
        return { pageWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth,
          panel: bounds(panel), input: bounds(root.querySelector('textarea')),
          notices: [...root.querySelectorAll('[data-notice-source]')].map(node => ({ text: node.textContent, ...bounds(node) })) };
      });
      assert.ok(geometry.pageWidth <= width + 1);
      assert.ok(geometry.panel.bottom <= geometry.input.y + 1);
      for (const notice of geometry.notices) assert.ok(notice.x >= 0 && notice.x + notice.width <= width + 1);
      const name = `receive-notices-${stage}-${width}-${theme}.png`;
      await receiver.screenshot({ path: path.join(out, name), animations: 'disabled' });
      result.screenshots.push({ name, width, theme, geometry });
    }
    await receiver.setViewportSize({ width: 390, height: 844 });
  }

  await source.getByLabel('选择文件', { exact: true }).setInputFiles(names.map(name => ({
    name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(32769, 41),
  })));
  await source.getByRole('button', { name: '发送', exact: true }).click();
  const rows = names.map(name => receiver.locator('[data-direction=receive]').filter({ hasText: name }));
  for (const target of rows) await target.locator('[data-action=accept-file]').waitFor();
  await receiver.evaluate(names => {
    const f = window.fileActivityFixture, owner = f.receiver, originalSelect = owner.select;
    f.failedNoticeIds = new Set(owner.records().filter(item => names.includes(item.source.name)).map(item => item.source.sourceId));
    owner.select = function(memberId, identity, ...args) {
      if (f.failedNoticeIds.has(identity.sourceId)) throw new DOMException('Injected notice start failure', 'InvalidStateError');
      return Reflect.apply(originalSelect, this, [memberId, identity, ...args]);
    };
    f.restoreNoticeSelection = () => { owner.select = originalSelect; };
    const submit = f.sender.submit;
    f.sender.submit = entries => ({ admitted: [], retained: entries.map(({ sourceId }) => ({ sourceId, reason: 'invalid' })) });
    f.restoreNoticeSubmit = () => { f.sender.submit = submit; };
  }, names);
  for (const target of rows) await fail(target);
  await check('two independent failed sources', names);
  await receiver.getByLabel('选择文件', { exact: true }).setInputFiles({
    name: 'notice-draft.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(16, 41),
  });
  await receiver.getByRole('button', { name: '发送', exact: true }).click();
  await receiver.getByLabel('输入消息', { exact: true }).fill('文字提交不会解除文件接收失败');
  await receiver.getByRole('button', { name: '发送', exact: true }).click();
  const draft = await check('draft refresh and text submit preserve both failures', names);
  assert.ok(draft.notices.some(item => item.source === 'file-submit' && item.text.includes('部分附件尚未提交')));
  await visual('failed');

  // Notice expansion changes composer height, while the earlier reading anchor
  // must remain fixed. Keyboard activation keeps focus on the toggle.
  const toggle = receiver.locator('[data-action=toggle-notices]');
  if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click();
  await receiver.evaluate(() => {
    const stream = document.querySelector('[data-message-stream]');
    stream.scrollTop = 180; stream.dispatchEvent(new Event('scroll'));
  });
  const beforeTop = await receiver.locator('[data-message-stream]').evaluate(node => node.scrollTop);
  await toggle.press('Enter');
  await receiver.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const afterTop = await receiver.locator('[data-message-stream]').evaluate(node => node.scrollTop);
  assert.ok(Math.abs(afterTop - beforeTop) <= 1, 'Expanded notices moved the reading position');
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
  await toggle.press('Enter');
  result.reading = { beforeTop, afterTop, keyboardToggle: true };

  await receiver.evaluate(name => {
    const f = window.fileActivityFixture;
    f.failedNoticeIds.delete(f.receiver.records().find(item => item.source.name === name).source.sourceId);
    f.holdOpen = true;
  }, names[0]);
  await select(rows[0]);
  const admitted = await check('first admitted before preparation; second still failed', [names[1]]);
  assert.ok(admitted.notices.some(item => item.source === 'file-submit' && item.text.includes('部分附件尚未提交')));
  assert.equal(await receiver.evaluate(() => window.fileActivityFixture.sinks.at(-1).bytes), 0);
  await receiver.evaluate(() => { const f = window.fileActivityFixture; f.holdOpen = false; f.releaseOpen(); });
  await delivered(rows[0]);
  await select(row); await delivered(row);
  await check('another successful file cannot clear second failure', [names[1]]);
  await fail(rows[1]);
  await check('repeated failure is one owned notice', [names[1]]);

  await receiver.evaluate(() => window.fileActivityFixture.restoreNoticeSubmit());
  await receiver.getByRole('button', { name: '发送', exact: true }).click();
  const outgoing = receiver.locator('[data-direction=send]').filter({ hasText: 'notice-draft.bin' });
  await outgoing.locator('[data-action=cancel-file]').filter({ visible: true }).first().click();
  await outgoing.locator('[data-action=retry-file]').filter({ visible: true }).first().click();
  await check('sender submit and renotification cannot clear receive failure', [names[1]]);
  await rows[1].locator('[data-action=close-file]').click();
  await check('closing failed row releases only its notice', []);
  assert.equal(await receiver.getByLabel('输入消息', { exact: true }).evaluate(node => node === document.activeElement), true);
  await visual('recovered');

  // A source that becomes unavailable cannot retain an actionable start error.
  await receiver.evaluate(name => {
    const f = window.fileActivityFixture;
    f.failedNoticeIds.add(f.receiver.records().find(item => item.source.name === name).source.sourceId);
  }, names[0]);
  await fail(rows[0]);
  await check('same source can fail again after a successful attempt', [names[0]]);
  await source.locator('[data-direction=send]').filter({ hasText: names[0] }).locator('[data-action=close-file]').click();
  await receiver.locator('[data-notice-source=file-receive]').waitFor({ state: 'detached' });
  await check('remote source close releases its obsolete start failure', []);

  const originalName = await row.locator('[data-file-name]').getAttribute('title');
  await receiver.evaluate(() => {
    const f = window.fileActivityFixture;
    f.failedNoticeIds.add(f.receiver.records().find(item => item.source.name.startsWith('file-activity-')).source.sourceId);
    f.oldNoticeEmitter = f.rtcRequestEmitters.find(item => item.events.length);
    f.oldNoticeEvent = structuredClone(f.oldNoticeEmitter.events.at(-1));
    f.oldNoticeOwner = f.receiver;
  });
  await fail(row);
  await check('unresolved failure exists before leaving', [originalName]);
  await exitTransferRoom(receiver);
  await receiver.waitForSelector('#transfer-app[data-screen=lobby]');
  await check('leaving resets receive notice', []);
  const code = await readTransferRoomCode(source);
  await receiver.getByLabel('房间码', { exact: true }).fill(code);
  await receiver.waitForSelector('#transfer-app[data-connection=connected]');
  await receiver.evaluate(() => {
    const f = window.fileActivityFixture;
    f.oldNoticeEmitter.emit(f.oldNoticeEvent);
  });
  await check('old native callback cannot recreate a notice in a new room owner', []);
  assert.equal(await receiver.evaluate(() => {
    const f = window.fileActivityFixture; return f.receiver === f.oldNoticeOwner;
  }), false);
  result.scope = 'Real v5 directory and room owners; select/admission fault injection, controlled sink. Screenshots are desktop viewport emulation.';
}
