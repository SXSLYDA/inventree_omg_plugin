import { useCallback, useEffect, useMemo, useState } from 'react';
import {
    ActionIcon, Alert, Anchor, Autocomplete, Badge, Box, Button, Card, Checkbox, Collapse, Divider, Group, Image, Loader,
    MultiSelect, NumberInput, Paper, Popover, SegmentedControl, Select, SimpleGrid, Stack, Tabs, Text, TextInput,
    ThemeIcon, Title, Tooltip, UnstyledButton,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
    IconAlertTriangle, IconBox, IconCheck, IconCloudOff, IconInfoCircle, IconPlug, IconPlus, IconRefresh, IconTrash,
} from '@tabler/icons-react';

import { checkPluginVersion, type InvenTreePluginContext } from '@inventreedb/ui';

// One panel on a part's page - "OMG Setup" (backend: part_setup.py, accessory_setup.py), in tabs:
//   Details      the Component Type and every parameter OMG needs for it
//   Cavities     (connectors) the Cavity Map as ranges + the related contacts / seals / blanks
//   Accessories  on a connector: which locks / boots / caps fit and which are required;
//                on an accessory: which connectors it fits
// What each type needs, template names, AWG sizes and colours come from OMG. A link can open a tab:
// /part/<pk>/omg-part-setup?tab=cavities (or accessories).

// the option on a set field's list that clears it (saving then removes the parameter from the part)
const NONE = '__none__';
const NONE_LABEL = 'None - remove it';
// a connector with its own backshell (MS style): ticked, its exit angle and the ways it can exit - its own card
const BACKSHELL = 'connector.backshell_included';
const BACKSHELL_EXITS: Record<string, string> = { 'accessory.exit_angle': 'Backshell exit angle',
    'accessory.exit_direction': 'Ways the backshell can exit' };
const PLUGIN = '/plugin/omg-harness-import';
// Every call reaches OMG (part profiles, rules) - often longer than the 5s default of InvenTree's API client.
const LONG = { timeout: 60000 };
const TITLE = 'OMG Setup';

// ==================== Wire sizes: mm² and AWG ====================
// A contact's / terminal's Min / Max Gauge can be written either way: "0.5" (a bare number is mm²) or
// "20 AWG". OMG compares them in mm² - these show the same size in the other unit, from OMG's table.

const GAUGE_RANGE_ROLES = ['contact.min_gauge', 'contact.max_gauge'];

function gaugeBoth(raw: string | undefined | null, table: Record<string, string | number>): string {
    const text = String(raw ?? '').trim();
    if (!text) return '';
    const isAwg = /awg|#|\/0/i.test(text);
    const number = parseFloat(text.replace(',', '.').replace(/^[^\d]*/, ''));
    if (Number.isNaN(number)) return '';
    if (isAwg) {
        const awg = text.match(/(\d\/0|\d+)/)?.[1] || '';
        const mm2 = table[awg];
        return mm2 !== undefined ? `${awg} AWG = ${Number(mm2)} mm²` : `${awg} AWG`;
    }
    let best = '', diff = Infinity;          // nearest AWG size in the table
    for (const [awg, mm2] of Object.entries(table)) {
        const d = Math.abs(Number(mm2) - number);
        if (d < diff) { diff = d; best = awg; }
    }
    return best ? `${number} mm² ≈ ${best} AWG` : `${number} mm²`;
}

function gaugeRange(min: string | undefined, max: string | undefined, table: Record<string, string | number>): string {
    const lo = gaugeBoth(min, table), hi = gaugeBoth(max, table);
    if (!lo && !hi) return '';
    return lo === hi ? lo : `${lo || '?'} to ${hi || '?'}`;
}

// ==================== Small shared pieces ====================

function apiError(error: any, fallback: string): string {
    const data = error?.response?.data;
    if (data?.detail) return String(data.detail);
    if (data?.errors && Array.isArray(data.errors)) return data.errors.join(' ');
    return error?.message || fallback;
}


// An ⓘ with the longer explanation - instead of a sentence under every field
function Help({ text }: { text: string }) {
    if (!text) return null;
    return (
        <Tooltip label={text} multiline w={300} withArrow>
            <IconInfoCircle size={14} style={{ color: 'var(--mantine-color-gray-5)', verticalAlign: -2, marginLeft: 4 }} />
        </Tooltip>
    );
}

