// Researcher dashboard: Participants (each with Live, Papers, Sittings,
// Analysis), Paper list and Data. Each view has its own address, so Back works:
//   #people   #p/P03   #p/P03/live   #p/P03/sittings/<paper>/<session>   #p/P03/analysis/<paper>   #paperlist   #data
import { el, toast } from './ui.js';
import { fmtDur, hbars, pathChart, sparkline } from './charts.js';
import { newPassword, requireRole, signOut } from './sb.js';
import { Live } from './live.js';
import { GROUPS, MEASURES, applies, basisOf, fmtCell, fmtMeasure, glance, plural } from './measures.js';
import { activityText, blockNames, clock } from './timeline.js';
import * as D from './data.js';
import { loadPaper } from './paper.js';
import { GROUPS as PEOPLE, groupOf, sortPeople } from './people.js';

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
const feeds = new Map();     // participant -> live activity since this page opened, newest first
const history = new Map();   // participant -> their recorded activity, as log lines

// ------------------------------------------------------------------ header
$('out').onclick = signOut;
let soundOn = true;
try { soundOn = localStorage.getItem('sound') !== 'off'; } catch (_) {}

async function loadBase() { ({ participants, papers, labels } = await D.loadBase()); }
const byCode = (code) => participants.find((p) => p.code === code);
const codeOf = (id) => participants.find((p) => p.user_id === id)?.code || live.get(id)?.code || '?';
// Who picked a paper (assignments.condition): A the participant, B the admin.
const PICKED_BY = { A: 'picked by participant', B: 'picked by admin' };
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
  const tab = isP ? 'people' : ['people', 'paperlist', 'data'].includes(parts[0]) ? parts[0] : 'people';
  route = isP ? { tab, code: parts[1], sub: parts[2] || null, paper: parts[3] || null, session: parts[4] || null } : { tab };
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  const id = ++renderId;
  const alive = () => id === renderId;
  const y = scrollY;
  if (!quiet) view.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
  try { await (isP ? renderParticipant : { people: renderPeople, paperlist: renderPaperList, data: renderData }[tab])(alive); }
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
  const viewing = (pid) => route.tab === 'people' && route.sub === 'live' && codeOf(pid) === route.code;
  const remember = (pid, item) => { const f = feeds.get(pid) || []; f.unshift(item); if (f.length > 300) f.length = 300; feeds.set(pid, f); };
  hub = new Live({
    onState: (st) => { live.set(st.participant, st); updateDot(st); if (viewing(st.participant)) renderNow(st); },
    onEvents: (st, events) => {
      const shown = events.filter((e) => feedText(e));
      shown.forEach((e) => remember(st.participant, { ...e, entry: 'event' }));
      if (viewing(st.participant) && shown.length) renderLog(st.participant);
      refreshSoon(st.participant);
    },
    // Sounds and notifications only for the participant whose Live page is open.
    onAlarm: (a) => { remember(a.participant, { ...a, entry: 'alarm' }); if (viewing(a.participant)) { renderLog(a.participant); ring(a); } },
  });
  hub.onConnection = (status) => {
    const ok = status === 'SUBSCRIBED';
    connText = ok ? '● live' : 'reconnecting…';
    connColor = ok ? 'var(--good)' : 'var(--critical)';
    showConn();
  };
  await hub.start(participants);
  for (const [k, v] of hub.state) { live.set(k, v); updateDot(v); }
  if (route.tab === 'people' && route.sub === 'live') go({ quiet: true });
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

// ------------------------------------------------------------------ Live (on each participant's page)
// Clicking a participant who is online opens their Live page: what they are
// doing right now and the log of what they did, newest first (their recorded
// activity, then live while the page is open). Nothing live is on the main
// dashboard; the participant list only shows who is online.
async function pLive(p, body, show, alive) {
  const st = live.get(p.user_id) || { participant: p.user_id, code: p.code, status: 'offline', trace: [], alarm: p.alarm };
  body.append(
    card(el('div', { class: 'row' }, h3('Right now'), el('span', { class: 'spacer' }), el('span', { id: 'conn', class: 'small muted' }), soundButton()),
      el('div', { id: 'now', class: 'stack' })),
    card(h3('What they did'),
      // one activity file for each paper
      p.assignments.length ? el('div', { class: 'row', style: 'flex-wrap:wrap' }, el('span', { class: 'small muted' }, 'Activity log, one file per paper (.csv):'),
        p.assignments.map((a) => el('button', { class: 'btn small', title: `Everything they did with “${a.title}”, oldest first, as a spreadsheet (CSV)`, onclick: async (e) => {
          const b = e.currentTarget; b.disabled = true;
          try { await D.exportActivity(p.user_id, a.paper_id); } catch (x) { toast(x.message, 8000); }
          b.disabled = false;
        } }, `⬇ ${a.title.length > 40 ? `${a.title.slice(0, 38)}…` : a.title}`))) : null,
      note('Newest first. What was recorded before you opened this page, and new activity as it happens. The downloads have all of it, oldest first.'),
      el('div', { class: 'feed', id: 'log' }, note('Loading…'))));
  show();
  showConn();
  renderNow(st);
  const r = await D.activity(p.user_id, { limit: 120 }).catch(() => ({ rows: [] }));
  const items = await storedItems(r.rows);
  if (!alive()) return;
  history.set(p.user_id, items);
  renderLog(p.user_id);
}

// The recorded activity as log lines, in the same words as the live ones.
async function storedItems(rows) {
  const names = new Map();
  for (const id of new Set(rows.map((x) => x.paper_id).filter(Boolean))) {
    try { names.set(id, blockNames(await loadPaper(id))); } catch (_) { names.set(id, new Map()); }
  }
  return rows.map((x) => {
    const t = Date.parse(x.at);
    if (x.source === 'mark') return { t, text: `made a mark${x.data?.label ? `: ${x.data.label}` : x.data?.kind === 'note' ? ': sticky note' : ''}` };
    const e = { type: x.source === 'visit' ? `visit_${x.type}` : x.type, data: x.data || {}, block_id: x.block_id,
      block_name: names.get(x.paper_id)?.get(x.block_id)?.name || x.block_id };
    const text = feedText(e);
    return text ? { t, text } : null;
  }).filter(Boolean);
}

