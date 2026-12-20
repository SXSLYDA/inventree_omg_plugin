"""
The one-off move to Fits rows and Rear / Features - the OMG Parts dashboard item's "Fits upgrade" step.

OMG works it out (/api/parts/fit-links/upgrade/ - OMG's fit_links.upgrade_plan): every accessory's old Connector
Series / Side / Ways / Key / Variant as its Fits rows, every housing's Rear and Features from its part number (its
old Variant folded in), and the old values to take off. Shown here part by part; nothing changes until ticked.

  preview() -> {'parts': [{pk, name, type, set: {role: value}, clear: [template names], notes}], 'error'}
  apply(config, pks) -> {'parts': n, 'set': n, 'cleared': n, 'errors': [str]}

The parts' Fits rows read OMG's way (its tidy rule refuses anything else - the plan only writes what it read).
Each part's own change is all or nothing; OMG is told about every part changed.
"""


def preview():
    from .part_setup import omg_call
    data, error = omg_call("get", "/api/parts/fit-links/upgrade/", timeout=120)
    if error:
        return {"error": f"OMG's upgrade plan: {error}", "parts": []}
    return {"error": None, "parts": (data or {}).get("parts") or [], "templates": (data or {}).get("templates") or {}}


def apply(config, pks):
    """Write the ticked parts' plan (read afresh from OMG - never what the page held)."""
    from common.models import Parameter
    from django.core.exceptions import ValidationError
    from django.db import transaction
    from part.models import Part

    from .inventree_native_lookup import _part_content_type
    from .part_setup import _role_template, _set_parameter, _template
    plan = preview()
    if plan["error"]:
        return {"parts": 0, "set": 0, "cleared": 0, "errors": [plan["error"]]}
    wanted = {int(p) for p in pks or []}
    ct = _part_content_type()
    done = {"parts": 0, "set": 0, "cleared": 0, "errors": []}
    touched = []
    for item in plan["parts"]:
        if int(item["pk"]) not in wanted:
            continue
        part = Part.objects.filter(pk=int(item["pk"])).first()
        if part is None:
            continue
        try:
            with transaction.atomic():
                for role, value in (item.get("set") or {}).items():
                    name = _role_template(config, role)
                    template = _template(name) if name else None
                    if template is None:
                        raise ValidationError(f"No '{name or role}' parameter template in InvenTree - create it (OMG > "
                                              f"Component Settings > Part parameters can) and try again.")
                    _set_parameter(part, template, value)
                    done["set"] += 1
                for name in item.get("clear") or []:
                    gone = Parameter.objects.filter(model_type=ct, model_id=part.pk, template__name__iexact=name).delete()[0]
                    done["cleared"] += gone
        except ValidationError as exc:
            done["errors"].append(f"{part.name}: " + "; ".join(exc.messages))
            continue
        done["parts"] += 1
        touched.append(part.pk)
    if touched:
        from .omg_refresh import notify
        notify(touched)
    return done
