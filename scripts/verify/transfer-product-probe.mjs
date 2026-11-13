import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// This plugin is used only by explicit verification builds. Each consumer must
// export synchronous event(name, context) and invoke(name, context, call).
// invoke must call the supplied original operation once, in the current stack,
// and preserve its result/throw unless that consumer explicitly injects a fault.
// No production entry point imports this file or the consumer module.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const hash = source => createHash('sha256').update(source).digest('hex');
const sources = {
  'transfer-controller.ts': {
    sha256: 'd9660db68a8a11ded22228315c379f2d11917add2d30e590d5509fa364eae85c',
    edits: [
      ['  const lifetime = new AbortController();',
        "  const __probeMount = {};\n  const lifetime = new AbortController();"],
      ['  const fileDraft = createFileDraft();',
        "  const fileDraft = __transferProbe.invoke('mount-draft', { mount: __probeMount, signal }, () => createFileDraft());"],
      ['  function stopRoom(preserveResume = false): void {\n    operationGeneration++;',
        "  function stopRoom(preserveResume = false): void {\n    __transferProbe.event('room-stop', { mount: __probeMount, generation: operationGeneration });\n    operationGeneration++;"],
      ["      joined: (room) => {\n        if (!current()) return;",
        "      joined: (room) => {\n        if (!current()) return;\n        __transferProbe.event('room-joined', { mount: __probeMount, room, generation, current, signal });"],
      ['        rtcSession = createRtcSession(room.memberId,',
        "        rtcSession = __transferProbe.invoke('room-rtc', { mount: __probeMount, room, generation, current, signal }, () => createRtcSession(room.memberId,"],
      ['        }, room.members.find(member => member.memberId === room.memberId)?.rtcGeneration);\n        fileDispatch = createFileDispatch(rtcSession.files,',
        '        }, room.members.find(member => member.memberId === room.memberId)?.rtcGeneration));\n        fileDispatch = createFileDispatch(rtcSession.files,'],
      ['        fileDispatch = createFileDispatch(rtcSession.files,',
        "        fileDispatch = __transferProbe.invoke('room-dispatch', { mount: __probeMount, room, generation, current, signal }, () => createFileDispatch(rtcSession.files,"],
      ['        });\n        rtcSession.members(room.members);',
        '        }));\n        rtcSession.members(room.members);'],
      ["    if (view.screen !== 'chat') return;\n    const input = root.querySelector<HTMLTextAreaElement>('textarea');",
        "    if (view.screen !== 'chat') return;\n    __transferProbe.event('ui-submit', { mount: __probeMount, generation: operationGeneration });\n    const input = root.querySelector<HTMLTextAreaElement>('textarea');"],
      ['      const result = rtcSession?.sendText(input.value);',
        "      const result = __transferProbe.invoke('ui-text-submit', { mount: __probeMount, generation: operationGeneration }, () => rtcSession?.sendText(input.value));"],
    ],
  },
  'file-draft.ts': {
    sha256: '2a25069e5f34eb163caa224c36bbb089581064a2ba37fbf1ae2b60517764e43a',
    edits: [
      ['  const sources = new Map<string, File>();',
        "  const __probeDraft = {};\n  __transferProbe.event('draft-created', { draft: __probeDraft });\n  const sources = new Map<string, File>();"],
      ['      for (const file of files) sources.set(crypto.randomUUID(), file);',
        "      for (const file of files) {\n        const sourceId = crypto.randomUUID();\n        sources.set(sourceId, file);\n        __transferProbe.event('draft-source', { draft: __probeDraft, sourceId, file });\n      }"],
      ['    remove(sourceId: string): void { sources.delete(sourceId); },',
        "    remove(sourceId: string): void { __transferProbe.event('draft-remove', { draft: __probeDraft, sourceId }); sources.delete(sourceId); },"],
      ['    clear(): void { sources.clear(); },',
        "    clear(): void { __transferProbe.event('draft-clear', { draft: __probeDraft }); sources.clear(); },"],
    ],
  },
  'file-dispatch.ts': {
    sha256: '46d18abc74a9f86b3e0919cac2d82c10936e82bf67a3e81b7d2011e05a28288a',
    edits: [
      ['  const sources = new Map<string, Source>();',
        "  const __probeDispatch = {};\n  __transferProbe.event('dispatch-created', { dispatch: __probeDispatch, files });\n  const sources = new Map<string, Source>();"],
      ['      sources.set(sourceId, source); admitted.push(sourceId);',
        "      sources.set(sourceId, source); admitted.push(sourceId);\n      __transferProbe.event('dispatch-source', { dispatch: __probeDispatch, source, sourceId, file });"],
      ['      source.file = null;\n      publish(source);',
        "      __transferProbe.event('dispatch-source-release', { dispatch: __probeDispatch, source });\n      source.file = null;\n      publish(source);"],
      ['    sources.delete(sourceId); source.file = null;',
        "    __transferProbe.event('dispatch-source-release', { dispatch: __probeDispatch, source });\n    sources.delete(sourceId); source.file = null;"],
      ['    disposed = true;\n    for (const source of sources.values())',
        "    __transferProbe.event('dispatch-dispose', { dispatch: __probeDispatch });\n    disposed = true;\n    for (const source of sources.values())"],
      ['      const id = files.offer(attempt.target.memberId, file);',
        "      const id = __transferProbe.invoke('dispatch-offer', { dispatch: __probeDispatch, source, sourceId: source.sourceId, file, memberId: attempt.target.memberId }, () => files.offer(attempt.target.memberId, file));"],
    ],
  },
  'rtc-session.ts': {
    sha256: '51c3cb80ee5f9d0cbb775ba1249bb21c9326ed916557ffd13e0c077be58b3aed',
    edits: [
      ['  let disposed = false;',
        "  const __probeRtc = {};\n  __transferProbe.event('rtc-created', { rtc: __probeRtc, selfId });\n  let disposed = false;"],
      ['  function closePeer(peer: Peer): void {\n    peer.files?.disconnect();',
        "  function closePeer(peer: Peer): void {\n    __transferProbe.event('peer-close', { rtc: __probeRtc, peer });\n    peer.files?.disconnect();"],
      ['      peer.fileChannel = channel;',
        "      peer.fileChannel = channel;\n      __transferProbe.event('channel-bound', { rtc: __probeRtc, peer, channel, kind: 'file', current: () => alive(peer) && peer.fileChannel === channel });"],
      ['    peer.channel = channel;',
        "    peer.channel = channel;\n    __transferProbe.event('channel-bound', { rtc: __probeRtc, peer, channel, kind: 'text', current: () => alive(peer) && peer.channel === channel });"],
      ["      if (!alive(peer)) return;\n      if (typeof event.data !== 'string'",
        "      if (!alive(peer)) return;\n      __transferProbe.event('text-receive', { rtc: __probeRtc, peer, channel, data: event.data, pending });\n      if (typeof event.data !== 'string'"],
      ["        if (recipient?.status === 'queued') { recipient.status = 'confirmed'; settle(frame.sequence); }",
        "        if (recipient?.status === 'queued') {\n          __transferProbe.event('text-ack-feedback', { rtc: __probeRtc, peer, channel, sequence: frame.sequence, data: event.data });\n          recipient.status = 'confirmed';\n          __transferProbe.event('text-ack-accepted', { rtc: __probeRtc, peer, channel, sequence: frame.sequence });\n          settle(frame.sequence);\n        }"],
      ['    peer.state = \'failed\';\n    closePeer(peer);',
        "    __transferProbe.event('peer-failed', { rtc: __probeRtc, peer });\n    peer.state = 'failed';\n    closePeer(peer);"],
      ['    peers.set(id, peer);',
        "    peers.set(id, peer);\n    __transferProbe.event('peer-created', { rtc: __probeRtc, peer, current: () => alive(peer) });"],
      ['    const number = ++sequence;',
        "    const number = ++sequence;\n    __transferProbe.event('text-sequence', { rtc: __probeRtc, selfId, sequence: number });"],
      ["  function sendText(text: string): { message?: TextSend; error?: 'too-long' | 'unavailable' | 'busy' } {",
        "  function sendText(text: string): { message?: TextSend; error?: 'too-long' | 'unavailable' | 'busy' } {\n    return __transferProbe.invoke('text-call', { rtc: __probeRtc }, () => {"],
      ['    return { message: snapshot(message) };\n  }',
        '    return { message: snapshot(message) };\n    });\n  }'],
      ["      for (const recipient of message.recipients) if (recipient.status === 'queued') recipient.status = 'unconfirmed';",
        "      __transferProbe.event('text-timeout', { rtc: __probeRtc, sequence: number, message });\n      for (const recipient of message.recipients) if (recipient.status === 'queued') recipient.status = 'unconfirmed';"],
      ["        try { peer.channel.send(frame); status = 'queued'; } catch { fail(peer); }",
        "        try { __transferProbe.invoke('text-send', { rtc: __probeRtc, peer, channel: peer.channel, sequence: number, data: frame }, () => peer.channel!.send(frame)); status = 'queued'; } catch { fail(peer); }"],
      ['    callbacks.sent(snapshot(message));',
        "    __transferProbe.event('text-settle', { rtc: __probeRtc, sequence: number, message });\n    callbacks.sent(snapshot(message));"],
      ['    disposed = true;\n    turnLease?.dispose();\n    for (const message of pending.values())',
        "    __transferProbe.event('rtc-dispose', { rtc: __probeRtc, pending });\n    disposed = true;\n    turnLease?.dispose();\n    for (const message of pending.values())"],
    ],
  },
  'file-session.ts': {
    sha256: '67919e292aa197f4882a83b94acb778dc0a2d7eb18aa78704684d85aecf76fb1',
    edits: [
      ['  let disposed = false;',
        "  const __probeFiles = {};\n  __transferProbe.event('files-created', { files: __probeFiles, memberId, channel });\n  let disposed = false;"],
      ["    if (typeof data === 'string') channel.send(data); else channel.send(data);",
        "    __transferProbe.invoke('file-send', { files: __probeFiles, memberId, channel, data }, () => {\n      if (typeof data === 'string') channel.send(data); else channel.send(data);\n    });"],
      ['    t.live = false;',
        "    __transferProbe.event('transfer-retire', { files: __probeFiles, transfer: t, state });\n    t.live = false;"],
      ["      else failed(t, new DOMException('File transfer deadline exceeded', 'TimeoutError'));",
        "      else {\n        __transferProbe.event('file-progress-timeout', { files: __probeFiles, transfer: t });\n        failed(t, new DOMException('File transfer deadline exceeded', 'TimeoutError'));\n      }"],
      ['    void t.cleanup.catch((error: unknown) => {',
        "    __transferProbe.event('transfer-cleanup', { files: __probeFiles, transfer: t, promise: t.cleanup });\n    void t.cleanup.catch((error: unknown) => {"],
      ["    const t = outgoing = make(Object.freeze(frame), 'send', file, reservation);",
        "    const t = outgoing = make(Object.freeze(frame), 'send', file, reservation);\n    __transferProbe.event('transfer-created', { files: __probeFiles, transfer: t, memberId, channel, current: () => active(t) && outgoing === t });"],
      ["        transferring = true; incoming = make(frame, 'receive', null, reservation); publish(incoming); return;",
        "        transferring = true; const t = incoming = make(frame, 'receive', null, reservation);\n        __transferProbe.event('transfer-created', { files: __probeFiles, transfer: t, memberId, channel, current: () => active(t) && incoming === t });\n        publish(incoming); return;"],
      ["    const operation = track(t, 'read', () => t.source!.slice(offset, offset + length).arrayBuffer(), (buffer) => {",
        "    const operation = track(t, 'read', () => __transferProbe.invoke('source-read', { files: __probeFiles, transfer: t, file: t.source, offset, length }, () => t.source!.slice(offset, offset + length).arrayBuffer()), (buffer) => {"],
      ["    const opened = track(t, 'opening', () => factory(t.offer, t.lifetime.signal), (sink) => { t.sink = sink; });",
        "    const opened = track(t, 'opening', () => __transferProbe.invoke('save-open', { files: __probeFiles, transfer: t, offer: t.offer, signal: t.lifetime.signal }, () => factory(t.offer, t.lifetime.signal)), (sink) => { t.sink = sink; });"],
      ['        await t.sink!.write(t.writtenBytes, bytes);',
        "        await __transferProbe.invoke('save-write', { files: __probeFiles, transfer: t, sink: t.sink, offsetBytes: t.writtenBytes, bytes }, () => t.sink!.write(t.writtenBytes, bytes));"],
      ["        stage = 'receive-transfer'; ack(t); progress(t); stage = 'receive-write';",
        "        stage = 'receive-transfer';\n        __transferProbe.event('write-continuation', { files: __probeFiles, transfer: t, sink: t.sink, writtenBytes: t.writtenBytes });\n        ack(t); progress(t); stage = 'receive-write';"],
      ['      const saved = await t.sink!.close();',
        "      const saved = await __transferProbe.invoke('save-close', { files: __probeFiles, transfer: t, sink: t.sink }, () => t.sink!.close());"],
      ["      stage = 'receive-transfer';\n      control({ version: 2, type: 'file-saved'",
        "      stage = 'receive-transfer';\n      __transferProbe.event('finish-continuation', { files: __probeFiles, transfer: t, sink: t.sink, saved });\n      control({ version: 2, type: 'file-saved'"],
      ['  function receive(data: unknown): void {\n    if (disposed || stopped) return;',
        "  function receive(data: unknown): void {\n    if (disposed || stopped) return;\n    __transferProbe.event('file-receive', { files: __probeFiles, memberId, channel, data });"],
      ['          t.writtenBytes = frame.writtenBytes; t.limitBytes = frame.sendLimitBytes;',
        "          t.writtenBytes = frame.writtenBytes; t.limitBytes = frame.sendLimitBytes;\n          __transferProbe.event('file-ack-accepted', { files: __probeFiles, transfer: t, writtenBytes: frame.writtenBytes, sendLimitBytes: frame.sendLimitBytes });"],
      ['    disposed = true; listening.abort();',
        "    __transferProbe.event('files-dispose', { files: __probeFiles });\n    disposed = true; listening.abort();"],
    ],
  },
  'file-save.ts': {
    sha256: '02f3ea236f7011701775005eb0286e2689009e1ad5150fd2b17da38c1a9b1f9f',
    edits: [
      ['  let handle: SaveHandle | null = initialHandle;',
        "  const __probeSave = {};\n  __transferProbe.event('save-created', { save: __probeSave, handle: initialHandle, stream: initialWritable, signal });\n  let handle: SaveHandle | null = initialHandle;"],
      ['  function abort(): Promise<void> {\n    if (state',
        "  function abort(): Promise<void> {\n    __transferProbe.event('save-abort', { save: __probeSave, signal });\n    if (state"],
      ['        if (stream) await stream.abort();\n      })();',
        "        if (stream) await stream.abort();\n      })();\n      __transferProbe.event('save-cleanup', { save: __probeSave, signal, promise: cleanupPromise });"],
      ["  async function fail(error: unknown): Promise<never> {\n    if (state === 'open')",
        "  async function fail(error: unknown): Promise<never> {\n    __transferProbe.event('save-failure', { save: __probeSave, signal, error });\n    if (state === 'open')"],
      ["  signal.addEventListener('abort', onAbort, { once: true });\n  return {",
        "  signal.addEventListener('abort', onAbort, { once: true });\n  const __probeSink: FileSave = {"],
      ['    abort,\n  };\n}',
        "    abort,\n  };\n  __transferProbe.event('save-owned', { save: __probeSave, sink: __probeSink, handle: initialHandle, stream: initialWritable, signal });\n  return __probeSink;\n}"],
    ],
  },
};

