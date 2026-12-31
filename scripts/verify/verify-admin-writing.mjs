import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createRepository, openWorkspace, ORIGIN, SAMPLE, POST, sha256 } from './admin-writing-fixture.mjs';

const OUTPUT = resolve(process.env.WRITING_OUTPUT || 'output/admin-writing');
const ORIGINAL = '2044b072c10d68a8e5459f44cc954b08a9309ace04c314d9028fc32a63db4d35';
const original = process.argv.includes('--baseline');
const report = { root: process.env.ADMIN_ROOT || 'public', original, checks: [] };
const pathOf = route => ORIGIN + '/admin/index.html#/collections/' + route;
const button = (page, name) => page.getByRole('button', { name, exact: true });
const field = (page, key) => page.locator('.field[data-key-path="' + key + '"] input').first();
const preview = (page, key) => page.locator('[role=document] [data-key-path="' + key + '"] p');
const nav = (page, name) => page.locator('.rs-admin-links [data-nav-route="' + name + '"]');
const newEntry = page => button(page, 'Create New Entry').first();
const slug = page => field(page, 'slug');
const title = page => field(page, 'title');
const toolbar = (page, collection) => page.locator('#nc-root [role=toolbar] h2').filter({ hasText: collection === 'posts' ? /^展示分析（博客长文）$/ : /^随心记录（图文动态）$/ });
const postsGuide = page => page.locator('#rs-posts-guide');
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-proxy-server'] });
report.browser = browser.version();
await mkdir(OUTPUT, { recursive: true });
const deadline = setTimeout(() => { console.error('External writing test deadline'); process.exit(1); }, 270000);

async function check(name, options, run) {
  const repo = await createRepository();
  const context = await openWorkspace(browser, repo, options);
  const page = await context.newPage();
  const result = { name, zone: options.zone || 'Asia/Singapore', mixed: !!options.mixed };
  report.checks.push(result);
  try {
    await run(page, repo, result, context);
    if (!options.transform) {
      report.assets ??= {};
      for (const [path, hash] of Object.entries(repo.loaded)) {
        report.assets[path] ??= hash;
        assert.equal(hash, report.assets[path]);
      }
    }
    assert.deepEqual(repo.blocked, []);
    assert.deepEqual(repo.errors, []);
    result.pass = true;
    console.log('PASS', name);
  } finally {
    result.writes = repo.writes;
    result.requests = repo.requests.length;
    result.writeAttempts = repo.attempts;
    if (repo.blocked.length || repo.errors.length) console.error(repo.blocked, repo.errors);
    await context.close();
  }
}

async function enterNativePostsList(page) {
  await page.waitForFunction(() => {
    const guide = document.querySelector('#rs-posts-guide');
    const bar = document.querySelector('#rs-posts-native-bar');
    return (guide && !guide.hidden) || (bar && !bar.hidden);
  });
  if (await postsGuide(page).isVisible()) {
    await page.locator('#posts-guide-native').click();
  }
  await page.locator('#rs-posts-native-bar').waitFor({ state: 'visible' });
  await toolbar(page, 'posts').waitFor({ state: 'visible' });
  await newEntry(page).waitFor({ state: 'visible' });
}

async function list(page, collection, { native = false } = {}) {
  await page.goto(pathOf(collection));
  if (collection === 'posts') {
    if (native) await enterNativePostsList(page);
    else await postsGuide(page).waitFor({ state: 'visible' });
    return;
  }
  await toolbar(page, collection).waitFor();
  await newEntry(page).waitFor();
}

async function assertEditor(page, route) {
  await page.waitForURL(pathOf(route));
  await title(page).waitFor();
  const note = route.startsWith('notes/');
  await field(page, note ? 'slug' : 'category').waitFor();
  assert.equal(await page.locator('.field input[type=date]').count(), note ? 1 : 2);
  await title(page).click();
  assert.ok(await title(page).evaluate(el => document.activeElement === el && !el.readOnly));
}

async function dates(page, expected, updated) {
  const values = await page.locator('.field input[type=date]').evaluateAll(inputs => inputs.map(el => el.value));
  assert.deepEqual(values, updated === undefined ? [expected] : [expected, updated]);
  for (const [key, date] of Object.entries({ date: expected, updated })) {
    if (!date) continue;
    await preview(page, key).filter({ hasText: date }).waitFor();
    assert.equal((await preview(page, key).innerText()).trim(), date);
  }
  return values;
}

