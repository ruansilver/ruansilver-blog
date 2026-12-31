import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyTransferHeader({ browser, baseUrl, fixture, chatFixture, output, report, pass, textContrast }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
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
  report.header = { layer: 'production controller and view with controlled room and translation inputs', layouts: [], states: [], paths: [], language: [], screenshots: [], contrast: [], keyboard: [], exitAppearance: [], directExit: [] };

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
    await page.getByRole('button', { name: '翻译显示语言', exact: true }).click();
    await group.waitFor({ state: 'visible' });
    return group;
  }
  async function selectLanguage(value) {
    const mobile = await page.locator('.transfer-chat-bar [data-action="language"]').isVisible();
    const group = await languageGroup();
    await group.getByRole('button', { name: { original: '原文', en: 'EN', zh: '中' }[value], exact: true }).click();
    assert.equal(await page.locator(`.transfer-chat-bar [data-language="${value}"]`).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('dialog').count(), 0);
    if (mobile) {
      await page.waitForFunction(() => history.state.__rsTransferPanel?.panel === false);
      assert.equal(await page.locator('[data-action="language"]:focus').count(), 1);
      assert.equal(await page.locator('[data-language-label]').textContent(), { original: '原文', en: 'EN', zh: '中' }[value]);
    }
    const selected = await page.locator('[data-language][aria-pressed="true"]').evaluateAll(buttons => buttons.map(button => button.dataset.language));
    assert.ok(selected.length > 0 && selected.every(language => language === value), JSON.stringify(selected));
    const descriptions = await page.locator('[data-action="language"]').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-description')));
    assert.ok(descriptions.every(description => description === `当前显示${{ original: '原文', en: 'EN', zh: '中' }[value]}`));
    report.header.language.push({ width: page.viewportSize().width, value, synchronizedControls: selected.length });
  }

  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    const fullChat = structuredClone(chatFixture);
    fullChat.members.push(...Array.from({ length: 3 }, (_, index) => ({ id: 'peer-0' + (index + 4), name: '访客-0' + (index + 4), connection: 'connected' })));
    const layoutConnections = [
      { connection: 'connected', path: 'direct' }, { connection: 'connected', path: 'relay' },
      { connection: 'connected', path: 'unknown' }, { connection: 'connecting' }, { connection: 'failed' },
    ];
    fullChat.members.slice(1).forEach((member, index) => Object.assign(member, layoutConnections[index]));
    fullChat.connection = 'partial';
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
          return { header: bounds(header), controls: controls.map(button => {
              const rect = bounds(button), hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
              return { label: button.getAttribute('aria-label') || button.textContent.trim(), action: button.dataset.action ?? null,
                reachable: button === hit || button.contains(hit), ...rect };
            }),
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
        assert.equal(layout.mobileLanguage, width <= 640);
        assert.equal(layout.desktopLanguage, width > 640);
        for (const control of layout.controls) {
          assert.ok(control.width >= 44 && control.height >= 44, JSON.stringify({ width, control }));
          assert.equal(control.reachable, true, JSON.stringify({ width, control }));
          assert.ok(control.x >= layout.header.x && control.right <= layout.header.right + 1, JSON.stringify({ width, control, header: layout.header }));
          assert.ok(control.y >= layout.header.y && control.bottom <= layout.header.bottom + 1);
        }
        const overlaps = layout.controls.flatMap((left, index) => layout.controls.slice(index + 1)
          .filter(right => Math.min(left.right, right.right) - Math.max(left.x, right.x) > 1
            && Math.min(left.bottom, right.bottom) - Math.max(left.y, right.y) > 1)
          .map(right => [left.label, right.label]));
        assert.deepEqual(overlaps, [], JSON.stringify({ width, theme, overlaps }));
        const exitBounds = layout.controls.find(control => control.action === 'exit');
        const membersBounds = layout.controls.find(control => control.action === 'members');
        assert.equal(layout.controls.at(-1).action, 'exit');
        assert.ok(exitBounds.x - membersBounds.right >= 8, JSON.stringify({ width, exitBounds, membersBounds }));
        const centers = layout.controls.map(control => control.y + control.height / 2);
        assert.ok(Math.max(...centers) - Math.min(...centers) <= 1, JSON.stringify({ width, layout }));
        assert.equal(await page.locator('[data-room-code-value]').textContent(), '000000');
        assert.equal(await page.locator('[data-action="copy-code"]').getAttribute('aria-label'), '复制房间号 000000');
        assert.equal(await page.locator('.transfer-chat-bar [data-action="share"] svg').count(), 1);
        assert.equal(await page.locator('.transfer-chat-bar [data-action="exit"]').count(), 1);
        assert.equal(await page.locator('.transfer-chat-bar [data-action="exit"] svg').count(), 1);
        assert.equal(await page.locator('.transfer-chat-bar [data-action="more"]').count(), 0);
        assert.equal(await page.locator('[data-connection-label]').textContent(), '部分混合路径');
        const description = await page.getByRole('button', { name: '成员，6/6', exact: true }).getAttribute('aria-describedby');
        assert.equal(description, 'transfer-connection-detail');
        assert.equal(await page.locator('#' + description).textContent(), '5 位其他成员，直连 1，中继 1，路径未知 1，连接中 1，离线 1');
        const controls = page.locator('.transfer-chat-bar button').filter({ visible: true });
        for (let index = 0; index < await controls.count(); index++) {
          const control = controls.nth(index);
          await control.focus();
          await page.keyboard.press('Tab');
          await page.keyboard.press('Shift+Tab');
          const focus = await control.evaluate(button => ({ focused: document.activeElement === button,
            outlineStyle: getComputedStyle(button).outlineStyle, outlineWidth: parseFloat(getComputedStyle(button).outlineWidth) }));
          assert.equal(focus.focused, true, JSON.stringify({ width, theme, index, focus }));
          assert.ok(focus.outlineStyle !== 'none' && focus.outlineWidth >= 2, JSON.stringify({ width, theme, index, focus }));
        }
        report.header.keyboard.push({ width, height, theme, controls: await controls.count(), bidirectional: true });
        const samples = await textContrast(page, true);
        assert.deepEqual(samples.filter(({ ratio, minimum }) => ratio < minimum), [], JSON.stringify({ width, theme, samples }));
        report.header.contrast.push({ width, height, theme, minimum: Math.min(...samples.map(({ ratio }) => ratio)), textNodes: samples.length,
          iconSamples: samples.filter(({ minimum }) => minimum === 3) });
        report.header.layouts.push({ width, height, theme, ...layout });
        await page.mouse.move(0, 0);
        await page.getByLabel('输入消息', { exact: true }).focus();
        const exit = page.locator('.transfer-chat-bar [data-action="exit"]');
        const normal = await exit.evaluate(button => ({ color: getComputedStyle(button).color,
          shareColor: getComputedStyle(document.querySelector('.transfer-chat-bar [data-action="share"]')).color,
          separator: getComputedStyle(button, '::before').borderLeftWidth }));
        assert.equal(normal.color, normal.shareColor);
        assert.ok(parseFloat(normal.separator) >= 1);
        await exit.hover();
        const tooltip = exit.getByRole('tooltip');
        await tooltip.waitFor({ state: 'visible' });
        const appearance = await exit.evaluate(button => {
          const label = button.querySelector('[role="tooltip"]'), rect = label.getBoundingClientRect(), style = getComputedStyle(button);
          return { color: style.color, tooltipText: label.textContent, tooltipVisible: getComputedStyle(label).visibility === 'visible',
            tooltipOpacity: getComputedStyle(label).opacity, tooltipBounds: rect.toJSON(),
            tooltipFits: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight };
        });
        const rgb = appearance.color.match(/[\d.]+/g).map(Number);
        assert.notEqual(appearance.color, normal.color);
        assert.ok(rgb[0] > rgb[1] * 1.5 && rgb[0] > rgb[2] * 1.5 && rgb[0] < 220, JSON.stringify(appearance));
        assert.equal(appearance.tooltipText, '退出房间');
        assert.ok(appearance.tooltipVisible && appearance.tooltipFits && Number(appearance.tooltipOpacity) > 0);
        report.header.exitAppearance.push({ width, height, theme, normal, ...appearance });
        await screenshot(`header-${width}x${height}-${theme}`, 'single-row-header-direct-exit-hover');
        await page.mouse.move(0, 0);
        if (width === 390 || width === 1920) {
          await page.getByRole('button', { name: '成员，6/6', exact: true }).click();
          assert.deepEqual(await page.locator('[data-member-status]').allTextContents(), ['本机', '直连', '中继', '路径未知', '连接中', '离线']);
          const memberSamples = await textContrast(page);
          assert.deepEqual(memberSamples.filter(({ ratio }) => ratio < 4.5), []);
          report.header.contrast.push({ width, height, theme, panel: 'members', minimum: Math.min(...memberSamples.map(({ ratio }) => ratio)), textNodes: memberSamples.length });
          await screenshot(`member-paths-${width}x${height}-${theme}`, 'member-path-states');
          await page.keyboard.press('Escape');
        }
      }
    }
    pass('20组亮暗尺寸的六人部分混合路径头部与成员面板，单行44px控件、完整可访问说明、双向Tab与AA文本成立');

    const pathCases = [
      { name: 'solo', peers: [], summary: '等待成员加入', counts: [0, 0, 0, 0, 0] },
      { name: 'direct', peers: [['connected', 'direct'], ['connected', 'direct']], summary: '直连', counts: [2, 0, 0, 0, 0] },
      { name: 'relay', peers: [['connected', 'relay'], ['connected', 'relay']], summary: '中继', counts: [0, 2, 0, 0, 0] },
      { name: 'mixed', peers: [['connected', 'direct'], ['connected', 'relay']], summary: '混合路径', counts: [1, 1, 0, 0, 0] },
      { name: 'legacy-no-path', peers: [['connected'], ['connected']], summary: '路径未知', counts: [0, 0, 2, 0, 0] },
      { name: 'explicit-unknown', peers: [['connected', 'unknown']], summary: '路径未知', counts: [0, 0, 1, 0, 0] },
      { name: 'direct-unknown', peers: [['connected', 'direct'], ['connected']], summary: '部分直连', counts: [1, 0, 1, 0, 0] },
      { name: 'relay-unknown', peers: [['connected', 'relay'], ['connected', 'unknown']], summary: '部分中继', counts: [0, 1, 1, 0, 0] },
      { name: 'mixed-unknown', peers: [['connected', 'direct'], ['connected', 'relay'], ['connected']], summary: '部分混合路径', counts: [1, 1, 1, 0, 0] },
      { name: 'direct-connecting', peers: [['connected', 'direct'], ['connecting', 'relay']], summary: '部分直连', counts: [1, 0, 0, 1, 0] },
      { name: 'relay-offline', peers: [['connected', 'relay'], ['failed', 'direct']], summary: '部分中继', counts: [0, 1, 0, 0, 1] },
      { name: 'mixed-offline', peers: [['connected', 'direct'], ['connected', 'relay'], ['disconnected', 'direct']], summary: '部分混合路径', counts: [1, 1, 0, 0, 1] },
      { name: 'unknown-connecting', peers: [['connected'], ['joined', 'direct']], summary: '部分连通 · 路径未知', counts: [0, 0, 1, 1, 0] },
      { name: 'unknown-offline', peers: [['connected', 'unknown'], ['failed', 'relay']], summary: '部分连通 · 路径未知', counts: [0, 0, 1, 0, 1] },
      { name: 'connecting', peers: [['connecting'], ['joined']], summary: '连接中', counts: [0, 0, 0, 2, 0] },
      { name: 'connecting-offline', peers: [['connecting'], ['disconnected']], summary: '连接中 · 部分离线', counts: [0, 0, 0, 1, 1] },
      { name: 'offline', peers: [['failed', 'direct'], ['disconnected', 'relay']], summary: '离线', counts: [0, 0, 0, 0, 2] },
      { name: 'healthy-p2p-signaling-disconnected', connection: 'disconnected', peers: [['connected', 'direct']], summary: '直连', counts: [1, 0, 0, 0, 0] },
      { name: 'healthy-p2p-signaling-failed', connection: 'failed', peers: [['connected', 'relay']], summary: '中继', counts: [0, 1, 0, 0, 0] },
    ];
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const sample of pathCases) {
      const members = [{ ...chatFixture.members[0], path: 'relay' }, ...sample.peers.map(([connection, path], index) => ({
        id: 'path-peer-' + index, name: '同名成员', connection, ...(path ? { path } : {}),
      }))];
      await fixture(page, { ...structuredClone(chatFixture), connection: sample.connection ?? 'connected', members, messages: [] });
      const [direct, relay, unknown, connecting, offline] = sample.counts;
      const detail = sample.peers.length ? `${sample.peers.length} 位其他成员，直连 ${direct}，中继 ${relay}，路径未知 ${unknown}，连接中 ${connecting}，离线 ${offline}` : '等待成员加入';
      const presence = page.getByRole('button', { name: `成员，${members.length}/6`, exact: true });
      assert.equal(await page.locator('[data-connection-label]').textContent(), sample.summary, sample.name);
      assert.equal(await page.locator('#transfer-connection-detail').textContent(), detail, sample.name);
      assert.equal(await presence.getAttribute('title'), sample.summary === detail ? detail : sample.summary + '。' + detail, sample.name);
      assert.equal(await presence.getAttribute('aria-describedby'), 'transfer-connection-detail', sample.name);
      await presence.click();
      const statuses = ['本机', ...sample.peers.map(([connection, path]) => connection === 'connected'
        ? ({ direct: '直连', relay: '中继' }[path] ?? '路径未知') : ['failed', 'disconnected'].includes(connection) ? '离线' : '连接中')];
      assert.deepEqual(await page.locator('[data-member-status]').allTextContents(), statuses, sample.name);
      const identities = await page.locator('.transfer-member-id').allTextContents();
      assert.equal(new Set(identities).size, members.length, sample.name);
      report.header.paths.push({ name: sample.name, summary: sample.summary, detail, statuses, identities });
      await page.keyboard.press('Escape');
    }
    pass('19种成员路径组合覆盖直连/中继/混合/未知/连接中/离线，旧无path输入、同名ID和健康P2P优先成立');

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
    const pathIncrement = await page.evaluate(() => {
      const root = document.getElementById('transfer-app'), state = window.__fixtureState;
      const stream = root.querySelector('[data-message-stream]'), beforeScroll = stream.scrollTop;
      const input = root.querySelector('[data-rename-input]'), draft = root.querySelector('textarea');
      const file = root.querySelector('[data-pending-files] li'), dialog = root.querySelector('.transfer-member-dialog');
      const rows = [...stream.querySelectorAll('[data-message-id]')], bodies = [...stream.querySelectorAll('.transfer-message-text')];
      const members = [...dialog.querySelectorAll('li')];
      const observer = new MutationObserver(() => {});
      observer.observe(root, { attributes: true, childList: true, characterData: true, subtree: true });
      state.members[1].path = 'direct';
      state.members[2].path = 'relay';
      window.__transferView.updateRoomConnection(root, state);
      const changed = observer.takeRecords();
      const inside = (record, selector) => (record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement)?.closest(selector);
      const messageMutations = changed.filter(record => inside(record, '[data-message-stream]')).length;
      const liveMutations = changed.filter(record => inside(record, '[data-connection-label]')).length;
      for (let index = 0; index < 3; index++) window.__transferView.updateRoomConnection(root, structuredClone(state));
      const sameValueMutations = observer.takeRecords().map(record => ({ type: record.type, attribute: record.attributeName, target: record.target.nodeName }));
      observer.disconnect();
      return { beforeScroll, afterScroll: stream.scrollTop, messageMutations, liveMutations, sameValueMutations,
        summary: root.querySelector('[data-connection-label]').textContent,
        rowsStable: rows.every((row, index) => row === stream.querySelectorAll('[data-message-id]')[index]),
        bodiesStable: bodies.every((body, index) => body === stream.querySelectorAll('.transfer-message-text')[index]),
        membersStable: members.every((member, index) => member === dialog.querySelectorAll('li')[index]),
        dialogStable: dialog === root.querySelector('.transfer-member-dialog'),
        inputStable: input === root.querySelector('[data-rename-input]'), focused: document.activeElement === input,
        draftStable: draft === root.querySelector('textarea'), fileStable: file === root.querySelector('[data-pending-files] li') };
    });
    assert.ok(pathIncrement.beforeScroll > 0, JSON.stringify(pathIncrement));
    assert.equal(pathIncrement.beforeScroll, pathIncrement.afterScroll);
    assert.equal(pathIncrement.messageMutations, 0, JSON.stringify(pathIncrement));
    assert.equal(pathIncrement.liveMutations, 1, JSON.stringify(pathIncrement));
    assert.deepEqual(pathIncrement.sameValueMutations, []);
    assert.equal(pathIncrement.summary, '部分混合路径');
    for (const field of ['rowsStable', 'bodiesStable', 'membersStable', 'dialogStable', 'inputStable', 'focused', 'draftStable', 'fileStable']) {
      assert.equal(pathIncrement[field], true, field);
    }
    assert.equal(await page.getByLabel('我的昵称', { exact: true }).inputValue(), '尚未保存的昵称');
    assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '成员变化时保留输入草稿');
    report.header.pathIncrement = pathIncrement;
    pass('路径变化只更新头部和成员状态，消息树零mutation；同值三次整树零mutation、零重复live播报，昵称焦点及非零阅读草稿稳定');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('[data-connection-label]').textContent(), '部分混合路径');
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
    await selectLanguage('zh');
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
    pass('桌面与320/390手机独立语言入口状态同步，原文清除译文，跨入口切换代际丢弃旧EN晚结果');

    const exit = page.locator('.transfer-chat-bar [data-action="exit"]');
    await page.locator('.transfer-chat-bar [data-action="members"]').focus();
    await page.keyboard.press('Tab');
    assert.equal(await exit.evaluate(button => document.activeElement === button), true);
    assert.notEqual(await exit.evaluate(button => getComputedStyle(button).outlineStyle), 'none');
    assert.equal(await exit.getByRole('tooltip').isVisible(), true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const animations = await page.locator('.transfer-chat-bar').evaluate(header => header.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running').length);
    assert.equal(animations, 0);
    pass('顶部退出与分享常态同色，暗红hover与键盘tooltip、成员分隔及reduced-motion成立');

    const touchContext = await browser.newContext({ viewport: { width: 320, height: 844 }, hasTouch: true });
    await touchContext.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 0, available: false } }));
    const touchPage = await touchContext.newPage();
    touchPage.on('pageerror', error => errors.push(error.message));
    await touchPage.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    try {
      for (const [width, activation] of [[320, 'click'], [359, 'Enter'], [640, 'Space'], [1280, 'click'], [320, 'tap'], [359, 'tap']]) {
        const target = activation === 'tap' ? touchPage : page;
        await target.setViewportSize({ width, height: 844 });
        await fixture(target, structuredClone(chatFixture));
        await target.getByLabel('输入消息', { exact: true }).fill('退出时清除文字草稿');
        await target.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'direct-exit-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') });
        await target.evaluate(() => {
          window.__exitProbeObserver?.abort();
          window.__exitProbeObserver = new AbortController();
          window.__directExitClicks = [];
          document.addEventListener('click', event => {
            if (event.target instanceof Element && event.target.closest('.transfer-chat-bar [data-action="exit"]')) {
              window.__directExitClicks.push({ trusted: event.isTrusted, detail: event.detail, pointerType: event.pointerType });
            }
          }, { capture: true, signal: window.__exitProbeObserver.signal });
        });
        const dialogs = [];
        const rejectDialog = async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); };
        target.on('dialog', rejectDialog);
        try {
          const control = target.locator('.transfer-chat-bar [data-action="exit"]');
          if (activation === 'click') await control.click();
          else if (activation === 'tap') await control.tap();
          else {
            await target.locator('.transfer-chat-bar [data-action="members"]').focus();
            await target.keyboard.press('Tab');
            assert.equal(await control.evaluate(button => document.activeElement === button), true);
            await target.keyboard.press(activation);
          }
          await target.waitForSelector('#transfer-app[data-screen="lobby"]');
          const clicks = await target.evaluate(() => window.__directExitClicks);
          assert.equal(clicks.length, 1);
          assert.equal(clicks[0].trusted, true);
          assert.deepEqual(dialogs, []);
          assert.equal(await target.locator('dialog').count(), 0);
          assert.equal(await target.locator('[data-pending-files] li').count(), 0);
          assert.equal(await target.locator('html').evaluate(root => root.classList.contains('rs-lock')), false);
          report.header.directExit.push({ width, activation, clicks, nativeDialogs: dialogs, appDialogs: 0,
            boundary: 'isolated chat with real draft/controller; native leave and disposal are checked by product scenarios' });
        } finally { target.off('dialog', rejectDialog); }
      }
    } finally { await touchContext.close(); }
    assert.deepEqual(errors, []);
    pass('320/359/640/桌面鼠标、Tab后Enter/Space与原生模拟触屏均单次可信点击直接退出，无应用或浏览器确认且清除草稿');
  } finally {
    for (const held of heldResponses) held.release();
    await context.close();
  }
}
