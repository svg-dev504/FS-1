// Everything the dashboard reads and writes, on Supabase. Admin-only: the
// database's row-level security refuses all of it to anyone else.
import JSZip from 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.99.3/+esm';
import { analyse, DEFAULTS } from './analytics.js';
import { CONFIG, q, rpc, sb } from './sb.js';
import { loadPaper } from './paper.js';
import { MEASURES, fmtMeasure, forLayout, glance, nameWithUnit, plural } from './measures.js';
import { ARXIV_ID, fetchArxiv, slug } from './arxiv.js';
import { activityText, blockNames, sessionTimeline, timelineCsvRows } from './timeline.js';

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
  const [participants, assignments, notes, papers, labels, overrides, settings, invites] = await Promise.all([
    q(sb.from('participants').select('*').order('code')),
    q(sb.from('assignments').select('*, papers(title)').order('position').order('id')),
    q(sb.from('participant_notes').select('*')),
    q(sb.from('papers').select('*').order('created_at', { ascending: false })),
    q(sb.from('labels').select('*').order('sort').order('id')),
    q(sb.from('section_categories').select('*')),
    q(sb.from('study_settings').select('*')),
    // The passwords the researcher made (kept since 4 Dec 2026; none before the database update).
    q(sb.from('invites').select('participant_code, password')).catch(() => []),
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
    p.password = invites.find((x) => x.participant_code === p.code)?.password || null;
    [p.n_events, p.n_annotations, p.last_visit] = counts[i];
  });
  await Promise.all(papers.map(async (p) => {
    try {
      const paper = await loadPaper(p.id);
      const ov = Object.fromEntries(overrides.filter((o) => o.paper_id === p.id).map((o) => [o.section_id, o.category]));
      p.sections = paper.sections.map((s) => ({ ...s, category: ov[s.id] || s.category }));
      p.counts = Object.fromEntries(['paragraph', 'figure', 'table', 'algorithm', 'equation'].map((t) => [t, paper.blocks.filter((b) => b.type === t).length]));
      // For the paper list: the opening of the abstract and the first figure's picture.
      const abs = new Set(p.sections.filter((s) => s.category === 'abstract').map((s) => s.id));
      p.opening = (paper.blocks.find((b) => abs.has(b.section) && b.text) || paper.blocks.find((b) => b.type === 'paragraph' && b.text))?.text || '';
      p.words = paper.blocks.reduce((n, b) => n + (b.words || 0), 0);
      for (const b of paper.blocks) { const m = b.type === 'figure' && (b.html || '').match(/src="assets\/([^"]+)"/); if (m) { p.cover = `${p.id}/assets/${m[1]}`; break; } }
    } catch (_) { p.sections = []; p.broken = true; }
  }));
  const enroll = settings.find((s) => s.key === 'enroll_code')?.value || '';
  return { participants, papers, labels, enroll, questions: await rpc('questionnaire') };
}

export const setEnrollCode = (value) => q(sb.from('study_settings').upsert({ key: 'enroll_code', value }));

// ------------------------------------------------------------------ invites
// An invite reserves the next login ID and gives a one-time code; the person
// enters it (or opens the link) when filling in the questionnaire.
export const listInvites = () => q(sb.from('invites').select('*').order('created_at', { ascending: false })).catch(() => []);
export const createInvite = (note = '') => rpc('admin_create_invite', { note });
export const deleteInvite = (code) => q(sb.from('invites').delete().eq('code', code).is('used_at', null));
// The researcher makes the login: the next ID and a password they choose. The
// person signs in with these and answers the questionnaire at first sign-in.
// A separate client that keeps no session is used, so the researcher stays signed in.
export async function createLogin(note, password) {
  if (!password || password.length < 8) throw new Error('The password needs at least 8 characters.');
  const inv = await createInvite(note);
  // Kept so the researcher can look it up again (only admins can read invites).
  const kept = await q(sb.from('invites').update({ password }).eq('code', inv.code)).then(() => true, () => false);
  const temp = createClient(CONFIG.supabaseUrl, CONFIG.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false, storageKey: 'make-login' } });
  const { data, error } = await temp.auth.signUp({
    email: `${crypto.randomUUID()}@${CONFIG.participantEmailDomain}`, password,
    options: { data: { study_role: 'participant', enroll_code: inv.code, answers_later: 'true' } },
  });
  if (error) { await deleteInvite(inv.code).catch(() => {}); throw new Error(/Database error/i.test(error.message) ? 'The login could not be made (is the latest database update applied?).' : error.message); }
  if (data.session) await temp.auth.signOut().catch(() => {});
  return { code: inv.participant_code, password, kept };
}
export const inviteLink = (code) => new URL(`register.html?invite=${encodeURIComponent(code)}`, location.href).href;

