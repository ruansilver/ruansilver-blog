import assert from 'node:assert/strict';
import { join } from 'node:path';
import { exitTransferRoom, setTranslationLanguage } from './transfer-room-controls.mjs';

const members = page => page.getByRole('dialog', { name: '成员', exact: true });

export async function openRoomMembersPanel(page, { waitForAnimations = true } = {}) {
  if (!await members(page).isVisible()) await page.locator('.transfer-chat-bar [data-action="members"]').click();
  await members(page).waitFor({ state: 'visible' });
  if (waitForAnimations) await members(page).evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
  });
  return members(page);
}

// The removed exit confirmation has no cancel paths. The retained member panel
// still exercises modal/history dismissal without changing live file owners,
// queued intent, drafts, reading position, native channels or navigation guards.
export async function verifyRoomPanelPreservation(page, { out, matrix = false } = {}) {
  const result = { paths: [], layouts: [], nativeDialogs: [] };
  const nativeDialog = async dialog => { result.nativeDialogs.push(dialog.type()); await dialog.dismiss(); };
  page.on('dialog', nativeDialog);
  const cdp = matrix ? await page.context().newCDPSession(page) : null;
  try {
    await page.waitForFunction(() => window.__mesh.pairs.length > 0 && window.__mesh.pairs.every(({ pc, channels }) =>
      pc.connectionState === 'connected' && channels.length === 2 && channels.every(channel => channel.readyState === (
        window.fileActivityFixture.mode === 'failed' && channel.label === 'transfer-file-v1' ? 'closed' : 'open'))));
    await page.setViewportSize({ width: 390, height: 844 });
    await setTranslationLanguage(page, 'en');
    await page.getByLabel('输入消息', { exact: true }).fill('关闭成员面板后保留的文字草稿');
    await page.evaluate(() => {
      const input = document.querySelector('[data-file-input="file"]');
      const data = new DataTransfer();
      window.__exitDraftFile = new File(['exit-draft-reference'], 'exit-draft.txt', { type: 'text/plain' });
      data.items.add(window.__exitDraftFile); input.files = data.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const stream = document.querySelector('[data-message-stream]');
      stream.dispatchEvent(new Event('wheel', { bubbles: true }));
      stream.scrollTop = 60; stream.dispatchEvent(new Event('scroll'));
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.evaluate(() => {
      const mesh = window.__mesh;
      window.__exitIdentity = { input: document.querySelector('textarea'), stream: document.querySelector('[data-message-stream]'),
        rows: [...document.querySelectorAll('[data-message-id]')], pending: document.querySelector('[data-pending-files]'),
        trigger: document.querySelector('.transfer-chat-bar [data-action="members"]'),
        selfId: mesh.selfId, pairs: mesh.pairs.slice(), sockets: mesh.sockets.slice(), preparations: 0,
        pairStates: mesh.pairs.map(({ pc, channels }) => ({ connection: pc.connectionState, channels: channels.map(channel => channel.readyState) })),
        scrollTop: document.querySelector('[data-message-stream]').scrollTop };
      document.addEventListener('astro:before-preparation', () => window.__exitIdentity.preparations++);
    });
    result.nativeBefore = await page.evaluate(() => window.__exitIdentity.pairStates);
    async function retained() {
      await members(page).waitFor({ state: 'hidden' });
      await page.waitForFunction(() => history.state?.__rsTransferPanel?.panel === false);
      const preserved = await page.evaluate(() => {
        const p = window.__exitIdentity, mesh = window.__mesh;
        return {
          input: p.input === document.querySelector('textarea') && p.input.value === '关闭成员面板后保留的文字草稿',
          reading: p.stream === document.querySelector('[data-message-stream]') && p.scrollTop > 0 && p.stream.scrollTop === p.scrollTop,
          rows: p.rows.every(row => row.isConnected),
          pending: p.pending === document.querySelector('[data-pending-files]') && p.pending.textContent.includes('exit-draft.txt'),
          file: window.__readExitDraftReferences().includes(window.__exitDraftFile),
          focus: p.trigger === document.activeElement,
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
    // Keep CDP swipe coverage in its dedicated layout/gesture case. Mixing
    // that driver with later Playwright taps can suppress Chrome's click
    // even on a plain dialog; request cases retain their native tap proof.
    for (const path of ['button', 'escape', 'backdrop', ...(matrix ? ['swipe'] : []), 'back']) {
      const panel = await openRoomMembersPanel(page);
      if (path === 'button') await panel.getByRole('button', { name: '关闭成员', exact: true }).click();
      if (path === 'escape') await page.keyboard.press('Escape');
      if (path === 'backdrop') await page.mouse.click(4, 4);
      if (path === 'swipe') {
        const rect = await page.locator('.transfer-dialog-grip').boundingBox();
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 100 }] });
        // CDP acknowledges dispatch before the renderer handles the move.
        // Finish only once the actual pointermove updates the dragged panel.
        await page.waitForFunction(() => document.querySelector('dialog')?.style.getPropertyValue('--transfer-dialog-drag') === '100px');
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      }
      if (path === 'back') await page.evaluate(() => history.back());
      await retained(); result.paths.push(path);
    }
    if (matrix) {
      for (const [width, height] of [[320, 844], [359, 844], [360, 844], [390, 844], [640, 844], [641, 844], [844, 390]]) {
        await page.setViewportSize({ width, height });
        for (const theme of ['dark', 'light']) {
          await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
          const panel = await openRoomMembersPanel(page);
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
          const buttons = panel.getByRole('button');
          await buttons.last().focus(); await page.keyboard.press('Tab');
          assert.equal(await buttons.first().evaluate(element => element === document.activeElement && getComputedStyle(element).outlineStyle !== 'none'), true);
          await page.keyboard.press('Shift+Tab');
          assert.equal(await buttons.last().evaluate(element => element === document.activeElement), true);
          const image = join(out, `active-member-panel-${width}-${theme}.png`);
          await page.screenshot({ path: image, animations: 'disabled' });
          result.layouts.push({ width, height, theme, image, ...layout });
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => history.state?.__rsTransferPanel?.panel === false);
        }
      }
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 390, height: 844 });
      await openRoomMembersPanel(page);
      assert.equal(await members(page).evaluate(element => getComputedStyle(element).animationName), 'none');
      await page.setViewportSize({ width: 641, height: 844 });
      await page.keyboard.press('Escape');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      result.paths.push('responsive-reduced-motion');
    }
    await exitTransferRoom(page, { trial: true });
    assert.equal(await page.locator('#transfer-app').getAttribute('data-screen'), 'chat');
    assert.equal(await page.locator('.transfer-exit-dialog, [data-confirm-exit]').count(), 0);
    assert.deepEqual(result.nativeDialogs, []);
    await page.setViewportSize({ width: 390, height: 844 });
    return result;
  } finally {
    page.off('dialog', nativeDialog);
    await cdp?.detach();
  }
}