function renderNow(st) {
  const box = $('now');
  if (!box) return;
  const p = participants.find((x) => x.user_id === st.participant);
  const a = p?.assignments.find((x) => x.paper_id === st.paper_id);
  const bell = el('button', { class: `btn small bell${st.alarm ? '' : ' off'}`, title: st.alarm ? 'Sound and notifications for this person are on' : 'Sound and notifications for this person are off', onclick: async () => {
    await D.updateParticipant(st.participant, { alarm: !st.alarm }); st.alarm = !st.alarm; renderNow(st);
  } }, st.alarm ? '🔔' : '🔕');
  const spark = el('div', { title: 'Where they were in the paper over time' });
  box.replaceChildren(...[      // the DOM writes a missing part as the word "null": leave those out
    el('div', { class: 'row' }, statusChip(st.status), el('span', { class: 'small muted', 'data-ago': st.last_event_at || '' }, `Last activity ${ago(st.last_event_at)}`), el('span', { class: 'spacer' }), bell),
    st.paper_id ? el('div', { class: 'paper' }, paperTitle(st.paper_id), a ? el('span', { class: 'small muted' }, ` · ${stepName(a.status)}`) : null) : note('Not in a paper.'),
    st.block ? el('div', { class: 'small' }, 'At ', el('b', {}, st.name || st.block)) : null,
    st.trace?.length ? spark : null].filter(Boolean));
  if (st.trace?.length) sparkline(spark, st.trace, { width: 420, height: 36 });
}

function renderLog(pid) {
  const box = $('log');
  if (!box) return;
  const items = [...(feeds.get(pid) || []).map((x) => (x.entry === 'alarm' ? { t: x.at * 1000, text: x.text, alarm: true } : { t: x.t_client, text: feedText(x) })),
    ...(history.get(pid) || [])].filter((x) => x.text);
  if (!items.length) { box.replaceChildren(note('Nothing recorded yet.')); return; }
  const today = new Date().toDateString();
  box.replaceChildren(...items.slice(0, 300).map((x) => {
    const d = new Date(x.t);
    const t = d.toDateString() === today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return el('div', { class: 'item' }, el('span', { class: 't' }, t), x.alarm ? el('b', {}, x.text) : el('span', {}, x.text));
  }));
}

// The participant list shows who is online now (nothing for those offline).
function updateDot(st) {
  const box = $(`now-${st.participant}`);
  if (box) box.replaceChildren(...(st.status && st.status !== 'offline' ? [statusChip(st.status)] : []));
}

let connText = 'connecting…', connColor = '';
function showConn() { const c = $('conn'); if (c) { c.textContent = connText; c.style.color = connColor; } }
function soundButton() {
  const b = el('button', { class: 'btn small', type: 'button' });
  const set = () => { b.textContent = soundOn ? '🔔 Sound on' : '🔕 Sound off'; b.title = soundOn ? 'Sounds and notifications while this page is open (click to mute)' : 'Muted (click to turn on)'; };
  b.onclick = () => {
    soundOn = !soundOn;
    try { localStorage.setItem('sound', soundOn ? 'on' : 'off'); } catch (_) {}
    if (soundOn && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    set();
  };
  set();
  return b;
}
setInterval(() => document.querySelectorAll('[data-ago]').forEach((n) => { n.textContent = `Last activity ${ago(+n.dataset.ago || null)}`; }), 5000);
function feedText(e) { return activityText(e, (id) => labels.find((l) => l.id === id)?.name); }
// ------------------------------------------------------------------ Participants
// Which group is shown and the order of the rows; both stay as chosen while
// the dashboard is open.
let peopleGroup = 'all', peopleSort = { by: 'code', down: false };
const COLUMNS = [['ID', 'code'], ['Name on record', 'record'], ['Date allotted', 'allotted'], ['Password'], ['Participant entered name', 'name'], ['Papers', 'papers'], ['Now'], ['Last seen', 'seen']];
async function renderPeople(alive) {
  await loadBase();
  const box = el('div'), chips = el('div', { class: 'chips', role: 'group', 'aria-label': 'Show' }), list = el('div');
  const row = (p) => el('tr', { class: 'click', onclick: () => { location.hash = `#p/${p.code}`; } },
    el('td', {}, el('b', {}, p.code)), recordCell(p, 'name'), recordCell(p, 'allotted'), el('td', {}, passwordOf(p)), el('td', {}, p.name || el('span', { class: 'muted' }, 'not signed in yet')),
    el('td', {}, stepsSummary(p.assignments) || el('span', { class: 'muted' }, 'none yet')),
    el('td', { id: `now-${p.user_id}` }, ...(live.get(p.user_id)?.status && live.get(p.user_id).status !== 'offline' ? [statusChip(live.get(p.user_id).status)] : [])),
    el('td', { class: 'small' }, p.last_visit ? when(p.last_visit.at) : '—'));
  const heading = ([text, by]) => {
    if (!by) return el('th', {}, text);
    const on = peopleSort.by === by;
    return el('th', { 'aria-sort': on ? (peopleSort.down ? 'descending' : 'ascending') : 'none' },
      el('button', { class: 'sort', type: 'button', 'data-by': by, title: `Sort by ${text}`, onclick: () => { peopleSort = { by, down: on && !peopleSort.down }; draw(); list.querySelector(`[data-by=${by}]`)?.focus(); } },
        text, el('span', { class: 'arrow', 'aria-hidden': 'true' }, on ? (peopleSort.down ? '▼' : '▲') : '↕')));
  };
  function draw() {
    chips.replaceChildren(...[['all', 'All'], ...PEOPLE].map(([key, text]) => el('button', { class: `chip${peopleGroup === key ? ' on' : ''}`, type: 'button', 'data-group': key, 'aria-pressed': String(peopleGroup === key),
      onclick: () => { peopleGroup = key; draw(); chips.querySelector(`[data-group=${key}]`).focus(); } },
    `${text} (${key === 'all' ? participants.length : participants.filter((p) => groupOf(p) === key).length})`)));
    const shown = sortPeople(participants.filter((p) => peopleGroup === 'all' || groupOf(p) === peopleGroup), peopleSort);
    list.replaceChildren(shown.length ? el('div', { class: 'card scroll-x' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, COLUMNS.map(heading))), el('tbody', {}, shown.map(row)))) : card(note('Nobody is in this group.')));
  }
  const node = el('div', { class: 'stack' },
    el('div', { class: 'row' }, h2('Participants'), el('span', { class: 'spacer' }), participants.some((p) => p.password) ? passwordSwitch() : null, el('button', { class: 'btn primary', onclick: () => addParticipant(box) }, '+ Add participant')),
    box,
    ...(participants.length ? [chips, list] : [card(note('No participants yet. Press “+ Add participant”.'))]));
  if (participants.length) draw();
  mount(alive, node);
}

