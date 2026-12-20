"""
Housing families - InvenTree's templates and variants for connector housings (the OMG Parts dashboard item's
"Housing families" step). OMG's library reads a housing's base from its part number (DT04-2P-E008 -> DT04-2P); every
housing of one base sits under one template:

  template  named by the setting OMG_TEMPLATE_NAME ("{base} family") - never stocked, bought, sold or used in a BOM
            (family_guard.py refuses those), no IPN. It holds what every version shares, copied from them: Component
            Type, Connector Series, Side, Contact Count, Key, Cavity Map, Required Accessories.
  variants  every real part, the plain DT04-2P included - each with its own Rear / Features, supplier parts and stock.

  preview(config) -> {'families': [{base, template: {pk, name} or None, name, members: [{pk, name, under}],
                       shared: {role: value}, copy: [{pk, name, role, value}]}], 'error'}
                     only families with something to do: a template to make, a part to put under it, or a
                     template value a variant doesn't have (offered to copy down)
  apply(config, families) -> {'templates': n, 'moved': n, 'copied': n, 'errors': [str]}
                     families: [{base, move: [pk], copy: [[pk, role]]}] - what was ticked

Nothing moves until ticked; a part already under another template is left alone (listed).
"""
SHARED_ROLES = ('part.component_type', 'connector.series', 'connector.side', 'connector.contact_count',
                'connector.key', 'connector.cavity_map', 'connector.required_accessories')


def _template_name(base):
    from .part_setup import _plugin
    plugin = _plugin()
    pattern = (plugin.get_setting("OMG_TEMPLATE_NAME") if plugin else "") or "{base} family"
    return pattern.replace("{base}", base) if "{base}" in pattern else f"{base} {pattern}".strip()


def _values(config, pks):
    """{pk: {role: value}} for the shared roles."""
    from common.models import Parameter

    from .inventree_native_lookup import _part_content_type
    from .part_setup import _role_template
    names = {(_role_template(config, r) or '').lower(): r for r in SHARED_ROLES if _role_template(config, r)}
    out = {pk: {} for pk in pks}
    for pk, name, data in Parameter.objects.filter(model_type=_part_content_type(), model_id__in=list(pks)) \
            .values_list('model_id', 'template__name', 'data'):
        role = names.get(str(name or '').lower())
        if role and str(data or '').strip():
            out[pk][role] = str(data).strip()
    return out


def _connectors(config):
    from common.models import Parameter
    from part.models import Part

    from .inventree_native_lookup import _part_content_type
    from .part_setup import _role_template
    type_name = _role_template(config, 'part.component_type')
    pks = Parameter.objects.filter(template__name__iexact=type_name, model_type=_part_content_type(),
                                   data__iexact='Connector').values_list('model_id', flat=True)
    return list(Part.objects.filter(pk__in=list(pks), active=True, assembly=False).select_related('variant_of'))


def plan(parts, decoded, values, template_name):
    """
    The families (see the module's notes) from: parts [{pk, name, is_template, variant_of (pk or None)}], decoded
    {name: base or ''}, values {pk: {role: value}}, template_name(base) -> name. Pure.
    """
    by_name = {p['name'].strip().upper(): p for p in parts}
    groups = {}
    for p in parts:
        if p['is_template']:
            continue
        base = (decoded.get(p['name']) or '').upper()
        if base:
            groups.setdefault(base, []).append(p)
    out = []
    for base, members in sorted(groups.items()):
        name = template_name(base)
        template = by_name.get(name.strip().upper())
        template = template if template and template['is_template'] else None
        shared = {}
        for role in SHARED_ROLES:
            seen = {values.get(m['pk'], {}).get(role) or None for m in members}     # every version the same
            if len(seen) == 1 and None not in seen:
                shared[role] = seen.pop()
        rows = []
        for m in sorted(members, key=lambda m: m['name']):
            under = 'here' if template and m['variant_of'] == template['pk'] else ('other' if m['variant_of'] else '')
            rows.append({'pk': m['pk'], 'name': m['name'], 'under': under})
        copy = []
        if template:
            mine = values.get(template['pk'], {})
            for m in members:
                if m['variant_of'] != template['pk']:
                    continue
                for role, value in mine.items():
                    if role != 'part.component_type' and values.get(m['pk'], {}).get(role) != value:
                        copy.append({'pk': m['pk'], 'name': m['name'], 'role': role, 'value': value})
        if (template is None and len(members) > 0) or any(r['under'] == '' for r in rows) or copy:
            out.append({'base': base, 'name': name, 'template': template and {'pk': template['pk'], 'name': template['name']},
                        'members': rows, 'shared': shared, 'copy': copy})
    return out


