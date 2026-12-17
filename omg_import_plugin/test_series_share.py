"""
Share series (series_share.plan) - seals / blanks / accessories of one family offered the series others of it also
fit. Pure, no database: python -m unittest omg_import_plugin.test_series_share from the repo root.
"""
import unittest

from django.conf import settings

if not settings.configured:
    settings.configure()

from .series_share import plan

KEYS = {'BDK 2.8': 'bdk28', 'bdk-2.8': 'bdk28', 'MCP 2.8': 'mcp28', 'MQS': 'mqs'}


def part(pk, name, listed, kind='Seal', role='part.contact_series'):
    return {'pk': pk, 'name': name, 'type': kind, 'role': role, 'listed': listed}


class SeriesShareTests(unittest.TestCase):
    def test_family_shares(self):
        parts = [part(1, 'Seal A', ['BDK 2.8']), part(2, 'Seal B', ['bdk-2.8', 'MCP 2.8'])]
        out = plan(parts, KEYS)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]['part']['pk'], 1)
        self.assertEqual(out[0]['add'], [{'series': 'MCP 2.8', 'from': ['Seal B']}])

    def test_other_families_and_types_kept_apart(self):
        parts = [part(1, 'Seal A', ['BDK 2.8']), part(2, 'Blank B', ['BDK 2.8', 'MCP 2.8'], 'Blank'),
                 part(3, 'Seal C', ['MQS']), part(4, 'Seal D', ['MCP 2.8', 'MQS'])]
        self.assertEqual(plan(parts, KEYS), [])        # a blank isn't a seal; D is made for MCP, not MQS

    def test_series_written_differently_already_listed(self):
        parts = [part(1, 'Seal A', ['BDK 2.8', 'mcp 2.8']), part(2, 'Seal B', ['BDK 2.8', 'MCP 2.8'])]
        self.assertEqual(plan(parts, {**KEYS, 'mcp 2.8': 'mcp28'}), [])

    def test_ignored(self):
        parts = [part(1, 'Seal A', ['BDK 2.8']), part(2, 'Seal B', ['BDK 2.8', 'MCP 2.8']),
                 part(3, 'Seal C', ['BDK 2.8', 'MQS'])]
        out = plan(parts, KEYS, ignored={(1, 'MCP 2.8')})
        by_pk = {o['part']['pk']: [a['series'] for a in o['add']] for o in out}
        self.assertEqual(by_pk, {1: ['MQS'], 2: ['MQS'], 3: ['MCP 2.8']})

    def test_boots_by_connector_series(self):
        parts = [part(1, 'Boot 2', ['DT'], 'Boot', 'connector.series'),
                 part(2, 'Boot 3', ['DT', 'DTP'], 'Boot', 'connector.series')]
        self.assertEqual(plan(parts, {})[0]['add'][0]['series'], 'DTP')


if __name__ == '__main__':
    unittest.main()
