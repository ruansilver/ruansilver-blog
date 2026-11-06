import { transferMeasurementFrame } from './transfer-measurement-summary.mjs';

const ID = /^[A-Za-z0-9:_-]{1,128}$/;
const LIMITS = { mounts: 10, rooms: 10, peers: 14, transfers: 9, draftSources: 32, dispatchSources: 32, scopes: 8 };
const object = value => value !== null && typeof value === 'object';

// Verification-only identity bridge. It proves synchronous product provenance.
// S140 owns native installation, unified reservation and lower cleanup proofs.
export function createTransferProductAuthority({ realmId, onFailure = () => {},
  observeText = false, onEvent = () => {}, onInvoke = (_name, _context, call) => call() } = {}) {
  if (typeof realmId !== 'string' || !ID.test(realmId)
    || [onFailure, onEvent, onInvoke].some(value => typeof value !== 'function')) throw new TypeError('Invalid authority options');
  const then = Promise.prototype.then;
  const mounts = new Array(LIMITS.mounts).fill(null), rooms = new Array(LIMITS.rooms).fill(null);
  const peers = new Array(LIMITS.peers).fill(null), transfers = new Array(LIMITS.transfers).fill(null);
  const sources = new Array(LIMITS.draftSources + LIMITS.dispatchSources).fill(null);
  const scopes = new Array(LIMITS.scopes).fill(null);
  const mountKeys = new WeakMap(), draftKeys = new WeakMap(), rtcKeys = new WeakMap(), dispatchKeys = new WeakMap();
  const filesKeys = new WeakMap(), peerKeys = new WeakMap(), transferKeys = new WeakMap(), tokenKeys = new WeakMap();
  const textKeys = new WeakMap();
  const failures = Object.fromEntries(['identity', 'capacity', 'scope', 'stale', 'observer', 'lifecycle', 'cleanup', 'invocation', 'numeric', 'teardown'].map(key => [key, 0]));
  const counts = { mounts: 0, rooms: 0, peers: 0, sources: 0, transfers: 0, released: 0, invalidated: 0, events: 0, invocations: 0 };
  const peaks = { mounts: 0, rooms: 0, peers: 0, sources: 0, transfers: 0, listeners: 0 };
  let stopped = false, closed = false, notified = false, failing = false, depth = 0, eventDepth = 0, listeners = 0;
  function emit(name, context, authority) {
    try { onEvent(name, context, authority); } catch { fail('observer'); }
  }
  function fail(kind) {
    failures[kind]++; closed = true;
    if (failing) return;
    failing = true;
    if (observeText) for (const peer of peers) if (peer) closePeer(peer, 'failure');
    for (const owner of transfers) if (owner) invalidate(owner, 'failure');
    if (!notified) {
      notified = true;
      try { onFailure(); } catch { failures.teardown++; }
    }
    failing = false;
  }
  function requireValue(condition, kind = 'identity') {
    if (!condition) { fail(kind); return false; }
    return true;
  }
  function insert(list, value, kind) {
    const slot = list.indexOf(null);
    if (!requireValue(slot >= 0, 'capacity')) return false;
    list[slot] = value; value.slot = slot;
    if (kind) { counts[kind]++; peaks[kind] = Math.max(peaks[kind], list.filter(Boolean).length); }
    return true;
  }
  function listen(owner, target, name, call) {
    const handler = () => { try { call(); reap(); } catch { fail('lifecycle'); } };
    // Record before host code, which can throw after installing or reenter.
    owner.listeners.push({ target, name, handler }); listeners++;
    peaks.listeners = Math.max(peaks.listeners, listeners);
    try { target.addEventListener(name, handler, { once: true }); }
    catch (error) { unlisten(owner); throw error; }
    // Host installation can finish after reentrant stop removed our record.
    if (!owner.live || stopped || closed) {
      try { target.removeEventListener(name, handler); } catch { fail('lifecycle'); }
      unlisten(owner);
    }
  }
  function unlisten(owner) {
    for (const entry of owner.listeners.splice(0)) {
      try { entry.target.removeEventListener(entry.name, entry.handler); }
      catch { fail('lifecycle'); }
      listeners--;
    }
  }
  function invalidate(owner, reason) {
    if (!owner.live) return;
    owner.live = false; counts.invalidated++;
    unlisten(owner);
    emit('direction-invalidated', { reason }, owner.authority);
  }
  function dropSource(source, role) {
    source[role] = null;
    if (!source.draft && !source.dispatch) {
      sources[source.slot] = null; source.file = null; source.mount = null; source.source = null;
    }
  }
  function closePeer(peer, reason) {
    if (!peer.live) return;
    peer.live = false; unlisten(peer);
    if (peer.textAuthority) emit('text-direction-invalidated', { reason }, peer.textAuthority);
    for (const owner of transfers) if (owner?.peer === peer) invalidate(owner, reason);
  }
  function closeRoom(room, reason) {
    if (!room.live) return;
    room.live = false;
    for (const peer of peers) if (peer?.room === room) closePeer(peer, reason);
    if (room.dispatch) {
      for (const source of sources) if (source?.dispatch === room.dispatch) dropSource(source, 'dispatch');
      dispatchKeys.delete(room.dispatch); room.dispatch = null;
    }
  }
  function closeMount(mount, reason) {
    if (!mount.live) return;
    mount.live = false; unlisten(mount);
    for (const room of rooms) if (room?.mount === mount) closeRoom(room, reason);
    for (const source of sources) if (source?.mount === mount && source.draft) dropSource(source, 'draft');
  }
  function reap() {
    for (const peer of peers) if (peer && !peer.live && !peer.textAuthority && !transfers.some(owner => owner?.peer === peer)) {
      unlisten(peer); peerKeys.delete(peer.peer);
      if (peer.files) filesKeys.delete(peer.files);
      peers[peer.slot] = null; peer.peer = null; peer.pc = null; peer.files = null;
      peer.file = null; peer.text = null; peer.current = null; peer.room = null;
    }
    for (const room of rooms) if (room && !room.live && !peers.some(peer => peer?.room === room)) {
      if (room.rtc) rtcKeys.delete(room.rtc);
      rooms[room.slot] = null; room.room = null; room.rtc = null; room.rtcApi = null; room.current = null; room.mount = null;
    }
    for (const mount of mounts) if (mount && !mount.live && !rooms.some(room => room?.mount === mount)) {
      mountKeys.delete(mount.mount); if (mount.draft) draftKeys.delete(mount.draft);
      mounts[mount.slot] = null; mount.mount = null; mount.draft = null; mount.signal = null;
    }
  }
  function current(peer) {
    const room = peer?.room, mount = room?.mount;
    if (!peer || !room || !mount || stopped || closed || !peer.live || !room.live || !mount.live || mount.signal.aborted) return false;
    const allowed = room.current() && peer.current();
    return allowed && !stopped && !closed && peer.live && peer.room === room && room.live && room.mount === mount && mount.live;
  }
  const scope = name => depth && scopes[depth - 1]?.name === name ? scopes[depth - 1].value : null;
  function roomFor(context) {
    const { mount: key, room: productRoom, generation, current: checkCurrent, signal } = context;
    const mount = mountKeys.get(key);
    const room = rooms.find(value => value?.live && value.mount === mount && value.room === productRoom
      && value.generationNumber === generation && value.current === checkCurrent);
    if (!requireValue(room && mount.live && signal === mount.signal && !signal.aborted && checkCurrent(), 'stale')) return null;
    return requireValue(!stopped && !closed && mount.live && room.live && mountKeys.get(key) === mount, 'stale') ? room : null;
  }
  function sourceFor(context, role) {
    const parent = role === 'draft' ? draftKeys.get(context.draft) : dispatchKeys.get(context.dispatch)?.mount;
    return sources.find(value => value?.mount === parent && value.sourceId === context.sourceId
      && value.file === context.file && value[role] === context[role]);
  }
  function addSource(context, role) {
    const room = role === 'dispatch' ? dispatchKeys.get(context.dispatch) : null;
    const mount = role === 'draft' ? draftKeys.get(context.draft) : room?.mount;
    if (!requireValue(!closed && !stopped && mount?.live && (role === 'draft' || room.live)
      && typeof context.sourceId === 'string' && ID.test(context.sourceId) && context.file instanceof File && (role === 'draft' || object(context.source)))) return null;
    if (!requireValue(sources.filter(value => value?.[role]).length < LIMITS[`${role}Sources`], 'capacity')) return null;
    let source = sources.find(value => value?.mount === mount && value.sourceId === context.sourceId);
    if (source && !requireValue(source.file === context.file && !source[role])) return null;
    if (!source) {
      source = { mount, sourceId: context.sourceId, file: context.file, draft: null, dispatch: null, source: null };
      if (!insert(sources, source, 'sources')) return null;
    }
    source[role] = context[role];
    if (role === 'dispatch') source.source = context.source;
    return source;
  }
  function createTransfer(context) {
    const peer = filesKeys.get(context.files), t = context.transfer;
    if (!requireValue(peer && current(peer) && context.memberId === peer.id && context.channel === peer.file
      && t && t.live && t.lifetime && !transferKeys.has(t) && context.current(), 'stale')) return null;
    if (!requireValue(!closed && !stopped && peer.live && peer.room?.live, 'stale')) return null;
    let source = null;
    if (t.direction === 'send') {
      const offer = scope('dispatch-offer');
      source = offer?.source;
      if (!requireValue(offer?.peer === peer && source?.file === t.source && source.dispatch === peer.room.dispatch, 'scope')) return null;
    } else if (!requireValue(t.direction === 'receive' && t.source === null)) return null;
    const ordinal = ++counts.transfers;
    const identity = Object.freeze({ realmId, memberId: peer.room.memberId, peerId: peer.id,
      transferId: t.offer.transferId, sourceId: source?.sourceId ?? null,
      sinkId: source ? null : `sink:${ordinal}`, generation: `${peer.room.generation}:${peer.ordinal}` });
    if (!requireValue(typeof identity.transferId === 'string' && ID.test(identity.transferId))) return null;
    const binding = Object.freeze({ peer: peer.peer, pc: peer.pc, channel: peer.file, transfer: t, generation: identity.generation });
    const token = Object.freeze({});
    const owner = { token, peer, transfer: t, live: true, listeners: [], cleanupSeen: new WeakSet(),
      cleanupObserved: false, cleanupSettled: false, file: source?.file ?? null, current: context.current, authority: null };
    owner.authority = { token, identity, binding, file: owner.file, signal: t.lifetime.signal,
      mount: peer.room.mount.mount, mountSignal: peer.room.mount.signal,
      current: () => owner.live && current(owner.peer) && owner.current() };
    if (!insert(transfers, owner)) return null;
    peaks.transfers = Math.max(peaks.transfers, transfers.filter(Boolean).length);
    transferKeys.set(t, owner); tokenKeys.set(token, owner);
    listen(owner, t.lifetime.signal, 'abort', () => invalidate(owner, 'signal'));
    return owner;
  }
  function transferFor(context) {
    const owner = transferKeys.get(context.transfer);
    if (!requireValue(owner && filesKeys.get(context.files) === owner.peer)) return null;
    return owner;
  }
  function wireTransfer(context) {
    const peer = filesKeys.get(context.files);
    if (!requireValue(peer && context.memberId === peer.id && context.channel === peer.file)) return null;
    // Inspect only a bounded transient header. Unknown offers, busy replies and
    // late controls can legitimately have no current transfer in this graph.
    if (typeof context.data === 'string' && context.data.length > 2048) return null;
    const frame = transferMeasurementFrame(context.channel, context.data);
    return transfers.find(owner => owner?.peer === peer && owner.transfer.offer.transferId === frame.transferId) ?? null;
  }
  function textFor(context) {
    const peer = peerKeys.get(context.peer);
    // Original callbacks ignore retired peers. A deliberately replayed old event
    // has no authority and cannot resolve through a replacement member ID.
    if (!peer) return null;
    if (!requireValue(peer.room.rtc === context.rtc && peer.text === context.channel
      && peer.pc === context.peer.pc && peer.text === context.peer.channel)) return null;
    return peer.textAuthority;
  }
  function handleEvent(name, context) {
    let authority = null;
    switch (name) {
      case 'draft-created': {
        const mount = scope('mount-draft');
        if (!requireValue(!closed && !stopped && mount?.live && !mount.draft && object(context.draft), 'scope')) return;
        mount.draft = context.draft; draftKeys.set(context.draft, mount); break;
      }
      case 'draft-source': authority = addSource(context, 'draft'); break;
      case 'draft-remove': case 'draft-clear': {
        const mount = draftKeys.get(context.draft);
        if (!mount) return;
        for (const source of sources) if (source?.draft === context.draft && (name === 'draft-clear' || source.sourceId === context.sourceId)) dropSource(source, 'draft');
        break;
      }
      case 'room-joined': {
        const { mount: key, room: productRoom, signal, generation, current: checkCurrent } = context;
        const memberId = productRoom?.memberId, mount = mountKeys.get(key);
        if (!requireValue(!closed && !stopped && mount?.live && signal === mount.signal
          && !signal.aborted && typeof checkCurrent === 'function' && checkCurrent()
          && Number.isSafeInteger(generation) && generation > mount.lastGeneration
          && !rooms.some(room => room?.live) && typeof memberId === 'string' && ID.test(memberId))) return;
        // Original callbacks are pure today. A verification callback or getter
        // can still stop/reenter while those values are being obtained.
        if (!requireValue(!closed && !stopped && mount.live && mountKeys.get(key) === mount, 'stale')) return;
        const room = { mount, room: productRoom, memberId, generationNumber: generation,
          generation: `${mount.ordinal}:${generation}`, current: checkCurrent, live: true, rtc: null, rtcApi: null, dispatch: null };
        if (insert(rooms, room, 'rooms')) mount.lastGeneration = generation; break;
      }
      case 'room-stop': {
        const mount = mountKeys.get(context.mount);
        if (!mount) return;
        for (const room of rooms) if (room?.mount === mount && room.live) {
          if (!requireValue(room.generationNumber === context.generation)) return;
          closeRoom(room, 'room');
        }
        break;
      }
      case 'rtc-created': {
        const room = scope('room-rtc');
        if (!requireValue(!closed && !stopped && room?.live && !room.rtc && context.selfId === room.memberId && object(context.rtc), 'scope')) return;
        room.rtc = context.rtc; rtcKeys.set(context.rtc, room); break;
      }
      case 'dispatch-created': {
        const room = scope('room-dispatch');
        if (!requireValue(!closed && !stopped && room?.live && room.rtc && room.rtcApi?.files === context.files && !room.dispatch && object(context.dispatch), 'scope')) return;
        room.dispatch = context.dispatch; dispatchKeys.set(context.dispatch, room); break;
      }
      case 'dispatch-source': authority = addSource(context, 'dispatch'); break;
      case 'dispatch-source-release': {
        const room = dispatchKeys.get(context.dispatch);
        if (!room) return;
        for (const source of sources) if (source && source.dispatch === room.dispatch && source.source === context.source) dropSource(source, 'dispatch');
        break;
      }
      case 'dispatch-dispose': {
        const room = dispatchKeys.get(context.dispatch);
        if (room) {
          for (const source of sources) if (source?.dispatch === context.dispatch) dropSource(source, 'dispatch');
          dispatchKeys.delete(context.dispatch); room.dispatch = null;
        }
        break;
      }
      case 'peer-created': {
        const room = rtcKeys.get(context.rtc), peer = context.peer;
        if (!requireValue(!closed && !stopped && room?.live && !peerKeys.has(peer) && context.current()
          && typeof peer.id === 'string' && ID.test(peer.id) && object(peer.pc) && !peer.lifetime.signal.aborted
          && !peers.some(value => value && ((value.live && value.room === room && value.id === peer.id) || value.pc === peer.pc)))) return;
        if (!requireValue(!closed && !stopped && room.live && room.mount?.live && rtcKeys.get(context.rtc) === room, 'stale')) return;
        if (!requireValue(peers.filter(value => value?.live).length < 5, 'capacity')) return;
        const record = { room, peer, id: peer.id, pc: peer.pc, ordinal: counts.peers + 1, current: context.current,
          live: true, file: null, text: null, files: null, listeners: [] };
        if (!insert(peers, record, 'peers')) return;
        peerKeys.set(peer, record); listen(record, peer.lifetime.signal, 'abort', () => closePeer(record, 'peer-signal')); break;
      }
      case 'channel-bound': {
        const peer = peerKeys.get(context.peer), kind = context.kind;
        if (!requireValue(peer && current(peer) && peer.room.rtc === context.rtc && ['file', 'text'].includes(kind)
          && !peer[kind] && context.current() && context.channel === context.peer[kind === 'file' ? 'fileChannel' : 'channel']
          && !peers.some(value => value && (value.file === context.channel || value.text === context.channel)))) return;
        if (!requireValue(!closed && !stopped && peer.live && peer.room?.live, 'stale')) return;
        peer[kind] = context.channel;
        if (observeText && kind === 'text') {
          const token = Object.freeze({});
          const generation = `${peer.room.generation}:${peer.ordinal}`;
          const identity = Object.freeze({ realmId, memberId: peer.room.memberId, peerId: peer.id, generation });
          peer.textAuthority = { kind: 'text', token, identity,
            binding: Object.freeze({ rtc: peer.room.rtc, peer: peer.peer, pc: peer.pc, channel: peer.text, generation }),
            current: () => current(peer) && peer.text === peer.peer?.channel };
          textKeys.set(token, peer); authority = peer.textAuthority;
        }
        for (const event of ['close', 'error']) listen(peer, context.channel, event, () => {
          if (observeText && kind === 'file') {
            // The original file-session stops its own channel. RTC text remains
            // alive until its channel, PC or peer lifetime actually fails.
            for (const owner of transfers) if (owner?.peer === peer) invalidate(owner, `channel-${event}`);
          } else closePeer(peer, `channel-${event}`);
        });
        break;
      }
      case 'files-created': {
        const peer = peers.find(value => value?.file === context.channel);
        if (!requireValue(peer && current(peer) && !peer.files && peer.id === context.memberId && object(context.files))) return;
        peer.files = context.files; filesKeys.set(context.files, peer); break;
      }
      case 'peer-close': {
        const peer = peerKeys.get(context.peer);
        if (peer && requireValue(peer.room.rtc === context.rtc)) closePeer(peer, 'peer'); break;
      }
      case 'peer-failed': {
        if (!observeText) break;
        const peer = peerKeys.get(context.peer);
        if (peer && requireValue(peer.room.rtc === context.rtc)) closePeer(peer, 'error'); break;
      }
      case 'text-sequence': {
        if (!observeText) break;
        const call = scope('text-call');
        if (!requireValue(call?.room?.rtc === context.rtc && call.room.memberId === context.selfId
          && !call.sequence && Number.isSafeInteger(context.sequence) && context.sequence > (call.room.textSequence ?? 0), 'scope')) return;
        call.sequence = context.sequence; call.room.textSequence = context.sequence; break;
      }
      case 'text-receive': case 'text-ack-feedback': case 'text-ack-accepted':
        if (observeText) authority = textFor(context); break;
      case 'text-timeout': {
        if (!observeText) break;
        const room = rtcKeys.get(context.rtc);
        if (!requireValue(room && Number.isSafeInteger(context.sequence) && context.sequence > 0)) return;
        for (const peer of peers) if (peer?.room === room && peer.textAuthority
          && context.message.recipients.some(recipient => recipient.memberId === peer.id && recipient.status === 'queued')) {
          emit('text-release', { sequence: context.sequence, reason: 'timeout' }, peer.textAuthority);
        }
        return;
      }
      case 'rtc-dispose': {
        const room = rtcKeys.get(context.rtc); if (room) closeRoom(room, 'rtc'); break;
      }
      case 'files-dispose': {
        const peer = filesKeys.get(context.files); if (peer) closePeer(peer, 'files'); break;
      }
      case 'transfer-created': authority = createTransfer(context)?.authority; break;
      case 'file-progress-timeout': {
        const owner = transferFor(context);
        if (owner) { invalidate(owner, 'timeout'); authority = owner.authority; }
        break;
      }
      case 'transfer-retire': {
        const owner = transferFor(context);
        if (owner) {
          invalidate(owner, { cancelled: 'cancelled', failed: 'error' }[context.state] ?? 'terminal');
          authority = owner.authority;
        }
        break;
      }
      case 'file-receive': authority = wireTransfer(context)?.authority; break;
      case 'transfer-cleanup': {
        const owner = transferFor(context); if (!owner) return;
        authority = owner.authority;
        if (!owner.cleanupSeen.has(context.promise)) {
          if (!requireValue(!owner.cleanupObserved, 'cleanup')) return;
          owner.cleanupObserved = true; owner.cleanupSeen.add(context.promise);
          try { Reflect.apply(then, context.promise, [() => { owner.cleanupSettled = true; }, () => { owner.cleanupSettled = true; fail('cleanup'); }]); }
          catch { fail('cleanup'); }
        }
        break;
      }
      default: if (context.transfer && context.files) authority = transferFor(context)?.authority;
    }
    emit(name, context, authority);
  }
  function event(name, context) {
    counts.events++;
    if (eventDepth >= LIMITS.scopes) { fail('scope'); return; }
    eventDepth++;
    try { handleEvent(name, context); reap(); } catch { fail('identity'); }
    finally { eventDepth--; }
  }
  function invoke(name, context, original) {
    counts.invocations++;
    let value = null, authority = null;
    try {
      if (name === 'mount-draft') {
        if (requireValue(!closed && !stopped && object(context.mount) && !mountKeys.has(context.mount)
          && !mounts.some(mount => mount?.live) && !context.signal.aborted)) {
          const mount = { mount: context.mount, signal: context.signal, ordinal: counts.mounts + 1, lastGeneration: 0, draft: null, live: true, listeners: [] };
          if (insert(mounts, mount, 'mounts')) {
            mountKeys.set(context.mount, mount); listen(mount, context.signal, 'abort', () => closeMount(mount, 'mount')); value = mount;
          }
        }
      } else if (name === 'room-rtc' || name === 'room-dispatch') value = roomFor(context);
      else if (observeText && name === 'ui-text-submit') {
        const mount = mountKeys.get(context.mount);
        const room = rooms.find(room => room?.live && room.mount === mount && room.generationNumber === context.generation);
        if (requireValue(!stopped && !closed && mount?.live && room?.current()
          && !stopped && !closed && mount.live && room.live, 'scope')) {
          value = { room, consumed: false, ready: false, submittedAtMs: null }; authority = value;
        }
      } else if (observeText && name === 'text-call') {
        const room = rtcKeys.get(context.rtc), submission = scope('ui-text-submit');
        if (!stopped && !closed && room?.live && room.current() && !stopped && !closed && room.live) {
          const matched = submission?.room === room && submission.ready && !submission.consumed;
          if (matched) submission.consumed = true;
          value = { room, sequence: null, submission: matched ? submission : null };
        }
      } else if (observeText && name === 'text-send') {
        const call = scope('text-call'), envelope = textFor(context);
        if (requireValue(envelope?.current() && call?.room.rtc === context.rtc && call.sequence === context.sequence, 'scope')) {
          authority = { ...envelope, submittedAtMs: call.submission?.submittedAtMs ?? null };
        }
      }
      else if (name === 'dispatch-offer') {
        const source = sourceFor(context, 'dispatch'), room = dispatchKeys.get(context.dispatch);
        const peer = peers.find(peer => peer?.room === room && peer.id === context.memberId && peer.live);
        if (requireValue(source && source.source === context.source && peer && current(peer), 'scope')) value = { source, peer };
      } else if (name === 'file-send') authority = wireTransfer(context)?.authority;
      else if (context.transfer && context.files) {
        const owner = transferFor(context); authority = owner?.authority;
        if (owner && name === 'source-read') requireValue(owner.live && authority.current() && context.file === owner.file, 'stale');
      }
    } catch { fail('identity'); }
    let called = false, result, error, threw = false;
    const call = () => {
      if (called) { fail('invocation'); if (threw) throw error; return result; }
      called = true;
      try { result = original(); return result; } catch (reason) { threw = true; error = reason; throw reason; }
    };
    const canPush = depth < LIMITS.scopes;
    if (canPush) scopes[depth++] = { name, value };
    else fail('scope');
    try {
      try { if (canPush) onInvoke(name, context, call, authority); } catch (reason) { if (!threw || reason !== error) fail('observer'); }
      if (!called) { try { call(); } catch { /* Rethrow the original below. */ } }
    } finally { if (canPush) scopes[--depth] = null; reap(); }
    if (!threw && name === 'room-rtc' && value) {
      try { if (requireValue(object(result) && object(result.files))) value.rtcApi = result; }
      catch { fail('identity'); }
    }
    if (threw) throw error;
    return result;
  }
  function release(token) {
    const owner = tokenKeys.get(token);
    if (!owner || owner.live || !owner.cleanupSettled) return false;
    tokenKeys.delete(token); transferKeys.delete(owner.transfer); unlisten(owner);
    transfers[owner.slot] = null; counts.released++;
    owner.transfer = null; owner.peer = null; owner.file = null; owner.current = null;
    for (const key of ['binding', 'file', 'signal', 'mount', 'mountSignal']) owner.authority[key] = null;
    owner.authority = null; owner.cleanupSeen = null;
    reap(); return true;
  }
  function stop() {
    if (stopped) return;
    stopped = true; closed = true;
    for (const mount of mounts) if (mount) closeMount(mount, 'stop');
    reap();
  }
  function releaseText(token) {
    const peer = textKeys.get(token);
    if (!peer || peer.live || peer.textAuthority?.token !== token) return false;
    peer.textAuthority.binding = null;
    peer.textAuthority = null; textKeys.delete(token);
    return true;
  }
  function snapshot() {
    const retained = { mounts: mounts.filter(Boolean).length, rooms: rooms.filter(Boolean).length,
      peers: peers.filter(Boolean).length, sources: sources.filter(Boolean).length, transfers: transfers.filter(Boolean).length,
      draftSources: sources.filter(source => source?.draft).length, dispatchSources: sources.filter(source => source?.dispatch).length, listeners };
    const numericRangeValid = [...Object.values(counts), ...Object.values(peaks), ...Object.values(failures), ...Object.values(retained)]
      .every(value => Number.isSafeInteger(value) && value >= 0);
    if (!numericRangeValid && !failures.numeric) fail('numeric');
    return { stopped, admissionClosed: closed, valid: numericRangeValid && Object.values(failures).every(value => value === 0),
      retained, counts: { ...counts }, peaks: { ...peaks }, failures: { ...failures }, capacity: { ...LIMITS, liveMounts: 1, liveRooms: 1, livePeers: 5 }, numericRangeValid,
      limitations: 'Identity indices only. release requires settled original transfer cleanup and caller confirmation that the identity graph can be dropped. No native installation, lower release, unified owner budget, saved/ACK or full product certification. Promise reactions mark handled.' };
  }
  return { event, invoke, release, releaseText, stop, snapshot };
}
