import { readTransferRoomCode } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';

// Product UI throughout, using the caller's real signed JWT + Pages/DO harness.
export async function verifyMemberBrowser({ out, report, check, pageFor, open, screen, count, joinCode, exit }) {
  const pages = [];
  const codeOf = (page) => readTransferRoomCode(page);
  const identities = (page) => page.locator('.transfer-member-id').evaluateAll((items) => items.map((item) => item.title).sort());
  async function members(page, number) {
    await count(page, number);
    if (!await page.locator('.transfer-member-dialog').count()) await page.getByRole('button', { name: `成员，${number}/6`, exact: true }).click();
  }
  async function rename(page, name, expected = name.normalize('NFC').trim()) {
    await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill(name);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.locator('[data-rename-form]').waitFor({ state: 'detached' });
    await page.waitForFunction((expected) => document.querySelector('[data-action="edit-name"]')?.textContent === expected, expected);
  }
  let code;
  await check('six independent product browsers converge on identical authoritative member IDs with live RTC states', async () => {
    for (let index = 0; index < 6; index++) pages.push(await pageFor(`six-browser-${index}`));
    await open(pages[0]); await pages[0].getByRole('button', { name: '创建房间', exact: true }).click();
    await screen(pages[0], 'chat'); code = await codeOf(pages[0]);
    await Promise.all(pages.slice(1).map(async (page) => { await joinCode(page, code); await screen(page, 'chat'); }));
    await Promise.all(pages.map((page) => members(page, 6)));
    const ids = await identities(pages[0]); assert.equal(new Set(ids).size, 6);
    for (const page of pages) {
      assert.deepEqual(await identities(page), ids);
      assert.ok(['joined', 'connected', 'partial', 'failed'].includes(await page.locator('#transfer-app').getAttribute('data-connection')));
      assert.equal(await page.getByRole('button', { name: '修改我的昵称', exact: true }).count(), 1);
      assert.equal(await page.locator('.transfer-member-id').filter({ hasText: '你 · ID' }).count(), 1);
    }
    report.sixBrowserIds = ids;
  });
  const [first, second] = pages;
  await check('own rename: cancel/Escape keep old name and focus; NFC/trim, code points and invalid names use real service', async () => {
    const oldName = await first.getByRole('button', { name: '修改我的昵称', exact: true }).textContent();
    for (const cancel of ['button', 'escape']) {
      await first.getByRole('button', { name: '修改我的昵称', exact: true }).click();
      await first.getByLabel('我的昵称', { exact: true }).fill('不提交');
      if (cancel === 'button') await first.getByRole('button', { name: '取消', exact: true }).click();
      else await first.getByLabel('我的昵称', { exact: true }).press('Escape');
      assert.equal(await first.getByRole('button', { name: '修改我的昵称', exact: true }).textContent(), oldName);
      assert.equal(await first.getByRole('button', { name: '修改我的昵称', exact: true }).evaluate((node) => node === document.activeElement), true);
    }
    await rename(first, '  e\u0301  ', 'é');
    await rename(first, '😀'.repeat(24));
    for (const name of ['   ', '😀'.repeat(25), 'bad\u0001name', 'bad\u200bname']) {
      await first.getByRole('button', { name: '修改我的昵称', exact: true }).click();
      await first.getByLabel('我的昵称', { exact: true }).fill(name);
      await first.getByRole('button', { name: '保存', exact: true }).click();
      await first.waitForFunction(() => document.querySelector('[data-rename-form] [role="status"]')?.textContent.includes('1～24'));
      assert.equal(await first.locator('[data-action="edit-name"]').textContent(), '😀'.repeat(24));
      await first.getByRole('button', { name: '取消', exact: true }).click();
    }
    assert.equal(await identities(first).then((ids) => ids.length), 6);
  });
  await check('duplicate names keep distinct suffixes; HTML-like names stay literal in every actual member dialog', async () => {
    await rename(first, '同名'); await rename(second, '同名', `同名 · ${(await second.locator('.transfer-member-id').filter({ hasText: '你 · ID' }).getAttribute('title')).slice(-4)}`);
    const literal = '<img src=x onerror=x>';
    await rename(pages[2], literal);
    for (const page of pages) {
      await page.waitForFunction((literal) => document.querySelector('.transfer-member-dialog')?.textContent.includes(literal), literal);
      const names = await page.locator('.transfer-member-identity > :first-child').allTextContents();
      assert.equal(names.filter((name) => /^同名 · [a-f0-9]{4}$/.test(name)).length, 2);
      assert.equal(names.includes(literal), true);
      assert.equal(await page.locator('.transfer-member-dialog img, .transfer-member-dialog script').count(), 0);
    }
    const shot = path.join(out, 'real-six-members.png'); await first.screenshot({ path: shot }); report.screenshots.push(shot);
  });
  let contenders;
  await check('concurrent seventh browsers are rejected; after one leaves exactly one wins the final slot', async () => {
    contenders = [await pageFor('browser-seventh'), await pageFor('browser-eighth')];
    await Promise.all(contenders.map(async (page) => { await joinCode(page, code); await screen(page, 'error');
      assert.match(await page.locator('[data-connection-label]').textContent(), /房间已满.*6\/6/); }));
    await pages[5].getByRole('button', { name: '关闭成员', exact: true }).click(); await exit(pages[5]);
    await Promise.all(pages.slice(0, 5).map((page) => count(page, 5)));
    await Promise.all(contenders.map((page) => joinCode(page, code)));
    await Promise.all(contenders.map((page) => page.waitForFunction(() => ['chat', 'error'].includes(document.querySelector('#transfer-app')?.dataset.screen))));
    const states = await Promise.all(contenders.map((page) => page.locator('#transfer-app').getAttribute('data-screen')));
    assert.deepEqual([...states].sort(), ['chat', 'error']);
    pages[5] = contenders[states.indexOf('chat')];
    await members(pages[5], 6);
    await Promise.all(pages.map((page) => count(page, 6)));
    const ids = await identities(first);
    for (const page of pages) assert.deepEqual(await identities(page), ids);
  });
  await check('cross-room membership and rename remain isolated; peer changes preserve open editing, draft and attachments', async () => {
    const isolated = await pageFor('browser-isolated'); await open(isolated);
    await isolated.getByRole('button', { name: '创建房间', exact: true }).click(); await screen(isolated, 'chat');
    assert.notEqual(await codeOf(isolated), code); await members(isolated, 1); await rename(isolated, '另一间');
    const before = await identities(first);
    await first.getByRole('button', { name: '关闭成员', exact: true }).click();
    await first.getByLabel('输入消息').fill('六人草稿');
    await first.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'keep.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata only') });
    await members(first, 6); await first.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await first.getByLabel('我的昵称', { exact: true }).fill('编辑未提交');
    await rename(pages[3], '其他成员改名');
    await first.waitForFunction(() => document.querySelector('.transfer-member-dialog')?.textContent.includes('其他成员改名'));
    assert.equal(await first.getByLabel('我的昵称', { exact: true }).inputValue(), '编辑未提交');
    assert.equal(await first.getByLabel('我的昵称', { exact: true }).evaluate((node) => node === document.activeElement), true);
    assert.equal(await first.getByLabel('输入消息').inputValue(), '六人草稿');
    assert.match(await first.locator('[data-pending-files]').textContent(), /keep.txt/);
    assert.deepEqual(await identities(first), before); assert.doesNotMatch(await first.locator('.transfer-member-dialog').textContent(), /另一间/);
    assert.equal(await isolated.locator('.transfer-member-dialog li').count(), 1);
    await first.getByLabel('我的昵称', { exact: true }).press('Escape');
    await isolated.getByRole('button', { name: '关闭成员', exact: true }).click(); await exit(isolated); await isolated.context().close();
  });
  await check('product clipboard copies real code and URL; denied clipboard provides selectable manual fallbacks', async () => {
    await first.getByRole('button', { name: '关闭成员', exact: true }).click();
    await first.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await first.locator('[data-action="copy-code"]').click(); assert.equal(await first.evaluate(() => navigator.clipboard.readText()), code);
    await first.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new DOMException('denied', 'NotAllowedError'); } } }); });
    await first.locator('[data-action="copy-code"]').click();
    await first.waitForFunction(() => document.querySelector('[data-action-feedback]')?.textContent.includes('系统复制'));
    assert.equal(await first.evaluate(() => getSelection().toString()), code);
    await first.setViewportSize({ width: 390, height: 844 }); await first.getByRole('button', { name: '更多', exact: true }).click();
    await first.getByRole('button', { name: '分享', exact: true }).last().click();
    const fallback = first.getByLabel('分享链接', { exact: true });
    assert.equal(await fallback.inputValue(), `${new URL(first.url()).origin}/transfer/?room=${code}`);
    assert.equal(await fallback.evaluate((node) => node.selectionEnd - node.selectionStart), (await fallback.inputValue()).length);
    const updated = first.roomSockets[0].waitForEvent('framereceived', { predicate: ({ payload }) => {
      const frame = JSON.parse(payload); return frame.type === 'peer-list' && frame.members.some((member) => member.displayName === '菜单仍开');
    } });
    await rename(second, '菜单仍开'); await updated;
    assert.equal(await first.getByRole('dialog', { name: '更多操作', exact: true }).isVisible(), true);
    assert.equal(await fallback.evaluate((node) => node.selectionEnd - node.selectionStart), (await fallback.inputValue()).length);
    await first.getByRole('button', { name: '关闭菜单', exact: true }).click(); await first.setViewportSize({ width: 1440, height: 900 });
  });
  for (const page of pages) {
    if (await page.locator('.transfer-member-dialog').count()) await page.getByRole('button', { name: '关闭成员', exact: true }).click();
    await exit(page);
  }
  await Promise.all([...pages, ...contenders].map((page) => page.context().close()));
}
