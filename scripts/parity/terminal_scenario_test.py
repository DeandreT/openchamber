"""Runner controls for terminal.input-output-resize. No desktop qualification."""

import argparse
import contextlib
import copy
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import native_terminal
import png
import runner
import steps


CASE = "terminal.input-output-resize"
FEATURE = "browser-terminal.terminal"
CAPTURES = ("running-terminal", "shorter-terminal", "restored-terminal")


class TerminalScenarioTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        document = json.loads(runner.SCENARIOS.read_text(encoding="utf-8"))
        self.case = next(case for case in document["scenarios"] if case["id"] == CASE)
        self.targets = document["targets"]
        self.features = json.loads(runner.INVENTORY.read_text(encoding="utf-8"))["features"]

    def checkpoints(self, cols=80):
        """Small comparator inputs. The dimension tests use the PTY and copy readings."""
        image = self.root / "grid.png"
        png.write(image, png.Image(4, 4, bytearray([25, 25, 25, 255]) * 16))
        points = {}
        previous = None
        for phase, capture, label, rows in zip(steps.TERMINAL_PHASES, CAPTURES,
                                                ("red", "redblue", "redbluegold"), (24, 18, 24), strict=True):
            word = f"PTY{label}R{rows}C{cols}"
            wait = {"condition": {"terminalInputResize": phase}, "met": True,
                    "observed": {"size": [rows, cols], "pty": word, "copied": word, "retained": previous}}
            points[capture] = {"image": str(image), "rows": [], "targets": {"terminal-grid": [0, 0, 4, 4]},
                               "settled": True, "waits": [wait]}
            previous = word
        return points

    def compare(self, electron, native):
        # run_client normally creates this before the comparator writes its images.
        (self.root / CASE).mkdir(exist_ok=True)
        report = {"scenarios": {}}
        with patch.object(runner, "run_client", side_effect=[{"checkpoints": electron}, {"checkpoints": native}]), \
             contextlib.redirect_stdout(io.StringIO()):
            code = runner.run_scenarios([self.case], {CASE}, self.root, report, argparse.Namespace(tolerance=0, scale=1))
        status = report["scenarios"][CASE]["status"]
        self.assertEqual(code, int(status != "passed"))
        return status

    def test_selection_reaches_both_clients_without_granting_unrun_credit(self):
        (self.root / "seed").mkdir()
        args = argparse.Namespace(root=self.root, output=self.root / "out", scenarios=CASE)
        ids = {key: runner.artifact_identity(path) for key, path in (
            ("scenarios", runner.SCENARIOS), ("inventory", runner.INVENTORY))}
        with patch.object(runner, "input_identities", return_value=ids), \
             patch.object(runner.native_adapter, "accessibility_enabled", return_value=False), \
             patch.object(runner.native_adapter, "set_accessibility"), \
             patch.object(runner, "run_client", return_value={"error": "desktop not run"}) as dispatch, \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(runner.run(args), 1)
        self.assertEqual([(call.args[0], call.args[1]["id"]) for call in dispatch.call_args_list],
                         [("electron", CASE), ("native", CASE)])
        report = json.loads((args.output / "report.json").read_text())
        self.assertEqual(report["scenarios"][CASE]["status"], "blocked")
        feature = next(item for item in self.features if item["id"] == FEATURE)
        missing = {"behaviors": feature["requiredBehaviors"], "states": feature["states"]}
        self.assertEqual(report["inventory"]["missingRequirements"][FEATURE], missing)
        unrun = runner.inventory_coverage(self.features, {}, [self.case])
        self.assertEqual(unrun["byFeature"][FEATURE], "not run")
        self.assertEqual(unrun["missingRequirements"][FEATURE], missing)
        passed = runner.inventory_coverage(self.features, {CASE: {"status": "passed"}}, [self.case])
        self.assertEqual(passed["byFeature"][FEATURE], "incomplete")
        self.assertEqual(passed["missingRequirements"][FEATURE], {
            "behaviors": [b for b in missing["behaviors"] if b != "resize"],
            "states": [s for s in missing["states"] if s not in ("running", "resized")],
        })

    def test_second_fixture_has_the_same_commands_and_no_first_shell_receipt(self):
        for kind in ("electron", "native"):
            state = self.root / kind
            settings = state / "oc-data/settings.json"
            settings.parent.mkdir(parents=True)
            settings.write_text("{}")
            project = runner.prepare_fixture(self.root, self.case["fixture"], state, CASE)
            self.assertEqual(list(project.iterdir()), [project / "terminal-size.sh"])
            self.assertEqual((project / "terminal-size.sh").read_bytes(), Path(__file__).with_name("terminal-size.sh").read_bytes())
            self.assertEqual(json.loads(settings.read_text())["lastDirectory"], str(project))
            (project / ".terminal-word").write_text("stale")

    def test_every_phase_requires_its_own_grid_capture_in_order(self):
        self.assertEqual(steps.check_scenario(self.case), [])
        for predicate in (lambda step: step.get("terminalInputResize") == "shorter",
                          lambda step: step.get("capture") == "running-terminal"):
            damaged = [step for step in self.case["steps"] if not predicate(step)]
            self.assertTrue(steps.check_scenario({**self.case, "steps": damaged}))
        self.assertTrue(steps.check_scenario({**self.case, "steps": self.case["steps"][::-1]}))
        missing_target = {**self.targets, "terminal-grid": {"native": "terminal-surface"}}
        self.assertTrue(steps.check_step({"terminalInputResize": "restored"}, missing_target))

    def test_grid_copy_failure_stops_before_further_input(self):
        def wrong_copy(send, timeout_ms):
            send()
            return "sample red"

        for kind in ("electron", "native"):
            (self.root / ".terminal-word").unlink(missing_ok=True)
            client, clipboard = Mock(), Mock()
            client.type_terminal_line.side_effect = lambda _: (self.root / ".terminal-word").write_text("PTYredR24C80\n")
            clipboard.copy.side_effect = wrong_copy
            context = runner.StepContext({"fixture": str(self.root)}, clipboard=clipboard)
            with self.subTest(kind=kind), patch.object(runner, "settle", return_value=True), \
                 self.assertRaisesRegex(ValueError, "copied 'sample red'"):
                runner.perform(client, kind, [{"terminalInputResize": "initial"}, {"capture": "must-not-exist"}],
                               self.targets, self.root, argparse.Namespace(height=800), context)
            client.select_terminal_word.assert_called_once_with(self.targets["terminal-grid"][kind])
            client.key.assert_called_once_with("ctrl+shift+c")
            client.type_terminal_line.assert_called_once_with(". ./terminal-size.sh && sample red")
            client.screenshot.assert_not_called()

    def test_retained_copy_is_required_before_the_next_word(self):
        client, clipboard = Mock(), Mock()
        clipboard.copy.side_effect = TimeoutError("no new clipboard owner")
        with patch.object(runner, "settle", return_value=True), self.assertRaisesRegex(TimeoutError, "no new clipboard"):
            native_terminal.terminal_resize_sample(client, "terminal-surface", clipboard, self.root, "shorter", 800,
                                                  [{"size": [24, 80], "copied": "PTYredR24C80"}])
        client.resize_height.assert_called_once_with(600)
        client.type_terminal_line.assert_not_called()

    def test_opening_requires_a_single_running_terminal_owned_by_the_fixture(self):
        context = runner.StepContext({"fixture": str(self.root), "fixtureId": "path_fixture"})
        start = next(i for i, step in enumerate(self.case["steps"]) if step.get("clickTarget") == "terminal-grid")
        prelude = copy.deepcopy(self.case["steps"][:start + 1])
        for step in prelude:
            if "expect" in step:
                step["expect"]["timeout"] = 0
        session = {"cwd": str(self.root), "status": "running"}
        for kind in ("electron", "native"):
            for sessions in ([], [{**session, "cwd": "/other"}], [{**session, "status": "exited"}], [session, session]):
                client = Mock()
                client.api_get.side_effect = [{"status": 200, "body": {"sessions": items}} for items in ([], sessions)]
                with self.subTest(kind=kind, sessions=sessions), patch.object(runner, "settle", return_value=True), \
                     self.assertRaisesRegex(TimeoutError, "expectation not met"):
                    runner.perform(client, kind, prelude, self.targets, self.root, argparse.Namespace(), context)
                self.assertEqual([call.args[0] for call in client.key.call_args_list], ["ctrl+n", "ctrl+j"])
                if kind == "native":
                    path = ["choose-project", f"project-option:{self.root}"]
                else:
                    path = [{"selector": ".chat-input-column button[aria-haspopup='dialog']"},
                            {"selector": "[role='option'][data-value='path_fixture']"}]
                self.assertEqual([call.args[0] for call in client.click_target.call_args_list], path)

    def test_missing_receipt_never_advances_to_copy(self):
        client = Mock()
        with patch("native_terminal.time.monotonic", side_effect=[0, 100]), self.assertRaisesRegex(TimeoutError, "no new PTY"):
            native_terminal.terminal_resize_sample(client, "terminal-surface", Mock(), self.root, "initial", 800, [])
        client.select_terminal_word.assert_not_called()

    def test_pixels_and_success_flags_cannot_replace_checkpoint_readings(self):
        reference = self.checkpoints()
        self.assertEqual(self.compare(reference, copy.deepcopy(reference)), "passed")
        self.assertEqual(self.compare({}, reference), "blocked")
        self.assertEqual(self.compare(reference, {}), "failed")
        self.assertEqual(self.compare(reference, self.checkpoints(cols=79)), "failed")
        for name in CAPTURES:
            missing = {key: value for key, value in reference.items() if key != name}
            self.assertEqual(self.compare(missing, reference), "blocked")
            self.assertEqual(self.compare(reference, missing), "failed")
        for changes in ({"waits": []}, {"waits": [{"condition": {"terminalInputResize": "initial"}, "met": True}]},
                        {"targets": {"terminal-grid": None}}):
            damaged = copy.deepcopy(reference)
            damaged[CAPTURES[0]].update(changes)
            self.assertEqual(self.compare(reference, damaged), "failed")

    def test_wrong_input_grid_or_resize_is_rejected_even_when_both_clients_agree(self):
        for name, change in (
            (CAPTURES[0], {"pty": "sample red"}), (CAPTURES[0], {"copied": None}),
            (CAPTURES[1], {"copied": "PTYredR24C80"}), (CAPTURES[1], {"retained": ""}),
            (CAPTURES[1], {"pty": "PTYblueR18C80", "copied": "PTYblueR18C80"}),
            (CAPTURES[1], {"pty": "PTYredblueR24C80", "copied": "PTYredblueR24C80", "size": [24, 80]}),
            (CAPTURES[1], {"pty": "PTYredblueR18C79", "copied": "PTYredblueR18C79", "size": [18, 79]}),
            (CAPTURES[2], {"pty": "PTYredbluegoldR23C80", "copied": "PTYredbluegoldR23C80", "size": [23, 80]}),
        ):
            damaged = self.checkpoints()
            damaged[name]["waits"][0]["observed"].update(change)
            with self.subTest(capture=name, change=change):
                self.assertEqual(self.compare(damaged, copy.deepcopy(damaged)), "blocked")

    def test_unmeasured_grid_fails_only_its_case(self):
        reference = self.checkpoints()
        for box in ([0, 0, None, 10], [0, 0, 10, 0], [float("nan"), 0, 10, 10]):
            candidate = copy.deepcopy(reference)
            candidate["restored-terminal"]["targets"]["terminal-grid"] = box
            with self.subTest(box=box):
                self.assertEqual(self.compare(reference, candidate), "failed")


if __name__ == "__main__":
    unittest.main()
