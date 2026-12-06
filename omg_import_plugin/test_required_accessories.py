"""
Required Accessories typed into InvenTree (required_accessories.py). Plain unittest: python -m unittest
omg_import_plugin.test_required_accessories from the repo root.
"""
import unittest

from .required_accessories import parse, problems

TYPES = ['Backshell', 'Boot', 'Cap', 'Lock', 'Resistor', 'Secondary Lock', 'Splice Plug']
DIAGRAM = ['Cap', 'Resistor', 'Splice Plug']


class RequiredAccessoriesTests(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(parse('Lock, Secondary Lock x2'), [('Lock', 1), ('Secondary Lock', 2)])
        self.assertEqual(parse('2x Boot; locks'), [('Boot', 2), ('locks', 1)])
        self.assertEqual(parse('none'), [])

    def test_fine(self):
        self.assertEqual(problems('Lock, secondary locks x2', TYPES, DIAGRAM), [])
        self.assertEqual(problems('None', TYPES, DIAGRAM), [])

    def test_unknown_and_diagram_only(self):
        found = problems('Lok, Cap, Grommet', TYPES, DIAGRAM)
        self.assertIn("'Lok' isn't one of OMG's accessory types (Backshell, Boot, Lock, Secondary Lock)", found)
        self.assertIn("Cap is fitted where the wiring diagram has one - it can't be a connector's Required Accessory",
                      found)
        self.assertTrue(any(f.startswith("'Grommet' isn't one") for f in found))


if __name__ == "__main__":
    unittest.main()
