// The files of an export, built from the analysis: CSV text, the activity
// log, and the folder for one participant x paper. No database here, so the
// dashboard test page builds the same files.
import { DEFAULTS } from './analytics.js';
import { GROUPS, MEASURES, applies, fmtMeasure, glance, nameWithUnit, plural } from './measures.js';
import { activityText, blockNames, sessionTimeline, timelineCsvRows } from './timeline.js';

// CSV with a UTF-8 mark first, so Excel shows §, ×, → and accents correctly.
export function csv(rows, columns) {
  columns = columns || [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '\ufeff' + [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}

// A participant's activity log, oldest first: every step in the words of the
// Live page, with the event it comes from. Heartbeats and scroll batches are
// left out (they are in csv/events.csv).
const QUIET = new Set(['heartbeat', 'scroll']);
const ACTIVITY_COLUMNS = ['time_utc', 'local_time', 'what', 'paper', 'unit', 'step', 'source', 'event', 'sitting_id', 'details'];
export function activityCsv({ events, visits, marks, namesOf, labelOf }) {
  const nameIn = (paper, block) => (block ? namesOf(paper)?.get(block)?.name || block : '');
  const said = (e, nm) => activityText({ ...e, block_name: nm }, labelOf)
    ?? (e.type === 'page' ? `on page ${e.data?.page ?? '?'} (two columns)` : e.type === 'focus' ? `${nm || 'a passage'} in focus` : e.type.replace(/_/g, ' '));
  const rows = [
    ...events.filter((e) => !QUIET.has(e.type)).map((e) => {
      const nm = nameIn(e.paper_id, e.block_id);
      return { at: e.t_server, what: said(e, nm), paper: e.paper_id, unit: nm, step: e.phase, source: 'reader', event: e.type, sitting_id: e.session_id, details: e.data };
    }),
    ...visits.map((v) => ({ at: v.at, what: activityText({ type: `visit_${v.kind}` }) || v.kind, source: 'site', event: v.kind, details: v.client ? { client: v.client } : null })),
    ...marks.map((m) => {
      const label = labelOf(m.label_id);
      return { at: m.created_at, what: `made a mark${label ? `: ${label}` : m.kind === 'note' ? ': sticky note' : m.custom_label ? `: ${m.custom_label}` : ''}${m.deleted_at ? ' (deleted later)' : ''}`,
        paper: m.paper_id, unit: nameIn(m.paper_id, m.block_id), step: 'marking', source: 'mark', event: m.deleted_at ? 'mark_deleted_later' : 'mark',
        details: { kind: m.kind, own_words: m.custom_label || null, note: m.note || null, quote: m.quote || null } };
    }),
  ].filter((r) => r.at).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return csv(rows.map((r) => ({ ...r, time_utc: new Date(r.at).toISOString(), local_time: new Date(r.at).toLocaleString(),
    step: r.step === 'annotation' ? 'marking' : r.step || '' })), ACTIVITY_COLUMNS);
}
// The files for one participant x paper: the measures in plain words, the
// order of the sections, the jumps, sittings, figures, sections, every move or
// screen, and each sitting's timeline. all: every event of theirs with that
// paper (both steps); marks: their marks on it.
const ENDED_CSV = { close: 'closed it (to continue later)', finish: 'finished reading', pagehide: 'left the page', phase_change: 'stage changed' };
const ORDER_CSV = { next: 'in order', back: 'back', ahead: 'ahead (past sections not read)', return: 'on again (to a section already read)' };
export function paperFiles({ R, paper, all, marks, namesOf, labelOf, params }) {
  const S = R.summary, files = [];
  const P = { ...DEFAULTS, ...(params || {}) };
  const sec10 = (ms) => (ms == null ? '' : Math.round(ms / 100) / 10);
  const ymd = (t) => new Date(t).toISOString().slice(0, 16).replace('T', '_').replace(':', '');
  const hm = (t) => new Date(t).toISOString().slice(11, 16);
  const names = blockNames(paper);
  const nameOf = (id) => names.get(id)?.name || id;
  const secTitle = new Map(paper.sections.map((x) => [x.id, x.title]));
  const secName = (sid) => (sid == null ? '' : secTitle.get(sid) || sid);
  const textOf = new Map(paper.blocks.map((b) => [b.id, (b.caption || b.text || '').replace(/\s+/g, ' ').slice(0, 80)]));
  const sitOf = (t) => (R.sittings.find((x) => t >= x.start && t <= x.end) || {}).n || '';
  const intoSitting = (t, n) => { const x = R.sittings.find((y) => y.n === n); return x ? Math.round((t - x.start) / 1000) : ''; };
  const used = MEASURES.filter((m) => applies(m, S));
  files.push(['measures.csv', csv(used.map((m) => ({ group: `${m.group}. ${GROUPS[m.group].title}`, measure: nameWithUnit(m, { csv: true }),
    value: m.unit === '%' && S[m.key] != null ? Math.round(S[m.key] * 1000) / 10 : m.unit === 'dur' ? S[m.key] : S[m.key] ?? '',
    in_words: `${fmtMeasure(m, S[m.key])}${m.noun && S[m.key] != null ? ' ' + plural(m.noun, S[m.key]) : ''}`,
    details: m.more ? m.more(S, P) : '', how_it_is_counted: m.explain(P) })), ['group', 'measure', 'value', 'in_words', 'details', 'how_it_is_counted'])]);
  files.push(['measures.json', JSON.stringify({ measures: Object.fromEntries(used.map((m) => [m.name, { value: S[m.key], unit: m.unit || m.noun || '', group: m.group, means: m.explain(P) }])), all_fields: S }, null, 2)]);
  files.push(['section_order.csv', csv((R.section_runs || []).map((x, k) => ({ step: k + 1, sitting: x.sitting ?? '', section: secName(x.section),
    seconds_reading: sec10(x.active_ms), clock_utc: new Date(x.start).toISOString(),
    how_they_got_there: k ? ORDER_CSV[R.section_moves[k - 1].kind] : 'first section read', via: k ? (R.section_moves[k - 1].via === 'list' ? 'list of sections' : 'scrolling') : '' })),
    ['step', 'sitting', 'section', 'seconds_reading', 'how_they_got_there', 'via', 'clock_utc'])]);
  files.push(['jumps.csv', csv((R.section_moves || []).filter((c) => c.kind !== 'next').map((c, k) => ({ jump: k + 1, sitting: c.sitting ?? '',
    seconds_into_sitting: intoSitting(c.t, c.sitting), from_section: secName(c.from), to_section: secName(c.to), direction: ORDER_CSV[c.kind],
    already_read: c.read_before, sections_passed_not_read: c.skipped, via: c.via === 'list' ? 'list of sections' : 'scrolling', clock_utc: new Date(c.t).toISOString() })),
    ['jump', 'sitting', 'seconds_into_sitting', 'from_section', 'to_section', 'direction', 'already_read', 'sections_passed_not_read', 'via', 'clock_utc'])]);
  files.push(['sittings.csv', csv(R.sittings.map((x) => ({ sitting: x.n, date: x.date, start_utc: hm(x.start), end_utc: hm(x.end),
    minutes_open: Math.round((x.end - x.start) / 6000) / 10, minutes_reading: Math.round(x.active_ms / 6000) / 10,
    break_before_min: x.break_before_ms == null ? '' : Math.round(x.break_before_ms / 6000) / 10, ended: ENDED_CSV[x.end_reason] || x.end_reason || '' })))]);
  files.push(['figures.csv', csv(R.figures.map((f) => ({ figure: nameOf(f.block), block_id: f.block,
    times_enlarged: f.viewer_opens, seconds_enlarged: sec10(f.viewer_ms), zoom_steps: f.zoom_ops,
    seconds_figure_in_focus: sec10(f.focus_ms || 0), seconds_caption_in_focus: f.caption_ms == null ? '' : sec10(f.caption_ms),
    figure_caption_switches: f.caption_switches, return_visits_in_focus: f.focus_returns, moves_with_a_passage_that_mentions_it: f.mentioned_moves,
    seconds_on_screen: sec10(f.view_ms || 0), back_on_screen: f.view_returns ?? 0, gone_back_to: f.go_backs ?? 0 })))]);
  files.push(['tables.csv', csv((R.tables || []).map((t) => ({ table: nameOf(t.block), block_id: t.block, times_enlarged: t.viewer_opens, seconds_enlarged: sec10(t.viewer_ms),
    zoom_steps: t.zoom_ops, seconds_in_focus: sec10(t.focus_ms || 0), return_visits_in_focus: t.focus_returns, seconds_on_screen: sec10(t.view_ms || 0), back_on_screen: t.view_returns ?? 0 })))]);
  files.push(['sections.csv', csv(R.sections.map((x) => ({ section: x.title || x.section, level: x.level ?? '', seconds_reading: sec10(x.active_ms),
    seconds_on_screen: sec10(x.screen_ms || 0), passages: x.passages, passages_read: x.passages_read, times_read: x.visits, read_again: x.rereads })))]);
  files.push(['activity.csv', activityCsv({ events: all, visits: [], marks, namesOf, labelOf })]);
  if (R.moves.length) {
    files.push(['passages.csv', csv(R.passages.map((x) => ({ passage: nameOf(x.block), block_id: x.block, type: x.type, section: secName(x.section),
      seconds_reading: sec10(x.active_ms), times_read: x.visits, read_again: x.rereads, starts_with: textOf.get(x.block) || '' })))]);
    files.push(['moves.csv', csv(R.moves.map((x) => ({ step: x.n, sitting: x.sitting ?? '', unit: x.unit, kind: x.kind,
      section: secName(x.section), move: x.move, direction: x.dir || '', distance: x.distance ?? '', new_section: x.section_change,
      via_section_list: x.via === 'list', text_mentions_figure: x.mentioned == null ? '' : x.mentioned,
      clock_utc: new Date(x.start).toISOString(), seconds: sec10(x.active_ms), block_id: x.block })))]);
  }
  if ((R.screens || []).length) files.push(['screens.csv', csv(R.screens.map((x, k) => ({ step: k + 1, sitting: x.sitting ?? '',
    top_of_screen: nameOf(x.top), section: secName(x.section), figures_on_screen: x.figures.map(nameOf).join('; '), tables_on_screen: x.tables.map(nameOf).join('; '),
    place_in_paper_pct: Math.round(x.y * 1000) / 10, screen_height_pct: Math.round(x.h * 1000) / 10,
    clock_utc: new Date(x.start).toISOString(), seconds: sec10(x.active_ms) })))]);
  const sessionIds = [...new Set(all.map((e) => e.session_id))];
  const sittings = sessionIds.map((id) => ({ id, ev: all.filter((e) => e.session_id === id) })).sort((x, y) => x.ev[0].t_client - y.ev[0].t_client);
  for (const [k, x] of sittings.entries()) {
    const rows = sessionTimeline(x.ev, names, { settleMs: P.settle_ms, labelOf });
    files.push([`sitting_${k + 1}_${ymd(x.ev[0].t_client)}/timeline.csv`, csv(timelineCsvRows(rows, names))]);
  }
  // the same measures as lines of text
  const lines = [`  ${glance(S)}`];
  for (const m of used) lines.push(`  ${m.group} ${m.name}: ${fmtMeasure(m, S[m.key])}${m.noun ? ' ' + plural(m.noun, S[m.key] ?? 0) : ''}${m.more && m.more(S, P) ? ` (${m.more(S, P)})` : ''}`);
  const order = (R.section_runs || []).map((x) => secName(x.section));
  if (order.length) lines.push(`  Order of the sections: ${order.join(' → ')}`);
  for (const x of R.sittings) lines.push(`  Sitting ${x.n}: ${x.date}, ${Math.round(x.active_ms / 6000) / 10} min reading${x.break_before_ms != null ? `, after a break of ${Math.round(x.break_before_ms / 6000) / 10} min` : ''}; ${ENDED_CSV[x.end_reason] || x.end_reason || 'still open'}`);
  return { files, lines };
}

export const PAPER_README = `One participant's reading of one paper.

summary.txt          the measures in plain words
measures.csv         the same measures: group, value, in words, details, how each is counted
section_order.csv    the sections in the order they were read: each stretch in a section, how they got there (in order, back, ahead, on again) and how (scrolling or the list of sections)
jumps.csv            each change of section that was not in order: when (seconds into the sitting), from, to, direction, whether that section had been read already, how
sittings.csv         each sitting: date, times, minutes reading, break before it
figures.csv          each figure: times enlarged, time in the large viewer, zoom steps, time in focus or on screen
tables.csv           each table: the same
sections.csv         time in each section
activity.csv         everything they did with this paper, oldest first
passages.csv, moves.csv    one column: each passage read, and every move of the card
screens.csv          two columns: each place the screen stayed
sitting_N_<date>/timeline.csv   what they did in that sitting, section by section

A section counts as read once at least 1.5 s were spent in it: in one column, a passage of it under the card; in two columns, a screen it fills most of.
`;

