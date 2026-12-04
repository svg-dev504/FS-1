// The reader.
//
// The paper fills the window as on arXiv's web version: its sections listed on
// the left, the paper beside them as one long page that scrolls. The
// participant chose at the start of the study how the paper is laid out: one
// column (like arXiv's web page) or two columns: the paper's own PDF, its
// pages one under the other, with each passage found on them (web/js/pdfmap.js)
// so the card moves over the PDF from passage to passage. Clicking a section in the list goes straight
// to it, and every such jump is logged: which section they left, which they
// picked, forwards or back.
// Reading phase (step 1): the passage under the reading line (a little above
// the middle of the window) is shown as a card, so it is clear which passage
// the reader is on; nothing is blurred. In two columns the card is in the
// column the mouse pointer is over (the left one until the pointer has been
// over the right one). Every change of passage is logged, and in two columns
// every change of page. Clicking a figure opens it large with zoom and pan.
// There is no search and no clickable references. Closing asks for
// confirmation; opening the paper again continues at the same passage, as a
// new sitting. Once the end of the paper has been reached the reader may say
// they have finished reading, and the paper moves on to marking.
// Marking (step 2, per paper): one column, or for two columns the paper set on
// printed-size pages in two columns from its web version (marks point at the
// words of the web version, which the PDF does not have), a toolbox to mark text, regions
// of figures/tables (each with the kind of difficulty) and sticky notes beside
// passages, and a short tutorial. Nothing the reader does is logged while
// marking (only when the sitting opens and closes): only the marks are saved.
// The researcher can open a participant's annotated copy, read only, in the
// layout that participant reads in: read.html?paper=…&of=P03.

import { CONFIG, currentTheme, q, requireRole, rpc, sb } from './sb.js';
import { el, toast } from './ui.js';
import { Logger } from './logger.js';
import { loadPaper, pdfUrl, withAssets } from './paper.js';
import { openPdf, pdfOps } from './pdf.js';
import { columnsOf, fitFigures, joinWords, pageGraphics, pageWords, placeUnits } from './pdfmap.js';

const paperId = new URLSearchParams(location.search).get('paper') || '';
const $ = (id) => document.getElementById(id);
const doc = $('doc'), sheet = $('sheet'), flow = $('flow');

let P, cfg, phase, logger, sessionId;
let blocks = [];            // [{id, type, section, el, parts, index, p0, p1}] parts: its pieces (a long passage can run over pages); p0..p1: its pages (two columns)
let heads = [];             // section headings: [{el, id, next}] next: index of the first passage under it
let byId = {};
let labels = [];
let annotations = [];
let annotating = false;
let focusMode = false;      // reading phase: the passage being read is shown as a card
let focus = -1;             // index of the passage in focus
let closing = false;
let layout = 'one';         // 'one' column or 'two' columns on pages

// two columns: pages
let PG = null;              // { w, h, m, gap, font, max_scale }
let pages = [];             // page elements
let nPages = 0, cur = -1;   // cur: the page under the reading line (0-based)
let ranges = [];            // page -> [first block index, last block index]
let base = 1, zoom = 1, scale = 1;
let startHow = 'start';     // how the sitting began: start, or restore (back where they were)
let pdfView = null;         // two columns while reading: the PDF { doc, pages, painted, tasks }
let pdfInfo = null;         // logged with the sitting: shown as the PDF or not, and how much of it was matched
const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const curBlock = () => (focus >= 0 ? blocks[focus].id : null);
const ENLARGE = new Set(['figure', 'table']);   // what opens in the viewer
const partsOf = (b) => b.parts || [b.el];
const pageNo = () => (cur >= 0 ? cur + 1 : null);

// ------------------------------------------------------------------ start
const me = await requireRole('any');
const preview = me.role === 'admin';      // researchers can look at a paper without being logged
const params = new URLSearchParams(location.search);
const viewOf = preview ? params.get('of') : null;     // a participant's annotated copy, read only
let viewWho = null;                                   // and their user id
cfg = { reading_line: 0.4, ref_links: false, headings_visible: true, column_px: 860,
  two_column: { w: 816, h: 1056, margin: 60, gap: 26, font_px: 12, max_scale: 1.7 },
  idle_seconds: 180, heartbeat_seconds: 15, ...(CONFIG.reader || {}) };
try {
  P = await loadPaper(paperId, { assets: true });
  if (preview) {                          // read.html?paper=…&mode=marking previews step 2; &layout=two previews two columns
    phase = params.get('mode') === 'marking' || viewOf ? 'annotation' : 'reading';
    const row = await q(sb.from('papers').select('title').eq('id', paperId));
    if (row.length) P.title = row[0].title;
    layout = params.get('layout') === 'two' ? 'two' : 'one';
    if (viewOf) {
      const who = (await q(sb.from('participants').select('user_id, layout').eq('code', viewOf)))[0];
      viewWho = who?.user_id;
      if (!viewWho) throw new Error(`There is no participant ${viewOf}`);
      if (!params.get('layout')) layout = who.layout === 'two' ? 'two' : 'one';
    }
  } else {
    const mine = (await rpc('my_papers')).find((a) => a.paper_id === paperId);
    if (!mine) throw new Error('This paper is not assigned to you');
    if (mine.status === 'finished') throw new Error('You have finished this paper — thank you');
    P.assignment = mine;
    P.title = mine.title;
    phase = mine.status === 'marking' ? 'annotation' : 'reading';   // the paper's step decides the mode
    layout = me.profile?.layout === 'two' ? 'two' : 'one';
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
document.body.classList.toggle('no-ref-links', !cfg.ref_links);
{ const ph = $('phase'); ph.hidden = false; ph.textContent = annotating ? 'Step 2 · Marking difficulties' : 'Step 1 · Reading'; ph.classList.add(phase); }
$('toolbox').hidden = !annotating;
let sawEnd = !!P.assignment?.reached_end;   // reached the end of the paper (in any sitting): finishing reading is allowed
try { zoom = ZOOMS.includes(+localStorage.getItem('pageZoom')) ? +localStorage.getItem('pageZoom') : 1; } catch (_) {}

// ------------------------------------------------------------------ render
function render() {
  document.body.classList.toggle('two', layout === 'two');
  document.body.classList.toggle('one', layout !== 'two');
  flow.replaceChildren(el('h1', { class: 'doc-title' }, P.title));
  heads = []; blocks = []; byId = {};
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
        heads.push({ el: h, id: s.id, next: i });     // next: the first passage under it
      }
    }
    const node = el('div', { class: 'blk', 'data-id': b.id, 'data-type': b.type, html: withAssets(b.html, P) });
    // Every picture loads now (not lazily), so the layout is measured with their real sizes.
    node.querySelectorAll('img').forEach((im) => { im.loading = 'eager'; });
    // Figures and tables can be enlarged (and zoomed) in the viewer. In the
    // page a table is shown whole, shrunk to the column if it is wider (fitTables).
    if (ENLARGE.has(b.type)) {
      node.append(el('button', { class: 'btn small enlarge', title: 'Enlarge', onclick: (e) => { e.stopPropagation(); openViewer(i, 'button'); } }, '⤢ Enlarge'));
    }
    node.addEventListener('click', (e) => onBlockClick(e, i), true);
    flow.append(node);
    blocks.push({ ...b, el: node, index: i, p0: 0, p1: 0 });
    byId[b.id] = blocks[i];
  });
  renderToc();
}