// The name on record and the day the study was allotted: click to change;
// Enter or clicking elsewhere saves, Esc leaves it as it was. Someone on record
// with no date shows NA.
const dayText = (d) => d.split('-').reverse().join('/');
function recordCell(p, field) {
  const date = field === 'allotted', what = date ? 'date the study was allotted' : 'name on record';
  const cell = el('td', { class: 'rec', onclick: (e) => e.stopPropagation() });
  const show = () => {
    const v = p.record[field];
    cell.replaceChildren(el('button', { class: `rec-v${v ? '' : ' muted'}`, type: 'button', title: `Change the ${what}`, 'aria-label': `${p.code}, ${what}: ${v ? (date ? dayText(v) : v) : 'none'}. Change`, onclick: edit },
      v ? (date ? dayText(v) : v) : date && p.record.name ? 'NA' : 'Add'));
  };
  function edit() {
    const input = el('input', { type: date ? 'date' : 'text', value: p.record[field], 'aria-label': `${p.code}, ${what}` });
    let over = false;
    const finish = async (save) => {
      if (over) return;
      over = true;
      const before = p.record[field], v = input.value.trim().replace(/\s+/g, ' ');
      if (save && v !== before) {
        p.record[field] = v;
        try { await D.setRecord(p.user_id, p.record); toast(`${p.code}: ${what} saved`); }
        catch (x) { p.record[field] = before; toast(x.message, 9000); }
      }
      cell.parentElement?.querySelectorAll('td.rec').forEach((c) => { if (c === cell || !c.querySelector('input')) c.show(); });
    };
    input.onblur = () => finish(true);
    input.onkeydown = (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); };
    cell.replaceChildren(input);
    input.focus();
  }
  cell.show = show;
  show();
  return cell;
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
        r.kept ? note(`They sign in at ${site}. You can look the password up again under Participants.`)
          : el('p', { class: 'small error', style: 'margin:0' }, 'Write this password down now: it could not be kept (the latest database update is not applied yet).'),
        el('div', { class: 'row' },
          el('button', { class: 'btn', onclick: () => copy(`Website: ${site}\nLogin ID: ${r.code}\nPassword: ${r.password}`, 'Copied') }, 'Copy login details'),
          el('a', { class: 'btn primary', href: `#p/${r.code}` }, `Assign papers to ${r.code} →`))));
    } catch (x) { toast(x.message, 9000); make.disabled = false; make.textContent = 'Create'; }
  });
}

// Every paper is read in one column (from 22 Dec 2026). Readings made earlier
// in another layout still say so in the Data tab.
const LAYOUT_SHORT = { two: 'two columns', pages: 'pages (earlier reader)' };

// The password the researcher made for them, to look up again (kept only for
// participants made after the 4 Dec 2026 database update).
// Shown as dots until the “Show passwords” switch is on; every time the
// dashboard is opened they start hidden. A click copies it either way.
let pwShown = false;
const passwordOf = (p) => {
  if (!p.password) return el('span', { class: 'muted small', title: 'Made before passwords were kept' }, 'not kept');
  const n = el('code', { class: 'pw', onclick: (e) => { e.stopPropagation(); copy(p.password, 'Password copied'); } });
  n.show = () => { n.textContent = pwShown ? p.password : '••••••••'; n.title = pwShown ? 'Click to copy' : 'Hidden. Click to copy'; };
  n.show();
  return n;
};
function passwordSwitch() {
  const box = el('input', { type: 'checkbox', role: 'switch', checked: pwShown });
  box.onchange = () => { pwShown = box.checked; document.querySelectorAll('code.pw').forEach((n) => n.show?.()); };
  return el('label', { class: 'switch small' }, box, 'Show passwords');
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
const SUBS = [['live', 'Live'], ['papers', 'Papers'], ['sittings', 'Sittings'], ['analysis', 'Analysis']];
async function renderParticipant(alive) {
  await loadBase();
  const p = byCode(route.code);
  if (!p) { mount(alive, el('p', {}, `No participant ${route.code}. `, el('a', { href: '#people' }, 'Back'))); return; }
  if (!route.sub) route.sub = (live.get(p.user_id)?.status || 'offline') !== 'offline' ? 'live' : 'papers';   // online: what they are doing now
  const st = live.get(p.user_id);
  const body = el('div', { class: 'stack' });
  const node = el('div', { class: 'stack' },
    el('div', { class: 'crumbs' }, el('a', { href: '#people' }, '← Participants')),
    el('div', { class: 'row' }, h2(`${p.code}${p.name ? ' · ' + p.name : ''}`), st ? statusChip(st.status) : null,
      el('span', { class: 'small muted' }, 'Password ', passwordOf(p)), p.password ? passwordSwitch() : null, el('span', { class: 'spacer' }),
      el('button', { class: 'btn', onclick: async (e) => { e.target.disabled = true; try { await D.exportParticipant(p.user_id, params); } catch (x) { toast(x.message); } e.target.disabled = false; } }, 'Download their data'),
      el('button', { class: 'btn danger', onclick: () => removeParticipant(p) }, 'Delete participant')),
    el('nav', { class: 'subnav' }, SUBS.map(([k, t]) => el('a', { href: `#p/${p.code}/${k}`, class: route.sub === k ? 'on' : '' }, t))),
    body);
  await ({ live: pLive, papers: pPapers, sittings: pSessions, analysis: pAnalysis }[route.sub] || pPapers)(p, body, () => mount(alive, node), alive);
}

function paperChips(p, sub) {
  if (!route.paper && p.assignments.length) route.paper = (p.assignments.find((a) => a.status !== 'not_started') || p.assignments[0]).paper_id;
  return p.assignments.length > 1 ? el('div', { class: 'chips' }, p.assignments.map((a) => el('a', { class: `chip${a.paper_id === route.paper ? ' on' : ''}`, href: `#p/${p.code}/${sub}/${encodeURIComponent(a.paper_id)}`, title: a.title },
    `${(a.title || a.paper_id).slice(0, 50)}${(a.title || '').length > 50 ? '…' : ''}`))) : null;
}

// Papers: what they read, and assigning papers from the paper list.
// Their marks on the paper itself, read only.
const annotatedUrl = (p, paperId) => `read.html?paper=${encodeURIComponent(paperId)}&of=${encodeURIComponent(p.code)}`;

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
    el('td', {}, PICKED_BY[a.condition] || '–'),
    el('td', {}, stepSelect(p, a)),
    el('td', {}, el('div', { class: 'row' },
      el('a', { class: 'btn small', href: `read.html?paper=${encodeURIComponent(a.paper_id)}${a.status === 'marking' ? '&mode=marking' : ''}`, target: '_blank', title: 'Open the paper as they see it now (nothing is recorded)' }, 'Preview'),
      ['marking', 'finished'].includes(a.status) ? el('a', { class: 'btn small', href: annotatedUrl(p, a.paper_id), target: '_blank', title: 'The paper with the marks and notes they left (read only)' }, 'Annotated copy') : null,
      el('button', { class: 'btn small danger', title: 'Take this paper off their list (anything already recorded is kept)', onclick: async () => { if (confirm(`Take “${a.title}” off ${p.code}'s list?`)) { await D.deleteAssignment(a.id); go({ quiet: true }); } } }, 'Remove')))));
  body.append(
    card(h3('Papers'),
      p.assignments.length ? el('div', { class: 'scroll-x' }, el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, ['#', 'Paper', 'Who picked it', 'Step', ''].map((h) => el('th', {}, h)))), el('tbody', {}, rows)))
        : note('No papers yet.'),
      el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: () => openPicker(p) }, '+ Assign papers'),
        note('Pick from the paper list, or type an arXiv ID.')),
      note('Each paper has two steps. They read it and choose “I have finished reading” once they have reached the last section before the appendix (the appendix is optional), and the paper opens again for marking what was difficult. They can also mark while reading (those marks are stored with phase “reading”). You can change the step by hand.')));
  show();
}

