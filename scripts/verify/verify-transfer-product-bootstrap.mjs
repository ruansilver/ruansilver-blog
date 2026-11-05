import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const out = path.resolve('output/transfer-product-bootstrap', 'run-' + process.pid);
await mkdir(out, { recursive: true });
const source = await readFile('scripts/verify/transfer-product-bootstrap-probe.mjs', 'utf8');
const report = { passed: true, checks: [] };
async function check(name, call) {
  try { await call(); report.checks.push({ name, passed: true }); }
  catch (error) { report.passed = false; report.checks.push({ name, passed: false, error: error.stack }); }
}
const replaceSource = source.slice(source.indexOf('function replace('), source.indexOf('\nreplace(Blob.prototype'));
await check('native-sentinel-observer-throw-keeps-exact-native-result-and-original-throw', () => {
  let failures = 0, calls = 0;
  const replace = new Function('originals', 'requireExact', replaceSource + '; return replace;')([], value => { if (!value) failures++; });
  const result = {}, nativeError = new Error('native'), observerError = new Error('observer');
  const target = { success() { calls++; return result; }, failure() { throw nativeError; } };
  replace(target, 'success', () => { throw observerError; });
  replace(target, 'failure', () => { throw observerError; });
  assert.equal(target.success(), result);
  assert.equal(calls, 1); assert.equal(failures, 1);
  assert.throws(() => target.failure(), error => error === nativeError);
});
const selectionSource = source.slice(source.indexOf('function selection(event)'), source.indexOf('\nfunction unhandled()'));
await check('selection-bounds-work-before-reading-an-oversized-FileList', () => {
  class Input { type = 'file'; }
  let accesses = 0, failures = 0;
  const files = new Proxy({ length: 100000 }, { get(target, key) {
    if (key === Symbol.iterator) throw new Error('Unbounded iterator');
    if (key === 'length') return target.length;
    accesses++; return {};
  } });
  const counts = { selections: 0, trustedSelections: 0 };
  const run = new Function('HTMLInputElement', 'selectedFiles', 'counts', 'requireExact',
    'let selected = []; ' + selectionSource + '; return { selection, size: () => selected.length };')(
    Input, new WeakSet(), counts, value => { if (!value) failures++; });
  const input = new Input(); input.files = files;
  run.selection({ target: input, isTrusted: true });
  assert.equal(run.size(), 32); assert.equal(accesses, 32); assert.equal(failures, 1);
});
await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ reportPath: path.join(out, 'report.json'), passed: report.passed, checks: report.checks.length }));
if (!report.passed) process.exitCode = 1;
