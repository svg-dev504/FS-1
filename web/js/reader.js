// The page reader.
//
// The paper is poured into fixed-size pages, like a printed paper: the same
// page size on every screen, so "page 5" means the same thing for everyone.
// Pages turn only with Previous / Next in the top bar or ← / →, and every turn
// is logged. There is no list of sections, no search and no clickable
// references: the reader moves through the paper as through a printed one.
// Reading phase: one passage (paragraph, figure, table, ...) is in focus and
// the rest of the page is blurred, section headings included until the reader
// reaches them. The page scrolls freely and smoothly (wheel, trackpad, touch,
// scrollbar); the passage under the reading line (a little above the middle of
// the window) is the one in focus, so the highlight follows the scrolling.
// ↓ / ↑ and Space glide to the next or previous passage. Every focus change is
// logged. Clicking a figure or table in focus opens it large with zoom and pan.
// Closing asks for confirmation; opening the paper again continues on the
// same page, as a new sitting. Once the last page has been reached the reader
// may say they have finished reading, and the paper moves on to marking.
// Marking (step 2, per paper): the same pages without blur, a toolbox to mark
// text, regions of figures/tables (each with the kind of difficulty) and
// sticky notes beside passages, and a short tutorial. Nothing the reader does
// is logged while marking (only when the sitting opens and closes): only the
// marks are saved. No screenshots or recordings are made, so nothing slows the
// page down.
// The researcher can open a participant's annotated copy, read only:
// read.html?paper=…&of=P03.

import { CONFIG, currentTheme, q, requireRole, rpc, sb } from './sb.js';
import { el, toast } from './ui.js';
import { Logger } from './logger.js';
import { loadPaper, withAssets } from './paper.js';

const paperId = new URLSearchParams(location.search).get('paper') || '';
const $ = (id) => document.getElementById(id);
const doc = $('doc'), sheet = $('sheet'), pageEl = $('page'), flow = $('flow');

let P, cfg, phase, logger, sessionId;
let blocks = [];            // [{id, type, section, el, index, p0, p1}] p0..p1: pages it is on (0-based)
let heads = [];             // section headings: [{el, next, page}]
let byId = {};
let labels = [];
let annotations = [];
let annotating = false;
let focusMode = false;      // reading phase: one passage in focus, the rest of the page blurred
let focus = -1;             // index of the passage in focus
let closing = false;

// pages
let PG;                     // { w, h, m, cw, ch, gap, stride }
let nPages = 1, cur = -1;
let ranges = [];            // page -> [first block index, last block index]
let firstOn = [];           // page -> id of the block that starts on it (or runs through it)
let base = 1, zoom = 1, scale = 1;
const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const AUTO = new Set(['start', 'restore', 'layout']);
const curBlock = () => (focusMode && focus >= 0 ? blocks[focus].id : firstOn[cur]) || null;

// ------------------------------------------------------------------ start
const me = await requireRole('any');
const preview = me.role === 'admin';      // researchers can look at a paper without being logged
const params = new URLSearchParams(location.search);
const viewOf = preview ? params.get('of') : null;     // a participant's annotated copy, read only
let viewWho = null;                                   // and their user id
cfg = { page: { w: 720, h: 940, margin: 56 }, turn_ms: 520, reading_line: 0.4, blur_px: 4, ref_links: false, headings_visible: true,
  idle_seconds: 180, heartbeat_seconds: 15, max_scale: 1.15, min_scale: 0.85, ...(CONFIG.reader || {}) };
try {
  P = await loadPaper(paperId, { assets: true });
  if (preview) {                          // read.html?paper=…&mode=marking previews step 2
    phase = params.get('mode') === 'marking' || viewOf ? 'annotation' : 'reading';
    const row = await q(sb.from('papers').select('title').eq('id', paperId));
    if (row.length) P.title = row[0].title;
    if (viewOf) {
      viewWho = (await q(sb.from('participants').select('user_id').eq('code', viewOf)))[0]?.user_id;
      if (!viewWho) throw new Error(`There is no participant ${viewOf}`);
    }
  } else {
    const mine = (await rpc('my_papers')).find((a) => a.paper_id === paperId);
    if (!mine) throw new Error('This paper is not assigned to you');
    if (mine.status === 'finished') throw new Error('You have finished this paper — thank you');
    P.assignment = mine;
    P.title = mine.title;
    phase = mine.status === 'marking' ? 'annotation' : 'reading';   // the paper's step decides the mode
  }
} catch (x) {
  $('title').textContent = 'This paper could not be opened';
  flow.append(el('p', {}, `${x.message.replace(/\.$/, '')}. Please go back to your papers, or tell the researcher.`));
  throw x;
}
document.title = `${P.title} · Reader`;
$('title').textContent = P.title;
annotating = phase === 'annotation';
document.body.classList.toggle('annotating', annotating);
document.body.classList.add(annotating ? 'mode-marking' : 'mode-reading');
focusMode = !annotating;
document.body.classList.toggle('focus-mode', focusMode);
document.body.style.setProperty('--blur', `${cfg.blur_px}px`);
document.body.classList.toggle('no-ref-links', !cfg.ref_links);
{ const ph = $('phase'); ph.hidden = false; ph.textContent = annotating ? 'Step 2 · Marking difficulties' : 'Step 1 · Reading'; ph.classList.add(phase); }
$('toolbox').hidden = !annotating;
let sawEnd = !!P.assignment?.reached_end;   // reached the last page (in any sitting): finishing reading is allowed
try { zoom = ZOOMS.includes(+localStorage.getItem('pageZoom')) ? +localStorage.getItem('pageZoom') : 1; } catch (_) {}

// ------------------------------------------------------------------ render
function render() {
  flow.append(el('h1', { class: 'doc-title' }, P.title));
  const secById = Object.fromEntries(P.sections.map((s) => [s.id, s]));
  const shown = new Set();
  const headingChain = (sid) => { const out = []; let s = secById[sid]; while (s) { out.unshift(s); s = secById[s.parent]; } return out; };
  P.blocks.forEach((b, i) => {
    if (cfg.headings_visible) {
      for (const s of headingChain(b.section)) {
        if (shown.has(s.id)) continue;
        shown.add(s.id);
        const h = el('div', { class: `sec-h l${Math.min(4, s.level)}`, 'data-section': s.id }, s.title);
        flow.append(h);
        heads.push({ el: h, next: i, page: 0 });     // next: the first passage under it
      }
    }
    const node = el('div', { class: 'blk', 'data-id': b.id, 'data-type': b.type, html: withAssets(b.html, P) });
    // Every picture loads now (not lazily), so pages are measured with their real sizes.
    node.querySelectorAll('img').forEach((im) => { im.loading = 'eager'; });
    // Figures can be enlarged. Tables are read as text: shown whole, in the
    // page, shrunk to the column if they are wider (fitTables).
    if (b.type === 'figure') {
      node.append(el('button', { class: 'btn small enlarge', title: 'Enlarge', onclick: (e) => { e.stopPropagation(); openViewer(i, 'button'); } }, '⤢ Enlarge'));
    }
    node.addEventListener('click', (e) => onBlockClick(e, i), true);
    flow.append(node);
    blocks.push({ ...b, el: node, index: i, p0: 0, p1: 0 });
    byId[b.id] = blocks[i];
  });
}

function onBlockClick(e, i) {
  if (focusMode && i !== focus) { e.preventDefault(); e.stopPropagation(); return; }   // only scrolling moves the focus
  if (annotating && tool !== 'text' && !e.target.closest('.ann-region, .ann-chip, mark.ann')) { e.preventDefault(); e.stopPropagation(); return; }   // the region and note tools handle clicks; a click on a mark opens it
  const a = e.target.closest('a[data-target]');
  if (a) { e.preventDefault(); e.stopPropagation(); followRef(a, i); return; }
  if (e.target.tagName === 'IMG' && blocks[i].type === 'figure' && !document.body.classList.contains('drawing')) {
    openViewer(i, 'click');
  }
}

function followRef(a, i) {
  const target = byId[a.dataset.target];
  logger.log('ref_click', blocks[i].id, { kind: a.dataset.kind, target: a.dataset.target, text: a.textContent.trim().slice(0, 60) });
  if (cfg.ref_links && target) goTo(target.p0, 'ref');
}

// ------------------------------------------------------------------ page geometry
function setGeometry() {
  const { w, h, margin: m } = cfg.page;
  PG = { w, h, m, cw: w - 2 * m, ch: h - 2 * m, gap: 2 * m };
  PG.stride = PG.cw + PG.gap;
  const st = pageEl.style;
  st.setProperty('--pw', `${w}px`); st.setProperty('--ph', `${h}px`); st.setProperty('--pm', `${m}px`);
  st.setProperty('--cw', `${PG.cw}px`); st.setProperty('--ch', `${PG.ch}px`); st.setProperty('--gap', `${PG.gap}px`);
}

