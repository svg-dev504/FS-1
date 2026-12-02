// The focused reader.
//
// Reading phase: one block (paragraph, figure, table, ...) is in focus and the
// rest are blurred, so every move is an explicit, logged event. Native scrolling
// is off; the wheel, keys, touch swipes, clicks, the section list, search and
// in-text references move the focus. Tall blocks scroll inside before the
// focus moves on.
// Annotation phase: blur off, free scrolling (the block at the reading line is
// still logged as the focus), and tools to mark text, whole blocks or regions
// of a figure/table with a label.

import { CONFIG, q, requireRole, rpc, sb } from './sb.js';
import { el, esc, toast } from './ui.js';
import { Logger } from './logger.js';
import { loadPaper, withAssets } from './paper.js';

const paperId = new URLSearchParams(location.search).get('paper') || '';
const $ = (id) => document.getElementById(id);
const doc = $('doc');

let P, cfg, phase, logger, sessionId;
let blocks = [];            // [{id, type, section, el, index}]
let byId = {};
let focus = -1;
let history = [];           // focus indices to return to with Alt+Left
let labels = [];
let annotations = [];
let textScale = 1;
let annotating = false;
let free = false;

// ------------------------------------------------------------------ start
const me = await requireRole('any');
const preview = me.role === 'admin';      // researchers can look at a paper without being logged
cfg = CONFIG.reader;
try {
  P = await loadPaper(paperId, { assets: true });
  if (preview) {
    phase = 'reading';
    const row = await q(sb.from('papers').select('title').eq('id', paperId));
    if (row.length) P.title = row[0].title;
  } else {
    phase = me.profile.phase;
    const mine = (await rpc('my_papers')).find((a) => a.paper_id === paperId);
    if (!mine) throw new Error('This paper is not assigned to you');
    P.assignment = mine;
    P.title = mine.title;
    P.resume_block = mine.last_block;
  }
} catch (x) {
  $('title').textContent = 'This paper could not be opened';
  doc.append(el('div', { class: 'col' }, el('p', { class: 'card' }, `${x.message.replace(/\.$/, '')}. Please go back to your papers, or tell the researcher.`)));
  throw x;
}
document.title = `${P.title} · Reader`;
$('title').textContent = P.title;
annotating = !preview && (phase === 'annotation' || !!cfg.annotate_in_reading);
free = phase === 'annotation';
document.body.classList.toggle('free', free);
document.body.classList.toggle('annotating', annotating);
document.body.classList.toggle('hide-headings', !cfg.headings_visible);
document.body.classList.toggle('no-ref-links', !cfg.ref_links);
document.body.style.setProperty('--blur', `${cfg.blur_px}px`);
try { textScale = Math.min(1.8, Math.max(0.7, parseFloat(localStorage.getItem('textScale')) || 1)); } catch (_) {}
document.body.style.setProperty('--text-scale', textScale);
if (phase !== 'reading') { const ph = $('phase'); ph.hidden = false; ph.textContent = phase === 'annotation' ? 'Marking difficulties' : phase; ph.classList.add(phase); }
if (annotating) $('btn-marks').hidden = false;


// ------------------------------------------------------------------ render
function render() {
  const col = el('div', { class: 'col' });
  col.append(el('h1', { class: 'doc-title' }, P.title));
  const secById = Object.fromEntries(P.sections.map((s) => [s.id, s]));
  const shown = new Set();
  const headingChain = (sid) => { const out = []; let s = secById[sid]; while (s) { out.unshift(s); s = secById[s.parent]; } return out; };
  P.blocks.forEach((b, i) => {
    for (const s of headingChain(b.section)) {
      if (shown.has(s.id)) continue;
      shown.add(s.id);
      const h = el('div', { class: `sec-h l${Math.min(4, s.level)}`, 'data-section': s.id }, s.title);
      h.addEventListener('click', () => { if (!free) setFocus(i, 'click_heading'); });
      col.append(h);
    }
    const html = withAssets(b.html, P);
    const node = el('div', { class: 'blk', 'data-id': b.id, 'data-type': b.type, html });
    node.querySelectorAll('.ltx_tabular').forEach((t) => {
      if (!t.parentElement.classList.contains('table-scroll')) { const w = el('div', { class: 'table-scroll' }); t.replaceWith(w); w.append(t); }
    });
    if (['figure', 'table', 'algorithm'].includes(b.type)) {
      node.append(el('button', { class: 'btn small enlarge', title: 'Enlarge (Enter)', onclick: (e) => { e.stopPropagation(); openViewer(i, 'button'); } }, '⤢ Enlarge'));
    }
    node.addEventListener('click', (e) => onBlockClick(e, i), true);
    col.append(node);
    blocks.push({ ...b, el: node, index: i });
    byId[b.id] = blocks[i];
  });
  doc.append(col);
  buildOutline();
}

function onBlockClick(e, i) {
  if (free) {
    const a = e.target.closest('a[data-target]');
    if (a) { e.preventDefault(); followRef(a, i); }
    return;
  }
  if (i !== focus) {
    e.preventDefault(); e.stopPropagation();
    setFocus(i, 'click');
    return;
  }
  const a = e.target.closest('a[data-target]');
  if (a) { e.preventDefault(); e.stopPropagation(); followRef(a, i); return; }
  if (e.target.tagName === 'IMG' && ['figure', 'table'].includes(blocks[i].type) && !document.body.classList.contains('drawing')) {
    openViewer(i, 'click');
  }
}

