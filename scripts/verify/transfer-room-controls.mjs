import assert from 'node:assert/strict';

// Current controls are deliberately strict: a hidden language button or an old
// room menu is a regression, not a reason to silently exercise another path.
export async function setTranslationLanguage(page, language) {
  const option = page.locator(`[data-language="${language}"]`).filter({ visible: true });
  if (!await option.count()) await page.getByRole('button', { name: '翻译显示语言', exact: true }).click();
  await page.locator(`[data-language="${language}"]`).filter({ visible: true }).click();
  if (await page.getByRole('dialog', { name: '翻译显示语言', exact: true }).isVisible()) await page.keyboard.press('Escape');
}

export async function getTranslationLanguage(page) {
  return page.locator('[data-language][aria-pressed="true"]').first().getAttribute('data-language');
}

export async function exitTransferRoom(page, options) {
  const exit = page.locator('.transfer-chat-bar [data-action="exit"]');
  assert.equal(await page.locator('.transfer-chat-bar [data-action="more"]').count(), 0);
  if (await page.getByRole('dialog').filter({ visible: true }).count()) await page.keyboard.press('Escape');
  if (options?.trial) { await exit.click(options); return; }
  const nativeDialogs = [];
  const dismiss = async dialog => { nativeDialogs.push(dialog.type()); await dialog.dismiss(); };
  page.on('dialog', dismiss);
  await page.evaluate(() => {
    const evidence = window.__directRoomExit = { clicks: [], applicationConfirmations: 0 };
    const observe = event => {
      if (event.target.closest?.('.transfer-chat-bar [data-action="exit"]'))
        evidence.clicks.push({ trusted: event.isTrusted, active: navigator.userActivation.isActive });
    };
    document.addEventListener('click', observe, true);
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        evidence.applicationConfirmations += Number(node.matches('.transfer-exit-dialog, [data-confirm-exit]'))
          + node.querySelectorAll('.transfer-exit-dialog, [data-confirm-exit]').length;
      }
    });
    observer.observe(document.getElementById('transfer-app'), { childList: true, subtree: true });
    window.__finishDirectRoomExit = () => { document.removeEventListener('click', observe, true); observer.disconnect(); return evidence; };
  });
  try {
    await exit.click(options);
    await page.locator('#transfer-app[data-screen="lobby"]').waitFor();
    const evidence = await page.evaluate(() => window.__finishDirectRoomExit());
    assert.deepEqual(evidence, { clicks: [{ trusted: true, active: true }], applicationConfirmations: 0 });
    assert.deepEqual(nativeDialogs, []);
    assert.equal(await page.locator('.transfer-exit-dialog, [data-confirm-exit]').count(), 0);
    return { ...evidence, nativeDialogs };
  } finally {
    page.off('dialog', dismiss);
    await page.evaluate(() => { window.__finishDirectRoomExit?.(); delete window.__finishDirectRoomExit; }).catch(() => {});
  }
}

// Only pinned historical product checkouts use this explicit legacy contract.
export async function exitHistoricalTransferRoom(page, options) {
  const confirmation = page.getByRole('dialog', { name: '退出房间？', exact: true });
  const exit = page.getByRole('button', { name: '退出房间', exact: true });
  if (!await exit.isVisible()) {
    if (await page.getByRole('dialog').isVisible()) await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '更多', exact: true }).click();
  }
  await exit.click(options);
  if (!options?.trial && await confirmation.isVisible()) await confirmation.getByRole('button', { name: '确认退出', exact: true }).click();
}

export async function readTransferRoomCode(page, { historical = false } = {}) {
  // Historical picker suites use the code-only button from their pinned product checkout.
  return page.locator(historical ? '[data-action="copy-code"]' : '[data-room-code-value]').textContent();
}
