"""
An accessory's Fits rows, and a housing's Rear, typed straight into InvenTree must read OMG's way - the same check
OMG Setup's save makes (OMG's tidy rule: /api/parts/rules/ "tidy"). Without it a row OMG can't read sits on the part
and the accessory silently fits nothing. Never blocks when OMG can't be reached.

  validate_fits(plugin, parameter, data)   the ValidationMixin hook
"""

ROLES = ("accessory.fits", "connector.rear")


def validate_fits(plugin, parameter, data):
    """ValidationMixin hook for the Fits and Rear templates. Returns None (other checks still run)."""
    from django.core.exceptions import ValidationError

    from .part_setup import omg_part_config, tidy_fit
    from .selection_lists import _role_for_template
    template = getattr(parameter, "template", None)
    if template is None or data in (None, ""):
        return
    config, _error = omg_part_config(plugin)
    role = _role_for_template(config, template.name) if config else None
    if role not in ROLES:
        return
    _value, problems = tidy_fit(role, data)
    if problems:
        hint = ("one rule per row - series / size / side / rear / needs, e.g. DT / 2-4 / Plug / Heat-shrink; "
                "DTM / 6 - or edit them on the OMG Setup panel" if role == "accessory.fits"
                else "Standard, End cap, Heat-shrink, DIN backshell or Threaded")
        raise ValidationError(f"{template.name}: " + "; ".join(problems) + f". {hint}.")
    return