function followRef(a, i) {
  const target = byId[a.dataset.target];
  logger.log('ref_click', blocks[i].id, { kind: a.dataset.kind, target: a.dataset.target, text: a.textContent.trim().slice(0, 60) });
  if (!cfg.ref_links || !target) return;
  if (free) { target.el.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
  setFocus(target.index, 'ref');
}

// ------------------------------------------------------------------ focus
function setFocus(i, method, { instant = false } = {}) {
  i = Math.max(0, Math.min(blocks.length - 1, i));
  if (i === focus && !['start', 'restore'].includes(method)) return;
  const from = focus;
  if (from >= 0 && ['ref', 'outline', 'search', 'click', 'click_heading', 'key_home', 'key_end'].includes(method) && Math.abs(i - from) > 1) {
    history.push(from); if (history.length > 50) history.shift();
  }
  if (from >= 0) blocks[from].el.classList.remove('focus');
  focus = i;
  const b = blocks[i];
  b.el.classList.add('focus');
  innerScroll = 0;
  const distance = from < 0 ? 0 : i - from;
  logger.log('focus', b.id, { from: from >= 0 ? blocks[from].id : null, method, distance,
    dir: distance > 0 ? 'forward' : distance < 0 ? 'backward' : 'none', type: b.type, index: i });
  $('progress').style.width = `${((i + 1) / blocks.length) * 100}%`;
  markOutline(b.section);
  if (!free) placeFocus(instant ? 'auto' : 'smooth');
}

function placeFocus(behavior = 'smooth') {
  if (focus < 0) return;
  const b = blocks[focus].el;
  const view = doc.clientHeight;
  const top = b.offsetTop;
  const h = b.offsetHeight;
  const y = h < view * 0.8 ? top - (view - h) * 0.4 : top - 24;
  doc.scrollTo({ top: Math.max(0, y), behavior });
}

let innerScroll = 0;
function step(dir, method) {
  if (free || focus < 0) return;
  // A tall block scrolls inside first.
  const b = blocks[focus].el;
  const view = doc.clientHeight;
  if (b.offsetHeight > view * 0.8) {
    const bottom = b.offsetTop + b.offsetHeight - doc.scrollTop;
    const topEdge = b.offsetTop - doc.scrollTop;
    const amount = Math.round(view * 0.55);
    if (dir > 0 && bottom > view - 24) { scrollInner(Math.min(amount, bottom - view + 40)); return; }
    if (dir < 0 && topEdge < 24) { scrollInner(-Math.min(amount, 24 - topEdge + 16)); return; }
  }
  setFocus(focus + dir, method);
}

function scrollInner(dy) {
  doc.scrollBy({ top: dy, behavior: 'smooth' });
  innerScroll += dy;
  scrollAcc.inner += Math.abs(dy);
}

// ------------------------------------------------------------------ input: wheel, keys, touch
const scrollAcc = { dy: 0, inner: 0, n: 0 };
setInterval(() => {
  if (scrollAcc.n || scrollAcc.inner) {
    logger.log('scroll', blocks[focus]?.id, { dy: Math.round(scrollAcc.dy), inner: Math.round(scrollAcc.inner), n: scrollAcc.n });
    scrollAcc.dy = 0; scrollAcc.inner = 0; scrollAcc.n = 0;
  }
}, 1000);

let wheelSum = 0, wheelLockUntil = 0, lastWheel = 0;
window.addEventListener('wheel', (e) => {
  activity();
  if (!$('viewer').hidden) return;              // the viewer handles its own wheel
  if (e.target.closest('.drawer, .search-box, .modal')) return;
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * doc.clientHeight : e.deltaY;
  if (e.ctrlKey) { e.preventDefault(); zoomText(dy < 0 ? 1 : -1, 'ctrl_wheel'); return; }
  scrollAcc.n += 1;
  if (free) return;                              // free mode counts distance from scroll events
  scrollAcc.dy += dy;
  if (blocks[focus]?.type === 'references' && blocks[focus].el.matches(':hover')) return; // inner list scrolls natively
  e.preventDefault();
  const now = performance.now();
  if (now - lastWheel > 180) wheelSum = 0;
  lastWheel = now;
  if (now < wheelLockUntil) return;
  wheelSum += dy;
  if (Math.abs(wheelSum) >= 60) {
    step(Math.sign(wheelSum), 'wheel');
    wheelSum = 0;
    wheelLockUntil = now + 320;
  }
}, { passive: false });

window.addEventListener('keydown', (e) => {
  activity();
  if (!$('viewer').hidden) { viewerKey(e); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); openSearch(); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); zoomText(1, 'ctrl_key'); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '-') { e.preventDefault(); zoomText(-1, 'ctrl_key'); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '0') { e.preventDefault(); zoomText(0, 'ctrl_key'); return; }
  if (e.key === 'Escape') { closeAll(); return; }
  if (e.target.closest?.('input, textarea, select, .modal')) return;
  if (free) return;
  const k = e.key;
  if (k === 'ArrowDown' || k === 'PageDown' || k === 'j' || (k === ' ' && !e.shiftKey)) { e.preventDefault(); step(1, 'key'); }
  else if (k === 'ArrowUp' || k === 'PageUp' || k === 'k' || (k === ' ' && e.shiftKey)) { e.preventDefault(); step(-1, 'key'); }
  else if (k === 'Home') { e.preventDefault(); setFocus(0, 'key_home'); }
  else if (k === 'End') { e.preventDefault(); setFocus(blocks.length - 1, 'key_end'); }
  else if (k === 'ArrowLeft' && e.altKey && cfg.back_key) { e.preventDefault(); if (history.length) setFocus(history.pop(), 'back'); }
  else if (k === 'Enter' && ['figure', 'table', 'algorithm'].includes(blocks[focus].type)) { e.preventDefault(); openViewer(focus, 'key'); }
  else if (k === 'o' || k === 'O') toggleOutline();
});

