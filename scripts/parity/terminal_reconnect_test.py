from contextlib import ExitStack
from copy import deepcopy
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import Mock, patch

import runner
from terminal_proxy import TerminalProxy
from terminal_reconnect import TerminalReconnect
from terminal_tabs import eventually


class TerminalReconnectTest(unittest.TestCase):
    def test_contract_requires_distinct_ordered_captures_without_restart(self):
        definitions = json.loads(runner.SCENARIOS.read_bytes())
        case = next(s for s in definitions["scenarios"] if s["id"] == "terminal.reconnect")
        self.assertEqual(runner.scenario_steps.check_scenario(case), [])
        before, after = case["steps"][-2:]
        for tail in (
            [before],
            [after, before],
            [before, {**after, "capture": before["capture"]}],
            [before, {"settle": 1, "terminalReconnect": "after"}],
            [before, {"restart": {}}, after],
            [before, {"fault": {}}, after],
        ):
            with self.subTest(tail=tail):
                changed = deepcopy(case)
                changed["steps"][-2:] = tail
                self.assertTrue(runner.scenario_steps.check_scenario(changed))
        self.assertTrue(runner.scenario_steps.check_step({"settle": 1, "terminalReconnect": "after"}, definitions["targets"]))

    def test_recovery_requires_the_original_client_child_and_a_proved_cut_and_reattach(self):
        for failure in (None, "restart", "no cut", "no drain", "no retry", "dead app", "dead child",
                        "replacement terminal", "replacement child", "stale snapshot", "old stream", "stream replaced"):
            with self.subTest(failure=failure), TemporaryDirectory() as directory:
                project = Path(directory)
                proof = TerminalReconnect.__new__(TerminalReconnect)
                proof.project = project
                proof.gap = project / ".terminal-stream-gap"
                proof.session, proof.app_pid, proof.child_pid, proof.original_socket = "first", 100, 200, 1
                proof.server = Mock(pid=300)
                proof.app_exited = lambda: cut and failure == "dead app"
                proof.child_exited = lambda: cut and failure == "dead child"
                proof.proxy = Mock()
                cut = released = replied = False

                def listing(_):
                    return {"sessions": [{"sessionId": "replacement" if cut and failure == "replacement terminal" else "first",
                                          "cwd": str(project), "status": "running", "mode": "interactive",
                                          "purpose": {"type": "terminal"}}]}

                def sever(stream):
                    nonlocal cut
                    self.assertEqual(stream, 1)
                    if failure == "no cut":
                        return 0
                    cut = True
                    return 1

                def state():
                    if not cut or failure == "no drain":
                        return (1,), 0
                    if not released:
                        return (), int(failure != "no retry")
                    if failure == "old stream":
                        return (1,), 1
                    return ((4,) if replied and failure == "stream replaced" else (3,)), 1

                def release():
                    nonlocal released
                    self.assertTrue(cut and proof.gap.is_file())
                    released = True

                def paint(_, marker):
                    self.assertTrue(released)
                    self.assertEqual(marker, "second")
                    if failure == "stale snapshot":
                        raise TimeoutError("the output during the cut never painted")

                def reply(_):
                    nonlocal replied
                    proof.paint.assert_called_once()
                    replied = True
                    return {"terminal-tab-grid": [0, 0, 100, 100]}, "d15ea5e0"

                proof.server.read.side_effect = listing
                proof.proxy.sever.side_effect = sever
                proof.proxy.socket_state.side_effect = state
                proof.proxy.release.side_effect = release
                proof.paint = Mock(side_effect=paint)
                proof.reply = Mock(side_effect=reply)
                proof.receipt = lambda _: {"pid": 201 if failure == "replacement child" else 200,
                                           "challenge": proof.gap.read_text()}
                with patch("terminal_reconnect.eventually", side_effect=lambda read, ready, msg, **_: eventually(read, ready, msg, timeout=0)):
                    if failure is None:
                        _, observed = proof.after(project / "after.png", [])
                        self.assertEqual((observed["appPid"], observed["childPid"], observed["stream"]), (100, 200, 3))
                        self.assertEqual((observed["activeStreamsDuringCut"], observed["refusedRetries"]), (0, 1))
                    else:
                        with self.assertRaises((TimeoutError, ValueError)):
                            proof.after(project / "after.png", [{}] if failure == "restart" else [])
                        if failure != "stream replaced":
                            proof.reply.assert_not_called()

    def test_proxy_cuts_only_the_terminal_socket_and_relays_events_during_the_cut(self):
        terminal_closed = threading.Event()
        finish_events = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path == "/api/terminal/ws":
                    self.send_response(101)
                    self.send_header("Upgrade", "websocket")
                    self.send_header("Connection", "Upgrade")
                    self.end_headers()
                    try:
                        data = self.connection.recv(1)
                    except ConnectionResetError:
                        data = b""
                    if not data:
                        terminal_closed.set()
                    self.close_connection = True
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.wfile.write(b"2\r\nhi\r\n")
                finish_events.wait(5)
                self.wfile.write(b"0\r\n\r\n")

        with ExitStack() as cleanup:
            upstream = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Handler))
            thread = threading.Thread(target=upstream.serve_forever)
            thread.start()
            cleanup.callback(thread.join, 5)
            cleanup.callback(upstream.shutdown)
            proxy = TerminalProxy(f"http://127.0.0.1:{upstream.server_port}")
            cleanup.callback(proxy.stop)
            cleanup.callback(finish_events.set)

            def attempt():
                connection = http.client.HTTPConnection("127.0.0.1", proxy.server.server_port, timeout=3)
                cleanup.callback(connection.close)
                connection.request("GET", "/api/terminal/ws", headers={"Connection": "Upgrade", "Upgrade": "websocket"})
                return cleanup.enter_context(connection.getresponse())

            original = cleanup.enter_context(socket.create_connection(("127.0.0.1", proxy.server.server_port), timeout=3))
            original.sendall(b"GET /api/terminal/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
            with original.makefile("rb") as reply:
                self.assertIn(b"101", reply.readline())
                while reply.readline() not in (b"\r\n", b""):
                    pass
                self.assertEqual(proxy.socket_state(), ((1,), 0))
                self.assertEqual(proxy.sever(2), 0)
                self.assertEqual(proxy.sever(1), 1)
                self.assertEqual(reply.read(), b"")
            self.assertTrue(terminal_closed.wait(3))
            self.assertEqual(attempt().status, 503)
            events = http.client.HTTPConnection("127.0.0.1", proxy.server.server_port, timeout=3)
            cleanup.callback(events.close)
            events.request("GET", "/api/openchamber/events")
            with events.getresponse() as response:
                self.assertEqual(response.read(2), b"hi")
                self.assertFalse(finish_events.is_set())
                self.assertEqual(proxy.socket_state(), ((), 1))
                finish_events.set()
                self.assertEqual(response.read(), b"")
            proxy.release()
            self.assertEqual(attempt().status, 101)
            self.assertEqual(proxy.socket_state(), ((3,), 1))


if __name__ == "__main__":
    unittest.main()