async function watchDate(mixed) {
  await check('New heartbeat ' + (mixed ? 'mixed' : 'ordinary'), { mixed }, async (page, repo, result) => {
    await list(page, 'notes');
    result.calendar = await page.evaluate(() => {
      const day = new Date(2026, 5, 9);
      return [day.toISOString(), day.getDate(), day.getTimezoneOffset()];
    });
    assert.deepEqual(result.calendar, ['2026-06-08T16:00:00.000Z', mixed ? 8 : 9, mixed ? 0 : -480]);
    if (!mixed) {
      const received = await page.evaluate(async () => {
        const bytes = await (await fetch('/admin/config.yml')).arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return { size: bytes.byteLength, hash: Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('') };
      });
      assert.equal(received.hash, repo.loaded['/admin/config.yml']);
      result.config = received;
    }
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) result.route = [elapsed(), new URL(frame.url()).hash];
    });
    await newEntry(page).click({ timeout: 2000 }).catch(error => {
      if (error.name !== 'TimeoutError') throw error;
      result.clickTimeout = true;
    });
    result.clickMs = elapsed();
    await title(page).waitFor({ timeout: Math.max(1, 2000 - elapsed()) }).catch(error => {
      if (error.name !== 'TimeoutError') throw error;
      result.formTimeout = true;
    });
    result.formMs = elapsed();
    result.heartbeat = await Promise.race([page.evaluate(() => new Promise(done => requestAnimationFrame(() => done(true)))), delay(700, false)]);
    result.elapsedMs = elapsed();
    if (result.heartbeat) {
      await assertEditor(page, 'notes/new');
      await title(page).fill('心跳可用');
      assert.equal(await title(page).inputValue(), '心跳可用');
      await dates(page, await field(page, 'date').inputValue());
    }
    assert.equal(result.route[1], '#/collections/notes/new');
    assert.equal(result.heartbeat, !(mixed && original));
    assert.equal(repo.attempts, 0);
  });
}

async function beforeDates() {
  // Only the diagnostic copy of the pinned upstream artifact receives a write probe.
  const transform = (path, bytes) => {
    if (path !== '/admin/sveltia-cms.js') return;
    assert.equal(sha256(bytes), ORIGINAL);
    const anchor = 'Number(sR(n(),t.fieldConfig))&&n(e)';
    const parts = bytes.toString().split(anchor);
    assert.equal(parts.length, 2);
    return parts.join('Number(sR(n(),t.fieldConfig))&&(window.probe??=[]).push([t.fieldConfig.name,n(),z(o),e])<=6&&n(e)');
  };
  for (const route of ['notes/new', 'notes/entries/simple-note', 'posts/new', 'posts/entries/simple', 'posts/entries/' + SAMPLE]) {
    await check('Original loop ' + route, { mixed: true, transform }, async (page, repo, result) => {
      await page.goto(pathOf(route));
      await page.waitForFunction(() => window.probe?.length >= 7);
      result.trace = await page.evaluate(() => window.probe);
      for (const [, current, input, next] of result.trace) {
        assert.equal(current, input);
        assert.equal(Date.parse(current) - Date.parse(next), 86400000);
      }
      assert.equal(repo.attempts, 0);
    });
  }
  for (const variant of ['no format', 'UTC east', 'UTC west']) {
    const west = variant.endsWith('west');
    const zone = west ? 'America/Los_Angeles' : 'Asia/Singapore';
    const modify = (path, bytes) => path === '/admin/config.yml'
      ? bytes.toString().replaceAll('format: YYYY-MM-DD', variant === 'no format' ? '' : 'format: YYYY-MM-DD\n        input_timezone: utc') : undefined;
    await check(variant, { mixed: variant === 'no format', zone, transform: modify }, async (page, repo, result) => {
      await page.clock.setFixedTime(new Date(west ? '2026-12-29T03:00Z' : '2026-12-28T17:00Z'));
      await page.goto(pathOf('notes/new'));
      result.input = await field(page, 'date').inputValue();
      result.preview = (await preview(page, 'date').innerText()).trim();
      result.local = west ? '2026-12-28' : '2026-12-29';
      if (variant === 'no format') assert.notEqual(result.preview, result.input);
      else assert.notEqual(result.input, result.local);
      assert.equal(repo.attempts, 0);
    });
  }
}