let touchY = null, touchT = 0;
doc.addEventListener('touchstart', (e) => { activity(); if (e.touches.length === 1) { touchY = e.touches[0].clientY; touchT = Date.now(); } }, { passive: true });
doc.addEventListener('touchmove', (e) => { if (!free && e.touches.length === 1) e.preventDefault(); }, { passive: false });
doc.addEventListener('touchend', (e) => {
  if (touchY === null || free) return;
  const dy = touchY - e.changedTouches[0].clientY;
  touchY = null;
  if (Math.abs(dy) > 40 && Date.now() - touchT < 800) { scrollAcc.dy += dy; scrollAcc.n += 1; step(Math.sign(dy), 'touch'); }
});

// Free mode (annotation phase): the block crossing the reading line is the focus.
let freeTimer = null, lastScrollTop = 0;
doc.addEventListener('scroll', () => {
  if (!free) return;
  scrollAcc.dy += doc.scrollTop - lastScrollTop; lastScrollTop = doc.scrollTop;
  clearTimeout(freeTimer);
  freeTimer = setTimeout(() => {
    const line = doc.scrollTop + doc.clientHeight * 0.35;
    let best = focus;
    for (const b of blocks) { if (b.el.offsetTop <= line) best = b.index; else break; }
    if (best !== focus) setFocus(best, 'scroll');
  }, 250);
}, { passive: true });

// ------------------------------------------------------------------ text zoom
function zoomText(dir, method) {
  const from = textScale;
  textScale = dir === 0 ? 1 : Math.round(Math.min(1.8, Math.max(0.7, textScale + dir * 0.1)) * 100) / 100;
  if (textScale === from) return;
  document.body.style.setProperty('--text-scale', textScale);
  try { localStorage.setItem('textScale', textScale); } catch (_) {}
  logger.log('zoom', blocks[focus]?.id, { target: 'text', from, to: textScale, method });
  if (!free) placeFocus('auto');
}
$('zoom-in').onclick = () => zoomText(1, 'button');
$('zoom-out').onclick = () => zoomText(-1, 'button');

// ------------------------------------------------------------------ activity, idle, visibility
let lastInput = Date.now(), idle = false;
function activity() {
  lastInput = Date.now();
  if (idle) { idle = false; logger?.log('idle_end', blocks[focus]?.id, { idle_ms: Date.now() - idleSince }); }
}
let idleSince = 0;
['mousemove', 'mousedown', 'pointerdown'].forEach((t) => window.addEventListener(t, throttle(activity, 1000), { passive: true }));
setInterval(() => {
  if (!logger || idle || document.hidden) return;
  if (Date.now() - lastInput > cfg.idle_seconds * 1000) {
    idle = true; idleSince = lastInput;
    logger.log('idle_start', blocks[focus]?.id, { after_ms: Date.now() - lastInput });
  }
}, 1000);
setInterval(() => { if (logger && !document.hidden) logger.log('heartbeat', blocks[focus]?.id, { idle }); }, cfg.heartbeat_seconds * 1000);
document.addEventListener('visibilitychange', () => {
  logger?.log('visibility', blocks[focus]?.id, { state: document.hidden ? 'hidden' : 'visible' });
  if (document.hidden) logger?.flush(); else activity();
});
window.addEventListener('blur', () => logger?.log('window', blocks[focus]?.id, { state: 'blur' }));
window.addEventListener('focus', () => logger?.log('window', blocks[focus]?.id, { state: 'focus' }));
window.addEventListener('resize', debounce(() => {
  logger?.log('resize', blocks[focus]?.id, { w: innerWidth, h: innerHeight, dpr: devicePixelRatio });
  if (!free) placeFocus('auto');
  if (annotating) drawRegions();
}, 400));
window.addEventListener('pagehide', () => {
  if (!logger) return;
  logger.log('session_end', blocks[focus]?.id, { reason: 'pagehide' });
  logger.close();
});
document.addEventListener('selectionchange', debounce(() => {
  const s = getSelection();
  if (!s || s.isCollapsed) { $('mark-pop').hidden = true; return; }
  const blk = s.anchorNode && s.anchorNode.parentElement?.closest('.blk');
  if (!blk) return;
  logger?.log('selection', blk.dataset.id, { len: s.toString().length });
  if (annotating) showMarkPop(s, blk);
}, 350));
document.addEventListener('copy', () => { const s = getSelection(); logger?.log('copy', blocks[focus]?.id, { len: s ? s.toString().length : 0 }); });
document.addEventListener('click', (e) => { const a = e.target.closest('a[href^="http"]'); if (a) logger?.log('link_out', blocks[focus]?.id, { href: a.href.slice(0, 300) }); });

// ------------------------------------------------------------------ session
async function startSession() {
  const r = await rpc('start_session', { pid: paperId, client: {
    w: innerWidth, h: innerHeight, dpr: devicePixelRatio, ua: navigator.userAgent.slice(0, 300),
    touch: 'ontouchstart' in window, reader: cfg } });
  sessionId = r.session_id;
  phase = r.phase;
  logger = new Logger(sessionId, { onStatus: connectionStatus });
  logger.log('session_start', null, { phase, w: innerWidth, h: innerHeight, dpr: devicePixelRatio, text_scale: textScale, reader: cfg });
  // The researcher moves participants between phases from the dashboard.
  sb.channel(`phase-${me.id}`).on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'participants', filter: `user_id=eq.${me.id}` },
    (payload) => { if (payload.new.phase && payload.new.phase !== phase) onPhase(payload.new.phase); }).subscribe();
}

