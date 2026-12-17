"""
Suggestions a person said don't fit (models.OmgDismissed), so the OMG Parts dashboard item stops offering them:

  ignored(kind) -> {(part pk, other pk)} for relate, {(part pk, series key-less text upper)} for series
  listing(kind) -> [{id, part: {pk, name}, other: {pk, name} or None, value}] - "Show ignored"
  ignore(kind, rows, user) -> how many saved   rows: [{part, other}] (relate) / [{part, value}] (series)
  restore(ids) -> how many brought back
"""


def ignored(kind):
    from .models import OmgDismissed
    rows = OmgDismissed.objects.filter(kind=kind).values_list("part_id", "other_id", "value")
    if kind == OmgDismissed.RELATE:
        return {(part, other) for part, other, _value in rows}
    return {(part, value.strip().upper()) for part, _other, value in rows}


def listing(kind):
    from .models import OmgDismissed
    out = []
    for d in OmgDismissed.objects.filter(kind=kind).select_related("part", "other").order_by("part__name"):
        out.append({"id": d.pk, "part": {"pk": d.part_id, "name": d.part.name},
                    "other": {"pk": d.other_id, "name": d.other.name} if d.other_id else None, "value": d.value})
    return out


def ignore(kind, rows, user=None):
    from part.models import Part

    from .models import OmgDismissed
    saved = 0
    for row in rows or []:
        try:
            part = int(row.get("part"))
            other = int(row["other"]) if row.get("other") not in (None, "") else None
        except (TypeError, ValueError, AttributeError):
            continue
        value = str(row.get("value") or "").strip()[:200]
        if kind == OmgDismissed.RELATE and other is None or kind == OmgDismissed.SERIES and not value:
            continue
        if not Part.objects.filter(pk=part).exists() or (other and not Part.objects.filter(pk=other).exists()):
            continue
        _obj, made = OmgDismissed.objects.get_or_create(kind=kind, part_id=part, other_id=other, value=value,
                                                       defaults={"created_by": user})
        saved += made
    return saved


def restore(ids):
    from .models import OmgDismissed
    clean = [int(i) for i in ids or [] if str(i).isdigit()]
    return OmgDismissed.objects.filter(pk__in=clean).delete()[0]
