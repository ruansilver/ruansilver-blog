import assert from 'node:assert/strict';
import { fork, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile, lstat, open, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startTestDisplay } from './x11-test-display.mjs';
import { bounded, launchProductDownloadChrome } from './transfer-file-product-download-browser.mjs';

const exec = promisify(execFile);
const self = fileURLToPath(import.meta.url);
const exists = file => lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const hostInfo = isolation => exec('xwininfo', ['-display', isolation.hostDisplay, '-id', String(isolation.hostWindow)]);
const identity = pid => readFile('/proc/' + pid + '/stat', 'utf8').then(text => text.split(')').at(-1).trim().split(/\s+/)[19], () => null);

async function worker(mode) {
  const run = path.resolve('output/transfer-rooms', 'run-' + process.pid);
  await mkdir(run, { recursive: true });
  const record = { mode, launcherPid: process.pid, startedAtMs: Date.now() };
  const session = startTestDisplay();
  let chrome;
  const command = once(process, 'message');
  try {
    if (mode === 'helper-signal') session.child.kill('SIGKILL');
    record.isolation = await session.ready;
    assert.equal(mode, 'chrome', 'Failure fixture unexpectedly became ready');
    const isolation = record.isolation;
    assert.equal(Number(await readFile('/tmp/.X' + isolation.display.slice(1) + '-lock', 'utf8')), isolation.xephyrPid);
    assert.equal(await identity(isolation.xephyrPid), isolation.xephyrStart);
    assert.match((await hostInfo(isolation)).stdout, /Map State: IsUnMapped/);
    record.profile = '/tmp/ruansilver-display-check-' + process.pid;
    chrome = await launchProductDownloadChrome({ display: isolation.display, profile: record.profile, downloads: path.join(run, 'downloads') });
    record.chromePid = chrome.chromePid; record.chromeStart = await identity(chrome.chromePid); record.debuggingPort = chrome.debuggingPort;
    const page = await chrome.context.newPage();
    await page.goto('data:text/html,<title>Owned display</title><button onclick="this.textContent=\'clicked\'">Click</button>');
    await page.getByRole('button', { name: 'Click', exact: true }).click();
    assert.equal(await page.getByRole('button').textContent(), 'clicked');
    record.browser = chrome.browser.version();
    record.hostDuringChrome = (await hostInfo(isolation)).stdout;
    assert.match(record.hostDuringChrome, /Map State: IsUnMapped/);
    process.send({ type: 'ready', record });
    const [action] = await command;
    record.action = action;
    if (action === 'crash') {
      assert.equal(await identity(isolation.xephyrPid), isolation.xephyrStart);
      process.kill(isolation.xephyrPid, 'SIGKILL');
      record.unexpectedExit = await bounded(session.exited, 5000);
      assert.equal(record.unexpectedExit.code, 1);
      assert.match(session.output.stderr, /Owned Xephyr exited with code -9/);
    }
  } catch (error) {
    record.failure = { message: error.message, exit: error.displayExit, elapsedMs: Date.now() - record.startedAtMs };
    if (mode === 'chrome') throw error;
    assert.ok(record.failure.elapsedMs < 5000, JSON.stringify(record.failure));
    assert.match(error.message, /Owned display startup failed/);
    if (mode === 'exhausted') assert.match(error.message, /display-claim.*No unclaimed isolated display/);
    if (mode === 'no-host') assert.match(error.message, /host-open/);
    if (mode === 'xephyr-failure') { assert.match(error.message, /xephyr-ready/); assert.match(error.message, /Unrecognized option: -s097-invalid/); }
    if (mode === 'helper-signal') assert.equal(error.displayExit.signal, 'SIGKILL');
    if (mode === 'missing-python') assert.match(error.message, /ENOENT/);
  } finally {
    if (chrome) record.chromeCleanup = await chrome.close();
    session.child.stdin.end();
    record.displayExit = await bounded(session.exited, 15000);
    record.stderr = session.output.stderr;
    const closed = path.join(run, 'file-product-native/isolation-closed.json');
    if (await exists(closed)) record.closed = JSON.parse(await readFile(closed, 'utf8'));
    if (record.isolation) {
      assert.equal(await identity(record.isolation.ownerPid), null);
      assert.equal(await identity(record.isolation.xephyrPid), null);
      for (const resource of record.isolation.xResources) assert.equal(await exists(resource.path), false, resource.path);
      await assert.rejects(hostInfo(record.isolation));
      assert.equal(await exists(record.profile), false);
      assert.notEqual(await identity(record.chromePid), record.chromeStart);
      if (record.action !== 'crash') assert.equal(record.displayExit.code, 0);
      else assert.equal(record.closed.removedXResources.length, 2);
    } else {
      assert.ok(record.failure);
      assert.ok(record.displayExit.code !== 0);
      if (record.closed?.hostWindow) await assert.rejects(hostInfo(record.closed));
    }
    record.finishedAtMs = Date.now();
    process.send({ type: 'done', record });
    process.disconnect();
  }
}

