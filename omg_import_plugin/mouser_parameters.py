"""
OMG's part parameters from a Mouser result - so a part created from Mouser
arrives with OMG's Component Type, gauges, colours, contact count, series
and so on already filled in, under the InvenTree template names OMG uses
(OMG > Component Settings > Part parameters, read from OMG's
/api/parts/part-profiles/).

Used by:
  - core.mouser_import_parameters(): the Mouser Integration plugin's
    "Import from Supplier" wizard asks for these (its hook). The values
    appear on its Parameters step, ticked, for a person to check, edit or
    untick before anything is saved.
  - core.mouser_part_created(): parts the Mouser plugin's order import
    creates get them set straight away (pending_parts._set_omg_parameters).
  - pending_parts.import_pending(): parts OMG picked from Mouser, created
    from the "Mouser Import - Pending Parts" dashboard item - the kind OMG
    sends (connector, wire...) gives the Component Type.

Only what Mouser states clearly is filled; anything unclear is left blank
for the OMG Part Setup panel (which flags missing required values). Only
the roles in the guessed Component Type's profile are filled, so a contact
never gets wire parameters. Pure functions - no InvenTree imports.
"""
import logging
import re

from .gauge_autofill import normalise_awg
from .selection_match import join_items, norm, split_items, suggest

# Component Type from the words in a Mouser listing (description + attribute
# values), first match wins - most specific first.
TYPE_WORDS = (
    # a diode plug (moulded, plugs into a connector) or an inline diode - first: "diode plug" is no Connector
    ('Diode', (r'\bdiodes?\b',)),
    # a terminating resistor plug - before Connector ("plug"); a connector kit "with resistor" stays a Connector
    ('Resistor', (r'\bresistor plug', r'\bterminating plug', r'\bterminator plug')),
    # plugs whose pins are joined - before Connector ("plug")
    ('Loop Plug', (r'\bloop ?(?:back )?plug', r'\bshorting plug')),
    ('Splice Plug', (r'splice plug', r'jumper plug', r'\bbuss(?:ed)?\b(?! ?bar)')),
    # Deutsch wedgelocks are the connector's Lock (W2S...); Secondary Lock is
    # for housings that need a separate TPA as well (e.g. Bosch EMS).
    ('Secondary Lock', (r'secondary lock', r'\btpa\b', r'terminal position assur')),
    ('Lock', (r'\block\b', r'wedge ?lock', r'\blatch\b', r'\bwedge\b')),
    ('Boot', (r'\bboot\b',)),
    ('Backshell', (r'back ?shell',)),
    ('Cap', (r'\bcover\b', r'\bcap\b', r'dust cap')),      # OMG has no Cover - a cap closes a connector off
    ('Seal', (r'\bseal\b', r'grommet', r'wire seal')),
    ('Blank', (r'cavity plug', r'sealing plug', r'\bblank', r'filler plug', r'dummy plug')),
    ('Ferrule', (r'\bferrules?\b', r'\bbootlace\b', r'\bend sleeve\b')),
    # a ring lug / spade / eyelet used on its own (pins - + * #), not a contact in a housing
    ('Terminal', (r'ring terminal', r'\blug\b', r'\bspade\b', r'\beyelet\b', r'quick disconnect', r'\bfork terminal')),
    ('Contact', (r'\bcontact\b', r'\bterminal\b', r'\bsocket contact', r'\bpin contact', r'crimp')),
    ('Multicore', (r'multi.?conductor', r'multicore', r'\bcable\b')),
    ('Wire', (r'\bwire\b', r'hook.?up', r'\btxl\b', r'\bgxl\b', r'\bsxl\b')),
    ('Connector', (r'connector', r'housing', r'receptacle', r'\bplug\b')),
    ('Resistor', (r'\bresistors?\b',)),       # a resistor on its own (in a junction / splice)
)

# OMG's kind for a pending part -> Component Type.
KIND_TYPES = {'connector': 'Connector', 'wire': 'Wire', 'conductor': 'Wire', 'multicore': 'Multicore',
              'contact': 'Contact', 'seal': 'Seal', 'blank': 'Blank'}

ATTR_KEYS = {
    'insulation': ('Insulation Material', 'Jacket Material', 'Insulation', 'Insulation Type'),
    'conductor_material': ('Conductor Material', 'Material - Conductor', 'Conductor'),
    'voltage': ('Voltage Rating', 'Rated Voltage', 'Voltage Rating DC', 'Voltage Rating AC'),
    'temperature_max': ('Maximum Operating Temperature', 'Max Operating Temperature'),
    'temperature_range': ('Operating Temperature Range', 'Operating Temperature'),
    'series': ('Series',),
    'strip_length': ('Strip Length', 'Wire Strip Length'),
    'core_count': ('Number of Conductors', 'Conductors', 'Number of Cores'),
}

