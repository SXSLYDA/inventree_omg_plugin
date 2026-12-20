import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Accordion, ActionIcon, Alert, Anchor, Badge, Button, Checkbox, Group, Loader, SegmentedControl, Stack, Switch, Table, Tabs, Text, Tooltip } from '@mantine/core';
import { IconInfoCircle, IconRefresh } from '@tabler/icons-react';

import { checkPluginVersion, type InvenTreePluginContext } from '@inventreedb/ui';

/**
 * "OMG Parts" dashboard item - tabs:
 *   Pending      parts picked from Mouser in OMG, not in InvenTree yet (pending_parts.py)
 *   Needs setup  OMG's Part Data Check: parts OMG uses that are missing
 *                what it needs (read from OMG; OMG re-checks in the background)
 *   Not in OMG   parts changed here that OMG hasn't heard about yet - it couldn't be
 *                reached (omg_refresh.py); retried every few minutes, or now
 *
 * Pending:
 * Parts picked from Mouser inside OMG that aren't in InvenTree yet. Tick
 * and import: an exact match already in InvenTree is just linked; anything
 * else is created from Mouser (manufacturer part, Mouser supplier part,
 * prices, OMG's parameters) in the PENDING category - then moved by hand
 * to its own category (the list under the table). InvenTree's own Import
 * from Supplier wizard isn't affected.
 */

interface PartRow { pk: number; name: string; description: string; category: string; }
interface Use { harness: string; what: string; }
interface Pending {
    id: number; kind: string; mpn: string; spn: string; manufacturer: string; description: string; url: string;
    used_by: Use[]; matches: PartRow[];
}
interface State {
    error: string | null;
    items: Pending[];
    category: { pk: number; name: string } | null;
    in_category: PartRow[];
    mouser_key_set: boolean;
}
interface Result { id: number; mpn: string; status: string; part: PartRow | null; message: string; }

const URL = '/plugin/omg-harness-import/pending-parts/';

// A part link that opens INSIDE InvenTree (its router - no page reload, so no
// login check on every click) on its OMG Setup panel - on the Cavities tab
// for cavity problems. Ctrl / middle-click still opens a new tab.
function PartLink({ context, pk, name, panel = 'omg-part-setup' }:
    { context: InvenTreePluginContext; pk: number; name: string; panel?: string }) {
    const path = `/part/${pk}/${panel}`;
    return (
        <Anchor size="sm" href={`/web${path}`} onClick={(e: React.MouseEvent) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            context.navigate(path);
        }}>{name}</Anchor>
    );
}

// Data-check problems that are fixed on OMG Setup's Cavities tab
const CAVITY_CHECKS = new Set(['cavity_map', 'count', 'series', 'related']);
const CAVITIES_TAB = 'omg-part-setup?tab=cavities';

// The longer explanations live behind an (i) instead of in the widget
function Help({ text }: { text: string }) {
    return (
        <Tooltip multiline w={320} withArrow label={text}>
            <IconInfoCircle size={14} style={{ color: 'var(--mantine-color-gray-5)', flexShrink: 0 }} />
        </Tooltip>
    );
}
// These calls reach OMG (and an import reaches Mouser per part) - far longer
// than the 5s default of InvenTree's API client ("timeout of 5000ms exceeded").
const READ_TIMEOUT_MS = 60000;
const WRITE_TIMEOUT_MS = 600000;
const STATUS_COLOUR: Record<string, string> = { created: 'green', linked: 'blue', ambiguous: 'orange', failed: 'red' };

function apiError(err: any, fallback: string) {
    return err?.response?.data?.detail || err?.message || fallback;
}

function usesText(uses: Use[]) {
    const shown = uses.slice(0, 3).map((u) => `${u.harness} - ${u.what}`).join('; ');
    return uses.length > 3 ? `${shown} and ${uses.length - 3} more` : shown;
}

function PendingPartsItem({ context, onCount }: { context: InvenTreePluginContext; onCount: (n: number) => void }) {
    const [state, setState] = useState<State | null>(null);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [picked, setPicked] = useState<Set<number>>(new Set());
    const [importing, setImporting] = useState(false);
    const [results, setResults] = useState<Result[] | null>(null);
    const [reportErrors, setReportErrors] = useState<string[]>([]);

    const load = useCallback(async () => {
        setLoading(true);
        setLoadError(null);
        try {
            const response = await context.api.get(URL, { timeout: READ_TIMEOUT_MS });
            setState(response.data);
            onCount((response.data.items || []).length);
            setPicked(new Set());
        } catch (err) {
            setLoadError(apiError(err, "Couldn't load OMG's pending parts."));
        } finally {
            setLoading(false);
        }
    }, [context.api, onCount]);

    useEffect(() => { load(); }, [load]);

    const toggle = (id: number) => setPicked((old) => {
        const next = new Set(old);
        next.has(id) ? next.delete(id) : next.add(id);
        return next;
    });

    const runImport = async () => {
        setImporting(true);
        setResults(null);
        setReportErrors([]);
        try {
            const response = await context.api.post(URL, { ids: [...picked] }, { timeout: WRITE_TIMEOUT_MS });
            setResults(response.data.results || []);
            setReportErrors(response.data.report_errors || []);
            setState(response.data.state);
            onCount((response.data.state?.items || []).length);
            setPicked(new Set());
        } catch (err) {
            setReportErrors([apiError(err, 'The import failed.')]);
        } finally {
            setImporting(false);
        }
    };

    if (loading) return <Group gap="xs"><Loader size="sm" /><Text size="sm">Asking OMG for pending parts...</Text></Group>;
    if (loadError) return <Alert color="red">{loadError}</Alert>;
    if (!state) return null;

    const items = state.items || [];
    const allPicked = items.length > 0 && picked.size === items.length;
    const partLink = (p: PartRow, panel?: string) => <PartLink context={context} pk={p.pk} name={p.name} panel={panel} />;

    return (
        <Stack gap="xs">
            {state.error && <Alert color="red">{state.error}</Alert>}
            {!state.mouser_key_set && (
                <Alert color="yellow" p="xs"><Text size="xs">No Mouser API key in the plugin settings - parts are created
                    from what OMG stored when they were picked (prices may be out of date).</Text></Alert>
            )}

            {items.length === 0
                ? <Text size="sm" c="dimmed">Nothing pending - everything OMG uses is in InvenTree.</Text>
                : (
                    <div style={{ maxHeight: 320, overflowY: 'auto' }}>
                        <Table striped withTableBorder verticalSpacing={4}>
                            <Table.Thead>
                                <Table.Tr>
                                    <Table.Th w={30}>
                                        <Checkbox size="xs" checked={allPicked}
                                            indeterminate={picked.size > 0 && !allPicked}
                                            onChange={() => setPicked(allPicked ? new Set() : new Set(items.map((i) => i.id)))} />
                                    </Table.Th>
                                    <Table.Th>Part</Table.Th>
                                    <Table.Th>Used on</Table.Th>
                                    <Table.Th>In InvenTree</Table.Th>
                                </Table.Tr>
                            </Table.Thead>
                            <Table.Tbody>
                                {items.map((i) => (
                                    <Table.Tr key={i.id}>
                                        <Table.Td><Checkbox size="xs" checked={picked.has(i.id)} onChange={() => toggle(i.id)} /></Table.Td>
                                        <Table.Td>
                                            <Group gap={6}>
                                                <Text size="sm" fw={600}>{i.mpn}</Text>
                                                <Badge size="xs" variant="light">{i.kind}</Badge>
                                            </Group>
                                            <Text size="xs" c="dimmed">
                                                {[i.manufacturer, i.description].filter(Boolean).join(' - ')}
                                                {i.url && <> · <Anchor size="xs" href={i.url} target="_blank">Mouser{i.spn ? ` ${i.spn}` : ''}</Anchor></>}
                                            </Text>
                                        </Table.Td>
                                        <Table.Td><Text size="xs">{usesText(i.used_by)}</Text></Table.Td>
                                        <Table.Td>
                                            {i.matches.length === 0 && <Badge size="xs" variant="light" color="green">New - will be created</Badge>}
                                            {i.matches.length === 1 && <Group gap={4} wrap="nowrap"><Badge size="xs" variant="light" color="blue">Link</Badge>{partLink(i.matches[0])}</Group>}
                                            {i.matches.length > 1 && <Badge size="xs" variant="light" color="orange">{i.matches.length} match - choose on the harness</Badge>}
                                        </Table.Td>
                                    </Table.Tr>
                                ))}
                            </Table.Tbody>
                        </Table>
                    </div>
                )}

            <Group gap="xs">
                <Button size="xs" onClick={runImport} loading={importing} disabled={!picked.size}>
                    Import {picked.size || ''} {picked.size === 1 ? 'part' : 'parts'}
                </Button>
                <Tooltip label="Refresh"><ActionIcon variant="subtle" onClick={load} disabled={importing}><IconRefresh size={16} /></ActionIcon></Tooltip>
                <Text size="xs" c="dimmed">Into <b>{state.category ? state.category.name : 'OMG Pending Parts'}</b></Text>
                <Help text="New parts go into this category - move each to its own category afterwards. A part already in InvenTree (same name, MPN or Mouser number) is linked instead of created." />
            </Group>

            {results && (
                <Stack gap={2}>
                    {results.map((r) => (
                        <Group key={r.id} gap={6} wrap="nowrap" align="flex-start">
                            <Badge size="xs" color={STATUS_COLOUR[r.status] || 'gray'}>{r.status}</Badge>
                            <Text size="xs">{r.part ? partLink(r.part) : r.mpn}{r.message ? ` - ${r.message}` : ''}</Text>
                        </Group>
                    ))}
                </Stack>
            )}
            {reportErrors.length > 0 && (
                <Alert color="orange" title="OMG wasn't told about everything">
                    {reportErrors.map((e) => <Text key={e} size="xs">{e}</Text>)}
                    <Text size="xs">Check the InvenTree Webhook Token setting; the next harness sync links them anyway.</Text>
                </Alert>
            )}

            {state.in_category.length > 0 && (
                <Stack gap={2}>
                    <Text size="xs" fw={600}>Still in {state.category?.name} - move to their own category:</Text>
                    <Text size="xs">
                        {state.in_category.map((p, n) => <span key={p.pk}>{n > 0 && ', '}{partLink(p, 'details')}</span>)}
                    </Text>
                </Stack>
            )}
        </Stack>
    );
}

