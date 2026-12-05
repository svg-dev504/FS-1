// The measures the dashboard shows, in plain words, in the order of the study
// plan's behavioural data: A document navigation and inspection, B text-figure
// navigation, C reading continuity, D the marks. Only what the plan asks for.
// The numbers come from analytics.js (the Python analysis gives the same
// values); this file only names and explains them.
import { fmtDur } from './charts.js';

export const GROUPS = {
  A: { title: 'Navigation', question: 'How did they move through the paper?' },
  B: { title: 'Text and figures', question: 'How did they move between the text, the figures and the tables?' },
  C: { title: 'Continuity', question: 'How continuous was the reading?' },
  D: { title: 'Marks', question: 'What did they mark as difficult?' },
};

const pct = (v) => (v == null ? '–' : `${Math.round(v * 100)}%`);
const sec = (P) => `${(P.settle_ms ?? 1500) / 1000} s`;
const fmtPx = (v) => (v >= 10000 ? `${Math.round(v / 1000)}k px` : `${v ?? 0} px`);

// key: field of the analysis summary; noun: what the number counts (shown
// after it). explain(P): how it is counted (P: the analysis settings);
// more(S, P): a second line from other fields of the same summary.
// only: 'card' for measures of the card (one column), 'screen' for measures of
// what was on screen that stand in for them in two columns (no card). Which
// one a reading has is decided by what was recorded (reading_basis): two-column
// readings made before 4 Dec 2026 have the card.
const n = (v) => v ?? 0;
// "1 turn", "2 turns", "0 switches"
export const plural = (word, v) => (v === 1 ? word : /(ch|sh|s|x)$/.test(word) ? `${word}es` : `${word}s`);
const c = (v, word) => `${n(v)} ${plural(word, n(v))}`;
const tie = (k) => (k > 1 ? ` (tied with ${k - 1} other ${plural('figure', k - 1)})` : '');
export const MEASURES = [
  // A. Document navigation: the order of the sections
  { key: 'in_order_share', group: 'A', name: 'Read in order', unit: '%',
    explain: (P) => `Share of the changes of section that went on to the next section not read yet. A section counts as read once they spent at least ${sec(P)} in it (one column: a passage of it under the card; two columns: a screen it fills most of). 100% means read straight through.`,
    more: (S) => (S.section_moves ? `${S.read_in_order ? 'yes, in order' : 'not in order'}: ${n(S.in_order_moves)} of ${c(S.section_moves, 'change')} of section · sections read: ${n(S.sections_read)} of ${S.sections_total ?? '?'}` : 'no change of section yet') },
  { key: 'jumps', group: 'A', name: 'Jumps to another section', noun: 'jump',
    explain: () => 'Changes of section that were not in order: back to an earlier section, ahead past sections not read yet, or on again to a section already read (after going back).',
    more: (S) => (S.jumps ? `${n(S.jumps_back)} back · ${n(S.jumps_ahead)} ahead · ${n(S.jumps_return)} on again · ${n(S.jumps_list)} with the list of sections, ${n(S.jumps_scroll)} by scrolling` : '') },
  { key: 'back_to_read', group: 'A', name: 'Going back to a section already read', noun: 'time',
    explain: () => 'Jumps back to an earlier section they had already read.',
    more: (S) => (S.back_to_read ? `${n(S.back_to_read_scroll)} by scrolling, ${n(S.back_to_read_list)} with the list of sections` : '') },
  { key: 'scroll_px', group: 'A', name: 'Scroll distance', unit: 'px',
    explain: () => 'How far the paper was scrolled, up and down added together (screen pixels).' },

  // B. Text-figure navigation
  { key: 'moves_to_figure', group: 'B', only: 'card', name: 'Text → figure', noun: 'move',
    explain: () => 'Moves from a passage straight to a figure (or its caption).',
    more: (S) => `${n(S.moves_to_figure_mentioned)} of them from a passage that mentions that figure` },
  { key: 'moves_to_text', group: 'B', only: 'card', name: 'Figure → text', noun: 'move',
    explain: () => 'Moves from a figure (or its caption) straight to a passage.',
    more: (S) => `${n(S.moves_to_text_mentioned)} of them to a passage that mentions that figure` },
  { key: 'repeated_crossrefs', group: 'B', only: 'card', name: 'Repeated cross-referencing', noun: 'passage–figure pair',
    explain: () => 'Pairs of one passage and one figure they moved between, one straight after the other, at least twice (either way).',
    more: (S) => (S.repeated_crossrefs ? `${c(S.repeated_crossref_moves, 'move')} between them in all` : '') },
  { key: 'go_backs_to_figure', group: 'B', only: 'screen', name: 'Going back to a figure', noun: 'time',
    explain: () => 'Times they scrolled back up above the furthest place read so far and that brought on screen a figure that was not on the furthest screen.',
    more: (S) => (S.go_backs_to_figure ? `to ${c(S.figures_gone_back_to, 'different figure')}` : '') },
  { key: 'repeated_figure_go_backs', group: 'B', only: 'screen', name: 'Repeated going back to a figure', noun: 'figure',
    explain: () => 'Figures they went back to at least twice: the two-column form of repeated cross-referencing.' },
  { key: 'figure_view_returns', group: 'B', only: 'screen', name: 'Figures back on screen', noun: 'return',
    explain: (P) => `Times a figure came on screen again after it had left it (at least half of it in view, each screen held at least ${sec(P)}).` },
  { key: 'figure_view_s', group: 'B', only: 'screen', name: 'Time with figures on screen', unit: 'dur',
    explain: () => 'Time a figure was on screen (at least half of it in view), all figures together; time in the large viewer is counted below.',
    more: (S) => `figures on screen at all: ${n(S.figures_seen)} of ${n(S.figures_total)}` },
  { key: 'figure_returns', group: 'B', only: 'card', name: 'Figures returned to', noun: 'return visit',
    explain: (P) => `Times a figure came into focus again after its first visit (each visit held at least ${sec(P)}).`,
    more: (S) => (S.most_returned ? `most: ${S.most_returned}, ${c(S.most_returned_n, 'return visit')}${tie(S.most_returned_tied)}` : '') },
  { key: 'figure_focus_s', group: 'B', only: 'card', name: 'Time on figures', unit: 'dur',
    explain: () => 'Time with a figure (or its caption) in focus while reading, all figures together; time in the large viewer is counted below.',
    more: (S) => `figures read: ${n(S.figures_seen)} of ${n(S.figures_total)}` },
  { key: 'figure_viewer_opens', group: 'B', name: 'Figures enlarged', noun: 'enlargement',
    explain: () => 'Times they opened a figure in the large viewer to inspect it.',
    more: (S) => (S.figure_viewer_opens ? `${c(S.figures_enlarged, 'figure')} · ${fmtDur((S.figure_enlarged_s || 0) * 1000)} in the viewer · ${c(S.zoom_ops_figure, 'zoom step')} there` : '') },
  { key: 'figure_zoom_ins', group: 'B', name: 'Zooming in on figures', noun: 'zoom-in',
    explain: () => 'Times they made a figure larger in the large viewer (one pinch, wheel turn or button press, ending larger, counts once).',
    more: (S) => (S.figure_zoom_ins ? `${c(S.zoom_ops_figure, 'zoom step')} in all, in and out` : '') },
  { key: 'table_viewer_opens', group: 'B', name: 'Tables enlarged', noun: 'enlargement',
    explain: () => 'Times they opened a table in the large viewer to inspect it.',
    more: (S) => (S.table_viewer_opens ? `${n(S.tables_enlarged)} of ${c(S.tables_total, 'table')} · ${fmtDur((S.table_enlarged_s || 0) * 1000)} in the viewer · ${c(S.zoom_ops_table, 'zoom step')} there` : `${c(S.tables_total, 'table')} in the paper`) },

  // C. Reading continuity
  { key: 'active_min', group: 'C', name: 'Reading time', unit: 'min',
    explain: () => 'Time the paper was open, in view and in use, over all sittings. Time in other tabs, long spells without input, and quick scrolling past (screens held less than the settle time) are left out.',
    more: (S) => `paper open: ${n(S.sittings_min)} min in all` },
  { key: 'avg_sitting_min', group: 'C', name: 'Reading time per sitting (average)', unit: 'min',
    explain: () => 'Reading time divided by the number of sittings.',
    more: (S) => (S.sittings > 1 ? `over ${c(S.sittings, 'sitting')}` : 'one sitting: the same as the reading time') },
  { key: 'sittings', group: 'C', name: 'Sittings', noun: 'sitting',
    explain: () => 'Separate times they opened the paper (closing it ends a sitting).',
    more: (S) => (S.sittings > 1 ? (S.same_day ? 'all on one day' : `over ${S.days} days`) : '') },
  { key: 'break_total_min', group: 'C', name: 'Breaks between sittings', unit: 'min',
    explain: () => 'Time between sittings, with the paper closed.',
    more: (S) => c(S.breaks, 'break') },
  { key: 'pauses', group: 'C', name: 'Pauses inside sittings', noun: 'pause',
    explain: (P) => `Spells of more than ${Math.round(((P.pause_s ?? 120) / 60) * 10) / 10} min with no input while the paper was open. No input is not the same as not reading: they may read without scrolling.`,
    more: (S) => (S.pauses ? `${S.pause_total_min} min in all` : '') },
  { key: 'median_resumption_s', group: 'C', name: 'Time to resume (median)', unit: 's',
    explain: () => 'From opening the paper again, or coming back to its tab, to their first action.',
    more: (S) => (S.resumptions_with_lookback ? `went back to earlier content first: ${c(S.resumptions_with_lookback, 'time')}` : '') },

  // D. Marks
  { key: 'annotations', group: 'D', name: 'Marks', noun: 'mark',
    explain: () => 'Marks and sticky notes they left in step 2 (marking what was difficult).' },
];

