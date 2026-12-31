import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { getTranslationLanguage, setTranslationLanguage } from './transfer-room-controls.mjs';

// UI actions use the product controller. Fetch holds deliberately ignore abort so
// late-result isolation is observable; native fetch/RTC lives in translation-browser.
export async function verifyTransferMessageTranslation({ browser, baseUrl, fixture, chatFixture, output, report, pass, textContrast }) {
  const results = report.messageTranslation = { boundary: 'Isolated product controller, controlled fetch/clock; native Chrome clipboard; touch is desktop emulation', matrix: [], races: [], clipboard: [] };
  for (const width of [1440, 390, 320]) {
    const context = await browser.newContext({ viewport: { width, height: width === 1440 ? 900 : 844 }, hasTouch: width < 1000,
      permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const row = id => page.locator(`[data-message-id="${id}"]`);
    const menu = () => page.getByRole('dialog', { name: '消息操作', exact: true });
    async function open(id) {
      await row(id).scrollIntoViewIfNeeded();
      if (width < 1000) await row(id).locator(':scope > .transfer-message-text').click(); else await row(id).hover();
      await row(id).getByRole('button', { name: '更多消息操作', exact: true }).click();
      const targets = menu().getByRole('group', { name: '翻译此条', exact: true });
      assert.deepEqual(await targets.getByRole('button').allTextContents(), ['EN', '中']);
      assert.equal(await menu().getByRole('button', { name: '复制原文', exact: true }).isVisible(), true);
    }
    async function select(id, language) {
      await open(id); await menu().locator(`[data-message-language="${language}"]`).click();
    }
    async function state(id, value, language) {
      await page.waitForFunction(({ id, value, language }) => {
        const message = window.__fixtureState.messages.find(m => m.id === id);
        return message?.translation?.state === value && (!language || message.translationTarget === language)
          && (value !== 'translated' || document.querySelector(`[data-message-id="${id}"] [data-translation-original]`));
      }, { id, value, language });
    }
    async function release(index, status = 200) {
      await page.evaluate(({ index, status }) => window.__single.pending[index].resolve(status), { index, status });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    const ownText = '# 自己的原文\n\n**中文内容**\n\n```js\nconst source = 1;\n```';
    const peerText = '# Peer original\n\nEnglish words **bold**';
    const model = { ...structuredClone(chatFixture), messages: [
      { id: 'single-own', senderId: chatFixture.selfId, senderName: '我', text: ownText },
      { id: 'single-peer', senderId: 'peer-02', senderName: '访客', text: peerText },
      { id: 'single-mixed', senderId: 'peer-02', senderName: '访客', text: '混合附件中文 English', file: structuredClone(chatFixture.messages[1].file) },
      { id: 'single-file', senderId: 'peer-02', senderName: '访客', file: structuredClone(chatFixture.messages[1].file) },
      { id: 'single-system', senderId: 'peer-02', senderName: '访客', system: 'joined', text: '系统中文 English' },
      ...Array.from({ length: 25 }, (_, i) => ({ id: `single-scroll-${i}`, senderId: 'peer-02', senderName: '访客', text: '阅读保持 ' + i })),
    ] };
    async function mount(view = model) {
      await page.evaluate(() => {
        window.__singleNativeFetch ??= window.fetch;
        const control = window.__single = { posts: [], pending: [], modes: {}, allHeld: false, metadata: { revision: 1, available: true } };
        window.fetch = (input, init = {}) => {
          if (input === '/api/transfer/translation') return Promise.resolve(Response.json(control.metadata));
          if (input !== '/api/transfer/translate') return window.__singleNativeFetch(input, init);
          const body = JSON.parse(init.body), entry = { ...body, aborted: false };
          control.posts.push(entry);
          init.signal.addEventListener('abort', () => entry.aborted = true, { once: true });
          const mode = control.modes[body.text];
          return new Promise(resolve => {
            const reply = status => resolve(new Response(JSON.stringify(status === 200
              ? { revision: body.revision, text: control.echo ? body.text : `# ${body.targetLanguage} result\n\n**译文** [safe](https://example.test)\n\n\`\`\`js\nconst value = "<&>";\n\`\`\`\n\n${body.text}` }
              : { error: 'controlled failure' }), { status }));
            if (control.allHeld || mode === 'hold') control.pending.push({ body, resolve: reply }); else reply(mode === 'fail' ? 502 : 200);
          });
        };
      });
      await fixture(page, structuredClone(view));
    }
    async function readClipboard() {
      return page.evaluate(async () => {
        const items = await navigator.clipboard.read(), values = {};
        for (const type of items[0].types) values[type] = await (await items[0].getType(type)).text();
        return values;
      });
    }
    try {
      await page.goto(baseUrl + '/transfer/', { waitUntil: 'domcontentloaded' });
      for (const theme of ['dark', 'light']) {
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        await mount();
        assert.equal(await page.locator('[data-message-id="single-file"] .transfer-message-actions,[data-system-id="single-system"] .transfer-message-actions').count(), 0);
        await open('single-own');
        assert.equal(await menu().locator('[data-message-language][aria-pressed="false"]').count(), 2);
        await menu().getByRole('button', { name: '复制原文', exact: true }).focus();
        await page.keyboard.press('Tab');
        assert.equal(await menu().locator('[data-message-language="en"]').evaluate(button => document.activeElement === button), true);
        const shot = join(output, `single-translation-menu-${width}-${theme}.png`);
        await page.screenshot({ path: shot, animations: 'disabled' }); report.screenshots.push({ path: shot, kind: 'single-translation-menu', width, theme });
        assert.deepEqual((await textContrast(page)).filter(({ ratio }) => ratio < 4.5), []);
        assert.equal(await menu().locator('[data-message-language]').evaluateAll(buttons => buttons.every(button => {
          const box = button.getBoundingClientRect(); return box.width >= 44 && box.height >= 44;
        })), true);
        await page.keyboard.press('Enter'); await state('single-own', 'translated', 'en');
        assert.equal(await menu().count(), 0);
        await open('single-own');
        assert.equal(await menu().locator('[data-message-language][aria-pressed="true"]').textContent(), 'EN');
        await page.keyboard.press('Escape');
        assert.equal(await getTranslationLanguage(page), 'original');
        assert.equal(await row('single-peer').locator('[data-translation-original]').count(), 0);
        await row('single-own').locator('summary').click();
        await page.evaluate(() => {
          window.__singleStable = { row: document.querySelector('[data-message-id="single-own"]'),
            body: document.querySelector('[data-message-id="single-own"] > .transfer-message-text'),
            original: document.querySelector('[data-message-id="single-own"] details'),
            file: document.querySelector('[data-message-id="single-mixed"] [data-file-content]'), input: document.querySelector('textarea') };
        });
        await select('single-peer', 'zh'); await state('single-peer', 'translated', 'zh');
        await select('single-mixed', 'en'); await state('single-mixed', 'translated', 'en');
        await page.getByLabel('输入消息', { exact: true }).fill('单条操作保持草稿');
        await page.evaluate(() => {
          const data = new DataTransfer(); data.items.add(new File(['metadata'], 'single-draft.txt'));
          document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
          window.__singleDraft = document.querySelector('[data-pending-files] li');
        });
        await row('single-peer').scrollIntoViewIfNeeded();
        const top = await page.locator('[data-message-stream]').evaluate(node => node.scrollTop);
        await select('single-peer', 'zh'); await state('single-peer', 'translated', 'zh');
        assert.equal(await page.locator('[data-message-stream]').evaluate(node => node.scrollTop), top);
        assert.equal(await page.evaluate(() => {
          const saved = window.__singleStable;
          return document.querySelector('[data-message-id="single-own"]') === saved.row
            && document.querySelector('[data-message-id="single-own"] > .transfer-message-text') === saved.body
            && document.querySelector('[data-message-id="single-own"] details') === saved.original && saved.original.open
            && document.querySelector('[data-message-id="single-mixed"] [data-file-content]') === saved.file
            && document.querySelector('textarea') === saved.input && window.__singleDraft.isConnected;
        }), true);
        assert.equal(await page.getByLabel('输入消息', { exact: true }).inputValue(), '单条操作保持草稿');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await setTranslationLanguage(page, 'original');
        assert.equal(await page.evaluate(() => window.__fixtureState.messages.every(message => !message.translation && !message.translationTarget)), true);
        await setTranslationLanguage(page, 'en');
        await state('single-mixed', 'translated', 'en');
        assert.equal(await row('single-peer').locator('[data-translation-original]').count(), 0, 'English source skips global EN');
        assert.equal(await row('single-own').locator('[data-translation-original]').count(), 0);
        results.matrix.push({ width, theme, independentTargets: true, originalAndDraftIdentity: true, headClears: true });
      }
      if (width !== 1440) continue;
      const source = '  **保留原文** `a``b` 和 ``c`d``  ';
      for (const mode of ['auto', 'single', 'same', 'failed']) {
        await mount({ ...model, messages: [{ ...model.messages[1], text: source }] });
        await page.evaluate(mode => {
          window.__single.allHeld = true;
          window.__single.echo = mode === 'same';
          return navigator.clipboard.writeText('before-translation');
        }, mode);
        if (mode === 'auto') await setTranslationLanguage(page, 'en');
        else await select('single-peer', 'en');
        await page.waitForFunction(() => window.__single.pending.length === 1);
        await state('single-peer', 'pending', 'en');
        await open('single-peer');
        const copyOriginal = await menu().getByRole('button', { name: '复制原文', exact: true }).elementHandle();
        await release(0, mode === 'failed' ? 502 : 200);
        await state('single-peer', mode === 'failed' ? 'failed' : 'translated', 'en');
        const body = row('single-peer').locator(':scope > .transfer-message-text');
        if (mode === 'failed' || mode === 'same') assert.equal(await body.locator('strong').textContent(), '保留原文');
        else assert.equal(await body.locator('h1').textContent(), 'en result');
        await copyOriginal.click();
        assert.equal(await menu().count(), 0);
        await row('single-peer').locator('[data-action="message-more"][data-copy-result]').waitFor({ state: 'attached', timeout: 3000 });
        const values = await readClipboard();
        assert.equal(values['text/plain'], source, mode + ' original after translation');
        assert.deepEqual(await page.evaluate(html => {
          const content = document.createElement('div'); content.innerHTML = html;
          return [...content.querySelectorAll('strong,code')].map(node => node.textContent);
        }, values['text/html']), ['保留原文', 'a``b', 'c`d']);
        assert.doesNotMatch(values['text/html'], /en result|译文|<script|<img|data-action=/);
        assert.equal(await page.locator('[data-code-copy-status]').textContent(), '原文已复制');
        assert.equal(await row('single-peer').locator('[data-action="message-more"]').evaluate(node =>
          node === document.activeElement && node.dataset.copyResult === 'success'), true);
        results.clipboard.push(mode + '-original-menu-survives-translation');
      }
      for (const available of [true, false]) {
        await mount();
        await page.evaluate(() => window.__single.allHeld = true);
        await select('single-own', 'en');
        await page.waitForFunction(() => window.__single.pending.length === 1);
        await page.evaluate(available => window.__single.metadata = { revision: 2, available }, available);
        await select('single-mixed', 'en');
        if (available) {
          await page.waitForFunction(() => window.__single.pending.length === 2);
          await open('single-mixed');
        } else await state('single-mixed', 'failed', 'en');
        await release(0, available ? 409 : 200);
        await state('single-own', 'failed', 'en');
        assert.equal(await row('single-own').locator('h1').textContent(), '自己的原文');
        assert.equal(await row('single-own').locator('[data-translation-original]').count(), 0);
        if (available) {
          await release(1);
          await state('single-mixed', 'translated', 'en');
          await menu().getByRole('button', { name: '复制原文', exact: true }).click();
          await row('single-mixed').locator('[data-action="message-more"][data-copy-result="success"]').waitFor({ state: 'attached' });
          assert.equal((await readClipboard())['text/plain'], model.messages[2].text);
          results.races.push('open-original-across-other-conflict-and-current-success');
          await select('single-mixed', 'en');
          await state('single-mixed', 'translated', 'en');
          assert.match(await row('single-mixed').locator(':scope > .transfer-message-text').textContent(), /^en result/);
        } else {
          assert.equal(await row('single-mixed').locator(':scope > .transfer-message-text').textContent(), '混合附件中文 English');
        }
        await page.evaluate(() => {
          window.__single.allHeld = false;
          window.__single.metadata = { revision: 3, available: true };
        });
        await row('single-own').getByRole('button', { name: '重试翻译', exact: true }).click();
        await state('single-own', 'translated', 'en');
        assert.equal(await row('single-own').locator('[data-translation-original] h1').textContent(), '自己的原文');
        assert.deepEqual(await page.evaluate(() => window.__single.posts.map(entry => entry.revision)), available ? [1, 2, 3] : [1, 3]);
        results.races.push(available ? 'late-conflict-preserves-current-cache' : 'disabled-rejects-old-success');
      }
      await mount();
      await page.evaluate(text => window.__single.modes[text] = 'fail', ownText);
      await select('single-own', 'en'); await state('single-own', 'failed', 'en');
      const before = await page.evaluate(() => window.__single.posts.length);
      await page.evaluate(text => window.__single.modes[text] = 'hold', ownText);
      await row('single-own').getByRole('button', { name: '重试翻译', exact: true }).click(); await state('single-own', 'pending', 'en');
      await page.waitForFunction(() => window.__single.pending.length === 1);
      assert.equal(await page.evaluate(() => window.__single.posts.length), before + 1);
      assert.equal(await getTranslationLanguage(page), 'original');
      await select('single-peer', 'zh'); await state('single-peer', 'translated', 'zh');
      await select('single-own', 'zh');
      assert.equal(await page.evaluate(() => window.__fixtureState.messages[0].translation), undefined, 'Same-language target clears old pending and its display');
      await release(0);
      assert.equal(await row('single-own').locator('[data-translation-original],[data-translation-feedback]').count(), 0);
      assert.equal(await page.evaluate(() => window.__single.posts[0].text), ownText);
      assert.equal(await page.evaluate(() => window.__single.posts.at(-1).targetLanguage), 'zh');
      results.races.push('own-failure-retry-and-same-language-cancel');

      await mount();
      await page.evaluate(text => window.__single.modes[text] = 'hold', peerText);
      await select('single-peer', 'zh'); await page.waitForFunction(() => window.__single.pending.length === 1);
      await setTranslationLanguage(page, 'original'); await release(0);
      assert.equal(await row('single-peer').locator('[data-translation-original],[data-translation-feedback]').count(), 0);
      results.races.push('head-same-value-cancels-held-explicit-target');
      // Switching explicit targets on mixed-language content creates two valid tasks.
      await mount();
      await page.evaluate(() => window.__single.modes['混合附件中文 English'] = 'hold');
      await select('single-mixed', 'en'); await page.waitForFunction(() => window.__single.pending.length === 1);
      await select('single-mixed', 'zh'); await page.waitForFunction(() => window.__single.pending.length === 2);
      await release(1); await state('single-mixed', 'translated', 'zh'); await release(0);
      assert.equal(await row('single-mixed').locator(':scope > .transfer-message-text h1').textContent(), 'zh result');
      results.races.push('explicit-target-replacement-late-success');

      // A missing original-copy snapshot does not remove the independent action.
      await mount();
      await page.evaluate(() => window.__fixtureState.messages[0].text += '新的原文');
      await open('single-own'); assert.equal(await menu().getByRole('button', { name: '复制原文', exact: true }).isDisabled(), true);
      await menu().locator('[data-message-language="en"]').click(); await state('single-own', 'translated', 'en');
      assert.ok(await page.evaluate(() => window.__single.posts.at(-1).text.endsWith('新的原文')));
      results.races.push('translation-independent-of-copy-snapshot');
      for (const invalid of ['text', 'row', 'remove']) {
        await mount(); await open('single-own');
        await page.evaluate(invalid => {
          if (invalid === 'text') window.__fixtureState.messages[0].text += 'changed';
          if (invalid === 'row') document.querySelector('[data-message-id="single-own"]').dataset.messageId = 'wrong';
          if (invalid === 'remove') window.__fixtureState.messages.shift();
        }, invalid);
        await menu().locator('[data-message-language="en"]').click();
        assert.equal(await page.evaluate(() => window.__single.posts.length), 0);
        results.races.push('stale-menu-' + invalid);
      }
      await mount(); await select('single-own', 'en'); await state('single-own', 'translated', 'en');
      const expected = await page.evaluate(() => window.__fixtureState.messages[0].translation.text);
      await row('single-own').hover(); await row('single-own').locator('[data-action="copy-message"]').click();
      await page.waitForFunction(() => document.querySelector('[data-message-id="single-own"] [data-copy-result]'));
      let values = await readClipboard(); assert.equal(values['text/plain'], expected);
      assert.equal(await page.evaluate(html => { const holder = document.createElement('div'); holder.innerHTML = html; return holder.querySelector('pre').style.backgroundColor; }, values['text/html']), 'rgb(246, 248, 250)');
      assert.doesNotMatch(values['text/html'], /<script|<img|data-action=/);
      results.clipboard.push('translated-current-dual-MIME');
      await open('single-own'); await menu().getByRole('button', { name: '复制原文', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('[data-message-id="single-own"] [data-copy-result]'));
      values = await readClipboard(); assert.equal(values['text/plain'], ownText); results.clipboard.push('exact-original-dual-MIME');
      await row('single-own').locator(':scope > .transfer-message-text .transfer-code-copy').first().click();
      await page.waitForFunction(() => document.querySelector('[data-message-id="single-own"] .transfer-code-copy[data-copy-result]'));
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'const value = "<&>";\n'); results.clipboard.push('translated-code-native');
      await row('single-own').locator(':scope > .transfer-message-text h1').first().evaluate(node => { const range = document.createRange(); range.selectNodeContents(node); getSelection().removeAllRanges(); getSelection().addRange(range); });
      await page.keyboard.press('Control+c'); values = await readClipboard();
      assert.equal(values['text/plain'], 'en result'); assert.match(values['text/html'], /en result/); results.clipboard.push('translated-selection-native');
      await page.evaluate(() => getSelection().removeAllRanges());

      // A different message completing must preserve the active copy generation.
      await page.evaluate(() => {
        window.__singleClipboard = navigator.clipboard;
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: () => new Promise(resolve => window.__singleCopyResolve = resolve) } });
        window.__single.modes['混合附件中文 English'] = 'hold';
      });
      await select('single-mixed', 'en'); await page.waitForFunction(() => window.__single.pending.length === 1);
      await row('single-own').hover(); await row('single-own').locator('[data-action="copy-message"]').click();
      await release(0); await state('single-mixed', 'translated', 'en');
      await page.evaluate(() => window.__singleCopyResolve());
      await page.waitForFunction(() => document.querySelector('[data-message-id="single-own"] [data-copy-result="success"]'));
      results.races.push('other-message-completion-preserves-pending-copy');
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: window.__singleClipboard }));

      // Real 30s controller timeout with an installed deterministic browser clock.
      await page.clock.install(); await mount();
      await page.evaluate(text => window.__single.modes[text] = 'hold', ownText);
      await select('single-own', 'en'); await page.waitForFunction(() => window.__single.pending.length === 1);
      await page.clock.runFor(30001); await state('single-own', 'failed', 'en');
      await release(0); await state('single-own', 'failed', 'en');
      await page.evaluate(text => delete window.__single.modes[text], ownText);
      await row('single-own').getByRole('button', { name: '重试翻译', exact: true }).click(); await state('single-own', 'translated', 'en');
      results.races.push('30s-timeout-late-result-and-own-retry');
      await page.clock.resume();
      await mount();
      await page.evaluate(() => {
        const model = window.__fixtureState;
        model.messages = Array.from({ length: 103 }, (_, index) => ({ id: `queue-${index}`, senderId: model.selfId, senderName: '我', text: `排队中文 English ${index}` }));
        window.__transferController.renderMessages(document.getElementById('transfer-app'), model);
        window.__single.allHeld = true;
        for (const row of document.querySelectorAll('[data-message-id]')) {
          row.querySelector('[data-action="message-more"]').click();
          document.querySelector('[data-message-language="en"]').click();
        }
      });
      await state('queue-102', 'failed', 'en');
      assert.equal(await page.evaluate(() => window.__single.posts.length), 2);
      await setTranslationLanguage(page, 'original');
      await page.evaluate(() => { window.__single.allHeld = false; for (const task of window.__single.pending) task.resolve(200); });
      assert.equal(await page.evaluate(() => window.__fixtureState.messages.every(m => !m.translation && !m.translationTarget)), true);
      results.races.push('bounded-queue-overflow-target-and-head-clearing');
      assert.deepEqual(errors, []);
    } catch (error) {
      await writeFile(join(output, 'single-translation-failure.json'), JSON.stringify({ width, errors, message: error.message, snapshot: await page.evaluate(() => ({ messages: window.__fixtureState?.messages, posts: window.__single?.posts, dialogs: document.querySelectorAll('dialog[open]').length, focus: document.activeElement?.outerHTML, html: document.querySelector('[data-message-id="single-own"]')?.outerHTML })) }, null, 2));
      await page.screenshot({ path: join(output, 'single-translation-failure.png'), animations: 'disabled' });
      throw error;
    } finally { await context.close(); }
  }
  pass('单条翻译六组亮暗桌面/触控菜单：本人/他人/混合目标、头部清除、非目标DOM/原文/草稿/文件/阅读保持');
  pass('单条翻译失败/30秒超时/满队列、明确目标重试、同语种清除、晚结果和过期菜单隔离、复制快照独立准入');
  pass('自动与单条待译期间开菜单，成功、同文、失败、他行旧冲突后原按钮一次复制原文，保留双格式、反馈与焦点');
  pass('单条译文/原文/代码/选区原生剪贴板与非目标复制异步身份保持');
}