// ==================== Needs setup (OMG's Part Data Check) ====================

interface CheckIssue { part: number; name: string; message: string; used_by: Use[]; used_count: number; }
interface Check { key: string; title: string; issues: CheckIssue[]; }
interface Stored {
    report: { checks: Check[]; parts_checked: number; missing_templates: string[] } | null;
    checked_at: string | null;
    running: boolean;
    error: string;
}

const CHECK_URL = '/plugin/omg-harness-import/data-check/';
const POLL_MS = 3000;

function NeedsSetup({ context, onCount }: { context: InvenTreePluginContext; onCount: (n: number) => void }) {
    const [stored, setStored] = useState<Stored | null>(null);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async (refresh = false) => {
        try {
            const response = await context.api.get(CHECK_URL, { params: refresh ? { refresh: 1 } : {},
                                                                timeout: READ_TIMEOUT_MS });
            setStored(response.data);
            setError(null);
            const checks = response.data.report?.checks || [];
            onCount(checks.reduce((n: number, c: Check) => n + c.issues.length, 0));
        } catch (err) {
            setError(apiError(err, "Couldn't read OMG's part data check."));
        }
    }, [context.api, onCount]);

    useEffect(() => { load(); }, [load]);
    // OMG checks in the background - poll until it's done
    useEffect(() => {
        if (!stored?.running) return;
        const timer = setTimeout(() => load(), POLL_MS);
        return () => clearTimeout(timer);
    }, [stored, load]);

    if (error) return <Alert color="red">{error}</Alert>;
    if (!stored) return <Group gap="xs"><Loader size="sm" /><Text size="sm">Reading OMG's data check...</Text></Group>;

    const report = stored.report;
    const checks = (report?.checks || []).filter((c) => c.issues.length);
    const total = checks.reduce((n, c) => n + c.issues.length, 0);
    const partLink = (i: CheckIssue, key: string) => (
        <PartLink context={context} pk={i.part} name={i.name} panel={CAVITY_CHECKS.has(key) ? CAVITIES_TAB : 'omg-part-setup'} />
    );

    return (
        <Stack gap="xs">
            <Group justify="space-between" wrap="nowrap">
                <Group gap={6} wrap="nowrap">
                    <Text size="xs" c="dimmed">
                        {stored.running ? 'OMG is checking every part...'
                            : stored.checked_at ? `Checked ${new Date(stored.checked_at).toLocaleString()}` : 'Not checked yet.'}
                        {report && !stored.running && ` · ${report.parts_checked} parts · ${total} to fix`}
                    </Text>
                    <Help text="Parts OMG uses that are missing something it needs. Click a part to open its OMG Setup panel (on the right tab), fix it, then check again. Parts used on a harness are listed first." />
                </Group>
                <Button size="xs" variant="light" onClick={() => load(true)} loading={stored.running}>Check again</Button>
            </Group>
            {stored.error && !stored.running && <Alert color="red">The last check failed: {stored.error}</Alert>}
            {report && report.missing_templates.length > 0 && (
                <Alert color="yellow">No InvenTree template yet for {report.missing_templates.join(', ')} - OMG's InvenTree
                    Settings page (Part Parameters) can create them.</Alert>
            )}
            {report && total === 0 && !stored.running && <Badge color="green" variant="light">Every part OMG uses is set up</Badge>}
            <div style={{ maxHeight: 360, overflowY: 'auto' }}>
                <Accordion multiple variant="contained" chevronPosition="left" defaultValue={checks.map((c) => c.key)}
                    styles={{ control: { minHeight: 0 }, label: { paddingBlock: 6 }, content: { padding: 0 } }}>
                    {checks.map((c) => (
                        <Accordion.Item key={c.key} value={c.key}>
                            <Accordion.Control py={4}>
                                <Group gap={6}><Text size="sm" fw={600}>{c.title}</Text><Badge size="xs" color="orange">{c.issues.length}</Badge></Group>
                            </Accordion.Control>
                            <Accordion.Panel>
                            <Table verticalSpacing={2}>
                                <Table.Tbody>
                                    {c.issues.map((i) => (
                                        <Table.Tr key={`${c.key}-${i.part}-${i.message}`}>
                                            <Table.Td w="28%">{partLink(i, c.key)}</Table.Td>
                                            <Table.Td><Text size="xs">{i.message}</Text></Table.Td>
                                            <Table.Td w="34%">
                                                <Text size="xs" c={i.used_count ? undefined : 'dimmed'}>
                                                    {i.used_count ? usesText(i.used_by) + (i.used_count > i.used_by.length
                                                        ? ` (${i.used_count} uses)` : '') : 'Not used on a harness'}
                                                </Text>
                                            </Table.Td>
                                        </Table.Tr>
                                    ))}
                                </Table.Tbody>
                            </Table>
                            </Accordion.Panel>
                        </Accordion.Item>
                    ))}
                </Accordion>
            </div>
        </Stack>
    );
}

// ==================== Auto-fill (bulk_fill.py) ====================

interface FillItem {
    part: { pk: number; name: string; description: string; category: string };
    component_type: string;
    type_known: boolean;
    values: Record<string, string>;
}
interface FillPreview {
    error: string | null;
    items: FillItem[];
    labels: Record<string, string>;
    missing_templates: string[];
    refused: { template: string; allowed: string[]; values: Record<string, string[]> }[];
    parts_checked: number;
}
interface FillError { name: string; role: string; message: string }

// "Component Type: Invalid choice for parameter value - 58 parts: W4P, W4S, ..."
function groupErrors(errors: FillError[], labels: Record<string, string>) {
    const groups: Record<string, string[]> = {};
    errors.forEach((e) => (groups[`${(labels[e.role] || e.role).split(/ \(| - /)[0]}: ${e.message}`] ||= []).push(e.name));
    return Object.entries(groups).sort((a, b) => b[1].length - a[1].length);
}

const FILL_URL = '/plugin/omg-harness-import/bulk-fill/';

