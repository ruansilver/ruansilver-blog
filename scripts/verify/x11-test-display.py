"""Own an unmapped host parent and one nested Xephyr until stdin closes."""
import argparse
import ctypes as C
import fcntl
import json
import os
from pathlib import Path
import selectors
import signal
import stat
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
record = {"launcherPid": args.run_pid, "ownerPid": os.getpid(), "hostDisplay": host,
          "root": str(root.resolve()), "stage": "host-open"}
d, window, child, claim = None, None, None, None
exit_code = 0


def stop(signum, frame):
    raise SystemExit(128 + signum)


def claim_display():
    # Shared by this user's launchers, including other checkouts and TMPDIRs.
    # Keep these inode names: unlinking a flock file lets a second owner bypass it.
    directory = Path(f"/tmp/ruansilver-test-displays-{os.getuid()}")
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("Display claim directory must be private and owned")
    for number in range(120, 200):
        fd = os.open(directory / str(number), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                raise RuntimeError("Display claim file must be regular and owned")
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            if os.path.lexists(f"/tmp/.X{number}-lock") or os.path.lexists(f"/tmp/.X11-unix/X{number}"):
                continue
            selected, fd = fd, None
            return number, selected
        finally:
            if fd is not None:
                os.close(fd)
    raise RuntimeError("No unclaimed isolated display in :120–:199")


def child_running():
    if child.poll() is not None:
        raise RuntimeError(f"Owned Xephyr exited with code {child.returncode}")


def remember_x_resources():
    resources = []
    for name in (f"/tmp/.X{number}-lock", f"/tmp/.X11-unix/X{number}"):
        info = Path(name).lstat()
        resources.append({"path": name, "device": info.st_dev, "inode": info.st_ino})
    record["xResources"] = resources


def remove_owned_x_resources():
    # Xephyr normally unlinks these itself. After SIGKILL, remove only the
    # exact inodes observed while its live PID owned the display's X lock.
    record["removedXResources"] = []
    for resource in record.get("xResources", []):
        path = Path(resource["path"])
        try:
            info = path.lstat()
            if (info.st_dev, info.st_ino) != (resource["device"], resource["inode"]):
                continue
            if path.name.endswith("-lock") and int(path.read_text()) != child.pid:
                continue
            path.unlink()
            record["removedXResources"].append(str(path))
        except FileNotFoundError:
            pass


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    d = x.XOpenDisplay(host.encode())
    if not d:
        raise RuntimeError("Host X11 display unavailable")
    record["stage"] = "host-parent"
    window = x.XCreateSimpleWindow(d, x.XDefaultRootWindow(d), 0, 0, 1280, 900, 0, 0, 0)
    record["hostWindow"] = window
    x.XStoreName(d, window, f"Transfer native test {args.run_pid}".encode())
    x.XSync(d, 0)  # Never map the parent, including during Xephyr startup.
    record["stage"] = "display-claim"
    number, claim = claim_display()
    display = f":{number}"
    record.update(display=display, allocation="owned-flock", stage="xephyr-start")
    with (root / "xephyr.log").open("w") as log:
        child = subprocess.Popen(["Xephyr", display, "-screen", "1280x900", "-ac", "-nolisten", "tcp",
                                  "-no-host-grab", "-parent", str(window)], stdout=log, stderr=log)
    record.update(xephyrPid=child.pid,
                  xephyrStart=Path(f"/proc/{child.pid}/stat").read_text().split()[21], stage="xephyr-ready")
    deadline = time.monotonic() + 10
    while True:
        child_running()
        lock = Path(f"/tmp/.X{number}-lock")
        # A reachable display is not readiness until its lock names our child.
        if lock.exists():
            try:
                owner = int(lock.read_text())
            except (FileNotFoundError, ValueError):
                owner = None
            if owner is not None and owner != child.pid:
                raise RuntimeError("Nested display lock belongs to another process")
            if owner == child.pid:
                probe = subprocess.run(["xwininfo", "-display", display, "-root"], capture_output=True, timeout=2)
                if probe.returncode == 0:
                    break
        if time.monotonic() > deadline:
            raise RuntimeError("Owned Xephyr readiness timeout")
        time.sleep(.05)
    record["stage"] = "host-unmapped"
    host_info = subprocess.run(["xwininfo", "-display", host, "-id", str(window)],
                               capture_output=True, text=True, check=True, timeout=2).stdout
    if "Map State: IsUnMapped" not in host_info:
        raise RuntimeError("Owned host parent must remain unmapped")
    child_running()
    if int(Path(f"/tmp/.X{number}-lock").read_text()) != child.pid:
        raise RuntimeError("Nested display lock must belong to this Xephyr")
    remember_x_resources()
    subprocess.run(["xset", "-display", display, "r", "off"], check=True, timeout=2)
    record.update(hostUnmapped=True, readyAtMs=int(time.time() * 1000), stage="ready")
    (root / "isolation.json").write_text(json.dumps(record, indent=2))
    print(json.dumps(record), flush=True)
    with selectors.DefaultSelector() as inputs:
        inputs.register(sys.stdin, selectors.EVENT_READ)
        while True:
            child_running()
            if inputs.select(.1) and not os.read(sys.stdin.fileno(), 4096):
                break
except BaseException as error:
    exit_code = error.code if isinstance(error, SystemExit) and isinstance(error.code, int) else 1
    failure = {"stage": record["stage"], "name": type(error).__name__, "message": str(error),
               "xephyrExitCode": child.poll() if child else None}
    log_path = root / "xephyr.log"
    if log_path.exists():
        with log_path.open("rb") as log:
            log.seek(max(0, log_path.stat().st_size - 4096))
            failure["stderr"] = log.read().decode(errors="replace")
    record["failure"] = failure
    print(json.dumps(failure), file=sys.stderr, flush=True)
finally:
    if child and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    remove_owned_x_resources()
    if window:
        x.XDestroyWindow(d, window)
        x.XSync(d, 0)
    if d:
        x.XCloseDisplay(d)
    if claim is not None:
        os.close(claim)  # Release only our reservation, never remove an X lock/socket.
    record.update(xephyrExitCode=child.returncode if child else None, closedAtMs=int(time.time() * 1000))
    (root / "isolation-closed.json").write_text(json.dumps(record, indent=2))
sys.exit(exit_code)
