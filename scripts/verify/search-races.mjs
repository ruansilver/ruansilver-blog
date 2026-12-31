import assert from 'node:assert/strict';

// 首次导入在模块求值时停住。查询序号独立于输入序号，能区分前后两次 A。
const pagefindModule = `
  await probe.step('import');
  export const init = () => probe.step('init');
  let count = 0;
  export async function search(query) {
    const title = query + ++count;
    const outcome = await probe.step('search', title);
    return { results: outcome === 'empty' ? [] : [{
      async data() {
        await probe.step('data', title);
        return { meta: { title }, url: '/notes/index.html' };
      }
    }] };
  }
`;

async function prepare(page, origin, phase) {
  await page.route('https://**', route => route.abort());
  await page.route(origin + '/pagefind/pagefind.js', route => route.fulfill(phase === 'missing'
    ? { status: 404 } : { contentType: 'text/javascript', body: pagefindModule }));
  await page.goto(origin + '/notes/album/');
  await page.waitForFunction(() => window.__rsReady);
  await page.evaluate(phase => {
    const events = [], writes = [];
    const box = document.querySelector('#rs-search-results');
    let input = 0, held = false;
    document.addEventListener('input', e => events.push([++input, 'input', e.target.value]), true);
    new MutationObserver(() => writes.push([input, box.isConnected, box.textContent])).observe(box, { childList: true });
    window.probe = {
      events, writes, box,
      async step(stage, title = '') {
        events.push([input, 'start', stage, title]);
        let outcome = 'ok';
        if (!held && phase === stage) {
          held = true;
          outcome = await new Promise(resolve => { probe.release = resolve; });
        }
        events.push([input, 'end', stage, title, outcome]);
        if (outcome === 'reject') throw Error(stage);
        return outcome;
      },
    };
  }, phase);
}

async function verifyRace(page, origin, phase, sequence, outcome = 'ok') {
  // 只推进防抖用的时间。所有异步步骤另等明确的启动、完成或 DOM 信号。
  const time = Date.UTC(2030, 0, 1);
  await page.clock.install({ time });
  await prepare(page, origin, phase);
  await page.clock.pauseAt(time + 60_000);
  await page.keyboard.press('/');
  const input = page.getByRole('searchbox');
  const box = page.locator('#rs-search-results');
  const cold = phase === 'import' || phase === 'init';
  const enter = async value => {
    await input.fill(value);
    assert.equal(await box.textContent(), '');
    await page.clock.runFor(180);
  };
  if (phase === 'missing') {
    const response = page.waitForResponse(origin + '/pagefind/pagefind.js');
    await enter('A');
    const status = (await response).status();
    assert.equal(status, 404);
    await box.getByText(/搜索索引在网站构建后生成/).waitFor();
    return { phase, status, text: await box.textContent() };
  }
  await enter('A');
  await page.waitForFunction(() => !!probe.release);
  const expected = [];
  for (const [i, value] of sequence.slice(1).entries()) {
    await enter(value);
    if (!cold && value.trim()) {
      const title = value + (i + 2);
      await box.getByText(title, { exact: true }).waitFor();
      expected.push([i + 2, true, title]);
    } else assert.equal(await box.textContent(), '');
  }
  const latest = sequence.at(-1);
  if (sequence.length === 1) {
    const text = outcome === 'empty' ? '没有找到「A」相关内容。' : '搜索失败，请稍后重试。';
    expected.push([1, true, text]);
  } else if (cold && latest.trim()) {
    expected.push([sequence.length, true, latest + '1']);
  }
  await page.evaluate(outcome => probe.release(outcome), outcome);
  await page.waitForFunction(stage => probe.events.some(e => e[1] === 'end' && e[2] === stage),
    cold ? 'init' : phase);
  if (expected.length) await box.getByText(expected.at(-1)[2], { exact: true }).waitFor();
  const { events, writes } = await page.evaluate(() => ({ events: probe.events, writes: probe.writes }));
  assert.deepEqual(writes.filter(([, , text]) => text), expected, phase + JSON.stringify(sequence));
  assert.equal(await box.textContent(), expected.at(-1)?.[2] ?? '');
  assert.equal(events.filter(e => e[1] === 'start' && e[2] === 'init').length, 1);
  const queries = events.filter(e => e[1] === 'start' && e[2] === 'search');
  assert.deepEqual(queries.map(e => e[0]), cold
    ? (latest.trim() ? [sequence.length] : [])
    : sequence.map((v, i) => v.trim() ? i + 1 : 0).filter(Boolean));
  return { phase, sequence, outcome, events, writes };
}