// ------------------------------------------------------------------ participants and assignments
export async function updateParticipant(pid, fields) {
  const { notes, ...rest } = fields;
  if (Object.keys(rest).length) await q(sb.from('participants').update(rest).eq('user_id', pid));
  if (notes !== undefined) await q(sb.from('participant_notes').upsert({ participant_id: pid, notes }));
}
// Screenshots and recordings from before 4 Dec 2026 (none are made now) are
// files in storage, which the database cannot remove itself: delete those
// first, then the account and every row recorded for it.
export async function deleteParticipant(pid) {
  for (const [bucket, table] of [['screens', 'screenshots'], ['recordings', 'recordings']]) {
    const paths = new Set((await q(sb.from(table).select('path').eq('participant_id', pid)).catch(() => [])).map((r) => r.path));
    const top = await sb.storage.from(bucket).list(pid, { limit: 1000 });
    for (const f of top.data || []) {
      const inner = await sb.storage.from(bucket).list(`${pid}/${f.name}`, { limit: 1000 });
      (inner.data || []).forEach((x) => paths.add(`${pid}/${f.name}/${x.name}`));
    }
    const all = [...paths];
    for (let i = 0; i < all.length; i += 100) {
      const { error } = await sb.storage.from(bucket).remove(all.slice(i, i + 100));
      if (error) throw new Error(`Could not delete their ${table}: ${error.message}`);
    }
  }
  const code = (await q(sb.from('participants').select('code').eq('user_id', pid)))[0]?.code;
  await rpc('admin_delete_participant', { pid });
  // Their invite too, so a deleted ID is free again (the next ID counts the invites).
  if (code) await q(sb.from('invites').delete().eq('participant_code', code));
}
export const counterbalance = () => rpc('admin_counterbalance');
export async function addAssignment(participant_id, paper_id, condition) {
  const n = (await q(sb.from('assignments').select('id').eq('participant_id', participant_id))).length;
  await q(sb.from('assignments').insert({ participant_id, paper_id, condition, position: n }));
}
export const updateAssignment = (id, fields) => q(sb.from('assignments').update(fields).eq('id', id));
export const deleteAssignment = (id) => q(sb.from('assignments').delete().eq('id', id));
// Move one paper to another step by hand (the participant normally moves it:
// finishing reading opens marking, finishing marking ends it).
const STEP_TIME = { reading: 'started_at', marking: 'read_at', finished: 'finished_at' };
export function setAssignmentStatus(id, status) {
  const row = { status };
  if (STEP_TIME[status]) row[STEP_TIME[status]] = new Date().toISOString();
  return q(sb.from('assignments').update(row).eq('id', id));
}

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

// ------------------------------------------------------------------ sittings
// Every sitting of one participant with one paper, each with its events and
// plain-language timeline.
export async function sessionsFor(pid, paperId, { settleMs = 1500, labels = [] } = {}) {
  const [paper, rows, events] = await Promise.all([
    loadPaper(paperId),
    q(sb.from('reading_sessions').select('*').eq('participant_id', pid).eq('paper_id', paperId).order('started_at')),
    eventsFor(pid, paperId),
  ]);
  const names = blockNames(paper);
  const labelOf = (id) => labels.find((l) => l.id === id)?.name || null;
  const ids = [...new Set([...rows.map((r) => r.id), ...events.map((e) => e.session_id)])];
  const sessions = ids.map((id) => {
    const row = rows.find((r) => r.id === id) || {};
    const ev = events.filter((e) => e.session_id === id);
    const start = ev[0]?.t_client ?? Date.parse(row.started_at);
    const end = ev.length ? ev[ev.length - 1].t_client : Date.parse(row.ended_at || row.started_at);
    return { id, ...row, events: ev, start, end, timeline: sessionTimeline(ev, names, { settleMs, labelOf }) };
  }).filter((s) => s.events.length).sort((a, b) => a.start - b.start);
  sessions.forEach((s, i) => { s.n = i + 1; });
  return { paper, names, sessions };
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
      familiarity_paper: a.familiarity_paper, familiarity_topic: a.familiarity_topic, ...r.summary});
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
  const files = new Map();
  for (const n of assets) files.set(n.split('/').pop(), new Blob([await zip.file(n).async('arraybuffer')]));
  return savePaper(paper, files);
}