function SectionTitle({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
    return (
        <Group justify="space-between" gap="xs">
            <Text size="xs" fw={700} c="dimmed" tt="uppercase">{children}</Text>
            {right}
        </Group>
    );
}

// Unsaved changes on a tab: shown only while there are some
function SaveBar({ count, saving, disabled, onSave, onDiscard, label = 'Save' }: {
    count: number; saving: boolean; disabled?: boolean; onSave: () => void; onDiscard: () => void; label?: string;
}) {
    if (!count) return null;
    return (
        <Paper withBorder shadow="sm" p="xs" px="md" radius="md"
            style={{ position: 'sticky', bottom: 8, zIndex: 5, background: 'var(--mantine-color-indigo-0)' }}>
            <Group justify="space-between">
                <Text size="sm" fw={500}>{count} unsaved change{count === 1 ? '' : 's'}</Text>
                <Group gap="xs">
                    <Button size="xs" variant="default" onClick={onDiscard} disabled={saving}>Discard</Button>
                    <Button size="xs" onClick={onSave} loading={saving} disabled={disabled}>{label}</Button>
                </Group>
            </Group>
        </Paper>
    );
}

interface TablePart { pk: number; name: string; ipn?: string; description?: string; thumbnail?: string; }

// A part number that opens the part inside InvenTree (its router - no page reload); ctrl-click: a new tab
function PartLink({ context, part, query = '' }: { context: InvenTreePluginContext; part: TablePart; query?: string }) {
    const path = `/part/${part.pk}/${query}`;
    return (
        <Anchor size="sm" fw={600} href={`/web${path}`} onClick={(e: React.MouseEvent) => {
            e.stopPropagation();
            if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            context.navigate(path);
        }}>{part.name}</Anchor>
    );
}

// A part to pick, as a tile: picture, part number, description, a tick when picked
function PartTile({ context, part, picked, disabled, onToggle, children }: {
    context: InvenTreePluginContext; part: TablePart; picked: boolean; disabled?: boolean; onToggle: () => void;
    children?: React.ReactNode;
}) {
    return (
        <UnstyledButton onClick={() => !disabled && onToggle()} style={{ cursor: disabled ? 'default' : 'pointer' }}
            aria-pressed={picked}>
            <Card withBorder padding="xs" radius="md" h="100%" style={{
                borderColor: picked ? 'var(--mantine-color-indigo-5)' : undefined,
                background: picked ? 'var(--mantine-color-indigo-0)' : undefined }}>
                <Group gap="xs" wrap="nowrap" align="flex-start">
                    {part.thumbnail
                        ? <Image src={part.thumbnail} w={40} h={40} fit="contain" radius="sm" />
                        : <Box w={40} h={40} style={{ flex: '0 0 40px', borderRadius: 6, background: 'var(--mantine-color-gray-1)' }} />}
                    <Stack gap={0} style={{ minWidth: 0, flex: 1 }}>
                        <PartLink context={context} part={part} />
                        {part.description ? <Text size="xs" c="dimmed" lineClamp={2}>{part.description}</Text> : null}
                        {children}
                    </Stack>
                    {picked
                        ? <IconCheck size={18} color="var(--mantine-color-indigo-6)" style={{ flex: '0 0 18px' }} />
                        : <Box w={18} />}
                </Group>
            </Card>
        </UnstyledButton>
    );
}

// A list of tiles with a search box once there are enough to need one
function PartTiles<T extends TablePart>({ context, parts, picked, onToggle, disabled, extra }: {
    context: InvenTreePluginContext; parts: T[]; picked: Set<number>; onToggle: (pk: number, on: boolean) => void;
    disabled?: boolean; extra?: (p: T) => React.ReactNode;
}) {
    const [term, setTerm] = useState('');
    const words = term.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = parts.filter((p) => words.every((w) => `${p.name} ${p.ipn || ''} ${p.description || ''}`.toLowerCase().includes(w)));
    return (
        <Stack gap={6}>
            {parts.length > 6 && <TextInput size="xs" w={300} placeholder="Search part number or description" value={term}
                onChange={(e) => setTerm(e.currentTarget.value)} />}
            <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="xs">
                {shown.map((p) => (
                    <PartTile key={p.pk} context={context} part={p} picked={picked.has(p.pk)} disabled={disabled}
                        onToggle={() => onToggle(p.pk, !picked.has(p.pk))}>{extra?.(p)}</PartTile>
                ))}
            </SimpleGrid>
            {!shown.length && <Text size="sm" c="dimmed">{parts.length ? `Nothing matches "${term}".` : 'No parts.'}</Text>}
        </Stack>
    );
}

// ==================== The header's status: OMG's data check, and "not sent to OMG" ====================

interface PartIssue { part: number; message: string; used_by: { harness: string; what: string }[]; used_count: number; }
interface PartCheckState {
    report: { checks: { key: string; title: string; issues: PartIssue[] }[] } | null;
    checked_at: string | null;
    running: boolean;
    error: string;
}

// OMG's Part Data Check for this part - a badge, its problems in a popover
// recheck: bumped by the panel (its reload button, a save) - the part is checked again
function DataCheckBadge({ context, partId, recheck }: { context: InvenTreePluginContext; partId: number; recheck: number }) {
    const [stored, setStored] = useState<PartCheckState | null>(null);
    const load = useCallback(async (refresh = false) => {
        try {
            const response = await context.api.get(`${PLUGIN}/data-check/`,
                { params: { part: partId, ...(refresh ? { refresh: 1 } : {}) }, ...LONG });
            setStored(response.data);
        } catch {
            setStored(null);
        }
    }, [context.api, partId]);
    useEffect(() => { load(); }, [load]);
    useEffect(() => { if (recheck) load(true); }, [recheck, load]);
    useEffect(() => {
        if (!stored?.running) return;
        const timer = setTimeout(() => load(), 3000);
        return () => clearTimeout(timer);
    }, [stored, load]);
    if (!stored) return null;
    const issues = (stored.report?.checks || []).flatMap((c) => c.issues.map((i) => ({ ...i, title: c.title })));
    const when = stored.checked_at ? new Date(stored.checked_at).toLocaleString() : '';
    const used = issues.find((i) => i.used_count);
    const badge = stored.running ? <Badge variant="light" color="gray" leftSection={<Loader size={10} />}>Checking</Badge>
        : !stored.report ? <Badge variant="light" color="gray">Not checked</Badge>
        : issues.length ? <Badge variant="light" color="orange" style={{ cursor: 'pointer' }}>{issues.length} data problem{issues.length === 1 ? '' : 's'}</Badge>
        : <Badge variant="light" color="green" style={{ cursor: 'pointer' }}>Data check OK</Badge>;
    return (
        <Popover width={360} position="bottom-end" withArrow shadow="md">
            <Popover.Target><span>{badge}</span></Popover.Target>
            <Popover.Dropdown>
                <Stack gap={6}>
                    <Text size="sm" fw={600}>OMG data check</Text>
                    {issues.map((i) => <Text key={`${i.title}-${i.message}`} size="xs"><b>{i.title}:</b> {i.message}</Text>)}
                    {stored.report && stored.error && <Text size="xs" c="red">The last check failed: {stored.error} - this is the one before it.</Text>}
                    {!issues.length && <Text size="xs" c="dimmed">{stored.report ? 'Nothing wrong with this part.' : stored.error || "OMG hasn't checked parts yet."}</Text>}
                    {used && <Text size="xs" c="dimmed">Used on {used.used_by.slice(0, 3).map((u) => `${u.harness} (${u.what})`).join(', ')}
                        {used.used_count > 3 ? ` and ${used.used_count - 3} more` : ''}.</Text>}
                    <Group justify="space-between">
                        <Text size="xs" c="dimmed">{when && `Checked ${when}`}</Text>
                        <Button size="compact-xs" variant="light" onClick={() => load(true)} loading={stored.running}>Check again</Button>
                    </Group>
                </Stack>
            </Popover.Dropdown>
        </Popover>
    );
}

// "Changed in InvenTree - OMG not updated" (the plugin's omg_refresh.py), with Retry
function SyncFlag({ context, partId }: { context: InvenTreePluginContext; partId: number }) {
    const [flag, setFlag] = useState<{ error: string; unchecked: boolean; since: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const url = `${PLUGIN}/omg-sync/`;
    const load = useCallback(async () => {
        try {
            const response = await context.api.get(url, { params: { part: partId } });
            setFlag(response.data.pending[0] || null);
        } catch {
            setFlag(null);
        }
    }, [context.api, partId, url]);
    useEffect(() => { load(); }, [load]);
    if (!flag) return null;
    const retry = async () => {
        setBusy(true);
        try {
            const response = await context.api.post(url, { parts: [partId] });
            notifications.show({ color: response.data.waiting ? 'orange' : 'green',
                message: response.data.waiting ? "OMG still can't be reached." : 'Sent to OMG.' });
            await load();
        } finally {
            setBusy(false);
        }
    };
    return (
        <Alert color="red" variant="light" icon={<IconCloudOff size={18} />} py="xs">
            <Group justify="space-between" wrap="nowrap">
                <Text size="sm">
                    <b>OMG hasn't got this part's last change</b> (since {new Date(flag.since).toLocaleString()}): {flag.error}
                    {flag.unchecked ? " Saved without OMG's harness check." : ''}
                </Text>
                <Button size="xs" loading={busy} onClick={retry}>Retry now</Button>
            </Group>
        </Alert>
    );
}

// ==================== Details ====================

interface FieldInfo {
    template: string;
    label: string;
    units: string;
    exists: boolean;
    choices: string[];
    suggestions: string[];   // OMG's selection list, not enforced on the template
    per_item: boolean;       // can hold several values ("DT, DTM")
    value: string | null;
}

interface Profile {
    required: string[];
    optional: string[];
    own_pins?: string[];     // a connector's own wire range and strip length - behind the own-pins switch
}

interface SetupState {
    error: string | null;
    can_edit: boolean;
    part: { pk: number; name: string; ipn: string; description: string };
    component_type: string;
    profile: string | null;
    profiles: Record<string, Profile>;
    fields: Record<string, FieldInfo>;
    missing_required: string[];
    standard_awg: string[];
    awg_to_mm2: Record<string, string | number>;
    colours: string[];
    colour_roles: string[];
    awg_roles: string[];
    accessory_types: string[];
    assembly?: boolean;          // built in InvenTree (a splice / resistor plug): an accessory type or InvenTree Only
    design?: { page: string; roles: string[] } | null;   // a plug designed in OMG: these fields come from its design
}

// ==================== Resistors ====================
// A resistor plug: one row per resistor - the two pins it's across and its resistance. Resistors may share a pin
// ((1, 2) 120 Ω (2, 3) 280 Ω). Saved as OMG reads it (backend resistors.py): one resistor - Resistor Pins "(1, 2)"
// and its Resistance (ohms, InvenTree checks the units); several - each pair with its own value in Resistor Pins and
// no Resistance. A resistor on its own (in a junction) has no pins - just its Resistance.

const RES_PINS = 'resistor.pins';
const RES_VALUE = 'resistor.value';
interface ResRow { id: number; a: string; b: string; ohms: string }
let resRowId = 0;
const resRow = (a = '', b = '', ohms = ''): ResRow => ({ id: ++resRowId, a, b, ohms });

// '120', '120R', '4.7k', '4k7', '1M', '120 Ω' -> ohms, null if it isn't a resistance (same as OMG's parse_ohms)
function parseOhms(text: string): number | null {
    const m = (text || '').trim().replace(',', '.').match(/^(\d+(?:\.\d+)?)\s*([rRkKmM]?)(\d*)\s*(?:ohms?|Ω)?$/i);
    if (!m) return null;
    const [, whole, letter, tail] = m;
    if (tail && !letter) return null;
    const n = parseFloat(tail && !whole.includes('.') ? `${whole}.${tail}` : whole);
    return n * ({ '': 1, r: 1, k: 1e3, m: 1e6 } as Record<string, number>)[letter.toLowerCase()];
}
const trimNum = (n: number) => String(parseFloat(n.toPrecision(6)));
const formatOhms = (n: number) => (n >= 1e6 ? `${trimNum(n / 1e6)} MΩ` : n >= 1e3 ? `${trimNum(n / 1e3)} kΩ` : `${trimNum(n)} Ω`);

function readResistors(pins: string, value: string): ResRow[] {
    const text = (pins || '').trim();
    const pair = (p: string, ohms: string): ResRow => {
        const [a = '', ...rest] = p.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
        return resRow(a, rest.join(', '), ohms.trim().replace(/^[\s,;=:]+/, ''));
    };
    let rows: ResRow[] = [];
    if (text.includes('(')) rows = [...text.matchAll(/\(([^()]*)\)([^()]*)/g)].map((m) => pair(m[1], m[2]));
    else if (text) rows = text.split(/[;\n]+/).filter((e) => e.trim()).map((e) => {
        const [p, ...v] = e.split('=');
        return pair(p, v.join('='));
    });
    if (!rows.length) return [resRow('', '', value || '')];
    return rows.map((r) => ({ ...r, ohms: r.ohms || (rows.length === 1 ? value || '' : '') }));
}

function writeResistors(rows: ResRow[]): { pins: string; value: string } {
    if (rows.length === 1) {
        const [r] = rows;
        const ohms = parseOhms(r.ohms);
        return { pins: r.a || r.b ? `(${r.a}, ${r.b})` : '', value: ohms === null ? r.ohms.trim() : trimNum(ohms) };
    }
    return { pins: rows.map((r) => {
        const ohms = parseOhms(r.ohms);
        return `(${r.a}, ${r.b}) ${ohms === null ? r.ohms.trim() : formatOhms(ohms)}`.trim();
    }).join(' '), value: '' };
}

function resistorProblems(rows: ResRow[]): string[][] {
    const seen: string[] = [];
    return rows.map((r) => {
        const out: string[] = [];
        const pins = [r.a.trim(), r.b.trim()];
        if (rows.length > 1 && (!pins[0] || !pins[1])) out.push('Both pins');
        else if ((pins[0] || pins[1]) && (!pins[0] || !pins[1])) out.push('Both pins, or neither (a resistor on its own)');
        if (pins[0] && pins[0].toUpperCase() === pins[1].toUpperCase()) out.push('Two different pins');
        const key = [...pins].map((p) => p.toUpperCase()).sort().join('|');
        if (pins[0] && pins[1] && seen.includes(key)) out.push('Same pins as another resistor');
        seen.push(key);
        if (r.ohms.trim() && parseOhms(r.ohms) === null) out.push('Not a resistance - e.g. 120, 4.7k, 4k7, 1M');
        if (rows.length > 1 && !r.ohms.trim()) out.push('Its resistance');
        return out;
    });
}

function ResistorsCard({ values, setValues, disabled, onProblems, inJunction = false }: {
    values: Record<string, string>; disabled: boolean; onProblems: (n: number) => void; inJunction?: boolean;
    setValues: (f: (old: Record<string, string>) => Record<string, string>) => void;
}) {
    const pins = values[RES_PINS] || '';
    const value = values[RES_VALUE] || '';
    const [rows, setRows] = useState<ResRow[]>(() => readResistors(pins, value));
    // read again when the saved values change underneath (loaded, saved, Discard) - not on every typed row
    // biome-ignore lint/correctness/useExhaustiveDependencies: rows are only compared, not a reason to read again
    useEffect(() => {
        const now = writeResistors(rows);
        if (now.pins !== pins || now.value !== value) setRows(readResistors(pins, value));
    }, [pins, value]);
    const problems = resistorProblems(rows);
    const saved = writeResistors(rows);
    const count = problems.filter((p) => p.length).length;
    useEffect(() => { onProblems(count); }, [count, onProblems]);
    useEffect(() => () => onProblems(0), [onProblems]);       // gone (another type picked): nothing to block
    const change = (next: ResRow[]) => {
        setRows(next);
        const out = writeResistors(next);
        setValues((old) => ({ ...old, [RES_PINS]: out.pins, [RES_VALUE]: out.value }));
    };
    const set = (i: number, patch: Partial<ResRow>) => change(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
    return (
        <Card withBorder radius="md" padding="sm">
            <Group justify="space-between" mb={4}>
                <Text size="sm" fw={500}>{inJunction ? 'Resistors inside' : 'Resistors'}<Help text={inJunction
                    ? "Each resistor moulded inside the junction: the two port pins it's across (A1 = port A pin 1) and its resistance. Leave it blank if there's none."
                    : "Each resistor in the plug: the two pins it's across and its resistance. Resistors may share a pin. Leave the pins blank for a resistor on its own (in a junction)."} /></Text>
                <Button size="compact-xs" variant="light" leftSection={<IconPlus size={14} />} disabled={disabled}
                    onClick={() => change([...rows, resRow()])}>Add a resistor</Button>
            </Group>
            <Stack gap={6}>
                {rows.map((r, i) => {
                    const ohms = parseOhms(r.ohms);
                    return (
                    <Box key={r.id}>
                        <Group gap="xs" wrap="nowrap" align="flex-end">
                            <TextInput size="xs" w={80} label={i === 0 ? 'Pin' : undefined} placeholder={inJunction ? 'A1' : '1'} value={r.a} disabled={disabled}
                                onChange={(e) => set(i, { a: e.currentTarget.value })} aria-label={`Resistor ${i + 1} first pin`} />
                            <Text size="xs" c="dimmed" pb={6}>to</Text>
                            <TextInput size="xs" w={80} label={i === 0 ? 'Pin' : undefined} placeholder={inJunction ? 'B1' : '2'} value={r.b} disabled={disabled}
                                onChange={(e) => set(i, { b: e.currentTarget.value })} aria-label={`Resistor ${i + 1} second pin`} />
                            <TextInput size="xs" w={150} label={i === 0 ? 'Resistance' : undefined} placeholder="120, 4.7k" value={r.ohms}
                                disabled={disabled} onChange={(e) => set(i, { ohms: e.currentTarget.value })}
                                aria-label={`Resistor ${i + 1} resistance`}
                                rightSection={ohms !== null ? <Text size="xs" c="dimmed" pr={4}>{formatOhms(ohms)}</Text> : null}
                                rightSectionWidth={ohms !== null ? 64 : undefined} />
                            {rows.length > 1 && (
                                <ActionIcon variant="subtle" color="red" mb={2} disabled={disabled} aria-label={`Remove resistor ${i + 1}`}
                                    onClick={() => change(rows.filter((_r, j) => j !== i))}><IconTrash size={16} /></ActionIcon>
                            )}
                        </Group>
                        {problems[i].length > 0 && <Text size="xs" c="red">{problems[i].join(' · ')}</Text>}
                    </Box>
                    );
                })}
            </Stack>
            <Text size="xs" c="dimmed" mt={6}>Saved as Resistor Pins: {saved.pins || (inJunction ? '(none)' : '(none - a resistor on its own)')}
                {saved.value ? ` · Resistance ${saved.value} Ω` : ''}</Text>
        </Card>
    );
}

// ===== A junction's Ports and Inside connections (OMG's components/junctions.py) =====
// Ports: one row per end - name, series, side, ways, key - saved as "A: DT Receptacle 3; B: DT Plug 3 Key B".
// Inside: a tick grid, one row per pin number and a column per port - a row's ticks are joined inside (pin n of each
// ticked port). All ticked = "Same pin on every port". Joins between different pin numbers go in "Other joins" as
// "(A1, B2)". OMG reads both to follow circuits through the junction and check what plugs into each port.
const J_PORTS = 'junction.ports';
const J_LINKS = 'junction.links';
const J_DIODES = 'diode.pins';
interface JDiode { id: number; a: string; b: string }
let jDiodeId = 0;
const jDiode = (a = '', b = ''): JDiode => ({ id: ++jDiodeId, a, b });
const readDiodes = (text: string): JDiode[] => (text || '').split(/[;\n]+/).map((e) => e.replace(/[()]/g, '').trim()).filter(Boolean)
    .map((e) => { const [a = '', b = ''] = e.split('>').map((t) => t.trim()); return jDiode(a, b); });
const writeDiodes = (rows: JDiode[]) => rows.filter((d) => d.a.trim() && d.b.trim()).map((d) => `${d.a.trim()} > ${d.b.trim()}`).join('; ');
interface JPort { id: number; name: string; series: string; side: string; ways: string; key: string }
let jPortId = 0;
const jPort = (p: Partial<JPort> = {}): JPort => ({ id: ++jPortId, name: '', series: '', side: '', ways: '', key: '', ...p });
const SAME = /^\s*(same\s*pin(\s*on\s*every\s*port)?|straight(\s*through)?|all)\s*$/i;

function readPorts(text: string): JPort[] {
    const rows = (text || '').split(/[;\n]+/).map((e) => e.trim()).filter(Boolean).map((e) => {
        const [name, ...rest] = e.split(':');
        let spec = rest.join(':');
        const take = (re: RegExp) => { const m = spec.match(re); if (m) spec = spec.replace(m[0], ' '); return m; };
        const key = take(/\bkey\s+(\S+)/i);
        const side = take(/\b(plug|receptacle|recept\.?)\b/i);
        const ways = take(/\b(\d{1,3})\s*(way|ways|pin|pins|pos)?\b/i);
        return jPort({ name: name.trim(), series: spec.replace(/,/g, ' ').replace(/\s+/g, ' ').trim(), ways: ways ? ways[1] : '',
            side: side ? (side[1].toLowerCase() === 'plug' ? 'Plug' : 'Receptacle') : '', key: key ? key[1].toUpperCase() : '' });
    });
    return rows.length ? rows : [jPort({ name: 'A' }), jPort({ name: 'B' }), jPort({ name: 'C' })];
}
const writePorts = (rows: JPort[]) => rows.filter((r) => r.name.trim()).map((r) =>
    `${r.name.trim()}: ${[r.series.trim(), r.side, r.ways.trim(), r.key.trim() ? `Key ${r.key.trim().toUpperCase()}` : ''].filter(Boolean).join(' ')}`).join('; ');

// the grid: {pin: Set(port names)} from the saved text; groups that aren't "pin n across ports" kept as other joins
function readLinks(text: string, ports: JPort[]): { grid: Record<string, string[]>; other: string } {
    const names = ports.map((p) => p.name.trim()).filter(Boolean);
    const maxPins = Math.max(0, ...ports.map((p) => parseInt(p.ways, 10) || 0));
    const grid: Record<string, string[]> = {};
    if (SAME.test(text || '')) {
        for (let n = 1; n <= maxPins; n++) grid[n] = [...names];
        return { grid, other: '' };
    }
    const other: string[] = [];
    for (const m of (text || '').matchAll(/\(([^)]*)\)/g)) {
        const tokens = m[1].split(',').map((t) => t.trim()).filter(Boolean);
        const pins: { port: string; pin: string }[] = [];
        for (const t of tokens) {
            const name = [...names].sort((a, b) => b.length - a.length).find((n) => t.toUpperCase().startsWith(n.toUpperCase()));
            if (name) pins.push({ port: name, pin: t.slice(name.length).replace(/^[-.]/, '') });
        }
        const same = pins.length === tokens.length && pins.length > 1 && new Set(pins.map((p) => p.pin)).size === 1;
        if (same && !grid[pins[0].pin]) grid[pins[0].pin] = pins.map((p) => p.port);
        else other.push(`(${m[1].trim()})`);
    }
    return { grid, other: other.join(' ') };
}
function writeLinks(grid: Record<string, string[]>, other: string, ports: JPort[]): string {
    const names = ports.map((p) => p.name.trim()).filter(Boolean);
    const maxPins = Math.min(...ports.map((p) => parseInt(p.ways, 10) || 0));
    const rows = Object.entries(grid).filter(([, on]) => on.length > 1).sort((a, b) => Number(a[0]) - Number(b[0]));
    const everyPin = maxPins > 0 && rows.length === maxPins && rows.every(([pin, on]) => Number(pin) <= maxPins && on.length === names.length);
    if (everyPin && !other.trim()) return 'Same pin on every port';
    return [...rows.map(([pin, on]) => `(${names.filter((n) => on.includes(n)).map((n) => `${n}${pin}`).join(', ')})`), other.trim()]
        .filter(Boolean).join(' ');
}

function JunctionCard({ values, setValues, disabled, onProblems }: {
    values: Record<string, string>; disabled: boolean; onProblems: (n: number) => void;
    setValues: (f: (old: Record<string, string>) => Record<string, string>) => void;
}) {
    const portsText = values[J_PORTS] || '';
    const linksText = values[J_LINKS] || '';
    const diodesText = values[J_DIODES] || '';
    const [diodes, setDiodes] = useState<JDiode[]>(() => readDiodes(diodesText));
    // biome-ignore lint/correctness/useExhaustiveDependencies: read again only when the saved value changes underneath
    useEffect(() => { if (writeDiodes(diodes) !== diodesText) setDiodes(readDiodes(diodesText)); }, [diodesText]);
    const changeDiodes = (next: JDiode[]) => {
        setDiodes(next);
        setValues((old) => ({ ...old, [J_DIODES]: writeDiodes(next) }));
    };
    const [ports, setPorts] = useState<JPort[]>(() => readPorts(portsText));
    const [{ grid, other }, setLinks] = useState(() => readLinks(linksText, readPorts(portsText)));
    // biome-ignore lint/correctness/useExhaustiveDependencies: read again only when the saved values change underneath
    useEffect(() => {
        if (writePorts(ports) !== portsText) setPorts(readPorts(portsText));
        if (writeLinks(grid, other, ports) !== linksText) setLinks(readLinks(linksText, readPorts(portsText)));
    }, [portsText, linksText]);
    const names = ports.map((p) => p.name.trim());
    const problems = ports.map((p, i) => {
        const need = [!p.name.trim() ? 'a name'
            : names.filter((n) => n.toUpperCase() === p.name.trim().toUpperCase()).length > 1 ? 'its own name' : '',
            !p.series.trim() ? 'its series' : '', !/^\d+$/.test(p.ways.trim()) ? 'its ways' : ''].filter(Boolean);
        return need.length ? `Port ${p.name || i + 1} needs ${need.join(', ')}` : '';
    });
    const isPin = (t: string) => names.some((n) => n && t.trim().toUpperCase().startsWith(n.toUpperCase()) && t.trim().length > n.length);
    const diodeProblems = diodes.map((d, i) => ((d.a.trim() || d.b.trim()) && !(isPin(d.a) && isPin(d.b))
        ? `Diode ${i + 1}: give both ends as a port pin, e.g. A3 > B3` : ''));
    const count = problems.filter(Boolean).length + diodeProblems.filter(Boolean).length;
    useEffect(() => { onProblems(count); }, [count, onProblems]);
    useEffect(() => () => onProblems(0), [onProblems]);
    const save = (nextPorts: JPort[], nextGrid: Record<string, string[]>, nextOther: string) => {
        setPorts(nextPorts);
        setLinks({ grid: nextGrid, other: nextOther });
        setValues((old) => ({ ...old, [J_PORTS]: writePorts(nextPorts), [J_LINKS]: writeLinks(nextGrid, nextOther, nextPorts) }));
    };
    const setPort = (i: number, patch: Partial<JPort>) => {
        const next = ports.map((p, j) => (j === i ? { ...p, ...patch } : p));
        const was = ports[i].name.trim(), now = (patch.name ?? was).trim();
        const nextGrid = Object.fromEntries(Object.entries(grid).map(([pin, on]) => [pin, on.map((n) => (n === was ? now : n))]));
        save(next, nextGrid, other);
    };
    const maxPins = Math.max(0, ...ports.map((p) => parseInt(p.ways, 10) || 0));
    const toggle = (pin: number, name: string) => {
        const on = grid[pin] || [];
        save(ports, { ...grid, [pin]: on.includes(name) ? on.filter((n) => n !== name) : [...on, name] }, other);
    };
    const everyPin = () => save(ports, Object.fromEntries(Array.from({ length: Math.min(...ports.map((p) => parseInt(p.ways, 10) || 0)) },
        (_x, k) => [String(k + 1), names.filter(Boolean)])), other);
    const links = writeLinks(grid, other, ports);
    return (
        <Card withBorder radius="md" padding="sm">
            <Group justify="space-between" mb={4}>
                <Text size="sm" fw={500}>Ports<Help text="One row per end of the junction - what plugs into it (or is moulded on) must be the other half: the same series and ways, the other side, and the same key." /></Text>
                <Button size="compact-xs" variant="light" leftSection={<IconPlus size={14} />} disabled={disabled}
                    onClick={() => save([...ports, jPort({ name: String.fromCharCode(65 + ports.length), series: ports[0]?.series || '', ways: ports[0]?.ways || '' })], grid, other)}>Add a port</Button>
            </Group>
            <Stack gap={6}>
                {ports.map((p, i) => (
                    <Group key={p.id} gap="xs" wrap="nowrap" align="flex-end">
                        <TextInput size="xs" w={56} label={i === 0 ? 'Port' : undefined} value={p.name} disabled={disabled}
                            onChange={(e) => setPort(i, { name: e.currentTarget.value })} aria-label={`Port ${i + 1} name`} />
                        <TextInput size="xs" w={110} label={i === 0 ? 'Series' : undefined} placeholder="DT" value={p.series} disabled={disabled}
                            onChange={(e) => setPort(i, { series: e.currentTarget.value })} aria-label={`Port ${i + 1} series`} />
                        <Select size="xs" w={130} label={i === 0 ? 'Side' : undefined} data={['Plug', 'Receptacle']} value={p.side || null}
                            disabled={disabled} onChange={(v) => setPort(i, { side: v || '' })} aria-label={`Port ${i + 1} side`} clearable />
                        <TextInput size="xs" w={64} label={i === 0 ? 'Ways' : undefined} placeholder="3" value={p.ways} disabled={disabled}
                            onChange={(e) => setPort(i, { ways: e.currentTarget.value })} aria-label={`Port ${i + 1} ways`} />
                        <TextInput size="xs" w={64} label={i === 0 ? 'Key' : undefined} placeholder="none" value={p.key} disabled={disabled}
                            onChange={(e) => setPort(i, { key: e.currentTarget.value })} aria-label={`Port ${i + 1} key`} />
                        {ports.length > 2 && (
                            <ActionIcon variant="subtle" color="red" mb={2} disabled={disabled} aria-label={`Remove port ${p.name || i + 1}`}
                                onClick={() => save(ports.filter((_x, j) => j !== i), Object.fromEntries(Object.entries(grid).map(([pin, on]) => [pin, on.filter((n) => n !== p.name.trim())])), other)}>
                                <IconTrash size={16} /></ActionIcon>
                        )}
                    </Group>
                ))}
                {problems.filter(Boolean).map((t) => <Text key={t} size="xs" c="red">{t}</Text>)}
            </Stack>
            <Divider my="sm" />
            <Group justify="space-between" mb={4}>
                <Text size="sm" fw={500}>Inside connections<Help text="Tick the ports whose pin is joined inside - each row is one circuit through the junction. Joins between different pin numbers (A1 to B2) go in Other joins." /></Text>
                <Button size="compact-xs" variant="light" disabled={disabled || !maxPins} onClick={everyPin}>Join the same pin on every port</Button>
            </Group>
            {maxPins > 0 ? (
                <Box style={{ overflowX: 'auto' }}>
                    <table style={{ borderCollapse: 'collapse', fontSize: 12 }}>
                        <thead><tr><th style={{ padding: '2px 8px', textAlign: 'left' }}>Pin</th>
                            {ports.map((p) => <th key={p.id} style={{ padding: '2px 8px' }}>{p.name || '?'}</th>)}</tr></thead>
                        <tbody>{Array.from({ length: maxPins }, (_x, k) => k + 1).map((pin) => (
                            <tr key={pin}><td style={{ padding: '2px 8px' }}>{pin}</td>
                                {ports.map((p) => (
                                    <td key={p.id} style={{ padding: '2px 8px', textAlign: 'center' }}>
                                        <Checkbox size="xs" disabled={disabled || !p.name.trim() || pin > (parseInt(p.ways, 10) || 0)}
                                            checked={(grid[pin] || []).includes(p.name.trim())} onChange={() => toggle(pin, p.name.trim())}
                                            aria-label={`${p.name}${pin} joined`} />
                                    </td>
                                ))}</tr>
                        ))}</tbody>
                    </table>
                </Box>
            ) : <Text size="xs" c="dimmed">Give the ports their ways first.</Text>}
            <TextInput size="xs" mt="xs" label="Other joins" placeholder="(A1, B2)" value={other} disabled={disabled}
                onChange={(e) => save(ports, grid, e.currentTarget.value)} />
            <Divider my="sm" />
            <Group justify="space-between" mb={4}>
                <Text size="sm" fw={500}>Diodes inside<Help text="A diode moulded inside the junction: its anode pin, then its cathode pin (the way current flows) - A3 > B3. Most junctions have none." /></Text>
                <Button size="compact-xs" variant="light" leftSection={<IconPlus size={14} />} disabled={disabled}
                    onClick={() => changeDiodes([...diodes, jDiode()])}>Add a diode</Button>
            </Group>
            <Stack gap={6}>
                {diodes.map((d, i) => (
                    <Group key={d.id} gap="xs" wrap="nowrap" align="flex-end">
                        <TextInput size="xs" w={80} label={i === 0 ? 'Anode' : undefined} placeholder="A3" value={d.a} disabled={disabled}
                            onChange={(e) => { const v = e.currentTarget.value; changeDiodes(diodes.map((x, j) => (j === i ? { ...x, a: v } : x))); }}
                            aria-label={`Diode ${i + 1} anode`} />
                        <Text size="xs" c="dimmed" pb={6}>&gt;</Text>
                        <TextInput size="xs" w={80} label={i === 0 ? 'Cathode' : undefined} placeholder="B3" value={d.b} disabled={disabled}
                            onChange={(e) => { const v = e.currentTarget.value; changeDiodes(diodes.map((x, j) => (j === i ? { ...x, b: v } : x))); }}
                            aria-label={`Diode ${i + 1} cathode`} />
                        <ActionIcon variant="subtle" color="red" mb={2} disabled={disabled} aria-label={`Remove diode ${i + 1}`}
                            onClick={() => changeDiodes(diodes.filter((_x, j) => j !== i))}><IconTrash size={16} /></ActionIcon>
                    </Group>
                ))}
                {!diodes.length && <Text size="xs" c="dimmed">None</Text>}
                {diodeProblems.filter(Boolean).map((t) => <Text key={t} size="xs" c="red">{t}</Text>)}
            </Stack>
            <Text size="xs" c="dimmed" mt={6}>Saved as Ports: {writePorts(ports) || '-'} · Inside: {links || 'none yet'}
                {writeDiodes(diodes) ? ` · Diodes: ${writeDiodes(diodes)}` : ''}</Text>
        </Card>
    );
}

// Set on the Cavities / Accessories tabs - shown on Details as summary cards, not fields
const ON_TABS = ['connector.cavity_map', 'connector.contact_count', 'connector.required_accessories',
    'connector.preferred_accessories'];

function DetailsTab({ state, componentType, values, setValues, errors, ownOn, setOwnPins, goTab, onProblems }: {
    state: SetupState; componentType: string; values: Record<string, string>;
    setValues: (f: (old: Record<string, string>) => Record<string, string>) => void; errors: Record<string, string>;
    ownOn: boolean; setOwnPins: (on: boolean) => void; goTab: (tab: string) => void; onProblems: (n: number) => void;
}) {
    const profile = state.profiles[componentType];
    if (!profile) {
        return <Text size="sm" c="dimmed">{componentType
            ? `OMG has no setup for "${componentType}".` : 'Pick what this part is (top) - its fields appear here.'}</Text>;
    }
    const connector = componentType === 'Connector';
    const own = profile.own_pins ?? [];
    const cavityMap = values['connector.cavity_map'] || '';
    const locked = state.design?.roles || [];
    const resistors = [...profile.required, ...profile.optional].includes(RES_PINS);
    const junction = [...profile.required, ...profile.optional].includes(J_PORTS);

    const fieldInput = (role: string, title?: string) => {
        const field = state.fields[role];
        if (!field) return null;
        const value = values[role] ?? '';
        const required = profile.required.includes(role);
        const set = (v: string | null) => setValues((old) => ({ ...old, [role]: v === NONE ? '' : v ?? '' }));
        // a set field's list starts with "None - remove it": picking it clears the field, and saving removes the parameter
        const withNone = (data: string[]) => [...(value ? [{ value: NONE, label: NONE_LABEL }] : []),
            ...[...new Set(data)].map((v) => ({ value: v, label: v }))];
        const isRange = GAUGE_RANGE_ROLES.includes(role);
        const shown = isRange && value.trim() ? gaugeBoth(value, state.awg_to_mm2 || {}) || 'not a size OMG can read' : '';
        const common = {
            label: <>{title || field.template}{field.units ? ` (${field.units})` : ''}<Help text={isRange
                ? `${field.label} - mm² (0.5) or AWG (20 AWG); a plain number is mm²` : field.label} /></>,
            withAsterisk: required,
            description: locked.includes(role) ? 'From its design in OMG' : shown || undefined,
            error: errors[role] || (!field.exists ? `No '${field.template}' template in InvenTree yet` : undefined),
            disabled: !state.can_edit || !field.exists || locked.includes(role),
        };
        if (state.colour_roles.includes(role)) {
            const data = value && !state.colours.includes(value) ? [value, ...state.colours] : state.colours;
            return <Select key={role} {...common} data={withNone(data)} value={value || null} onChange={set} searchable clearable />;
        }
        if (state.awg_roles.includes(role)) {
            return <Select key={role} {...common} data={withNone(state.standard_awg)} value={value || null} onChange={set} searchable clearable />;
        }
        // Several values from OMG's list, as many as fit: Exit Direction ("Up, Down") on any part - a boot, a
        // backshell or a connector with its own; Connector Series on an accessory ("DT, DTM" - a connector has one)
        const listValues = field.choices.length ? field.choices : (field.suggestions || []);
        const several = field.per_item && (role !== 'connector.series' || (state.accessory_types || []).includes(componentType));
        if (several && listValues.length) {
            const picked = value.split(/[,;]/).map((v) => v.trim()).filter(Boolean);
            const data = [...new Set([...picked.filter((v) => !listValues.includes(v)), ...listValues])];
            return <MultiSelect key={role} {...common} data={withNone(data)} value={picked} searchable clearable
                onChange={(v) => set(v.includes(NONE) ? '' : v.join(', '))} />;
        }
        if (field.choices.length) {
            const data = value && !field.choices.includes(value) ? [value, ...field.choices] : field.choices;
            return <Select key={role} {...common} data={withNone(data)} value={value || null} onChange={set} searchable clearable />;
        }
        if (field.suggestions?.length) {
            return <Autocomplete key={role} {...common} data={[...new Set(field.suggestions)]} value={value} onChange={set}
                placeholder="Pick from the list, or type" />;
        }
        return <TextInput key={role} {...common} value={value} onChange={(e) => set(e.currentTarget.value)} />;
    };

    const ownCard = (r: string) => (resistors && (r === RES_PINS || r === RES_VALUE)) || (junction && (r === J_PORTS || r === J_LINKS || r === J_DIODES));
    const required = profile.required.filter((r) => !(connector && ON_TABS.includes(r)) && !ownCard(r));
    const optional = profile.optional.filter((r) => !(connector && (ON_TABS.includes(r) || r === BACKSHELL || r in BACKSHELL_EXITS))
        && !ownCard(r));
    const backshell = connector && profile.optional.includes(BACKSHELL);
    const backshellOn = /^y/i.test(values[BACKSHELL] || '') || Object.keys(BACKSHELL_EXITS).some((r) => !!values[r]);
    // ticked: Backshell Included = Yes; off: it and the exits taken off (removed when saved)
    const setBackshell = (on: boolean) => setValues((old) => ({ ...old, [BACKSHELL]: on ? 'Yes' : '',
        ...(on ? {} : Object.fromEntries(Object.keys(BACKSHELL_EXITS).map((r) => [r, '']))) }));
    const accessories = [values['connector.required_accessories'], values['connector.preferred_accessories']].filter(Boolean);
    return (
        <Stack gap="lg">
            {required.length > 0 && (
                <Stack gap="xs">
                    <SectionTitle>What OMG needs</SectionTitle>
                    <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md" verticalSpacing="sm">{required.map((r) => fieldInput(r))}</SimpleGrid>
                </Stack>
            )}
            {connector && (
                <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
                    <Card withBorder padding="sm" radius="md">
                        <Group justify="space-between"><Text size="sm" fw={500}>Cavities</Text>
                            <Button size="compact-xs" variant="light" onClick={() => goTab('cavities')}>Edit cavities</Button></Group>
                        <Text size="sm" mt={4} c={cavityMap ? undefined : 'red'}>{cavityMap || 'Not set yet - OMG needs it'}</Text>
                        <Text size="xs" c="dimmed">Contact Count: {values['connector.contact_count'] || '-'} (follows the cavities)</Text>
                    </Card>
                    <Card withBorder padding="sm" radius="md">
                        <Group justify="space-between"><Text size="sm" fw={500}>Accessories</Text>
                            <Button size="compact-xs" variant="light" onClick={() => goTab('accessories')}>Edit accessories</Button></Group>
                        <Text size="sm" mt={4}>{values['connector.required_accessories']
                            ? `Must have: ${values['connector.required_accessories']}` : 'None required'}</Text>
                        <Text size="xs" c="dimmed">{values['connector.preferred_accessories']
                            ? `Use: ${values['connector.preferred_accessories']}` : accessories.length ? '' : 'No preferred parts'}</Text>
                    </Card>
                </SimpleGrid>
            )}
            {junction && (
                <JunctionCard values={values} setValues={setValues} onProblems={onProblems}
                    disabled={!state.can_edit || !state.fields[J_PORTS]?.exists || !state.fields[J_LINKS]?.exists} />
            )}
            {resistors && (
                <ResistorsCard values={values} setValues={setValues} onProblems={onProblems} inJunction={junction}
                    disabled={!state.can_edit || !state.fields[RES_PINS]?.exists || !state.fields[RES_VALUE]?.exists} />
            )}
            {optional.length > 0 && (
                <Stack gap="xs">
                    <SectionTitle>Optional</SectionTitle>
                    <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md" verticalSpacing="sm">{optional.map((r) => fieldInput(r))}</SimpleGrid>
                </Stack>
            )}
            {backshell && (
                <Card withBorder radius="md" padding="sm" bg={backshellOn ? 'var(--mantine-color-gray-0)' : undefined}>
                    <Checkbox checked={backshellOn} disabled={!state.can_edit || !state.fields[BACKSHELL]?.exists}
                        onChange={(e) => setBackshell(e.currentTarget.checked)}
                        label="It has its own backshell (MS style)"
                        description={backshellOn ? "No boot or backshell is fitted to it - its own exit is the connector end. Untick to take these off when saved."
                            : "A connector with its own backshell (MS style) - tick, then set its exit angle and the ways it can exit."} />
                    <Collapse expanded={backshellOn}>
                        <SimpleGrid cols={{ base: 1, sm: 2 }} mt="sm">
                            {Object.entries(BACKSHELL_EXITS).filter(([r]) => profile.optional.includes(r)).map(([r, t]) => fieldInput(r, t))}
                        </SimpleGrid>
                    </Collapse>
                </Card>
            )}
            {own.length > 0 && (
                <Card withBorder radius="md" padding="sm" bg={ownOn ? 'var(--mantine-color-gray-0)' : undefined}>
                    <Checkbox checked={ownOn} disabled={!state.can_edit} onChange={(e) => setOwnPins(e.currentTarget.checked)}
                        label="Wires go straight onto its own pins"
                        description="Solder cups or captive contacts - no separate contacts. Turning it off clears these when saved." />
                    <Collapse expanded={ownOn}>
                        <SimpleGrid cols={{ base: 1, sm: 3 }} mt="sm">{own.map((r) => fieldInput(r))}</SimpleGrid>
                        {!/solder/i.test(cavityMap) && (
                            <Text size="xs" c="dimmed" mt="xs">Mark those cavities <b>Solder</b> on the Cavities tab so no
                                separate contacts are picked for them.</Text>
                        )}
                    </Collapse>
                </Card>
            )}
        </Stack>
    );
}

// ==================== Cavities ====================

interface PartInfo {
    pk: number;
    name: string;
    ipn: string;
    description: string;
    component_type: string;
    series: string;
    thumbnail?: string;
    [key: string]: any;
}

interface CavityRow {
    cavities: string;
    series: string;
    sealing: string;
    max_od: string;
    blank: string;          // a chosen blank (part name), any series - '' = the series' own blank
    problems?: string[];
}

interface CavityState {
    error: string | null;
    can_edit: boolean;
    part: { pk: number; name: string; ipn: string };
    map_template: string;
    map_template_exists: boolean;
    raw: string;
    rows: { cavities: string; series: string; solder: boolean; sealing: string; max_od: number | null; blank: string;
        problems: string[] }[];
    all_blanks: PartInfo[];                 // every Blank part, any series (a range's chosen blank)
    related: PartInfo[];
    by_series: Record<string, PartInfo[]>;
    series_keys: Record<string, string>;    // series as written -> OMG's comparison key
    series_choices: string[];               // the Contact Series selection list
    solder_series: string;                  // OMG's series for solder-cup cavities (no contact, seal or blank)
    cavities: string[];                     // every cavity the saved map names
    sealings: string[];
    awg_to_mm2: Record<string, string | number>;
}

const TYPES = ['Contact', 'Seal', 'Blank'];
const SEALING_LABELS: Record<string, string> = { none: 'None', mat: 'Mat', individual: 'Each wire' };
// A range may take contacts of several series ("HDP-16, HDP-20") - kept as that text in the row
const splitSeries = (value: string) => [...new Set((value || '').split(/[,|+]/).map((s) => s.trim()).filter(Boolean))];
const rowsOf = (data: CavityState): CavityRow[] => (data.rows || []).map((r) => ({ cavities: r.cavities, series: r.series,
    sealing: r.sealing, max_od: r.max_od == null ? '' : String(r.max_od), blank: r.blank || '', problems: r.problems }));
const rowKey = (r: CavityRow) => [r.cavities, r.series, r.sealing, r.max_od, r.blank].join('|');

// The cavities as numbered boxes, coloured by range - what the map says at a glance
function CavityStrip({ state }: { state: CavityState }) {
    const palette = ['indigo', 'teal', 'grape', 'orange', 'cyan', 'pink'];
    const saved = state.cavities || [];
    if (!saved.length) return <Text size="sm" c="dimmed">No cavities saved yet - add a range below and save.</Text>;
    const colourOf = (cavity: string) => {
        const i = (state.rows || []).findIndex((r) => r.cavities.split(',').some((part) => {
            const [a, b] = part.trim().split('-');
            if (!b) return a.trim().toUpperCase() === cavity.toUpperCase();
            const n = Number(cavity), lo = Number(a), hi = Number(b);
            if (!Number.isNaN(n) && !Number.isNaN(lo) && !Number.isNaN(hi)) return n >= lo && n <= hi;
            return cavity.toUpperCase() >= a.trim().toUpperCase() && cavity.toUpperCase() <= b.trim().toUpperCase();
        }));
        return palette[Math.max(i, 0) % palette.length];
    };
    return (
        <Group gap={4}>
            {saved.map((cavity) => {
                const c = colourOf(cavity);
                return (
                    <Tooltip key={cavity} label={`Cavity ${cavity}`}>
                        <Box miw={30} h={30} px={4} style={{ borderRadius: 6, background: `var(--mantine-color-${c}-1)`,
                            border: `1px solid var(--mantine-color-${c}-3)`, display: 'flex', alignItems: 'center',
                            justifyContent: 'center', fontSize: 12, fontWeight: 600, color: `var(--mantine-color-${c}-8)` }}>{cavity}</Box>
                    </Tooltip>
                );
            })}
        </Group>
    );
}

function CavitiesTab({ context, partId, onSaved, onDirty }: {
    context: InvenTreePluginContext; partId: number; onSaved: () => void; onDirty: (n: number) => void;
}) {
    const [state, setState] = useState<CavityState | null>(null);
    const [rows, setRows] = useState<CavityRow[]>([]);
    const [related, setRelated] = useState<Set<number>>(new Set());
    const [bySeries, setBySeries] = useState<Record<string, PartInfo[]>>({});
    // OMG decides how series compare ("DT-16" = "dt 16"); a series not looked up yet only matches itself
    const [seriesKeys, setSeriesKeys] = useState<Record<string, string>>({});
    const keyOf = useCallback((series: string) => seriesKeys[(series || '').trim()] ?? `raw:${(series || '').trim()}`,
        [seriesKeys]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);

    const apply = useCallback((data: CavityState) => {
        setState(data);
        setRows(rowsOf(data));
        setRelated(new Set((data.related || []).map((p) => p.pk)));
        setBySeries(data.by_series || {});
        setSeriesKeys(data.series_keys || {});
    }, []);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            apply((await context.api.get(`${PLUGIN}/cavity-setup/${partId}/`, LONG)).data);
        } catch (error: any) {
            setState(null);
            notifications.show({ color: 'red', title: TITLE, message: apiError(error, "Couldn't load the cavities.") });
        } finally {
            setLoading(false);
        }
    }, [context.api, partId, apply]);
    useEffect(() => { load(); }, [load]);

    const solder = state?.solder_series || '';
    const isSolder = (row: CavityRow) => !!solder && row.series.trim().toLowerCase() === solder.toLowerCase();
    const seriesList = useMemo(() => [...new Set(rows.filter((r) => !isSolder(r)).flatMap((r) => splitSeries(r.series)))],
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [rows, solder]);

    // Series typed or picked but not looked up yet: their parts are fetched straight away
    const unknownSeries = seriesList.filter((s) => !(s.trim() in seriesKeys)).join('|');
    useEffect(() => {
        if (!unknownSeries || !state) return;
        const timer = setTimeout(async () => {
            try {
                const response = await context.api.get(`${PLUGIN}/cavity-setup/${partId}/`,
                    { params: { series: seriesList.join('|') }, ...LONG });
                setBySeries(response.data.by_series || {});
                setSeriesKeys((old) => ({ ...old, ...(response.data.series_keys || {}) }));
            } catch (error: any) {
                notifications.show({ color: 'red', title: TITLE, message: apiError(error, "Couldn't find parts for that series.") });
            }
        }, 500);
        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [unknownSeries]);

    const relatedParts = useMemo(() => {
        const out: Record<number, PartInfo> = {};
        for (const p of state?.related || []) out[p.pk] = p;
        for (const list of Object.values(bySeries)) for (const p of list) out[p.pk] = p;
        return out;
    }, [state, bySeries]);

    // unsaved changes: rows changed + related parts ticked / unticked
    const changes = useMemo(() => {
        if (!state) return 0;
        const before = rowsOf(state).map(rowKey), now = rows.map(rowKey);
        const rowChanges = Math.max(before.length, now.length) === 0 ? 0
            : now.filter((k, i) => k !== before[i]).length + Math.max(0, before.length - now.length);
        const was = new Set((state.related || []).map((p) => p.pk));
        const relChanges = [...related].filter((pk) => !was.has(pk)).length + [...was].filter((pk) => !related.has(pk)).length;
        return rowChanges + relChanges;
    }, [state, rows, related]);
    useEffect(() => { onDirty(changes); }, [changes, onDirty]);

    const setRow = (i: number, patch: Partial<CavityRow>) => setRows((old) => old.map((r, j) => (j === i ? { ...r, ...patch } : r)));
    const toggle = (pk: number, on: boolean) => setRelated((old) => {
        const next = new Set(old);
        if (on) next.add(pk); else next.delete(pk);
        return next;
    });

    const save = useCallback(async () => {
        if (!state) return;
        setSaving(true);
        const before = new Set((state.related || []).map((p) => p.pk));
        try {
            const response = await context.api.post(`${PLUGIN}/cavity-setup/${partId}/`, {
                rows: rows.map((r) => ({ cavities: r.cavities, series: r.series, sealing: r.sealing, max_od: r.max_od, blank: r.blank })),
                related_add: [...related].filter((pk) => !before.has(pk)),
                related_remove: [...before].filter((pk) => !related.has(pk)),
            }, LONG);
            apply(response.data);
            notifications.show({ color: 'green', title: TITLE, message: 'Cavities saved.' });
            onSaved();
        } catch (error: any) {
            notifications.show({ color: 'red', title: TITLE, message: apiError(error, 'Save failed.') });
        } finally {
            setSaving(false);
        }
    }, [state, related, rows, context.api, partId, apply, onSaved]);

    if (loading) return <Loader size="sm" />;
    if (!state) return <Alert color="red">Couldn't load the cavities.</Alert>;
    if (state.error) return <Alert color="orange">{state.error}</Alert>;

    // the Contact Series list, plus OMG's solder series (once - the list may already hold it)
    const seriesChoices = [...new Set([...(state.series_choices || []), ...(solder ? [solder] : [])])];
    const blankChoices = (current: string) => {
        const choices = [{ value: '', label: 'The series\' own blank' }, ...(state.all_blanks || []).map((b) => ({
            value: b.name, label: `${b.name}${b.series ? ` (${b.series})` : ''}`,
        }))];
        if (current && !choices.some((c) => c.value.toUpperCase() === current.toUpperCase())) {
            choices.push({ value: current, label: `${current} (not a Blank part)` });
        }
        return choices.filter((c, i) => choices.findIndex((x) => x.value === c.value) === i);
    };
    const relatedOfSeries = (names: string[], type: string) => {
        const keys = new Set(names.map((s) => keyOf(s)));
        return Object.values(relatedParts).filter((p) => related.has(p.pk) && keys.has(p.series_key || `raw:${p.series}`)
            && (p.component_type || '').toLowerCase() === type.toLowerCase());
    };
    const preview = rows.filter((r) => r.cavities.trim() && r.series.trim())
        .map((r) => `${r.cavities.trim()}: ${[r.series.trim(), r.sealing || 'none', ...(r.max_od.trim() ? [`maxod ${r.max_od.trim()}`] : []),
            ...(r.blank ? [`blank ${r.blank}`] : [])].join(' / ')}`).join('; ');

    return (
        <Stack gap="lg">
            {!state.map_template_exists && <Alert color="red">No '{state.map_template}' parameter template in InvenTree yet -
                create it (OMG &gt; Component Settings &gt; Part parameters can) before saving.</Alert>}
            <Stack gap={6}>
                <SectionTitle right={<Text size="xs" c="dimmed">{state.cavities?.length || 0} cavities · Contact Count follows</Text>}>
                    Cavities<Help text="Every cavity this connector has, as ranges (1-12, A-D) or single cavities (A, B, C, E), with the contact series it takes and how it's sealed. OMG's pinout, blanks and Contact Count all come from it. A range that takes two contact sizes (HDP-16, HDP-20): the wire's size picks the contact; the first series gives the empty cavities' blank. Solder cups: series Solder - no contact, seal or blank." />
                </SectionTitle>
                <CavityStrip state={state} />
            </Stack>

            <Stack gap="xs">
                {rows.map((row, i) => {
                    const listed = splitSeries(row.series);
                    const contacts = relatedOfSeries(listed, 'Contact');
                    const seals = relatedOfSeries(listed, 'Seal');
                    const blanks = relatedOfSeries(listed.slice(0, 1), 'Blank');
                    const missing = listed.filter((s) => !relatedOfSeries([s], 'Contact').length);
                    const unknown = listed.filter((s) => !seriesChoices.includes(s));
                    const sealings = (isSolder(row) ? state.sealings.filter((v) => v !== 'individual') : state.sealings)
                        .map((v) => ({ value: v, label: SEALING_LABELS[v] || v }));
                    return (
                        <Card key={i} withBorder radius="md" padding="sm">
                            <SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="sm" style={{ alignItems: 'end' }}>
                                <TextInput size="xs" label="Cavities" value={row.cavities} placeholder="1-12, or A, B, C, E"
                                    disabled={!state.can_edit} onChange={(e) => setRow(i, { cavities: e.currentTarget.value })} />
                                {(state.series_choices || []).length
                                    ? <MultiSelect size="xs" label="Takes contacts of series" searchable disabled={!state.can_edit}
                                        data={[...new Set([...unknown, ...seriesChoices])]} value={listed}
                                        onChange={(values) => {
                                            // solder cups can't share a range with contact series
                                            const picked = values.includes(solder) && !listed.includes(solder) ? [solder]
                                                : values.filter((v) => v !== solder || values.length === 1);
                                            setRow(i, { series: picked.join(', '),
                                                ...(picked.includes(solder) && row.sealing === 'individual' ? { sealing: 'none' } : {}),
                                                ...(picked.includes(solder) ? { blank: '' } : {}) });
                                        }}
                                        error={unknown.length ? `Not in the Contact Series list: ${unknown.join(', ')}` : undefined} />
                                    : <TextInput size="xs" label="Takes contacts of series" value={row.series} disabled={!state.can_edit}
                                        placeholder="e.g. DT-16, or HDP-16, HDP-20" onChange={(e) => setRow(i, { series: e.currentTarget.value })} />}
                                <Stack gap={2}>
                                    <Text size="xs" fw={500}>Sealing</Text>
                                    <SegmentedControl size="xs" data={sealings} value={row.sealing || 'none'} disabled={!state.can_edit}
                                        onChange={(v) => setRow(i, { sealing: v })} />
                                </Stack>
                                {isSolder(row)
                                    ? <Text size="xs" c="dimmed">Solder cups - no blank</Text>
                                    : <Select size="xs" label="Empty cavities get" data={blankChoices(row.blank)} value={row.blank}
                                        disabled={!state.can_edit} allowDeselect={false} searchable
                                        onChange={(v) => setRow(i, { blank: v || '' })} />}
                            </SimpleGrid>
                            <Stack gap={4} mt="sm">
                                <Divider label="Optional" labelPosition="left" />
                                <SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="sm">
                                    <TextInput size="xs" label="Max wire OD (mm)" placeholder="e.g. 3.2" value={row.max_od}
                                        description="Largest insulation OD - blank if unknown"
                                        disabled={!state.can_edit} onChange={(e) => setRow(i, { max_od: e.currentTarget.value })} />
                                </SimpleGrid>
                            </Stack>
                            <Group gap={6} mt="sm">
                                {isSolder(row) ? <Badge color="gray" variant="light">solder cups - no parts</Badge> : <>
                                    <Badge color={contacts.length && !missing.length ? 'green' : 'red'} variant="light"
                                        leftSection={contacts.length && !missing.length ? <IconCheck size={12} /> : <IconAlertTriangle size={12} />}>
                                        {contacts.length} contact{contacts.length === 1 ? '' : 's'}{missing.length ? ` - none for ${missing.join(', ')}` : ''}</Badge>
                                    {row.sealing === 'individual'
                                        ? <Badge color={seals.length ? 'green' : 'red'} variant="light">{seals.length} seal{seals.length === 1 ? '' : 's'}</Badge>
                                        : <Badge color="gray" variant="light">no wire seals</Badge>}
                                    {row.blank
                                        ? <Badge color="green" variant="light" leftSection={<IconCheck size={12} />}>blank {row.blank}</Badge>
                                        : <Badge color={blanks.length === 1 ? 'green' : 'orange'} variant="light">
                                            {blanks.length === 1 ? `blank ${blanks[0].name}` : blanks.length ? `${blanks.length} blanks - pick one` : 'no blank'}</Badge>}
                                </>}
                                {state.can_edit && <Tooltip label="Remove this range"><ActionIcon variant="subtle" color="red" ml="auto"
                                    onClick={() => setRows((old) => old.filter((_r, j) => j !== i))}><IconTrash size={16} /></ActionIcon></Tooltip>}
                            </Group>
                            {(row.problems || []).map((p, j) => <Text key={j} size="xs" c="red" mt={4}>{p}</Text>)}
                        </Card>
                    );
                })}
                {state.can_edit && (
                    <Button size="xs" variant="subtle" leftSection={<IconPlus size={14} />} w="fit-content"
                        onClick={() => setRows((old) => [...old, { cavities: '', series: '', sealing: 'none', max_od: '', blank: '' }])}>
                        {rows.length ? 'Add another range (e.g. A-D: DT-8)' : 'Add the cavities (e.g. 1-12: DT-16)'}</Button>
                )}
                {preview && <Text size="xs" c="dimmed">Cavity Map: {preview}</Text>}
            </Stack>

            {seriesList.map((series) => {
                const parts = (bySeries[keyOf(series)] || []).filter((p) => TYPES.includes(p.component_type));
                return (
                    <Stack key={series} gap={6}>
                        <SectionTitle>{series} parts this connector uses</SectionTitle>
                        {parts.length === 0
                            ? <Text size="sm" c="dimmed">No contacts, seals or blanks with Contact Series "{series}" in InvenTree yet.</Text>
                            : <PartTiles context={context} parts={parts} picked={related} disabled={!state.can_edit} onToggle={toggle}
                                extra={(p) => (
                                    <Group gap={4} mt={2}>
                                        <Badge size="xs" variant="light" color={p.component_type === 'Contact' ? 'blue' : p.component_type === 'Seal' ? 'cyan' : 'gray'}>
                                            {p.component_type}</Badge>
                                        {p['contact.min_gauge'] && <Text size="xs">{gaugeRange(p['contact.min_gauge'], p['contact.max_gauge'], state.awg_to_mm2 || {})}</Text>}
                                        {p['seal.min_od'] && <Text size="xs">OD {p['seal.min_od']}-{p['seal.max_od']} mm</Text>}
                                    </Group>
                                )} />}
                    </Stack>
                );
            })}

            <SaveBar count={changes} saving={saving} disabled={!state.can_edit || !state.map_template_exists}
                onSave={save} onDiscard={() => apply(state)} />
        </Stack>
    );
}

