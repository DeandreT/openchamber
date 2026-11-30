"""Two ordinary tabs in an isolated desktop and terminal service."""

from contextlib import ExitStack, contextmanager
import json
import math
import os
from pathlib import Path
import select
import time

import png
from terminal_tab_child import CHALLENGE, MARKERS


@contextmanager
def watch_process(pid):
    """Hold an OS identity across Close, including if the PID is reused."""
    if os.name != "nt":
        handle = os.pidfd_open(pid)
        try:
            poller = select.poll()
            poller.register(handle, select.POLLIN)
            yield lambda: bool(poller.poll(0))
        finally:
            os.close(handle)
        return

    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x00100000, False, pid)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        def exited():
            status = kernel.WaitForSingleObject(handle, 0)
            if status not in (0, 258):
                raise ctypes.WinError(ctypes.get_last_error())
            return status == 0

        yield exited
    finally:
        kernel.CloseHandle(handle)


def eventually(read, ready, problem, timeout=15):
    deadline = time.monotonic() + timeout
    while True:
        value = read()
        if ready(value):
            return value
        if time.monotonic() >= deadline:
            raise TimeoutError(f"{problem}: {value!r}")
        time.sleep(0.15)


def fixture_terminal_sessions(client, project):
    reply = client.api_get("/api/terminal/sessions")
    if reply["status"] != 200:
        raise RuntimeError("the terminal service did not return a fresh list")
    return fixture_terminal_ids(reply["body"], project)


def fixture_terminal_ids(listing, project):
    ids = set()
    for entry in listing["sessions"]:
        session = entry["sessionId"]
        if (not isinstance(session, str) or not session or session in ids
                or Path(entry["cwd"]) != project or entry["status"] != "running"
                or entry["mode"] != "interactive" or entry["purpose"] != {"type": "terminal"}):
            raise ValueError("the service listed a terminal outside the running interactive fixture")
        ids.add(session)
    return ids


def painted_marker(image, box, scale):
    """The panel bounds must contain a solid patch of exactly one marker."""
    if not isinstance(box, list) or len(box) != 4 or not all(isinstance(n, (float, int)) and math.isfinite(n) for n in box):
        return None
    x, y, width, height = (round(n * scale) for n in box)
    if not (0 <= x < x + width <= image.width and 0 <= y < y + height <= image.height):
        return None
    samples = [
        image.pixel(column, row)[:3]
        for row in range(y + 2, min(y + height, y + round(100 * scale)), max(1, round(4 * scale)))
        for column in range(x + 2, min(x + width, x + round(185 * scale)), max(1, round(4 * scale)))
    ]
    counts = {name: samples.count(rgb) for name, (rgb, _) in MARKERS.items()}
    present = [name for name, count in counts.items() if count]
    return present[0] if len(present) == 1 and counts[present[0]] >= 90 else None


