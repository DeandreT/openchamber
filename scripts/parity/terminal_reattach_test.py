"""Refusal controls for the paired terminal reattachment case."""

from contextlib import ExitStack, nullcontext
from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import png
import runner
from terminal_reattach import TerminalReattach, painted_text
from terminal_scrollback_child import INK
from terminal_tab_child import MARKERS


class TerminalReattachTest(unittest.TestCase):
    def test_public_case_requires_a_normal_close_and_exactly_one_relaunch(self):
        definitions = json.loads(runner.SCENARIOS.read_bytes())
        features = json.loads(runner.INVENTORY.read_bytes())["features"]
        self.assertEqual(runner.check_contracts(definitions["scenarios"], features, definitions["targets"]), [])
        case = next(scenario for scenario in definitions["scenarios"] if scenario["id"] == "terminal.reattach")
        for replacement in ([], [{"key": "ctrl+j"}], [{"restart": {"after": "signal"}}],
                            [{"restart": {"after": "exit"}}, {"restart": {"after": "exit"}}]):
            with self.subTest(replacement=replacement):
                changed = deepcopy(case)
                index = next(i for i, step in enumerate(changed["steps"]) if "restart" in step)
                changed["steps"][index:index + 1] = replacement
                self.assertTrue(runner.scenario_steps.check_scenario(changed))

    def test_different_process_and_service_id_and_fresh_reply_are_all_required(self):
        for change in ("none", "still open", "signal", "same app", "other terminal", "dead child",
                       "wrong child", "wrong challenge", "stale reply", "no new paint"):
            with self.subTest(change=change), TemporaryDirectory() as directory, ExitStack() as cleanup:
                client = Mock()
                watch = cleanup.enter_context(patch("terminal_reattach.watch_process", side_effect=[
                    nullcontext(lambda: change != "still open"), nullcontext(lambda: False),
                ]))
                cleanup.enter_context(patch("terminal_reattach.secrets.token_hex", return_value="ab12cd34"))
                check = TerminalReattach(client, "native", Path(directory), "terminal-surface", 1, cleanup, 100)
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
                record = {"closed": {"exitCode": -15 if change == "signal" else 0},
                          "launch": {"pid": 100 if change == "same app" else 101}}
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