_AWG_RANGE = re.compile(r'(\d{1,2}|[1-4]/0)\s*(?:AWG)?\s*(?:-|to|~)\s*(\d{1,2}|[1-4]/0)\s*AWG', re.I)
_AWG_ONE = re.compile(r'(\d{1,2}|[1-4]/0)\s*AWG', re.I)
_MM2_RANGE = re.compile(r'(\d+(?:[.,]\d+)?)\s*(?:mm\^?2|mm²)?\s*(?:-|to|~)\s*(\d+(?:[.,]\d+)?)\s*(?:mm\^?2|mm²|sq\.? ?mm)', re.I)
_MM2_ONE = re.compile(r'(\d+(?:[.,]\d+)?)\s*(?:mm\^?2|mm²|sq\.? ?mm)', re.I)
_NUMBER = re.compile(r'-?\d+(?:[.,]\d+)?')


def _text(data):
    attrs = data.get('attributes') or {}
    return ' '.join([str(data.get('description') or '')] + [str(v) for v in attrs.values()]).lower()


def _attr(data, key):
    attrs = data.get('attributes') or {}
    for name in ATTR_KEYS[key]:
        for k, v in attrs.items():
            if k.strip().lower() == name.lower() and str(v or '').strip() not in ('', '-'):
                return str(v).strip()
    return ''


def _num(text):
    m = _NUMBER.search(str(text or ''))
    return f"{float(m.group(0).replace(',', '.')):g}" if m else ''


# Mouser product categories of the parts OMG's harnesses use - connectors,
# their contacts / seals / accessories, terminals, wire and cable. Anything
# else from a Mouser order (fuses, ICs, tools, terminal blocks...) gets no
# OMG parameters: guessing a type from its description would be wrong too
# often ("wirewound resistor" is not a Wire).
HARNESS_CATEGORIES = re.compile(r'connector|contacts?\b|terminals\b|\bwire\b|hook.?up|cable|backshell|'
                                r'boots?\b|grommet|\bseals?\b', re.I)
NOT_HARNESS_CATEGORIES = re.compile(r'terminal block|pcb|board|ic socket|test|tool|fiber|optic|rf |coax|'
                                    r'usb|ethernet|modular|\bfuse', re.I)


def harness_listing(data):
    """True when Mouser files this listing under a harness-part category (see HARNESS_CATEGORIES)."""
    category = str((data or {}).get('category') or '')
    return bool(HARNESS_CATEGORIES.search(category)) and not NOT_HARNESS_CATEGORIES.search(category)


# A connector housing, whatever else its description says ("..., Enhanced seal" on a Deutsch HDP20 is the housing's
# seal, not a Seal part): a Deutsch housing part number, or a connector word with a way count
DEUTSCH_HOUSING_PN = re.compile(r'^(?:DT[MP]?0[46]-|DRC\d{2}-|AEC\d{2}-|HD1[046]-|HD(?:P2|[BN]?3)[46]-)', re.I)
_CONNECTOR_WORD = re.compile(r'connector|housing|receptacle|\bplug\b')
_WAY_COUNT = re.compile(r'\b\d{1,3}\s*(?:p\b|pos\b|position|ways?\b|pins?\b|contacts\b|cavit)')


def _is_connector(data, text):
    if DEUTSCH_HOUSING_PN.match(str(data.get('mpn') or '').strip()):
        return True
    return bool(_CONNECTOR_WORD.search(text) and (data.get('contact_count') or _WAY_COUNT.search(text)))


def guess_component_type(data):
    """Component Type for a Mouser result, or '' if nothing is clear."""
    text = _text(data)
    for ctype, patterns in TYPE_WORDS:
        if any(re.search(p, text) for p in patterns):
            if ctype == 'Seal' and _is_connector(data, text):
                return 'Connector'        # a sealed connector, not a seal
            return ctype
    return ''


