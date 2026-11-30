"""Verify a direct key and a single composition commit at the PTY child."""

import json
import secrets

from terminal_reattach import TerminalFixture
from terminal_tabs import eventually
from terminal_unicode_child import COMMITTED, DIRECT, SAMPLE_PREEDIT


class TerminalUnicode(TerminalFixture):
    def check_input(self, stage, expected):
        file = self.project / f".unicode-{stage}.json"
        received = eventually(lambda: json.loads(file.read_bytes()) if file.is_file() else None,
                              bool, f"no PTY input receipt for {stage}", timeout=12)
        if received != {"pid": self.child_pid, "inputHex": expected.encode().hex()}:
            raise ValueError(f"the original child did not receive exactly the expected {stage} input: {received}")
        return received["inputHex"]

    def require_live(self):
        self.require_original()
        self.server.require_original()
        if self.app_exited():
            raise ValueError("the original desktop stopped during terminal input")

    def direct(self, path):
        if any(self.project.glob(".unicode-*")):
            raise ValueError("terminal input needs a fresh child receipt")
        _, observed = self.before(path, program="terminal_unicode_child.py")
        self.focus()
        if self.kind == "electron":
            self.client.key("eacute")
        else:
            self.client.type_text(DIRECT)
        key = self.check_input("direct-key", DIRECT)
        self.client.key("Return")
        line = self.check_input("direct", DIRECT + "\r")
        boxes = self.paint(path, "second")
        self.require_live()
        return boxes, {**observed, "keyHex": key, "lineHex": line}

    def composition(self, path):
        self.require_live()
        self.focus()
        if self.kind == "electron":
            self.client.compose("nihao", COMMITTED)
            condition = {"expression": """[...document.querySelectorAll(
                '[data-terminal-owner="main"] .oc-terminal-preedit'
            )].some(node => !node.hidden && getComputedStyle(node).visibility === 'visible'
                            && node.textContent === "你好")"""}
            if not self.client.wait_for(condition, 10):
                raise ValueError("Chromium did not paint terminal preedit")
            mechanism = "Chromium composition protocol"
        else:
            keys = "nihao"
            mark = self.client.ibus.commit_mark()
            self.client.compose(keys)
            self.client.ibus.wait_preedit(mark, keys, COMMITTED)
            if not self.client.wait_for({"focused": "terminal-surface"}, 2):
                raise ValueError("the terminal lost focus during XIM preedit")
            mechanism = "private IBus libpinyin over XIM"
        with (self.project / SAMPLE_PREEDIT).open("x"):
            pass
        preedit = self.check_input("preedit", "")
        self.client.commit_composition("candidate", COMMITTED)
        committed = self.check_input("committed-text", COMMITTED)
        self.client.key("Return")
        line = self.check_input("commit", COMMITTED + "\r")
        boxes = self.paint(path, "survivor")
        marker = secrets.token_hex(4)
        for key in marker:
            self.client.key(key)
        self.client.key("Return")
        through_marker = self.check_input("complete", COMMITTED + "\r" + marker + "\r")
        self.require_live()
        return boxes, {"session": self.session, "childPid": self.child_pid, "appPid": self.app_pid,
                       "mechanism": mechanism, "preeditHex": preedit, "commitHex": committed, "lineHex": line,
                       "completionMarker": marker, "throughMarkerHex": through_marker}