function onBlockClick(e, i) {
  if (annotating && tool !== 'text' && !e.target.closest('.ann-region, .ann-chip, mark.ann')) { e.preventDefault(); e.stopPropagation(); return; }   // the region and note tools handle clicks; a click on a mark opens it
  const a = e.target.closest('a[data-target]');
  if (a) { e.preventDefault(); e.stopPropagation(); followRef(a, i); return; }
  if (e.target.tagName === 'IMG' && blocks[i].type === 'figure' && !document.body.classList.contains('drawing')) {
    openViewer(i, 'click');
  } else if (!annotating && blocks[i].type === 'table' && !e.target.closest('button')) {
    openViewer(i, 'click');     // while reading, a click on a table enlarges it (while marking, a click marks it)
  }
}

function followRef(a, i) {
  const target = byId[a.dataset.target];
  logger?.log('ref_click', blocks[i].id, { kind: a.dataset.kind, target: a.dataset.target, text: a.textContent.trim().slice(0, 60) });
  if (cfg.ref_links && target) { inputMethod = 'ref'; reveal(target, 'auto'); }
}

// ------------------------------------------------------------------ the list of sections
// As on arXiv: the top-level sections (and appendices) with their numbers; the
// subsections of the section being read open under it, and the section being
// read is highlighted.
const SEC_NUM = /^((?:[0-9]+|[A-Z])(?:\.[0-9]+)*)\.?\s+(.*)$/;
let tocLinks = new Map();   // section id -> its link
function renderToc() {
  const list = $('toc-list'); list.replaceChildren(); tocLinks = new Map();
  const has = new Set(heads.map((h) => h.id));
  const kids = (pid) => P.sections.filter((s) => (s.parent ?? null) === pid && has.has(s.id));
  const item = (s, depth) => {
    const m = SEC_NUM.exec(s.title || '');
    const a = el('a', { href: `#${s.id}`, onclick: (e) => { e.preventDefault(); jumpTo(s.id, e.detail === 0 ? 'key' : 'click'); } },
      el('span', { class: 'n' }, m ? m[1] : ''), el('span', {}, m ? m[2] : s.title));
    tocLinks.set(s.id, a);
    const sub = depth < 2 ? kids(s.id) : [];
    return el('li', { 'data-section': s.id }, a, sub.length ? el('ol', {}, sub.map((c) => item(c, depth + 1))) : null);
  };
  list.append(...kids(null).map((s) => item(s, 1)));
}
// Highlight the section of the passage in focus (and open its subsections).
let tocSec;
function markToc(sid = blocks[focus]?.section ?? null) {
  if (sid === tocSec) return;
  tocSec = sid;
  document.querySelectorAll('#toc a.cur').forEach((a) => a.classList.remove('cur'));
  document.querySelectorAll('#toc li.open').forEach((li) => li.classList.remove('open'));
  const chain = [];
  for (let s = P.sections.find((x) => x.id === sid); s; s = P.sections.find((x) => x.id === s.parent)) chain.unshift(s.id);
  for (const id of chain) tocLinks.get(id)?.closest('li')?.classList.add('open');
  const link = [...chain].reverse().map((id) => tocLinks.get(id)).find(Boolean);
  if (!link) return;
  link.classList.add('cur');
  const t = $('toc'), r = link.getBoundingClientRect(), tr = t.getBoundingClientRect();
  if (tr.height && (r.top < tr.top || r.bottom > tr.bottom)) link.scrollIntoView({ block: 'nearest' });
}
// Going to a section from the list: its first passage comes to the reading
// line and is in focus. Logged as a jump, with where they were.
function jumpTo(sid, method) {
  const h = heads.find((x) => x.id === sid);
  const target = h && blocks[h.next];
  if (!target || !logger) return;     // nothing to do before the sitting has started
  document.body.classList.remove('toc-open');
  if (adjusting) stopAdjust();
  const order = P.sections.map((s) => s.id);
  const fromSec = focusMode ? blocks[focus]?.section ?? null : tocSec ?? null;
  const distance = fromSec != null ? order.indexOf(sid) - order.indexOf(fromSec) : null;
  const sec = P.sections.find((s) => s.id === sid);
  logger.log('section_jump', target.id, { to_section: sid, to_title: (sec?.title || '').slice(0, 120), level: sec?.level ?? null,
    from_section: fromSec, from_block: curBlock(), method, distance,
    dir: distance == null ? null : distance > 0 ? 'forward' : distance < 0 ? 'backward' : 'none', page: pageNo() });
  inputMethod = 'list';
  if (focusMode) {
    reveal(target, 'auto');
    followPage();
    setFocus(target.index, 'list', { via: 'list' });
    // Moves after the jump has settled are the reader's own scrolling again.
    setTimeout(() => { if (inputMethod === 'list') inputMethod = 'scroll'; }, 300);
  } else {
    setScroll(doc.scrollTop + h.el.getBoundingClientRect().top - doc.getBoundingClientRect().top - 16);
    markToc(sid);
  }
}
$('btn-toc').onclick = () => { document.body.classList.toggle('toc-open'); if (document.body.classList.contains('toc-open')) logger?.log('toc_open', curBlock(), {}); };
doc.addEventListener('pointerdown', () => document.body.classList.remove('toc-open'), { passive: true });

// ------------------------------------------------------------------ layout
// A table (or equation) wider than its column is shrunk to fit it, so every
// table is seen whole, without scrolling inside it.
function fitTables(root = flow) {
  for (const t of root.querySelectorAll('.ltx_tabular, table.ltx_equation, table.ltx_equationgroup')) {
    if (t.parentElement.closest('.ltx_tabular')) continue;
    t.style.zoom = '';
    const room = t.parentElement.clientWidth;
    if (room > 0 && t.scrollWidth > room + 1) t.style.zoom = String(Math.max(0.4, room / t.scrollWidth));
  }
}

// One column: the paper at a readable width; zoom makes it larger.
// Two columns: printed-size pages scaled to the width of the window.
function fit() {
  const wrap = sheet.parentElement, cs = getComputedStyle(wrap);
  const room = wrap.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);     // the width the paper has, beside the list of sections
  base = layout === 'two' ? Math.max(0.4, Math.min(room / PG.w, PG.max_scale)) : 1;
  applyScale();
}
function applyScale() {
  scale = base * zoom;
  flow.style.setProperty('--s', scale);
  if (layout === 'two') sheet.style.width = '';
  else { flow.style.zoom = String(scale); sheet.style.width = `min(100%, ${Math.round(cfg.column_px * scale)}px)`; }
  $('zoom-reset').textContent = `${Math.round(zoom * 100)}%`;
  if (pdfView) paintSoon();
}

