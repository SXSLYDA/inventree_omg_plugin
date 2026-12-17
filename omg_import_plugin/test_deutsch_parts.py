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
from .relate_series import connector_takes, contact_kind, map_series, plan  # noqa: E402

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

    def test_pins_and_sockets_dont_swap(self):
        pin = {'pk': 20, 'name': '0460-202-16141', 'component_type': 'Contact'}
        socket = {'pk': 21, 'name': '0462-201-16141', 'component_type': 'Contact'}
        odd = {'pk': 22, 'name': 'X-16', 'description': 'Contact, size 16', 'component_type': 'Contact'}
        blank = {'pk': 23, 'name': '0413-217-1605', 'component_type': 'Blank'}
        stray = {'pk': 24, 'name': 'HDP26-24-47PE', 'component_type': 'Connector'}   # Contact Series set by mistake
        by_key, keys = {'dt16': [pin, socket, odd, blank, stray]}, {'DT-16': 'dt16'}
        conns = [{'pk': 1, 'name': 'DT04-2P', 'description': '', 'map': '1-2: DT-16', 'related': set(), 'takes': 'pin'},
                 {'pk': 2, 'name': 'DT06-2S', 'description': '', 'map': '1-2: DT-16', 'related': set(),
                  'takes': 'socket'},
                 {'pk': 3, 'name': 'ABC-2', 'description': '', 'map': '1-2: DT-16', 'related': set(), 'side': ''}]
        out = {o['part']['pk']: {p['pk']: p['unsure'] for p in o['add']} for o in plan(conns, by_key, keys)}
        self.assertEqual(out[1], {20: False, 22: True, 23: False})      # pins only, never the socket
        self.assertEqual(out[2], {21: False, 22: True, 23: False})      # sockets only
        self.assertEqual(out[3], {20: True, 21: True, 22: True, 23: False})   # can't tell: offered, not ticked
        conns[0]['related'] = {21}                                      # a socket already on a pin housing
        first = plan(conns[:1], by_key, keys)[0]
        self.assertEqual(first['wrong'], [{'pk': 21, 'name': '0462-201-16141'}])

    def test_plan(self):
        contact = {'pk': 10, 'name': '0462-201-16141', 'component_type': 'Contact'}
        blank = {'pk': 11, 'name': '0413-204-2005', 'component_type': 'Blank'}
        by_key = {'dt16': [contact, blank]}
        keys = {'DT-16': 'dt16', 'dt 16': 'dt16'}
        connectors = [
            {'pk': 1, 'name': 'DT06-2S', 'description': '', 'map': '1-2: DT-16 / individual', 'related': {10}},
            {'pk': 2, 'name': 'DT06-3S', 'description': '', 'map': '1-3: dt 16', 'related': {10, 11}},
            {'pk': 3, 'name': 'DT04-08PB-P021', 'description': '', 'map': '1-8: DT-16', 'related': set()},
        ]
        out = plan(connectors, by_key, keys)
        self.assertEqual([o['part']['pk'] for o in out], [1])          # 2 has both; 3 is a splice plug
        self.assertEqual([p['pk'] for p in out[0]['add']], [11])
        ignored = plan(connectors, by_key, keys, ignored={(1, 11)})     # "Not a match": not offered again
        self.assertEqual(ignored, [])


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
    """Relate by series: what a connector takes, per Cavity Map range (Sure Seal: both)."""

    def test_map_kinds(self):
        from .relate_series import map_kinds, plan
        self.assertEqual(map_kinds('1-2: SS-16 / pins; 3: SS-16 / sockets'), {'pin', 'socket'})
        self.assertEqual(map_kinds('1-4: DT-16 / individual', 'pin'), {'pin'})     # OMG's library: DT04-4P pins
        self.assertEqual(map_kinds('1-4: DT-16 / sockets', 'pin'), {'socket'})    # the map says, it wins
        self.assertEqual(map_kinds('1-4: DT-16', '', 'Plug'), {'socket'})
        connectors = [{'pk': 1, 'name': 'SURE-3', 'description': '', 'map': '1-2: SS-16 / pins; 3: SS-16 / sockets',
                       'related': set()}]
        parts = [{'pk': 10, 'name': 'SS-P', 'component_type': 'Contact', 'contact.kind': 'Pin'},
                 {'pk': 11, 'name': 'SS-S', 'component_type': 'Contact', 'contact.kind': 'Socket'}]
        out = plan(connectors, {'SS16': parts}, {'SS-16': 'SS16'})
        self.assertEqual(sorted(p['name'] for p in out[0]['add']), ['SS-P', 'SS-S'])      # both kinds offered
        self.assertEqual(out[0]['takes'] + 's', 'pins and sockets')



class SplitSeriesTests(unittest.TestCase):
    """A seal's Contact Series can list several, its own first - split as OMG does."""

    def test_split(self):
        from .part_setup import split_series
        self.assertEqual(split_series('MCP 2.8, BDK 2.8 / BSK 2.8'), ['MCP 2.8', 'BDK 2.8 / BSK 2.8'])
        self.assertEqual(split_series('"DT-16" | DTM-20 + DT-16'), ['DT-16', 'DTM-20'])
        self.assertEqual(split_series(''), [])
