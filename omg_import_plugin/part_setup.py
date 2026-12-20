"""
Backend for the part's OMG Setup panel (PartSetupPanel.tsx), two of its tabs:

  Details         - pick a Component Type (Wire, Contact, Seal, Blank,
                    Connector, Multicore) and fill in every parameter that
                    type needs in one go. Gauge mm² / AWG fill each other
                    from OMG's AWG / mm² table; colours are saved as the
                    company colour list's names ("RD" -> "Red").
  Cavities        - a connector's Cavity Map as a grid (cavities, series,
                    sealing, max OD), plus which contacts / seals / blanks
                    are its related parts, with InvenTree's parts of each
                    series offered to add. The map is the one list of the
                    connector's cavities - ranges (1-12, A-D) or single ones
                    (A, B, C, E) - and saving it sets Contact Count to match.
                    Series come from the Contact Series selection list, plus
                    OMG's Solder series for solder-cup cavities (the wire is
                    soldered to the connector's pin - no contact, seal or
                    blank).

What a type needs, the template names, AWG table and colour list all come
from OMG (/api/parts/part-profiles/), and the Cavity Map is read and written
by OMG's own rules (/api/parts/rules/) - OMG owns the part logic, so there is
no copy here to drift; this only reads and writes InvenTree parameters and
related parts. Templates are never
created here: a missing one is reported (OMG's Component Settings page can
create them).
"""
import logging
import re
import time

import requests
from django.db import transaction
from django.db.models import Q
from rest_framework import status
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from .gauge_autofill import awg_for_mm2, mm2_for_awg, normalise_awg
from .inventree_native_lookup import (_part_content_type, get_part_parameter_str, parameter_template,
                                      part_parameter_lookup)
from .selection_lists import add_option, list_owner, list_values, role_list, snap
from .selection_match import suggest

logger = logging.getLogger("inventree")

CONFIG_TTL = 600
_config_cache = {"at": 0.0, "data": None}


# ==================== OMG's part profiles ====================

def omg_part_config(plugin, force=False):
    """(config, error) - OMG's /api/parts/part-profiles/ (cached CONFIG_TTL), or (None, message)."""
    if not force and _config_cache["data"] and time.time() - _config_cache["at"] < CONFIG_TTL:
        return _config_cache["data"], None
    base_url = plugin.get_setting("OMG_HARNESS_API_URL") if plugin else None
    token = plugin.get_setting("OMG_HARNESS_API_TOKEN") if plugin else None
    if not base_url or not token:
        return None, "Set the OMG Harness API URL and token in this plugin's settings first."
    try:
        resp = requests.get(f"{base_url.rstrip('/')}/api/parts/part-profiles/",
                            headers={"Authorization": f"Token {token}"}, timeout=10)
        resp.raise_for_status()
        data = resp.json()
    except (requests.RequestException, ValueError) as exc:
        if _config_cache["data"]:
            return _config_cache["data"], None      # stale beats nothing
        return None, f"Couldn't read OMG's part setup ({exc}) - update OMG, or check the URL/token."
    _config_cache.update(at=time.time(), data=data)
    return data, None


def omg_call(method, path, payload=None, params=None, timeout=20, with_status=False):
    """
    (data, error) - one request to OMG's API with this plugin's URL/token
    (e.g. omg_call("post", "/api/parts/rules/", {...})). error is a plain
    message, never an exception. with_status: (data, error, status) - the HTTP
    status, None when OMG couldn't be reached (or isn't set up).
    """
    data, error, code = _omg_request(method, path, payload, params, timeout)
    return (data, error, code) if with_status else (data, error)


def _omg_request(method, path, payload, params, timeout):
    plugin = _plugin()
    base_url = plugin.get_setting("OMG_HARNESS_API_URL") if plugin else None
    token = plugin.get_setting("OMG_HARNESS_API_TOKEN") if plugin else None
    if not base_url or not token:
        return None, "Set the OMG Harness API URL and token in this plugin's settings first.", None
    try:
        resp = requests.request(method, f"{base_url.rstrip('/')}{path}", json=payload, params=params or {},
                                headers={"Authorization": f"Token {token}"}, timeout=timeout)
        data = resp.json() if resp.content else {}
    except (requests.RequestException, ValueError) as exc:
        return None, f"Couldn't reach OMG ({exc}) - update OMG, or check the URL/token.", None
    if resp.status_code == 404:
        return None, "OMG doesn't have this yet - update OMG (this plugin needs OMG v226 or later).", 404
    if resp.status_code >= 400:
        return (None, (data.get("detail") if isinstance(data, dict) else None) or f"OMG returned {resp.status_code}.",
                resp.status_code)
    return data, None, resp.status_code