def _gauges(data):
    """{'awg': '16'} / {'mm2': '1.5'} for a single size, or {'awg_range': (thin, thick)} / {'mm2_range': ...}."""
    attrs = data.get('attributes') or {}
    sources = [v for k, v in attrs.items() if re.search(r'gauge|awg|wire size|conductor size|cross.?section|csa', k, re.I)]
    for value in sources:
        m = _AWG_RANGE.search(str(value))
        if m:
            a, b = normalise_awg(m.group(1)), normalise_awg(m.group(2))
            if a and b:
                # thin end = bigger AWG number
                thin, thick = sorted((a, b), key=lambda x: -(1 - int(x[0]) if '/' in x else int(x)))
                return {'awg_range': (thin, thick)} if thin != thick else {'awg': thin}
        m = _MM2_RANGE.search(str(value))
        if m:
            lo, hi = sorted((float(m.group(1).replace(',', '.')), float(m.group(2).replace(',', '.'))))
            return {'mm2_range': (f"{lo:g}", f"{hi:g}")} if lo != hi else {'mm2': f"{lo:g}"}
    for value in sources:
        m = _AWG_ONE.search(str(value))
        if m and normalise_awg(m.group(1)):
            return {'awg': normalise_awg(m.group(1))}
        m = _MM2_ONE.search(str(value))
        if m:
            return {'mm2': f"{float(m.group(1).replace(',', '.')):g}"}
    return {}


def _side(data):
    text = _text(data)
    if re.search(r'receptacle|\brcpt\b|\brecp\b', text):
        return 'Receptacle'
    if re.search(r'\bplug\b', text):
        return 'Plug'
    return ''


def _mating_side(data):
    """
    A splice / loop / diode plug's Side: its own - it plugs into the connector, so it's the other half (OMG
    fits a receptacle splice plug to a plug connector). "Splice plug" / "loop plug" in the name doesn't count
    as saying it's a plug.
    """
    text = re.sub(r'\b(?:splice|jumper|buss(?:ed)?|diode|resistor|terminat(?:ing|or)|loop(?: ?back)?|shorting)\s+plugs?\b', '',
                  _text(data))
    if re.search(r'receptacle|\brcpt\b|\brecp\b', text):
        return 'Receptacle'
    if re.search(r'\bplug\b', text):
        return 'Plug'
    return ''


def _max_temperature(data):
    direct = _num(_attr(data, 'temperature_max'))
    if direct:
        return direct
    numbers = _NUMBER.findall(_attr(data, 'temperature_range').replace(' ', ''))
    return f"{float(numbers[-1].replace(',', '.')):g}" if numbers else ''


def _series(data):
    value = re.sub(r'\bseries\b', '', _attr(data, 'series'), flags=re.I).strip(' -')
    return value


def omg_values(data, component_type):
    """{role: value} OMG can fill for this Mouser result, given its Component Type."""
    values = {'part.component_type': component_type} if component_type else {}
    gauges = _gauges(data)
    if component_type in ('Wire', 'Multicore'):
        if 'awg' in gauges:
            values['wire.gauge_awg'] = gauges['awg']
        if 'mm2' in gauges:
            values['wire.gauge_mm2'] = gauges['mm2']
        values['wire.insulation'] = _attr(data, 'insulation')
        values['wire.conductor_material'] = _attr(data, 'conductor_material')
        values['wire.primary_color'] = data.get('primary_color') or ''
        values['wire.secondary_color'] = data.get('secondary_color') or ''
        values['wire.max_temperature'] = _max_temperature(data)
        values['wire.voltage_rating'] = _num(_attr(data, 'voltage'))
        if data.get('outer_diameter'):
            values['wire.insulation_od'] = f"{float(data['outer_diameter']):g}"
        if component_type == 'Multicore':
            values['multicore.core_count'] = _num(_attr(data, 'core_count'))
    elif component_type in ('Contact', 'Terminal', 'Ferrule'):
        if 'awg_range' in gauges:
            values['contact.min_gauge'], values['contact.max_gauge'] = (f"{a} AWG" for a in gauges['awg_range'])
        elif 'awg' in gauges:
            values['contact.min_gauge'] = values['contact.max_gauge'] = f"{gauges['awg']} AWG"
        elif 'mm2_range' in gauges:
            values['contact.min_gauge'], values['contact.max_gauge'] = gauges['mm2_range']
        elif 'mm2' in gauges:
            values['contact.min_gauge'] = values['contact.max_gauge'] = gauges['mm2']
        values['contact.strip_length'] = _num(_attr(data, 'strip_length'))
        if component_type == 'Contact':      # pin or socket: a Deutsch number (0460 / 0462), else the listing's words
            from .pin_socket import contact_kind
            kind = contact_kind(data.get('mpn'), data.get('description'))
            if kind:
                values['contact.kind'] = kind.capitalize()
    elif component_type == 'Connector':
        if data.get('contact_count'):
            values['connector.contact_count'] = str(data['contact_count'])
        values['connector.series'] = _series(data)
        values['connector.side'] = _side(data)
    elif component_type in ('Splice Plug', 'Loop Plug', 'Diode', 'Resistor'):   # loop / diode / resistor plugs fit like a splice plug
        values['connector.series'] = _series(data)
        values['connector.side'] = _mating_side(data)
    elif component_type:      # an accessory kind (Lock, Boot, Cap...) - made its Fits row by as_fits
        values['connector.series'] = _series(data)
        values['connector.side'] = _side(data)
        if data.get('contact_count'):
            values['accessory.ways'] = str(data['contact_count'])
    if component_type and component_type not in ('Wire', 'Multicore', 'Contact', 'Terminal', 'Ferrule', 'Seal', 'Blank'):
        values.update(key_from_part_number(data.get('mpn')))     # Key / a lock's feature (as_fits, or dropped)
    return {role: value for role, value in values.items() if str(value or '').strip()}


