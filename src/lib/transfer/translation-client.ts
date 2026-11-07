import { needsTranslation } from './translation-text.mjs';

export type TranslationLanguage = 'original' | 'zh' | 'en';
export type TranslationDisplay = { state: 'pending' | 'translated' | 'failed'; text?: string };
export type TranslationMessage = { id: string; text: string };

export function createTranslationClient({ update, fetcher = fetch, timeoutMs = 30000 }: {
  update: (id: string, display: TranslationDisplay) => void;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}) {
  let language: TranslationLanguage = 'original';
  let generation = 0;
  let disposed = false;
  let latestRevision: number | null = null;
  let configurationGeneration = 0;
  let queue: TranslationMessage[] = [];
  const active = new Map<symbol, AbortController>();
  const pendingIds = new Set<string>();
  const cache = new Map<string, string>();

  async function requestJson(path: string, controller: AbortController, body?: object) {
    const { signal } = controller;
    let rejectAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new DOMException('Translation cancelled', 'AbortError'));
      signal.addEventListener('abort', rejectAbort, { once: true });
      if (signal.aborted) rejectAbort();
    });
    const request = async () => {
      if (signal.aborted) throw new DOMException('Translation cancelled', 'AbortError');
      const response = await fetcher(path, {
        method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      if (signal.aborted) {
        response.body?.cancel().catch(() => {});
        throw new DOMException('Translation cancelled', 'AbortError');
      }
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        if (response.status === 409) { cache.clear(); configurationGeneration++; }
        throw new Error('Translation unavailable');
      }
      return await response.json();
    };
    try { return await Promise.race([request(), aborted]); }
    finally { signal.removeEventListener('abort', rejectAbort); }
  }

  async function translate(message: TranslationMessage, targetLanguage: 'zh' | 'en', currentGeneration: number, controller: AbortController) {
    const current = () => !disposed && generation === currentGeneration && !controller.signal.aborted;
    const timer = setTimeout(() => {
      if (current()) update(message.id, { state: 'failed' });
      controller.abort();
    }, timeoutMs);
    try {
      const metadata = await requestJson('/api/transfer/translation', controller);
      if (!current()) return;
      if (!Number.isSafeInteger(metadata?.revision) || metadata.revision < 0 || metadata.available !== true) throw new Error('Translation unavailable');
      const revision: number = metadata.revision;
      if (latestRevision !== null && revision < latestRevision) throw new Error('Translation configuration changed');
      if (revision !== latestRevision) {
        cache.clear();
        configurationGeneration++;
        latestRevision = revision;
      }
      const currentConfiguration = configurationGeneration;
      const key = JSON.stringify([message.id, targetLanguage, revision]);
      const cached = cache.get(key);
      let text: string;
      if (cached !== undefined) text = cached;
      else {
        const result = await requestJson('/api/transfer/translate', controller, { revision, targetLanguage, text: message.text });
        if (!current()) return;
        if (result?.revision !== revision || typeof result.text !== 'string' || !result.text.trim()
          || new TextEncoder().encode(result.text).byteLength > 32768) throw new Error('Translation output invalid');
        text = result.text;
      }
      if (revision !== latestRevision || currentConfiguration !== configurationGeneration) throw new Error('Translation configuration changed');
      cache.delete(key);
      cache.set(key, text);
      if (cache.size > 100) cache.delete(cache.keys().next().value!);
      update(message.id, { state: 'translated', text });
    } catch {
      if (current()) update(message.id, { state: 'failed' });
    } finally {
      clearTimeout(timer);
    }
  }

  function pump(): void {
    while (!disposed && language !== 'original' && active.size < 2 && queue.length) {
      const message = queue.shift()!;
      const currentGeneration = generation;
      const job = Symbol();
      const controller = new AbortController();
      active.set(job, controller);
      void translate(message, language, currentGeneration, controller).finally(() => {
        active.delete(job);
        if (generation === currentGeneration) pendingIds.delete(message.id);
        pump();
      });
    }
  }

  function enqueue(message: TranslationMessage): void {
    if (disposed || language === 'original' || pendingIds.has(message.id) || !needsTranslation(message.text, language)) return;
    if (queue.length >= 100) { update(message.id, { state: 'failed' }); return; }
    pendingIds.add(message.id);
    queue.push(message);
    update(message.id, { state: 'pending' });
    pump();
  }

  function cancel(): void {
    generation++;
    queue = [];
    pendingIds.clear();
    for (const controller of active.values()) controller.abort();
  }

  return {
    enqueue,
    setLanguage(nextLanguage: TranslationLanguage, messages: TranslationMessage[] = []): void {
      if (disposed) return;
      cancel();
      language = nextLanguage;
      for (const message of messages) enqueue(message);
    },
    reset(): void {
      cancel();
      language = 'original';
      cache.clear();
      latestRevision = null;
      configurationGeneration++;
    },
    dispose(): void {
      cancel();
      cache.clear();
      disposed = true;
    },
  };
}