function AutoFill({ context, onFilled }: { context: InvenTreePluginContext; onFilled?: () => void }) {
    const [preview, setPreview] = useState<FillPreview | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [picked, setPicked] = useState<Set<number>>(new Set());
    const [applying, setApplying] = useState(false);
    const [result, setResult] = useState<{ written: number; parts: number; errors: FillError[] } | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const response = await context.api.get(FILL_URL, { timeout: READ_TIMEOUT_MS });
            if (response.data.error) throw new Error(response.data.error);
            setPreview(response.data);
            setPicked(new Set((response.data.items || []).map((i: FillItem) => i.part.pk)));
        } catch (err) {
            setError(apiError(err, "Couldn't work out the values."));
        } finally {
            setLoading(false);
        }
    }, [context.api]);

    const items = preview?.items || [];
    const byType = items.reduce<Record<string, FillItem[]>>((acc, i) => {
        (acc[i.component_type] ||= []).push(i);
        return acc;
    }, {});
    const toggle = (pk: number) => setPicked((old) => {
        const next = new Set(old);
        next.has(pk) ? next.delete(pk) : next.add(pk);
        return next;
    });
    const setGroup = (group: FillItem[], on: boolean) => setPicked((old) => {
        const next = new Set(old);
        group.forEach((i) => (on ? next.add(i.part.pk) : next.delete(i.part.pk)));
        return next;
    });

    const runApply = async () => {
        setApplying(true);
        setResult(null);
        try {
            const chosen = items.filter((i) => picked.has(i.part.pk)).map((i) => ({ part: i.part.pk, values: i.values }));
            const response = await context.api.post(FILL_URL, { items: chosen }, { timeout: WRITE_TIMEOUT_MS });
            setResult(response.data);
            onFilled?.();          // step 2 (relate) goes by what was just filled
            await load();
        } catch (err) {
            setError(apiError(err, 'Filling the parameters failed.'));
        } finally {
            setApplying(false);
        }
    };

    if (!preview) {
        return (
            <Stack gap="xs">
                <Group gap={6} wrap="nowrap">
                    <Text size="sm">Fill in blank OMG parameters from each part's description and category.</Text>
                    <Help text={'"Recept., DT, 8 way" = Connector, DT, 8 cavities, Receptacle; "Wire TXL 16AWG ... Black" = Wire, 16 AWG / 1.5 mm², TXL, Black. Only parameters a part doesn\'t have yet - you see everything before it\'s written, and nothing already set is changed.'} />
                </Group>
                {error && <Alert color="red">{error}</Alert>}
                <Group><Button size="xs" onClick={load} loading={loading}>Work out values</Button></Group>
            </Stack>
        );
    }

    return (
        <Stack gap="xs">
            <Group justify="space-between">
                <Group gap={6} wrap="nowrap">
                    <Text size="xs" c="dimmed">{items.length} of {preview.parts_checked} parts have something to fill - untick anything wrong.</Text>
                    <Help text="A blank is flagged by OMG's data check; a wrong value isn't - so check before filling." />
                </Group>
                <Tooltip label="Work out again"><ActionIcon variant="subtle" onClick={load} loading={loading}><IconRefresh size={16} /></ActionIcon></Tooltip>
            </Group>
            {error && <Alert color="red">{error}</Alert>}
            {result && (
                <Alert color={result.errors.length ? 'orange' : 'green'} p="xs" withCloseButton onClose={() => setResult(null)}>
                    <Text size="xs" fw={600}>
                        {result.written} values set on {result.parts} parts
                        {result.errors.length > 0 && ` - ${result.errors.length} refused`}.
                    </Text>
                    <div style={{ maxHeight: 110, overflowY: 'auto' }}>
                        {groupErrors(result.errors, preview.labels).map(([what, names]) => (
                            <Text key={what} size="xs">
                                {what} - {names.length} {names.length === 1 ? 'part' : 'parts'}: {names.slice(0, 8).join(', ')}
                                {names.length > 8 && ` and ${names.length - 8} more`}
                            </Text>
                        ))}
                    </div>
                    {result.errors.length === 0 && (
                        <Text size="xs">Next: OMG's Component Settings - Data quality - Selection Lists - "Fill lists from parts",
                            then check each list and turn it on.</Text>
                    )}
                </Alert>
            )}
            {(preview.refused || []).map((r) => {
                const count = Object.values(r.values).reduce((n, names) => n + names.length, 0);
                return (
                    <Alert key={r.template} color="red" p="xs">
                        <Text size="xs" fw={600}>
                            InvenTree's {r.template} template won't accept {Object.keys(r.values).join(', ')}
                            {' '}({count} {count === 1 ? 'part' : 'parts'}) - it only allows {r.allowed.join(', ')}.
                        </Text>
                        <Text size="xs">
                            Those values would be refused. In OMG: Component Settings - Data quality - Selection Lists - "Set up lists"
                            (it turns OMG's own lists on, which replaces the old choices), then "Work out again" here.
                        </Text>
                    </Alert>
                );
            })}
            {preview.missing_templates.length > 0 && (
                <Alert color="yellow">No InvenTree template yet for {preview.missing_templates.join(', ')} - those
                    values will be skipped (OMG's Component Settings page, Part parameters, can create the templates).</Alert>
            )}
            <div>
                <Stack gap="sm">
                    {Object.entries(byType).sort((a, b) => b[1].length - a[1].length).map(([ctype, group]) => {
                        const all = group.every((i) => picked.has(i.part.pk));
                        return (
                            <Stack key={ctype} gap={2}>
                                <Group gap={6}>
                                    <Checkbox size="xs" checked={all} indeterminate={!all && group.some((i) => picked.has(i.part.pk))}
                                        onChange={() => setGroup(group, !all)} />
                                    <Text size="sm" fw={600}>{ctype}</Text>
                                    <Badge size="xs" variant="light">{group.length}</Badge>
                                </Group>
                                <Table withTableBorder verticalSpacing={2}>
                                    <Table.Tbody>
                                        {group.map((i) => (
                                            <Table.Tr key={i.part.pk}>
                                                <Table.Td w={30}><Checkbox size="xs" checked={picked.has(i.part.pk)} onChange={() => toggle(i.part.pk)} /></Table.Td>
                                                <Table.Td w="30%">
                                                    <PartLink context={context} pk={i.part.pk} name={i.part.name} />
                                                    <Text size="xs" c="dimmed" lineClamp={2}>{i.part.description}</Text>
                                                </Table.Td>
                                                <Table.Td>
                                                    <Group gap={4}>
                                                        {Object.entries(i.values).map(([role, value]) => (
                                                            <Badge key={role} size="xs" variant={role === 'part.component_type' ? 'filled' : 'light'}
                                                                style={{ textTransform: 'none' }}>
                                                                {(preview.labels[role] || role).split(/ \(| - /)[0]}: {value}
                                                            </Badge>
                                                        ))}
                                                    </Group>
                                                </Table.Td>
                                            </Table.Tr>
                                        ))}
                                    </Table.Tbody>
                                </Table>
                            </Stack>
                        );
                    })}
                </Stack>
            </div>
            <Group style={STICKY_BAR}>
                <Button size="xs" onClick={runApply} loading={applying} disabled={!picked.size}>
                    Fill {picked.size} {picked.size === 1 ? 'part' : 'parts'}
                </Button>
            </Group>
        </Stack>
    );
}

const RELATE_URL = '/plugin/omg-harness-import/relate-series/';

interface RelatePart { pk: number; name: string; component_type: string; kind: string; unsure: boolean; }
interface RelateItem {
    part: { pk: number; name: string; description: string };
    series: string[];
    takes: string;
    add: RelatePart[];
    wrong: { pk: number; name: string }[];
}
interface Dismissed { id: number; part: { pk: number; name: string }; other: { pk: number; name: string } | null; value: string; }
interface RecentLink { id: number; part: { pk: number; name: string }; other: { pk: number; name: string }; why: string; at: string; linked: boolean }
interface RelatePreview {
    items: RelateItem[]; connectors_checked: number; skipped: string[]; ignored: Dismissed[];
    recent?: RecentLink[]; auto?: boolean;
}

// What auto-linking made lately - each can be removed (and is Not a match from then on)
function RecentLinks({ context, rows, onChange }: { context: InvenTreePluginContext; rows: RecentLink[]; onChange: () => void }) {
    const [busy, setBusy] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    if (!rows.length) return null;
    const remove = async (r: RecentLink) => {
        setBusy(r.id);
        setError(null);
        try {
            await context.api.post(DISMISSED_URL, { unlink: [{ part: r.part.pk, other: r.other.pk }] }, { timeout: WRITE_TIMEOUT_MS });
            onChange();
        } catch (err) {
            setError(apiError(err, "Couldn't remove the link."));
        } finally {
            setBusy(null);
        }
    };
    return (
        <Accordion variant="contained" chevronPosition="left">
            <Accordion.Item value="recent">
                <Accordion.Control py={2}><Text size="xs" c="dimmed">Recently linked by auto-linking ({rows.filter((r) => r.linked).length})</Text></Accordion.Control>
                <Accordion.Panel>
                    {error && <Alert color="red" p="xs">{error}</Alert>}
                    <Table verticalSpacing={2}>
                        <Table.Tbody>
                            {rows.map((r) => (
                                <Table.Tr key={r.id}>
                                    <Table.Td><Text size="xs">{r.part.name}</Text></Table.Td>
                                    <Table.Td><Text size="xs">{r.other.name}{r.why && <Text span size="xs" c="dimmed"> ({r.why})</Text>}</Text></Table.Td>
                                    <Table.Td w={110}><Text size="xs" c="dimmed">{new Date(r.at).toLocaleDateString()}</Text></Table.Td>
                                    <Table.Td w={120}>{r.linked
                                        ? <Tooltip label="Remove the link - it won't be made again (Not a match)">
                                            <Button size="compact-xs" variant="subtle" color="red" loading={busy === r.id} onClick={() => remove(r)}>Not a match</Button>
                                        </Tooltip>
                                        : <Text size="xs" c="dimmed">removed</Text>}</Table.Td>
                                </Table.Tr>
                            ))}
                        </Table.Tbody>
                    </Table>
                </Accordion.Panel>
            </Accordion.Item>
        </Accordion>
    );
}
const DISMISSED_URL = '/plugin/omg-harness-import/dismissed/';
const LINKS_STATUS_URL = '/plugin/omg-harness-import/links-status/';
const BATCHES_URL = '/plugin/omg-harness-import/link-batches/';

interface LinksStatus {
    ready: boolean; error: string | null;
    omg: { full_copy_at: string | null; problems: string[]; not_a_match: number } | null;
    outbox: { waiting: number; stuck: number; oldest: string | null };
}
interface LinkBatch { batch: string; at: string; auto: boolean; by: string; links: number; linked: number; undone: string | null; parts: string[] }

// Whether OMG and the plugin are in step: OMG new enough, its copy of the parts, and what's waiting here to reach it
function LinksStatusLine({ context, refreshKey }: { context: InvenTreePluginContext; refreshKey: number }) {
    const [st, setSt] = useState<LinksStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        context.api.get(LINKS_STATUS_URL, { timeout: READ_TIMEOUT_MS })
            .then((r) => { setSt(r.data); setError(null); })
            .catch((err) => setError(apiError(err, "Couldn't ask OMG how it's doing.")));
    }, [context.api, refreshKey]);
    if (error) return <Alert color="red" p="xs"><Text size="xs">{error}</Text></Alert>;
    if (!st) return null;
    const warn = [
        ...(st.error ? [st.error] : []),
        ...(st.omg?.problems || []),
        ...(st.outbox.waiting ? [`${st.outbox.waiting} change(s) waiting to reach OMG${st.outbox.oldest ? ` since ${new Date(st.outbox.oldest).toLocaleString()}` : ''} - sent every 5 minutes.`] : []),
        ...(st.outbox.stuck ? [`${st.outbox.stuck} change(s) OMG keeps turning down - see Django admin > Waiting for OMG.`] : []),
    ];
    if (warn.length) {
        return <Alert color="orange" p="xs">{warn.map((w) => <Text key={w} size="xs">{w}</Text>)}</Alert>;
    }
    return (
        <Text size="xs" c="dimmed">
            OMG is in step{st.omg?.full_copy_at ? ` - its copy of the parts from ${new Date(st.omg.full_copy_at).toLocaleString()}` : ''} · nothing waiting to reach it.
        </Text>
    );
}

