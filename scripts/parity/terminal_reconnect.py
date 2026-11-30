"""Prove that the open client resumes its original terminal after a socket cut."""

import secrets

from terminal_reattach import TerminalFixture
from terminal_tabs import eventually, fixture_terminal_ids


class TerminalReconnect(TerminalFixture):
    def before(self, path, proxy):
        self.proxy = proxy
        self.gap = self.project / ".terminal-stream-gap"
        if self.gap.exists():
            raise ValueError("a stale terminal stream challenge cannot count")
        boxes, observed = super().before(path, "--reconnect")
        self.original_socket = eventually(
            lambda: proxy.attachment(self.session), bool, "no established original terminal snapshot",
        )
        self.require_live_terminal()
        return boxes, {**observed, "stream": self.original_socket, "snapshotSession": self.session}

    def require_live_terminal(self):
        self.server.require_original()
        sessions = fixture_terminal_ids(self.server.read("/api/terminal/sessions"), self.project)
        self.server.require_original()
        if sessions != {self.session} or self.child_exited() or self.app_exited():
            raise ValueError("the original open client, terminal and child must stay alive")

    def after(self, path, restarts):
        sockets, refused = self.proxy.socket_state()
        if restarts or sockets != (self.original_socket,):
            raise ValueError("the original client and terminal stream are required before the cut")
        self.require_live_terminal()
        if self.proxy.sever(self.original_socket, self.session) != 1:
            raise ValueError("did not cut the attached fixture terminal stream")
        _, refused_after = eventually(
            self.proxy.socket_state, lambda state: state[0] == () and state[1] > refused,
            "no disconnected terminal and refused retry", timeout=25,
        )
        self.require_live_terminal()
        # Only the original child sees this challenge while the gate is held.
        # The new snapshot must reach the client and its new marker must paint
        # before we send the interactive challenge.
        gap_challenge = secrets.token_hex(4)
        with self.gap.open("x", encoding="ascii") as stream:
            stream.write(gap_challenge)
        if self.receipt("second") != {"pid": self.child_pid, "challenge": gap_challenge}:
            raise ValueError("the original child did not produce output during the cut")
        if self.proxy.socket_state()[0]:
            raise ValueError("the terminal tunnel opened while the gate was held")
        self.proxy.release()
        recovered = eventually(
            lambda: self.proxy.attachment(self.session), lambda number: number is not None and number > self.original_socket,
            "no established replacement snapshot for the original terminal",
        )
        self.paint(path, "second")
        if self.proxy.attachment(self.session) != recovered:
            raise ValueError("the new attachment changed before the interactive challenge")
        self.require_live_terminal()
        boxes, challenge = self.reply(path)
        self.require_live_terminal()
        if self.proxy.attachment(self.session) != recovered:
            raise ValueError("the terminal stream changed while painting its fresh reply")
        return boxes, {
            "session": self.session, "childPid": self.child_pid, "appPid": self.app_pid,
            "fixtureServerPid": self.server.pid, "refusedRetries": refused_after - refused,
            "activeStreamsDuringCut": 0, "stream": recovered, "snapshotSession": self.session, "gapChallenge": gap_challenge,
            "challenge": challenge,
        }
