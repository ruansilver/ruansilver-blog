import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyTransferHeader({ browser, baseUrl, fixture, chatFixture, output, report, pass }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
  context.setDefaultTimeout(20_000);
  const errors = [], requests = [], heldResponses = new Set();
  let holdEnglish = false;
  await context.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 1, available: true } }));
  await context.route('**/api/transfer/translate', async route => {
    const body = route.request().postDataJSON();
    requests.push(body);
    let held;
    if (holdEnglish && body.targetLanguage === 'en') {
      holdEnglish = false;
      held = {};
      held.promise = new Promise(resolve => { held.release = resolve; });
      held.done = new Promise(resolve => { held.complete = resolve; });
      heldResponses.add(held);
      await held.promise;
    }
    try {
      await route.fulfill({ json: { revision: 1, text: body.targetLanguage === 'en' ? 'English result' : '中文结果' } });
    } finally {
      if (held) { heldResponses.delete(held); held.complete(); }
    }
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  report.header = { layer: 'production controller and view with controlled room and translation inputs', layouts: [], states: [], language: [], screenshots: [] };

  async function settle() {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
  }
  async function screenshot(name, kind) {
    const path = join(output, name + '.png');
    await page.screenshot({ path, animations: 'disabled' });
    report.header.screenshots.push({ path, kind, viewport: page.viewportSize() });
    report.screenshots.push({ path, kind, viewport: page.viewportSize() });
  }
  async function languageGroup() {
    const group = page.getByRole('group', { name: '翻译显示语言', exact: true }).filter({ visible: true });
    if (await group.count()) return group;
    if (page.viewportSize().width < 360) {
      await page.getByRole('button', { name: '更多', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: '翻译显示语言', exact: true }).click();
    } else {
      await page.getByRole('button', { name: '翻译显示语言', exact: true }).click();
    }
    await group.waitFor({ state: 'visible' });
    return group;
  }
  async function selectLanguage(value) {
    const group = await languageGroup();
    await group.getByRole('button', { name: { original: '原文', en: 'EN', zh: '中' }[value], exact: true }).click();
    assert.equal(await group.locator(`[data-language="${value}"]`).getAttribute('aria-pressed'), 'true');
    const selected = await page.locator('[data-language][aria-pressed="true"]').evaluateAll(buttons => buttons.map(button => button.dataset.language));
    assert.ok(selected.length > 0 && selected.every(language => language === value), JSON.stringify(selected));
    const descriptions = await page.locator('[data-action="language"]').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-description')));
    assert.ok(descriptions.every(description => description === `当前显示${{ original: '原文', en: 'EN', zh: '中' }[value]}`));
    report.header.language.push({ width: page.viewportSize().width, value, synchronizedControls: selected.length });
    if (await page.getByRole('dialog').count()) await page.keyboard.press('Escape');
  }

  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    const fullChat = structuredClone(chatFixture);
    fullChat.members.push(...Array.from({ length: 3 }, (_, index) => ({ id: 'peer-0' + (index + 4), name: '访客-0' + (index + 4), connection: 'connected' })));
    for (const [width, height] of [[320, 844], [359, 844], [360, 844], [390, 844], [640, 844], [641, 844], [768, 1024], [1100, 800], [1920, 1080], [844, 390]]) {
      await page.setViewportSize({ width, height });
      for (const theme of ['dark', 'light']) {
        await fixture(page, structuredClone(fullChat));
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        await settle();
        const layout = await page.locator('.transfer-chat-bar').evaluate(header => {
          const bounds = element => { const { x, y, width, height, right, bottom } = element.getBoundingClientRect(); return { x, y, width, height, right, bottom }; };
          const visible = element => element.checkVisibility({ visibilityProperty: true });
          const controls = [...header.querySelectorAll('button')].filter(visible);
          return { header: bounds(header), controls: controls.map(button => ({ label: button.getAttribute('aria-label') || button.textContent.trim(), ...bounds(button) })),
            mobileLanguage: Boolean(header.querySelector('[data-action="language"]')?.checkVisibility({ visibilityProperty: true })),
            desktopLanguage: Boolean(header.querySelector('.transfer-language-segments')?.checkVisibility({ visibilityProperty: true })),
            documentOverflow: document.documentElement.scrollWidth > innerWidth,
            headerOverflow: header.scrollWidth > header.clientWidth + 1,
            avatarCount: header.querySelectorAll('[data-member-avatar]').length,
            memberCount: header.querySelector('[data-member-count]').textContent };
        });
        assert.equal(layout.documentOverflow, false, JSON.stringify({ width, theme, layout }));
        assert.equal(layout.headerOverflow, false, JSON.stringify({ width, theme, layout }));
        assert.equal(layout.memberCount, '6/6');
        assert.equal(layout.avatarCount, 3);
        assert.equal(layout.mobileLanguage, width >= 360 && width <= 640);
        assert.equal(layout.desktopLanguage, width > 640);
        for (const control of layout.controls) {
          assert.ok(control.width >= 44 && control.height >= 44, JSON.stringify({ width, control }));
          assert.ok(control.x >= layout.header.x && control.right <= layout.header.right + 1, JSON.stringify({ width, control, header: layout.header }));
          assert.ok(control.y >= layout.header.y && control.bottom <= layout.header.bottom + 1);
        }
        const centers = layout.controls.map(control => control.y + control.height / 2);
        assert.ok(Math.max(...centers) - Math.min(...centers) <= 1, JSON.stringify({ width, layout }));
        assert.equal(await page.locator('[data-room-code-value]').textContent(), '000000');
        assert.equal(await page.locator('[data-action="copy-code"]').getAttribute('aria-label'), '复制房间号 000000');
        assert.equal(await page.locator('.transfer-chat-bar [data-action="share"] svg').count(), 1);
        assert.equal(await page.locator('.transfer-chat-bar [data-action="exit"]').count(), 0);
        report.header.layouts.push({ width, height, theme, ...layout });
        await screenshot(`header-${width}x${height}-${theme}`, 'single-row-header');
      }
    }
    pass('320/359/360/390/640/641/768/1100/1920与844横屏亮暗，六人头部单行、44px控件、头像人数与分段语言断点成立');

    report.header.focusAcrossBreakpoints = [];
    for (const width of [320, 641]) {
      await page.setViewportSize({ width: 390, height: 844 });
      await fixture(page, structuredClone(chatFixture));
      await page.getByRole('button', { name: '翻译显示语言', exact: true }).click();
      await page.getByRole('dialog', { name: '翻译显示语言', exact: true }).waitFor({ state: 'visible' });
      await page.setViewportSize({ width, height: 844 });
      await settle();
      await page.keyboard.press('Escape');
      assert.equal(await page.getByRole('dialog').count(), 0);
      const focused = await page.evaluate(() => {
        const active = document.activeElement;
        return { tagName: active.tagName, action: active.dataset.action ?? null, language: active.dataset.language ?? null,
          inHeader: Boolean(active.closest('.transfer-chat-bar')), visible: active.checkVisibility({ visibilityProperty: true }) };
      });
      report.header.focusAcrossBreakpoints.push({ fromWidth: 390, toWidth: width, ...focused });
    }
    assert.ok(report.header.focusAcrossBreakpoints.every(({ tagName, inHeader, visible }) => tagName === 'BUTTON' && inHeader && visible),
      JSON.stringify(report.header.focusAcrossBreakpoints));
    pass('390打开语言面板后跨320/641断点，Escape关闭将焦点返回可见头部控件');

    await page.setViewportSize({ width: 1280, height: 800 });
    const reading = { ...structuredClone(chatFixture), messages: Array.from({ length: 40 }, (_, index) => ({
      id: 'header-reading-' + index, senderId: 'peer-02', senderName: '访客-02', text: '保留成员变化前的阅读位置 ' + index,
      displayedAtMs: 1_790_000_000_000 + index * 1000,
    })) };
    await fixture(page, reading);
    await settle();
    await page.getByLabel('输入消息', { exact: true }).fill('成员变化时保留输入草稿');
    await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'header-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('metadata') });
    await page.locator('[data-message-stream]').evaluate(stream => { stream.scrollTop = 100; stream.dispatchEvent(new Event('scroll')); });
    await page.getByRole('button', { name: '成员，3/6', exact: true }).click();
    await page.getByRole('button', { name: '修改我的昵称', exact: true }).click();
    await page.getByLabel('我的昵称', { exact: true }).fill('尚未保存的昵称');
    const increment = await page.evaluate(() => {
      const root = document.getElementById('transfer-app'), state = window.__fixtureState;
      const draft = root.querySelector('textarea'), file = root.querySelector('[data-pending-files] li');
      const input = root.querySelector('[data-rename-input]'), stream = root.querySelector('[data-message-stream]');
      const avatars = [...root.querySelectorAll('[data-member-avatar]')];
      const before = stream.scrollTop;
      state.members[1].name = state.members[0].name;
      state.members.push({ id: 'new-peer', name: '新增成员', connection: 'connecting' });
      state.connection = 'partial';
      window.__transferView.updateRoomMembers(root, state);
      return { before, after: stream.scrollTop, draftStable: draft === root.querySelector('textarea'), fileStable: file === root.querySelector('[data-pending-files] li'),
        inputStable: input === root.querySelector('[data-rename-input]'), focused: document.activeElement === input,
        avatarsStable: avatars.every(avatar => avatar.isConnected), memberCount: root.querySelector('[data-member-count]').textContent,
        names: [...root.querySelectorAll('.transfer-member-dialog li')].map(item => item.textContent) };
    });
    assert.equal(increment.before, increment.after);
    assert.equal(increment.draftStable && increment.fileStable && increment.inputStable && increment.focused && increment.avatarsStable, true);
    assert.equal(increment.memberCount, '4/6');
    assert.equal(await page.getByLabel('我的昵称', { exact: true }).inputValue(), '尚未保存的昵称');
    assert.ok(increment.names.some(name => name.includes('访客-01 · r-02')), JSON.stringify(increment.names));
    assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '成员变化时保留输入草稿');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('button', { name: '成员，4/6', exact: true }).getAttribute('title'), '部分连通');
    report.header.memberIncrement = increment;
    pass('成员增量更新人数与同名身份，头像节点、未提交昵称、文字附件草稿及阅读位置保持');

    for (const state of ['connecting', 'joined', 'partial', 'connected', 'failed', 'disconnected']) {
      await page.evaluate(state => {
        window.__fixtureState.connection = state;
        window.__transferView.updateRoomMembers(document.getElementById('transfer-app'), window.__fixtureState);
      }, state);
      assert.equal(await page.locator('#transfer-app').getAttribute('data-connection'), state);
      const title = await page.locator('[data-action="members"]').getAttribute('title');
      assert.ok(title.length > 0);
      report.header.states.push({ state, title, label: await page.locator('[data-connection-label]').textContent() });
    }
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) } });
    });
    await page.locator('[data-action="copy-code"]').click();
    await page.waitForFunction(() => document.querySelector('[data-action-feedback]')?.textContent.includes('复制失败'));
    const selection = await page.evaluate(() => {
      const selected = getSelection(), value = document.querySelector('[data-room-code-value]');
      return { text: selected.toString(), insideCode: value.contains(selected.anchorNode) && value.contains(selected.focusNode) };
    });
    assert.deepEqual(selection, { text: '000000', insideCode: true });
    report.header.copySelection = selection;
    pass('连接状态沿实际view输入更新，复制拒绝只选择六位码子节点');

    await fixture(page, { ...structuredClone(chatFixture), messages: [{ id: 'header-language', senderId: 'peer-02', senderName: '访客-02', text: 'Hello 世界' }] });
    await selectLanguage('en');
    await page.waitForFunction(() => document.querySelector('[data-message-id="header-language"] > .transfer-message-text')?.textContent === 'English result');
    await page.setViewportSize({ width: 390, height: 844 });
    let group = await languageGroup();
    assert.equal(await group.locator('[data-language="en"]').getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('Escape');
    await selectLanguage('original');
    assert.equal(await page.locator('[data-message-id="header-language"] > .transfer-message-text').textContent(), 'Hello 世界');
    assert.equal(await page.locator('[data-translation-original], [data-translation-status]').count(), 0);
    await fixture(page, { ...structuredClone(chatFixture), messages: [{ id: 'header-language', senderId: 'peer-02', senderName: '访客-02', text: 'Hello 世界' }] });
    holdEnglish = true;
    await selectLanguage('en');
    await page.waitForFunction(() => document.querySelector('[data-translation-status]')?.textContent === '正在翻译，先显示原文');
    await page.setViewportSize({ width: 320, height: 844 });
    group = await languageGroup();
    assert.equal(await group.locator('[data-language="en"]').getAttribute('aria-pressed'), 'true');
    await group.getByRole('button', { name: '中', exact: true }).click();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('[data-message-id="header-language"] > .transfer-message-text')?.textContent === '中文结果');
    const replies = [...heldResponses];
    for (const held of replies) held.release();
    await Promise.all(replies.map(held => held.done));
    await settle();
    assert.equal(await page.locator('[data-message-id="header-language"] > .transfer-message-text').textContent(), '中文结果');
    await page.setViewportSize({ width: 641, height: 844 });
    assert.equal(await page.getByRole('group', { name: '翻译显示语言', exact: true }).locator('[data-language="zh"]').getAttribute('aria-pressed'), 'true');
    await selectLanguage('original');
    assert.equal(await page.locator('[data-translation-original], [data-translation-status]').count(), 0);
    report.header.translationRequests = requests;
    pass('桌面/手机语言面板/<360更多的语言状态同步，原文清除译文，跨入口切换代际丢弃旧EN晚结果');

    await page.getByRole('button', { name: '更多', exact: true }).focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    assert.notEqual(await page.getByRole('button', { name: '更多', exact: true }).evaluate(button => getComputedStyle(button).outlineStyle), 'none');
    await page.getByRole('button', { name: '更多', exact: true }).click();
    const exit = page.getByRole('dialog').getByRole('button', { name: '退出房间', exact: true });
    assert.equal(await exit.evaluate(button => button.classList.contains('transfer-danger')), true);
    await page.keyboard.press('Escape');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const animations = await page.locator('.transfer-chat-bar').evaluate(header => header.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running').length);
    assert.equal(animations, 0);
    assert.deepEqual(errors, []);
    pass('头部键盘focus-visible、更多菜单危险色退出和reduced-motion成立且零页面异常');
  } finally {
    for (const held of heldResponses) held.release();
    await context.close();
  }
}
