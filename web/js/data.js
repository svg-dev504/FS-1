// Everything the dashboard reads and writes, on Supabase. Admin-only: the
// database's row-level security refuses all of it to anyone else.
import JSZip from 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm';
import { analyse, DEFAULTS } from './analytics.js';
import { newPassword, q, rpc, sb } from './sb.js';
import { loadPaper } from './paper.js';

export const CATEGORIES = ['abstract', 'introduction', 'related work', 'method', 'data', 'results', 'conclusion', 'appendix', 'references', 'other'];

// PostgREST returns at most 1000 rows per request; page through larger reads.
async function all(build, page = 1000) {
  const out = [];
  for (let from = 0; ; from += page) {
    const rows = await q(build().range(from, from + page - 1));
    out.push(...rows);
    if (rows.length < page) return out;
  }
}

// ------------------------------------------------------------------ base data
export async function loadBase() {
  const [participants, assignments, notes, papers, labels, overrides, settings] = await Promise.all([
    q(sb.from('participants').select('*').order('code')),
    q(sb.from('assignments').select('*, papers(title)').order('position').order('id')),
    q(sb.from('participant_notes').select('*')),
    q(sb.from('papers').select('*').order('created_at', { ascending: false })),
    q(sb.from('labels').select('*').order('sort').order('id')),
    q(sb.from('section_categories').select('*')),
    q(sb.from('study_settings').select('*')),
  ]);
  const counts = await Promise.all(participants.map(async (p) => {
    const [ev, an, vi] = await Promise.all([
      sb.from('events').select('id', { count: 'exact', head: true }).eq('participant_id', p.user_id),
      sb.from('annotations').select('id', { count: 'exact', head: true }).eq('participant_id', p.user_id).is('deleted_at', null),
      sb.from('visits').select('kind, at').eq('participant_id', p.user_id).order('id', { ascending: false }).limit(1),
    ]);
    return [ev.count || 0, an.count || 0, vi.data?.[0] || null];
  }));
  participants.forEach((p, i) => {
    p.assignments = assignments.filter((a) => a.participant_id === p.user_id).map((a) => ({ ...a, title: a.papers?.title }));
    p.notes = notes.find((n) => n.participant_id === p.user_id)?.notes || '';
    [p.n_events, p.n_annotations, p.last_visit] = counts[i];
  });
  await Promise.all(papers.map(async (p) => {
    try {
      const paper = await loadPaper(p.id);
      const ov = Object.fromEntries(overrides.filter((o) => o.paper_id === p.id).map((o) => [o.section_id, o.category]));
      p.sections = paper.sections.map((s) => ({ ...s, category: ov[s.id] || s.category }));
      p.counts = Object.fromEntries(['paragraph', 'figure', 'table', 'algorithm', 'equation'].map((t) => [t, paper.blocks.filter((b) => b.type === t).length]));
    } catch (_) { p.sections = []; p.broken = true; }
  }));
  const enroll = settings.find((s) => s.key === 'enroll_code')?.value || '';
  return { participants, papers, labels, enroll, questions: await rpc('questionnaire') };
}

export const setEnrollCode = (value) => q(sb.from('study_settings').upsert({ key: 'enroll_code', value }));

// ------------------------------------------------------------------ participants and assignments
export async function updateParticipant(pid, fields) {
  const { notes, ...rest } = fields;
  if (Object.keys(rest).length) await q(sb.from('participants').update(rest).eq('user_id', pid));
  if (notes !== undefined) await q(sb.from('participant_notes').upsert({ participant_id: pid, notes }));
}
export async function resetPassword(pid) {
  const password = newPassword();
  await rpc('admin_reset_password', { pid, new_password: password });
  return password;
}
export const deleteParticipant = (pid) => rpc('admin_delete_participant', { pid });
export const counterbalance = () => rpc('admin_counterbalance');
export async function addAssignment(participant_id, paper_id, condition) {
  const n = (await q(sb.from('assignments').select('id').eq('participant_id', participant_id))).length;
  await q(sb.from('assignments').insert({ participant_id, paper_id, condition, position: n }));
}
export const updateAssignment = (id, fields) => q(sb.from('assignments').update(fields).eq('id', id));
export const deleteAssignment = (id) => q(sb.from('assignments').delete().eq('id', id));

