import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { chromium } from 'playwright';
import { ORIGIN, openWorkspace, sha256 } from './admin-writing-fixture.mjs';
import { file, posts, treeRepository, localDirectory } from './content-tree-fixture.mjs';

const baseline = process.argv.includes('--baseline');
const root = process.env.ADMIN_ROOT || 'public';
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-proxy-server'] });
const deadline = setTimeout(() => { console.error('Content sync test deadline'); process.exit(1); }, 180000);
const report = { browser: browser.version(), root, baseline, assets: {}, tests: [] };
const url = ORIGIN + '/admin/index.html#/collections/posts';
const fields = text => parseFrontmatter(text, { frontmatter: 'empty-with-lines' }).frontmatter;
const rows = page => page.locator('[data-tree-row]');
const refresh = page => page.locator('#tree-refresh').click();
const waitRows = (page, count = 5) => page.waitForFunction(n => document.querySelectorAll('[data-tree-row]').length === n, count);
const message = page => page.locator('#tree-state').innerText();
const prompt = page => page.locator('#tree-empty-text').innerText();
const toast = page => page.locator('#tree-toast').innerText();
async function check(name, run, count = 5) {
  const repo = await treeRepository(count, baseline);
  const context = await openWorkspace(browser, repo, { root });
  const page = await context.newPage();
  const result = { name, counts: repo.stats };
  report.tests.push(result);
  try {
    await run(page, repo, result);
    for (const [path, hash] of Object.entries(repo.loaded)) {
      report.assets[path] ??= sha256(await readFile(root + path));
      assert.equal(hash, report.assets[path]);
    }
    assert.deepEqual(repo.errors, []);
    assert.deepEqual(repo.blocked, []);
    result.commits = repo.writes.length;
    result.pass = true;
    console.log('PASS', name, JSON.stringify(result));
  } catch (error) {
    console.error(name, await message(page).catch(() => ''), await toast(page).catch(() => ''), repo.blocked, repo.errors, result);
    throw error;
  } finally { await context.close(); }
}
async function start(page) {
  await page.goto(url);
  await waitRows(page);
}
async function changeUser(page, mode) {
  await page.evaluate(mode => {
    const key = 'sveltia-cms.user';
    if (mode === 'out') localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify({ backendName: mode, id: 28, login: 'new', token: mode === 'github' ? 'fixture-only' : null }));
    window.dispatchEvent(new StorageEvent('storage', { key }));
  }, mode);
}
async function move(page, source = 'four', target = 'two', position = 0.5) {
  await page.evaluate(({ source, target, position }) => {
    const row = id => document.querySelector('[data-tree-row][data-id="' + id + '"]');
    const rect = row(target).getBoundingClientRect();
    const options = { bubbles: true, cancelable: true, dataTransfer: new DataTransfer(), clientY: rect.top + rect.height * position };
    row(source).dispatchEvent(new DragEvent('dragstart', options));
    row(target).dispatchEvent(new DragEvent('dragover', options));
    row(target).dispatchEvent(new DragEvent('drop', options));
    row(source).dispatchEvent(new DragEvent('dragend', options));
  }, { source, target, position });
  await page.locator('#tree-confirm[open]').waitFor();
  return page.locator('#tree-confirm-text').innerText();
}
async function confirm(page, twice = false) {
  // The dialog closes before the asynchronous close event. Ignore older connection/sync toasts.
  await page.locator('#tree-toast').evaluate(el => {
    window.newReceipt = false;
    const observer = new MutationObserver(() => {
      window.newReceipt = true;
      observer.disconnect();
    });
    observer.observe(el, { childList: true });
  });
  await page.locator('#tree-confirm-button').click();
  if (twice) await page.locator('#tree-confirm').evaluate(el => el.dispatchEvent(new Event('close')));
}
async function settled(page, timeout = 6000) {
  await page.waitForFunction(() => window.newReceipt && !document.querySelector('#tree-confirm-button').disabled &&
    document.querySelector('#tree-confirm').open === false &&
    (document.querySelector('#tree-state.is-error') || !document.querySelector('#tree-toast').hidden), null, { timeout });
}
async function reading() {
  for (const [count, ms] of [[5, 15], [21, 15], [21, 140]]) {
    await check('load ' + count + ' / ' + ms + 'ms', async (page, repo, result) => {
      repo.read = () => ({ ms });
      await page.goto(url);
      await waitRows(page, count);
      result.elapsedMs = await page.evaluate(() => {
        const loads = performance.getEntriesByType('resource').filter(x => /\/contents\/src\/content\/posts|\/git\/ref\/heads/.test(x.name));
        return Math.round(performance.now() - Math.min(...loads.map(x => x.startTime)));
      });
      assert.equal(repo.stats.articles, count);
      assert.equal(repo.stats.directories, 1);
      assert.equal(repo.stats.refs, baseline ? 0 : 1);
      assert.equal(repo.stats.peak, baseline ? count : 4);
    }, count);
  }
  for (const mode of ['success', 'failure', 'out', 'local']) {
    await check('late read / ' + mode, async (page, repo, result) => {
      const began = Promise.withResolvers();
      const held = Promise.withResolvers();
      repo.read = path => {
        if (!path.endsWith('one.mdoc')) return;
        repo.read = null;
        began.resolve();
        return { wait: held.promise, status: mode === 'failure' ? 503 : undefined };
      };
      await page.goto(url);
      await began.promise;
      repo.files.set(file('one'), repo.files.get(file('one')).replace('Post one', 'Latest one'));
      repo.advance();
      await changeUser(page, ['out', 'local'].includes(mode) ? mode : 'github');
      if (mode === 'local') {
        await localDirectory(page, posts().map(([name, value]) => [name, value.replace('Post one', 'Local one')]));
        await page.locator('#tree-connect').click();
        await page.locator('.tree-title', { hasText: 'Local one' }).waitFor();
      } else if (mode === 'out') await page.locator('#tree-state.is-error').waitFor();
      else await page.locator('.tree-title', { hasText: 'Latest one' }).waitFor();
      held.resolve();
      await delay(300);
      result.first = await page.locator('.tree-title').first().textContent({ timeout: 350 }).catch(() => null);
      result.state = await message(page);
      assert.equal(result.first, baseline ? (mode === 'failure' ? null : 'Post one')
        : mode === 'out' ? null : mode === 'local' ? 'Local one' : 'Latest one');
      assert.equal(await page.locator('#tree-refresh').isDisabled(), false);
    });
  }
  await check('503 and retry', async (page, repo, result) => {
    repo.read = path => path.endsWith('two.mdoc') ? { status: 503 } : null;
    await page.goto(url);
    await page.locator('#tree-state.is-error').waitFor();
    result.error = await message(page);
    assert.equal(await rows(page).count(), 0);
    repo.read = null;
    await refresh(page);
    await waitRows(page);
    result.recovered = await message(page);
    await page.reload();
    await waitRows(page);
  });
  await check('timeout and retry', async (page, repo, result) => {
    const held = Promise.withResolvers();
    repo.read = path => path.endsWith('one.mdoc') ? { wait: held.promise } : null;
    const startMs = performance.now();
    await page.goto(url);
    await page.locator('#tree-state.is-error').waitFor({ timeout: 19000 });
    result.elapsedMs = Math.round(performance.now() - startMs);
    assert.match(await message(page), /超时/);
    assert.equal(await rows(page).count(), 0);
    held.resolve();
    repo.read = null;
    await refresh(page);
    await waitRows(page);
  });
}

