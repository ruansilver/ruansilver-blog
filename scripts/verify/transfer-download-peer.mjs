// A single guest on a separate Linux host. Only control, CDP, the local
// Pages origin and bounded metrics use SSH. Chrome reads/writes its own disk.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, lstat, statfs } from 'node:fs/promises';
import { createServer } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { hashFile, launchProductDownloadChrome, sampleDownloadDisks, writeFixture } from './transfer-file-product-download-browser.mjs';
import { processIdentity, startTransferProcessSampler } from './transfer-process-sampler-client.mjs';
import { startTestDisplay } from './x11-test-display.mjs';

const exec = promisify(execFile);
const [socket, control, host] = process.argv.slice(2);
assert.ok(socket && control && host && !host.startsWith('-'));
const run = path.resolve('output/transfer-rooms', 'run-' + process.pid);
await mkdir(path.dirname(run), { recursive: true });
await mkdir(run, { mode: 0o700 });
const downloads = path.join(run, 'downloads');
const profile = await mkdtemp('/tmp/rs-p-guest-');
const tmpDirectory = await mkdtemp('/tmp/rs-dl-guest-');
const display = startTestDisplay();
let chrome, sampler, rows, data, closed, client;
const names = ['small.bin', 'source.bin', 'followup.bin'];
const forward = (flag, value) => exec('ssh', ['-S', control, '-O', 'forward', flag, value, host]);
async function start({ port, sizeBytes, sending }) {
  assert.ok(!chrome && /^[0-9]{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535);
  assert.ok([16777216, 1000000000].includes(sizeBytes));
  const space = await statfs(run);
  const availableBytes = space.bavail * space.bsize;
  assert.ok(availableBytes > 2 * sizeBytes + 5 * 1024 ** 3);
  data = sending ? run : downloads;
  if (sending) {
    for (const [i, [size, seed]] of [[3, 7], [sizeBytes, 83], [262145, 29]].entries()) {
      await writeFixture(path.join(run, names[i]), size, seed);
    }
  }
  await forward('-L', '127.0.0.1:' + port + ':127.0.0.1:' + port);
  const isolation = await display.ready;
  chrome = await launchProductDownloadChrome({ profile, downloads, tmpDirectory, display: isolation.display, lan: true });
  const { stdout } = await forward('-R', '127.0.0.1:0:127.0.0.1:' + chrome.debuggingPort);
  const identity = await processIdentity(chrome.chromePid, 'browser');
  const dir = path.join(run, 'process-samples');
  sampler = await startTransferProcessSampler(dir, [identity]);
  rows = await open(path.join(dir, 'processes.jsonl'), 'r');
  const lanAddresses = Object.values(networkInterfaces()).flat().filter(a => !a.internal && a.family === 'IPv4'
    && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(a.address)).map(a => a.address);
  return { host: hostname(), lanAddresses, node: process.version, port: Number(stdout.trim()), identity, data, downloads, profile,
    tmpDirectory, availableBytes, isolation, chromePid: chrome.chromePid, debuggingPort: chrome.debuggingPort,
    version: chrome.browser.version() };
}
async function inspect(name, digest) {
  assert.ok(names.includes(name));
  const file = path.join(data, name);
  const info = await lstat(file);
  assert.ok(info.isFile());
  const start = performance.now();
  const hash = digest && await hashFile(file);
  const fingerprint = { file, sizeBytes: info.size, allocatedBytes: info.blocks * 512, inode: info.ino, device: info.dev, mtimeMs: info.mtimeMs };
  return { fingerprint, hash, diskCheckMs: performance.now() - start };
}
async function sample(progress) {
  const result = await sampler.request('sample', { progress: { ...progress, atMs: Date.now() } });
  // Sampler flushes each row. Never transfer the accumulated log or file data.
  const block = Buffer.alloc(512 * 1024);
  const { bytesRead } = await rows.read(block);
  assert.ok(bytesRead < block.length && block[bytesRead - 1] === 10);
  const processes = block.toString('utf8', 0, bytesRead).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.ok(processes.every(row => row.sample === result.sample));
  return { sample: result.sample, complete: result.complete, errors: result.errors, total: result.total, processes,
    disks: await sampleDownloadDisks({ profile, tmpDirectory, downloads }) };
}
async function close() {
  const result = {};
  try {
    await rows?.close();
    if (sampler) result.sampler = await sampler.stop();
  } finally {
    try {
      if (chrome) {
        const { chromeLog, ...cleanup } = await chrome.close();
        Object.assign(result, cleanup);
      }
    } finally {
      display.child.stdin.end();
      result.displayExit = await display.exited;
    }
  }
  return result;
}
const server = createServer();
try {
  server.listen(socket);
  await once(server, 'listening');
  console.log('PEER_READY', run);
  [client] = await once(server, 'connection', { signal: AbortSignal.timeout(120000) });
  server.close();
  client.setTimeout(120000, () => client.destroy());
  for await (const line of createInterface({ input: client })) {
    assert.ok(line.length < 65536);
    const { action, args } = JSON.parse(line);
    const result = action === 'start' ? await start(args)
      : action === 'sample' ? await sample(args)
      : action === 'inspect' ? await inspect(args.name, args.digest)
      : action === 'close' ? await (closed = close()) : assert.fail('Unknown guest operation');
    client.write(JSON.stringify(result) + '\n');
    if (closed) { client.end(); break; }
  }
} finally {
  if (server.listening) server.close();
  if (!closed) client?.destroy();
  const result = await (closed ?? close());
  console.log('PEER_CLOSED', JSON.stringify(result));
  assert.ok(result.sampler?.transportComplete && result.profileRemoved && result.chromeExit.code === 0 && result.displayExit.code === 0);
}