class TerminalTabsCheck:
    def __init__(self, client, kind, project, grid, directory, scale, cleanup: ExitStack):
        self.client = client
        self.kind = kind
        self.project = project
        self.grid = grid
        self.directory = directory
        self.scale = scale
        self.cleanup = cleanup
        self.tabs = {}

    def sessions(self):
        return fixture_terminal_sessions(self.client, self.project)

    def paint(self, expected, image):
        observed = None

        def read():
            nonlocal observed
            boxes = self.client.targets({"terminal-tab-grid": self.grid})
            box = boxes["terminal-tab-grid"]
            if not box or min(box[2:]) <= 0:
                return None
            self.client.screenshot(image)
            observed = painted_marker(png.read(image), box, self.scale)
            return boxes if observed == expected else None

        try:
            return eventually(read, bool, f"{image.stem}: expected terminal marker {expected}")
        except TimeoutError as error:
            raise TimeoutError(f"{image.stem}: expected {expected}, observed {observed}") from error

    def focused_input(self, line):
        if self.kind == "electron":
            condition = {"expression": "document.activeElement?.matches('[data-terminal-owner=\"main\"] textarea.oc-terminal-input')"}
        else:
            condition = {"focused": "terminal-surface"}
        self.client.click_target(self.grid)
        if not self.client.wait_for(condition, 8):
            raise RuntimeError("the fixture terminal did not get focus")
        self.client.type_terminal_line(line)

    def receipt(self, marker):
        path = self.project / f".{marker}.json"
        text = eventually(lambda: path.read_text(encoding="ascii") if path.is_file() else None, bool,
                          f"no child receipt for {marker}")
        row = json.loads(text)
        if row["marker"] != marker or type(row["pid"]) is not int or row["pid"] <= 0:
            raise ValueError("the fixture returned an invalid child identity")
        return row["pid"]

    def start(self, slot, other_ids):
        listing = eventually(self.sessions, lambda ids: other_ids < ids and len(ids - other_ids) == 1,
                             f"no new owned terminal for {slot}")
        session, = listing - other_ids
        control = self.client.terminal_tab(slot, session, selected=True)
        if control["id"] in {tab["control"] for tab in self.tabs.values()}:
            raise ValueError("two sessions resolved to the same terminal tab")
        receipt = self.project / f".{slot}.json"
        if receipt.exists():
            raise ValueError("the fixture already has this child's receipt")
        if os.name == "nt":
            command = "python -I"
        else:
            command = "exec python3 -I"
        self.focused_input(f"{command} terminal_tab_child.py {slot}")
        pid = self.receipt(slot)
        if pid in {tab["pid"] for tab in self.tabs.values()}:
            raise ValueError("two tabs reported the same child")
        exited = self.cleanup.enter_context(watch_process(pid))
        if exited():
            raise ValueError("the new terminal child exited before it could be observed")
        self.tabs[slot] = {"control": control["id"], "session": session, "pid": pid, "exited": exited}
        return self.identity(slot)

    def identity(self, slot):
        return {field: value for field, value in self.tabs[slot].items() if field != "exited"}

    def control(self, slot, selected=False):
        tab = self.tabs[slot]
        control = self.client.terminal_tab(slot, tab["session"], selected=selected)
        if control["id"] != tab["control"]:
            raise ValueError(f"the original {slot} tab is no longer bound")
        return control

    def switch(self, slot):
        self.client.click_target(self.control(slot)["select"])
        self.paint(slot, self.directory / f"paint-return-{slot}.png")
        self.control(slot, selected=True)

    def require_strip(self, expected, selected, phase):
        strip = self.client.terminal_tab_strip(self.tabs["first"]["control"])
        tabs = [{"id": self.tabs[slot]["control"], "selected": slot == selected, "usable": True}
                for slot in expected]
        if not strip or strip["tabs"] != tabs:
            raise ValueError(f"{phase}: expected the original terminal strip with {tabs}, observed {strip}")
        return strip

    def close_second(self):
        first, second = self.tabs["first"], self.tabs["second"]
        self.switch("first")
        self.switch("second")
        if self.sessions() != {first["session"], second["session"]} or first["exited"]() or second["exited"]():
            raise ValueError("the original two fixture terminals must both be running before Close")
        before = self.require_strip(("first", "second"), "second", "before Close")
        close = self.control("second", selected=True)["close"]
        self.client.click_target(close)
        eventually(self.sessions, lambda ids: ids == {first["session"]}, "Close did not retire only the second session")
        eventually(second["exited"], bool, "the second PTY child did not exit")
        self.paint("first", self.directory / "paint-after-close.png")
        self.control("first", selected=True)
        if (self.project / ".survivor.json").exists():
            raise ValueError("the fixture has a stale survivor receipt")
        self.focused_input(CHALLENGE)
        if self.receipt("survivor") != first["pid"] or first["exited"]():
            raise ValueError("the original first PTY child did not reply")
        if self.sessions() != {first["session"]}:
            raise ValueError("the terminal service did not retain the original first session")
        after = self.require_strip(("first",), "first", "after Close")
        return {"first": self.identity("first"), "second": self.identity("second"),
                "switched": ["first", "second"], "exited": second["pid"], "replied": first["pid"],
                "stripBefore": before, "stripAfter": after}
