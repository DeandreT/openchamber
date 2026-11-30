"""A fixture child that paints its own marker and responds to one input."""

import json
import os
from pathlib import Path
import sys


MARKERS = {
    "first": ((33, 136, 102), "FIRST TAB"),
    "second": ((157, 71, 143), "SECOND TAB"),
    "survivor": ((39, 105, 192), "FIRST TAB REPLIED"),
}
CHALLENGE = "still here"


def paint_and_record(name):
    (red, green, blue), text = MARKERS[name]
    color = f"\x1b[48;2;{red};{green};{blue}m"
    print("\x1b[2J", end="")
    for row in range(1, 5):
        line = text if row == 1 else ""
        print(f"\x1b[{row};1H{color}{line.ljust(26)}\x1b[0m", end="")
    print("\x1b[6;1H", end="", flush=True)
    path = Path(f".{name}.tmp")
    path.write_text(json.dumps({"pid": os.getpid(), "marker": name}), encoding="ascii")
    path.rename(f".{name}.json")


def main():
    name, = sys.argv[1:]
    if name not in ("first", "second") or not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise SystemExit("expected an interactive fixture terminal")
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.GetStdHandle.restype = wintypes.HANDLE
        kernel.GetConsoleMode.argtypes = wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)
        kernel.SetConsoleMode.argtypes = wintypes.HANDLE, wintypes.DWORD
        output = kernel.GetStdHandle(-11)
        mode = wintypes.DWORD()
        if not kernel.GetConsoleMode(output, ctypes.byref(mode)) or not kernel.SetConsoleMode(output, mode.value | 4):
            raise ctypes.WinError(ctypes.get_last_error())
    paint_and_record(name)
    for line in sys.stdin:
        if name == "first" and line.rstrip("\r\n") == CHALLENGE:
            paint_and_record("survivor")


if __name__ == "__main__":
    main()