def omg_rules(**asks):
    """(answers, error) from OMG's /api/parts/rules/ - see that view for what can be asked."""
    return omg_call("post", "/api/parts/rules/", asks)


def _ways(answers, name):
    """The ways OMG's library read from the part number (rules "decode"), or None."""
    fields = (((answers.get("decode") or {}).get(name)) or {}).get("fields") or {}
    try:
        return int(fields["ways"])
    except (KeyError, TypeError, ValueError):
        return None


def omg_takes(names):
    """({part number: 'pin' / 'socket' / ''}, error) - what OMG's library says each housing's part number takes
    (its part-number patterns, the company's own first): DT04-2P pins, DRC16-40S sockets."""
    names = sorted({str(n) for n in names if str(n or '').strip()})
    if not names:
        return {}, None
    answers, error = omg_rules(takes=names)
    return ({} if error else (answers or {}).get("takes") or {}), error


def _plugin():
    from plugin.registry import registry
    return registry.get_plugin("omg-harness-import")


# ==================== Parameters ====================

def _template(name):
    return parameter_template(name)


def free_template(template):
    """A several-value parameter's template (Exit Direction, Connector Series) taken off any selection list and its
    own choices - InvenTree checks a value against those whole, so "Up, Down" would be "Invalid choice". The plugin
    checks each item against OMG's list instead (selection_lists.validate_list_items). OMG's Set up lists does the
    same; this catches a template set up before Exit Direction took several values."""
    if template.selectionlist_id or (template.choices or "").strip():
        template.selectionlist = None
        template.choices = ""
        template.save()


# parameters holding pins (and the Cavity Map's cavities): kept tidy, pins upper case, by OMG's tidy rule
PIN_ROLES = ("resistor.pins", "diode.pins", "splice.bussed_pins", "connector.cavity_map")
# what an accessory fits and a housing's rear / features: written OMG's way, and one that doesn't read is refused
FIT_ROLES = ("accessory.fits", "connector.rear", "connector.features")


def tidy_fit(role, value):
    """(OMG's spelling of a Fits / Rear / Features value, [problems]) - as given and no problems if OMG can't be
    reached (it's checked again when OMG reads the part)."""
    answers, error = omg_rules(tidy={"role": role, "value": value})
    tidy = (answers or {}).get("tidy") or {}
    if error:
        return value, []
    return (tidy.get("value") or value), list(tidy.get("problems") or [])


def tidy_pins(role, value):
    """OMG's tidy spelling of a pin list ("(a, b) 120" -> "(A, B) 120 Ω"); the value as given if OMG can't be
    reached or says it doesn't read (OMG's checks say why)."""
    answers, error = omg_rules(tidy={"role": role, "value": value})
    tidy = (answers or {}).get("tidy") or {}
    if error or tidy.get("problems") or not tidy.get("value"):
        return value
    return tidy["value"]


def _set_parameter(part, template, value):
    """Set (or clear, if value is blank) one parameter on a part."""
    from common.models import Parameter
    lookup = part_parameter_lookup(part, template)
    if value in (None, ""):
        Parameter.objects.filter(**lookup).delete()
        return
    param = Parameter.objects.filter(**lookup).first()
    if param is None:
        param = Parameter(**lookup)
    param.data = str(value)
    param.full_clean()      # runs InvenTree's own checks (units, choices) and plugin validation
    param.save()


def _colour_lookup(colours):
    """{any spelling/code (upper, no separators): list name} from OMG's colour list."""
    lookup = {}
    for name, codes, _hex in colours or []:
        for word in [name] + [c for c in str(codes or "").split(",")]:
            key = re.sub(r"[\s_/\-]+", "", str(word)).upper()
            if key:
                lookup[key] = name
    return lookup


def _clean_value(role, raw, config):
    """(value, error) for one submitted role value - gauges and colours tidied."""
    value = str(raw if raw is not None else "").strip()
    if value == "":
        return "", None
    if role in config.get("awg_roles", []):
        awg = normalise_awg(value)
        if awg is None:
            return None, f"'{value}' isn't an AWG size - use 40 to 1, or 1/0 to 4/0."
        return awg, None
    if role in config.get("colour_roles", []):
        key = re.sub(r"[\s_/\-]+", "", value).upper()
        return _colour_lookup(config.get("colours")).get(key, value), None
    meta = role_list(config, role)
    if meta:
        # The list's own spelling for a typed "dt" / "dt-16" (case, spaces,
        # dashes only - anything else is left for InvenTree / the item check
        # to refuse with a clear message).
        value, _unknown = snap(value, list_values(meta.get("list")), per_item=meta.get("per_item"), exact=True)
    return value, None


