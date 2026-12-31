// Stand-in for web/js/data.js on the dashboard test page: two participants
// whose readings are event lists recorded with the test reader
// (tests/reader/read.html) and saved in this browser's localStorage under
// 'fs1_mock_events_one' and 'fs1_mock_events_two'. Nothing reaches a database.
import { analyse } from '/web/js/analytics.js';
import { sessionTimeline, blockNames } from '/web/js/timeline.js';
import { withEase } from '/web/js/ease.js';
import { loadPaper } from '/tests/reader/mock_paper.js';

// T01 has rated the paper, T02 has not.
const easeOf = (pid) => (pid === 'u1' ? { ease_figure_there: 2, ease_part_clear: 3, ease_kept_place: 5, ease_effort: 6 } : null);

const PAPER = new URLSearchParams(location.search).get('paper') || '2312.00752';
const stored = (k) => { try { return JSON.parse(localStorage.getItem(k) || '[]'); } catch (_) { return []; } };
const people = [
  { user_id: 'u1', code: 'T01', name: 'One column', layout: 'one', key: 'fs1_mock_events_one' },
  { user_id: 'u2', code: 'T02', name: 'Two columns', layout: 'two', key: 'fs1_mock_events_two' },
];
const eventsOf = (pid) => stored(people.find((p) => p.user_id === pid).key).map((e, i) => ({ seq: i + 1, phase: 'reading', ...e }));

// &fixes=1: the paper is from arXiv, nobody has opened it, and its first
// figure has no picture, so its card offers the figure fixes (calls are
// recorded in window.__fixes).
const FIXES = new URLSearchParams(location.search).has('fixes');
const figState = new Map();
// T01 is on record with no date, T02 is not on record.
const records = new Map([['u1', { name: 'Person One', allotted: '' }]]);
export async function loadBase() {
  const paper = await loadPaper(PAPER);
  const participants = people.map((p) => ({ ...p, record: { name: '', allotted: '', ...records.get(p.user_id) }, password: `test-${p.code.toLowerCase()}-word`, n_events: eventsOf(p.user_id).length, n_annotations: 0, last_visit: null,
    assignments: [{ id: p.user_id, participant_id: p.user_id, paper_id: PAPER, title: paper.title, status: FIXES ? 'not_started' : 'reading', condition: 'A', position: 0 }] }));
  // &people=1: more invented people in the list, one or more in every group.
  if (new URLSearchParams(location.search).has('people')) {
    [['T03', '', []], ['T04', 'Dee', ['reading', 'not_started']], ['T05', 'Eve', ['finished', 'marking']], ['T06', 'Fay', ['finished', 'finished']], ['T10', '', ['not_started', 'not_started']]].forEach(([code, name, steps], i) => participants.push({
      user_id: `x${code}`, code, name, record: { name: '', allotted: '' }, password: null, n_events: name ? 5 : 0, n_annotations: 0, last_visit: name ? { kind: 'sign_in', at: new Date(Date.now() - i * 86400000).toISOString() } : null,
      assignments: steps.map((status, k) => ({ id: `${code}-${k}`, participant_id: `x${code}`, paper_id: PAPER, title: paper.title, status, condition: 'A', position: k })) }));
  }
  const figs = paper.blocks.filter((b) => b.type === 'figure' && b.label);
  const extra = FIXES ? { source: 'arxiv', missing_assets: figs.length && !figState.get(figs[0].label) ? [`${figs[0].label}: no image in the source HTML`] : [] } : {};
  return { participants, papers: [{ id: PAPER, title: paper.title, sections: paper.sections, ...extra }], labels: [], enroll: '', questions: [] };
}
export async function paperFigures() {
  const paper = await loadPaper(PAPER);
  return paper.blocks.filter((b) => b.type === 'figure' && b.label).map((b, i) => ({ label: b.label, fromPdf: !!figState.get(b.label), pictureless: i === 0 && !figState.get(b.label) }));
}
export async function useFiguresFromPdf(id, labels, onProgress) {
  (window.__fixes ||= []).push(['pdf', id, labels]);
  onProgress('Reading the PDF…');
  labels.forEach((l) => figState.set(l, true));
  return { done: labels, missing: [] };
}
export async function useWebFigure(id, label) { (window.__fixes ||= []).push(['web', id, label]); figState.delete(label); }
export async function reloadArxiv(id) { (window.__fixes ||= []).push(['reload', id]); return { id, title: 'x', kept: [...figState.keys()] }; }
export async function updateLooks(id) { (window.__fixes ||= []).push(['looks', id]); return { changed: ['Figure 2'], marked: ['Table 1'], differs: [] }; }
export async function updateParticipant(pid, fields) { Object.assign(people.find((p) => p.user_id === pid), fields); }
export async function setRecord(pid, record) { records.set(pid, { ...record }); (window.__records ||= []).push([pid, { ...record }]); }
export async function updatePaper(id, { title }) { (window.__titles ||= []).push([id, title]); }
export async function coverUrls() { return {}; }
export async function activity() { return { rows: [], more: false, oldest: null }; }

export async function analysis(pid, paperId, params) {
  const paper = await loadPaper(paperId);
  const result = analyse(eventsOf(pid), paper, params, {}, []);
  withEase(result.summary, easeOf(pid));
  result.paper = { id: paperId, title: paper.title, sections: paper.sections,
    blocks: paper.blocks.map((b) => ({ id: b.id, index: b.index, type: b.type, section: b.section, label: b.label || null, words: b.words, preview: (b.caption || b.text || '').slice(0, 160) })) };
  result.annotations = []; result.agent_notes = [];
  return result;
}

export async function sessionsFor(pid, paperId, { settleMs = 1500 } = {}) {
  const paper = await loadPaper(paperId);
  const names = blockNames(paper);
  const ev = eventsOf(pid);
  const ids = [...new Set(ev.map((e) => e.session_id))];
  return { sessions: ids.map((id, k) => {
    const es = ev.filter((e) => e.session_id === id);
    return { id, n: k + 1, start: es[0].t_client, end: es[es.length - 1].t_client, events: es, timeline: sessionTimeline(es, names, { settleMs }) };
  }) };
}

export async function compare(params) {
  const paper = await loadPaper(PAPER);
  return people.map((p) => ({ participant: p.user_id, code: p.code, paper_id: PAPER, condition: 'A', status: 'reading', ...withEase(analyse(eventsOf(p.user_id), paper, params, {}, []).summary, easeOf(p.user_id)) }));
}

// The per-paper download builds the same files as the real one; here they are
// kept in window.__paperExport (name -> text) instead of being saved.
export async function exportPaperAnalysis(pid, paperId, params) {
  const { paperFiles } = await import('/web/js/exportfiles.js');
  const paper = await loadPaper(paperId);
  const ev = eventsOf(pid);
  const R = analyse(ev, paper, params, {}, []);
  withEase(R.summary, easeOf(pid));
  const names = blockNames(paper);
  const out = paperFiles({ R, paper, all: ev.map((e) => ({ paper_id: paperId, t_server: new Date(e.t_client).toISOString(), ...e })), marks: [], namesOf: () => names, labelOf: () => null, params });
  window.__paperExport = Object.fromEntries([...out.files, ['summary.txt', out.lines.join('\n')]]);
  return Object.keys(window.__paperExport);
}
