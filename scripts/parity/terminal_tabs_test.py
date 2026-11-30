"""Declaration and attribution checks. The controls do not qualify Linux."""

from contextlib import ExitStack
from copy import deepcopy
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from native_adapter import NativeClient
import png
import runner
from terminal_tab_child import MARKERS
from terminal_tabs import TerminalTabsCheck, painted_marker


class TerminalTabsTest(unittest.TestCase):
    def test_declaration_links_only_the_observed_behavior(self):
        definitions = json.loads(runner.SCENARIOS.read_bytes())
        scenarios = definitions["scenarios"]
        features = json.loads(runner.INVENTORY.read_bytes())["features"]
        self.assertEqual(runner.check_contracts(scenarios, features, definitions["targets"]), [])
        case = next(row for row in scenarios if row["id"] == "terminal.tab-close")
        self.assertEqual(case["proofs"], {"browser-terminal.terminal": {
            "behaviors": ["create select and close terminal"], "states": ["closed"],
        }})
        broken = deepcopy(case)
        next(step for step in broken["steps"] if step.get("terminalTabClose") == "closed")["terminalTabClose"] = "second"
        self.assertTrue(runner.scenario_steps.check_scenario(broken))

    def test_native_close_requires_selected_tab_and_bound_button(self):
        class Node:
            def __init__(self, id_, name, role, parent=None):
                self.id = id_
                self.name = name
                self.role = role
                self.parent = parent
                self.selected = False

            def get_role_name(self):
                return self.role

            def get_accessible_id(self):
                return self.id

            def get_name(self):
                return self.name

            def clear_cache(self):
                pass

            def get_parent(self):
                return self.parent

            def get_state_set(self):
                return SimpleNamespace(contains=lambda _: self.selected)

        first = Node("terminal-tab-4", "Terminal", "page tab")
        second = Node("terminal-tab-6", "Terminal 2", "page tab")
        first_close = Node("terminal-tab-close-4", "Close tab", "push button", first)
        close = Node("terminal-tab-close-6", "Close tab", "push button", second)
        client = NativeClient(Path("unused"), {}, 1, 1280, 800)
        client._walk = lambda: iter((first, second, first_close, close))
        client._rect = lambda _: [0, 0, 20, 20]

        with patch("native_adapter._atspi", return_value=SimpleNamespace(StateType=SimpleNamespace(SELECTED=1))):
            first.selected = True
            self.assertEqual(client.terminal_tab("first", "pty-a", selected=True)["id"], "terminal-tab-4")
            with self.assertRaisesRegex(ValueError, "not bound"):
                client.terminal_tab("second", "pty-b", selected=True)
            first.selected = False
            second.selected = True
            for role in ("push button", "button"):
                with self.subTest(role=role):
                    close.role = role
                    self.assertEqual(client.terminal_tab("second", "pty-b", selected=True), {
                        "id": "terminal-tab-6", "select": "terminal-tab-6", "close": "terminal-tab-close-6",
                    })
            close.role = "toggle button"
            with self.assertRaisesRegex(ValueError, "not bound"):
                client.terminal_tab("second", "pty-b", selected=True)
            close.role = "button"
            close.parent = first
            with self.assertRaisesRegex(ValueError, "not bound"):
                client.terminal_tab("second", "pty-b", selected=True)

    def test_new_session_cannot_reuse_first_tab_before_input(self):
        client = Mock()
        client.terminal_tab.return_value = {"id": "same-tab"}
        with ExitStack() as cleanup:
            check = TerminalTabsCheck(client, "native", Path("fixture"), "terminal-surface", Path("."), 1, cleanup)
            check.tabs["first"] = {"control": "same-tab"}
            check.sessions = lambda: {"one", "two"}
            with self.assertRaisesRegex(ValueError, "same terminal tab"):
                check.start("second", {"one"})
        client.click_target.assert_not_called()
        client.type_terminal_line.assert_not_called()

    def test_closed_refuses_a_lingering_second_tab(self):
        first = {"id": "tab-a", "usable": True, "selected": True}
        second = {"id": "tab-b", "usable": True, "selected": False}
        before = {"tabs": [dict(first, selected=False), dict(second, selected=True)], "rect": [0, 0, 40, 20]}
        after = {"tabs": [first, second], "rect": [0, 0, 40, 20]}
        client = Mock()
        client.terminal_tab_strip.side_effect = [before, after]
        with ExitStack() as cleanup:
            check = TerminalTabsCheck(client, "electron", Path("unused"), {}, Path("."), 1, cleanup)
            check.tabs = {
                "first": {"control": "tab-a", "session": "pty-a", "pid": 11, "exited": lambda: False},
                "second": {"control": "tab-b", "session": "pty-b", "pid": 22, "exited": Mock(side_effect=[False, True])},
            }
            check.sessions = Mock(side_effect=[{"pty-a", "pty-b"}, {"pty-a"}, {"pty-a"}])
            check.control = Mock(return_value={"close": "close-b"})
            check.switch = Mock()
            check.paint = Mock()
            check.focused_input = Mock()
            check.receipt = Mock(return_value=11)
            with self.assertRaisesRegex(ValueError, "after Close"):
                check.close_second()
            check.focused_input.assert_called_once()
            check.receipt.assert_called_once_with("survivor")
        client.click_target.assert_called_once_with("close-b")

    def test_native_strip_reads_unselected_tabs_and_rejects_an_incomplete_read(self):
        roles = SimpleNamespace(PAGE_TAB_LIST=1, PAGE_TAB=2)
        flags = SimpleNamespace(DEFUNCT=1, SHOWING=2, ENABLED=3, SELECTED=4)
        panel = Mock()
        strip = Mock()
        first, second = Mock(), Mock()
        strip.get_parent.return_value = panel
        strip.get_role.return_value = roles.PAGE_TAB_LIST
        strip.get_state_set.return_value = SimpleNamespace(contains={flags.SHOWING}.__contains__)
        for tab, id_, selected in ((first, "tab-a", True), (second, "tab-b", False)):
            tab.get_role.return_value = roles.PAGE_TAB
            tab.get_parent.return_value = strip
            tab.get_accessible_id.return_value = id_
            states = {flags.ENABLED, flags.SELECTED} if selected else {flags.ENABLED}
            tab.get_state_set.return_value = SimpleNamespace(contains=states.__contains__)
        client = NativeClient(Path("unused"), {}, 1, 1280, 800)
        client._find = {"terminal-panel": panel, "tab-a": first}.__getitem__
        client._rect = lambda _: [0, 0, 40, 20]
        strip.get_child_count.return_value = 2
        with patch("native_adapter._atspi", return_value=SimpleNamespace(Role=roles, StateType=flags)):
            strip.get_child_at_index.side_effect = [first, second]
            self.assertEqual(client.terminal_tab_strip("tab-a")["tabs"], [
                {"id": "tab-a", "usable": True, "selected": True},
                {"id": "tab-b", "usable": True, "selected": False},
            ])
            strip.get_child_at_index.side_effect = [first, None]
            with self.assertRaisesRegex(LookupError, "not fully read"):
                client.terminal_tab_strip("tab-a")
            strip.get_parent.return_value = None
            with self.assertRaisesRegex(LookupError, "does not belong"):
                client.terminal_tab_strip("tab-a")

    def test_only_the_real_marker_within_grid_counts(self):
        width, height = 220, 100
        for marker, (rgb, _) in MARKERS.items():
            with self.subTest(marker=marker):
                image = png.Image(width, height, bytearray(bytes((*rgb, 255)) * (width * height)))
                self.assertEqual(painted_marker(image, [0, 0, width, height], 1), marker)
                self.assertIsNone(painted_marker(image, [0, 0, width + 1, height], 1))
        blank = png.Image(width, height, bytearray(width * height * 4))
        self.assertIsNone(painted_marker(blank, [0, 0, width, height], 1))


if __name__ == "__main__":
    unittest.main()