// Sittings: each time they opened a paper, step by step.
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
  const tl = el('ol', { class: 'tl' }, s.timeline.map((x) => el('li', { class: x.kind }, el('span', { class: 'when' }, clock(x.dt)), el('span', { class: 'k', 'aria-hidden': 'true' }),
    el('div', {}, x.text, x.figures?.length ? el('span', { class: 'figs' }, `· ${x.figures.join(', ')}`) : null,
      x.held_ms != null && x.held_ms >= 1000 ? el('span', { class: 'held' }, fmtDur(x.held_ms)) : null))));
  body.append(el('div', { class: 'sess-layout' }, list,
    el('div', { class: 'stack' },
      card(h3('What they did'), note('Time from opening the paper. One line for each stretch in a section, with the passages read there (each in focus at least ' + params.settle_ms / 1000 + ' s; scrolling past does not count) and how long each was in focus. Grey: time in that section. Orange: figures read there.'), tl))));
  show();
}
// Analysis: one paper. A reading time and sittings, B the order the sections
// were read in and the jumps, C the text and the figures and tables, D what
// they marked. Everything here can be downloaded for this paper.
async function pAnalysis(p, body, show, alive) {
  if (!p.assignments.length) { body.append(card(note('No papers yet. Assign one under Papers.'))); show(); return; }
  const chips = paperChips(p, 'analysis');
  const r = await D.analysis(p.user_id, route.paper, params);
  if (!alive()) return;
  if (chips) body.append(chips);
  if (!r.visits.length && !r.passage_visits.length && !(r.screens || []).length) { body.append(card(note('Nothing to analyse yet: they have not read this paper.'))); show(); return; }
  const S = r.summary;
  const screen = basisOf(S) === 'screen';      // no card: what was on screen stands in for the passage in focus
  const names = blockNames(r.paper);
  const nm = (id) => names.get(id)?.name || id;
  const secTitle = new Map((r.paper.sections || []).map((x) => [x.id, x.title]));
  const secName = (sid) => (sid != null ? secTitle.get(sid) || sid : '–');
  const preview = new Map((r.paper.blocks || []).map((x) => [x.id, x.preview || '']));
  const t0 = Math.min(...[r.visits[0], r.passage_visits[0], (r.screens || [])[0]].filter(Boolean).map((v) => v.start));
  // "2:05", or "sitting 2, 2:05" when there was more than one sitting: time from the start of that sitting
  const at = (t, n) => {
    const sit = r.sittings.find((x) => x.n === n) || r.sittings.find((x) => t >= x.start && t <= x.end);
    const c = clock(t - (sit ? sit.start : t0));
    return r.sittings.length > 1 && sit ? `sitting ${sit.n}, ${c}` : c;
  };
  const sub = (t) => el('div', { class: 'sub-h' }, t);
  // the measures of one group: what it is, the number, how it is counted
  const measures = (g) => el('div', { class: 'scroll-x' }, el('table', { class: 'data measures' },
    el('thead', {}, el('tr', {}, el('th', {}, 'Measure'), el('th', { class: 'num' }, 'Value'), el('th', {}, 'How it is counted'))),
    el('tbody', {}, MEASURES.filter((m) => m.group === g && applies(m, S)).map((m) => {
      const v = S[m.key], more = m.more ? m.more(S, r.params) : '';
      return el('tr', {}, el('td', {}, el('b', {}, m.name)),
        el('td', { class: 'num' }, fmtMeasure(m, v), m.noun && v != null ? ` ${plural(m.noun, v)}` : ''),
        el('td', {}, el('div', { class: 'small' }, m.explain(r.params)), more ? el('div', { class: 'small muted' }, more) : null));
    }))));
  const group = (g, ...kids) => card(h3(`${g}. ${GROUPS[g].question}`), MEASURES.some((m) => m.group === g && applies(m, S)) ? measures(g) : null, ...kids.filter(Boolean));
  const dl = el('button', { class: 'btn small', title: 'Every measure on this page, with how it is counted, and the tables behind them (CSV files in a .zip)', onclick: async (e) => {
    const b = e.currentTarget; b.disabled = true;
    try { await D.exportPaperAnalysis(p.user_id, route.paper, params); } catch (x) { toast(x.message, 8000); }
    b.disabled = false;
  } }, '⬇ Download this paper’s analysis');

  // A: reading time and the sittings
  const ENDED = { close: 'closed it', finish: 'finished reading', pagehide: 'left the page', phase_change: 'step changed' };
  const sitBox = el('div');
  const A = group('A', sub('Sittings'),
    r.sittings.length > 1 ? sitBox : null,
    table(['Sitting (no.)', 'Opened', 'Reading time', 'Break before it', 'How it ended'],
      r.sittings.map((x) => el('tr', {}, el('td', { class: 'num' }, x.n), el('td', {}, when(x.start)), el('td', { class: 'num' }, fmtDur(x.active_ms)),
        el('td', { class: 'num' }, x.break_before_ms != null ? fmtDur(x.break_before_ms) : '–'), el('td', {}, ENDED[x.end_reason] || x.end_reason || 'still open')))));

  // B: the order of the sections, the jumps, where the time went
  const pathBox = el('div'), secBox = el('div');
  const order = [], seenSec = new Set();
  for (const b of r.paper.blocks || []) if (b.section != null && !seenSec.has(b.section)) { seenSec.add(b.section); order.push({ id: b.section, title: secTitle.get(b.section) || b.section }); }
  const jumpRows = new Map();      // the same jump (from, to) made more than once is one row
  for (const c of (r.section_moves || []).filter((x) => x.kind !== 'next')) {
    const key = `${c.from}|${c.to}`;
    if (!jumpRows.has(key)) jumpRows.set(key, { ...c, whens: [], list: 0, scroll: 0 });
    const g = jumpRows.get(key);
    g.whens.push(at(c.t, c.sitting)); g[c.via] += 1;
  }
  const B = group('B',
    sub('The order they read the sections in'),
    note(`Each bar: a stretch of reading in that section (${screen ? 'two columns: the section filling most of the screen' : 'the passage under the card'}). Down the chart is on through the paper. Hover a bar or a line for details.`),
    pathBox,
    sub(`Jumps to another section (${S.jumps ?? 0})`),
    jumpRows.size ? table(['When (time into the sitting)', 'From', 'To', 'How', 'Times (×)'], [...jumpRows.values()].map((g) => el('tr', {},
      el('td', {}, g.whens.join(' · ')), el('td', {}, secName(g.from)), el('td', {}, secName(g.to)),
      el('td', {}, [g.list ? `list of sections${g.list > 1 && g.scroll ? ` ×${g.list}` : ''}` : '', g.scroll ? `scrolling${g.scroll > 1 && g.list ? ` ×${g.scroll}` : ''}` : ''].filter(Boolean).join(', ')),
      el('td', { class: 'num' }, g.whens.length))))
      : note('None: every change of section went on to the next one.'),
    sub(screen ? 'Time on screen in each section (each screen’s time shared by the height each section takes on it)' : 'Reading time in each section'),
    secBox);

  // C: each figure and each table
  const ms = (v) => (v ? fmtDur(v) : '–');
  const enl = (x) => (x.viewer_opens || 0) + (x.zoom_ins || 0) || '–';
  const figs = r.figures.filter((f) => (screen ? f.go_backs : f.focus_ms || f.focus_returns) || f.viewer_opens);
  const tabs = (r.tables || []).filter((t) => t.viewer_opens || (!screen && t.focus_ms));
  const C = group('C',
    sub('Figures'),
    figs.length && screen ? table(['Figure', 'Gone back to (×)', 'Enlarged or zoomed in (×)', 'In the large viewer (time)'],
      figs.map((f) => el('tr', {}, el('td', {}, nm(f.block)), el('td', { class: 'num' }, f.go_backs || '–'), el('td', { class: 'num' }, enl(f)), el('td', { class: 'num' }, ms(f.viewer_ms)))))
    : figs.length ? table(['Figure', 'In focus (time)', 'Caption in focus (time)', 'Return visits (×)', 'Enlarged or zoomed in (×)', 'In the large viewer (time)'],
      figs.map((f) => el('tr', {}, el('td', {}, nm(f.block)), el('td', { class: 'num' }, ms(f.focus_ms)),
        el('td', { class: 'num' }, f.caption ? ms(f.caption_ms) : 'no caption'), el('td', { class: 'num' }, f.focus_returns || '–'),
        el('td', { class: 'num' }, enl(f)), el('td', { class: 'num' }, ms(f.viewer_ms)))))
      : note(screen ? 'No figure was gone back to or enlarged.' : 'No figure was read.'),
    tabs.length ? sub('Tables') : null,
    tabs.length ? table(['Table', ...(screen ? [] : ['In focus (time)']), 'Enlarged or zoomed in (×)', 'In the large viewer (time)'], tabs.map((t) => el('tr', {},
      el('td', {}, nm(t.block)), screen ? null : el('td', { class: 'num' }, ms(t.focus_ms)),
      el('td', { class: 'num' }, enl(t)), el('td', { class: 'num' }, ms(t.viewer_ms))))) : null);

  // D: the marks, how many of each kind and where
  const anns = r.annotations;
  const kindOf = (a) => (a.kind === 'note' ? 'Sticky note' : a.label_name || 'In their own words');
  const count = (f) => { const m = new Map(); for (const a of anns) m.set(f(a), (m.get(f(a)) || 0) + 1); return [...m].sort((x, y) => y[1] - x[1]); };
  const secOfBlock = new Map((r.paper.blocks || []).map((b) => [b.id, b.section]));
  const kindBox = el('div'), markSecBox = el('div');
  const D_ = group('D',
    anns.length ? el('div', { class: 'two-charts' }, el('div', {}, sub('By kind'), kindBox), el('div', {}, sub('By section'), markSecBox))
      : note('Nothing marked yet. Marking is step 2: it opens once they have finished reading the paper.'),
    anns.length ? el('div', { class: 'row' }, el('a', { class: 'btn small', href: annotatedUrl(p, route.paper), target: '_blank' }, 'Open the annotated copy')) : null);

  const E_ = group('E');

  const screens = r.screens || [];
  const everyMove = screen ? el('details', { class: 'card' }, el('summary', {}, el('b', {}, `Every screen, in order (${screens.length})`)),
    note(`Each place the screen stayed at least ${r.params.settle_ms / 1000} s, in reading order: the passage at the top of the screen (§3.2 ¶4 is the 4th passage of section 3.2), its section, the figures and tables on screen, and how long it stayed.`),
    screens.length ? table(['When', 'At the top of the screen', 'Section', 'Figures and tables on screen', 'Held (time)'],
      screens.map((x) => el('tr', {}, el('td', { class: 'num' }, at(x.start, x.sitting)), el('td', { title: preview.get(x.top) || '' }, nm(x.top)),
        el('td', {}, secName(x.section)), el('td', {}, [...x.figures, ...x.tables].map(nm).join(', ') || '–'), el('td', { class: 'num' }, fmtDur(x.active_ms))))) : note('No screen was held long enough.'))
    : el('details', { class: 'card' }, el('summary', {}, el('b', {}, `Every move, in order (${r.moves.length})`)),
      note(`Each passage, figure, caption or table held in focus at least ${r.params.settle_ms / 1000} s, in reading order: time into the reading, the passage (§3.2 ¶4 is the 4th passage of section 3.2), the kind of move from the one before, and how long it stayed in focus. A line marks each new sitting.`),
      movesList(r.moves, t0));

  body.append(el('div', { class: 'glance row' }, el('span', {}, glance(S)), el('span', { class: 'spacer' }), dl), A, B, C, D_, E_, everyMove);
  show();
  pathChart(pathBox, { runs: r.section_runs || [], changes: r.section_moves || [], sections: order });
  if (screen) hbars(secBox, r.sections.filter((x) => x.screen_ms >= 500).map((x) => ({ label: x.title || x.section, title: `${x.title || x.section} · ${x.passages} ${plural('passage', x.passages)}`, value: x.screen_ms, cls: 'bar' })), { format: fmtDur });
  else hbars(secBox, r.sections.filter((x) => x.active_ms > 0).map((x) => ({ label: x.title || x.section, title: `${x.title || x.section} · ${x.passages_read} of ${x.passages} passages read${x.rereads ? ` · ${x.rereads} read again` : ''}`, value: x.active_ms, cls: 'bar' })), { format: fmtDur });
  if (r.sittings.length > 1) hbars(sitBox, r.sittings.map((x) => ({ label: `Sitting ${x.n} · ${when(x.start)}`, value: x.active_ms, cls: 'bar' })), { format: fmtDur });
  if (anns.length) {
    hbars(kindBox, count(kindOf).map(([k, v]) => ({ label: k, value: v, cls: 'bar b' })), { format: (v) => `${v} ${plural('mark', v)}` });
    hbars(markSecBox, count((a) => secTitle.get(secOfBlock.get(a.block_id)) || '–').map(([k, v]) => ({ label: k, value: v, cls: 'bar b' })), { format: (v) => `${v} ${plural('mark', v)}` });
  }
}
// A table; each header is aligned like the cells under it (numbers right, words left).
function table(head, rows) {
  const first = rows[0];
  return el('div', { class: 'scroll-x' }, el('table', { class: 'data' },
    el('thead', {}, el('tr', {}, head.map((h, i) => el('th', { class: first?.children[i]?.classList.contains('num') ? 'num' : '' }, h)))), el('tbody', {}, rows)));
}