async function race(mixed) {
  await check('Adjacent New ' + (mixed ? 'mixed' : 'ordinary'), { mixed }, async (page, repo, result, context) => {
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.addInitScript(() => {
      window.clicks = [];
      addEventListener('click', event => {
        const target = event.target.closest('button,a');
        const control = target?.dataset.navRoute || target?.getAttribute('aria-label') || event.target.tagName;
        const heading = document.querySelector('#nc-root [role=toolbar] h2')?.textContent;
        window.clicks.push({ at: Math.round(performance.now()), control, hash: location.hash,
          ready: heading?.includes('展示分析') ? 'posts' : heading?.includes('随心记录') ? 'notes' : null, trusted: event.isTrusted });
      }, true);
    });
    const center = async locator => {
      const { x, y, width, height } = await locator.boundingBox();
      return [x + width / 2, y + height / 2];
    };
    result.samples = [];
    for (const method of ['stable', 'adjacent', 0, 2, 5, 10, 15, 25, 35]) {
      await page.goto('about:blank');
      await list(page, 'posts', { native: true });
      await page.evaluate(() => { window.clicks = []; });
      const next = nav(page, 'notes');
      const create = newEntry(page);
      if (method === 'stable') {
        await next.click();
        await toolbar(page, 'notes').waitFor();
        await create.click();
      } else if (method === 'adjacent') {
        await next.evaluate(link => {
          const old = document.querySelector('#nc-root button[aria-label="Create New Entry"]');
          link.click();
          old.click();
        });
      } else {
        const navPoint = await center(next);
        const newPoint = await center(create);
        await page.mouse.click(...navPoint);
        if (method) await delay(method);
        await page.mouse.click(...newPoint);
      }
      const [first, second] = await page.evaluate(() => window.clicks);
      const sample = { method, first, second, gapMs: second && second.at - first.at };
      result.samples.push(sample);
      assert.equal(first.control, 'notes');
      const hit = second?.control === 'Create New Entry';
      if (hit) assert.equal(second.hash, '#/collections/notes');
      await page.waitForFunction(() => location.hash.endsWith('/new')
        ? !!document.querySelector('.field[data-key-path=title] input')
        : document.querySelector('#nc-root [role=toolbar] h2')?.textContent.includes('随心记录')).catch(error => { console.error(page.url(), sample); throw error; });
      sample.final = new URL(page.url()).hash;
      sample.fields = await page.locator('.field').evaluateAll(fields => fields.map(el => el.dataset.keyPath));
      if (!hit) {
        sample.outcome = 'miss';
        assert.equal(sample.final, '#/collections/notes');
        continue;
      }
      if (sample.final.endsWith('posts/new')) {
        // Observe the wrong form without interacting: upstream can back up
        // even a pristine empty post on pointerdown and contaminate later samples.
        await field(page, 'category').waitFor();
        assert.equal(await page.locator('.field input[type=date]').count(), 2);
        sample.outcome = 'wrong';
        assert.ok(original && method !== 'stable');
        continue;
      }
      if (sample.final === '#/collections/notes') {
        sample.outcome = 'blocked';
        assert.notEqual(method, 'stable');
        await page.locator('#tree-toast').filter({ hasText: '栏目正在切换' }).waitFor();
        await toolbar(page, 'notes').waitFor();
        await create.click();
      } else sample.outcome = 'correct';
      await assertEditor(page, 'notes/new');
      await slug(page).focus();
      assert.equal(await nav(page, 'notes').getAttribute('aria-current'), 'page');
    }
    const hits = result.samples.filter(s => s.second?.trusted && s.second.control === 'Create New Entry');
    assert.ok(hits.some(s => typeof s.method === 'number'), 'No adjacent pointer hit');
    assert.equal(result.samples.some(s => s.outcome === 'wrong'), original);
    if (original) assert.ok(hits.some(s => s.outcome === 'wrong'), 'No trusted pointer reproduced the race');
    else assert.equal(result.samples.find(s => s.method === 'adjacent').outcome, 'blocked');
    assert.equal(repo.attempts, 0);
  });
}

const draft = page => page.getByRole('switch', { name: /草稿/ });
const body = page => page.locator('.field[data-key-path=content] textarea');
const treeLink = (page, id) => page.locator('[data-tree-row][data-id="' + id + '"] a.tree-entry');

async function calendar() {
  for (const [zone, start, next, expected, nextDay] of [
    ['Asia/Singapore', '2026-12-31T15:59:00Z', '2026-12-31T16:01:00Z', '2026-12-31', '2027-01-01'],
    ['America/Los_Angeles', '2026-12-29T03:00:00Z', '2026-12-29T08:01:00Z', '2026-12-28', '2026-12-29'],
    ['Asia/Singapore', '2024-02-29T15:59:00Z', '2024-02-29T16:01:00Z', '2024-02-29', '2024-03-01'],
  ]) {
    await check('Local day ' + expected, { zone, mixed: zone === 'Asia/Singapore' }, async (page, repo, result) => {
      await page.clock.setFixedTime(new Date(start));
      await list(page, 'posts');
      await page.locator('.tree-new').click();
      await assertEditor(page, 'posts/new');
      result.initial = await dates(page, expected, '');
      await page.clock.setFixedTime(new Date(next));
      await dates(page, expected, '');
      await button(page, 'Cancel Editing').click();
      await postsGuide(page).waitFor({ state: 'visible' });
      await nav(page, 'notes').click();
      await toolbar(page, 'notes').waitFor();
      await newEntry(page).press('Enter');
      await assertEditor(page, 'notes/new');
      result.afterMidnight = await dates(page, nextDay);
      assert.equal(repo.attempts, 0);
    });
  }
  await check('Invalid leap day and empty required', { mixed: true }, async (page, repo, result) => {
    repo.files.set(POST, repo.files.get(POST).replace('2026-11-19', '2023-02-29'));
    await page.goto(pathOf('posts/entries/simple'));
    await title(page).fill('校验日期');
    await button(page, 'Save').click();
    await page.getByText('请输入有效日期（YYYY-MM-DD）').first().waitFor();
    assert.equal(repo.attempts, 0);
    await field(page, 'date').fill('2024-02-29');
    await dates(page, '2024-02-29', '2026-11-20');
    await field(page, 'date').fill('');
    await button(page, 'Save').click();
    await page.locator('.field[data-key-path=date] input[aria-invalid=true]').waitFor();
    assert.equal(repo.attempts, 0);
    await button(page, 'Today').first().click();
    assert.match(await field(page, 'date').inputValue(), /^\d{4}-\d\d-\d\d$/);
    result.rejected = ['2023-02-29', ''];
  });
}