# Keys (OMG's components/connector_keys.py - the same rules): a Deutsch housing's key is the letter (or two digits) after
# its P / S - DT06-08SA is A, DRC26-50S02 is 02 - but not HD30 / HDP20's N / T / E (seal sizes). A DT wedgelock carries
# the key for the 2 / 4 way housings: W2PB is B, W3S-1939 is J1939; -P012 = Enhanced seal, -SDT-12V / 24V = LED.
_KEYED_HOUSING = [
    re.compile(r'^(?:DTM|DTP|DT)0[46]-0?\d{1,2}[PS]([A-D])(?![A-Z])', re.I),
    re.compile(r'^DRC\d{2}-\d{2}[PS](\d{2}|[A-D])(?![A-Z0-9])', re.I),
    re.compile(r'^DRB\d{2}-\d+[PS]([A-D])', re.I),
]
_WEDGELOCK = re.compile(r'^WM?-?(\d{1,2})([PS])([A-D])?(?=$|-)', re.I)
_LOCK_FEATURES = [(re.compile(r'-P012\b', re.I), 'Enhanced seal'), (re.compile(r'-SDT-\d+V\b', re.I), 'LED')]
FEATURE = '_feature'        # a lock's housing feature (W2S-P012: Enhanced seal) - only ever goes in its Fits row


# a key as it's kept everywhere (OMG's connector_keys.clean - the same rule): only the key itself, upper case -
# "Coded 1" / "coding-1" / "Key 1" -> "1", "a" / "A-coded" -> "A", "J 1939" -> "J1939"; no key however written -> ''
NO_KEY = {'', 'NONE', 'NO', 'NOKEY', 'NA', 'NOTKEYED', 'UNKEYED', 'NOCODE', 'NOCODING', 'NOTCODED', 'UNCODED'}
_KEY_WORDS = re.compile(r'\b(key(ed|ing)?|cod(e|ed|ing)|pos(ition)?)\b', re.I)


def clean_key(value):
    """The key as OMG and InvenTree keep it ('' = no key)."""
    if norm(value) in NO_KEY:
        return ''
    return norm(_KEY_WORDS.sub(' ', str(value or '')))


def key_from_part_number(name):
    """{'connector.key', FEATURE} that a Deutsch housing's or wedgelock's part number says (only those)."""
    text = str(name or '').strip()
    out = {}
    for regex in _KEYED_HOUSING:
        m = regex.match(text)
        if m:
            out['connector.key'] = m.group(1).upper()
            break
    m = _WEDGELOCK.match(text)
    if m:
        if m.group(3):
            out['connector.key'] = m.group(3).upper()
        elif re.search(r'-1939\b', text):
            out['connector.key'] = 'J1939'
        for regex, feature in _LOCK_FEATURES:
            if regex.search(text):
                out[FEATURE] = feature
    return out


def _to_list(value, values, per_item):
    """
    `value` as its selection list's own spelling ("Deutsch DT Series" -> "DT"),
    or '' if nothing in the list matches - better blank (the Part Setup panel
    flags it) than a near-miss that OMG's matching would never find.
    """
    if per_item:
        items = [suggest(item, values) for item in split_items(value)]
        return join_items(item for item in items if item)
    return suggest(value, values) or ''


def _yours(role, config):
    """True if the role's list is the company's own (its words theirs - supplier words mapped on OMG's
    Component Settings > External mappings), not one of OMG's."""
    return any(info.get('owner') == 'yours' and role in (info.get('roles') or [])
               for info in (config.get('list_owners') or {}).values())


