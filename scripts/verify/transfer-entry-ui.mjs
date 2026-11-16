import assert from 'node:assert/strict';

export async function verifyTransferEntry({ page, context, baseUrl, fresh, roomRequests, textContrast, screenshot, report, pass }) {
  const input = page.getByRole('textbox', { name: '房间码', exact: true });
  const keypad = page.getByRole('group', { name: '房间码数字键盘', exact: true });
  const digit = value => keypad.getByRole('button', { name: `数字 ${value}`, exact: true });
  const clear = () => keypad.getByRole('button', { name: '清空房间码', exact: true });
  const remove = () => keypad.getByRole('button', { name: '删除房间码数字', exact: true });
  const notice = page.locator('#transfer-room-notice');
  const screen = value => page.waitForSelector(`#transfer-app[data-screen="${value}"]`);
  const invalid = ['123456789012', 'Room-123456789012', '1234567', 'abc583921', '583921x', '１２３４５６', '<script>'];
  function assertOneJoin(before) {
    const requests = roomRequests.slice(before);
    assert.equal(requests.filter(url => /^wss?:/.test(url)).length, 1, JSON.stringify(requests));
    assert.equal(requests.filter(url => /^https?:/.test(url)).length, 1, 'One failed socket has one HTTP diagnosis');
  }
  report.roomEntry = { invalid: [], accepted: [], keypad: [] };
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  assert.equal(await page.getByRole('button', { name: '加入', exact: true }).count(), 0);
  assert.equal(await input.count(), 1);
  assert.equal(await page.locator('[data-code-slot]').count(), 6);
  assert.equal(await input.getAttribute('pattern'), '[0-9]{6}');
  assert.equal(await input.getAttribute('autocomplete'), 'one-time-code');
  await input.focus(); await input.press('Enter');
  assert.equal(await input.getAttribute('aria-invalid'), 'true');
  assert.equal(await input.evaluate(el => document.activeElement === el), true);
  for (const method of ['fill', 'paste', 'autofill', 'noncancelable-beforeinput', 'insertText']) {
    for (const value of invalid) {
      await input.fill('');
      const before = roomRequests.length;
      if (method === 'fill') await input.fill(value);
      if (method === 'paste') {
        await page.evaluate(value => navigator.clipboard.writeText(value), value);
        await input.focus(); await page.keyboard.press('Control+V');
      }
      if (method === 'insertText') { await input.focus(); await page.keyboard.insertText(value); }
      if (method === 'autofill' || method === 'noncancelable-beforeinput') {
        await input.evaluate((el, { value, method }) => {
          if (method === 'noncancelable-beforeinput') el.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true, cancelable: false, inputType: 'insertReplacementText', data: value,
          }));
          el.value = value;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: null }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, { value, method });
      }
      await input.press('Enter');
      assert.equal(await input.inputValue(), value, 'The full invalid candidate survives validation');
      assert.equal(await input.getAttribute('aria-invalid'), 'true');
      assert.equal(roomRequests.length, before, `${method}: invalid candidate cannot request a room`);
      if (/123456789012/.test(value)) assert.match(await notice.textContent(), /旧版房间码已失效/);
      report.roomEntry.invalid.push({ method, value, requests: roomRequests.length - before });
    }
  }
  pass('完整非法候选五入口拒绝：旧十二位/前缀/七位/混合串均零房间请求');

  for (const method of ['fill', 'paste', 'autofill', 'noncancelable-beforeinput', 'insertText', 'composition']) {
    for (const value of ['583921', 'Room-583921', ' 58 39 21 ', '000001']) {
      await fresh(page, baseUrl + '/transfer/');
      const before = roomRequests.length;
      await input.evaluate(el => { window.__entryInput = el; window.__entryForm = el.form; });
      if (method === 'fill') await input.fill(value);
      if (method === 'paste') {
        await page.evaluate(value => navigator.clipboard.writeText(value), value);
        await input.focus(); await page.keyboard.press('Control+V');
      }
      if (method === 'insertText') { await input.focus(); await page.keyboard.insertText(value); }
      if (['autofill', 'noncancelable-beforeinput', 'composition'].includes(method)) {
        await input.evaluate((el, { value, method }) => {
          if (method === 'composition') el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
          if (method === 'noncancelable-beforeinput') el.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true, cancelable: false, inputType: 'insertReplacementText', data: value,
          }));
          el.value = value;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
          if (method === 'composition') {
            if (document.getElementById('transfer-app').dataset.screen !== 'lobby') throw new Error('Joined during composition');
            el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
          }
        }, { value, method });
      }
      await screen('error');
      assert.equal(await input.inputValue(), value.replace(/\s/g, '').replace(/^room-/i, ''));
      assert.equal(await input.evaluate(el => el === window.__entryInput && el.form === window.__entryForm), true);
      assert.equal(await input.isEditable(), true);
      assert.match(await notice.textContent(), /暂时无法连接/);
      assertOneJoin(before);
      await input.evaluate(el => {
        el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: false, inputType: 'insertReplacementText', data: el.value }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        el.form.requestSubmit();
      });
      await input.press('Enter');
      assertOneJoin(before);
      report.roomEntry.accepted.push({ method, value, joinAttempts: 1, diagnosticFetches: 1, sameNodes: true, lateEventsIgnored: true });
    }
  }
  const beforeEdit = roomRequests.length;
  await input.fill('583922');
  await screen('error');
  assertOneJoin(beforeEdit);
  assert.equal(await input.inputValue(), '583922');
  assert.equal(await input.evaluate(el => el === window.__entryInput), true);
  pass('六位/Room前缀/空格/前导零六入口一次自动加入，组合结束门控、原节点错误编辑重试与晚事件防重');

  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    for (const theme of ['dark', 'light']) {
      await fresh(page, baseUrl + '/transfer/');
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      if (await keypad.isHidden()) await page.getByRole('button', { name: '屏幕键盘', exact: true }).click();
      await input.fill('0013');
      await input.evaluate(el => el.setSelectionRange(1, 3));
      await digit(9).click();
      assert.equal(await input.inputValue(), '093');
      await remove().click(); assert.equal(await input.inputValue(), '03');
      await input.focus(); await input.evaluate(el => el.setSelectionRange(0, 0));
      await remove().click(); assert.equal(await input.inputValue(), '03');
      await clear().click(); assert.equal(await input.inputValue(), '');
      assert.equal(await page.locator('[data-room-code-status]').textContent(), '房间码已清空');
      await clear().focus(); await page.keyboard.press('Tab');
      assert.equal(await digit(0).evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Space'); assert.equal(await input.inputValue(), '0');
      await clear().click();
      await page.getByRole('button', { name: '使用系统键盘', exact: true }).click();
      assert.equal(await input.getAttribute('inputmode'), 'numeric');
      await page.keyboard.type('00001');
      assert.equal(await input.inputValue(), '00001');
      await input.press('Backspace'); assert.equal(await input.inputValue(), '0000');
      await page.getByRole('button', { name: '屏幕键盘', exact: true }).click();
      assert.equal(await input.getAttribute('inputmode'), 'none');
      assert.equal(await input.inputValue(), '0000');
      await clear().click();
      const before = roomRequests.length;
      for (const [index, value] of [...'000001'].entries()) {
        await digit(value).click();
        if (index < 5) assert.equal(roomRequests.length, before, 'First five page digits make zero requests');
      }
      await screen('error');
      assertOneJoin(before);
      assert.deepEqual(await page.locator('[data-code-slot]').allTextContents(), [...'000001']);
      await page.getByRole('button', { name: '返回', exact: true }).click();
      assert.equal(await input.inputValue(), '');
      await input.fill('1234');
      const box = await input.boundingBox();
      await page.mouse.move(box.x + box.width / 6 * 1.5, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 6 * 3.5, box.y + box.height / 2);
      await page.mouse.up();
      assert.deepEqual(await input.evaluate(el => [el.selectionStart, el.selectionEnd]), [1, 3]);
      await digit(9).click(); assert.equal(await input.inputValue(), '194');
      const targets = await keypad.getByRole('button').evaluateAll(buttons => buttons.map(button => {
        const box = button.getBoundingClientRect(); return { width: box.width, height: box.height };
      }));
      assert.equal(targets.length, 12); assert.ok(targets.every(box => box.width >= 44 && box.height >= 44));
      assert.deepEqual((await textContrast(page)).filter(({ ratio }) => ratio < 4.5), []);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await screenshot(page, `room-keypad-${width}-${theme}`, 'six-digit-page-keypad');
      report.roomEntry.keypad.push({ width, theme, targets, selectionEditing: true, oneAutomaticJoin: true });
    }
  }
  pass('1440/390/320明暗六格与页面键盘，选区/退格/清空/Tab/Space/物理输入/44px和错误原位编辑');
}
