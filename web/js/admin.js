import { el, toast } from './ui.js';
import { dwellStrip, fmtDur, groupedBars, hbars, sparkline, traceChart } from './charts.js';
import { requireRole, signOut } from './sb.js';
import { Live } from './live.js';
import * as D from './data.js';

const ME = await requireRole('admin');

const $ = (id) => document.getElementById(id);
const STATUS = {
  reading: { c: 'var(--good)', icon: '●', text: 'Reading' },
  idle: { c: 'var(--warning)', icon: '◐', text: 'Idle' },
  away: { c: 'var(--serious)', icon: '◑', text: 'Tab hidden' },
  online: { c: 'var(--accent)', icon: '○', text: 'Signed in, not reading' },
  stalled: { c: 'var(--critical)', icon: '⚠', text: 'Silent' },
  offline: { c: 'var(--off)', icon: '○', text: 'Offline' },
};
let hub = null;                  // Live: participant id -> state, realtime
const live = new Map();
const feed = [];
let participants = [];
let papers = [];
let labels = [];
let soundOn = true;
try { soundOn = localStorage.getItem('sound') !== 'off'; } catch (_) {}

// ------------------------------------------------------------------ tabs
let currentTab = 'live';
function showTab(name) {
  currentTab = name;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll('main > section').forEach((s) => s.classList.toggle('hidden', s.id !== `tab-${name}`));
  return ({ live: renderLive, participants: renderParticipants, papers: renderPapers, annotations: renderAnnotations, compare: renderCompare, export: renderExport })[name]();
}
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('out').onclick = signOut;
const setSoundLabel = () => { $('sound').textContent = soundOn ? '🔔 Sound on' : '🔕 Sound off'; };
setSoundLabel();
$('sound').onclick = () => { soundOn = !soundOn; try { localStorage.setItem('sound', soundOn ? 'on' : 'off'); } catch (_) {} setSoundLabel(); };
const setNotifLabel = () => { if (!('Notification' in window)) $('notif').hidden = true; else if (Notification.permission === 'granted') $('notif').textContent = 'Desktop alerts on'; };
setNotifLabel();
$('notif').onclick = async () => { if ('Notification' in window) { await Notification.requestPermission(); setNotifLabel(); } };

let enrollCode = '';
async function loadBase() {
  const b = await D.loadBase();
  participants = b.participants; papers = b.papers; labels = b.labels; enrollCode = b.enroll;
  window.__questions = b.questions; window.__categories = D.CATEGORIES;
}

// ------------------------------------------------------------------ realtime
async function connect() {
  hub = new Live({
    onState: (st) => { live.set(st.participant, st); if (currentTab === 'live') updateCard(st); },
    onEvents: (st, events) => {
      const interesting = events.filter((e) => !['heartbeat', 'scroll'].includes(e.type));
      interesting.forEach((e) => feed.unshift({ ...e, code: st.code, participant: st.participant, entry: 'event' }));
      if (feed.length > 400) feed.length = 400;
      if (currentTab === 'live' && interesting.length) renderFeed();
      if (openAnalysis && openAnalysis.pid === st.participant) scheduleAnalysisRefresh();
    },
    onAlarm: (a) => {
      feed.unshift({ ...a, entry: 'alarm' });
      if (feed.length > 400) feed.length = 400;
      if (currentTab === 'live') renderFeed();
      ring(a);
    },
  });
  hub.onConnection = (status) => {
    const ok = status === 'SUBSCRIBED';
    $('conn').textContent = ok ? 'live' : status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' ? 'reconnecting…' : 'connecting…';
    $('conn').style.color = ok ? 'var(--good)' : 'var(--critical)';
  };
  await hub.start(participants);
  for (const [k, v] of hub.state) live.set(k, v);
  if (currentTab === 'live') renderLive();
}

let audioCtx;
function ring(a) {
  if (!a.notify) return;
  const loud = ['started', 'resumed', 'left', 'stalled', 'finished', 'signed_in', 'signed_out'].includes(a.kind);
  if (!loud) return;
  toast(a.text);
  if (soundOn) {
    try {
      audioCtx = audioCtx || new AudioContext();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = a.kind === 'left' || a.kind === 'stalled' ? 440 : 880;
      g.gain.setValueAtTime(0.0001, audioCtx.currentTime); g.gain.exponentialRampToValueAtTime(0.2, audioCtx.currentTime + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.35);
      o.connect(g).connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.4);
    } catch (_) {}
  }
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    try { new Notification('Reading study', { body: a.text, tag: `p${a.participant}` }); } catch (_) {}
  }
}