async function saveCase(collection, isNew, isDraft = false) {
  const notes = collection === 'notes';
  const id = isNew ? (isDraft ? 'private-note' : notes ? '2028-02-29' : 'new-post') : notes ? 'simple-note' : 'simple';
  const path = 'src/content/' + collection + '/' + id + '.mdoc';
  const route = collection + '/entries/' + id;
  const day = isNew ? '2028-02-29' : '2024-02-29';
  const updated = notes ? undefined : isNew ? '2028-03-01' : '';
  const name = '写作测试' + id;
  await check('Save and reopen ' + id, { mixed: true }, async (page, repo, result) => {
    if (isNew) {
      await list(page, notes ? 'posts' : 'notes', { native: notes });
      await nav(page, collection).click();
      // Deliberately invoke the old action before the CMS transition if still present.
      await page.evaluate(() => document.querySelector('button[aria-label="Create New Entry"]')?.click());
      await page.waitForFunction(collection => location.hash.endsWith('/new') ||
        (collection === 'posts'
          ? (document.querySelector('#rs-posts-guide') && !document.querySelector('#rs-posts-guide').hidden)
          : document.querySelector('#nc-root [role=toolbar] h2')?.textContent.includes('随心记录')), collection);
      if (!page.url().endsWith('/new')) {
        if (collection === 'posts') await page.locator('#posts-guide-new').click();
        else await newEntry(page).click();
      }
      await assertEditor(page, collection + '/new');
      const identifier = notes ? slug(page) : page.getByRole('textbox', { name: 'Slug', exact: true });
      await identifier.fill(id);
    } else {
      await page.goto(pathOf(route));
      await assertEditor(page, route);
      result.initial = await dates(page, '2026-11-19', notes ? undefined : '2026-11-20');
      assert.equal(await title(page).inputValue(), notes ? 'Simple Note' : 'Simple Post');
    }
    await title(page).fill(name);
    await field(page, 'date').fill(day);
    if (!notes && isNew) {
      await field(page, 'updated').fill(updated);
      await page.locator('.field[data-key-path=cover] input[type=file]').first().setInputFiles('public/img/avatar.jpg');
      await page.locator('.field[data-key-path=cover] img').first().waitFor();
    }
    if (!notes && !isNew) await button(page, 'Clear').click();
    if (isDraft) await draft(page).click();
    await draft(page).scrollIntoViewIfNeeded();
    const content = (isNew ? '' : (await body(page).inputValue()).trim() + '\n\n') + '正文保留中文。';
    await body(page).fill(content);
    await page.locator('[role=document] [data-key-path=content]').filter({ hasText: '正文保留中文。' }).waitFor();
    result.edited = await dates(page, day, updated);
    assert.equal(repo.attempts, 0);
    repo.gate = (_, mode) => mode === 'write' ? { waitMs: 280 } : null;
    await button(page, 'Save').dblclick();
    await page.waitForURL(pathOf(collection));
    if (collection === 'posts') await enterNativePostsList(page);
    else await toolbar(page, collection).waitFor();
    await page.getByRole('row', { name: new RegExp(notes ? id : name) }).first().waitFor();
    const source = repo.files.get(path);
    assert.ok(source.includes('title: ' + name));
    assert.ok(source.includes('draft: ' + isDraft));
    assert.ok(source.includes('\ndate: ' + day + '\n'));
    assert.ok(source.includes(content));
    if (!isNew) assert.ok(source.includes('/img/avatar.jpg'));
    if (notes) assert.ok(source.includes('slug: ' + id));
    else if (isNew) {
      assert.ok(source.includes('updated: ' + updated));
      assert.ok(source.includes('cover: /img/covers/new-post/avatar.jpg'));
      assert.deepEqual(repo.files.get('public/img/covers/new-post/avatar.jpg'), repo.files.get('public/img/avatar.jpg'));
    } else assert.match(source, /\nupdated: (?:''|"")\n/);
    result.file = { path, day, updated, draft: isDraft, sha256: sha256(source) };
    assert.equal(repo.attempts, 1);
    assert.equal(repo.writes.length, 1);
    assert.deepEqual(repo.writes[0].filter(file => file.endsWith('.mdoc')), [path]);
    // A fresh context shares the repository and no browser cache, draft or pending state.
    const fresh = await openWorkspace(browser, repo, { zone: 'America/Los_Angeles' });
    try {
      const reopened = await fresh.newPage();
      await reopened.goto(pathOf(route));
      await assertEditor(reopened, route);
      assert.equal(await title(reopened).inputValue(), name);
      if (notes) assert.equal(await slug(reopened).inputValue(), id);
      assert.equal(await draft(reopened).isChecked(), isDraft);
      await draft(reopened).scrollIntoViewIfNeeded();
      assert.equal((await body(reopened).inputValue()).trim(), content);
      result.reopened = await dates(reopened, day, updated);
      assert.equal(repo.attempts, 1);
    } finally {
      await fresh.close();
    }
    for (const file of repo.writes[0]) {
      const destination = join(OUTPUT, 'saved', file);
      await mkdir(resolve(destination, '..'), { recursive: true });
      await writeFile(destination, repo.files.get(file));
    }
  });
}

