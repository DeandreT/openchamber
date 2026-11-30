"""Browser driver controls. A Linux desktop pair is separate."""

import argparse
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.request import urlopen

from native_adapter import NativeClient
import native_webview
import png
import runner


CASE = "browser.navigation"
FEATURE = "browser-terminal.browser-previews"


class BrowserScenarioTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        document = json.loads(runner.SCENARIOS.read_bytes())
        self.case = next(case for case in document["scenarios"] if case["id"] == CASE)
        self.targets = document["targets"]

    def test_selector_dispatches_both_clients_without_pass_credit(self):
        (self.root / "seed").mkdir()
        args = argparse.Namespace(root=self.root, output=self.root / "out", scenarios=CASE, scale=1)
        identities = {name: runner.artifact_identity(path)
                      for name, path in (("scenarios", runner.SCENARIOS), ("inventory", runner.INVENTORY))}
        with patch.object(runner, "input_identities", return_value=identities), \
             patch.object(runner.native_adapter, "accessibility_enabled", return_value=False), \
             patch.object(runner.native_adapter, "set_accessibility"), \
             patch.object(runner, "run_client", return_value={"checkpoints": {}}) as dispatch, \
             redirect_stdout(io.StringIO()):
            self.assertEqual(runner.run(args), 1)
        self.assertEqual([(call.args[0], call.args[1]["id"]) for call in dispatch.call_args_list],
                         [("electron", CASE), ("native", CASE)])
        report = json.loads((args.output / "report.json").read_bytes())
        self.assertEqual(report["scenarios"][CASE]["status"], "blocked")
        self.assertIn("loaded", report["inventory"]["missingRequirements"][FEATURE]["states"])

    def frame(self, name, page):
        path = self.root / (name + ".png")
        left, right = native_webview.NAVIGATION_COLORS[page] if page else ((0, 0, 0), (0, 0, 0))
        row = bytes((*left, 255)) * 8 + bytes((*right, 255)) * 8
        png.write(path, png.Image(16, 16, bytearray(row * 16)))
        return {"image": str(path), "targets": {"browser-page": [0, 0, 16, 16]}}

    def test_every_checkpoint_requires_the_expected_pixels_in_the_child(self):
        captures = [step for step in self.case["steps"] if "browserPage" in step]
        points = {step["capture"]: self.frame(step["capture"], step["browserPage"]) for step in captures}
        native_webview.verify_browser_checkpoints(self.case["steps"], points, 1)
        name = captures[-1]["capture"]
        for wrong in (self.frame("previous", "orchard"), self.frame("blank", None),
                      {**points[name], "targets": {"browser-page": [16, 0, 16, 16]}}, {}):
            with self.subTest(observation=wrong), self.assertRaisesRegex(ValueError, name):
                native_webview.verify_browser_checkpoints(self.case["steps"], {**points, name: wrong}, 1)

    def test_wrong_visible_page_stops_before_further_control_input(self):
        client = Mock()
        point = self.frame("previous", "orchard")
        client.targets.return_value = point["targets"]
        client.screenshot.side_effect = lambda path: path.write_bytes(Path(point["image"]).read_bytes())
        steps = [{"capture": "harbor", "targets": ["browser-page"], "browserPage": "harbor"}, {"clickTarget": "browser-back"}]
        with patch.object(runner, "settle", return_value=True), \
             patch.object(native_webview.time, "monotonic", side_effect=[0, 20]), \
             self.assertRaisesRegex(TimeoutError, "show harbor, observed orchard"):
            runner.perform(client, "native", steps, self.targets, self.root, argparse.Namespace(scale=1))
        client.click_target.assert_not_called()

    def test_native_address_uses_the_measured_control_and_x_keys(self):
        url = "http://127.0.0.1:12345/orchard"
        client = NativeClient(Path("unused"), {}, 1, 1280, 800)
        self.addCleanup(client._selector.close)
        with patch.object(client, "_click_node") as click, patch.object(client, "_find", return_value="address-node"), \
             patch.object(client, "_xdotool") as keys, patch.object(runner, "settle", return_value=True):
            runner.perform(client, "native", [{"browserAddress": "orchard"}], self.targets, self.root,
                           argparse.Namespace(scale=1), runner.StepContext({"browser": url.removesuffix("orchard")}))
        click.assert_called_once_with("address-node", "browser-address")
        self.assertEqual([call.args for call in keys.call_args_list],
                         [("key", "--clearmodifiers", "ctrl+a"),
                          ("type", "--clearmodifiers", "--delay", "8", url), ("key", "Return")])

    def test_both_local_pages_are_static_documents(self):
        fixture = native_webview.PageFixture()
        self.addCleanup(fixture.stop)
        for name in native_webview.NAVIGATION_COLORS:
            with self.subTest(page=name), urlopen(fixture.url + name, timeout=5) as response:
                self.assertEqual(response.headers.get_content_type(), "text/html")
                body = response.read()
                self.assertIn(f"<h1>{name.capitalize()}</h1>".encode(), body)
                self.assertNotIn(b"<script", body)


if __name__ == "__main__":
    unittest.main()
