// The reader.
//
// The paper fills the window as on arXiv's web version: its sections listed on
// the left, the paper beside them as one long page that scrolls, in one
// column for every paper and every participant (from 22 Dec 2026; the
// two-column reader, the paper's own PDF pages, is no longer offered, and its
// code below is no longer reached). Clicking a section in the list goes straight to it, and every such
// jump is logged: which section they left, which they picked, forwards or back.
// Reading phase (step 1): in one column the passage under the reading line (a
// little above the middle of the window) is shown as a card and every change
// of passage is logged. Two columns have no card (which of two columns is
// being read cannot be known); in both layouts, each time the screen stops
// moving, what is on it is logged ('view'), and in two columns every change of
// page. Clicking a figure or table opens it large with zoom and pan. There is
// no search and no clickable references. Closing asks for confirmation;
// opening the paper again continues at the same place, as a new sitting. Once
// the end of the paper has been reached the reader may say they have finished
// reading, and the paper moves on to marking.
// Marking (step 2, per paper): the same paper, a toolbox of six
// tools in two groups (mark words, a whole passage, part of a figure, a whole
// figure; a note on words or on a passage) and a short tutorial. Nothing the
// reader does is logged while marking (only when the sitting opens and
// closes): only the marks are saved. The researcher can open a participant's
// annotated copy, read only: read.html?paper=…&of=P03. Participants see their
// own the same way: a finished paper opens as their annotated copy (nothing is
// logged, and the database refuses changes to a finished paper's marks).

import { CONFIG, currentTheme, q, requireRole, rpc, sb } from './sb.js';
import { el, toast } from './ui.js';
import { Logger } from './logger.js';
import { loadPaper, pdfUrl, withAssets } from './paper.js';
import { openPdf, pdfOps } from './pdf.js';
import { layRules } from './rules.js';
import { columnsOf, fitPrinted, joinWords, pageGraphics, pageWords, placeUnits } from './pdfmap.js';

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
let focusMode = false;      // reading in one column: the passage being read is shown as a card (two columns have none)
let viewTop = null;         // the passage at the top of the screen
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
let pdfView = null;         // two columns: the PDF { doc, pages, painted, tasks }
let pdfMap = null;          // and its words: { words, owner: word -> unit index, unitWords: unit index -> its words }
let pdfInfo = null;         // logged with the sitting: shown as the PDF or not, and how much of it was matched
const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const curBlock = () => (focus >= 0 ? blocks[focus].id : viewTop);
const ENLARGE = new Set(['figure', 'table']);   // what opens in the viewer
const partsOf = (b) => b.parts || [b.el];
const pageNo = () => (cur >= 0 ? cur + 1 : null);

// ------------------------------------------------------------------ start
const me = await requireRole('any');
const preview = me.role === 'admin';      // researchers can look at a paper without being logged
const params = new URLSearchParams(location.search);
let viewOf = preview ? params.get('of') : null;       // whose annotated copy this is, read only (a researcher: any participant's; a participant: their own, once finished)
let viewWho = null;                                   // and their user id
cfg = { reading_line: 0.4, ref_links: false, headings_visible: true, column_px: 860,
  two_column: { w: 816, h: 1056, margin: 60, gap: 26, font_px: 12, max_scale: 1.7 },
  idle_seconds: 180, heartbeat_seconds: 15, ...(CONFIG.reader || {}) };