async function drafts() {
  await check('Cancel navigation and restore unsaved backup', { mixed: true }, async (page, repo, result, context) => {
    await list(page, 'notes');
    await newEntry(page).click();
    await assertEditor(page, 'notes/new');
    await slug(page).fill('backup-note');
    await title(page).fill('未提交的草稿');
    await field(page, 'date').fill('2024-02-29');
    await draft(page).click();
    const verify = async target => {
      assert.equal(await slug(target).inputValue(), 'backup-note');
      assert.equal(await title(target).inputValue(), '未提交的草稿');
      assert.ok(await draft(target).isChecked());
      await dates(target, '2024-02-29');
      assert.equal(repo.attempts, 0);
    };
    result.cancelled = [];
    page.on('dialog', async dialog => {
      result.cancelled.push(dialog.type());
      await dialog.dismiss();
    });
    await nav(page, 'posts').click();
    await verify(page);
    await button(page, 'Cancel Editing').click();
    await page.waitForFunction(() => location.hash.endsWith('notes/new'));
    await verify(page);
    await button(page, 'Create Entry or Assets').click();
    await page.getByRole('menuitem', { name: '博客长文' }).click();
    await verify(page);
    assert.deepEqual(result.cancelled, ['confirm', 'confirm', 'confirm']);
    await delay(900); // CMS backup debounce is 500ms. The dialog below proves persistence.
    const second = await context.newPage();
    await second.goto(pathOf('notes/new'));
    await button(second, 'Restore').click();
    await second.getByText('Draft backup restored.').waitFor();
    result.readyAtToast = await slug(second).inputValue() === 'backup-note';
    await second.waitForFunction(() => document.querySelector('.field[data-key-path=slug] input')?.value === 'backup-note');
    await verify(second);
    await delay(650);
    await verify(second);
    result.restored = true;
  });
  await check('Conflict keeps local edit and remote content', {}, async (page, repo, result) => {
    await page.goto(pathOf('posts/entries/simple'));
    await title(page).fill('冲突中的标题');
    const newer = repo.files.get(POST) + '\n其他编辑者的新内容\n';
    repo.files.set(POST, newer);
    repo.conflict = true;
    await button(page, 'Save').click();
    await page.getByText(/Branch head changed/).first().waitFor();
    await button(page, 'OK').click();
    assert.equal(repo.attempts, 1);
    assert.deepEqual(repo.writes, []);
    assert.equal(repo.files.get(POST), newer);
    assert.equal(await title(page).inputValue(), '冲突中的标题');
    result.rejected = repo.attempts;
  });
}

