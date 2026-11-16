// Shared browser interactions follow the room controls visible to a user.
export async function setTranslationLanguage(page, language) {
  const option = page.locator(`[data-language="${language}"]`).filter({ visible: true });
  if (!await option.count()) {
    const trigger = page.getByRole('button', { name: '翻译显示语言', exact: true });
    if (!await trigger.isVisible()) await page.getByRole('button', { name: '更多', exact: true }).click();
    await trigger.click();
  }
  await page.locator(`[data-language="${language}"]`).filter({ visible: true }).click();
  if (await page.getByRole('dialog', { name: '翻译显示语言', exact: true }).isVisible()) await page.keyboard.press('Escape');
}

export async function getTranslationLanguage(page) {
  return page.locator('[data-language][aria-pressed="true"]').first().getAttribute('data-language');
}

export async function exitTransferRoom(page, options) {
  const confirmation = page.getByRole('dialog', { name: '退出房间？', exact: true });
  if (!options?.trial && await confirmation.isVisible()) {
    await confirmation.getByRole('button', { name: '确认退出', exact: true }).click();
    return;
  }
  const exit = page.getByRole('button', { name: '退出房间', exact: true });
  if (!await exit.isVisible()) {
    if (await page.getByRole('dialog').isVisible()) await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '更多', exact: true }).click();
  }
  await exit.click(options);
  if (!options?.trial) {
    if (await confirmation.isVisible()) await confirmation.getByRole('button', { name: '确认退出', exact: true }).click();
  }
  if (await page.getByRole('dialog', { name: '更多操作', exact: true }).isVisible()) await page.keyboard.press('Escape');
}

export async function readTransferRoomCode(page, { historical = false } = {}) {
  // Historical picker suites use the code-only button from their pinned product checkout.
  return page.locator(historical ? '[data-action="copy-code"]' : '[data-room-code-value]').textContent();
}