try {
  P = await loadPaper(paperId, { assets: true });
  if (preview) {                          // read.html?paper=…&mode=marking previews step 2
    phase = params.get('mode') === 'marking' || viewOf ? 'annotation' : 'reading';
    const row = await q(sb.from('papers').select('title').eq('id', paperId));
    if (row.length) P.title = row[0].title;
    if (viewOf) {
      const who = (await q(sb.from('participants').select('user_id').eq('code', viewOf)))[0];
      viewWho = who?.user_id;
      if (!viewWho) throw new Error(`There is no participant ${viewOf}`);
    }
  } else {
    const mine = (await rpc('my_papers')).find((a) => a.paper_id === paperId);
    if (!mine) throw new Error('This paper is not assigned to you');
    if (mine.status === 'finished') { viewOf = me.profile.code; viewWho = me.id; }
    P.assignment = mine;
    P.title = mine.title;
    phase = mine.status === 'marking' || viewOf ? 'annotation' : 'reading';   // the paper's step decides the mode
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
// The marking toolbox is there in both steps: in step 2 a tool is always on;
// while reading, tools are off until the reader picks one (to mark something
// difficult as they read), and off again with the active tool or Esc.
$('toolbox').hidden = false;
document.body.classList.add('has-toolbox');
// What the marks are about: a note under the toolbox in both steps, also in the
// welcome and at the start of the marking tutorial. It names no kind of
// difficulty, so as not to suggest answers.
const MARK_WHAT = 'Mark where the paper was hard to navigate, not where it was badly written.';
const MARK_MEANS = 'These are places where you lost your way or struggled to find what you needed.';
if (!viewOf) {
  $('toolbox').after(el('div', { class: 'mark-what', id: 'mark-what', role: 'note' }, el('span', {}, el('b', {}, MARK_WHAT), ' ', MARK_MEANS)));
  document.body.classList.add('has-mark-what');
}
if (!annotating) document.querySelectorAll('#toolbox .tb-tab').forEach((b) => b.classList.remove('on'));     // no tool on yet
let sawEnd = !!P.assignment?.reached_end;   // the end of the paper was reached (in any sitting): logged once
// "I have finished reading" is offered once the reader has reached the last
// part of the paper: the last main section before the appendix (usually the
// conclusion; the references are skipped), or anything after it. The appendix
// is a section marked as one, or anything after the references. The appendix
// is optional. Remembered for the paper on this browser, and implied by having
// reached the end or by a resume position inside that part.
const nearKey = () => `fs1-near-end-${me.id}-${paperId}`;
let nearEnd = sawEnd;
try { nearEnd = nearEnd || !!localStorage.getItem(nearKey()); } catch (_) {}
let finishFrom = null, finishTitle = '';
function findFinishFrom() {
  const S = P.sections || [];
  const tops = S.filter((x) => (x.parent ?? null) === null && x.category !== 'abstract');
  if (!tops.length || !blocks.length) { finishFrom = 0; return; }
  // the appendix starts at a section marked as one, or at the first section after the references
  const refs = tops.findIndex((x) => x.category === 'references');
  let k = tops.findIndex((x, j) => x.category === 'appendix' || (refs >= 0 && j > refs));
  k = (k < 0 ? tops.length : k) - 1;
  while (k > 0 && tops[k].category === 'references') k -= 1;
  const from = tops[Math.max(0, k)];
  const order = new Map(S.map((x, i) => [x.id, i]));
  const i = blocks.findIndex((b) => (order.get(b.section) ?? -1) >= order.get(from.id));
  finishFrom = i < 0 ? blocks.length - 1 : i;
  finishTitle = from.title || '';
}
function markNear(i) {
  if (nearEnd || i == null || i < 0) return;
  if (finishFrom === null) findFinishFrom();
  if (i < finishFrom) return;
  nearEnd = true;
  try { localStorage.setItem(nearKey(), '1'); } catch (_) {}
}
// Page zoom: one column starts at 150% (easier to read); two columns start
// fitted to the window (100%), as more would push the page off the side.
// The reader's own choice is kept per layout.
const zoomKey = () => `fs1-zoom-${layout}`;
const defaultZoom = () => (layout === 'two' ? 1 : 1.5);
function loadZoom() {
  zoom = defaultZoom();
  try { const z = +localStorage.getItem(zoomKey()); if (ZOOMS.includes(z)) zoom = z; } catch (_) {}
  $('zoom-reset').title = `Back to ${Math.round(defaultZoom() * 100)}% (Ctrl 0)`;
}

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
    // LaTeXML numbers an algorithm's input/output lines (Require, Ensure) “0:”;
    // they have no number in the PDF. Hidden, not removed: the text stays as it is.
    node.querySelectorAll('.ltx_tag_listingline').forEach((t) => { if (t.textContent.trim() === '0:') t.classList.add('unnumbered'); });
    layRules(node);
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
  if (toolsOn()) { if (e.target.closest('a')) e.preventDefault(); return; }   // while a tool is on, clicks are the tools'
  const a = e.target.closest('a[data-target]');
  if (a) { e.preventDefault(); e.stopPropagation(); followRef(a, i); return; }
  if (e.target.tagName === 'IMG' && blocks[i].type === 'figure' && !document.body.classList.contains('drawing')) {
    openViewer(i, 'click');
  } else if (blocks[i].type === 'table' && !e.target.closest('button')) {
    openViewer(i, 'click');     // with no tool on, a click on a table enlarges it (with a tool on, a click marks it)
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
// A label set sideways in a table's first column (LaTeX's \multirow{-n} with
// a turned label) stands over its group of rows and takes no height of its
// own; arXiv's page keeps no row span for it, so it made its own row as tall
// as the label. It is lifted out of the row and stood, centred, over its
// group: its row and the rows above whose first cell is empty, up to a rule.
// With no such rows, or rows too short to hold it, it stays where it is.
function liftSideLabels(t) {
  const rows = t.rows ? [...t.rows] : [];
  for (const row of rows) {
    const cell = row.cells[0];
    if (!cell || cell.rowSpan > 1) continue;
    const inner = cell.querySelector('.ltx_transformed_inner[style*="rotate(-90deg)"], .ltx_transformed_inner[style*="rotate(90deg)"]');
    if (!inner || inner.closest('table') !== t) continue;
    const box = [...cell.children].find((c) => c.contains(inner));
    if (!box) continue;
    const reset = () => { cell.style.position = ''; cell.style.minWidth = ''; box.style.cssText = box.dataset.css || ''; delete cell.dataset.lifted; };
    if (cell.dataset.lifted) reset();
    box.dataset.css = box.style.cssText;
    const need = box.offsetHeight, wide = box.offsetWidth;
    cell.style.position = 'relative';
    cell.style.minWidth = `${wide}px`;
    box.style.position = 'absolute'; box.style.left = '0'; box.style.right = '0'; box.style.display = 'flex'; box.style.justifyContent = 'center';
    // the group: this row and the rows above it whose first cell is empty, up to a rule
    let have = row.offsetHeight, top = row;
    const ruleAbove = (r) => /ltx_border_(t|tt)\b/.test(r.cells[0]?.className || '');
    const empty = (c) => c && !c.textContent.trim() && !c.querySelector('img, svg, math');
    // a header row (in the table's head, of heading cells, or every filled cell bold) is no group's
    const header = (r) => {
      if (r.parentElement.tagName === 'THEAD') return true;
      const full = [...r.cells].filter((c) => c.textContent.trim());
      return full.length > 0 && full.every((c) => c.tagName === 'TH' || c.classList.contains('ltx_th')
        || [...c.querySelectorAll('.ltx_font_bold')].reduce((n, b) => n + b.textContent.trim().length, 0) >= c.textContent.trim().length);
    };
    for (let k = rows.indexOf(row) - 1; k >= 0; k--) {
      if (ruleAbove(top) || !empty(rows[k].cells[0]) || header(rows[k])) break;
      have += rows[k].offsetHeight; top = rows[k];
    }
    if (top === row || have < need) { reset(); continue; }
    box.style.top = `${top.offsetTop - row.offsetTop + (have - need) / 2}px`;
    cell.dataset.lifted = '1';
  }
}

function fitTables(root = flow) {
  // Typed lines (a box of lines set in typewriter type, each ended by hand:
  // a program's input and output, a record) stay one line each, read from the
  // left; where they are longer than the column the box is made smaller to
  // fit, as the paper sets it, rather than its lines broken.
  for (const b of root.querySelectorAll('.ltx_minipage, .ltx_framed')) {
    if (b.parentElement.closest('.typed') || !typedLines(b)) continue;
    b.classList.add('typed');
    b.style.zoom = '';
    const host = b.closest('.blk') || b.parentElement, hs = getComputedStyle(host);
    const room = host.clientWidth - parseFloat(hs.paddingLeft) - parseFloat(hs.paddingRight);
    if (room > 0 && b.scrollWidth > room + 1) b.style.zoom = String(Math.max(0.4, room / b.scrollWidth));
  }
  for (const t of root.querySelectorAll('.ltx_tabular, table.ltx_equation, table.ltx_equationgroup')) {
    if (t.parentElement.closest('.ltx_tabular')) continue;
    t.style.zoom = '';
    if (t.matches('.ltx_tabular')) { liftSideLabels(t); for (const s of t.querySelectorAll('table.ltx_tabular')) liftSideLabels(s); }
    // The room is the passage's width, or the table's container if that has
    // a width of its own (a container that sizes itself to the table, as an
    // inline box does, would never find the table too wide).
    const host = t.closest('.blk') || t.parentElement;
    const hs = getComputedStyle(host);
    let room = host.clientWidth - parseFloat(hs.paddingLeft) - parseFloat(hs.paddingRight);
    if (/^(block|flex|grid|list-item|table-cell)$/.test(getComputedStyle(t.parentElement).display)) room = Math.min(room, t.parentElement.clientWidth);
    const box = t.parentElement.closest('.ltx_tikz_box');      // a box drawn in the paper, beside another
    if (box) { const bs = getComputedStyle(box); room = Math.min(room, box.clientWidth - parseFloat(bs.paddingLeft) - parseFloat(bs.paddingRight)); }
    if (room > 0 && t.scrollWidth > room + 1) t.style.zoom = String(Math.max(0.4, room / t.scrollWidth));
    else if (room > 0 && pictureGrid(t) && t.scrollWidth < room * 0.85) {
      // A grid of pictures keeps the pictures' printed sizes, set for the
      // printed column, which is narrower than the reader's: there it filled
      // its figure, here it sat small in a corner of it. It is enlarged to
      // fill its room, at most twice, and never taller than most of the window.
      const tall = (window.innerHeight / (parseFloat(flow.style.zoom) || 1)) * 0.7;
      const z = Math.min(2, room / t.scrollWidth, t.scrollHeight ? tall / t.scrollHeight : 2);
      if (z > 1.05) t.style.zoom = String(z);
    }
  }
}
// Lines set by hand in typewriter type: a line ended by hand, and most of
// the words typewriter.
function typedLines(b) {
  if (!b.querySelector('br.ltx_break') || b.querySelector('img, svg, .ltx_tabular')) return false;
  const chars = (e) => e.textContent.replace(/\s+/g, '').length;
  const all = chars(b);
  const typed = [...b.querySelectorAll('.ltx_font_typewriter')].filter((x) => !x.parentElement.closest('.ltx_font_typewriter')).reduce((n, x) => n + chars(x), 0);
  return all > 0 && typed / all >= 0.6;
}
// A table that is a grid of pictures (two or more, each cell a picture or a
// short label under or beside one), not a table of results.
function pictureGrid(t) {
  const pics = [...t.querySelectorAll('img')].filter((i) => !i.classList.contains('ltx_icon'));
  if (pics.length < 2) return false;
  return [...t.querySelectorAll('td, th, .ltx_td')].every((c) => c.querySelector('img:not(.ltx_icon)') || c.textContent.trim().length <= 30);
}

// One column: the paper at a readable width; zoom makes it larger.
// Two columns: printed-size pages scaled to the width of the window.
function fit() {
  if (layout === 'two' && !PG) return;      // a resize while the pages are still loading: they are fitted once they are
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
  logViewSoon();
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

// A unit's box on the PDF page, a little larger than what is printed; an
// equation's lines only a little, so the box of one line does not cover the
// line above or below it.
function pdfBoxStyle(r, type) {
  const [px, py] = type === 'equation' ? [4, 1] : [7, 4];
  return { left: `${r.x0 - px}px`, top: `${r.y0 - py}px`, width: `${r.x1 - r.x0 + 2 * px}px`, height: `${r.y1 - r.y0 + 2 * py}px` };
}
async function buildPdf() {
  const t0 = Date.now();
  flow.replaceChildren(el('p', { class: 'muted pdf-loading' }, 'Loading the paper…'));
  try {
    const { pdf, pdfPages, sizes, pageW, toView } = await readPdf();
    const units = blocks.map((b) => ({ index: b.index, id: b.id, type: b.type, text: b.text, of: b.of, label: b.label }));
    const words = joinWords(pageW);
    const { regions, owner, stats } = placeUnits(units, words);
    // tables, figures and display equations: where the pages print them (what
    // each page draws is read once; drawing the page reuses it)
    const graphics = new Map();
    for (let k = 0; k < pdfPages.length; k++) graphics.set(k, pageGraphics(await pdfPages[k].getOperatorList(), pdfOps(), toView[k], k));
    fitPrinted(regions, units, words, owner, pageW, graphics);
    pdfInfo = { pdf: true, n_pages: pdf.numPages, ...stats, ms: Date.now() - t0 };
    if (stats.text_units_found < stats.text_units * 0.6) throw new Error(`only ${stats.text_units_found} of ${stats.text_units} passages were found in the PDF`);
    flow.replaceChildren();
    // a page: the drawn page, the passages' boxes, the marks, and (while
    // marking) its words as clear text over it, so they can be selected
    const jOf = new Map();
    words.forEach((w, j) => w.boxes.forEach((x) => jOf.set(x, j)));
    // an equation is marked whole, never word by word: its glyphs get no selectable text
    const eqBoxes = units.filter((u) => u.type === 'equation').flatMap((u) => (regions.get(u.index) || []).filter((r) => !r.guessed));
    const inEquation = (w) => eqBoxes.some((r) => r.page === w.page && (w.x0 + w.x1) / 2 >= r.x0 - 1 && (w.x0 + w.x1) / 2 <= r.x1 + 1 && (w.y0 + w.y1) / 2 >= r.y0 - 1 && (w.y0 + w.y1) / 2 <= r.y1 + 1);
    pages = sizes.map((z, k) => {
      const pg = el('div', { class: 'pg pdf', 'data-page': String(k + 1), style: { width: `${z.w}px`, height: `${z.h}px` } },
        el('canvas', { 'aria-hidden': 'true' }), el('div', { class: 'pdf-boxes' }), el('div', { class: 'pdf-marks' }),
        textLayer(pageW[k].filter((w) => !inEquation(w)), jOf));     // words to mark (only with a tool on)
      flow.append(pg);
      return pg;
    });
    const unitWords = new Map();
    owner.forEach((u, j) => { if (u >= 0) { if (!unitWords.has(u)) unitWords.set(u, []); unitWords.get(u).push(j); } });
    pdfMap = { words, owner, unitWords, jOf };
    for (const b of blocks) {
      b.parts = (regions.get(b.index) || []).map((r) => {
        const box = el('div', { class: `blk pdfbox${r.guessed ? ' guessed' : ''}`, 'data-id': b.id, 'data-type': b.type,
          style: pdfBoxStyle(r, b.type) });
        if (ENLARGE.has(b.type) && !annotating) { box.title = 'Click to see it large'; box.addEventListener('click', () => { if (!toolsOn()) openViewer(b.index, 'click'); }); }
        pages[r.page].querySelector('.pdf-boxes').append(box);
        return box;
      });
      // an equation of several lines: one frame around all its lines, on which
      // a box (a mark on it, adjusted or drawn) is placed
      b.frame = null;
      const lines = (regions.get(b.index) || []).filter((r) => !r.guessed);
      if (b.type === 'equation' && lines.length) {
        const on = lines.filter((r) => r.page === lines[0].page);
        const u = { x0: Math.min(...on.map((r) => r.x0)), y0: Math.min(...on.map((r) => r.y0)), x1: Math.max(...on.map((r) => r.x1)), y1: Math.max(...on.map((r) => r.y1)) };
        b.frame = el('div', { class: 'pdf-eqframe', 'data-id': b.id, style: pdfBoxStyle(u, b.type) });
        pages[lines[0].page].querySelector('.pdf-boxes').append(b.frame);
      }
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
    pages = []; pdfView = null; pdfMap = null;
    render();
    return false;
  }
}
// A page's words as clear text laid over the drawn page, each at its place and
// stretched to its width, so a selection covers what is seen. data-j: the
// word's place among the paper's words (empty for a mark with no letters).
let measureCtx = null;
function textLayer(pageWordsK, jOf) {
  measureCtx ||= document.createElement('canvas').getContext('2d');
  const tl = el('div', { class: 'tl' });
  for (const w of pageWordsK) {
    const h = Math.max(4, w.y1 - w.y0);
    measureCtx.font = `${h}px sans-serif`;
    const natural = measureCtx.measureText(w.raw).width || 1;
    const span = document.createElement('span');
    span.textContent = `${w.raw} `;
    span.dataset.j = jOf.has(w) ? String(jOf.get(w)) : '';
    span.style.cssText = `left:${w.x0}px;top:${w.y0}px;font-size:${h}px;transform:scaleX(${((w.x1 - w.x0) / natural).toFixed(3)})`;
    tl.append(span);
  }
  return tl;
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
  if (layout === 'two') { paginate(); paintAnnotations(); }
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

// via 'list': the focus moved because a section was picked in the list.
function setFocus(i, method, { via = null } = {}) {
  if (!focusMode || i < 0 || i >= blocks.length) return;
  if (i === focus && method !== 'start' && method !== 'restore') return;
  const from = focus;
  if (from >= 0) partsOf(blocks[from]).forEach((x) => x.classList.remove('focus'));
  focus = i;
  const b = blocks[i];
  partsOf(b).forEach((x) => x.classList.add('focus'));
  markToc();
  showProgress();
  const distance = from < 0 ? 0 : i - from;
  logger.log('focus', b.id, { from: from >= 0 ? blocks[from].id : null, method, via, distance,
    dir: distance > 0 ? 'forward' : distance < 0 ? 'backward' : 'none', type: b.type, index: i,
    page: layout === 'two' ? pageNo() : null, section: b.section ?? null });
  document.body.dataset.block = b.id;
  markNear(i);
  if (i === blocks.length - 1) reachedEnd();
}

// The end of the paper is reached when its last passage is in focus (while
// marking: scrolled to the bottom). Logged once.
function reachedEnd() {
  if (sawEnd) return;
  sawEnd = true;
  nearEnd = true;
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

// The card follows the scrolling (one column): the passage in focus is the
// last one whose top has passed the reading line (the first one, before that).
// Two columns have no card: with two columns side by side, which one is being
// read cannot be known, so only what is on screen is recorded (logView).
let inputMethod = 'scroll';       // what moved the page last: wheel, key, touch, scroll (the scrollbar) or list
const lineY = () => doc.getBoundingClientRect().top + doc.clientHeight * cfg.reading_line;
function followLine() {
  followPage();
  if (!focusMode || !blocks.length || !logger) return;   // the card is placed when the sitting starts
  const line = lineY();
  let pick = -1, pickTop = -Infinity, first = -1, firstTop = Infinity;
  for (const b of blocks) {
    for (const r of rectsOf(b)) {
      if (r.top <= line + 0.5 && r.top >= pickTop) { pick = b.index; pickTop = r.top; }
      if (r.top < firstTop) { first = b.index; firstTop = r.top; }
    }
  }
  if (pick < 0) pick = first;
  if (pick >= 0 && pick !== focus) setFocus(pick, inputMethod);
}

// What is on screen, logged each time the screen stops moving (in both
// layouts): every passage, figure, table or equation at least partly on
// screen, as [id, share of it on screen, share of the screen's height it
// takes]; y and h: where the screen is in the paper and how much of it shows
// (fractions of the paper's length). Logged only when something changed. With
// no card, the passage at the top of the screen is where reading continues.
let lastView = '';
function logView() {
  if (!logger || annotating || preview || document.hidden || !blocks.length) return;
  const top = doc.getBoundingClientRect().top, bottom = top + doc.clientHeight;
  const units = [];
  let topUnit = null;
  for (const b of blocks) {
    const rs = rectsOf(b);
    let area = 0, seen = 0, seenH = 0, startsOn = false;
    for (const r of rs) {
      area += r.width * r.height;
      const v = Math.min(r.bottom, bottom) - Math.max(r.top, top);
      if (v > 0) { seen += r.width * v; seenH += v; if (r.top >= top - 2) startsOn = true; }
    }
    if (seen <= 0 || area <= 0) continue;
    units.push([b.id, Math.round((seen / area) * 100) / 100, Math.round((seenH / doc.clientHeight) * 100) / 100]);
    if (!topUnit && startsOn && (b.type !== 'paragraph' || b.words)) topUnit = b.id;   // not an empty passage
  }
  if (!units.length) return;
  if (!nearEnd) units.forEach((u) => markNear(byId[u[0]]?.index));
  viewTop = topUnit || units[0][0];
  if (!focusMode) markToc(byId[viewTop]?.section ?? null);
  const y = Math.round((doc.scrollTop / doc.scrollHeight) * 10000) / 10000, h = Math.round((doc.clientHeight / doc.scrollHeight) * 10000) / 10000;
  const key = `${units.map((u) => u[0]).join(',')}|${y}`;
  if (key === lastView) return;
  lastView = key;
  logger.log('view', viewTop, { y, h, units, page: pageNo(), focus: focus >= 0 ? blocks[focus].id : null });
}
const logViewSoon = debounce(logView, 400);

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
  if (d) { scrollAcc.dy += d; scrollAcc.dist += Math.abs(d); scrollAcc.n += 1; }
  // (scroll events come at most once per frame, so this runs at most once per frame)
  followLine();
  logViewSoon();
  if (pdfView) paintSoon();
  if (!focusMode) { showProgress(); if (doc.scrollTop + doc.clientHeight >= doc.scrollHeight - 4) reachedEnd(); }
}, { passive: true });
doc.addEventListener('pointerdown', () => { inputMethod = 'scroll'; }, { passive: true });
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
  if (e.key === 'Escape') { if (!annotating && toolsOn() && $('modal').hidden && !$('note-edit') && $('mark-pop').hidden) toolsOff(); closeAll(); return; }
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
  zoom = dir === 0 ? defaultZoom() : ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (i < 0 ? ZOOMS.indexOf(1) : i) + dir))];
  if (zoom === from) return;
  const keep = curBlock();
  applyScale();
  if (layout === 'one') fitTables();
  if (keep && byId[keep]) reveal(byId[keep], 'auto');
  drawRegions(); layoutNotes();
  try { localStorage.setItem(zoomKey(), String(zoom)); } catch (_) {}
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
  drawRegions(); layoutNotes();
}, 300));
window.addEventListener('pagehide', () => {
  if (!logger || closing) return;
  logger.log('session_end', curBlock(), { reason: 'pagehide', page: pageNo() });
  logger.close();
});
document.addEventListener('selectionchange', debounce(() => {
  const s = getSelection();
  if (!s || s.isCollapsed) { $('mark-pop').hidden = true; return; }
  if (toolsOn()) { if (!viewOf) showMarkPop(s); return; }
  const blk = s.anchorNode && s.anchorNode.parentElement?.closest('.blk');
  if (blk) logger?.log('selection', blk.dataset.id, { len: s.toString().length });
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
// Later sittings: a short "welcome back". The (i) button shows the
// instructions again.
const HOW_TO_READ = [
  ['Scroll', 'Read as you normally would: scroll with the mouse wheel, the trackpad or the keys. The passage you are reading is shown as a card.'],
  ['Sections', 'The sections of the paper are listed on the left. Click one to go straight to it.'],
  ['Figures and tables', 'Click a figure or a table to see it large and zoom in.'],
  ['Mark what is difficult', 'Mark as you read, or at the end after reading (step 2), whichever suits you. To mark, pick a tab in the toolbox at the top: Text, Equation, Table or Figure.'],
  ['What to mark', `${MARK_WHAT} ${MARK_MEANS}`],
  ['Take breaks', 'Close paper → “Close for now” keeps your place; next time you continue from there.'],
  ['When you are done', 'Once you have reached the last section before the appendix (usually the conclusion), Close paper → “I have finished reading”. The appendix is optional. Step 2 follows: marking what was difficult.'],
];
// How to read the paper, by who chose it (my_papers.reading_as): a paper the
// participant picked is read as its author would before submitting it; a paper
// given to them, as a reviewer would. Shown the first time the paper is opened
// and again under the (i) button.
const PERSONA = {
  reviewer: ['Read as a reviewer', 'Imagine you are reviewing this paper. Read it carefully and critically: check that each claim is supported, and that the equations, figures and tables show what the text says they show.'],
  author: ['Read as its author', 'Imagine you are the author of this paper, checking it before submission. Read it closely, line by line, as if proofreading: look for anything a reader could misread or find hard to follow.'],
};
const personaOf = () => PERSONA[P.assignment?.reading_as] || null;
const personaKey = () => `fs1-persona-${me.id}-${paperId}`;
function personaBox() {
  const p = personaOf(); if (!p) return null;
  return el('div', { class: 'persona' }, el('b', {}, p[0]), el('p', {}, p[1]));
}
function personaShown() { try { localStorage.setItem(personaKey(), '1'); } catch (_) {} }
function personaSeen() { try { return !!localStorage.getItem(personaKey()); } catch (_) { return true; } }
function howToList(items) {
  return el('ol', { class: 'howto' }, items.map(([t, d]) => el('li', {}, el('b', {}, t), el('span', {}, d))));
}
async function welcomeReading({ ask }) {
  const scale5 = (name, low, high) => el('div', { class: 'scale' }, [1, 2, 3, 4, 5].map((v) =>
    el('label', {}, el('input', { type: 'radio', name, value: v }), v === 1 ? `1 · ${low}` : v === 5 ? `5 · ${high}` : String(v))));
  return new Promise((resolve) => {
    const err = el('p', { class: 'error small', hidden: true }, 'Please answer every question.');
    const form = el('form', { class: 'stack' },
      el('div', { class: 'step-tag' }, 'Step 1 of 2 · Reading'),
      el('h2', { style: 'margin:0' }, 'Welcome to the reading session'),
      personaBox(),
      el('p', { style: 'margin:0' }, 'Read at your own pace. Here is how this page works:'),
      howToList(HOW_TO_READ),
      ask ? el('div', { class: 'stack fam' },
        el('div', {}, el('p', { style: 'margin:0 0 6px' }, el('b', {}, 'How familiar are you with this paper?')), scale5('paper', 'Never seen it', 'Know it well')),
        el('div', {}, el('p', { style: 'margin:0 0 6px' }, el('b', {}, 'How familiar are you with its topic?')), scale5('topic', 'New to me', 'My own area'))) : null,
      err, el('div', { class: 'row' }, el('span', { class: 'spacer' }), el('button', { class: 'btn primary', type: 'submit' }, 'Start reading')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      if (ask && (!fd.get('paper') || !fd.get('topic'))) { err.hidden = false; return; }
      try {
        if (ask) { await rpc('set_familiarity', { pid: paperId, paper_level: +fd.get('paper'), topic_level: +fd.get('topic') }); P.assignment.familiarity_paper = +fd.get('paper'); }
      } catch (x) { err.textContent = x.message; err.hidden = false; return; }
      personaShown();
      closeModal();
      resolve();
    });
    modal(form, { dismissable: false, wide: true });
  });
}
function showHowToRead() {
  modal(el('div', { class: 'stack' }, el('div', { class: 'step-tag' }, 'Step 1 of 2 · Reading'), el('h2', { style: 'margin:0' }, 'How to read here'), personaBox(), howToList(HOW_TO_READ),
    el('div', { class: 'row' }, el('button', { class: 'btn', onclick: () => { closeModal(); showTutorial(0); } }, 'How to mark'),
      el('span', { class: 'spacer' }), el('button', { class: 'btn primary', onclick: closeModal }, 'Back to the paper'))), { wide: true });
}
// A paper opened before these instructions existed: how to read it, once.
function showPersonaOnce() {
  const p = personaOf(); if (!p || personaSeen()) return false;
  modal(el('div', { class: 'stack' }, el('div', { class: 'step-tag' }, 'Step 1 of 2 · Reading'), personaBox(),
    el('p', { style: 'margin:0' }, 'Mark what you find difficult as you read, or at the end after reading (step 2), whichever suits you.'),
    el('div', { class: 'row' }, el('span', { class: 'spacer' }), el('button', { class: 'btn primary', onclick: () => { personaShown(); closeModal(); markingTutorialOnce(); } }, 'Continue'))),
  { dismissable: false, wide: true });
  return true;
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
  if (immediate) { logger?.log('zoom', V.block, { target: V.type, from: +(from / (V.base || 1)).toFixed(3), to: +(to / (V.base || 1)).toFixed(3), method }); return; }
  if (V.zoomFrom === null) V.zoomFrom = from;
  V.zoomMethod = method;
  clearTimeout(V.zoomTimer);
  V.zoomTimer = setTimeout(flushZoom, 450);
}
function flushZoom() {
  if (V && V.zoomFrom !== null && Math.abs(V.zoomFrom - V.scale) > 1e-3) logger?.log('zoom', V.block, { target: V.type, from: +(V.zoomFrom / (V.base || 1)).toFixed(3), to: +(V.scale / (V.base || 1)).toFixed(3), method: V.zoomMethod });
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
// marks (marking). Reading can be finished once the last part of the paper
// has been reached (markNear; the appendix is optional); the paper then opens
// again straight in marking mode.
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
      el('p', { style: 'margin:0' }, 'The paper is then complete and closes. You can still open it to see your marks, but not change them. Thank you!'),
      el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: () => leave('finish') }, 'Yes, I am done'), el('span', { class: 'spacer' }), el('button', { class: 'btn', onclick: closeModal }, 'Keep marking')))
    : el('div', { class: 'stack' }, el('h2', { style: 'margin:0' }, 'Finished reading?'),
      el('p', { style: 'margin:0' }, 'Next comes step 2: you go back through the paper and mark what you found difficult. You will not return to reading mode for this paper.'),
      el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: () => leave('finish') }, 'Yes, go to marking'), el('span', { class: 'spacer' }), el('button', { class: 'btn', onclick: closeModal }, 'Not yet')));
  modal(box);
}
$('btn-close').onclick = () => {
  if (preview || viewOf) { location.href = preview ? 'admin.html' : 'home.html'; return; }
  if (!annotating && !nearEnd && P.assignment?.last_index != null) markNear(P.assignment.last_index);
  const canFinish = annotating || nearEnd;
  if (finishFrom === null) findFinishFrom();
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
    canFinish ? null : el('p', { class: 'small muted', style: 'margin:0' },
      `You can finish reading once you have reached ${finishTitle ? `“${finishTitle.replace(/^\d+(\.\d+)*\.?\s+/, '')}”, ` : ''}the last section before the appendix. The appendix is optional.`));
  modal(box);
};

