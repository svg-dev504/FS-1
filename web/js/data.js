// Everything the dashboard reads and writes, on Supabase. Admin-only: the
// database's row-level security refuses all of it to anyone else.
import JSZip from 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.99.3/+esm';
import { analyse, DEFAULTS } from './analytics.js';
import { CONFIG, q, rpc, sb } from './sb.js';
import { loadPaper, paperFile } from './paper.js';
import { inTurn, readCurrent } from './stored.js';
import { MEASURES, applies, nameWithUnit } from './measures.js';
import { withEase } from './ease.js';
import { ARXIV_ID, fetchArxiv, slug } from './arxiv.js';
import { blockNames, sessionTimeline } from './timeline.js';
import { PAPER_README, activityCsv, csv, paperFiles } from './exportfiles.js';

// Who picked a paper (assignments.condition): A the participant, B the admin.
const PICKED_BY = { A: 'participant', B: 'admin' };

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
    p.record = recordOf(settings, p.user_id);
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
// What the researcher keeps on record for a participant: their name, and the
// day the study was allotted to them ('2026-01-31', or '' for none). Kept in
// study_settings, which only admins can read, and never shown to participants
// (the name in their profile is the one they typed themselves).
const recordKey = (pid) => `record:${pid}`;
export function recordOf(settings, pid) {
  try { const r = JSON.parse(settings.find((s) => s.key === recordKey(pid))?.value || '{}'); return { name: r.name || '', allotted: r.allotted || '' }; }
  catch (_) { return { name: '', allotted: '' }; }
}
export const setRecord = (pid, { name, allotted }) => (name || allotted
  ? q(sb.from('study_settings').upsert({ key: recordKey(pid), value: JSON.stringify({ name, allotted }) }))
  : q(sb.from('study_settings').delete().eq('key', recordKey(pid))));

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
  await setRecord(pid, {});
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

const assignmentOf = async (pid, paperId) => (await q(sb.from('assignments').select('*').eq('participant_id', pid).eq('paper_id', paperId)))[0];

export async function analysis(pid, paperId, params) {
  const [paper, overrides, events, anns, notes, assignment] = await Promise.all([
    loadPaper(paperId), overridesFor(paperId), eventsFor(pid, paperId),
    annotationRows({ participant: pid, paperId }),
    q(sb.from('agent_notes').select('*').eq('participant_id', pid).eq('paper_id', paperId).order('created_at', { ascending: false })),
    assignmentOf(pid, paperId),
  ]);
  const reading = events.filter((e) => !params?.phase || params.phase === 'all' || e.phase === params.phase);
  const result = analyse(reading, paper, params, overrides, anns);
  withEase(result.summary, assignment);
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
      familiarity_paper: a.familiarity_paper, familiarity_topic: a.familiarity_topic, ...withEase(r.summary, a) });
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

// One file into storage. A dropped connection ("Failed to fetch") is tried
// again, up to 4 times with a growing pause; any other refusal is final.
// paper.json can be replaced (Load again, Add picture), so browsers must ask
// for it again each time rather than keep a copy for an hour (the default);
// pictures never change under the same name and keep the default.
async function upload(path, blob, type, what, onProgress) {
  const cacheControl = path.endsWith('/paper.json') ? '0' : '3600';
  for (let attempt = 1; ; attempt++) {
    let error;
    try { ({ error } = await sb.storage.from('papers').upload(path, blob, { upsert: true, contentType: type, cacheControl })); }
    catch (x) { error = x; }
    if (!error) return;
    const network = /failed to fetch|network|load failed|timed? ?out/i.test(error.message || '');
    if (!network || attempt === 4) throw new Error(`Saving ${what} failed: ${error.message}${network ? ' (the connection to the database dropped; tried 4 times)' : ''}`);
    onProgress(`The connection dropped while saving ${what}; trying again (${attempt + 1} of 4)…`);
    await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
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
    await upload(`${id}/assets/${name}`, new Blob([data], { type }), type, name, onProgress);
  }
  await upload(`${id}/paper.json`, new Blob([JSON.stringify(paper)], { type: 'application/json' }), 'application/json', 'the paper', onProgress);
  // Upsert keeps the paper's assignments (a re-import must never remove them).
  await q(sb.from('papers').upsert({ id, title: paper.title || id, source: paper.source || 'bundle', source_ref: paper.source_ref || null,
    n_blocks: paper.blocks.length, missing_assets: paper.missing_assets || [] }, { onConflict: 'id' }));
  return { id, title: paper.title, blocks: paper.blocks.length, missing_assets: paper.missing_assets || [] };
}

