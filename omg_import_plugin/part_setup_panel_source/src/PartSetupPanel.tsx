import { useCallback, useEffect, useMemo, useState } from 'react';
import {
    ActionIcon, Alert, Anchor, Autocomplete, Badge, Box, Button, Card, Checkbox, Collapse, Divider, Group, Image, Loader,
    Modal, MultiSelect, NumberInput, Paper, Popover, SegmentedControl, Select, SimpleGrid, Stack, Table, Tabs, TagsInput, Text,
    TextInput, ThemeIcon, Title, Tooltip, UnstyledButton,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
    IconAlertTriangle, IconArrowUpRight, IconBox, IconCheck, IconCloudOff, IconInfoCircle, IconPlug, IconPlus, IconRefresh, IconTrash,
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

// A part number that opens the part inside InvenTree (its router - no page reload); ctrl-click: a new tab. Only the
// words are the link (inline, not the row's width), with a small arrow to open it - so clicking a tile beside them
// picks it instead of leaving the page
function PartLink({ context, part, query = '' }: { context: InvenTreePluginContext; part: TablePart; query?: string }) {
    const path = `/part/${part.pk}/${query}`;
    const open = (e: React.MouseEvent) => {
        e.stopPropagation();
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        context.navigate(path);
    };
    return (
        <Group gap={4} wrap="nowrap" style={{ alignSelf: 'flex-start', maxWidth: '100%' }}>
            <Anchor size="sm" fw={600} href={`/web${path}`} onClick={open} truncate
                style={{ display: 'inline-block', maxWidth: '100%' }}>{part.name}</Anchor>
            <Tooltip label="Open the part">
                <ActionIcon component="a" href={`/web${path}`} onClick={open} size="xs" variant="subtle"
                    aria-label={`Open ${part.name}`}><IconArrowUpRight size={14} /></ActionIcon>
            </Tooltip>
        </Group>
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
// ===== What OMG's Corsa Technic check found for this part (checked automatically as parts come in) =====
// The same review as OMG's Component Settings: fills and parts that go with a housing ticked, differences not.
interface CorsaChange { key: string; label: string; now: string; corsa: string; kind: 'fill' | 'differs' | 'related'; url?: string }
interface CorsaReview { id: number; part_number: string; corsa_code: string; corsa_url: string; name_at_corsa: string;
    changes: CorsaChange[] }

function CorsaReviewBox({ context, partId, onApplied }: { context: InvenTreePluginContext; partId: number; onApplied: () => void }) {
    const [review, setReview] = useState<CorsaReview | null>(null);
    const [canApply, setCanApply] = useState(false);
    const [ticked, setTicked] = useState<Set<string>>(new Set());
    const [busy, setBusy] = useState('');
    const [errors, setErrors] = useState<string[]>([]);
    const take = (data: { parts?: CorsaReview[]; can_apply?: boolean }) => {
        const r = (data.parts || [])[0] || null;
        setReview(r);
        setCanApply(!!data.can_apply);
        setTicked(new Set((r?.changes || []).filter((c) => c.kind !== 'differs').map((c) => c.key)));
    };
    useEffect(() => {
        context.api.get(`${PLUGIN}/corsa-review/${partId}/`).then((r) => take(r.data)).catch(() => setReview(null));
    }, [context.api, partId]);
    if (!review || !review.changes.length) return null;
    const act = async (action: 'apply' | 'dismiss') => {
        setBusy(action);
        setErrors([]);
        try {
            const r = (await context.api.post(`${PLUGIN}/corsa-review/${partId}/`,
                { check: review.id, action, keys: [...ticked] }, LONG)).data;
            take(r);
            setErrors(r.errors || []);
            if (action === 'apply' && (r.applied || []).length) {
                notifications.show({ color: 'green', title: TITLE, message: `From Corsa Technic: ${r.applied.join(', ')}.` });
                onApplied();
            }
        } catch (error: any) {
            setErrors([apiError(error, "Couldn't apply it.")]);
        } finally {
            setBusy('');
        }
    };
    const show = (c: CorsaChange, v: string) => (c.url && (c.key === 'picture' || c.key === 'pinout') && v === c.corsa
        ? <Anchor href={c.url} target="_blank" size="xs"><Image src={c.url} h={40} w="auto" fit="contain" alt="" /></Anchor>
        : <Text size="xs" c={v ? undefined : 'dimmed'}>{v || 'empty'}</Text>);
    const fills = review.changes.filter((c) => c.kind === 'fill').length;
    const goes = review.changes.filter((c) => c.kind === 'related').length;
    const differs = review.changes.length - fills - goes;
    return (
        <Alert color="indigo" variant="light" p="sm" title={<Group gap={6}>
            <Text size="sm" fw={600}>Corsa Technic has {review.changes.length} thing{review.changes.length === 1 ? '' : 's'} for this part</Text>
            {fills > 0 && <Badge size="xs" color="green" variant="light">{fills} to fill</Badge>}
            {goes > 0 && <Badge size="xs" color="indigo" variant="light">{goes} to go with it</Badge>}
            {differs > 0 && <Badge size="xs" color="orange" variant="light">{differs} different</Badge>}
        </Group>}>
            <Text size="xs" c="dimmed" mb={6}>Their {review.corsa_code} - {review.name_at_corsa}{review.corsa_url
                && <> · <Anchor href={review.corsa_url} target="_blank" size="xs">their page</Anchor></>}. Nothing changes until you apply it -
                here or in OMG's review (Component Settings), it's the same.</Text>
            <Table withTableBorder verticalSpacing={2} fz="xs">
                <Table.Tbody>
                    {review.changes.map((c) => (
                        <Table.Tr key={c.key} bg={c.kind === 'differs' ? 'var(--mantine-color-orange-0)' : undefined}>
                            <Table.Td w={28}><Checkbox size="xs" checked={ticked.has(c.key)} disabled={!canApply}
                                aria-label={c.label} onChange={() => setTicked((old) => {
                                    const next = new Set(old);
                                    next.has(c.key) ? next.delete(c.key) : next.add(c.key);
                                    return next;
                                })} /></Table.Td>
                            <Table.Td w="28%">{c.label}{c.kind === 'differs' && <Badge ml={4} size="xs" color="orange" variant="light">different</Badge>}</Table.Td>
                            <Table.Td w="30%">{c.kind === 'related' ? <Text size="xs" c="dimmed">-</Text> : show(c, c.now)}</Table.Td>
                            <Table.Td>{show(c, c.corsa)}</Table.Td>
                        </Table.Tr>
                    ))}
                </Table.Tbody>
            </Table>
            {errors.map((e) => <Text key={e} size="xs" c="red" mt={4}>{e}</Text>)}
            {canApply && (
                <Group justify="flex-end" mt="xs" gap="xs">
                    <Button size="compact-xs" variant="default" loading={busy === 'dismiss'} disabled={!!busy}
                        onClick={() => act('dismiss')}>Not this part</Button>
                    <Button size="compact-xs" loading={busy === 'apply'} disabled={!!busy || !ticked.size}
                        onClick={() => act('apply')}>Apply {ticked.size} ticked</Button>
                </Group>
            )}
        </Alert>
    );
}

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
    list?: string;           // its selection list's name
    addable?: boolean;       // one of your lists: "+ New" adds an option from here (list-option/)
    value: string | null;
}

// ===== A new option for one of your selection lists, from a field (+ New) - part_setup.ListOptionView =====
// Asks for it; the plugin checks it isn't already there under another spelling ("Deutsch DT" -> did you mean DT?)
// and adds it to InvenTree's list. The field gets it (a several-value field: added to what's there).

interface OptionAnswer { value: string; added?: boolean; did_you_mean?: string; list: string; values: string[] }
interface OptionTarget { role: string; list: string; then?: (value: string) => void }   // then: where the value goes (not the field)

function AddOptionModal({ target, onClose, add, done }: {
    target: OptionTarget | null; onClose: () => void;
    add: (role: string, value: string, force: boolean) => Promise<OptionAnswer>;
    done: (target: OptionTarget, answer: OptionAnswer) => void;
}) {
    const [text, setText] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [near, setNear] = useState<OptionAnswer | null>(null);
    // biome-ignore lint/correctness/useExhaustiveDependencies: start afresh for each field
    useEffect(() => { setText(''); setError(''); setNear(null); setBusy(false); }, [target?.role]);
    if (!target) return null;
    const submit = async (force = false) => {
        const value = force && near ? near.value : text.trim();
        if (!value) { setError('Type the new option first.'); return; }
        setBusy(true);
        setError('');
        try {
            const answer = await add(target.role, value, force);
            if (answer.did_you_mean && !force) setNear(answer);
            else done(target, answer);
        } catch (e: any) {
            setError(apiError(e, "Couldn't add it."));
        } finally {
            setBusy(false);
        }
    };
    return (
        <Modal opened onClose={onClose} title={<Text fw={600}>Add a new {target.list}</Text>} centered size="md">
            {near ? (
                <Stack gap="sm">
                    <Alert color="yellow" icon={<IconAlertTriangle size={18} />}>
                        {target.list} already has <b>{near.did_you_mean}</b> - is that the one?
                    </Alert>
                    <Button fullWidth onClick={() => done(target, { ...near, value: near.did_you_mean || near.value, added: false })}>
                        Use {near.did_you_mean}</Button>
                    <Button fullWidth variant="light" loading={busy} onClick={() => submit(true)}>
                        No - add "{near.value}" as a new option</Button>
                    <Anchor component="button" type="button" size="sm" c="dimmed" onClick={() => setNear(null)}>Back</Anchor>
                </Stack>
            ) : (
                <Stack gap="sm">
                    <TextInput data-autofocus label={target.list} placeholder="The new option" value={text} error={error || undefined}
                        description={`Added to InvenTree's ${target.list} list - offered on every part from now on.`}
                        onChange={(e) => setText(e.currentTarget.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }} />
                    <Group justify="flex-end">
                        <Button variant="default" onClick={onClose}>Cancel</Button>
                        <Button leftSection={<IconPlus size={14} />} loading={busy} onClick={() => submit()}>Add</Button>
                    </Group>
                </Stack>
            )}
        </Modal>
    );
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
    on_rear_types?: string[];    // boot, backshell - their Fits rows' Rear counts (OMG's Part Types "On the rear")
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
                                onChange={(e) => set(i, { a: e.currentTarget.value.toUpperCase() })} aria-label={`Resistor ${i + 1} first pin`} />
                            <Text size="xs" c="dimmed" pb={6}>to</Text>
                            <TextInput size="xs" w={80} label={i === 0 ? 'Pin' : undefined} placeholder={inJunction ? 'B1' : '2'} value={r.b} disabled={disabled}
                                onChange={(e) => set(i, { b: e.currentTarget.value.toUpperCase() })} aria-label={`Resistor ${i + 1} second pin`} />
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

// ===== An accessory's Fits rows (OMG's components/accessory_rules.py) =====
// One rule per row - series / size / side / rear / needs - saved as "DT / 2-4 / Plug / Heat-shrink; DTM / 6". It fits
// a connector when any row does. Rear only counts for a boot or backshell: blank = Standard or End cap, so a moulded
// boot never lands on a heat-shrink rear. Needs: "key B", "contact 16" or a housing feature (Enhanced seal ...).
const FITS = 'accessory.fits';
const REAR = 'connector.rear';
const FEATURES_ROLE = 'connector.features';
const REARS = ['Standard', 'End cap', 'Heat-shrink', 'DIN backshell', 'Threaded'];
const FEATURES = ['Enhanced seal', 'Reduced dia. seals', 'Fluorosilicone seal', 'Sealed flange', 'LED', 'Transparent'];
const ANY_REAR = 'Any';
interface FitRow { id: number; series: string[]; size: string; side: string; rears: string[]; needs: string[] }
let fitId = 0;
const fitRow = (r: Partial<FitRow> = {}): FitRow => ({ id: ++fitId, series: [], size: '', side: '', rears: [], needs: [], ...r });
const fitList = (v: string) => (v || '').split(',').map((x) => x.trim()).filter(Boolean);
const readFits = (text: string): FitRow[] => (text || '').split(/[;\n]+/).map((t) => t.trim()).filter(Boolean).map((t) => {
    const [series = '', size = '', side = '', rear = '', ...needs] = t.split('/').map((c) => c.trim());
    const rears = /^(any|either|all|\*)$/i.test(rear) ? [ANY_REAR] : fitList(rear);
    return fitRow({ series: fitList(series), size: /^(any|either)$/i.test(size) ? '' : size,
        side: /^p/i.test(side) ? 'Plug' : /^r/i.test(side) ? 'Receptacle' : '', rears, needs: fitList(needs.join(',')) });
});
const writeFits = (rows: FitRow[]) => rows.filter((r) => r.series.length).map((r) => {
    const cols = [r.series.join(', '), r.size.trim(), r.side, r.rears.includes(ANY_REAR) ? 'any' : r.rears.join(', '), r.needs.join(', ')];
    while (cols.length > 1 && !cols[cols.length - 1]) cols.pop();
    return cols.join(' / ').replace(/\/ {2}\//g, '/ /').replace(/\/ {2}\//g, '/ /');
}).join('; ');

function FitsCard({ value, onChange, series, onRear, disabled, error, required }: {
    value: string; onChange: (text: string) => void; series: string[]; onRear: boolean; disabled: boolean;
    error?: string; required: boolean;
}) {
    const [rows, setRows] = useState<FitRow[]>(() => readFits(value));
    const [seen, setSeen] = useState(value);
    if (value !== seen) {                         // changed outside (loaded, saved, reset): read it again
        setSeen(value);
        const mine = writeFits(rows);
        if (mine !== value) setRows(readFits(value));
    }
    const update = (next: FitRow[]) => {
        setRows(next);
        const text = writeFits(next);
        setSeen(text);
        onChange(text);
    };
    const change = (id: number, patch: Partial<FitRow>) => update(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    const shown = rows.length ? rows : [];
    const needsData = [...FEATURES, 'key A', 'key B', 'key C', 'key D', 'contact 16', 'contact 20', 'contact 12', 'contact 8'];
    return (
        <Card withBorder radius="md" padding="sm">
            <Group justify="space-between" mb={4}>
                <Group gap={6}>
                    <Text size="sm" fw={500}>Fits{required && <Text span c="red"> *</Text>}</Text>
                    <Help text={'One rule per row - it fits a connector when any row does. Series: one or several. Size: ways (2, 2-4, 2, 3) '
                        + 'or shell 18 - blank fits any. Side: the connector\'s - blank fits either. '
                        + (onRear ? 'Rear: the housing\'s back - blank = Standard or End cap (a moulded boot); Heat-shrink for a shrink boot '
                            + 'adapter housing (EV1 style boots); Any for every rear. ' : '')
                        + 'Needs: a key (key B - a keyed lock), a contact size (contact 16) or housing features (Enhanced seal).'} />
                </Group>
                <Button size="compact-xs" variant="light" leftSection={<IconPlus size={14} />} disabled={disabled}
                    onClick={() => update([...rows, fitRow({ series: rows.length ? [...rows[rows.length - 1].series] : [] })])}>Row</Button>
            </Group>
            {!shown.length && <Text size="sm" c={required ? 'red' : 'dimmed'}>No rows yet - it fits nothing until it has one.</Text>}
            {shown.length > 0 && (
                <Table withRowBorders={false} verticalSpacing={4} horizontalSpacing={6}>
                    <Table.Thead><Table.Tr>
                        <Table.Th>Series</Table.Th><Table.Th w={110}>Size</Table.Th><Table.Th w={130}>Side</Table.Th>
                        {onRear && <Table.Th w={190}>Rear</Table.Th>}<Table.Th>Needs</Table.Th><Table.Th w={30} />
                    </Table.Tr></Table.Thead>
                    <Table.Tbody>
                        {shown.map((r) => (
                            <Table.Tr key={r.id}>
                                <Table.Td><TagsInput size="xs" data={series} value={r.series} disabled={disabled} placeholder={r.series.length ? undefined : "DT"}
                                    aria-label="Series" onChange={(v) => change(r.id, { series: v })} /></Table.Td>
                                <Table.Td><TextInput size="xs" value={r.size} disabled={disabled} placeholder="any"
                                    aria-label="Size" onChange={(e) => change(r.id, { size: e.currentTarget.value })} /></Table.Td>
                                <Table.Td><Select size="xs" data={[{ value: '', label: 'Either' }, 'Plug', 'Receptacle']} value={r.side}
                                    disabled={disabled} aria-label="Side" allowDeselect={false}
                                    onChange={(v) => change(r.id, { side: v || '' })} /></Table.Td>
                                {onRear && <Table.Td><MultiSelect size="xs" data={[ANY_REAR, ...REARS]} value={r.rears} disabled={disabled}
                                    placeholder={r.rears.length ? undefined : "Standard / End cap"} aria-label="Rear"
                                    onChange={(v) => change(r.id, { rears: v.includes(ANY_REAR) && !r.rears.includes(ANY_REAR) ? [ANY_REAR]
                                        : v.filter((x) => x !== ANY_REAR || v.length === 1) })} /></Table.Td>}
                                <Table.Td><TagsInput size="xs" data={needsData} value={r.needs} disabled={disabled} placeholder={r.needs.length ? undefined : "nothing extra"}
                                    aria-label="Needs" onChange={(v) => change(r.id, { needs: v })} /></Table.Td>
                                <Table.Td><ActionIcon size="sm" variant="subtle" color="red" disabled={disabled} aria-label="Remove the row"
                                    onClick={() => update(rows.filter((x) => x.id !== r.id))}><IconTrash size={14} /></ActionIcon></Table.Td>
                            </Table.Tr>
                        ))}
                    </Table.Tbody>
                </Table>
            )}
            {error && <Text size="xs" c="red" mt={4}>{error}</Text>}
            {value && <Text size="xs" c="dimmed" mt={4}>Saved as: {value}</Text>}
        </Card>
    );
}

// ===== A junction's Ports and Inside connections (OMG's components/junctions.py) =====
// Ports: one row per end - name, series (from your Connector Series list, so OMG can match what plugs in), side,
// ways, key - saved as "A: DT Receptacle 3; B: DT Plug 3 Key B".
// Inside: one row per circuit through the junction, a pin picked on each port it reaches - any pin, so A1 can join
// B1 and C2 - saved as "(A1, B1, C2) (A2, B2, C1)". Pin n on every port is saved as "Same pin on every port".
// A pin is in one circuit only. OMG reads both to follow circuits through the junction and check each port's mate.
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
// a circuit: {port name: pin} - the ports it reaches
interface JCircuit { id: number; pins: Record<string, string> }
let jCircuitId = 0;
const jCircuit = (pins: Record<string, string> = {}): JCircuit => ({ id: ++jCircuitId, pins });
const portWays = (p: JPort) => parseInt(p.ways, 10) || 0;

// a key as OMG keeps it (connector_keys.clean): the key itself, upper case - "coded 1" -> "1"; no key -> ''
const NO_KEY = new Set(['', 'NONE', 'NO', 'NOKEY', 'NA', 'NOTKEYED', 'UNKEYED', 'NOCODE', 'NOCODING', 'NOTCODED', 'UNCODED']);
const letters = (v: string) => (v || '').replace(/[^0-9A-Za-z]+/g, '').toUpperCase();
const cleanKey = (v: string) => (NO_KEY.has(letters(v)) ? ''
    : letters((v || '').replace(/\b(key(ed|ing)?|cod(e|ed|ing)|pos(ition)?)\b/gi, ' ')));

function readPorts(text: string): JPort[] {
    const rows = (text || '').split(/[;\n]+/).map((e) => e.trim()).filter(Boolean).map((e) => {
        const [name, ...rest] = e.split(':');
        let spec = rest.join(':');
        const take = (re: RegExp) => { const m = spec.match(re); if (m) spec = spec.replace(m[0], ' '); return m; };
        const key = take(/\bkey\s+((?:(?:coded|code|coding)[\s-]*)?\S+)/i);     // "Key B", "Key coded 1"
        const side = take(/\b(plug|receptacle|recept\.?)\b/i);
        const ways = take(/\b(\d{1,3})\s*(way|ways|pin|pins|pos)?\b/i);
        return jPort({ name: name.trim().toUpperCase(), series: spec.replace(/,/g, ' ').replace(/\s+/g, ' ').trim(), ways: ways ? ways[1] : '',
            side: side ? (side[1].toLowerCase() === 'plug' ? 'Plug' : 'Receptacle') : '', key: key ? cleanKey(key[1]) : '' });
    });
    return rows.length ? rows : [jPort({ name: 'A' }), jPort({ name: 'B' }), jPort({ name: 'C' })];
}
const writePorts = (rows: JPort[]) => rows.filter((r) => r.name.trim()).map((r) =>
    `${r.name.trim().toUpperCase()}: ${[r.series.trim(), r.side, r.ways.trim(), cleanKey(r.key) ? `Key ${cleanKey(r.key)}` : ''].filter(Boolean).join(' ')}`).join('; ');

// pin n on every port, for each pin the smallest port has
const samePinCircuits = (ports: JPort[]) => {
    const names = ports.map((p) => p.name.trim()).filter(Boolean);
    const n = names.length ? Math.min(...ports.filter((p) => p.name.trim()).map(portWays)) : 0;
    return Array.from({ length: n }, (_x, k) => jCircuit(Object.fromEntries(names.map((name) => [name, String(k + 1)]))));
};

// the circuits from the saved text; a group that joins two pins of one port (a bridge inside) is kept as written
function readLinks(text: string, ports: JPort[]): { circuits: JCircuit[]; other: string } {
    if (SAME.test(text || '')) return { circuits: samePinCircuits(ports), other: '' };
    const names = ports.map((p) => p.name.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
    const circuits: JCircuit[] = [], other: string[] = [];
    for (const m of (text || '').matchAll(/\(([^)]*)\)/g)) {
        const tokens = m[1].split(',').map((t) => t.trim()).filter(Boolean);
        const pins: Record<string, string> = {};
        let fits = true;
        for (const t of tokens) {
            const name = names.find((n) => t.toUpperCase().startsWith(n.toUpperCase()));
            const pin = name ? t.slice(name.length).replace(/^[-.]/, '').toUpperCase() : '';
            if (!name || !pin || pins[name]) { fits = false; break; }
            pins[name] = pin;
        }
        if (fits) circuits.push(jCircuit(pins));
        else other.push(`(${m[1].trim()})`);
    }
    return { circuits, other: other.join(' ') };
}
function writeLinks(circuits: JCircuit[], other: string, ports: JPort[]): string {
    const names = ports.map((p) => p.name.trim()).filter(Boolean);
    const groups = circuits.map((c) => names.filter((n) => c.pins[n]).map((n) => `${n}${c.pins[n]}`)).filter((g) => g.length > 1);
    const same = samePinCircuits(ports).map((c) => names.map((n) => `${n}${c.pins[n]}`).join(','));
    if (!other.trim() && same.length && groups.length === same.length
        && groups.every((g, i) => g.join(',') === same[i])) return 'Same pin on every port';
    return [...groups.map((g) => `(${g.join(', ')})`), other.trim()].filter(Boolean).join(' ');
}

interface SeriesList { values: string[]; list: string; addable: boolean }

function JunctionCard({ values, setValues, disabled, onProblems, series, newSeries }: {
    values: Record<string, string>; disabled: boolean; onProblems: (n: number) => void;
    setValues: (f: (old: Record<string, string>) => Record<string, string>) => void;
    series: SeriesList; newSeries: (then: (value: string) => void) => void;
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
    const [{ circuits, other }, setLinks] = useState(() => readLinks(linksText, readPorts(portsText)));
    // biome-ignore lint/correctness/useExhaustiveDependencies: read again only when the saved values change underneath
    useEffect(() => {
        if (writePorts(ports) !== portsText) setPorts(readPorts(portsText));
        if (writeLinks(circuits, other, ports) !== linksText) setLinks(readLinks(linksText, readPorts(portsText)));
    }, [portsText, linksText]);
    const names = ports.map((p) => p.name.trim());
    const inList = (s: string) => series.values.some((v) => v.toUpperCase() === s.trim().toUpperCase());
    const problems = ports.map((p, i) => {
        const need = [!p.name.trim() ? 'a name'
            : names.filter((n) => n.toUpperCase() === p.name.trim().toUpperCase()).length > 1 ? 'its own name' : '',
            !p.series.trim() ? 'its series' : '', !/^\d+$/.test(p.ways.trim()) ? 'its ways' : ''].filter(Boolean);
        if (need.length) return `Port ${p.name || i + 1} needs ${need.join(', ')}`;
        return series.values.length && !inList(p.series)
            ? `Port ${p.name}: "${p.series}" isn't in your ${series.list || 'Connector Series'} list - pick one so OMG can match what plugs in` : '';
    });
    const circuitProblems = circuits.map((c, i) => {
        const on = names.filter((n) => n && c.pins[n]);
        const over = on.filter((n) => Number(c.pins[n]) > portWays(ports[names.indexOf(n)]));
        if (over.length) return `Circuit ${i + 1}: ${over.map((n) => `${n}${c.pins[n]}`).join(', ')} - more than the port's ways`;
        return on.length === 1 ? `Circuit ${i + 1} reaches one port only - pick a pin on another port, or remove it` : '';
    });
    const isPin = (t: string) => names.some((n) => n && t.trim().toUpperCase().startsWith(n.toUpperCase()) && t.trim().length > n.length);
    const diodeProblems = diodes.map((d, i) => ((d.a.trim() || d.b.trim()) && !(isPin(d.a) && isPin(d.b))
        ? `Diode ${i + 1}: give both ends as a port pin, e.g. A3 > B3` : ''));
    const count = [...problems, ...circuitProblems, ...diodeProblems].filter(Boolean).length;
    useEffect(() => { onProblems(count); }, [count, onProblems]);
    useEffect(() => () => onProblems(0), [onProblems]);
    const save = (nextPorts: JPort[], nextCircuits: JCircuit[], nextOther = other) => {
        setPorts(nextPorts);
        setLinks({ circuits: nextCircuits, other: nextOther });
        setValues((old) => ({ ...old, [J_PORTS]: writePorts(nextPorts), [J_LINKS]: writeLinks(nextCircuits, nextOther, nextPorts) }));
    };
    const setPort = (i: number, patch: Partial<JPort>) => {
        const next = ports.map((p, j) => (j === i ? { ...p, ...patch } : p));
        const was = ports[i].name.trim(), now = (patch.name ?? was).trim();
        const moved = was === now ? circuits : circuits.map((c) => {
            const pins = { ...c.pins };
            if (was in pins) { if (now) pins[now] = pins[was]; delete pins[was]; }
            return { ...c, pins };
        });
        save(next, moved);
    };
    const removePort = (i: number) => {
        const name = ports[i].name.trim();
        save(ports.filter((_x, j) => j !== i), circuits.map((c) => {
            const pins = { ...c.pins };
            delete pins[name];
            return { ...c, pins };
        }));
    };
    const setPin = (ci: number, port: string, pin: string | null) => save(ports, circuits.map((c, j) => {
        if (j !== ci) return c;
        const pins = { ...c.pins };
        if (pin) pins[port] = pin; else delete pins[port];
        return { ...c, pins };
    }));
    // a port's pins, those already in another circuit greyed out (a pin is in one circuit only)
    const pinChoices = (p: JPort, ci: number) => Array.from({ length: portWays(p) }, (_x, k) => String(k + 1)).map((pin) => ({
        value: pin, label: pin,
        disabled: circuits.some((c, j) => j !== ci && c.pins[p.name.trim()] === pin),
    }));
    const links = writeLinks(circuits, other, ports);
    const seriesData = (value: string) => [...new Set([...(value && !inList(value) ? [value] : []), ...series.values])];
    return (
        <Card withBorder radius="md" padding="sm">
            <Group justify="space-between" mb={4}>
                <Text size="sm" fw={500}>Ports<Help text="One row per end of the junction - what plugs into it (or is moulded on) must be the other half: the same series (from your Connector Series list), the same ways, the other side, and the same key." /></Text>
                <Button size="compact-xs" variant="light" leftSection={<IconPlus size={14} />} disabled={disabled}
                    onClick={() => save([...ports, jPort({ name: String.fromCharCode(65 + ports.length), series: ports[0]?.series || '', ways: ports[0]?.ways || '' })], circuits)}>Add a port</Button>
            </Group>
            <Stack gap={6}>
                {ports.map((p, i) => (
                    <Group key={p.id} gap="xs" wrap="nowrap" align="flex-end">
                        <TextInput size="xs" w={56} label={i === 0 ? 'Port' : undefined} value={p.name} disabled={disabled}
                            onChange={(e) => setPort(i, { name: e.currentTarget.value.toUpperCase() })} aria-label={`Port ${i + 1} name`} />
                        {series.values.length ? (
                            <Select size="xs" w={170} label={i === 0 ? 'Series' : undefined} data={seriesData(p.series)} value={p.series || null}
                                disabled={disabled} searchable onChange={(v) => setPort(i, { series: v || '' })}
                                error={p.series && !inList(p.series) ? true : undefined}
                                nothingFoundMessage={series.addable ? 'Not in the list - + adds it' : 'Not in the list'}
                                aria-label={`Port ${i + 1} series`} />
                        ) : (
                            <TextInput size="xs" w={170} label={i === 0 ? 'Series' : undefined} placeholder="DT" value={p.series} disabled={disabled}
                                onChange={(e) => setPort(i, { series: e.currentTarget.value })} aria-label={`Port ${i + 1} series`} />
                        )}
                        {series.addable && (
                            <ActionIcon variant="subtle" mb={2} disabled={disabled} aria-label={`Add a new ${series.list} for port ${p.name || i + 1}`}
                                title={`Add a new ${series.list}`} onClick={() => newSeries((v) => setPort(i, { series: v }))}>
                                <IconPlus size={14} /></ActionIcon>
                        )}
                        <Select size="xs" w={130} label={i === 0 ? 'Side' : undefined} data={['Plug', 'Receptacle']} value={p.side || null}
                            disabled={disabled} onChange={(v) => setPort(i, { side: v || '' })} aria-label={`Port ${i + 1} side`} clearable />
                        <TextInput size="xs" w={64} label={i === 0 ? 'Ways' : undefined} placeholder="3" value={p.ways} disabled={disabled}
                            onChange={(e) => setPort(i, { ways: e.currentTarget.value })} aria-label={`Port ${i + 1} ways`} />
                        <TextInput size="xs" w={64} label={i === 0 ? 'Key' : undefined} placeholder="none" value={p.key} disabled={disabled}
                            onChange={(e) => setPort(i, { key: e.currentTarget.value })} onBlur={() => setPort(i, { key: cleanKey(p.key) })}
                            aria-label={`Port ${i + 1} key`} />
                        {ports.length > 2 && (
                            <ActionIcon variant="subtle" color="red" mb={2} disabled={disabled} aria-label={`Remove port ${p.name || i + 1}`}
                                onClick={() => removePort(i)}><IconTrash size={16} /></ActionIcon>
                        )}
                    </Group>
                ))}
                {problems.filter(Boolean).map((t) => <Text key={t} size="xs" c="red">{t}</Text>)}
            </Stack>
            <Divider my="sm" />
            <Group justify="space-between" mb={4}>
                <Text size="sm" fw={500}>Inside connections<Help text="One row per circuit through the junction: pick the pin it reaches on each port (leave a port blank if it doesn't reach it). Any pins - A1 can join B1 and C2. A pin is in one circuit only." /></Text>
                <Group gap="xs">
                    <Button size="compact-xs" variant="light" disabled={disabled || !ports.some(portWays)}
                        onClick={() => save(ports, samePinCircuits(ports))}>Same pin on every port</Button>
                    <Button size="compact-xs" variant="light" leftSection={<IconPlus size={14} />} disabled={disabled}
                        onClick={() => save(ports, [...circuits, jCircuit()])}>Add a circuit</Button>
                </Group>
            </Group>
            {circuits.length ? (
                <Box style={{ overflowX: 'auto' }}>
                    <table style={{ borderCollapse: 'collapse', fontSize: 12 }}>
                        <thead><tr><th style={{ padding: '2px 8px', textAlign: 'left' }}>Circuit</th>
                            {ports.map((p) => <th key={p.id} style={{ padding: '2px 6px', textAlign: 'left' }}>Port {p.name || '?'}</th>)}
                            <th /></tr></thead>
                        <tbody>{circuits.map((c, ci) => (
                            <tr key={c.id}><td style={{ padding: '2px 8px' }}>{ci + 1}</td>
                                {ports.map((p) => (
                                    <td key={p.id} style={{ padding: '2px 6px' }}>
                                        <Select size="xs" w={84} placeholder="-" data={pinChoices(p, ci)} clearable
                                            value={c.pins[p.name.trim()] || null} disabled={disabled || !p.name.trim() || !portWays(p)}
                                            onChange={(v) => setPin(ci, p.name.trim(), v)} aria-label={`Circuit ${ci + 1} pin on port ${p.name}`} />
                                    </td>
                                ))}
                                <td><ActionIcon variant="subtle" color="red" disabled={disabled} aria-label={`Remove circuit ${ci + 1}`}
                                    onClick={() => save(ports, circuits.filter((_x, j) => j !== ci))}><IconTrash size={14} /></ActionIcon></td></tr>
                        ))}</tbody>
                    </table>
                </Box>
            ) : <Text size="xs" c="dimmed">{ports.some(portWays) ? 'None yet - Same pin on every port, or Add a circuit.' : 'Give the ports their ways first.'}</Text>}
            {circuitProblems.filter(Boolean).map((t) => <Text key={t} size="xs" c="red">{t}</Text>)}
            {other && (
                <TextInput size="xs" mt="xs" label="Bridges inside a port (kept as written)" value={other} disabled={disabled}
                    description="Joins of two pins of the same port, e.g. (A1, A2, B1) - clear it to remove"
                    onChange={(e) => save(ports, circuits, e.currentTarget.value)} />
            )}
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
                            onChange={(e) => { const v = e.currentTarget.value.toUpperCase(); changeDiodes(diodes.map((x, j) => (j === i ? { ...x, a: v } : x))); }}
                            aria-label={`Diode ${i + 1} anode`} />
                        <Text size="xs" c="dimmed" pb={6}>&gt;</Text>
                        <TextInput size="xs" w={80} label={i === 0 ? 'Cathode' : undefined} placeholder="B3" value={d.b} disabled={disabled}
                            onChange={(e) => { const v = e.currentTarget.value.toUpperCase(); changeDiodes(diodes.map((x, j) => (j === i ? { ...x, b: v } : x))); }}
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

// Does a field take several values from its list here? Contact Series on a seal or a blank ("BDK 2.8, MCP 2.8" - the
// one it's made for first; a contact has one); Connector Series never (a connector or a splice plug has one - an
// accessory says what it fits in its Fits rows); any other list field OMG lets take several (Exit Direction)
const SEVERAL_CONTACT_SERIES = ['seal', 'blank'];
function severalValues(role: string, perItem: boolean | undefined, componentType: string) {
    if (!perItem) return false;
    const type = (componentType || '').trim().toLowerCase();
    if (role === 'connector.series') return false;
    if (role === 'part.contact_series') return SEVERAL_CONTACT_SERIES.includes(type);
    return true;
}

// Set on the Cavities / Accessories tabs - shown on Details as summary cards, not fields
const ON_TABS = ['connector.cavity_map', 'connector.contact_count', 'connector.required_accessories',
    'connector.preferred_accessories'];

function DetailsTab({ state, componentType, values, setValues, errors, ownOn, setOwnPins, goTab, onProblems, addOption, listChanged }: {
    state: SetupState; componentType: string; values: Record<string, string>;
    setValues: (f: (old: Record<string, string>) => Record<string, string>) => void; errors: Record<string, string>;
    ownOn: boolean; setOwnPins: (on: boolean) => void; goTab: (tab: string) => void; onProblems: (n: number) => void;
    addOption: (role: string, value: string, force: boolean) => Promise<OptionAnswer>;
    listChanged: (list: string, values: string[]) => void;
}) {
    const [adding, setAdding] = useState<OptionTarget | null>(null);
    const optionAdded = (target: OptionTarget, answer: OptionAnswer) => {
        const field = state.fields[target.role];
        setValues((old) => {
            const now = (old[target.role] || '').split(/[,;]/).map((v) => v.trim()).filter(Boolean);
            if (target.then) return old;
            const several = severalValues(target.role, field?.per_item, componentType);
            return { ...old, [target.role]: several ? [...new Set([...now, answer.value])].join(', ') : answer.value };
        });
        target.then?.(answer.value);
        if (answer.values?.length) listChanged(target.list, answer.values);
        notifications.show({ color: 'green', title: TITLE, message: answer.added
            ? `${answer.value} added to the ${target.list} list.` : `${answer.value} is in the ${target.list} list.` });
        setAdding(null);
    };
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
        const newOption = field.addable && state.can_edit && !locked.includes(role) ? (
            <Anchor component="button" type="button" size="xs" ml={8} fw={600} onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setAdding({ role, list: field.list || field.template }); }}
                aria-label={`Add a new ${field.list}`}>+ New</Anchor>) : null;
        const common = {
            label: <>{title || field.template}{field.units ? ` (${field.units})` : ''}{newOption}<Help text={isRange
                ? `${field.label} - mm² (0.5) or AWG (20 AWG); a plain number is mm²` : field.label} /></>,
            withAsterisk: required,
            description: locked.includes(role) ? 'From its design in OMG' : shown || undefined,
            error: errors[role] || (!field.exists ? `No '${field.template}' template in InvenTree yet` : undefined),
            disabled: !state.can_edit || !field.exists || locked.includes(role),
        };
        if (role === REAR) {
            const data = value && !REARS.includes(value) ? [value, ...REARS] : REARS;
            return <Select key={role} {...common} data={withNone(data)} value={value || null} onChange={set} clearable />;
        }
        if (role === FEATURES_ROLE) {
            const picked = value.split(',').map((v) => v.trim()).filter(Boolean);
            return <TagsInput key={role} {...common} data={FEATURES} value={picked} clearable
                onChange={(v) => set(v.join(', '))} placeholder="Pick or type" />;
        }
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
        const several = severalValues(role, field.per_item, componentType);
        if (several && listValues.length) {
            const picked = value.split(/[,;]/).map((v) => v.trim()).filter(Boolean);
            const data = [...new Set([...picked.filter((v) => !listValues.includes(v)), ...listValues])];
            return <MultiSelect key={role} {...common} data={withNone(data)} value={picked} searchable clearable
                nothingFoundMessage={field.addable ? 'Not in the list - + New adds it' : undefined}
                onChange={(v) => set(v.includes(NONE) ? '' : v.join(', '))} />;
        }
        if (field.choices.length) {
            const data = value && !field.choices.includes(value) ? [value, ...field.choices] : field.choices;
            return <Select key={role} {...common} data={withNone(data)} value={value || null} onChange={set} searchable clearable
                nothingFoundMessage={field.addable ? 'Not in the list - + New adds it' : undefined} />;
        }
        if (field.suggestions?.length) {
            return <Autocomplete key={role} {...common} data={[...new Set(field.suggestions)]} value={value} onChange={set}
                placeholder="Pick from the list, or type" />;
        }
        return <TextInput key={role} {...common} value={value} onChange={(e) => set(e.currentTarget.value)} />;
    };

    const fits = [...profile.required, ...profile.optional].includes(FITS);
    const ownCard = (r: string) => (resistors && (r === RES_PINS || r === RES_VALUE)) || (junction && (r === J_PORTS || r === J_LINKS || r === J_DIODES))
        || r === FITS;
    const seriesList = (state.fields['connector.series']?.choices.length ? state.fields['connector.series'].choices
        : state.fields['connector.series']?.suggestions) || [];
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
            <AddOptionModal target={adding} onClose={() => setAdding(null)} add={addOption} done={optionAdded} />
            {required.length > 0 && (
                <Stack gap="xs">
                    <SectionTitle>What OMG needs</SectionTitle>
                    <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md" verticalSpacing="sm">{required.map((r) => fieldInput(r))}</SimpleGrid>
                </Stack>
            )}
            {fits && (
                <FitsCard value={values[FITS] || ''} series={seriesList} required={profile.required.includes(FITS)}
                    onRear={(state.on_rear_types || []).some((t) => t.toLowerCase() === componentType.toLowerCase())}
                    onChange={(text) => setValues((old) => ({ ...old, [FITS]: text }))} error={errors[FITS]}
                    disabled={!state.can_edit || !state.fields[FITS]?.exists || locked.includes(FITS)} />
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
                    series={{ values: (state.fields['connector.series']?.choices.length ? state.fields['connector.series'].choices
                        : state.fields['connector.series']?.suggestions) || [], list: state.fields['connector.series']?.list || 'Connector Series',
                        addable: !!state.fields['connector.series']?.addable && state.can_edit }}
                    newSeries={(then) => setAdding({ role: 'connector.series', list: state.fields['connector.series']?.list || 'Connector Series', then })}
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
    series: string;                         // Contact Series as written - a seal can list several, its own first
    series_keys?: string[];                 // OMG's comparison key of each
    thumbnail?: string;
    [key: string]: any;
}

interface CavityRow {
    cavities: string;
    series: string;
    sealing: string;
    max_od: string;
    blank: string;          // a chosen blank (part name), any series - '' = the series' own blank
    contact: string;        // the contact this range uses when several fit equally - '' = the starred / any
    seal: string;           // the same for its wire seals
    takes: string;          // 'pin' / 'socket' - the kind of contact the range takes ('' = its part number says, or any)
    problems?: string[];
}

// Where several related parts fit a range equally and nothing says which (OMG's part_choices)
interface PartChoice { kind: 'contact' | 'blank' | 'seal'; cavities: string[]; series: string;
    options: { pk: number; name: string; detail: string }[]; message: string }

interface CavityState {
    error: string | null;
    can_edit: boolean;
    part: { pk: number; name: string; ipn: string };
    map_template: string;
    map_template_exists: boolean;
    raw: string;
    rows: { cavities: string; series: string; solder: boolean; sealing: string; max_od: number | null; blank: string;
        contact?: string; seal?: string; takes?: string; problems: string[] }[];
    takes_default: string;                  // what a range takes when it doesn't say - a Deutsch P / S ('' = any)
    ways_by_number: number | null;          // the ways OMG's library reads from the part number (DT06-12SA: 12)
    preferred: string;                      // the connector's Preferred Parts (the stars)
    preferred_template_exists: boolean;
    choices: PartChoice[];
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
    sealing: r.sealing, max_od: r.max_od == null ? '' : String(r.max_od), blank: r.blank || '', contact: r.contact || '',
    // pins / sockets / either: every range says it - one not said yet starts with what the part number says
    seal: r.seal || '', takes: r.takes || (r.solder ? '' : data.takes_default || ''), problems: r.problems }));
const rowKey = (r: CavityRow) => [r.cavities, r.series, r.sealing, r.max_od, r.blank, r.contact, r.seal, r.takes].join('|');
// a contact's kind: its own Pin or Socket, else a Deutsch number (0460 / 1060 pin, 0462 / 1062 socket); '' unknown
const contactKind = (p: PartInfo) => {
    const own = String(p['contact.kind'] || '').trim().toLowerCase();
    if (own.startsWith('pin') || own === 'male') return 'pin';
    if (own.startsWith('socket') || own === 'female') return 'socket';
    const m = /^(?:04|10)6([02])-/.exec(String(p.name || ''));
    return m ? (m[1] === '0' ? 'pin' : 'socket') : '';
};
// a part name as OMG compares them (case, spaces and dashes ignored)
const nameKey = (v: string) => (v || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
const starsOf = (data: CavityState) => new Set((data.preferred || '').split(',').map((v) => nameKey(v)).filter(Boolean));

// How many cavities a range names - counted the way OMG does: 1-12 is 12, A-H is 8 (every letter - a housing that
// skips I or O is typed A-H, J-K), anything else one each
const cavityCount = (text: string) => text.split(',').map((t) => t.trim()).filter(Boolean).reduce((n, t) => {
    const m = t.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m && +m[1] <= +m[2]) return n + (+m[2] - +m[1] + 1);
    const l = t.match(/^([A-Za-z])\s*-\s*([A-Za-z])$/);
    if (l && l[1].toUpperCase() <= l[2].toUpperCase()) return n + l[2].toUpperCase().charCodeAt(0) - l[1].toUpperCase().charCodeAt(0) + 1;
    return n + 1;
}, 0);
const cavitiesWord = (n: number) => `${n} cavit${n === 1 ? 'y' : 'ies'}`;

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
    const [stars, setStars] = useState<Set<string>>(new Set());     // the connector's Preferred Parts (name keys)

    const apply = useCallback((data: CavityState) => {
        setState(data);
        setRows(rowsOf(data));
        setStars(starsOf(data));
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
        const had = starsOf(state);
        const starChanges = [...stars].filter((k) => !had.has(k)).length + [...had].filter((k) => !stars.has(k)).length;
        return rowChanges + relChanges + starChanges;
    }, [state, rows, related, stars]);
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
            // the starred parts by name - keeping any Preferred Parts not related here (typed in InvenTree)
            const names = Object.values(relatedParts).filter((p) => stars.has(nameKey(p.name)) || (p.ipn && stars.has(nameKey(p.ipn))))
                .map((p) => p.name);
            const others = (state.preferred || '').split(',').map((v) => v.trim()).filter((v) => v && stars.has(nameKey(v))
                && !Object.values(relatedParts).some((p) => nameKey(p.name) === nameKey(v) || (p.ipn && nameKey(p.ipn) === nameKey(v))));
            const response = await context.api.post(`${PLUGIN}/cavity-setup/${partId}/`, {
                rows: rows.map((r) => ({ cavities: r.cavities, series: r.series, sealing: r.sealing, max_od: r.max_od, blank: r.blank,
                    contact: r.contact, seal: r.sealing === 'individual' ? r.seal : '', takes: r.takes })),
                preferred: [...new Set([...names, ...others])],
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
    }, [state, related, rows, stars, relatedParts, context.api, partId, apply, onSaved]);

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
        return Object.values(relatedParts).filter((p) => related.has(p.pk)
            && (p.series_keys?.length ? p.series_keys : [`raw:${p.series}`]).some((k) => keys.has(k))
            && (p.component_type || '').toLowerCase() === type.toLowerCase());
    };
    const starred = (p: PartInfo) => stars.has(nameKey(p.name)) || (!!p.ipn && stars.has(nameKey(p.ipn)));
    const toggleStar = (p: PartInfo) => setStars((old) => {
        const next = new Set(old);
        if (starred(p)) { next.delete(nameKey(p.name)); if (p.ipn) next.delete(nameKey(p.ipn)); } else next.add(nameKey(p.name));
        return next;
    });
    const tokensOf = (text: string) => text.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean);
    const covers = (row: CavityRow, c: PartChoice) => c.cavities.some((t) => tokensOf(row.cavities).includes(String(t).toUpperCase()));
    // OMG's choices as of the last save, less the ones settled here since: exactly one of the tied parts starred,
    // or every range it covers picking its own
    const openChoices = (state.choices || []).filter((c) => {
        const stars = c.options.filter((o) => relatedParts[o.pk] && starred(relatedParts[o.pk])).length;
        const picked = rows.filter((r) => covers(r, c)).every((r) => !!r[c.kind]) && rows.some((r) => covers(r, c));
        return stars !== 1 && !picked;
    });
    const tiedPks = new Set(openChoices.flatMap((c) => c.options.map((o) => o.pk)));
    const needsPick = (row: CavityRow, kind: string) => openChoices.some((c) => c.kind === kind && covers(row, c));
    const pickData = (parts: PartInfo[], current: string) => {
        const data = [{ value: '', label: 'Any that fits (or the starred one)' },
            ...parts.map((p) => ({ value: p.name, label: `${p.name}${starred(p) ? ' ★' : ''}` }))];
        if (current && !data.some((d) => nameKey(d.value) === nameKey(current))) data.push({ value: current, label: `${current} (not related)` });
        return data.filter((d, i) => data.findIndex((x) => x.value === d.value) === i);
    };
    const unsaid = rows.filter((r) => !isSolder(r) && r.series.trim() && !r.takes);
    const preview = rows.filter((r) => r.cavities.trim() && r.series.trim())
        .map((r) => `${r.cavities.trim()}: ${[r.series.split(/[,|+]/).map((x) => x.trim()).filter(Boolean)
            .map((x) => (x.includes('/') ? `"${x}"` : x)).join(', '), r.sealing || 'none', ...(r.max_od.trim() ? [`maxod ${r.max_od.trim()}`] : []),
            ...(r.blank ? [`blank ${r.blank}`] : []), ...(r.contact ? [`contact ${r.contact}`] : []),
            ...(r.seal && r.sealing === 'individual' ? [`seal ${r.seal}`] : []),
            ...(r.takes ? [r.takes === 'pin' ? 'pins' : r.takes === 'socket' ? 'sockets' : 'either'] : [])].join(' / ')}`).join('; ');

    return (
        <Stack gap="lg">
            {!state.map_template_exists && <Alert color="red">No '{state.map_template}' parameter template in InvenTree yet -
                create it (OMG &gt; Component Settings &gt; Part parameters can) before saving.</Alert>}
            {openChoices.length > 0 && (
                <Alert color="yellow" icon={<IconAlertTriangle size={18} />} title="Needs setup - several parts fit equally">
                    <Stack gap={2}>
                        {openChoices.map((c) => (
                            <Text key={`${c.kind}-${c.cavities.join(',')}`} size="sm">
                                Cavities {c.cavities.join(', ')}: {c.options.length} {c.series} {c.kind}s - {c.options.map((o) => o.name).join(', ')}</Text>
                        ))}
                        <Text size="xs" c="dimmed">Star the one to use below (every range), or pick it for a range under its Optional - then save.</Text>
                    </Stack>
                </Alert>
            )}
            <Stack gap={6}>
                <SectionTitle right={<Text size="xs" c="dimmed">{state.cavities?.length || 0} cavities · Contact Count follows</Text>}>
                    Cavities<Help text="Every cavity this connector has, as ranges (1-12, A-D) or single cavities (A, B, C, E), with the contact series it takes and how it's sealed. OMG's pinout, blanks and Contact Count all come from it. A range that takes two contact sizes (HDP-16, HDP-20): the wire's size picks the contact; the first series gives the empty cavities' blank. Solder cups: series Solder - no contact, seal or blank." />
                </SectionTitle>
                <CavityStrip state={state} />
                {(() => {
                    const total = rows.reduce((n, r) => n + cavityCount(r.cavities), 0);
                    const ways = state.ways_by_number;
                    if (!total && !ways) return null;
                    const off = !!ways && total !== ways;
                    return (
                        <Text size="xs" c={off ? 'orange' : 'dimmed'} data-testid="cavity-total">
                            {off && <IconAlertTriangle size={12} style={{ verticalAlign: -2, marginRight: 4 }} />}
                            {cavitiesWord(total)} in {rows.length} range{rows.length === 1 ? '' : 's'}
                            {ways ? (off ? ` - its part number says ${ways} ways` : ` - the ${ways} ways its part number says`) : ''}
                        </Text>
                    );
                })()}
            </Stack>

            <Stack gap="xs">
                {rows.map((row, i) => {
                    const listed = splitSeries(row.series);
                    const takes = row.takes === 'either' ? '' : row.takes;
                    const contacts = relatedOfSeries(listed, 'Contact').filter((p) => !takes || [takes, ''].includes(contactKind(p)));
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
                                    description={row.cavities.trim() ? cavitiesWord(cavityCount(row.cavities)) : 'e.g. A-H, J-K (no I)'}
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
                                    {!isSolder(row) && (
                                        <Select size="xs" label="Takes" withAsterisk description="Pins, sockets or none - a housing with both says it per range"
                                            data={[{ value: 'pin', label: 'Pins' }, { value: 'socket', label: 'Sockets' },
                                                { value: 'either', label: 'None - either fits' }]}
                                            value={row.takes || null} placeholder="Pick one" allowDeselect={false} disabled={!state.can_edit}
                                            error={!row.takes && row.series.trim() ? 'Pick pins, sockets or none' : undefined}
                                            onChange={(v) => setRow(i, { takes: v || '' })} aria-label={`Range ${i + 1} takes`} />
                                    )}
                                    {!isSolder(row) && contacts.length > 1 && (
                                        <Select size="xs" label="Contact when several fit" description="Same size and plating - which one"
                                            data={pickData(contacts, row.contact)} value={row.contact} allowDeselect={false} searchable
                                            disabled={!state.can_edit} onChange={(v) => setRow(i, { contact: v || '' })}
                                            error={needsPick(row, 'contact') && !row.contact ? 'Pick one, or star it below' : undefined} />
                                    )}
                                    {!isSolder(row) && row.sealing === 'individual' && seals.length > 1 && (
                                        <Select size="xs" label="Seal when several fit" description="Overlapping wire ODs - which one"
                                            data={pickData(seals, row.seal)} value={row.seal} allowDeselect={false} searchable
                                            disabled={!state.can_edit} onChange={(v) => setRow(i, { seal: v || '' })}
                                            error={needsPick(row, 'seal') && !row.seal ? 'Pick one, or star it below' : undefined} />
                                    )}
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
                                        : (() => {
                                            const pick = blanks.length > 1 ? blanks.filter(starred) : blanks;
                                            return <Badge color={pick.length === 1 ? 'green' : 'orange'} variant="light"
                                                leftSection={pick.length === 1 ? <IconCheck size={12} /> : undefined}>
                                                {pick.length === 1 ? `blank ${pick[0].name}${blanks.length > 1 ? ' ★' : ''}`
                                                    : blanks.length ? `${blanks.length} blanks - pick or star one` : 'no blank'}</Badge>;
                                        })()}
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
                        onClick={() => setRows((old) => [...old, { cavities: '', series: '', sealing: 'none', max_od: '', blank: '', contact: '', seal: '', takes: state.takes_default || '' }])}>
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
                                            {p.component_type === 'Contact' && contactKind(p) ? `Contact - ${contactKind(p)}` : p.component_type}</Badge>
                                        {p['contact.min_gauge'] && <Text size="xs">{gaugeRange(p['contact.min_gauge'], p['contact.max_gauge'], state.awg_to_mm2 || {})}</Text>}
                                        {p['seal.min_od'] && <Text size="xs">OD {p['seal.min_od']}-{p['seal.max_od']} mm</Text>}
                                        {related.has(p.pk) && (
                                            <Tooltip label={starred(p) ? 'Preferred - click to unstar' : 'Star it: the one to use when several of a kind fit'}>
                                                <Anchor component="button" type="button" size="xs" ml="auto" fw={600} disabled={!state.can_edit}
                                                    c={starred(p) ? 'yellow.7' : tiedPks.has(p.pk) ? 'orange.7' : 'dimmed'}
                                                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); if (state.can_edit) toggleStar(p); }}
                                                    aria-pressed={starred(p)} aria-label={`Prefer ${p.name}`}>
                                                    {starred(p) ? '★ Preferred' : tiedPks.has(p.pk) ? '☆ Pick one' : '☆ Prefer'}</Anchor>
                                            </Tooltip>
                                        )}
                                    </Group>
                                )} />}
                    </Stack>
                );
            })}

            {unsaid.length > 0 && <Text size="xs" c="red">Pick pins, sockets or none for cavities {unsaid.map((r) => r.cavities || '?').join('; ')} before saving.</Text>}
            <SaveBar count={changes} saving={saving} disabled={!state.can_edit || !state.map_template_exists || unsaid.length > 0}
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
    fits?: { fits: string; series: string; side: string; ways: string; plugs_in?: boolean } | null;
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

    // A lock, boot, cap...: which connectors it fits (read only - it follows its Fits rows; a splice plug its own
    // Connector Series, Side and Ways)
    if (state.mode === 'accessory') {
        const list = state.connectors || [];
        const plugIn = !!state.fits?.plugs_in;
        return (
            <Stack gap="md">
                {templatesAlert}
                {plugIn
                    ? <Text size="sm">Plugs into connectors of Connector Series <b>{state.fits?.series || '?'}</b>, the other side to its
                        own <b>{state.fits?.side || '?'}</b>, {state.fits?.ways ? <b>{state.fits.ways} ways</b> : 'any number of ways'}
                        {' '}- <Anchor size="sm" component="button" onClick={() => goTab('details')}>change on Details</Anchor>.</Text>
                    : <Text size="sm">Fits: <b>{state.fits?.fits || 'no Fits rows yet'}</b>
                        {' '}- <Anchor size="sm" component="button" onClick={() => goTab('details')}>change on Details</Anchor>.</Text>}
                {list.length === 0
                    ? <Alert color="yellow">No connector in InvenTree matches yet - check its {plugIn ? 'Connector Series, Side and Ways'
                        : 'Fits rows'}, and the connectors' own Connector Series / Side / Contact Count / Rear.</Alert>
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

    // + New on a field: the option added to InvenTree's list, every field on that list offered it
    const addOption = useCallback(async (role: string, value: string, force: boolean) =>
        (await context.api.post(`${PLUGIN}/list-option/`, { role, value, force })).data as OptionAnswer, [context]);
    const listChanged = useCallback((list: string, listValues: string[]) => setState((s) => s && ({
        ...s, fields: Object.fromEntries(Object.entries(s.fields).map(([r, f]) => [r, f.list === list
            ? { ...f, choices: f.choices.length ? listValues : f.choices, suggestions: listValues } : f])),
    })), []);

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
    const unusedFor = useCallback((prof: Profile | null) => {
        if (!state || !state.fields || !prof) return [] as string[];
        const uses = new Set(['part.component_type', ...prof.required, ...prof.optional, ...(prof.own_pins ?? [])]);
        const locked = new Set(state.design?.roles ?? []);
        return Object.entries(state.fields)
            .filter(([role, field]) => !uses.has(role) && !locked.has(role) && field.exists && (field.value ?? '') !== '')
            .map(([role]) => role);
    }, [state]);
    const unused = useMemo(() => unusedFor(profile), [unusedFor, profile]);
    // a new Component Type picked: asked first (it changes what OMG reads), then saved and Details shown
    const [typeAsk, setTypeAsk] = useState<string | null>(null);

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

    const save = useCallback(async (typeNow?: string) => {
        if (!state) return;
        setSaving(true);
        const ctype = typeNow ?? componentType;
        const prof = (ctype && state.profiles?.[ctype]) || null;
        const payload: Record<string, string> = {};
        if (prof) {
            for (const role of [...prof.required, ...prof.optional]) payload[role] = values[role] ?? '';
            for (const role of prof.own_pins ?? []) payload[role] = ownOn ? (values[role] ?? '') : '';   // off: cleared
            for (const role of unusedFor(prof)) payload[role] = '';      // not this type's - taken off
        }
        try {
            apply((await context.api.post(`${PLUGIN}/part-setup/${partId}/`, { component_type: ctype, values: payload }, LONG)).data);
            notifications.show({ color: 'green', title: TITLE, message: 'Saved.' });
            setRecheck((n) => n + 1);                  // the data check badge follows what was just saved
        } catch (error: any) {
            setErrors(error?.response?.data?.errors || {});
            notifications.show({ color: 'red', title: TITLE, message: apiError(error, 'Save failed.') });
        } finally {
            setSaving(false);
        }
    }, [state, values, componentType, context.api, partId, apply, ownOn, unusedFor]);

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

    const askUnused = typeAsk ? unusedFor(state.profiles?.[typeAsk] || null) : [];
    const typeModal = (
        <Modal opened={!!typeAsk} onClose={() => setTypeAsk(null)} centered size="md"
            title={<Text fw={600}>Change it to {typeAsk}?</Text>}>
            <Stack gap="sm">
                <Text size="sm">This part is a <b>{savedType}</b>. Making it a <b>{typeAsk}</b> changes what OMG reads from
                    it - it's saved now, then Details shows what a {typeAsk} needs.</Text>
                {askUnused.length > 0 && (
                    <Text size="sm" c="orange.8">A {typeAsk} doesn't use these, so they're taken off: {askUnused.map((r) =>
                        `${state.fields[r]?.template || r} (${state.fields[r]?.value})`).join(', ')}.</Text>
                )}
                {detailChanges > 0 && <Text size="xs" c="dimmed">Your other changes on Details are saved with it.</Text>}
                <Group justify="flex-end">
                    <Button variant="default" onClick={() => setTypeAsk(null)} disabled={saving}>Keep it a {savedType}</Button>
                    <Button color="orange" loading={saving} onClick={async () => {
                        const next = typeAsk as string;
                        setComponentType(next);
                        await save(next);
                        setTypeAsk(null);
                        setTab('details');
                    }}>Change and save</Button>
                </Group>
            </Stack>
        </Modal>
    );

    return (
        <Stack gap="md">
            {typeModal}
            <CorsaReviewBox context={context} partId={partId} onApplied={reloadQuiet} />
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
                                onChange={(v) => {
                                    const next = v ?? '';
                                    if (state.profile && next && next !== state.profile) setTypeAsk(next);   // a change: ask
                                    else { setComponentType(next); setTab('details'); }      // first pick: fill it in
                                }}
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
                            ownOn={ownOn} setOwnPins={setOwnPins} goTab={goTab} onProblems={setDetailProblems}
                            addOption={addOption} listChanged={listChanged} />
                        <SaveBar count={detailChanges} saving={saving} disabled={!state.can_edit || !componentType || detailProblems > 0}
                            onSave={() => save()} onDiscard={() => apply(state)} />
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