// ==================== Accessories ====================

interface AccessoryPart extends TablePart { type: string; series: string; side: string; ways: string; exit: string; }

interface KindRow {
    kind: string;
    required: boolean;
    quantity: number;
    status: string;
    default: number | null;
    options: AccessoryPart[];
    preferred: number[];
}

interface AccessoryState {
    error: string | null;
    can_edit: boolean;
    part: { pk: number; name: string; ipn: string };
    component_type: string;
    accessory_types: string[];
    diagram_only_types: string[];       // splice plugs - fitted from the wiring diagram
    missing_templates: string[];
    mode: 'connector' | 'accessory';
    connector?: string;
    spec?: { series: string; side: string; ways: string; required: string; preferred: string };
    kinds?: KindRow[];
    problems?: string[];
    fits?: { series: string; side: string; ways: string } | null;
    connectors?: { pk: number; name: string; description: string; connector: string; required: boolean; preferred: boolean; thumbnail?: string }[];
}

interface EditRow { kind: string; required: boolean; quantity: string; preferred: number[]; options: AccessoryPart[]; }

const editRows = (data: AccessoryState): EditRow[] => (data.kinds || []).map((k) => ({
    kind: k.kind, required: k.required, quantity: String(k.quantity || 1), preferred: [...k.preferred], options: k.options }));