// ------------------------------------------------------------------ marking (step 2)
// The toolbox has a tab for each kind of thing in a paper, and each tab its
// own tools, one active at a time:
//   Text:     Words (select words, then mark them) · Whole passage (click it) ·
//             Note (select words, or click a passage or heading);
//   Equation: Whole equation (click it, or drag a box around it) · Part of it
//             (drag a box) · Note (click it);
//   Table:    Whole table (click it, or drag a box around it) · Rows or
//             columns (drag a box over them) · Note (click it);
//   Figure:   Whole figure (click it, or drag a box around it) · Part of a
//             figure (drag a box) · Note (click it).
// On the PDF a box can be drawn anywhere on the page, so a table, equation or
// figure that has no box of its own (two tables in one box, an equation that
// was not found) can still be marked: the box belongs to the unit of the
// tab's kind it covers most, else the nearest one on that page.
// Clicking something of another kind offers that kind's tools.
// Marks are drawn over the paper (boxes behind the words, one per line), never
// inside its text, so equations and names keep their layout. The paper is the
// web version (one column) or the PDF's own pages (two columns); a mark made on
// the PDF keeps the PDF words it covers. Previews by the researcher show the
// tools but save nothing.
const TABS = {
  text: [['words', '🖍', 'Words'], ['whole', '¶', 'Whole passage'], ['note', '🗒', 'Note']],
  equation: [['whole', '▣', 'Whole equation'], ['part', '⬚', 'Part of it'], ['note', '🗒', 'Note']],
  table: [['whole', '▣', 'Whole table'], ['cells', '▦', 'Rows or columns'], ['note', '🗒', 'Note']],
  figure: [['whole', '▣', 'Whole figure'], ['part', '⬚', 'Part of a figure'], ['note', '🗒', 'Note']],
};
const TOOL_HINT = {
  'text-words': 'Select words, then press “Mark selection”.',
  'text-whole': 'Click a passage to mark all of it.',
  'text-note': 'Select words, or click a passage or heading, to leave a note.',
  'equation-whole': 'Click an equation to mark all of it. If it has no box of its own, drag a box around it.',
  'equation-part': 'Drag a box over the part of an equation that was hard.',
  'equation-note': 'Click an equation to leave a note beside it.',
  'table-whole': 'Click a table to mark all of it. If two tables share one box, drag a box around the one you mean.',
  'table-cells': 'Drag a box over the rows or columns you mean.',
  'table-note': 'Click a table to leave a note beside it.',
  'figure-whole': 'Click a figure to mark all of it. If its box is wrong, drag a box around it.',
  'figure-part': 'Drag a box over the part of the figure that was hard.',
  'figure-note': 'Click a figure to leave a note beside it.',
};
const VISUAL_UNIT = new Set(['figure', 'table', 'algorithm']);
const TAB_TYPES = { equation: new Set(['equation']), table: new Set(['table']), figure: new Set(['figure', 'algorithm']) };
const tabOf = (b) => Object.keys(TAB_TYPES).find((t) => TAB_TYPES[t].has(b.type)) || 'text';
const nounOf = (b) => (tabOf(b) === 'text' ? 'passage' : b.type);
let tab = 'text', tool = 'words';
const lastTool = {};
const toolsOn = () => tool !== null;
function setTab(t, k = lastTool[t] || TABS[t][0][0]) {
  if (adjusting) stopAdjust();
  closeFigPop();
  // while reading, the first tool picked on a paper shows the marking tutorial first
  if (!annotating && !viewOf && !preview && !inTutorial && !tutorialSeen()) { showTutorial(0, () => setTab(t, k)); return; }
  tab = t; tool = k; lastTool[t] = k;
  document.body.classList.add('tools');
  document.querySelectorAll('#toolbox .tb-tab').forEach((b) => { const on = b.dataset.tab === t; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
  $('tb-tools').replaceChildren(...TABS[t].map(([id, ic, name]) => el('button', { class: `tool${id === k ? ' on' : ''}`, type: 'button', 'data-tool': id,
    'aria-pressed': String(id === k), title: TOOL_HINT[`${t}-${id}`], onclick: () => (!annotating && id === tool && t === tab ? toolsOff() : setTab(t, id)) }, el('span', { class: 'ic', 'aria-hidden': 'true' }, ic), name)),
    annotating ? '' : el('button', { class: 'tool stop', type: 'button', onclick: () => toolsOff() }, '✕ Back to reading'));
  document.body.dataset.tab = t;
  document.body.dataset.tool = `${t}-${k}`;
  $('tool-hint').textContent = TOOL_HINT[`${t}-${k}`] || '';
  $('mark-pop').hidden = true;
  getSelection()?.removeAllRanges();
}
// While reading: no tool on, so the paper behaves as when reading (a click on a
// figure or table enlarges it). The tabs stay, to pick a tool at any time.
function toolsOff() {
  if (annotating) return;
  if (adjusting) stopAdjust();
  closeFigPop();
  tool = null;
  document.body.classList.remove('tools');
  document.querySelectorAll('#toolbox .tb-tab').forEach((b) => { b.classList.remove('on'); b.setAttribute('aria-selected', 'false'); });
  $('tb-tools').replaceChildren(el('span', { class: 'small muted tb-off' }, 'To mark something difficult, pick a tab. You can also mark at the end, after reading.'));
  document.body.dataset.tab = '';
  document.body.dataset.tool = 'none';
  $('tool-hint').textContent = '';
  $('mark-pop').hidden = true;
}
document.querySelectorAll('#toolbox .tb-tab').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });

async function loadAnnotations() {
  labels = await q(sb.from('labels').select('*').eq('active', true).order('sort'));
  if (viewOf) {
    annotations = await q(sb.from('annotations').select('*').eq('participant_id', viewWho).eq('paper_id', paperId).is('deleted_at', null).order('created_at'));
  } else {
    annotations = preview ? [] : await q(sb.from('annotations').select('*').eq('paper_id', paperId).is('deleted_at', null).order('created_at'));
  }
  paintAnnotations();
  addEventListener('resize', debounce(() => { if (!pdfView) paintAnnotations(); }, 250));
}
function labelOf(a) { return labels.find((l) => l.id === a.label_id); }
function colorOf(a) { return a.kind === 'note' ? 'var(--note)' : labelOf(a)?.color || '#555'; }
function nameOf(a) { return a.kind === 'note' ? 'Sticky note' : a.custom_label ? (labelOf(a) ? `${labelOf(a).name} · ${a.custom_label}` : a.custom_label) : (labelOf(a)?.name || 'Mark'); }

// What a box can be drawn on: the pictures and tables of a figure or table
// unit (on the PDF: its box on the page), and an equation as a whole (on the
// PDF: the frame around its lines).
function mediaOf(b) {
  if (pdfView) return VISUAL_UNIT.has(b.type) ? partsOf(b) : b.type === 'equation' ? (b.frame ? [b.frame] : partsOf(b)) : [];
  if (b.type === 'equation') return partsOf(b);
  return partsOf(b).flatMap((part) => [...part.querySelectorAll('img, svg, .ltx_tabular, table:not(.ltx_equation):not(.ltx_equationgroup)')])
    .filter((m) => !m.closest('.mark-tools') && !m.parentElement.closest('.ltx_tabular'));
}

// The unit under a click: the passage box it is in (on the PDF, the smallest
// passage box around the point, since the words lie over the boxes).
function blkAt(e) {
  const hit = e.target.closest?.('.blk');
  if (hit) return byId[hit.dataset.id] || null;
  if (!pdfView) return null;
  let best = null, area = Infinity;
  for (const box of flow.querySelectorAll('.pdfbox')) {
    const r = box.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) continue;
    if (r.width * r.height < area) { area = r.width * r.height; best = box; }
  }
  return best ? byId[best.dataset.id] : null;
}

// ---- words of the web version: counted in characters from the start of the passage
const NOT_TEXT = '.mark-tools, .ann-chips, .enlarge, .ann-hl';
function textNodes(b) {
  const out = [];
  for (const part of partsOf(b)) {
    const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.parentElement.closest(NOT_TEXT) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n);
  }
  return out;
}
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
const textLength = (b) => textNodes(b).reduce((s, n) => s + n.nodeValue.length, 0);

// ---- words of the PDF: each word on the page is a clear span over the drawn page
// (data-j: its place among the paper's words), so it can be selected.
function pdfWordsOf(unitIndex) { return pdfMap?.unitWords.get(unitIndex) || []; }
function wordText(j) { return pdfMap.words[j].boxes.map((x) => x.raw).join(' '); }
function spanAt(node, off, atEnd) {
  let n = node;
  if (node.nodeType !== 3) n = atEnd ? node.childNodes[off - 1] || node : node.childNodes[off] || node;
  else if (atEnd && off === 0) n = node.parentElement.previousElementSibling;
  else n = node.parentElement;
  return n?.closest?.('.tl span') || null;
}
function nearJ(span, step) {
  for (let s = span; s; s = step > 0 ? s.nextElementSibling : s.previousElementSibling) if (s.dataset.j !== '') return +s.dataset.j;
  return null;
}

// What a selection covers: one passage (the one it starts in), as characters
// of the web version or as words of the PDF.
function selectionDraft(range) {
  if (pdfView) {
    const a = spanAt(range.startContainer, range.startOffset, false), z = spanAt(range.endContainer, range.endOffset, true);
    if (!a || !z) return null;
    const j0 = nearJ(a, 1), j1 = nearJ(z, -1);
    if (j0 == null || j1 == null || j1 < j0) return null;
    let u = -1;
    for (let j = j0; j <= j1 && u < 0; j++) u = pdfMap.owner[j];
    const b = blocks[u]; if (!b) return null;
    const mine = pdfWordsOf(u), keep = mine.filter((j) => j >= j0 && j <= j1);
    if (!keep.length) return null;
    const before = mine.filter((j) => j < keep[0]).map(wordText).join(' ');
    const quote = keep.map(wordText).join(' ');
    const s0 = before ? before.length + 1 : 0;
    return { block_id: b.id, start_offset: s0, end_offset: s0 + quote.length, quote: quote.slice(0, 4000), region: { pdf: [keep[0], keep[keep.length - 1]] } };
  }
  const startNode = range.startContainer.nodeType === 3 ? range.startContainer : range.startContainer.childNodes[range.startOffset] || range.startContainer;
  const blk = startNode.parentElement?.closest('.blk') || startNode.closest?.('.blk');
  const b = blk && byId[blk.dataset.id]; if (!b) return null;
  const s0 = offsetIn(b, range.startContainer, range.startOffset);
  const s1 = partsOf(b).some((x) => x.contains(range.endContainer)) ? offsetIn(b, range.endContainer, range.endOffset) : textLength(b);
  if (s1 <= s0) return null;
  const quote = rangeAt(b, s0, s1).toString().replace(/\s+/g, ' ').trim();
  return quote ? { block_id: b.id, start_offset: s0, end_offset: s1, quote: quote.slice(0, 4000) } : null;
}

// ---- drawing words as boxes, one per line, in the coordinates of where they are drawn
// Web version: the pieces of text, each with its box; a piece of a formula is
// put on the line of its whole formula (raised and lowered parts stay with it).
function htmlLines(b, s0, s1) {
  const pieces = []; let pos = 0;
  for (const n of textNodes(b)) {
    const len = n.nodeValue.length, a0 = Math.max(s0, pos), a1 = Math.min(s1, pos + len);
    if (a0 < a1 && n.nodeValue.slice(a0 - pos, a1 - pos).trim()) {
      const r = document.createRange(); r.setStart(n, a0 - pos); r.setEnd(n, a1 - pos);
      const math = n.parentElement.closest('math, .ltx_Math, .katex');
      const anchor = math ? math.getBoundingClientRect() : null;
      const host = n.parentElement.closest('.blk');
      for (const q of r.getClientRects()) if (q.width > 0.5 && q.height > 0.5) pieces.push({ host, q, a: anchor || q, plain: !math });
    }
    pos += len; if (pos >= s1) break;
  }
  const out = [];
  for (const host of new Set(pieces.map((p) => p.host))) {
    const mine = pieces.filter((p) => p.host === host);
    // the lines: from plain words (or, with none, from the formulas)
    const bands = [];
    const src = mine.some((p) => p.plain) ? mine.filter((p) => p.plain) : mine;
    for (const p of [...src].sort((x, y) => x.a.top - y.a.top)) {
      const band = bands.find((l) => Math.min(l.bottom, p.a.bottom) - Math.max(l.top, p.a.top) > 0.5 * Math.min(l.bottom - l.top, p.a.height));
      if (band) { band.top = Math.min(band.top, p.a.top); band.bottom = Math.max(band.bottom, p.a.bottom); } else bands.push({ top: p.a.top, bottom: p.a.bottom });
    }
    bands.sort((x, y) => x.top - y.top);
    const lines = bands.map((l) => ({ ...l, left: Infinity, right: -Infinity }));
    for (const p of mine) {
      const mid = (p.a.top + p.a.bottom) / 2;
      const l = lines.reduce((best, x) => (Math.abs((x.top + x.bottom) / 2 - mid) < Math.abs((best.top + best.bottom) / 2 - mid) ? x : best), lines[0]);
      l.left = Math.min(l.left, p.q.left); l.right = Math.max(l.right, p.q.right);
      l.top = Math.min(l.top, p.a.top); l.bottom = Math.max(l.bottom, p.a.bottom);
    }
    // lines that would overlap meet half way
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].top < lines[i - 1].bottom) { const m = (lines[i].top + lines[i - 1].bottom) / 2; lines[i - 1].bottom = m; lines[i].top = m; }
    }
    const h = host.getBoundingClientRect();
    for (const l of lines) {
      if (!(l.right > l.left)) continue;
      out.push({ host, x: (l.left - h.left) / scale - host.clientLeft - 1, y: (l.top - h.top) / scale - host.clientTop - 1, w: (l.right - l.left) / scale + 2, h: (l.bottom - l.top) / scale + 2 });
    }
  }
  return out;
}
// PDF: the boxes of the words, joined line by line, in the page's own pixels.
function pdfLines(u, j0, j1) { return pdfBoxLines(pdfWordsOf(u).filter((j) => j >= j0 && j <= j1).flatMap((j) => pdfMap.words[j]?.boxes || [])); }
function pdfBoxLines(boxes) {
  // a word joins the line it overlaps in the same column: a raised or lowered
  // symbol (an index, an exponent) stays on its line instead of making one,
  // and the symbols between words (=, braces) are covered with them
  const side = (b) => ((b.x0 + b.x1) / 2 < parseFloat(pages[b.page].style.width) / 2 ? 0 : 1);
  const lines = [];
  for (const w of boxes) {
    const l = lines.find((q) => q.page === w.page && side(q) === side(w) && Math.min(q.y1, w.y1) - Math.max(q.y0, w.y0) > 0.3 * Math.min(q.y1 - q.y0, w.y1 - w.y0));
    if (l) { l.x0 = Math.min(l.x0, w.x0); l.x1 = Math.max(l.x1, w.x1); l.y0 = Math.min(l.y0, w.y0); l.y1 = Math.max(l.y1, w.y1); }
    else lines.push({ page: w.page, x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1 });
  }
  // lines of one column that would overlap meet half way
  lines.sort((a, b) => a.page - b.page || a.y0 - b.y0);
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i];
    const p = lines.slice(0, i).reverse().find((q) => q.page === l.page && Math.min(q.x1, l.x1) > Math.max(q.x0, l.x0));
    if (p && l.y0 < p.y1 && l.y0 > p.y0) { const m = (l.y0 + p.y1) / 2; p.y1 = m; l.y0 = m; }
  }
  return lines.map((l) => ({ host: pages[l.page].querySelector('.pdf-marks'), x: l.x0 - 1.5, y: l.y0 - 1.5, w: l.x1 - l.x0 + 3, h: l.y1 - l.y0 + 3 }));
}
// The line boxes of a mark on words (a highlight, or a note on words); none
// when it was made on the other version of the paper.
function wordBoxes(a, b) {
  if (pdfView) return a.region?.x != null && a.region.pick === 'pdf' ? pdfBoxLines(glyphsIn(b, a.region)) : a.region?.pdf ? pdfLines(b.index, a.region.pdf[0], a.region.pdf[1]) : [];
  if (a.region?.cells) return cellBoxes(b, a.region);
  if (a.region?.pick === 'pdf') return [];
  if (a.region?.pdf || a.start_offset == null) return [];
  return htmlLines(b, a.start_offset, a.end_offset);
}
function drawBoxes(list, a, cls = '') {
  for (const x of list) {
    if (!x.host) continue;
    x.host.append(el('div', { class: `ann-hl${cls}`, 'data-id': String(a.id ?? ''), style: { '--c': colorOf(a), left: `${x.x}px`, top: `${x.y}px`, width: `${x.w}px`, height: `${x.h}px` } }));
  }
}
// The marks under a point: highlights and boxes (they let clicks through, so
// words under them can be selected), and whole-passage, -table, -figure or
// -equation marks whose unit is there.
function marksAtPoint(x, y) {
  const inside = (n) => { const r = n.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; };
  const found = new Set();
  for (const n of document.querySelectorAll('.ann-hl[data-id], .ann-region[data-ann]')) if (inside(n)) found.add(n.dataset.id ?? n.dataset.ann);
  for (const a of annotations) {
    const b = byId[a.block_id];
    if (a.kind === 'block' && b && a !== adjusting && partsOf(b).some((n) => n && inside(n))) found.add(String(a.id));
  }
  return annotations.filter((a) => found.has(String(a.id)));
}

