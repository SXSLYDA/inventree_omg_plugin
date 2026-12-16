"""
Pins and sockets - the plugin's copy of OMG's components/pin_socket.py rules (keep in step). No Django here, so the
Mouser fill and the tests can use it on its own.

  contact_kind(name, description)   'pin' / 'socket' / '' - a Deutsch number (0460 / 1060 pin, 0462 / 1062 socket),
                                    else the description's words
  connector_takes(said, side)       what OMG's library says its part number takes, else its Side
                                    (Receptacle pins, Plug sockets)
  map_kinds(cavity_map, number, side) every kind a connector takes - each range's pins / sockets, else connector_takes

What a housing's part number says (DT04-2P pins, DRC16-40S sockets) is OMG's library (its part-number patterns,
the company's own before global ones) - asked with part_setup.omg_takes, never kept here.
  stored_kind(value)                a contact's own Pin or Socket parameter as 'pin' / 'socket'
"""
import re

PIN, SOCKET = 'pin', 'socket'

# Deutsch contacts: 0460 / 1060 = pin, 0462 / 1062 = socket
_DEUTSCH_CONTACT_KIND = re.compile(r'^(?:04|10)6([02])-')
_SOCKET_WORDS = re.compile(r'\b(?:socket|female|receptacle contact)\b', re.I)
_PIN_WORDS = re.compile(r'\b(?:pin|male|tab)\b', re.I)


def contact_kind(name, description=''):
    """'pin', 'socket' or '' (can't tell) for a contact, from its Deutsch part number or its description."""
    m = _DEUTSCH_CONTACT_KIND.match(str(name or '').strip())
    if m:
        return PIN if m.group(1) == '0' else SOCKET
    text = str(description or '')
    socket, pin = bool(_SOCKET_WORDS.search(text)), bool(_PIN_WORDS.search(text))
    return SOCKET if socket and not pin else PIN if pin and not socket else ''


def connector_takes(said='', side=''):
    """The contact kind a connector takes: what OMG's library says its part number takes (said), else its Side
    (Receptacle = pins, Plug = sockets - OMG's convention); '' when neither says."""
    if said in (PIN, SOCKET):
        return said
    return {'receptacle': PIN, 'plug': SOCKET}.get(str(side or '').strip().lower(), '')


TAKES = {'pins': PIN, 'pin': PIN, 'male': PIN, 'sockets': SOCKET, 'socket': SOCKET, 'female': SOCKET,
         'either': 'either', 'any': 'either', 'both': 'either'}


def map_kinds(text, number='', side=''):
    """The kinds a connector takes (OMG's pin_socket.connector_kinds): each Cavity Map range's pins / sockets, and
    for ranges that don't say, connector_takes (number: what OMG's library says the part number takes). A Sure
    Seal with both: {'pin', 'socket'}."""
    kinds, unsaid = set(), False
    for entry in re.split(r'[;\n]+', str(text or '')):
        if ':' not in entry:
            continue
        options = [o.strip().lower() for o in entry.split(':', 1)[1].split('/')[1:]]
        if entry.split(':', 1)[1].split('/', 1)[0].strip().lower() == 'solder':
            continue
        said = [TAKES[o] for o in options if o in TAKES]
        for k in said:
            kinds.update({PIN, SOCKET} if k == 'either' else {k})
        unsaid = unsaid or not said
    if unsaid or not kinds:
        guess = connector_takes(number, side)
        if guess:
            kinds.add(guess)
    return kinds


def stored_kind(value):
    """A contact's own Pin or Socket parameter as 'pin' / 'socket' ('' if not set)."""
    kind = TAKES.get(str(value or '').strip().lower(), '')
    return kind if kind in (PIN, SOCKET) else ''
