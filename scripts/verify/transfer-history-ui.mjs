import assert from 'node:assert/strict';

// Use actual browser history entries. A same-document traversal has no network
// response, so wait on the early bridge instead of page.goBack's load state.
async function traverse(page, direction) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const history = await cdp.send('Page.getNavigationHistory');
    const entry = history.entries[history.currentIndex + direction];
    assert.ok(entry, 'native history destination exists');
    const before = await page.evaluate(() => window.__historyProbe.events.length);
    await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    await page.waitForFunction(before => window.__historyProbe.events.length > before, before);
  } finally {
    await cdp.detach();
  }
}

async function observe(page, realRoom = false) {
  await page.evaluate(realRoom => {
    const probe = window.__historyProbe = { events: [], preparations: 0, swaps: 0, realRoom,
      root: document.getElementById('transfer-app'), input: document.querySelector('textarea'),
      stream: document.querySelector('[data-message-stream]'), rows: [...document.querySelectorAll('[data-message-id]')],
      scrollTop: document.querySelector('[data-message-stream]')?.scrollTop,
      language: document.querySelector('[data-language][aria-pressed="true"]')?.getAttribute('data-language'),
      pairs: window.__mesh?.pairs.slice(), sockets: window.__mesh?.sockets.slice(), selfId: window.__mesh?.selfId };
    document.addEventListener('rs:before-popstate', event => probe.events.push({
      url: location.href, state: history.state, trusted: event.detail.isTrusted, consumed: event.defaultPrevented,
      dialog: document.querySelector('dialog')?.getAttribute('aria-label') ?? null,
    }));
    document.addEventListener('astro:before-preparation', () => probe.preparations++);
    document.addEventListener('astro:before-swap', () => probe.swaps++);
  }, realRoom);
}

async function identities(page) {
  assert.equal(await page.evaluate(() => {
    const p = window.__historyProbe;
    return p.root === document.getElementById('transfer-app') && p.input === document.querySelector('textarea')
      && p.stream === document.querySelector('[data-message-stream]') && p.rows.every(row => row.isConnected)
      && p.scrollTop === p.stream.scrollTop
      && p.language === document.querySelector('[data-language][aria-pressed="true"]')?.getAttribute('data-language')
      && p.preparations === 0 && p.swaps === 0 && (!p.realRoom || (
        p.selfId === window.__mesh.selfId && p.pairs.length === window.__mesh.pairs.length
        && p.pairs.every((pair, index) => pair === window.__mesh.pairs[index] && pair.pc.connectionState === 'connected'
          && pair.channels.every(channel => channel.readyState === 'open'))
        && p.sockets.every((socket, index) => socket === window.__mesh.sockets[index] && socket.readyState === WebSocket.OPEN)
      ));
  }), true, 'panel history retains the current DOM, room and native resources');
}

export async function verifyRoomPanelHistory(page) {
  await observe(page, true);
  await page.getByLabel('输入消息', { exact: true }).fill('history draft');
  const input = page.getByLabel('输入消息', { exact: true });
  for (const kind of ['members', 'attach']) {
    const trigger = page.locator(`[data-action="${kind}"]`).filter({ visible: true }).first();
    if (kind === 'attach') {
      // Only this history case needs a coarse pointer. Keep Enter-to-send
      // on the desktop RTC watcher for the rest of the native mesh checks.
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
        await page.locator('[data-action="attach"][aria-haspopup="dialog"]').waitFor();
        await trigger.press('Enter');
      } finally {
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
        await cdp.detach();
      }
    } else await trigger.click();
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    await traverse(page, -1);
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await identities(page);
    assert.equal(await input.inputValue(), 'history draft');
    await traverse(page, 1);
    assert.equal(await page.getByRole('dialog').count(), 0);
    await identities(page);
    await traverse(page, -1);
  }
  await input.fill('');
  return page.evaluate(() => ({ events: window.__historyProbe.events, preparations: window.__historyProbe.preparations,
    swaps: window.__historyProbe.swaps, memberId: window.__mesh.selfId,
    nativePairsRetained: window.__mesh.pairs.length, nativeSocketsRetained: window.__mesh.sockets.length }));
}