// ---- the pop-up after selecting words
function showMarkPop(sel) {
  const pop = $('mark-pop');
  if (tab !== 'text' || (tool !== 'words' && tool !== 'note')) { pop.hidden = true; return; }
  const range = sel.getRangeAt(0);
  const draft = selectionDraft(range);
  if (!draft) { pop.hidden = true; return; }
  const r = range.getBoundingClientRect();
  $('mark-sel').textContent = tool === 'words' ? '✎ Mark selection' : '🗒 Add a note';
  pop.style.left = `${Math.min(innerWidth - 160, Math.max(8, r.left + r.width / 2 - 70))}px`;
  pop.style.top = `${Math.max(146, r.top - 44)}px`;
  pop.hidden = false;
  $('mark-sel').onclick = () => {
    pop.hidden = true;
    sel.removeAllRanges();
    if (tool === 'words') annotateDialog({ ...draft, kind: 'text' });
    else noteEditor(byId[draft.block_id], null, draft);
  };
}

// ---- clicking something the current tool does not work on: that kind's tools
function closeFigPop() { $('fig-pop')?.remove(); removeEventListener('pointerdown', outsideFigPop, true); }
function outsideFigPop(e) { if (!e.target.closest('#fig-pop')) closeFigPop(); }
function unitPop(b, e) {
  closeFigPop();
  const t = tabOf(b);
  const pop = el('div', { class: 'mark-menu', id: 'fig-pop', role: 'menu' },
    el('div', { class: 'mm-head small' }, b.label || `This ${nounOf(b)}`),
    ...TABS[t].map(([k, ic, name]) => el('button', { class: 'btn small', role: 'menuitem', onclick: () => {
      closeFigPop(); setTab(t, k);
      if (k === 'whole') annotateDialog({ block_id: b.id, kind: 'block' });
      else if (k === 'note') noteEditor(b, null);
      else showHelp(TOOL_HINT[`${t}-${k}`], 4000);
    } }, `${ic} ${name}`)));
  document.body.append(pop);
  pop.style.left = `${Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, e.clientX - pop.offsetWidth / 2))}px`;
  pop.style.top = `${e.clientY + 12 + pop.offsetHeight < innerHeight ? e.clientY + 12 : Math.max(8, e.clientY - pop.offsetHeight - 12)}px`;
  setTimeout(() => addEventListener('pointerdown', outsideFigPop, true));
}

// Saving a mark (or a note); a preview saves nothing, and an annotated copy is read only.
async function saveMark(draft, body, existing) {
  if (viewOf) return null;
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

// What a mark is on, which decides the categories offered (labels.applies):
// words, passage, equation, table (whole), cells (rows or columns of a
// table), figure (whole), figure_part. Labels without that list (a database
// not yet updated) keep the old rule: text or figure (scope).
function targetOf(m) {
  const b = byId[m.block_id], t = b ? tabOf(b) : 'text';
  const whole = m.kind === 'block' || !!m.region?.whole;
  if (t === 'equation') return 'equation';
  if (t === 'table') return whole ? 'table' : 'cells';
  if (t === 'figure') return whole ? 'figure' : 'figure_part';
  return m.kind === 'block' ? 'passage' : 'words';
}
const OLD_SCOPE = { words: 'text', passage: 'text', equation: 'text', cells: 'text', table: 'figure', figure: 'figure', figure_part: 'figure' };
// Their own words may be of any length; a database without
// supabase/update_own_words.sql takes at most 120 characters.
const markError = (x, text) => (/custom_label_check/.test(x.message)
  ? `Not saved yet: your own words can be at most 120 characters here, and this is ${text.length}. Please shorten it, then press Save.` : x.message);
function annotateDialog(draft, existing = null) {
  if (viewOf) { if (existing) toast(`${nameOf(existing)}${existing.note ? ': ' + existing.note : ''}`, 6000); return; }   // read only
  if (draft.kind === 'note') { noteEditor(byId[draft.block_id], existing); return; }
  const b = byId[draft.block_id];
  const target = targetOf(draft);
  const opts = labels.filter((l) => (Array.isArray(l.applies) ? l.applies.includes(target) : l.scope === 'any' || l.scope === OLD_SCOPE[target])
    || (existing && existing.label_id === l.id));
  const current = existing ? existing.label_id : null;
  const list = el('div', { class: 'labels' }, opts.map((l) => el('label', { style: { '--c': l.color } },
    el('input', { type: 'radio', name: 'label', value: l.id, checked: current === l.id }),
    el('span', { class: 'sw' }),
    el('span', {}, el('b', { style: 'font-weight:600' }, l.name), el('br'), el('span', { class: 'small muted' }, l.description)))));
  // their own words: an option like the others, with the text box inside it
  const ownPick = el('input', { type: 'radio', name: 'label', value: 'own', checked: !!existing?.custom_label && !current });
  const own = el('textarea', { name: 'custom', class: 'own-text', rows: 3, placeholder: 'Type what made it difficult' }, existing?.custom_label || '');
  own.addEventListener('focus', () => { ownPick.checked = true; });
  own.addEventListener('input', () => { ownPick.checked = true; });
  list.append(el('label', { class: 'own' }, ownPick, el('span', { class: 'sw', 'aria-hidden': 'true' }, '✎'),
    el('span', { class: 'own-body' }, el('b', { style: 'font-weight:600' }, 'In my own words'), own)));
  const err = el('p', { class: 'error small', hidden: true });
  const what = draft.kind === 'text' ? el('div', { class: 'quote' }, draft.quote || existing?.quote || '')
    : el('p', { class: 'muted small', style: 'margin:0' }, draft.kind === 'region' && !draft.region?.whole ? `A part of ${b.label || 'this ' + b.type}`
      : `The whole ${b.label || nounOf(b)}`);
  const form = el('form', { class: 'stack' }, el('h2', { style: 'margin:0' }, existing ? 'Edit mark' : 'What made it difficult?'), what,
    el('div', { class: 'small muted' }, 'Pick the closest, or write your own.'), list, err,
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'submit' }, 'Save'),
      el('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Cancel'),
      el('span', { class: 'spacer' }),
      existing ? el('button', { class: 'btn danger', type: 'button', onclick: () => removeAnnotation(existing) }, 'Delete') : null));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const pick = fd.get('label'), text = (fd.get('custom') || '').trim();
    if (!pick) { err.textContent = 'Pick one, or describe it in your own words.'; err.hidden = false; return; }
    if (pick === 'own' && !text) { err.textContent = 'Type what made it difficult.'; err.hidden = false; own.focus(); return; }
    // a mark made earlier with both a category and own words keeps both
    const keepBoth = pick !== 'own' && existing?.label_id && existing?.custom_label && +pick === existing.label_id;
    const body = { label_id: pick === 'own' ? null : +pick, custom_label: pick === 'own' || keepBoth ? text || null : null, note: existing?.note || '' };
    try { await saveMark(draft, body, existing); closeModal(); paintAnnotations(); toast('Saved'); }
    catch (x) { err.textContent = markError(x, text); err.hidden = false; }
  });
  modal(form);
}

async function removeAnnotation(a) {
  if (viewOf) return;
  if (!preview) await q(sb.from('annotations').update({ deleted_at: new Date().toISOString() }).eq('id', a.id));
  annotations = annotations.filter((x) => x.id !== a.id);
  logger.log('annotation_delete', a.block_id, { id: a.id });
  closeModal(); $('note-edit')?.remove(); paintAnnotations();
}

function paintAnnotations() {
  document.querySelectorAll('.ann-chips, .ann-region, .ann-hl').forEach((n) => n.remove());
  blocks.forEach((b) => partsOf(b).forEach((x) => { x.classList.remove('ann-block'); x.style.removeProperty('--c'); }));
  for (const a of annotations) {
    const b = byId[a.block_id]; if (!b || a === adjusting) continue;
    if (a.kind === 'text') drawBoxes(wordBoxes(a, b), a);
    if (a.kind === 'note') { if (a.quote) drawBoxes(wordBoxes(a, b), a, ' note'); continue; }     // a note sits in the margin
    if (a.kind === 'block') partsOf(b).forEach((x) => { x.classList.add('ann-block'); x.style.setProperty('--c', colorOf(a)); });
  }     // what each mark says is written in the margin beside it (layoutNotes), never on the text
  drawRegions();
  layoutNotes();
}

function drawRegions() {
  document.querySelectorAll('.ann-region').forEach((n) => n.remove());
  for (const a of annotations.filter((x) => x.kind === 'region' && x !== adjusting)) {
    const b = byId[a.block_id]; const media = b && mediaOf(b)[a.region.media || 0]; if (!media) continue;
    const host = media.closest('.blk') || media;
    const box = boxIn(media, host);
    host.append(el('div', { class: 'ann-region', 'data-ann': String(a.id ?? ''), title: nameOf(a), style: { '--c': colorOf(a), left: `${box.x + a.region.x * box.w}px`, top: `${box.y + a.region.y * box.h}px`, width: `${a.region.w * box.w}px`, height: `${a.region.h * box.h}px` } }));
  }
}
function boxIn(node, container) {
  const a = node.getBoundingClientRect(), c = container.getBoundingClientRect();
  return { x: (a.left - c.left) / scale, y: (a.top - c.top) / scale, w: a.width / scale, h: a.height / scale };
}

// Clicks while marking: on a mark, its menu (and, with a tool that would mark
// the unit, a way to add another mark to it); otherwise what the tool does
// with the unit clicked, or, for a unit of another kind, that kind's tools.
let clickTaken = 0;     // a press already handled (a box dragged): the click that follows does nothing
function clickAt(e) {
  const marks = marksAtPoint(e.clientX, e.clientY);
  if (viewOf) { if (marks.length) markMenu(marks, e); return marks.length > 0; }
  let b = tab === 'text' ? blkAt(e) : unitAt(e, TAB_TYPES[tab]) || blkAt(e);
  if (tab === 'text' && tool === 'note' && !b) { const head = e.target.closest?.('.sec-h'); b = head ? blocks[heads.find((h) => h.el === head)?.next] : null; }
  const fits = b && tabOf(b) === tab;
  const make = !fits ? null : tool === 'whole' ? () => annotateDialog({ block_id: b.id, kind: 'block' }) : tool === 'note' ? () => noteEditor(b, null) : null;
  if (marks.length) { markMenu(marks, e, make && { label: tool === 'note' ? '🗒 Add a note here' : '+ Add another mark here', run: make }); return true; }
  if (!b) return false;
  if (make) make();
  else if (!fits || tool === 'part' || tool === 'cells') unitPop(b, e);
  else return false;          // words: the click places the cursor
  return true;
}
doc.addEventListener('click', (e) => {
  if (Date.now() - clickTaken < 500) { e.preventDefault(); e.stopPropagation(); return; }
  if (!toolsOn() || adjusting || e.target.closest('.mlabel, .sticky, #note-edit, .enlarge, #mark-pop, #fig-pop, #mark-menu, button, a[href]')) return;
  if (getSelection() && !getSelection().isCollapsed) return;
  if (clickAt(e)) { e.preventDefault(); e.stopPropagation(); }
  else if (tab !== 'text' && e.target.closest?.('.pg.pdf')) showHelp(TOOL_HINT[`${tab}-${tool}`], 4000);
}, true);

