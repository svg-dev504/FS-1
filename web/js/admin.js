// Researcher dashboard: Live, Participants (each with Papers, Sittings,
// Analysis), Paper list and Data. Each view has its own address, so Back works:
//   #live   #people   #p/P03   #p/P03/sittings/<paper>/<session>   #p/P03/analysis/<paper>   #paperlist   #data
import { el, toast } from './ui.js';
import { fmtDur, hbars, pageChart, sparkline } from './charts.js';
import { newPassword, requireRole, signOut } from './sb.js';
import { Live } from './live.js';
import { GROUPS, MEASURES, fmtMeasure, glance } from './measures.js';
import { blockNames, clock, describe as describeEvent } from './timeline.js';
import * as D from './data.js';

await requireRole('admin');

const $ = (id) => document.getElementById(id);
const view = $('view');
const STATUS = {
  reading: { c: 'var(--good)', text: 'Reading' },
  idle: { c: 'var(--warning)', text: 'Idle' },
  away: { c: 'var(--serious)', text: 'In another tab' },
  online: { c: 'var(--accent)', text: 'Signed in' },
  stalled: { c: 'var(--critical)', text: 'Lost connection?' },
  offline: { c: 'var(--off)', text: 'Offline' },
};
// Each paper goes through two steps: reading it, then marking what was difficult.
const STEPS = [['not_started', 'Not started'], ['reading', 'Step 1 · reading'], ['marking', 'Step 2 · marking'], ['finished', 'Done']];
const stepName = (v) => (STEPS.find((s) => s[0] === v) || [v, v])[1];
const stepsSummary = (as) => {
  if (!as.length) return null;
  const n = (st) => as.filter((a) => a.status === st).length;
  return [`${n('finished')} of ${as.length} done`, n('marking') && `${n('marking')} marking`, n('reading') && `${n('reading')} reading`].filter(Boolean).join(' · ');
};
const params = { settle_ms: 1500, pause_s: 120, phase: 'reading' };
let participants = [], papers = [], labels = [];
let hub = null;
const live = new Map();
const feed = [];