// Two columns: the passages are poured into pages, in order. A page takes
// passages until the next one does not fit; that one starts the next page
// (with its heading). A passage longer than a page (a long list, the
// references) is cut between its items and runs on over the next pages. Wide
// figures and tables run across both columns, as in a printed paper.
function setGeometry() {
  const t = cfg.two_column;
  PG = { w: t.w, h: t.h, m: t.margin, gap: t.gap, font: t.font_px, max_scale: t.max_scale };
  const st = flow.style;
  st.setProperty('--pw', `${PG.w}px`); st.setProperty('--ph', `${PG.h}px`); st.setProperty('--pm', `${PG.m}px`);
  st.setProperty('--pgap', `${PG.gap}px`); st.setProperty('--pf', `${PG.font}px`);
}
function paginate() {
  const items = [flow.querySelector('.doc-title')];
  for (const b of blocks) {
    for (const x of (b.parts || []).slice(1)) x.remove();
    if (b.splits) unsplit(b);
    b.parts = null; b.el.classList.remove('span'); b.el.style.zoom = '';
  }
  // the title, headings and passages in their order
  const headAt = new Map(); heads.forEach((h) => { if (!headAt.has(h.next)) headAt.set(h.next, []); headAt.get(h.next).push(h.el); });
  blocks.forEach((b) => { items.push(...(headAt.get(b.index) || []), b.el); });
  flow.replaceChildren();
  pages = [];
  const colW = (PG.w - 2 * PG.m - PG.gap) / 2;
  const newPage = () => {
    const cols = el('div', { class: 'pg-cols' });
    const pg = el('div', { class: 'pg', 'data-page': String(pages.length + 1) }, cols);
    flow.append(pg); pages.push(pg);
    return cols;
  };
  const overflows = (cols) => cols.scrollWidth > cols.clientWidth + 1 || cols.scrollHeight > cols.clientHeight + 1;
  let cols = newPage();
  const queue = items.filter(Boolean);
  while (queue.length) {
    const node = queue.shift();
    const b = node.classList.contains('blk') ? byId[node.dataset.id] : null;
    if (b && !node.classList.contains('cont') && ['figure', 'caption', 'table', 'algorithm'].includes(b.type)) {
      const of = b.type === 'caption' ? byId[b.of] : null;
      if (of ? of.el.classList.contains('span') : wideFor(node, colW)) node.classList.add('span');
    }
    cols.append(node);
    fitTables(node);
    if (!overflows(cols)) continue;
    if (cols.childElementCount > 1) {
      // Start a new page with it, and with the heading just before it (a heading never ends a page).
      const prev = node.previousElementSibling;
      const carry = prev && prev.classList.contains('sec-h') && cols.childElementCount > 2 ? [prev, node] : [node];
      cols = newPage();
      cols.append(...carry);
      if (!overflows(cols)) continue;
    }
    // Alone on a page and still too long: cut it between its items, or shrink it.
    if (b && (b.type === 'paragraph' || b.type === 'references')) {
      const rest = splitOff(b, node, cols, overflows);
      if (rest) { queue.unshift(rest); cols = newPage(); continue; }
    }
    if (b) node.style.zoom = String(Math.max(0.35, (cols.clientHeight - 4) / Math.max(1, node.scrollHeight)));
    cols = newPage();
  }
  while (pages.length > 1 && !pages[pages.length - 1].querySelector('.pg-cols').childElementCount) pages.pop().remove();
  nPages = pages.length;
  measurePages();
}
// Which figures and tables run across both columns. The web version does not
// say how wide a figure was in the PDF, so: a figure of several panels side by
// side, or a wide one (at least 1.5 times as wide as tall), runs across; a
// table that does not fit one column runs across.
function wideFor(node, colW) {
  if (node.querySelector('.ltx_flex_figure .ltx_flex_cell + .ltx_flex_cell')) return true;
  const ratio = (im) => { const m = /aspect-ratio:\s*([\d.]+)\s*\/\s*([\d.]+)/.exec(im.getAttribute('style') || ''); return m ? m[1] / m[2] : im.naturalHeight ? im.naturalWidth / im.naturalHeight : 0; };
  const imgs = [...node.querySelectorAll('img')];
  if (imgs.length && Math.max(...imgs.map(ratio)) >= 1.5) return true;
  const t = node.querySelector('.ltx_tabular');
  if (t) { t.style.zoom = ''; return t.scrollWidth > colW * 1.15; }
  return false;
}
// The element holding a passage's items (a list's entries, the references,
// the paragraphs of a theorem): going down from the passage, the first element
// with several children, all of them blocks (never the words of a paragraph).
// Marked once found, so its copies on later pages are found again.
const ITEM = 'li, p, div, dl, dt, dd, ul, ol, section, figure, table, h1, h2, h3, h4, h5, h6';
function itemsOf(root) {
  const marked = root.matches('[data-items]') ? root : root.querySelector('[data-items]');
  if (marked) return marked;
  let n = root;
  while (n && n.children.length === 1) n = n.firstElementChild;
  if (!n || n.children.length < 2 || ![...n.children].every((c) => c.matches(ITEM))) return null;
  n.dataset.items = '1';
  return n;
}
// Move the passage's last items into a copy of it until what is left fits; the
// copy (to go on the next page) is returned. Tools and marks stay on the first piece.
function splitOff(b, node, cols, overflows) {
  const own = [...node.children].filter((c) => c.matches('.enlarge, .mark-tools, .ann-chips, .ann-region'));
  own.forEach((c) => c.remove());
  const box = itemsOf(node);
  if (!box) { node.append(...own); return null; }
  const path = []; for (let n = box; n !== node; n = n.parentElement) path.unshift(n);
  const rest = node.cloneNode(false); rest.classList.add('cont'); rest.classList.remove('focus'); rest.removeAttribute('style');
  let into = rest; for (const n of path) { const c = n.cloneNode(false); c.removeAttribute('id'); into.append(c); into = c; }
  // whole items, with the spaces after them, so the passage's words stay exactly in order
  while (overflows(cols) && box.children.length > 1) { let n; do { n = box.lastChild; into.prepend(n); } while (n.nodeType !== 1); }
  node.append(...own);
  if (!into.children.length) return null;
  rest.addEventListener('click', (e) => onBlockClick(e, b.index), true);
  b.parts = [...(b.parts || [b.el]), rest];
  b.splits = true;
  return rest;
}
// Put a cut passage back together (before pouring the pages again).
function unsplit(b) {
  const parts = b.parts || [b.el];
  const box = itemsOf(b.el);
  if (box) for (const part of parts.slice(1)) { const more = part.querySelector('[data-items]'); if (more) box.append(...more.childNodes); }
  b.splits = false;
}
// Two columns while reading: the paper's PDF. Every page is drawn on a canvas;
// over it, each passage (and figure, caption, table, equation) gets a clear box
// where its words are on the page. The boxes are the passages' parts, so the
// card, the reading line, the pages and the list of sections work as before.
// Falls back to the pages made from the web version if the PDF cannot be
// loaded or too little of it matches.
// The paper's PDF, read once: its pages, their sizes and the words on them.
let pdfText = null;
async function readPdf() {
  if (pdfText) return pdfText;
  const pdf = await openPdf(await pdfUrl(paperId, P.source_ref));
  const pdfPages = [], sizes = [], pageW = [], toView = [];
  for (let k = 1; k <= pdf.numPages; k++) {
    const page = await pdf.getPage(k);
    const vp = page.getViewport({ scale: 1 });
    pdfPages.push(page); sizes.push({ w: vp.width, h: vp.height });
    toView.push((x, y) => vp.convertToViewportPoint(x, y));
    pageW.push(pageWords((await page.getTextContent()).items, toView[k - 1], k - 1));
  }
  return (pdfText = { pdf, pdfPages, sizes, pageW, toView });
}
// Two columns are offered only for a paper printed in two columns. Whether it
// is comes from its PDF (and is remembered in this browser); a paper whose PDF
// cannot be read counts as one column.
let printed = null;    // 1 or 2
async function printedColumns() {
  try { const c = +localStorage.getItem(`fs1-cols-${paperId}`); if (c === 1 || c === 2) return (printed = c); } catch (_) {}
  try {
    const { sizes, pageW } = await readPdf();
    printed = columnsOf(pageW, sizes.map((z) => z.w));
    try { localStorage.setItem(`fs1-cols-${paperId}`, String(printed)); } catch (_) {}
  } catch (x) { console.warn('The PDF could not be read:', x); printed = 1; }
  return printed;
}