// The paper's PDF is not kept: it was only for the two-column reader, which
// is no longer offered (22 Dec 2026). PDFs kept before then stay in storage.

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
    return { id, title: have[0].title, missing: have[0].missing_assets || [], added: false };
  }
  onProgress(`Loading ${id} from arXiv…`);
  const { paper, assets, references, completed } = await fetchArxiv(m[0], onProgress);
  paper.id = id;
  const problems = validateBundle(paper, new Set(assets.keys()));
  if (problems.length) throw new Error('The paper did not load cleanly: ' + problems.slice(0, 3).join('; '));
  const r = await savePaper(paper, assets, onProgress);
  return { id, title: r.title, missing: r.missing_assets, added: true, references, completed };
}

// Has anyone opened or marked this paper? Then its stored copy must stay as
// it is: reading data and marks point at its passages. Being given the paper
// points at nothing in it, so a paper given out but not yet opened can still
// be loaded again.
async function paperInUse(id) {
  const [ss, ev, an] = await Promise.all([
    sb.from('reading_sessions').select('id', { count: 'exact', head: true }).eq('paper_id', id),
    sb.from('events').select('id', { count: 'exact', head: true }).eq('paper_id', id),
    sb.from('annotations').select('id', { count: 'exact', head: true }).eq('paper_id', id)]);
  for (const r of [ss, ev, an]) if (r.error) throw new Error(r.error.message);
  return (ss.count || 0) + (ev.count || 0) + (an.count || 0) > 0;
}
export const paperFree = async (id) => !(await paperInUse(id));

// Load a paper again from arXiv (after an importer fix), replacing its stored
// copy. Only while nobody has opened or marked it. A title typed
// on the paper list is kept when arXiv's page still has none.
export const reloadArxiv = (id, ...rest) => inTurn(id, () => reload(id, ...rest));
async function reload(id, onProgress = () => {}) {
  const have = (await q(sb.from('papers').select('id, title, source_ref').eq('id', id)))[0];
  if (!have) throw new Error('This paper is not on the list.');
  if (await paperInUse(id)) throw new Error('Someone has already opened or marked this paper, so it is kept as it is.');
  onProgress(`Loading ${id} from arXiv…`);
  const { paper, assets, references, completed } = await fetchArxiv(have.source_ref || id, onProgress);
  paper.id = id;
  const problems = validateBundle(paper, new Set(assets.keys()));
  if (problems.length) throw new Error('The paper did not load cleanly: ' + problems.slice(0, 3).join('; '));
  const untitled = (t) => !t || t === id || t === have.source_ref || t === paper.source_ref;
  if (untitled(paper.title) && !untitled(have.title)) paper.title = have.title;
  // pictures given to its figures (from the PDF, or added by hand) are kept
  let kept = [];
  const old = await readPaperJson(id).catch((x) => { if (x.stale) throw x; return null; });
  if (old) kept = (await import('./pdffigures.js')).carryPictures(old, paper);
  const r = await savePaper(paper, assets, onProgress);
  return { id, title: r.title, missing: r.missing_assets, references, kept, completed };
}

