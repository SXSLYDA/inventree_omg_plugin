"""
Tests for OMG parameters from a Mouser result (mouser_parameters.py) - no
InvenTree needed. From the plugin repo root:

    python -m unittest omg_import_plugin.test_mouser_parameters
"""
import unittest

from .mouser_parameters import FEATURE, as_fits, clean_key, guess_component_type, harness_listing, omg_parameters, omg_values

CONFIG = {
    'roles': {r: {'template': t} for r, t in {
        'part.component_type': 'Component Type', 'wire.gauge_awg': 'Gauge AWG', 'wire.gauge_mm2': 'Gauge mm2',
        'wire.insulation': 'Insulation Type', 'wire.primary_color': 'Primary Color',
        'wire.secondary_color': 'Secondary Color', 'wire.max_temperature': 'Max Temperature',
        'wire.insulation_od': 'Insulation OD', 'contact.min_gauge': 'Min Gauge', 'contact.max_gauge': 'Max Gauge',
        'connector.contact_count': 'Contact Count', 'connector.series': 'Connector Series',
        'connector.side': 'Side'}.items()},
    'profiles': {
        'Wire': {'required': ['wire.gauge_mm2', 'wire.gauge_awg', 'wire.insulation', 'wire.primary_color'],
                 'optional': ['wire.secondary_color', 'wire.max_temperature', 'wire.insulation_od']},
        'Contact': {'required': ['contact.min_gauge', 'contact.max_gauge'], 'optional': []},
        'Connector': {'required': ['connector.contact_count', 'connector.series', 'connector.side'], 'optional': []},
        'Lock': {'required': ['connector.series', 'connector.side'], 'optional': []},
    },
    'colour_roles': ['wire.primary_color', 'wire.secondary_color'],
    'colours': [['Red', 'RD, R', '#f00'], ['White', 'WH, W', '#fff']],
}

WIRE = {'description': 'Hook-up Wire TXL 18AWG RED', 'primary_color': 'RD', 'outer_diameter': 2.1,
        'attributes': {'Wire Gauge': '18 AWG', 'Insulation Material': 'TXL', 'Color': 'Red',
                       'Operating Temperature Range': '- 40 C to + 125 C'}}
CONTACT = {'description': 'Automotive Connectors SOCKET CONTACT 16-20 AWG',
           'attributes': {'Wire Gauge': '16 AWG to 20 AWG'}}
CONNECTOR = {'description': 'Automotive Connectors DT 4P Receptacle', 'contact_count': 4,
             'attributes': {'Series': 'DT Series', 'Number of Positions': '4 Position'}}
LOCK = {'description': 'Automotive Connectors Wedgelock 4P Plug', 'attributes': {'Series': 'DT'}}