async function buildPdf() {
  const t0 = Date.now();
  flow.replaceChildren(el('p', { class: 'muted pdf-loading' }, 'Loading the paper…'));
  try {
    const { pdf, pdfPages, sizes, pageW, toView } = await readPdf();
    const units = blocks.map((b) => ({ index: b.index, id: b.id, type: b.type, text: b.text, of: b.of }));
    const words = joinWords(pageW);
    const { regions, stats } = placeUnits(units, words);
    // figures: narrowed to the pictures and lines their pages draw
    const graphics = new Map();
    for (const k of new Set(units.filter((u) => u.type === 'figure').flatMap((u) => (regions.get(u.index) || []).filter((r) => !r.guessed).map((r) => r.page)))) {
      graphics.set(k, pageGraphics(await pdfPages[k].getOperatorList(), pdfOps(), toView[k], k));
    }
    fitFigures(regions, units, words, graphics);
    pdfInfo = { pdf: true, n_pages: pdf.numPages, ...stats, ms: Date.now() - t0 };
    if (stats.text_units_found < stats.text_units * 0.6) throw new Error(`only ${stats.text_units_found} of ${stats.text_units} passages were found in the PDF`);
    flow.replaceChildren();
    pages = sizes.map((z, k) => {
      const pg = el('div', { class: 'pg pdf', 'data-page': String(k + 1), style: { width: `${z.w}px`, height: `${z.h}px` } },
        el('canvas', { 'aria-hidden': 'true' }), el('div', { class: 'pdf-boxes' }));
      flow.append(pg);
      return pg;
    });
    for (const b of blocks) {
      b.parts = (regions.get(b.index) || []).map((r) => {
        const box = el('div', { class: `blk pdfbox${r.guessed ? ' guessed' : ''}`, 'data-id': b.id, 'data-type': b.type,
          style: { left: `${r.x0 - 7}px`, top: `${r.y0 - 4}px`, width: `${r.x1 - r.x0 + 14}px`, height: `${r.y1 - r.y0 + 8}px` } });
        if (ENLARGE.has(b.type)) { box.title = 'Click to see it large'; box.addEventListener('click', () => openViewer(b.index, 'click')); }
        pages[r.page].querySelector('.pdf-boxes').append(box);
        return box;
      });
    }
    const w = Math.max(...sizes.map((z) => z.w)), h = Math.max(...sizes.map((z) => z.h));
    // the column width the card follows: margins and gap as in a usual two-column paper
    PG = { w, h, m: w * 0.08, gap: w * 0.03, font: 12, max_scale: cfg.two_column.max_scale };
    nPages = pages.length;
    measurePages();
    pdfView = { doc: pdf, pages: pdfPages, painted: new Map(), tasks: new Map() };
    return true;
  } catch (x) {
    console.warn('The PDF is not used:', x);
    pdfInfo = { ...(pdfInfo || {}), pdf: false, why: String(x.message || x).slice(0, 200) };
    for (const b of blocks) b.parts = null;
    pages = []; pdfView = null;
    render();
    return false;
  }
}
// Draw the PDF pages near the one being read, sharp at the current size; let
// go of those far away (a page drawn large takes a lot of memory).
function paintPages() {
  if (!pdfView) return;
  const k0 = cur >= 0 ? cur : 0;
  const sharp = Math.min(4, scale * (devicePixelRatio || 1));
  pages.forEach((pg, k) => {
    const cv = pg.querySelector('canvas');
    if (Math.abs(k - k0) > 3) { if (pdfView.painted.has(k)) { pdfView.tasks.get(k)?.cancel(); cv.width = 0; cv.height = 0; pdfView.painted.delete(k); } return; }
    if (Math.abs(k - k0) > 2 || pdfView.painted.get(k) === sharp) return;
    pdfView.painted.set(k, sharp);
    const vp = pdfView.pages[k].getViewport({ scale: sharp });
    const off = document.createElement('canvas');
    off.width = Math.floor(vp.width); off.height = Math.floor(vp.height);
    pdfView.tasks.get(k)?.cancel();
    const task = pdfView.pages[k].render({ canvas: off, canvasContext: off.getContext('2d'), viewport: vp });
    pdfView.tasks.set(k, task);
    // drawn off screen first, then swapped in, so a page never shows blank while it is redrawn
    task.promise.then(() => { cv.width = off.width; cv.height = off.height; cv.getContext('2d').drawImage(off, 0, 0); }).catch(() => {});
  });
}
const paintSoon = debounce(paintPages, 120);

// Which pages each passage is on (two columns), and the passages on each page.
function measurePages() {
  for (const b of blocks) {
    const ps = partsOf(b).map((x) => pages.indexOf(x.closest('.pg'))).filter((k) => k >= 0);
    b.p0 = ps.length ? Math.min(...ps) : 0; b.p1 = ps.length ? Math.max(...ps) : 0;
  }
  ranges = pages.map((_, k) => {
    const on = blocks.filter((b) => b.p0 <= k && b.p1 >= k);
    return on.length ? [on[0].index, on[on.length - 1].index] : null;
  });
}

async function imagesReady(ms = 8000) {
  const imgs = [...flow.querySelectorAll('img')].filter((i) => !i.complete);
  await Promise.race([
    Promise.all(imgs.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))),
    new Promise((r) => setTimeout(r, ms)),
  ]);
  try { await document.fonts.ready; } catch (_) {}
}

// A late image changes the layout: lay out again and stay with the same passage.
const relayout = debounce(() => {
  if (pdfView) return;
  const keep = curBlock();
  fitTables();
  if (layout === 'two') { paginate(); if (annotating) paintAnnotations(); }
  if (keep && byId[keep]) reveal(byId[keep], 'auto');
}, 400);

// ------------------------------------------------------------------ the passage in focus
// The boxes of a passage on screen: one per column it runs through (and per
// piece, for a passage running over pages).
const colPx = () => ((PG.w - 2 * PG.m - PG.gap) / 2) * scale;
function rectsOf(b) {
  const out = [];
  for (const part of partsOf(b)) {
    let rs = [...part.getClientRects()];
    if (layout === 'two' && rs.some((r) => r.width > colPx() * 2.2)) { const rg = document.createRange(); rg.selectNodeContents(part); rs = [...rg.getClientRects()]; }
    out.push(...rs.filter((r) => r.width > 0 && r.height > 0));
  }
  return out;
}
// The passage's place in the scrolling page (top of its first box, bottom of its last).
function fragment(b) {
  const rs = rectsOf(b);
  if (!rs.length) return null;
  const top0 = doc.getBoundingClientRect().top - doc.scrollTop;
  return { top: Math.min(...rs.map((r) => r.top)) - top0, bottom: Math.max(...rs.map((r) => r.bottom)) - top0 };
}
// Bring a passage to the reading line (a passage taller than the window: its top near the top).
function reveal(b, behavior = 'smooth') {
  const rs = b && rectsOf(b);
  if (!rs || !rs.length) return;
  const r = rs[0], top0 = doc.getBoundingClientRect().top;
  const view = doc.clientHeight, h = r.bottom - r.top;
  const y = h < view * 0.8 ? r.top - top0 - (view - h) * cfg.reading_line : r.top - top0 - 24;
  if (behavior === 'auto') setScroll(Math.max(0, doc.scrollTop + y));
  else doc.scrollTo({ top: Math.max(0, doc.scrollTop + y), behavior });
}