// Everything recorded for one participant, newest first, in pages: sign-ins,
// reading sessions, events and marks.
export async function activity(pid, { before = null, limit = 200, quiet = true } = {}) {
  let ev = sb.from('events').select('id, t_client, t_server, type, block_id, paper_id, phase, data, session_id')
    .eq('participant_id', pid).order('id', { ascending: false }).limit(limit);
  if (quiet) ev = ev.not('type', 'in', '(heartbeat,scroll)');
  if (before) ev = ev.lt('t_server', before);
  let vi = sb.from('visits').select('kind, at, client').eq('participant_id', pid).order('at', { ascending: false }).limit(limit);
  if (before) vi = vi.lt('at', before);
  let an = sb.from('annotations').select('id, created_at, deleted_at, paper_id, block_id, kind, label_id, custom_label, note, labels(name)')
    .eq('participant_id', pid).order('created_at', { ascending: false }).limit(limit);
  if (before) an = an.lt('created_at', before);
  const [events, visits, marks] = await Promise.all([q(ev), q(vi), q(an)]);
  const rows = [
    ...events.map((e) => ({ at: e.t_server, source: 'event', type: e.type, paper_id: e.paper_id, block_id: e.block_id, phase: e.phase, data: e.data })),
    ...visits.map((v) => ({ at: v.at, source: 'visit', type: v.kind, data: { client: v.client } })),
    ...marks.map((m) => ({ at: m.created_at, source: 'mark', type: m.deleted_at ? 'mark (later deleted)' : 'mark', paper_id: m.paper_id, block_id: m.block_id,
      data: { kind: m.kind, label: m.labels?.name || null, own_words: m.custom_label, note: m.note } })),
  ].sort((a, b) => (a.at < b.at ? 1 : -1));
  const cut = rows.slice(0, limit);
  return { rows: cut, more: rows.length >= limit || events.length === limit, oldest: cut.length ? cut[cut.length - 1].at : null };
}

// ------------------------------------------------------------------ analysis
async function overridesFor(paperId) {
  const rows = await q(sb.from('section_categories').select('*').eq('paper_id', paperId));
  return Object.fromEntries(rows.map((r) => [r.section_id, r.category]));
}
export async function eventsFor(pid, paperId) {
  return all(() => sb.from('events').select('session_id, seq, t_client, type, block_id, phase, data')
    .eq('participant_id', pid).eq('paper_id', paperId).order('t_client').order('seq'));
}

export async function annotationRows({ participant, paperId, label } = {}) {
  let query = sb.from('annotations').select('*, participants(code), labels(name, color), annotation_codes(codes, note)').is('deleted_at', null).order('created_at');
  if (participant) query = query.eq('participant_id', participant);
  if (paperId) query = query.eq('paper_id', paperId);
  if (label === 'custom') query = query.is('label_id', null);
  else if (label) query = query.eq('label_id', Number(label));
  const rows = await q(query);
  const cats = {};
  for (const r of rows) {
    r.code = r.participants?.code;
    r.label_name = r.labels?.name || null;
    r.label_color = r.labels?.color || null;
    // a one-to-one embed comes back as an object or a one-item list depending on the PostgREST version
    const ac = Array.isArray(r.annotation_codes) ? r.annotation_codes[0] : r.annotation_codes;
    r.researcher_codes = ac?.codes || [];
    r.researcher_note = ac?.note || '';
    delete r.participants; delete r.labels; delete r.annotation_codes;
    try {
      const paper = await loadPaper(r.paper_id);
      cats[r.paper_id] = cats[r.paper_id] || await overridesFor(r.paper_id);
      const b = paper.blocks.find((x) => x.id === r.block_id);
      if (b) {
        const sec = paper.sections.find((s) => s.id === b.section);
        Object.assign(r, { block_index: b.index, block_type: b.type, block_label: b.label || null, section: b.section,
          section_title: sec?.title, section_category: cats[r.paper_id][b.section] || sec?.category });
        if (!r.quote) r.quote = (b.caption || b.text || '').slice(0, 300);
      }
    } catch (_) {}
  }
  return rows;
}