async function earlyInput() {
  await check('4x first visible and settled input', {}, async (page, repo, result) => {
    result.samples = [];
    for (const offset of [0, 850]) {
      for (let i = 0; i < 3; i++) {
        // Keep each unsaved test isolated, including its IndexedDB.
        const first = i === 0 && offset === 0;
        const run = first ? page.context() : await openWorkspace(browser, repo);
        const target = first ? page : await run.newPage();
        const cpu = await run.newCDPSession(target);
        await cpu.send('Emulation.setCPUThrottlingRate', { rate: 4 });
        await target.addInitScript(() => {
          window.slugEvents = [];
          document.addEventListener('input', e => {
            if (e.target.matches('.field[data-key-path=slug] input')) window.slugEvents.push([e.isTrusted, e.target.value]);
          });
        });
        try {
          await list(target, 'notes');
          await newEntry(target).click();
          await slug(target).waitFor();
          if (offset) await delay(offset);
          const text = 'input-' + offset + '-' + i;
          await slug(target).fill(text);
          const immediate = await slug(target).inputValue();
          await title(target).fill('中文标题');
          await delay(1200);
          const later = await slug(target).inputValue();
          const events = await target.evaluate(() => window.slugEvents);
          result.samples.push({ offset, immediate, later, events });
          assert.deepEqual([immediate, later], [text, text]);
          assert.ok(events.some(([trusted, value]) => trusted && value === text));
          assert.equal(await title(target).inputValue(), '中文标题');
        } finally {
          await run.close();
        }
      }
    }
    assert.equal(repo.attempts, 0);
  });
}

async function articleRoutes(mixed) {
  await check('Article paths ' + (mixed ? 'mixed' : 'ordinary'), { mixed }, async (page, repo, result) => {
    result.runs = [];
    await page.addInitScript(() => {
      window.timing = { longTasks: [] };
      const mark = key => { window.timing[key] ??= Math.round(performance.now()); };
      if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
        new PerformanceObserver(list => {
          for (const item of list.getEntries()) window.timing.longTasks.push(Math.round(item.duration));
        }).observe({ type: 'longtask' });
      }
      window.addEventListener('click', e => {
        if (e.target.closest('.tree-entry, [role=gridcell]')) mark('click');
      }, true);
      window.addEventListener('hashchange', () => mark('hash'), true);
      // Record first attachment separately from a paint and the external focus check.
      new MutationObserver(() => {
        const form = document.querySelector('.field[data-key-path=title] input');
        if (!form || window.timing.form !== undefined) return;
        mark('form');
        requestAnimationFrame(() => mark('frame'));
      }).observe(document, { childList: true, subtree: true });
    });
    const samplePath = 'src/content/posts/' + SAMPLE + '.mdoc';
    const source = repo.files.get(samplePath);
    const cases = [[SAMPLE, '如何提取 B 站视频字幕', '2026-06-09', ''], ['simple', 'Simple Post', '2026-11-19', '2026-11-20']];
    for (const [id, label, day, updated] of cases) {
      for (const via of ['direct', 'list', 'tree']) {
        const route = 'posts/entries/' + id;
        const start = performance.now();
        const before = repo.requests.length;
        if (via === 'direct') {
          await page.goto('about:blank');
          await page.goto(pathOf(route));
        } else {
          if (via === 'list') await enterNativePostsList(page);
          else if (await page.locator('#rs-posts-native-bar').isVisible()) {
            await page.locator('#posts-guide-return').click();
            await postsGuide(page).waitFor({ state: 'visible' });
          }
          await page.evaluate(() => { window.timing = { longTasks: [] }; });
          const link = via === 'tree' ? treeLink(page, id) : page.getByRole('gridcell', { name: label, exact: true });
          await link.click();
        }
        await assertEditor(page, route);
        assert.equal(await title(page).inputValue(), label);
        const readyMs = Math.round(performance.now() - start);
        await page.waitForFunction(() => !!window.timing.frame);
        await dates(page, day, updated);
        await page.locator('[data-tree-row].is-selected[data-id="' + id + '"]').waitFor();
        await draft(page).scrollIntoViewIfNeeded();
        const text = (await body(page).inputValue()).trim();
        assert.ok(text.length > 0);
        if (id === SAMPLE) {
          assert.equal(sha256(text), sha256(source.slice(source.indexOf('\n---\n') + 5).trim()));
          assert.ok(text.includes('/img/content/' + SAMPLE));
        }
        const timings = await page.evaluate(() => ({ ...window.timing, focusChecked: Math.round(performance.now()) }));
        const back = performance.now();
        await button(page, 'Cancel Editing').click();
        await page.waitForFunction(() => {
          const guide = document.querySelector('#rs-posts-guide');
          const bar = document.querySelector('#rs-posts-native-bar');
          return (guide && !guide.hidden) || (bar && !bar.hidden);
        });
        result.runs.push({ id, via, readyMs, returnMs: Math.round(performance.now() - back),
          requests: repo.requests.length - before, timings });
      }
    }
    assert.equal(repo.files.get(samplePath), source);
    assert.equal(repo.attempts, 0);
  });
}