def preview(config):
    from .part_setup import omg_rules
    parts = _connectors(config)
    from part.models import Part
    templates = list(Part.objects.filter(is_template=True, active=True))
    rows = [{'pk': p.pk, 'name': p.name, 'is_template': p.is_template, 'variant_of': p.variant_of_id}
            for p in {**{t.pk: t for t in templates}, **{p.pk: p for p in parts}}.values()]
    names = [p.name for p in parts if not p.is_template]
    answers, error = omg_rules(decode=names) if names else ({'decode': {}}, None)
    if error:
        return {'error': f"OMG's part-number patterns: {error}", 'families': []}
    decoded = {n: (d or {}).get('base') or '' for n, d in ((answers or {}).get('decode') or {}).items()}
    values = _values(config, [r['pk'] for r in rows])
    return {'error': None, 'families': plan(rows, decoded, values, _template_name)}


def apply(config, families):
    """Make the ticked families (see the module's notes) - each family all or nothing."""
    from django.core.exceptions import ValidationError
    from django.db import transaction
    from part.models import Part

    from .part_setup import _role_template, _set_parameter, _template
    found = {f['base']: f for f in preview(config)['families']}
    done = {'templates': 0, 'moved': 0, 'copied': 0, 'errors': []}
    touched = []
    for ask in families or []:
        fam = found.get(str(ask.get('base') or '').upper())
        if fam is None:
            continue
        move = {int(p) for p in ask.get('move') or []} & {m['pk'] for m in fam['members'] if m['under'] == ''}
        copy = {(int(pk), role) for pk, role in (ask.get('copy') or [])}
        try:
            with transaction.atomic():
                template = Part.objects.filter(pk=fam['template']['pk']).first() if fam['template'] else None
                if template is None and move:
                    first = Part.objects.get(pk=min(move))
                    template = Part.objects.create(
                        name=fam['name'], description=f"{fam['base']} - housing family (template: its versions are the "
                                                      f"parts)", category=first.category, is_template=True,
                        purchaseable=False, salable=False, component=True, active=True, IPN='')
                    for role, value in fam['shared'].items():
                        name = _role_template(config, role)
                        t = _template(name) if name else None
                        if t is not None:
                            _set_parameter(template, t, value)
                    done['templates'] += 1
                for pk in move:
                    part = Part.objects.get(pk=pk)
                    part.variant_of = template
                    part.save()
                    done['moved'] += 1
                    touched.append(pk)
                for row in fam['copy']:
                    if (row['pk'], row['role']) not in copy:
                        continue
                    t = _template(_role_template(config, row['role']))
                    if t is not None:
                        _set_parameter(Part.objects.get(pk=row['pk']), t, row['value'])
                        done['copied'] += 1
                        touched.append(row['pk'])
                if template is not None:
                    touched.append(template.pk)
        except (ValidationError, Part.DoesNotExist) as exc:
            done['errors'].append(f"{fam['name']}: " + "; ".join(getattr(exc, 'messages', [str(exc)])))
    if touched:
        from .omg_refresh import notify
        notify(touched)
    return done
