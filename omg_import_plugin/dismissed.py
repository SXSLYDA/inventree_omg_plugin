"""
What OMG keeps for this company that starts here - Not a match, series not shared, the links Relate and auto-linking
make - kept in OMG (its api/part_links.py), so it stays whatever inventory the company uses. Each is saved here first
(models.OmgOutbox, "Waiting for OMG") and sent on, so nothing is lost while OMG can't be reached:

  ignored(kind) -> {(part pk, other pk)} for relate (both ways round), {(part pk, series upper)} for series - OMG's
                   list plus what's still waiting to reach it. Raises OmgUnreachable if OMG's list can't be read: a
                   caller never links or offers anything it can't check (fail safe)
  listing(kind) -> [{id, part: {pk, name}, other: {pk, name} or None, value}] - "Show ignored" (raises the same)
  ignore(kind, rows, user) -> how many saved   rows: [{part, other}] (relate) / [{part, value}] (series)
  restore(ids) -> how many brought back (OMG ids)
  remember(kind, part, other=None, value='', user=None, batch='') - one row kept here and sent
  linked_again(a, b) - a pair related again: a Not a match still waiting to be sent for it is dropped
  flush() -> (sent, waiting) - everything waiting sent to OMG and removed here once OMG has it. OMG down: kept as is.
                   OMG turning a send down: the rows are tried one by one, so one bad row can't hold the rest up;
                   a row turned down STUCK_AFTER times is set aside (stuck, with OMG's reason). Never raises.
  waiting_summary() -> {waiting, stuck, oldest} - the dashboard item's status line
"""
import logging

logger = logging.getLogger(__name__)

RELATE, SERIES, LINKED, RELATED = "relate", "series", "linked", "related"


class OmgUnreachable(ValueError):
    """OMG couldn't be asked - a plain message."""


def _omg(method, path, payload=None, params=None, timeout=30, with_status=False):
    from .part_setup import omg_call
    return omg_call(method, path, payload, params=params, timeout=timeout, with_status=with_status)


def listing(kind):
    flush()
    data, error = _omg("get", "/api/parts/links/dismissed/", params={"kind": kind})
    if error:
        raise OmgUnreachable(f"Couldn't read Not a match from OMG: {error}")
    return (data or {}).get("dismissed") or []


def _waiting(kind):
    from .models import OmgOutbox
    return list(OmgOutbox.objects.filter(kind=kind).values_list("part_id", "other_id", "value"))


def ignored(kind):
    rows = listing(kind)
    if kind == RELATE:
        pairs = [(d["part"]["pk"], d["other"]["pk"]) for d in rows if d.get("other")]
        pairs += [(a, b) for a, b, _v in _waiting(RELATE) if b]
        return {pair for a, b in pairs for pair in ((a, b), (b, a))}
    return ({(d["part"]["pk"], str(d.get("value") or "").strip().upper()) for d in rows}
            | {(a, str(v).strip().upper()) for a, _b, v in _waiting(SERIES)})


def remember(kind, part, other=None, value="", user=None, batch=""):
    """Keep one row to send (see the module's notes)."""
    from .models import OmgOutbox
    who = user if getattr(user, "is_authenticated", False) else None
    if kind in (RELATE, SERIES) and OmgOutbox.objects.filter(kind=kind, part_id=part, other_id=other,
                                                           value=str(value or "")[:200]).exists():
        return False
    OmgOutbox.objects.create(kind=kind, part_id=part, other_id=other, value=str(value or "")[:200], created_by=who,
                             batch=str(batch or "")[:40])
    return True


def linked_again(a, b):
    """A pair related again (by hand or by Relate): its Not a match still on the way to OMG is dropped."""
    from django.db.models import Q

    from .models import OmgOutbox
    return OmgOutbox.objects.filter(Q(part_id=a, other_id=b) | Q(part_id=b, other_id=a), kind=RELATE).delete()[0]


