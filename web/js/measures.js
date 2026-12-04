// The measures the dashboard shows, in plain words, grouped as in the study
// plan (A document navigation, B text-figure navigation, C reading
// continuity). The numbers come from analytics.js (the Python analysis gives
// the same values); this file only names and explains them.
import { fmtDur } from './charts.js';

export const GROUPS = {
  A: { title: 'Navigation', question: 'How did they move through the paper?' },
  B: { title: 'Text and figures', question: 'How did they move between the text, the figures and their captions?' },
  C: { title: 'Continuity', question: 'How continuous was the reading?' },
};

const pct = (v) => (v == null ? '–' : `${Math.round(v * 100)}%`);
const sec = (P) => `${(P.settle_ms ?? 1500) / 1000} s`;
const fmtPx = (v) => (v >= 10000 ? `${Math.round(v / 1000)}k px` : `${v ?? 0} px`);

// key: field of the analysis summary; noun: what the number counts (shown
// after it). explain(P) uses the analysis settings; more(S, P) adds a second
// line from other fields of the same summary. A "unit" is a passage, a
// figure or a figure's caption, each brought into focus on its own.
const n = (v) => v ?? 0;
// "1 turn", "2 turns", "0 switches"
export const plural = (word, v) => (v === 1 ? word : /(ch|sh|s|x)$/.test(word) ? `${word}es` : `${word}s`);
const c = (v, word) => `${n(v)} ${plural(word, n(v))}`;
const tie = (k) => (k > 1 ? ` · tied with ${k - 1} other ${plural('figure', k - 1)}; the first in the paper is named` : '');
export const MEASURES = [
  { key: 'page_turns', group: 'A', name: 'Page turns', noun: 'turn',
    explain: () => 'Every time they went to another page with Next / Previous or ← / →, quick flips included.',
    more: (S) => `${n(S.forward_turns)} forward, ${n(S.backward_turns)} back${S.turns_per_min != null ? ` · ${S.turns_per_min} turns per minute of reading` : ''}` },
  { key: 'page_revisits', group: 'A', name: 'Returns to a page', noun: 'return',
    explain: (P) => `Times they came back to a page they had already been on, and stayed on it at least ${sec(P)}.`,
    more: (S, P) => `${c(S.settled_backward, 'turn')} back to an earlier page that they stayed on (≥ ${sec(P)})` },
  { key: 'within_page_moves', group: 'A', name: 'Passage changes within a page', noun: 'change',
    explain: () => 'Times the passage in focus changed without a page turn: they scrolled, or pressed ↓ / ↑, to another passage on the same page. Brief passes included.',
    more: (S) => `${n(S.passage_back)} of all ${n(S.passage_moves)} passage changes went up to an earlier passage · mouse wheel / trackpad: ${fmtPx(S.wheel_px)}${S.scroll_px ? ` · page actually scrolled: ${fmtPx(S.scroll_px)}` : ''}` },
  { key: 'passage_rereads', group: 'A', name: 'Passages read again', noun: 'return visit',
    explain: (P) => `Times they came back to a passage they had already read. Every visit counted here was held in focus at least ${sec(P)}.`,
    more: (S) => `to ${n(S.passages_reread)} different ${plural('passage', n(S.passages_reread))} · passages read at all: ${n(S.passages_read)} of ${S.passages_total ?? '?'}` },
  { key: 'moves', group: 'A', name: 'Moves between units', noun: 'move',
    explain: (P) => `Moves of the focus from one unit (a passage, a figure or a caption) to another, each unit held at least ${sec(P)}. Listed one by one under “Every move”.`,
    more: (S) => `text: ${n(S.moves_next)} to the next passage, ${n(S.moves_skip_ahead)} skipping ahead, ${n(S.moves_back)} back to an earlier passage · text → figure: ${n(S.moves_to_figure)} · figure → text: ${n(S.moves_to_text)} · figure ↔ its caption: ${n(S.figure_caption_switches)} · figure → another figure: ${n(S.moves_figure_to_figure)}` },
  { key: 'section_changes', group: 'A', name: 'Section changes', noun: 'change',
    explain: () => 'Moves (counted as above) from a passage in one section to the next passage they read in another section; figures read in between are skipped over.',
    more: (S) => `out of ${c(S.moves, 'move')} between units` },
  { key: 'median_passage_s', group: 'A', name: 'Time per passage (median)', unit: 's',
    explain: () => 'Half the passages they read had less time in focus than this, half had more (all visits to a passage added up).',
    more: (S) => `per page (median): ${S.median_page_s ?? '–'} s · pages reached: ${n(S.pages_seen)} of ${S.n_pages ?? '?'} · section with the most time: ${S.top_section ?? '–'}` },

  { key: 'moves_to_figure', group: 'B', name: 'Text → figure', noun: 'move',
    explain: () => 'Moves of the focus from a passage of text straight to a figure or its caption. “Mentioned” means the passage refers to that figure (e.g. “see Figure 3”): a cross-reference.',
    more: (S) => `${n(S.moves_to_figure_mentioned)} of them from a passage that mentions that figure · figure → text: ${n(S.moves_to_text)}, ${n(S.moves_to_text_mentioned)} of them to a passage that mentions it` },
  { key: 'figure_caption_switches', group: 'B', name: 'Figure ↔ its caption', noun: 'switch',
    explain: () => 'Moves between a figure and its own caption, either way. Each is blurred until it is in focus, so every look across is counted.',
    more: (S) => `figure → another figure: ${c(S.moves_figure_to_figure, 'move')}` },
  { key: 'text_to_figure', group: 'B', name: 'Page turns to a mentioned figure', noun: 'turn',
    explain: () => 'Page turns from a page whose text mentions a figure to the page that shows that figure (counted by pages, not by focus).',
    more: (S) => `the other way, from a figure’s page to a page that mentions it: ${c(S.figure_to_text, 'turn')}` },
  { key: 'figure_revisits', group: 'B', name: 'Returns to a figure’s page', noun: 'return',
    explain: () => 'Times they came back to a page holding a figure they had already seen there.',
    more: (S) => `figures seen: ${n(S.figures_seen)} of ${n(S.figures_total)}` },
  { key: 'crossref_returns', group: 'B', name: 'Repeated cross-referencing', noun: 'repeat',
    explain: () => 'Times they went from the same page of text to the same figure again (the first trip is not counted).',
    more: (S) => `${c(S.crossref_pairs, 'text page → figure pair')} visited more than once` },
  { key: 'figure_viewer_opens', group: 'B', name: 'Figure enlargements', noun: 'enlargement',
    explain: () => 'Times they opened a figure in the large viewer (to zoom and pan), all figures together.',
    more: (S) => (!S.most_enlarged ? 'no figure enlarged' : S.most_enlarged_tied > 1 ? `no single figure most: ${S.most_enlarged_tied} figures ${S.most_enlarged_n === 1 ? 'once' : `${S.most_enlarged_n} times`} each` : `most often: ${S.most_enlarged} (${c(S.most_enlarged_n, 'time')})`) },
  { key: 'figure_enlarged_s', group: 'B', name: 'Time figures were enlarged', unit: 'dur',
    explain: () => 'Time with a figure open in the large viewer, all figures together.',
    more: (S) => `${c(S.zoom_ops_figure, 'zoom step')} inside the viewer` },
  { key: 'most_returned', group: 'B', name: 'Figure returned to most', unit: 'text',
    explain: (P) => `The figure they came back to most often: return visits in focus, each held at least ${sec(P)} (the first visit not counted).`,
    more: (S) => (!S.most_returned ? 'no figure read a second time' : `${c(S.most_returned_n, 'return visit')}${tie(S.most_returned_tied)}`) },
  { key: 'most_crossref', group: 'B', name: 'Most cross-referenced figure', unit: 'text',
    explain: () => 'The figure with the most moves between it and a passage that mentions it, either way (text → figure, figure → text).',
    more: (S) => (!S.most_crossref ? 'no move between a figure and a passage that mentions it' : `${c(S.most_crossref_n, 'move')}${tie(S.most_crossref_tied)}`) },

  { key: 'active_min', group: 'C', name: 'Reading time', unit: 'min',
    explain: () => 'Time the paper was open, in view and in use, over all sittings. Time in other tabs and long idle spells are left out.',
    more: (S) => `paper open: ${n(S.sittings_min)} min in all (idle time and other tabs included)` },
  { key: 'sittings', group: 'C', name: 'Sittings', noun: 'sitting',
    explain: () => 'Separate times they opened the paper (closing it ends a sitting).',
    more: (S) => (S.sittings ? (S.same_day ? 'all on one day' : `over ${S.days} days`) : '') },
  { key: 'break_total_min', group: 'C', name: 'Breaks between sittings', unit: 'min',
    explain: (P) => `Time between sittings (the paper closed). Pauses of more than ${Math.round((P.pause_s ?? 120) / 60 * 10) / 10} min without input inside a sitting are counted separately.`,
    more: (S) => `${c(S.breaks, 'break')} · inside sittings: ${c(S.pauses, 'pause')} without input` },
  { key: 'median_resumption_s', group: 'C', name: 'Time to resume (median)', unit: 's',
    explain: () => 'From opening the paper again, or coming back to its tab, to their first action; the median over all such returns.',
    more: (S) => `turned back a page first: ${c(S.resumptions_with_lookback, 'time')}` },
];