// Two columns: the column a passage starts in ('left' / 'right'); null when it
// runs across both columns or is not on a page.
function columnOf(b) {
  const part = partsOf(b)[0], page = part.closest('.pg');
  if (!page) return null;
  const r = part.getBoundingClientRect(), box = page.getBoundingClientRect();
  if (r.width > colPx() * 1.5) return null;
  return r.left + r.width / 2 < (box.left + box.right) / 2 ? 'left' : 'right';
}
// via 'list': the focus moved because a section was picked in the list.
function setFocus(i, method, { via = null } = {}) {
  if (!focusMode || i < 0 || i >= blocks.length) return;
  if (i === focus && method !== 'start' && method !== 'restore') return;
  const from = focus;
  if (from >= 0) partsOf(blocks[from]).forEach((x) => x.classList.remove('focus'));
  focus = i;
  const b = blocks[i];
  // Two columns: a passage reached without scrolling (a jump, the start, a
  // resume) sets the column followed from now on, until the pointer moves.
  if (layout === 'two' && ['list', 'start', 'restore', 'click'].includes(method)) { column = columnOf(b) || column; colPage = cur; }
  partsOf(b).forEach((x) => x.classList.add('focus'));
  markToc();
  showProgress();
  const distance = from < 0 ? 0 : i - from;
  logger.log('focus', b.id, { from: from >= 0 ? blocks[from].id : null, method, via, distance,
    dir: distance > 0 ? 'forward' : distance < 0 ? 'backward' : 'none', type: b.type, index: i,
    page: layout === 'two' ? pageNo() : null, column: layout === 'two' ? column : null, section: b.section ?? null });
  document.body.dataset.block = b.id;
  if (i === blocks.length - 1) reachedEnd();
}

// The end of the paper is reached when its last passage is in focus (while
// marking: scrolled to the bottom). Logged once; finishing reading needs it.
function reachedEnd() {
  if (sawEnd) return;
  sawEnd = true;
  logger?.log('reached_end', curBlock(), { page: pageNo(), n_pages: nPages || null });
}

// A bar across the top shows how far through the paper the reader is (by the
// passage in focus while reading, by the scroll position while marking).
function showProgress() {
  let pct;
  if (focusMode && focus >= 0) pct = ((focus + 1) / blocks.length) * 100;
  else { const room = doc.scrollHeight - doc.clientHeight; pct = room > 0 ? (doc.scrollTop / room) * 100 : 100; }
  pct = Math.max(0, Math.min(100, pct));
  $('progress-fill').style.width = `${pct.toFixed(1)}%`;
  $('progress').setAttribute('aria-valuenow', String(Math.round(pct)));
}

// The card follows the scrolling: the passage in focus is the last one whose
// top has passed the reading line (the first one, before that). In two
// columns it goes down one column, then the next, as a printed page is read:
// on the page under the reading line, in the column being read. Once the last
// passage of the left column has been in focus, scrolling back up goes on to
// the right column; a new page starts in its left column (going up to the page
// before: in its right column). Clicking a column moves the card there.
let inputMethod = 'scroll';       // what moved the page last: wheel, key, touch, scroll (the scrollbar) or list
let column = 'left', colPage = -1, scrollDir = 0;
let toTop = false;    // just moved on to the right column: the card waits at its top while they scroll up to it
const lineY = () => doc.getBoundingClientRect().top + doc.clientHeight * cfg.reading_line;
function followLine() {
  followPage();
  if (!focusMode || !blocks.length || !logger) return;   // the card is placed when the sitting starts
  const line = lineY();
  let pool = blocks, box = null;
  if (layout === 'two') {
    if (cur < 0 || !ranges[cur]) return;
    pool = blocks.slice(ranges[cur][0], ranges[cur][1] + 1);
    box = pages[cur].getBoundingClientRect();
    if (colPage !== cur) { if (colPage >= 0) column = cur > colPage ? 'left' : 'right'; colPage = cur; toTop = false; }
  }
  const mid = box ? (box.left + box.right) / 2 : 0;
  const across = (r) => r.width > colPx() * 1.5;
  const isLeft = (r) => (r.left + r.right) / 2 < mid;     // by its middle (a card reaches a little past its words)
  // the left column is done: its last passage is in focus and the line has gone back up above it
  if (box && column === 'left' && scrollDir < 0 && focus >= 0) {
    let lastLeft = -1, lastLeftTop = -Infinity;
    for (const b of pool) for (const r of rectsOf(b)) {
      if (r.bottom >= box.top && r.top <= box.bottom && !across(r) && isLeft(r) && r.top > lastLeftTop) { lastLeft = b.index; lastLeftTop = r.top; }
    }
    if (focus === lastLeft && line < lastLeftTop) { column = 'right'; toTop = true; }
  }
  if (scrollDir > 0 || column !== 'right' || !box) toTop = false;
  let pick = -1, pickTop = -Infinity, first = -1, firstTop = Infinity;
  for (const b of pool) {
    for (const r of rectsOf(b)) {
      if (box) {
        if (r.bottom < box.top || r.top > box.bottom) continue;
        if (!across(r) && (column === 'left') !== isLeft(r)) continue;
      }
      if (r.top <= line + 0.5 && r.top >= pickTop) { pick = b.index; pickTop = r.top; }
      if (r.top < firstTop) { first = b.index; firstTop = r.top; }
    }
  }
  if (pick < 0 || toTop) pick = first;     // (first: the top passage of the column being read)
  if (pick >= 0 && pick !== focus) setFocus(pick, inputMethod);
}
// Two columns: the page under the reading line (between pages, the one above). Every change is logged.
function followPage() {
  if (layout !== 'two' || !pages.length) return;
  const line = lineY();
  let k = 0;
  for (let i = 0; i < pages.length; i++) { if (pages[i].getBoundingClientRect().top <= line) k = i; else break; }
  if (k === cur) return;
  const from = cur;
  cur = k;
  const distance = from < 0 ? 0 : k - from;
  logger?.log('page', ranges[k] ? blocks[ranges[k][0]].id : curBlock(), {     // the first passage on the page
    page: k + 1, from: from >= 0 ? from + 1 : null,
    method: from < 0 ? startHow : inputMethod, distance, dir: distance > 0 ? 'forward' : distance < 0 ? 'backward' : 'none', n_pages: nPages, range: ranges[k] });
  if (k === nPages - 1 && !focusMode) reachedEnd();
  document.body.dataset.page = String(k + 1);
}