// The whole page fits the window when the text stays readable (min_scale);
// on a short screen the page is shown at min_scale and scrolls a little.
// Never wider than the window or larger than max_scale. Zoom multiplies this.
function fit() {
  const narrow = doc.clientWidth < 720;
  const fitW = (doc.clientWidth - (narrow ? 8 : 56)) / PG.w;
  const fitH = (doc.clientHeight - 94) / PG.h;
  base = Math.max(0.3, Math.min(fitW, cfg.max_scale, Math.max(fitH, cfg.min_scale)));
  applyScale();
}
function applyScale() {
  const room = doc.scrollHeight - doc.clientHeight;
  const rel = room > 0 ? doc.scrollTop / room : 0;
  scale = base * zoom;
  pageEl.style.setProperty('--s', scale);
  sheet.style.width = `${PG.w * scale}px`;
  sheet.style.height = `${PG.h * scale}px`;
  $('zoom-reset').textContent = `${Math.round(zoom * 100)}%`;
  setScroll(rel * Math.max(0, doc.scrollHeight - doc.clientHeight));
}

// A table wider than the column is shrunk to fit it, so every table is seen
// whole, without scrolling inside it.
function fitTables() {
  for (const t of flow.querySelectorAll('.ltx_tabular')) {
    t.style.zoom = '';
    const room = t.parentElement.clientWidth;
    if (room > 0 && t.scrollWidth > room) t.style.zoom = String(Math.max(0.4, room / t.scrollWidth));
  }
}

// Which pages each block is on, from where its boxes (or its lines) fall.
function measure() {
  fitTables();
  const saved = flow.style.transform;
  flow.style.transform = 'none';
  const fr = flow.getBoundingClientRect();
  const s = fr.width / PG.cw || 1;
  const stride = PG.stride * s;
  const pagesOf = (rects) => {
    const out = [];
    for (const r of rects) if (r.width >= 1 && r.height >= 1) out.push(Math.max(0, Math.floor((r.left - fr.left + 1) / stride)));
    return out;
  };
  let last = 0, maxPage = 0;
  for (const b of blocks) {
    const ps = pagesOf(rectsOf(b, s));
    b.p0 = ps.length ? Math.min(...ps) : last;
    b.p1 = ps.length ? Math.max(...ps) : last;
    last = b.p1;
    maxPage = Math.max(maxPage, b.p1);
  }
  for (const n of flow.children) maxPage = Math.max(maxPage, ...pagesOf(n.getClientRects()), 0);
  for (const h of heads) h.page = pagesOf(h.el.getClientRects())[0] ?? blocks[h.next]?.p0 ?? 0;
  nPages = maxPage + 1;
  ranges = []; firstOn = [];
  for (let k = 0; k < nPages; k++) {
    const on = blocks.filter((b) => b.p0 <= k && b.p1 >= k);
    ranges.push(on.length ? [on[0].index, on[on.length - 1].index] : null);
    firstOn.push((on.find((b) => b.p0 === k) || on[0] || {}).id || null);
  }
  flow.style.transform = saved;
}

// The boxes of a block: one per column it runs through (or, if the browser
// gives one box for all columns, the boxes of its lines).
function rectsOf(b, s = scale) {
  let rects = [...b.el.getClientRects()];
  if (!rects.length || rects.some((r) => r.width > PG.cw * s * 1.2)) {
    const rg = document.createRange(); rg.selectNodeContents(b.el); rects = [...rg.getClientRects()];
  }
  return rects;
}

async function imagesReady(ms = 8000) {
  const imgs = [...flow.querySelectorAll('img')].filter((i) => !i.complete);
  await Promise.race([
    Promise.all(imgs.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))),
    new Promise((r) => setTimeout(r, ms)),
  ]);
  try { await document.fonts.ready; } catch (_) {}
}

// A late image changes the layout: measure again and stay with the same passage.
const relayout = debounce(() => {
  const keep = curBlock();
  measure();
  if (cur < 0) return;
  const k = keep && byId[keep] ? byId[keep].p0 : Math.min(cur, nPages - 1);
  goTo(k, 'layout', { animate: false, force: true });
}, 400);

// ------------------------------------------------------------------ turning pages
function showPage(k) {
  flow.style.transform = `translateX(${-k * PG.stride}px)`;
}

let turning = null;
function finishTurn() {
  if (!turning) return;
  clearTimeout(turning.timer);
  if (!turning.fwd) {               // the earlier page is in place only now: bring its first passage to the reading line
    showPage(turning.k);
    if (focusMode && focus >= 0) reveal(blocks[focus], 'auto');
  }
  turning.ghost.remove();
  turning = null;
}
// A copy of the page being turned is laid over the real one and rotated about
// its left edge: forwards, the old page swings away and the new one is below;
// backwards, the earlier page swings in on top. Decoration only.
function turnEffect(from, k) {
  finishTurn();
  const fwd = k > from;
  const ghost = el('div', { class: `turn rr-block ${fwd ? 'fwd' : 'back'}`, 'aria-hidden': 'true' });
  ghost.style.width = `${PG.w * scale}px`; ghost.style.height = `${PG.h * scale}px`;
  ghost.style.setProperty('--turn-ms', `${cfg.turn_ms}ms`);
  ghost.style.setProperty('--shade', fwd ? 'shade-in' : 'shade-out');
  const copy = pageEl.cloneNode(true);
  copy.removeAttribute('id'); copy.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
  const shown = fwd ? from : k;
  copy.querySelector('.flow').style.transform = `translateX(${-shown * PG.stride}px)`;
  ghost.append(copy);
  sheet.append(ghost);
  if (fwd) showPage(k);
  turning = { ghost, fwd, k, timer: setTimeout(finishTurn, cfg.turn_ms + 120) };
  ghost.addEventListener('animationend', (e) => { if (e.target === ghost && turning?.ghost === ghost) finishTurn(); });
}

// Every page shown (next, previous, resuming, a mark) starts with its first
// passage in focus and the rest blurred. Only a re-layout (a late image) keeps
// the passage that was in focus, since the reader did not move.
function goTo(k, method, { where = 'top', animate = true, force = false } = {}) {
  if (adjusting && k !== cur) stopAdjust();
  k = Math.max(0, Math.min(nPages - 1, k));
  if (k === cur && !force) { if (!AUTO.has(method)) nudge(); return; }
  const from = cur;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (animate && from >= 0 && k !== from && !reduced) turnEffect(from, k); else { finishTurn(); showPage(k); }
  cur = k;
  markOnPage();
  setScroll(where === 'bottom' ? doc.scrollHeight : 0);
  let target = null;
  if (focusMode && ranges[k]) {
    const [i0, i1] = ranges[k];
    target = method === 'layout' && focus >= i0 && focus <= i1 ? focus : i0;
  }
  const distance = from < 0 ? 0 : k - from;
  logger.log('page', target != null ? blocks[target].id : firstOn[k] || null, { page: k + 1, from: from >= 0 ? from + 1 : null, method, distance,
    dir: distance > 0 ? 'forward' : distance < 0 ? 'backward' : 'none', n_pages: nPages, range: ranges[k] });
  if (target != null) { setFocus(target, method, { via: 'page' }); reveal(blocks[target], 'auto'); }
  showProgress();
  if (k === nPages - 1) sawEnd = true;
  if (annotating) layoutNotes();
  $('prev').disabled = k === 0; $('next').disabled = k === nPages - 1;
  document.body.dataset.page = String(k + 1);
  document.body.dataset.block = curBlock() || '';
}

// The passages on the page being shown (only those are blurred, which keeps
// the browser's work small on long papers).
let onPage = [];
function markOnPage() {
  onPage.forEach((b) => b.el.classList.remove('on-page'));
  const rg = ranges[cur];
  onPage = rg ? blocks.slice(rg[0], rg[1] + 1) : [];
  onPage.push(...heads.filter((h) => h.page === cur));
  onPage.forEach((b) => b.el.classList.add('on-page'));
}
// A heading stays blurred until the reader reaches the first passage under it.
function markHeadings() { for (const h of heads) h.el.classList.toggle('ahead', h.next > focus); }

// No page numbers are shown (the count would only discourage): a bar across
// the top shows how far through the paper the reader is, by page and by the
// passage in focus on it.
function showProgress() {
  const rg = ranges[cur];
  const within = focusMode && rg && focus >= rg[0] && focus <= rg[1] ? (focus - rg[0] + 1) / (rg[1] - rg[0] + 1) : 1;
  const pct = Math.max(0, Math.min(100, ((cur + within) / Math.max(1, nPages)) * 100));
  $('progress-fill').style.width = `${pct.toFixed(1)}%`;
  $('progress').setAttribute('aria-valuenow', String(Math.round(pct)));
}

// ------------------------------------------------------------------ the passage in focus
// via 'page': the focus moved because the page turned (the page event says how).
function setFocus(i, method, { via = null } = {}) {
  if (!focusMode || i < 0 || i >= blocks.length) return;
  if (i === focus && method !== 'start' && method !== 'restore') return;
  const from = focus;
  if (from >= 0) blocks[from].el.classList.remove('focus');
  focus = i;
  const b = blocks[i];
  b.el.classList.add('focus');
  markHeadings();
  showProgress();
  const distance = from < 0 ? 0 : i - from;
  logger.log('focus', b.id, { from: from >= 0 ? blocks[from].id : null, method, via, distance,
    dir: distance > 0 ? 'forward' : distance < 0 ? 'backward' : 'none', type: b.type, index: i, page: cur + 1, section: b.section ?? null });
  document.body.dataset.block = b.id;
}