// ------------------------------------------------------------------ header
$('out').onclick = signOut;
let soundOn = true;
try { soundOn = localStorage.getItem('sound') !== 'off'; } catch (_) {}
const setSound = () => { $('sound').textContent = soundOn ? '🔔' : '🔕'; $('sound').title = soundOn ? 'Alerts on (click to mute)' : 'Alerts muted (click to turn on)'; };
setSound();
$('sound').onclick = () => {
  soundOn = !soundOn;
  try { localStorage.setItem('sound', soundOn ? 'on' : 'off'); } catch (_) {}
  if (soundOn && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  setSound();
};

async function loadBase() { ({ participants, papers, labels } = await D.loadBase()); }
const byCode = (code) => participants.find((p) => p.code === code);
const codeOf = (id) => participants.find((p) => p.user_id === id)?.code || live.get(id)?.code || '?';
const paperTitle = (id) => papers.find((p) => p.id === id)?.title || id || '—';
const ago = (t) => { if (!t) return 'never'; const s = Math.round(Date.now() / 1000 - t); return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} days ago`; };
const when = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const statusChip = (status) => { const s = STATUS[status] || STATUS.offline; return el('span', { class: `status ${status}`, style: { '--c': s.c } }, el('span', { class: 'dot', 'aria-hidden': 'true' }), s.text); };
const card = (...kids) => el('div', { class: 'card stack' }, ...kids);
const h2 = (t) => el('h2', { class: 'view-title' }, t);
const h3 = (t) => el('h3', { style: 'margin:0' }, t);
const note = (t) => el('p', { class: 'small muted', style: 'margin:0' }, t);
async function copy(text, what) { try { await navigator.clipboard.writeText(text); toast(what); } catch (_) { prompt('Copy this:', text); } }

// ------------------------------------------------------------------ routing
let route = {}, renderId = 0;
async function go({ quiet = false } = {}) {
  const parts = location.hash.slice(1).split('/').map(decodeURIComponent);
  const isP = parts[0] === 'p' && parts[1];
  const tab = isP ? 'people' : ['live', 'people', 'paperlist', 'data'].includes(parts[0]) ? parts[0] : 'live';
  route = isP ? { tab, code: parts[1], sub: parts[2] || 'papers', paper: parts[3] || null, session: parts[4] || null } : { tab };
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  const id = ++renderId;
  const alive = () => id === renderId;
  const y = scrollY;
  if (!quiet) view.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
  try { await (isP ? renderParticipant : { live: renderLive, people: renderPeople, paperlist: renderPaperList, data: renderData }[tab])(alive); }
  catch (x) { if (alive()) view.replaceChildren(el('p', { class: 'error' }, x.message)); console.error(x); }
  if (quiet) scrollTo(0, y);
}
// Put a view on the page first (charts measure their width), then draw charts.
function mount(alive, node) { if (!alive()) return false; view.replaceChildren(node); return true; }
addEventListener('hashchange', () => go());

// An open Sittings or Analysis page follows new data (unless you are typing).
let refreshTimer = null;
function refreshSoon(pid) {
  if (route.tab !== 'people' || codeOf(pid) !== route.code || !['analysis', 'sittings'].includes(route.sub) || refreshTimer) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) go({ quiet: true }); }, 6000);
}

// ------------------------------------------------------------------ realtime and alerts
async function connect() {
  hub = new Live({
    onState: (st) => { live.set(st.participant, st); if (route.tab === 'live') updateCard(st); },
    onEvents: (st, events) => {
      const shown = events.filter((e) => feedText(e));
      shown.forEach((e) => feed.unshift({ ...e, code: st.code, entry: 'event' }));
      if (feed.length > 300) feed.length = 300;
      if (route.tab === 'live' && shown.length) renderFeed();
      refreshSoon(st.participant);
    },
    onAlarm: (a) => { feed.unshift({ ...a, entry: 'alarm' }); if (route.tab === 'live') renderFeed(); ring(a); },
  });
  hub.onShot = (st) => { live.set(st.participant, st); if (route.tab === 'live') updateCard(st); };
  hub.onConnection = (status) => {
    const ok = status === 'SUBSCRIBED';
    $('conn').textContent = ok ? '● live' : 'reconnecting…';
    $('conn').style.color = ok ? 'var(--good)' : 'var(--critical)';
  };
  await hub.start(participants);
  for (const [k, v] of hub.state) live.set(k, v);
  if (route.tab === 'live') go({ quiet: true });
}

let audioCtx;
function ring(a) {
  if (!soundOn || !a.notify || !['started', 'resumed', 'left', 'stalled', 'finished', 'signed_in', 'signed_out'].includes(a.kind)) return;
  toast(a.text);
  try {
    audioCtx = audioCtx || new AudioContext();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = a.kind === 'left' || a.kind === 'stalled' ? 440 : 880;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime); g.gain.exponentialRampToValueAtTime(0.2, audioCtx.currentTime + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.35);
    o.connect(g).connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.4);
  } catch (_) {}
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    try { new Notification('Reading study', { body: a.text, tag: `p${a.participant}` }); } catch (_) {}
  }
}

// ------------------------------------------------------------------ screenshot viewer
async function setShot(img, path) {
  if (!path) return;
  try { const u = (await D.shotUrls([path]))[path]; if (u) img.src = u; } catch (_) {}
}
let lb = null;
function openLightbox(shots, i) { lb = { shots, i }; $('lightbox').hidden = false; showLb(); }
async function showLb() {
  const s = lb.shots[lb.i];
  $('lb-cap').textContent = `${lb.i + 1} of ${lb.shots.length} · ${s.caption || ''}`;
  $('lb-prev').disabled = lb.i === 0; $('lb-next').disabled = lb.i === lb.shots.length - 1;
  $('lb-img').removeAttribute('src');
  await setShot($('lb-img'), s.path);
}
const closeLb = () => { $('lightbox').hidden = true; lb = null; };
$('lb-close').onclick = closeLb;
$('lb-prev').onclick = () => { if (lb && lb.i > 0) { lb.i -= 1; showLb(); } };
$('lb-next').onclick = () => { if (lb && lb.i < lb.shots.length - 1) { lb.i += 1; showLb(); } };
$('lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') closeLb(); });
addEventListener('keydown', (e) => {
  if (!lb) return;
  if (e.key === 'Escape') closeLb();
  if (e.key === 'ArrowLeft') $('lb-prev').click();
  if (e.key === 'ArrowRight') $('lb-next').click();
});

// ------------------------------------------------------------------ Live
async function renderLive(alive) {
  const ids = [...new Set([...participants.map((p) => p.user_id), ...live.keys()])].sort((a, b) => (codeOf(a) > codeOf(b) ? 1 : -1));
  const cards = el('div', { class: 'grid-cards' });
  const node = el('div', { class: 'stack' }, h2('Live'),
    el('div', { class: 'live-layout' }, cards, el('div', { class: 'card' }, h3('Activity'), el('div', { class: 'feed', id: 'feed' }))));
  if (!mount(alive, node)) return;
  if (!ids.length) cards.append(el('p', { class: 'muted' }, 'No participants yet.'));
  ids.forEach((id) => {
    cards.append(el('div', { class: 'pcard', id: `card-${id}` }));
    updateCard(live.get(id) || { participant: id, code: codeOf(id), status: 'offline', trace: [], alarm: participants.find((p) => p.user_id === id)?.alarm });
  });
  renderFeed();
}

function updateCard(st) {
  const box = $(`card-${st.participant}`);
  if (!box) return;
  const p = participants.find((x) => x.user_id === st.participant);
  const bell = el('button', { class: `btn small bell${st.alarm ? '' : ' off'}`, title: st.alarm ? 'Alerts on for this person' : 'Alerts off for this person', onclick: async () => {
    await D.updateParticipant(st.participant, { alarm: !st.alarm }); st.alarm = !st.alarm; updateCard(st);
  } }, st.alarm ? '🔔' : '🔕');
  let thumb = null;
  if (st.shot) {
    thumb = el('img', { class: 'thumb', alt: `Latest screenshot of ${st.code}`, title: 'Latest screenshot (click to enlarge)' });
    thumb.onclick = () => openLightbox([{ path: st.shot.path, caption: `${st.code} · ${new Date(st.shot.t_client).toLocaleTimeString()}` }], 0);
    setShot(thumb, st.shot.path);
  }
  const spark = el('div', { title: 'Where they were in the paper over time' });
  box.replaceChildren(...[      // the DOM writes a missing part as the word "null": leave those out
    el('div', { class: 'row' }, el('a', { class: 'code', href: `#p/${st.code}` }, st.code), el('span', { class: 'muted small' }, p?.name || ''), el('span', { class: 'spacer' }), bell),
    el('div', {}, statusChip(st.status)),
    st.paper_id ? el('div', { class: 'paper' }, paperTitle(st.paper_id)) : null,
    st.block ? el('div', { class: 'small muted' }, 'At ', el('b', {}, st.name || st.block)) : null,
    thumb, st.trace?.length ? spark : null,
    el('div', { class: 'row small muted' }, el('span', { 'data-ago': st.last_event_at || '' }, `Last activity ${ago(st.last_event_at)}`))].filter(Boolean));
  if (st.trace?.length) sparkline(spark, st.trace, { width: 270, height: 32 });
}
setInterval(() => document.querySelectorAll('[data-ago]').forEach((n) => { n.textContent = `Last activity ${ago(+n.dataset.ago || null)}`; }), 5000);