export async function verifyProtectedPanelHistory(page) {
  // File opening/progress can resize a row just before this probe begins.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => {
    const stream = document.querySelector('[data-message-stream]');
    stream.dispatchEvent(new Event('wheel', { bubbles: true }));
    stream.scrollTop = Math.min(60, stream.scrollHeight - stream.clientHeight);
    stream.dispatchEvent(new Event('scroll'));
  });
  await observe(page);
  const dialogs = [];
  const dismiss = async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); };
  page.on('dialog', dismiss);
  try {
    await page.locator('.transfer-chat-bar [data-action="members"]').click();
    await traverse(page, -1);
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await identities(page);
    assert.deepEqual(dialogs, [], 'panel Back does not ask to leave an active file');
    assert.equal(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
    await page.evaluate(() => {
      const link = document.createElement('a'); link.href = '/about/'; link.textContent = '离开房间页面'; link.id = 'protected-navigation';
      document.getElementById('transfer-app').append(link);
    });
    await page.locator('#protected-navigation').click();
    assert.deepEqual(dialogs, ['confirm'], 'a real page navigation still asks once');
    await identities(page);
    await page.locator('#protected-navigation').evaluate(element => element.remove());
    return page.evaluate(() => ({ events: window.__historyProbe.events, preparations: window.__historyProbe.preparations,
      swaps: window.__historyProbe.swaps, retainedProtection: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })) }));
  } finally {
    page.off('dialog', dismiss);
  }
}

