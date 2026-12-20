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
from . import mouser_parameters as mp  # noqa: E402
from .pin_socket import connector_takes, contact_kind  # noqa: E402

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


class PinSocketTests(unittest.TestCase):
    """What a contact is and what a housing takes - the plugin's copy for its Mouser fill (the links themselves
    are OMG's: its part_links.py)."""

    def test_kinds(self):
        self.assertEqual(contact_kind('0460-202-16141'), 'pin')
        self.assertEqual(contact_kind('0462-201-16141'), 'socket')
        self.assertEqual(contact_kind('1060-16-0122'), 'pin')
        self.assertEqual(contact_kind('1062-16-0122'), 'socket')
        self.assertEqual(contact_kind('12345', 'Socket contact, size 16, gold'), 'socket')
        self.assertEqual(contact_kind('12345', 'Male pin 1.5mm'), 'pin')
        self.assertEqual(contact_kind('12345', 'Contact, size 16'), '')
        # what OMG's library said the part number takes, else the Side
        self.assertEqual(connector_takes('pin'), 'pin')
        self.assertEqual(connector_takes('socket', 'Receptacle'), 'socket')
        self.assertEqual(connector_takes('', 'Plug'), 'socket')
        self.assertEqual(connector_takes('', 'Receptacle'), 'pin')
        self.assertEqual(connector_takes(''), '')


if __name__ == '__main__':
    unittest.main()


class PinOrSocketTests(unittest.TestCase):
    """A contact's Pin or Socket from Mouser: a Deutsch number, else the listing's words."""

    def test_kind(self):
        self.assertEqual(mp.omg_values({'mpn': '0462-201-16141', 'description': 'Contact'}, 'Contact')['contact.kind'], 'Socket')
        self.assertEqual(mp.omg_values({'mpn': 'X1', 'description': 'Automotive Connectors PIN CONTACT 16 AWG'},
                                    'Contact')['contact.kind'], 'Pin')
        self.assertNotIn('contact.kind', mp.omg_values({'mpn': 'X1', 'description': 'Contact, size 16'}, 'Contact'))


class MapKindsTests(unittest.TestCase):
    """What a connector takes, per Cavity Map range (Sure Seal: both)."""

    def test_map_kinds(self):
        from .pin_socket import map_kinds
        self.assertEqual(map_kinds('1-2: SS-16 / pins; 3: SS-16 / sockets'), {'pin', 'socket'})
        self.assertEqual(map_kinds('1-4: DT-16 / individual', 'pin'), {'pin'})     # OMG's library: DT04-4P pins
        self.assertEqual(map_kinds('1-4: DT-16 / sockets', 'pin'), {'socket'})    # the map says, it wins
        self.assertEqual(map_kinds('1-4: DT-16', '', 'Plug'), {'socket'})



class SplitSeriesTests(unittest.TestCase):
    """A seal's Contact Series can list several, its own first - split as OMG does."""

    def test_split(self):
        from .part_setup import split_series
        self.assertEqual(split_series('MCP 2.8, BDK 2.8 / BSK 2.8'), ['MCP 2.8', 'BDK 2.8 / BSK 2.8'])
        self.assertEqual(split_series('"DT-16" | DTM-20 + DT-16'), ['DT-16', 'DTM-20'])
        self.assertEqual(split_series(''), [])
