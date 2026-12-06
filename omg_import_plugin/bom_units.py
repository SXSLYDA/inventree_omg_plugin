"""
A part's Units (InvenTree's Units field) and its BOM quantity.

A BOM line's quantity is in the part's own Units, so the same 120 mm of heatshrink is 120 on a part in mm, 0.12 in
m, and 3 on one bought in pieces (three 40 mm pieces). OMG gives each line by length (metres), weight (kg, braid
yarn with a Yarn Weight) and / or a count; quantity() turns that into the part's Units, and problem() says why it
can't. The same tables as OMG's backend/components/bom_units.py (Sync Check warns from those) - keep them in step.

  LENGTH, WEIGHT, COUNT        what a line can be bought in (a part's Units must be one of the line's)
  measure(units)               -> ('length', metres per unit) / ('weight', kg per unit) / ('count', 1) /
                                  ('blank', None) / ('unknown', None)
  problem(units, accepts, ...) -> '' or why the part's Units won't do
  quantity(units, metres, kg, count) -> the line's quantity in the part's Units, or None

Blank Units: InvenTree's "pieces". Fine for a line OMG counts (cable ties); a line bought by length or weight
needs its Units set - a blank there is a problem, not a guess.
"""

LENGTH, WEIGHT, COUNT = 'length', 'weight', 'count'

METRES = {
    'm': 1.0, 'metre': 1.0, 'metres': 1.0, 'meter': 1.0, 'meters': 1.0,
    'mm': 0.001, 'millimetre': 0.001, 'millimetres': 0.001, 'millimeter': 0.001, 'millimeters': 0.001,
    'cm': 0.01, 'centimetre': 0.01, 'centimetres': 0.01, 'centimeter': 0.01, 'centimeters': 0.01,
    'km': 1000.0,
    'ft': 0.3048, 'foot': 0.3048, 'feet': 0.3048,
    'in': 0.0254, 'inch': 0.0254, 'inches': 0.0254,
    'yd': 0.9144, 'yard': 0.9144, 'yards': 0.9144,
}
KILOGRAMS = {
    'kg': 1.0, 'kilogram': 1.0, 'kilograms': 1.0,
    'g': 0.001, 'gram': 0.001, 'grams': 0.001,
    'lb': 0.45359237, 'lbs': 0.45359237, 'pound': 0.45359237, 'pounds': 0.45359237,
}
PIECES = {'pcs', 'pc', 'piece', 'pieces', 'each', 'ea'}

SUGGEST = {LENGTH: 'mm or m', WEIGHT: 'kg or g', COUNT: 'pcs'}


def measure(units):
    """What a part's Units measure: (LENGTH, metres per unit), (WEIGHT, kg per unit), (COUNT, 1), ('blank', None)
    or ('unknown', None)."""
    key = str(units or '').strip().lower().rstrip('.')
    if not key:
        return 'blank', None
    if key in METRES:
        return LENGTH, METRES[key]
    if key in KILOGRAMS:
        return WEIGHT, KILOGRAMS[key]
    if key in PIECES:
        return COUNT, 1.0
    return 'unknown', None


def _words(accepts):
    names = {LENGTH: 'length', WEIGHT: 'weight', COUNT: 'pieces'}
    return ' or '.join(names[a] for a in accepts)


def problem(units, accepts, what='It'):
    """'' when a part with these Units can carry a line bought in any of accepts (LENGTH / WEIGHT / COUNT),
    else what's wrong and what to set - what: how the message names the part."""
    kind, _ = measure(units)
    allowed = ', '.join(SUGGEST[a] for a in accepts)
    if kind == 'blank':
        if accepts == (COUNT,):
            return ''
        return f"{what} has no Units in InvenTree - it goes on the BOM by {_words(accepts)}: set Units to {allowed}."
    if kind == 'unknown':
        return f"{what} has Units '{units}', which OMG can't convert - set Units to {allowed}."
    if kind not in accepts:
        return f"{what} has Units '{units}' ({kind}), but it goes on the BOM by {_words(accepts)} - set Units to {allowed}."
    return ''


def quantity(units, metres=None, kg=None, count=None):
    """The BOM quantity in the part's Units - by length, weight or count, whichever its Units measure and OMG
    gave - or None when they don't fit (problem() says why). Blank Units count pieces."""
    kind, factor = measure(units)
    if kind == LENGTH and metres is not None:
        return round(metres / factor, 4)
    if kind == WEIGHT and kg is not None:
        return round(kg / factor, 4)
    if kind in (COUNT, 'blank') and count is not None:
        return count
    return None