async function saving() {
  await check('confirmation', async (page, repo, result) => {
    await start(page);
    result.totals = [];
    for (const answer of ['escape', 'confirm', 'escape', 'cancel']) {
      const text = answer === 'confirm' ? await move(page, 'one') : await move(page, 'three', 'four', 0.9);
      if (answer === 'confirm') {
        await confirm(page, true);
        await settled(page);
        assert.equal(fields(repo.files.get(file('one'))).parent, 'two');
      } else {
        result.reference = text;
        if (!baseline) assert.match(text, /Post three.*Post four.*之后/);
        if (answer === 'escape') await page.keyboard.press('Escape');
        else await page.locator('#tree-confirm [value=cancel]').click();
        await page.locator('#tree-confirm').waitFor({ state: 'hidden' });
        await delay(100);
      }
      result.totals.push(repo.stats.apiWrites);
    }
    assert.deepEqual(result.totals, [0, 1, 1, 1]);
    assert.equal(repo.writes.length, 1);
  });
  for (const kind of ['source', 'sibling', 'insert', 'stale']) {
    await check('conflict / ' + kind, async (page, repo, result) => {
      await start(page);
      if (kind !== 'source') await move(page);
      const changed = file(kind === 'insert' ? 'new' : kind === 'sibling' ? 'five' : 'four');
      if (kind !== 'stale') {
        repo.files.set(changed, (repo.files.get(changed) || posts()[0][1]) + 'NEWER');
        repo.advance();
      } else repo.fault = 'stale';
      if (kind === 'source') await move(page);
      await confirm(page);
      await settled(page);
      result.state = await message(page);
      result.newer = repo.files.get(changed).includes('NEWER');
      result.paths = repo.writes[0]?.map(p => p.split('/').at(-1)) || [];
      assert.equal(repo.stats.apiWrites, baseline || kind === 'stale' ? 1 : 0);
      assert.equal(repo.writes.length, baseline && kind !== 'stale' ? 1 : 0);
      assert.equal(result.newer, kind !== 'stale' && (!baseline || kind === 'insert'));
      if (!baseline) assert.match(result.state, /冲突/);
    });
  }
}
async function recovery() {
  for (const fault of ['denied', 'offline', 'lost', 'malformed', 'late']) {
    await check('receipt / ' + fault, async (page, repo, result) => {
      const held = Promise.withResolvers();
      repo.receipt = held.promise;
      repo.fault = fault;
      await start(page);
      await move(page);
      const startMs = performance.now();
      await confirm(page);
      await settled(page, 19000);
      result.elapsedMs = Math.round(performance.now() - startMs);
      result.status = await message(page);
      assert.match(result.status, fault === 'denied' ? /保存失败/ : /结果不明/);
      assert.equal(await rows(page).count(), 0);
      assert.equal(repo.stats.apiWrites, 1);
      const applied = !['denied', 'offline'].includes(fault);
      assert.equal(repo.writes.length, Number(applied));
      if (fault === 'lost') {
        repo.read = () => ({ status: 503 });
        await refresh(page);
        await page.locator('#tree-state').filter({ hasText: '待核实' }).waitFor();
        assert.equal(await rows(page).count(), 0);
        repo.read = null;
      }
      repo.fault = null;
      await refresh(page);
      await waitRows(page);
      result.verified = await page.locator('#tree-toast').isVisible() ? await toast(page) : null;
      if (fault !== 'denied') assert.match(result.verified, applied ? /已生效/ : /未见/);
      const parent = await page.locator('[data-id=four][data-tree-row]').getAttribute('data-parent');
      assert.equal(parent, applied ? 'two' : '');
      if (!applied) {
        await move(page);
        await confirm(page);
        await settled(page);
        assert.equal(repo.writes.length, 1);
      }
      assert.equal(fields(repo.files.get(file('four'))).parent, 'two');
      if (fault === 'late') {
        await move(page, 'two', 'one');
        await confirm(page);
        await settled(page);
        const finalToast = await toast(page);
        held.resolve();
        await delay(250);
        assert.ok(repo.returned);
        assert.equal(await toast(page), finalToast);
        assert.equal(await page.locator('[data-id=two][data-tree-row]').getAttribute('data-parent'), 'one');
        assert.equal(repo.writes.length, 2);
      }
    });
  }
}