export async function analysis(pid, paperId, params) {
  const [paper, overrides, events, anns, notes] = await Promise.all([
    loadPaper(paperId), overridesFor(paperId), eventsFor(pid, paperId),
    annotationRows({ participant: pid, paperId }),
    q(sb.from('agent_notes').select('*').eq('participant_id', pid).eq('paper_id', paperId).order('created_at', { ascending: false })),
  ]);
  const reading = events.filter((e) => !params?.phase || params.phase === 'all' || e.phase === params.phase);
  const result = analyse(reading, paper, params, overrides, anns);
  const row = await q(sb.from('papers').select('title').eq('id', paperId));
  result.paper = {
    id: paperId, title: row[0]?.title || paper.title,
    sections: paper.sections.map((s) => ({ ...s, category: overrides[s.id] || s.category })),
    blocks: paper.blocks.map((b) => ({ id: b.id, index: b.index, type: b.type, section: b.section, label: b.label || null,
      words: b.words, preview: (b.caption || b.text || '').slice(0, 160) })),
  };
  result.annotations = anns;
  result.agent_notes = notes;
  return result;
}

export async function compare(params) {
  const base = await q(sb.from('assignments').select('*, participants(code, role, reading_freq, order_group)').order('position'));
  const rows = [];
  for (const a of base.sort((x, y) => (x.participants.code > y.participants.code ? 1 : -1) || x.position - y.position)) {
    let paper;
    try { paper = await loadPaper(a.paper_id); } catch (_) { continue; }
    const [events, overrides, nAnn] = await Promise.all([eventsFor(a.participant_id, a.paper_id), overridesFor(a.paper_id),
      sb.from('annotations').select('id', { count: 'exact', head: true }).eq('participant_id', a.participant_id).eq('paper_id', a.paper_id).is('deleted_at', null)]);
    const reading = events.filter((e) => !params?.phase || params.phase === 'all' || e.phase === params.phase);
    const r = analyse(reading, paper, params, overrides, new Array(nAnn.count || 0));
    rows.push({ participant: a.participant_id, code: a.participants.code, role: a.participants.role, reading_freq: a.participants.reading_freq,
      order_group: a.participants.order_group, paper_id: a.paper_id, condition: a.condition, position: a.position, status: a.status,
      familiarity_paper: a.familiarity_paper, familiarity_topic: a.familiarity_topic, ...r.summary,
      dwell_by_category_s: Object.fromEntries(Object.entries(r.dwell.category).map(([k, v]) => [k, Math.round(v / 100) / 10])) });
  }
  return rows;
}

// ------------------------------------------------------------------ annotations and labels
export const codeAnnotation = (id, codes, note) =>
  q(sb.from('annotation_codes').upsert({ annotation_id: id, codes: codes.map((c) => c.trim()).filter(Boolean), note }));
export const labelsAll = () => q(sb.from('labels').select('*').order('sort').order('id'));
export const updateLabel = (id, fields) => q(sb.from('labels').update(fields).eq('id', id));
export async function addLabel(fields) {
  const n = (await labelsAll()).length;
  await q(sb.from('labels').insert({ ...fields, sort: n }));
}

// ------------------------------------------------------------------ papers
const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' };

export function validateBundle(paper, assetNames) {
  const problems = [];
  const blocks = paper.blocks || [];
  if (!blocks.length) problems.push('no blocks');
  const ids = blocks.map((b) => b.id);
  if (new Set(ids).size !== ids.length) problems.push('duplicate block ids');
  const sections = new Set((paper.sections || []).map((s) => s.id));
  for (const b of blocks) {
    for (const k of ['id', 'type', 'html']) if (!(k in b)) { problems.push(`block missing ${k}`); break; }
    if (b.section && !sections.has(b.section)) problems.push(`block ${b.id} names unknown section ${b.section}`);
    for (const r of b.refs || []) if (!ids.includes(r.target)) problems.push(`block ${b.id} refers to unknown block ${r.target}`);
    for (const m of (b.html || '').matchAll(/src="assets\/([^"]+)"/g)) if (!assetNames.has(m[1])) problems.push(`block ${b.id} uses missing image ${m[1]}`);
  }
  return problems;
}