function connectionStatus(ok, message, pending) {
  let bar = $('conn-warn');
  if (ok) { bar?.remove(); return; }
  if (!bar) { bar = el('div', { id: 'conn-warn', class: 'help', style: { background: 'var(--bad)', top: '62px', bottom: 'auto' } }); document.body.append(bar); }
  bar.textContent = `Connection problem (${message}) Keep this page open: ${pending} actions will be saved when the connection returns.`;
}

let phaseShown = false;
function onPhase(newPhase) {
  if (phaseShown) return;
  phaseShown = true;
  logger.log('session_end', blocks[focus]?.id, { reason: 'phase_change' });
  logger.flush();
  modal(el('div', { class: 'stack' }, el('h2', {}, 'The study is moving to the next step'),
    el('p', {}, newPhase === 'annotation' ? 'Next, you will go back through the paper and mark what you found difficult.' : 'Thank you for reading.'),
    el('button', { class: 'btn primary', onclick: () => { if (newPhase === 'annotation') location.reload(); else location.href = 'home.html'; } }, 'Continue')), { dismissable: false });
}

async function askFamiliarity() {
  const scale = (name, low, high) => el('div', { class: 'scale' }, [1, 2, 3, 4, 5].map((v) =>
    el('label', {}, el('input', { type: 'radio', name, value: v }), v === 1 ? `1 · ${low}` : v === 5 ? `5 · ${high}` : String(v))));
  return new Promise((resolve) => {
    const err = el('p', { class: 'error small', hidden: true }, 'Please answer both questions.');
    const form = el('form', { class: 'stack' },
      el('h2', {}, 'Before you start'),
      el('div', {}, el('p', { style: 'margin:0 0 6px' }, 'How familiar are you with this paper?'), scale('paper', 'Never seen it', 'Know it well')),
      el('div', {}, el('p', { style: 'margin:0 0 6px' }, 'How familiar are you with its topic?'), scale('topic', 'New to me', 'My own area')),
      err, el('button', { class: 'btn primary', type: 'submit' }, 'Start reading'));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      if (!fd.get('paper') || !fd.get('topic')) { err.hidden = false; return; }
      const body = { paper: +fd.get('paper'), topic: +fd.get('topic') };
      try { await rpc('set_familiarity', { pid: paperId, paper_level: body.paper, topic_level: body.topic }); }
      catch (x) { err.textContent = x.message; err.hidden = false; return; }
      closeModal();
      resolve(body);
    });
    modal(form, { dismissable: false });
  });
}

// ------------------------------------------------------------------ outline
function buildOutline() {
  const nav = $('outline-list');
  P.sections.forEach((s) => {
    if (!s.first_block || !byId[s.first_block]) return;
    const a = el('a', { href: '#', class: `l${Math.min(4, s.level)}`, 'data-section': s.id }, s.title);
    a.addEventListener('click', (e) => {
      e.preventDefault();
      logger.log('outline_close', blocks[focus]?.id, { via: 'jump', section: s.id });
      $('outline').hidden = true;
      if (free) { byId[s.first_block].el.scrollIntoView({ block: 'start' }); return; }
      setFocus(byId[s.first_block].index, 'outline');
    });
    nav.append(a);
  });
}
function markOutline(sectionId) {
  const secById = Object.fromEntries(P.sections.map((s) => [s.id, s]));
  const chain = new Set(); let s = secById[sectionId]; while (s) { chain.add(s.id); s = secById[s.parent]; }
  $('outline-list').querySelectorAll('a').forEach((a) => a.classList.toggle('current', a.dataset.section === sectionId));
}
function toggleOutline() {
  const o = $('outline');
  o.hidden = !o.hidden;
  logger.log(o.hidden ? 'outline_close' : 'outline_open', blocks[focus]?.id, {});
}
$('btn-outline').onclick = toggleOutline;

// ------------------------------------------------------------------ search
let searchIndex = null, searchSel = 0;
function openSearch() {
  $('search').hidden = false;
  $('search-q').focus(); $('search-q').select();
  logger.log('search_open', blocks[focus]?.id, {});
  if (!searchIndex) searchIndex = blocks.map((b) => b.el.textContent.replace(/\s+/g, ' '));
}
$('btn-search').onclick = openSearch;
const logQuery = debounce((q, n) => logger.log('search_query', blocks[focus]?.id, { q: q.slice(0, 100), n }), 700);
$('search-q').addEventListener('input', () => {
  const q = $('search-q').value.trim();
  const out = $('search-results');
  out.replaceChildren();
  searchSel = 0;
  if (q.length < 2) return;
  const ql = q.toLowerCase();
  const hits = [];
  searchIndex.forEach((t, i) => { const j = t.toLowerCase().indexOf(ql); if (j >= 0) hits.push([i, j, t]); });
  logQuery(q, hits.length);
  if (!hits.length) { out.append(el('p', { class: 'muted small' }, 'No matches.')); return; }
  hits.slice(0, 60).forEach(([i, j, t], n) => {
    const sec = P.sections.find((s) => s.id === blocks[i].section);
    const snip = esc(t.slice(Math.max(0, j - 60), j)) + '<mark>' + esc(t.slice(j, j + q.length)) + '</mark>' + esc(t.slice(j + q.length, j + q.length + 80));
    const r = el('div', { class: 'res' + (n === 0 ? ' sel' : ''), 'data-i': i }, el('div', { class: 'small muted' }, (sec ? sec.title : '') + (blocks[i].label ? ' · ' + blocks[i].label : '')), el('div', { html: '…' + snip + '…' }));
    r.onclick = () => jumpSearch(i, q);
    out.append(r);
  });
});
$('search-q').addEventListener('keydown', (e) => {
  const rs = [...$('search-results').querySelectorAll('.res')];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); if (!rs.length) return;
    rs[searchSel]?.classList.remove('sel');
    searchSel = (searchSel + (e.key === 'ArrowDown' ? 1 : -1) + rs.length) % rs.length;
    rs[searchSel].classList.add('sel'); rs[searchSel].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && rs[searchSel]) { e.preventDefault(); jumpSearch(+rs[searchSel].dataset.i, $('search-q').value.trim()); }
});
function jumpSearch(i, q) {
  logger.log('search_close', blocks[focus]?.id, { via: 'jump', q: q.slice(0, 100), target: blocks[i].id });
  $('search').hidden = true;
  if (free) { blocks[i].el.scrollIntoView({ block: 'center' }); return; }
  setFocus(i, 'search');
}