async function verifyPostsSignOut(page) {
  await page.locator('#nc-root .toolbar-wrapper button[aria-label="Show Account Menu"]').click();
  const login = page.getByRole('button', { name: /Sign In with/i });
  async function signOut() {
    await page.getByRole('menuitem', { name: /Sign Out/i }).click();
    await login.waitFor({ state: 'visible' });
    assert.equal(await postsGuide(page).isVisible(), false);
    assert.equal(await page.locator('#rs-posts-native-bar').isVisible(), false);
  }

  // Sample the first login layout frame independently of the immediate DOM assertions.
  const [frame] = await Promise.all([
    page.waitForFunction(() => {
      const button = document.querySelector('#nc-root button[data-label^="Sign In with"]');
      if (!button?.getClientRects().length) return false;
      const layers = [...document.querySelectorAll('#rs-posts-guide, #rs-posts-native-bar')];
      return layers.filter(el => el.getClientRects().length || el.contains(document.activeElement)).map(el => el.id);
    }),
    signOut(),
  ]);
  assert.deepEqual(await frame.jsonValue(), [], 'posts controls must leave the first login frame');

  // A native view transition may temporarily own pointer hit testing.
  await page.evaluate(() => document.activeViewTransition?.finished);
  assert.ok(await login.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), 'login button receives pointer events');
  await login.click({ trial: true });
}