const editKey = (r: EditRow) => [r.kind, r.required, r.required ? r.quantity : '', [...r.preferred].sort().join(',')].join('|');

function AccessoriesTab({ context, partId, onSaved, onDirty, goTab }: {
    context: InvenTreePluginContext; partId: number; onSaved: () => void; onDirty: (n: number) => void; goTab: (t: string) => void;
}) {
    const [state, setState] = useState<AccessoryState | null>(null);
    const [rows, setRows] = useState<EditRow[]>([]);
    const [linkRelated, setLinkRelated] = useState(true);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);

    const apply = useCallback((data: AccessoryState) => {
        setState(data);
        setRows(editRows(data));
    }, []);
    const load = useCallback(async () => {
        setLoading(true);
        try {
            apply((await context.api.get(`${PLUGIN}/accessory-setup/${partId}/`, LONG)).data);
        } catch (error: any) {
            setState(null);
            notifications.show({ color: 'red', title: TITLE, message: apiError(error, "Couldn't load the accessories.") });
        } finally {
            setLoading(false);
        }
    }, [context.api, partId, apply]);
    useEffect(() => { load(); }, [load]);

    const changes = useMemo(() => {
        if (!state || state.mode !== 'connector') return 0;
        const before = editRows(state).map(editKey), now = rows.map(editKey);
        return now.filter((k, i) => k !== before[i]).length + Math.max(0, before.length - now.length);
    }, [state, rows]);
    useEffect(() => { onDirty(changes); }, [changes, onDirty]);

    const save = useCallback(async () => {
        setSaving(true);
        try {
            const response = await context.api.post(`${PLUGIN}/accessory-setup/${partId}/`, {
                kinds: rows.map((r) => ({ kind: r.kind, required: r.required, quantity: r.quantity, preferred_pks: r.preferred })),
                link_related: linkRelated,
            }, LONG);
            apply(response.data);
            notifications.show({ color: 'green', title: TITLE, message: 'Accessories saved.' });
            onSaved();
        } catch (error: any) {
            notifications.show({ color: 'red', title: TITLE, message: apiError(error, 'Save failed.') });
        } finally {
            setSaving(false);
        }
    }, [rows, linkRelated, context.api, partId, apply, onSaved]);

    if (loading) return <Loader size="sm" />;
    if (!state) return <Alert color="red">Couldn't load the accessories.</Alert>;
    if (state.error) return <Alert color="orange">{state.error}</Alert>;
    const templatesAlert = state.missing_templates.length > 0 && (
        <Alert color="red">Missing parameter templates in InvenTree: {state.missing_templates.join(', ')} - create them
            (OMG &gt; Component Settings &gt; Part parameters can).</Alert>
    );

    // A lock, boot, cap...: which connectors it fits (read only - it follows its Connector Series, Side and Ways)
    if (state.mode === 'accessory') {
        const list = state.connectors || [];
        return (
            <Stack gap="md">
                {templatesAlert}
                <Text size="sm">Fits connectors with Connector Series <b>{state.fits?.series || '?'}</b>, Side
                    <b> {state.fits?.side || 'Both'}</b> and {state.fits?.ways ? <b>{state.fits.ways} ways</b> : 'any number of ways'}
                    {' '}- <Anchor size="sm" component="button" onClick={() => goTab('details')}>change on Details</Anchor>.</Text>
                {list.length === 0
                    ? <Alert color="yellow">No connector in InvenTree matches yet - check its Connector Series, Side and Ways, and
                        the connectors' own Connector Series / Side / Contact Count.</Alert>
                    : <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="xs">
                        {list.map((c) => (
                            <Card key={c.pk} withBorder padding="xs" radius="md">
                                <Group gap="xs" wrap="nowrap" align="flex-start">
                                    {c.thumbnail ? <Image src={c.thumbnail} w={40} h={40} fit="contain" radius="sm" />
                                        : <Box w={40} h={40} style={{ flex: '0 0 40px', borderRadius: 6, background: 'var(--mantine-color-gray-1)' }} />}
                                    <Stack gap={2} style={{ minWidth: 0 }}>
                                        <PartLink context={context} part={c} query="omg-part-setup?tab=accessories" />
                                        <Text size="xs" c="dimmed" lineClamp={2}>{c.description}</Text>
                                        <Group gap={4}>
                                            <Badge size="xs" variant="light" color={c.required ? 'red' : 'gray'}>{c.required ? 'required' : 'optional'}</Badge>
                                            {c.preferred && <Badge size="xs" variant="light" color="green">the one it uses</Badge>}
                                        </Group>
                                    </Stack>
                                </Group>
                            </Card>
                        ))}
                    </SimpleGrid>}
            </Stack>
        );
    }

    const setRow = (i: number, patch: Partial<EditRow>) => setRows((old) => old.map((r, j) => (j === i ? { ...r, ...patch } : r)));
    // splice plugs, caps...: fitted where the wiring diagram has one, never required by the connector
    const unused = state.accessory_types.filter((t) => !rows.some((r) => r.kind === t) && !(state.diagram_only_types || []).includes(t));
    return (
        <Stack gap="md">
            {templatesAlert}
            <Text size="sm" c="dimmed">Parts that fit: same Connector Series and Side, with this connector's Contact Count in their Ways.
                <Help text="Required kinds go onto every harness using this connector. Where several parts fit, pick the one to use (pick two if both are needed, e.g. signal and power locks), or leave none picked for whoever builds the harness to choose." /></Text>
            {(state.problems || []).map((p, i) => <Alert key={i} color="yellow" py="xs">{p}</Alert>)}
            {rows.length === 0 && <Text size="sm" c="dimmed">No accessory in InvenTree fits this connector yet.</Text>}
            {rows.map((r, i) => (
                <Card key={r.kind} withBorder radius="md" padding="sm">
                    <Group justify="space-between" mb={r.options.length ? 'xs' : 0}>
                        <Group gap="sm">
                            <Text fw={600}>{r.kind}</Text>
                            <SegmentedControl size="xs" disabled={!state.can_edit} value={r.required ? 'req' : 'opt'}
                                onChange={(v) => setRow(i, { required: v === 'req' })}
                                data={[{ value: 'opt', label: 'Optional' }, { value: 'req', label: 'Required' }]} />
                            {r.required && <NumberInput size="xs" w={80} min={1} value={Number(r.quantity) || 1} disabled={!state.can_edit}
                                onChange={(v) => setRow(i, { quantity: String(v || 1) })} aria-label={`${r.kind} quantity`} prefix="× " />}
                        </Group>
                        <Text size="xs" c={r.options.length ? 'dimmed' : 'red'}>
                            {!r.options.length ? 'Nothing fits yet'
                                : r.options.length === 1 ? 'The only one that fits'
                                : r.preferred.length === 0 ? 'None picked - chosen when building the harness'
                                : r.preferred.length > 1 ? `All ${r.preferred.length} picked are needed`
                                : 'This one is used'}</Text>
                    </Group>
                    {r.options.length > 0 && (
                        <PartTiles context={context} parts={r.options} disabled={!state.can_edit || r.options.length === 1}
                            picked={new Set(r.options.length === 1 ? (r.required ? [r.options[0].pk] : []) : r.preferred)}
                            onToggle={(pk, on) => setRow(i, { preferred: on ? [...r.preferred, pk] : r.preferred.filter((x) => x !== pk) })}
                            extra={(p) => p.exit ? <Text size="xs">{p.exit} exit</Text> : null} />
                    )}
                </Card>
            ))}
            {unused.length > 0 && state.can_edit && (
                <Select size="xs" w={260} placeholder="Require another kind..." data={unused} value={null} leftSection={<IconPlus size={14} />}
                    onChange={(v) => v && setRows((old) => [...old, { kind: v, required: true, quantity: '1', preferred: [], options: [] }])} />
            )}
            <SaveBar count={changes} saving={saving} disabled={!state.can_edit} onSave={save} onDiscard={() => apply(state)} />
            {changes > 0 && <Checkbox size="xs" checked={linkRelated} onChange={(e) => setLinkRelated(e.currentTarget.checked)}
                label="Also link the fitting parts as related parts in InvenTree (for reference)" />}
        </Stack>
    );
}