// The latest Relate presses and auto-link runs - each can be undone (its links taken off, offered again)
function LinkBatches({ context, refreshKey, onChange }: { context: InvenTreePluginContext; refreshKey: number; onChange: () => void }) {
    const [rows, setRows] = useState<LinkBatch[]>([]);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        context.api.get(BATCHES_URL, { timeout: READ_TIMEOUT_MS })
            .then((r) => setRows(r.data.batches || []))
            .catch(() => setRows([]));
    }, [context.api, refreshKey]);
    if (!rows.length) return null;
    const undo = async (b: LinkBatch) => {
        setBusy(b.batch);
        setError(null);
        try {
            await context.api.post(BATCHES_URL, { undo: b.batch }, { timeout: WRITE_TIMEOUT_MS });
            onChange();
        } catch (err) {
            setError(apiError(err, "Couldn't undo it."));
        } finally {
            setBusy(null);
        }
    };
    return (
        <Accordion variant="contained" chevronPosition="left">
            <Accordion.Item value="batches">
                <Accordion.Control py={2}><Text size="xs" c="dimmed">Relate presses and auto-link runs ({rows.length})</Text></Accordion.Control>
                <Accordion.Panel>
                    {error && <Alert color="red" p="xs">{error}</Alert>}
                    <Table verticalSpacing={2}>
                        <Table.Tbody>
                            {rows.map((b) => (
                                <Table.Tr key={b.batch}>
                                    <Table.Td w={150}><Text size="xs" c="dimmed">{new Date(b.at).toLocaleString()}</Text></Table.Td>
                                    <Table.Td><Text size="xs">{b.auto ? 'Auto-linked' : `Relate${b.by ? ` (${b.by})` : ''}`} - {b.links} link{b.links === 1 ? '' : 's'}{b.linked !== b.links ? ` (${b.linked} still there)` : ''}</Text>
                                        <Text size="xs" c="dimmed">{b.parts.join(', ')}{b.parts.length >= 5 ? '...' : ''}</Text></Table.Td>
                                    <Table.Td w={90}>{b.undone
                                        ? <Text size="xs" c="dimmed">undone</Text>
                                        : b.linked > 0 && <Tooltip label="Take this batch's links off again - they're offered again, not made Not a match">
                                            <Button size="compact-xs" variant="subtle" loading={busy === b.batch} onClick={() => undo(b)}>Undo</Button>
                                        </Tooltip>}</Table.Td>
                                </Table.Tr>
                            ))}
                        </Table.Tbody>
                    </Table>
                </Accordion.Panel>
            </Accordion.Item>
        </Accordion>
    );
}

// The suggestions someone said don't fit ("Not a match") - kept out of the list until brought back here
function IgnoredList({ context, rows, onChange }: { context: InvenTreePluginContext; rows: Dismissed[]; onChange: () => void }) {
    const [busy, setBusy] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    if (!rows.length) return null;
    const restore = async (id: number) => {
        setBusy(id);
        setError(null);
        try {
            await context.api.post(DISMISSED_URL, { restore: [id] }, { timeout: WRITE_TIMEOUT_MS });
            onChange();
        } catch (err) {
            setError(apiError(err, "Couldn't bring it back."));
        } finally {
            setBusy(null);
        }
    };
    return (
        <Accordion variant="contained" chevronPosition="left">
            <Accordion.Item value="ignored">
                <Accordion.Control py={2}><Text size="xs" c="dimmed">Not a match - not offered again ({rows.length})</Text></Accordion.Control>
                <Accordion.Panel>
                    {error && <Alert color="red" p="xs">{error}</Alert>}
                    <Table verticalSpacing={2}>
                        <Table.Tbody>
                            {rows.map((r) => (
                                <Table.Tr key={r.id}>
                                    <Table.Td><Text size="xs">{r.part.name}</Text></Table.Td>
                                    <Table.Td><Text size="xs">{r.other ? r.other.name : r.value}</Text></Table.Td>
                                    <Table.Td w={90}>
                                        <Button size="compact-xs" variant="subtle" loading={busy === r.id} onClick={() => restore(r.id)}>Offer again</Button>
                                    </Table.Td>
                                </Table.Tr>
                            ))}
                        </Table.Tbody>
                    </Table>
                </Accordion.Panel>
            </Accordion.Item>
        </Accordion>
    );
}

// "Not a match" for the ticked ones - saved, so they aren't offered again
async function postIgnore(context: InvenTreePluginContext, kind: 'relate' | 'series', rows: object[]) {
    await context.api.post(DISMISSED_URL, { kind, rows }, { timeout: WRITE_TIMEOUT_MS });
}

// key of one connector - part pair
const pairKey = (connector: number, part: number) => `${connector}:${part}`;

