import assert from 'node:assert/strict';
import { join } from 'node:path';
import { exitTransferRoom, setTranslationLanguage } from './transfer-room-controls.mjs';

const confirmation = page => page.getByRole('dialog', { name: '退出房间？', exact: true });
const more = page => page.getByRole('dialog', { name: '更多操作', exact: true });

export async function openExitConfirmation(page, { waitForAnimations = true } = {}) {
  if (await confirmation(page).isVisible()) return confirmation(page);
  if (!await more(page).isVisible()) await page.getByRole('button', { name: '更多', exact: true }).click();
  await more(page).getByRole('button', { name: '退出房间', exact: true }).click();
  await confirmation(page).waitFor({ state: 'visible' });
  if (waitForAnimations) await confirmation(page).evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
  });
  return confirmation(page);
}

// Actual room/RTC resources are observed without replacing their operations.
export async function verifyExitCancellation(page, { out, matrix = false } = {}) {
  const result = { paths: [], layouts: [], nativeDialogs: [] };
  const nativeDialog = async dialog => { result.nativeDialogs.push(dialog.type()); await dialog.dismiss(); };
  page.on('dialog', nativeDialog);
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.waitForFunction(() => window.__mesh.pairs.length > 0 && window.__mesh.pairs.every(({ pc, channels }) =>
      pc.connectionState === 'connected' && channels.length === 2 && channels.every(channel => channel.readyState === (
        window.fileActivityFixture.mode === 'failed' && channel.label === 'transfer-file-v1' ? 'closed' : 'open'))));
    await page.setViewportSize({ width: 390, height: 844 });
    await setTranslationLanguage(page, 'en');
    await page.getByLabel('输入消息', { exact: true }).fill('退出确认后保留的文字草稿');
    await page.evaluate(() => {
      const input = document.querySelector('[data-file-input="file"]');
      const data = new DataTransfer();
      window.__exitDraftFile = new File(['exit-draft-reference'], 'exit-draft.txt', { type: 'text/plain' });
      data.items.add(window.__exitDraftFile); input.files = data.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const stream = document.querySelector('[data-message-stream]');
      stream.dispatchEvent(new Event('wheel', { bubbles: true }));
      stream.scrollTop = 60;
      stream.dispatchEvent(new Event('scroll'));
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.getByRole('button', { name: '更多', exact: true }).click();
    await page.evaluate(() => {
      const mesh = window.__mesh;
      window.__exitIdentity = { input: document.querySelector('textarea'), stream: document.querySelector('[data-message-stream]'),
        rows: [...document.querySelectorAll('[data-message-id]')], pending: document.querySelector('[data-pending-files]'),
        menu: document.querySelector('dialog'), exit: document.querySelector('[data-action="exit"]'),
        selfId: mesh.selfId, pairs: mesh.pairs.slice(), sockets: mesh.sockets.slice(), preparations: 0,
        pairStates: mesh.pairs.map(({ pc, channels }) => ({ connection: pc.connectionState, channels: channels.map(channel => channel.readyState) })),
        scrollTop: document.querySelector('[data-message-stream]').scrollTop };
      document.addEventListener('astro:before-preparation', () => window.__exitIdentity.preparations++);
    });
    result.nativeBefore = await page.evaluate(() => window.__exitIdentity.pairStates);
    async function retained() {
      await more(page).waitFor({ state: 'visible' });
      const preserved = await page.evaluate(() => {
        const p = window.__exitIdentity, mesh = window.__mesh;
        return {
          input: p.input === document.querySelector('textarea') && p.input.value === '退出确认后保留的文字草稿',
          reading: p.stream === document.querySelector('[data-message-stream]') && p.scrollTop > 0 && p.stream.scrollTop === p.scrollTop,
          rows: p.rows.every(row => row.isConnected),
          pending: p.pending === document.querySelector('[data-pending-files]') && p.pending.textContent.includes('exit-draft.txt'),
          file: window.__readExitDraftReferences().includes(window.__exitDraftFile),
          menu: p.menu === document.querySelector('dialog') && p.exit === document.activeElement,
          grip: p.menu.querySelectorAll('.transfer-dialog-grip').length === 1,
          language: document.querySelector('[data-language="en"]').getAttribute('aria-pressed') === 'true',
          member: p.selfId === mesh.selfId,
          pairs: p.pairs.length > 0 && p.pairs.length === mesh.pairs.length && p.pairs.every((pair, i) =>
            pair === mesh.pairs[i] && pair.pc.connectionState === p.pairStates[i].connection
            && pair.channels.every((channel, j) => channel.readyState === p.pairStates[i].channels[j])),
          sockets: p.sockets.every((socket, i) => socket === mesh.sockets[i] && socket.readyState === WebSocket.OPEN),
          navigation: p.preparations === 0,
          protection: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
        };
      });
      assert.equal(Object.values(preserved).every(Boolean), true, JSON.stringify(preserved));
    }
    for (const path of ['button', 'escape', 'backdrop', 'swipe', 'back']) {
      await openExitConfirmation(page);
      if (path === 'button') await confirmation(page).getByRole('button', { name: '取消', exact: true }).click();
      if (path === 'escape') await page.keyboard.press('Escape');
      if (path === 'backdrop') await page.mouse.click(4, 4);
      if (path === 'swipe') {
        const rect = await page.locator('.transfer-dialog-grip').boundingBox();
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 100 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      }
      if (path === 'back') await page.evaluate(() => history.back());
      await retained();
      result.paths.push(path);
    }
    if (matrix) {
      for (const [width, height] of [[320, 844], [359, 844], [360, 844], [390, 844], [640, 844], [641, 844], [844, 390]]) {
        await page.setViewportSize({ width, height });
        for (const theme of ['dark', 'light']) {
          await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
          const panel = await openExitConfirmation(page);
          const layout = await panel.evaluate(element => ({ bounds: element.getBoundingClientRect().toJSON(),
            radius: getComputedStyle(element).borderTopLeftRadius,
            backdrop: getComputedStyle(element, '::backdrop').backgroundColor,
            controls: [...element.querySelectorAll('button')].map(button => button.getBoundingClientRect().toJSON()),
            overflow: document.documentElement.scrollWidth > innerWidth }));
          assert.equal(layout.overflow, false);
          assert.ok(layout.bounds.left >= 0 && layout.bounds.right <= width + 1 && layout.bounds.top >= 0 && layout.bounds.bottom <= height + 1);
          assert.equal(layout.radius, width <= 640 ? '20px' : '8px');
          assert.equal(layout.backdrop, 'rgba(0, 0, 0, 0.4)');
          assert.ok(layout.controls.every(rect => rect.width >= 44 && rect.height >= 44));
          assert.equal(await panel.getByRole('button', { name: '取消', exact: true }).evaluate(element => element === document.activeElement), true);
          const buttons = panel.getByRole('button');
          await buttons.last().focus(); await page.keyboard.press('Tab');
          assert.equal(await buttons.first().evaluate(element => element === document.activeElement && getComputedStyle(element).outlineStyle !== 'none'), true);
          await page.keyboard.press('Shift+Tab');
          assert.equal(await buttons.last().evaluate(element => element === document.activeElement), true);
          const image = join(out, `exit-${width}-${theme}.png`);
          await page.screenshot({ path: image, animations: 'disabled' });
          result.layouts.push({ width, height, theme, image, ...layout });
          await page.keyboard.press('Escape');
          await more(page).waitFor({ state: 'visible' });
        }
      }
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 390, height: 844 });
      await openExitConfirmation(page);
      assert.equal(await confirmation(page).evaluate(element => getComputedStyle(element).animationName), 'none');
      await page.setViewportSize({ width: 641, height: 844 });
      await page.keyboard.press('Escape');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      result.paths.push('responsive-reduced-motion');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => {
        window.__exitClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          writeText: () => new Promise(resolve => { window.__exitClipboardResolve = resolve; }),
        } });
      });
      await more(page).getByRole('button', { name: '分享', exact: true }).click();
      await openExitConfirmation(page);
      await page.evaluate(async () => { window.__exitClipboardResolve(); await Promise.resolve(); });
      await page.keyboard.press('Escape');
      assert.equal(await more(page).getByRole('button', { name: '分享', exact: true }).isEnabled(), true,
        'a detached share button must settle busy state before the menu is restored');
      assert.equal(await more(page).locator('[data-share-fallback]').count(), 0);
      await page.evaluate(() => {
        if (window.__exitClipboardDescriptor) Object.defineProperty(navigator, 'clipboard', window.__exitClipboardDescriptor);
        else delete navigator.clipboard;
      });
      result.paths.push('share-settles-while-confirming');
      const rect = await page.locator('.transfer-dialog-grip').boundingBox();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 30 }] });
      await more(page).getByRole('button', { name: '退出房间', exact: true }).evaluate(button => { button.click(); button.click(); });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      await page.keyboard.press('Escape');
      assert.equal(await more(page).evaluate(element => !element.hasAttribute('data-dragging') && !element.style.getPropertyValue('--transfer-dialog-drag')), true);
      result.paths.push('replace-dragging-menu-and-repeat-exit');
    }
    // Trial keeps the room and cannot accept the destructive confirmation.
    await exitTransferRoom(page, { trial: true });
    assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), 'chat');
    assert.equal(await confirmation(page).count(), 0);
    await page.waitForFunction(() => history.state?.__rsTransferPanel?.panel === false);
    if (matrix) {
      await openExitConfirmation(page);
      await page.evaluate(() => {
        window.__replacedConfirmation = document.querySelector('[data-confirm-exit]');
        document.querySelector('[data-action="members"]').click();
        window.__replacedConfirmation.click();
      });
      await page.getByRole('dialog', { name: '成员', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => history.state?.__rsTransferPanel?.panel === false);
      assert.equal(await page.getByRole('dialog').count(), 0);
      await openExitConfirmation(page);
      await page.evaluate(() => history.back());
      await more(page).waitFor();
      await page.evaluate(() => history.back());
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      await page.evaluate(() => history.forward());
      await page.waitForFunction(() => history.state?.__rsTransferPanel?.panel === true);
      assert.equal(await page.getByRole('dialog').count(), 0);
      await page.evaluate(() => history.back());
      await page.waitForFunction(() => history.state?.__rsTransferPanel?.panel === false);
      result.paths.push('replacement-and-back-back-forward');
    }
    assert.deepEqual(result.nativeDialogs, []);
    await page.setViewportSize({ width: 390, height: 844 });
    return result;
  } finally {
    page.off('dialog', nativeDialog);
    await cdp.detach();
  }
}

