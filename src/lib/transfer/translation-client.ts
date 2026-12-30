import { needsTranslation } from './translation-text.mjs';

export type TranslationLanguage = 'original' | 'zh' | 'en';
export type TranslationTarget = Exclude<TranslationLanguage, 'original'>;
export type TranslationDisplay = { state: 'pending' | 'translated' | 'failed'; text?: string };
export type TranslationMessage = { id: string; text: string };
export type TranslationTask = Readonly<TranslationMessage & { targetLanguage: TranslationTarget }>;
type Job = { task: TranslationTask; generation: number; controller: AbortController };

export function createTranslationClient({ update, fetcher = fetch, timeoutMs = 30000 }: {
  update: (id: string, display: TranslationDisplay, task: TranslationTask) => void;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}) {
  let language: TranslationLanguage = 'original';
  let generation = 0;
  let disposed = false;
  let latestRevision: number | null = null;
  let configurationGeneration = 0;
  let queue: Job[] = [];
  const active = new Set<Job>();
  const pending = new Map<string, Job>();
  const cache = new Map<string, string>();

  const current = (job: Job) => !disposed && generation === job.generation
    && pending.get(job.task.id) === job && !job.controller.signal.aborted;

  // Only current logical work occupies a slot. An injected fetcher may ignore
  // abort; its late response is still checked and its body cancelled below.
  function release(job: Job): void {
    if (pending.get(job.task.id) === job) pending.delete(job.task.id);
    active.delete(job);
    queue = queue.filter((queued) => queued !== job);
  }

  function cancelBody(response: Response | undefined): void {
    try { response?.body?.cancel().catch(() => {}); } catch { /* Best effort for a locked/closed body. */ }
  }

  async function requestJson(path: string, job: Job, body?: { revision: number; targetLanguage: TranslationTarget; text: string }) {
    const requestConfiguration = configurationGeneration;
    const { signal } = job.controller;
    let response: Response | undefined;
    let rejectAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => {
        cancelBody(response);
        reject(new DOMException('Translation cancelled', 'AbortError'));
      };
      signal.addEventListener('abort', rejectAbort, { once: true });
      if (signal.aborted) rejectAbort();
    });
    const request = async () => {
      if (!current(job)) throw new DOMException('Translation cancelled', 'AbortError');
      response = await fetcher(path, {
        method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      if (!current(job)) {
        cancelBody(response);
        throw new DOMException('Translation cancelled', 'AbortError');
      }
      if (!response.ok) {
        cancelBody(response);
        // Only the POST for the still-current configuration can invalidate its peers.
        if (response.status === 409 && current(job) && body?.revision === latestRevision
          && requestConfiguration === configurationGeneration) {
          cache.clear();
          configurationGeneration++;
        }
        throw new Error('Translation unavailable');
      }
      const result = await response.json();
      if (!current(job)) throw new DOMException('Translation cancelled', 'AbortError');
      return result;
    };
    try { return await Promise.race([request(), aborted]); }
    finally { signal.removeEventListener('abort', rejectAbort); }
  }

  async function translate(job: Job) {
    const { task, controller } = job;
    const { id, text: originalText, targetLanguage } = task;
    const timer = setTimeout(() => {
      if (!current(job)) return;
      release(job);
      // Retire before publishing: a synchronous retry owns a different job.
      update(id, { state: 'failed' }, task);
      controller.abort();
      pump();
    }, timeoutMs);
    try {
      const metadata = await requestJson('/api/transfer/translation', job);
      if (!current(job)) return;
      if (!Number.isSafeInteger(metadata?.revision) || metadata.revision < 0 || typeof metadata.available !== 'boolean') throw new Error('Translation unavailable');
      const revision: number = metadata.revision;
      if (latestRevision !== null && revision < latestRevision) throw new Error('Translation configuration changed');
      if (revision !== latestRevision) {
        cache.clear();
        configurationGeneration++;
        latestRevision = revision;
      }
      // A disabled configuration still supersedes every earlier revision.
      if (!metadata.available) throw new Error('Translation unavailable');
      const currentConfiguration = configurationGeneration;
      const key = JSON.stringify([id, originalText, targetLanguage, revision]);
      const cached = cache.get(key);
      let text: string;
      if (cached !== undefined) text = cached;
      else {
        const result = await requestJson('/api/transfer/translate', job, { revision, targetLanguage, text: originalText });
        if (!current(job)) return;
        if (result?.revision !== revision || typeof result.text !== 'string' || !result.text.trim()
          || new TextEncoder().encode(result.text).byteLength > 32768) throw new Error('Translation output invalid');
        text = result.text;
      }
      if (revision !== latestRevision || currentConfiguration !== configurationGeneration) throw new Error('Translation configuration changed');
      cache.delete(key);
      cache.set(key, text);
      if (cache.size > 100) cache.delete(cache.keys().next().value!);
      release(job);
      update(id, { state: 'translated', text }, task);
    } catch {
      if (current(job)) {
        release(job);
        update(id, { state: 'failed' }, task);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  function pump(): void {
    while (!disposed && active.size < 2 && queue.length) {
      const job = queue.shift()!;
      if (!current(job)) continue;
      active.add(job);
      void translate(job).finally(() => {
        release(job);
        pump();
      });
    }
  }

  // The caller owns display clearing for skipped/cancelled work. Returned tasks
  // are immutable snapshots; update callbacks may already have superseded them.
  function enqueue(message: TranslationMessage, targetLanguage: TranslationLanguage = language): TranslationTask | undefined {
    if (disposed) return;
    const { id, text } = message;
    const currentGeneration = generation;
    const previous = pending.get(id);
    if (previous && previous.task.text === text && previous.task.targetLanguage === targetLanguage) return previous.task;
    if (previous) {
      release(previous);
      previous.controller.abort();
      pump();
      // abort/fetch callbacks can synchronously install newer work.
      if (disposed || generation !== currentGeneration || pending.has(id)) return;
    }
    if (targetLanguage === 'original' || !needsTranslation(text, targetLanguage)) return;
    const task = Object.freeze({ id, text, targetLanguage });
    if (queue.length >= 100) { update(id, { state: 'failed' }, task); return task; }
    const job = { task, generation: currentGeneration, controller: new AbortController() };
    pending.set(task.id, job);
    queue.push(job);
    update(task.id, { state: 'pending' }, task);
    pump();
    return task;
  }

  function cancelMessage(id: string): void {
    const job = pending.get(id);
    if (!job) return;
    release(job);
    job.controller.abort();
    pump();
  }

  function cancel(): Job[] {
    generation++;
    queue = [];
    pending.clear();
    const cancelled = [...active];
    active.clear();
    return cancelled;
  }

  return {
    enqueue,
    cancelMessage,
    setLanguage(nextLanguage: TranslationLanguage, messages: TranslationMessage[] = []): void {
      if (disposed) return;
      const cancelled = cancel();
      language = nextLanguage;
      const currentGeneration = generation;
      for (const job of cancelled) job.controller.abort();
      for (const message of messages) {
        if (disposed || generation !== currentGeneration) break;
        enqueue(message);
      }
    },
    reset(): void {
      if (disposed) return;
      const cancelled = cancel();
      language = 'original';
      cache.clear();
      latestRevision = null;
      configurationGeneration++;
      for (const job of cancelled) job.controller.abort();
    },
    dispose(): void {
      if (disposed) return;
      const cancelled = cancel();
      disposed = true;
      cache.clear();
      for (const job of cancelled) job.controller.abort();
    },
  };
}