// Clicking a mark: for each mark there, edit what it says, change its box (or
// its words, or the passage it is on), or delete it.
function markMenu(list, e, add = null) {
  list = [].concat(list);
  if (viewOf) { toast(list.map((a) => `${nameOf(a)}${a.note ? ': ' + a.note : ''}`).join(' · '), 6000); return; }
  if (adjusting) return;
  closeMarkMenu(); closeFigPop();
  const rows = list.map((a) => {
    const b = byId[a.block_id];
    const reshape = a.kind === 'note' || !b ? null : boxLike(a, b) ? '⬚ Edit the box' : a.kind === 'text' ? '↔ Change the words' : '↔ Move to another passage';
    return el('div', { class: 'mm-item' },
      el('div', { class: 'mm-head small', style: { '--c': colorOf(a) } }, nameOf(a), a.note ? el('div', { class: 'mm-note' }, a.note.length > 80 ? `${a.note.slice(0, 80)}…` : a.note) : null),
      el('div', { class: 'mm-actions' },
        el('button', { class: 'btn small', role: 'menuitem', onclick: () => { closeMarkMenu(); if (a.kind === 'note') noteEditor(b, a); else annotateDialog(a, a); } }, a.kind === 'note' ? '✎ Edit the note' : '✎ Edit'),
        reshape ? el('button', { class: 'btn small', role: 'menuitem', onclick: () => { closeMarkMenu(); adjustMark(a); } }, reshape) : null,
        el('button', { class: 'btn small danger', role: 'menuitem', onclick: async () => {
          closeMarkMenu();
          try { await removeAnnotation(a); toast(a.kind === 'note' ? 'Note deleted' : 'Mark deleted'); } catch (x) { toast(x.message); }
        } }, '🗑 Delete')));
  });
  const menu = el('div', { class: 'mark-menu', id: 'mark-menu', role: 'menu' }, ...rows,
    add ? el('button', { class: 'btn small mm-add', role: 'menuitem', onclick: () => { closeMarkMenu(); add.run(); } }, add.label) : null);
  document.body.append(menu);
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, e.clientX - w / 2))}px`;
  menu.style.top = `${e.clientY + 12 + h < innerHeight ? e.clientY + 12 : Math.max(8, e.clientY - h - 12)}px`;
  setTimeout(() => addEventListener('pointerdown', outsideMenu, true));
}
const boxLike = (a, b) => a.kind === 'region' || (a.kind === 'text' && a.region?.x != null) || (a.kind === 'block' && mediaOf(b).length > 0);
function outsideMenu(e) { if (!e.target.closest('#mark-menu')) closeMarkMenu(); }
function closeMarkMenu() { $('mark-menu')?.remove(); removeEventListener('pointerdown', outsideMenu, true); }

// Adjust: drag the ends of a highlight; move or resize a box on a figure,
// table or equation (a whole figure, table or equation starts as a box around
// all of it); move a whole-passage mark to another passage. The mark is saved again where it now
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
  if (viewOf) return;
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
  document.body.dataset.tool = `${tab}-${tool}`;
  paintAnnotations();
}
async function replaceMark(a, changes) {
  if (viewOf) return;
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
  if (viewOf) return;
  const b = byId[a.block_id]; if (!b) return;
  if (a.kind === 'text' && a.region?.x != null) return adjustBox(a, b, a.region);      // cells of a table, picked with a box
  if (a.kind === 'text') return pdfView ? adjustPdfText(a, b) : adjustText(a, b);
  if (a.kind === 'region') return adjustBox(a, b, a.region);
  if (mediaOf(b).length) return adjustBox(a, b, { media: 0, x: 0, y: 0, w: 1, h: 1, whole: true });
  adjustBlock(a);
}

// A highlight: two handles at its ends, dragged to other words of the passage.
function caretAt(x, y) {
  if (document.caretPositionFromPoint) { const c = document.caretPositionFromPoint(x, y); return c && { node: c.offsetNode, off: c.offset }; }
  const r = document.caretRangeFromPoint?.(x, y); return r && { node: r.startContainer, off: r.startOffset };
}
function handles() {
  return [el('div', { class: 'adj-handle start', title: 'Drag to change where the mark starts' }), el('div', { class: 'adj-handle end', title: 'Drag to change where the mark ends' })];
}
function placeHandles(hs, rects) {
  if (!rects.length) return;
  const f = rects[0], l = rects[rects.length - 1];
  Object.assign(hs[0].style, { left: `${f.left - 7}px`, top: `${f.top}px`, height: `${f.height}px` });
  Object.assign(hs[1].style, { left: `${l.right - 1}px`, top: `${l.top}px`, height: `${l.height}px` });
}
function dragHandles(hs, onMove) {
  hs.forEach((h, k) => h.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    hs.forEach((x) => { x.style.pointerEvents = 'none'; });
    const move = (ev) => onMove(k, ev);
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); hs.forEach((x) => { x.style.pointerEvents = ''; }); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  }));
}
function adjustText(a, b) {
  let s0 = a.start_offset, s1 = a.end_offset;
  const hs = handles();
  const hl = window.Highlight && CSS.highlights ? new Highlight() : null;
  const place = () => {
    const r = rangeAt(b, s0, s1);
    if (hl) { hl.clear(); hl.add(r); }
    placeHandles(hs, [...r.getClientRects()].filter((x) => x.width > 0));
  };
  dragHandles(hs, (k, ev) => {
    const c = caretAt(ev.clientX, ev.clientY);
    if (!c || !partsOf(b).some((x) => x.contains(c.node)) || c.node.parentElement?.closest(NOT_TEXT)) return;
    const at = offsetIn(b, c.node, c.off);
    if (k === 0) s0 = Math.min(at, s1 - 1); else s1 = Math.max(at, s0 + 1);
    place();
  });
  startAdjust(a, () => { hs.forEach((h) => h.remove()); if (hl) CSS.highlights.delete('adjust'); doc.removeEventListener('scroll', place); removeEventListener('resize', place); });
  if (hl) CSS.highlights.set('adjust', hl);
  document.body.append(...hs);
  doc.addEventListener('scroll', place, { passive: true }); addEventListener('resize', place);
  place();
  adjustBar('Drag the handles at either end to change the words this mark covers.', async () => {
    if (s0 === a.start_offset && s1 === a.end_offset) return;
    await replaceMark(a, { start_offset: s0, end_offset: s1, quote: rangeAt(b, s0, s1).toString().replace(/\s+/g, ' ').trim().slice(0, 4000) });
  });
}
// On the PDF: the handles move from word to word of the same passage.
function adjustPdfText(a, b) {
  const mine = pdfWordsOf(b.index);
  if (!a.region?.pdf || !mine.length) { adjustBlock(a); return; }
  let [j0, j1] = a.region.pdf;
  const hs = handles();
  const draw = () => {
    document.querySelectorAll('.ann-hl.adjusting').forEach((n) => n.remove());
    const lines = pdfLines(b.index, j0, j1);
    drawBoxes(lines, { ...a, id: '' }, ' adjusting');
    placeHandles(hs, [...document.querySelectorAll('.ann-hl.adjusting')].map((n) => n.getBoundingClientRect()));
  };
  dragHandles(hs, (k, ev) => {
    const span = document.elementsFromPoint(ev.clientX, ev.clientY).find((n) => n.matches?.('.tl span') && n.dataset.j !== '');
    const j = span ? +span.dataset.j : null;
    if (j == null || pdfMap.owner[j] !== b.index) return;
    if (k === 0) j0 = Math.min(j, j1); else j1 = Math.max(j, j0);
    draw();
  });
  startAdjust(a, () => { hs.forEach((h) => h.remove()); document.querySelectorAll('.ann-hl.adjusting').forEach((n) => n.remove()); doc.removeEventListener('scroll', draw); });
  document.body.append(...hs);
  doc.addEventListener('scroll', draw, { passive: true });
  draw();
  adjustBar('Drag the handles at either end to change the words this mark covers.', async () => {
    if (j0 === a.region.pdf[0] && j1 === a.region.pdf[1]) return;
    const keep = mine.filter((j) => j >= j0 && j <= j1);
    const before = mine.filter((j) => j < keep[0]).map(wordText).join(' ');
    const quote = keep.map(wordText).join(' ');
    const s0 = before ? before.length + 1 : 0;
    await replaceMark(a, { start_offset: s0, end_offset: s0 + quote.length, quote: quote.slice(0, 4000), region: { pdf: [keep[0], keep[keep.length - 1]] } });
  });
}

// A box on a figure, table or equation: drag inside it to move it, drag a
// corner to resize it. On the PDF it can reach past the unit's own box (when
// that box missed a part of it), up to the edges of the page.
function adjustBox(a, b, region) {
  const media = mediaOf(b)[region.media || 0]; if (!media) return;
  const host = media.closest('.blk') || media;
  const m = boxIn(media, host);
  const pg = pdfView && media.closest('.pg');
  const pb = pg ? boxIn(pg, host) : null;
  const [X0, X1, Y0, Y1] = pb ? [(pb.x - m.x) / m.w, (pb.x + pb.w - m.x) / m.w, (pb.y - m.y) / m.h, (pb.y + pb.h - m.y) / m.h] : [0, 1, 0, 1];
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
      if (!c) { x = Math.min(Math.max(X0, r0.x + dx), X1 - r0.w); y = Math.min(Math.max(Y0, r0.y + dy), Y1 - r0.h); }
      else {
        let L = r0.x, T = r0.y, R = r0.x + r0.w, B = r0.y + r0.h;
        if (c.includes('w')) L = Math.min(Math.max(X0, L + dx), R - min); else R = Math.max(Math.min(X1, R + dx), L + min);
        if (c.includes('n')) T = Math.min(Math.max(Y0, T + dy), B - min); else B = Math.max(Math.min(Y1, B + dy), T + min);
        x = L; y = T; w = R - L; h = B - T;
      }
      place();
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  });
  startAdjust(a, () => { box.remove(); delete document.body.dataset.adjust; });
  document.body.dataset.adjust = 'box';       // the words over the page let the box be dragged
  host.append(box); place();
  adjustBar('Drag the box to move it, or a corner to resize it.', async () => {
    const same = a.kind !== 'block' && [x, y, w, h].every((v, i) => Math.abs(v - [region.x, region.y, region.w, region.h][i]) < 1e-4);
    if (same) return;
    if (a.kind === 'text') {          // the cells now inside the box
      const picked = pickCells(b, region.media || 0, { x, y, w, h });
      if (!picked) throw new Error('The box has no words of the table in it.');
      await replaceMark(a, picked);
      return;
    }
    await replaceMark(a, { kind: 'region', region: { media: region.media || 0, x, y, w, h, ...(region.whole ? { whole: true } : {}) }, start_offset: null, end_offset: null, quote: null });
  });
}

// A whole passage or equation: click the passage it should be on instead.
function adjustBlock(a) {
  let target = byId[a.block_id];
  const pick = (e) => {
    if (e.target.closest('#adjust-bar')) return;
    const b = blkAt(e); if (!b) return;
    e.preventDefault(); e.stopPropagation();
    partsOf(target).forEach((x) => x.classList.remove('adj-target'));
    target = b; partsOf(target).forEach((x) => x.classList.add('adj-target'));
  };
  startAdjust(a, () => { doc.removeEventListener('click', pick, true); partsOf(target).forEach((x) => x.classList.remove('adj-target')); });
  partsOf(target).forEach((x) => x.classList.add('adj-target'));
  doc.addEventListener('click', pick, true);
  adjustBar('Click the passage, equation or table this mark belongs on.', async () => {
    if (target.id === a.block_id) return;
    await replaceMark(a, { block_id: target.id, kind: 'block', start_offset: null, end_offset: null, quote: null, region: null });
  });
}

// The unit under a point, of the given kinds: the smallest box around it (on
// the PDF, a box of those kinds a little off the point counts too).
function mediaAt(e) {
  const b = blkAt(e); if (!b) return null;
  const media = mediaOf(b);
  const m = media.find((x) => x === e.target || x.contains(e.target)) || (pdfView ? media.find((x) => { const r = x.getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; }) : null);
  return m ? { b, m, mIndex: media.indexOf(m) } : null;
}
function unitAt(e, types) {
  if (!pdfView) { const b = blkAt(e); return b && types.has(b.type) ? b : null; }
  let best = null, area = Infinity;
  for (const box of flow.querySelectorAll('.pdfbox')) {
    if (!types.has(box.dataset.type)) continue;
    const r = box.getBoundingClientRect(), pad = 12;
    if (e.clientX < r.left - pad || e.clientX > r.right + pad || e.clientY < r.top - pad || e.clientY > r.bottom + pad) continue;
    if (r.width * r.height < area) { area = r.width * r.height; best = box; }
  }
  return best ? byId[best.dataset.id] : null;
}
// PDF: a box on the page belongs to the unit of these kinds it covers most,
// else the nearest one on that page (its box on that page is what the mark is
// measured against).
const pageBox = (m) => ({ x: parseFloat(m.style.left), y: parseFloat(m.style.top), w: parseFloat(m.style.width), h: parseFloat(m.style.height) });
function unitForBox(pg, r, types) {
  let best = null;
  for (const b of blocks) {
    if (!types.has(b.type)) continue;
    for (const m of mediaOf(b)) {
      if (m.closest('.pg') !== pg) continue;
      const q = pageBox(m);
      const over = Math.max(0, Math.min(r.x + r.w, q.x + q.w) - Math.max(r.x, q.x)) * Math.max(0, Math.min(r.y + r.h, q.y + q.h) - Math.max(r.y, q.y));
      const score = over > 0 ? 1e9 + over : -Math.hypot(r.x + r.w / 2 - q.x - q.w / 2, r.y + r.h / 2 - q.y - q.h / 2);
      if (!best || score > best.score) best = { b, m, score };
    }
  }
  return best;
}
// The equation, table and figure tabs: press and drag a box. On the PDF it can
// be drawn anywhere on the page; on the web version, inside the picture, table
// or equation pressed on. Whole: the box is the whole unit; part: a part of
// it; rows or columns: the table's words inside it. A press without dragging
// is left to the click that follows.
doc.addEventListener('pointerdown', (e) => {
  if (!toolsOn() || viewOf || adjusting || e.button !== 0 || tab === 'text' || tool === 'note'
    || e.target.closest('.ann-region, .mlabel, .sticky, #note-edit, #mark-menu, #fig-pop, #mark-pop, button, a[href]')) return;
  const types = TAB_TYPES[tab];
  let pg = null, hit = null;
  if (pdfView) { pg = e.target.closest('.pg.pdf'); if (!pg) return; }
  else { hit = mediaAt(e); if (!hit || !types.has(hit.b.type)) return; }
  e.preventDefault(); e.stopPropagation();
  getSelection()?.removeAllRanges();
  const host = pg || hit.m.closest('.blk') || hit.m;
  const lim = pg ? { x: 0, y: 0, w: parseFloat(pg.style.width), h: parseFloat(pg.style.height) } : boxIn(hit.m, host);
  const c0 = host.getBoundingClientRect();
  const start = { x: (e.clientX - c0.left) / scale, y: (e.clientY - c0.top) / scale };
  const box = el('div', { class: 'region-draw' }); host.append(box);
  const at = (ev) => { const c = host.getBoundingClientRect(); return { x: Math.min(Math.max((ev.clientX - c.left) / scale, lim.x), lim.x + lim.w), y: Math.min(Math.max((ev.clientY - c.top) / scale, lim.y), lim.y + lim.h) }; };
  const move = (ev) => {
    const p = at(ev);
    Object.assign(box.style, { left: `${Math.min(p.x, start.x)}px`, top: `${Math.min(p.y, start.y)}px`, width: `${Math.abs(p.x - start.x)}px`, height: `${Math.abs(p.y - start.y)}px` });
  };
  const up = () => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', up);
    const r = { x: parseFloat(box.style.left), y: parseFloat(box.style.top), w: parseFloat(box.style.width) || 0, h: parseFloat(box.style.height) || 0 };
    box.remove();
    if (r.w < 6 || r.h < 6) return;          // not dragged: the click that follows is handled as a click
    clickTaken = Date.now();
    let b, m;
    if (pg) {
      const t = unitForBox(pg, r, types);
      if (!t) { showHelp(`There is no ${tab === 'figure' ? 'figure' : tab} on this page.`, 4000); return; }
      ({ b, m } = t);
    } else ({ b, m } = hit);
    const mi = mediaOf(b).indexOf(m);
    const mb = pg ? pageBox(m) : boxIn(m, host);
    const region = { media: mi, x: (r.x - mb.x) / mb.w, y: (r.y - mb.y) / mb.h, w: r.w / mb.w, h: r.h / mb.h };
    if (tool === 'cells') {
      const picked = pickCells(b, mi, region);
      if (!picked) { showHelp('No words of the table are inside that box. Drag over the cells you mean.', 4000); return; }
      annotateDialog({ block_id: b.id, ...picked });
    } else annotateDialog({ block_id: b.id, kind: 'region', region: { ...region, ...(tool === 'whole' ? { whole: true } : {}) } });
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
}, true);

// Rows or columns of a table: the words whose middle is inside the box drawn
// (on the web version, the cells). The box is kept with the mark, so
// adjusting the mark moves or resizes the box.
// The box of a table mark in the coordinates of the table's box (its host).
function rectIn(b, region) {
  const media = mediaOf(b)[region.media || 0]; if (!media) return null;
  const host = media.closest('.blk') || media;
  const m = boxIn(media, host);
  const L = m.x + region.x * m.w, T = m.y + region.y * m.h;
  return { media, host, L, T, R: L + region.w * m.w, B: T + region.h * m.h };
}
// PDF: every glyph printed inside the box (symbols too: a column of ticks).
function glyphsIn(b, region) {
  const r = rectIn(b, region); if (!r || !pdfText) return [];
  const hx = parseFloat(r.host.style.left), hy = parseFloat(r.host.style.top), page = +r.host.closest('.pg').dataset.page - 1;
  return (pdfText.pageW[page] || []).filter((q) => { const x = (q.x0 + q.x1) / 2 - hx, y = (q.y0 + q.y1) / 2 - hy; return x >= r.L && x <= r.R && y >= r.T && y <= r.B; });
}
function pickCells(b, mIndex, rect) {
  const box = { media: mIndex, x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  const r = rectIn(b, box); if (!r) return null;
  const { media, host } = r;
  const inRect = (cx, cy) => cx >= r.L && cx <= r.R && cy >= r.T && cy <= r.B;
  if (pdfView) {
    const glyphs = glyphsIn(b, box);
    if (!glyphs.length) return null;
    // what it says: line by line, top to bottom
    const lines = [];
    for (const q of [...glyphs].sort((x, y) => x.y0 - y.y0)) {
      const l = lines.find((z) => Math.min(z.y1, q.y1) - Math.max(z.y0, q.y0) > 0.3 * (q.y1 - q.y0));
      if (l) { l.qs.push(q); l.y1 = Math.max(l.y1, q.y1); } else lines.push({ y0: q.y0, y1: q.y1, qs: [q] });
    }
    const quote = lines.map((l) => l.qs.sort((x, y) => x.x0 - y.x0).map((q) => q.raw).join(' ')).join(' / ');
    const mine = pdfWordsOf(b.index);
    const words = [...new Set(glyphs.map((q) => pdfMap.jOf?.get(q)).filter((j) => j != null && pdfMap.owner[j] === b.index))].sort((x, y) => x - y);
    const before = words.length ? mine.filter((j) => j < words[0]).map(wordText).join(' ') : '';
    const s0 = before ? before.length + 1 : 0;
    return { kind: 'text', start_offset: s0, end_offset: s0 + Math.max(1, quote.length), quote: quote.slice(0, 4000),
      region: { ...box, pick: 'pdf', pdf: words.length ? [words[0], words[words.length - 1]] : null, words } };
  }
  const rows = [...media.querySelectorAll('tr, .ltx_tr')].filter((r) => r.closest('table, .ltx_tabular') === media || media.contains(r));
  const cells = [];
  rows.forEach((r, ri) => [...r.children].filter((c) => c.matches('td, th, .ltx_td, .ltx_th')).forEach((c, ci) => {
    const q = boxIn(c, host);
    if (c.textContent.trim() && inRect(q.x + q.w / 2, q.y + q.h / 2)) cells.push({ c, at: [ri, ci] });
  }));
  if (!cells.length) return null;
  const nodes = (c) => textNodes(b).filter((n) => c.contains(n));
  const first = nodes(cells[0].c)[0], lastC = nodes(cells[cells.length - 1].c), last = lastC[lastC.length - 1];
  if (!first || !last) return null;
  const s0 = offsetIn(b, first, 0), s1 = Math.max(s0 + 1, offsetIn(b, last, last.nodeValue.length));
  const byRow = new Map();
  for (const x of cells) byRow.set(x.at[0], [...(byRow.get(x.at[0]) || []), x.c.textContent.replace(/\s+/g, ' ').trim()]);
  const quote = [...byRow.values()].map((r) => r.join(' | ')).join(' / ');
  return { kind: 'text', start_offset: s0, end_offset: s1, quote: quote.slice(0, 4000), region: { ...box, cells: cells.map((x) => x.at) } };
}
// The cells of a table mark on the web version, one box each.
function cellBoxes(b, region) {
  const media = mediaOf(b)[region.media || 0]; if (!media) return [];
  const host = media.closest('.blk') || media;
  const rows = [...media.querySelectorAll('tr, .ltx_tr')];
  return region.cells.map(([ri, ci]) => [...(rows[ri]?.children || [])].filter((c) => c.matches('td, th, .ltx_td, .ltx_th'))[ci]).filter(Boolean)
    .map((c) => { const q = boxIn(c, host); return { host, x: q.x, y: q.y, w: q.w, h: q.h }; });
}
// The margin to the right of the page, while marking and in the annotated
// copy: what each mark says (its label), and the sticky notes, each level with
// the passage, words, box or figure it is about. Nothing is written on the
// text itself.
function noteTop(b, a = null) {
  const hl = a?.id != null && document.querySelector(`.ann-hl[data-id="${a.id}"]`);
  const top = hl ? hl.getBoundingClientRect().top : fragment(b)?.top;
  if (top == null) return null;
  const sheetTop = sheet.getBoundingClientRect().top;
  return hl ? top - sheetTop : top - (sheetTop - (doc.getBoundingClientRect().top - doc.scrollTop));
}
// words: a note about selected words ({start_offset, end_offset, quote, region}).
function noteEditor(b, existing, words = null) {
  if (viewOf) { if (existing) toast(`Note: ${existing.note}`, 6000); return; }   // read only
  $('note-edit')?.remove();
  const quote = words?.quote || existing?.quote || '';
  const text = el('textarea', { rows: 4, maxlength: 4000, placeholder: 'What was hard here?' }, existing?.note || '');
  const box = el('div', { class: 'sticky editing', id: 'note-edit' },
    el('div', { class: 'small muted' }, quote ? `Note on “${quote.slice(0, 60)}${quote.length > 60 ? '…' : ''}”` : `Note beside ${b.label || (b.type === 'paragraph' ? 'this passage' : 'this ' + b.type)}`), text,
    el('div', { class: 'row' },
      el('button', { class: 'btn small primary', onclick: async () => {
        const said = text.value.trim();
        if (!said) { text.focus(); return; }
        const draft = { block_id: b.id, kind: 'note', ...(words ? { start_offset: words.start_offset, end_offset: words.end_offset, quote: words.quote, region: words.region || null } : {}) };
        try { await saveMark(draft, { note: said }, existing); box.remove(); paintAnnotations(); toast('Note saved'); }
        catch (x) { toast(x.message, 8000); }
      } }, 'Save'),
      el('button', { class: 'btn small', onclick: () => { box.remove(); layoutNotes(); } }, 'Cancel'),
      el('span', { class: 'spacer' }),
      existing ? el('button', { class: 'btn small danger', onclick: () => removeAnnotation(existing) }, 'Delete') : null));
  box.style.top = `${Math.max(0, noteTop(b, existing) ?? 0)}px`;
  box.dataset.block = b.id;
  $('notes').append(box);
  layoutNotes();
  text.focus();
}
// Where a mark is drawn: its first highlight or box, else its passage.
function markShown(a) {
  return (a.id != null && document.querySelector(`.ann-hl[data-id="${a.id}"], .ann-region[data-ann="${a.id}"]`)) || partsOf(byId[a.block_id])?.[0] || null;
}
function markNodes(a) {
  const list = a.id != null ? [...document.querySelectorAll(`.ann-hl[data-id="${a.id}"], .ann-region[data-ann="${a.id}"]`)] : [];
  return a.kind === 'block' || !list.length ? [...list, ...partsOf(byId[a.block_id])] : list;
}
const short = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
function markLabel(a) {
  const hot = (on) => markNodes(a).forEach((n) => n.classList.toggle('hot', on));
  return el('div', { class: 'mlabel', style: { '--c': colorOf(a) }, title: 'Click to change or delete',
    onclick: (e) => { e.stopPropagation(); markMenu(a, e); }, onmouseenter: () => hot(true), onmouseleave: () => hot(false) },
  el('b', {}, short(nameOf(a), 160)), a.note ? el('div', { class: 'small' }, short(a.note, 90)) : null);
}
function layoutNotes() {
  const layer = $('notes'); if (!layer) return;
  layer.querySelectorAll('.sticky:not(.editing), .mlabel').forEach((n) => n.remove());
  const room = doc.clientWidth - sheet.getBoundingClientRect().right;
  layer.classList.toggle('narrow', room < 220);
  const sheetTop = sheet.getBoundingClientRect().top;
  const items = annotations.filter((a) => byId[a.block_id] && a !== adjusting).map((a) => {
    if (a.kind === 'note') return { a, top: noteTop(byId[a.block_id], a) };
    const n = markShown(a);
    return { a, label: true, top: n ? n.getBoundingClientRect().top - sheetTop : null };
  }).filter((x) => x.top != null);
  const edit = $('note-edit');
  if (edit) items.push({ edit, top: noteTop(byId[edit.dataset.block]) ?? 0 });
  items.sort((x, y) => x.top - y.top);
  let bottom = -Infinity;
  for (const it of items) {
    const n = it.edit || (it.label ? markLabel(it.a) : el('div', { class: `sticky${it.a.quote ? ' on-words' : ''}`, title: 'Click to edit', onclick: () => noteEditor(byId[it.a.block_id], it.a) },
      it.a.quote ? el('div', { class: 'small muted' }, `“${it.a.quote.slice(0, 50)}${it.a.quote.length > 50 ? '…' : ''}”`) : null, it.a.note));
    if (!it.edit) layer.append(n);
    const top = Math.max(it.top, bottom + 6);
    n.style.top = `${top}px`;
    bottom = top + n.offsetHeight;
  }
}

// The tutorial: shown the first time someone marks, skippable, and again from
// the (i) button. One step per tool: the tab and the tool it is about are lit
// up in the toolbox; the steps on changing a mark show the menu a mark opens.
const TUT_TAB = { text: 'Text', equation: 'Equation', table: 'Table', figure: 'Figure' };
const TUT_START = {
  marking: { title: 'Step 2: mark what was difficult', list: [
    `${MARK_WHAT} ${MARK_MEANS}`,
    'Go back through the paper and mark each of these places. Marks you made while reading are kept.',
    'Pick a tab for what you are marking: Text, Equation, Table or Figure.',
    'Pick a tool, mark, then say what made it difficult.',
    'Only your marks are saved. Nothing else is tracked.'] },
  reading: { title: 'Marking what is difficult', list: [
    `${MARK_WHAT} ${MARK_MEANS}`,
    'Mark as you read, or at the end after reading (step 2), whichever suits you.',
    'To mark, pick a tab for what you are marking: Text, Equation, Table or Figure.',
    'Pick a tool, mark, then say what made it difficult.',
    'Then “✕ Back to reading” (or Esc) to carry on reading.'] },
};
const TUT_END = {
  marking: { title: 'Finish', body: 'Close paper → “I have finished marking”. “Close for now” keeps your marks, so you can come back and add more.', spot: 'close', demo: 'finish' },
  reading: { title: 'Back to reading', body: 'Press “✕ Back to reading” or Esc: clicking a figure or table enlarges it again. Your marks stay on the paper.', spot: 'stop' },
};
const TUTORIAL = [
  null,
  { tab: 'text', tool: 'words', body: 'Select the words with the mouse, then press “Mark selection”.' },
  { tab: 'text', tool: 'whole', body: 'Click a passage to mark all of it.' },
  { tab: 'text', tool: 'note', body: 'Select words, or click a passage or heading, then type your note. It appears in the margin.' },
  { tab: 'equation', tool: 'whole', body: 'Click the equation. If it has no box of its own, drag a box around it.' },
  { tab: 'equation', tool: 'part', body: 'Drag a box over the part of the equation that was hard.' },
  { tab: 'equation', tool: 'note', body: 'Click the equation, then type your note.' },
  { tab: 'table', tool: 'whole', body: 'Click the table. If two tables share one box, drag a box around the one you mean.' },
  { tab: 'table', tool: 'cells', body: 'Drag a box over the rows or columns that were hard.' },
  { tab: 'table', tool: 'note', body: 'Click the table, then type your note.' },
  { tab: 'figure', tool: 'whole', body: 'Click the figure. If its box is wrong, drag a box around it.' },
  { tab: 'figure', tool: 'part', body: 'Drag a box over the part of the figure that was hard.' },
  { tab: 'figure', tool: 'note', body: 'Click the figure, then type your note.' },
  { title: 'Say what made it difficult', body: 'After each mark, pick the closest reason, or write it in your own words. Then press Save.', demo: 'reasons' },
  { title: 'Change the reason', body: 'Click the mark, then ✎ Edit. Pick another reason and press Save.', demo: 'edit' },
  { title: 'Change what a mark covers', body: 'Click the mark, then ⬚ Edit the box. Drag the box to move it, or a corner to resize it. For words it reads ↔ Change the words: drag the handles at either end. Press Save.', demo: 'box' },
  { title: 'Delete a mark', body: 'Click the mark, then 🗑 Delete.', demo: 'delete' },
  null,
];
const tutStep = (k) => TUTORIAL[k] || (k === 0 ? TUT_START : TUT_END)[annotating ? 'marking' : 'reading'];
// Step 2: the first time each paper is marked. While reading: the first time
// this participant picks a tool (on any paper).
const tutKey = () => (annotating ? `tut-marking-${me.id}-${paperId}` : `tut-reading-${me.id}`);
// While reading, how to mark is part of the introduction: shown after the
// welcome (once per participant), or when a tool is first picked.
function markingTutorialOnce() {
  if (annotating || preview || viewOf || tutorialSeen()) return false;
  showTutorial(0);
  return true;
}
function tutorialSeen() { try { return !!localStorage.getItem(tutKey()); } catch (_) { return true; } }
let inTutorial = false;
const nameOfTool = (t, k) => TABS[t].find(([id]) => id === k)?.[2] || k;
function tutDemo(kind) {
  const b = (text, on) => el('span', { class: `btn small${on ? ' tut-spot' : ''}` }, text);
  const color = labels?.[0]?.color || 'var(--mark)';
  if (kind === 'reasons') {
    return el('div', { class: 'tut-demo labels' }, (labels || []).slice(0, 3).map((l) => el('label', { style: { '--c': l.color } }, el('span', { class: 'sw' }), el('b', { style: 'font-weight:600' }, l.name))),
      el('label', { class: 'own' }, el('span', { class: 'sw', 'aria-hidden': 'true' }, '✎'), el('span', { class: 'own-body' }, el('b', { style: 'font-weight:600' }, 'In my own words'), el('span', { class: 'own-text fake' }, 'Type what made it difficult'))));
  }
  if (kind === 'finish') return el('div', { class: 'tut-demo row' }, b('Close for now'), b('I have finished marking', true), b('Keep marking'));
  return el('div', { class: 'mark-menu tut-demo' }, el('div', { class: 'mm-item' },
    el('div', { class: 'mm-head small', style: { '--c': color } }, labels?.[0]?.name || 'Your mark'),
    el('div', { class: 'mm-actions' }, b('✎ Edit', kind === 'edit'), b('⬚ Edit the box', kind === 'box'), b('🗑 Delete', kind === 'delete'))));
}
function tutClear() {
  document.querySelectorAll('.tut-spot').forEach((n) => { if (!n.closest('.tut-demo')) n.classList.remove('tut-spot'); });
  document.body.classList.remove('tut-toolbox', 'tut-bar');
}
function showTutorial(k = 0, after = null) {
  const t = tutStep(k), n = TUTORIAL.length, last = k === n - 1;
  inTutorial = true;
  tutClear();
  if (t.tab) {
    setTab(t.tab, t.tool);
    document.querySelector(`#toolbox .tb-tab[data-tab="${t.tab}"]`)?.classList.add('tut-spot');
    document.querySelector(`#tb-tools [data-tool="${t.tool}"]`)?.classList.add('tut-spot');
    document.body.classList.add('tut-toolbox');
  } else if (t.spot === 'close') { $('btn-close').classList.add('tut-spot'); document.body.classList.add('tut-bar'); }
  else if (t.spot === 'stop') {
    setTab('text', 'words');
    document.querySelector('#tb-tools .tool.stop')?.classList.add('tut-spot');
    document.body.classList.add('tut-toolbox');
  }
  const end = () => {
    try { localStorage.setItem(tutKey(), '1'); } catch (_) {}
    inTutorial = false;
    tutClear(); closeModal();
    if (after) after(); else if (annotating) setTab('text', 'words'); else toolsOff();
  };
  modal(el('div', { class: 'stack tutorial' },
    el('div', { class: 'row' }, el('div', { class: `step-tag${annotating ? ' marking' : ''}` }, t.tab ? `${TUT_TAB[t.tab]} tab` : annotating ? 'Step 2 of 2 · Marking' : 'Step 1 of 2 · Reading'), el('span', { class: 'spacer' }), el('span', { class: 'small muted' }, `${k + 1} / ${n}`)),
    el('h2', { style: 'margin:0' }, t.title || nameOfTool(t.tab, t.tool)),
    t.list ? el('ul', { class: 'tut-list' }, t.list.map((x) => el('li', {}, x))) : el('p', { style: 'margin:0' }, t.body),
    t.demo ? tutDemo(t.demo) : null,
    el('div', { class: 'dots', 'aria-hidden': 'true' }, TUTORIAL.map((_, i) => el('i', { class: i === k ? 'on' : '' }))),
    el('div', { class: 'row' },
      last ? null : el('button', { class: 'btn', onclick: end }, 'Skip tutorial'),
      el('span', { class: 'spacer' }),
      k > 0 ? el('button', { class: 'btn', onclick: () => showTutorial(k - 1, after) }, '‹ Back') : null,
      el('button', { class: 'btn primary', onclick: () => (last ? end() : showTutorial(k + 1, after)) }, last ? (annotating || after ? 'Start marking' : 'Start reading') : 'Next ›'))),
  { dismissable: false, wide: true });
  $('modal').classList.add('tut');
}

