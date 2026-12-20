"""
Share series - the OMG Parts dashboard item's "Share series" step (Fill & relate).

A seal or blank can list several Contact Series - the one it's made for first, then any
others it also fits ("BDK 2.8, MCP 2.8"). Parts made for the same series usually fit the same others - one family in
different sizes - so when seal B (BDK 2.8, MCP 2.8) says it also fits MCP 2.8 and seal A (BDK 2.8) doesn't, this
offers adding MCP 2.8 to seal A. Nothing is ticked to start: a person ticks what's true, and "Not a match" stops one
being offered again (dismissed.py).

Groups: the same Component Type and the same first series (compared OMG's way - one norm_series call). Contacts and
connectors keep one series and are left out; an accessory (boot, lock ...) says what it fits in its Fits rows - one
row per series and size, edited on its OMG Setup panel - so it isn't shared here.

  plan(parts, keys, ignored) -> [{part, type, listed, add: [{series, from: [names]}]}]     pure
  preview(config) -> {'items', 'ignored', 'checked', 'error'}
  apply(config, items [{part, add: [series]}]) -> {'parts': n, 'added': n}
"""
CONTACT_SERIES_TYPES = ('seal', 'blank')


def plan(parts, keys, ignored=frozenset()):
    """
    parts: [{pk, name, type, role, listed: [series as written]}]; keys: {series as written: OMG's key}; ignored:
    {(part pk, series upper)}. For each part, the series others of its group (type, role and first series) also
    fit that it doesn't list - with who lists them.
    """
    def key(series):
        return keys.get(series) or series.strip().upper()

    groups = {}
    for p in parts:
        if p['listed']:
            groups.setdefault((p['type'].lower(), p['role'], key(p['listed'][0])), []).append(p)
    out = []
    for (_type, _role, own), members in sorted(groups.items()):
        if len(members) < 2:
            continue
        others = {}                                  # key -> (as first written, [names listing it])
        for p in members:
            for series in p['listed'][1:]:
                k = key(series)
                if k != own:
                    others.setdefault(k, (series, []))[1].append(p['name'])
        for p in sorted(members, key=lambda m: m['name']):
            has = {key(s) for s in p['listed']}
            add = [{'series': written, 'from': sorted(names)} for k, (written, names) in sorted(others.items())
                   if k not in has and (p['pk'], written.strip().upper()) not in ignored]
            if add:
                out.append({'part': {'pk': p['pk'], 'name': p['name'], 'description': p.get('description', '')},
                            'type': p['type'], 'listed': p['listed'], 'add': add})
    return out


def _parts(config):
    """[{pk, name, description, type, role, template, listed}] - every active seal and blank with a Contact Series
    set, as written."""
    from common.models import Parameter
    from part.models import Part

    from .inventree_native_lookup import _part_content_type
    from .part_setup import _role_template, split_series
    ct = _part_content_type()
    type_name = _role_template(config, 'part.component_type')
    if not type_name:
        return []
    types = dict(Parameter.objects.filter(template__name__iexact=type_name, model_type=ct)
                 .values_list('model_id', 'data'))
    by_role = {}
    for pk, ctype in types.items():
        t = str(ctype or '').strip().lower()
        role = 'part.contact_series' if t in CONTACT_SERIES_TYPES else None
        if role:
            by_role.setdefault(role, []).append(pk)
    out = []
    for role, pks in by_role.items():
        name = _role_template(config, role)
        if not name:
            continue
        values = dict(Parameter.objects.filter(template__name__iexact=name, model_type=ct, model_id__in=pks)
                      .exclude(data='').values_list('model_id', 'data'))
        for part in Part.objects.filter(pk__in=list(values), active=True).only('pk', 'name', 'description'):
            out.append({'pk': part.pk, 'name': part.name, 'description': part.description or '',
                        'type': str(types[part.pk]).strip(), 'role': role, 'template': name,
                        'listed': split_series(values[part.pk])})
    return out


def preview(config):
    """What could be shared (see the module's notes) - writes nothing."""
    from .dismissed import OmgUnreachable, ignored, listing
    from .part_setup import omg_rules
    parts = _parts(config)
    written = sorted({s for p in parts for s in p['listed']})
    keys = {}
    if written:
        answers, error = omg_rules(norm_series=written)
        if error:
            return {'error': error, 'items': [], 'ignored': [], 'checked': 0}
        keys = answers.get('norm_series') or {}
    try:
        skip, shown = ignored('series'), listing('series')
    except OmgUnreachable as exc:          # can't check what was said no to - offer nothing
        return {'error': str(exc), 'items': [], 'ignored': [], 'checked': 0}
    return {'error': None, 'items': plan(parts, keys, skip), 'ignored': shown,
            'checked': len(parts)}


def apply(config, items):
    """Add the ticked series to each part's own list (after what's there). {'parts': n, 'added': n}"""
    from common.models import Parameter
    from django.db import transaction

    from .inventree_native_lookup import _part_content_type
    from .part_setup import split_series
    parts = {p['pk']: p for p in _parts(config)}
    ct = _part_content_type()
    added = changed = 0
    touched = []
    with transaction.atomic():
        for item in items or []:
            try:
                pk = int(item.get('part'))
            except (TypeError, ValueError, AttributeError):
                continue
            p = parts.get(pk)
            if p is None:
                continue
            param = Parameter.objects.filter(template__name__iexact=p['template'], model_type=ct, model_id=pk).first()
            if param is None:
                continue
            listed = split_series(param.data)
            have = {s.upper() for s in listed}
            new = [s for s in (str(x).strip() for x in item.get('add') or []) if s and s.upper() not in have]
            new = list(dict.fromkeys(new))
            if not new:
                continue
            param.data = ', '.join(listed + new)
            param.save()                             # sends the change OMG listens for, like an edit by hand
            added += len(new)
            changed += 1
            touched.append(pk)
    if touched:
        from .omg_refresh import notify
        notify(touched)
    return {'parts': changed, 'added': added}