def _role_template(config, role):
    return (config.get("roles", {}).get(role) or {}).get("template") or ""


def part_setup_state(part, config):
    """Everything the Setup panel shows for one part."""
    roles = config.get("roles", {})
    type_name = _role_template(config, "part.component_type")
    component_type = get_part_parameter_str(part, type_name) if type_name else None
    profiles = config.get("profiles", {})
    if part.assembly:       # built in InvenTree (a splice plug, a resistor plug...): an accessory type or InvenTree Only
        profiles = assembly_profiles(config)
    profile_key = next((k for k in profiles if k.lower() == (component_type or "").strip().lower()), None)

    wanted = {"part.component_type"}
    for profile in profiles.values():
        wanted.update(profile.get("required", []))
        wanted.update(profile.get("optional", []))
        wanted.update(profile.get("own_pins", []))     # a connector's own pins (solder cups / captive contacts)
    fields = {}
    for role in sorted(wanted):
        meta = roles.get(role) or {}
        name = meta.get("template") or ""
        template = _template(name) if name else None
        fields[role] = {
            "template": name,
            "label": meta.get("label", role),
            "units": (getattr(template, "units", "") or meta.get("units", "")) if template else meta.get("units", ""),
            "exists": template is not None,
            # Enforced values (the template's own choices or its linked
            # selection list) - a dropdown.
            "choices": list(template.get_choices()) if template else [],
            # OMG's list for this role, not enforced on the template (yet,
            # or several values per part) - offered, still free to type.
            "suggestions": list_values((role_list(config, role) or {}).get("list")) if template else [],
            "per_item": bool((role_list(config, role) or {}).get("per_item")),
            # its list, and whether a new option can be added from the panel (one of your lists, not OMG's)
            "list": (role_list(config, role) or {}).get("list") or "",
            "addable": bool(template and (role_list(config, role) or {}).get("list")
                            and list_owner(config, role_list(config, role)["list"]) == "yours"),
            "value": get_part_parameter_str(part, name) if template else None,
        }
    missing = []
    if profile_key:
        missing = [r for r in profiles[profile_key].get("required", []) if not (fields.get(r) or {}).get("value")]
    return {
        "part": {"pk": part.pk, "name": part.name, "ipn": part.IPN or "", "description": part.description or ""},
        "component_type": component_type or "",
        "profile": profile_key,
        "profiles": profiles,
        "fields": fields,
        "missing_required": missing,
        "standard_awg": config.get("standard_awg", []),
        # AWG -> mm² (OMG's table) - the panel shows a contact's Min / Max Gauge in both units
        "awg_to_mm2": config.get("awg_to_mm2", {}),
        "colours": [row[0] for row in config.get("colours") or []],
        "colour_roles": config.get("colour_roles", []),
        "awg_roles": config.get("awg_roles", []),
        "accessory_types": config.get("accessory_types", []),
        "on_rear_types": config.get("on_rear_types", []),
        "assembly": bool(part.assembly),
        "design": omg_design(part, config),
    }


def assembly_profiles(config):
    """The Component Types an InvenTree assembly can be (OMG's config assembly_types) - {type: profile}."""
    allowed = {t.lower() for t in config.get("assembly_types") or []}
    return {k: v for k, v in (config.get("profiles") or {}).items() if k.lower() in allowed}


def omg_design(part, config):
    """A plug designed in OMG: {"page": its Plug Designer page, "roles": the fields its design sets (locked here)},
    else None."""
    page = (config.get("omg_assembly_pages") or {}).get(str(part.pk))
    if not page:
        return None
    plugin = _plugin()
    base_url = (plugin.get_setting("OMG_HARNESS_API_URL") if plugin else "") or ""
    return {"page": f"{base_url.rstrip('/')}{page}" if base_url else page,
            "roles": list(config.get("omg_assembly_roles") or [])}