// A paper somebody has opened: its figures and tables shown as they load now,
// where only their look differs (looks.js). Its words, passages and everything
// recorded stay as they are. The copy before the change is kept beside its
// pictures (assets/paper-before-….json). `load`: another loader, for the tests.
export const updateLooks = (id, ...rest) => inTurn(id, () => update(id, ...rest));
async function update(id, onProgress = () => {}, { load = fetchArxiv } = {}) {
  const have = (await q(sb.from('papers').select('id, source_ref').eq('id', id)))[0];
  if (!have) throw new Error('This paper is not on the list.');
  onProgress(`Loading ${id} from arXiv…`);
  const { paper: fresh, assets, completed } = await load(have.source_ref || id, onProgress);
  if (completed?.error) throw new Error(`The PDF could not be read, so nothing was changed: ${completed.error}`);
  const { newLooks, picturesOf } = await import('./looks.js');
  const stored = await readPaperJson(id);
  const marks = await q(sb.from('annotations').select('block_id').eq('paper_id', id));
  const r = newLooks(stored, fresh, marks.map((m) => m.block_id));
  if (r.changed.length) {
    const was = new Map(stored.blocks.map((b) => [b.id, b.html]));
    const names = new Set(r.paper.blocks.filter((b) => b.html !== was.get(b.id)).flatMap(picturesOf));
    const save = [...names].filter((n) => assets.has(n));
    let k = 0;
    for (const n of save) {
      onProgress(`Saving pictures ${++k} of ${save.length}…`);
      const type = TYPES[n.split('.').pop().toLowerCase()] || 'application/octet-stream';
      await upload(`${id}/assets/${n}`, new Blob([assets.get(n)], { type }), type, n, onProgress);
    }
    onProgress('Saving the paper…');
    await upload(`${id}/assets/paper-before-${Date.now().toString(36)}.json`, new Blob([JSON.stringify(stored)], { type: 'application/json' }), 'application/json', 'the copy before the change', onProgress);
    await writePaperJson(id, r.paper);
  }
  return { changed: r.changed, marked: r.marked, differs: r.differs };
}

async function readPaperJson(id) {
  return JSON.parse(await readCurrent({
    savedAt: async () => (await q(sb.storage.from('papers').list(id, { limit: 100 }))).find((f) => f.name === 'paper.json')?.metadata?.lastModified,
    get: () => paperFile(id),
  }));
}
async function writePaperJson(id, paper) {
  await upload(`${id}/paper.json`, new Blob([JSON.stringify(paper)], { type: 'application/json' }), 'application/json', 'the paper', () => {});
  await q(sb.from('papers').update({ missing_assets: paper.missing_assets || [] }).eq('id', id));
}

// A paper's figures, for taking their pictures from the PDF: label, whether
// its picture is from the PDF, whether arXiv's page shows it without one.
export async function paperFigures(id) {
  const paper = await readPaperJson(id);
  const none = new Set((paper.missing_assets || []).map((m) => String(m).split(': ')[0]));
  return paper.blocks.filter((b) => b.type === 'figure' && b.label).map((b) => ({ label: b.label, fromPdf: !!b.from_pdf, pictureless: none.has(b.label) }));
}

// Figures as printed. arXiv's web page rebuilds each figure from the paper's
// LaTeX and sometimes gets it wrong (panels in other rows, labels on top of
// each other, parts of one picture it cannot cut out). The figure's picture
// can be taken from the paper's PDF instead (pdffigures.js). Its words and
// caption are unchanged, so marks on the paper stay where they are, and
// arXiv's version is kept to go back to. A figure that arXiv's page shows
// with something in it is changed only while nobody has opened the paper.
// (`pdf`: another address of the PDF, for the tests.)
export const useFiguresFromPdf = (id, ...rest) => inTurn(id, () => figuresAsPrinted(id, ...rest));
async function figuresAsPrinted(id, labels, onProgress = () => {}, { pdf = null } = {}) {
  const paper = await readPaperJson(id);
  if (paper.source !== 'arxiv') throw new Error('Only papers loaded from arXiv have a PDF to take figures from.');
  const none = new Set((paper.missing_assets || []).map((m) => String(m).split(': ')[0]));
  const blocks = labels.map((label) => {
    const b = paper.blocks.find((x) => x.type === 'figure' && x.label === label);
    if (!b) throw new Error(`${label} was not found in this paper.`);
    return b;
  }).filter((b) => !b.from_pdf);
  if (!blocks.length) return { done: [], missing: [] };
  if (blocks.some((b) => !none.has(b.label)) && await paperInUse(id)) throw new Error('Someone has already opened or marked this paper, so its figures are kept as they are.');
  const { applyPicture, figuresFromPdf } = await import('./pdffigures.js');
  const { pictures, missing } = await figuresFromPdf(paper, pdf || `https://arxiv.org/pdf/${paper.source_ref || id}`, blocks.map((b) => b.label), { onProgress });
  const done = [];
  for (const b of blocks) {
    const p = pictures.get(b.label);
    if (!p) continue;
    onProgress(`Saving ${b.label}…`);
    const name = `pdf-${b.id.replace(/[^\w-]+/g, '_')}-${Date.now().toString(36)}.png`;
    await upload(`${id}/assets/${name}`, p.blob, 'image/png', name, () => {});
    applyPicture(paper, b, name, p);
    done.push(b.label);
  }
  if (done.length) await writePaperJson(id, paper);
  return { done, missing };
}