export async function verifyConfirmedExit(page, { newRoom = false, double = false, sinkStartIndex = 0, beforeConfirm } = {}) {
  await openExitConfirmation(page);
  if (beforeConfirm) await beforeConfirm(page);
  await page.evaluate(() => { window.__staleExitButton = document.querySelector('[data-confirm-exit]'); });
  const leavesBefore = await page.evaluate(() => window.fileActivityFixture.leaves);
  if (double) await page.evaluate(() => { window.__staleExitButton.click(); window.__staleExitButton.click(); });
  else await exitTransferRoom(page);
  await page.waitForSelector('#transfer-app[data-screen=lobby]');
  await page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed'
    && channels.every(channel => channel.readyState === 'closed')) && window.__mesh.sockets.every(socket => socket.readyState === WebSocket.CLOSED));
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  assert.equal(await page.evaluate(() => window.fileActivityFixture.leaves), leavesBefore + 1);
  assert.equal(await page.evaluate(() => window.fileActivityFixture.wakeRequests === window.fileActivityFixture.wakeReleases), true);
  if (newRoom) {
    await page.getByRole('button', { name: '创建房间', exact: true }).click();
    await page.waitForSelector('#transfer-app[data-screen=chat]');
  }
  const memberId = await page.evaluate(() => window.__mesh.selfId);
  await page.evaluate(() => { window.__staleExitButton.click(); window.fileActivityFixture.releaseOpen?.(); window.fileActivityFixture.releaseWrite?.(); });
  await page.waitForFunction(start => window.fileActivityFixture.sinks.slice(start).every(sink => sink.aborts > 0), sinkStartIndex);
  assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), newRoom ? 'chat' : 'lobby');
  assert.equal(await page.evaluate(() => window.__mesh.selfId), memberId);
  assert.equal(await page.evaluate(() => window.fileActivityFixture.leaves), leavesBefore + 1);
  return page.evaluate(() => ({ screen: document.getElementById('transfer-app').dataset.screen,
    sinks: window.fileActivityFixture.sinks, failures: window.fileActivityFixture.failures,
    leaves: window.fileActivityFixture.leaves, memberId: window.__mesh.selfId,
    wakeRequests: window.fileActivityFixture.wakeRequests, wakeReleases: window.fileActivityFixture.wakeReleases }));
}