async function local() {
  for (const scenario of ['change', 'insert', 'partial', 'success']) {
    await check('directory / ' + scenario, async (page, repo, result) => {
      await start(page);
      await changeUser(page, 'local');
      await localDirectory(page, posts());
      await page.locator('#tree-connect').click();
      await waitRows(page);
      await move(page);
      if (scenario === 'change' || scenario === 'insert') {
        const name = scenario === 'change' ? 'five.mdoc' : 'six.mdoc';
        await page.evaluate(([name, sample]) => window.writeSample(name, sample), [name, posts()[4][1] + 'NEWER']);
      }
      if (scenario === 'partial') await page.evaluate(() => { window.failAt = 2; });
      await confirm(page);
      await settled(page);
      result.state = await message(page);
      const files = await page.evaluate(() => window.readSamples());
      result.changed = posts().filter(([path, value]) => files[path.split('/').at(-1)] !== value).map(([name]) => name.split('/').at(-1));
      assert.equal(repo.stats.apiWrites, 0);
      if (scenario === 'success') {
        assert.match(await toast(page), /已保存/);
        assert.equal(fields(files['four.mdoc']).parent, 'two');
        assert.equal(fields(files['five.mdoc']).order, 3);
        assert.deepEqual(result.changed, ['four.mdoc', 'five.mdoc']);
      } else {
        assert.equal(await rows(page).count(), 0);
        result.detail = await prompt(page);
        if (scenario === 'partial') {
          assert.deepEqual(result.changed, ['five.mdoc']);
          assert.match(result.detail, /已写入：five.*未写入：four/);
        } else {
          assert.match(result.state, /冲突/);
          assert.ok(files[scenario === 'change' ? 'five.mdoc' : 'six.mdoc'].endsWith('NEWER'));
          assert.equal(await page.evaluate(() => window.writeCalls), 1); // the external edit only
        }
      }
      await refresh(page);
      await waitRows(page, scenario === 'insert' ? 6 : 5);
      assert.equal(await page.locator('[data-id=five][data-tree-row]').getAttribute('data-order'), String(fields(files['five.mdoc']).order));
      if (scenario === 'partial') {
        await move(page);
        await confirm(page);
        await settled(page);
        const recovered = await page.evaluate(() => window.readSamples());
        assert.equal(fields(recovered['four.mdoc']).parent, 'two');
        assert.equal(fields(recovered['five.mdoc']).order, 3);
        result.recovered = true;
      }
    });
  }
}