function feedText(e) {
  if (e.type?.startsWith('visit_')) return { visit_sign_in: 'signed in', visit_open_home: 'opened their paper list', visit_sign_out: 'signed out' }[e.type];
  if (e.type === 'page') {
    const d = e.data || {};
    if (d.method === 'start') return `opened the paper on page ${d.page}`;
    if (d.method === 'restore') return `opened the paper again on page ${d.page}`;
    if (d.method === 'search') return `jumped to page ${d.page} from a search`;
    if ((d.distance ?? 0) < 0) return `turned back to page ${d.page}`;
    if ((d.distance ?? 0) > 1) return `skipped ahead to page ${d.page}`;
    return null;
  }
  if (e.type === 'focus') {      // only moves back within a page: re-reading
    const d = e.data || {};
    return d.via !== 'page' && d.dir === 'backward' ? `went back to ${e.block_name || 'an earlier passage'}` : null;
  }
  const t = describeEvent(e, () => e.block_name, (id) => labels.find((l) => l.id === id)?.name);
  return t ? t.charAt(0).toLowerCase() + t.slice(1) : null;
}
function renderFeed() {
  const f = $('feed'); if (!f) return;
  if (!feed.length) { f.replaceChildren(el('p', { class: 'muted small' }, 'Nothing yet.')); return; }
  f.replaceChildren(...feed.slice(0, 120).map((x) => {
    const t = new Date(x.entry === 'alarm' ? x.at * 1000 : x.t_client).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return el('div', { class: 'item' }, el('span', { class: 't' }, t), x.entry === 'alarm' ? el('b', {}, x.text) : el('span', {}, el('b', {}, x.code), ' ', feedText(x)));
  }));
}

// ------------------------------------------------------------------ Participants
async function renderPeople(alive) {
  await loadBase();
  const box = el('div');
  const node = el('div', { class: 'stack' },
    el('div', { class: 'row' }, h2('Participants'), el('span', { class: 'spacer' }), el('button', { class: 'btn primary', onclick: () => addParticipant(box) }, '+ Add participant')),
    box,
    participants.length ? el('div', { class: 'card scroll-x' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['ID', 'Name', 'Papers', 'Last seen'].map((h) => el('th', {}, h)))),
      el('tbody', {}, participants.map((p) => el('tr', { class: 'click', onclick: () => { location.hash = `#p/${p.code}`; } },
        el('td', {}, el('b', {}, p.code)), el('td', {}, p.name || el('span', { class: 'muted' }, 'not signed in yet')),
        el('td', {}, stepsSummary(p.assignments) || el('span', { class: 'muted' }, 'none yet')),
        el('td', { class: 'small' }, p.last_visit ? when(p.last_visit.at) : '—'))))))
      : card(note('No participants yet. Press “+ Add participant”.')));
  mount(alive, node);
}

async function addParticipant(box) {
  const pw = el('input', { type: 'text', value: newPassword(), style: 'font-family:var(--mono);max-width:260px' });
  const make = el('button', { class: 'btn primary', type: 'submit' }, 'Create');
  const form = el('form', { class: 'row' }, el('label', { class: 'small' }, 'Password ', pw), make,
    el('button', { class: 'btn', type: 'button', onclick: () => box.replaceChildren() }, 'Cancel'));
  box.replaceChildren(card(h3('New participant'), note('They get the next free ID. Give them the ID and this password; they answer the questionnaire the first time they sign in.'), form));
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); make.disabled = true; make.textContent = 'Creating…';
    try {
      const r = await D.createLogin('', pw.value.trim());
      const site = new URL('index.html', location.href).href;
      box.replaceChildren(el('div', { class: 'card stack invite-box' },
        h3(`${r.code} is ready`),
        el('div', { class: 'row' }, el('div', {}, el('div', { class: 'small muted' }, 'Login ID'), el('div', { class: 'big-code' }, r.code)),
          el('div', { style: 'margin-left:30px' }, el('div', { class: 'small muted' }, 'Password'), el('div', { class: 'big-code' }, r.password))),
        note(`They sign in at ${site}. The password is not shown again.`),
        el('div', { class: 'row' },
          el('button', { class: 'btn', onclick: () => copy(`Website: ${site}\nLogin ID: ${r.code}\nPassword: ${r.password}`, 'Copied') }, 'Copy login details'),
          el('a', { class: 'btn primary', href: `#p/${r.code}` }, `Assign papers to ${r.code} →`))));
    } catch (x) { toast(x.message, 9000); make.disabled = false; make.textContent = 'Create'; }
  });
}

async function removeParticipant(p) {
  const typed = prompt(`Delete ${p.code} and everything recorded for them? This cannot be undone.\n\nType ${p.code} to confirm.`);
  if (typed === null) return;
  if (typed.trim().toUpperCase() !== p.code.toUpperCase()) { toast('Not deleted: the ID did not match.'); return; }
  try {
    await D.deleteParticipant(p.user_id);
    live.delete(p.user_id); hub?.state.delete(p.user_id);
    toast(`${p.code} deleted`);
    location.hash = '#people';
  } catch (x) { toast(x.message, 8000); }
}

// ------------------------------------------------------------------ one participant
const SUBS = [['papers', 'Papers'], ['sittings', 'Sittings'], ['analysis', 'Analysis']];
async function renderParticipant(alive) {
  await loadBase();
  const p = byCode(route.code);
  if (!p) { mount(alive, el('p', {}, `No participant ${route.code}. `, el('a', { href: '#people' }, 'Back'))); return; }
  const st = live.get(p.user_id);
  const body = el('div', { class: 'stack' });
  const node = el('div', { class: 'stack' },
    el('div', { class: 'crumbs' }, el('a', { href: '#people' }, '← Participants')),
    el('div', { class: 'row' }, h2(`${p.code}${p.name ? ' · ' + p.name : ''}`), st ? statusChip(st.status) : null),
    el('nav', { class: 'subnav' }, SUBS.map(([k, t]) => el('a', { href: `#p/${p.code}/${k}`, class: route.sub === k ? 'on' : '' }, t))),
    body);
  await ({ papers: pPapers, sittings: pSessions, analysis: pAnalysis }[route.sub] || pPapers)(p, body, () => mount(alive, node), alive);
}

function paperChips(p, sub) {
  if (!route.paper && p.assignments.length) route.paper = (p.assignments.find((a) => a.status !== 'not_started') || p.assignments[0]).paper_id;
  return p.assignments.length > 1 ? el('div', { class: 'chips' }, p.assignments.map((a) => el('a', { class: `chip${a.paper_id === route.paper ? ' on' : ''}`, href: `#p/${p.code}/${sub}/${encodeURIComponent(a.paper_id)}`, title: a.title },
    `${(a.title || a.paper_id).slice(0, 50)}${(a.title || '').length > 50 ? '…' : ''}`))) : null;
}

