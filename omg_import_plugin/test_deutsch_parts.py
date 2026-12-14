"""
Deutsch housings worked out from their part numbers (bulk_fill.py) and the "Relate by series" plan
(relate_series.py) - the pure rules, no database. Plain unittest: runs in InvenTree with the other tests or on its
own from the repo root (python -m unittest omg_import_plugin.test_deutsch_parts, with Django and DRF installed).
"""
import unittest

from django.conf import settings

if not settings.configured:                 # on its own: the plugin's modules only need settings to exist
    settings.configure()

from .bulk_fill import HD_INSERT_COUNT, deutsch_cavity_map, deutsch_series, deutsch_special, guess_type  # noqa: E402
from .relate_series import map_series, plan  # noqa: E402

SERIES = ['DT', 'DTM', 'DTP', 'DRC', 'AEC', 'HD10', 'HD30', 'HDP20']


class DeutschSeriesTests(unittest.TestCase):
    def test_families(self):
        self.assertEqual(deutsch_series('HDP24-18-14PE', SERIES), 'HDP20')
        self.assertEqual(deutsch_series('HDP26-18-14SE', SERIES), 'HDP20')
        self.assertEqual(deutsch_series('DRC12-40PD', SERIES), 'DRC')
        self.assertEqual(deutsch_series('DRC18-40SC-P013', SERIES), 'DRC')
        self.assertEqual(deutsch_series('DTM06-12SA', SERIES), 'DTM')
        self.assertEqual(deutsch_series('DT04-2P', SERIES), 'DT')
        self.assertEqual(deutsch_series('HDN36-24-23SN', SERIES), 'HD30')
        self.assertEqual(deutsch_series('HD16-9-96S', SERIES), 'HD10')

    def test_list_spelling_and_fallbacks(self):
        self.assertEqual(deutsch_series('HDP24-18-14PE', ['HD', 'DT']), 'HD')       # no HDP20 / HDP in the list
        self.assertEqual(deutsch_series('HDP24-18-14PE', ['dt', 'hdp']), 'hdp')     # the list's spelling
        self.assertEqual(deutsch_series('HDP24-18-14PE', ['DT']), '')               # nothing fits the list
        self.assertEqual(deutsch_series('HDP24-18-14PE'), 'HDP20')                  # no list: the family itself
        self.assertEqual(deutsch_series('0462-201-16141', SERIES), '')              # a contact, not a housing
        self.assertEqual(deutsch_series('4060-001-16141', SERIES), '')              # a CE contact - left alone

    def test_special_suffixes(self):
        for name in ('DT04-08PB-P021', 'DT04-08PB-P026', 'DT04-08PB-P028', 'DT06-2S-P007', 'DT04-2P-PP01',
                     'DT04-2P-P006', 'DT06-3S-EP10', 'DT06-4S-EP13', 'DTM04-12PA-P021'):
            self.assertTrue(deutsch_special(name), name)
        for name in ('DT04-12PA-E004', 'DT06-2S', 'DT04-08PB', 'DRC18-40SC-P013', 'HDP24-24-23PE-L017'):
            self.assertFalse(deutsch_special(name), name)

    def test_sealed_housing_is_a_connector(self):
        self.assertEqual(guess_type('Heavy Duty Power Connectors 23 Pin, Enhanced seal', '', 'HDP24-24-23PE-L017'),
                         'Connector')
        self.assertEqual(guess_type('Seal, wire, 16-18 AWG', '', '0413-204-2005'), 'Seal')
        self.assertNotEqual(guess_type('Plug, DT, 8 way, bussed', '', 'DT04-08PB-P021'), 'Connector')

    def test_hdp_47_insert(self):
        self.assertEqual(HD_INSERT_COUNT['24-47'], 47)
        cavity_map, count = deutsch_cavity_map('HDP24-24-47SE', None, '')
        self.assertEqual(count, 47)
        self.assertIn('1-47', cavity_map)


class RelateBySeriesTests(unittest.TestCase):
    def test_map_series(self):
        self.assertEqual(map_series('1-12: DT-16 / mat; A: HDP-16, HDP-20\n13: Solder'),
                         ['DT-16', 'HDP-16', 'HDP-20'])
        self.assertEqual(map_series(''), [])

    def test_plan(self):
        contact = {'pk': 10, 'name': '0462-201-16141', 'component_type': 'Contact'}
        blank = {'pk': 11, 'name': '0413-204-2005', 'component_type': 'Blank'}
        by_key = {'dt16': [contact, blank]}
        keys = {'DT-16': 'dt16', 'dt 16': 'dt16'}
        connectors = [
            {'pk': 1, 'name': 'DT06-2S', 'description': '', 'map': '1-2: DT-16 / individual', 'related': {10}},
            {'pk': 2, 'name': 'DT04-2P', 'description': '', 'map': '1-2: dt 16', 'related': {10, 11}},
            {'pk': 3, 'name': 'DT04-08PB-P021', 'description': '', 'map': '1-8: DT-16', 'related': set()},
        ]
        out = plan(connectors, by_key, keys)
        self.assertEqual([o['part']['pk'] for o in out], [1])          # 2 has both; 3 is a splice plug
        self.assertEqual([p['pk'] for p in out[0]['add']], [11])


if __name__ == '__main__':
    unittest.main()