// ------------------------------------------------------------------ figure viewer
let V = null;
function openViewer(i, via) {
  const b = blocks[i];
  const content = $('v-content');
  content.replaceChildren();
  const clone = b.el.cloneNode(true);
  clone.querySelectorAll('.enlarge, .mark-tools, .ann-chips, .ann-region').forEach((n) => n.remove());
  clone.classList.remove('blk', 'focus');
  // A fixed frame width; the figure fills it and zooming does the rest (an SVG's own
  // size can be thousands of points wide).
  clone.style.cssText = 'font-size:1rem;width:min(1100px, 92vw)';
  content.append(clone);
  $('viewer-label').textContent = b.label || b.type;
  $('viewer').hidden = false;
  V = { i, block: b.id, scale: 1, x: 0, y: 0, opened: Date.now(), maxScale: 1, zoomFrom: null, zoomTimer: null, pan: { dx: 0, dy: 0 } };
  logger.log('figure_open', b.id, { via, type: b.type });
  requestAnimationFrame(() => fitViewer(false));
}
function applyViewer() {
  $('v-content').style.transform = `translate(${V.x}px, ${V.y}px) scale(${V.scale})`;
  $('v-scale').textContent = `${Math.round(V.scale * 100)}%`;
}
function fitViewer(logIt = true) {
  const stage = $('v-stage'), c = $('v-content');
  const s = Math.min(stage.clientWidth / c.offsetWidth, stage.clientHeight / c.offsetHeight, 3) * 0.96;
  const to = Math.max(0.2, s);
  if (logIt) zoomEvent(V.scale, to, 'fit', true);
  V.scale = to;
  if (!logIt) V.base = to;
  V.x = (stage.clientWidth - c.offsetWidth * V.scale) / 2;
  V.y = Math.max(8, (stage.clientHeight - c.offsetHeight * V.scale) / 2);
  applyViewer();
}
// Continuous zoom gestures are logged as one operation (from -> to) after a pause.
function zoomEvent(from, to, method, immediate = false) {
  if (immediate) { logger.log('zoom', V.block, { target: 'figure', from: +(from / V.base).toFixed(3), to: +(to / V.base).toFixed(3), method }); return; }
  if (V.zoomFrom === null) V.zoomFrom = from;
  clearTimeout(V.zoomTimer);
  V.zoomTimer = setTimeout(() => {
    if (V && V.zoomFrom !== null && Math.abs(V.zoomFrom - V.scale) > 1e-3) logger.log('zoom', V.block, { target: 'figure', from: +(V.zoomFrom / V.base).toFixed(3), to: +(V.scale / V.base).toFixed(3), method });
    if (V) V.zoomFrom = null;
  }, 450);
}
function zoomAt(factor, cx, cy, method) {
  const to = Math.min(12, Math.max(0.1, V.scale * factor));
  zoomEvent(V.scale, to, method);
  V.x = cx - (cx - V.x) * (to / V.scale);
  V.y = cy - (cy - V.y) * (to / V.scale);
  V.scale = to; V.maxScale = Math.max(V.maxScale, to / V.base);
  applyViewer();
}
$('v-stage').addEventListener('wheel', (e) => {
  e.preventDefault(); activity();
  const r = $('v-stage').getBoundingClientRect();
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)), e.clientX - r.left, e.clientY - r.top, e.ctrlKey ? 'pinch' : 'wheel');
}, { passive: false });
$('v-stage').addEventListener('dblclick', (e) => {
  const r = $('v-stage').getBoundingClientRect();
  zoomAt(2, e.clientX - r.left, e.clientY - r.top, 'dblclick');
});
const center = () => { const s = $('v-stage'); return [s.clientWidth / 2, s.clientHeight / 2]; };
$('v-in').onclick = () => zoomAt(1.25, ...center(), 'button');
$('v-out').onclick = () => zoomAt(0.8, ...center(), 'button');
$('v-fit').onclick = () => fitViewer(true);
$('v-close').onclick = () => closeViewer('button');
let drag = null;
$('v-stage').addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY }; $('v-stage').classList.add('dragging'); $('v-stage').setPointerCapture(e.pointerId); });
$('v-stage').addEventListener('pointermove', (e) => {
  if (!drag) return;
  V.x += e.clientX - drag.x; V.y += e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY; applyViewer();
});
$('v-stage').addEventListener('pointerup', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (Math.hypot(dx, dy) > 4) logger.log('pan', V.block, { dx: Math.round(dx), dy: Math.round(dy), scale: +(V.scale / V.base).toFixed(3) });
  drag = null; $('v-stage').classList.remove('dragging');
});
function viewerKey(e) {
  if (e.key === 'Escape') closeViewer('escape');
  else if (e.key === '+' || e.key === '=') zoomAt(1.25, ...center(), 'key');
  else if (e.key === '-') zoomAt(0.8, ...center(), 'key');
  else if (e.key === '0') fitViewer(true);
}
function closeViewer(via) {
  if (!V) return;
  clearTimeout(V.zoomTimer);
  if (V.zoomFrom !== null && Math.abs(V.zoomFrom - V.scale) > 1e-3) logger.log('zoom', V.block, { target: 'figure', from: +(V.zoomFrom / V.base).toFixed(3), to: +(V.scale / V.base).toFixed(3), method: 'wheel' });
  logger.log('figure_close', V.block, { via, ms: Date.now() - V.opened, max_scale: +V.maxScale.toFixed(2) });
  V = null;
  $('viewer').hidden = true;
}