// Papers: what they read, assigning papers from the paper list, and their details.
// The step one paper is at, changeable by hand.
function stepSelect(p, a) {
  const sel = el('select', { style: 'width:auto' }, STEPS.map(([v, t]) => el('option', { value: v, selected: a.status === v }, t)));
  sel.onchange = async () => {
    try { await D.setAssignmentStatus(a.id, sel.value); a.status = sel.value; toast(`${p.code} · ${a.title}: ${stepName(sel.value)}`); }
    catch (x) { toast(x.message); sel.value = a.status; }
  };
  return sel;
}

async function pPapers(p, body, show) {
  const rows = p.assignments.map((a) => el('tr', {},
    el('td', {}, a.position + 1),
    el('td', {}, el('div', {}, a.title), el('div', { class: 'small muted' }, a.paper_id)),
    el('td', {}, a.condition === 'A' ? 'they chose it' : 'I chose it'),
    el('td', {}, stepSelect(p, a)),
    el('td', {}, el('div', { class: 'row' },
      el('a', { class: 'btn small', href: `read.html?paper=${encodeURIComponent(a.paper_id)}${a.status === 'marking' ? '&mode=marking' : ''}`, target: '_blank', title: 'Open the paper as they see it now (nothing is recorded)' }, 'Preview'),
      el('button', { class: 'btn small danger', title: 'Take this paper off their list (anything already recorded is kept)', onclick: async () => { if (confirm(`Take “${a.title}” off ${p.code}'s list?`)) { await D.deleteAssignment(a.id); go({ quiet: true }); } } }, 'Remove')))));
  const notes = el('textarea', { placeholder: 'Your notes (only you see these)', rows: 3 }, p.notes || '');
  notes.onchange = () => D.updateParticipant(p.user_id, { notes: notes.value }).then(() => toast('Notes saved'));
  const fact = (k, v) => [el('dt', {}, k), el('dd', {}, v || '—')];
  body.append(
    card(h3('Papers'),
      p.assignments.length ? el('div', { class: 'scroll-x' }, el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, ['#', 'Paper', 'Who picked it', 'Step', ''].map((h) => el('th', {}, h)))), el('tbody', {}, rows)))
        : note('No papers yet.'),
      el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: () => openPicker(p) }, '+ Assign papers'),
        note('Pick from the paper list, or type an arXiv ID.')),
      note('Each paper has two steps. They read it; once they have reached the last page they choose “I have finished reading”, and the paper opens again for marking what was difficult. You can change the step by hand.')),
    card(h3('Details'),
      p.questionnaire_done === false ? note('They have not signed in yet, so the questionnaire is not answered.') :
        el('dl', { class: 'facts' }, ...fact('Gender', p.gender === 'Other' ? p.gender_other : p.gender), ...fact('Role', p.role === 'Other' ? p.role_other : p.role),
          ...fact('Reads papers', p.reading_freq), ...fact('Usually reads', (p.paper_kinds || []).map((k) => k.split(':')[0]).join(', '))),
      notes,
      el('div', { class: 'row' },
        el('button', { class: 'btn', onclick: async () => { try { const pw = await D.resetPassword(p.user_id); prompt(`New password for ${p.code} (shown only now):`, pw); } catch (x) { toast(x.message); } } }, 'New password'),
        el('button', { class: 'btn', onclick: async (e) => { e.target.disabled = true; try { await D.exportParticipant(p.user_id, params); } catch (x) { toast(x.message); } e.target.disabled = false; } }, 'Download their data'),
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn danger', onclick: () => removeParticipant(p) }, 'Delete participant'))));
  show();
}

// Sittings: each time they opened a paper, step by step, with recordings and screenshots.
async function pSessions(p, body, show, alive) {
  if (!p.assignments.length) { body.append(card(note('No papers yet. Assign one under Papers.'))); show(); return; }
  const chips = paperChips(p, 'sittings');
  const r = await D.sessionsFor(p.user_id, route.paper, { settleMs: params.settle_ms, labels });
  if (!alive()) return;
  if (chips) body.append(chips);
  if (!r.sessions.length) { body.append(card(note('They have not opened this paper yet.'))); show(); return; }
  const s = r.sessions.find((x) => x.id === route.session) || r.sessions[r.sessions.length - 1];
  const list = el('div', { class: 'sess-list' }, r.sessions.map((x) => el('a', { class: `sess${x === s ? ' on' : ''}`, href: `#p/${p.code}/sittings/${encodeURIComponent(route.paper)}/${x.id}` },
    el('b', {}, `Sitting ${x.n}`), el('span', { class: 'muted' }, `${when(x.start)} · ${clock(x.end - x.start)}`))));
  const player = el('div');
  const playRec = async (rec) => {
    player.replaceChildren(note('Loading…'));
    try {
      const [events, Player] = await Promise.all([D.loadRecording(rec.path), loadPlayer()]);
      const meta = events.find((e) => e.type === 4)?.data || { width: 1280, height: 800 };
      const w = Math.min(player.clientWidth || 900, 1000);
      const box = el('div'); player.replaceChildren(box);
      new Player({ target: box, props: { events, width: w, height: Math.round(w * meta.height / meta.width), autoPlay: true, skipInactive: false } });
      player.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (x) { player.replaceChildren(el('p', { class: 'error' }, x.message)); }
  };
  const shots = s.timeline.filter((x) => x.kind === 'shot');
  const gallery = shots.map((x) => ({ path: x.shot.path, caption: `${clock(x.dt)} into sitting ${s.n}` }));
  const tl = el('ol', { class: 'tl' }, s.timeline.map((x) => {
    const li = el('li', { class: x.kind }, el('span', { class: 'when' }, clock(x.dt)), el('span', { class: 'k', 'aria-hidden': 'true' }),
      el('div', {}, x.text, x.figures?.length ? el('span', { class: 'figs' }, `· ${x.figures.join(', ')}`) : null,
        x.held_ms != null && x.held_ms >= 1000 ? el('span', { class: 'held' }, fmtDur(x.held_ms)) : null));
    if (x.kind === 'rec') li.lastChild.append(' ', el('button', { class: 'btn small', onclick: () => playRec(x.rec) }, '▶ Play'));
    if (x.kind === 'shot') {
      const img = el('img', { alt: 'Screenshot', loading: 'lazy', onclick: () => openLightbox(gallery, shots.indexOf(x)) });
      setShot(img, x.shot.path);
      li.lastChild.append(img);
    }
    return li;
  }));
  body.append(el('div', { class: 'sess-layout' }, list,
    el('div', { class: 'stack' },
      card(h3('Recordings'),
        s.recordings.length ? el('div', { class: 'row' }, s.recordings.map((rec) => el('button', { class: 'btn', onclick: () => playRec(rec) }, `▶ ${clock(rec.t_start - s.start)} (${fmtDur(rec.t_end - rec.t_start)})`)))
          : note('None in this sitting. Up to three one-minute recordings are made per sitting, the first about 30 s after the paper opens.'),
        player),
      card(h3('What they did'), note('Time from opening the paper. Grey: how long the page was shown. Orange: figures and tables on that page.'), tl))));
  show();
}
let playerLib = null;
async function loadPlayer() {
  if (!playerLib) {
    document.head.append(el('link', { rel: 'stylesheet', href: 'https://cdn.jsdelivr.net/npm/rrweb-player@2.3.1/dist/style.css' }));
    playerLib = (await import('https://cdn.jsdelivr.net/npm/rrweb-player@2.3.1/+esm')).default;
  }
  return playerLib;
}

// Analysis: the three study questions for one paper.
async function pAnalysis(p, body, show, alive) {
  if (!p.assignments.length) { body.append(card(note('No papers yet. Assign one under Papers.'))); show(); return; }
  const chips = paperChips(p, 'analysis');
  const r = await D.analysis(p.user_id, route.paper, params);
  if (!alive()) return;
  if (chips) body.append(chips);
  if (!r.visits.length) { body.append(card(note('Nothing to analyse yet: they have not read this paper.'))); show(); return; }
  const S = r.summary;
  const names = blockNames(r.paper);
  const nm = (id) => names.get(id)?.name || id;
  const pageOfIndex = (i) => r.pages.find((x) => x.range && x.range[0] <= i && i <= x.range[1])?.page;
  const tiles = (g) => el('div', { class: 'tiles' }, MEASURES.filter((m) => m.group === g).map((m) => el('div', { class: 'tile', title: m.explain(r.params) },
    el('div', { class: 'v' }, fmtMeasure(m, S[m.key])), el('div', { class: 'n' }, m.name),
    el('div', { class: 'e' }, m.more ? m.more(S) : m.explain(r.params)))));
  const section = (g, ...kids) => card(h3(`${g}. ${GROUPS[g].question}`), tiles(g), ...kids);
  const pathBox = el('div'), pageBox = el('div'), secBox = el('div');
  const secTitle = new Map((r.paper.sections || []).map((x) => [x.id, x.title]));
  const byTime = [...r.passages].sort((a, b) => b.active_ms - a.active_ms).slice(0, 12);
  const again = r.passages.filter((x) => x.rereads > 0).sort((a, b) => b.rereads - a.rereads || b.active_ms - a.active_ms).slice(0, 12);
  const preview = new Map((r.paper.blocks || []).map((x) => [x.id, x.preview || '']));
  const passageRow = (x) => el('tr', {}, el('td', { title: preview.get(x.block) || '' }, nm(x.block)), el('td', { class: 'num' }, x.page ?? '–'),
    el('td', { class: 'num' }, fmtDur(x.active_ms)), el('td', { class: 'num' }, x.visits), el('td', { class: 'num' }, x.rereads || '–'));
  const PASSAGE_HEAD = ['Passage (hover for its first words)', 'Page', 'Time', 'Read', 'Read again'];
  const figs = r.figures.filter((f) => f.pages.length || f.viewer_opens);
  const figurePages = new Set(r.pages.filter((x) => x.figures.length).map((x) => x.page));
  const t0 = r.visits[0].start;
  const ENDED = { close: 'closed it', finish: 'finished reading', pagehide: 'left the page', phase_change: 'stage changed' };
  const table = (head, rows) => el('div', { class: 'scroll-x' }, el('table', { class: 'data' },
    el('thead', {}, el('tr', {}, head.map((h, i) => el('th', { class: i ? 'num' : '' }, h)))), el('tbody', {}, rows)));
  let tc = null;
  const moment = (ep) => {
    if (ep.kind === 'cross_reference') return `Went from page ${ep.text_page} to ${ep.label || nm(ep.figure)} on page ${ep.figure_page} ${ep.returns + 1} times.`;
    if (ep.kind === 'look_back') return `Turned back ${ep.distance} pages, from page ${ep.from_page} to page ${ep.to_page}${ep.returned ? ', then returned' : ''}.`;
    if (ep.kind === 're_reading') return `Read page ${ep.page} ${ep.visits} times (${fmtDur(ep.dwell_ms)} in all).`;
    if (ep.kind === 're_reading_passage') return `Read ${nm(ep.block)}${ep.section && secTitle.get(ep.section) ? ` (${secTitle.get(ep.section)})` : ''}${ep.page ? ` on page ${ep.page}` : ''} ${ep.visits} times (${fmtDur(ep.dwell_ms)} in all).`;
    if (ep.kind === 'break') return `Closed the paper on page ${ep.from_page ?? '–'} for ${fmtDur(ep.ms)}${ep.same_day ? '' : ' (until another day)'}; opened it again on page ${ep.to_page ?? '–'}${ep.resume_latency_ms != null ? `, first action after ${fmtDur(ep.resume_latency_ms)}` : ''}.`;
    if (ep.kind === 'pause') return `No input for ${fmtDur(ep.ms)} on page ${ep.page ?? '–'}.`;
    return ep.kind;
  };
  const anns = r.annotations;
  const seq = S.page_sequence || '';
  body.append(
    el('div', { class: 'glance' }, glance(S)),
    section('A', el('div', { class: 'small muted' }, 'Pages over time: page 1 at the top; a line going up is turning back. Shaded rows: pages with a figure or table. Faint: pages flipped through.'), pathBox,
      el('div', { class: 'small' }, el('b', {}, 'Order of pages read: '), el('span', { title: seq }, seq.length > 300 ? seq.slice(0, 300) + ' …' : seq || '–')),
      el('div', { class: 'small muted' }, 'Reading time on each page'), pageBox),
    card(h3('Where the time went'),
      r.passages.length ? el('div', { class: 'stack' },
        el('div', { class: 'small muted' }, 'Reading time in each section (time with one of its passages in focus)'), secBox,
        el('div', { class: 'small muted' }, 'Passages with the most reading time'), table(PASSAGE_HEAD, byTime.map(passageRow)),
        el('div', { class: 'small muted' }, 'Passages read again'),
        again.length ? table(PASSAGE_HEAD, again.map(passageRow)) : note('None: no passage was read a second time.'))
        : note('No passage-level data: this reading was done before focused reading was added.')),
    card(h3(`Every move, in order (${r.moves.length})`),
      note('Like the moves of a game: each unit they held in focus, in order. Text is named by section and passage (§3.2 ¶4 is the 4th passage of section 3.2; tables count as passages), figures by their label, captions separately. A line marks each new page and each new sitting.'),
      movesList(r.moves, t0)),
    section('B', figs.length ? table(['Figure', 'On page', 'Mentioned on', 'Visits', 'In focus', 'Caption in focus', 'Figure ↔ caption', 'Enlarged', 'Zooms'],
      figs.map((f) => el('tr', {}, el('td', {}, nm(f.block)), el('td', { class: 'num' }, f.pages.join(', ') || '–'), el('td', { class: 'num' }, f.cited_on.join(', ') || '–'),
        el('td', { class: 'num' }, f.visits), el('td', { class: 'num' }, f.focus_ms ? fmtDur(f.focus_ms) : '–'),
        el('td', { class: 'num' }, f.caption ? (f.caption_ms ? fmtDur(f.caption_ms) : '–') : 'no caption'), el('td', { class: 'num' }, f.caption_switches || '–'),
        el('td', { class: 'num' }, f.viewer_ms ? fmtDur(f.viewer_ms) : '–'), el('td', { class: 'num' }, f.zoom_ops || '–'))))
      : note('They have not reached a page with a figure yet.')),
    section('C', table(['Sitting', 'Opened', 'Reading', 'Pages', 'Turns', 'Break before', 'Ended'],
      r.sittings.map((x) => el('tr', {}, el('td', {}, x.n), el('td', { class: 'num' }, when(x.start)), el('td', { class: 'num' }, fmtDur(x.active_ms)),
        el('td', { class: 'num' }, x.first_page != null ? `${x.first_page} → ${x.last_page}` : '–'), el('td', { class: 'num' }, x.turns),
        el('td', { class: 'num' }, x.break_before_ms != null ? fmtDur(x.break_before_ms) : '–'), el('td', { class: 'num' }, ENDED[x.end_reason] || x.end_reason || 'still open'))))),
    card(h3(`Marked as difficult (${anns.length})`),
      anns.length ? el('div', { class: 'stack' }, anns.map((a) => el('div', { class: 'ann-card', style: { '--c': a.label_color || '#777' } },
        el('div', {}, el('b', {}, a.kind === 'note' ? 'Sticky note' : a.label_name || 'In their own words'), a.custom_label ? ` “${a.custom_label}”` : '',
          el('span', { class: 'small muted' }, ` · ${nm(a.block_id)}${a.block_index != null && pageOfIndex(a.block_index) ? ` · page ${pageOfIndex(a.block_index)}` : ''}`)),
        a.quote ? el('div', { class: 'q' }, `“${a.quote.slice(0, 300)}”`) : null, a.note ? el('div', { class: 'small' }, a.note) : null)))
        : note('Nothing marked yet. Marking is step 2: it opens once they have finished reading the paper.')),
    card(h3('Moments worth asking about'), r.episodes.length ? el('div', { class: 'stack' }, r.episodes.slice(0, 20).map((ep) => el('div', { class: 'moment', onclick: () => { tc?.highlight(ep); pathBox.scrollIntoView({ behavior: 'smooth', block: 'center' }); } },
      el('span', { class: 'when' }, ep.start != null ? clock(ep.start - t0) : ''), el('span', {}, moment(ep))))) : note('None.')));
  show();
  tc = pageChart(pathBox, { visits: r.visits, nPages: S.n_pages, figurePages, pauses: r.pauses, settleMs: r.params.settle_ms },
    { height: Math.min(460, Math.max(200, (S.n_pages || 10) * 16)) });
  if (r.passages.length) hbars(secBox, r.sections.filter((x) => x.active_ms > 0).map((x) => ({ label: `${x.title || x.section} · ${x.passages_read} of ${x.passages} passages${x.rereads ? ` · ${x.rereads} read again` : ''}`, value: x.active_ms, cls: 'bar' })), { format: fmtDur });
  hbars(pageBox, r.pages.filter((x) => x.active_ms > 0).map((x) => ({ label: `Page ${x.page}${x.figures.length ? ' · ' + x.figures.map(nm).join(', ') : ''}`, value: x.active_ms, cls: x.figures.length ? 'bar vis' : 'bar' })), { format: fmtDur });
}

// The move-by-move log: one line per unit held in focus, with a divider at
// each new page and each new sitting.
const MOVE_WORDS = { start: 'started here', resume: 'opened again here', next: 'next', skip_ahead: 'skipped ahead', back: 'went back',
  to_figure: 'to a figure', to_text: 'back to the text', figure_caption: 'figure ↔ caption', figure_to_figure: 'to another figure' };
function movesList(moves, t0) {
  if (!moves.length) return note('No moves yet: nothing was held in focus long enough.');
  const items = [];
  for (const x of moves) {
    if (x.move === 'resume') items.push(el('li', { class: 'sep sitting' }, `Sitting ${x.sitting}`));
    if (x.move === 'start' || x.move === 'resume' || x.page_change) items.push(el('li', { class: 'sep' }, x.page != null ? `Page ${x.page}` : 'Page ?'));
    const jump = (x.move === 'back' || x.move === 'skip_ahead') && x.distance != null ? ` ${Math.abs(x.distance)}` : '';
    items.push(el('li', { class: `mv ${x.kind} ${x.move}` }, el('span', { class: 'when' }, clock(x.start - t0)),
      el('span', { class: 'u' }, x.unit), el('span', { class: 'how' }, `${MOVE_WORDS[x.move] || x.move}${jump}${x.section_change ? ' · new section' : ''}`),
      el('span', { class: 'held' }, fmtDur(x.active_ms))));
  }
  return el('ol', { class: 'moves' }, items);
}

// ------------------------------------------------------------------ Paper list
// Every paper loaded so far, shown as a gallery. Papers are added here by
// arXiv ID and given to participants from the pop-up on their Papers page.
const arxivIds = (text) => [...new Set(String(text).match(/\d{4}\.\d{4,5}(v\d+)?/g) || [])];
const givenTo = (id) => participants.filter((p) => p.assignments.some((a) => a.paper_id === id));
const absUrl = (pp) => (pp.source === 'arxiv' ? `https://arxiv.org/abs/${pp.source_ref || pp.id}` : null);
const missingNote = (r) => (r.missing?.length ? ` (${r.missing.length} image(s) could not be loaded; open it to check)` : '');

// Load several arXiv IDs into the list, one after another; one failing does not stop the rest.
async function addToList(text, status) {
  const ids = arxivIds(text);
  if (!ids.length) throw new Error('No arXiv ID found. It looks like 2312.00752.');
  const done = [], failed = [];
  for (const id of ids) {
    try { done.push(await D.addArxiv(id, (m) => { status.textContent = m; })); }
    catch (x) { failed.push(`${id}: ${x.message}`); }
  }
  status.textContent = '';
  return { done, failed };
}

async function renderPaperList(alive) {
  await loadBase();
  const input = el('input', { type: 'text', placeholder: 'arXiv ID, e.g. 2312.00752 — several at once: separate with spaces', autocomplete: 'off' });
  const add = el('button', { class: 'btn primary', type: 'submit' }, 'Add to list');
  const status = el('span', { class: 'small muted' });
  const form = el('form', { class: 'add-row' }, input, add, status);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value.trim()) { input.focus(); return; }
    add.disabled = true;
    try {
      const { done, failed } = await addToList(input.value, status);
      const msg = [
        ...done.filter((r) => r.added).map((r) => `Added: ${r.title}${missingNote(r)}`),
        ...done.filter((r) => !r.added).map((r) => `Already in the list: ${r.title}`),
        ...failed.map((f) => `Not added — ${f}`)];
      toast(msg.join('\n'), failed.length ? 12000 : 6000);
      if (done.length) await go({ quiet: true });
      if (failed.length) { const f = document.querySelector('.add-row input'); if (f) f.value = failed.map((x) => x.split(':')[0]).join(' '); }
    } catch (x) { toast(x.message, 9000); }
    add.disabled = false;
  });
  const filter = el('input', { type: 'search', placeholder: 'Filter by title or ID', style: 'max-width:280px' });
  const grid = el('div', { class: 'paper-grid' });
  const covers = new Map();
  for (const pp of papers) {
    const who = givenTo(pp.id);
    const url = absUrl(pp);
    const c = pp.counts || {};
    const cover = pp.cover ? el('img', { class: 'cover', alt: `First figure of ${pp.title}` }) : el('div', { class: 'cover empty' }, 'No figure');
    if (pp.cover) covers.set(pp.cover, cover);
    const stats = pp.broken ? 'This paper could not be loaded.' : [`${(pp.words || 0).toLocaleString()} words`, c.figure ? `${c.figure} figure${c.figure > 1 ? 's' : ''}` : null, c.table ? `${c.table} table${c.table > 1 ? 's' : ''}` : null].filter(Boolean).join(' · ');
    grid.append(el('article', { class: 'paper-card', 'data-q': `${pp.title} ${pp.id}`.toLowerCase() },
      cover,
      el('div', { class: 'pc-body' },
        el('div', { class: 'pc-title', title: pp.title }, pp.title),
        el('div', { class: 'small muted' }, url ? el('a', { href: url, target: '_blank', rel: 'noopener' }, `arXiv ${pp.source_ref || pp.id}`) : pp.id, ` · ${stats}`),
        pp.opening ? el('p', { class: 'pc-abs' }, pp.opening) : null,
        el('div', { class: 'small' }, who.length ? ['Given to ', ...who.flatMap((p, i) => [i ? ', ' : '', el('a', { href: `#p/${p.code}` }, p.code)])] : el('span', { class: 'muted' }, 'Not given to anyone yet')),
        el('div', { class: 'row pc-actions' },
          el('a', { class: 'btn small primary', href: `read.html?paper=${encodeURIComponent(pp.id)}`, target: '_blank', title: 'Open the paper as participants see it (nothing is recorded)' }, 'Open'),
          el('span', { class: 'spacer' }),
          el('button', { class: 'btn small danger', title: 'Take this paper off the list', onclick: async () => {
            if (!confirm(`Remove “${pp.title}” from the paper list?${who.length ? `\n\nIt is also taken off the lists of ${who.map((p) => p.code).join(', ')}.` : ''}`)) return;
            try { await D.deletePaper(pp.id); toast('Removed from the list'); go({ quiet: true }); } catch (x) { toast(x.message, 9000); }
          } }, 'Remove')))));
  }
  filter.oninput = () => { const t = filter.value.trim().toLowerCase(); grid.querySelectorAll('.paper-card').forEach((n) => { n.hidden = !!t && !n.dataset.q.includes(t); }); };
  const node = el('div', { class: 'stack' },
    el('div', { class: 'row' }, h2(`Paper list (${papers.length})`), el('span', { class: 'spacer' }), papers.length > 4 ? filter : null),
    card(el('div', { class: 'small' }, el('b', {}, 'Add papers'), ' — type an arXiv ID; the paper is loaded from arXiv and kept here, ready to give to participants.'), form),
    papers.length ? grid : card(note('No papers yet. Add one above by its arXiv ID.')));
  if (!mount(alive, node)) return;
  const urls = await D.coverUrls([...covers.keys()]).catch(() => ({}));
  for (const [path, img] of covers) if (urls[path]) img.src = urls[path];
}

