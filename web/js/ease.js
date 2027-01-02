// How easy the paper was to read: four ratings (1-7) kept with a paper's
// assignment, for the dashboard and the downloads. Participants are not asked
// them on the site, so they stay empty unless the researcher stores some.
export const EASE = [
  { key: 'ease_figure_there', arg: 'figure_there', short: 'Had the figure when needed', text: 'I had the figure I needed when I needed it.' },
  { key: 'ease_part_clear', arg: 'part_clear', short: 'Clear which part was meant', text: 'It was easy to see which part of a figure the text was about.' },
  { key: 'ease_kept_place', arg: 'kept_place', short: 'Kept their place in the text', text: 'I could look at a figure without losing my place in the text.' },
  { key: 'ease_effort', arg: 'effort', short: 'Effort of moving between text and figures', text: 'Moving between the text and the figures took a lot of effort.', higherIsHarder: true },
];
export const EASE_MAX = 7;

// The reading ease answers (kept with the assignment) beside the measures
// computed from the events, so both show and download together.
export const withEase = (summary, a) => Object.assign(summary, Object.fromEntries(EASE.map((s) => [s.key, a?.[s.key] ?? null])));