// ------------------------------------------------------------------ finish
$('btn-finish').onclick = () => {
  const box = el('div', { class: 'stack' },
    el('h2', {}, 'Finish this paper?'),
    el('p', {}, phase === 'annotation' ? 'You can come back and change your marks later.' : 'Choose this when you have read the paper as far as you would normally read it. You can still open it again later.'),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', onclick: async () => {
        logger.log('paper_finish', blocks[focus]?.id, { phase, at_index: focus });
        if (phase === 'reading') await rpc('finish_paper', { pid: paperId });
        logger.log('session_end', blocks[focus]?.id, { reason: 'finish' });
        await logger.flush();
        location.href = 'home.html';
      } }, 'Yes, finish'),
      el('button', { class: 'btn', onclick: closeModal }, 'Keep reading')));
  modal(box);
};

// ------------------------------------------------------------------ annotations
async function loadAnnotations() {
  labels = await q(sb.from('labels').select('*').eq('active', true).order('sort'));
  annotations = await q(sb.from('annotations').select('*').eq('paper_id', paperId).is('deleted_at', null).order('created_at'));
  blocks.forEach((b) => {
    const tools = el('div', { class: 'mark-tools' },
      el('button', { class: 'btn small', title: 'Mark this whole block', onclick: (e) => { e.stopPropagation(); annotateDialog({ block_id: b.id, kind: 'block' }); } }, '✎ Mark'));
    if (['figure', 'table', 'algorithm'].includes(b.type) && mediaOf(b).length) {
      tools.append(el('button', { class: 'btn small', title: 'Draw a box around part of it', onclick: (e) => { e.stopPropagation(); startRegion(b); } }, '▭ Mark a part'));
    }
    b.el.append(tools);
  });
  paintAnnotations();
}
function labelOf(a) { return labels.find((l) => l.id === a.label_id); }
function colorOf(a) { return labelOf(a)?.color || '#555'; }
function nameOf(a) { return a.custom_label ? (labelOf(a) ? `${labelOf(a).name} · ${a.custom_label}` : a.custom_label) : (labelOf(a)?.name || 'Mark'); }

function mediaOf(b) {
  return [...b.el.querySelectorAll('img, svg, .ltx_tabular, table:not(.ltx_equation):not(.ltx_equationgroup)')].filter((m) => !m.closest('.mark-tools') && !m.parentElement.closest('.ltx_tabular'));
}

function textOffsets(blkEl, range) {
  const pre = document.createRange();
  pre.selectNodeContents(blkEl);
  pre.setEnd(range.startContainer, range.startOffset);
  const start = pre.toString().length;
  return [start, start + range.toString().length];
}

function showMarkPop(sel, blk) {
  if (!blk.classList.contains('focus') && !free) return;
  const r = sel.getRangeAt(0).getBoundingClientRect();
  const pop = $('mark-pop');
  pop.style.left = `${Math.min(innerWidth - 160, Math.max(8, r.left + r.width / 2 - 70))}px`;
  pop.style.top = `${Math.max(60, r.top - 44)}px`;
  pop.hidden = false;
  $('mark-sel').onclick = () => {
    const range = sel.getRangeAt(0);
    const [s0, s1] = textOffsets(blk, range);
    const quote = range.toString().trim().slice(0, 4000);
    pop.hidden = true;
    sel.removeAllRanges();
    if (s1 > s0) annotateDialog({ block_id: blk.dataset.id, kind: 'text', start_offset: s0, end_offset: s1, quote });
  };
}