function launch(mode, env = {}) {
  const child = fork(self, ['--worker', mode], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
  let errors = '', output = '', resolveReady, resolveDone;
  child.stdout.on('data', bytes => { output = (output + bytes).slice(-4096); });
  child.stderr.on('data', bytes => { errors = (errors + bytes).slice(-8192); });
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const done = new Promise(resolve => { resolveDone = resolve; });
  child.on('message', message => { if (message.type === 'ready') resolveReady(message.record); if (message.type === 'done') resolveDone(message.record); });
  const exited = once(child, 'close').then(([code, signal]) => ({ code, signal, errors, output }));
  const earlyExit = exited.then(exit => { throw new Error('Worker exited: ' + JSON.stringify(exit)); });
  return { child, exited, ready: () => bounded(Promise.race([ready, earlyExit]), 45000),
    done: () => bounded(Promise.race([done, earlyExit]), 20000) };
}

async function verify() {
  const out = path.resolve('output/x11-test-display', 'run-' + process.pid);
  await mkdir(out, { recursive: true });
  const report = { checks: [], runs: [], startedAt: new Date().toISOString() };
  const workers = [];
  let sentinel, sentinelFile, sentinelInfo;
  try {
    // A live foreign lock and free candidates coexist. Only this fixture's
    // exact inode is removed by this launcher after all owners have finished.
    for (let number = 120; number < 200; number++) {
      if (await exists('/tmp/.X' + number + '-lock') || await exists('/tmp/.X11-unix/X' + number)) continue;
      sentinelFile = '/tmp/.X' + number + '-lock';
      try { sentinel = await open(sentinelFile, 'wx', 0o600); } catch (error) { if (error.code === 'EEXIST') continue; throw error; }
      await sentinel.writeFile(String(process.pid) + '\n'); sentinelInfo = await sentinel.stat(); break;
    }
    assert.ok(sentinel);
    report.foreignLock = { path: sentinelFile, inode: sentinelInfo.ino, content: await readFile(sentinelFile, 'utf8') };
    const pair = [launch('chrome'), launch('chrome')]; workers.push(...pair);
    const initial = await Promise.all(pair.map(owner => owner.ready()));
    assert.equal(new Set(initial.map(r => r.isolation.display)).size, 2);
    assert.equal(new Set(initial.map(r => r.isolation.ownerPid)).size, 2);
    assert.equal(new Set(initial.map(r => r.isolation.hostWindow)).size, 2);
    for (const record of initial) assert.match((await hostInfo(record.isolation)).stdout, /Map State: IsUnMapped/);
    report.checks.push('two-concurrent-independent-launchers-and-real-Chrome-pages');
    pair[0].child.send('close'); pair[1].child.send('crash');
    for (const owner of pair) { report.runs.push(await owner.done()); assert.equal((await owner.exited).code, 0); }
    report.checks.push('EOF-and-SIGKILL-reclaim-own-process-profile-window-lock-and-socket');
    assert.equal(await readFile(sentinelFile, 'utf8'), report.foreignLock.content);
    assert.equal((await lstat(sentinelFile)).ino, sentinelInfo.ino);
    report.checks.push('foreign-live-X-lock-preserved');
    const reuse = launch('chrome'); workers.push(reuse);
    const reused = await reuse.ready();
    assert.ok(initial.some(r => r.isolation.display === reused.isolation.display));
    reuse.child.send('close'); report.runs.push(await reuse.done()); assert.equal((await reuse.exited).code, 0);
    report.checks.push('released-claim-reused-without-stale-inode');
    const holder = spawn('python3', ['-c', [
      'import fcntl, os, sys',
      'from pathlib import Path',
      'claims = []',
      'for number in range(120, 200):',
      '    fd = os.open(f"/tmp/ruansilver-test-displays-{os.getuid()}/{number}", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)',
      '    try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); claims.append(fd)',
      '    except BlockingIOError: os.close(fd)',
      'print(len(claims), flush=True)',
      'sys.stdin.read()',
    ].join('\n')], { stdio: ['pipe', 'pipe', 'pipe'] });
    const holderExit = once(holder, 'close');
    try {
      const [held] = await bounded(once(holder.stdout, 'data'), 5000);
      report.exhaustionClaims = Number(String(held).trim());
      const exhausted = launch('exhausted'); workers.push(exhausted);
      report.runs.push(await exhausted.done()); assert.equal((await exhausted.exited).code, 0);
      report.checks.push('claim-exhaustion-reports-stage-and-destroys-unmapped-parent');
    } finally { holder.stdin.end(); await bounded(holderExit, 5000); }
    const badPath = path.join(out, 'bad-bin'); await mkdir(badPath);
    await writeFile(path.join(badPath, 'Xephyr'), '#!/bin/sh\nexec /usr/bin/Xephyr -s097-invalid "$@"\n', { mode: 0o700 });
    for (const [mode, env] of [
      ['no-host', { DISPLAY: ':65534' }],
      ['xephyr-failure', { PATH: badPath + ':' + process.env.PATH }],
      ['helper-signal', {}],
      ['missing-python', { PATH: badPath }],
    ]) {
      const owner = launch(mode, env); workers.push(owner);
      report.runs.push(await owner.done()); assert.equal((await owner.exited).code, 0);
      report.checks.push(mode + '-fails-with-code-or-signal-stage-and-stderr-within-5s');
    }
    report.passed = true;
  } finally {
    for (const owner of workers) {
      if (owner.child.connected) owner.child.send('close');
      await bounded(owner.exited, 20000);
    }
    if (sentinel) {
      const current = await lstat(sentinelFile);
      assert.equal(current.ino, sentinelInfo.ino);
      assert.equal(await readFile(sentinelFile, 'utf8'), report.foreignLock.content);
      await sentinel.close(); await rm(sentinelFile);
      report.foreignLock.fixtureRemoved = true;
    }
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ passed: report.passed, checks: report.checks, report: path.join(out, 'report.json') }));
  }
}
if (process.argv[2] === '--worker') await worker(process.argv[3]); else await verify();