// Store a paper (paper.json and its images) and list it in the papers table.
async function savePaper(paper, assets, onProgress = () => {}) {
  const id = paper.id;
  let k = 0;
  for (const [name, data] of assets) {
    onProgress(`Saving figures ${++k} of ${assets.size}…`);
    // The blob must carry its type itself: the storage client sends the blob's
    // own type, and browsers will not draw an SVG served as a generic file.
    const type = TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const blob = new Blob([data], { type });
    const { error } = await sb.storage.from('papers').upload(`${id}/assets/${name}`, blob, { upsert: true, contentType: type });
    if (error) throw new Error(`Saving ${name} failed: ${error.message}`);
  }
  const { error } = await sb.storage.from('papers').upload(`${id}/paper.json`, new Blob([JSON.stringify(paper)], { type: 'application/json' }),
    { upsert: true, contentType: 'application/json' });
  if (error) throw new Error(`Saving the paper failed: ${error.message}`);
  // Upsert keeps the paper's assignments (a re-import must never remove them).
  await q(sb.from('papers').upsert({ id, title: paper.title || id, source: paper.source || 'bundle', source_ref: paper.source_ref || null,
    n_blocks: paper.blocks.length, missing_assets: paper.missing_assets || [] }, { onConflict: 'id' }));
  return { id, title: paper.title, blocks: paper.blocks.length, missing_assets: paper.missing_assets || [] };
}

// The paper's PDF from arXiv, kept with it (paper.pdf): a two-column reader is
// shown the PDF. The same version as the web version the paper was made from.
// Not needed to add the paper: without it the reader asks arXiv for the PDF.
async function storePdf(id, ref) {
  const res = await fetch(`https://arxiv.org/pdf/${ref || id}`);
  if (!res.ok) throw new Error(`arXiv answered ${res.status}`);
  const blob = new Blob([await res.arrayBuffer()], { type: 'application/pdf' });
  const { error } = await sb.storage.from('papers').upload(`${id}/paper.pdf`, blob, { upsert: true, contentType: 'application/pdf' });
  if (error) throw new Error(error.message);
}
async function hasPdf(id) {
  const { data } = await sb.storage.from('papers').list(id, { limit: 100 });
  return (data || []).some((f) => f.name === 'paper.pdf');
}

// Give a participant an arXiv paper by its ID. The paper is loaded from arXiv
// the first time anyone gets it; after that the stored copy is used.
// The paper list: every paper loaded so far (the papers table). A paper is
// added by its arXiv ID once; after that it can be given to anyone.
export async function addArxiv(ref, onProgress = () => {}) {
  const m = String(ref).match(ARXIV_ID);
  if (!m) throw new Error(`“${String(ref).trim()}” is not an arXiv ID. It looks like 2312.00752.`);
  const id = slug(m[1] + (m[2] || ''));
  const have = await q(sb.from('papers').select('id, title, source_ref, missing_assets').eq('id', id));
  if (have.length) {
    // a paper added before PDFs were kept: keep its PDF now, without waiting for it
    hasPdf(id).then((yes) => yes || storePdf(id, have[0].source_ref)).catch(() => {});
    return { id, title: have[0].title, missing: have[0].missing_assets || [], added: false };
  }
  onProgress(`Loading ${id} from arXiv…`);
  const { paper, assets } = await fetchArxiv(m[0]);
  paper.id = id;
  const problems = validateBundle(paper, new Set(assets.keys()));
  if (problems.length) throw new Error('The paper did not load cleanly: ' + problems.slice(0, 3).join('; '));
  const r = await savePaper(paper, assets, onProgress);
  onProgress('Saving the PDF…');
  try { await storePdf(id, paper.source_ref); } catch (x) { console.warn('The PDF was not kept:', x); }
  return { id, title: r.title, missing: r.missing_assets, added: true };
}

// Give one participant several papers from the list, in the order given;
// papers they already have are skipped.
export async function coverUrls(paths) {
  if (!paths.length) return {};
  const { data } = await sb.storage.from('papers').createSignedUrls(paths, 3600);
  return Object.fromEntries((data || []).filter((s) => s.signedUrl).map((s) => [s.path, s.signedUrl]));
}

export async function assignPapers(pid, ids, condition) {
  const mine = new Set((await q(sb.from('assignments').select('paper_id').eq('participant_id', pid))).map((a) => a.paper_id));
  const fresh = ids.filter((id) => !mine.has(id));
  for (const id of fresh) await addAssignment(pid, id, condition);
  return fresh;
}