// A measure's name with its unit, for column headers: "Page turns (×)",
// "Reading time (min)". In a CSV the time columns are plain seconds.
export function nameWithUnit(m, { csv = false } = {}) {
  if (m.unit === 'text') return m.name;
  const u = m.unit === 'dur' ? (csv ? 's' : 'time') : m.unit === '%' ? '%' : m.unit || (m.noun ? (csv ? 'count' : '×') : null);
  if (!u) return m.name;
  return m.name.endsWith(')') ? `${m.name.slice(0, -1)}, ${u})` : `${m.name} (${u})`;   // "Time per passage (median, s)"
}

// A cell of the side-by-side table: a named figure also shows its count.
export function fmtCell(m, S) {
  const v = S[m.key];
  if (m.unit !== 'text' || v == null) return fmtMeasure(m, v);
  const k = S[`${m.key}_tied`] || 1;
  return `${v}${k > 1 ? ` + ${k - 1} tied` : ''} (${S[`${m.key}_n`]}×)`;
}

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

// One sentence a person can read at a glance.
export function glance(S) {
  const n = S.sittings || 0;
  const bits = [`${S.active_min ?? 0} min of reading in ${n} sitting${n === 1 ? '' : 's'}${n > 1 ? (S.same_day ? ' on one day' : ` over ${S.days} days`) : ''}`,
    `${S.page_turns ?? 0} page turns (${S.backward_turns ?? 0} back)`,
    `read ${S.pages_seen ?? 0} of ${S.n_pages ?? '?'} pages`,
    `${S.passage_rereads ?? 0} passages read again`];
  if (S.top_section) bits.push(`most time in ${S.top_section}`);
  if (S.figures_total) bits.push(`${S.moves_to_figure ?? 0} moves from text to a figure`);
  bits.push(S.finished ? 'said they finished' : S.last_page ? `last on page ${S.last_page}` : 'not started');
  bits.push(`${S.annotations ?? 0} mark${S.annotations === 1 ? '' : 's'}`);
  return bits.join(' · ');
}
