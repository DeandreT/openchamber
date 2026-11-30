"""Controls for the declaration, viewport gate and wheel adapters."""

from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from electron_adapter import ElectronClient
from native_adapter import NativeClient
import png
import runner
from terminal_scrollback import TerminalScrollback, draft_reference, erased_suffix, matches_viewport, visible_markers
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


def overwrite_frame(name, scale, box, row=4):
    x, y, width, height = (round(value * scale) for value in box)
    image_width, image_height = x + width + 10, y + height + 10
    pixels = bytearray(bytes((14, 12, 11, 255)) * image_width * image_height)
    rgb, _, cells = MARKERS[name]
    left, top, columns, rows = (round(value * scale) for value in (4, row, cells * 8, 16))
    for line in range(rows):
        start = ((y + top + line) * image_width + x + left) * 4
        pixels[start:start + columns * 4] = bytes((*rgb, 255)) * columns
        if 2 < line < rows - 2:
            pixels[start + 8:start + 56] = bytes((*INK, 255)) * 12
    return png.Image(image_width, image_height, pixels)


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

    def test_suffix_slot_uses_the_draft_and_requires_full_visible_bounds(self):
        for scale in (1, 1.25, 1.5, 2):
            with self.subTest(scale=scale):
                original_box, box = [20, 10, 340, 44], [10, 15, 340, 44]
                original = overwrite_frame("draft", scale, original_box)
                draft_rect = visible_markers(original, original_box, scale)["draft"]["rect"]
                draft = draft_reference(original, original_box, draft_rect, scale)
                cleared = overwrite_frame("early", scale, box)
                early_rect = visible_markers(cleared, box, scale)["early"]["rect"]
                self.assertIsNotNone(erased_suffix(cleared, box, early_rect, draft, scale))
                shifted = overwrite_frame("early", scale, box, row=7)
                shifted_rect = visible_markers(shifted, box, scale)["early"]["rect"]
                self.assertIsNone(erased_suffix(shifted, box, shifted_rect, draft, scale))
                self.assertIsNone(erased_suffix(cleared, [10, 15, 280, 44], early_rect, draft, scale))
                self.assertIsNone(draft_reference(original, [20, 10, 180, 44], draft_rect, scale))

    def test_runner_overwrite_rejects_residual_glyph_pixels_including_the_suffix_edges(self):
        box = [0, 0, 340, 44]
        draft, clean = (overwrite_frame(name, 1, box) for name in ("draft", "early"))
        client = Mock()
        client.targets.return_value = {"terminal-grid": box}
        client.wait_for.return_value = True
        for residue in (None, (172, 10), (191, 10), (308, 10), (191, 3), (191, 20)):
            with self.subTest(residue=residue), TemporaryDirectory() as directory:
                replacement = png.Image(clean.width, clean.height, clean.rgba.copy())
                if residue is not None:
                    # The old suffix background is gone. One ink pixel remains.
                    column, row = residue
                    offset = (row * replacement.width + column) * 4
                    replacement.rgba[offset:offset + 4] = bytes((*INK, 255))
                frames = iter((draft, replacement))
                client.screenshot.side_effect = lambda path: png.write(path, next(frames))
                check = TerminalScrollback(client, "electron", Path("fixture"), {"selector": "grid"}, 1)
                check.sessions = lambda: {"original"}

                def once(read, ready, problem, timeout=15):
                    result = read()
                    if not ready(result):
                        raise TimeoutError(problem)
                    return result

                with patch("terminal_scrollback.eventually", side_effect=once):
                    check.capture("draft", Path(directory) / "draft.png")
                    if residue is None:
                        _, observed = check.capture("overwrite", Path(directory) / "overwrite.png")
                        self.assertEqual(observed["blankSuffix"], [172, 3, 138, 18])
                    else:
                        with self.assertRaisesRegex(TimeoutError, "original suffix visibly blank"):
                            check.capture("overwrite", Path(directory) / "overwrite.png")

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
