"""
A new option for one of your selection lists from the OMG Setup panel (selection_lists.add_option, + New on a field) -
InvenTree's list models stood in for. Plain unittest (python -m unittest omg_import_plugin.test_selection_options from
the repo root).
"""
import sys
import types
import unittest
from unittest import mock

from .selection_lists import add_option

CONFIG = {
    "selection_lists": {"connector.series": {"list": "Connector Series", "per_item": True},
                        "connector.side": {"list": "Side", "per_item": False},
                        "wire.insulation": {"list": "Insulation Type", "per_item": False}},
    "list_owners": {"Connector Series": {"owner": "yours"}, "Side": {"owner": "omg"}, "Insulation Type": {"owner": "yours"}},
}


class FakeList:
    def __init__(self, name, values, locked=False, off=()):
        self.name, self.locked, self.active = name, locked, True
        self.rows = [types.SimpleNamespace(value=v, active=True, save=lambda: None) for v in values]
        self.rows += [types.SimpleNamespace(value=v, active=False, save=lambda: None) for v in off]
        self.entries = types.SimpleNamespace(filter=lambda active: [r for r in self.rows if r.active == active])

    def get_choices(self, active=True):
        return [r.value for r in self.rows if r.active == active]


class AddOptionTests(unittest.TestCase):
    def setUp(self):
        self.lists = {"connector series": FakeList("Connector Series", ["DT", "DTM"], off=["HD30"]),
                      "insulation type": FakeList("Insulation Type", ["TXL"], locked=True)}
        models = types.ModuleType("common.models")

        def find(name__iexact):
            return types.SimpleNamespace(first=lambda: self.lists.get(name__iexact.lower()))

        def create(list, value, label, active):      # noqa: A002 - InvenTree's field name
            list.rows.append(types.SimpleNamespace(value=value, active=active, save=lambda: None))

        models.SelectionList = types.SimpleNamespace(objects=types.SimpleNamespace(filter=find))
        models.SelectionListEntry = types.SimpleNamespace(objects=types.SimpleNamespace(create=create))
        common = types.ModuleType("common")
        common.models = models
        patch = mock.patch.dict(sys.modules, {"common": common, "common.models": models})
        patch.start()
        self.addCleanup(patch.stop)

    def test_new_option(self):
        got = add_option(CONFIG, "connector.series", "  HDP20 ")
        self.assertEqual((got["value"], got["added"]), ("HDP20", True))
        self.assertEqual(got["values"], ["DT", "DTM", "HDP20"])

    def test_already_there_in_another_spelling(self):
        got = add_option(CONFIG, "connector.series", "dtm")
        self.assertEqual((got["value"], got["added"]), ("DTM", False))

    def test_did_you_mean(self):
        got = add_option(CONFIG, "connector.series", "Deutsch DT")
        self.assertEqual(got["did_you_mean"], "DT")
        self.assertNotIn("Deutsch DT", self.lists["connector series"].get_choices())
        forced = add_option(CONFIG, "connector.series", "Deutsch DT", force=True)
        self.assertTrue(forced["added"])

    def test_switched_off_value_back_on(self):
        got = add_option(CONFIG, "connector.series", "hd30")
        self.assertEqual((got["value"], got["added"]), ("HD30", True))
        self.assertIn("HD30", self.lists["connector series"].get_choices())

    def test_refused(self):
        for role, value, why in (("connector.side", "Male", "OMG's list"), ("connector.series", "DT, DTM", "one option"),
                                 ("connector.series", " ", "Type the new option"), ("wire.insulation", "GXL", "locked"),
                                 ("part.notes", "x", "no selection list")):
            with self.subTest(role=role), self.assertRaisesRegex(ValueError, why):
                add_option(CONFIG, role, value)
        del self.lists["connector series"]
        with self.assertRaisesRegex(ValueError, "no Connector Series list"):
            add_option(CONFIG, "connector.series", "HDP20")
