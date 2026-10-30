"""Own an unmapped host parent and one nested Xephyr until stdin closes."""
import argparse
import ctypes as C
import json
import os
import signal
from pathlib import Path
import subprocess
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument("--run-pid", type=int, required=True)
args = parser.parse_args()
if args.run_pid != os.getppid():
    raise SystemExit("Only the owning launcher may start this display")
root = Path.cwd() / "output/transfer-rooms" / f"run-{args.run_pid}" / "file-product-native"
root.mkdir(exist_ok=False)
x = C.CDLL("libX11.so.6")
x.XOpenDisplay.restype = C.c_void_p
x.XDefaultRootWindow.argtypes = [C.c_void_p]
x.XDefaultRootWindow.restype = C.c_ulong
x.XCreateSimpleWindow.argtypes = [C.c_void_p, C.c_ulong, C.c_int, C.c_int, C.c_uint, C.c_uint, C.c_uint, C.c_ulong, C.c_ulong]
x.XCreateSimpleWindow.restype = C.c_ulong
x.XStoreName.argtypes = [C.c_void_p, C.c_ulong, C.c_char_p]
x.XSync.argtypes = [C.c_void_p, C.c_int]
x.XDestroyWindow.argtypes = [C.c_void_p, C.c_ulong]
x.XCloseDisplay.argtypes = [C.c_void_p]
host = os.environ.get("DISPLAY", "")
d = x.XOpenDisplay(host.encode())
if not d:
    raise SystemExit("Host X11 display unavailable")
window = x.XCreateSimpleWindow(d, x.XDefaultRootWindow(d), 0, 0, 1280, 900, 0, 0, 0)
x.XStoreName(d, window, f"Transfer native test {args.run_pid}".encode())
x.XSync(d, 0)  # Never map the parent, including during Xephyr startup.
child = None
record = {"launcherPid": args.run_pid, "ownerPid": os.getpid(), "hostDisplay": host,
          "hostWindow": window, "root": str(root.resolve())}
def stop(signum, frame):
    raise SystemExit(128 + signum)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    number = next(n for n in range(120, 200) if not Path(f"/tmp/.X{n}-lock").exists()
                  and not Path(f"/tmp/.X11-unix/X{n}").exists())
    display = f":{number}"
    with (root / "xephyr.log").open("w") as log:
        child = subprocess.Popen(["Xephyr", display, "-screen", "1280x900", "-ac", "-nolisten", "tcp",
                                  "-no-host-grab", "-parent", str(window)], stdout=log, stderr=log)
    record.update(display=display, xephyrPid=child.pid,
                  xephyrStart=Path(f"/proc/{child.pid}/stat").read_text().split()[21])
    deadline = time.monotonic() + 10
    while True:
        if child.poll() is not None:
            raise RuntimeError("Owned Xephyr exited before readiness")
        probe = subprocess.run(["xwininfo", "-display", display, "-root"], capture_output=True)
        if probe.returncode == 0:
            break
        if time.monotonic() > deadline:
            raise RuntimeError("Owned Xephyr readiness timeout")
        time.sleep(.05)
    host_info = subprocess.run(["xwininfo", "-display", host, "-id", str(window)], capture_output=True, text=True, check=True).stdout
    if "Map State: IsUnMapped" not in host_info:
        raise RuntimeError("Owned host parent must remain unmapped")
    if child.poll() is not None or int(Path(f"/tmp/.X{number}-lock").read_text()) != child.pid:
        raise RuntimeError("Nested display lock must belong to this Xephyr")
    subprocess.run(["xset", "-display", display, "r", "off"], check=True)
    record.update(hostUnmapped=True, readyAtMs=int(time.time() * 1000))
    (root / "isolation.json").write_text(json.dumps(record, indent=2))
    print(json.dumps(record), flush=True)
    sys.stdin.read()
finally:
    if child and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    x.XDestroyWindow(d, window)
    x.XSync(d, 0)
    x.XCloseDisplay(d)
    record.update(xephyrExitCode=child.returncode if child else None, closedAtMs=int(time.time() * 1000))
    (root / "isolation-closed.json").write_text(json.dumps(record, indent=2))