// A figure taken from the PDF shown as on arXiv's web page again.
export const useWebFigure = (id, label) => inTurn(id, () => figureAsOnTheWeb(id, label));
async function figureAsOnTheWeb(id, label) {
  const paper = await readPaperJson(id);
  const b = paper.blocks.find((x) => x.type === 'figure' && x.label === label);
  if (!b || !b.from_pdf) throw new Error(`${label} is not a picture from the PDF.`);
  if (!b.web_html) throw new Error(`${label} is not on arXiv’s web page, so it can only be shown as in the PDF.`);
  if (await paperInUse(id)) throw new Error('Someone has already opened or marked this paper, so its figures are kept as they are.');
  b.html = b.web_html;
  if (b.web_missing) paper.missing_assets = [...(paper.missing_assets || []), b.web_missing];
  delete b.web_html; delete b.web_missing; delete b.from_pdf;
  await writePaperJson(id, paper);
}

// A figure that arXiv's web page shows with no picture (its converter failed
// on it): add the picture by hand, e.g. cut from the paper's PDF. The figure's
// text is unchanged, so marks on the paper stay where they are.
export const addFigurePicture = (id, label, file) => inTurn(id, () => addPicture(id, label, file));
async function addPicture(id, label, file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!TYPES[ext]) throw new Error('Use a PNG, JPEG, GIF, SVG or WebP picture.');
  const paper = await readPaperJson(id);
  const b = paper.blocks.find((x) => x.type === 'figure' && x.label === label);
  if (!b) throw new Error(`${label} was not found in this paper.`);
  if (/<img\b/.test(b.html)) throw new Error(`${label} already has a picture.`);
  const name = `added-${b.id}-${Date.now().toString(36)}.${ext}`;
  await upload(`${id}/assets/${name}`, new Blob([await file.arrayBuffer()], { type: TYPES[ext] }), TYPES[ext], name, () => {});
  const img = `<img src="assets/${name}" alt="${label}" class="ltx_graphics ltx_centering" loading="lazy">`;
  b.html = /^<figure\b[^>]*>/.test(b.html) ? b.html.replace(/^(<figure\b[^>]*>)/, `$1${img}`) : img + b.html;
  paper.missing_assets = (paper.missing_assets || []).filter((m) => !String(m).startsWith(`${label}: `));
  await upload(`${id}/paper.json`, new Blob([JSON.stringify(paper)], { type: 'application/json' }), 'application/json', 'the paper', () => {});
  await q(sb.from('papers').update({ missing_assets: paper.missing_assets }).eq('id', id));
  return paper.missing_assets;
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
  fresh.switched = await balancePicks(pid);
  return fresh;
}

