"""
A connector's Required Accessories ("Lock, Secondary Lock x2") typed straight into InvenTree must name OMG's accessory
types - the same check OMG's own panels make (OMG components/accessories.panel_values). Without it a typo, or a type
renamed or deleted in OMG, sits on the part and OMG silently fits nothing for it.

  parse(raw)                        'Lock, Boot x2' / '2x Boot' -> [('Lock', 1), ('Boot', 2)] - like OMG's
                                    accessory_rules.parse_required
  problems(raw, accessory, diagram) what's wrong with the value - [] when fine
  validate_required(plugin, parameter, data)   the ValidationMixin hook

OMG's types come from its part config (accessory_types, diagram_only_types); a kind not in the cached config is
checked again against a fresh read (a type just added in OMG). Never blocks when OMG can't be read.
"""
import re

NONE_WORDS = {"", "none", "no", "-", "n/a", "na"}
_QTY = re.compile(r"^\s*(?:(\d+)\s*[xX*]\s*)?(.+?)(?:\s*[xX*]\s*(\d+))?\s*$")


def _key(name):
    key = re.sub(r"[^0-9a-z]+", "", str(name or "").lower())
    return key[:-1] if key.endswith("s") and not key.endswith("ss") else key


def parse(raw):
    if str(raw or "").strip().lower() in NONE_WORDS:
        return []
    out = []
    for item in (p.strip() for p in re.split(r"[,;\n]+", str(raw or "")) if p.strip()):
        m = _QTY.match(item)
        if m:
            out.append((m.group(2).strip(), int(m.group(1) or m.group(3) or 1)))
    return out


def problems(raw, accessory, diagram):
    """['Bootie isn't an accessory type - did you mean Boot?', ...] for a Required Accessories value."""
    from .selection_match import suggest
    types = {_key(t): t for t in accessory}
    diagram_keys = {_key(t) for t in diagram}
    out = []
    for kind, _qty in parse(raw):
        key = _key(kind)
        if key in diagram_keys:
            out.append(f"{types.get(key, kind)} is fitted where the wiring diagram has one - it can't be a "
                       f"connector's Required Accessory")
        elif key not in types:
            hint = suggest(kind, list(accessory))
            out.append(f"'{kind}' isn't one of OMG's accessory types" + (f" - did you mean {hint}?" if hint else
                       f" ({', '.join(t for t in accessory if _key(t) not in diagram_keys)})"))
    return out


def validate_required(plugin, parameter, data):
    """ValidationMixin hook for the Required Accessories template. Returns None (other checks still run)."""
    from django.core.exceptions import ValidationError

    from .part_setup import omg_part_config
    from .selection_lists import _role_for_template
    template = getattr(parameter, "template", None)
    if template is None or data in (None, ""):
        return None
    config, _error = omg_part_config(plugin)
    if not config or _role_for_template(config, template.name) != "connector.required_accessories":
        return None
    found = problems(data, config.get("accessory_types") or [], config.get("diagram_only_types") or [])
    if found:        # OMG may have just added or renamed a type - ask it afresh before refusing
        fresh, _error = omg_part_config(plugin, force=True)
        if fresh:
            found = problems(data, fresh.get("accessory_types") or [], fresh.get("diagram_only_types") or [])
    if found:
        raise ValidationError("Required Accessories: " + "; ".join(found) + ". Separate kinds with commas, "
                              "a count as 'x2' (e.g. Lock, Secondary Lock x2) - or set them on the OMG Setup "
                              "panel's Accessories tab.")
    return None