// The pop-up for giving papers to one participant: tick papers from the list
// (in the order they should read them) and/or type arXiv IDs not in it yet.
function openPicker(p) {
  const have = new Set(p.assignments.map((a) => a.paper_id));
  const order = [];
  const filter = el('input', { type: 'search', placeholder: 'Filter by title or ID' });
  const typed = el('input', { type: 'text', placeholder: 'arXiv ID, e.g. 2312.00752', autocomplete: 'off' });
  const chosen = el('select', { style: 'width:auto' }, el('option', { value: 'A' }, 'they chose it'), el('option', { value: 'B' }, 'I chose it'));
  const ok = el('button', { class: 'btn primary', type: 'submit' }, 'Assign');
  const status = el('span', { class: 'small muted' });
  const rows = papers.map((pp) => {
    const owned = have.has(pp.id);
    const box = el('input', { type: 'checkbox', checked: owned, disabled: owned });
    const badge = el('span', { class: 'pick-n' });
    box.onchange = () => { if (box.checked) order.push(pp.id); else order.splice(order.indexOf(pp.id), 1); update(); };
    return { id: pp.id, badge, node: el('label', { class: `pick${owned ? ' owned' : ''}`, 'data-q': `${pp.title} ${pp.id}`.toLowerCase() },
      box, badge, el('span', { class: 'pick-t' }, el('span', {}, pp.title), el('span', { class: 'small muted' }, owned ? `${pp.id} · already on their list` : `${pp.id}${givenTo(pp.id).length ? ` · given to ${givenTo(pp.id).length}` : ''}`))) };
  });
  const update = () => {
    rows.forEach((r) => { const i = order.indexOf(r.id); r.badge.textContent = i >= 0 ? String(p.assignments.length + i + 1) : ''; });
    const n = order.length + arxivIds(typed.value).filter((id) => !order.includes(id) && !have.has(id)).length;
    ok.textContent = n ? `Assign ${n} paper${n > 1 ? 's' : ''}` : 'Assign'; ok.disabled = !n;
  };
  typed.oninput = update;
  filter.oninput = () => { const t = filter.value.trim().toLowerCase(); rows.forEach((r) => { r.node.hidden = !!t && !r.node.dataset.q.includes(t); }); };
  const form = el('form', { class: 'stack', method: 'dialog' },
    el('div', { class: 'row' }, h3(`Assign papers to ${p.code}`), el('span', { class: 'spacer' }), papers.length > 6 ? filter : null),
    papers.length ? el('div', { class: 'pick-list' }, rows.map((r) => r.node))
      : note('The paper list is empty. Type an arXiv ID below: it is added to the list and assigned.'),
    papers.length ? note('Tick papers in the order they should read them; the number is their place on the participant’s list.') : null,
    el('label', { class: 'small' }, el('b', {}, 'Not in the list? '), 'Type its arXiv ID (it is added to the list too): ', typed),
    el('div', { class: 'row' }, el('label', { class: 'small' }, 'Who picked the paper: ', chosen), el('span', { class: 'spacer' }), status,
      el('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'), ok));
  const dlg = el('dialog', { class: 'picker', 'aria-label': `Assign papers to ${p.code}` }, form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    ok.disabled = true;
    try {
      const added = [];
      for (const id of arxivIds(typed.value)) {
        const r = await D.addArxiv(id, (m) => { status.textContent = m; });
        added.push(r);
      }
      const ids = [...order, ...added.map((r) => r.id).filter((id) => !order.includes(id))];
      const given = await D.assignPapers(p.user_id, ids, chosen.value);
      const skipped = ids.length - given.length;
      dlg.close();
      toast(`${p.code}: ${given.length} paper${given.length === 1 ? '' : 's'} assigned${skipped ? ` (${skipped} they already had)` : ''}${added.map(missingNote).join('')}`, 7000);
      go({ quiet: true });
    } catch (x) { status.textContent = ''; toast(x.message, 9000); update(); }
  });
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  update();
  document.body.append(dlg);
  dlg.showModal();
  (papers.length > 6 ? filter : papers.length ? rows.find((r) => !have.has(r.id))?.node.querySelector('input') || typed : typed).focus();
}

