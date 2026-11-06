import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

export const SAMPLER_LINE_BYTES = 65536;

export async function processIdentity(pid, role) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    return { pid, startTicks: fields[19], role };
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return null;
    throw error;
  }
}

// No request queue. Callers await each disk-backed response before producing
// another row. Writable highWaterMark alone would not bound pending callers.
export class TransferProcessSamplerClient {
  constructor(child) {
    this.child = child;
    this.sequence = 0;
    this.pending = null;
    this.buffer = Buffer.alloc(0);
    this.failure = null;
    this.metrics = { pendingPeak: 0, rejectedRequests: 0, requestBytesPeak: 0, responseBytesPeak: 0, stderrBytes: 0 };
    this.exited = new Promise(resolve => {
      child.once('error', error => { this.fail(error); resolve({ code: null, signal: null, spawnError: error.code }); });
      child.once('close', (code, signal) => {
        if (this.pending || this.buffer.length) this.fail(new Error('sampler-exited-before-response'));
        resolve({ code, signal });
      });
    });
    child.stdin.on('error', error => this.fail(error));
    child.stderr.on('data', bytes => { this.metrics.stderrBytes += bytes.length; });
    child.stderr.on('error', error => this.fail(error));
    child.stdout.on('data', bytes => this.receive(bytes));
    child.stdout.on('error', error => this.fail(error));
    child.stdout.on('end', () => {
      this.outputEnded = true;
      if (!this.stopResponded) this.fail(new Error('sampler-stdout-ended-before-response'));
    });
  }

  fail(error) {
    this.failure ??= error;
    const pending = this.pending;
    this.pending = null;
    this.buffer = Buffer.alloc(0);
    pending?.reject(this.failure);
    this.child.stdin.end();
  }

  receive(bytes) {
    if (this.failure) return;
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const end = newline < 0 ? bytes.length : newline + 1;
      if (this.buffer.length + end - offset > SAMPLER_LINE_BYTES) {
        this.fail(new Error('sampler-response-line-capacity'));
        return;
      }
      this.buffer = Buffer.concat([this.buffer, bytes.subarray(offset, end)]);
      this.metrics.responseBytesPeak = Math.max(this.metrics.responseBytesPeak, this.buffer.length);
      offset = end;
      if (newline < 0) return;
      try {
        const response = JSON.parse(this.buffer.toString('utf8'));
        this.buffer = Buffer.alloc(0);
        if (!this.pending || response.id !== this.pending.id) throw new Error('sampler-unsolicited-response');
        if (!response.ok) throw new Error(`sampler-${response.error}`);
        const pending = this.pending;
        this.pending = null;
        if (pending.operation === 'stop') this.stopResponded = true;
        pending.resolve(response.result);
      } catch (error) { this.fail(error); return; }
    }
  }

  request(operation, fields = {}) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.outputEnded || this.stopResponded) return Promise.reject(new Error('sampler-response-stream-closed'));
    if (this.closing && operation !== 'stop') return Promise.reject(new Error('sampler-stopping'));
    if (this.pending || this.active) {
      this.metrics.rejectedRequests++;
      return Promise.reject(new Error('sampler-request-capacity'));
    }
    const id = this.sequence + 1;
    const line = Buffer.from(JSON.stringify({ ...fields, id, operation }) + '\n');
    if (line.length > SAMPLER_LINE_BYTES) return Promise.reject(new Error('sampler-request-line-capacity'));
    this.sequence = id;
    this.metrics.requestBytesPeak = Math.max(this.metrics.requestBytesPeak, line.length);
    this.metrics.pendingPeak = 1;
    const response = new Promise((resolve, reject) => { this.pending = { id, operation, resolve, reject }; });
    const written = new Promise((resolve, reject) => {
      this.child.stdin.write(line, error => { if (error) { this.fail(error); reject(error); } else resolve(); });
    });
    const active = Promise.all([written, response]).then(([, result]) => result);
    this.active = active;
    return active.finally(() => { if (this.active === active) this.active = null; });
  }

  stop() {
    this.closing = true;
    this.stopping ??= this.finish();
    return this.stopping;
  }

  async finish() {
    let receipt = null;
    if (this.active) {
      try { await this.active; } catch (error) { this.failure ??= error; }
    }
    try { receipt = await this.request('stop'); }
    catch (error) { this.failure ??= error; }
    this.child.stdin.end();
    const exit = await this.exited;
    const transportComplete = !!receipt && receipt.status === 'completed' && receipt.writerClose === 'completed'
      && !this.failure && exit.code === 0;
    return { receipt, exit, failure: this.failure?.message ?? null, metrics: { ...this.metrics }, transportComplete,
      complete: transportComplete && receipt.samples > 0 && receipt.complete === true };
  }
}

export async function startTransferProcessSampler(outputRoot, roots) {
  const child = spawn('python3', ['scripts/verify/transfer-process-sampler-service.py'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const client = new TransferProcessSamplerClient(child);
  try {
    client.identity = await processIdentity(child.pid, 'sampler');
    client.registration = await client.request('init', { outputRoot, roots });
    return client;
  } catch (error) {
    error.sampler = await client.stop();
    throw error;
  }
}