export async function verifyTransferHistory({ browser, baseUrl, fixture, chatFixture, report, pass }) {
  const historyReport = report.history = { layer: 'built Astro page/router, production controller, isolated chat display input, native CDP traversals', checks: [], scenarios: [] };
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  context.setDefaultTimeout(15_000);
  await context.route('**/api/transfer/translation', route => route.fulfill({ json: { revision: 0, available: false } }));
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  });
  const page = await context.newPage();
  const errors = [];
  historyReport.pageErrors = errors;
  page.on('pageerror', error => errors.push(error.message));
  async function fresh() {
    await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
    await fixture(page, structuredClone(chatFixture));
    await observe(page);
    await page.evaluate(() => {
      const state = { ...history.state, custom: { nested: ['retained', 42] }, external: true };
      delete state.__rsTransferPanel;
      history.replaceState(state, '');
    });
  }
  async function check(name, work) {
    await fresh();
    try { await work(); }
    catch (error) {
      historyReport.failure = { name, message: error.message, ...await page.evaluate(() => ({ state: history.state,
        events: window.__historyProbe?.events, preparations: window.__historyProbe?.preparations,
        swaps: window.__historyProbe?.swaps, panel: document.querySelector('dialog')?.outerHTML,
        root: document.getElementById('transfer-app')?.outerHTML.slice(0, 300) })) };
      throw error;
    }
    historyReport.scenarios.push({ name, ...await page.evaluate(() => ({ events: window.__historyProbe.events,
      preparations: window.__historyProbe.preparations, swaps: window.__historyProbe.swaps, state: history.state, url: location.href })) });
    historyReport.checks.push(name);
  }
  async function open(kind) {
    await page.evaluate(() => {
      const state = { ...history.state }; delete state.__rsTransferPanel;
      window.__historyProbe.beforePanelState = state;
    });
    const trigger = page.locator(`[data-action="${kind}"]`).filter({ visible: true }).first();
    if (kind === 'attach') await trigger.tap();
    else await trigger.click();
    await page.getByRole('dialog').waitFor({ state: 'visible' });
  }
  async function closed() {
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await page.waitForFunction(() => history.state.__rsTransferPanel?.panel === false);
    assert.equal(await page.locator('html').evaluate(element => element.classList.contains('rs-lock')), false);
    assert.equal(await page.evaluate(() => document.activeElement?.matches('button') && document.activeElement.checkVisibility()), true);
    assert.equal(await page.evaluate(() => {
      const state = { ...history.state }; delete state.__rsTransferPanel;
      return JSON.stringify(state) === JSON.stringify(window.__historyProbe.beforePanelState);
    }), true, 'all page state fields survive the panel round trip');
    await identities(page);
  }
  try {
    for (const kind of ['members', 'language', 'attach', 'share']) {
      await check(kind + ' native Back', async () => {
        await page.getByLabel('输入消息', { exact: true }).fill('保留历史草稿');
        const state = await page.evaluate(() => history.state);
        await open(kind);
        const panel = await page.evaluate(() => history.state);
        for (const key of Object.keys(state)) assert.deepEqual(panel[key], state[key]);
        await traverse(page, -1);
        await closed();
        assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '保留历史草稿');
      });
    }
    await check('explicit dismissal, retired Forward and repeated cycles', async () => {
      let length;
      for (let i = 0; i < 5; i++) {
        await open('members');
        const currentLength = await page.evaluate(() => history.length);
        length ??= currentLength;
        assert.equal(currentLength, length);
        await page.keyboard.press('Escape');
        await closed();
      }
      assert.equal(await page.evaluate(() => history.length), length);
      await traverse(page, 1);
      assert.equal(await page.getByRole('dialog').count(), 0);
      await identities(page);
      await traverse(page, -1);
      await closed();
    });
    await check('controlled members-to-language replacement retains one history owner', async () => {
      await page.setViewportSize({ width: 320, height: 844 });
      await open('members');
      const before = await page.evaluate(() => ({ length: history.length, owner: history.state.__rsTransferPanel.id }));
      // Exercise shared replacement ownership without claiming an inert header is user reachable.
      await page.evaluate(() => document.querySelector('.transfer-chat-bar [data-action="language"]').click());
      assert.deepEqual(await page.evaluate(() => ({ length: history.length, owner: history.state.__rsTransferPanel.id })), before);
      await traverse(page, -1);
      await closed();
      await page.setViewportSize({ width: 390, height: 844 });
    });
    await check('close and reopen in one click stack', async () => {
      await open('members');
      const id = await page.evaluate(() => history.state.__rsTransferPanel.id);
      await page.evaluate(() => {
        document.querySelector('dialog [data-action="close-dialog"]').click();
        document.querySelector('.transfer-chat-bar [data-action="members"]').click();
      });
      assert.equal(await page.evaluate(() => history.state.__rsTransferPanel.id), id);
      await traverse(page, -1);
      await closed();
    });
    await check('reopen after back starts and before popstate', async () => {
      await open('members');
      await page.evaluate(() => {
        const listener = event => {
          if (event.navigationType !== 'traverse') return;
          navigation.removeEventListener('navigate', listener);
          document.querySelector('.transfer-chat-bar [data-action="members"]').click();
        };
        navigation.addEventListener('navigate', listener);
        document.querySelector('dialog [data-action="close-dialog"]').click();
      });
      await page.waitForFunction(() => window.__historyProbe.events.length === 1 && document.querySelector('dialog #transfer-member-title') && history.state.__rsTransferPanel.panel);
      await identities(page);
      await traverse(page, -1);
      await closed();
    });
    await check('rapid native Back and Forward', async () => {
      for (let i = 0; i < 3; i++) {
        await open('members');
        await traverse(page, -1);
        await traverse(page, 1);
        assert.equal(await page.getByRole('dialog').count(), 0);
        await traverse(page, -1);
      }
      await closed();
    });
    await check('two outstanding native history requests', async () => {
      await open('members');
      const cdp = await context.newCDPSession(page);
      try {
        const snapshot = await cdp.send('Page.getNavigationHistory');
        const back = snapshot.entries[snapshot.currentIndex - 1], forward = snapshot.entries[snapshot.currentIndex];
        await Promise.all([
          cdp.send('Page.navigateToHistoryEntry', { entryId: back.id }),
          cdp.send('Page.navigateToHistoryEntry', { entryId: forward.id }),
        ]);
        await page.waitForFunction(() => window.__historyProbe.events.length > 0);
        await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
        await identities(page);
        assert.equal(await page.getByRole('dialog').count(), 0);
      } finally { await cdp.detach(); }
    });
    await check('reading position and EN survive panel Back', async () => {
      const state = structuredClone(chatFixture);
      state.messages = Array.from({ length: 60 }, (_, i) => ({ id: 'reading-' + i, senderId: 'self-01', senderName: '访客-01', text: '保留阅读位置 ' + i }));
      await fixture(page, state);
      await open('language');
      await page.getByRole('dialog').locator('[data-language="en"]').tap();
      assert.equal(await page.locator('dialog, html.rs-lock').count(), 0);
      assert.equal(await page.locator('[data-action="language"]:focus').count(), 1);
      await page.waitForFunction(() => history.state.__rsTransferPanel?.panel === false);
      await page.evaluate(() => { document.querySelector('[data-message-stream]').scrollTop = 200; });
      await observe(page);
      assert.ok(await page.evaluate(() => window.__historyProbe.scrollTop) > 0);
      assert.equal(await page.evaluate(() => window.__historyProbe.language), 'en');
      await open('members');
      await traverse(page, -1);
      await closed();
    });
    await check('Astro hash entry, panel pair and hash Back Forward', async () => {
      await page.evaluate(() => {
        const link = document.createElement('a'); link.href = '#history-target'; link.textContent = '历史锚点'; link.id = 'history-link';
        document.getElementById('transfer-app').append(link);
      });
      await page.locator('#history-link').click();
      await page.waitForURL('**/#history-target');
      await open('members');
      await traverse(page, -1);
      await closed();
      assert.ok(page.url().endsWith('#history-target'));
      await traverse(page, -1);
      await page.waitForURL(baseUrl + '/transfer/');
      await identities(page);
      await traverse(page, 1);
      await page.waitForURL('**/#history-target');
      await identities(page);
    });
    await check('disposal before queued Back and stale callbacks', async () => {
      await open('members');
      const before = await page.evaluate(() => history.length);
      await page.evaluate(() => {
        window.__oldPanel = document.querySelector('dialog');
        window.__oldPanel.querySelector('[data-action="close-dialog"]').click();
        window.__fixtureCleanup();
      });
      await fixture(page, structuredClone(chatFixture));
      await page.evaluate(() => {
        window.__oldPanel.dispatchEvent(new Event('close'));
        document.dispatchEvent(new CustomEvent('rs:before-popstate', { cancelable: true, detail: new PopStateEvent('popstate', { state: history.state }) }));
      });
      assert.equal(await page.evaluate(() => history.length), before);
      assert.equal(await page.evaluate(() => window.__historyProbe.events.filter(event => event.trusted).length), 0);
      assert.equal(await page.getByLabel('输入消息', { exact: true }).count(), 1);
    });
    await check('remount while an issued native Back is in flight', async () => {
      await open('members');
      await page.evaluate(() => {
        const listener = event => {
          if (event.navigationType !== 'traverse') return;
          navigation.removeEventListener('navigate', listener);
          window.__fixtureCleanup();
          window.__fixtureCleanup = window.__transferController.mountTransferPage(document.getElementById('transfer-app'), window.__fixtureState);
          window.__historyProbe.root = document.getElementById('transfer-app');
          window.__historyProbe.input = document.querySelector('textarea');
          window.__historyProbe.stream = document.querySelector('[data-message-stream]');
          window.__historyProbe.rows = [...document.querySelectorAll('[data-message-id]')];
          window.__historyProbe.scrollTop = window.__historyProbe.stream.scrollTop;
          document.querySelector('.transfer-chat-bar [data-action="members"]').click();
        };
        navigation.addEventListener('navigate', listener);
        document.querySelector('dialog [data-action="close-dialog"]').click();
      });
      await page.waitForFunction(() => window.__historyProbe.events.length === 1 && document.querySelector('dialog #transfer-member-title') && history.state.__rsTransferPanel?.panel);
      await identities(page);
      await traverse(page, -1);
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      await identities(page);
    });
    await check('real soft navigation, Back and soft reentry', async () => {
      await open('members');
      await page.evaluate(() => {
        const link = document.createElement('a'); link.href = '/about/'; link.textContent = '离开'; link.id = 'history-leave';
        document.querySelector('dialog').append(link);
      });
      await page.locator('#history-leave').click();
      await page.waitForURL('**/about/');
      await page.waitForFunction(() => !document.getElementById('transfer-app'));
      assert.equal(await page.locator('html').evaluate(element => element.classList.contains('rs-lock')), false);
      await page.goBack();
      await page.waitForSelector('#transfer-app[data-controller-ready="true"]');
      await fixture(page, structuredClone(chatFixture));
      await observe(page);
      await open('members');
      await traverse(page, -1);
      await identities(page);
      assert.equal(await page.getByRole('dialog').count(), 0);
    });
    // Exercise the History API fallback while the browser still emits native
    // traversals. The Navigation API capability is hidden only from the module.
    await page.addInitScript(() => Object.defineProperty(window, 'navigation', { value: undefined }));
    await check('native Back without Navigation API', async () => {
      await open('members');
      await traverse(page, -1);
      await closed();
    });
    assert.deepEqual(errors, []);
    pass('面板历史16组原生返回/前进、替换、并发关闭重开、阅读/语言、hash、软导航/重入、卸载与无Navigation API通过');
  } finally {
    await context.close();
  }
}
