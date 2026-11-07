import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { TRANSFER_DELAY_CASES, TRANSFER_PROGRESSIVE_CASES } from './transfer-product-measurement-browser.mjs';

const out = path.resolve('output/transfer-launcher-evidence', `run-${process.pid}`);
await mkdir(out, { recursive: true });
const report = { method: 'Actual launcher CLI, every mode. Explicit Node assert preload forces an early failure before workers/browser launch; no claim of five runtime ports on this early path.', checks: [], passed: true };
const marker = 'private-error-message-54';
const preload = `import assert from 'node:assert/strict'; assert.equal = () => { throw new Error('${marker}'); };`;
for (const mode of [...TRANSFER_DELAY_CASES.map(item => `--product-delay-${item.id}`),
  ...TRANSFER_PROGRESSIVE_CASES.map(item => `--product-progressive-${item.id}`), '--product-text-control', '--product-resume-long', '--product-resume-smoke', '', '--product-calibration', '--product-measurement', '--product-measurement-cancel', '--product-measurement-startup-failure', '--product-bootstrap', '--resume-browser', '--browser', '--signaling', '--rtc', '--mesh', '--faults', '--limits', '--acks', '--rtc-lifecycle', '--rtc-ui', '--file-product', '--file-product-native', '--file-product-native-v2-measurement', '--file-product-native-cancel', '--file-product-native-faults', '--file-product-native-active-cancel', '--file-product-native-peer-lifecycle', '--file-product-native-owner-cross-room', '--file-product-native-owner-soft-navigation', '--file-product-native-owner-reload', '--file-product-native-owner-page-close', '--file-product-native-root-bidirectional', '--file-product-native-root-retired-incoming', '--file-product-native-multi-attachment', '--file-product-native-multi-target', '--file-product-native-mesh-normal', '--file-product-native-mesh-faults', '--file-product-native-narrow-ui-dark-320', '--file-product-native-narrow-ui-dark-390', '--file-product-native-narrow-ui-light-320', '--file-product-native-narrow-ui-light-390']) {
  try {
    const args = ['--import', `data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`, 'scripts/verify/verify-transfer-rooms.mjs', ...(mode ? [mode] : [])];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (data) => { output += data; }); child.stderr.on('data', (data) => { output += data; });
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 1);
    assert.equal(output.includes(marker), false);
    const start = JSON.parse(output.split('\n').find((line) => line.startsWith('TRANSFER_RUN ')).slice('TRANSFER_RUN '.length));
    const result = JSON.parse(output.split('\n').find((line) => line.startsWith('TRANSFER_RESULT ')).slice('TRANSFER_RESULT '.length));
    assert.equal(result.launcherPid, child.pid); assert.equal(start.launcherPid, child.pid);
    assert.equal(result.outputRoot, path.resolve('output/transfer-rooms', `run-${child.pid}`));
    assert.equal(start.outputRoot, result.outputRoot);
    assert.equal(result.reportPath, path.join(result.outputRoot, 'report.json'));
    assert.equal(start.reportPath, result.reportPath);
    assert.equal(result.passed, false);
    const source = await readFile(result.reportPath, 'utf8'), saved = JSON.parse(source);
    assert.equal(source.includes(marker), false);
    assert.deepEqual(Object.keys(saved.failure).sort(), ['location', 'name', 'stage']);
    assert.equal(saved.failure.name, 'Error');
    assert.deepEqual(result, JSON.parse(await readFile(path.join(result.outputRoot, 'run-result.json'), 'utf8')));
    const info = await stat(result.reportPath), entry = result.reports.find((item) => item.path === result.reportPath);
    assert.equal(entry.mtimeUtc, info.mtime.toISOString()); assert.equal(entry.sizeBytes, info.size);
    assert.equal(result.ports.length, 1);
    const closed = await new Promise((resolve) => {
      const socket = createConnection({ port: result.ports[0], host: '127.0.0.1' });
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', (error) => resolve(error.code === 'ECONNREFUSED'));
    });
    assert.equal(closed, true);
    report.checks.push({ mode: mode || 'default', passed: true, launcherPid: child.pid, outputRoot: result.outputRoot, report: entry, port: result.ports[0], portClosed: closed, failure: saved.failure });
  } catch (error) { report.passed = false; report.checks.push({ mode: mode || 'default', passed: false, name: error.name }); }
}
try {
  const preloadCollision = `import fs from 'node:fs'; import path from 'node:path';
 const out=path.resolve('output/transfer-rooms', 'run-'+process.pid); fs.mkdirSync(out,{recursive:true}); fs.writeFileSync(path.join(out,'stale-report.json'),'${marker}');`;
  const child = spawn(process.execPath, ['--import', `data:text/javascript;base64,${Buffer.from(preloadCollision).toString('base64')}`, 'scripts/verify/verify-transfer-rooms.mjs'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (data) => { output += data; }); child.stderr.on('data', (data) => { output += data; });
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  assert.equal(code, 1); assert.equal(output.includes(marker), false);
  assert.equal(output.includes('TRANSFER_RESULT '), false);
  assert.equal(output.includes('failed at setup (Error)'), true);
  const outputRoot = path.resolve('output/transfer-rooms', `run-${child.pid}`);
  assert.equal(await readFile(path.join(outputRoot, 'stale-report.json'), 'utf8'), marker);
  report.checks.push({ mode: 'PID directory collision', passed: true, launcherPid: child.pid, outputRoot, staleReportPreserved: true, noResultManufactured: true });
} catch (error) { report.passed = false; report.checks.push({ mode: 'PID directory collision', passed: false, name: error.name }); }
await writeFile(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, reportPath: path.join(out, 'report.json') }));
if (!report.passed) process.exitCode = 1;