// The part of a passage on the page being shown, in the page's scroll coordinates.
function fragment(b) {
  const clip = pageEl.querySelector('.clip').getBoundingClientRect();
  const rs = rectsOf(b).filter((r) => r.width > 0 && r.height > 0 && r.right > clip.left + 1 && r.left < clip.right - 1);
  if (!rs.length) return null;
  const top0 = doc.getBoundingClientRect().top - doc.scrollTop;
  return { top: Math.min(...rs.map((r) => r.top)) - top0, bottom: Math.max(...rs.map((r) => r.bottom)) - top0 };
}
// Glide the page so a passage sits across the reading line, a little above
// the middle of the window (a passage taller than the window: its top near the top).
function reveal(b, behavior = 'smooth') {
  const f = b && fragment(b);
  if (!f) return;
  const view = doc.clientHeight, h = f.bottom - f.top;
  const y = h < view * 0.8 ? f.top - (view - h) * cfg.reading_line : f.top - 24;
  doc.scrollTo({ top: Math.max(0, y), behavior });
}

// The highlight follows the scrolling: the passage in focus is the last one on
// the page whose top has passed the reading line (the first one before that).
let inputMethod = 'scroll';       // what moved the page last: wheel, key, touch or scroll (the scrollbar)
let lineFrame = 0;
function followLine() {
  lineFrame = 0;
  if (!focusMode || cur < 0 || !ranges[cur] || turning) return;
  const line = doc.scrollTop + doc.clientHeight * cfg.reading_line;
  const [i0, i1] = ranges[cur];
  let pick = i0;
  for (let i = i0; i <= i1; i++) { const f = fragment(blocks[i]); if (f && f.top <= line) pick = i; }
  if (pick !== focus) setFocus(pick, inputMethod);
}

// ↓ / ↑ / Space: glide to the next or previous passage on the page (a passage
// taller than the window scrolls through first); the highlight follows. At the
// end (or start) of the page nothing moves: pages turn only with Previous /
// Next or ← / →. Quick presses aim past a glide still under way.
let aim = -1, aimUntil = 0;
function step(dir, method) {
  if (cur < 0 || !ranges[cur]) return;
  inputMethod = method;
  const [i0, i1] = ranges[cur];
  const now = performance.now();
  const from = now < aimUntil && aim >= i0 && aim <= i1 ? aim : focus;
  const b = blocks[from];
  const f = b && fragment(b);
  if (f && from === focus) {
    const view = doc.clientHeight, top = doc.scrollTop;
    if (dir > 0 && f.bottom > top + view - 8 && !atBottom()) { doc.scrollBy({ top: Math.min(view * 0.55, f.bottom - (top + view) + 32), behavior: 'smooth' }); return; }
    if (dir < 0 && f.top < top + 8 && !atTop()) { doc.scrollBy({ top: -Math.min(view * 0.55, top - f.top + 32), behavior: 'smooth' }); return; }
  }
  const next = from < i0 || from > i1 ? (dir > 0 ? i0 : i1) : from + dir;
  if (next >= i0 && next <= i1) { aim = next; aimUntil = now + 650; reveal(blocks[next]); return; }
  edge(dir, method);
}
// Pushing past the end (or start) of the page: a small shake and a hint.
let lastEdge = 0;
function edge(dir, method) {
  nudge();
  const t = Date.now();
  if (t - lastEdge < 1500) return;          // one note per push against the edge, not one per wheel tick
  lastEdge = t;
  logger.log('help', curBlock(), { edge: dir > 0 ? 'page_end' : 'page_start', page: cur + 1, method });
  showHelp(dir > 0
    ? (cur + 1 < nPages ? 'End of this page. Press Next › at the top (or →) to turn the page.' : 'This is the end of the paper. When you are ready, press Close paper and choose “I have finished reading”.')
    : (cur > 0 ? 'Top of this page. Press ‹ Previous at the top (or ←) to go back a page.' : 'This is the start of the paper.'), 4000);
}
function turn(dir, method, where) { goTo(cur + dir, method, { where: where || 'top' }); }
// At the first or last page: a small shake instead of a turn.
function nudge() { pageEl.animate([{ transform: `scale(${scale}) translateX(0)` }, { transform: `scale(${scale}) translateX(6px)` }, { transform: `scale(${scale}) translateX(0)` }], { duration: 180 }); }
$('prev').onclick = () => turn(-1, 'button');
$('next').onclick = () => turn(1, 'button');

// ------------------------------------------------------------------ input: wheel, keys, touch, scrolling
let lastTop = 0;
function setScroll(y) { doc.scrollTop = y; lastTop = doc.scrollTop; }
const scrollAcc = { dy: 0, dist: 0, n: 0 };
const wheelAcc = { dy: 0, n: 0 };              // wheel movement in the reading phase (it moves the focus, not the page)
doc.addEventListener('scroll', () => {
  const d = doc.scrollTop - lastTop; lastTop = doc.scrollTop;
  if (!d) return;
  scrollAcc.dy += d; scrollAcc.dist += Math.abs(d); scrollAcc.n += 1;
  if (focusMode && !lineFrame) lineFrame = requestAnimationFrame(followLine);
}, { passive: true });
doc.addEventListener('pointerdown', () => { inputMethod = 'scroll'; }, { passive: true });
setInterval(() => {
  if (scrollAcc.n || wheelAcc.n) {
    logger?.log('scroll', curBlock(), { dy: Math.round(scrollAcc.dy), dist: Math.round(scrollAcc.dist), n: scrollAcc.n,
      wheel_dy: Math.round(wheelAcc.dy), wheel_n: wheelAcc.n, page: cur + 1, zoom });
    scrollAcc.dy = 0; scrollAcc.dist = 0; scrollAcc.n = 0; wheelAcc.dy = 0; wheelAcc.n = 0;
  }
}, 1000);

const atBottom = () => doc.scrollTop + doc.clientHeight >= doc.scrollHeight - 2;
const atTop = () => doc.scrollTop <= 1;
window.addEventListener('wheel', (e) => {
  activity();
  if (!$('viewer').hidden) return;              // the viewer handles its own wheel
  if (e.target.closest('.drawer, .modal')) return;
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * doc.clientHeight : e.deltaY;
  if (e.ctrlKey) { e.preventDefault(); zoomPage(dy < 0 ? 1 : -1, 'ctrl_wheel'); return; }
  // The page scrolls natively (smooth, with the trackpad's momentum); pages
  // turn only with Previous / Next or ← / →. Pushing on at the end of the page
  // gives a hint.
  wheelAcc.dy += dy; wheelAcc.n += 1;
  if (!focusMode) return;
  inputMethod = 'wheel';
  if ((dy > 0 && atBottom()) || (dy < 0 && atTop())) edge(Math.sign(dy), 'wheel');
}, { passive: false });

window.addEventListener('keydown', (e) => {
  activity();
  if (!$('viewer').hidden) { viewerKey(e); return; }
  if (adjusting && e.key === 'Escape') { stopAdjust(); return; }
  // No search: the browser's own find is blocked too (a natural reading experience); the attempt is logged.
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); logger?.log('search_open', curBlock(), { blocked: true, page: cur + 1 }); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); zoomPage(1, 'ctrl_key'); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '-') { e.preventDefault(); zoomPage(-1, 'ctrl_key'); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '0') { e.preventDefault(); zoomPage(0, 'ctrl_key'); return; }
  if (e.key === 'Escape') { closeAll(); return; }
  if (e.target.closest?.('input, textarea, select, .modal')) return;
  const k = e.key;
  if (focusMode) {
    if (k === 'ArrowDown' || k === 'PageDown' || (k === ' ' && !e.shiftKey)) { e.preventDefault(); step(1, 'key'); }
    else if (k === 'ArrowUp' || k === 'PageUp' || (k === ' ' && e.shiftKey)) { e.preventDefault(); step(-1, 'key'); }
    else if (k === 'ArrowRight') { e.preventDefault(); turn(1, 'key'); }
    else if (k === 'ArrowLeft') { e.preventDefault(); turn(-1, 'key'); }
    else if (k === 'Enter' && focus >= 0 && blocks[focus].type === 'figure') { e.preventDefault(); openViewer(focus, 'key'); }
    else if (k === 'Home' || k === 'End') e.preventDefault();
    return;
  }
  if (k === 'ArrowRight') { e.preventDefault(); turn(1, 'key'); }
  else if (k === 'ArrowLeft') { e.preventDefault(); turn(-1, 'key'); }
  else if (k === 'Home' || k === 'End') e.preventDefault();      // no jumping to the first or last page
});