export function instrumentTransferProductSource(name, source, probeModule) {
  const specification = sources[name];
  if (!specification || hash(source) !== specification.sha256) throw new Error(`Transfer probe source drift: ${name}`);
  if (typeof probeModule !== 'string' || !isAbsolute(probeModule)) throw new TypeError('Expected absolute probe module path');
  let contents = source;
  for (const [anchor, replacement] of specification.edits) {
    if (contents.split(anchor).length !== 2) throw new Error(`Transfer probe anchor drift: ${name} ${JSON.stringify(anchor)}`);
    contents = contents.replace(anchor, replacement);
  }
  return `import * as __transferProbe from ${JSON.stringify(probeModule)};\n${contents}`;
}

export function createTransferProductProbePlugin({ probeModule, onSource = () => {} }) {
  if (typeof probeModule !== 'string' || !isAbsolute(probeModule)) throw new TypeError('Expected absolute probe module path');
  return { name: 'transfer-product-probe', setup(builder) {
    builder.onLoad({ filter: /\/(transfer-controller|file-draft|file-dispatch|rtc-session|file-session|file-save)\.ts$/ }, async args => {
      const name = args.path.slice(args.path.lastIndexOf('/') + 1);
      if (args.path !== resolve(root, 'src/lib/transfer', name)) throw new Error(`Unexpected transfer probe path: ${args.path}`);
      const source = await readFile(args.path, 'utf8');
      const contents = instrumentTransferProductSource(name, source, probeModule);
      onSource({ path: `src/lib/transfer/${name}`, sizeBytes: Buffer.byteLength(source), sha256: hash(source),
        instrumentedSha256: hash(contents), sites: sources[name].edits.length });
      return { contents, loader: 'ts', resolveDir: dirname(args.path) };
    });
  } };
}