def _mapped(role, value, config):
    """The company's list value for a Mouser word (OMG's external mappings - saved there on purpose), or ''."""
    maps = (config.get('external_mappings') or {}).get(role) or {}
    return maps.get(norm(value), '') if maps else ''


def omg_parameters(data, config, component_type=None, lists=None, unmapped=None):
    """
    [(template name, value)] for a Mouser result, using OMG's config
    (/api/parts/part-profiles/): only roles in the Component Type's profile,
    colours mapped to OMG's colour list names. component_type: known type
    (a pending part's kind), else guessed from the listing. lists: {role:
    [values]} - OMG's selection lists (selection_lists.lists_for_roles);
    a value is matched to its list, and left out if nothing matches.
    A list of the company's own (Connector Series, Contact Series...): the
    company's mapping for Mouser's word first (OMG's External mappings),
    else its own spelling in the list; a word that's neither is left out and,
    given unmapped (a list), added to it ({role, external, example}) for
    report_unmapped to list on OMG to map.
    """
    if not config:
        return []
    ctype = component_type or guess_component_type(data)
    profile = (config.get('profiles') or {}).get(ctype) or {}
    allowed = set(profile.get('required', [])) | set(profile.get('optional', [])) | {'part.component_type'}
    colours = {}
    for name, codes, _hex in config.get('colours') or []:
        for word in [name] + str(codes or '').split(','):
            key = re.sub(r'[\s_/\-]+', '', str(word)).upper()
            if key:
                colours[key] = name
    values = omg_values(data, ctype)
    chosen = {}
    for role, value in values.items():
        if role not in allowed and not (role in FIT_PARTS and 'accessory.fits' in allowed):
            continue
        if role in (config.get('colour_roles') or []):
            value = colours.get(re.sub(r'[\s_/\-]+', '', value).upper(), value)
        mine = _yours(role, config)
        mapped = _mapped(role, value, config) if mine else ''
        if mapped:
            value = mapped
        elif lists and lists.get(role):
            per_item = bool(((config.get('selection_lists') or {}).get(role) or {}).get('per_item'))
            snapped = _to_list(value, lists[role], per_item)
            if not snapped:
                if mine and unmapped is not None:
                    unmapped.append({'role': role, 'external': value, 'example': data.get('mpn') or ''})
                continue
            value = snapped
        chosen[role] = value
    if FEATURE in values:
        chosen[FEATURE] = values[FEATURE]
    out = []
    for role, value in as_fits(chosen, allowed).items():
        template = ((config.get('roles') or {}).get(role) or {}).get('template')
        if template and role in allowed:
            out.append((template, value))
    return out


# what an accessory's Fits row is made of (a plug-in part keeps them as its own values)
FIT_PARTS = ('connector.series', 'connector.side', 'accessory.ways', 'connector.key')


def fit_row(series, ways='', side='', needs=()):
    """One Fits row written OMG's way (accessory_rules.format_fit_row): 'DT / 2 / Plug / / key B'."""
    side = '' if str(side or '').strip().lower() in ('', 'both') else str(side).strip()
    cols = [str(series or '').strip(), str(ways or '').strip(), side, '', ', '.join(n for n in needs if n)]
    while len(cols) > 1 and not cols[-1]:
        cols.pop()
    return ' / '.join(cols).replace(' /  / ', ' / / ').replace('/  /', '/ /')


def as_fits(values, allowed):
    """values with an accessory's series / side / ways / key / feature made its Fits row - when its type takes
    Fits (allowed: its profile's roles), else as they were less the feature."""
    values = dict(values)
    feature = values.pop(FEATURE, '')
    if 'accessory.fits' not in allowed or values.get('accessory.fits') or not values.get('connector.series'):
        return values
    key = values.get('connector.key', '')
    needs = ([f"key {key}"] if key else []) + ([feature] if feature else [])
    values['accessory.fits'] = fit_row(values['connector.series'], values.get('accessory.ways', ''),
                                       values.get('connector.side', ''), needs)
    for role in FIT_PARTS:
        if role not in allowed:
            values.pop(role, None)
    return values


def report_unmapped(words):
    """Tell OMG the Mouser words that matched nothing in the company's own lists - listed on Component Settings >
    External mappings to map once (then every Mouser fill uses it). Never stops an import: errors are ignored."""
    if not words:
        return
    from .part_setup import omg_call
    try:
        omg_call("post", "/api/parts/external-mappings/seen/", {"source": "mouser", "words": words[:200]}, timeout=10)
    except Exception:       # noqa: BLE001 - only a note for OMG's settings page
        logging.getLogger(__name__).info("Couldn't tell OMG about %d unmapped Mouser words", len(words))