function RelateBySeries({ context, refreshKey = 0 }: { context: InvenTreePluginContext; refreshKey?: number }) {
    const [preview, setPreview] = useState<RelatePreview | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [picked, setPicked] = useState<Set<string>>(new Set());
    const [applying, setApplying] = useState(false);
    const [result, setResult] = useState<{ related: number; connectors: number } | null>(null);
    const [ignoring, setIgnoring] = useState(false);
    const [switching, setSwitching] = useState(false);
    const [looked, setLooked] = useState(0);        // each look: the status line and batches are read again

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        setLooked((n) => n + 1);
        try {
            const response = await context.api.get(RELATE_URL, { timeout: READ_TIMEOUT_MS });
            if (response.data.error) throw new Error(response.data.error);
            setPreview(response.data);
            setPicked(new Set());        // nothing ticked - you pick the parts that really go with each connector
        } catch (err) {
            setError(apiError(err, "Couldn't find the parts to relate."));
        } finally {
            setLoading(false);
        }
    }, [context.api]);

    // looked already and a fill has just been saved: look again (new Contact Series / Pin or Socket)
    // biome-ignore lint/correctness/useExhaustiveDependencies: only when a fill was saved
    useEffect(() => { if (refreshKey && preview) load(); }, [refreshKey]);

    const items = preview?.items || [];
    const toggle = (keys: string[], on: boolean) => setPicked((old) => {
        const next = new Set(old);
        keys.forEach((k) => (on ? next.add(k) : next.delete(k)));
        return next;
    });

    const runApply = async () => {
        setApplying(true);
        setResult(null);
        try {
            const chosen = items
                .map((i) => ({ part: i.part.pk, add: i.add.filter((p) => picked.has(pairKey(i.part.pk, p.pk))).map((p) => p.pk) }))
                .filter((i) => i.add.length);
            const response = await context.api.post(RELATE_URL, { items: chosen }, { timeout: WRITE_TIMEOUT_MS });
            setResult(response.data);
            await load();
        } catch (err) {
            setError(apiError(err, 'Relating the parts failed.'));
        } finally {
            setApplying(false);
        }
    };

    const setAuto = async (on: boolean) => {
        setSwitching(true);
        setError(null);
        try {
            const response = await context.api.post(RELATE_URL, { auto: on }, { timeout: WRITE_TIMEOUT_MS });
            setPreview((old) => (old ? { ...old, auto: !!response.data.auto } : old));
        } catch (err) {
            setError(apiError(err, "Couldn't change auto-linking."));
        } finally {
            setSwitching(false);
        }
    };
    // every suggestion that's sure (not a contact whose pin / socket can't be told) - the first full run
    const sureKeys = items.flatMap((i) => i.add.filter((p) => !p.unsure).map((p) => pairKey(i.part.pk, p.pk)));

    const runIgnore = async () => {
        setIgnoring(true);
        setResult(null);
        try {
            const rows = items.flatMap((i) => i.add.filter((p) => picked.has(pairKey(i.part.pk, p.pk)))
                .map((p) => ({ part: i.part.pk, other: p.pk })));
            await postIgnore(context, 'relate', rows);
            await load();
        } catch (err) {
            setError(apiError(err, "Couldn't save them as not a match."));
        } finally {
            setIgnoring(false);
        }
    };

    if (!preview) {
        return (
            <Stack gap="xs">
                <Group gap={6} wrap="nowrap">
                    <Text size="sm">Relate each connector to what goes with it: the contacts, seals and blanks of its Cavity Map's series, and the accessories, plug-in parts and mating half OMG's rules fit to it.</Text>
                    <Help text={'Cavity parts: a connector mapped "1-12: DT-16" is offered every part whose Contact Series is DT-16 that it isn\'t related to yet. Pins and sockets don\'t swap: a connector takes what its Cavity Map ranges say (pins / sockets - a Sure Seal can take both), else P housings (DT04, HDP24...P) and Receptacles get pins, S housings (DT06, ...S) and Plugs get sockets; a contact is what its own Pin or Socket says, else its number (0460 / 1060 pin, 0462 / 1062 socket); one that can\'t be told is marked "pin or socket?". Junctions, splice and resistor plugs are left out of cavity parts. Accessories: every boot, lock, cap ... whose Fits rows fit the connector (its Rear decides boots - a moulded boot never on a heat-shrink rear), every keyed lock of its size, the splice plugs that plug in, and its mating half by part number. Nothing is ticked to start with; nothing is un-related - you see everything before it\'s saved. Once it\'s all related, turn on auto-linking and it stays that way by itself.'} />
                </Group>
                <LinksStatusLine context={context} refreshKey={looked} />
                {error && <Alert color="red">{error}</Alert>}
                <Group><Button size="xs" onClick={load} loading={loading}>Find parts to relate</Button></Group>
            </Stack>
        );
    }

    return (
        <Stack gap="xs">
            <LinksStatusLine context={context} refreshKey={looked} />
            <Group justify="space-between">
                <Text size="xs" c="dimmed">
                    {items.length} of {preview.connectors_checked} connectors are missing parts that go with them - tick the ones that really fit (nothing is ticked to start), or tick the ones that don't and say "Not a match".
                </Text>
                <Group gap={4} wrap="nowrap">
                    {sureKeys.length > 0 && (
                        <Tooltip label="Tick every suggestion that's sure - not contacts marked pin or socket?">
                            <Button size="compact-xs" variant="subtle" onClick={() => setPicked(new Set(sureKeys))}>Tick all sure ({sureKeys.length})</Button>
                        </Tooltip>
                    )}
                    <Tooltip label="Look again"><ActionIcon variant="subtle" onClick={load} loading={loading}><IconRefresh size={16} /></ActionIcon></Tooltip>
                </Group>
            </Group>
            <Group gap={6} wrap="nowrap">
                <Switch size="xs" checked={!!preview.auto} disabled={switching} onChange={(e) => setAuto(e.currentTarget.checked)}
                    label={preview.auto ? 'Auto-linking is on - changed parts are related by themselves' : 'Auto-linking is off'} />
                <Help text={'When a part or one of its parameters changes, the plugin relates it to what OMG\'s rules say goes with it - only adding links, never removing them, and never one marked Not a match (a link removed in InvenTree is Not a match from then on). Contacts whose pin / socket can\'t be told are left here for you. What it makes is listed under Recently linked. Staff only.'} />
            </Group>
            {error && <Alert color="red">{error}</Alert>}
            {result && (
                <Alert color="green" p="xs" withCloseButton onClose={() => setResult(null)}>
                    <Text size="xs" fw={600}>{result.related} parts related to {result.connectors} connectors - OMG has been told (Undo it under Relate presses).</Text>
                </Alert>
            )}
            {preview.skipped.length > 0 && (
                <Text size="xs" c="dimmed">Left for you (junction / splice / resistor plugs): {preview.skipped.slice(0, 10).join(', ')}
                    {preview.skipped.length > 10 && ` and ${preview.skipped.length - 10} more`}</Text>
            )}
            <div>
                <Table withTableBorder verticalSpacing={2}>
                    <Table.Tbody>
                        {items.map((i) => {
                            const keys = i.add.map((p) => pairKey(i.part.pk, p.pk));
                            const all = keys.every((k) => picked.has(k));
                            return (
                                <Table.Tr key={i.part.pk}>
                                    <Table.Td w={30}>
                                        <Checkbox size="xs" checked={all} indeterminate={!all && keys.some((k) => picked.has(k))}
                                            onChange={() => toggle(keys, !all)} />
                                    </Table.Td>
                                    <Table.Td w="30%">
                                        <PartLink context={context} pk={i.part.pk} name={i.part.name} />
                                        <Text size="xs" c="dimmed">{i.series.join(', ') || 'no Cavity Map'}{i.takes && ` - takes ${i.takes}s`}</Text>
                                        {i.wrong.length > 0 && (
                                            <Text size="xs" c="orange">Related the wrong way round: {i.wrong.map((w) => w.name).join(', ')} - remove in its Cavities tab</Text>
                                        )}
                                    </Table.Td>
                                    <Table.Td>
                                        <Group gap="md">
                                            {i.add.map((p) => {
                                                const k = pairKey(i.part.pk, p.pk);
                                                return (
                                                    <Checkbox key={k} size="xs" checked={picked.has(k)} onChange={() => toggle([k], !picked.has(k))}
                                                        label={<>
                                                            {p.name} ({[p.component_type, p.kind].filter(Boolean).join(', ')})
                                                            {p.unsure && <Badge ml={4} size="xs" color="orange" variant="light">pin or socket?</Badge>}
                                                        </>} />
                                                );
                                            })}
                                        </Group>
                                    </Table.Td>
                                </Table.Tr>
                            );
                        })}
                    </Table.Tbody>
                </Table>
            </div>
            <RecentLinks context={context} rows={preview.recent || []} onChange={load} />
            <LinkBatches context={context} refreshKey={looked} onChange={load} />
            <IgnoredList context={context} rows={preview.ignored || []} onChange={load} />
            <Group style={STICKY_BAR}>
                <Button size="xs" onClick={runApply} loading={applying} disabled={!picked.size || ignoring}>
                    Relate {picked.size} {picked.size === 1 ? 'part' : 'parts'}
                </Button>
                <Tooltip label="The ticked parts don't go with that connector - stop offering them (brought back from the list above)">
                    <Button size="xs" variant="light" color="gray" onClick={runIgnore} loading={ignoring} disabled={!picked.size || applying}>
                        Not a match ({picked.size})
                    </Button>
                </Tooltip>
            </Group>
        </Stack>
    );
}

const ROLE_LABELS: Record<string, string> = {
    'accessory.fits': 'Fits', 'connector.rear': 'Rear', 'connector.features': 'Features', 'connector.series': 'Connector Series',
    'connector.side': 'Side', 'connector.contact_count': 'Contact Count', 'connector.key': 'Key',
    'connector.cavity_map': 'Cavity Map', 'connector.required_accessories': 'Required Accessories',
};
const roleLabel = (r: string) => ROLE_LABELS[r] || r;

// ===== The one-off move to Fits rows and Rear / Features (fit_upgrade.py - OMG's plan) =====
const UPGRADE_URL = '/plugin/omg-harness-import/fit-upgrade/';
interface UpgradePart { pk: number; name: string; type: string; set: Record<string, string>; clear: string[]; notes: string[] }