let touch0 = null;
doc.addEventListener('touchstart', (e) => {
  activity(); inputMethod = 'touch';
  touch0 = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, top: doc.scrollTop } : null;
}, { passive: true });
doc.addEventListener('touchend', (e) => {      // a swipe that could not scroll further: the edge hint
  if (!touch0 || !focusMode) return;
  const dy = e.changedTouches[0].clientY - touch0.y, moved = doc.scrollTop !== touch0.top;
  touch0 = null;
  if (!moved && Math.abs(dy) > 40) { if (dy < 0 && atBottom()) edge(1, 'touch'); else if (dy > 0 && atTop()) edge(-1, 'touch'); }
});

// ------------------------------------------------------------------ page zoom
function zoomPage(dir, method) {
  const from = zoom;
  const i = ZOOMS.indexOf(zoom);
  zoom = dir === 0 ? 1 : ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (i < 0 ? 4 : i) + dir))];
  if (zoom === from) return;
  applyScale();
  if (annotating) layoutNotes();
  try { localStorage.setItem('pageZoom', String(zoom)); } catch (_) {}
  logger.log('zoom', curBlock(), { target: 'page', from, to: zoom, method, page: cur + 1 });
}
$('zoom-in').onclick = () => zoomPage(1, 'button');
$('zoom-out').onclick = () => zoomPage(-1, 'button');
$('zoom-reset').onclick = () => zoomPage(0, 'button');

// ------------------------------------------------------------------ activity, idle, visibility
let lastInput = Date.now(), idle = false;
function activity() {
  lastInput = Date.now();
  if (idle) { idle = false; logger?.log('idle_end', curBlock(), { idle_ms: Date.now() - idleSince }); }
}
let idleSince = 0;
['mousemove', 'mousedown', 'pointerdown'].forEach((t) => window.addEventListener(t, throttle(activity, 1000), { passive: true }));
setInterval(() => {
  if (!logger || idle || document.hidden) return;
  if (Date.now() - lastInput > cfg.idle_seconds * 1000) {
    idle = true; idleSince = lastInput;
    logger.log('idle_start', curBlock(), { after_ms: Date.now() - lastInput });
  }
}, 1000);
setInterval(() => { if (logger && !document.hidden) logger.log('heartbeat', curBlock(), { idle, page: cur + 1 }); }, cfg.heartbeat_seconds * 1000);
document.addEventListener('visibilitychange', () => {
  if (closing) return; // the sitting has already ended
  logger?.log('visibility', curBlock(), { state: document.hidden ? 'hidden' : 'visible' });
  if (document.hidden) logger?.flush(); else activity();
});
window.addEventListener('blur', () => !closing && logger?.log('window', curBlock(), { state: 'blur' }));
window.addEventListener('focus', () => logger?.log('window', curBlock(), { state: 'focus' }));
window.addEventListener('resize', debounce(() => {
  logger?.log('resize', curBlock(), { w: innerWidth, h: innerHeight, dpr: devicePixelRatio });
  if (PG) fit();
  if (focusMode && focus >= 0) reveal(blocks[focus], 'auto');
  if (annotating) { drawRegions(); layoutNotes(); }
}, 300));
window.addEventListener('pagehide', () => {
  if (!logger || closing) return;
  logger.log('session_end', curBlock(), { reason: 'pagehide', page: cur + 1 });
  logger.close();
});
document.addEventListener('selectionchange', debounce(() => {
  const s = getSelection();
  if (!s || s.isCollapsed) { $('mark-pop').hidden = true; return; }
  const blk = s.anchorNode && s.anchorNode.parentElement?.closest('.blk');
  if (!blk) return;
  logger?.log('selection', blk.dataset.id, { len: s.toString().length, page: cur + 1 });
  if (annotating) showMarkPop(s, blk);
}, 350));
document.addEventListener('copy', () => { const s = getSelection(); logger?.log('copy', curBlock(), { len: s ? s.toString().length : 0 }); });
document.addEventListener('click', (e) => { const a = e.target.closest('a[href^="http"]'); if (a) logger?.log('link_out', curBlock(), { href: a.href.slice(0, 300) }); });

// ------------------------------------------------------------------ session
async function startSession() {
  const r = await rpc('start_session', { pid: paperId, client: {
    w: innerWidth, h: innerHeight, dpr: devicePixelRatio, ua: navigator.userAgent.slice(0, 300),
    touch: 'ontouchstart' in window, reader: cfg, n_pages: nPages } });
  sessionId = r.session_id;
  phase = r.phase;
  // Marking: only the opening and closing of the sitting are saved.
  logger = new Logger(sessionId, { onStatus: connectionStatus, keep: annotating ? new Set(['session_start', 'session_end']) : null });
  logger.log('session_start', null, { phase, w: innerWidth, h: innerHeight, screen_w: screen.width, screen_h: screen.height, dpr: devicePixelRatio, zoom, theme: currentTheme(),
    tz: -new Date().getTimezoneOffset(), n_pages: nPages, pages: ranges, reader: cfg });
  window.addEventListener('themechange', (e) => logger.log('help', curBlock(), { theme: e.detail }));
}

function connectionStatus(ok, message, pending) {
  let bar = $('conn-warn');
  if (ok) { bar?.remove(); return; }
  if (!bar) { bar = el('div', { id: 'conn-warn', class: 'help', style: { background: 'var(--bad)', top: '62px', bottom: 'auto' } }); document.body.append(bar); }
  bar.textContent = `Connection problem (${message}) Keep this page open: ${pending} actions will be saved when the connection returns.`;
}

// ------------------------------------------------------------------ welcome and instructions
// Reading: the first time a paper is opened, a welcome with how to move
// through it and (once, recorded) how familiar the paper and its topic are.
// Later sittings: a short "welcome back". The ? button shows the instructions again.
const HOW_TO_READ = [
  ['Scroll', 'Scroll as you normally would (mouse wheel, trackpad or ↓ / ↑). The passage you are reading is highlighted; the rest of the page stays blurred until you get to it.'],
  ['Turn pages', 'Use ‹ Previous and Next › at the top, or the ← and → keys.'],
  ['Figures and tables', 'Click a highlighted figure or table to see it large and zoom in.'],
  ['Take breaks', 'Close paper → “Close for now” keeps your place; next time you continue from there.'],
  ['When you are done', 'Once you have reached the last page, Close paper → “I have finished reading”. Step 2 follows: marking what was difficult.'],
];
function howToList(items) {
  return el('ol', { class: 'howto' }, items.map(([t, d]) => el('li', {}, el('b', {}, t), el('span', {}, d))));
}
async function welcomeReading({ ask }) {
  const scale5 = (name, low, high) => el('div', { class: 'scale' }, [1, 2, 3, 4, 5].map((v) =>
    el('label', {}, el('input', { type: 'radio', name, value: v }), v === 1 ? `1 · ${low}` : v === 5 ? `5 · ${high}` : String(v))));
  return new Promise((resolve) => {
    const err = el('p', { class: 'error small', hidden: true }, 'Please answer both questions.');
    const form = el('form', { class: 'stack' },
      el('div', { class: 'step-tag' }, 'Step 1 of 2 · Reading'),
      el('h2', { style: 'margin:0' }, 'Welcome to the reading session'),
      el('p', { style: 'margin:0' }, 'Please read this paper the way you normally would, at your own pace. Here is how this page works:'),
      howToList(HOW_TO_READ),
      ask ? el('div', { class: 'stack fam' },
        el('div', {}, el('p', { style: 'margin:0 0 6px' }, el('b', {}, 'How familiar are you with this paper?')), scale5('paper', 'Never seen it', 'Know it well')),
        el('div', {}, el('p', { style: 'margin:0 0 6px' }, el('b', {}, 'How familiar are you with its topic?')), scale5('topic', 'New to me', 'My own area'))) : null,
      err, el('div', { class: 'row' }, el('span', { class: 'spacer' }), el('button', { class: 'btn primary', type: 'submit' }, 'Start reading')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (ask) {
        const fd = new FormData(form);
        if (!fd.get('paper') || !fd.get('topic')) { err.hidden = false; return; }
        try { await rpc('set_familiarity', { pid: paperId, paper_level: +fd.get('paper'), topic_level: +fd.get('topic') }); }
        catch (x) { err.textContent = x.message; err.hidden = false; return; }
        P.assignment.familiarity_paper = +fd.get('paper');
      }
      closeModal();
      resolve();
    });
    modal(form, { dismissable: false, wide: true });
  });
}
function showHowToRead() {
  modal(el('div', { class: 'stack' }, el('div', { class: 'step-tag' }, 'Step 1 of 2 · Reading'), el('h2', { style: 'margin:0' }, 'How to read here'), howToList(HOW_TO_READ),
    el('div', { class: 'row' }, el('span', { class: 'spacer' }), el('button', { class: 'btn primary', onclick: closeModal }, 'Back to the paper'))), { wide: true });
}
$('btn-howto').onclick = () => (annotating ? showTutorial(0) : showHowToRead());

