"""Operate the real GTK save dialog on a dedicated, isolated X11 test display.

This does not grant browser permissions or replace any File System Access API.
The caller owns this display and must keep its host window unmapped. Coordinates
are for the full-screen GTK dialog on that display, not the user's desktop.
"""
import argparse
import ctypes as C
import json
import os
import re
import subprocess
import time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--display", required=True)
parser.add_argument("--action", choices=("save", "cancel"), required=True)
parser.add_argument("--run-pid", type=int)
parser.add_argument("--path")
parser.add_argument("--screenshot")
parser.add_argument("--confirm-overwrite", action="store_true")
args = parser.parse_args()
if args.display in (":0", ":1"):
    raise SystemExit("Refusing the primary desktop; use an isolated test display")
if args.run_pid:
    run_root = (Path.cwd() / "output/transfer-rooms" / f"run-{args.run_pid}" / "file-product-native").resolve()
    receipt = json.loads((run_root / "isolation.json").read_text())
    if args.run_pid != os.getppid() or receipt["launcherPid"] != args.run_pid or receipt["root"] != str(run_root):
        raise SystemExit("Native input requires the owning launcher and exact run root")
    if not re.fullmatch(r":1[2-9][0-9]", args.display) or receipt["display"] != args.display:
        raise SystemExit("Native input requires this run's isolated display")
    xephyr_pid = receipt["xephyrPid"]
    if Path(f"/proc/{xephyr_pid}/stat").read_text().split()[21] != receipt["xephyrStart"]:
        raise SystemExit("Owned Xephyr PID no longer matches")
    if int(Path(f"/tmp/.X{args.display[1:]}-lock").read_text()) != xephyr_pid:
        raise SystemExit("Display lock no longer belongs to this Xephyr")
    command = Path(f"/proc/{xephyr_pid}/cmdline").read_bytes().split(b"\0")
    if not command[0].endswith(b"Xephyr") or args.display.encode() not in command or str(receipt["hostWindow"]).encode() not in command:
        raise SystemExit("Owned Xephyr command no longer matches")
    host_info = subprocess.run(["xwininfo", "-display", receipt["hostDisplay"], "-id", str(receipt["hostWindow"])], capture_output=True, text=True, check=True).stdout
    if "Map State: IsUnMapped" not in host_info:
        raise SystemExit("Owned host parent must remain unmapped")
else:
    run_root = (Path.cwd() / "output/s040-file-save").resolve()
if args.screenshot and args.run_pid:
    Path(args.screenshot).resolve().relative_to(run_root)
if args.action == "save" or args.path:
    target = Path(args.path).resolve()
    target.relative_to(run_root)
    if not str(target).isascii():
        raise SystemExit("This test's keyboard driver requires an ASCII output path")

x = C.CDLL("libX11.so.6")
t = C.CDLL("libXtst.so.6")
x.XOpenDisplay.restype = C.c_void_p
d = x.XOpenDisplay(args.display.encode())
if not d:
    raise SystemExit("Test display is unavailable")
x.XDefaultScreen.argtypes = [C.c_void_p]
x.XDefaultScreen.restype = C.c_int
x.XDisplayWidth.argtypes = [C.c_void_p, C.c_int]
x.XDisplayHeight.argtypes = [C.c_void_p, C.c_int]
x.XKeysymToKeycode.argtypes = [C.c_void_p, C.c_ulong]
x.XKeysymToKeycode.restype = C.c_ubyte
x.XSync.argtypes = [C.c_void_p, C.c_int]
x.XCloseDisplay.argtypes = [C.c_void_p]
x.XDefaultRootWindow.argtypes = [C.c_void_p]
x.XDefaultRootWindow.restype = C.c_ulong
x.XQueryTree.argtypes = [C.c_void_p, C.c_ulong, C.c_void_p, C.c_void_p, C.c_void_p, C.c_void_p]
x.XFree.argtypes = [C.c_void_p]
x.XGetTransientForHint.argtypes = [C.c_void_p, C.c_ulong, C.c_void_p]
x.XGetGeometry.argtypes = [C.c_void_p, C.c_ulong] + [C.c_void_p] * 7
t.XTestFakeKeyEvent.argtypes = [C.c_void_p, C.c_uint, C.c_int, C.c_ulong]
t.XTestFakeMotionEvent.argtypes = [C.c_void_p, C.c_int, C.c_int, C.c_int, C.c_ulong]
t.XTestFakeButtonEvent.argtypes = [C.c_void_p, C.c_uint, C.c_int, C.c_ulong]

def key(sym, down):
    t.XTestFakeKeyEvent(d, x.XKeysymToKeycode(d, sym), down, 0)
    x.XSync(d, 0)
    time.sleep(.005)  # Pace actual native key events, not application readiness.

def tap(sym):
    key(sym, 1)
    key(sym, 0)

def root_children():
    root, parent = C.c_ulong(), C.c_ulong()
    children, count = C.POINTER(C.c_ulong)(), C.c_uint()
    x.XQueryTree(d, x.XDefaultRootWindow(d), C.byref(root), C.byref(parent), C.byref(children), C.byref(count))
    result = [children[i] for i in range(count.value)]
    if children:
        x.XFree(children)
    return result