function FitsUpgrade({ context, onDone }: { context: InvenTreePluginContext; onDone?: () => void }) {
    const [parts, setParts] = useState<UpgradePart[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [picked, setPicked] = useState<Set<number>>(new Set());
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<{ parts: number; set: number; cleared: number; errors: string[] } | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const response = await context.api.get(UPGRADE_URL, { timeout: READ_TIMEOUT_MS });
            if (response.data.error) throw new Error(response.data.error);
            setParts(response.data.parts || []);
            setPicked(new Set());
        } catch (err) {
            setError(apiError(err, "Couldn't read OMG's upgrade plan."));
        } finally {
            setLoading(false);
        }
    }, [context.api]);

    const run = async () => {
        setBusy(true);
        setResult(null);
        setError(null);
        try {
            const response = await context.api.post(UPGRADE_URL, { pks: [...picked] }, { timeout: WRITE_TIMEOUT_MS });
            setResult(response.data);
            await load();
            onDone?.();
        } catch (err) {
            setError(apiError(err, 'The upgrade failed.'));
        } finally {
            setBusy(false);
        }
    };

    const help = 'OMG now matches accessories by their Fits rows (one rule per row - series / size / side / rear / needs) and housings by their Rear (Standard, End cap, Heat-shrink ...) and Features. This writes, part by part: each accessory\'s old Connector Series / Side / Ways / Key / Variant as its Fits rows (then takes the old ones off), and each housing\'s Rear and Features from its part number (TE\'s codes: -E008 a heat-shrink rear). Untick anything that\'s wrong and fix it on its OMG Setup panel - a heat-shrink (EV1 style) boot needs Heat-shrink in its Fits row\'s Rear. Nothing changes until you press Upgrade.';
    if (!parts) {
        return (
            <Stack gap="xs">
                <Group gap={6} wrap="nowrap">
                    <Text size="sm">Move accessories to Fits rows and give housings their Rear and Features - once, after OMG's update.</Text>
                    <Help text={help} />
                </Group>
                {error && <Alert color="red">{error}</Alert>}
                <Group><Button size="xs" onClick={load} loading={loading}>Show the upgrade</Button></Group>
            </Stack>
        );
    }
    const all = parts.filter((p) => Object.keys(p.set).length || p.clear.length).map((p) => p.pk);
    return (
        <Stack gap="xs">
            <Group justify="space-between" wrap="nowrap">
                <Group gap={6} wrap="nowrap">
                    <Text size="xs" c="dimmed">{parts.length ? `${parts.length} parts to upgrade - tick what's right.` : 'Nothing left to upgrade.'}</Text>
                    <Help text={help} />
                </Group>
                <Group gap={4} wrap="nowrap">
                    {all.length > 0 && <Button size="compact-xs" variant="subtle" onClick={() => setPicked(new Set(all))}>Tick all ({all.length})</Button>}
                    <Tooltip label="Look again"><ActionIcon variant="subtle" onClick={load} loading={loading}><IconRefresh size={16} /></ActionIcon></Tooltip>
                </Group>
            </Group>
            {error && <Alert color="red">{error}</Alert>}
            {result && (
                <Alert color={result.errors.length ? 'orange' : 'green'} p="xs" withCloseButton onClose={() => setResult(null)}>
                    <Text size="xs" fw={600}>{result.parts} parts upgraded ({result.set} values set, {result.cleared} old ones taken off) - OMG has been told.</Text>
                    {result.errors.map((e) => <Text key={e} size="xs" c="red">{e}</Text>)}
                </Alert>
            )}
            {parts.length > 0 && (
                <Table withTableBorder verticalSpacing={2}>
                    <Table.Tbody>
                        {parts.map((p) => {
                            const doable = Object.keys(p.set).length > 0 || p.clear.length > 0;
                            return (
                                <Table.Tr key={p.pk}>
                                    <Table.Td w={30}>
                                        <Checkbox size="xs" checked={picked.has(p.pk)} disabled={!doable}
                                            onChange={() => setPicked((old) => { const n = new Set(old); if (n.has(p.pk)) n.delete(p.pk); else n.add(p.pk); return n; })} />
                                    </Table.Td>
                                    <Table.Td w="30%"><PartLink context={context} pk={p.pk} name={p.name} /><Text size="xs" c="dimmed">{p.type}</Text></Table.Td>
                                    <Table.Td>
                                        {Object.entries(p.set).map(([r, v]) => <Text key={r} size="xs">{roleLabel(r)}: <b>{v}</b></Text>)}
                                        {p.clear.length > 0 && <Text size="xs" c="dimmed">Takes off: {p.clear.join(', ')}</Text>}
                                        {p.notes.map((n) => <Text key={n} size="xs" c="orange">{n}</Text>)}
                                    </Table.Td>
                                </Table.Tr>
                            );
                        })}
                    </Table.Tbody>
                </Table>
            )}
            {parts.length > 0 && (
                <Group style={STICKY_BAR}>
                    <Button size="xs" onClick={run} loading={busy} disabled={!picked.size}>Upgrade {picked.size} {picked.size === 1 ? 'part' : 'parts'}</Button>
                </Group>
            )}
        </Stack>
    );
}

// ===== Housing families: InvenTree templates and variants (housing_families.py) =====
const FAMILIES_URL = '/plugin/omg-harness-import/housing-families/';
interface Family {
    base: string; name: string; template: { pk: number; name: string } | null;
    members: { pk: number; name: string; under: '' | 'here' | 'other' }[];
    shared: Record<string, string>; copy: { pk: number; name: string; role: string; value: string }[];
}

function HousingFamilies({ context }: { context: InvenTreePluginContext }) {
    const [families, setFamilies] = useState<Family[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [picked, setPicked] = useState<Set<string>>(new Set());
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<{ templates: number; moved: number; copied: number; errors: string[] } | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const response = await context.api.get(FAMILIES_URL, { timeout: READ_TIMEOUT_MS });
            if (response.data.error) throw new Error(response.data.error);
            setFamilies(response.data.families || []);
            setPicked(new Set());
        } catch (err) {
            setError(apiError(err, "Couldn't find the housing families."));
        } finally {
            setLoading(false);
        }
    }, [context.api]);

    const flip = (keys: string[], on: boolean) => setPicked((old) => {
        const n = new Set(old);
        keys.forEach((k) => (on ? n.add(k) : n.delete(k)));
        return n;
    });
    const run = async () => {
        setBusy(true);
        setResult(null);
        setError(null);
        try {
            const body = (families || []).map((f) => ({
                base: f.base,
                move: f.members.filter((m) => picked.has(`m|${f.base}|${m.pk}`)).map((m) => m.pk),
                copy: f.copy.filter((c) => picked.has(`c|${f.base}|${c.pk}|${c.role}`)).map((c) => [c.pk, c.role]),
            })).filter((f) => f.move.length || f.copy.length);
            const response = await context.api.post(FAMILIES_URL, { families: body }, { timeout: WRITE_TIMEOUT_MS });
            setResult(response.data);
            await load();
        } catch (err) {
            setError(apiError(err, 'Making the families failed.'));
        } finally {
            setBusy(false);
        }
    };

    const help = 'Every housing of one base (DT04-2P, DT04-2P-E004, DT04-2P-E008 ...) sits under one InvenTree template named by the plugin setting "Housing template name" (DT04-2P family). The template is never stocked, bought, sold or used in a BOM - those are refused - so what\'s picked is always the exact part and its rear takes the right boot. The template holds what every version shares (series, side, ways, key, Cavity Map, Required Accessories); each version keeps its own Rear, Features, supplier parts and stock. A value set on a template that a version doesn\'t have is offered to copy down. Nothing moves until ticked.';
    if (!families) {
        return (
            <Stack gap="xs">
                <Group gap={6} wrap="nowrap">
                    <Text size="sm">Put each housing under its family's template - the plain part and every version of it.</Text>
                    <Help text={help} />
                </Group>
                {error && <Alert color="red">{error}</Alert>}
                <Group><Button size="xs" onClick={load} loading={loading}>Find housing families</Button></Group>
            </Stack>
        );
    }
    const allKeys = families.flatMap((f) => [...f.members.filter((m) => m.under === '').map((m) => `m|${f.base}|${m.pk}`),
        ...f.copy.map((c) => `c|${f.base}|${c.pk}|${c.role}`)]);
    return (
        <Stack gap="xs">
            <Group justify="space-between" wrap="nowrap">
                <Group gap={6} wrap="nowrap">
                    <Text size="xs" c="dimmed">{families.length ? `${families.length} families with something to do - tick what's right.` : 'Every housing is in its family.'}</Text>
                    <Help text={help} />
                </Group>
                <Group gap={4} wrap="nowrap">
                    {allKeys.length > 0 && <Button size="compact-xs" variant="subtle" onClick={() => setPicked(new Set(allKeys))}>Tick all ({allKeys.length})</Button>}
                    <Tooltip label="Look again"><ActionIcon variant="subtle" onClick={load} loading={loading}><IconRefresh size={16} /></ActionIcon></Tooltip>
                </Group>
            </Group>
            {error && <Alert color="red">{error}</Alert>}
            {result && (
                <Alert color={result.errors.length ? 'orange' : 'green'} p="xs" withCloseButton onClose={() => setResult(null)}>
                    <Text size="xs" fw={600}>{result.templates} templates made, {result.moved} parts put under them, {result.copied} values copied - OMG has been told.</Text>
                    {result.errors.map((e) => <Text key={e} size="xs" c="red">{e}</Text>)}
                </Alert>
            )}
            {families.length > 0 && (
                <Table withTableBorder verticalSpacing={2}>
                    <Table.Tbody>
                        {families.map((f) => {
                            const keys = [...f.members.filter((m) => m.under === '').map((m) => `m|${f.base}|${m.pk}`),
                                ...f.copy.map((c) => `c|${f.base}|${c.pk}|${c.role}`)];
                            const all = keys.length > 0 && keys.every((k) => picked.has(k));
                            return (
                                <Table.Tr key={f.base}>
                                    <Table.Td w={30}>
                                        <Checkbox size="xs" checked={all} disabled={!keys.length} indeterminate={!all && keys.some((k) => picked.has(k))}
                                            onChange={() => flip(keys, !all)} />
                                    </Table.Td>
                                    <Table.Td w="28%">
                                        {f.template ? <PartLink context={context} pk={f.template.pk} name={f.template.name} />
                                            : <Text size="sm" fw={500}>{f.name} <Badge size="xs" variant="light">new</Badge></Text>}
                                        <Text size="xs" c="dimmed">{Object.entries(f.shared).filter(([r]) => r !== 'part.component_type')
                                            .map(([r, v]) => `${roleLabel(r)} ${v}`).join(' · ') || 'nothing every version shares'}</Text>
                                    </Table.Td>
                                    <Table.Td>
                                        <Group gap="md">
                                            {f.members.map((m) => {
                                                const k = `m|${f.base}|${m.pk}`;
                                                return m.under === '' ? (
                                                    <Checkbox key={k} size="xs" checked={picked.has(k)} onChange={() => flip([k], !picked.has(k))} label={m.name} />
                                                ) : (
                                                    <Text key={k} size="xs" c="dimmed">{m.name}{m.under === 'other' ? ' (under another template)' : ' ✓'}</Text>
                                                );
                                            })}
                                        </Group>
                                        {f.copy.map((c) => {
                                            const k = `c|${f.base}|${c.pk}|${c.role}`;
                                            return <Checkbox key={k} mt={4} size="xs" checked={picked.has(k)} onChange={() => flip([k], !picked.has(k))}
                                                label={<>Copy {roleLabel(c.role)} <b>{c.value}</b> to {c.name}</>} />;
                                        })}
                                    </Table.Td>
                                </Table.Tr>
                            );
                        })}
                    </Table.Tbody>
                </Table>
            )}
            {families.length > 0 && (
                <Group style={STICKY_BAR}>
                    <Button size="xs" onClick={run} loading={busy} disabled={!picked.size}>Apply {picked.size}</Button>
                </Group>
            )}
        </Stack>
    );
}