class MouserParameterTests(unittest.TestCase):
    def test_types(self):
        self.assertEqual([guess_component_type(d) for d in (WIRE, CONTACT, CONNECTOR, LOCK)],
                         ['Wire', 'Contact', 'Connector', 'Lock'])
        self.assertEqual(guess_component_type({'description': 'TPA secondary lock 12P'}), 'Secondary Lock')
        self.assertEqual(guess_component_type({'description': 'Fuse 10A'}), '')

    def test_sealed_connector_not_a_seal(self):
        # "Enhanced seal" is the housing's own seal - a Deutsch housing part number, or a connector with a way count
        self.assertEqual(guess_component_type({'mpn': 'HDP24-24-23PE-L017',
                                               'description': 'Heavy Duty Power Connectors 23 Pin, Enhanced seal'}),
                         'Connector')
        self.assertEqual(guess_component_type({'description': 'Automotive Connectors 12 position receptacle seal'}),
                         'Connector')
        self.assertEqual(guess_component_type({'mpn': '0413-204-2005', 'description': 'Wire seal 16-18 AWG'}), 'Seal')
        self.assertEqual(guess_component_type({'description': 'Interface seal for DT connector'}), 'Seal')

    def test_wire(self):
        self.assertEqual(dict(omg_parameters(WIRE, CONFIG)), {
            'Component Type': 'Wire', 'Gauge AWG': '18', 'Insulation Type': 'TXL', 'Primary Color': 'Red',
            'Max Temperature': '125', 'Insulation OD': '2.1'})

    def test_contact_gauge_range_thin_to_thick(self):
        values = omg_values(CONTACT, 'Contact')
        self.assertEqual((values['contact.min_gauge'], values['contact.max_gauge']), ('20 AWG', '16 AWG'))

    def test_connector(self):
        self.assertEqual(dict(omg_parameters(CONNECTOR, CONFIG)), {
            'Component Type': 'Connector', 'Contact Count': '4', 'Connector Series': 'DT', 'Side': 'Receptacle'})

    def test_kind_beats_guess_and_profile_limits_roles(self):
        # a pending "connector" stays a Connector; no wire roles leak in
        params = dict(omg_parameters({**WIRE, 'contact_count': 2}, CONFIG, 'Connector'))
        self.assertEqual(params['Component Type'], 'Connector')
        self.assertNotIn('Gauge AWG', params)

    def test_unknown_type_only_sets_nothing_risky(self):
        self.assertEqual(omg_parameters({'description': 'Fuse 10A', 'attributes': {}}, CONFIG), [])

    def test_no_config(self):
        self.assertEqual(omg_parameters(WIRE, None), [])


class SelectionListTests(unittest.TestCase):
    """Values matched to OMG's selection lists (lists=...)."""
    CONFIG = {**CONFIG, 'selection_lists': {'connector.series': {'list': 'Connector Series', 'per_item': True},
                                            'wire.insulation': {'list': 'Insulation Type', 'per_item': False}}}

    def test_snapped_to_list_spelling(self):
        lists = {'connector.series': ['DT', 'DTM'], 'wire.insulation': ['TXL', 'GXL']}
        connector = {**CONNECTOR, 'attributes': {'Series': 'Deutsch DT Series'}}
        self.assertEqual(dict(omg_parameters(connector, self.CONFIG, lists=lists))['Connector Series'], 'DT')
        wire = {**WIRE, 'attributes': {**WIRE['attributes'], 'Insulation Material': 'txl'}}
        self.assertEqual(dict(omg_parameters(wire, self.CONFIG, lists=lists))['Insulation Type'], 'TXL')

    def test_not_in_list_left_blank(self):
        lists = {'connector.series': ['DTM'], 'wire.insulation': ['GXL']}
        params = dict(omg_parameters(CONNECTOR, self.CONFIG, lists=lists))
        self.assertNotIn('Connector Series', params)
        self.assertNotIn('Insulation Type', dict(omg_parameters(WIRE, self.CONFIG, lists=lists)))

    def test_no_lists_unchanged(self):
        self.assertEqual(dict(omg_parameters(CONNECTOR, self.CONFIG))['Connector Series'], 'DT')


