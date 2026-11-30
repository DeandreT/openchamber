"""Paint a fixture marker before and after a fresh terminal challenge."""

import json
import os
from pathlib import Path
import re
import sys
import time

from terminal_scrollback_child import INK, enable_windows_vt
from terminal_tab_child import MARKERS


def paint(marker, label, challenge):
    background = ";".join(map(str, MARKERS[marker][0]))
    foreground = ";".join(map(str, INK))
    color = f"\x1b[48;2;{background};38;2;{foreground}m"
    print("\x1b[2J", end="")
    for row in range(1, 5):
        line = label if row == 1 else ""
        print(f"\x1b[{row};1H{color}{line.ljust(26)}\x1b[0m", end="")
    print("\x1b[6;1H", end="", flush=True)
    path = Path(f".reattach-{marker}.json")
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps({"pid": os.getpid(), "challenge": challenge}), encoding="ascii")
    temporary.rename(path)


def main():
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise SystemExit("expected an interactive fixture terminal")
    if os.name == "nt":
        enable_windows_vt()
    reconnect = sys.argv[1:] == ["--reconnect"]
    paint("first", "ORIGINAL TERMINAL", None)
    if reconnect:
        gap = Path(".terminal-stream-gap")
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if gap.is_file():
                challenge = gap.read_text(encoding="ascii")
                if re.fullmatch(r"[a-f0-9]{8}", challenge):
                    paint("second", "OUTPUT DURING CUT", challenge)
                    break
            time.sleep(0.05)
        else:
            raise SystemExit("no fixture stream cut")
    for line in sys.stdin:
        challenge = line.strip()
        if re.fullmatch(r"[a-f0-9]{8}", challenge):
            paint("survivor", "RECONNECTED" if reconnect else "REATTACHED", challenge)
            break
    # Keep the original child alive until the runner stops the fixture service.
    for _ in sys.stdin:
        pass


if __name__ == "__main__":
    main()