export async function verifyNativeExitNavigation(page, base, kind) {
  const result = { kind, dialogs: [] };
  const memberId = await page.evaluate(() => window.__mesh.selfId);
  const run = async accept => {
    const event = page.waitForEvent('dialog');
    let work;
    if (kind === 'reload') work = page.reload({ waitUntil: 'domcontentloaded' }).catch(error => {
      if (accept) throw error;
    });
    else if (kind === 'traverse') work = page.evaluate(() => history.go(-2));
    else work = page.locator('#exit-navigation-link').evaluate(link => link.click());
    const dialog = await event;
    assert.equal(dialog.type(), kind === 'reload' ? 'beforeunload' : 'confirm');
    result.dialogs.push({ type: dialog.type(), accept });
    if (accept) await dialog.accept(); else await dialog.dismiss();
    await work;
  };
  if (kind === 'link') await page.evaluate(() => {
    const link = document.createElement('a'); link.href = '/about/'; link.id = 'exit-navigation-link'; link.textContent = '离开页面';
    document.getElementById('transfer-app').append(link);
  });
  // A real navigation from the confirmation must dispose it without restoring more.
  await openExitConfirmation(page);
  // Traverse skips the same-URL panel entry. The link uses DOM activation
  // because native modal hit testing excludes its background hit target.
  await run(false);
  assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), 'chat');
  assert.equal(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  if (kind === 'link') await page.locator('#exit-navigation-link').waitFor();
  await run(true);
  if (kind === 'reload') {
    await page.waitForSelector('#transfer-app[data-controller-ready=true][data-screen=chat]');
    assert.equal(await page.evaluate(() => window.__mesh.selfId), memberId);
    result.resumedAfterReload = true;
  } else await page.waitForURL(base + '/about/');
  assert.equal(await page.getByRole('dialog').count(), 0);
  return result;
}
