"""
Relate contacts and blanks by series - the "Relate by series" tab of the OMG Parts dashboard item.

OMG only uses a connector's RELATED parts for its cavities: a connector whose Cavity Map says "1-12: DT-16 / mat"
needs the DT-16 contacts and a DT-16 blank related to it, or OMG's data check reports "no related DT-16 contact /
blank". This finds every such connector and the parts of its series (Contact Series compared OMG's way - one
norm_series call for everything) it isn't related to yet, for a person to tick and relate in one go.

  preview(config) -> {'items': [{part: {pk, name, description}, series: [..], add: [part info]}], 'skipped': [..]}
  apply(config, items) -> relates the ticked parts: [{part, add: [pks]}] -> {'related': n, 'connectors': n}

A pair a person said doesn't fit ("Not a match" - dismissed.py, models.OmgDismissed) isn't offered again; preview
lists them as 'ignored' so they can be brought back.

Pins and sockets don't swap: a contact is only offered to a connector that takes its kind - each Cavity Map range's
pins / sockets, else what OMG's library says its part number takes (DT04 pins, DRC16-40S sockets - one call for
every connector), else its Side (Receptacles pins, Plugs sockets). A contact or connector
whose kind can't be told is still offered, but not ticked ('unsure'). Blanks and seals fit either.

Left out: Deutsch junctions / splice / resistor plugs (bulk_fill.deutsch_special - nothing is crimped into
them), assemblies, and Solder cavities (no contacts). Nothing is ever un-related here.
"""
import re

from .bulk_fill import deutsch_special
from .pin_socket import (  # noqa: F401
    PIN,
    SOCKET,
    TAKES,
    connector_takes,
    contact_kind,
    map_kinds,
    stored_kind,
)

SOLDER = 'solder'

# what goes in a cavity - a connector or anything else with a Contact Series set is never offered
CAVITY_TYPES = {'contact', 'blank', 'seal'}


def map_series(text):
    """The contact series a Cavity Map names, in order, once each: "1-12: DT-16 / mat; A: HDP-16, HDP-20" ->
    ['DT-16', 'HDP-16', 'HDP-20'] (Solder left out - nothing to relate)."""
    out = []
    for entry in re.split(r'[;\n]+', str(text or '')):
        if ':' not in entry:
            continue
        series = entry.split(':', 1)[1].split('/', 1)[0]
        for item in re.split(r'[,|+]', series):
            item = item.strip()
            if item and item.lower() != SOLDER and item not in out:
                out.append(item)
    return out


def plan(connectors, by_key, keys, ignored=frozenset()):
    """
    [{part, series, add}] - for each connector {pk, name, description, map, related: {pks}, takes (what OMG's
    library says its part number takes), side} the parts of its
    series (by_key: {series key: [part info]}, keys: {series as written: key}) it isn't related to yet - but not
    a pair in ignored {(connector pk, part pk)}. Pure - no InvenTree.
    """
    out = []
    for c in connectors:
        if deutsch_special(c['name']):
            continue
        series = map_series(c['map'])
        takes = map_kinds(c['map'], c.get('takes', ''), c.get('side', ''))
        wanted, wrong, seen = [], [], set()
        for s in series:
            for p in by_key.get(keys.get(s), []):
                if p['pk'] == c['pk'] or p['pk'] in seen:
                    continue
                seen.add(p['pk'])
                if str(p.get('component_type') or '').lower() not in CAVITY_TYPES:
                    continue                    # e.g. a connector with a Contact Series on it by mistake
                kind = (stored_kind(p.get('contact.kind')) or contact_kind(p['name'], p.get('description', ''))
                        if p.get('component_type') == 'Contact' else '')
                if kind and takes and kind not in takes:
                    if p['pk'] in c['related']:
                        wrong.append(p)         # already related the wrong way round - for a person to undo
                    continue                    # a pin for a socket housing, or the other way round
                if p['pk'] in c['related'] or (c['pk'], p['pk']) in ignored:
                    continue
                wanted.append({**p, 'kind': kind,
                               'unsure': p.get('component_type') == 'Contact' and not (kind and takes)})
        takes = 'pins and socket' if len(takes) > 1 else next(iter(takes), '')     # the panel adds the last "s"
        if wanted or wrong:
            out.append({'part': {'pk': c['pk'], 'name': c['name'], 'description': c['description']},
                        'series': series, 'takes': takes, 'wrong': [{'pk': p['pk'], 'name': p['name']} for p in wrong], 'add': sorted(wanted, key=lambda p: (p.get('component_type', ''), p['name']))})
    return out