// ------------------------------------------------------------------ figure viewer
let V = null;
function openViewer(i, via) {
  const b = blocks[i];
  const content = $('v-content');
  content.replaceChildren();
  const clone = b.el.cloneNode(true);
  clone.querySelectorAll('.enlarge, .mark-tools, .ann-chips, .ann-region').forEach((n) => n.remove());
  clone.classList.remove('blk');
  // A fixed frame width; the figure fills it and zooming does the rest (an SVG's own
  // size can be thousands of points wide).
  clone.style.cssText = 'font-size:1rem;width:min(1100px, 92vw)';
  clone.querySelectorAll('img').forEach((im) => { im.style.maxHeight = 'none'; });
  content.append(clone);
  $('viewer-label').textContent = b.label || b.type;
  $('viewer').hidden = false;
  V = { i, block: b.id, scale: 1, x: 0, y: 0, opened: Date.now(), maxScale: 1, zoomFrom: null, zoomTimer: null };
  logger.log('figure_open', b.id, { via, type: b.type, page: cur + 1 });
  requestAnimationFrame(() => fitViewer(false));
}
function applyViewer() {
  $('v-content').style.transform = `translate(${V.x}px, ${V.y}px) scale(${V.scale})`;
  $('v-scale').textContent = `${Math.round(V.scale / V.base * 100)}%`;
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
  V.zoomMethod = method;
  clearTimeout(V.zoomTimer);
  V.zoomTimer = setTimeout(flushZoom, 450);
}
function flushZoom() {
  if (V && V.zoomFrom !== null && Math.abs(V.zoomFrom - V.scale) > 1e-3) logger.log('zoom', V.block, { target: 'figure', from: +(V.zoomFrom / V.base).toFixed(3), to: +(V.scale / V.base).toFixed(3), method: V.zoomMethod });
  if (V) V.zoomFrom = null;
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
  flushZoom();
  logger.log('figure_close', V.block, { via, ms: Date.now() - V.opened, max_scale: +V.maxScale.toFixed(2) });
  V = null;
  $('viewer').hidden = true;
}

// ------------------------------------------------------------------ closing the paper
// Closing asks first. "Close for now" keeps their place (reading) or their
// marks (marking). Reading can be finished once the last page has been
// reached; the paper then opens again straight in marking mode.
async function leave(reason) {
  closing = true;
  if (reason === 'finish' && !preview) {
    try { await rpc(annotating ? 'finish_marking' : 'finish_reading', { pid: paperId }); }
    catch (x) { closing = false; toast(x.message, 8000); return; }
    logger.log('paper_finish', curBlock(), { phase, page: cur + 1, n_pages: nPages });
  }
  logger.log('session_end', curBlock(), { reason, page: cur + 1 });
  await logger.flush();
  if (reason === 'finish' && !annotating && !preview) { location.replace(location.href); return; }   // on to step 2
  location.href = preview ? 'admin.html' : 'home.html';
}
function confirmFinish() {
  const box = annotating
    ? el('div', { class: 'stack' }, el('h2', { style: 'margin:0' }, 'Finished marking?'),
      el('p', { style: 'margin:0' }, 'The paper is then complete and closes. Thank you!'),
      el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: () => leave('finish') }, 'Yes, I am done'), el('span', { class: 'spacer' }), el('button', { class: 'btn', onclick: closeModal }, 'Keep marking')))
    : el('div', { class: 'stack' }, el('h2', { style: 'margin:0' }, 'Finished reading?'),
      el('p', { style: 'margin:0' }, 'Next comes step 2: you go back through the paper and mark what you found difficult. You will not return to reading mode for this paper.'),
      el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: () => leave('finish') }, 'Yes, go to marking'), el('span', { class: 'spacer' }), el('button', { class: 'btn', onclick: closeModal }, 'Not yet')));
  modal(box);
}
$('btn-close').onclick = () => {
  if (preview) { location.href = 'admin.html'; return; }
  const canFinish = annotating || sawEnd;
  const box = el('div', { class: 'stack' },
    el('h2', { style: 'margin:0' }, 'Close this paper?'),
    el('p', { style: 'margin:0' }, annotating
      ? 'Your marks are saved. You can open the paper again to add or change marks.'
      : 'Your place is kept. When you open the paper again, you continue from there.'),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', onclick: () => leave('close') }, 'Close for now'),
      el('button', { class: 'btn', disabled: !canFinish, onclick: confirmFinish }, annotating ? 'I have finished marking' : 'I have finished reading'),
      el('span', { class: 'spacer' }),
      el('button', { class: 'btn', onclick: closeModal }, annotating ? 'Keep marking' : 'Keep reading')),
    canFinish ? null : el('p', { class: 'small muted', style: 'margin:0' }, 'You can say you have finished once you have reached the last page.'));
  modal(box);
};

// ------------------------------------------------------------------ marking (step 2)
// The toolbox holds three tools, one active at a time:
//   text:   select words, then say what made them difficult (or mark a whole passage);
//   region: draw a box on a figure or table (hard to read, too dense, ...);
//   note:   click a passage or heading to leave a sticky note beside it.
// Previews by the researcher show the tools but save nothing.
let tool = 'text';
const TOOL_HINT = {
  text: 'Select words, then press “Mark selection”. Click an equation or a table to mark all of it; ✎ (top right) marks a whole passage.',
  region: 'Drag a box over the part of a figure or table that was hard to understand or too crowded.',
  note: 'Click a passage or heading to leave a note beside it about what was hard there.',
};
function setTool(t) {
  if (adjusting) stopAdjust();
  tool = t;
  document.querySelectorAll('#toolbox .tool').forEach((b) => { b.classList.toggle('on', b.dataset.tool === t); b.setAttribute('aria-pressed', String(b.dataset.tool === t)); });
  document.body.dataset.tool = t;
  $('tool-hint').textContent = TOOL_HINT[t];
  $('mark-pop').hidden = true;
  getSelection()?.removeAllRanges();
}
document.querySelectorAll('#toolbox .tool').forEach((b) => { b.onclick = () => setTool(b.dataset.tool); });

async function loadAnnotations() {
  labels = await q(sb.from('labels').select('*').eq('active', true).order('sort'));
  if (viewOf) {
    annotations = await q(sb.from('annotations').select('*').eq('participant_id', viewWho).eq('paper_id', paperId).is('deleted_at', null).order('created_at'));
  } else {
    annotations = preview ? [] : await q(sb.from('annotations').select('*').eq('paper_id', paperId).is('deleted_at', null).order('created_at'));
  }
  if (!viewOf) blocks.forEach((b) => {
    b.el.append(el('div', { class: 'mark-tools' },
      el('button', { class: 'btn small', title: 'Mark this whole passage', onclick: (e) => { e.stopPropagation(); annotateDialog({ block_id: b.id, kind: 'block' }); } }, '✎ Mark whole')));
  });
  paintAnnotations();
}
function labelOf(a) { return labels.find((l) => l.id === a.label_id); }
function colorOf(a) { return a.kind === 'note' ? 'var(--note)' : labelOf(a)?.color || '#555'; }
function nameOf(a) { return a.kind === 'note' ? 'Sticky note' : a.custom_label ? (labelOf(a) ? `${labelOf(a).name} · ${a.custom_label}` : a.custom_label) : (labelOf(a)?.name || 'Mark'); }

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
  if (tool !== 'text') return;
  const r = sel.getRangeAt(0).getBoundingClientRect();
  const pop = $('mark-pop');
  pop.style.left = `${Math.min(innerWidth - 160, Math.max(8, r.left + r.width / 2 - 70))}px`;
  pop.style.top = `${Math.max(116, r.top - 44)}px`;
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

// Saving a mark (or a note); a preview saves nothing.
async function saveMark(draft, body, existing) {
  if (preview) { toast('Preview: marks are not saved'); return null; }
  if (existing) {
    const a = await q(sb.from('annotations').update(body).eq('id', existing.id).select().single());
    Object.assign(existing, a);
    logger.log('annotation_update', existing.block_id, { id: existing.id });
    return existing;
  }
  const a = await q(sb.from('annotations').insert({ ...draft, ...body, paper_id: paperId, session_id: sessionId }).select().single());
  annotations.push(a);
  logger.log('annotation_create', a.block_id, { id: a.id, kind: a.kind });     // not saved while marking (the mark itself is)
  return a;
}

function annotateDialog(draft, existing = null) {
  if (viewOf) { if (existing) toast(`${nameOf(existing)}${existing.note ? ': ' + existing.note : ''}`, 6000); return; }   // read only
  if (draft.kind === 'note') { noteEditor(byId[draft.block_id], existing); return; }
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
  const form = el('form', { class: 'stack' }, el('h2', { style: 'margin:0' }, existing ? 'Edit mark' : 'What made it difficult?'), what,
    el('div', { class: 'small muted' }, 'Pick the closest, or write your own.'), list, own, note, err,
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'submit' }, 'Save'),
      el('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Cancel'),
      el('span', { class: 'spacer' }),
      existing ? el('button', { class: 'btn danger', type: 'button', onclick: () => removeAnnotation(existing) }, 'Delete') : null));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const body = { label_id: fd.get('label') ? +fd.get('label') : null, custom_label: (fd.get('custom') || '').trim() || null, note: (fd.get('note') || '').trim() };
    if (!body.label_id && !body.custom_label) { err.textContent = 'Pick one, or describe it in your own words.'; err.hidden = false; return; }
    try { await saveMark(draft, body, existing); closeModal(); paintAnnotations(); toast('Saved'); }
    catch (x) { err.textContent = x.message; err.hidden = false; }
  });
  modal(form);
}