// ------------------------------------------------------------------ input: wheel, keys, touch, scrolling
let lastTop = 0;
function setScroll(y) { doc.scrollTop = y; lastTop = doc.scrollTop; }
const scrollAcc = { dy: 0, dist: 0, n: 0 };
const wheelAcc = { dy: 0, n: 0 };
doc.addEventListener('scroll', () => {
  const d = doc.scrollTop - lastTop; lastTop = doc.scrollTop;
  if (d) scrollDir = Math.sign(d);
  if (d) { scrollAcc.dy += d; scrollAcc.dist += Math.abs(d); scrollAcc.n += 1; }
  // (scroll events come at most once per frame, so this runs at most once per frame)
  followLine();
  if (pdfView) paintSoon();
  if (!focusMode) { showProgress(); if (doc.scrollTop + doc.clientHeight >= doc.scrollHeight - 4) reachedEnd(); }
}, { passive: true });
doc.addEventListener('pointerdown', (e) => {
  inputMethod = 'scroll';
  // two columns: a click in a column moves the card to that column
  const pg = layout === 'two' && focusMode && e.target.closest?.('.pg');
  if (!pg) return;
  const k = pages.indexOf(pg), r = pg.getBoundingClientRect();
  if (k < 0) return;
  column = e.clientX < (r.left + r.right) / 2 ? 'left' : 'right'; colPage = k; toTop = false;
  inputMethod = 'click';
  followLine();
  inputMethod = 'scroll';
}, { passive: true });
setInterval(() => {
  if (scrollAcc.n || wheelAcc.n) {
    logger?.log('scroll', curBlock(), { dy: Math.round(scrollAcc.dy), dist: Math.round(scrollAcc.dist), n: scrollAcc.n,
      wheel_dy: Math.round(wheelAcc.dy), wheel_n: wheelAcc.n, page: pageNo(), zoom });
    scrollAcc.dy = 0; scrollAcc.dist = 0; scrollAcc.n = 0; wheelAcc.dy = 0; wheelAcc.n = 0;
  }
}, 1000);

window.addEventListener('wheel', (e) => {
  activity();
  if (!$('viewer').hidden) return;              // the viewer handles its own wheel
  if (e.target.closest('.drawer, .modal, .toc')) return;
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * doc.clientHeight : e.deltaY;
  if (e.ctrlKey) { e.preventDefault(); zoomPage(dy < 0 ? 1 : -1, 'ctrl_wheel'); return; }
  wheelAcc.dy += dy; wheelAcc.n += 1;
  inputMethod = 'wheel';
}, { passive: false });

const SCROLL_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', ' ', 'Home', 'End']);
window.addEventListener('keydown', (e) => {
  activity();
  if (!$('viewer').hidden) { viewerKey(e); return; }
  if (adjusting && e.key === 'Escape') { stopAdjust(); return; }
  // No search: the browser's own find is blocked too (a natural reading experience); the attempt is logged.
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); logger?.log('search_open', curBlock(), { blocked: true }); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); zoomPage(1, 'ctrl_key'); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '-') { e.preventDefault(); zoomPage(-1, 'ctrl_key'); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '0') { e.preventDefault(); zoomPage(0, 'ctrl_key'); return; }
  if (e.key === 'Escape') { closeAll(); return; }
  if (e.target.closest?.('input, textarea, select, .modal')) return;
  // Keys scroll the page as in any browser (↓ ↑, Page Down / Up, Space, Home, End).
  if (SCROLL_KEYS.has(e.key)) {
    inputMethod = 'key';
    if (!e.target.closest?.('#doc')) doc.focus({ preventScroll: true });
  } else if (e.key === 'Enter' && focusMode && focus >= 0 && ENLARGE.has(blocks[focus].type) && !e.target.closest?.('a, button')) { e.preventDefault(); openViewer(focus, 'key'); }
});

doc.addEventListener('touchstart', () => { activity(); inputMethod = 'touch'; }, { passive: true });

