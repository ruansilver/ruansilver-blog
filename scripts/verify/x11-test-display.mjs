import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// The caller retains ownership of shutdown (stdin EOF) and awaits exited.
// Subscribe immediately so even a fast failure before the caller's next await
// is retained, including the Python stage and Xephyr's bounded stderr tail.
export function startTestDisplay({ cwd = process.cwd() } = {}) {
  const child = spawn('python3', ['scripts/verify/x11-test-display.py', '--run-pid', String(process.pid)],
    { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  let spawnError;
  child.stdout.on('data', bytes => { output.stdout = (output.stdout + bytes).slice(-8192); });
  child.stderr.on('data', bytes => { output.stderr = (output.stderr + bytes).slice(-8192); });
  child.on('error', error => { spawnError = error; });
  // EPIPE can accompany an early exit; close supplies the useful failure.
  child.stdin.on('error', error => { spawnError ??= error; });
  const exited = new Promise(resolve => child.once('close', (code, signal) =>
    resolve({ code, signal, ...(spawnError ? { error: spawnError.message } : {}) })));
  const lines = createInterface({ input: child.stdout });
  let timer;
  const ready = new Promise((resolve, reject) => {
    const fail = (reason, exit = {}) => {
      const error = new Error('Owned display startup failed: ' + JSON.stringify({
        stage: 'display-ready', reason, ...exit, stderr: output.stderr,
      }));
      error.displayExit = exit;
      reject(error);
    };
    lines.once('line', line => {
      try { resolve(JSON.parse(line)); } catch (error) { fail('Invalid readiness JSON: ' + error.message); }
    });
    exited.then(exit => fail('Helper exited before readiness', exit));
    timer = setTimeout(() => {
      child.kill('SIGTERM');
      fail('Readiness exceeded 30 seconds');
    }, 30000);
  }).finally(() => { clearTimeout(timer); lines.close(); });
  // A caller may do asynchronous bookkeeping before awaiting ready.
  ready.catch(() => {});
  return { child, ready, exited, output };
}

// Park the pointer on the caller-owned nested display at the browser chrome.
export function parkTestDisplayPointer(display) {
  return JSON.parse(execFileSync('python3', ['-c', `
import ctypes as C,json,sys
x=C.CDLL('libX11.so.6');x.XOpenDisplay.restype=C.c_void_p
x.XDefaultRootWindow.argtypes=[C.c_void_p];x.XDefaultRootWindow.restype=C.c_ulong
x.XWarpPointer.argtypes=[C.c_void_p,C.c_ulong,C.c_ulong,C.c_int,C.c_int,C.c_uint,C.c_uint,C.c_int,C.c_int]
x.XSync.argtypes=[C.c_void_p,C.c_int];x.XCloseDisplay.argtypes=[C.c_void_p]
d=x.XOpenDisplay(sys.argv[1].encode());assert d
x.XWarpPointer(d,0,x.XDefaultRootWindow(d),0,0,0,0,0,0);x.XSync(d,0);x.XCloseDisplay(d)
print(json.dumps({'display':sys.argv[1],'x':0,'y':0}))
`, display], { encoding: 'utf8' }));
}