async function removeAnnotation(a) {
  if (!preview) await q(sb.from('annotations').update({ deleted_at: new Date().toISOString() }).eq('id', a.id));
  annotations = annotations.filter((x) => x.id !== a.id);
  logger.log('annotation_delete', a.block_id, { id: a.id });
  closeModal(); $('note-edit')?.remove(); paintAnnotations();
}

function paintAnnotations() {
  document.querySelectorAll('mark.ann').forEach((m) => m.replaceWith(...m.childNodes));
  document.querySelectorAll('.ann-chips, .ann-region').forEach((n) => n.remove());
  blocks.forEach((b) => { b.el.classList.remove('ann-block'); b.el.style.removeProperty('--c'); b.el.normalize(); });
  for (const a of annotations) {
    const b = byId[a.block_id]; if (!b || a.kind === 'note' || a === adjusting) continue;
    if (a.kind === 'text') wrapRange(b.el, a.start_offset, a.end_offset, a);
    if (a.kind === 'block') { b.el.classList.add('ann-block'); b.el.style.setProperty('--c', colorOf(a)); }
    let chips = b.el.querySelector(':scope > .ann-chips');
    if (!chips) { chips = el('div', { class: 'ann-chips' }); b.el.append(chips); }
    chips.append(el('span', { class: 'ann-chip', style: { '--c': colorOf(a) }, title: a.note || '', onclick: (e) => { e.stopPropagation(); markMenu(a, e); } }, nameOf(a)));
  }
  drawRegions();
  layoutNotes();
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
    m.addEventListener('click', (e) => { if (annotating && getSelection()?.isCollapsed !== false) { e.stopPropagation(); markMenu(a, e); } });
    try { r.surroundContents(m); } catch (_) {}
  }
}

function drawRegions() {
  document.querySelectorAll('.ann-region').forEach((n) => n.remove());
  for (const a of annotations.filter((x) => x.kind === 'region' && x !== adjusting)) {
    const b = byId[a.block_id]; const media = b && mediaOf(b)[a.region.media || 0]; if (!media) continue;
    const box = boxIn(media, b.el);
    const r = el('div', { class: 'ann-region', title: nameOf(a), style: { '--c': colorOf(a), left: `${box.x + a.region.x * box.w}px`, top: `${box.y + a.region.y * box.h}px`, width: `${a.region.w * box.w}px`, height: `${a.region.h * box.h}px` } });
    r.addEventListener('click', (e) => { e.stopPropagation(); markMenu(a, e); });
    b.el.append(r);
  }
}
function boxIn(node, container) {
  const a = node.getBoundingClientRect(), c = container.getBoundingClientRect();
  return { x: (a.left - c.left) / scale, y: (a.top - c.top) / scale, w: a.width / scale, h: a.height / scale };
}

// Highlight tool: an equation or a table is marked as a whole, with one click
// (selecting its symbols or cells by hand is fiddly).
const WHOLE = new Set(['equation', 'table']);
doc.addEventListener('click', (e) => {
  if (!annotating || viewOf || tool !== 'text' || e.target.closest('.ann-chip, .ann-region, .mark-tools, mark.ann, .sticky, .enlarge, #note-edit')) return;
  const blk = e.target.closest('.blk'); const b = blk && byId[blk.dataset.id];
  if (!b || !WHOLE.has(b.type)) return;
  e.preventDefault(); e.stopPropagation();
  annotateDialog({ block_id: b.id, kind: 'block' });
}, true);