function annotateDialog(draft, existing = null) {
  const b = byId[draft.block_id];
  const isVisual = ['figure', 'table', 'algorithm'].includes(b.type);
  const scope = draft.kind === 'region' || (draft.kind === 'block' && isVisual) ? 'figure' : 'text';
  const opts = labels.filter((l) => l.scope === 'any' || l.scope === scope || (existing && existing.label_id === l.id));
  const current = existing ? existing.label_id : null;
  const list = el('div', { class: 'labels' }, opts.map((l) => el('label', { style: { '--c': l.color } },
    el('input', { type: 'radio', name: 'label', value: l.id, checked: current === l.id }),
    el('span', { class: 'sw' }),
    el('span', {}, el('b', { style: 'font-weight:600' }, l.name), el('br'), el('span', { class: 'small muted' }, l.description)))));
  const own = el('input', { type: 'text', name: 'custom', placeholder: 'Or describe it in your own words', value: existing?.custom_label || '' });
  const note = el('textarea', { name: 'note', placeholder: 'Anything you want to add (optional)' }, existing?.note || '');
  const err = el('p', { class: 'error small', hidden: true });
  const what = draft.kind === 'text' ? el('div', { class: 'quote' }, draft.quote || existing?.quote || '')
    : el('p', { class: 'muted small', style: 'margin:0' }, draft.kind === 'region' ? `A part of ${b.label || 'this ' + b.type}` : `The whole ${b.label || b.type}`);
  const form = el('form', { class: 'stack' }, el('h2', {}, existing ? 'Edit mark' : 'Mark as difficult'), what,
    el('div', { class: 'small muted' }, 'What was it like? Pick the closest, or write your own.'), list, own, note, err,
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'submit' }, 'Save'),
      el('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Cancel'),
      el('span', { class: 'spacer' }),
      existing ? el('button', { class: 'btn danger', type: 'button', onclick: () => removeAnnotation(existing) }, 'Delete') : null));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const body = { label_id: fd.get('label') ? +fd.get('label') : null, custom_label: (fd.get('custom') || '').trim(), note: (fd.get('note') || '').trim() };
    if (!body.label_id && !body.custom_label) { err.textContent = 'Pick a label or describe it in your own words.'; err.hidden = false; return; }
    try {
      if (existing) {
        const a = await q(sb.from('annotations').update({ ...body, custom_label: body.custom_label || null }).eq('id', existing.id).select().single());
        Object.assign(existing, a);
        logger.log('annotation_update', a.block_id, { id: a.id, label_id: a.label_id, custom: !!a.custom_label });
      } else {
        const a = await q(sb.from('annotations').insert({ ...draft, ...body, custom_label: body.custom_label || null, paper_id: paperId, session_id: sessionId }).select().single());
        annotations.push(a);
        logger.log('annotation_create', a.block_id, { id: a.id, kind: a.kind, label_id: a.label_id, custom: !!a.custom_label });
      }
      closeModal(); paintAnnotations(); toast('Saved');
    } catch (x) { err.textContent = x.message; err.hidden = false; }
  });
  modal(form);
}

async function removeAnnotation(a) {
  await q(sb.from('annotations').update({ deleted_at: new Date().toISOString() }).eq('id', a.id));
  annotations = annotations.filter((x) => x.id !== a.id);
  logger.log('annotation_delete', a.block_id, { id: a.id });
  closeModal(); paintAnnotations();
}

function paintAnnotations() {
  // clear
  document.querySelectorAll('mark.ann').forEach((m) => m.replaceWith(...m.childNodes));
  document.querySelectorAll('.ann-chips, .ann-region').forEach((n) => n.remove());
  blocks.forEach((b) => { b.el.classList.remove('ann-block'); b.el.style.removeProperty('--c'); b.el.normalize(); });
  for (const a of annotations) {
    const b = byId[a.block_id]; if (!b) continue;
    if (a.kind === 'text') wrapRange(b.el, a.start_offset, a.end_offset, a);
    if (a.kind === 'block') { b.el.classList.add('ann-block'); b.el.style.setProperty('--c', colorOf(a)); }
    let chips = b.el.querySelector(':scope > .ann-chips');
    if (!chips) { chips = el('div', { class: 'ann-chips' }); b.el.append(chips); }
    chips.append(el('span', { class: 'ann-chip', style: { '--c': colorOf(a) }, title: a.note || '', onclick: (e) => { e.stopPropagation(); annotateDialog(a, a); } }, nameOf(a)));
  }
  drawRegions();
  renderMarksList();
}

function wrapRange(root, s0, s1, a) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.parentElement.closest('.mark-tools, .ann-chips, .enlarge') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
  let pos = 0; const parts = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const len = n.nodeValue.length;
    const a0 = Math.max(s0, pos), a1 = Math.min(s1, pos + len);
    if (a0 < a1) parts.push([n, a0 - pos, a1 - pos]);
    pos += len; if (pos >= s1) break;
  }
  for (const [n, x0, x1] of parts) {
    const r = document.createRange(); r.setStart(n, x0); r.setEnd(n, x1);
    const m = el('mark', { class: 'ann', style: { '--c': colorOf(a) }, title: nameOf(a) });
    m.addEventListener('click', (e) => { if (annotating) { e.stopPropagation(); annotateDialog(a, a); } });
    try { r.surroundContents(m); } catch (_) {}
  }
}

function drawRegions() {
  document.querySelectorAll('.ann-region').forEach((n) => n.remove());
  for (const a of annotations.filter((x) => x.kind === 'region')) {
    const b = byId[a.block_id]; const media = b && mediaOf(b)[a.region.media || 0]; if (!media) continue;
    const box = boxIn(media, b.el);
    const r = el('div', { class: 'ann-region', title: nameOf(a), style: { '--c': colorOf(a), left: `${box.x + a.region.x * box.w}px`, top: `${box.y + a.region.y * box.h}px`, width: `${a.region.w * box.w}px`, height: `${a.region.h * box.h}px` } });
    r.addEventListener('click', (e) => { e.stopPropagation(); annotateDialog(a, a); });
    b.el.append(r);
  }
}
function boxIn(node, container) {
  const a = node.getBoundingClientRect(), c = container.getBoundingClientRect();
  return { x: a.left - c.left, y: a.top - c.top, w: a.width, h: a.height };
}