// A measure's name with its unit, for column headers: "Moves back (×)",
// "Reading time (min)". In a CSV the time columns are plain seconds.
export function nameWithUnit(m, { csv = false } = {}) {
  if (m.unit === 'text') return m.name;
  const u = m.unit === 'dur' ? (csv ? 's' : 'time') : m.unit === '%' ? '%' : m.unit || (m.noun ? (csv ? 'count' : '×') : null);
  if (!u) return m.name;
  return m.name.endsWith(')') ? `${m.name.slice(0, -1)}, ${u})` : `${m.name} (${u})`;   // "Time to resume (median, s)"
}

// Whether a reading has the card ('card') or only what was on screen ('screen').
export const basisOf = (S) => S.reading_basis || (S.layout === 'two' ? 'screen' : 'card');
// Whether a measure applies to a reading (S: its summary).
export const applies = (m, S) => !m.only || m.only === basisOf(S);

// A cell of the side-by-side table.
export function fmtCell(m, S) { return applies(m, S) ? fmtMeasure(m, S[m.key]) : "–"; }

export function fmtMeasure(m, v) {
  if (v == null || Number.isNaN(v)) return '–';
  if (m.unit === 'text') return String(v);
  if (m.unit === '%') return pct(v);
  if (m.unit === 'min') return v >= 120 ? fmtDur(v * 60000) : `${v} min`;
  if (m.unit === 's') return `${v} s`;
  if (m.unit === 'dur') return fmtDur(v * 1000);
  if (m.unit === 'px') return fmtPx(v);
  return String(Math.round(v * 100) / 100);
}

// One line a person can read at a glance.
export function glance(S) {
  const k = S.sittings || 0;
  return [S.layout === 'two' ? 'two columns' : S.layout === 'one' ? 'one column' : 'pages (earlier reader)',
    `${S.active_min ?? 0} min of reading in ${k} ${plural('sitting', k)}${k > 1 ? (S.same_day ? ' on one day' : ` over ${S.days} days`) : ''}`,
    `read ${S.sections_read ?? 0} of ${S.sections_total ?? '?'} sections`,
    S.finished ? 'finished reading' : S.sections_read ? 'still reading' : 'not started',
    `${S.annotations ?? 0} ${plural('mark', S.annotations ?? 0)}`].join(' · ');
}
