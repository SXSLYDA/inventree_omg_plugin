"""
Auto-linking for a company on InvenTree: the links OMG's rules are sure of made here, as each part reaches OMG.
OMG works out the links and keeps whether auto-linking is on, what it made ("Recently linked") and Not a match (its
api/part_links.py) - so none of it is lost if the company changes inventory. This plugin is the InvenTree end:

  run(pks)       after a part or one of its parameters changed and OMG has it (omg_refresh): when OMG says
                 auto-linking is on, the links of those parts OMG is sure of (relate_series.preview(only=pks) - not
                 Not a match pairs, not contacts whose pin or socket can't be told) are made and sent to OMG's log.
                 Links are only ever added here.
  recent()       OMG's Recently linked, each with whether the link is still there
  set_auto(on)   auto-linking on / off in OMG
  unlink(a, b)   a linked pair removed (Recently linked's Not a match) - the delete does the rest (unlinked)
  unlinked       a related part removed in InvenTree (Django post_delete - by hand, OMG Setup, OMG's Data Check):
                 the pair is kept as Not a match and sent to OMG (dismissed.remember / flush - sent again every 5
                 minutes until OMG has it; OMG ignores it when the link was taken off by Undo), and both parts are sent to OMG once the delete is saved, so OMG's copy
                 drops it straight away. Not when a part itself is deleted.
  linked         a pair related (again) in InvenTree (Django post_save): a Not a match still waiting to reach OMG
                 for it is dropped - linking it again by hand says it fits
  connect()      hooks the signals (core.py, once at load)
"""
import logging

logger = logging.getLogger(__name__)


def run(pks):
    """Make the missing links of these parts (see the module's notes) -> how many. Never raises."""
    pks = sorted({int(p) for p in pks if p})
    if not pks:
        return 0
    try:
        from .part_setup import _plugin, omg_part_config
        from .relate_series import apply, preview, sure_items
        config, error = omg_part_config(_plugin())
        if error:
            logger.info("Auto-linking %s skipped: %s", pks, error)
            return 0
        found = preview(config, only=pks)
        if found.get('error') or not found.get('auto_link'):
            if found.get('error'):
                logger.info("Auto-linking %s skipped: %s", pks, found['error'])
            return 0
        items = sure_items(found)
        return apply(config, items, auto=True)['related'] if items else 0
    except Exception:          # an event handler must never fail InvenTree's worker
        logger.exception("Auto-linking %s failed", pks)
        return 0


def recent():
    from .part_setup import omg_call
    data, error = omg_call('get', '/api/parts/links/recent/')
    if error:
        logger.warning("Recently linked from OMG: %s", error)
        return []
    return (data or {}).get('recent') or []


def set_auto(on):
    from .part_setup import omg_call
    data, error = omg_call('post', '/api/parts/links/auto/', {'on': bool(on)})
    if error:
        raise ValueError(error)
    return bool((data or {}).get('auto_link'))


def unlink(part, other):
    """Remove the link between two parts -> rows removed. The delete itself tells OMG (unlinked)."""
    from django.db.models import Q
    from part.models import PartRelated
    gone = 0
    for row in PartRelated.objects.filter(Q(part_1_id=part, part_2_id=other) | Q(part_1_id=other, part_2_id=part)):
        row.delete()
        gone += 1
    return gone


def unlinked(sender, instance, origin=None, **kwargs):
    """post_delete of a PartRelated - see the module's notes."""
    from django.db import transaction
    from part.models import PartRelated
    if sender is not PartRelated:
        return
    a, b = instance.part_1_id, instance.part_2_id
    by_part = origin is not None and not isinstance(origin, PartRelated)      # a part deleted: its links go too
    if not by_part and a and b:
        try:                            # kept here first: sent even if OMG is down right now
            from .dismissed import RELATE, remember
            remember(RELATE, a, b)
        except Exception:
            logger.exception("Remembering the removed link %s - %s as Not a match failed", a, b)

    def tell():
        from .dismissed import flush
        from .omg_refresh import notify
        flush()
        notify([pk for pk in (a, b) if pk])

    transaction.on_commit(tell)


def linked(sender, instance, created=False, **kwargs):
    """post_save of a PartRelated - a pair related (again): a Not a match still on its way to OMG for it is dropped
    (OMG drops one it has itself when its copy sees the link)."""
    from part.models import PartRelated
    if sender is not PartRelated or not created:
        return
    try:
        from .dismissed import linked_again
        linked_again(instance.part_1_id, instance.part_2_id)
    except Exception:
        logger.exception("Dropping a waiting Not a match for %s - %s failed", instance.part_1_id, instance.part_2_id)


def connect():
    """Hook the signals (once - core.py, when the plugin loads)."""
    from django.db.models.signals import post_delete, post_save
    post_delete.connect(unlinked, dispatch_uid="omg_auto_link_unlinked")
    post_save.connect(linked, dispatch_uid="omg_auto_link_linked")
