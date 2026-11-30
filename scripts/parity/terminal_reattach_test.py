"""Refusal controls for the paired terminal reattachment case."""

from contextlib import ExitStack, contextmanager, nullcontext
from copy import deepcopy
from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from electron_adapter import ElectronClient
from native_adapter import NativeClient
import png
import runner
from terminal_reattach import FixtureListener, TerminalReattach, painted_text
from terminal_scrollback_child import INK
from terminal_tab_child import MARKERS


class TerminalReattachTest(unittest.TestCase):
    def test_public_case_requires_a_normal_close_and_exactly_one_relaunch(self):
        definitions = json.loads(runner.SCENARIOS.read_bytes())
        features = json.loads(runner.INVENTORY.read_bytes())["features"]
        self.assertEqual(runner.check_contracts(definitions["scenarios"], features, definitions["targets"]), [])
        case = next(scenario for scenario in definitions["scenarios"] if scenario["id"] == "terminal.reattach")
        self.assertEqual(case["proofs"], {"browser-terminal.terminal": {"states": ["running"]}})
        for replacement in ([], [{"key": "ctrl+j"}], [{"restart": {"after": "signal"}}],
                            [{"restart": {"after": "exit"}}, {"restart": {"after": "exit"}}]):
            with self.subTest(replacement=replacement):
                changed = deepcopy(case)
                index = next(i for i, step in enumerate(changed["steps"]) if "restart" in step)
                changed["steps"][index:index + 1] = replacement
                self.assertTrue(runner.scenario_steps.check_scenario(changed))
        for replacement in ({"settle": 1, "terminalReattach": "after"},
                            {"capture": "", "terminalReattach": "after", "targets": ["terminal-tab-grid"]},
                            {"capture": "reattached-terminal", "terminalReattach": "before", "targets": ["terminal-tab-grid"]},
                            {**case["steps"][-1], "terminalTabMarker": "first"}):
            with self.subTest(replacement=replacement):
                changed = deepcopy(case)
                changed["steps"][-1] = replacement
                self.assertTrue(runner.scenario_steps.check_scenario(changed))
                self.assertTrue(runner.check_contracts([changed], features, definitions["targets"],
                                                       {scenario["id"] for scenario in definitions["scenarios"]}))

    def test_stock_server_readiness_binds_listener_and_holds_it_through_wrapper_shutdown(self):
        for failure in (None, "not listener", "wrong listener", "listener left behind"):
            with self.subTest(failure=failure), TemporaryDirectory() as directory:
                root = Path(directory)
                wrapper = Mock(pid=200, returncode=0)
                wrapper.poll.return_value = None
                events = []
                stopped = False

                def response(value):
                    result = BytesIO(json.dumps(value).encode())
                    result.status = 200
                    return result

                @contextmanager
                def watch(pid):
                    self.assertEqual(pid, 201)
                    events.append("hold original listener")
                    try:
                        yield lambda: stopped and failure != "listener left behind"
                    finally:
                        events.append("release listener handle")

                def stop():
                    nonlocal stopped
                    self.assertEqual(events, ["hold original listener"])
                    events.append("stop original wrapper")
                    stopped = True

                args = SimpleNamespace(dist=Path("bundle"), opencode_binary=Path("engine"))
                with (patch.object(runner.IsolatedServer, "start_wrapper", return_value=wrapper),
                      patch.object(runner.IsolatedServer, "stop_wrapper", side_effect=stop),
                      patch.object(runner.urllib.request, "urlopen", side_effect=lambda *a, **k: response({"isOpenCodeReady": True})),
                      patch("terminal_reattach.watch_process", side_effect=watch),
                      patch.object(runner.urllib.request, "build_opener") as opener):
                    opener.return_value.open.side_effect = lambda *a, **k: response({
                        "pid": 202 if failure == "wrong listener" else 201, "startedAt": "original start",
                    })
                    server = runner.IsolatedServer(root, args, track_listener=True)
                    server.pid_file.parent.mkdir(parents=True)
                    server.pid_file.write_text("200" if failure == "not listener" else "201")
                    if failure in ("not listener", "wrong listener"):
                        with self.assertRaises(ValueError):
                            server.wait_ready(1)
                        wrapper.returncode = 0
                        with patch.object(server, "stop_wrapper"):
                            server.stop()
                        self.assertIsNone(server.listener)
                    else:
                        server.wait_ready(1)
                        self.assertEqual(server.listener.pid, 201)
                        if failure == "listener left behind":
                            with self.assertRaisesRegex(RuntimeError, "original listener"):
                                server.stop()
                        else:
                            server.stop()
                        self.assertEqual(events, ["hold original listener", "stop original wrapper", "release listener handle"])

    def test_stock_runner_reads_between_clients_and_refuses_either_launch(self):
        targets = json.loads(runner.SCENARIOS.read_bytes())["targets"]
        steps = [
            {"capture": "before", "terminalReattach": "before", "targets": ["terminal-tab-grid"]},
            {"clickTarget": "window-close"},
            {"restart": {"after": "exit"}},
            {"capture": "after", "terminalReattach": "after", "targets": ["terminal-tab-grid"]},
        ]
        boxes = {"terminal-tab-grid": [0, 0, 200, 120]}
        for kind in ("electron", "native"):
            for failure in (None, "still open", "bad exit", "missing terminal", "replacement terminal",
                            "wrong project", "exited terminal", "dead child", "listener exited",
                            "listener replaced", "listener replaced after list"):
                with self.subTest(kind=kind, failure=failure), TemporaryDirectory() as directory, ExitStack() as cleanup:
                    events = []
                    original_exit = 1 if failure == "bad exit" else 0
                    closure = {"exitCode": original_exit, "signal": None}

                    def exited():
                        return "waited for exit" in events and failure != "still open"

                    def child_exited():
                        events.append("checked child handle")
                        return failure == "dead child"

                    def begin(check, _):
                        check.session = "original"
                        check.child_pid = 300
                        check.child_exited = child_exited
                        return boxes, {}

                    def launch():
                        events.append("launched")
                        return {"pid": 101}

                    def rpc(command, **_):
                        if command == "waitForExit":
                            events.append("waited for exit")
                            return {"closed": closure}
                        self.assertEqual(command, "launchAfterExit")
                        return {"closed": closure, "launch": launch()}

                    def direct_read(url, timeout):
                        self.assertEqual(timeout, 5)
                        if url.endswith("/api/system/info"):
                            replaced = ("waited for exit" in events and failure == "listener replaced"
                                        or "read original service" in events and failure == "listener replaced after list")
                            payload = {"pid": 201, "startedAt": "replacement" if replaced else "original start"}
                        else:
                            self.assertEqual(url, "http://127.0.0.1:12345/api/terminal/sessions")
                            events.append("read original service")
                            entry = {"sessionId": "replacement" if failure == "replacement terminal" else "original",
                                     "cwd": "elsewhere" if failure == "wrong project" else directory,
                                     "status": "exited" if failure == "exited terminal" else "running",
                                     "mode": "interactive", "purpose": {"type": "terminal"}}
                            payload = {"sessions": [] if failure == "missing terminal" else [entry]}
                        response = BytesIO(json.dumps(payload).encode())
                        response.status = 200
                        return response

                    if kind == "electron":
                        client = ElectronClient(Path("unused"), {}, 1, 1280, 800)
                        client._call = Mock(side_effect=rpc)
                    else:
                        client = NativeClient(Path("unused"), {}, 1, 1280, 800)
                        cleanup.callback(client._selector.close)
                        client.process = Mock(returncode=original_exit)
                        client.process.wait.side_effect = lambda **_: events.append("waited for exit")
                        client.close = Mock()
                        cleanup.enter_context(patch.object(client._selector, "unregister"))
                        client.launch = Mock(side_effect=launch)
                    client.click_target = Mock(side_effect=lambda _: events.append("window close"))
                    client.rows = Mock(return_value=[])
                    client.paint_regions = Mock(return_value={"regions": [], "protectedBoxes": []})
                    client.fault_hits = Mock(return_value=[])
                    client.wait_ready = Mock()
                    if kind == "electron":
                        client.text_boxes = Mock(return_value=[])
                    context = runner.StepContext({"fixture": directory})
                    context.client_pid = 100
                    opener = Mock()
                    opener.open.side_effect = direct_read
                    cleanup.enter_context(patch("terminal_reattach.urllib.request.build_opener", return_value=opener))
                    cleanup.enter_context(patch("terminal_reattach.watch_process", side_effect=[
                        nullcontext(lambda: failure == "listener exited" and "waited for exit" in events),
                        nullcontext(exited),
                    ]))
                    wrapper = Mock(pid=200)
                    wrapper.poll.return_value = None
                    record = Path(directory) / "listener.pid"
                    record.write_text("201")
                    context.fixture_server = FixtureListener(wrapper, "http://127.0.0.1:12345", record, cleanup)
                    cleanup.enter_context(patch.object(TerminalReattach, "before", begin))
                    reply = cleanup.enter_context(patch.object(TerminalReattach, "after", return_value=(boxes, {})))
                    cleanup.enter_context(patch.object(runner, "settle", return_value=True))
                    args = (client, kind, steps, targets, Path(directory), SimpleNamespace(scale=1, timeout=15), context)
                    if failure is None:
                        checkpoints = runner.perform(*args)
                        self.assertIn("after", checkpoints)
                        self.assertEqual(events, ["window close", "waited for exit", "read original service",
                                                  "checked child handle", "launched"])
                        self.assertEqual(context.restarts[0]["terminalBetweenClients"],
                                         {"session": "original", "childPid": 300, "appPid": 100, "fixtureServerPid": 201,
                                          "fixtureServerStartedAt": "original start"})
                    else:
                        with self.assertRaises(ValueError):
                            runner.perform(*args)
                        self.assertEqual(events[:2], ["window close", "waited for exit"])
                        self.assertNotIn("launched", events)
                        self.assertEqual(context.restarts, [])
                        reply.assert_not_called()
                        if failure in ("listener exited", "listener replaced"):
                            self.assertNotIn("read original service", events)
                        if failure == "listener replaced after list":
                            self.assertIn("read original service", events)

    def test_different_process_and_service_id_and_fresh_reply_are_all_required(self):
        for change in ("none", "no boundary", "same app", "other terminal", "dead child",
                       "wrong child", "wrong challenge", "stale reply", "no new paint"):
            with self.subTest(change=change), TemporaryDirectory() as directory, ExitStack() as cleanup:
                client = Mock()
                watch = cleanup.enter_context(patch("terminal_reattach.watch_process", side_effect=[
                    nullcontext(lambda: True), nullcontext(lambda: False),
                ]))
                cleanup.enter_context(patch("terminal_reattach.secrets.token_hex", return_value="ab12cd34"))
                check = TerminalReattach(client, "native", Path(directory), "terminal-surface", 1, cleanup, 100,
                                         Mock())
                if change != "no boundary":
                    check.boundary = {"session": "original"}
                check.session = "original"
                check.child_pid = 300
                check.child_exited = lambda: change == "dead child"
                check.show = Mock()
                check.focus = Mock()
                check.sessions = lambda: {"replacement" if change == "other terminal" else "original"}
                paint = {"terminal-tab-grid": [0, 0, 200, 120]}
                check.paint = Mock(side_effect=[paint, TimeoutError("no new paint") if change == "no new paint" else paint])
                check.receipt = Mock(return_value={
                    "pid": 301 if change == "wrong child" else 300,
                    "challenge": "deadbeef" if change == "wrong challenge" else "ab12cd34",
                })
                record = {"closed": {"exitCode": 0}, "launch": {"pid": 100 if change == "same app" else 101}}
                if change == "stale reply":
                    (check.project / ".reattach-survivor.json").write_text("{}")
                if change == "none":
                    boxes, observed = check.after(Path("checkpoint.png"), [record])
                    self.assertEqual(boxes, paint)
                    self.assertEqual(observed, {"session": "original", "appPid": 101, "childPid": 300,
                                                "challenge": "ab12cd34"})
                    self.assertEqual(watch.call_count, 2)
                else:
                    with self.assertRaises((ValueError, TimeoutError)):
                        check.after(Path("checkpoint.png"), [record])
                if change not in ("none", "wrong child", "wrong challenge", "no new paint"):
                    client.type_terminal_line.assert_not_called()

    def test_paint_requires_ink_in_the_colored_row_inside_the_grid(self):
        width, height = 240, 120
        rgba = bytearray(bytes((14, 12, 11, 255)) * width * height)
        image = png.Image(width, height, rgba)
        box = [8, 10, 200, 100]
        background = bytes((*MARKERS["survivor"][0], 255))
        for row in range(20, 68):
            start = (row * width + 12) * 4
            rgba[start:start + 140 * 4] = background * 140
        self.assertFalse(painted_text(image, box, 1, "survivor"))
        start = (26 * width + 20) * 4
        rgba[start:start + 8 * 4] = bytes((*INK, 255)) * 8
        self.assertTrue(painted_text(image, box, 1, "survivor"))
        self.assertFalse(painted_text(image, [40, 10, 160, 100], 1, "survivor"))
        self.assertFalse(painted_text(image, box, 1, "first"))
        self.assertFalse(painted_text(image, [8, 10, 260, 100], 1, "survivor"))


if __name__ == "__main__":
    unittest.main()
