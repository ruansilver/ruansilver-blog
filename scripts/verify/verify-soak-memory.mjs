import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { collectSoakPageSample, collectRetainedSoakPageSample, installRuntimeInstrumentation } from './verify-immersive-entry-seo-performance.mjs';

const output = `output/soak-memory/run-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { scope: 'Original collector on a stable blank Chrome page and intentional retained JS Arrays. Product/hour acceptance remains in the real soak.',
  sourceSha256: createHash('sha256').update(await readFile('scripts/verify/verify-immersive-entry-seo-performance.mjs')).digest('hex'),
  raw: [], retained: [], metricsOnly: [], leak: [], passed: false };
const growing = values => values.every((value, index) => index === 0 || value > values[index - 1]);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const context = await browser.newContext();
  await installRuntimeInstrumentation(context);
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await page.goto('data:text/html,<title>Soak memory control</title>');
  await session.send('Performance.enable');
  for (let index = 0; index < 5; index++) await collectRetainedSoakPageSample(page, session);
  report.baseline = await collectRetainedSoakPageSample(page, session);
  for (let index = 0; index < 13; index++) report.raw.push(await collectSoakPageSample(page, session));
  report.afterRawGc = await collectRetainedSoakPageSample(page, session);
  for (let index = 0; index < 13; index++) report.retained.push(await collectRetainedSoakPageSample(page, session));
  for (let index = 0; index < 13; index++) {
    const metrics = await session.send('Performance.getMetrics');
    report.metricsOnly.push(metrics.metrics.find(metric => metric.name === 'JSHeapUsedSize').value);
  }
  for (let index = 0; index < 8; index++) {
    await page.evaluate(() => {
      window.__rsRetainedControl ??= [];
      window.__rsRetainedControl.push(new Array(131072).fill(1.25));
    });
    report.leak.push(await collectRetainedSoakPageSample(page, session));
  }
  await page.evaluate(() => { delete window.__rsRetainedControl; });
  report.released = await collectRetainedSoakPageSample(page, session);
  report.rawMonotonic = growing(report.raw.map(sample => sample.heapBytes));
  report.retainedMonotonic = growing(report.retained.map(sample => sample.heapBytes));
  report.metricsOnlyMonotonic = growing(report.metricsOnly);
  report.leakMonotonic = growing(report.leak.map(sample => sample.heapBytes));
  report.leakGrowthBytes = report.leak.at(-1).heapBytes - report.baseline.heapBytes;
  assert.equal(report.rawMonotonic, true, 'The original collector can accumulate unreclaimed observation allocations on a blank page');
  assert.ok(report.afterRawGc.heapBytes < report.raw.at(-1).heapBytes);
  assert.equal(report.retainedMonotonic, false, 'Stable reachable memory must pass the retained trend check');
  assert.equal(report.metricsOnlyMonotonic, false);
  assert.equal(report.leakMonotonic, true, 'A real retained allocation must remain detectable after GC');
  assert.ok(report.leakGrowthBytes > Math.max(5 * 1024 * 1024, report.baseline.heapBytes * 0.1));
  assert.ok(report.released.heapBytes < report.leak.at(-1).heapBytes - 7 * 1024 * 1024);
  assert.ok(report.retained.every(sample => sample.gcStartedAt && sample.gcCompletedAt));
  report.passed = true;
} catch (error) {
  report.failure = { name: error.name, message: error.message };
  throw error;
} finally {
  await browser.close();
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ passed: report.passed, report: `${output}/report.json`,
    rawMonotonic: report.rawMonotonic, retainedMonotonic: report.retainedMonotonic,
    metricsOnlyMonotonic: report.metricsOnlyMonotonic, leakMonotonic: report.leakMonotonic }));
}
