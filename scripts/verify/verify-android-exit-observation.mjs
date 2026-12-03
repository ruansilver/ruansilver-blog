import assert from 'node:assert/strict';
import vm from 'node:vm';
import { traceAndroidRoom, observeAndroidRoomExit } from './transfer-android-observer.mjs';
import { startAndroidVerificationProcess } from './android-verification-process.mjs';

const checks = [];
for (const traced of [false, true]) {
  let sends = 0;
  const room = {};
  const context = { console, performance, TextEncoder, document: { addEventListener() {}, querySelector: () => room },
    addEventListener() {}, MutationObserver: class { observe() {} },
    WebSocket: class { addEventListener() {} send() { sends++; } } };
  context.window = context;
  vm.createContext(context);
  if (traced) vm.runInContext('(' + traceAndroidRoom.toString() + ')()', context);
  vm.runInContext('window.__mesh={sockets:[new WebSocket("ws://fixture.invalid")]};', context);
  vm.runInContext('(' + observeAndroidRoomExit.toString() + ')()', context);
  vm.runInContext('window.__mesh.sockets[0].send(JSON.stringify({type:"leave"}));', context);
  assert.equal(sends, 1); assert.equal(context.__androidExit.leaves, 1);
  checks.push({ traced, nativeSends: sends, observedLeaves: context.__androidExit.leaves });
}
for (const passed of [true, false]) {
  const child = startAndroidVerificationProcess(['--input-type=module', '-e',
    'console.log(JSON.stringify({ready:true}));process.stdin.once("data",()=>{console.log(JSON.stringify({finished:true,passed:' + passed + ',cleanup:{ownedTargetsClosed:' + passed + '}}));process.exit(0);});']);
  await child.ready(5000);
  const result = await child.finish({ op: 'finish' }, 5000);
  assert.equal(result.code, 0); assert.equal(result.finished.passed, passed);
  assert.equal(result.finished.cleanup.ownedTargetsClosed, passed);
  checks.push({ passed, result, scenarioAccepts: result.code === 0 && result.finished?.passed === true });
}
console.log(JSON.stringify({ passed: true, checks }, null, 2));