// ------------------------------------------------------------------ live
function statusChip(status) {
  const s = STATUS[status] || STATUS.offline;
  return el('span', { class: `status ${status}`, style: { '--c': s.c } }, el('span', { class: 'dot', 'aria-hidden': 'true' }), s.text);
}
function paperTitle(id) { return papers.find((p) => p.id === id)?.title || id || '—'; }
function sectionTitle(paperId, sid) { return papers.find((p) => p.id === paperId)?.sections?.find((s) => s.id === sid)?.title || ''; }
function ago(t) { if (!t) return 'never'; const s = Math.round(Date.now() / 1000 - t); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`; }

function renderLive() {
  const root = $('tab-live');
  root.replaceChildren(el('div', { class: 'live-layout' },
    el('div', { class: 'stack' },
      el('div', { class: 'row' }, el('h2', { style: 'margin:0' }, 'Participants'), el('span', { class: 'spacer' }),
        el('div', { class: 'legend' }, ...Object.entries(STATUS).map(([k, s]) => el('span', { class: `status ${k}`, style: { '--c': s.c } }, el('span', { class: 'dot' }), s.text)))),
      el('div', { class: 'grid-cards', id: 'cards' })),
    el('div', { class: 'card' }, el('h3', {}, 'Live feed'), el('div', { class: 'feed', id: 'feed' }))));
  const cards = $('cards');
  const ids = new Set([...participants.map((p) => p.user_id), ...live.keys()]);
  if (!ids.size) cards.append(el('p', { class: 'muted' }, 'No participants yet.'));
  [...ids].sort((a, b) => (codeOf(a) > codeOf(b) ? 1 : -1)).forEach((id) => {
    cards.append(el('div', { class: 'pcard', id: `card-${id}` }));
    updateCard(live.get(id) || { participant: id, code: codeOf(id), status: 'offline', trace: [], alarm: participants.find((p) => p.user_id === id)?.alarm });
  });
  renderFeed();
}
function codeOf(id) { return participants.find((p) => p.user_id === id)?.code || live.get(id)?.code || String(id); }

function updateCard(st) {
  const card = $(`card-${st.participant}`);
  if (!card) { if (currentTab === 'live') renderLive(); return; }
  const p = participants.find((x) => x.user_id === st.participant);
  const bell = el('button', { class: `btn small bell${st.alarm ? '' : ' off'}`, title: st.alarm ? 'Alarms on for this participant' : 'Alarms off', onclick: async () => {
    await D.updateParticipant(st.participant, { alarm: !st.alarm });
    st.alarm = !st.alarm; updateCard(st);
  } }, st.alarm ? '🔔' : '🔕');
  const spark = el('div');
  card.replaceChildren(...[
    el('div', { class: 'row' }, el('span', { class: 'code' }, st.code), el('span', { class: 'muted small' }, p?.name || ''), el('span', { class: 'spacer' }), bell),
    el('div', { class: 'row' }, statusChip(st.status), el('span', { class: 'pill' }, st.phase || p?.phase || '')),
    el('div', { class: 'small', style: 'font-family:var(--serif)' }, st.paper_id ? paperTitle(st.paper_id) : el('span', { class: 'muted' }, 'No paper open')),
    st.block ? el('div', { class: 'small muted' }, `${sectionTitle(st.paper_id, st.section)}${st.label ? ' · ' + st.label : ''} · block ${st.block_index != null ? st.block_index + 1 : '?'}`) : null,
    spark,
    el('div', { class: 'row small muted' }, el('span', { 'data-ago': st.last_event_at || '' }, `last event ${ago(st.last_event_at)}`), el('span', { class: 'spacer' }),
      st.paper_id ? el('button', { class: 'btn small', onclick: () => openParticipant(st.participant, st.paper_id) }, 'Analyse') : null)].filter(Boolean));
  sparkline(spark, st.trace || [], { width: 260, height: 40 });
}
setInterval(() => document.querySelectorAll('[data-ago]').forEach((n) => { const t = +n.dataset.ago; n.textContent = `last event ${ago(t || null)}`; }), 5000);

const EVENT_TEXT = {
  focus: (e) => `→ ${e.block_id} (${e.data?.method}${e.data?.distance ? ', ' + (e.data.distance > 0 ? '+' : '') + e.data.distance : ''})`,
  zoom: (e) => `zoom ${e.data?.target} ${e.data?.from}→${e.data?.to}`,
  figure_open: (e) => `opened ${e.block_id} in viewer`, figure_close: (e) => `closed viewer (${fmtDur(e.data?.ms)})`,
  ref_click: (e) => `clicked ref “${e.data?.text}”`, search_query: (e) => `searched “${e.data?.q}”`,
  idle_start: () => 'went idle', idle_end: (e) => `back after ${fmtDur(e.data?.idle_ms)}`,
  visibility: (e) => `tab ${e.data?.state}`, session_start: () => 'session started', session_end: (e) => `session ended (${e.data?.reason})`,
  annotation_create: () => 'added annotation', paper_finish: () => 'finished paper',
  visit_sign_in: () => 'signed in', visit_open_home: () => 'opened their paper list', visit_sign_out: () => 'signed out',
};
function renderFeed() {
  const f = $('feed'); if (!f) return;
  f.replaceChildren(...feed.slice(0, 150).map((x) => {
    const t = new Date(x.entry === 'alarm' ? x.at * 1000 : x.t_client).toLocaleTimeString();
    const text = x.entry === 'alarm' ? el('b', {}, x.text) : el('span', {}, el('b', {}, x.code), ' ', (EVENT_TEXT[x.type] || ((e) => e.type))(x));
    return el('div', { class: 'item' }, el('span', { class: 't' }, t), text);
  }));
}

// ------------------------------------------------------------------ participants
async function renderParticipants() {
  await loadBase();
  const root = $('tab-participants');
  const Q = window.__questions;
  const table = el('table', { class: 'data' }, el('thead', {}, el('tr', {}, ['Code', 'Name', 'Role', 'Reads', 'Order', 'Phase', 'Papers', 'Events', 'Marks', 'Last sign-in', ''].map((h) => el('th', {}, h)))),
    el('tbody', {}, participants.map((p) => el('tr', { class: 'click', onclick: () => openParticipant(p.user_id) },
      el('td', {}, el('b', {}, p.code)), el('td', {}, p.name || ''), el('td', {}, p.role === 'Other' ? p.role_other : p.role || ''), el('td', {}, p.reading_freq || ''),
      el('td', {}, p.order_group || ''), el('td', {}, p.phase), el('td', {}, p.assignments.map((a) => `${a.condition}:${a.paper_id}`).join(', ')),
      el('td', { class: 'num' }, p.n_events), el('td', { class: 'num' }, p.n_annotations),
      el('td', { class: 'small' }, p.last_visit ? new Date(p.last_visit.at).toLocaleString() : '—'),
      el('td', {}, el('button', { class: 'btn small danger', onclick: (e) => { e.stopPropagation(); removeParticipant(p); } }, 'Remove'))))));
  const code = el('input', { type: 'text', value: enrollCode, placeholder: 'empty = registration closed', style: 'width:220px' });
  code.onchange = async () => { await D.setEnrollCode(code.value.trim()); enrollCode = code.value.trim(); toast(enrollCode ? 'Study code saved — registration is open' : 'Registration closed'); };
  const create = el('div', { class: 'stack' },
    el('div', { class: 'row' }, el('label', { class: 'small' }, 'Study code participants need to register: ', code)),
    el('div', { class: 'row' },
      el('a', { class: 'btn primary', href: 'register.html?admin=1', target: '_blank' }, 'Register a participant now'),
      el('span', { class: 'small muted' }, 'Opens the questionnaire in a new tab for filling in together; your own sign-in is not affected. Participants can also register themselves from the sign-in page while a study code is set.')));
  root.replaceChildren(el('div', { class: 'stack' },
    el('div', { class: 'row' }, el('h2', { style: 'margin:0' }, 'Participants'), el('span', { class: 'spacer' }),
      el('span', { class: 'small muted' }, enrollCode ? 'Registration is open.' : 'Registration is closed (no study code).'),
      el('button', { class: 'btn', onclick: async () => { await D.counterbalance(); toast('Orders alternated: AB, BA, AB…'); renderParticipants(); } }, 'Counterbalance order')),
    el('div', { class: 'card scroll-x' }, table),
    el('details', { class: 'card', open: !participants.length }, el('summary', {}, el('b', {}, 'Registration')), el('div', { style: 'margin-top:12px' }, create)),
    el('div', { id: 'pdetail' })));
}

// Permanent: the account and everything recorded for it. Typing the login ID confirms.
async function removeParticipant(p) {
  const typed = prompt(`Remove ${p.code} (${p.name || 'no name'}) permanently?\n\nThis deletes their login and ALL their data: ${p.n_events} events, ${p.n_annotations} marks, sessions and answers. It cannot be undone — export first if you may need it.\n\nType ${p.code} to confirm.`);
  if (typed === null) return;
  if (typed.trim().toUpperCase() !== p.code.toUpperCase()) { toast('Not removed: the login ID did not match.'); return; }
  try {
    await D.deleteParticipant(p.user_id);
    live.delete(p.user_id); hub?.state.delete(p.user_id);
    toast(`${p.code} removed`);
    $('pdetail')?.replaceChildren();
    renderParticipants();
  } catch (x) { toast(x.message, 8000); }
}

// ------------------------------------------------------------------ activity log (everything recorded, newest first)
function describeActivity(r) {
  const d = r.data || {};
  if (r.source === 'visit') return { sign_in: 'Signed in', open_home: 'Opened their paper list', sign_out: 'Signed out' }[r.type] || r.type;
  if (r.source === 'mark') return `Marked ${d.kind}${r.block_id ? ' ' + r.block_id : ''}: ${d.label || ''}${d.own_words ? ` “${d.own_words}”` : ''}${d.note ? ` — ${d.note}` : ''}${r.type !== 'mark' ? ' (later deleted)' : ''}`;
  const f = EVENT_TEXT[r.type];
  return f ? f({ ...r, data: d }) : `${r.type}${r.block_id ? ' ' + r.block_id : ''}`;
}
function activityLog(pid) {
  const body = el('tbody');
  const quiet = el('input', { type: 'checkbox', checked: true });
  const more = el('button', { class: 'btn small' }, 'Load older');
  let oldest = null;
  const load = async (reset) => {
    if (reset) { body.replaceChildren(); oldest = null; }
    more.disabled = true;
    try {
      const r = await D.activity(pid, { before: oldest, quiet: quiet.checked });
      r.rows.forEach((x) => body.append(el('tr', {},
        el('td', { class: 'small', style: 'white-space:nowrap' }, new Date(x.at).toLocaleString()),
        el('td', { class: 'small' }, x.source), el('td', { class: 'small' }, x.paper_id || ''), el('td', { class: 'small' }, x.phase || ''),
        el('td', {}, describeActivity(x)),
        el('td', { class: 'small muted', style: 'max-width:280px;word-break:break-word' }, Object.keys(x.data || {}).length ? JSON.stringify(x.data) : ''))));
      oldest = r.oldest;
      more.hidden = !r.more;
      if (!body.children.length) body.append(el('tr', {}, el('td', { colspan: 6, class: 'muted' }, 'Nothing recorded yet.')));
    } catch (x) { toast(x.message); }
    more.disabled = false;
  };
  quiet.onchange = () => load(true);
  more.onclick = () => load(false);
  load(true);
  return el('details', { class: 'card' }, el('summary', {}, el('b', {}, 'Activity log — everything recorded for this participant')),
    el('div', { class: 'row small', style: 'margin:10px 0' }, el('label', {}, quiet, ' hide heartbeats and scroll batches'), el('span', { class: 'spacer' }),
      el('span', { class: 'muted' }, 'Newest first. “data” is exactly what was stored.')),
    el('div', { class: 'scroll-x', style: 'max-height:60vh;overflow:auto' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['When', 'Source', 'Paper', 'Phase', 'What', 'data'].map((h) => el('th', {}, h)))), body)),
    el('div', { style: 'margin-top:8px' }, more));
}

function showCredentials(user, pw) {
  const m = el('div', { class: 'card stack', style: 'position:fixed;inset:auto 16px 16px auto;z-index:100;max-width:360px' },
    el('b', {}, 'Give these to the participant'), el('div', { style: 'font-family:var(--mono);font-size:1.05rem' }, `Login ID: ${user}`, el('br'), `Password: ${pw}`),
    el('p', { class: 'small muted', style: 'margin:0' }, 'The password is shown only now.'), el('button', { class: 'btn', onclick: () => m.remove() }, 'Done'));
  document.body.append(m);
}

async function openParticipant(pid, paperId) {
  if (currentTab !== 'participants') { await showTab('participants'); }
  await loadBase();
  const p = participants.find((x) => x.user_id === pid);
  const box = $('pdetail');
  if (!p || !box) return;
  const phaseSel = el('select', {}, ['reading', 'annotation', 'done'].map((ph) => el('option', { value: ph, selected: p.phase === ph }, ph)));
  phaseSel.onchange = async () => { await D.updateParticipant(pid, { phase: phaseSel.value }); toast(`${p.code} → ${phaseSel.value} (pushed to their reader)`); };
  const notes = el('textarea', { placeholder: 'Researcher notes (private)' }, p.notes || '');
  notes.onchange = () => D.updateParticipant(pid, { notes: notes.value }).then(() => toast('Notes saved'));
  const paperSel = el('select', { name: 'paper_id' }, papers.map((x) => el('option', { value: x.id }, `${x.id} — ${x.title.slice(0, 60)}`)));
  const add = el('form', { class: 'row' }, paperSel, el('select', { name: 'condition' }, el('option', { value: 'A' }, 'A · participant-selected'), el('option', { value: 'B' }, 'B · researcher-selected')),
    el('button', { class: 'btn', type: 'submit' }, 'Assign paper'));
  add.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(add));
    try { await D.addAssignment(pid, fd.paper_id, fd.condition); openParticipant(pid); }
    catch (x) { toast(x.message); }
  });
  const rows = p.assignments.map((a) => el('tr', {},
    el('td', {}, a.position + 1), el('td', {}, el('b', {}, a.condition)), el('td', {}, a.title), el('td', {}, a.status),
    el('td', {}, a.familiarity_paper ?? '–', ' / ', a.familiarity_topic ?? '–'),
    el('td', {}, el('div', { class: 'row' },
      el('button', { class: 'btn small primary', onclick: () => showAnalysis(pid, a.paper_id) }, 'Analyse'),
      el('button', { class: 'btn small', title: 'Move up', onclick: async () => { await D.updateAssignment(a.id, { position: Math.max(0, a.position - 1) }); openParticipant(pid); } }, '↑'),
      el('button', { class: 'btn small danger', onclick: async () => { if (confirm('Remove this assignment? Reading data stays in the database.')) { await D.deleteAssignment(a.id); openParticipant(pid); } } }, 'Remove')))));
  const kinds = (p.paper_kinds || []).map((k) => el('li', {}, k.split(':')[0]));
  box.replaceChildren(el('div', { class: 'card stack' },
    el('div', { class: 'row' }, el('h2', { style: 'margin:0' }, `${p.code} · ${p.name || ''}`), el('span', { class: 'spacer' }),
      el('label', { class: 'small' }, 'Phase ', phaseSel),
      el('button', { class: 'btn small', onclick: async () => { try { showCredentials(p.code, await D.resetPassword(pid)); } catch (x) { toast(x.message); } } }, 'New password'),
      el('button', { class: 'btn small danger', onclick: () => removeParticipant(p) }, 'Remove participant')),
    el('div', { class: 'two' },
      el('div', { class: 'small' },
        el('div', {}, el('b', {}, 'Gender: '), p.gender === 'Other' ? `Other (${p.gender_other})` : p.gender || '—'),
        el('div', {}, el('b', {}, 'Role: '), p.role === 'Other' ? `Other (${p.role_other})` : p.role || '—'),
        el('div', {}, el('b', {}, 'Reads papers: '), p.reading_freq || '—'),
        el('div', {}, el('b', {}, 'Condition order: '), p.order_group || '—'),
        el('div', {}, el('b', {}, 'Paper kinds:'), el('ul', { style: 'margin:4px 0' }, kinds))),
      notes),
    el('h3', {}, 'Papers'),
    el('div', { class: 'scroll-x' }, el('table', { class: 'data' }, el('thead', {}, el('tr', {}, ['#', 'Cond.', 'Paper', 'Status', 'Familiarity paper / topic', ''].map((h) => el('th', {}, h)))), el('tbody', {}, rows))),
    add,
    activityLog(pid),
    el('div', { id: 'analysis' })));
  box.scrollIntoView({ behavior: 'smooth' });
  if (paperId) showAnalysis(pid, paperId);
}

// ------------------------------------------------------------------ analysis
let openAnalysis = null, refreshTimer = null;
const params = { settle_ms: 1500, pause_s: 60, crossref_window_s: 300, phase: 'reading' };
function scheduleAnalysisRefresh() { if (refreshTimer) return; refreshTimer = setTimeout(() => { refreshTimer = null; if (openAnalysis && currentTab === 'participants') showAnalysis(openAnalysis.pid, openAnalysis.paper, true); }, 5000); }
const qs = () => new URLSearchParams(params).toString();

async function showAnalysis(pid, paperId, quiet = false) {
  openAnalysis = { pid, paper: paperId };
  const box = $('analysis'); if (!box) return;
  let r;
  try { r = await D.analysis(pid, paperId, params); } catch (x) { box.replaceChildren(el('p', { class: 'error' }, x.message)); return; }
  const S = r.summary;
  const tile = (k, v, label) => el('div', { class: 'tile', title: k }, el('div', { class: 'v' }, v ?? '–'), el('div', { class: 'k' }, label));
  const paramForm = el('form', { class: 'row small' },
    el('label', {}, 'settle ms ', el('input', { type: 'number', name: 'settle_ms', value: params.settle_ms, style: 'width:90px' })),
    el('label', {}, 'pause s ', el('input', { type: 'number', name: 'pause_s', value: params.pause_s, style: 'width:80px' })),
    el('label', {}, 'cross-ref window s ', el('input', { type: 'number', name: 'crossref_window_s', value: params.crossref_window_s, style: 'width:80px' })),
    el('label', {}, 'events ', el('select', { name: 'phase' }, ['reading', 'annotation', 'all'].map((v) => el('option', { value: v, selected: params.phase === v }, v === 'all' ? 'both phases' : `${v} phase`)))),
    el('button', { class: 'btn small', type: 'submit' }, 'Recompute'));
  paramForm.addEventListener('submit', (e) => { e.preventDefault(); Object.assign(params, Object.fromEntries(new FormData(paramForm))); showAnalysis(pid, paperId); });
  const traceBox = el('div'); const stripBox = el('div'); const secBox = el('div'); const catBox = el('div');
  const epList = el('div', { class: 'stack' });
  const blocks = r.paper.blocks, sections = r.paper.sections;
  const figRows = r.figures.map((f) => el('tr', {}, el('td', {}, f.label || f.block), el('td', { class: 'num' }, f.visits), el('td', { class: 'num' }, fmtDur(f.dwell_ms)), el('td', { class: 'num' }, fmtDur(f.viewer_ms)),
    el('td', { class: 'num' }, f.zoom_ops), el('td', {}, f.cited_by.length), el('td', {}, f.first_visit_before_citing_text == null ? '–' : f.first_visit_before_citing_text ? 'before text' : 'after text')));
  const agentBox = el('div', { class: 'stack' });
  box.replaceChildren(el('div', { class: 'stack', style: 'margin-top:18px' },
    el('div', { class: 'row' }, el('h2', { style: 'margin:0' }, `Analysis · ${r.paper.title}`), el('span', { class: 'spacer' }), paramForm),
    el('p', { class: 'small muted', style: 'margin:0' }, 'Updates live while the participant reads. “Settled” = held in focus at least the settle time; shorter visits are passing through blurred blocks.'),
    el('div', { class: 'group-h' }, 'A · Navigation'),
    el('div', { class: 'tiles' }, tile('block_transitions', S.block_transitions, 'block transitions'), tile('backward_transitions', S.backward_transitions, 'backward moves'),
      tile('settled_transitions', S.settled_transitions, 'settled transitions'), tile('settled_backward', S.settled_backward, 'settled backward'),
      tile('linearity', S.linearity, 'linearity (0–1)'), tile('revisits', S.revisits, 'block revisits'), tile('coverage', S.coverage != null ? Math.round(S.coverage * 100) + '%' : '–', 'blocks read'),
      tile('scroll_px', S.scroll_px, 'scroll distance px'), tile('zoom_ops_text', S.zoom_ops_text, 'text zooms'), tile('searches', S.searches, 'searches'),
      tile('nav_outline', S.nav_outline, 'section-list jumps'), tile('ref_clicks', S.ref_clicks, 'reference clicks')),
    el('div', { class: 'group-h' }, 'B · Text ↔ figure'),
    el('div', { class: 'tiles' }, tile('figures_visited', `${S.figures_visited}/${S.figures_total}`, 'visuals visited'), tile('figure_revisits', S.figure_revisits, 'figure revisits'),
      tile('text_to_figure', S.text_to_figure, `text→figure (${S.text_to_figure_cited} cited)`), tile('figure_to_text', S.figure_to_text, `figure→text (${S.figure_to_text_cited} cited)`),
      tile('crossref_episodes', S.crossref_episodes, 'cross-ref episodes'), tile('crossref_returns', S.crossref_returns, 'returns to a figure'),
      tile('figure_dwell_s', fmtDur(S.figure_dwell_s * 1000), 'time on visuals'), tile('zoom_ops_figure', S.zoom_ops_figure, 'figure zooms'), tile('figure_viewer_opens', S.figure_viewer_opens, 'viewer opens')),
    el('div', { class: 'group-h' }, 'C · Continuity'),
    el('div', { class: 'tiles' }, tile('active_min', S.active_min + ' min', 'active time'), tile('span_min', S.span_min + ' min', 'first→last event'), tile('sessions', S.sessions, 'sessions'),
      tile('pauses', S.pauses, `pauses > ${r.params.pause_s}s`), tile('pause_total_min', S.pause_total_min + ' min', 'paused'), tile('median_resumption_s', S.median_resumption_s != null ? S.median_resumption_s + ' s' : '–', 'median resumption'),
      tile('resumptions_with_lookback', S.resumptions_with_lookback, 'resumes with look-back'), tile('median_words_per_min', S.median_words_per_min, 'median words/min'), tile('annotations', S.annotations, 'annotations')),
    el('div', { class: 'chartbox stack' }, el('div', { class: 'row' }, el('h3', { style: 'margin:0' }, 'Reading trace'), el('span', { class: 'spacer' }),
      el('div', { class: 'legend' }, el('span', {}, el('i', { style: 'background:var(--series-1)' }), 'text block'), el('span', {}, el('i', { style: 'background:var(--series-2)' }), 'figure / table'),
        el('span', {}, el('i', { style: 'background:var(--ink-3);opacity:.35;height:10px' }), 'pause'), el('span', {}, '● annotation (label colour)'))),
      el('p', { class: 'small muted', style: 'margin:0' }, 'Down = further into the paper. Flat segments are time spent on a block; vertical lines are moves. Hover for the block.'), traceBox),
    el('div', { class: 'chartbox stack' }, el('h3', { style: 'margin:0' }, 'Active time per block, in paper order'),
      el('div', { class: 'legend' }, el('span', {}, el('i', { style: 'background:linear-gradient(90deg,var(--seq-1),var(--seq-5));width:60px' }), 'less → more time'), el('span', {}, el('i', { style: 'background:var(--series-2)' }), 'figure / table')), stripBox),
    el('div', { class: 'two' }, el('div', { class: 'chartbox' }, el('h3', {}, 'Active time by section'), secBox), el('div', { class: 'chartbox' }, el('h3', {}, 'Active time by section role'), catBox)),
    el('div', { class: 'two' },
      el('div', { class: 'chartbox' }, el('h3', {}, 'Episodes (click to highlight)'), epList),
      el('div', { class: 'chartbox' }, el('h3', {}, 'Figures and tables'), el('div', { class: 'scroll-x' }, el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, ['Visual', 'Visits', 'Dwell', 'Viewer', 'Zooms', 'Cited by', 'First seen'].map((h, i) => el('th', { class: i && i < 5 ? 'num' : '' }, h)))), el('tbody', {}, figRows))))),
    el('div', { class: 'chartbox stack' }, el('h3', { style: 'margin:0' }, `Annotations (${r.annotations.length})`), ...r.annotations.map(annCard)),
    el('div', { class: 'chartbox stack' }, el('div', { class: 'row' }, el('h3', { style: 'margin:0' }, 'Pattern agent'), el('span', { class: 'spacer' }),
      (() => {
        const f = el('input', { type: 'file', accept: '.json', style: 'max-width:240px' });
        f.onchange = async () => { try { const n = await D.importAgentNote(f.files[0]); toast(`Note for ${n.participant_code} imported`); showAnalysis(pid, paperId); } catch (x) { toast(x.message, 8000); } };
        return el('label', { class: 'btn small' }, 'Import a note (.json) ', f);
      })()),
      el('p', { class: 'small muted', style: 'margin:0' }, 'Made on your machine with scripts/agent_note.py from an export (the model key never touches this website). Code computes every number and episode above; the model only describes the pattern and drafts neutral interview probes, citing episode ids that code then checks.'),
      agentBox)));
  const tc = traceChart(traceBox, { visits: r.visits, pauses: r.pauses.filter((p) => !p.between_sessions), blocks, sections, annotations: r.annotations }, { height: Math.min(520, Math.max(260, blocks.length * 4)) });
  dwellStrip(stripBox, { blocks, dwell: r.dwell.block, sections });
  const secItems = sections.filter((s) => r.dwell.section[s.id]).map((s) => ({ label: s.title, value: r.dwell.section[s.id] }));
  hbars(secBox, secItems, { format: fmtDur });
  hbars(catBox, Object.entries(r.dwell.category).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: k, value: v })), { format: fmtDur });
  const t0 = r.visits[0]?.start || 0;
  if (!r.episodes.length) epList.append(el('p', { class: 'muted small' }, 'None yet.'));
  r.episodes.forEach((ep) => epList.append(el('div', { class: 'ep', onclick: () => tc?.highlight(ep) }, el('span', { class: 'id' }, ep.id), describeEpisode(ep, blocks, t0))));
  r.agent_notes.forEach((n) => agentBox.append(agentCard(n)));
  if (!quiet) box.scrollIntoView({ behavior: 'smooth' });
}

function blockName(blocks, id) { const b = blocks.find((x) => x.id === id); return b ? (b.label || `${b.type} ${b.index + 1}`) : id; }
function describeEpisode(ep, blocks, t0) {
  const at = ep.start != null ? ` at ${fmtDur(ep.start - t0)}` : '';
  if (ep.kind === 'cross_reference') return `Returned to ${ep.label || ep.figure} ${ep.returns}× with text in between (${ep.text_blocks.length} passages, ${ep.text_cites_figure.length} cite it)${at}`;
  if (ep.kind === 'look_back') return `Jumped back ${ep.distance} blocks to ${blockName(blocks, ep.to)}${ep.cited ? ' (cited by the passage)' : ''}${ep.returned ? ', then returned' : ''}${at}`;
  if (ep.kind === 're_reading') return `${blockName(blocks, ep.block)} visited ${ep.visits}× (${fmtDur(ep.dwell_ms)} total)`;
  if (ep.kind === 'pause') return `${ep.between_sessions ? 'Break between sessions' : 'Pause'} of ${fmtDur(ep.ms)} on ${blockName(blocks, ep.block)}${at}`;
  return ep.kind;
}

function agentCard(n) {
  const note = n.note || {};
  const when = new Date(n.created_at * 1000).toLocaleString();
  if (!n.note || typeof note !== 'object') return el('div', { class: 'small' }, `${when} · ${n.status}: ${(n.problems || []).join('; ')}`);
  const list = (items, f) => el('ul', {}, (items || []).map((x) => el('li', {}, f(x))));
  return el('details', { class: 'agent-note', open: true }, el('summary', {}, `${when} · ${n.model} · ${n.status}`),
    n.problems?.length ? el('p', { class: 'small error' }, 'Unresolved checks: ' + n.problems.join('; ')) : null,
    el('p', {}, note.pattern_summary),
    el('h4', {}, 'Traits'), list(note.traits, (t) => el('span', {}, el('b', {}, t.trait), ': ', t.description, ' ', el('span', { class: 'muted small' }, [...(t.episode_ids || []), ...(t.metrics || [])].join(', ')))),
    el('h4', {}, 'Text ↔ figure'), el('p', {}, note.text_figure_behaviour),
    el('h4', {}, 'Possible difficulties'), list(note.possible_difficulties, (d) => el('span', {}, d.description, ' ', el('span', { class: 'muted small' }, (d.episode_ids || []).join(', ')))),
    el('h4', {}, 'Interview probes'), list(note.interview_probes, (q) => el('span', {}, el('b', {}, q.question), ' ', el('span', { class: 'muted small' }, `${q.episode_id || ''} — ${q.why || ''}`))),
    el('h4', {}, 'Caveats'), list(note.caveats, (c) => c));
}

function annCard(a) {
  const codes = el('input', { type: 'text', value: (a.researcher_codes || []).join(', '), placeholder: 'Researcher codes, comma-separated' });
  const note = el('input', { type: 'text', value: a.researcher_note || '', placeholder: 'Researcher note' });
  const save = async () => { await D.codeAnnotation(a.id, codes.value.split(','), note.value); toast('Saved'); };
  codes.onchange = save; note.onchange = save;
  const label = a.label_name ? (a.custom_label ? `${a.label_name} · “${a.custom_label}”` : a.label_name) : `Own words: “${a.custom_label}”`;
  return el('div', { class: 'ann-card', style: { '--c': a.label_color || '#777' } },
    el('div', { class: 'row' }, el('span', { class: 'swatch' }), el('b', {}, label), el('span', { class: 'spacer' }), el('span', { class: 'small muted' }, `${a.code} · ${a.kind} · ${a.block_label || a.block_type || ''} · ${a.section_title || ''} (${a.section_category || ''})`)),
    a.kind === 'region' ? el('div', { class: 'small muted' }, `Region x ${pct(a.region.x)} y ${pct(a.region.y)} w ${pct(a.region.w)} h ${pct(a.region.h)} of media ${a.region.media ?? 0}`) : null,
    a.quote ? el('div', { class: 'q' }, `“${a.quote.slice(0, 400)}”`) : null,
    a.note ? el('div', {}, el('b', {}, 'Participant note: '), a.note) : null,
    el('div', { class: 'two', style: 'margin-top:6px' }, codes, note));
}
const pct = (v) => `${Math.round(v * 100)}%`;

// ------------------------------------------------------------------ papers
async function renderPapers() {
  await loadBase();
  const root = $('tab-papers');
  const up = el('form', { class: 'row' }, el('input', { type: 'file', name: 'file', accept: '.zip', required: true }), el('input', { type: 'text', name: 'paper_id', placeholder: 'short id (optional)', style: 'width:180px' }),
    el('button', { class: 'btn primary', type: 'submit' }, 'Upload paper bundle (.zip)'));
  up.addEventListener('submit', async (e) => {
    e.preventDefault(); const b = e.submitter; b.disabled = true; b.textContent = 'Uploading…';
    const fd = new FormData(up);
    try {
      const r = await D.importBundle(fd.get('file'), fd.get('paper_id'));
      toast(`Imported ${r.id}: ${r.blocks} blocks` + (r.missing_assets.length ? ` — WARNING: ${r.missing_assets.length} figures have no image; check the preview` : ''), 9000);
      renderPapers();
    } catch (x) { toast(x.message, 9000); } finally { b.disabled = false; b.textContent = 'Upload paper bundle (.zip)'; }
  });
  root.replaceChildren(el('div', { class: 'stack' },
    el('h2', {}, 'Papers'),
    el('div', { class: 'card stack' }, el('b', {}, 'Add a paper'), up,
      el('p', { class: 'small muted', style: 'margin:0' }, 'Make the bundle on your machine: scripts/import_arxiv.py for arXiv papers (real paragraphs and figure links), scripts/import_pdf.py for any other PDF. Re-uploading the same id updates the paper and keeps its assignments.')),
    ...papers.map((p) => {
      const cats = el('div', { class: 'scroll-x' }, el('table', { class: 'data' }, el('thead', {}, el('tr', {}, el('th', {}, 'Section'), el('th', {}, 'Blocks'), el('th', {}, 'Role (used in analysis)'))),
        el('tbody', {}, (p.sections || []).map((s) => {
          const sel = el('select', {}, window.__categories.map((c) => el('option', { selected: c === s.category }, c)));
          sel.onchange = () => D.updatePaper(p.id, { categories: { [s.id]: sel.value } }).then(() => toast('Saved'), (x) => toast(x.message));
          return el('tr', {}, el('td', { style: { paddingLeft: `${8 + (s.level - 1) * 16}px` } }, s.title), el('td', { class: 'num' }, s.n_blocks), el('td', {}, sel));
        }))));
      return el('details', { class: 'card' }, el('summary', {}, el('b', {}, p.id), ' — ', p.title, ' ', el('span', { class: 'small muted' },
        p.counts ? `· ${p.counts.paragraph} paragraphs, ${p.counts.figure} figures, ${p.counts.table} tables, ${p.counts.algorithm} algorithms` : '')),
        el('div', { class: 'row', style: 'margin:10px 0' },
          (() => { const t = el('input', { type: 'text', value: p.title, style: 'flex:1;min-width:240px', 'aria-label': 'Title shown to participants' });
            t.onchange = () => D.updatePaper(p.id, { title: t.value }).then(() => toast('Title saved'), (x) => toast(x.message)); return t; })(),
          el('a', { class: 'btn small', href: `read.html?paper=${encodeURIComponent(p.id)}`, target: '_blank' }, 'Preview in reader (not logged)'),
          el('button', { class: 'btn small danger', onclick: async () => { if (confirm(`Delete ${p.id}?`)) { try { await D.deletePaper(p.id); renderPapers(); } catch (x) { toast(x.message); } } } }, 'Delete')),
        cats);
    })));
}

// ------------------------------------------------------------------ annotations
async function renderAnnotations() {
  await loadBase();
  const root = $('tab-annotations');
  const f = { participant: '', paper_id: '', label: '' };
  const pSel = el('select', {}, el('option', { value: '' }, 'All participants'), participants.map((p) => el('option', { value: p.user_id }, p.code)));
  const paSel = el('select', {}, el('option', { value: '' }, 'All papers'), papers.map((p) => el('option', { value: p.id }, p.id)));
  const lSel = el('select', {}, el('option', { value: '' }, 'All labels'), labels.map((l) => el('option', { value: l.id }, l.name)), el('option', { value: 'custom' }, 'Own words only'));
  const chart = el('div'); const list = el('div', { class: 'stack' });
  const load = async () => {
    f.participant = pSel.value; f.paper_id = paSel.value; f.label = lSel.value;
    const r = { annotations: await D.annotationRows({ participant: f.participant, paperId: f.paper_id, label: f.label }), labels: await D.labelsAll() };
    const counts = r.labels.map((l) => ({ label: l.name, value: r.annotations.filter((a) => a.label_id === l.id).length }));
    counts.push({ label: 'Own words only', value: r.annotations.filter((a) => !a.label_id).length });
    hbars(chart, counts, { format: (v) => v });
    const groups = {};
    r.annotations.forEach((a) => { const k = a.label_name || 'Own words'; (groups[k] = groups[k] || []).push(a); });
    list.replaceChildren(...Object.entries(groups).map(([k, items]) => el('details', { open: true, class: 'stack' }, el('summary', {}, el('b', {}, `${k} (${items.length})`)), el('div', { class: 'stack', style: 'margin-top:8px' }, items.map(annCard)))));
    if (!r.annotations.length) list.append(el('p', { class: 'muted' }, 'No annotations match.'));
  };
  [pSel, paSel, lSel].forEach((s) => { s.onchange = load; });
  root.replaceChildren(el('div', { class: 'stack' },
    el('div', { class: 'row' }, el('h2', { style: 'margin:0' }, 'Annotations by label'), el('span', { class: 'spacer' }), pSel, paSel, lSel,
      exportButton('annotations', 'Download CSV')),
    el('div', { class: 'chartbox' }, el('h3', {}, 'How many marks per label'), chart),
    list,
    el('details', { class: 'card' }, el('summary', {}, el('b', {}, 'Label set')), labelManager())));
  load();
}

function labelManager() {
  const box = el('div', { class: 'stack', style: 'margin-top:10px' });
  const draw = async () => {
    labels = await D.labelsAll();
    box.replaceChildren(el('p', { class: 'small muted', style: 'margin:0' }, 'Participants pick one of the active labels or write their own words. Retire a label instead of deleting it so earlier annotations keep it.'),
      ...labels.map((l) => {
        const name = el('input', { type: 'text', value: l.name }); const desc = el('input', { type: 'text', value: l.description });
        const color = el('input', { type: 'color', value: l.color });
        const scope = el('select', {}, ['any', 'text', 'figure'].map((s) => el('option', { selected: s === l.scope }, s)));
        const active = el('input', { type: 'checkbox', checked: !!l.active });
        const save = () => D.updateLabel(l.id, { name: name.value, description: desc.value, color: color.value, scope: scope.value, active: active.checked }).then(() => toast('Label saved'), (x) => toast(x.message));
        [name, desc, color, scope, active].forEach((i) => { i.onchange = save; });
        return el('div', { class: 'row' }, color, el('div', { style: 'width:200px' }, name), el('div', { style: 'flex:1;min-width:200px' }, desc), scope, el('label', { class: 'small' }, active, ' active'));
      }),
      (() => {
        const form = el('form', { class: 'row' }, el('input', { type: 'color', name: 'color', value: '#6a6a6a' }), el('input', { type: 'text', name: 'name', placeholder: 'New label', style: 'width:200px' }),
          el('input', { type: 'text', name: 'description', placeholder: 'What it means (shown to participants)', style: 'flex:1' }),
          el('select', { name: 'scope' }, ['any', 'text', 'figure'].map((s) => el('option', {}, s))), el('button', { class: 'btn', type: 'submit' }, 'Add'));
        form.addEventListener('submit', async (e) => { e.preventDefault(); try { await D.addLabel(Object.fromEntries(new FormData(form))); draw(); } catch (x) { toast(x.message); } });
        return form;
      })());
  };
  draw();
  return box;
}

// ------------------------------------------------------------------ compare
const COMPARE_METRICS = [
  ['active_min', 'Active minutes'], ['block_transitions', 'Block transitions'], ['settled_backward', 'Settled backward moves'], ['linearity', 'Linearity'],
  ['revisits', 'Block revisits'], ['figure_revisits', 'Figure revisits'], ['text_to_figure', 'Text → figure'], ['figure_to_text', 'Figure → text'],
  ['crossref_returns', 'Returns to a figure'], ['figure_share', 'Share of time on visuals'], ['zoom_ops_figure', 'Figure zooms'], ['zoom_ops_text', 'Text zooms'],
  ['scroll_px', 'Scroll distance px'], ['pauses', 'Pauses'], ['median_resumption_s', 'Median resumption s'], ['annotations', 'Annotations'],
];
async function renderCompare() {
  const root = $('tab-compare');
  root.replaceChildren(el('p', { class: 'muted' }, 'Computing…'));
  const rows = await D.compare(params);
  const codes = [...new Set(rows.map((x) => x.code))];
  const groups = codes.map((c) => ({ label: c, rows: rows.filter((x) => x.code === c) }));
  const mean = (arr) => { const v = arr.filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const series = [{ key: 'A', label: 'Condition A (own papers)', cls: '' }, { key: 'B', label: 'Condition B (our papers)', cls: 'b' }];
  const grid = el('div', { class: 'grid-cards', style: 'grid-template-columns:repeat(auto-fill,minmax(340px,1fr))' });
  const table = el('table', { class: 'data' }, el('thead', {}, el('tr', {}, ['P', 'Paper', 'Cond.', 'Status', 'Fam. p/t', ...COMPARE_METRICS.map((m) => m[1])].map((h, i) => el('th', { class: i > 4 ? 'num' : '' }, h)))),
    el('tbody', {}, rows.map((x) => el('tr', {}, el('td', {}, x.code), el('td', {}, x.paper_id), el('td', {}, x.condition), el('td', {}, x.status), el('td', {}, `${x.familiarity_paper ?? '–'}/${x.familiarity_topic ?? '–'}`),
      COMPARE_METRICS.map(([k]) => el('td', { class: 'num' }, x[k] ?? '–'))))));
  root.replaceChildren(el('div', { class: 'stack' },
    el('div', { class: 'row' }, el('h2', { style: 'margin:0' }, 'Across participants'), el('span', { class: 'spacer' }),
      el('div', { class: 'legend' }, el('span', {}, el('i', { style: 'background:var(--series-1);height:10px' }), series[0].label), el('span', {}, el('i', { style: 'background:var(--series-2);height:10px' }), series[1].label)),
      exportButton('metrics', 'Download metrics CSV')),
    el('p', { class: 'small muted', style: 'margin:0' }, 'Each bar is the mean over that participant’s papers in the condition. Parameters follow the Analysis view (settle, pause, cross-ref window).'),
    rows.length ? grid : el('p', { class: 'muted' }, 'No assignments yet.'),
    el('div', { class: 'card scroll-x' }, el('h3', {}, 'All participant × paper rows'), table)));
  COMPARE_METRICS.forEach(([k, title]) => {
    const box = el('div', { class: 'chartbox' }); grid.append(box);
    groupedBars(box, { groups, series, title, value: (g, cond) => mean(g.rows.filter((x) => x.condition === cond).map((x) => x[k])), format: (v) => (Math.round(v * 100) / 100) });
  });
}

// ------------------------------------------------------------------ export
function exportButton(kind, title, cls = 'btn') {
  const b = el('button', { class: cls, onclick: async () => {
    b.disabled = true; const t = b.textContent; b.textContent = 'Preparing…';
    try { await D.exportFile(kind, params); } catch (x) { toast(x.message, 8000); }
    b.disabled = false; b.textContent = t;
  } }, title);
  return b;
}
function renderExport() {
  const item = (kind, title, text) => el('div', { class: 'card' }, exportButton(kind, title, 'btn primary'), el('p', { class: 'small muted' }, text));
  $('tab-export').replaceChildren(el('div', { class: 'stack' }, el('h2', {}, 'Export'),
    el('p', { class: 'small muted', style: 'margin:0' }, `Analyses use the current parameters: settle ${params.settle_ms} ms, pause ${params.pause_s} s, cross-ref window ${params.crossref_window_s} s, ${params.phase === 'all' ? 'both phases' : params.phase + ' phase'} (change them in any Analysis view).`),
    item('bundle', 'Everything (.zip)', 'All raw tables (events as JSON lines), every participant × paper analysis as JSON, and the paper structures. Use this for your own analysis in Python/R; analysis/analyze.py reads it. Download one after every session as a backup.'),
    item('events', 'Events (.csv)', 'One row per logged event: participant, paper, session, reader clock time, type, block, phase, details.'),
    item('metrics', 'Metrics (.csv)', 'One row per participant × paper with every measure (navigation, text–figure, continuity), condition, order and familiarity.'),
    item('annotations', 'Annotations (.csv)', 'Every annotation with its label, the participant’s own words, the quoted text or figure region, the section and its role, and your researcher codes.'),
    item('participants', 'Participants (.csv)', 'Background questionnaire answers, condition order and phase.')));
}

// ------------------------------------------------------------------ start
await loadBase();
showTab('live');
connect();
