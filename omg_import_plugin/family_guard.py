"""
A housing family's template (housing_families.py) is never the part that's picked: it's never stocked, bought,
sold or used in a BOM - every real housing is one of its variants, so what's picked is always the exact part (a
DT04-2P-E008 can never stand in for a DT04-2P - its heat-shrink rear takes a different boot).

  check_instance(instance)   ValidationMixin.validate_model_instance: a BOM line, supplier / manufacturer part, stock
                             item or sales order line on a template whose Component Type is Connector is refused.
Other templates (anything that isn't a connector housing) are left alone.
"""


def _family_template(part):
    """Is this part a connector housing family's template?"""
    if part is None or not getattr(part, 'is_template', False):
        return False
    from .inventree_native_lookup import get_part_parameter_str
    from .part_setup import _plugin, _role_template, omg_part_config
    config, _error = omg_part_config(_plugin())
    name = _role_template(config or {}, 'part.component_type') if config else 'Component Type'
    return (get_part_parameter_str(part, name) or '').strip().lower() == 'connector'


def check_instance(instance):
    from django.core.exceptions import ValidationError
    label = f"{instance._meta.app_label}.{instance._meta.model_name}"
    field, part = {
        'part.bomitem': ('sub_part', getattr(instance, 'sub_part', None)),
        'company.supplierpart': ('part', getattr(instance, 'part', None)),
        'company.manufacturerpart': ('part', getattr(instance, 'part', None)),
        'stock.stockitem': ('part', getattr(instance, 'part', None)),
        'order.salesorderlineitem': ('part', getattr(instance, 'part', None)),
    }.get(label, (None, None))
    if field is None or not _family_template(part):
        return
    what = {'part.bomitem': 'used in a BOM', 'company.supplierpart': 'bought (supplier part)',
            'company.manufacturerpart': 'given a manufacturer part', 'stock.stockitem': 'stocked',
            'order.salesorderlineitem': 'sold'}[label]
    raise ValidationError({field: f"{part.name} is a housing family's template - it isn't {what}. Pick the exact "
                                  f"part (one of its variants), so the right rear and boot go with it."})
