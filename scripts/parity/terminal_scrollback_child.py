"""Fixed, ordinary terminal output. No commands run from inside the fixture."""

import os
import sys


MARKERS = {
    "draft": ((156, 55, 70), "REPLACE THIS LONG DRAFT", 38),
    "early": ((28, 133, 99), "EARLY LINE", 21),
    "tail": ((44, 94, 193), "TAIL LINE 160", 24),
}
INK = (250, 248, 237)


def marker(name):
    color, text, width = MARKERS[name]
    background = ";".join(map(str, color))
    foreground = ";".join(map(str, INK))
    return f"\x1b[48;2;{background};38;2;{foreground}m{text.ljust(width)}\x1b[0m"


def enable_windows_vt():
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


def main():
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise SystemExit("expected an interactive fixture terminal")
    if os.name == "nt":
        enable_windows_vt()
    print("\x1b[2J\x1b[H" + marker("draft") + "\x1b[3;1H", end="", flush=True)
    if sys.stdin.readline().strip() != "replace":
        return
    # Return to the draft row, overwrite its prefix, then erase the remainder.
    print("\x1b[1;38H\r" + marker("early") + "\x1b[K\x1b[3;1H\x1b[K", end="", flush=True)
    if sys.stdin.readline().strip() != "more":
        return
    lines = "\n".join(f"ROW {number:03d}" for number in range(1, 160))
    print("\x1b[3;1H\x1b[K" + lines + "\n" + marker("tail"), end="", flush=True)
    for line in sys.stdin:
        if line.strip() == "done":
            break


if __name__ == "__main__":
    main()
