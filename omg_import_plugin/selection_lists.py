"""
OMG's selection lists inside InvenTree (OMG sets them up - see OMG's
components/selection_lists.py and its Component Settings page).

OMG's part-profiles config says which list each parameter role uses:
config["selection_lists"] = {role: {"list": "Connector Series", "per_item": bool}}.

  - One value per part (Contact Series, Side...): OMG links the template to
    the list and InvenTree itself refuses anything else - nothing to do here.
  - Several values per part (Connector Series on an accessory, "DT, DTM"):
    InvenTree's lists hold one value, so validate_list_items() checks each
    value against the list when a part parameter is saved.

Also used to offer the lists in the OMG Part Setup panel, and to match
Mouser values to them (mouser_parameters.omg_parameters). add_option() puts a
new option in one of your lists from the panel - "+ Add" on a field - so a new
Connector Series doesn't mean a trip to OMG.
"""
from .selection_match import join_items, norm, split_items, suggest


def list_values(name):
    """Active values of the selection list called `name` ([] if there's no such list, or it's off)."""
    if not name:
        return []
    from common.models import SelectionList
    lst = SelectionList.objects.filter(name__iexact=name, active=True).first()
    return lst.get_choices(active=True) if lst else []


def role_list(config, role):
    """{"list", "per_item"} for a role, or None."""
    return ((config or {}).get("selection_lists") or {}).get(role)


def lists_for_roles(config):
    """{role: [values]} for every role whose list has values - for the Mouser auto-fill."""
    out = {}
    for role, meta in ((config or {}).get("selection_lists") or {}).items():
        values = list_values(meta.get("list"))
        if values:
            out[role] = values
    return out


def snap(value, values, per_item=False, exact=False):
    """
    `value` as the list's own spelling: "dt" -> "DT", "Deutsch DT" -> "DT"
    (exact=True: only differences of case / spaces / dashes). Several-value
    parameters are matched item by item. Returns (snapped text, [items that
    didn't match]). No list (values empty) = unchanged.
    """
    if not values or not str(value or "").strip():
        return value, []
    items = split_items(value) if per_item else [str(value).strip()]
    out, unknown = [], []
    for item in items:
        if exact:
            match = next((v for v in values if norm(v) == norm(item)), None)
        else:
            match = suggest(item, values)
        if match:
            out.append(match)
        else:
            unknown.append(item)
            out.append(item)
    return (join_items(out) if per_item else out[0]), unknown


def _role_for_template(config, template_name):
    key = str(template_name or "").strip().lower()
    for role, meta in ((config or {}).get("roles") or {}).items():
        if str(meta.get("template") or "").strip().lower() == key:
            return role
    return None


def validate_list_items(plugin, parameter, data):
    """
    ValidationMixin hook: a several-value parameter (e.g. Connector Series
    "DT, DTM") must only hold values from its selection list. Skipped when
    OMG's config can't be read, the list doesn't exist yet or is empty, so
    a missing setup never blocks saving. Returns None (other checks still run).
    """
    from django.core.exceptions import ValidationError

    from .part_setup import omg_part_config
    template = getattr(parameter, "template", None)
    if template is None or data in (None, ""):
        return None
    config, _error = omg_part_config(plugin)
    if not config:
        return None
    role = _role_for_template(config, template.name)
    meta = role_list(config, role) if role else None
    if not meta or not meta.get("per_item"):
        return None
    values = list_values(meta.get("list"))
    if not values:
        return None
    unknown = [item for item in split_items(data) if item not in values]
    if unknown:
        hints = [f"'{u}' - did you mean '{suggest(u, values)}'?" if suggest(u, values) else f"'{u}'" for u in unknown]
        raise ValidationError(
            f"Not in the {meta['list']} list: {', '.join(hints)}. Use values from the list, separated by commas "
            f"(add new ones in OMG: Component Settings > Data quality > Selection Lists).")
    return None


def list_owner(config, name):
    """'omg' / 'yours' for a list by name (OMG's config["list_owners"]), or None."""
    key = str(name or "").strip().lower()
    for list_name, meta in ((config or {}).get("list_owners") or {}).items():
        if list_name.strip().lower() == key:
            return (meta or {}).get("owner")
    return None


def add_option(config, role, value, force=False):
    """
    A new option for one of your lists (Connector Series, Contact Series, Insulation...), from a field in the OMG
    Setup panel - the same rules as OMG's selection_lists.add_option:
      already there in any spelling ("dt" = "DT")   {'value': the list's spelling, 'added': False}
      looks like one there ("Deutsch DT" -> "DT")   {'did_you_mean': 'DT', 'value': typed} - nothing added unless force
      new                                           {'value', 'added': True}
    Every answer has 'list' and 'values' (the list's active values afterwards). Raises ValueError for OMG's own lists
    (their words are OMG's), a field with no list, a list not set up or locked, a blank value or several at once.
    """
    meta = role_list(config, role)
    if not meta or not meta.get("list"):
        raise ValueError("That field has no selection list.")
    name = meta["list"]
    if list_owner(config, name) == "omg":
        raise ValueError(f"{name} is OMG's list - pick one of its values.")
    value = " ".join(str(value or "").split())[:255]
    if not value:
        raise ValueError("Type the new option first.")
    if meta.get("per_item") and len(split_items(value)) > 1:
        raise ValueError("Add one option at a time - the part can still have several.")
    from common.models import SelectionList, SelectionListEntry
    lst = SelectionList.objects.filter(name__iexact=name).first()
    if lst is None or not lst.active:
        raise ValueError(f"There's no {name} list in InvenTree yet - set the lists up on OMG's Component Settings > "
                         f"Selection Lists.")
    if lst.locked:
        raise ValueError(f"The {name} list is locked in InvenTree - unlock it to add options.")
    active = list(lst.get_choices(active=True))
    out = {"list": lst.name}
    same = next((v for v in active if norm(v) == norm(value)), None)
    if same:
        return {**out, "value": same, "added": False, "values": active}
    near = suggest(value, active)
    if near and not force:
        return {**out, "did_you_mean": near, "value": value, "values": active}
    off = next((e for e in lst.entries.filter(active=False) if norm(e.value) == norm(value)), None)
    if off:                                     # switched off once: back on, as it was spelt
        off.active = True
        off.save()
        value = off.value
    else:
        SelectionListEntry.objects.create(list=lst, value=value, label=value, active=True)
    return {**out, "value": value, "added": True, "values": list(lst.get_choices(active=True))}
