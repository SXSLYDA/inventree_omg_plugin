"""
Relate contacts and blanks by series - the "Relate by series" tab of the OMG Parts dashboard item.

OMG only uses a connector's RELATED parts for its cavities: a connector whose Cavity Map says "1-12: DT-16 / mat"
needs the DT-16 contacts and a DT-16 blank related to it, or OMG's data check reports "no related DT-16 contact /
blank". This finds every such connector and the parts of its series (Contact Series compared OMG's way - one
norm_series call for everything) it isn't related to yet, for a person to tick and relate in one go.

  preview(config) -> {'items': [{part: {pk, name, description}, series: [..], add: [part info]}], 'skipped': [..]}
  apply(config, items) -> relates the ticked parts: [{part, add: [pks]}] -> {'related': n, 'connectors': n}

Pins and sockets don't swap: a contact is only offered to a connector that takes its kind - Deutsch P housings
(DT04, HDP24-...P) and Receptacles take pins, S housings (DT06, ...S) and Plugs take sockets. A contact or connector
whose kind can't be told is still offered, but not ticked ('unsure'). Blanks and seals fit either.

Left out: Deutsch junctions / splice / resistor plugs (bulk_fill.deutsch_special - nothing is crimped into
them), assemblies, and Solder cavities (no contacts). Nothing is ever un-related here.
"""
import re

from .bulk_fill import deutsch_special

SOLDER = 'solder'
PIN, SOCKET = 'pin', 'socket'
# what goes in a cavity - a connector or anything else with a Contact Series set is never offered
CAVITY_TYPES = {'contact', 'blank', 'seal'}

# Deutsch contacts: 0460 / 1060 = pin, 0462 / 1062 = socket
_DEUTSCH_CONTACT_KIND = re.compile(r'^(?:04|10)6([02])-')
# Deutsch housings: the letter after the way count - P = pins, S = sockets
_DEUTSCH_HOUSING_KIND = re.compile(r'^(?:DT[MP]?0[46]-0?\d{1,2}|DRC\d{2}-\d{2}|AEC\d{2}-\d{2}|HD1[046]-\d-\d+|'
                                   r'HD(?:P2|[BN]?3)[46]-\d{2}-\d{1,2})([PS])', re.I)
_SOCKET_WORDS = re.compile(r'\b(?:socket|female|receptacle contact)\b', re.I)
_PIN_WORDS = re.compile(r'\b(?:pin|male|tab)\b', re.I)


def contact_kind(name, description=''):
    """'pin', 'socket' or '' (can't tell) for a contact, from its Deutsch part number or its description."""
    m = _DEUTSCH_CONTACT_KIND.match(str(name or '').strip())
    if m:
        return PIN if m.group(1) == '0' else SOCKET
    text = str(description or '')
    socket, pin = bool(_SOCKET_WORDS.search(text)), bool(_PIN_WORDS.search(text))
    return SOCKET if socket and not pin else PIN if pin and not socket else ''


def connector_takes(name, side=''):
    """The contact kind a connector takes: its Deutsch part number's P / S, else its Side (Receptacle = pins,
    Plug = sockets - OMG's convention); '' when neither says."""
    m = _DEUTSCH_HOUSING_KIND.match(str(name or '').strip())
    if m:
        return PIN if m.group(1).upper() == 'P' else SOCKET
    return {'receptacle': PIN, 'plug': SOCKET}.get(str(side or '').strip().lower(), '')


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


def plan(connectors, by_key, keys):
    """
    [{part, series, add}] - for each connector {pk, name, description, map, related: {pks}} the parts of its
    series (by_key: {series key: [part info]}, keys: {series as written: key}) it isn't related to yet.
    Pure - no InvenTree.
    """
    out = []
    for c in connectors:
        if deutsch_special(c['name']):
            continue
        series = map_series(c['map'])
        takes = connector_takes(c['name'], c.get('side', ''))
        wanted, wrong, seen = [], [], set()
        for s in series:
            for p in by_key.get(keys.get(s), []):
                if p['pk'] == c['pk'] or p['pk'] in seen:
                    continue
                seen.add(p['pk'])
                if str(p.get('component_type') or '').lower() not in CAVITY_TYPES:
                    continue                    # e.g. a connector with a Contact Series on it by mistake
                kind = contact_kind(p['name'], p.get('description', '')) if p.get('component_type') == 'Contact' else ''
                if kind and takes and kind != takes:
                    if p['pk'] in c['related']:
                        wrong.append(p)         # already related the wrong way round - for a person to undo
                    continue                    # a pin for a socket housing, or the other way round
                if p['pk'] in c['related']:
                    continue
                wanted.append({**p, 'kind': kind,
                               'unsure': p.get('component_type') == 'Contact' and not (kind and takes)})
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
        return {'error': None, 'items': [], 'connectors_checked': len(connectors), 'skipped': []}
    by_key, keys, error = _parts_of_series(config, all_series)
    if error:
        return {'error': error, 'items': []}
    return {'error': None, 'items': plan(connectors, by_key, keys), 'connectors_checked': len(connectors),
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
