// How easy the paper was to read: four statements the participant rates once
// for each paper, after marking it. The reader asks them when marking is
// finished; the list of papers asks them for a paper finished before they
// were added. Answers go to the paper's assignment (set_reading_ease).
// The words are the same for every paper and every reader, so readings can be
// compared; do not reword them once someone has answered.
import { rpc } from './sb.js';
import { el } from './ui.js';

export const EASE = [
  { key: 'ease_figure_there', arg: 'figure_there', short: 'Had the figure when needed', text: 'I had the figure I needed when I needed it.' },
  { key: 'ease_part_clear', arg: 'part_clear', short: 'Clear which part was meant', text: 'It was easy to see which part of a figure the text was about.' },
  { key: 'ease_kept_place', arg: 'kept_place', short: 'Kept their place in the text', text: 'I could look at a figure without losing my place in the text.' },
  { key: 'ease_effort', arg: 'effort', short: 'Effort of moving between text and figures', text: 'Moving between the text and the figures took a lot of effort.', higherIsHarder: true },
];
export const EASE_MAX = 7;

// Whether to ask: only when the database says it has no answers yet (it says
// nothing before supabase/update_reading_ease.sql has been run).
export const asksEase = (assignment) => assignment?.ease_done === false;

// The reading ease answers (kept with the assignment) beside the measures
// computed from the events, so both show and download together.
export const withEase = (summary, a) => Object.assign(summary, Object.fromEntries(EASE.map((s) => [s.key, a?.[s.key] ?? null])));

// The form. onSaved runs once the answers are stored; back (optional) is the
// second button: { label, action }.
export function easeForm(paperId, { submit = 'Send', onSaved, back = null } = {}) {
  const err = el('p', { class: 'error small', role: 'alert', style: 'margin-bottom:0', hidden: true });
  const go = el('button', { class: 'btn primary', type: 'submit' }, submit);
  const scale = (s) => el('fieldset', { class: 'ease-q' }, el('legend', {}, s.text),
    el('div', { class: 'scale seven' }, Array.from({ length: EASE_MAX }, (_, i) =>
      el('label', {}, el('input', { type: 'radio', name: s.arg, value: i + 1 }), String(i + 1)))),
    el('div', { class: 'ends small muted' }, el('span', {}, 'Strongly disagree'), el('span', {}, 'Strongly agree')));
  const form = el('form', { class: 'ease' },
    el('h2', { style: 'margin-bottom:0' }, 'How was it to read this paper?'),
    el('p', { style: 'margin-bottom:0' }, 'Think of when you were reading. There are no right or wrong answers.'),
    EASE.map(scale), err,
    el('div', { class: 'row' }, go, el('span', { class: 'spacer' }), back ? el('button', { class: 'btn', type: 'button', onclick: back.action }, back.label) : null));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    if (EASE.some((s) => !fd.get(s.arg))) { err.textContent = 'Please answer all four.'; err.hidden = false; return; }
    err.hidden = true; go.disabled = true;
    try {
      await rpc('set_reading_ease', { pid: paperId, ...Object.fromEntries(EASE.map((s) => [s.arg, +fd.get(s.arg)])) });
      await onSaved?.();
    } catch (x) { err.textContent = x.message; err.hidden = false; }
    go.disabled = false;
  });
  return form;
}
