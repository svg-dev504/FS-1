// The participants list: which group each person is in, and the order of the rows.
// No page and no database here, so it can be checked on its own (tests/js/people_test.mjs).

// Someone made on the dashboard has no visit, no name and no activity until they first sign in.
export const signedIn = (p) => !!(p.last_visit || p.name || p.n_events);
const done = (p) => p.assignments.filter((a) => a.status === 'finished').length;

// Everyone is in exactly one group, so the numbers on the buttons add up to all.
export const GROUPS = [
  ['new', 'Not signed in yet'],
  ['none', 'No paper finished'],
  ['some', 'Some papers left'],
  ['done', 'All finished'],
];
export function groupOf(p) {
  if (!signedIn(p)) return 'new';
  const n = done(p);
  return !n ? 'none' : n < p.assignments.length ? 'some' : 'done';
}

// What each sortable column compares. An empty name or date always goes last;
// someone never seen counts as seen longest ago.
const VALUE = {
  code: (p) => p.code,
  record: (p) => p.record.name.toLowerCase(),
  allotted: (p) => p.record.allotted,
  name: (p) => (p.name || '').toLowerCase(),
  papers: (p) => [done(p), p.assignments.filter((a) => a.status === 'marking').length, p.assignments.filter((a) => a.status === 'reading').length, -p.assignments.length],
  seen: (p) => (p.last_visit ? new Date(p.last_visit.at).getTime() : 0),
};
const cmp = (a, b) => {
  if (Array.isArray(a)) { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; }
  return typeof a === 'number' ? a - b : a.localeCompare(b, 'en', { numeric: true });
};
export function sortPeople(list, { by = 'code', down = false } = {}) {
  const value = VALUE[by] || VALUE.code;
  return [...list].sort((p, q) => {
    const a = value(p), b = value(q);
    if (a === '' || b === '') { if (a !== b) return a === '' ? 1 : -1; } else { const c = cmp(a, b); if (c) return down ? -c : c; }
    return cmp(p.code, q.code);
  });
}