// Each participant reads at least one paper picked by the admin: when all of
// someone's papers (two or more) were picked by them, one chosen at random
// becomes picked by the admin. Only a paper not started and with nothing
// recorded for it is switched, so no reading data changes meaning.
export async function balancePicks(pid) {
  const mine = await q(sb.from('assignments').select('id, paper_id, condition, status').eq('participant_id', pid));
  if (mine.length < 2 || mine.some((a) => a.condition !== 'A')) return null;
  const count = async (t, paper) => (await sb.from(t).select('id', { count: 'exact', head: true }).eq('participant_id', pid).eq('paper_id', paper)).count;
  const free = [];
  for (const a of mine.filter((x) => x.status === 'not_started')) {
    if (!(await count('reading_sessions', a.paper_id)) && !(await count('events', a.paper_id)) && !(await count('annotations', a.paper_id))) free.push(a);
  }
  if (!free.length) return null;
  const pick = free[crypto.getRandomValues(new Uint32Array(1))[0] % free.length];
  await q(sb.from('assignments').update({ condition: 'B' }).eq('id', pick.id).eq('condition', 'A'));
  return pick.paper_id;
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
  else if (kind === 'measures') {
    const rows = (await compare(params)).filter((r) => !opts.paper || r.paper_id === opts.paper);
    download(opts.paper ? `FS-1_measures_${opts.paper}_${stamp()}.csv` : 'measures.csv', csv(measureRows(rows)), 'text/csv');
  }
}

// The plain-named measures, one row per participant x paper.
function measureRows(rows) {
  return rows.map((r) => ({ participant: r.code, paper: r.paper_id, picked_by: PICKED_BY[r.condition] || '', status: r.status,
    layout: { one: 'one column', two: 'two columns', pages: 'pages (earlier reader)' }[r.layout] || '',
    ...Object.fromEntries(MEASURES.flatMap((m) => [[`${m.group}_${nameWithUnit(m, { csv: true })}`, !applies(m, r) ? '' : m.unit === '%' && r[m.key] != null ? Math.round(r[m.key] * 1000) / 10 : r[m.key]],
      ...(m.unit === 'text' ? [[`${m.group}_${m.name} (count)`, r[`${m.key}_n`]], [`${m.group}_${m.name} (figures tied)`, r[`${m.key}_tied`]]] : [])])),
    days: r.days, same_day: r.same_day, passages_read: r.passages_read, passages_total: r.passages_total,
    most_time_in: r.top_section, finished: r.finished }));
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
  // What is on record for each participant goes with their row.
  tables.participants = tables.participants.map((p) => { const r = recordOf(tables.study_settings, p.user_id); return { ...p, name_on_record: r.name, study_allotted: r.allotted }; });
  tables.study_settings = tables.study_settings.filter((s) => !s.key.startsWith(recordKey('')));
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
    '  profile.json            questionnaire answers, phase, their papers (picked_by: participant or admin), your notes\n' +
    '  site_visits.csv         signing in and out of the site\n' +
    '  summary.txt             the measures for each paper, in plain words\n' +
    '  marks.csv               every mark they made, with the passage and your codes\n' +
    '  <paper>/measures.csv    the measures for that paper: value, in words, details, how each is counted (also as measures.json)\n' +
    '  <paper>/sittings.csv    each sitting: date, times, reading minutes, break before\n' +
    '  <paper>/section_order.csv   the sections in the order they were read, whether they jumped there, and how (scrolling or the list)\n' +
    '  <paper>/jumps.csv       each jump to another section (not the next one not read yet): when, from, to, how\n' +
    '  <paper>/figures.csv, tables.csv   each figure and table: times enlarged or zoomed in, time in the large viewer, time in focus, times gone back to\n' +
    '  <paper>/sections.csv    time in each section\n' +
    '  <paper>/activity.csv    everything they did with that paper, oldest first, in the words of the Live page\n' +
    '  <paper>/passages.csv, moves.csv   one column: each passage read, and every move of the card (§3.2 ¶4, Figure 2, Figure 2 caption)\n' +
    '  <paper>/screens.csv     two columns: each place the screen stayed, the passage at its top, figures and tables on it\n' +
    '  <paper>/sitting_N_<date>/timeline.csv   what they did, section by section, with times\n\n' +
    'The reader is one scrolling page with the list of sections beside it, in one column (like arXiv’s web page) or two (the paper’s own pages), as each participant chose.\n' +
    'One column shows the passage being read as a card. Two columns have no card, since which column is being read cannot be known: what was on screen is recorded instead, and a section counts as read when it fills most of a screen held at least 1.5 s.\n' +
    'Nothing is measured by page: in two columns a page number only says where something sits.\n\n' +
    'measures.csv: one row per participant x paper, every measure, plain names.\n\n' +
    'For your own analysis:\n' +
    'tables/: every database table as JSON (events.jsonl: one event per line; t_client is the reader clock in ms).\n' +
    'csv/: the same tables as CSV, for Excel/R/SPSS.\n' +
    `analysis/: the full analysis per participant x paper with settings ${JSON.stringify({ ...DEFAULTS, ...(params || {}) })}.\n` +
    'papers/: the block structure the readers saw.\nRecompute with other thresholds: python analysis/analyze.py <this zip>\n');
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