def save_part_setup(part, config, component_type, values):
    """
    Write Component Type and the submitted role values (blank = remove).
    Gauge mm² / AWG fill each other when only one is given. Returns
    (errors {role: message}, saved [roles]). All or nothing.
    """
    errors, cleaned = {}, {}
    if component_type and part.assembly:
        allowed = list(assembly_profiles(config))
        if component_type.strip().lower() not in {t.lower() for t in allowed}:
            return {"part.component_type": f"An assembly can be one of: {', '.join(allowed)}."}, []
    if component_type is not None:
        values = {**values, "part.component_type": component_type}
    design = omg_design(part, config)
    for role in (design or {}).get("roles", []):     # its design sets these - changed on its Plug Designer page
        name = _role_template(config, role)
        if role in values and name and (str(values[role] or "").strip().lower()
                                        != (get_part_parameter_str(part, name) or "").strip().lower()):
            errors[role] = "Set by its design in OMG - change it on the plug's Plug Designer page."
    for role, raw in values.items():
        if role in errors:
            continue
        name = _role_template(config, role)
        if not name:
            errors[role] = "OMG doesn't know this field."
            continue
        value, error = _clean_value(role, raw, config)
        if error:
            errors[role] = error
            continue
        cleaned[role] = value

    # mm² <-> AWG: fill the blank one from OMG's table
    table = config.get("awg_to_mm2") or {}
    mm2, awg = cleaned.get("wire.gauge_mm2"), cleaned.get("wire.gauge_awg")
    if "wire.gauge_mm2" in cleaned or "wire.gauge_awg" in cleaned:
        if mm2 and not awg:
            cleaned["wire.gauge_awg"] = awg_for_mm2(mm2, table) or ""
        elif awg and not mm2:
            cleaned["wire.gauge_mm2"] = mm2_for_awg(awg, table) or ""

    for role in PIN_ROLES:              # pins upper case and the lists tidy - OMG's own rule (tidy.py)
        if str(cleaned.get(role) or "").strip():
            cleaned[role] = tidy_pins(role, cleaned[role])
    for role in FIT_ROLES:
        if str(cleaned.get(role) or "").strip():
            cleaned[role], problems = tidy_fit(role, cleaned[role])
            if problems:
                errors[role] = "; ".join(problems)
    if "connector.key" in cleaned:      # kept as the key itself, upper case - "Coded 1" saved as "1"
        from .mouser_parameters import clean_key
        cleaned["connector.key"] = clean_key(cleaned["connector.key"])

    templates = {}
    for role, value in cleaned.items():
        template = _template(_role_template(config, role))
        if template is None:
            if value:
                errors[role] = (f"No '{_role_template(config, role)}' parameter template in InvenTree - create it "
                                f"(OMG > Component Settings > Part parameters can) and try again.")
            continue
        templates[role] = template
    if errors:
        return errors, []

    from django.core.exceptions import ValidationError
    saved = []
    try:
        with transaction.atomic():
            for role, template in templates.items():
                if (role_list(config, role) or {}).get("per_item"):
                    free_template(template)      # "Up, Down": a template still on a one-value list would refuse it
                try:
                    _set_parameter(part, template, cleaned[role])
                except ValidationError as exc:
                    errors[role] = "; ".join(exc.messages)
                    raise
                saved.append(role)
    except ValidationError:
        return errors, []
    return {}, saved


# ==================== Cavities ====================

def _related_parts(part):
    from part.models import PartRelated
    rows = PartRelated.objects.filter(Q(part_1=part) | Q(part_2=part)).select_related("part_1", "part_2")
    return [r.part_2 if r.part_1_id == part.pk else r.part_1 for r in rows]


def part_thumbnail(part):
    """The part's image thumbnail URL, as InvenTree's own part tables show it ('' if none)."""
    try:
        url = part.get_thumbnail_url()
    except Exception:       # no image, or the image file is missing on disk
        return ""
    return "" if not url or "blank_image" in url else url


def add_thumbnails(rows):
    """Fill 'thumbnail' on every {pk, ...} dict in rows (one query)."""
    from part.models import Part
    rows = [r for r in rows if isinstance(r, dict) and r.get("pk")]
    parts = {p.pk: p for p in Part.objects.filter(pk__in={r["pk"] for r in rows})}
    for r in rows:
        r["thumbnail"] = part_thumbnail(parts[r["pk"]]) if r["pk"] in parts else ""
    return rows


