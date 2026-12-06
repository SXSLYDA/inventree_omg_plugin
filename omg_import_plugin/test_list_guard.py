"""
The selection list guard (list_guard.py) - its rules, with InvenTree's models stood in for. Plain unittest: runs in
InvenTree with the other tests or on its own (python -m unittest omg_import_plugin/test_list_guard.py from the repo
root, with Django installed).
"""
import importlib.util
import pathlib
import sys
import types
import unittest
from unittest import mock

from django.core.exceptions import ValidationError

if __package__:
    from . import list_guard as guard
else:                                      # run on its own: load the module without the plugin package
    _spec = importlib.util.spec_from_file_location("list_guard", pathlib.Path(__file__).with_name("list_guard.py"))
    guard = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(guard)

CONFIG = {"list_owners": {
    "Side": {"owner": "omg", "values": ["Plug", "Receptacle"], "per_item": False, "roles": ["connector.side"]},
    "Connector Series": {"owner": "yours", "values": [], "per_item": True, "roles": ["connector.series"]}}}


def entry(list_name, value, active=True, pk=None):
    return types.SimpleNamespace(pk=pk, value=value, active=active, list=types.SimpleNamespace(name=list_name))


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.saved = {}                         # pk -> the entry as it is in the database
        models = types.ModuleType("common.models")
        models.SelectionListEntry = types.SimpleNamespace(objects=types.SimpleNamespace(
            filter=lambda pk: types.SimpleNamespace(first=lambda: self.saved.get(pk))))
        common = types.ModuleType("common")
        common.models = models
        patches = [mock.patch.dict(sys.modules, {"common": common, "common.models": models}),
                   mock.patch.object(guard, "_config", return_value=CONFIG),
                   mock.patch.object(guard, "_holding", side_effect=lambda c, m, v: ["p"] * {"DT": 3}.get(v, 0))]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def test_omgs_list(self):
        guard.entry_saving(entry("Side", "Plug"))                                   # OMG's Set up lists adding it
        with self.assertRaisesRegex(ValidationError, "isn't one of OMG's values"):
            guard.entry_saving(entry("Side", "Female"))
        self.saved[1] = entry("Side", "Plug", pk=1)
        with self.assertRaisesRegex(ValidationError, "can't be renamed or switched off"):
            guard.entry_saving(entry("Side", "Male", pk=1, active=False))
        self.saved[2] = entry("Side", "Both", pk=2)
        guard.entry_saving(entry("Side", "Both", pk=2, active=False))               # an old extra switched off: fine
        with self.assertRaisesRegex(ValidationError, "can't be deleted"):
            guard.entry_deleting(entry("Side", "Receptacle"))

    def test_omgs_words_read_afresh(self):
        """A value OMG has just added (a Part Type added in OMG) isn't refused over a stale cached config."""
        fresh = {"list_owners": {**CONFIG["list_owners"], "Side": {**CONFIG["list_owners"]["Side"],
                                                                   "values": ["Plug", "Receptacle", "Female"]}}}
        with mock.patch.object(guard, "_config", side_effect=lambda force=False: fresh if force else CONFIG):
            guard.entry_saving(entry("Side", "Female"))
            self.saved[3] = entry("Side", "Plug", pk=3)
            fresh["list_owners"]["Side"]["values"] = ["Receptacle", "Female"]          # Plug renamed in OMG
            guard.entry_saving(entry("Side", "Female", pk=3))                        # Plug -> Female, as OMG now says

    def test_your_list(self):
        self.saved[5] = entry("Connector Series", "DT", pk=5)
        with self.assertRaisesRegex(ValidationError, "3 parts use 'DT'"):
            guard.entry_saving(entry("Connector Series", "DT", pk=5, active=False))
        with self.assertRaisesRegex(ValidationError, "3 parts use 'DT'"):
            guard.entry_deleting(entry("Connector Series", "DT"))
        guard.entry_deleting(entry("Connector Series", "HDP20"))                    # nobody uses it
        renamed = entry("Connector Series", "Deutsch DT", pk=5)
        guard.entry_saving(renamed)
        self.assertEqual(renamed._omg_rename[:2], ("DT", "Deutsch DT"))             # carried to the parts after saving

    def test_lists_omg_doesnt_use_and_no_config(self):
        guard.entry_saving(entry("Colours of my car", "Blue"))
        with mock.patch.object(guard, "_config", return_value=None):
            guard.entry_saving(entry("Side", "Female"))                            # OMG unreachable: never blocks


if __name__ == "__main__":
    unittest.main()
