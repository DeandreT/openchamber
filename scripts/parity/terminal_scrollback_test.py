"""Controls for the declaration, viewport gate and wheel adapters."""

from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from electron_adapter import ElectronClient
from native_adapter import NativeClient
import png
import runner
from terminal_scrollback import TerminalScrollback, matches_viewport, visible_markers
from terminal_scrollback_child import INK, MARKERS


def frame(*markers, ink=True):
    width, height = 240, 90
    pixels = bytearray(bytes((0, 0, 0, 255)) * width * height)
    for top, name in markers:
        color = bytes((*MARKERS[name][0], 255))
        for row in range(top, top + 14):
            start = (row * width + 12) * 4
            pixels[start:start + 150 * 4] = color * 150
            if ink and top < row < top + 12:
                pixels[start + 8:start + 48] = bytes((*INK, 255)) * 10
    return png.Image(width, height, pixels)


class TerminalScrollbackTest(unittest.TestCase):
    def test_public_case_requires_all_five_viewports_in_order(self):
        definitions = json.loads(runner.SCENARIOS.read_bytes())
        features = json.loads(runner.INVENTORY.read_bytes())["features"]
        self.assertEqual(runner.check_contracts(definitions["scenarios"], features, definitions["targets"]), [])
        case = next(s for s in definitions["scenarios"] if s["id"] == "terminal.vt-scrollback")
        self.assertEqual(case["proofs"], {"browser-terminal.terminal": {
            "behaviors": ["VT output and scrollback"], "states": ["scrolled"],
        }})
        broken = deepcopy(case)
        broken["steps"].pop(-2)
        self.assertTrue(runner.scenario_steps.check_scenario(broken))

    def test_ink_and_expected_marker_must_be_inside_the_grid(self):
        grid = [0, 0, 240, 90]
        for name in MARKERS:
            observed = visible_markers(frame((35, name)), grid, 1)
            self.assertTrue(matches_viewport(observed, name, 1))
        early = frame((3, "early"))
        self.assertFalse(matches_viewport(visible_markers(early, grid, 1), "tail", 1))
        self.assertFalse(matches_viewport(visible_markers(early, [0, 30, 240, 60], 1), "early", 1))
        self.assertFalse(matches_viewport(visible_markers(early, [0, 0, 241, 90], 1), "early", 1))
        self.assertFalse(matches_viewport(visible_markers(frame((35, "early"), ink=False), grid, 1), "early", 1))
        draft_remnant = frame((3, "early"), (40, "draft"))
        self.assertFalse(matches_viewport(visible_markers(draft_remnant, grid, 1), "early", 1))

    def test_scroll_delivers_wheel_to_native_grid_and_refuses_misdirected_pointer(self):
        client = NativeClient(Path("unused"), {}, 1, 1280, 800)
        client._activate = Mock()
        client._find = Mock(return_value=object())
        client._rect = Mock(return_value=[0, 0, 200, 100])
        client._screen_point = Mock(return_value=(400, 300))
        client._pointer = Mock(return_value=(400, 300))
        client._xdotool = Mock()
        for direction, button in (("up", "4"), ("down", "5")):
            client.scroll_terminal("terminal-surface", direction)
            client._find.assert_called_with("terminal-surface")
            self.assertEqual([entry.args for entry in client._xdotool.call_args_list[-2:]], [
                ("mousemove", "400", "300"), ("click", "--repeat", "4", "--delay", "35", button),
            ])
        client._xdotool.reset_mock()
        client._pointer.return_value = (0, 0)
        with self.assertRaisesRegex(RuntimeError, "pointer did not reach"):
            client.scroll_terminal("terminal-surface", "up")
        client._xdotool.assert_called_once_with("mousemove", "400", "300")

    def test_electron_wheel_carries_the_target_and_direction(self):
        client = ElectronClient(Path("unused"), {}, 1, 1280, 800)
        client._call = Mock()
        for direction, delta in (("up", -480), ("down", 480)):
            client.scroll_terminal({"selector": "canvas.grid"}, direction)
            client._call.assert_called_with("terminalWheel", selector="canvas.grid", deltaY=delta)

    def test_a_painted_frame_cannot_pass_with_a_replaced_service_session(self):
        client = Mock()
        check = TerminalScrollback(client, "native", Path("fixture"), "terminal-surface", 1)
        check.session = "original"
        check.sessions = Mock(side_effect=[{"original"}, {"replacement"}])
        client.targets.return_value = {"terminal-grid": [0, 0, 240, 90]}
        client.screenshot.side_effect = lambda path: png.write(path, frame((35, "early")))
        with TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "original fixture terminal"):
                check.capture("history", Path(directory) / "history.png")
        client.scroll_terminal.assert_called_once_with("terminal-surface", "up")


if __name__ == "__main__":
    unittest.main()
