"""
Auto-linking's sure links (relate_series.sure_items) and housing families (housing_families.plan)
- pure, no database: python -m unittest omg_import_plugin.test_fit_links from the repo root.
"""
import unittest

from django.conf import settings

if not settings.configured:
    settings.configure()

from .housing_families import plan as families


class SureItemsTests(unittest.TestCase):
    """OMG's plan turned into what auto-linking makes: only the links OMG is sure of."""

    def test_unsure_left_out(self):
        from .relate_series import sure_items
        found = {'items': [{'part': {'pk': 1}, 'add': [{'pk': 10, 'why': 'Contact'}, {'pk': 11, 'unsure': True},
                                                       {'pk': 12, 'component_type': 'Boot'}]},
                           {'part': {'pk': 2}, 'add': [{'pk': 13, 'unsure': True}]}]}
        self.assertEqual(sure_items(found), [{'part': 1, 'add': [10, 12], 'why': {'10': 'Contact', '12': 'Boot'}}])


class FamilyTests(unittest.TestCase):
    def part(self, pk, name, template=False, under=None):
        return {'pk': pk, 'name': name, 'is_template': template, 'variant_of': under}

    def test_new_family(self):
        parts = [self.part(1, 'DT04-2P'), self.part(2, 'DT04-2P-E008'), self.part(3, 'DT06-2S-E004')]
        decoded = {'DT04-2P': 'DT04-2P', 'DT04-2P-E008': 'DT04-2P', 'DT06-2S-E004': 'DT06-2S'}
        values = {1: {'connector.series': 'DT', 'connector.side': 'Receptacle'},
                  2: {'connector.series': 'DT', 'connector.side': 'Receptacle', 'connector.key': ''}}
        got = {f['base']: f for f in families(parts, decoded, values, lambda b: f'{b} family')}
        dt = got['DT04-2P']
        self.assertEqual((dt['name'], dt['template']), ('DT04-2P family', None))
        self.assertEqual([m['pk'] for m in dt['members']], [1, 2])           # the plain one is a variant too
        self.assertEqual(dt['shared'], {'connector.series': 'DT', 'connector.side': 'Receptacle'})

    def test_existing_family_offers_its_values(self):
        parts = [self.part(9, 'DT04-2P family', template=True), self.part(1, 'DT04-2P', under=9),
                 self.part(2, 'DT04-2P-E008', under=None), self.part(4, 'DT04-2P-E005', under=7)]
        decoded = {'DT04-2P': 'DT04-2P', 'DT04-2P-E008': 'DT04-2P', 'DT04-2P-E005': 'DT04-2P'}
        values = {9: {'connector.cavity_map': '1-2: DT-16 / mat / pins'}, 1: {}}
        fam = families(parts, decoded, values, lambda b: f'{b} family')[0]
        self.assertEqual(fam['template'], {'pk': 9, 'name': 'DT04-2P family'})
        self.assertEqual({m['pk']: m['under'] for m in fam['members']}, {1: 'here', 2: '', 4: 'other'})
        self.assertEqual([(c['pk'], c['role']) for c in fam['copy']], [(1, 'connector.cavity_map')])

    def test_nothing_to_do(self):
        parts = [self.part(9, 'DT04-2P family', template=True), self.part(1, 'DT04-2P', under=9)]
        self.assertEqual(families(parts, {'DT04-2P': 'DT04-2P'}, {}, lambda b: f'{b} family'), [])


if __name__ == '__main__':
    unittest.main()


class WaitingNotAMatchTests(unittest.TestCase):
    """A Not a match still on its way to OMG already counts - Relate doesn't offer it meanwhile."""

    def test_preview_leaves_out_waiting_pairs(self):
        from unittest import mock

        from . import dismissed, part_setup, relate_series
        plan = {'items': [{'part': {'pk': 1}, 'add': [{'pk': 10}, {'pk': 11}], 'wrong': []},
                          {'part': {'pk': 2}, 'add': [{'pk': 12}], 'wrong': []}], 'auto_link': True}
        with mock.patch.object(dismissed, 'flush'), \
                mock.patch.object(relate_series, 'omg_status', return_value=({'part_links_api': 1}, None)), \
                mock.patch.object(dismissed, '_waiting', return_value=[(10, 1, ''), (2, 12, '')]), \
                mock.patch.object(part_setup, 'omg_call', return_value=(plan, None)):
            got = relate_series.preview(None)
        self.assertEqual([(i['part']['pk'], [a['pk'] for a in i['add']]) for i in got['items']], [(1, [11])])


class OmgStatusTests(unittest.TestCase):
    """The plugin says plainly when OMG is too old, and doesn't keep an OMG-down answer."""

    def test_too_old_and_down(self):
        from unittest import mock

        from . import part_setup, relate_series
        with mock.patch.object(part_setup, 'omg_call', return_value=(None, 'not found', 404)):
            self.assertIn('needs OMG v226', relate_series.omg_status(force=True)[1])
        with mock.patch.object(part_setup, 'omg_call', return_value=({'part_links_api': 0}, None, 200)):
            self.assertIn('needs OMG v226', relate_series.omg_status(force=True)[1])
        with mock.patch.object(part_setup, 'omg_call', return_value=({'part_links_api': 1}, None, 200)):
            self.assertEqual(relate_series.omg_status(force=True), ({'part_links_api': 1}, None))
        with mock.patch.object(part_setup, 'omg_call', return_value=(None, "Couldn't reach OMG", None)):
            self.assertEqual(relate_series.omg_status(force=True)[1], "Couldn't reach OMG")
            self.assertEqual(relate_series.omg_status()[0], {'part_links_api': 1})     # the last answer kept


class FlushPayloadTests(unittest.TestCase):
    """What the outbox sends: Not a match as rows, links grouped by part under their batch."""

    def test_payloads(self):
        from types import SimpleNamespace as R

        from .dismissed import _payload
        path, body = _payload('relate', [R(part_id=1, other_id=2, value='', batch='')])
        self.assertEqual((path, body), ('/api/parts/links/dismissed/', {'kind': 'relate', 'rows': [
            {'part': 1, 'other': 2, 'value': ''}]}))
        path, body = _payload('related', [R(part_id=1, other_id=2, value='Boot', batch='b1'),
                                          R(part_id=1, other_id=3, value='', batch='b1')])
        self.assertEqual((path, body['items'], body['auto'], body['written'], body['batch']),
                         ('/api/parts/links/', [{'part': 1, 'add': [2, 3], 'why': {'2': 'Boot', '3': ''}}], False,
                          True, 'b1'))