export async function assignArxiv(pid, ref, condition, onProgress = () => {}) {
  const r = await addArxiv(ref, onProgress);
  if (!(await assignPapers(pid, [r.id], condition)).length) throw new Error('They already have this paper.');
  return r;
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
  const paths = [`${id}/paper.json`, `${id}/paper.pdf`, ...assets.map((f) => `${id}/assets/${f.name}`)];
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
// CSV with a UTF-8 mark first, so Excel shows §, ×, → and accents correctly.
function csv(rows, columns) {
  columns = columns || [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '\ufeff' + [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
// The researcher's local date and time for file names (toISOString would give UTC,
// which is the previous day for part of the night in time zones east of UTC).
const stamp = (time = false) => {
  const d = new Date(), p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}${time ? `_${p(d.getHours())}${p(d.getMinutes())}` : ''}`;
};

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

// A participant's activity log, oldest first: every step in the words of the
// Live page, with the event it comes from. Heartbeats and scroll batches are
// left out (they are in csv/events.csv).
const QUIET = new Set(['heartbeat', 'scroll']);
const ACTIVITY_COLUMNS = ['time_utc', 'local_time', 'what', 'paper', 'unit', 'step', 'source', 'event', 'sitting_id', 'details'];
export function activityCsv({ events, visits, marks, namesOf, labelOf }) {
  const nameIn = (paper, block) => (block ? namesOf(paper)?.get(block)?.name || block : '');
  const said = (e, nm) => activityText({ ...e, block_name: nm }, labelOf)
    ?? (e.type === 'page' ? `on page ${e.data?.page ?? '?'} (two columns)` : e.type === 'focus' ? `${nm || 'a passage'} in focus` : e.type.replace(/_/g, ' '));
  const rows = [
    ...events.filter((e) => !QUIET.has(e.type)).map((e) => {
      const nm = nameIn(e.paper_id, e.block_id);
      return { at: e.t_server, what: said(e, nm), paper: e.paper_id, unit: nm, step: e.phase, source: 'reader', event: e.type, sitting_id: e.session_id, details: e.data };
    }),
    ...visits.map((v) => ({ at: v.at, what: activityText({ type: `visit_${v.kind}` }) || v.kind, source: 'site', event: v.kind, details: v.client ? { client: v.client } : null })),
    ...marks.map((m) => {
      const label = labelOf(m.label_id);
      return { at: m.created_at, what: `made a mark${label ? `: ${label}` : m.kind === 'note' ? ': sticky note' : m.custom_label ? `: ${m.custom_label}` : ''}${m.deleted_at ? ' (deleted later)' : ''}`,
        paper: m.paper_id, unit: nameIn(m.paper_id, m.block_id), step: 'marking', source: 'mark', event: m.deleted_at ? 'mark_deleted_later' : 'mark',
        details: { kind: m.kind, own_words: m.custom_label || null, note: m.note || null, quote: m.quote || null } };
    }),
  ].filter((r) => r.at).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return csv(rows.map((r) => ({ ...r, time_utc: new Date(r.at).toISOString(), local_time: new Date(r.at).toLocaleString(),
    step: r.step === 'annotation' ? 'marking' : r.step || '' })), ACTIVITY_COLUMNS);
}
async function paperNames() {
  const cache = new Map();
  return async (ids) => { for (const id of ids) if (id && !cache.has(id)) { try { cache.set(id, blockNames(await loadPaper(id))); } catch (_) { cache.set(id, new Map()); } } return (id) => cache.get(id); };
}

// The activity log of one participant for one paper (one file per paper
// read), as a CSV download.
export async function exportActivity(pid, paperId) {
  const code = (await q(sb.from('participants').select('code').eq('user_id', pid)))[0]?.code || 'participant';
  const [events, marks, labels] = await Promise.all([
    all(() => sb.from('events').select('t_server, type, block_id, paper_id, phase, data, session_id').eq('participant_id', pid).eq('paper_id', paperId).not('type', 'in', '(heartbeat,scroll)').order('id')),
    all(() => sb.from('annotations').select('created_at, deleted_at, paper_id, block_id, kind, label_id, custom_label, note, quote').eq('participant_id', pid).eq('paper_id', paperId).order('created_at')),
    q(sb.from('labels').select('id, name')),
  ]);
  const namesOf = await (await paperNames())(new Set([paperId]));
  const labelOf = (id) => labels.find((l) => l.id === id)?.name || null;
  download(`FS-1_${code}_${paperId}_activity_${stamp()}.csv`, activityCsv({ events, visits: [], marks, namesOf, labelOf }), 'text/csv');
}

const ANN_COLUMNS = ['id', 'code', 'participant_id', 'paper_id', 'block_id', 'block_index', 'block_type', 'block_label', 'section',
  'section_title', 'section_category', 'kind', 'label_id', 'label_name', 'custom_label', 'note', 'quote', 'start_offset', 'end_offset',
  'region', 'phase', 'created_at', 'updated_at', 'researcher_codes', 'researcher_note'];

export async function exportFile(kind, params, opts = {}) {
  if (kind === 'events') download('events.csv', csv(await eventRowsWithCodes()), 'text/csv');
  else if (kind === 'metrics') download('metrics.csv', csv(await compare(params)), 'text/csv');
  else if (kind === 'annotations') download('annotations.csv', csv(await annotationRows(), ANN_COLUMNS), 'text/csv');
  else if (kind === 'participants') {
    const base = await loadBase();
    download('participants.csv', csv(base.participants.map(({ assignments, ...p }) => p)), 'text/csv');
  } else if (kind === 'bundle') download(`FS-1_export_${stamp(true)}.zip`, await bundle(params, opts), 'application/zip');
  else if (kind === 'measures') download('measures.csv', csv(measureRows(await compare(params))), 'text/csv');
}

// The plain-named measures, one row per participant x paper.
function measureRows(rows) {
  return rows.map((r) => ({ participant: r.code, paper: r.paper_id, condition: r.condition, status: r.status,
    layout: { one: 'one column', two: 'two columns', pages: 'pages (earlier reader)' }[r.layout] || '',
    ...Object.fromEntries(MEASURES.flatMap((m) => [[`${m.group}_${nameWithUnit(m, { csv: true })}`, !forLayout(m, r.layout) ? '' : m.unit === '%' && r[m.key] != null ? Math.round(r[m.key] * 1000) / 10 : r[m.key]],
      ...(m.unit === 'text' ? [[`${m.group}_${m.name} (count)`, r[`${m.key}_n`]], [`${m.group}_${m.name} (figures tied)`, r[`${m.key}_tied`]]] : [])])),
    days: r.days, same_day: r.same_day, passages_read: r.passages_read, passages_total: r.passages_total,
    most_time_in: r.top_section, finished: r.finished, path: r.traversal }));
}

// tables/, csv/, analysis/ and papers/ keep their earlier layout, so
// analysis/analyze.py reads the export unchanged. participants/ holds the same
// data per person, ready to look through: profile, measures, marks, and for
// each sitting a timeline.
async function bundle(params, { onProgress = () => {}, only = null } = {}) {
  const zip = new JSZip();
  const tables = {};
  for (const t of ['participants', 'assignments', 'reading_sessions', 'visits', 'labels', 'section_categories', 'papers', 'agent_notes', 'participant_notes', 'study_settings', 'invites']) {
    try { tables[t] = await all(() => sb.from(t).select('*')); } catch (x) { if (t !== 'invites') throw x; tables[t] = []; }
  }
  // Passwords stay on the dashboard; they never go into a download.
  tables.invites = tables.invites.map(({ password, ...r }) => r);
  const codes = await all(() => sb.from('annotation_codes').select('*'));
  tables.annotations = (await all(() => sb.from('annotations').select('*'))).map((a) => {
    const c = codes.find((x) => x.annotation_id === a.id);
    return { ...a, researcher_codes: c?.codes || [], researcher_note: c?.note || '' };
  });
  // One participant only: keep just their rows (and the papers they have).
  const mine = (r) => !only || ((r.participant_id ?? r.user_id ?? only) === only);
  if (only) {
    for (const t of Object.keys(tables)) if (!['labels', 'section_categories', 'papers', 'study_settings'].includes(t)) tables[t] = tables[t].filter(mine);
    tables.study_settings = [];
    const theirs = new Set(tables.assignments.map((a) => a.paper_id));
    tables.papers = tables.papers.filter((x) => theirs.has(x.id));
  }
  for (const [t, rows] of Object.entries(tables)) {
    zip.file(`tables/${t}.json`, JSON.stringify(rows, null, 1));
    zip.file(`csv/${t}.csv`, csv(rows));
  }
  const events = (await eventRowsWithCodes()).filter(mine);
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
  await perParticipant(zip, tables, events, params, onProgress);
  zip.file('README.txt', `FS-1 reading study export, ${new Date().toISOString()}.\n\n` +
    'START HERE: participants/<ID>/\n' +
    '  profile.json            questionnaire answers, phase, condition order, your notes\n' +
    '  site_visits.csv         signing in and out of the site\n' +
    '  summary.txt             the measures for each paper, in plain words\n' +
    '  marks.csv               every mark they made, with the passage and your codes\n' +
    '  <paper>/activity.csv    everything they did with that paper, oldest first, in the words of the Live page (time, what, passage/figure/table, step)\n' +
    '  <paper>/measures.json   the same measures for that paper (plain names)\n' +
    '  <paper>/sittings.csv    each sitting: date, times, reading minutes, break before\n' +
    '  <paper>/jumps.csv       every jump made with the list of sections beside the paper: from, to, back or ahead\n' +
    '  <paper>/sections.csv    reading time per section, passages read, read again\n' +
    '  <paper>/passages.csv    every passage they read: section, page (two columns only, where it sits), time, times read, read again\n' +
    '  <paper>/passage_order.csv   the passages in the order read\n' +
    '  <paper>/moves.csv       every move, like a game record: unit (§3.2 ¶4, Figure 2, Figure 2 caption), sitting, kind of move, whether it was picked in the list of sections\n' +
    '  <paper>/figures.csv     each figure: time on the figure and on its caption, switches between them, return visits, moves with a passage that mentions it, times and time enlarged, zooms, time on screen, back on screen, gone back to\n' +
    '  <paper>/screens.csv     what was on screen, each place the screen stayed (in order): the passage at its top, section, figures and tables on it, time\n' +
    '  <paper>/going_back.csv  each time they went back above the furthest place read so far: from and to which section, how far, figures it brought on screen, whether they came back\n' +
    '  <paper>/sitting_N_<date>/timeline.csv   what they did, section by section, with times\n\n' +
    'The reader is one scrolling page with the list of sections beside it, in one column (like arXiv\'s web page) or two (the paper\'s own pages), as each participant chose.\n' +
    'One column shows the passage being read as a card (moves, passages read, figures in focus). Two columns have no card, since which column is being read cannot be known: screens.csv and going_back.csv record what was on screen instead, and the measures of the other layout are left blank.\n' +
    'Nothing is measured by page: in two columns a page number only says where something sits.\n\n' +
    'measures.csv: one row per participant x paper, every measure, plain names.\n\n' +
    'For your own analysis:\n' +
    'tables/: every database table as JSON (events.jsonl: one event per line; t_client is the reader clock in ms).\n' +
    'csv/: the same tables as CSV, for Excel/R/SPSS.\n' +
    `analysis/: the full analysis per participant x paper with settings ${JSON.stringify({ ...DEFAULTS, ...(params || {}) })}.\n` +
    'papers/: the block structure the readers saw.\nRecompute with other thresholds: python analysis/analyze.py <this zip>\n');
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

async function perParticipant(zip, tables, events, params, onProgress) {
  const labels = tables.labels;
  const labelOf = (id) => labels.find((l) => l.id === id)?.name || null;
  const names = await paperNames();
  const rowsForMeasures = [];
  const ymd = (t) => new Date(t).toISOString().slice(0, 16).replace('T', '_').replace(':', '');
  const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-');
  for (const p of tables.participants) {
    const dir = `participants/${p.code}`;
    onProgress(`${p.code}…`);
    const { user_id, ...profile } = p;
    profile.notes = tables.participant_notes.find((n) => n.participant_id === user_id)?.notes || '';
    profile.papers = tables.assignments.filter((a) => a.participant_id === user_id).sort((a, b) => a.position - b.position)
      .map((a) => ({ paper: a.paper_id, condition: a.condition, position: a.position + 1, status: a.status, familiarity_paper: a.familiarity_paper, familiarity_topic: a.familiarity_topic }));
    zip.file(`${dir}/profile.json`, JSON.stringify(profile, null, 2));
    const theirEvents = events.filter((e) => e.participant_id === user_id);
    const theirMarks = tables.annotations.filter((x) => x.participant_id === user_id);
    // signing in and out of the site (not tied to a paper); each paper's activity is in its own folder
    zip.file(`${dir}/site_visits.csv`, activityCsv({ events: [], visits: tables.visits.filter((v) => v.participant_id === user_id), marks: [], namesOf: () => null, labelOf }));
    const namesOf = await names(new Set([...theirEvents, ...theirMarks].map((x) => x.paper_id)));
    let marks = [];
    try { marks = await annotationRows({ participant: user_id }); } catch (_) {}
    zip.file(`${dir}/marks.csv`, csv(marks.map((m) => ({ paper: m.paper_id, passage: m.block_label || m.block_type || '', block_id: m.block_id, section: m.section_title,
      section_role: m.section_category, kind: m.kind, label: m.label_name || '', own_words: m.custom_label || '', note: m.note || '', quote: m.quote || '',
      created: m.created_at, your_codes: (m.researcher_codes || []).join('; '), your_note: m.researcher_note || '' }))));
    const summary = [`${p.code}${p.name ? ' · ' + p.name : ''}`, ''];
    for (const a of profile.papers) {
      let paper;
      try { paper = await loadPaper(a.paper); } catch (_) { continue; }
      const ov = Object.fromEntries(tables.section_categories.filter((s) => s.paper_id === a.paper).map((s) => [s.section_id, s.category]));
      const all = events.filter((e) => e.participant_id === user_id && e.paper_id === a.paper);
      const ev = all.filter((e) => !params?.phase || params.phase === 'all' || e.phase === params.phase);
      const anns = tables.annotations.filter((x) => x.participant_id === user_id && x.paper_id === a.paper && !x.deleted_at);
      const R = analyse(ev, paper, params, ov, anns);
      const S = R.summary;
      const pdir = `${dir}/${safe(a.paper)}`;
      zip.file(`${pdir}/activity.csv`, activityCsv({ events: theirEvents.filter((e) => e.paper_id === a.paper), visits: [],
        marks: theirMarks.filter((x) => x.paper_id === a.paper), namesOf, labelOf }));
      const hm = (t) => new Date(t).toISOString().slice(11, 16);
      const ENDED = { close: 'closed it (to continue later)', finish: 'finished reading', pagehide: 'left the page', phase_change: 'stage changed' };
      zip.file(`${pdir}/sittings.csv`, csv(R.sittings.map((x) => ({ sitting: x.n, date: x.date, start_utc: hm(x.start), end_utc: hm(x.end),
        minutes_open: Math.round((x.end - x.start) / 6000) / 10, minutes_reading: Math.round(x.active_ms / 6000) / 10,
        break_before_min: x.break_before_ms == null ? '' : Math.round(x.break_before_ms / 6000) / 10, ended: ENDED[x.end_reason] || x.end_reason || '' }))));
      const sitOf = (t) => (R.sittings.find((x) => t >= x.start && t <= x.end) || {}).n || '';
      const nameOf = (id) => blockNames(paper).get(id)?.name || id;
      zip.file(`${pdir}/figures.csv`, csv(R.figures.map((f) => ({ figure: nameOf(f.block), block_id: f.block, type: f.type, on_page: f.pages.join(' '),
        seconds_enlarged: Math.round(f.viewer_ms / 100) / 10, times_enlarged: f.viewer_opens, zoom_steps: f.zoom_ops,
        seconds_figure_in_focus: Math.round((f.focus_ms || 0) / 100) / 10, seconds_caption_in_focus: f.caption_ms == null ? '' : Math.round(f.caption_ms / 100) / 10,
        figure_caption_switches: f.caption_switches, return_visits_in_focus: f.focus_returns, moves_with_a_passage_that_mentions_it: f.mentioned_moves,
        seen_before_its_text: f.first_seen_before_citing_text ?? '',
        seconds_on_screen: Math.round((f.view_ms || 0) / 100) / 10, back_on_screen: f.view_returns ?? 0, gone_back_to: f.go_backs ?? 0 }))));
      const secTitle = new Map(paper.sections.map((x) => [x.id, x.title]));
      const textOf = new Map(paper.blocks.map((b) => [b.id, (b.caption || b.text || '').replace(/\s+/g, ' ').slice(0, 80)]));
      zip.file(`${pdir}/sections.csv`, csv(R.sections.map((x) => ({ section: x.title || x.section, level: x.level ?? '', seconds_reading: Math.round(x.active_ms / 100) / 10,
        seconds_on_screen: Math.round((x.screen_ms || 0) / 100) / 10, passages: x.passages, passages_read: x.passages_read, times_read: x.visits, read_again: x.rereads }))));
      zip.file(`${pdir}/passages.csv`, csv(R.passages.map((x) => ({ passage: nameOf(x.block), block_id: x.block, type: x.type, section: secTitle.get(x.section) || '',
        page: x.page ?? '', seconds_reading: Math.round(x.active_ms / 100) / 10, times_read: x.visits, read_again: x.rereads, starts_with: textOf.get(x.block) || '' }))));
      zip.file(`${pdir}/passage_order.csv`, csv(R.passage_visits.map((v, k) => ({ step: k + 1, passage: nameOf(v.block), block_id: v.block,
        section: secTitle.get(paper.blocks.find((b) => b.id === v.block)?.section) || '', sitting: sitOf(v.start), clock_utc: new Date(v.start).toISOString(),
        seconds: Math.round(v.active_ms / 100) / 10, how: v.method || '' }))));
      zip.file(`${pdir}/jumps.csv`, csv(R.jumps.map((j, k) => ({ jump: k + 1, sitting: sitOf(j.t), clock_utc: new Date(j.t).toISOString(),
        from_section: secTitle.get(j.from_section) || j.from_section || '', to_section: j.to_title || secTitle.get(j.to_section) || j.to_section || '',
        direction: j.dir === 'backward' ? 'back' : j.dir === 'forward' ? 'ahead' : 'same section', sections_apart: j.distance == null ? '' : Math.abs(j.distance) })),
        ['jump', 'sitting', 'clock_utc', 'from_section', 'to_section', 'direction', 'sections_apart']));
      zip.file(`${pdir}/moves.csv`, csv(R.moves.map((x) => ({ step: x.n, sitting: x.sitting ?? '', unit: x.unit, kind: x.kind,
        section: secTitle.get(x.section) || '', move: x.move, direction: x.dir || '', distance: x.distance ?? '', new_section: x.section_change,
        via_section_list: x.via === 'list',
        text_mentions_figure: x.mentioned == null ? '' : x.mentioned,
        clock_utc: new Date(x.start).toISOString(), seconds: Math.round(x.active_ms / 100) / 10, block_id: x.block }))));
      if ((R.screens || []).length) zip.file(`${pdir}/screens.csv`, csv(R.screens.map((x, k) => ({ step: k + 1, sitting: x.sitting ?? '',
        top_of_screen: nameOf(x.top), section: secTitle.get(x.section) || '', figures_on_screen: x.figures.map(nameOf).join('; '), tables_on_screen: x.tables.map(nameOf).join('; '),
        place_in_paper_pct: Math.round(x.y * 1000) / 10, screen_height_pct: Math.round(x.h * 1000) / 10,
        clock_utc: new Date(x.start).toISOString(), seconds: Math.round(x.active_ms / 100) / 10 }))));
      if ((R.go_backs || []).length) zip.file(`${pdir}/going_back.csv`, csv(R.go_backs.map((x, k) => ({ n: k + 1,
        from_section: secTitle.get(x.from_section) || '', to_section: secTitle.get(x.to_section) || '', screens_back: x.screens_back, screens: x.screens,
        figures_brought_on_screen: x.figures.map(nameOf).join('; '), tables_brought_on_screen: x.tables.map(nameOf).join('; '), came_back: x.returned,
        clock_utc: new Date(x.start).toISOString(), seconds: Math.round(x.ms / 100) / 10 }))));
      const applies = MEASURES.filter((m) => forLayout(m, S.layout));
      const plain = Object.fromEntries(applies.map((m) => [m.name, { value: S[m.key], unit: m.unit || '', question: m.group, means: m.explain(params || {}) }]));
      zip.file(`${pdir}/measures.json`, JSON.stringify({ paper: a.paper, condition: a.condition, status: a.status, measures: plain, all_fields: S }, null, 2));
      summary.push(`${a.paper} (condition ${a.condition}, ${a.status})`);
      summary.push(`  ${glance(S)}`);
      for (const m of applies) summary.push(`  ${m.group} ${m.name}: ${fmtMeasure(m, S[m.key])}${m.noun ? ' ' + plural(m.noun, S[m.key] ?? 0) : ''}${m.more ? ` (${m.more(S, params || {})})` : ''}`);
      summary.push(`  Path through the paper: ${S.traversal || '–'}`);
      const secMs = (x) => (S.layout === 'two' ? x.screen_ms || 0 : x.active_ms);
      const topSecs = [...R.sections].filter((x) => secMs(x) > 0).sort((x, y) => secMs(y) - secMs(x)).slice(0, 5);
      if (topSecs.length) summary.push(`  Most ${S.layout === 'two' ? 'time on screen' : 'reading time'}: ${topSecs.map((x) => `${x.title || x.section} (${Math.round(secMs(x) / 6000) / 10} min)`).join('; ')}`);
      const again = R.passages.filter((x) => x.rereads > 0).sort((x, y) => y.rereads - x.rereads).slice(0, 8);
      if (again.length) summary.push(`  Read again: ${again.map((x) => `${nameOf(x.block)} (${x.rereads}×)`).join('; ')}`);
      for (const x of R.sittings) summary.push(`  Sitting ${x.n}: ${x.date}, ${Math.round(x.active_ms / 60000)} min reading${x.break_before_ms != null ? `, after a break of ${Math.round(x.break_before_ms / 60000)} min` : ''}; ${ENDED[x.end_reason] || x.end_reason || 'still open'}`);
      summary.push('');
      const names = blockNames(paper);
      const sessionIds = [...new Set(all.map((e) => e.session_id))];
      const sitting = sessionIds.map((id) => ({ id, ev: all.filter((e) => e.session_id === id) })).sort((x, y) => x.ev[0].t_client - y.ev[0].t_client);
      for (const [k, s] of sitting.entries()) {
        const sdir = `${pdir}/sitting_${k + 1}_${ymd(s.ev[0].t_client)}`;
        const rows = sessionTimeline(s.ev, names, { settleMs: params?.settle_ms ?? DEFAULTS.settle_ms, labelOf });
        zip.file(`${sdir}/timeline.csv`, csv(timelineCsvRows(rows, names)));
      }
      rowsForMeasures.push({ code: p.code, paper_id: a.paper, condition: a.condition, status: a.status, ...S });
    }
    zip.file(`${dir}/summary.txt`, summary.join('\n') + '\n');
  }
  zip.file('measures.csv', csv(measureRows(rowsForMeasures)));
}

// One participant's folder, on its own (same layout as in the full export).
export async function exportParticipant(pid, params, opts = {}) {
  const code = (await q(sb.from('participants').select('code').eq('user_id', pid)))[0]?.code || 'participant';
  download(`FS-1_${code}_${stamp()}.zip`, await bundle(params, { ...opts, only: pid }), 'application/zip');
}
