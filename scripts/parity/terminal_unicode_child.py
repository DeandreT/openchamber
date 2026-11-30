"""Read the fixture terminal's direct key and composition as raw input."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import sys
import time

from terminal_reattach_child import paint
from terminal_scrollback_child import enable_windows_vt


DIRECT = "é"
COMMITTED = "你好"
SAMPLE_PREEDIT = ".unicode-sample-preedit"


@contextmanager
def raw_input():
    if os.name == "nt":
        import ctypes
        import msvcrt
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.GetStdHandle.restype = wintypes.HANDLE
        kernel.GetConsoleMode.argtypes = wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)
        kernel.SetConsoleMode.argtypes = wintypes.HANDLE, wintypes.DWORD
        handle = kernel.GetStdHandle(-10)
        mode = wintypes.DWORD()
        if not kernel.GetConsoleMode(handle, ctypes.byref(mode)) or not kernel.SetConsoleMode(handle, mode.value & ~7):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            # ConPTY delivers console characters as UTF-16. The fixture uses
            # BMP text and records those characters in UTF-8 for comparison.
            yield lambda: msvcrt.getwch().encode("utf-8") if msvcrt.kbhit() else b""
        finally:
            kernel.SetConsoleMode(handle, mode.value)
    else:
        import select
        import termios
        import tty

        fd = sys.stdin.fileno()
        mode = termios.tcgetattr(fd)
        tty.setraw(fd)
        try:
            yield lambda: os.read(fd, 4096) if select.select([fd], [], [], 0)[0] else b""
        finally:
            termios.tcsetattr(fd, termios.TCSADRAIN, mode)


def record(stage, data):
    path = Path(f".unicode-{stage}.json")
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps({"pid": os.getpid(), "inputHex": data.hex()}), encoding="ascii")
    temporary.rename(path)


def collect(read, data, until, timeout=45):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        data.extend(read())
        if until():
            return
        if len(data) > 1024:
            raise ValueError("too much input for the terminal fixture")
        time.sleep(0.02)
    raise TimeoutError("terminal input checkpoint did not arrive")


def check_input(read):
    direct = bytearray()
    collect(read, direct, lambda: bool(direct))
    record("direct-key", direct)
    collect(read, direct, lambda: b"\r" in direct)
    record("direct", direct)
    if direct != (DIRECT + "\r").encode():
        raise ValueError("the direct key did not reach the fixture intact")
    paint("second", "DIRECT KEY: " + DIRECT, None)

    composition = bytearray()
    collect(read, composition, Path(SAMPLE_PREEDIT).is_file)
    sampled = time.monotonic() + 0.35
    collect(read, composition, lambda: time.monotonic() >= sampled)
    record("preedit", composition)
    if composition:
        raise ValueError("preedit reached the terminal before commit")
    collect(read, composition, lambda: bool(composition))
    # The return key is sent only when the runner has seen the entire commit.
    collect(read, composition, lambda: len(composition) >= len(COMMITTED.encode()))
    record("committed-text", composition)
    collect(read, composition, lambda: b"\r" in composition)
    settled = time.monotonic() + 0.35
    collect(read, composition, lambda: time.monotonic() >= settled)
    record("commit", composition)
    if composition != (COMMITTED + "\r").encode():
        raise ValueError("composition did not commit exactly once")
    paint("survivor", "COMMITTED: " + COMMITTED, None)


def main():
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise SystemExit("expected an interactive fixture terminal")
    if os.name == "nt":
        enable_windows_vt()
    with raw_input() as read:
        paint("first", "INPUT READY", None)
        check_input(read)
    # Keep the child alive until the fixture service stops.
    for _ in sys.stdin:
        pass


if __name__ == "__main__":
    main()