export async function verifyDirectExit(page, { newRoom = false, double = false, sinkStartIndex = 0, beforeExit, afterLeave } = {}) {
  if (await page.getByRole('dialog').filter({ visible: true }).count()) await page.keyboard.press('Escape');
  if (beforeExit) await beforeExit(page);
  await page.evaluate(() => { window.__staleExitButton = document.querySelector('.transfer-chat-bar [data-action="exit"]'); });
  const leavesBefore = await page.evaluate(() => window.fileActivityFixture.leaves);
  const direct = await exitTransferRoom(page);
  if (double) await page.evaluate(() => { window.__staleExitButton.click(); window.__staleExitButton.click(); });
  await page.waitForSelector('#transfer-app[data-screen=lobby]');
  await page.waitForFunction(() => window.__mesh.pairs.every(({ pc, channels }) => pc.connectionState === 'closed'
    && channels.every(channel => channel.readyState === 'closed')) && window.__mesh.sockets.every(socket => socket.readyState === WebSocket.CLOSED));
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  assert.equal(await page.evaluate(() => window.fileActivityFixture.leaves), leavesBefore + 1);
  assert.equal(await page.evaluate(() => window.fileActivityFixture.wakeRequests === window.fileActivityFixture.wakeReleases), true);
  assert.deepEqual(await page.evaluate(() => window.__readExitDraftReferences()), []);
  if (afterLeave) await afterLeave(page);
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
  return { direct, ...await page.evaluate(() => ({ screen: document.getElementById('transfer-app').dataset.screen,
    sinks: window.fileActivityFixture.sinks, failures: window.fileActivityFixture.failures,
    leaves: window.fileActivityFixture.leaves, memberId: window.__mesh.selfId,
    wakeRequests: window.fileActivityFixture.wakeRequests, wakeReleases: window.fileActivityFixture.wakeReleases })) };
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
  // A real navigation from a retained member panel must dispose it without reopening it.
  await openRoomMembersPanel(page);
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
