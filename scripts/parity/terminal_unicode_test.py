from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import os
from pathlib import Path
from queue import Empty, Queue
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import runner
import terminal_unicode_child as child
from terminal_reattach import TerminalFixture
from terminal_unicode import TerminalUnicode
from terminal_unicode_child import COMMITTED, DIRECT


def definition():
    definitions = json.loads(runner.SCENARIOS.read_bytes())
    return next(item for item in definitions["scenarios"] if item["id"] == "terminal.unicode-input")


class TerminalUnicodeTest(unittest.TestCase):
    def test_definition_requires_two_actual_captures_of_one_client(self):
        case = definition()
        self.assertEqual(runner.scenario_steps.check_scenario(case), [])
        direct, commit = case["steps"][-2:]
        for steps in (
            [commit, direct],
            [direct, {"settle": 0, "terminalUnicode": "composition"}],
            [direct, {**commit, "capture": direct["capture"]}],
            [direct, {"paste": COMMITTED}, commit],
            [direct, {"restart": {}}, commit],
        ):
            with self.subTest(steps=steps):
                mutated = deepcopy(case)
                mutated["steps"][-2:] = steps
                self.assertTrue(runner.scenario_steps.check_scenario(mutated))

    def test_electron_translated_key_is_a_keypress(self):
        events = runner.scenario_steps.dom_key_events(runner.scenario_steps.parse_key("eacute"))
        self.assertEqual([event["type"] for event in events], ["keyDown", "keyUp"])
        self.assertEqual(events[0]["key"], DIRECT)
        self.assertEqual(events[0]["text"], DIRECT)
        self.assertNotIn("text", events[1])

    def test_paired_proof_waits_for_preedit_and_rejects_leaks_duplicates_or_replacement(self):
        for kind in ("electron", "native"):
            for failure in (None, "preedit", "duplicate", "child", "not composing"):
                with self.subTest(kind=kind, failure=failure), TemporaryDirectory() as temp:
                    proof = TerminalUnicode.__new__(TerminalUnicode)
                    proof.project, proof.kind = Path(temp), kind
                    proof.child_pid, proof.session, proof.app_pid = 101, "original", 100
                    proof.client = Mock()
                    proof.focus = Mock()
                    proof.paint = Mock(return_value={})
                    proof.require_live = Mock()
                    proof.client.wait_for.return_value = failure != "not composing"
                    if failure == "not composing":
                        proof.client.ibus.wait_preedit.side_effect = TimeoutError("no preedit")

                    def receipt(stage, text, pid=101):
                        file = proof.project / f".unicode-{stage}.json"
                        file.write_text(json.dumps({"pid": pid, "inputHex": text.encode().hex()}))

                    receipt("preedit", "nihao" if failure == "preedit" else "")

                    def commit(_, candidate):
                        self.assertTrue((proof.project / ".unicode-sample-preedit").is_file())
                        self.assertEqual(candidate, COMMITTED)
                        receipt("committed-text", COMMITTED, 102 if failure == "child" else 101)

                    def return_key(key):
                        if key == "Return":
                            if proof.paint.called:
                                receipt("complete", COMMITTED + "\r" + marker + "\r")
                            else:
                                text = COMMITTED * (2 if failure == "duplicate" else 1) + "\r"
                                receipt("commit", text)

                    proof.client.commit_composition.side_effect = commit
                    proof.client.key.side_effect = return_key
                    marker = "1a2b3c4d"
                    if failure is None:
                        with patch("terminal_unicode.secrets.token_hex", return_value=marker):
                            _, result = proof.composition(Path(temp) / "capture.png")
                        self.assertEqual(result["preeditHex"], "")
                        self.assertEqual(result["commitHex"], COMMITTED.encode().hex())
                        self.assertEqual(result["throughMarkerHex"], (COMMITTED + "\r" + marker + "\r").encode().hex())
                        proof.paint.assert_called_once()
                    else:
                        with self.assertRaises((ValueError, TimeoutError)):
                            proof.composition(Path(temp) / "capture.png")
                        proof.paint.assert_not_called()
                        if failure in ("preedit", "not composing"):
                            proof.client.commit_composition.assert_not_called()

    def test_public_captures_verify_child_receipt_through_post_paint_marker(self):
        for split, extra, bad_key in (
            (False, b"", False), (True, b"", False), (True, COMMITTED.encode(), False),
            (True, b"\r", False), (True, b"", True),
        ):
            with self.subTest(split=split, extra=extra, bad_key=bad_key), TemporaryDirectory() as directory:
                self.check_public_capture(Path(directory), split, extra, bad_key)

    def check_public_capture(self, directory, split, extra, bad_key):
        # Only the transport and viewport are simulated. The public capture
        # steps, the child reader and the receipts on disk run unmodified.
        pending = Queue()
        stop = Event()
        pid = os.getpid()
        replies = {name: Event() for name in ("second", "survivor")}
        marker = "1a2b3c4d"
        client = Mock(spec=["key", "rows", "wait_for", "compose", "commit_composition"])
        client.rows.return_value = []
        client.wait_for.return_value = True
        client.commit_composition.side_effect = lambda *_: pending.put(COMMITTED.encode())
        returns = 0

        def key(value):
            nonlocal returns
            if value == "eacute":
                if split:
                    pending.put(b"\xc3")
                    pending.put(b"\xa8\r" if bad_key else b"\xa9\r")
                else:
                    pending.put(DIRECT.encode())
            elif value == "Return":
                returns += 1
                if not (returns == 1 and split):
                    pending.put(b"\r")
            else:
                self.assertTrue(replies["survivor"].is_set())
                pending.put(value.encode())

        def read():
            if stop.is_set():
                raise RuntimeError("the control ended")
            try:
                return pending.get_nowait()
            except Empty:
                return b""

        def before(proof, *_args, **_kwargs):
            proof.child_pid, proof.session = pid, "original"
            return {}, {"childPid": pid}

        def paint(_proof, _path, reply):
            self.assertTrue(replies[reply].wait(2))
            if reply == "survivor" and extra:
                # Longer than the old quiet window, before the runner keys
                # the fresh marker and within its actual observation boundary.
                stop.wait(0.4)
                pending.put(extra)
            return {}

        client.key.side_effect = key
        captures = definition()["steps"][-2:]
        context = runner.StepContext({"fixture": str(directory)})
        context.client_pid, context.fixture_server = pid, Mock()
        with (patch.object(TerminalFixture, "before", before),
              patch.object(TerminalFixture, "paint", paint),
              patch.object(TerminalFixture, "focus"),
              patch.object(TerminalUnicode, "require_live"),
              patch.object(child, "Path", side_effect=lambda name: directory / name),
              patch.object(child, "paint", side_effect=lambda reply, *_: replies[reply].set()),
              patch.object(runner, "settle", return_value=True),
              patch("terminal_unicode.secrets.token_hex", return_value=marker),
              ThreadPoolExecutor() as pool):
            reading = pool.submit(child.check_input, read)

            def run():
                return runner.perform(client, "electron", captures, {"terminal-tab-grid": {"electron": {}}},
                                      directory, SimpleNamespace(scale=1), context)

            try:
                if bad_key or extra:
                    with self.assertRaisesRegex(ValueError, "direct-key" if bad_key else "complete"):
                        run()
                    self.assertFalse(any(wait["condition"] == {"terminalUnicode": "composition"}
                                         and wait["met"] for wait in context.waits))
                else:
                    checkpoints = run()
                    self.assertEqual(list(checkpoints), ["terminal-direct-key", "terminal-composition-commit"])
                    observed = checkpoints["terminal-composition-commit"]["waits"][-1]["observed"]
                    self.assertEqual(observed["throughMarkerHex"], (COMMITTED + "\r" + marker + "\r").encode().hex())
                if bad_key:
                    with self.assertRaisesRegex(ValueError, "direct-key"):
                        reading.result(timeout=1)
                else:
                    reading.result(timeout=1)
            finally:
                stop.set()