def ignore(kind, rows, user=None):
    from part.models import Part
    saved = 0
    for row in rows or []:
        try:
            part = int(row.get("part"))
            other = int(row["other"]) if row.get("other") not in (None, "") else None
        except (TypeError, ValueError, AttributeError):
            continue
        value = " ".join(str(row.get("value") or "").split())
        if (kind == RELATE and other is None) or (kind == SERIES and not value):
            continue
        pks = {p for p in (part, other) if p}
        if Part.objects.filter(pk__in=pks).count() != len(pks):
            continue                    # a part that isn't there
        saved += remember(kind, part, other, value, user)
    flush()
    return saved


def restore(ids):
    data, error = _omg("post", "/api/parts/links/dismissed/", {"restore": list(ids or [])})
    if error:
        raise OmgUnreachable(error)
    return (data or {}).get("restored", 0)


def _move_old():
    """0.6.42's OmgDismissed rows into the outbox (once - they're removed there)."""
    from .models import OmgDismissed, OmgOutbox
    old = list(OmgDismissed.objects.all()[:5000])
    if old:
        OmgOutbox.objects.bulk_create([OmgOutbox(kind=d.kind, part_id=d.part_id, other_id=d.other_id, value=d.value,
                                                 created_by_id=d.created_by_id) for d in old])
        OmgDismissed.objects.filter(pk__in=[d.pk for d in old]).delete()


def _payload(kind, rows):
    """(path, body) for a group of rows of one kind (links: one batch)."""
    if kind in (RELATE, SERIES):
        return "/api/parts/links/dismissed/", {"kind": kind, "rows": [
            {"part": d.part_id, "other": d.other_id, "value": d.value} for d in rows]}
    items = {}
    for d in rows:
        item = items.setdefault(d.part_id, {"part": d.part_id, "add": [], "why": {}})
        item["add"].append(d.other_id)
        item["why"][str(d.other_id)] = d.value
    return "/api/parts/links/", {"items": list(items.values()), "auto": kind == LINKED, "written": True,
                                 "batch": rows[0].batch or None}


def _send(kind, rows):
    """'sent' / 'down' (OMG not reached - try later) / 'refused' (OMG said no)."""
    path, body = _payload(kind, rows)
    _data, error, code = _omg("post", path, body, timeout=60, with_status=True)
    if not error:
        return "sent", ""
    return ("down" if code is None or code >= 500 else "refused"), error


def flush():
    """See the module's notes."""
    try:
        from .models import OmgOutbox
        _move_old()
        rows = list(OmgOutbox.objects.filter(stuck=False)[:2000])
        if not rows:
            return 0, 0
        groups = {}
        for d in rows:
            groups.setdefault((d.kind, d.batch if d.kind in (LINKED, RELATED) else ""), []).append(d)
        sent = []
        for (kind, _batch), group in groups.items():
            result, error = _send(kind, group)
            if result == "down":
                logger.info("Waiting for OMG: %s", error)
                break
            if result == "sent":
                sent += [d.pk for d in group]
                continue
            for d in group:                 # turned down: one by one, so one bad row can't hold the rest up
                one, why = _send(kind, [d])
                if one == "sent":
                    sent.append(d.pk)
                elif one == "refused":
                    d.attempts += 1
                    d.last_error = why[:2000]
                    d.stuck = d.attempts >= OmgOutbox.STUCK_AFTER
                    d.save(update_fields=["attempts", "last_error", "stuck"])
                else:
                    break
        OmgOutbox.objects.filter(pk__in=sent).delete()
        return len(sent), OmgOutbox.objects.count()
    except Exception:
        logger.exception("Sending to OMG failed - kept to send again")
        return 0, -1


def waiting_summary():
    """{waiting, stuck, oldest (ISO) or None} - see the module's notes."""
    from .models import OmgOutbox
    first = OmgOutbox.objects.order_by("created_at").first()
    return {"waiting": OmgOutbox.objects.filter(stuck=False).count(),
            "stuck": OmgOutbox.objects.filter(stuck=True).count(),
            "oldest": first.created_at.isoformat() if first else None}