// The move-by-move log: one line per unit held in focus, with a divider at
// each new sitting.
// What kind of move led to a unit, in words.
function moveWords(x) {
  const d = Math.abs(x.distance ?? 0);
  switch (x.move) {
    case 'start': return 'first unit read';
    case 'resume': return 'first unit after opening the paper again';
    case 'next': return 'text → the next passage';
    case 'skip_ahead': return `text → a later passage (skipped ${d - 1} unit${d - 1 === 1 ? '' : 's'})`;
    case 'back': return d === 1 ? 'text → back to the passage before' : `text → back to an earlier passage (${d} units back)`;
    case 'to_figure': return x.mentioned ? 'text → figure, mentioned in that passage (cross-reference)' : 'text → figure, not mentioned in that passage';
    case 'to_text': return x.mentioned ? 'figure → text that mentions this figure' : 'figure → text that does not mention it';
    case 'figure_caption': return x.kind === 'caption' ? 'figure → its caption' : 'caption → its figure';
    case 'figure_to_figure': return 'figure → another figure';
    default: return x.move;
  }
}
function movesList(moves, t0) {
  if (!moves.length) return note('No moves yet: nothing was held in focus long enough.');
  const items = [];
  for (const x of moves) {
    if (x.move === 'resume') items.push(el('li', { class: 'sep sitting' }, `Sitting ${x.sitting}`));
    items.push(el('li', { class: `mv ${x.kind} ${x.move}` }, el('span', { class: 'when' }, clock(x.start - t0)),
      el('span', { class: 'u' }, x.unit), el('span', { class: 'how' }, `${moveWords(x)}${x.via === 'list' ? ' · picked in the list of sections' : ''}${x.section_change ? ' · new section' : ''}`),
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
const missingNote = (r) => (r.missing?.length ? ` (${r.missing.length} image(s) could not be loaded; open it to check)` : '') + refsNote(r) + pdfNote(r);
// What arXiv's page had lost and was taken from the PDF.
const pdfNote = ({ completed: c } = {}) => {
  if (!c) return '';
  if (c.error) return ` (the PDF could not be read, so it was not compared: ${c.error})`;
  const parts = [c.figures.length ? c.figures.join(', ') : '', c.bold.length ? `bold in ${c.bold.join(', ')}` : ''].filter(Boolean);
  return parts.length ? ` (taken from the PDF: ${parts.join('; ')})` : '';
};
// arXiv's page had no reference list, so it was taken from the PDF.
const refsNote = ({ references: f } = {}) => {
  if (!f) return '';
  if (!f.entries) return ` (arXiv’s web page has no reference list, and none could be read from the PDF${f.error ? `: ${f.error}` : ''})`;
  const left = f.unmatched.length ? `; ${f.unmatched.length} citation key${f.unmatched.length === 1 ? '' : 's'} could not be matched and show${f.unmatched.length === 1 ? 's' : ''} as written: ${f.unmatched.slice(0, 5).join(', ')}${f.unmatched.length > 5 ? ', …' : ''}` : '';
  return ` (arXiv’s web page has no reference list: ${f.entries} references taken from the PDF, ${f.linked} citations linked${left})`;
};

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

// Figures arXiv's web page has no picture for, each with "Add picture"; and,
// while nobody has opened the paper, "Load again from arXiv" (after an importer
// fix). The server checks again that it has no reading data or marks.
// Two kinds: arXiv's page has no picture at all, or its picture is one file
// the paper shows parts of, which the page cannot cut out (left out on import).
const PICTURELESS = /^(.*): (no image in the source HTML|shows parts of one picture, which arXiv’s web page cannot cut out)$/;
const pictureless = (pp) => (pp.missing_assets || []).map((m) => String(m).match(PICTURELESS)).filter(Boolean).map((m) => ({ label: m[1], cut: m[2].startsWith('shows') }));
function paperFixes(pp, who) {
  const box = el('div', { class: 'pc-fixes small' });
  const status = el('span', { class: 'muted' });
  for (const { label, cut } of pictureless(pp)) {
    const file = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/svg+xml,image/webp', hidden: true });
    file.onchange = async () => {
      if (!file.files[0]) return;
      status.textContent = `Saving the picture for ${label}…`;
      try { await D.addFigurePicture(pp.id, label, file.files[0]); toast(`${label}: picture added`); go({ quiet: true }); }
      catch (x) { status.textContent = ''; toast(x.message, 9000); }
    };
    const fromPdf = pp.source === 'arxiv' ? el('button', { class: 'btn small', title: 'Cut this figure from the paper’s PDF, as printed', onclick: (e) => takeFromPdf(pp, [label], status, e.target) }, 'Take from the PDF') : '';
    box.append(el('div', { class: 'pc-fix' }, el('span', {}, cut ? `${label} shows parts of one picture, which arXiv’s web page cannot cut out, so it is shown without its picture.` : `${label} has no picture on arXiv’s web page.`), ' ',
      fromPdf, ' ', el('button', { class: 'btn small', title: 'Choose a picture of this figure, e.g. cut from the paper’s PDF', onclick: () => file.click() }, 'Add picture'), file));
  }
  const opened = who.some((p) => p.assignments.some((a) => a.paper_id === pp.id && a.status !== 'not_started'));
  if (!opened && pp.source === 'arxiv') box.append(pdfFiguresRow(pp, status));
  if (!opened && pp.source === 'arxiv') {
    box.append(el('div', { class: 'pc-fix' }, el('button', { class: 'btn small quiet-btn', title: 'Load this paper from arXiv again, with the latest importer. Only while nobody has opened it.', onclick: async (e) => {
      e.target.disabled = true;
      try { const r = await D.reloadArxiv(pp.id, (m) => { status.textContent = m; }); toast(`Loaded again: ${r.title}${refsNote(r)}${pdfNote(r)}${r.kept?.length ? `. Pictures kept: ${r.kept.join(', ')}` : ''}`, 9000); go({ quiet: true }); }
      catch (x) { status.textContent = ''; toast(x.message, 9000); e.target.disabled = false; }
    } }, 'Load again from arXiv')));
  }
  // Once opened, only how its figures and tables look can change (D.updateLooks).
  if (opened && pp.source === 'arxiv') {
    box.append(el('div', { class: 'pc-fix' }, el('button', { class: 'btn small quiet-btn', title: 'Show its figures and tables as the latest importer loads them. Its words, the marks and everything recorded stay as they are.', onclick: async (e) => {
      if (!confirm(`Update how the figures and tables of “${pp.title}” look?\n\nIts words, the marks and everything recorded stay as they are. Figures and tables with marks are left alone. Participants see the change the next time they open the paper.`)) return;
      e.target.disabled = true;
      try {
        const r = await D.updateLooks(pp.id, (m) => { status.textContent = m; });
        toast([r.changed.length ? `Updated: ${r.changed.join(', ')}` : 'Nothing to update', r.marked.length ? `Left alone, as they have marks: ${r.marked.join(', ')}` : '', r.differs.length ? `Left alone, as more than the look differs: ${r.differs.join(', ')}` : ''].filter(Boolean).join('. '), 9000);
        go({ quiet: true });
      } catch (x) { status.textContent = ''; toast(x.message, 9000); e.target.disabled = false; }
    } }, 'Update figures and tables')));
  }
  box.append(status);
  return box.childNodes.length > 1 ? box : null;
}

// Take figures' pictures from the paper's PDF (D.useFiguresFromPdf).
async function takeFromPdf(pp, labels, status, button) {
  if (button) button.disabled = true;
  try {
    const { done, missing } = await D.useFiguresFromPdf(pp.id, labels, (m) => { status.textContent = m; });
    status.textContent = '';
    toast([done.length ? `Taken from the PDF: ${done.join(', ')}` : '', missing.length ? `Not found in the PDF: ${missing.join(', ')}` : ''].filter(Boolean).join('. '), missing.length ? 9000 : 5000);
    go({ quiet: true });
  } catch (x) { status.textContent = ''; toast(x.message, 9000); if (button) button.disabled = false; }
}

// While nobody has opened the paper: show any figure as printed in the PDF,
// or as on arXiv's web page again. The paper's figures are read when asked.
function pdfFiguresRow(pp, status) {
  const row = el('div', { class: 'pc-fix' });
  const open = el('button', { class: 'btn small quiet-btn', title: 'Show a figure as printed in the paper’s PDF, where arXiv’s web page shows it wrongly', onclick: async () => {
    open.disabled = true;
    let figs;
    try { figs = await D.paperFigures(pp.id); } catch (x) { toast(x.message, 9000); open.disabled = false; return; }
    if (!figs.length) { row.replaceChildren(el('span', { class: 'muted' }, 'This paper has no numbered figures.')); return; }
    const pick = el('select', {}, ...figs.map((f) => el('option', { value: f.label }, f.fromPdf ? `${f.label} (from the PDF)` : f.label)));
    const act = el('button', { class: 'btn small' });
    const set = () => { act.textContent = figs.find((f) => f.label === pick.value)?.fromPdf ? 'Show as on arXiv’s web page' : 'Use the PDF’s picture'; };
    pick.onchange = set; set();
    act.onclick = async () => {
      const f = figs.find((x) => x.label === pick.value);
      if (!f.fromPdf) return takeFromPdf(pp, [f.label], status, act);
      act.disabled = true;
      try { await D.useWebFigure(pp.id, f.label); toast(`${f.label}: shown as on arXiv’s web page`); go({ quiet: true }); }
      catch (x) { toast(x.message, 9000); act.disabled = false; }
    };
    row.replaceChildren(el('span', {}, 'Figure as printed in the PDF:'), ' ', pick, ' ', act);
  } }, 'Figures from the PDF');
  row.append(open);
  return row;
}

// A paper's title, editable. arXiv's web version sometimes has no title text
// (the authors set it as a picture); the paper is then listed under its ID
// and the card asks for the title. Participants see the title kept here.
const noTitle = (pp) => !pp.title || pp.title === pp.id || pp.title === pp.source_ref;
function titleBox(pp) {
  const box = el('div', { class: 'pc-title-row' });
  const show = () => box.replaceChildren(
    noTitle(pp) ? el('div', { class: 'pc-title missing' }, 'Title not found on arXiv’s web page') : el('div', { class: 'pc-title', title: pp.title }, pp.title),
    el('button', { class: `btn small${noTitle(pp) ? ' primary' : ' quiet'}`, title: 'Change the title participants see', onclick: edit }, noTitle(pp) ? 'Add title' : 'Edit'));
  function edit() {
    const input = el('input', { type: 'text', value: noTitle(pp) ? '' : pp.title, placeholder: 'The paper’s title', style: 'flex:1;min-width:0' });
    const form = el('form', { class: 'row', style: 'gap:6px;flex:1' }, input,
      el('button', { class: 'btn small primary', type: 'submit' }, 'Save'),
      el('button', { class: 'btn small', type: 'button', onclick: show }, 'Cancel'));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const t = input.value.trim().replace(/\s+/g, ' ');
      if (!t) { input.focus(); return; }
      try { await D.updatePaper(pp.id, { title: t }); pp.title = t; toast('Title saved'); show(); }
      catch (x) { toast(x.message, 9000); }
    });
    box.replaceChildren(form);
    input.focus();
  }
  show();
  return box;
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
        ...done.filter((r) => r.added).map((r) => `Added: ${r.title}${missingNote(r)}${r.title === r.id ? ' (its title was not found on arXiv’s web page: add it on its card)' : ''}`),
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
        titleBox(pp),
        el('div', { class: 'small muted' }, url ? el('a', { href: url, target: '_blank', rel: 'noopener' }, `arXiv ${pp.source_ref || pp.id}`) : pp.id, ` · ${stats}`),
        pp.opening ? el('p', { class: 'pc-abs' }, pp.opening) : null,
        el('div', { class: 'small' }, who.length ? ['Given to ', ...who.flatMap((p, i) => [i ? ', ' : '', el('a', { href: `#p/${p.code}` }, p.code)])] : el('span', { class: 'muted' }, 'Not given to anyone yet')),
        paperFixes(pp, who),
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
  const chosen = el('select', { style: 'width:auto' }, el('option', { value: 'A' }, PICKED_BY.A), el('option', { value: 'B' }, PICKED_BY.B));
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
      const switched = given.switched ? `. All their papers were picked by them, so ${given.switched} (chosen at random) is now picked by admin` : '';
      toast(`${p.code}: ${given.length} paper${given.length === 1 ? '' : 's'} assigned${skipped ? ` (${skipped} they already had)` : ''}${switched}${added.map(missingNote).join('')}`, 9000);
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

// A column name with an (i) that opens a card saying what the measure means.
const unitOf = (m) => (m.unit === 'min' ? 'minutes' : m.unit === 'dur' ? 'time' : m.unit === 's' ? 'seconds' : m.unit === 'px' ? 'pixels' : m.unit === '%' ? '%' : m.noun ? `number of ${plural(m.noun, 2)}` : '');
let infoCard = null;
function closeInfo() { if (infoCard) { infoCard.remove(); infoCard = null; } }
document.addEventListener('click', (e) => { if (infoCard && !infoCard.contains(e.target) && !e.target.closest('.info-btn')) closeInfo(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeInfo(); });
addEventListener('scroll', closeInfo, true);
function info(name, text, unit = '', only = null) {
  const btn = el('button', { class: 'info-btn', type: 'button', 'aria-label': `What “${name}” means` }, 'i');
  btn.onclick = (e) => {
    e.stopPropagation();
    const again = infoCard?.dataset.for === name;
    closeInfo();
    if (again) return;
    infoCard = el('div', { class: 'info-card', role: 'dialog', 'data-for': name },
      el('b', {}, name), unit ? el('div', { class: 'small muted' }, `In ${unit}`) : null,
      el('p', {}, text),
      only ? el('div', { class: 'small muted' }, only === 'card' ? 'One column only (the card shows which passage is being read).' : 'Two columns only (from what was on screen).') : null);
    document.body.append(infoCard);
    const r = btn.getBoundingClientRect(), w = infoCard.offsetWidth;
    infoCard.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
    infoCard.style.top = `${r.bottom + 8 + scrollY}px`;
  };
  return el('span', { class: 'col-h' }, el('span', {}, name), btn);
}

// ------------------------------------------------------------------ Data
async function renderData(alive) {
  await loadBase();
  const rows = await D.compare(params);
  const status = el('span', { class: 'small muted' });
  const all = el('button', { class: 'btn primary', onclick: async () => {
    all.disabled = true;
    try { await D.exportFile('bundle', params, { onProgress: (m) => { status.textContent = m; } }); status.textContent = 'Done.'; }
    catch (x) { toast(x.message, 8000); status.textContent = ''; }
    all.disabled = false;
  } }, 'Download everything (.zip)');
  // one paper at a time, or all of them
  const ids = [...new Set(rows.map((x) => x.paper_id))];
  const pick = el('select', { 'aria-label': 'Paper', class: 'side-pick' }, el('option', { value: '' }, 'All papers'),
    ids.map((id) => el('option', { value: id }, `${paperTitle(id).slice(0, 50)} (${id})`)));
  const tbody = el('tbody');
  const PICKED = { A: 'picked by participant', B: 'picked by admin' };
  const STEP = Object.fromEntries(STEPS);
  const shown = MEASURES;
  const firstOf = new Set(shown.filter((m, i) => i === 0 || shown[i - 1].group !== m.group).map((m) => m.key));
  const quiet = (s) => /^(–|0( \S+)?)$/.test(String(s));        // nothing to see: a dash or a zero
  // one row per participant x paper: who and which paper in the first column (it stays in view), then the measures
  const fill = () => tbody.replaceChildren(...rows.filter((x) => !pick.value || x.paper_id === pick.value).map((x) => {
    const idle = !x.sittings;
    return el('tr', { class: `click${idle ? ' idle' : ''}`, onclick: () => { location.hash = `#p/${x.code}/analysis/${encodeURIComponent(x.paper_id)}`; } },
      el('th', { scope: 'row', class: 'who' },
        el('div', { class: 'who-top' }, el('b', {}, x.code), el('span', { class: `step s-${x.status}` }, STEP[x.status] || x.status)),
        el('div', { class: 'who-paper', title: `${paperTitle(x.paper_id)} (${x.paper_id})` }, paperTitle(x.paper_id)),
        el('div', { class: 'who-meta' }, [PICKED[x.condition], LAYOUT_SHORT[x.layout]].filter(Boolean).join(' · '))),
      shown.map((m) => { const v = fmtCell(m, x); return el('td', { class: `num${firstOf.has(m.key) ? ' g-start' : ''}${quiet(v) ? ' quiet' : ''}` }, v); }));
  }));
  pick.onchange = fill;
  fill();
  // two header rows: the group of each measure, then the measure with an (i) for what it means
  const bands = [];
  for (const m of shown) { const last = bands[bands.length - 1]; if (last && last.g === m.group) last.n += 1; else bands.push({ g: m.group, n: 1 }); }
  const head = el('thead', {},
    el('tr', { class: 'bands' },
      el('th', { rowspan: 2, class: 'who' }, info('Reading', 'One row per participant and paper: the participant, the paper’s step, the paper, and who picked it. Click a row to open its analysis.')),
      bands.map((x) => el('th', { colspan: x.n, class: `band g-${x.g} g-start` }, el('span', {}, GROUPS[x.g].title)))),
    el('tr', {}, shown.map((m) => el('th', { class: `num${firstOf.has(m.key) ? ' g-start' : ''}` }, info(m.name, m.explain(params), unitOf(m), m.only)))));
  const node = el('div', { class: 'stack' }, h2('Data'),
    card(h3('Download'),
      note('One folder per participant: their answers, a summary, and for each paper its measures, the order the sections were read in, the jumps, sittings, figures and a timeline of each sitting (CSV). The raw tables are included for your own analysis. One reading of one paper can also be downloaded on its Analysis page.'),
      el('div', { class: 'row' }, all, status)),
    card(el('div', { class: 'row' }, h3('Everyone, side by side'), el('span', { class: 'spacer' }), rows.length ? pick : null,
      el('button', { class: 'btn small', onclick: () => D.exportFile('measures', params, { paper: pick.value || null }).catch((x) => toast(x.message)) }, 'Download as CSV')),
      rows.length ? el('div', { class: 'side-wrap' }, el('table', { class: 'side' }, head, tbody)) : note('No papers assigned yet.'),
      note('Click ⓘ beside a measure for what it means and how it is counted. A dash: that measure does not apply to that reading. Click a row to open that analysis.')));
  mount(alive, node);
}

// ------------------------------------------------------------------ start
await loadBase();
go();
connect();