// ==================== The panel ====================

function typeIcon(type: string) {
    return type === 'Connector' ? <IconPlug size={28} /> : <IconBox size={28} />;
}

function OMGSetupPanel({ context }: { context: InvenTreePluginContext }) {
    const partId = Number(context.id);
    const [state, setState] = useState<SetupState | null>(null);
    const [loading, setLoading] = useState(true);
    const [componentType, setComponentType] = useState<string>('');
    const [values, setValues] = useState<Record<string, string>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [saving, setSaving] = useState(false);
    const [recheck, setRecheck] = useState(0);         // bumped to check the part again (DataCheckBadge)
    const [detailProblems, setDetailProblems] = useState(0);   // rows on Details that can't be saved yet (resistors)
    // "Wires go straight onto its own pins" (solder cups / captive contacts) - null: from the part's values
    const [ownPins, setOwnPins] = useState<boolean | null>(null);
    const [tab, setTab] = useState<string>(() => new URLSearchParams(window.location.search).get('tab') || 'details');
    const [dirty, setDirty] = useState<Record<string, number>>({});
    const setCavityDirty = useCallback((n: number) => setDirty((d) => (d.cavities === n ? d : { ...d, cavities: n })), []);
    const setAccessoryDirty = useCallback((n: number) => setDirty((d) => (d.accessories === n ? d : { ...d, accessories: n })), []);

    const apply = useCallback((data: SetupState) => {
        setState(data);
        setOwnPins(null);
        const profileKey = Object.keys(data.profiles || {}).find((k) => k.toLowerCase() === (data.component_type || '').toLowerCase()) || '';
        setComponentType(profileKey || data.component_type || '');
        const v: Record<string, string> = {};
        for (const [role, field] of Object.entries(data.fields || {})) v[role] = field.value ?? '';
        setValues(v);
        setErrors({});
    }, []);

    const load = useCallback(async (refresh = false) => {
        try {
            apply((await context.api.get(`${PLUGIN}/part-setup/${partId}/`, { params: refresh ? { refresh: '1' } : {}, ...LONG })).data);
        } catch (error: any) {
            setState(null);
            notifications.show({ color: 'red', title: TITLE, message: apiError(error, "Couldn't load.") });
        } finally {
            setLoading(false);
        }
    }, [context.api, partId, apply]);
    useEffect(() => { load(); }, [load]);

    const profile: Profile | null = state && componentType ? state.profiles?.[componentType] || null : null;
    const own = profile?.own_pins ?? [];
    const ownOn = ownPins ?? (own.some((r) => !!values[r]) || /solder/i.test(values['connector.cavity_map'] || ''));

    // fields with a value that this type doesn't use - left from an earlier type (a Contact Series kept when a
    // Contact became a Connector). Saving takes them off, so OMG never reads them as this part's.
    const unused = useMemo(() => {
        if (!state || !state.fields || !profile) return [] as string[];
        const uses = new Set(['part.component_type', ...profile.required, ...profile.optional, ...(profile.own_pins ?? [])]);
        const locked = new Set(state.design?.roles ?? []);
        return Object.entries(state.fields)
            .filter(([role, field]) => !uses.has(role) && !locked.has(role) && field.exists && (field.value ?? '') !== '')
            .map(([role]) => role);
    }, [state, profile]);

    // what's changed on Details (type, fields, the own-pins switch clearing values, unused fields to remove)
    const detailChanges = useMemo(() => {
        if (!state || !state.fields) return 0;     // OMG couldn't be read: only {error} - shown below
        let n = (componentType && componentType !== (state.profile || state.component_type) ? 1 : 0) + unused.length;
        for (const [role, field] of Object.entries(state.fields)) {
            const now = own.includes(role) && !ownOn ? '' : values[role] ?? '';
            if (now !== (field.value ?? '')) n += 1;
        }
        return n;
    }, [state, componentType, values, own, ownOn, unused]);

    const save = useCallback(async () => {
        if (!state) return;
        setSaving(true);
        const payload: Record<string, string> = {};
        if (profile) {
            for (const role of [...profile.required, ...profile.optional]) payload[role] = values[role] ?? '';
            for (const role of profile.own_pins ?? []) payload[role] = ownOn ? (values[role] ?? '') : '';   // off: cleared
            for (const role of unused) payload[role] = '';      // not this type's - taken off
        }
        try {
            apply((await context.api.post(`${PLUGIN}/part-setup/${partId}/`, { component_type: componentType, values: payload }, LONG)).data);
            notifications.show({ color: 'green', title: TITLE, message: 'Saved.' });
            setRecheck((n) => n + 1);                  // the data check badge follows what was just saved
        } catch (error: any) {
            setErrors(error?.response?.data?.errors || {});
            notifications.show({ color: 'red', title: TITLE, message: apiError(error, 'Save failed.') });
        } finally {
            setSaving(false);
        }
    }, [state, profile, values, componentType, context.api, partId, apply, ownOn, unused]);

    const goTab = useCallback((next: string) => setTab(next), []);
    const reloadQuiet = useCallback(() => { load(); setRecheck((n) => n + 1); }, [load]);   // after a Cavities / Accessories save

    if (loading) return <Loader size="sm" />;
    if (!state) return <Alert color="red">Couldn't load the OMG setup.</Alert>;
    if (state.error) return <Alert color="orange" title={TITLE}>{state.error}</Alert>;

    // the Cavities / Accessories tabs follow the SAVED type (their data is read for it)
    const savedType = state.profile || '';
    const hasCavities = savedType === 'Connector';
    const hasAccessories = hasCavities || (state.accessory_types || []).includes(savedType);
    const shownTab = (tab === 'cavities' && !hasCavities) || (tab === 'accessories' && !hasAccessories) ? 'details' : tab;
    const missing = state.missing_required;
    const typeChanged = !!componentType && componentType !== savedType;

    return (
        <Stack gap="md">
            <Group justify="space-between" align="flex-start" wrap="nowrap">
                <Group gap="md" wrap="nowrap" align="flex-start">
                    <ThemeIcon size={50} radius="md" variant="light" color={missing.length || !savedType ? 'orange' : 'indigo'}>
                        {typeIcon(componentType)}</ThemeIcon>
                    <Stack gap={4}>
                        <Group gap="xs">
                            <Title order={4}>{TITLE}</Title>
                            <Select size="xs" w={170} data={Object.keys(state.profiles)} value={componentType || null}
                                placeholder="What is this part?" searchable allowDeselect={false}
                                disabled={!state.can_edit || !state.fields['part.component_type']?.exists
                                    || !!state.design?.roles.includes('part.component_type')}
                                onChange={(v) => setComponentType(v ?? '')}
                                error={errors['part.component_type'] || (!state.fields['part.component_type']?.exists
                                    ? `No '${state.fields['part.component_type']?.template}' template in InvenTree yet` : undefined)} />
                        </Group>
                        {!savedType
                            ? <Text size="sm" c="orange.8">{state.component_type
                                ? `Component Type "${state.component_type}" isn't one OMG knows - pick what it is.`
                                : 'Pick what this part is, then fill in what OMG needs.'}</Text>
                            : missing.length
                                ? <Group gap={6}><IconAlertTriangle size={15} color="var(--mantine-color-orange-6)" />
                                    <Text size="sm">OMG still needs:</Text>
                                    {missing.map((role) => (
                                        <Badge key={role} color="orange" variant="light" style={{ cursor: 'pointer' }}
                                            onClick={() => setTab(ON_TABS.slice(0, 2).includes(role) ? 'cavities'
                                                : ON_TABS.includes(role) ? 'accessories' : 'details')}>
                                            {state.fields[role]?.template || role}</Badge>
                                    ))}</Group>
                                : <Group gap={6}><IconCheck size={15} color="var(--mantine-color-green-6)" />
                                    <Text size="sm" c="green.8">Everything OMG needs is set</Text></Group>}
                        {typeChanged && savedType && <Text size="xs" c="orange.8">Saving changes it from {savedType} to {componentType}.</Text>}
                        {unused.length > 0 && (
                            <Text size="xs" c="orange.8">
                                Saving removes what a {componentType} doesn't use: {unused.map((r) => `${state.fields[r]?.template || r} (${state.fields[r]?.value})`).join(', ')}.
                            </Text>
                        )}
                        {state.design
                            ? <Text size="xs" c="dimmed">Designed in OMG - its type, series, side, ways and loops come from its
                                design: <Anchor size="xs" href={state.design.page} target="_blank">change them on its Plug Designer
                                page</Anchor>. Everything else is set here.</Text>
                            : state.assembly && <Text size="xs" c="dimmed">An assembly built in InvenTree - it can be one of the
                                accessory types (a splice plug, a resistor plug...) or InvenTree Only.</Text>}
                    </Stack>
                </Group>
                <Group gap="xs" wrap="nowrap">
                    <DataCheckBadge context={context} partId={partId} recheck={recheck} />
                    <Tooltip label="Read the part and OMG's rules again, and check it again">
                        <ActionIcon variant="subtle" color="gray" onClick={() => { load(true); setRecheck((n) => n + 1); }}
                            aria-label="Reload from OMG"><IconRefresh size={18} /></ActionIcon>
                    </Tooltip>
                </Group>
            </Group>
            <SyncFlag context={context} partId={partId} />

            <Tabs value={shownTab} onChange={(v) => v && setTab(v)} keepMounted>
                <Tabs.List>
                    <Tabs.Tab value="details" rightSection={detailChanges ? <Badge size="xs" circle color="indigo">{detailChanges}</Badge>
                        : missing.filter((r) => !ON_TABS.includes(r)).length ? <Badge size="xs" circle color="orange">
                            {missing.filter((r) => !ON_TABS.includes(r)).length}</Badge> : null}>Details</Tabs.Tab>
                    {hasCavities && <Tabs.Tab value="cavities" rightSection={dirty.cavities ? <Badge size="xs" circle color="indigo">{dirty.cavities}</Badge>
                        : missing.includes('connector.cavity_map') ? <Badge size="xs" circle color="orange">!</Badge> : null}>Cavities</Tabs.Tab>}
                    {hasAccessories && <Tabs.Tab value="accessories" rightSection={dirty.accessories
                        ? <Badge size="xs" circle color="indigo">{dirty.accessories}</Badge> : null}>
                        {savedType === 'Connector' ? 'Accessories' : 'Fits'}</Tabs.Tab>}
                </Tabs.List>

                <Tabs.Panel value="details" pt="md">
                    <Stack gap="md">
                        <DetailsTab state={state} componentType={componentType} values={values} setValues={setValues} errors={errors}
                            ownOn={ownOn} setOwnPins={setOwnPins} goTab={goTab} onProblems={setDetailProblems} />
                        <SaveBar count={detailChanges} saving={saving} disabled={!state.can_edit || !componentType || detailProblems > 0}
                            onSave={save} onDiscard={() => apply(state)} />
                    </Stack>
                </Tabs.Panel>
                {hasCavities && (
                    <Tabs.Panel value="cavities" pt="md">
                        <CavitiesTab context={context} partId={partId} onSaved={reloadQuiet} onDirty={setCavityDirty} />
                    </Tabs.Panel>
                )}
                {hasAccessories && (
                    <Tabs.Panel value="accessories" pt="md">
                        <AccessoriesTab context={context} partId={partId} onSaved={reloadQuiet} onDirty={setAccessoryDirty} goTab={goTab} />
                    </Tabs.Panel>
                )}
            </Tabs>
        </Stack>
    );
}

export function RenderOMGPartSetupPanel(context: InvenTreePluginContext) {
    checkPluginVersion(context);
    return <OMGSetupPanel context={context} />;
}