export async function importBundle(file, idOverride) {
  const zip = await JSZip.loadAsync(file);
  const jsonName = Object.keys(zip.files).find((n) => n.endsWith('paper.json'));
  if (!jsonName) throw new Error('The zip has no paper.json.');
  const root = jsonName.slice(0, -'paper.json'.length);
  const paper = JSON.parse(await zip.file(jsonName).async('string'));
  const assets = Object.keys(zip.files).filter((n) => n.startsWith(root + 'assets/') && !n.endsWith('/'));
  const names = new Set(assets.map((n) => n.split('/').pop()));
  const problems = validateBundle(paper, names);
  if (problems.length) throw new Error('The bundle failed its checks: ' + problems.slice(0, 6).join('; '));
  const id = (idOverride || paper.id || file.name.replace(/\.zip$/i, '')).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error('Paper id must use letters, digits, - . or _');
  paper.id = id;
  for (const n of assets) {
    const name = n.split('/').pop();
    // The blob must carry its type itself: the storage client sends the blob's
    // own type, and browsers will not draw an SVG served as a generic file.
    const type = TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const blob = new Blob([await zip.file(n).async('arraybuffer')], { type });
    const { error } = await sb.storage.from('papers').upload(`${id}/assets/${name}`, blob, { upsert: true, contentType: type });
    if (error) throw new Error(`Uploading ${name} failed: ${error.message}`);
  }
  const { error } = await sb.storage.from('papers').upload(`${id}/paper.json`, new Blob([JSON.stringify(paper)], { type: 'application/json' }),
    { upsert: true, contentType: 'application/json' });
  if (error) throw new Error(`Uploading paper.json failed: ${error.message}`);
  // Upsert keeps the paper's assignments (a re-import must never remove them).
  await q(sb.from('papers').upsert({ id, title: paper.title || id, source: paper.source || 'bundle', source_ref: paper.source_ref || null,
    n_blocks: paper.blocks.length, missing_assets: paper.missing_assets || [] }, { onConflict: 'id' }));
  return { id, title: paper.title, blocks: paper.blocks.length, missing_assets: paper.missing_assets || [] };
}

export async function updatePaper(id, { title, categories }) {
  if (title !== undefined) await q(sb.from('papers').update({ title }).eq('id', id));
  for (const [section_id, category] of Object.entries(categories || {})) {
    if (!CATEGORIES.includes(category)) throw new Error(`Unknown category ${category}`);
    await q(sb.from('section_categories').upsert({ paper_id: id, section_id, category }));
  }
}

export async function deletePaper(id) {
  const ev = await sb.from('events').select('id', { count: 'exact', head: true }).eq('paper_id', id);
  if (ev.count) throw new Error('Participants have reading data for this paper; it cannot be deleted.');
  const assets = await q(sb.storage.from('papers').list(`${id}/assets`, { limit: 1000 }));
  const paths = [`${id}/paper.json`, ...assets.map((f) => `${id}/assets/${f.name}`)];
  await q(sb.storage.from('papers').remove(paths));
  await q(sb.from('papers').delete().eq('id', id));
}

// ------------------------------------------------------------------ agent notes (made on your machine)
export async function importAgentNote(file) {
  const note = JSON.parse(await file.text());
  const who = await q(sb.from('participants').select('user_id').eq('code', note.participant_code));
  if (!who.length) throw new Error(`No participant ${note.participant_code}`);
  await q(sb.from('agent_notes').insert({ participant_id: who[0].user_id, paper_id: note.paper_id, model: note.model,
    status: note.status, problems: note.problems || [], note: note.note }));
  return note;
}