def _part_info(part, config):
    type_name = _role_template(config, "part.component_type")
    series_name = _role_template(config, "part.contact_series")
    series = (get_part_parameter_str(part, series_name) if series_name else None) or ""
    info = {"pk": part.pk, "name": part.name, "ipn": part.IPN or "", "description": part.description or "",
            "thumbnail": part_thumbnail(part),
            "component_type": (get_part_parameter_str(part, type_name) if type_name else None) or "",
            "series": series}
    for role in ("contact.min_gauge", "contact.max_gauge", "contact.plating", "contact.kind", "seal.min_od", "seal.max_od"):
        name = _role_template(config, role)
        if name:
            info[role] = get_part_parameter_str(part, name) or ""
    return info


def _all_blanks(config):
    """
    [part info] - every active part whose Component Type is Blank, any series:
    what a Cavity Map range can choose as its blank ("blank 114017") when a
    blank made for another series fits.
    """
    from common.models import Parameter
    from part.models import Part
    name = _role_template(config, "part.component_type")
    if not name:
        return []
    pks = Parameter.objects.filter(template__name__iexact=name, model_type=_part_content_type(),
                                   data__iexact="Blank").values_list("model_id", flat=True)
    return [_part_info(p, config) for p in Part.objects.filter(pk__in=list(pks), active=True).order_by("name")]


def split_series(text):
    """'BDK 2.8, MCP 2.8' (also | or +) -> ['BDK 2.8', 'MCP 2.8'] - as OMG splits a Contact Series; a seal can list
    several, the one it's made for first."""
    out = []
    for item in re.split(r"[,|+]", str(text or "")):
        item = item.strip().strip('"').strip()
        if item and item not in out:
            out.append(item)
    return out


def _parts_of_series(config, series_list):
    """
    ({series key: [part info + series_keys]}, {series as written: key}, error) - every
    InvenTree part whose Contact Series is (or, a seal listing several, includes) one of these, compared OMG's way
    (one call: OMG's norm_series for the wanted series and every Contact
    Series in use). The panel matches by these keys - it has no rule of
    its own.
    """
    from part.models import Part
    from common.models import Parameter
    name = _role_template(config, "part.contact_series")
    wanted_raw = [s for s in series_list if s]
    if not name or not wanted_raw:
        return {}, {}, None
    pairs = list(Parameter.objects.filter(template__name__iexact=name, model_type=_part_content_type())
                 .values_list("model_id", "data"))
    items = {str(v) for v in wanted_raw} | {i for _pk, d in pairs for i in split_series(d)}
    answers, error = omg_rules(norm_series=sorted(items))
    if error:
        return {}, {}, error
    keys = answers.get("norm_series") or {}
    wanted = {keys.get(str(s)) for s in wanted_raw} - {None, ""}
    pks_by_series, series_of = {}, dict(pairs)
    for pk, data in pairs:                      # a seal listing several series: under each of them
        for key in dict.fromkeys(keys.get(i) for i in split_series(data)):
            if key in wanted:
                pks_by_series.setdefault(key, []).append(pk)
    result = {}
    parts = {p.pk: p for p in Part.objects.filter(pk__in=[pk for pks in pks_by_series.values() for pk in pks],
                                                 active=True)}
    for key, pks in pks_by_series.items():
        result[key] = [{**_part_info(parts[pk], config),
                        "series_keys": [keys.get(i, "") for i in split_series(series_of[pk])]} for pk in pks if pk in parts]
    return result, keys, None