// ------------------------------------------------------------------ chrome
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => {
  b.closest('.drawer').hidden = true;
}));
function closeAll() {
  if (!$('modal').hidden && $('modal').dataset.dismissable !== 'false') closeModal();
  $('mark-pop').hidden = true;
  if ($('note-edit')) { $('note-edit').remove(); layoutNotes(); }
}
function modal(content, { dismissable = true, wide = false } = {}) {
  const m = $('modal');
  m.dataset.dismissable = String(dismissable);
  m.classList.remove('tut');
  m.replaceChildren(el('div', { class: `card${wide ? ' wide' : ''}` }, content));
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m && dismissable) closeModal(); };
}
function closeModal() { $('modal').hidden = true; $('modal').classList.remove('tut'); $('modal').replaceChildren(); }

let helpTimer = null;
function showHelp(text, ms = 8000) {
  const h = $('help');
  h.textContent = text || (annotating
    ? 'Pick a tool at the top · the sections on the left take you to any part · ⓘ shows the tutorial again'
    : 'Scroll to read · the sections on the left take you to any part · ⓘ shows how this works');
  h.hidden = false;
  clearTimeout(helpTimer);
  helpTimer = setTimeout(() => { h.hidden = true; }, ms);
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
function throttle(fn, ms) { let last = 0; return (...a) => { const n = Date.now(); if (n - last >= ms) { last = n; fn(...a); } }; }

// ------------------------------------------------------------------ start (last, so every binding above exists)
// The welcome comes first (before the sitting starts). Familiarity is asked
// once per paper, in reading mode only.
const firstTime = !preview && !annotating && P.assignment.status === 'not_started';
let welcomed = false;
if (!preview && !annotating && (firstTime || P.assignment.familiarity_paper == null)) {
  await welcomeReading({ ask: P.assignment.familiarity_paper == null });
  welcomed = true;
}
focusMode = !annotating && layout !== 'two';
document.body.classList.toggle('focus-mode', focusMode);
loadZoom();
render();
// Two columns: the paper's own PDF (else its web version set on pages).
if (layout === 'two' && cfg.pdf !== false && await buildPdf()) fit();
else {
  if (layout === 'two') setGeometry();
  fit();
  await imagesReady();
  if (layout === 'two') { fit(); paginate(); }
  else fitTables();
}
await loadAnnotations();
flow.querySelectorAll('img').forEach((i) => { if (!i.complete) i.addEventListener('load', relayout, { once: true }); });

if (preview || viewOf) {
  $('phase').textContent = viewOf ? (preview ? `Annotated copy · ${viewOf} · read only` : 'Your marked copy · read only') : `${$('phase').textContent} · preview, nothing saved`;
  $('btn-close').textContent = viewOf ? 'Close' : 'Close preview';
  logger = { log() {}, flush() {}, close() {}, listeners: [] };
} else {
  await startSession();
}
if (annotating) setTab('text', 'words'); else toolsOff();
if (viewOf) {             // their marks only: no tools
  $('tb-tabs').hidden = true; $('tb-tools').hidden = true;
  $('btn-howto').hidden = true;      // it explains how to mark
  document.body.dataset.tool = 'view';
  $('tool-hint').textContent = preview ? `${viewOf}'s marks, as they left them. Click a mark to read it.` : 'Your marks, as you left them. They can no longer be changed. Click a mark to read it.';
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
logView();
doc.focus({ preventScroll: true });
if (annotating && !tutorialSeen() && !viewOf) showTutorial(0);     // the first time each paper is marked
else if (!annotating && !preview && showPersonaOnce()) { /* how to read it, once; then the marking tutorial */ }
else if (welcomed && markingTutorialOnce()) { /* the welcome is followed by how to mark */ }
else if (!viewOf) showHelp(annotating ? 'Marking: pick a tool at the top. ⓘ shows the tutorial again.' : startHow === 'restore' && !firstTime ? 'Welcome back — continuing where you left off.' : null);