const SHARE_URL = '/plugin/omg-harness-import/series-share/';
interface ShareItem {
    part: { pk: number; name: string; description: string };
    type: string;
    listed: string[];
    add: { series: string; from: string[] }[];
}
interface SharePreview { items: ShareItem[]; ignored: Dismissed[]; checked: number; error?: string | null; }
const shareKey = (part: number, series: string) => `${part}|${series}`;

// Seals and blanks of one family (same type, made for the same series) - when one also fits another series, offer it
// to the rest ("Seal B fits BDK 2.8 and MCP 2.8 - add MCP 2.8 to Seal A as well?")
function ShareSeries({ context, refreshKey = 0, onShared }: { context: InvenTreePluginContext; refreshKey?: number; onShared?: () => void }) {
    const [preview, setPreview] = useState<SharePreview | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [picked, setPicked] = useState<Set<string>>(new Set());
    const [busy, setBusy] = useState<'apply' | 'ignore' | null>(null);
    const [result, setResult] = useState<{ parts: number; added: number } | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const response = await context.api.get(SHARE_URL, { timeout: READ_TIMEOUT_MS });
            if (response.data.error) throw new Error(response.data.error);
            setPreview(response.data);
            setPicked(new Set());
        } catch (err) {
            setError(apiError(err, "Couldn't look for series to share."));
        } finally {
            setLoading(false);
        }
    }, [context.api]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: only when a fill was saved
    useEffect(() => { if (refreshKey && preview) load(); }, [refreshKey]);

    const items = preview?.items || [];
    const toggle = (keys: string[], on: boolean) => setPicked((old) => {
        const next = new Set(old);
        keys.forEach((k) => (on ? next.add(k) : next.delete(k)));
        return next;
    });
    const chosen = () => items
        .map((i) => ({ part: i.part.pk, add: i.add.filter((a) => picked.has(shareKey(i.part.pk, a.series))).map((a) => a.series) }))
        .filter((i) => i.add.length);

    const run = async (what: 'apply' | 'ignore') => {
        setBusy(what);
        setResult(null);
        setError(null);
        try {
            if (what === 'apply') {
                const response = await context.api.post(SHARE_URL, { items: chosen() }, { timeout: WRITE_TIMEOUT_MS });
                setResult(response.data);
                onShared?.();                // Relate by series goes by these series - it looks again
            } else {
                await postIgnore(context, 'series', chosen().flatMap((i) => i.add.map((value) => ({ part: i.part, value }))));
            }
            await load();
        } catch (err) {
            setError(apiError(err, what === 'apply' ? 'Adding the series failed.' : "Couldn't save them as not a match."));
        } finally {
            setBusy(null);
        }
    };

    const help = 'A seal or blank can list several Contact Series - the one it\'s made for first, then others it also fits ("BDK 2.8, MCP 2.8"). Parts of one family - the same Component Type, made for the same series - usually fit the same others in every size, so when Seal B lists MCP 2.8 and Seal A doesn\'t, this offers adding MCP 2.8 to Seal A. Accessories say what they fit in their Fits rows (OMG Setup). Nothing is ticked to start; "Not a match" stops one being offered again. Nothing is taken off a part.';

    if (!preview) {
        return (
            <Stack gap="xs">
                <Group gap={6} wrap="nowrap">
                    <Text size="sm">Offer each seal and blank the other series its family also fits.</Text>
                    <Help text={help} />
                </Group>
                {error && <Alert color="red">{error}</Alert>}
                <Group><Button size="xs" onClick={load} loading={loading}>Find series to share</Button></Group>
            </Stack>
        );
    }

    return (
        <Stack gap="xs">
            <Group justify="space-between" wrap="nowrap">
                <Group gap={6} wrap="nowrap">
                    <Text size="xs" c="dimmed">
                        {items.length ? `${items.length} of ${preview.checked} parts could take series others of their family fit - tick what's true.`
                            : `Every family of the ${preview.checked} seals and blanks lists the same series.`}
                    </Text>
                    <Help text={help} />
                </Group>
                <Tooltip label="Look again"><ActionIcon variant="subtle" onClick={load} loading={loading}><IconRefresh size={16} /></ActionIcon></Tooltip>
            </Group>
            {error && <Alert color="red">{error}</Alert>}
            {result && (
                <Alert color="green" p="xs" withCloseButton onClose={() => setResult(null)}>
                    <Text size="xs" fw={600}>{result.added} series added to {result.parts} parts - OMG has been told.</Text>
                </Alert>
            )}
            {items.length > 0 && (
                <Table withTableBorder verticalSpacing={2}>
                    <Table.Tbody>
                        {items.map((i) => {
                            const keys = i.add.map((a) => shareKey(i.part.pk, a.series));
                            const all = keys.every((k) => picked.has(k));
                            return (
                                <Table.Tr key={i.part.pk}>
                                    <Table.Td w={30}>
                                        <Checkbox size="xs" checked={all} indeterminate={!all && keys.some((k) => picked.has(k))}
                                            onChange={() => toggle(keys, !all)} />
                                    </Table.Td>
                                    <Table.Td w="35%">
                                        <PartLink context={context} pk={i.part.pk} name={i.part.name} />
                                        <Text size="xs" c="dimmed">{i.type} - lists {i.listed.join(', ')}</Text>
                                    </Table.Td>
                                    <Table.Td>
                                        <Stack gap={2}>
                                            {i.add.map((a) => {
                                                const k = shareKey(i.part.pk, a.series);
                                                return (
                                                    <Checkbox key={k} size="xs" checked={picked.has(k)} onChange={() => toggle([k], !picked.has(k))}
                                                        label={<>add <b>{a.series}</b> <Text span size="xs" c="dimmed">- {a.from.join(', ')} {a.from.length === 1 ? 'lists' : 'list'} it</Text></>} />
                                                );
                                            })}
                                        </Stack>
                                    </Table.Td>
                                </Table.Tr>
                            );
                        })}
                    </Table.Tbody>
                </Table>
            )}
            <IgnoredList context={context} rows={preview.ignored || []} onChange={load} />
            {items.length > 0 && (
                <Group style={STICKY_BAR}>
                    <Button size="xs" onClick={() => run('apply')} loading={busy === 'apply'} disabled={!picked.size || busy !== null}>
                        Add {picked.size} series
                    </Button>
                    <Tooltip label="The ticked series don't fit that part - stop offering them (brought back from the list above)">
                        <Button size="xs" variant="light" color="gray" onClick={() => run('ignore')} loading={busy === 'ignore'} disabled={!picked.size || busy !== null}>
                            Not a match ({picked.size})
                        </Button>
                    </Tooltip>
                </Group>
            )}
        </Stack>
    );
}