class ExternalMappingTests(unittest.TestCase):
    """The company's own lists: Mouser's word as OMG's External mappings say (saved there on purpose), else the
    list's own spelling; a word that's neither is left out and reported to OMG to map."""
    CONFIG = {**SelectionListTests.CONFIG,
              'list_owners': {'Connector Series': {'owner': 'yours', 'roles': ['connector.series']},
                              'Insulation Type': {'owner': 'omg', 'roles': ['wire.insulation']}},
              'external_mappings': {'connector.series': {'DT': 'Deutsch DT'}}}

    def test_mapping_first(self):
        lists = {'connector.series': ['Deutsch DT', 'DT'], 'wire.insulation': ['TXL']}
        self.assertEqual(dict(omg_parameters(CONNECTOR, self.CONFIG, lists=lists))['Connector Series'], 'Deutsch DT')

    def test_unmapped_word_reported(self):
        lists = {'connector.series': ['Deutsch DTM'], 'wire.insulation': ['GXL']}
        unmapped = []
        hd = {**CONNECTOR, 'mpn': 'HD16-5-16P', 'attributes': {'Series': 'HD'}}
        self.assertNotIn('Connector Series', dict(omg_parameters(hd, self.CONFIG, lists=lists, unmapped=unmapped)))
        omg_parameters(WIRE, self.CONFIG, lists=lists, unmapped=unmapped)      # OMG's own list - not reported
        self.assertEqual(unmapped, [{'role': 'connector.series', 'external': 'HD', 'example': 'HD16-5-16P'}])

    def test_report_never_raises(self):
        import sys
        import types
        from unittest import mock

        from . import mouser_parameters
        call = mock.Mock(side_effect=RuntimeError('down'))
        fake = types.ModuleType('part_setup')            # the real one needs InvenTree's Django
        fake.omg_call = call
        with mock.patch.dict(sys.modules, {f'{__package__}.part_setup': fake}):
            mouser_parameters.report_unmapped([{'role': 'connector.series', 'external': 'HD'}])
            mouser_parameters.report_unmapped([])
        self.assertEqual(call.call_count, 1)
        self.assertEqual(call.call_args[0][:2], ('post', '/api/parts/external-mappings/seen/'))


class SnapTests(unittest.TestCase):
    """selection_lists.snap - what the Part Setup panel does to a typed value."""

    def test_exact_only_fixes_case_and_dashes(self):
        from .selection_lists import snap
        self.assertEqual(snap('dt-16', ['DT-16'], exact=True), ('DT-16', []))
        self.assertEqual(snap('Deutsch DT', ['DT'], exact=True), ('Deutsch DT', ['Deutsch DT']))
        self.assertEqual(snap('dt, dtm', ['DT', 'DTM'], per_item=True, exact=True), ('DT, DTM', []))
        self.assertEqual(snap('anything', [], exact=True), ('anything', []))


class HarnessListingTests(unittest.TestCase):
    """Which Mouser order parts get OMG parameters (core.mouser_part_created)."""

    def test_harness_categories(self):
        for category in ('Automotive Connectors', 'Heavy Duty Power Connectors', 'Terminals', 'Hook-up Wire',
                         'Multi-Conductor Cables', 'Connector Accessories', 'Circular MIL Spec Contacts',
                         'D-Sub Standard Connectors'):
            self.assertTrue(harness_listing({'category': category}), category)

    def test_everything_else(self):
        for category in ('Resettable Fuses - PPTC', 'Fixed Terminal Blocks', 'Wirewound Resistors - Through Hole',
                         'Board to Board & Mezzanine Connectors', 'Crimpers / Crimping Tools', 'RF Connectors / Coaxial Connectors',
                         'USB Connectors', 'Modular Connectors / Ethernet Connectors', ''):
            self.assertFalse(harness_listing({'category': category}), category)
        self.assertFalse(harness_listing({}))



class DiodeTests(unittest.TestCase):
    def test_resistor_plug_and_resistor(self):
        plug = {'description': 'Terminating resistor plug, DT, 3 way, plug, 120 ohm', 'attributes': {'Series': 'DT'}}
        self.assertEqual(guess_component_type(plug), 'Resistor')
        self.assertEqual(omg_values(plug, 'Resistor').get('connector.side'), 'Plug')
        self.assertEqual(guess_component_type({'description': 'Resistor, 120 ohm, 0.5 W'}), 'Resistor')
        # a connector kit with its resistor is still the connector
        self.assertEqual(guess_component_type({'description': 'Connector kit, DT 3 way plug, J1939 with resistor'}),
                         'Connector')

    def test_diode_plug_and_inline_diode(self):
        plug = {'description': 'Diode plug, DT, 2 way, plug', 'attributes': {'Series': 'DT'}}
        self.assertEqual(guess_component_type(plug), 'Diode')
        self.assertEqual(omg_values(plug, 'Diode').get('connector.side'), 'Plug')   # its own side - fits a receptacle
        splice = {'description': 'Splice plug, DT, 12 way, receptacle', 'attributes': {'Series': 'DT'}}
        self.assertEqual(omg_values(splice, 'Splice Plug').get('connector.side'), 'Receptacle')
        self.assertEqual(guess_component_type({'description': 'Rectifier Diode 1A 1000V'}), 'Diode')


