"""
Keeps OMG's selection lists sound when they're edited in InvenTree (OMG > Component Settings > Data quality is the
other place to change them). OMG's part-profiles config says which lists OMG uses and who owns each:
config["list_owners"] = {list name: {"owner": "omg" | "yours", "values": OMG's words, "per_item", "roles"}}.

  OMG's lists (Component Type, Side, Exit Angle, Exit Direction, Wire Colour ...)
      OMG's code relies on these exact words, so InvenTree refuses a value that isn't one of OMG's, renaming or
      switching off one OMG uses, and deleting one. OMG's own Set up lists only ever makes them match - allowed.
  Your lists (Connector Series, Contact Series, Insulation ...)
      Renaming a value carries it to every part that has it (a several-value parameter: just that item), and OMG is
      told about those parts. Switching off or deleting a value parts still use is refused, naming how many.
  The lists themselves: renaming, switching off or deleting one OMG uses is refused - OMG finds them by name.

Django signals on InvenTree's SelectionList / SelectionListEntry (they have no plugin validation of their own): a
refusal is a ValidationError, which InvenTree's API returns as a 400 with the message. Never blocks anything when
OMG's config can't be read, or the plugin is off.
"""
import logging

logger = logging.getLogger(__name__)

SLUG = "omg-harness-import"
ENTRY, LIST = "common.SelectionListEntry", "common.SelectionList"


def _config(force=False):
    """OMG's part config (cached by part_setup; force: read afresh) - None when the plugin is off or OMG can't be
    read."""
    from plugin.registry import registry

    from .part_setup import omg_part_config
    plugin = registry.get_plugin(SLUG, active=True)
    if plugin is None:
        return None
    config, _error = omg_part_config(plugin, force=force)
    return config


def _meta(config, list_name):
    """The list's entry in config["list_owners"] (case-insensitive name), or None."""
    key = str(list_name or "").strip().lower()
    return next((m for name, m in ((config or {}).get("list_owners") or {}).items() if name.strip().lower() == key),
                None)


def _templates(config, meta):
    """The parameter templates that use the list."""
    from common.models import ParameterTemplate
    names = [((config.get("roles") or {}).get(role) or {}).get("template") for role in meta.get("roles") or []]
    names = [n for n in names if n]
    if not names:
        return ParameterTemplate.objects.none()
    from django.db.models import Q
    q = Q()
    for n in names:
        q |= Q(name__iexact=n)
    return ParameterTemplate.objects.filter(q)


def _holding(config, meta, value):
    """The part parameters holding `value` (a several-value parameter: as one of its items)."""
    from common.models import Parameter

    from .inventree_native_lookup import _part_content_type
    from .selection_match import split_items
    rows = Parameter.objects.filter(template__in=_templates(config, meta), model_type=_part_content_type())
    if meta.get("per_item"):
        return [p for p in rows.filter(data__icontains=value) if value in split_items(p.data)]
    return list(rows.filter(data=value))


def _refuse(text):
    from django.core.exceptions import ValidationError
    raise ValidationError(text)


def _where(meta):
    return ("OMG > Component Settings > Data quality" if meta.get("owner") != "omg"
            else "OMG (Component Settings > Part types / Options > Colours) - its Set up lists puts them here")


def entry_saving(instance):
    """Before a list value is saved: refuse what would break OMG; note a rename to carry to the parts."""
    from common.models import SelectionListEntry
    config = _config()
    meta = _meta(config, instance.list.name) if config else None
    if meta is None:
        return
    old = SelectionListEntry.objects.filter(pk=instance.pk).first() if instance.pk else None
    renamed = old is not None and old.value != instance.value
    off = old is not None and old.active and not instance.active
    name = instance.list.name
    if meta.get("owner") == "omg":
        words = meta.get("values") or []
        stale = (instance.active and instance.value not in words) or (
            old is not None and (renamed or off) and old.value in words)
        if stale:       # OMG may have just changed its words (a Part Type added or renamed in OMG) - read them afresh
            fresh = _meta(_config(force=True), name)
            words = (fresh or meta).get("values") or []
        if instance.active and instance.value not in words:
            _refuse(f"{name} is OMG's list - '{instance.value}' isn't one of OMG's values ({', '.join(words)}). "
                    f"Its values are changed in {_where(meta)}.")
        if old is not None and (renamed or off) and old.value in words:
            _refuse(f"{name} is OMG's list and OMG uses '{old.value}' - it can't be renamed or switched off here.")
        return
    if off:
        n = len(_holding(config, meta, old.value))
        if n:
            _refuse(f"{n} part{'s use' if n != 1 else ' uses'} '{old.value}' - change {'them' if n != 1 else 'it'} "
                    f"first, or rename the value ({_where(meta)}).")
    if renamed:
        instance._omg_rename = (old.value, instance.value, config, meta)