async function navigation() {
  await check('Rapid return, explicit creation and keyboard', { mixed: true }, async (page, repo, result) => {
    await list(page, 'posts');
    await page.evaluate(() => {
      for (const route of ['notes', 'posts', 'notes']) document.querySelector('.rs-admin-links [data-nav-route=' + route + ']').click();
    });
    await toolbar(page, 'notes').waitFor();
    await button(page, 'Create Entry or Assets').click();
    await page.getByRole('menuitem', { name: '博客长文' }).click();
    await assertEditor(page, 'posts/new');
    await page.goBack();
    await toolbar(page, 'notes').waitFor();
    await page.goForward();
    await assertEditor(page, 'posts/new');
    await nav(page, 'posts').click();
    await postsGuide(page).waitFor({ state: 'visible' });
    await enterNativePostsList(page);
    // The heading can appear before Chrome releases the outgoing view. Exercise
    // the list shortcut once ready. race() separately targets the transition.
    await page.waitForFunction(() => !document.activeViewTransition);
    await newEntry(page).waitFor();
    await page.keyboard.press('Control+e');
    await assertEditor(page, 'posts/new');
    await nav(page, 'notes').press('Enter');
    await toolbar(page, 'notes').waitFor();
    await newEntry(page).press('Enter');
    await assertEditor(page, 'notes/new');
    await title(page).fill('新建随心');
    page.once('dialog', dialog => dialog.accept());
    await nav(page, 'posts').click();
    await enterNativePostsList(page);
    await page.locator('#posts-guide-return').click();
    await postsGuide(page).waitFor({ state: 'visible' });
    await treeLink(page, 'long').press('Enter');
    await assertEditor(page, 'posts/entries/long');
    await draft(page).scrollIntoViewIfNeeded();
    assert.ok((await body(page).inputValue()).length > 4000);
    await treeLink(page, SAMPLE).click();
    await page.waitForFunction(() => document.querySelector('.field[data-key-path=title] input')?.value.includes('B 站'));
    await assertEditor(page, 'posts/entries/' + SAMPLE);
    await treeLink(page, 'simple').click();
    await page.waitForFunction(() => document.querySelector('.field[data-key-path=title] input')?.value === 'Simple Post');
    await assertEditor(page, 'posts/entries/simple');
    await title(page).fill('保留当前草稿');
    page.once('dialog', dialog => dialog.dismiss());
    await treeLink(page, SAMPLE).click();
    assert.equal(page.url(), pathOf('posts/entries/simple'));
    assert.equal(await title(page).inputValue(), '保留当前草稿');
    assert.equal(await page.locator('.is-selected[data-tree-row]').getAttribute('data-id'), 'simple');
    assert.equal(repo.attempts, 0);
    result.cancelledTreeSwitch = true;
  });
  await check('Slow tree, failed read, retry and input', {}, async (page, repo, result) => {
    repo.gate = path => path.endsWith('/contents/src/content/posts') ? { waitMs: 1400, status: 503 } : null;
    await list(page, 'posts');
    assert.equal(await page.locator('#posts-guide-total').textContent(), '—');
    await enterNativePostsList(page);
    await page.getByRole('gridcell', { name: 'Simple Post' }).click();
    await assertEditor(page, 'posts/entries/simple');
    await title(page).fill('等待期间仍可编辑');
    await page.locator('#tree-state.is-error').waitFor();
    repo.gate = null;
    await page.locator('#tree-refresh').click();
    await treeLink(page, 'simple').waitFor();
    assert.equal(await title(page).inputValue(), '等待期间仍可编辑');
    result.retry = repo.requests.filter(r => r.path.endsWith('/contents/src/content/posts'));
    assert.deepEqual(result.retry.map(r => r.status), [503, 200]);
    assert.equal(repo.attempts, 0);
  });
  await check('Narrow touch and sidebar', { mobile: true }, async (page, repo) => {
    await list(page, 'posts');
    await page.locator('#posts-guide-open-tree').tap();
    await treeLink(page, SAMPLE).tap();
    await assertEditor(page, 'posts/entries/' + SAMPLE);
    assert.equal(await page.locator('#tree-mobile-open').getAttribute('aria-expanded'), 'false');
    await button(page, 'Cancel Editing').tap();
    await postsGuide(page).waitFor({ state: 'visible' });
    await page.locator('.rs-admin-mobile-menu summary').tap();
    await page.locator('.rs-admin-mobile-menu-panel [data-nav-route=notes]').tap();
    await toolbar(page, 'notes').waitFor();
    await newEntry(page).tap();
    await assertEditor(page, 'notes/new');
    await title(page).fill('窄屏写作');
    assert.equal(await title(page).inputValue(), '窄屏写作');
    assert.equal(repo.attempts, 0);
  });
  await check('Posts root login, sign-out and local repo boundaries', {}, async (page, repo, result, context) => {
    // 1. Signed-out state must show Sveltia login screen unobstructed.
    const signedOutContext = await openWorkspace(browser, repo, {});
    await signedOutContext.addInitScript((origin) => {
      if (location.origin !== origin || window !== window.top) return;
      localStorage.removeItem('sveltia-cms.user');
    }, ORIGIN);
    try {
      const signedOutPage = await signedOutContext.newPage();
      await signedOutPage.goto(pathOf('posts'));
      await signedOutPage.getByRole('button', { name: /Sign In with/i }).waitFor({ state: 'visible' });
      assert.equal(await postsGuide(signedOutPage).isVisible(), false);
    } finally {
      await signedOutContext.close();
    }
    // 2. Local mode before picking directory must not occlude Work with Local Repository.
    const localContext = await openWorkspace(browser, repo, {});
    await localContext.addInitScript((origin) => {
      if (location.origin !== origin || window !== window.top) return;
      localStorage.setItem('sveltia-cms.user', JSON.stringify({ backendName: 'local' }));
    }, ORIGIN);
    try {
      const localPage = await localContext.newPage();
      await localPage.goto(pathOf('posts'));
      await localPage.getByRole('button', { name: /Work with Local Repository/i }).waitFor({ state: 'visible' });
      assert.equal(await postsGuide(localPage).isVisible(), false);
    } finally {
      await localContext.close();
    }
    // 3. Expired GitHub token (401 on /user) must fall back to login unobstructed.
    const expiredRepo = await createRepository();
    expiredRepo.gate = path => path === '/user' ? { status: 401 } : null;
    const expiredContext = await openWorkspace(browser, expiredRepo, {});
    try {
      const expiredPage = await expiredContext.newPage();
      await expiredPage.goto(pathOf('posts'));
      await expiredPage.getByRole('button', { name: /Sign In with/i }).waitFor({ state: 'visible' });
      assert.equal(await postsGuide(expiredPage).isVisible(), false);
    } finally {
      await expiredContext.close();
    }
    // 4. Signing out from signed-in posts root must hide guide card and expose login screen.
    await list(page, 'posts');
    await verifyPostsSignOut(page);
    assert.equal(repo.attempts, 0);
    result.boundariesChecked = ['signed-out', 'local-unconnected', 'expired-401', 'sign-out'];
  });
  for (const [motion, native] of [['reduce', true], ['no-transition', false], ['no-transition', true]]) {
    await check('Posts sign-out: ' + motion + (native ? ', native list' : ', guide'), {}, async (page, repo) => {
      if (motion === 'reduce') await page.emulateMedia({ reducedMotion: 'reduce' });
      else await page.addInitScript(() => { delete Document.prototype.startViewTransition; });
      await list(page, 'posts', { native });
      await verifyPostsSignOut(page);
      assert.equal(repo.attempts, 0);
    });
  }
}

try {
  await watchDate(false);
  await watchDate(true);
  if (original) await beforeDates();
  await articleRoutes(false);
  await race(false);
  if (!original) {
    await race(true);
    await articleRoutes(true);
    await calendar();
    await saveCase('notes', true);
    await saveCase('posts', true);
    await saveCase('notes', false);
    await saveCase('posts', false);
    await saveCase('notes', true, true);
    await drafts();
    await navigation();
    await earlyInput();
  }
  report.complete = true;
} finally {
  await browser.close();
  await writeFile(join(OUTPUT, 'writing.json'), JSON.stringify(report, null, 2) + '\n');
  clearTimeout(deadline);
}