// ------------------------------------------------------------------ export
function csv(rows, columns) {
  columns = columns || [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
function download(name, content, type) {
  const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function eventRowsWithCodes() {
  const codes = Object.fromEntries((await q(sb.from('participants').select('user_id, code'))).map((p) => [p.user_id, p.code]));
  const rows = await all(() => sb.from('events').select('*').order('participant_id').order('t_client').order('seq'));
  return rows.map((r) => ({ id: r.id, code: codes[r.participant_id], ...r }));
}

const ANN_COLUMNS = ['id', 'code', 'participant_id', 'paper_id', 'block_id', 'block_index', 'block_type', 'block_label', 'section',
  'section_title', 'section_category', 'kind', 'label_id', 'label_name', 'custom_label', 'note', 'quote', 'start_offset', 'end_offset',
  'region', 'phase', 'created_at', 'updated_at', 'researcher_codes', 'researcher_note'];

export async function exportFile(kind, params) {
  if (kind === 'events') download('events.csv', csv(await eventRowsWithCodes()), 'text/csv');
  else if (kind === 'metrics') download('metrics.csv', csv(await compare(params)), 'text/csv');
  else if (kind === 'annotations') download('annotations.csv', csv(await annotationRows(), ANN_COLUMNS), 'text/csv');
  else if (kind === 'participants') {
    const base = await loadBase();
    download('participants.csv', csv(base.participants.map(({ assignments, ...p }) => p)), 'text/csv');
  } else if (kind === 'bundle') download('study_bundle.zip', await bundle(params), 'application/zip');
}

// Same layout as before, so analysis/analyze.py reads it unchanged.
async function bundle(params) {
  const zip = new JSZip();
  const tables = {};
  for (const t of ['participants', 'assignments', 'reading_sessions', 'visits', 'labels', 'section_categories', 'papers', 'agent_notes', 'participant_notes', 'study_settings']) {
    tables[t] = await all(() => sb.from(t).select('*'));
  }
  const codes = await all(() => sb.from('annotation_codes').select('*'));
  tables.annotations = (await all(() => sb.from('annotations').select('*'))).map((a) => {
    const c = codes.find((x) => x.annotation_id === a.id);
    return { ...a, researcher_codes: c?.codes || [], researcher_note: c?.note || '' };
  });
  for (const [t, rows] of Object.entries(tables)) {
    zip.file(`tables/${t}.json`, JSON.stringify(rows, null, 1));
    zip.file(`csv/${t}.csv`, csv(rows));
  }
  const events = await eventRowsWithCodes();
  zip.file('tables/events.jsonl', events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  zip.file('csv/events.csv', csv(events));
  const codeOf = Object.fromEntries(tables.participants.map((p) => [p.user_id, p.code]));
  for (const a of tables.assignments) {
    let paper;
    try { paper = await loadPaper(a.paper_id); } catch (_) { continue; }
    const ov = Object.fromEntries(tables.section_categories.filter((s) => s.paper_id === a.paper_id).map((s) => [s.section_id, s.category]));
    const ev = events.filter((e) => e.participant_id === a.participant_id && e.paper_id === a.paper_id && (!params?.phase || params.phase === 'all' || e.phase === params.phase));
    const anns = tables.annotations.filter((x) => x.participant_id === a.participant_id && x.paper_id === a.paper_id && !x.deleted_at);
    zip.file(`analysis/${codeOf[a.participant_id]}__${a.paper_id}.json`, JSON.stringify(analyse(ev, paper, params, ov, anns)));
  }
  for (const p of tables.papers) {
    try { const paper = await loadPaper(p.id); delete paper.assets; paper.blocks.forEach((b) => delete b.index); zip.file(`papers/${p.id}/paper.json`, JSON.stringify(paper)); } catch (_) {}
  }
  zip.file('README.txt', `Exported ${new Date().toISOString()}.\n` +
    'tables/: every database table as JSON (events.jsonl: one event per line; t_client is the reader clock in ms).\n' +
    'csv/: the same tables as CSV, for Excel/R/SPSS.\n' +
    `analysis/: the dashboard's analysis per participant x paper with params ${JSON.stringify({ ...DEFAULTS, ...(params || {}) })}.\n` +
    'papers/: the block structure the readers saw.\nRecompute with other thresholds: python analysis/analyze.py study_bundle.zip\n');
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}
