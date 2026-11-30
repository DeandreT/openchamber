"""IBus receives its config helper as a shell-parsed command line."""

from pathlib import Path
import shlex
import tempfile
import unittest
from unittest.mock import patch

import ime_fixture


def input_record(kind, context, member):
    sender, destination = (":1.0", ":1.5") if kind == "signal" else (":1.5", "org.freedesktop.IBus")
    return (f"{kind} time=1.000001 sender={sender} -> destination={destination} serial=11 "
            f"path=/org/freedesktop/IBus/InputContext_{context}; "
            f"interface=org.freedesktop.IBus.InputContext; member={member}\n")


# Layout from dbus's tools/dbus-print-message.c and IBus's ibusserializable.c,
# ibustext.c and bus/inputcontext.c. These are controls, not a Linux trace.
def preedit(context=3, text="你好", visible="true"):
    return input_record("signal", context, "UpdatePreeditText") + f'''   variant       struct {{
         string "IBusText"
,         array [
         ]
,         string "{text}"
,         variant             struct {{
               string "IBusAttrList"
,               array [
               ]
,               array [
                  variant                   struct {{
                        string "IBusAttribute"
,                        array [
                        ]
,                        uint32 1
,                        uint32 1
,                        uint32 0
,                        uint32 2
                     }}
               ]
            }}
      }}
   uint32 2
   boolean {visible}
'''


def create_input_context(context, client="xim"):
    return (f'method call time=1.000001 sender=:1.5 -> destination=org.freedesktop.IBus serial={context} '
            'path=/org/freedesktop/IBus; interface=org.freedesktop.IBus; member=CreateInputContext\n'
            f'   string "{client}"\n'
            f'method return time=1.000002 sender=org.freedesktop.DBus -> destination=:1.5 serial=10 reply_serial={context}\n'
            f'   object path "/org/freedesktop/IBus/InputContext_{context}"\n')


def pinyin_keys(keys):
    return "".join(
        input_record("method call", 3, "ProcessKeyEvent") + f"   uint32 {ord(key)}\n   uint32 0\n   uint32 {state}\n"
        for key in keys for state in (0, 1 << 30)
    )


class PreeditTests(unittest.TestCase):
    def observes(self, before, after):
        fixture = ime_fixture.IBusFixture(Path("unused"))
        prefix = before.splitlines(keepends=True)
        fixture.traffic = prefix + after.splitlines(keepends=True)
        with patch.object(fixture, "_until") as until:
            fixture.wait_preedit(len(prefix), "nihao", "你好")
            return until.call_args.args[1]()

    def test_visible_stock_record_for_the_xim_context_that_received_the_keys(self):
        self.assertTrue(self.observes(create_input_context(3) + create_input_context(4),
                                     pinyin_keys("nihao") + preedit() + preedit(context=4, visible="false")))

    def test_rejects_stale_hidden_unrelated_or_incomplete_updates(self):
        created = create_input_context(3) + create_input_context(4)
        typed = pinyin_keys("nihao")
        samples = {
            "stale before the composition": (created + preedit(), typed),
            "early in the composition": (created, pinyin_keys("niha") + preedit() + pinyin_keys("o")),
            "wrong keys": (created, pinyin_keys("nihal") + preedit()),
            "different context on the same connection": (created, typed + preedit(context=4)),
            "wrong recipient": (created, typed + preedit().replace("destination=:1.5", "destination=:1.6")),
            "wrong sender": (created, typed + preedit().replace("sender=:1.0", "sender=:1.9")),
            "non-XIM client": (create_input_context(3, client="gtk-im"), typed + preedit()),
            "unmatched create reply": (created.replace("reply_serial=3", "reply_serial=99"), typed + preedit()),
            "hidden": (created, typed + preedit(visible="false")),
            "later hidden": (created, typed + preedit() + preedit(visible="false")),
            "hide signal": (created, typed + preedit() + input_record("signal", 3, "HidePreeditText")),
            "other context focused": (created, typed + preedit() + input_record("method call", 4, "FocusIn")),
            "reset": (created, typed + preedit() + input_record("method call", 3, "Reset")),
            "matching nested text": (created, typed + preedit(text="no").replace('"IBusAttribute"', '"你好"')),
            "incomplete record": (created, typed + preedit().split("   boolean true")[0]),
        }
        for reason, (before, after) in samples.items():
            with self.subTest(reason=reason):
                self.assertFalse(self.observes(before, after))


class ConfigCommandTests(unittest.TestCase):
    def test_config_command_preserves_spaces_and_apostrophes(self):
        for directory in ('helper directory', "helper's directory"):
            with self.subTest(directory=directory), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                config = root / directory / 'ibus-dconf'
                config.parent.mkdir()
                config.write_text('#!/bin/sh\nexit 0\n')
                config.chmod(0o755)
                fixture = ime_fixture.IBusFixture(root / 'profile')
                launches = []

                class CapturedLaunch(Exception):
                    pass

                def capture(name, argv):
                    launches.append(argv)
                    raise CapturedLaunch()

                with patch.object(ime_fixture.virtual_display, 'verify_owned_display'), \
                     patch.object(ime_fixture.virtual_display, 'child_environment',
                                  side_effect=lambda env: {**env, 'XDG_RUNTIME_DIR': temporary}), \
                     patch.object(ime_fixture, 'LIBPINYIN', config), \
                     patch.object(ime_fixture, 'require_executable', return_value=config), \
                     patch.object(fixture, '_command'), \
                     patch.object(fixture, '_start', side_effect=capture):
                    try:
                        with self.assertRaises(CapturedLaunch):
                            fixture.start()
                    finally:
                        fixture.close()
                command = next(arg.split('=', 1)[1] for arg in launches[0] if arg.startswith('--config='))
                self.assertEqual(shlex.split(command), [str(config)])


if __name__ == '__main__':
    unittest.main()