// ------------------------------------------------------------------ Data
async function renderData(alive) {
  await loadBase();
  const rows = await D.compare(params);
  const media = el('input', { type: 'checkbox' });
  const status = el('span', { class: 'small muted' });
  const all = el('button', { class: 'btn primary', onclick: async () => {
    all.disabled = true;
    try { await D.exportFile('bundle', params, { screenshots: media.checked, onProgress: (m) => { status.textContent = m; } }); status.textContent = 'Done.'; }
    catch (x) { toast(x.message, 8000); status.textContent = ''; }
    all.disabled = false;
  } }, 'Download everything (.zip)');
  const node = el('div', { class: 'stack' }, h2('Data'),
    card(h3('Download'),
      note('One folder per participant: their answers, a summary, and for each paper and session a step-by-step timeline (CSV). The raw tables are included for your own analysis.'),
      el('label', { class: 'small' }, media, ' Include screenshots and recordings (much bigger)'),
      el('div', { class: 'row' }, all, status)),
    card(el('div', { class: 'row' }, h3('Everyone, side by side'), el('span', { class: 'spacer' }),
      el('button', { class: 'btn small', onclick: () => D.exportFile('measures', params).catch((x) => toast(x.message)) }, 'Download as CSV')),
      rows.length ? el('div', { class: 'scroll-x' }, el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, [['Participant'], ['Paper'], ['Picked by'], ...MEASURES.map((m) => [m.name, m.explain(params)])].map(([h, t], i) => el('th', { class: i > 2 ? 'num' : '', title: t || '' }, h)))),
        el('tbody', {}, rows.map((x) => el('tr', { class: 'click', onclick: () => { location.hash = `#p/${x.code}/analysis/${encodeURIComponent(x.paper_id)}`; } },
          el('td', {}, el('b', {}, x.code)), el('td', { title: paperTitle(x.paper_id) }, paperTitle(x.paper_id).slice(0, 28)), el('td', {}, x.condition === 'A' ? 'them' : 'me'),
          MEASURES.map((m) => el('td', { class: 'num' }, fmtMeasure(m, x[m.key])))))))) : note('No papers assigned yet.'),
      note('Hover a column name for what it means. Click a row to open that analysis.')));
  mount(alive, node);
}

// ------------------------------------------------------------------ start
await loadBase();
go();
connect();
