"""
Relate parts by OMG's rules - the "Relate" step of the OMG Parts dashboard item, and what auto-linking
(auto_link.py) adds by itself. OMG works the links out from its own copy of every part (its part_links.py) and
keeps Not a match and the auto-link log, so they survive a change of inventory; this is the InvenTree end:

  preview(config, only=None) -> OMG's plan: {'error', 'items': [{part: {pk, name, description}, series, takes,
                                wrong, add: [{pk, name, description, component_type, why, kind, unsure}]}],
                                'connectors_checked', 'ignored', 'skipped', 'auto_link'}
                                only: just the links of these parts (a connector's own, or the connectors a contact /
                                seal / blank / accessory goes with)
  apply(config, items, auto=False, user=None) -> relates the ticked parts here ([{part, add: [pks], why}]); OMG's copy
                                hears of them by the part refresh, and every link goes to OMG's link log (one batch a
                                press / run - undone there) by way of dismissed.remember / flush (kept here until OMG
                                has them)
                                -> {'related': n, 'connectors': n}
  sure_items(found)            preview's items as apply takes them - only the links OMG is sure of

Two kinds of link, one list per connector (OMG's rules): its contacts, seals and blanks by its Cavity Map's series
(pins and sockets never swapped; a contact whose kind can't be told is offered unticked), and the accessories /
plug-in parts / mating half its Fits rules give. Nothing is ever un-related here.
"""


NEEDS_API = 1                       # OMG's PART_LINKS_API this plugin needs (OMG v226)
_STATUS = {'at': 0.0, 'value': None}


def omg_status(force=False):
    """(OMG's /api/parts/links/status/, error) - error when OMG is too old for this plugin or can't be reached.
    Kept 5 minutes (force: ask again)."""
    import time

    from .part_setup import omg_call
    if not force and _STATUS['value'] is not None and time.time() - _STATUS['at'] < 300:
        return _STATUS['value']
    data, error, code = omg_call('get', '/api/parts/links/status/', with_status=True)
    if code == 404 or (data is not None and int(data.get('part_links_api') or 0) < NEEDS_API):
        error = "This plugin needs OMG v226 or later - update OMG first."
    result = (data if not error else None, error)
    if code is not None:                # only an answer is kept - OMG down is asked again next time
        _STATUS.update(at=time.time(), value=result)
    return result


def preview(config, only=None):
    """OMG's plan (see the module's notes) - writes nothing."""
    from .part_setup import omg_call
    _st, error = omg_status()
    if error:
        return {'error': error, 'items': []}
    params = {'only': ','.join(str(int(p)) for p in only)} if only else None
    if only is not None and not only:
        return {'error': None, 'items': [], 'ignored': [], 'skipped': [], 'auto_link': False}
    from .dismissed import RELATE, _waiting, flush
    flush()
    data, error = omg_call('get', '/api/parts/links/', params=params, timeout=90)
    if error:
        return {'error': f"OMG's links: {error}", 'items': []}
    waiting = {pair for a, b, _v in _waiting(RELATE) if b for pair in ((a, b), (b, a))}
    if waiting:                         # Not a match still on its way to OMG counts already
        for item in data.get('items') or []:
            item['add'] = [p for p in item['add'] if (item['part']['pk'], p['pk']) not in waiting]
        data['items'] = [i for i in data.get('items') or [] if i['add'] or i.get('wrong')]
    return {'error': None, **data}


def sure_items(found):
    out = []
    for item in found.get('items') or []:
        add = [p for p in item['add'] if not p.get('unsure')]
        if add:
            out.append({'part': item['part']['pk'], 'add': [p['pk'] for p in add],
                        'why': {str(p['pk']): p.get('why') or p.get('component_type') or '' for p in add}})
    return out


def apply(config, items, auto=False, user=None):
    """Relate the ticked parts: items [{part: pk, add: [pk], why: {pk: why}}]. Never un-relates anything. Each link
    made goes to OMG's link log under one batch (this press / this auto-link run), so it can be undone there."""
    import uuid

    from django.db import transaction
    from django.db.models import Q
    from part.models import Part, PartRelated

    from .dismissed import LINKED, RELATED, flush, remember
    batch = str(uuid.uuid4())
    related = connectors = 0
    touched = []
    with transaction.atomic():
        for item in items:
            part = Part.objects.filter(pk=int(item.get('part') or 0)).first()
            if part is None:
                continue
            why = item.get('why') or {}
            made = []
            for pk in item.get('add') or []:
                pk = int(pk)
                if pk == part.pk or not Part.objects.filter(pk=pk).exists():
                    continue
                if PartRelated.objects.filter(Q(part_1=part, part_2_id=pk) | Q(part_2=part, part_1_id=pk)).exists():
                    continue
                note = str(why.get(str(pk)) or why.get(pk) or '')[:500]
                PartRelated.objects.create(part_1=part, part_2_id=pk, note=note)    # each sends OMG's event
                remember(LINKED if auto else RELATED, part.pk, pk, note[:40], user, batch)
                made.append(pk)
            if made:
                related += len(made)
                connectors += 1
                touched.append(part.pk)
    if touched:
        from .omg_refresh import notify
        transaction.on_commit(flush)
        notify(touched)                 # OMG's copy: one refresh for the lot, besides each row's own event
    return {'related': related, 'connectors': connectors, 'batch': batch}