function startRegion(b) {
  if (!free && b.index !== focus) setFocus(b.index, 'click');
  document.body.classList.add('drawing');
  const help = $('help'); help.textContent = 'Drag a box around the part you mean · Esc to cancel'; help.hidden = false;
  const media = mediaOf(b);
  media.forEach((m) => m.classList.add('media'));
  let startPt = null, box = null, mIndex = 0, mBox = null;
  const down = (e) => {
    const m = e.target.closest('.media'); if (!m) return;
    e.preventDefault(); e.stopPropagation();
    mIndex = media.indexOf(m); mBox = boxIn(m, b.el);
    const c = b.el.getBoundingClientRect();
    startPt = { x: e.clientX - c.left, y: e.clientY - c.top };
    box = el('div', { class: 'region-draw' }); b.el.append(box);
  };
  const move = (e) => {
    if (!startPt) return;
    const c = b.el.getBoundingClientRect();
    const x = Math.min(Math.max(e.clientX - c.left, mBox.x), mBox.x + mBox.w), y = Math.min(Math.max(e.clientY - c.top, mBox.y), mBox.y + mBox.h);
    Object.assign(box.style, { left: `${Math.min(x, startPt.x)}px`, top: `${Math.min(y, startPt.y)}px`, width: `${Math.abs(x - startPt.x)}px`, height: `${Math.abs(y - startPt.y)}px` });
  };
  const up = () => {
    if (!startPt) return;
    const L = parseFloat(box.style.left), T = parseFloat(box.style.top), W = parseFloat(box.style.width) || 0, H = parseFloat(box.style.height) || 0;
    done();
    if (W < 6 || H < 6) return;
    const region = { media: mIndex, x: (L - mBox.x) / mBox.w, y: (T - mBox.y) / mBox.h, w: W / mBox.w, h: H / mBox.h };
    annotateDialog({ block_id: b.id, kind: 'region', region });
  };
  const key = (e) => { if (e.key === 'Escape') done(); };
  function done() {
    document.body.classList.remove('drawing'); help.hidden = true;
    box?.remove(); startPt = null;
    media.forEach((m) => m.classList.remove('media'));
    b.el.removeEventListener('pointerdown', down, true); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('keydown', key);
  }
  b.el.addEventListener('pointerdown', down, true); window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('keydown', key);
}

function renderMarksList() {
  const list = $('marks-list'); list.replaceChildren();
  if (!annotations.length) { list.append(el('p', { class: 'muted small' }, 'Nothing marked yet. Select text and choose “Mark selection”, or use the ✎ Mark button on any passage or figure.')); return; }
  const sorted = [...annotations].sort((a, b) => byId[a.block_id].index - byId[b.block_id].index);
  sorted.forEach((a) => {
    const b = byId[a.block_id];
    const sec = P.sections.find((s) => s.id === b.section);
    list.append(el('div', { class: 'mark-item', style: { '--c': colorOf(a) }, onclick: () => {
      $('marks').hidden = true;
      if (free) b.el.scrollIntoView({ block: 'center', behavior: 'smooth' }); else setFocus(b.index, 'marks');
    } }, el('b', {}, nameOf(a)), el('div', { class: 'small muted' }, (sec?.title || '') + (b.label ? ' · ' + b.label : '')),
      a.quote ? el('div', { class: 'small', style: 'margin-top:4px' }, `“${a.quote.slice(0, 140)}${a.quote.length > 140 ? '…' : ''}”`) : null,
      a.note ? el('div', { class: 'small muted', style: 'margin-top:4px' }, a.note) : null));
  });
}
$('btn-marks').onclick = () => { $('marks').hidden = !$('marks').hidden; };

// ------------------------------------------------------------------ chrome
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => {
  const box = b.closest('.drawer, .overlay-top'); box.hidden = true;
  if (box.id === 'outline') logger.log('outline_close', blocks[focus]?.id, { via: 'button' });
  if (box.id === 'search') logger.log('search_close', blocks[focus]?.id, { via: 'button' });
}));
$('search').addEventListener('click', (e) => { if (e.target.id === 'search') { $('search').hidden = true; logger.log('search_close', blocks[focus]?.id, { via: 'backdrop' }); } });
function closeAll() {
  if (!$('modal').hidden && $('modal').dataset.dismissable !== 'false') closeModal();
  if (!$('search').hidden) { $('search').hidden = true; logger.log('search_close', blocks[focus]?.id, { via: 'escape' }); }
  if (!$('outline').hidden) { $('outline').hidden = true; logger.log('outline_close', blocks[focus]?.id, { via: 'escape' }); }
  $('marks').hidden = true; $('mark-pop').hidden = true;
}
function modal(content, { dismissable = true } = {}) {
  const m = $('modal');
  m.dataset.dismissable = String(dismissable);
  m.replaceChildren(el('div', { class: 'card' }, content));
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m && dismissable) closeModal(); };
}
function closeModal() { $('modal').hidden = true; $('modal').replaceChildren(); }

function showHelp() {
  const h = $('help');
  h.textContent = free
    ? 'Scroll freely. Select text and press “Mark selection”, or use ✎ Mark on any passage, figure or table.'
    : 'Mouse wheel, ↑/↓ or Space to move · click any passage to jump to it · click a figure to enlarge it';
  h.hidden = false;
  setTimeout(() => { h.hidden = true; }, 7000);
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
function throttle(fn, ms) { let last = 0; return (...a) => { const n = Date.now(); if (n - last >= ms) { last = n; fn(...a); } }; }

// ------------------------------------------------------------------ start (last, so every binding above exists)
render();

if (preview) {
  $('phase').hidden = false; $('phase').textContent = 'Preview · not logged';
  $('home').href = 'admin.html'; $('btn-finish').hidden = true;
  logger = { log() {}, flush() {}, close() {} };
} else {
  if (phase === 'reading' && P.assignment && P.assignment.familiarity_paper == null) await askFamiliarity();
  await startSession();
}
if (annotating) await loadAnnotations();
const start = P.resume_block && byId[P.resume_block] ? byId[P.resume_block].index : 0;
setFocus(start, P.resume_block ? 'restore' : 'start', { instant: true });
showHelp();