// ------------------------------------------------------------------ zoom
function zoomPage(dir, method) {
  const from = zoom;
  const i = ZOOMS.indexOf(zoom);
  zoom = dir === 0 ? 1 : ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (i < 0 ? 4 : i) + dir))];
  if (zoom === from) return;
  const keep = curBlock();
  applyScale();
  if (layout === 'one') fitTables();
  if (keep && byId[keep]) reveal(byId[keep], 'auto');
  if (annotating) { drawRegions(); layoutNotes(); }
  try { localStorage.setItem('pageZoom', String(zoom)); } catch (_) {}
  logger?.log('zoom', curBlock(), { target: 'page', from, to: zoom, method, page: pageNo() });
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
setInterval(() => { if (logger && !document.hidden) logger.log('heartbeat', curBlock(), { idle, page: pageNo() }); }, cfg.heartbeat_seconds * 1000);
document.addEventListener('visibilitychange', () => {
  if (closing) return; // the sitting has already ended
  logger?.log('visibility', curBlock(), { state: document.hidden ? 'hidden' : 'visible' });
  if (document.hidden) logger?.flush(); else activity();
});
window.addEventListener('blur', () => !closing && logger?.log('window', curBlock(), { state: 'blur' }));
window.addEventListener('focus', () => logger?.log('window', curBlock(), { state: 'focus' }));
window.addEventListener('resize', debounce(() => {
  logger?.log('resize', curBlock(), { w: innerWidth, h: innerHeight, dpr: devicePixelRatio });
  const keep = curBlock();
  fit();
  if (layout === 'one') fitTables();
  if (keep && byId[keep]) reveal(byId[keep], 'auto');
  if (annotating) { drawRegions(); layoutNotes(); }
}, 300));
window.addEventListener('pagehide', () => {
  if (!logger || closing) return;
  logger.log('session_end', curBlock(), { reason: 'pagehide', page: pageNo() });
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
document.addEventListener('copy', () => { const s = getSelection(); logger?.log('copy', curBlock(), { len: s ? s.toString().length : 0 }); });
document.addEventListener('click', (e) => { const a = e.target.closest('a[href^="http"]'); if (a) logger?.log('link_out', curBlock(), { href: a.href.slice(0, 300) }); });

// ------------------------------------------------------------------ session
async function startSession() {
  const r = await rpc('start_session', { pid: paperId, client: {
    w: innerWidth, h: innerHeight, dpr: devicePixelRatio, ua: navigator.userAgent.slice(0, 300),
    touch: 'ontouchstart' in window, reader: cfg, layout, n_pages: nPages || null } });
  sessionId = r.session_id;
  phase = r.phase;
  // Marking: only the opening and closing of the sitting are saved.
  logger = new Logger(sessionId, { onStatus: connectionStatus, keep: annotating ? new Set(['session_start', 'session_end']) : null });
  logger.log('session_start', null, { phase, layout, w: innerWidth, h: innerHeight, screen_w: screen.width, screen_h: screen.height, dpr: devicePixelRatio, zoom, theme: currentTheme(),
    tz: -new Date().getTimezoneOffset(), n_pages: nPages || null, pages: layout === 'two' ? ranges : null, n_units: blocks.length, reader: cfg, pdf: pdfInfo,
    printed_columns: printed });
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
// The very first time, also how the paper should be laid out: one column or
// two (kept for the whole study). Later sittings: a short "welcome back". The
// ? button shows the instructions again.
const HOW_TO_READ = [
  ['Scroll', 'Read as you normally would: scroll with the mouse wheel, the trackpad or the keys. The passage you are reading is shown as a card.'],
  ['Sections', 'The sections of the paper are listed on the left. Click one to go straight to it.'],
  ['Figures and tables', 'Click a figure or a table to see it large and zoom in.'],
  ['Take breaks', 'Close paper → “Close for now” keeps your place; next time you continue from there.'],
  ['When you are done', 'Once you have reached the end of the paper, Close paper → “I have finished reading”. Step 2 follows: marking what was difficult.'],
];
const HOW_TO_READ_TWO = 'In two columns the card goes down the left column, then the right one, as you read a printed page: when you finish the left column, scroll back up to the top of the right one. Clicking a column also moves the card there.';
function howToList(items) {
  return el('ol', { class: 'howto' }, items.map(([t, d]) => el('li', {}, el('b', {}, t), el('span', {}, d))));
}
async function welcomeReading({ ask, askLayout }) {
  const scale5 = (name, low, high) => el('div', { class: 'scale' }, [1, 2, 3, 4, 5].map((v) =>
    el('label', {}, el('input', { type: 'radio', name, value: v }), v === 1 ? `1 · ${low}` : v === 5 ? `5 · ${high}` : String(v))));
  return new Promise((resolve) => {
    const err = el('p', { class: 'error small', hidden: true }, 'Please answer every question.');
    const form = el('form', { class: 'stack' },
      el('div', { class: 'step-tag' }, 'Step 1 of 2 · Reading'),
      el('h2', { style: 'margin:0' }, 'Welcome to the reading session'),
      el('p', { style: 'margin:0' }, 'Please read this paper the way you normally would, at your own pace. Here is how this page works:'),
      howToList(HOW_TO_READ),
      askLayout ? el('div', { class: 'stack fam' },
        el('p', { style: 'margin:0' }, el('b', {}, 'This paper is printed in two columns. How do you want to read it?'), el('br'),
          el('span', { class: 'small muted' }, 'Pick what you are used to. It stays the same for every paper printed in two columns in this study (papers printed in one column are always shown in one column).')),
        el('div', { class: 'layouts' },
          el('label', {}, el('input', { type: 'radio', name: 'layout', value: 'one' }), el('span', { class: 'lay one', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')),
            el('b', {}, 'One column'), el('span', { class: 'small muted' }, 'like the web version of a paper on arXiv')),
          el('label', {}, el('input', { type: 'radio', name: 'layout', value: 'two' }), el('span', { class: 'lay two', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'), el('i')),
            el('b', {}, 'Two columns'), el('span', { class: 'small muted' }, 'the paper’s own pages, as printed')))) : null,
      ask ? el('div', { class: 'stack fam' },
        el('div', {}, el('p', { style: 'margin:0 0 6px' }, el('b', {}, 'How familiar are you with this paper?')), scale5('paper', 'Never seen it', 'Know it well')),
        el('div', {}, el('p', { style: 'margin:0 0 6px' }, el('b', {}, 'How familiar are you with its topic?')), scale5('topic', 'New to me', 'My own area'))) : null,
      err, el('div', { class: 'row' }, el('span', { class: 'spacer' }), el('button', { class: 'btn primary', type: 'submit' }, 'Start reading')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      if ((askLayout && !fd.get('layout')) || (ask && (!fd.get('paper') || !fd.get('topic')))) { err.hidden = false; return; }
      try {
        if (askLayout) { await rpc('set_layout', { choice: fd.get('layout') }); layout = fd.get('layout'); }
        if (ask) { await rpc('set_familiarity', { pid: paperId, paper_level: +fd.get('paper'), topic_level: +fd.get('topic') }); P.assignment.familiarity_paper = +fd.get('paper'); }
      } catch (x) { err.textContent = x.message; err.hidden = false; return; }
      closeModal();
      resolve();
    });
    modal(form, { dismissable: false, wide: true });
  });
}
function showHowToRead() {
  modal(el('div', { class: 'stack' }, el('div', { class: 'step-tag' }, 'Step 1 of 2 · Reading'), el('h2', { style: 'margin:0' }, 'How to read here'), howToList(HOW_TO_READ),
    layout === 'two' ? el('p', { class: 'small muted', style: 'margin:0' }, HOW_TO_READ_TWO) : null,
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
  clone.classList.remove('blk', 'span', 'focus'); clone.style.zoom = '';
  clone.querySelectorAll('[style*="zoom"]').forEach((n) => { n.style.zoom = ''; });    // a table at its own size, not shrunk to the column
  // A figure: a fixed frame width; the figure fills it and zooming does the rest
  // (an SVG's own size can be thousands of points wide). A table: its own width.
  clone.style.cssText = b.type === 'table' ? 'font-size:1rem;width:max-content;max-width:none;padding:14px 18px;background:#fff'
    : 'font-size:1rem;width:min(1100px, 92vw)';
  clone.querySelectorAll('img').forEach((im) => { im.style.maxHeight = 'none'; });
  content.append(clone);
  $('viewer-label').textContent = b.label || b.type;
  $('viewer').hidden = false;
  V = { i, block: b.id, type: b.type, scale: 1, x: 0, y: 0, opened: Date.now(), maxScale: 1, zoomFrom: null, zoomTimer: null };
  logger?.log('figure_open', b.id, { via, type: b.type, page: pageNo() });
  fitViewer(false);                                   // sized now (reading its size lays it out)...
  requestAnimationFrame(() => { if (V && V.scale === V.base) fitViewer(false); });   // ...and again once drawn, unless zoomed already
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
  if (immediate) { logger?.log('zoom', V.block, { target: V.type, from: +(from / V.base).toFixed(3), to: +(to / V.base).toFixed(3), method }); return; }
  if (V.zoomFrom === null) V.zoomFrom = from;
  V.zoomMethod = method;
  clearTimeout(V.zoomTimer);
  V.zoomTimer = setTimeout(flushZoom, 450);
}
function flushZoom() {
  if (V && V.zoomFrom !== null && Math.abs(V.zoomFrom - V.scale) > 1e-3) logger?.log('zoom', V.block, { target: V.type, from: +(V.zoomFrom / V.base).toFixed(3), to: +(V.scale / V.base).toFixed(3), method: V.zoomMethod });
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
  if (Math.hypot(dx, dy) > 4) logger?.log('pan', V.block, { dx: Math.round(dx), dy: Math.round(dy), scale: +(V.scale / V.base).toFixed(3) });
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
  logger?.log('figure_close', V.block, { via, ms: Date.now() - V.opened, max_scale: +V.maxScale.toFixed(2) });
  V = null;
  $('viewer').hidden = true;
}

// ------------------------------------------------------------------ closing the paper
// Closing asks first. "Close for now" keeps their place (reading) or their
// marks (marking). Reading can be finished once the end of the paper has been
// reached; the paper then opens again straight in marking mode.
async function leave(reason) {
  closing = true;
  if (reason === 'finish' && !preview) {
    try { await rpc(annotating ? 'finish_marking' : 'finish_reading', { pid: paperId }); }
    catch (x) { closing = false; toast(x.message, 8000); return; }
    logger.log('paper_finish', curBlock(), { phase, page: pageNo(), n_pages: nPages || null });
  }
  logger.log('session_end', curBlock(), { reason, page: pageNo() });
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
    canFinish ? null : el('p', { class: 'small muted', style: 'margin:0' }, 'You can say you have finished once you have reached the end of the paper.'));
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
  return partsOf(b).flatMap((part) => [...part.querySelectorAll('img, svg, .ltx_tabular, table:not(.ltx_equation):not(.ltx_equationgroup)')])
    .filter((m) => !m.closest('.mark-tools') && !m.parentElement.closest('.ltx_tabular'));
}

// A passage's words, in order, over all its pieces (a passage can run over
// pages in two columns); the marking tools and labels are not part of them.
const NOT_TEXT = '.mark-tools, .ann-chips, .enlarge';
function textNodes(b) {
  const out = [];
  for (const part of partsOf(b)) {
    const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.parentElement.closest(NOT_TEXT) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n);
  }
  return out;
}
// Where a point in the text (node, offset) is, counted in characters from the start of the passage.
function offsetIn(b, node, off) {
  const at = document.createRange(); at.setStart(node, off); at.collapse(true);
  let pos = 0;
  for (const n of textNodes(b)) {
    if (n === node) return pos + off;
    if (at.comparePoint(n, n.nodeValue.length) > 0) break;     // this text comes after the point
    pos += n.nodeValue.length;
  }
  return pos;
}
function textOffsets(b, range) {
  const start = offsetIn(b, range.startContainer, range.startOffset);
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
    const [s0, s1] = textOffsets(byId[blk.dataset.id], range);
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
  blocks.forEach((b) => partsOf(b).forEach((x) => { x.classList.remove('ann-block'); x.style.removeProperty('--c'); x.normalize(); }));
  for (const a of annotations) {
    const b = byId[a.block_id]; if (!b || a.kind === 'note' || a === adjusting) continue;
    if (a.kind === 'text') wrapRange(b, a.start_offset, a.end_offset, a);
    if (a.kind === 'block') partsOf(b).forEach((x) => { x.classList.add('ann-block'); x.style.setProperty('--c', colorOf(a)); });
    let chips = b.el.querySelector(':scope > .ann-chips');
    if (!chips) { chips = el('div', { class: 'ann-chips' }); b.el.append(chips); }
    chips.append(el('span', { class: 'ann-chip', style: { '--c': colorOf(a) }, title: a.note || '', onclick: (e) => { e.stopPropagation(); markMenu(a, e); } }, nameOf(a)));
  }
  drawRegions();
  layoutNotes();
  renderMarksList();
}

function wrapRange(b, s0, s1, a) {
  let pos = 0; const parts = [];
  for (const n of textNodes(b)) {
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
    const host = media.closest('.blk');
    const box = boxIn(media, host);
    const r = el('div', { class: 'ann-region', title: nameOf(a), style: { '--c': colorOf(a), left: `${box.x + a.region.x * box.w}px`, top: `${box.y + a.region.y * box.h}px`, width: `${a.region.w * box.w}px`, height: `${a.region.h * box.h}px` } });
    r.addEventListener('click', (e) => { e.stopPropagation(); markMenu(a, e); });
    host.append(r);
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
function rangeAt(b, s0, s1) {
  const r = document.createRange(); let pos = 0, started = false, last = null;
  for (const n of textNodes(b)) {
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
    const r = rangeAt(b, s0, s1);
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
      if (!c || !partsOf(b).some((x) => x.contains(c.node)) || c.node.parentElement?.closest(NOT_TEXT)) return;
      const at = offsetIn(b, c.node, c.off);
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
    await replaceMark(a, { start_offset: s0, end_offset: s1, quote: rangeAt(b, s0, s1).toString().trim().slice(0, 4000) });
  });
}

// A box on a figure or table: drag inside it to move it, drag a corner to resize it.
function adjustBox(a, b, region) {
  const media = mediaOf(b)[region.media || 0]; if (!media) return;
  const host = media.closest('.blk');
  const m = boxIn(media, host);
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
  host.append(box); place();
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
    partsOf(target).forEach((x) => x.classList.remove('adj-target'));
    target = byId[blk.dataset.id]; partsOf(target).forEach((x) => x.classList.add('adj-target'));
  };
  startAdjust(a, () => { doc.removeEventListener('click', pick, true); partsOf(target).forEach((x) => x.classList.remove('adj-target')); });
  partsOf(target).forEach((x) => x.classList.add('adj-target'));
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
  const host = m.closest('.blk');
  const mBox = boxIn(m, host);
  const c0 = host.getBoundingClientRect();
  const startPt = { x: (e.clientX - c0.left) / scale, y: (e.clientY - c0.top) / scale };
  const box = el('div', { class: 'region-draw' }); host.append(box);
  const move = (ev) => {
    const c = host.getBoundingClientRect();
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
      reveal(b, 'smooth');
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
  { tool: null, title: 'When you are done', body: 'Everything you mark is listed under “My marks” (click one to go to it). The sections on the left take you to any part of the paper. When you have finished, press Close paper → “I have finished marking”.' },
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
    ? 'Pick a tool at the top · the sections on the left take you to any part · ? shows the tutorial again'
    : 'Scroll to read · the sections on the left take you to any part · ? shows how this works');
  h.hidden = false;
  clearTimeout(helpTimer);
  helpTimer = setTimeout(() => { h.hidden = true; }, ms);
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
function throttle(fn, ms) { let last = 0; return (...a) => { const n = Date.now(); if (n - last >= ms) { last = n; fn(...a); } }; }

// ------------------------------------------------------------------ start (last, so every binding above exists)
// The welcome comes first (before the sitting starts, and before the paper is
// laid out: the very first time it asks for the layout). Familiarity is asked
// once per paper, in reading mode only.
const firstTime = !preview && !annotating && P.assignment.status === 'not_started';
// Two columns only for a paper printed in two columns (found from its PDF);
// asked for the first time such a paper is opened.
if (layout === 'two' || (!preview && !annotating && !me.profile?.layout)) {
  flow.replaceChildren(el('p', { class: 'muted pdf-loading' }, 'Loading the paper…'));
  if (cfg.pdf === false || (await printedColumns()) !== 2) layout = 'one';
}
const askLayout = !preview && !annotating && !me.profile?.layout && printed === 2;
if (!preview && !annotating && (firstTime || askLayout || P.assignment.familiarity_paper == null)) {
  await welcomeReading({ ask: P.assignment.familiarity_paper == null, askLayout });
}
render();
// Two columns while reading: the paper's own PDF (else its web version set on pages).
if (layout === 'two' && !annotating && cfg.pdf !== false && await buildPdf()) fit();
else {
  if (layout === 'two') setGeometry();
  fit();
  await imagesReady();
  if (layout === 'two') { fit(); paginate(); }
  else fitTables();
}
if (annotating) await loadAnnotations();
flow.querySelectorAll('img').forEach((i) => { if (!i.complete) i.addEventListener('load', relayout, { once: true }); });

if (preview) {
  $('phase').textContent = viewOf ? `Annotated copy · ${viewOf} · read only` : `${$('phase').textContent} · preview, nothing saved`;
  $('btn-close').textContent = viewOf ? 'Close' : 'Close preview';
  logger = { log() {}, flush() {}, close() {}, listeners: [] };
} else {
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
// Continue where they left off: the passage they were reading comes to the
// reading line. Marking always starts at the beginning.
const A = P.assignment;
const resumeAt = A && !annotating ? byId[A.last_block] : null;
startHow = resumeAt ? 'restore' : 'start';
if (resumeAt) reveal(resumeAt, 'auto'); else setScroll(0);
followPage();
paintPages();
if (focusMode) {
  const line = lineY();
  let i = resumeAt ? resumeAt.index : 0;
  if (!resumeAt) { for (const b of (layout === 'two' && ranges[cur] ? blocks.slice(ranges[cur][0], ranges[cur][1] + 1) : blocks)) { const r = rectsOf(b)[0]; if (r && r.top <= line) i = b.index; else if (r) break; } }
  setFocus(i, startHow);
} else { showProgress(); markToc(null); }
inputMethod = 'scroll';
doc.focus({ preventScroll: true });
let seenTutorial = false;
try { seenTutorial = !!localStorage.getItem(`tut-marking-${me.id}`); } catch (_) {}
if (annotating && !seenTutorial && !viewOf) showTutorial(0);
else if (!viewOf) showHelp(annotating ? 'Marking: pick a tool at the top. ? shows the tutorial again.' : startHow === 'restore' && !firstTime ? 'Welcome back — continuing where you left off.' : null);