async function verifyDebounce(page, origin) {
  const time = Date.UTC(2030, 0, 1);
  await page.clock.install({ time });
  await prepare(page, origin, 'data');
  await page.clock.pauseAt(time + 60_000);
  await page.keyboard.press('/');
  const input = page.getByRole('searchbox');
  await input.fill('A');
  await page.clock.runFor(180);
  await page.waitForFunction(() => !!probe.release);
  await input.fill('B');
  await page.clock.runFor(179);
  await page.evaluate(() => probe.release('ok'));
  await input.fill('C');
  await page.clock.runFor(180);
  await page.getByText('C2', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => probe.writes), [[3, true, 'C2']]);
  await input.fill('   ');
  assert.equal(await page.locator('#rs-search-results').textContent(), '');
  await page.clock.runFor(181);
  const calls = await page.evaluate(() => probe.events.filter(e => e[1] === 'start' && e[2] === 'search'));
  assert.deepEqual(calls.map(e => e[3]), ['A1', 'C2']);
  return { calls, writes: await page.evaluate(() => probe.writes) };
}

async function verifyReopen(page, origin, phase) {
  await prepare(page, origin, phase);
  await page.keyboard.press('/');
  await page.getByRole('searchbox').fill('A');
  await page.waitForFunction(() => !!probe.release);
  await page.keyboard.press('Escape');
  if (phase === 'init') await page.evaluate(() => probe.release('reject'));
  await page.keyboard.press('/');
  const title = phase === 'init' ? 'A1' : 'A2';
  await page.getByText(title, { exact: true }).waitFor();
  if (phase === 'data') await page.evaluate(() => probe.release('ok'));
  const writes = await page.evaluate(() => probe.writes);
  assert.deepEqual(writes, [[1, true, title]]);
  return { phase, writes };
}

export async function navigate(page, action, path) {
  const start = await page.evaluate(() => {
    window.loadedPath = null;
    document.addEventListener('astro:page-load', () => { window.loadedPath = location.pathname; }, { once: true });
    return performance.timeOrigin;
  });
  await action();
  await page.waitForFunction(path => window.loadedPath === path, path);
  assert.equal(await page.evaluate(() => performance.timeOrigin), start, '必须为同文档导航');
}

async function verifyLeave(page, origin) {
  await prepare(page, origin, 'data');
  await navigate(page, () => page.locator('.backto').click(), '/notes/');
  await page.keyboard.press('/');
  const input = page.getByRole('searchbox');
  await input.fill('A');
  await page.waitForFunction(() => !!probe.release);
  await page.evaluate(() => { probe.oldBox = document.querySelector('#rs-search-results'); });
  await navigate(page, () => page.goBack(), '/notes/album/');
  await page.evaluate(() => probe.release('ok'));
  assert.deepEqual(await page.evaluate(() => [probe.oldBox.isConnected, probe.oldBox.textContent]), [false, '']);
  assert.equal(await page.locator('#rs-search-results').textContent(), '');

  // 在换页前最后一次输入，确保 180ms 窗口横跨两个页面。
  await page.keyboard.press('/');
  await page.evaluate(() => {
    document.addEventListener('astro:before-swap', () => {
      const input = document.querySelector('#rs-search-input');
      input.value = 'pending';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      setTimeout(() => { probe.elapsed = true; }, 180);
    }, { capture: true, once: true });
  });
  await navigate(page, () => page.goForward(), '/notes/');
  await page.waitForFunction(() => probe.elapsed);
  await page.keyboard.press('/');
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('#rs-search-results').textContent(), '');
  await input.fill('B');
  await page.getByText('B2', { exact: true }).waitFor();
  const events = await page.evaluate(() => probe.events);
  assert.deepEqual(events.filter(e => e[1] === 'start' && e[2] === 'search').map(e => e[3]), ['A1', 'B2']);
  return events;
}

export async function verifySearchRaces(browser, origin) {
  const errors = [], races = [];
  async function run(check, ...args) {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    try {
      return await check(page, origin, ...args);
    } finally {
      await page.close();
    }
  }
  for (const phase of ['import', 'init', 'search', 'data']) {
    for (const next of [[''], ['   '], ['B'], ['B', 'A']]) {
      races.push(await run(verifyRace, phase, ['A', ...next]));
    }
  }
  for (const phase of ['search', 'data']) {
    for (const sequence of [['A'], ['A', 'B'], ['A', 'B', 'A'], ['A', '']]) {
      races.push(await run(verifyRace, phase, sequence, 'reject'));
      if (phase === 'search') races.push(await run(verifyRace, phase, sequence, 'empty'));
    }
  }
  const missing = await run(verifyRace, 'missing', ['A']);
  const debounce = await run(verifyDebounce);
  const reopen = [await run(verifyReopen, 'init'), await run(verifyReopen, 'data')];
  const leave = await run(verifyLeave);
  assert.deepEqual(errors, []);
  return { races, missing, debounce, reopen, leave, errors };
}