class KeyTests(unittest.TestCase):
    """Key / a lock's feature from a part number - OMG's connector_keys.from_part_number, the same rules."""

    def test_keys(self):
        from .mouser_parameters import key_from_part_number as k
        self.assertEqual(k('DT06-08SA'), {'connector.key': 'A'})
        self.assertEqual(k('DTM04-12PB'), {'connector.key': 'B'})
        self.assertEqual(k('DRC26-50S02'), {'connector.key': '02'})
        self.assertEqual(k('HDP26-24-23SN'), {})              # N is a seal size, not a key
        self.assertEqual(k('DT06-2S'), {})
        self.assertEqual(k('W2PB'), {'connector.key': 'B'})
        self.assertEqual(k('W2SD-P012'), {'connector.key': 'D', FEATURE: 'Enhanced seal'})   # for its Fits row
        self.assertEqual(k('W3S-1939'), {'connector.key': 'J1939'})
        self.assertEqual(k('W2S'), {})

    def test_mouser_import_gets_them(self):
        values = omg_values({'mpn': 'W2PB', 'description': 'Lock, DT, 2 way recept., B key', 'attributes': {}}, 'Lock')
        self.assertEqual(values['connector.key'], 'B')
        self.assertNotIn('connector.key', omg_values({'mpn': 'W2PB', 'description': 'x', 'attributes': {}}, 'Seal'))


class CleanKeyTests(unittest.TestCase):
    """A key kept as the key itself, upper case - OMG's connector_keys.clean, the same rule."""

    def test_spellings(self):
        for same in ('1', 'Coded 1', 'coded-1', '1 coded', 'Code 1', 'Key 1', 'Position 1', '-1'):
            self.assertEqual(clean_key(same), '1', same)
        for same in ('a', 'Key A', 'A-coded', 'keyed a'):
            self.assertEqual(clean_key(same), 'A', same)
        self.assertEqual(clean_key('J 1939'), 'J1939')
        for none in ('', 'None', 'No key', 'n/a', '-', 'Uncoded', 'Not keyed'):
            self.assertEqual(clean_key(none), '', none)


class FitsRowTests(unittest.TestCase):
    """An accessory's series / side / ways / key / feature become its Fits row (OMG's accessory_rules.fits_from_old)."""

    def test_as_fits(self):
        allowed = {'accessory.fits', 'accessory.exit_angle'}
        got = as_fits({'connector.series': 'DT', 'connector.side': 'Plug', 'accessory.ways': '2',
                       'connector.key': 'B', FEATURE: 'Enhanced seal', 'accessory.exit_angle': '90'}, allowed)
        self.assertEqual(got, {'accessory.fits': 'DT / 2 / Plug / / key B, Enhanced seal', 'accessory.exit_angle': '90'})
        self.assertEqual(as_fits({'connector.series': 'DT', 'connector.side': 'Both'}, allowed)['accessory.fits'], 'DT')
        plug_in = {'connector.series', 'connector.side', 'accessory.ways'}         # a splice plug keeps its own
        self.assertEqual(as_fits({'connector.series': 'DT', 'connector.side': 'Plug', FEATURE: 'x'}, plug_in),
                         {'connector.series': 'DT', 'connector.side': 'Plug'})

    def test_mouser_boot(self):
        config = {'profiles': {'Boot': {'required': ['accessory.fits'], 'optional': []}},
                  'roles': {'accessory.fits': {'template': 'Fits'}, 'part.component_type': {'template': 'Component Type'}}}
        data = {'mpn': 'DT2S-BT', 'description': 'Boot, DT, 2 way, plug', 'contact_count': 2,
                'attributes': {'Series': 'DT'}}
        self.assertIn(('Fits', 'DT / 2 / Plug'), omg_parameters(data, config, component_type='Boot'))
