"""
Typed straight into InvenTree's Parameters tab, kept the way OMG keeps them:
  - pin lists (Resistor Pins, Diode Pins, Bussed Pins, Cavity Map): OMG's tidy rule - pins upper case
    ("(a, b) 120" -> "(A, B) 120 Ω"); a list that doesn't read is left for OMG's checks to say
  - a connector's Key: typed straight into InvenTree ("coded 1", "Key a"), it's
saved back as the key itself, upper case ("1", "A") - mouser_parameters.clean_key, OMG's connector_keys.clean rule.
"No key" / "None" / "n/a" take the parameter off (no Key = no key). OMG Setup's save and the Mouser fill already
write it that way; this catches an edit on InvenTree's own Parameters tab. Runs on the parameter-saved event.
"""
import logging

logger = logging.getLogger(__name__)


def key_template(plugin):
    """The Key template's name (OMG's part config), or None."""
    from .part_setup import omg_part_config
    config, _error = omg_part_config(plugin)
    return (((config or {}).get("roles") or {}).get("connector.key") or {}).get("template")


def _pin_role(plugin, template_name):
    """The pin role a template is OMG's name for, or None."""
    from .part_setup import PIN_ROLES, omg_part_config
    config, _error = omg_part_config(plugin)
    roles = (config or {}).get("roles") or {}
    wanted = template_name.strip().lower()
    return next((r for r in PIN_ROLES if str((roles.get(r) or {}).get("template") or "").strip().lower() == wanted), None)


def process_key_event(plugin, event, **kwargs):
    """Tidy a Key or pin-list parameter just saved. Never raises."""
    try:
        from .gauge_autofill import _parameter_and_part
        from .mouser_parameters import clean_key
        param, part = _parameter_and_part(kwargs.get("id"))
        if param is None or part is None:
            return
        role = _pin_role(plugin, param.template.name)
        if role and param.data:
            from .part_setup import tidy_pins
            tidy = tidy_pins(role, param.data)
            if tidy != param.data:
                type(param).objects.filter(pk=param.pk).update(data=tidy)      # no new event
                logger.info("OMG pin tidy: %s %s '%s' -> '%s'", part, param.template.name, param.data, tidy)
            return
        name = key_template(plugin)
        if not name or param.template.name.strip().lower() != name.strip().lower():
            return
        tidy = clean_key(param.data)
        if tidy == (param.data or ""):
            return
        if tidy:
            type(param).objects.filter(pk=param.pk).update(data=tidy)       # no new event
        else:
            type(param).objects.filter(pk=param.pk).delete()
        logger.info("OMG key tidy: %s %s '%s' -> '%s'", part, name, param.data, tidy or "(no key - removed)")
    except Exception:
        logger.exception("OMG key tidy failed for event %s %s", event, kwargs)
