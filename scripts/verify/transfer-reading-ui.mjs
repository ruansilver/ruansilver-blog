import { setTranslationLanguage } from './transfer-room-controls.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyTransferReading({ browser, baseUrl, fixture, chatFixture, output, report, pass, textContrast }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  await context.addInitScript(() => {
    const viewport = new EventTarget();
    viewport.offsetTop = 0; viewport.scale = 1;
    Object.defineProperty(viewport, 'height', { get: () => viewport.heightOverride ?? innerHeight });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    window.__readingViewport = viewport;
  });
  await context.route('**/api/transfer/translation', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ revision: 0, available: false }),
  }));
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const longChat = { ...chatFixture, messages: Array.from({ length: 45 }, (_, index) => ({
    id: 'reading-' + index, senderId: 'peer-02', senderName: '访客-02',
    text: '可选择的原文 ' + index + '\n保留阅读位置与正文节点。', delivery: '等待确认',
    displayedAtMs: 1_790_000_000_000 + index * 1000,
  })).concat({ id: 'reading-file', senderId: 'peer-03', senderName: '访客-03',
    file: { name: 'reading.txt', size: 1000, progress: 1, phase: 'transferring' } }) };
  async function mount() {
    await fixture(page, structuredClone(longChat));
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
  }
  async function position(distance) {
    return page.evaluate(distance => {
      const root = document.getElementById('transfer-app');
      const stream = root.querySelector('[data-message-stream]');
      const originalViewport = stream.clientHeight;
      stream.scrollTop = stream.scrollHeight - originalViewport - distance;
      const requestedTop = stream.scrollTop;
      const originalDistance = stream.scrollHeight - originalViewport - requestedTop;
      stream.dispatchEvent(new Event('scroll'));
      return { top: stream.scrollTop, requestedTop, originalDistance,
        distance: stream.scrollHeight - stream.clientHeight - stream.scrollTop,
        reservedHeight: originalViewport - stream.clientHeight };
    }, distance);
  }
  async function settle() {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  try {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    report.reading = { layer: 'production modules with controlled view inputs and browser layout', boundaries: [], layouts: [] };
    for (const distance of [79, 80, 81]) {
      for (const kind of ['text', 'file', 'system']) {
        await mount();
        const before = await position(distance);
        assert.equal(before.originalDistance, distance, 'scroll reaches the requested boundary before the latest control is laid out');
        assert.equal(before.top, before.requestedTop, 'showing the latest control preserves the reading position');
        assert.equal(before.distance, distance + before.reservedHeight);
        if (distance >= 80) assert.ok(before.reservedHeight >= 44);
        else assert.equal(before.reservedHeight, 0);
        const result = await page.evaluate(kind => {
          const root = document.getElementById('transfer-app');
          const stream = root.querySelector('[data-message-stream]');
          const message = { id: 'new-' + kind, senderId: 'peer-03', senderName: '访客-03' };
          if (kind === 'text') message.text = '新消息';
          if (kind === 'file') message.file = { name: 'new.txt', size: 20, progress: 0, phase: 'offered' };
          if (kind === 'system') message.system = 'joined';
          window.__fixtureState.messages.push(message);
          window.__transferView.renderMessages(root, window.__fixtureState);
          return { top: stream.scrollTop, distance: stream.scrollHeight - stream.clientHeight - stream.scrollTop,
            latest: root.querySelector('[data-action=latest]').textContent, hidden: root.querySelector('[data-action=latest]').hidden };
        }, kind);
        if (distance < 80) assert.ok(result.distance <= 1, JSON.stringify(result));
        else { assert.equal(result.top, before.top); assert.equal(result.latest, '↓ 新消息'); assert.equal(result.hidden, false); }
        report.reading.boundaries.push({ distance, kind, ...result });
      }
    }
    await page.getByRole('button', { name: '↓ 新消息', exact: true }).focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.getByLabel('输入消息').evaluate(node => node === document.activeElement), true);
    assert.equal(await page.locator('[data-action=latest]').isHidden(), true);
    pass('严格79/80/81px文本、文件、系统行跟随与新消息入口，用户滚动保持位置，回末清反馈并恢复焦点');

    await mount();
    await position(600);
    const updates = await page.evaluate(() => {
      const root = document.getElementById('transfer-app');
      const stream = root.querySelector('[data-message-stream]');
      const state = window.__fixtureState;
      const view = window.__transferView;
      const message = state.messages[0];
      message.translation = { state: 'translated', text: '译文保持稳定' };
      view.renderMessages(root, state);
      const original = stream.querySelector('[data-translation-original]');
      original.open = true;
      view.restoreMessageScroll(root);
      const text = original.querySelector('.transfer-message-text p').firstChild;
      const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 5);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      const body = stream.querySelector('.transfer-message-text');
      const row = body.closest('article');
      stream.focus({ preventScroll: true });
      const top = stream.scrollTop;
      const animations = row.getAnimations();
      let maxDrift = 0;
      for (let index = 0; index < 100; index++) {
        state.messages.at(-1).file.progress = index;
        view.updateFileMessage(root, state.messages.at(-1));
        message.translation.text = '译文更新 ' + index + '\n' + '增加高度\n'.repeat(index % 4);
        view.renderMessages(root, state);
        view.updateMessageDelivery(root, message.id, '接收确认 '.repeat(index % 7 + 1));
        state.members[1].name = '昵称'.repeat(index % 5 + 1);
        view.updateRoomMembers(root, state);
        maxDrift = Math.max(maxDrift, Math.abs(stream.scrollTop - top));
      }
      return { maxDrift, bodyStable: body === stream.querySelector('.transfer-message-text'),
        originalStable: original === stream.querySelector('[data-translation-original]'), selected: selection.toString(),
        focused: document.activeElement === stream, animationStable: animations.every(animation => row.getAnimations().includes(animation)),
        noUnread: root.querySelector('[data-action=latest]').textContent !== '↓ 新消息' };
    });
    assert.equal(updates.maxDrift, 0); assert.equal(updates.bodyStable, true); assert.equal(updates.originalStable, true);
    assert.equal(updates.selected, '可选择的原'); assert.equal(updates.focused, true); assert.equal(updates.animationStable, true); assert.equal(updates.noUnread, true);
    report.reading.updates = updates;
    for (const distance of [0, 600]) {
      await mount(); await position(distance);
      await page.evaluate(() => {
        const state = window.__fixtureState;
        state.messages[0].translation = { state: 'translated', text: '已翻译' };
        state.messages.at(-1).file.receivers = [{ id: 'receiver', name: '接收端', progress: 30, complete: false },
          { id: 'other', name: '另一端', progress: 60, complete: false }];
        window.__transferView.renderMessages(document.getElementById('transfer-app'), state);
      });
      for (const selector of ['[data-translation-original] summary', '.transfer-receivers summary']) {
        // focus without scrolling the old-message reader to the summary.
        const before = await page.locator('[data-message-stream]').evaluate(node => node.scrollTop);
        await page.locator(selector).evaluate(node => { node.focus({ preventScroll: true }); node.click(); });
        await settle();
        const result = await page.locator('[data-message-stream]').evaluate(node => ({ top: node.scrollTop,
          distance: node.scrollHeight - node.clientHeight - node.scrollTop }));
        if (distance === 0) assert.ok(result.distance <= 1, JSON.stringify(result));
        else assert.equal(result.top, before);
      }
    }
    pass('100次进度、翻译、delivery和昵称更新保留位置、原文选区、焦点与节点，原文和接收详情原生toggle覆盖贴底与阅读');

    for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }, { width: 320, height: 844 },
      { width: 844, height: 390 }, { width: 780, height: 276 }]) {
      await page.setViewportSize(size);
      for (const distance of [0, 600]) {
        await mount(); await position(distance);
        const before = await page.locator('[data-message-stream]').evaluate(node => node.scrollTop);
        async function checkLayout() {
          await settle();
          const geometry = await page.locator('[data-message-stream]').evaluate(node => ({ top: node.scrollTop,
            distance: node.scrollHeight - node.clientHeight - node.scrollTop }));
          if (distance === 0) assert.ok(geometry.distance <= 1, JSON.stringify({ size, geometry }));
          else assert.equal(geometry.top, before, JSON.stringify({ size, geometry, before }));
        }
        await page.getByLabel('输入消息').fill('输入增高\n'.repeat(9)); await checkLayout();
        await page.getByLabel('选择文件', { exact: true }).setInputFiles({ name: 'reading-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') });
        await checkLayout();
        await page.getByLabel('输入消息').fill(''); await checkLayout();
        await page.getByRole('button', { name: '移除 reading-draft.txt', exact: true }).evaluate(node => node.click()); await checkLayout();
        await page.evaluate(() => {
          const root = document.getElementById('transfer-app');
          window.__readingNotices = window.__transferView.createComposerNotices(root);
          window.__readingNotices.set('turn', '中继额度保护已生效。经中继传输的文件可能中断，直连传输可继续。', 'error');
          window.__readingNotices.set('signaling', '正在恢复房间连接，现有传输可继续', 'warn');
          window.__readingNotices.set('translation', '已启用翻译，收到的文字将提交第三方翻译服务。');
        }); await checkLayout();
        const toggle = page.getByRole('button', { name: '展开提示', exact: true });
        if (size.width <= 640) {
          const collapsed = await page.locator('[data-notice-lines]').evaluate(node => ({ height: node.clientHeight, line: parseFloat(getComputedStyle(node).lineHeight), full: node.scrollHeight }));
          assert.ok(collapsed.height <= collapsed.line * 2 + 1, JSON.stringify(collapsed));
          assert.ok(collapsed.full > collapsed.height);
          await toggle.evaluate(node => node.click()); await checkLayout();
          assert.equal(await page.locator('[data-action=toggle-notices]').getAttribute('aria-expanded'), 'true');
          await page.getByRole('button', { name: '收起提示', exact: true }).evaluate(node => node.click()); await checkLayout();
        }
        await page.evaluate(() => {
          window.__readingNotices.set('signaling', '');
          window.__readingNotices.set('translation', '');
          window.__readingNotices.set('turn', '');
        }); await checkLayout();
        const result = await page.locator('[data-message-stream]').evaluate(node => ({ top: node.scrollTop,
          distance: node.scrollHeight - node.clientHeight - node.scrollTop }));
        if (distance === 0) assert.ok(result.distance <= 1, JSON.stringify({ size, result }));
        else assert.equal(result.top, before, JSON.stringify({ size, result, before }));
        report.reading.layouts.push({ size, distance, ...result });
      }
    }
    pass('五尺寸贴底和阅读状态下输入增缩、附件增删、提示显示/展开/清除保持阅读，手机两行与44px展开入口');

    for (const distance of [0, 600]) {
      await page.setViewportSize({ width: 1280, height: 800 }); await mount(); await position(distance);
      const top = await page.locator('[data-message-stream]').evaluate(node => node.scrollTop);
      const samples = [];
      async function sample(name) {
        await settle();
        const value = await page.locator('[data-message-stream]').evaluate(node => ({ top: node.scrollTop,
          distance: node.scrollHeight - node.clientHeight - node.scrollTop }));
        if (distance === 0) assert.ok(value.distance <= 1, JSON.stringify({ name, value }));
        else assert.equal(value.top, top, JSON.stringify({ name, value, top }));
        samples.push({ name, ...value });
      }
      await page.setViewportSize({ width: 390, height: 844 }); await sample('width-observer');
      await page.evaluate(() => {
        document.querySelector('textarea').style.lineHeight = '34px';
        document.fonts.dispatchEvent(new Event('loadingdone'));
      }); await sample('font-composer');
      for (const viewport of [{ heightOverride: 480, offsetTop: 100, scale: 1 },
        { heightOverride: 400, offsetTop: 150, scale: 1 }, { heightOverride: 300, offsetTop: 80, scale: 2 },
        { heightOverride: undefined, offsetTop: 0, scale: 1 }]) {
        await page.evaluate(viewport => { Object.assign(window.__readingViewport, viewport); window.__readingViewport.dispatchEvent(new Event('resize')); }, viewport);
        await sample('viewport-' + viewport.scale + '-' + viewport.offsetTop);
      }
      report.reading.layouts.push({ distance, samples });
    }
    const scrollRace = await page.evaluate(async () => {
      const root = document.getElementById('transfer-app');
      const stream = root.querySelector('[data-message-stream]');
      window.__transferView.scrollToLatestMessage(root);
      stream.style.height = (stream.clientHeight - 100) + 'px';
      stream.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -250 }));
      stream.scrollTop -= 250;
      const top = stream.scrollTop;
      stream.dispatchEvent(new Event('scroll'));
      window.__transferView.restoreMessageScroll(root);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { top, after: stream.scrollTop };
    });
    assert.equal(scrollRace.after, scrollRace.top);
    report.reading.scrollRace = scrollRace;
    await fixture(page, { ...structuredClone(longChat), messages: longChat.messages.map(message => ({
      id: 'system-' + message.id, senderId: message.senderId, senderName: message.senderName, system: 'joined',
    })) });
    await settle();
    await position(300);
    const systemOnly = await page.evaluate(() => {
      const root = document.getElementById('transfer-app');
      window.__fixtureState.messages.push({ id: 'system-only-new', senderId: 'peer-03', senderName: '访客-03', system: 'left' });
      window.__transferView.updateRoomMembers(root, window.__fixtureState);
      return root.querySelector('[data-action=latest]').textContent;
    });
    assert.equal(systemOnly, '↓ 新消息');
    pass('宽度observer、字体、VV偏移/键盘/缩放保留旧跟随，布局后用户滚动优先，纯系统历史新增反馈');


    await page.setViewportSize({ width: 390, height: 844 }); await mount();
    const noticeResults = await page.evaluate(async () => {
      const root = document.getElementById('transfer-app');
      const notices = window.__transferView.createComposerNotices(root);
      notices.set('translation', '翻译服务告知');
      notices.set('file-capability', '文件协议不可用', 'warn');
      notices.set('signaling', '正在重连', 'warn');
      notices.set('turn', '中继已暂停', 'error');
      notices.set('file-cleanup', '清理失败', 'error');
      notices.set('text-submit', '发送失败', 'error');
      notices.set('file-submit', '附件已排队');
      notices.set('file-receive', '文件接收未开始', 'warn');
      const active = () => [...root.querySelectorAll('[data-notice-lines] .transfer-notice')]
        .filter(node => !node.hidden).sort((a, b) => Number(a.style.order) - Number(b.style.order)).map(node => node.textContent);
      const ordered = active();
      let mutations = 0;
      const observer = new MutationObserver(records => { mutations += records.filter(record => record.type === 'childList' || record.type === 'characterData').length; });
      observer.observe(root.querySelector('[data-notice-lines]'), { subtree: true, childList: true, characterData: true });
      for (let index = 0; index < 100; index++) notices.set('turn', '中继已暂停', 'error');
      await Promise.resolve(); observer.disconnect();
      const survivors = [];
      for (const source of ['file-receive', 'signaling', 'file-capability', 'text-submit', 'file-submit', 'translation', 'turn']) {
        notices.set(source, ''); survivors.push(active());
      }
      notices.set('file-cleanup', '');
      notices.set('turn', '持续风险说明'.repeat(30), 'error');
      root.querySelector('[data-action=toggle-notices]').focus();
      notices.set('turn', '');
      const focusRecovered = document.activeElement === root.querySelector('textarea');
      return { ordered, mutations, survivors, focusRecovered, hidden: root.querySelector('[data-notice-panel]').hidden };
    });
    assert.deepEqual(noticeResults.ordered, ['清理失败', '中继已暂停', '发送失败', '正在重连', '文件协议不可用', '文件接收未开始', '附件已排队', '翻译服务告知']);
    assert.equal(noticeResults.mutations, 0);
    assert.ok(noticeResults.survivors.every(items => items.includes('清理失败')));
    assert.deepEqual(noticeResults.survivors[0], noticeResults.ordered.filter(text => text !== '文件接收未开始'));
    assert.equal(noticeResults.hidden, true);
    assert.equal(noticeResults.focusRecovered, true);
    report.reading.notices = noticeResults;
    report.reading.noticeContrast = [];
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 }); await mount();
      await page.evaluate(() => {
        const notices = window.__transferView.createComposerNotices(document.getElementById('transfer-app'));
        notices.set('turn', '中继已暂停，请保持直连传输。', 'error');
        notices.set('signaling', '正在恢复房间连接，现有传输可继续', 'warn');
        notices.set('translation', '已启用翻译，收到的文字将提交第三方翻译服务。');
      });
      await page.getByRole('button', { name: '展开提示', exact: true }).click();
      for (const theme of ['dark', 'light']) {
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        const contrast = await textContrast(page);
        const minimum = Math.min(...contrast.map(item => item.ratio));
        assert.ok(minimum >= 4.5, JSON.stringify({ width, theme, minimum, contrast: contrast.filter(item => item.ratio < 4.5) }));
        report.reading.noticeContrast.push({ width, theme, minimum });
        await page.screenshot({ path: join(output, 'reading-notices-' + width + '-' + theme + '.png'), animations: 'disabled' });
      }
    }

    // The mounted controller owns these sources. Input clears its own send error
    // while the translation disclosure remains active.
    await mount();
    await setTranslationLanguage(page, 'en');
    await page.getByLabel('输入消息').fill('发送失败草稿');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    assert.match(await page.locator('[data-compose-notice]').textContent(), /暂时无法发送/);
    await page.getByLabel('输入消息').fill('修改后');
    assert.doesNotMatch(await page.locator('[data-compose-notice]').textContent(), /暂时无法发送/);
    assert.match(await page.locator('[data-compose-notice]').textContent(), /第三方/);
    await page.screenshot({ path: join(output, 'reading-mobile-notice.png'), animations: 'disabled' });
    pass('八类提示按来源和严重度排序、接收与发送独立恢复、清理失败持续、100次相同提示零文本播报更新，输入仅清文字提交反馈');

    await page.waitForFunction(() => document.querySelectorAll('#transfer-app [data-message-enter]').length === 0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await page.locator('.transfer-message').evaluateAll(rows => rows.flatMap(row => row.getAnimations()).length), 0);
    const motion = await page.evaluate(() => {
      const root = document.getElementById('transfer-app');
      const state = window.__fixtureState;
      state.messages.push({ id: 'motion-new', senderId: 'peer-02', senderName: '访客-02', text: '轻微进入' });
      window.__transferView.renderMessages(root, state);
      const row = root.querySelector('[data-message-id="motion-new"]');
      const frames = row.getAnimations().flatMap(animation => animation.effect.getKeyframes());
      return { name: getComputedStyle(row).animationName, frames };
    });
    assert.equal(motion.name, 'transfer-message-fade');
    assert.ok(motion.frames.every(frame => !frame.transform || frame.transform === 'none'));
    report.reading.motion = motion;
    const cleanup = await page.evaluate(async () => {
      const root = document.getElementById('transfer-app');
      const scroll = root.querySelector('[data-message-stream]');
      const details = root.querySelector('details');
      window.__fixtureCleanup();
      let updates = 0;
      const observer = new MutationObserver(records => { updates += records.length; });
      observer.observe(root, { subtree: true, childList: true, attributes: true });
      scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
      details?.dispatchEvent(new Event('toggle', { bubbles: true }));
      window.dispatchEvent(new Event('resize'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      observer.disconnect();
      return { updates, children: root.childElementCount };
    });
    assert.deepEqual(cleanup, { updates: 0, children: 0 });
    assert.deepEqual(errors, []);
    report.reading.cleanup = cleanup;
    pass('新行160ms反馈、既有行不重播、reduced-motion去位移，卸载后scroll/toggle/observer/RAF零DOM更新');
  } finally { await context.close(); }
}