def entry_saved(instance):
    """After a rename of one of your list's values: every part that had the old value gets the new one."""
    move = getattr(instance, "_omg_rename", None)
    if not move:
        return
    instance._omg_rename = None
    old, new, config, meta = move
    from django.db import transaction

    from .selection_match import join_items, split_items
    parts = set()
    for param in _holding(config, meta, old):
        param.data = join_items(new if v == old else v for v in split_items(param.data)) if meta.get("per_item") else new
        param.save(update_fields=["data"])      # no full_clean - the list already has the new value
        parts.add(param.model_id)
    if parts:
        logger.info("Selection list %s: '%s' renamed '%s' on %s part(s)", instance.list.name, old, new, len(parts))
        from .omg_refresh import notify
        transaction.on_commit(lambda: notify(parts))


def entry_deleting(instance):
    """Before a list value is deleted: OMG's values and values in use stay."""
    config = _config()
    meta = _meta(config, instance.list.name) if config else None
    if meta is None:
        return
    if meta.get("owner") == "omg":
        if instance.value in (meta.get("values") or []):
            meta = _meta(_config(force=True), instance.list.name) or meta      # its words afresh (a type deleted)
        if instance.value in (meta.get("values") or []):
            _refuse(f"{instance.list.name} is OMG's list and OMG uses '{instance.value}' - it can't be deleted.")
        return
    n = len(_holding(config, meta, instance.value))
    if n:
        _refuse(f"{n} part{'s use' if n != 1 else ' uses'} '{instance.value}' - change {'them' if n != 1 else 'it'} "
                f"first, or rename the value ({_where(meta)}).")


def list_saving(instance):
    """A list OMG uses keeps its name and stays on."""
    from common.models import SelectionList
    if not instance.pk:
        return
    old = SelectionList.objects.filter(pk=instance.pk).first()
    if old is None or (old.name == instance.name and (instance.active or not old.active)):
        return
    config = _config()
    if config and _meta(config, old.name):
        _refuse(f"OMG uses the {old.name} list and finds it by name - it can't be renamed or switched off.")


def list_deleting(instance):
    config = _config()
    if config and _meta(config, instance.name):
        _refuse(f"OMG uses the {instance.name} list - it can't be deleted.")


def _label(sender):
    return getattr(getattr(sender, "_meta", None), "label", "")


def _pre_save(sender, instance, **kwargs):
    label = _label(sender)
    if label == ENTRY:
        entry_saving(instance)
    elif label == LIST:
        list_saving(instance)


def _post_save(sender, instance, **kwargs):
    if _label(sender) == ENTRY:
        try:
            entry_saved(instance)
        except Exception:          # the rename itself is saved; the parts are listed on OMG's Data quality page
            logger.exception("Carrying a selection list rename to the parts failed")


def _pre_delete(sender, instance, **kwargs):
    label = _label(sender)
    if label == ENTRY:
        entry_deleting(instance)
    elif label == LIST:
        list_deleting(instance)


def connect():
    """Hook the signals (once - core.py, when the plugin loads)."""
    from django.db.models.signals import post_save, pre_delete, pre_save
    pre_save.connect(_pre_save, dispatch_uid="omg_list_guard_pre_save")
    post_save.connect(_post_save, dispatch_uid="omg_list_guard_post_save")
    pre_delete.connect(_pre_delete, dispatch_uid="omg_list_guard_pre_delete")