def cavity_state(part, config, extra_series=None):
    """(everything the Cavity panel shows for one connector, error) - the map parsed by OMG."""
    map_name = _role_template(config, "connector.cavity_map")
    raw = (get_part_parameter_str(part, map_name) if map_name else None) or ""
    answers, error = omg_rules(parse_cavity_map=raw, takes=[part.name], decode=[part.name])
    if error:
        return None, error
    rows = answers.get("cavity_map") or []
    related = [_part_info(p, config) for p in _related_parts(part)]
    # every series a range names (a range may take several - OMG lists them)
    series = [s for r in rows for s in (r.get("series_list") or [])] + list(extra_series or [])
    by_series, series_keys, error = _parts_of_series(config, series)
    if error:
        return None, error
    related_keys = {i for p in related for i in split_series(p["series"])} - set(series_keys)
    if related_keys:
        answers2, error = omg_rules(norm_series=sorted(related_keys))
        if error:
            return None, error
        series_keys.update(answers2.get("norm_series") or {})
    for p in related:                           # a seal can go with several series, its own first
        p["series_keys"] = [series_keys.get(i, "") for i in split_series(p["series"])]
    # several related parts fitting a range equally with nothing preferred: OMG says where (part_choices)
    preferred_name = _role_template(config, "connector.preferred_parts")
    preferred = (get_part_parameter_str(part, preferred_name) if preferred_name else None) or ""
    asked, error = omg_rules(choices={"cavity_map": raw, "preferred": preferred, "connector": part.name, "parts": [
        {"pk": p["pk"], "name": p["name"], "ipn": p["ipn"], "description": p["description"],
         "type": (p["component_type"] or "").lower(), "series": p["series"], "min_gauge": p.get("contact.min_gauge"),
         "max_gauge": p.get("contact.max_gauge"), "plating": p.get("contact.plating"), "kind": p.get("contact.kind"),
         "min_od": p.get("seal.min_od"), "max_od": p.get("seal.max_od")}
        for p in related if (p["component_type"] or "").lower() in ("contact", "blank", "seal")]})
    choices = [] if error else ((asked or {}).get("choices") or [])
    return {
        "part": {"pk": part.pk, "name": part.name, "ipn": part.IPN or ""},
        "map_template": map_name,
        "map_template_exists": bool(map_name and _template(map_name)),
        "raw": raw,
        "rows": [{k: r.get(k) for k in ("cavities", "series", "solder", "sealing", "max_od", "blank", "contact", "seal",
                                         "takes", "problems")} for r in rows],
        # what a range takes when it doesn't say (pins / sockets): what OMG's library says the part number
        # takes, else '' (any)
        "takes_default": (answers.get("takes") or {}).get(part.name, ""),
        # the ways its part number says (OMG's library - DT06-12SA: 12), so the panel can say when the map's
        # cavities don't add up to it; null when no pattern reads the number
        "ways_by_number": _ways(answers, part.name),
        # the connector's Preferred Parts (the stars) and where a choice is still needed
        "preferred": preferred,
        "preferred_template_exists": bool(preferred_name and _template(preferred_name)),
        "choices": choices,
        # every Blank, any series - a range can choose one that fits though made for another series
        "all_blanks": _all_blanks(config),
        "related": related,
        "by_series": by_series,
        "series_keys": {k: v for k, v in series_keys.items() if k in set(series)},
        "sealings": answers.get("sealings") or [],
        "awg_to_mm2": config.get("awg_to_mm2", {}),
        "cavities": answers.get("cavities") or [],
        # Contact Series is picked from OMG's selection list, so a cavity's
        # series is always spelt like the contacts' own (no "DT16" vs "DT-16")
        "series_choices": _series_choices(config),
        # solder-cup cavities: OMG's series name for them (offered with the choices)
        "solder_series": answers.get("solder_series") or "",
    }, None


def _series_choices(config):
    """The Contact Series selection list's values ([] if OMG hasn't set the list up yet)."""
    return list_values((role_list(config, "part.contact_series") or {}).get("list"))


def _snap_series(config, rows, solder=()):
    """
    (rows with each series in the list's own spelling, errors) - a series
    that isn't in the Contact Series list is refused, so a cavity can never
    name a series no contact has. No list yet = rows unchanged. `solder`:
    the series written that are OMG's solder-cup series - not in the list
    (no contacts), OMG writes them its own way.
    """
    choices = _series_choices(config)
    if not choices:
        return rows, []
    out, errors = [], []
    for i, row in enumerate(rows, start=1):
        series = str(row.get("series") or "").strip()
        if series and series not in solder:
            # several series ("HDP-16, HDP-20") are matched to the list one by one
            snapped, unknown = snap(series, choices, exact=True, per_item=True)
            if unknown:
                hint = suggest(unknown[0], choices)
                errors.append(f"Row {i}: '{', '.join(unknown)}' isn't in the Contact Series list"
                              + (f" - did you mean '{hint}'?" if hint else "")
                              + " (add it in OMG: Component Settings > Data quality > Selection Lists).")
            row = {**row, "series": snapped}
        out.append(row)
    return out, errors


