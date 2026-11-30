from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import runner
from ime_fixture import IBusFixture
from terminal_unicode import TerminalUnicode
from terminal_unicode_child import COMMITTED, DIRECT


class TerminalUnicodeTest(unittest.TestCase):
    def test_definition_requires_two_actual_captures_of_one_client(self):
        definitions = json.loads(runner.SCENARIOS.read_bytes())
        case = next(item for item in definitions["scenarios"] if item["id"] == "terminal.unicode-input")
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
                        self.assertEqual(key, "Return")
                        text = COMMITTED * (2 if failure == "duplicate" else 1) + "\r"
                        receipt("commit", text)

                    proof.client.commit_composition.side_effect = commit
                    proof.client.key.side_effect = return_key
                    if failure is None:
                        _, result = proof.composition(Path(temp) / "capture.png")
                        self.assertEqual(result["preeditHex"], "")
                        self.assertEqual(result["commitHex"], COMMITTED.encode().hex())
                        proof.paint.assert_called_once()
                    else:
                        with self.assertRaises((ValueError, TimeoutError)):
                            proof.composition(Path(temp) / "capture.png")
                        proof.paint.assert_not_called()
                        if failure in ("preedit", "not composing"):
                            proof.client.commit_composition.assert_not_called()

    def test_private_engine_preedit_requires_a_fresh_matching_update(self):
        fixture = IBusFixture(Path("unused"))
        fixture.traffic = [
            "signal old member=UpdatePreeditText", f'  string "{COMMITTED}"',
            "signal fresh member=UpdatePreeditText", '  string "wrong"',
            "signal fresh member=CommitText", f'  string "{COMMITTED}"',
        ]
        with patch.object(fixture, "_until", side_effect=lambda _problem, check, _timeout: self.assertFalse(check())):
            fixture.wait_preedit(2, COMMITTED)
        fixture.traffic += ["signal fresh member=UpdatePreeditText", f'  string "{COMMITTED}"']
        with patch.object(fixture, "_until", side_effect=lambda _problem, check, _timeout: self.assertTrue(check())):
            fixture.wait_preedit(2, COMMITTED)