async function interactions() {
  await check('protected fields across confirmed move', async (page, repo, result) => {
    const source = posts()[3][1].replace('category: Test', 'description: |\n  order: custom\n  parent: keep\n  ---\n  more\ncategory: Test').replaceAll('\n', '\r\n');
    repo.files.set(file('four'), source);
    repo.files.set(file('01'), posts()[1][1].replace('Post two', 'Parent 01').replace('order: 1', 'order: 5'));
    await page.goto(url);
    await waitRows(page, 6);
    const text = await move(page, 'four', '01');
    assert.match(text, /Post four.*放入.*Parent 01/);
    await confirm(page);
    await settled(page);
    const output = repo.files.get(file('four'));
    assert.deepEqual(fields(output), { ...fields(source), parent: '01', order: 0 });
    assert.equal(output, source.replace('order: 3', 'order: 0').replace('draft: false\r\norder: 0\r\n---', 'draft: false\r\norder: 0\r\nparent: "01"\r\n---'));
    assert.equal(repo.writes.length, 1);
    await refresh(page);
    await waitRows(page, 6);
    assert.equal(await page.locator('[data-id=four][data-tree-row]').getAttribute('data-parent'), '01');
    result.roundTrip = true;
  });
  await check('unsafe last patch stops entire plan', async (page, repo) => {
    repo.files.set(file('four'), posts()[3][1].replace('order: 3', 'order: &oldOrder 3'));
    await start(page);
    await move(page);
    await confirm(page);
    await settled(page);
    assert.match(await message(page), /保存失败/);
    assert.equal(repo.stats.apiWrites, 0);
    assert.equal(fields(repo.files.get(file('five'))).order, 4);
  });
  await check('late local picker after login change', async (page, repo) => {
    await start(page);
    await changeUser(page, 'local');
    await localDirectory(page, posts().slice(0, 2));
    await page.evaluate(() => {
      const pick = window.showDirectoryPicker;
      window.showDirectoryPicker = () => new Promise(resolve => { window.resumePicker = () => resolve(pick()); });
    });
    await page.locator('#tree-connect').click();
    await changeUser(page, 'github');
    await waitRows(page);
    await page.evaluate(() => window.resumePicker());
    await delay(200);
    assert.equal(await rows(page).count(), 5);
    await refresh(page);
    await waitRows(page);
    assert.equal(repo.stats.refs, 3);
  });
  await check('receipt after logout', async (page, repo) => {
    const held = Promise.withResolvers();
    repo.receipt = held.promise;
    repo.fault = 'late';
    await start(page);
    await move(page);
    await confirm(page);
    await page.waitForFunction(() => document.querySelector('#tree-refresh').disabled);
    for (let i = 0; !repo.writes.length && i < 100; i++) await delay(20);
    assert.equal(repo.writes.length, 1);
    await changeUser(page, 'out');
    await page.locator('#tree-state.is-error').waitFor();
    held.resolve();
    await delay(200);
    assert.equal(await rows(page).count(), 0);
    assert.match(await message(page), /未连接/);
    assert.equal(await page.locator('#tree-toast').isVisible(), false);
    assert.equal(await page.locator('#tree-refresh').isDisabled(), false);
  });

  await check('selection, search, filter and order', async (page, repo, result) => {
    repo.files.set(file('four'), repo.files.get(file('four')).replace('order: 3', 'order: 0\nparent: two'));
    await start(page);
    const visible = () => page.locator('[data-tree-row]:visible').evaluateAll(rows => rows.map(row => row.dataset.id));
    assert.deepEqual(await visible(), ['one', 'two', 'four', 'three', 'five']);
    await page.locator('[data-id=two] .tree-toggle').click();
    assert.deepEqual(await visible(), ['one', 'two', 'three', 'five']);
    await refresh(page);
    await waitRows(page);
    assert.deepEqual(await visible(), ['one', 'two', 'three', 'five']);
    await page.locator('#tree-search-input').fill('tag-four');
    assert.deepEqual(await visible(), ['two', 'four']);
    await page.locator('#tree-search-input').fill('');
    await page.locator('[data-filter=draft]').click();
    assert.deepEqual(await visible(), ['three']);
    await page.locator('[data-filter=published]').click();
    assert.ok(!(await visible()).includes('three'));
    await page.locator('[data-filter=all]').click();
    await page.locator('[data-id=one] .tree-entry').click();
    const title = page.locator('.field[data-key-path=title] input').first();
    await title.fill('草稿保留');
    const began = Promise.withResolvers();
    const held = Promise.withResolvers();
    repo.read = path => {
      if (path.endsWith('two.mdoc')) {
        began.resolve();
        return { wait: held.promise };
      }
    };
    await page.evaluate(() => document.querySelector('#tree-refresh').click());
    await began.promise;
    await title.fill('同步时输入');
    held.resolve();
    await waitRows(page);
    assert.equal(await title.inputValue(), '同步时输入');
    assert.ok(await title.evaluate(input => document.activeElement === input));
    assert.equal(await page.locator('[data-tree-row].is-selected').getAttribute('data-id'), 'one');
    result.inputAndFocus = true;
    assert.equal(repo.stats.apiWrites, 0);
  });
  await check('same tab sign out while confirming', async (page, repo) => {
    await start(page);
    await move(page);
    await page.evaluate(() => localStorage.removeItem('sveltia-cms.user'));
    await page.locator('#tree-state.is-error').waitFor();
    assert.equal(await rows(page).count(), 0);
    assert.ok(!(await page.locator('#tree-confirm').isVisible()));
    assert.equal(repo.stats.apiWrites, 0);
  });
  await check('manual refresh replaces slow load', async (page, repo) => {
    const began = Promise.withResolvers();
    const held = Promise.withResolvers();
    repo.read = (_, directory) => {
      if (!directory) return;
      began.resolve();
      repo.read = null;
      return { wait: held.promise };
    };
    await page.goto(url);
    await began.promise;
    repo.files.set(file('six'), posts()[0][1]);
    repo.advance();
    await refresh(page);
    await waitRows(page, 6);
    held.resolve();
    await delay(200);
    assert.equal(await rows(page).count(), 6);
  });
}

try {
  if (!baseline) {
    await local();
    await interactions();
    await recovery();
  }
  await saving();
  await reading();
  report.complete = true;
} finally {
  await browser.close();
  clearTimeout(deadline);
  const output = process.env.TREE_REPORT || 'output/content-sync/report.json';
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
}