def _connectors(config):
    """Every active, non-assembly part whose Component Type is Connector and that has a Cavity Map."""
    from common.models import Parameter
    from django.db.models import Q
    from part.models import Part, PartRelated

    from .inventree_native_lookup import _part_content_type
    from .part_setup import _role_template
    ct = _part_content_type()
    type_name = _role_template(config, 'part.component_type')
    map_name = _role_template(config, 'connector.cavity_map')
    side_name = _role_template(config, 'connector.side')
    if not type_name or not map_name:
        return []
    connector_pks = set(Parameter.objects.filter(template__name__iexact=type_name, model_type=ct,
                                                 data__iexact='Connector').values_list('model_id', flat=True))
    maps = dict(Parameter.objects.filter(template__name__iexact=map_name, model_type=ct, model_id__in=connector_pks)
                .exclude(data='').values_list('model_id', 'data'))
    parts = Part.objects.filter(pk__in=list(maps), active=True, assembly=False).order_by('name')
    related = {pk: set() for pk in maps}
    for a, b in PartRelated.objects.filter(Q(part_1_id__in=list(maps)) | Q(part_2_id__in=list(maps))).values_list(
            'part_1_id', 'part_2_id'):
        related.setdefault(a, set()).add(b)
        related.setdefault(b, set()).add(a)
    sides = dict(Parameter.objects.filter(template__name__iexact=side_name, model_type=ct, model_id__in=list(maps))
                 .values_list('model_id', 'data')) if side_name else {}
    return [{'pk': p.pk, 'name': p.name, 'description': p.description or '', 'map': maps[p.pk],
             'side': sides.get(p.pk, ''), 'related': related.get(p.pk, set())} for p in parts]


def preview(config):
    """What would be related (see the module's notes) - writes nothing."""
    from .part_setup import _parts_of_series
    connectors = _connectors(config)
    all_series = sorted({s for c in connectors for s in map_series(c['map'])})
    if not all_series:
        return {'error': None, 'items': [], 'connectors_checked': len(connectors), 'skipped': [], 'ignored': []}
    by_key, keys, error = _parts_of_series(config, all_series)
    if error:
        return {'error': error, 'items': []}
    from .part_setup import omg_takes
    said, error = omg_takes([c['name'] for c in connectors])
    if error:
        return {'error': error, 'items': []}
    for c in connectors:
        c['takes'] = said.get(c['name'], '')
    from .dismissed import ignored, listing
    return {'error': None, 'items': plan(connectors, by_key, keys, ignored('relate')),
            'connectors_checked': len(connectors), 'ignored': listing('relate'),
            'skipped': [c['name'] for c in connectors if deutsch_special(c['name'])]}


def apply(config, items):
    """Relate the ticked parts: items [{part: pk, add: [pk]}]. Never un-relates anything. {'related', 'connectors'}"""
    from django.db import transaction
    from django.db.models import Q
    from part.models import Part, PartRelated
    related = connectors = 0
    touched = []
    with transaction.atomic():
        for item in items:
            part = Part.objects.filter(pk=int(item.get('part') or 0)).first()
            if part is None or deutsch_special(part.name):
                continue
            made = 0
            for pk in item.get('add') or []:
                pk = int(pk)
                if pk == part.pk or not Part.objects.filter(pk=pk).exists():
                    continue
                if PartRelated.objects.filter(Q(part_1=part, part_2_id=pk) | Q(part_2=part, part_1_id=pk)).exists():
                    continue
                PartRelated.objects.create(part_1=part, part_2_id=pk)     # each sends the event OMG listens for
                made += 1
            related += made
            connectors += bool(made)
            if made:
                touched.append(part.pk)
    if touched:                       # one refresh for the lot, besides each row's own event
        from .omg_refresh import notify
        notify(touched)
    return {'related': related, 'connectors': connectors}