// One participant's analysis of one paper, as a .zip of CSV files.
export async function exportPaperAnalysis(pid, paperId, params) {
  const code = (await q(sb.from('participants').select('code').eq('user_id', pid)))[0]?.code || 'participant';
  const [paper, ovRows, evAll, marks, labels, title, assignment] = await Promise.all([
    loadPaper(paperId), q(sb.from('section_categories').select('*').eq('paper_id', paperId)),
    all(() => sb.from('events').select('session_id, seq, t_client, t_server, type, block_id, paper_id, phase, data').eq('participant_id', pid).eq('paper_id', paperId).order('t_client').order('seq')),
    q(sb.from('annotations').select('*').eq('participant_id', pid).eq('paper_id', paperId).order('created_at')),
    q(sb.from('labels').select('id, name')), q(sb.from('papers').select('title').eq('id', paperId)), assignmentOf(pid, paperId),
  ]);
  const ov = Object.fromEntries(ovRows.map((r) => [r.section_id, r.category]));
  const ev = evAll.filter((e) => !params?.phase || params.phase === 'all' || e.phase === params.phase);
  const R = analyse(ev, paper, params, ov, marks.filter((x) => !x.deleted_at));
  withEase(R.summary, assignment);
  const namesOf = await (await paperNames())(new Set([paperId]));
  const labelOf = (id) => labels.find((l) => l.id === id)?.name || null;
  const out = paperFiles({ R, paper, all: evAll, marks, namesOf, labelOf, params });
  const zip = new JSZip();
  const dir = `FS-1_${code}_${paperId}`;
  for (const [name, content] of out.files) zip.file(`${dir}/${name}`, content);
  zip.file(`${dir}/summary.txt`, [`${code} · ${title[0]?.title || paperId} (${paperId})`, `Exported ${new Date().toLocaleString()}`, '', ...out.lines, ''].join('\n'));
  zip.file(`${dir}/README.txt`, PAPER_README);
  download(`${dir}_analysis_${stamp()}.zip`, await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }), 'application/zip');
}
async function perParticipant(zip, tables, events, params, onProgress) {
  const labels = tables.labels;
  const labelOf = (id) => labels.find((l) => l.id === id)?.name || null;
  const names = await paperNames();
  const rowsForMeasures = [];
  const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-');
  for (const p of tables.participants) {
    const dir = `participants/${p.code}`;
    onProgress(`${p.code}…`);
    const { user_id, ...profile } = p;
    profile.notes = tables.participant_notes.find((n) => n.participant_id === user_id)?.notes || '';
    profile.papers = tables.assignments.filter((a) => a.participant_id === user_id).sort((a, b) => a.position - b.position)
      .map((a) => ({ paper: a.paper_id, condition: a.condition, picked_by: PICKED_BY[a.condition] || '', position: a.position + 1, status: a.status, familiarity_paper: a.familiarity_paper, familiarity_topic: a.familiarity_topic }));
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
      const S = withEase(R.summary, tables.assignments.find((x) => x.participant_id === user_id && x.paper_id === a.paper));
      const pdir = `${dir}/${safe(a.paper)}`;
      const out = paperFiles({ R, paper, all, marks: theirMarks.filter((x) => x.paper_id === a.paper), namesOf, labelOf, params });
      for (const [name, content] of out.files) zip.file(`${pdir}/${name}`, content);
      summary.push(`${a.paper} (picked by ${PICKED_BY[a.condition] || '?'}, ${a.status})`, ...out.lines, '');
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
