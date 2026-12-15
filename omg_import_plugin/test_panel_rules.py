"""
Which panels a part page gets (panel_rules.part_panels). Plain unittest, no InvenTree needed:
python -m unittest omg_import_plugin.test_panel_rules
"""
import unittest

from .panel_rules import part_panels


class PartPanelsTests(unittest.TestCase):
    def test_parts(self):
        self.assertEqual(part_panels(False, False, 'Connector', False), (True, False))      # a bought part
        self.assertEqual(part_panels(True, False, '', False), (True, True))                 # an assembly, not linked
        self.assertEqual(part_panels(True, True, '', False), (False, True))                 # an OMG harness
        self.assertEqual(part_panels(True, False, 'Splice Plug', False), (True, False))     # built in InvenTree

    def test_plug_designed_in_omg(self):
        # its design gives it a Component Type, but its BOM still syncs from OMG - before and after linking
        self.assertEqual(part_panels(True, False, 'Loop Plug', True), (True, True))
        self.assertEqual(part_panels(True, True, '', True), (True, True))


if __name__ == '__main__':
    unittest.main()