def save_cavities(part, config, rows, related_add, related_remove, preferred=None):
    """Write the Cavity Map parameter, the connector's Preferred Parts (preferred: [names] - None leaves it) and add /
    remove related parts. Returns errors (list)."""
    from django.core.exceptions import ValidationError
    from part.models import Part, PartRelated
    rows = rows or []
    written = sorted({str(r.get("series") or "").strip() for r in rows} - {""})
    answers, error = omg_rules(is_solder=written) if written else ({}, None)
    if error:
        return [error]
    solder = {v for v, yes in (answers.get("is_solder") or {}).items() if yes}
    rows, errors = _snap_series(config, rows, solder)
    if errors:
        return errors
    answers, error = omg_rules(format_cavity_map=rows)
    if error:
        return [error]
    text, errors = answers["formatted"]["text"], answers["formatted"]["errors"]
    if errors:
        return errors
    # A range's chosen blank must be a Blank part; it becomes a related part (OMG
    # only uses the connector's related parts)
    chosen = [(i, str(r.get("blank") or "").strip()) for i, r in enumerate(rows, start=1) if str(r.get("blank") or "").strip()]
    if chosen:
        blanks = _all_blanks(config)
        related_add = list(dict.fromkeys(int(pk) for pk in related_add or []))
        for i, wanted in chosen:
            match = [b for b in blanks if wanted.upper() in {(b["name"] or "").upper(), (b["ipn"] or "").upper()} - {""}]
            if len(match) != 1:
                errors.append(f"Row {i}: " + (f"more than one Blank part is '{wanted}' - choose by IPN" if match
                                              else f"no part with Component Type Blank is '{wanted}'"))
            elif match[0]["pk"] not in related_add:
                related_add.append(match[0]["pk"])
        if errors:
            return errors
        keep = {pk for pk in related_add}
        related_remove = [pk for pk in related_remove or [] if int(pk) not in keep]
    template = _template(_role_template(config, "connector.cavity_map"))
    if template is None:
        return [f"No '{_role_template(config, 'connector.cavity_map')}' parameter template in InvenTree - create "
                f"it (OMG > Component Settings > Part parameters can) and try again."]
    if len(text) > 500:
        return ["The cavity map is longer than InvenTree's 500-character parameter limit - "
                "combine rows into ranges (e.g. 1-12)."]
    # Contact Count = how many cavities the map names (ranges expanded), so
    # the two can never disagree. The map is the one place cavities are entered.
    parsed, error = omg_rules(parse_cavity_map=text)
    if error:
        return [error]
    preferred_template, preferred_text = None, None
    if preferred is not None:
        names = [str(n).strip() for n in (preferred if isinstance(preferred, list) else str(preferred).split(","))]
        preferred_text = ", ".join(n for n in dict.fromkeys(names) if n)
        preferred_template = _template(_role_template(config, "connector.preferred_parts"))
        if preferred_template is None and preferred_text:
            return [(f"No '{_role_template(config, 'connector.preferred_parts') or 'Preferred Parts'}' parameter template "
                     f"in InvenTree - create it (OMG > Component Settings > Part parameters > Create missing templates) "
                     f"and try again.")]
    cavity_count = len(parsed.get("cavities") or [])
    count_template = _template(_role_template(config, "connector.contact_count"))
    if count_template is None and cavity_count:
        return [f"No '{_role_template(config, 'connector.contact_count')}' parameter template in InvenTree - create "
                f"it (OMG > Component Settings > Part parameters can) and try again."]
    try:
        with transaction.atomic():
            _set_parameter(part, template, text)
            if count_template is not None:
                _set_parameter(part, count_template, cavity_count or "")
            if preferred_template is not None:
                _set_parameter(part, preferred_template, preferred_text)
            current = {p.pk for p in _related_parts(part)}
            for pk in related_add or []:
                if int(pk) not in current and int(pk) != part.pk:
                    other = Part.objects.filter(pk=int(pk)).first()
                    if other is not None:
                        PartRelated.objects.create(part_1=part, part_2=other)
            for pk in related_remove or []:
                PartRelated.objects.filter(Q(part_1=part, part_2_id=int(pk)) | Q(part_2=part, part_1_id=int(pk))).delete()
    except ValidationError as exc:
        return list(exc.messages)
    if related_remove:
        # removing a related part sends no event OMG can use - tell it directly
        from .omg_refresh import notify
        notify([part.pk] + [int(pk) for pk in related_remove])
    return []


# ==================== API ====================

def _can_edit(user):
    return user.is_superuser or user.has_perm("part.change_part")


def _get_part(pk):
    from part.models import Part
    return Part.objects.filter(pk=pk).first()