// Clicking a mark: adjust it, change what it says, or delete it.
function markMenu(a, e) {
  if (viewOf) { toast(`${nameOf(a)}${a.note ? ': ' + a.note : ''}`, 6000); return; }
  if (adjusting) return;
  if (a.kind === 'note') { noteEditor(byId[a.block_id], a); return; }
  closeMarkMenu();
  const menu = el('div', { class: 'mark-menu', id: 'mark-menu', role: 'menu' },
    el('div', { class: 'mm-head small', style: { '--c': colorOf(a) } }, nameOf(a)),
    el('button', { class: 'btn small', role: 'menuitem', onclick: () => { closeMarkMenu(); adjustMark(a); } }, '↔ Adjust'),
    el('button', { class: 'btn small', role: 'menuitem', onclick: () => { closeMarkMenu(); annotateDialog(a, a); } }, '✎ Change what it says'),
    el('button', { class: 'btn small danger', role: 'menuitem', onclick: async () => {
      closeMarkMenu();
      try { await removeAnnotation(a); toast('Mark deleted'); } catch (x) { toast(x.message); }
    } }, '🗑 Delete'));
  document.body.append(menu);
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, e.clientX - w / 2))}px`;
  menu.style.top = `${e.clientY + 12 + h < innerHeight ? e.clientY + 12 : Math.max(8, e.clientY - h - 12)}px`;
  setTimeout(() => addEventListener('pointerdown', outsideMenu, true));
}
function outsideMenu(e) { if (!e.target.closest('#mark-menu')) closeMarkMenu(); }
function closeMarkMenu() { $('mark-menu')?.remove(); removeEventListener('pointerdown', outsideMenu, true); }

// Adjust: drag the ends of a highlight; move or resize the box on a figure or
// table (a whole figure or table starts as a box around all of it); move a
// whole-passage mark to another passage. The mark is saved again where it now
// is, and the old one is kept as deleted.
let adjusting = null, adjustEnd = null, toolBefore = null;
function adjustBar(text, onSave) {
  const bar = el('div', { class: 'adjust-bar', id: 'adjust-bar' }, el('span', {}, text),
    el('button', { class: 'btn small primary', onclick: async () => {
      try { await onSave(); } catch (x) { toast(x.message); return; }
      stopAdjust();
    } }, 'Save'),
    el('button', { class: 'btn small', onclick: stopAdjust }, 'Cancel'));
  document.body.append(bar);
}
function startAdjust(a, end) {
  adjusting = a; adjustEnd = end;
  toolBefore = tool; tool = 'adjust';          // the other tools' handlers stand aside
  document.body.dataset.tool = 'adjust';
  $('mark-pop').hidden = true;
  paintAnnotations();
}
function stopAdjust() {
  if (!adjusting) return;
  adjustEnd?.();
  adjusting = null; adjustEnd = null;
  $('adjust-bar')?.remove();
  tool = toolBefore;
  document.body.dataset.tool = tool;
  paintAnnotations();
}
async function replaceMark(a, changes) {
  const draft = { block_id: a.block_id, kind: a.kind, start_offset: a.start_offset ?? null, end_offset: a.end_offset ?? null,
    quote: a.quote ?? null, region: a.region ?? null, ...changes };
  const made = await saveMark(draft, { label_id: a.label_id, custom_label: a.custom_label, note: a.note || '' }, null);
  if (!made) return;
  annotations = annotations.filter((x) => x.id !== a.id);
  await q(sb.from('annotations').update({ deleted_at: new Date().toISOString() }).eq('id', a.id));
  logger.log('annotation_delete', a.block_id, { id: a.id, replaced_by: made.id });
  toast('Mark adjusted');
}
function adjustMark(a) {
  const b = byId[a.block_id]; if (!b) return;
  if (a.kind === 'text') return adjustText(a, b);
  if (a.kind === 'region') return adjustBox(a, b, a.region);
  if (mediaOf(b).length) return adjustBox(a, b, { media: 0, x: 0, y: 0, w: 1, h: 1 });
  adjustBlock(a);
}

// A highlight: two handles at its ends, dragged to other words of the passage.
function rangeAt(root, s0, s1) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.parentElement.closest('.mark-tools, .ann-chips, .enlarge') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
  const r = document.createRange(); let pos = 0, started = false, last = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const len = n.nodeValue.length; last = n;
    if (!started && s0 <= pos + len) { r.setStart(n, Math.max(0, s0 - pos)); started = true; }
    if (started && s1 <= pos + len) { r.setEnd(n, Math.max(0, s1 - pos)); return r; }
    pos += len;
  }
  if (last) r.setEnd(last, last.nodeValue.length);
  return r;
}
function caretAt(x, y) {
  if (document.caretPositionFromPoint) { const c = document.caretPositionFromPoint(x, y); return c && { node: c.offsetNode, off: c.offset }; }
  const r = document.caretRangeFromPoint?.(x, y); return r && { node: r.startContainer, off: r.startOffset };
}
function adjustText(a, b) {
  let s0 = a.start_offset, s1 = a.end_offset;
  const hs = [el('div', { class: 'adj-handle start', title: 'Drag to change where the mark starts' }), el('div', { class: 'adj-handle end', title: 'Drag to change where the mark ends' })];
  const hl = window.Highlight && CSS.highlights ? new Highlight() : null;
  const place = () => {
    const r = rangeAt(b.el, s0, s1);
    if (hl) { hl.clear(); hl.add(r); }
    const rects = [...r.getClientRects()].filter((x) => x.width > 0);
    if (!rects.length) return;
    const f = rects[0], l = rects[rects.length - 1];
    Object.assign(hs[0].style, { left: `${f.left - 7}px`, top: `${f.top}px`, height: `${f.height}px` });
    Object.assign(hs[1].style, { left: `${l.right - 1}px`, top: `${l.top}px`, height: `${l.height}px` });
  };
  hs.forEach((h, k) => h.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    hs.forEach((x) => { x.style.pointerEvents = 'none'; });
    const move = (ev) => {
      const c = caretAt(ev.clientX, ev.clientY);
      if (!c || !b.el.contains(c.node) || c.node.parentElement?.closest('.mark-tools, .ann-chips, .enlarge')) return;
      const pre = document.createRange(); pre.selectNodeContents(b.el); pre.setEnd(c.node, c.off);
      const at = pre.toString().length;
      if (k === 0) s0 = Math.min(at, s1 - 1); else s1 = Math.max(at, s0 + 1);
      place();
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); hs.forEach((x) => { x.style.pointerEvents = ''; }); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  }));
  startAdjust(a, () => { hs.forEach((h) => h.remove()); if (hl) CSS.highlights.delete('adjust'); doc.removeEventListener('scroll', place); removeEventListener('resize', place); });
  if (hl) CSS.highlights.set('adjust', hl);
  document.body.append(...hs);
  doc.addEventListener('scroll', place, { passive: true }); addEventListener('resize', place);
  place();
  adjustBar('Drag the handles at either end to change the words this mark covers.', async () => {
    if (s0 === a.start_offset && s1 === a.end_offset) return;
    await replaceMark(a, { start_offset: s0, end_offset: s1, quote: rangeAt(b.el, s0, s1).toString().trim().slice(0, 4000) });
  });
}

// A box on a figure or table: drag inside it to move it, drag a corner to resize it.
function adjustBox(a, b, region) {
  const media = mediaOf(b)[region.media || 0]; if (!media) return;
  const m = boxIn(media, b.el);
  let { x, y, w, h } = region;
  const corners = ['nw', 'ne', 'sw', 'se'].map((c) => el('i', { class: `adj-corner ${c}`, 'data-c': c }));
  const box = el('div', { class: 'adj-box', style: { '--c': colorOf(a) } }, ...corners);
  const place = () => Object.assign(box.style, { left: `${m.x + x * m.w}px`, top: `${m.y + y * m.h}px`, width: `${w * m.w}px`, height: `${h * m.h}px` });
  box.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    const c = e.target.dataset?.c || null, p0 = { x: e.clientX, y: e.clientY }, r0 = { x, y, w, h };
    const min = 0.03;
    const move = (ev) => {
      const dx = (ev.clientX - p0.x) / scale / m.w, dy = (ev.clientY - p0.y) / scale / m.h;
      if (!c) { x = Math.min(Math.max(0, r0.x + dx), 1 - r0.w); y = Math.min(Math.max(0, r0.y + dy), 1 - r0.h); }
      else {
        let L = r0.x, T = r0.y, R = r0.x + r0.w, B = r0.y + r0.h;
        if (c.includes('w')) L = Math.min(Math.max(0, L + dx), R - min); else R = Math.max(Math.min(1, R + dx), L + min);
        if (c.includes('n')) T = Math.min(Math.max(0, T + dy), B - min); else B = Math.max(Math.min(1, B + dy), T + min);
        x = L; y = T; w = R - L; h = B - T;
      }
      place();
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  });
  startAdjust(a, () => box.remove());
  b.el.append(box); place();
  adjustBar('Drag the box to move it, or a corner to resize it.', async () => {
    const same = a.kind === 'region' && [x, y, w, h].every((v, i) => Math.abs(v - [region.x, region.y, region.w, region.h][i]) < 1e-4);
    if (same) return;
    await replaceMark(a, { kind: 'region', region: { media: region.media || 0, x, y, w, h }, start_offset: null, end_offset: null, quote: null });
  });
}

// A whole passage or equation: click the passage it should be on instead.
function adjustBlock(a) {
  let target = byId[a.block_id];
  const pick = (e) => {
    if (e.target.closest('#adjust-bar')) return;
    const blk = e.target.closest('.blk'); if (!blk) return;
    e.preventDefault(); e.stopPropagation();
    target.el.classList.remove('adj-target');
    target = byId[blk.dataset.id]; target.el.classList.add('adj-target');
  };
  startAdjust(a, () => { doc.removeEventListener('click', pick, true); target.el.classList.remove('adj-target'); });
  target.el.classList.add('adj-target');
  doc.addEventListener('click', pick, true);
  adjustBar('Click the passage, equation or table this mark belongs on.', async () => {
    if (target.id === a.block_id) return;
    await replaceMark(a, { block_id: target.id });
  });
}

// Region tool: press on a figure or table and drag a box over the part you mean.
function mediaAt(target) {
  const blk = target.closest?.('.blk'); if (!blk) return null;
  const b = byId[blk.dataset.id]; const media = mediaOf(b);
  const m = media.find((x) => x === target || x.contains(target));
  return m ? { b, m, mIndex: media.indexOf(m) } : null;
}
doc.addEventListener('pointerdown', (e) => {
  if (!annotating || tool !== 'region' || e.button !== 0 || e.target.closest('.ann-region, .ann-chip, mark.ann, #mark-menu')) return;
  const hit = mediaAt(e.target);
  if (!hit) { if (e.target.closest('.blk')) showHelp('Regions are drawn on figures and tables. Use “Highlight text” or a sticky note for text.', 4000); return; }
  e.preventDefault(); e.stopPropagation();
  const { b, m, mIndex } = hit;
  const mBox = boxIn(m, b.el);
  const c0 = b.el.getBoundingClientRect();
  const startPt = { x: (e.clientX - c0.left) / scale, y: (e.clientY - c0.top) / scale };
  const box = el('div', { class: 'region-draw' }); b.el.append(box);
  const move = (ev) => {
    const c = b.el.getBoundingClientRect();
    const x = Math.min(Math.max((ev.clientX - c.left) / scale, mBox.x), mBox.x + mBox.w), y = Math.min(Math.max((ev.clientY - c.top) / scale, mBox.y), mBox.y + mBox.h);
    Object.assign(box.style, { left: `${Math.min(x, startPt.x)}px`, top: `${Math.min(y, startPt.y)}px`, width: `${Math.abs(x - startPt.x)}px`, height: `${Math.abs(y - startPt.y)}px` });
  };
  const up = () => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', up);
    const L = parseFloat(box.style.left), T = parseFloat(box.style.top), W = parseFloat(box.style.width) || 0, H = parseFloat(box.style.height) || 0;
    box.remove();
    if (W < 6 || H < 6) { showHelp('Drag to draw a box (press, move, let go).', 3000); return; }
    annotateDialog({ block_id: b.id, kind: 'region', region: { media: mIndex, x: (L - mBox.x) / mBox.w, y: (T - mBox.y) / mBox.h, w: W / mBox.w, h: H / mBox.h } });
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
}, true);

// Sticky notes: click a passage or heading with the note tool; the note sits
// in the margin to the right of the page, level with its passage.
doc.addEventListener('click', (e) => {
  if (!annotating || tool !== 'note' || e.target.closest('.ann-chip, .ann-region, mark.ann, .sticky, #note-edit, .mark-tools')) return;
  const blk = e.target.closest('.blk');
  const head = !blk && e.target.closest('.sec-h');
  const b = blk ? byId[blk.dataset.id] : head ? blocks[heads.find((h) => h.el === head)?.next] : null;
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  noteEditor(b, null);
}, true);
function noteTop(b) {
  const f = fragment(b); if (!f) return null;
  return f.top - (sheet.getBoundingClientRect().top - (doc.getBoundingClientRect().top - doc.scrollTop));
}
function noteEditor(b, existing) {
  if (viewOf) return;   // read only
  $('note-edit')?.remove();
  const text = el('textarea', { rows: 4, placeholder: 'What was hard here?' }, existing?.note || '');
  const box = el('div', { class: 'sticky editing', id: 'note-edit' },
    el('div', { class: 'small muted' }, `Note beside ${b.label || (b.type === 'paragraph' ? 'this passage' : 'this ' + b.type)}`), text,
    el('div', { class: 'row' },
      el('button', { class: 'btn small primary', onclick: async () => {
        const words = text.value.trim();
        if (!words) { text.focus(); return; }
        try { await saveMark({ block_id: b.id, kind: 'note' }, { note: words }, existing); box.remove(); paintAnnotations(); toast('Note saved'); }
        catch (x) { toast(x.message, 8000); }
      } }, 'Save'),
      el('button', { class: 'btn small', onclick: () => { box.remove(); layoutNotes(); } }, 'Cancel'),
      el('span', { class: 'spacer' }),
      existing ? el('button', { class: 'btn small danger', onclick: () => removeAnnotation(existing) }, 'Delete') : null));
  box.style.top = `${Math.max(0, noteTop(b) ?? 0)}px`;
  box.dataset.block = b.id;
  $('notes').append(box);
  layoutNotes();
  text.focus();
}
function layoutNotes() {
  const layer = $('notes'); if (!layer || !annotating) return;
  layer.querySelectorAll('.sticky:not(.editing)').forEach((n) => n.remove());
  const room = doc.clientWidth - sheet.getBoundingClientRect().right;
  layer.classList.toggle('narrow', room < 220);
  const items = annotations.filter((a) => a.kind === 'note' && byId[a.block_id]).map((a) => ({ a, top: noteTop(byId[a.block_id]) })).filter((x) => x.top != null);
  const edit = $('note-edit');
  if (edit) items.push({ edit, top: noteTop(byId[edit.dataset.block]) ?? 0 });
  items.sort((x, y) => x.top - y.top);
  let bottom = -Infinity;
  for (const it of items) {
    const n = it.edit || el('div', { class: 'sticky', title: 'Click to edit', onclick: () => noteEditor(byId[it.a.block_id], it.a) }, it.a.note);
    if (!it.edit) layer.append(n);
    const top = Math.max(it.top, bottom + 8);
    n.style.top = `${top}px`;
    bottom = top + n.offsetHeight;
  }
}

function renderMarksList() {
  const list = $('marks-list'); list.replaceChildren();
  $('marks-n').textContent = String(annotations.length);
  if (!annotations.length) { list.append(el('p', { class: 'muted small' }, 'Nothing marked yet. Use the tools at the top: highlight text, mark a region of a figure, or leave a sticky note.')); return; }
  const sorted = [...annotations].sort((a, b) => (byId[a.block_id]?.index ?? 0) - (byId[b.block_id]?.index ?? 0));
  sorted.forEach((a) => {
    const b = byId[a.block_id]; if (!b) return;
    list.append(el('div', { class: 'mark-item', style: { '--c': colorOf(a) }, onclick: () => {
      $('marks').hidden = true;
      goTo(b.p0, 'marks');
    } }, el('b', {}, nameOf(a)), el('div', { class: 'small muted' }, b.label || P.sections.find((x) => x.id === b.section)?.title || ''),
      a.quote ? el('div', { class: 'small', style: 'margin-top:4px' }, `“${a.quote.slice(0, 140)}${a.quote.length > 140 ? '…' : ''}”`) : null,
      a.note ? el('div', { class: 'small muted', style: 'margin-top:4px' }, a.note) : null));
  });
}
$('btn-marks').onclick = () => { $('marks').hidden = !$('marks').hidden; };

// The tutorial: shown the first time someone marks, skippable, and again from the ? button.
const TUTORIAL = [
  { tool: null, title: 'Step 2: mark what was difficult', body: 'You have finished reading. Now go back through the paper and show where it was hard to follow. Nothing you do on this page is tracked — only your marks are saved.' },
  { tool: 'text', title: 'Highlight text', body: 'Select words with the mouse and press “Mark selection”, then choose what made them difficult (or write it in your own words). Click an equation or a table to mark all of it. To mark a whole passage, hover over it and press ✎ Mark whole. Click a mark to adjust it or delete it.' },
  { tool: 'region', title: 'Mark a region', body: 'For figures and tables: drag a box over the part that was hard to understand, or too dense and full of elements, then say what the problem was.' },
  { tool: 'note', title: 'Sticky note', body: 'Click a passage or heading to leave a note beside it, in your own words, about where and why you got stuck.' },
  { tool: null, title: 'When you are done', body: 'Everything you mark is listed under “My marks” (click one to go to it). Turn pages with ‹ Previous / Next › or ← / →. When you have finished, press Close paper → “I have finished marking”.' },
];
function showTutorial(k = 0) {
  const t = TUTORIAL[k];
  document.querySelectorAll('#toolbox .tool').forEach((b) => b.classList.toggle('pulse', b.dataset.tool === t.tool));
  if (t.tool) setTool(t.tool);
  const end = () => { try { localStorage.setItem(`tut-marking-${me.id}`, '1'); } catch (_) {} document.querySelectorAll('#toolbox .pulse').forEach((b) => b.classList.remove('pulse')); setTool('text'); closeModal(); };
  modal(el('div', { class: 'stack tutorial' },
    el('div', { class: 'row' }, el('div', { class: 'step-tag marking' }, 'Step 2 of 2 · Marking'), el('span', { class: 'spacer' }), el('span', { class: 'small muted' }, `${k + 1} / ${TUTORIAL.length}`)),
    el('h2', { style: 'margin:0' }, t.title),
    el('p', { style: 'margin:0' }, t.body),
    el('div', { class: 'dots', 'aria-hidden': 'true' }, TUTORIAL.map((_, i) => el('i', { class: i === k ? 'on' : '' }))),
    el('div', { class: 'row' },
      k < TUTORIAL.length - 1 ? el('button', { class: 'btn', onclick: end }, 'Skip tutorial') : null,
      el('span', { class: 'spacer' }),
      k > 0 ? el('button', { class: 'btn', onclick: () => showTutorial(k - 1) }, '‹ Back') : null,
      el('button', { class: 'btn primary', onclick: () => (k < TUTORIAL.length - 1 ? showTutorial(k + 1) : end()) }, k < TUTORIAL.length - 1 ? 'Next ›' : 'Start marking'))),
  { dismissable: false, wide: true });
}

// ------------------------------------------------------------------ chrome
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => {
  b.closest('.drawer').hidden = true;
}));
function closeAll() {
  if (!$('modal').hidden && $('modal').dataset.dismissable !== 'false') closeModal();
  $('marks').hidden = true; $('mark-pop').hidden = true;
  if ($('note-edit')) { $('note-edit').remove(); layoutNotes(); }
}
function modal(content, { dismissable = true, wide = false } = {}) {
  const m = $('modal');
  m.dataset.dismissable = String(dismissable);
  m.replaceChildren(el('div', { class: `card${wide ? ' wide' : ''}` }, content));
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m && dismissable) closeModal(); };
}
function closeModal() { $('modal').hidden = true; $('modal').replaceChildren(); }

let helpTimer = null;
function showHelp(text, ms = 8000) {
  const h = $('help');
  h.textContent = text || (annotating
    ? 'Pick a tool at the top · ‹ Previous / Next › (or ← / →) turn the page · ? shows the tutorial again'
    : 'Scroll (or ↓ / ↑) to read · ‹ Previous / Next › at the top (or ← / →) turn the page · ? shows how this works');
  h.hidden = false;
  clearTimeout(helpTimer);
  helpTimer = setTimeout(() => { h.hidden = true; }, ms);
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
function throttle(fn, ms) { let last = 0; return (...a) => { const n = Date.now(); if (n - last >= ms) { last = n; fn(...a); } }; }

// ------------------------------------------------------------------ start (last, so every binding above exists)
render();
setGeometry();
fit();
await imagesReady();
if (annotating) await loadAnnotations();
measure();
flow.querySelectorAll('img').forEach((i) => { if (!i.complete) i.addEventListener('load', relayout, { once: true }); });

const firstTime = !preview && !annotating && P.assignment.status === 'not_started';
if (preview) {
  $('phase').textContent = viewOf ? `Annotated copy · ${viewOf} · read only` : `${$('phase').textContent} · preview, nothing saved`;
  $('btn-close').textContent = viewOf ? 'Close' : 'Close preview';
  logger = { log() {}, flush() {}, close() {}, listeners: [] };
} else {
  // The welcome comes before the sitting starts; familiarity is asked once per paper, in reading mode only.
  if (!annotating && (firstTime || P.assignment.familiarity_paper == null)) await welcomeReading({ ask: P.assignment.familiarity_paper == null });
  await startSession();
}
if (annotating) setTool('text');
if (viewOf) {             // their marks only: no tools
  document.querySelectorAll('#toolbox .tool').forEach((b) => { b.hidden = true; });
  document.body.dataset.tool = 'view';
  $('tool-hint').textContent = `${viewOf}'s marks, as they left them. Click a mark to read it.`;
  $('btn-marks').firstChild.textContent = 'Their marks · ';
  $('btn-marks').title = `Everything ${viewOf} marked`;
  document.querySelector('#marks .drawer-head b').textContent = `${viewOf}'s marks`;
}
// Continue where they left off: the page they were on, if that page still
// holds the passage logged with it; otherwise the page where that passage starts.
let start = 0, how = 'start';
const A = P.assignment;
if (A && !annotating && (A.last_page || A.last_block)) {      // marking always starts at the beginning
  how = 'restore';
  const lb = byId[A.last_block];
  const lp = A.last_page ? A.last_page - 1 : null;
  if (lp != null && lp < nPages && (!lb || (lb.p0 <= lp && lb.p1 >= lp))) start = lp;
  else if (lb) start = lb.p0;
}
goTo(start, how, { animate: false, force: true });
doc.focus({ preventScroll: true });
let seenTutorial = false;
try { seenTutorial = !!localStorage.getItem(`tut-marking-${me.id}`); } catch (_) {}
if (annotating && !seenTutorial && !viewOf) showTutorial(0);
else if (!viewOf) showHelp(annotating ? 'Marking: pick a tool at the top. ? shows the tutorial again.' : how === 'restore' && !firstTime ? 'Welcome back — continuing where you left off.' : null);
