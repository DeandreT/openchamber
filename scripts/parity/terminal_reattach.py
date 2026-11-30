"""Verify that a normal desktop exit and relaunch reattaches a live terminal."""

import json
import os
import secrets
import urllib.request

import png
from terminal_scrollback import pixel_grid
from terminal_scrollback_child import INK
from terminal_tab_child import MARKERS
from terminal_tabs import eventually, fixture_terminal_ids, fixture_terminal_sessions, painted_marker, watch_process


class FixtureListener:
    """Bind the foreground CLI's private PID record to the answering service."""

    def __init__(self, wrapper, url, pid_file, cleanup):
        self.wrapper = wrapper
        self.url = url
        self.pid = int(pid_file.read_text(encoding="ascii"))
        if self.pid <= 0 or self.pid == wrapper.pid:
            raise ValueError("the fixture PID record must name the listener, not its wrapper")
        self.exited = cleanup.enter_context(watch_process(self.pid))
        self.direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.started_at = self.read("/api/system/info").get("startedAt")
        if not isinstance(self.started_at, str) or not self.started_at:
            raise ValueError("the fixture listener did not report its start identity")
        self.require_original()

    def read(self, route):
        with self.direct.open(self.url + route, timeout=5) as response:
            if response.status != 200:
                raise RuntimeError("the isolated service did not answer with a fresh response")
            return json.load(response)

    def require_original(self):
        if self.wrapper.poll() is not None or self.exited():
            raise ValueError("the original fixture wrapper or listener exited")
        info = self.read("/api/system/info")
        if (info.get("pid") != self.pid or info.get("startedAt") != self.started_at
                or self.wrapper.poll() is not None or self.exited()):
            raise ValueError("the original fixture listener no longer owns the terminal API")


def painted_text(image, box, scale, marker=None):
    """Measure prompt ink, or ink on the fixture's colored row."""
    grid = pixel_grid(image, box, scale)
    if grid is None:
        return False
    x, y, width, height = grid
    background = image.pixel(x, y)[:3]
    accent = MARKERS[marker][0] if marker else None
    for row in range(y, y + min(height, round(90 * scale))):
        pixels = [image.pixel(col, row)[:3] for col in range(x, x + min(width, round(185 * scale)))]
        if marker:
            if accent in pixels and pixels.count(INK) >= 5:
                return True
        elif sum(max(abs(a - b) for a, b in zip(pixel, background)) > 60 for pixel in pixels) > 14 * scale:
            return True
    return False


class TerminalFixture:
    def __init__(self, client, kind, project, grid, scale, cleanup, app_pid, fixture_server):
        if type(app_pid) is not int or app_pid <= 0:
            raise ValueError("the launcher did not identify the original desktop process")
        if fixture_server is None:
            raise ValueError("the terminal proof needs its original isolated server")
        self.client = client
        self.kind = kind
        self.project = project
        self.grid = grid
        self.scale = scale
        self.cleanup = cleanup
        self.app_pid = app_pid
        self.app_exited = cleanup.enter_context(watch_process(app_pid))
        self.server = fixture_server

    def sessions(self):
        return fixture_terminal_sessions(self.client, self.project)

    def show(self):
        box = self.client.targets({"terminal-tab-grid": self.grid})["terminal-tab-grid"]
        if not box or min(box[2:]) <= 0:
            self.client.key("ctrl+j")

    def paint(self, path, marker=None):
        def sample():
            boxes = self.client.targets({"terminal-tab-grid": self.grid})
            box = boxes["terminal-tab-grid"]
            if not box or min(box[2:]) <= 0:
                return None
            self.client.screenshot(path)
            image = png.read(path)
            if marker and painted_marker(image, box, self.scale) != marker:
                return None
            return boxes if painted_text(image, box, self.scale, marker) else None

        return eventually(sample, bool, f"no visible terminal {'prompt' if marker is None else marker}")

    def focus(self):
        focused = ({"expression": "document.activeElement?.matches('[data-terminal-owner=\"main\"] textarea.oc-terminal-input')"}
                   if self.kind == "electron" else {"focused": "terminal-surface"})
        self.client.click_target(self.grid)
        if not self.client.wait_for(focused, 8):
            raise RuntimeError("the fixture terminal did not get focus")

    def receipt(self, marker):
        path = self.project / f".reattach-{marker}.json"
        return eventually(lambda: json.loads(path.read_bytes()) if path.is_file() else None,
                          bool, f"no {marker} receipt from the terminal child")

    def require_original(self):
        if self.sessions() != {self.session} or self.child_exited():
            raise ValueError("the original terminal session and child did not survive")

    def before(self, path, option="", *, program="terminal_reattach_child.py"):
        if self.app_exited() or any(self.project.glob(".reattach-*.json")):
            raise ValueError("expected a fresh fixture and live original client")
        self.show()
        self.session, = eventually(self.sessions, lambda ids: len(ids) == 1, "expected one new fixture terminal")
        self.paint(path)
        self.focus()
        python = "python -B -E -s" if os.name == "nt" else "exec python3 -B -E -s"
        command = f"{python} {program}"
        self.client.type_terminal_line(f"{command} {option}" if option else command)
        receipt = self.receipt("first")
        self.child_pid = receipt["pid"]
        if type(self.child_pid) is not int or self.child_pid <= 0 or receipt["challenge"] is not None:
            raise ValueError("the starting receipt must identify the fixture child")
        self.child_exited = self.cleanup.enter_context(watch_process(self.child_pid))
        boxes = self.paint(path, "first")
        self.require_original()
        return boxes, {"session": self.session, "childPid": self.child_pid, "appPid": self.app_pid}

    def reply(self, path):
        if (self.project / ".reattach-survivor.json").exists():
            raise ValueError("a stale terminal response cannot count")
        self.focus()
        challenge = secrets.token_hex(4)
        self.client.type_terminal_line(challenge)
        if self.receipt("survivor") != {"pid": self.child_pid, "challenge": challenge}:
            raise ValueError("the original child did not answer the fresh challenge")
        return self.paint(path, "survivor"), challenge


class TerminalReattach(TerminalFixture):
    boundary = None

    def between_clients(self, closed):
        if closed.get("exitCode") != 0 or closed.get("signal") is not None or not self.app_exited():
            raise ValueError("the original desktop did not exit normally")
        self.server.require_original()
        sessions = fixture_terminal_ids(self.server.read("/api/terminal/sessions"), self.project)
        self.server.require_original()
        if sessions != {self.session} or self.child_exited():
            raise ValueError("the original terminal session and child did not survive client exit")
        self.boundary = {"session": self.session, "childPid": self.child_pid, "appPid": self.app_pid,
                         "fixtureServerPid": self.server.pid, "fixtureServerStartedAt": self.server.started_at}

    def after(self, path, restarts):
        if len(restarts) != 1 or self.boundary is None:
            raise ValueError("the original terminal was not verified between clients")
        app_pid = restarts[0]["launch"]["pid"]
        if type(app_pid) is not int or app_pid <= 0 or app_pid == self.app_pid:
            raise ValueError("the restarted desktop must have a new process identity")
        app_exited = self.cleanup.enter_context(watch_process(app_pid))
        self.require_original()
        self.show()
        # History establishes readiness on the new viewport. Only the reply
        # to the challenge after this point can establish fresh input/output.
        self.paint(path, "first")
        boxes, challenge = self.reply(path)
        self.require_original()
        if app_exited():
            raise ValueError("the relaunched desktop no longer owns the visible response")
        return boxes, {"session": self.session, "childPid": self.child_pid, "appPid": app_pid, "challenge": challenge}