def click(px, py):
    t.XTestFakeMotionEvent(d, -1, px, py, 0)
    t.XTestFakeButtonEvent(d, 1, 1, 0)
    t.XTestFakeButtonEvent(d, 1, 0, 0)
    x.XSync(d, 0)

def geometry(window):
    root = C.c_ulong()
    px, py = C.c_int(), C.c_int()
    w, h, border, depth = C.c_uint(), C.c_uint(), C.c_uint(), C.c_uint()
    x.XGetGeometry(d, window, C.byref(root), C.byref(px), C.byref(py), C.byref(w), C.byref(h), C.byref(border), C.byref(depth))
    return px.value, py.value, w.value, h.value

def is_viewable(window):
    result = subprocess.run(["xwininfo", "-display", args.display, "-id", str(window)], capture_output=True, text=True)
    return result.returncode == 0 and "Map State: IsViewable" in result.stdout

def find_confirmation(before):
    for window in set(root_children()) - before:
        parent = C.c_ulong()
        if x.XGetTransientForHint(d, window, C.byref(parent)) and parent.value in before and is_viewable(window):
            return window
    return None

screen = x.XDefaultScreen(d)
width, height = x.XDisplayWidth(d, screen), x.XDisplayHeight(d, screen)
deadline = time.monotonic() + 10
dialog = None
while time.monotonic() < deadline:
    candidates = []
    for window in root_children():
        parent = C.c_ulong()
        if x.XGetTransientForHint(d, window, C.byref(parent)):
            px, py, w, h = geometry(window)
            if w > 500 and h > 300 and is_viewable(window):
                candidates.append((window, parent.value))
    if len(candidates) > 1:
        raise SystemExit("Refusing input with multiple native dialogs")
    if candidates:
        dialog, dialog_parent = candidates[0]
        if args.run_pid:
            prop = subprocess.run(["xprop", "-display", args.display, "-id", str(dialog_parent), "_NET_WM_PID"], capture_output=True, text=True, check=True).stdout
            match = re.search(r"= (\d+)", prop)
            browser_pid = int(match[1]) if match else 0
            ancestor = browser_pid
            while ancestor > 1 and ancestor != args.run_pid:
                ancestor = int(Path(f"/proc/{ancestor}/stat").read_text().split()[3])
            if ancestor != args.run_pid or "chrome" not in Path(f"/proc/{browser_pid}/exe").resolve().name:
                raise SystemExit("Dialog does not belong to this launcher's Chrome")
    if dialog:
        break
    time.sleep(.05)
if not dialog:
    raise SystemExit("Real native GTK file dialog not found")
px, py, dialog_width, dialog_height = geometry(dialog)
if args.action == "save" or args.path:
    key(0xffe3, 1)
    tap(ord("a"))
    key(0xffe3, 0)
    for char in str(target):
        shifted = char.isupper() or char == "_"
        if shifted:
            key(0xffe1, 1)
        tap(ord("-" if char == "_" else char.lower()))
        if shifted:
            key(0xffe1, 0)
    if args.screenshot:
        from PIL import ImageGrab
        image = ImageGrab.grab(xdisplay=args.display)
        # Only the GTK name/path strip; no host directory contents.
        image.crop((0, 0, width, 48)).save(args.screenshot)
if args.action == "cancel" and args.screenshot:
    from PIL import ImageGrab
    image = ImageGrab.grab(xdisplay=args.display)
    # Bottom action strip only; exclude host directory contents.
    image.crop((px + dialog_width - 260, py + dialog_height - 48,
                px + dialog_width, py + dialog_height)).save(args.screenshot)
if args.action == "save":
    before = set(root_children())
    deadline = time.monotonic() + 5
    while is_viewable(dialog) and not find_confirmation(before):
        if time.monotonic() >= deadline:
            raise SystemExit("Native save button did not dismiss the picker")
        # GTK completion can grab the first click. Only repeat while this same
        # native dialog remains mapped and no overwrite dialog has appeared.
        click(px + dialog_width - 48, py + dialog_height - 24)
        for _ in range(4):
            if not is_viewable(dialog) or find_confirmation(before):
                break
            time.sleep(.05)
    if args.confirm_overwrite:
        # Some GTK picker integrations ask again; this Chrome build does not.
        # Never grant a browser permission or touch a target outside test output.
        confirmation = find_confirmation(before)
        if confirmation:
            px, py, w, h = geometry(confirmation)
            click(px + w - 56, py + h - 22)
else:
    deadline = time.monotonic() + 5
    while is_viewable(dialog):
        if time.monotonic() >= deadline:
            raise SystemExit("Native cancel button did not dismiss the picker")
        click(px + dialog_width - 140, py + dialog_height - 24)
        time.sleep(.05)
x.XCloseDisplay(d)
if args.run_pid:
    print(json.dumps({"action": args.action, "display": args.display, "dialogWindow": dialog,
                      "dialogParent": dialog_parent, "browserPid": browser_pid, "hostUnmapped": True,
                      "launcherPid": args.run_pid, "xephyrPid": xephyr_pid}))