interface SyncRow { part: number; name: string; ipn: string; error: string; unchecked: boolean; attempts: number; since: string; }
const SYNC_URL = '/plugin/omg-harness-import/omg-sync/';

// Parts changed in InvenTree that OMG hasn't heard about yet (models.OmgSyncPending).
function NotInOmg({ context, onCount }: { context: InvenTreePluginContext; onCount: (n: number) => void }) {
    const [rows, setRows] = useState<SyncRow[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<string | null>(null);
    const load = useCallback(async () => {
        try {
            const response = await context.api.get(SYNC_URL, { timeout: READ_TIMEOUT_MS });
            setRows(response.data.pending);
            onCount(response.data.pending.length);
            setError(null);
        } catch (err: any) {
            setError(apiError(err, "Couldn't read the parts waiting for OMG."));
        }
    }, [context.api, onCount]);
    useEffect(() => { load(); }, [load]);
    const retry = async () => {
        setBusy(true);
        try {
            const response = await context.api.post(SYNC_URL, {}, { timeout: WRITE_TIMEOUT_MS });
            const { sent, waiting } = response.data;
            setNote(waiting ? `OMG still can't be reached - ${waiting} waiting.` : `${sent} sent to OMG.`);
            await load();
        } catch (err: any) {
            setNote(apiError(err, 'Retry failed.'));
        } finally {
            setBusy(false);
        }
    };
    if (error) return <Alert color="red">{error}</Alert>;
    if (rows === null) return <Loader size="sm" />;
    if (!rows.length) return <Badge color="green" variant="light">Every part changed here has reached OMG</Badge>;
    return (
        <Stack gap="xs">
            <Group justify="space-between">
                <Group gap={6} wrap="nowrap">
                    <Text size="sm">Changed here, not yet in OMG</Text>
                    <Help text="OMG couldn't be reached when these parts changed. They're retried every few minutes - or retry now." />
                </Group>
                <Button size="xs" loading={busy} onClick={retry}>Retry now</Button>
            </Group>
            {note && <Alert color="blue" p="xs"><Text size="xs">{note}</Text></Alert>}
            <Table striped withTableBorder verticalSpacing={4}>
                <Table.Thead><Table.Tr><Table.Th>Part</Table.Th><Table.Th>Since</Table.Th><Table.Th>Why</Table.Th></Table.Tr></Table.Thead>
                <Table.Tbody>
                    {rows.map((r) => (
                        <Table.Tr key={r.part}>
                            <Table.Td><PartLink context={context} pk={r.part} name={r.ipn || r.name} /></Table.Td>
                            <Table.Td><Text size="xs">{new Date(r.since).toLocaleString()}</Text></Table.Td>
                            <Table.Td>
                                {r.unchecked && <Badge size="xs" color="orange" mr={4}>not checked by OMG</Badge>}
                                <Text size="xs" span>{r.error}</Text>
                            </Table.Td>
                        </Table.Tr>
                    ))}
                </Table.Tbody>
            </Table>
        </Stack>
    );
}

// Auto-fill, Share series, Relate and Housing families as one tab: fill first - relating goes by the Contact Series,
// Cavity Map, Pin or Socket, Fits rows and Rear the fill sets - then share the series a family fits, then relate (each
// looks again by itself after a fill is saved), then put housings under their family's template. Fits upgrade: the
// one-off move to Fits rows and Rear / Features after OMG's update.
function FillAndRelate({ context }: { context: InvenTreePluginContext }) {
    const [filled, setFilled] = useState(0);
    const [shared, setShared] = useState(0);
    const [step, setStep] = useState('fill');
    // one step at a time - each gets the whole height (both kept open, so nothing is lost switching)
    return (
        <Stack gap="xs">
            <SegmentedControl size="xs" value={step} onChange={setStep}
                data={[{ value: 'upgrade', label: 'Fits upgrade' }, { value: 'fill', label: '1. Fill in parameters' },
                    { value: 'share', label: '2. Share series' }, { value: 'relate', label: '3. Relate' },
                    { value: 'families', label: '4. Housing families' }]} />
            <div hidden={step !== 'upgrade'}><FitsUpgrade context={context} onDone={() => setShared((n) => n + 1)} /></div>
            <div hidden={step !== 'families'}><HousingFamilies context={context} /></div>
            <div hidden={step !== 'fill'}><AutoFill context={context} onFilled={() => setFilled((n) => n + 1)} /></div>
            <div hidden={step !== 'share'}><ShareSeries context={context} refreshKey={filled} onShared={() => setShared((n) => n + 1)} /></div>
            <div hidden={step !== 'relate'}><RelateBySeries context={context} refreshKey={filled + shared} /></div>
        </Stack>
    );
}

// the button that saves a list stays in view at the bottom of the scrolling tab
const STICKY_BAR: React.CSSProperties = {
    position: 'sticky', bottom: 0, zIndex: 1, padding: '6px 0',
    background: 'var(--mantine-color-body)', borderTop: '1px solid var(--mantine-color-default-border)',
};

// InvenTree doesn't give a dashboard item's content a height ("height: 100%" comes to nothing), so the tile's
// own box is measured: the item is as tall as from its top to the bottom of the dashboard tile (or of the window,
// shown anywhere else), and follows it when the tile or window is resized
function useFitHeight() {
    const ref = useRef<HTMLDivElement>(null);
    const [height, setHeight] = useState<number>();
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const tile = el.closest('.react-grid-item') as HTMLElement | null;
        const fit = () => {
            const top = el.getBoundingClientRect().top;
            const bottom = tile ? tile.getBoundingClientRect().bottom - 12 : window.innerHeight - 16;
            setHeight(Math.max(240, Math.floor(bottom - top)));
        };
        fit();
        const watch = new ResizeObserver(fit);
        if (tile) watch.observe(tile);
        window.addEventListener('resize', fit);
        return () => { watch.disconnect(); window.removeEventListener('resize', fit); };
    }, []);
    return { ref, height };
}

function OMGPartsItem({ context }: { context: InvenTreePluginContext }) {
    const [pending, setPending] = useState<number | null>(null);
    const [problems, setProblems] = useState<number | null>(null);
    const [waiting, setWaiting] = useState<number | null>(null);
    const { ref, height } = useFitHeight();
    return (
        // the tile is a fixed height: the tab's content scrolls inside it, so a message never pushes the list
        // out of reach
        <Stack ref={ref} gap="xs" style={{ height, minHeight: 0, overflow: 'hidden' }}>
            <Text size="sm" fw={600} c={context.theme.primaryColor}>OMG Parts</Text>
            <Tabs defaultValue="pending" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                <Tabs.List>
                    <Tabs.Tab value="pending" rightSection={pending ? <Badge size="xs" color="blue">{pending}</Badge> : null}>
                        From Mouser
                    </Tabs.Tab>
                    <Tabs.Tab value="setup" rightSection={problems ? <Badge size="xs" color="orange">{problems}</Badge> : null}>
                        Needs setup
                    </Tabs.Tab>
                    <Tabs.Tab value="fill">Fill &amp; relate</Tabs.Tab>
                    <Tabs.Tab value="sync" rightSection={waiting ? <Badge size="xs" color="red">{waiting}</Badge> : null}>
                        Not in OMG
                    </Tabs.Tab>
                </Tabs.List>
                <Tabs.Panel value="pending" pt="xs" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}><PendingPartsItem context={context} onCount={setPending} /></Tabs.Panel>
                <Tabs.Panel value="setup" pt="xs" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}><NeedsSetup context={context} onCount={setProblems} /></Tabs.Panel>
                <Tabs.Panel value="fill" pt="xs" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}><FillAndRelate context={context} /></Tabs.Panel>
                <Tabs.Panel value="sync" pt="xs" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}><NotInOmg context={context} onCount={setWaiting} /></Tabs.Panel>
            </Tabs>
        </Stack>
    );
}

export function RenderOMGPartsDashboardItem(context: InvenTreePluginContext) {
    checkPluginVersion(context);
    return <OMGPartsItem context={context} />;
}