class PartSetupView(APIView):
    """GET/POST /plugin/omg-harness-import/part-setup/<pk>/ - see module docstring."""
    permission_classes = [IsAuthenticated]

    def get(self, request, pk):
        part = _get_part(pk)
        if part is None:
            return Response({"detail": "Part not found."}, status=status.HTTP_404_NOT_FOUND)
        config, error = omg_part_config(_plugin(), force=request.query_params.get("refresh") == "1")
        if error:
            return Response({"error": error})
        return Response({"error": None, "can_edit": _can_edit(request.user), **part_setup_state(part, config)})

    def post(self, request, pk):
        part = _get_part(pk)
        if part is None:
            return Response({"detail": "Part not found."}, status=status.HTTP_404_NOT_FOUND)
        if not _can_edit(request.user):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        config, error = omg_part_config(_plugin())
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        values = request.data.get("values") or {}
        if not isinstance(values, dict):
            return Response({"detail": "values must be an object."}, status=status.HTTP_400_BAD_REQUEST)
        errors, saved = save_part_setup(part, config, request.data.get("component_type"), values)
        if errors:
            return Response({"detail": "Some fields need fixing.", "errors": errors}, status=status.HTTP_400_BAD_REQUEST)
        return Response({"error": None, "saved": saved, "can_edit": True, **part_setup_state(part, config)})


class ListOptionView(APIView):
    """
    POST /plugin/omg-harness-import/list-option/ {role, value, force?} - a new option for one of your selection lists
    from a field in the OMG Setup panel (selection_lists.add_option). Anyone who may change parts. Answers
    {value, added | did_you_mean, list, values}.
    """
    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not _can_edit(request.user):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        config, error = omg_part_config(_plugin())
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        try:
            return Response(add_option(config, request.data.get("role") or "", request.data.get("value"),
                                       force=bool(request.data.get("force"))))
        except ValueError as exc:
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)


class CorsaReviewView(APIView):
    """
    What OMG's Corsa Technic check found for this part (OMG's corsa_fill - checked automatically when a part comes
    in, e.g. from Mouser): the box at the top of OMG Setup.
      GET  /plugin/omg-harness-import/corsa-review/<part pk>/            -> {parts: [review], can_apply, error}
      POST /plugin/omg-harness-import/corsa-review/<part pk>/ {check, action: 'apply', keys} | {check, action:
           'dismiss'} (anyone who may change parts) -> {applied, errors, parts}
    Applying here or in OMG's own review clears it in both - it's the same check.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request, pk):
        data, error = omg_call("get", "/api/parts/corsa/review/", params={"inventree": pk})
        if error:
            return Response({"parts": [], "can_apply": False, "error": error})
        return Response({"parts": (data or {}).get("parts") or [], "can_apply": _can_edit(request.user), "error": None})

    def post(self, request, pk):
        if not _can_edit(request.user):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        check = request.data.get("check")
        body = {"action": "dismiss"} if request.data.get("action") == "dismiss" else \
            {"action": "apply", "keys": request.data.get("keys") or []}
        data, error = omg_call("post", f"/api/parts/corsa/review/{int(check or 0)}/", body, timeout=120)
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        again, _error = omg_call("get", "/api/parts/corsa/review/", params={"inventree": pk})
        return Response({**(data or {}), "parts": (again or {}).get("parts") or []})


class CavitySetupView(APIView):
    """GET/POST /plugin/omg-harness-import/cavity-setup/<pk>/ - see module docstring."""
    permission_classes = [IsAuthenticated]

    def get(self, request, pk):
        part = _get_part(pk)
        if part is None:
            return Response({"detail": "Part not found."}, status=status.HTTP_404_NOT_FOUND)
        config, error = omg_part_config(_plugin())
        if error:
            return Response({"error": error})
        # the panel also asks for parts of series typed but not saved yet
        series = [s for s in request.query_params.get("series", "").split("|") if s]
        state, error = cavity_state(part, config, extra_series=series)
        if error:
            return Response({"error": error})
        return Response({"error": None, "can_edit": _can_edit(request.user), **state})

    def post(self, request, pk):
        part = _get_part(pk)
        if part is None:
            return Response({"detail": "Part not found."}, status=status.HTTP_404_NOT_FOUND)
        if not _can_edit(request.user):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        config, error = omg_part_config(_plugin())
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        errors = save_cavities(part, config, request.data.get("rows") or [],
                               request.data.get("related_add") or [], request.data.get("related_remove") or [],
                               preferred=request.data.get("preferred"))
        if errors:
            return Response({"detail": " ".join(errors), "errors": errors}, status=status.HTTP_400_BAD_REQUEST)
        state, error = cavity_state(part, config)
        if error:
            return Response({"error": error, "can_edit": True})
        return Response({"error": None, "can_edit": True, **state})
