"""
A connector's Key kept the same in InvenTree as in OMG: typed straight into InvenTree ("coded 1", "Key a"), it's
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


def process_key_event(plugin, event, **kwargs):
    """Tidy a Key parameter just saved. Never raises."""
    try:
        from .gauge_autofill import _parameter_and_part
        from .mouser_parameters import clean_key
        param, part = _parameter_and_part(kwargs.get("id"))
        if param is None or part is None:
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
