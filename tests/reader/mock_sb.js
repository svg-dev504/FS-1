// Stand-in for web/js/sb.js so the real reader runs without Supabase (tests only).
//   ?status=not_started|reading|marking|finished   ?reached_end=1   ?fam=none   ?last_page=N   ?last_block=ID   ?role=admin
//   ?role=admin&of=T02 opens T02's annotated copy (participant T02 exists, with no marks; any other code does not)
//   ?layout=one|two (the participant's layout; left out: not chosen yet, so the welcome asks)
//   ?as=author|reviewer (how they are asked to read the paper; default reviewer)
//   ?marks=ID,ID (marks already made on these passages: one on the whole passage and a note each)
export { currentTheme } from '/web/js/theme.js';
import { CONFIG } from '/web/config.js';
export { CONFIG };
const qs = new URLSearchParams(location.search);
const lastPage = qs.get('last_page') ? +qs.get('last_page') : null;
const status = qs.get('status') || 'reading';
window.__rpc = [];
window.__db = [];
export const q = async (x) => { const r = await x; if (r.error) throw r.error; return r.data ?? []; };
export async function requireRole() { return { id: 'u1', role: qs.get('role') || 'participant', profile: { phase: 'reading', code: 'T01', layout: qs.get('layout') || null } }; }
export async function rpc(name, args = {}) {
  window.__rpc.push([name, args]);
  if (name === 'my_papers') return [{ paper_id: qs.get('paper'), title: 'Test paper', status, familiarity_paper: qs.get('fam') === 'none' ? null : 3,
    last_page: lastPage, last_block: qs.get('last_block'), n_pages: null, reached_end: qs.get('reached_end') === '1', reading_as: qs.get('as') || 'reviewer' }];
  if (name === 'start_session') return { session_id: 'sess-1', phase: status === 'marking' ? 'annotation' : 'reading' };
  return null;
}
// as supabase/update_mark_kinds.sql leaves them
const LABELS = [
  { id: 1, name: 'Difficult to follow', description: 'Text, an equation or a table that was hard to follow.', color: '#d1495b', scope: 'text', applies: ['words', 'passage', 'equation', 'table', 'cells'] },
  { id: 5, name: 'Hard to locate in figure', description: 'Could not find the visual element the text was describing.', color: '#edae49', scope: 'any', applies: ['words', 'passage', 'equation'] },
  { id: 4, name: 'Terminology unclear', description: 'A name or symbol that was unclear.', color: '#2e7d32', scope: 'any', applies: ['words', 'equation', 'cells'] },
  { id: 6, name: 'Revisited repeatedly', description: 'Went back to this several times to understand it.', color: '#6a4c93', scope: 'any', applies: ['passage', 'table', 'figure'] },
  { id: 7, name: 'Hard to locate in the text', description: 'Could not find where the text explains this part of the figure.', color: '#3a86ff', scope: 'figure', applies: ['figure_part'] },
  { id: 2, name: 'Hard to interpret visual', description: 'A part of a figure that was hard to make sense of.', color: '#00798c', scope: 'figure', applies: ['figure_part'] },
  { id: 3, name: 'Too dense / cluttered', description: 'Too many elements to take in.', color: '#b5651d', scope: 'figure', applies: ['figure_part', 'figure'] },
  { id: 8, name: 'Hard to interpret', description: 'A figure that was hard to make sense of as a whole.', color: '#0f4c5c', scope: 'figure', applies: ['figure'] },
];
let ids = 100;
const MARKS = (qs.get('marks') || '').split(',').filter(Boolean).flatMap((block_id) => [
  { id: ++ids, block_id, kind: 'block', label_id: 1, custom_label: null, note: '' }, { id: ++ids, block_id, kind: 'note', label_id: null, custom_label: null, note: 'An invented note' }]);
// A query chain: every call returns the chain; awaiting it gives the rows (labels), or the row written.
function chain(table, row = null, find = {}) {
  return new Proxy(function () {}, {
    get: (_t, k) => {
      if (k === 'then') return (res) => res({ data: row ?? (table === 'labels' ? LABELS : table === 'participants' && find.code === 'T02' ? [{ user_id: 'u2', layout: qs.get('their_layout') || 'one' }] : table === 'annotations' ? MARKS : []), error: null });
      return (...a) => {
        if (k === 'eq') find[a[0]] = a[1];
        if (k === 'insert') { row = { id: ++ids, ...a[0], created_at: new Date().toISOString() }; window.__db.push([table, 'insert', row]); }
        if (k === 'update') { row = { ...a[0] }; window.__db.push([table, 'update', row]); }
        return chain(table, row, find);
      };
    },
  });
}
export const sb = { channel: () => ({ on() { return this; }, subscribe() { return this; } }), from: (t) => chain(t), storage: { from: () => chain('storage') } };
