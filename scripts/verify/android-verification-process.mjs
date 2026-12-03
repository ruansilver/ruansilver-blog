import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timeout: ' + label)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
export function startAndroidVerificationProcess(args, { readyPrefix, replyPrefix, env, onRun } = {}) {
  const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = deferred(), exit = deferred();
  let pending, log = '', exited = false, finished;
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', data => { log += data; });
  createInterface({ input: child.stdout }).on('line', line => {
    log += line + '\n';
    if (line.startsWith('TRANSFER_RUN ')) onRun?.(JSON.parse(line.slice(13)));
    if (readyPrefix !== undefined && !line.startsWith(readyPrefix) && !line.startsWith(replyPrefix)) return;
    let data;
    try {
      data = JSON.parse(readyPrefix !== undefined
        ? line.slice(line.startsWith(readyPrefix) ? readyPrefix.length : replyPrefix.length) : line);
    } catch { return; }
    if (readyPrefix !== undefined ? line.startsWith(readyPrefix) : data.ready) ready.resolve(data);
    if (data.finished === true) finished = data;
    if (pending && typeof data.ok === 'boolean' && (data.op === pending.op || !data.op)) {
      const item = pending; pending = null;
      if (data.ok) item.resolve(data.result);
      else item.reject(Error(item.op + ': ' + (data.error ?? data.name)));
    }
  });
  child.once('close', (code, signal) => {
    exited = true;
    pending?.reject(Error('Process exited: ' + (signal ?? code)));
    exit.resolve({ code, signal, ...(finished ? { finished } : {}) });
  });
  child.once('error', error => { ready.reject(error); pending?.reject(error); });
  return {
    pid: child.pid, get log() { return log; },
    async ready(ms) {
      return bounded(Promise.race([ready.promise, exit.promise.then(({code, signal}) => {
        throw Error('Process exited before ready: ' + (signal ?? code));
      })]), ms, 'process ready');
    },
    async request(command) {
      assert.ok(!pending && !exited, 'Only one request per running child');
      const item = pending = { ...deferred(), op: command.op };
      child.stdin.write(JSON.stringify(command) + '\n');
      try { return await bounded(item.promise, 35000, command.op); }
      finally { if (pending === item) pending = null; }
    },
    async finish(command, ms) {
      if (!exited) child.stdin.end(JSON.stringify(command) + '\n');
      try { return await bounded(exit.promise, ms, 'process cleanup'); }
      catch (error) { child.kill('SIGTERM'); throw error; }
    },
  };
}
