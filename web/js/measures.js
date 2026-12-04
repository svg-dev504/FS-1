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
// only: 'one' for measures of the card (one column), 'two' for measures of
// what was on screen that stand in for them in two columns (no card).
const n = (v) => v ?? 0;
// "1 turn", "2 turns", "0 switches"
export const plural = (word, v) => (v === 1 ? word : /(ch|sh|s|x)$/.test(word) ? `${word}es` : `${word}s`);
const c = (v, word) => `${n(v)} ${plural(word, n(v))}`;
const tie = (k) => (k > 1 ? ` (tied with ${k - 1} other ${plural('figure', k - 1)})` : '');
export const MEASURES = [
  // A. Document navigation and inspection
  { key: 'moves', group: 'A', only: 'one', name: 'Moves between passages', noun: 'move',
    explain: (P) => `Times the passage in focus changed to another one and stayed at least ${sec(P)} (scrolling past does not count). Figures, captions and tables count as passages here.`,
    more: (S) => `${S.moves_per_min ?? '–'} per minute of reading · ${n(S.moves_next)} on to the next passage, ${n(S.moves_skip_ahead)} skipping ahead` },
  { key: 'moves_back', group: 'A', only: 'one', name: 'Moves back', noun: 'move',
    explain: () => 'Moves from a passage of text back to an earlier passage of text.',
    more: (S) => `out of ${c(S.moves, 'move')}` },
  { key: 'passage_rereads', group: 'A', only: 'one', name: 'Passages read again', noun: 'return visit',
    explain: (P) => `Times they came back to a passage they had already read (each visit held at least ${sec(P)}).`,
    more: (S) => `to ${n(S.passages_reread)} different ${plural('passage', n(S.passages_reread))} · passages read at all: ${n(S.passages_read)} of ${S.passages_total ?? '?'}` },
  { key: 'screen_moves', group: 'A', only: 'two', name: 'Moves of the screen', noun: 'move',
    explain: (P) => `Times the screen stopped at a new place and stayed there at least ${sec(P)}. Two columns have no card (which column is being read cannot be known), so moves are counted between screens.`,
    more: (S) => `${S.screen_moves_per_min ?? '–'} per minute of reading · ${c(S.screen_moves_back, 'move')} back up the paper (more than a quarter of a screen) · passages on screen at all: ${n(S.passages_seen)} of ${S.passages_total ?? '?'}` },
  { key: 'go_backs', group: 'A', name: 'Going back', noun: 'time',
    explain: (P) => `Times they went back above the furthest place read so far, far enough that none of that screen was still in view, and stayed at least ${sec(P)} (by scrolling or with the list); it ends when they come back to that place.`,
    more: (S) => (S.go_backs ? `${fmtDur((S.go_back_s || 0) * 1000)} in all · came back ${c(S.go_backs_returned, 'time')}` : '') },
  { key: 'section_jumps', group: 'A', name: 'Jumps with the list of sections', noun: 'jump',
    explain: () => 'Times they picked a section in the list beside the paper and went straight to it.',
    more: (S) => (!S.section_jumps ? 'the list was not used' : `${n(S.section_jumps_back)} back to an earlier section, ${n(S.section_jumps_ahead)} ahead`) },
  { key: 'scroll_px', group: 'A', name: 'Scroll distance', unit: 'px',
    explain: () => 'How far the paper was scrolled, up and down added together (screen pixels).' },
  { key: 'zoom_ops_page', group: 'A', name: 'Zooming the page', noun: 'zoom step',
    explain: () => 'Times they made the whole paper larger or smaller (Ctrl + / −, Ctrl and the wheel, or the buttons).',
    more: (S) => (S.zoom_ops_page ? `size changes added up: ${S.zoom_magnitude_page} (1 = twice or half the size)` : '') },

  // B. Text-figure navigation
  { key: 'moves_to_figure', group: 'B', only: 'one', name: 'Text → figure', noun: 'move',
    explain: () => 'Moves from a passage straight to a figure (or its caption).',
    more: (S) => `${n(S.moves_to_figure_mentioned)} of them from a passage that mentions that figure` },
  { key: 'moves_to_text', group: 'B', only: 'one', name: 'Figure → text', noun: 'move',
    explain: () => 'Moves from a figure (or its caption) straight to a passage.',
    more: (S) => `${n(S.moves_to_text_mentioned)} of them to a passage that mentions that figure` },
  { key: 'repeated_crossrefs', group: 'B', only: 'one', name: 'Repeated cross-referencing', noun: 'passage–figure pair',
    explain: () => 'Pairs of one passage and one figure they moved between, one straight after the other, at least twice (either way).',
    more: (S) => (S.repeated_crossrefs ? `${c(S.repeated_crossref_moves, 'move')} between them in all` : '') },
  { key: 'go_backs_to_figure', group: 'B', only: 'two', name: 'Going back to a figure', noun: 'time',
    explain: () => 'Times going back (above) brought a figure on screen that was not on the furthest screen read so far.',
    more: (S) => (S.go_backs_to_figure ? `to ${c(S.figures_gone_back_to, 'different figure')}` : '') },
  { key: 'repeated_figure_go_backs', group: 'B', only: 'two', name: 'Repeated going back to a figure', noun: 'figure',
    explain: () => 'Figures they went back to at least twice: the two-column form of repeated cross-referencing.' },
  { key: 'figure_view_returns', group: 'B', only: 'two', name: 'Figures back on screen', noun: 'return',
    explain: (P) => `Times a figure came on screen again after it had left it (at least half of it in view, each screen held at least ${sec(P)}).` },
  { key: 'figure_view_s', group: 'B', only: 'two', name: 'Time with figures on screen', unit: 'dur',
    explain: () => 'Time a figure was on screen (at least half of it in view), all figures together; time in the large viewer is counted below.',
    more: (S) => `figures on screen at all: ${n(S.figures_seen)} of ${n(S.figures_total)}` },
  { key: 'figure_returns', group: 'B', only: 'one', name: 'Figures returned to', noun: 'return visit',
    explain: (P) => `Times a figure came into focus again after its first visit (each visit held at least ${sec(P)}).`,
    more: (S) => (S.most_returned ? `most: ${S.most_returned}, ${c(S.most_returned_n, 'return visit')}${tie(S.most_returned_tied)}` : '') },
  { key: 'figure_focus_s', group: 'B', only: 'one', name: 'Time on figures', unit: 'dur',
    explain: () => 'Time with a figure (or its caption) in focus while reading, all figures together; time in the large viewer is counted below.',
    more: (S) => `figures read: ${n(S.figures_seen)} of ${n(S.figures_total)}` },
  { key: 'figure_viewer_opens', group: 'B', name: 'Figures enlarged', noun: 'enlargement',
    explain: () => 'Times they opened a figure in the large viewer to inspect it.',
    more: (S) => (S.figure_viewer_opens ? `${c(S.figures_enlarged, 'figure')} · ${fmtDur((S.figure_enlarged_s || 0) * 1000)} in the viewer · ${c(S.zoom_ops_figure, 'zoom step')} there` : '') },
  { key: 'table_viewer_opens', group: 'B', name: 'Tables enlarged', noun: 'enlargement',
    explain: () => 'Times they opened a table in the large viewer to inspect it.',
    more: (S) => (S.table_viewer_opens ? `${n(S.tables_enlarged)} of ${c(S.tables_total, 'table')} · ${fmtDur((S.table_enlarged_s || 0) * 1000)} in the viewer · ${c(S.zoom_ops_table, 'zoom step')} there` : `${c(S.tables_total, 'table')} in the paper`) },

  // C. Reading continuity
  { key: 'active_min', group: 'C', name: 'Reading time', unit: 'min',
    explain: () => 'Time the paper was open, in view and in use, over all sittings. Time in other tabs, long spells without input, and quick scrolling past (screens held less than the settle time) are left out.',
    more: (S) => `paper open: ${n(S.sittings_min)} min in all` },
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

// Whether a measure applies to a reading in this layout.
export const forLayout = (m, layout) => !m.only || (m.only === 'two' ? layout === 'two' : layout !== 'two');

// A cell of the side-by-side table.
export function fmtCell(m, S) { return forLayout(m, S.layout) ? fmtMeasure(m, S[m.key]) : "–"; }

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
    S.layout === 'two' ? `${S.passages_seen ?? 0} of ${S.passages_total ?? '?'} passages on screen` : `read ${S.passages_read ?? 0} of ${S.passages_total ?? '?'} passages`,
    S.finished ? 'finished reading' : S.passages_read || S.passages_seen ? 'still reading' : 'not started',
    `${S.annotations ?? 0} ${plural('mark', S.annotations ?? 0)}`].join(' · ');
}
