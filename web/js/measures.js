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

// key: field of the analysis summary. explain(P) uses the analysis settings.
// more(S) adds a second line from other fields of the same summary.
export const MEASURES = [
  { key: 'page_turns', group: 'A', name: 'Page turns',
    explain: () => 'Every time they turned to another page (quick flips included).',
    more: (S) => `${S.forward_turns ?? 0} forward · ${S.backward_turns ?? 0} back${S.turns_per_min != null ? ` · ${S.turns_per_min} per min` : ''}` },
  { key: 'page_revisits', group: 'A', name: 'Returns to pages',
    explain: (P) => `Times they came back to a page they had already read (stayed at least ${sec(P)}).`,
    more: (S) => `${S.settled_backward ?? 0} moves back to an earlier page` },
  { key: 'within_page_moves', group: 'A', name: 'Moves within pages',
    explain: () => 'Steps from one passage to another on the same page (scrolling or ↓ / ↑) — the scrolling inside a page.',
    more: (S) => `${S.passage_back ?? 0} of all passage moves went back · wheel ${fmtPx(S.wheel_px)}${S.scroll_px ? ` · page scrolled ${fmtPx(S.scroll_px)}` : ''}` },
  { key: 'passage_rereads', group: 'A', name: 'Passages read again',
    explain: (P) => `Times they came back to a passage they had already read (stayed at least ${sec(P)}).`,
    more: (S) => `${S.passages_reread ?? 0} different passages · read ${S.passages_read ?? 0} of ${S.passages_total ?? '?'}` },
  { key: 'moves', group: 'A', name: 'Moves',
    explain: (P) => `Moves from one unit of the paper to another (a passage, a figure or a caption), each held at least ${sec(P)}. Listed one by one under “Every move”.`,
    more: (S) => `${S.moves_next ?? 0} to the next passage · ${S.moves_skip_ahead ?? 0} skipped ahead · ${S.moves_back ?? 0} back` },
  { key: 'section_changes', group: 'A', name: 'Section changes',
    explain: () => 'Times the passage they read was in a different section from the passage they read before it.',
    more: (S) => `${S.moves_back ?? 0} moves back to an earlier passage` },
  { key: 'median_passage_s', group: 'A', name: 'Time per passage', unit: 's',
    explain: () => 'Typical (median) time a passage was in focus, all visits to it together.',
    more: (S) => `most time in: ${S.top_section ?? '–'} · per page ${S.median_page_s ?? '–'} s · read ${S.pages_seen ?? 0} of ${S.n_pages ?? '?'} pages` },

  { key: 'figure_caption_switches', group: 'B', name: 'Figure ↔ caption',
    explain: () => 'Moves between a figure and its own caption. Each is blurred until it is in focus, so every switch is counted.',
    more: (S) => `${S.moves_to_figure ?? 0} moves from the text to a figure · ${S.moves_to_text ?? 0} back to the text` },
  { key: 'text_to_figure', group: 'B', name: 'Text → figure page',
    explain: () => 'Page turns from a page that mentions a figure to the page that shows it.',
    more: (S) => `${S.figure_to_text ?? 0} moves back from a figure to the text that mentions it` },
  { key: 'figure_revisits', group: 'B', name: 'Figure revisits',
    explain: () => 'Times they came back to a page with a figure they had already seen.',
    more: (S) => `${S.figures_seen ?? 0} of ${S.figures_total ?? 0} figures seen` },
  { key: 'crossref_returns', group: 'B', name: 'Back-and-forth',
    explain: () => 'Times they went to the same figure again from the same page of text (repeated cross-referencing).',
    more: (S) => `${S.crossref_pairs ?? 0} text–figure pair(s)` },
  { key: 'figure_enlarged_s', group: 'B', name: 'Figures enlarged', unit: 'dur',
    explain: () => 'Time with a figure opened large (to zoom and pan).',
    more: (S) => `opened ${S.figure_viewer_opens ?? 0}× · ${S.zoom_ops_figure ?? 0} zoom steps` },

  { key: 'active_min', group: 'C', name: 'Reading time', unit: 'min',
    explain: () => 'Time the paper was open, in view and in use, over all sittings. Time in other tabs and long idle spells are left out.',
    more: (S) => `${S.sittings_min ?? 0} min with the paper open` },
  { key: 'sittings', group: 'C', name: 'Sittings',
    explain: () => 'Separate times they opened the paper (closing it ends a sitting).',
    more: (S) => (S.sittings ? (S.same_day ? 'all on one day' : `over ${S.days} days`) : '') },
  { key: 'break_total_min', group: 'C', name: 'Breaks', unit: 'min',
    explain: (P) => `Time between sittings (the paper closed). Pauses of more than ${Math.round((P.pause_s ?? 120) / 60 * 10) / 10} min without input inside a sitting are counted separately.`,
    more: (S) => `${S.breaks ?? 0} break(s) · ${S.pauses ?? 0} pause(s) inside sittings` },
  { key: 'median_resumption_s', group: 'C', name: 'Time to resume', unit: 's',
    explain: () => 'Typical (median) time from opening the paper again, or coming back to the tab, to their first action.',
    more: (S) => `turned back a page first ${S.resumptions_with_lookback ?? 0}×` },
];

export function fmtMeasure(m, v) {
  if (v == null || Number.isNaN(v)) return '–';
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
  if (S.figures_total) bits.push(`${S.text_to_figure ?? 0} moves from text to a figure`);
  bits.push(S.finished ? 'said they finished' : S.last_page ? `last on page ${S.last_page}` : 'not started');
  bits.push(`${S.annotations ?? 0} mark${S.annotations === 1 ? '' : 's'}`);
  return bits.join(' · ');
}
