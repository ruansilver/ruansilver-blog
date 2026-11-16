export function downloadFixtureHtml({ activation = false, waits = false, mobile = false } = {}) {
 return `<!doctype html><title>Download module verification</title>
${mobile ? '<meta name="viewport" content="width=device-width,initial-scale=1"><style>button{font:20px sans-serif;padding:20px;margin:12px}</style>' : ''}
<button id="receive">Receive</button><button id="cancel">Cancel</button>
<script type="module">
import * as api from '/module.js'; window.api=api; window.jobs=[];
window.configure=config=>{window.config=config;window.result=null;};
document.querySelector('#cancel').onclick=event=>{
 if (window.cancelWaiting) window.cancelWaiting(event); else window.controller?.abort();
};
const mark = (record, phase, detail = {}) => record.samples.push({
 phase, atMs: performance.now(), isActive: navigator.userActivation.isActive,
 hasBeenActive: navigator.userActivation.hasBeenActive, ...detail,
});
if (${activation}) {
 const channelPeers = new WeakMap(), NativeMessageChannel = window.MessageChannel;
 window.MessageChannel = class extends NativeMessageChannel {
  constructor() {
   super();
   channelPeers.set(this.port2, this.port1);
  }
 };
 const postMessage = ServiceWorker.prototype.postMessage;
 ServiceWorker.prototype.postMessage = function(message, transfer) {
  if (message?.type === 'register') {
   const record = window.jobs.findLast(job => job.config.activation && job.config.name === message.name && !job.token);
   if (record) {
    record.token = message.token;
    mark(record, 'register');
    // Observe replies alongside the production handler. Its await may resume
    // before this observer callback runs.
    channelPeers.get(transfer?.[1])?.addEventListener('message', event => mark(record, event.data.type), { capture: true });
   }
  }
  return Reflect.apply(postMessage, this, [message, transfer]);
 };
}
window.run=async (config,event)=>{
 const controller=new AbortController();window.controller=controller;
 const record={config,phase:'opening',samples:[]};window.jobs.push(record);
 mark(record,'click',{isTrusted:event?.isTrusted===true});
 let sink;
 try {
  const open = () => {
   mark(record, 'open-call');
   return api.openFileDownload(config.name, config.sizeBytes, controller.signal).then(opened => {
    sink = opened;
    mark(record, 'open-ready');
    return opened;
   });
  };
  if (config.activation) {
   const opened = config.order === 'sink-first' ? open() : null;
   void opened?.catch(() => {});
   mark(record, 'request');
   await fetch('/source?delayMs=' + config.sourceDelayMs, { signal: controller.signal });
   mark(record, 'source-ready');
   sink = await (opened ?? open());
  } else sink = await open();
  record.phase='open';
  window.sink=sink;
  for(let offset=0;offset<config.sizeBytes;){
   const count=Math.min(256*1024,config.sizeBytes-offset),bytes=new Uint8Array(count);
   record.maxWriteBytes=Math.max(record.maxWriteBytes ?? 0,count);
   for(let i=0;i<count;i++)bytes[i]=((offset+i)*31+17)%256;
   if(offset===0)mark(record,'first-write');
   await sink.write(offset,bytes);offset+=count;record.bytes=offset;
   if(config.hold && offset===count){record.phase='holding';await new Promise(resolve=>window.release=resolve);record.phase='writing';}
   if(config.delayMs)await new Promise(resolve=>setTimeout(resolve,config.delayMs));
  }
  const close=sink.close();if(sink.close()!==close)throw new Error('close identity');
  record.close=await close;record.phase='done';record.state=sink.state;record.writtenBytes=sink.writtenBytes;
  mark(record,'delivered');
  await sink.abort();
 } catch(error){record.error={name:error?.name,message:error?.message};record.phase='error';record.state=sink?.state;await sink?.abort();}
 window.result=record;return record;
};
if (${waits}) {
 let current;
 window.cancelWaiting = event => {
  if (current) mark(current, 'cancel', { isTrusted: event.isTrusted });
  window.controller?.abort();
 };
 window.runWaiting = async (config, event) => {
  if (current) { current.duplicates++; mark(current, 'duplicate', { isTrusted: event.isTrusted }); return; }
  const record = { config, phase: 'opening', samples: [], duplicates: 0, writeCalls: 0, closeCalls: 0 };
  current = record; window.jobs.push(record);
  const controller = new AbortController(); window.controller = controller;
  const { signal } = controller;
  let sink, opened, timer;
  mark(record, 'click', { isTrusted: event.isTrusted });
  const pagehide = event => {
   mark(record, 'pagehide', { isTrusted: event.isTrusted });
   controller.abort();
   navigator.sendBeacon('/lifecycle', JSON.stringify({ name: config.name, samples: record.samples,
    state: sink?.state, writtenBytes: sink?.writtenBytes, token: record.token }));
  };
  window.addEventListener('pagehide', pagehide, { once: true });
  let onStopped;
  const stopped = new Promise((_, reject) => {
   onStopped = () => reject(signal.reason);
   signal.addEventListener('abort', onStopped, { once: true });
  });
  void stopped.catch(() => {});
  try {
   const open = () => {
    mark(record, 'open-call');
    opened = api.openFileDownload(config.name, config.invalidOpen ? -1 : config.sizeBytes, signal).then(value => {
     sink = value; mark(record, 'open-ready'); return value;
    }).catch(error => {
     controller.abort(error); throw error;
    });
    void opened.catch(() => {});
    return opened;
   };
   if (config.order !== 'request-first') open();
   mark(record, 'request');
   // Deliberately uncancellable readiness tests a late remote callback. Only
   // this operation's guarded continuation can write or hand off its sink.
   const source = fetch('/source?delayMs=' + config.sourceDelayMs + '&mode=' + (config.sourceMode ?? 'ready')
    + '&name=' + encodeURIComponent(config.name)).then(response => {
     mark(record, signal.aborted ? 'late-source-ignored' : 'source-ready', { status: response.status });
     if (!response.ok) throw new DOMException('Source closed at HTTP fixture', 'NotFoundError');
     return response;
    });
   void source.catch(() => {});
   timer = setTimeout(() => {
    mark(record, 'source-timeout');
    controller.abort(new DOMException('Source readiness deadline exceeded', 'TimeoutError'));
   }, config.sourceTimeoutMs ?? 8000);
   await Promise.race([source, stopped]); clearTimeout(timer);
   sink = await Promise.race([opened ?? open(), stopped]); signal.throwIfAborted();
   record.phase = 'open';
   if (config.sourceMode === 'read-error') {
    mark(record, 'source-read');
    const reader = new ReadableStream({ start(controller) {
     controller.error(new DOMException('Injected source reader rejection', 'NotReadableError'));
    } }).getReader();
    try { await reader.read(); } finally { reader.releaseLock(); }
   }
   for (let offset = 0; offset < config.sizeBytes;) {
    signal.throwIfAborted();
    const count = Math.min(256 * 1024, config.sizeBytes - offset), bytes = new Uint8Array(count);
    for (let i = 0; i < count; i++) bytes[i] = ((offset + i) * 31 + 17) % 256;
    record.maxWriteBytes = Math.max(record.maxWriteBytes ?? 0, count);
    record.writeCalls++; mark(record, 'write', { offsetBytes: offset, sizeBytes: count });
    await sink.write(config.invalidWrite ? offset + 1 : offset, bytes); offset += count;
   }
   signal.throwIfAborted(); record.closeCalls++;
   await sink.close(); record.phase = 'done'; mark(record, 'delivered');
  } catch (error) {
   record.error = { name: error?.name, message: error?.message };
   record.phase = 'error';
   controller.abort(error);
   await opened?.catch(() => {});
   try { await sink?.abort(); }
   catch (cleanupError) { record.cleanupError = { name: cleanupError.name, message: cleanupError.message }; }
  } finally {
   clearTimeout(timer); window.removeEventListener('pagehide', pagehide);
   signal.removeEventListener('abort', onStopped);
   record.state = sink?.state; record.writtenBytes = sink?.writtenBytes;
   record.frameCount = document.querySelectorAll('iframe[data-transfer-download]').length;
   mark(record, 'terminal'); current = null; window.result = record;
  }
 };
}
document.querySelector('#receive').onclick=event=>{${waits ? 'window.runWaiting' : 'window.run'}(window.config,event);};
await api.prepareFileDownload();window.ready=true;
</script>`;
}
