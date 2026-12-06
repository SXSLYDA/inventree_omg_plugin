"""
A part's Units and its BOM quantity (bom_units.py). Plain unittest - runs in InvenTree with the other tests
(python manage.py test omg_import_plugin.test_bom_units) or on its own (python -m unittest
omg_import_plugin/test_bom_units.py from the repo root).
"""
import importlib.util
import pathlib
import unittest

_spec = importlib.util.spec_from_file_location("bom_units", pathlib.Path(__file__).with_name("bom_units.py"))
bu = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bu)


class BomUnitsTests(unittest.TestCase):
    def test_heatshrink_in_any_units(self):
        """Three 40 mm pieces (+ 5%): 126 on a part in mm, 0.126 in m, 3 in pieces."""
        line = {"metres": 0.126, "count": 3}
        self.assertEqual(bu.quantity("mm", **line), 126)
        self.assertEqual(bu.quantity("m", **line), 0.126)
        self.assertEqual(bu.quantity("pcs", **line), 3)
        self.assertEqual(bu.problem("kg", (bu.LENGTH, bu.COUNT)),
                         "It has Units 'kg' (weight), but it goes on the BOM by length or pieces - set Units to mm or m, pcs.")

    def test_wire_by_length(self):
        self.assertEqual(bu.quantity("mm", metres=2.5), 2500)
        self.assertEqual(bu.quantity("ft", metres=3.048), 10)
        self.assertIn("has no Units in InvenTree", bu.problem("", (bu.LENGTH,), "Wire part TXL"))
        self.assertIn("can't convert", bu.problem("rolls", (bu.LENGTH,)))

    def test_yarn_and_ties(self):
        self.assertEqual(bu.quantity("g", metres=40, kg=0.2), 200)
        self.assertEqual(bu.quantity("m", metres=40, kg=0.2), 40)
        self.assertEqual(bu.problem("", (bu.COUNT,)), "")
        self.assertEqual(bu.quantity("", count=12), 12)


if __name__ == "__main__":
    unittest.main()
