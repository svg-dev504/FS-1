// What arXiv's web page of a paper lost, filled in from the paper's PDF when
// the paper is loaded (before it is stored, so before anyone can have read it):
//   - a figure whose picture the converter lost, or whose drawing holds a
//     table (the converter guesses the size of its words, so boxes come out
//     too large and cover the pictures): its picture is cut from the PDF;
//   - a figure missing altogether, with its caption (one set above the title
//     block of a two-column paper, for example): a gap in the figures' numbers.
//     Its caption is read from the PDF and its picture cut from it;
//   - words in bold inside tables (numbers set by a package the converter
//     does not follow): the words the PDF prints in bold are made bold;
//   - references left blank in a sentence: the words the PDF has there.
// Everything else stays as arXiv's page has it. What cannot be found in the PDF
// is left as it is, so the dashboard still asks for a figure's picture.
import { textOf } from './captions.js';
import { applyPicture, figuresFromPdf, readPaperPdf } from './pdffigures.js';

const text = (n) => (n.textContent || '').replace(/\s+/g, ' ').trim();
const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const LIGATURES = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
const letters = (s) => s.replace(/[ﬀ-ﬆ]/g, (c) => LIGATURES[c]);

// ------------------------------------------------------------------ figures

// Figures drawn with a table among pictures: labels.
export function guessedDrawings(paper) {
  return paper.blocks.filter((b) => b.type === 'figure' && b.label && !b.from_pdf && /<svg/i.test(b.html)).filter((b) => {
    const doc = new DOMParser().parseFromString(`<body>${b.html}</body>`, 'text/html');
    return [...doc.querySelectorAll('svg')].some((s) => s.querySelector('img') && s.querySelector('.ltx_tabular, table'));
  }).map((b) => b.label);
}

// The numbers of figures the paper should have but the page does not: the gaps
// below the highest number.
export function missingNumbers(paper) {
  const have = new Set();
  const note = (t) => { const m = String(t || '').match(/^\s*Fig(?:ure|\.)?\s*(\d+)(?!\d|\.\d)/i); if (m) have.add(+m[1]); };
  for (const b of paper.blocks) {
    note(b.label);
    if (!/fig/i.test(b.html || '')) continue;
    // every caption in it: one drawing may hold two figures
    const doc = new DOMParser().parseFromString(`<body>${b.html}</body>`, 'text/html');
    for (const c of doc.querySelectorAll('figcaption, .ltx_caption, .ltx_tag')) note(text(c));
  }
  const out = [];
  for (let n = 1; n < Math.max(0, ...have); n++) if (!have.has(n)) out.push(n);
  return out;
}

// The caption "Figure n: …" as printed: its words line by line, from the line
// that starts with it to the last line set like it (same size, one line below
// the other, in the same column). pageW: each page's words (pageWords).
// Returns { page, x0, y0, x1, y1, runs: [{ text, bold }] } or null.
export function printedCaption(pageW, n, bold = () => false) {
  for (const ws of pageW) {
    const size = (w) => (w.y1 - w.y0) / 1.02;
    const line = (first) => {              // the words that follow on its line
      const out = [first];
      const same = ws.filter((w) => w !== first && Math.abs(w.y1 - first.y1) < size(first) * 0.45 && w.x0 >= first.x0).sort((a, b) => a.x0 - b.x0);
      for (const w of same) { if (w.x0 - out[out.length - 1].x1 > size(first) * 1.6) break; out.push(w); }
      return out;
    };
    for (const w of ws) {
      if (!/^fig(ure|\.)?/i.test(w.raw)) continue;
      const l = line(w);
      const m = l.slice(0, 4).map((x) => x.raw).join(' ').match(/^Fig(?:ure|\.)\s*(\d+)\s*[:.|]/i);
      if (!m || +m[1] !== n) continue;
      // the caption starts its line
      if (ws.some((v) => v !== w && Math.abs(v.y1 - w.y1) < size(w) * 0.45 && v.x1 <= w.x0 && w.x0 - v.x1 < size(w) * 1.6)) continue;
      const lines = [l];
      for (;;) {
        const last = lines[lines.length - 1], y = last[0].y1;
        const x0 = Math.min(...lines.map((q) => q[0].x0)), x1 = Math.max(...lines.map((q) => q[q.length - 1].x1));
        const next = ws.filter((v) => v.y1 - y > size(w) * 0.6 && v.y1 - y < size(w) * 1.5 && Math.abs(size(v) - size(w)) < size(w) * 0.08 && v.x0 >= x0 - 2 && v.x0 < x1).sort((a, b) => a.x0 - b.x0)[0];
        if (!next) break;
        lines.push(line(next));
      }
      const all = lines.flat();
      const runs = [];
      lines.forEach((ln, i) => ln.forEach((v, k) => {
        const before = k ? ln[k - 1] : i ? lines[i - 1][lines[i - 1].length - 1] : null;
        // pieces of one word (an accent, a kern) have no space between them
        let glue = k ? (v.x0 - before.x1 > size(v) * 0.12 ? ' ' : '') : i ? ' ' : '';
        const cur = runs[runs.length - 1];
        if (!k && i && /[a-z]-$/.test(before.raw) && /^[a-zﬀ-ﬆ]/.test(v.raw)) { cur.text = cur.text.slice(0, -1); glue = ''; }
        const b = bold(v);
        if (cur && cur.bold === b) cur.text += glue + letters(v.raw); else runs.push({ text: glue + letters(v.raw), bold: b });
      }));
      return { page: w.page, x0: Math.min(...all.map((v) => v.x0)), x1: Math.max(...all.map((v) => v.x1)), y0: Math.min(...all.map((v) => v.y0)), y1: Math.max(...all.map((v) => v.y1)), runs };
    }
  }
  return null;
}

// Are a printed caption's words (its first 40 letters and digits after the
// number) already somewhere in the paper?
export function hasWords(paper, cap) {
  const plain = (t) => letters(String(t || '')).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const start = plain(cap.runs.map((r) => r.text).join('').replace(/^\s*Fig(?:ure|\.)\s*\d+/i, '')).slice(0, 40);
  return start.length > 14 && paper.blocks.some((b) => plain(b.text).includes(start));
}

// A figure of the paper made from a caption read from the PDF (no picture yet).
export function captionedFigure(n, runs, id) {
  const label = `Figure ${n}`;
  // the number is the caption's tag, as on arXiv's page; the rest follows it
  const rest = [];
  let cut = 0;
  const whole = runs.map((r) => r.text).join('');
  const head = whole.match(/^\s*Fig(?:ure|\.)\s*\d+\s*[:.|]\s*/i)[0].length;
  for (const r of runs) {
    const t = r.text.slice(Math.max(0, head - cut));
    cut += r.text.length;
    if (t) rest.push({ text: t, bold: r.bold });
  }
  const body = rest.map((r) => (r.bold ? `<span class="ltx_text ltx_font_bold">${escape(r.text)}</span>` : escape(r.text))).join('');
  const caption = `${label} : ${rest.map((r) => r.text).join('').replace(/\s+/g, ' ').trim()}`;
  return { id, index: 0, type: 'figure', section: null, label, text: caption, caption, words: caption.split(' ').length, refs: [], printed_only: true,
    html: `<figure class="ltx_figure"><figcaption class="ltx_caption ltx_centering"><span class="ltx_tag ltx_tag_figure">${label}: </span>${body}</figcaption></figure>` };
}

// Where a figure missing from the page is read: before the first passage that
// the PDF starts below it (on its page, or in the next column) or after its
// page. fit: readPaperPdf(...) of the paper without it.
function placeOf(paper, fit, at) {
  const unitOf = new Map(fit.units.map((u) => [u.id, u]));
  for (let i = 0; i < paper.blocks.length; i++) {
    const u = unitOf.get(paper.blocks[i].id);
    const r = u && u.type === 'paragraph' && (fit.regions.get(u.index) || [])[0];
    if (!r || r.guessed || r.estimated) continue;
    if (r.page > at.page || (r.page === at.page && (r.y0 >= at.y1 - 2 || r.x0 >= at.x1))) return i;
  }
  return paper.blocks.length;
}

// ------------------------------------------------------------------ bold in tables

const TOKEN = /[\p{L}\p{N}]+(?:[.,]\p{N}+)*/gu;
const tokens = (s) => [...letters(String(s || '')).normalize('NFKC').matchAll(TOKEN)].map((m) => m[0].toLowerCase());

// The longest run of words two lists share, in order: for each word of a, its
// place in b (or -1).
function align(a, b) {
  const n = a.length, m = b.length, W = m + 1;
  const L = new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * W + j] = a[i] === b[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
  const out = new Array(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { out[i] = j; i++; j++; } else if (L[(i + 1) * W + j] >= L[i * W + j + 1]) i++; else j++;
  }
  return out;
}

// Most of a table's words must be found in the PDF, in order, before any of
// it is changed; a table too large to compare is left as it is.
const FOUND = 0.85, MOST_WORDS = 6000;

// A table's HTML with the words the PDF prints in bold made bold. printed: the
// words of the table on its page, in the order the PDF has them, each { raw,
// y0, y1, bold }. Returns { html, n, found } (n: how many words became bold;
// found: whether these are the table's words).
export function boldTable(html, printed) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const pieces = [];           // every piece of text in a cell, with its words
  const walk = (n, row) => {
    for (const c of [...n.childNodes]) {
      if (c.nodeType === 3) { const t = tokens(c.nodeValue); if (t.length) pieces.push({ node: c, row, t }); }
      else if (c.nodeType === 1) walk(c, row);
    }
  };
  const cells = [...doc.querySelectorAll('td, th')].filter((c) => !c.querySelector('td, th'));
  cells.forEach((c) => walk(c, c.closest('tr')));
  const a = pieces.flatMap((p) => p.t);
  const seen = [];
  for (const w of printed) for (const t of tokens(w.raw)) seen.push({ t, w });
  if (!a.length || a.length > MOST_WORDS || seen.length > MOST_WORDS) return { html, n: 0, found: false };
  const at = align(a, seen.map((s) => s.t));
  if (at.filter((k) => k >= 0).length < a.length * FOUND) return { html, n: 0, found: false };
  // a word found on another line than the rest of its row is not that word
  let k = 0;
  const rows = new Map();
  for (const p of pieces) {
    p.at = p.t.map(() => at[k++]);
    const ys = rows.get(p.row) || rows.set(p.row, []).get(p.row);
    for (const j of p.at) if (j >= 0) ys.push(seen[j].w.y1);
  }
  const middle = new Map([...rows].map(([r, ys]) => [r, ys.sort((x, y) => x - y)[Math.floor(ys.length / 2)]]));
  const boldAt = (p, j) => j >= 0 && seen[j].w.bold && Math.abs(seen[j].w.y1 - middle.get(p.row)) < (seen[j].w.y1 - seen[j].w.y0) * 1.2;
  let n = 0;
  for (const p of pieces) {
    const el = p.node.parentElement;
    if (el.closest('.ltx_font_bold')) continue;
    const on = p.at.map((j) => boldAt(p, j));
    if (!on.some(Boolean)) continue;
    if (el.closest('math')) {                    // a number or a letter of a formula
      // (a letter that is itself a bold one, as in a vector's name, is bold already)
      if (on.every(Boolean) && !/[\u{1D400}-\u{1D7FF}]/u.test(p.node.nodeValue)) { el.setAttribute('class', `${el.getAttribute('class') || ''} ltx_font_bold`.trim()); n += on.length; }
      continue;
    }
    // word by word: the words in bold, with what joins them, in one piece
    const parts = [];
    let i = 0;
    for (const s of p.node.nodeValue.split(/(\s+)/)) {
      const c = tokens(s).length;
      const b = c ? on.slice(i, i + c).every(Boolean) : null;     // null: a space or a sign, as the word before it
      i += c;
      const last = parts[parts.length - 1];
      if (last && (b === null || b === last.b)) last.s += s; else parts.push({ s, b: !!b });
    }
    const out = parts.filter((x) => x.s).map((x) => {
      if (!x.b) return doc.createTextNode(x.s);
      n += tokens(x.s).length;
      const e = doc.createElement('span');
      e.setAttribute('class', 'ltx_text ltx_font_bold');
      e.textContent = x.s;
      return e;
    });
    p.node.replaceWith(...out);
  }
  return n ? { html: doc.body.innerHTML, n, found: true } : { html, n: 0, found: true };
}

const inside = (w, r) => { const x = (w.x0 + w.x1) / 2, y = (w.y0 + w.y1) / 2; return w.page === r.page && x >= r.x0 - 2 && x <= r.x1 + 2 && y >= r.y0 - 2 && y <= r.y1 + 2; };

// Pieces of one word, which the PDF may print one by one ("3", ".", "14"),
// joined: they touch, on one line. In bold when all its letters and digits are.
export function joinPieces(ws, bold) {
  const out = [];
  let prev = null;
  for (const w of ws) {
    const cur = out[out.length - 1], size = (w.y1 - w.y0) / 1.02;
    const b = /[\p{L}\p{N}]/u.test(w.raw) ? bold(w) : null;       // null: a sign, as the rest
    if (cur && prev.page === w.page && Math.abs(prev.y1 - w.y1) < size * 0.1 && Math.abs(w.x0 - prev.x1) < size * 0.12) {
      cur.raw += w.raw;
      if (b !== null) cur.bold = cur.bold === null ? b : cur.bold && b;
    } else out.push({ raw: w.raw, y0: w.y0, y1: w.y1, bold: b });
    prev = w;
  }
  for (const w of out) w.bold = !!w.bold;
  return out;
}

// The tables of a paper with the PDF's bold: labels of those changed.
export function boldTables(paper, fit) {
  const done = [];
  for (const b of paper.blocks) {
    if (b.type !== 'table') continue;
    const rs = fit.units.filter((u) => u.type === 'table' && (u.id === b.id || u.id.startsWith(`${b.id}:`))).flatMap((u) => fit.regions.get(u.index) || []);
    if (!rs.length) continue;
    // where it was found; else (its place was found in part, or guessed) all of
    // that page, else the pages around it too
    const at = [...new Set(rs.map((r) => r.page))], near = [...new Set(at.flatMap((p) => [p - 1, p, p + 1]))].sort((x, y) => x - y);
    const tries = [() => fit.pageW.flat().filter((w) => rs.some((r) => inside(w, r))), () => at.flatMap((p) => fit.pageW[p] || []), () => near.flatMap((p) => fit.pageW[p] || [])];
    for (const words of tries) {
      const r = boldTable(b.html, joinPieces(words(), fit.bold));
      if (!r.found) continue;
      if (r.n) { b.html = r.html; done.push(b.label || b.id); }
      break;
    }
  }
  return done;
}

// ------------------------------------------------------------------ references left blank

// "Fig. 3", "Table B.2", "Listing A", "§4", or a number alone, "(12)", "3.1"
const NUMBERED = /^(?:(?:figs?|figures?|tabs?|tables?|secs?|sections?|apps?|appendix|eqs?|equations?|algs?|algorithms?|listings?|pseudocode)\b\.?|§)\s*\(?(?:[A-Z]|[A-Z]?\.?\d+)(?:\.\d+)*[a-z]?\)?$|^\(?[A-Z]?\.?\d+(?:\.\d+)*\)?$/;
const isReference = (t) => NUMBERED.test(t.replace(/^[A-Za-z]{2,}/, (w) => w.toLowerCase()));

// A reference whose target the converter lost is an empty place in a sentence
// ("The right of shows …"). The PDF's words between the same words before and
// after it, if they are a reference, are put there, linked if they name a
// figure in `figures` (label -> block id). Returns how many were filled.
export function fillReferences(paper, printed, figures = new Map()) {
  const seen = [];
  printed.forEach((w, i) => tokens(w.raw).forEach((t) => seen.push({ t, i })));
  let n = 0;
  for (const b of paper.blocks) {
    if (!/ltx_missing_label/.test(b.html || '')) continue;
    const doc = new DOMParser().parseFromString(`<body>${b.html}</body>`, 'text/html');
    let here = 0;
    for (const x of [...doc.querySelectorAll('.ltx_missing_label')]) {
      if (text(x)) continue;
      // the words around it, formulas left out (their letters differ in the PDF)
      const before = [], after = [];
      let past = false;
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c === x) past = true;
          else if (c.nodeType === 3) (past ? after : before).push(...tokens(c.nodeValue));
          else if (c.nodeType === 1 && c.tagName.toLowerCase() === 'math') (past ? after : before).push(null);
          else if (c.nodeType === 1) walk(c);
        }
      };
      walk(doc.body);
      const pre = before.slice(before.lastIndexOf(null) + 1).slice(-5);
      const stop = after.indexOf(null);
      const post = (stop < 0 ? after : after.slice(0, stop)).slice(0, 5);
      if (pre.length + post.length < 5) continue;
      const found = new Map();                  // where it ends -> the longest reference that ends there
      for (let i = pre.length; i < seen.length; i++) {
        if (!pre.every((t, k) => seen[i - pre.length + k].t === t)) continue;
        for (let len = 1; len <= 4 && i + len <= seen.length; len++) {
          if (!post.every((t, k) => seen[i + len + k]?.t === t)) continue;
          const said = letters(printed.slice(seen[i].i, seen[i + len - 1].i + 1).map((w) => w.raw).join(' ')).replace(/^[(]+|[),.;:]+$/g, '').replace(/\s+/g, ' ').trim();
          const ok = isReference(said);
          if (ok && said.length > (found.get(i + len) || '').length) found.set(i + len, said);
          if (ok || post.length) break;        // nothing after it: up to where it is a reference
        }
      }
      const ways = new Set(found.values());
      if (ways.size !== 1) continue;            // not found, or in two ways
      const said = [...ways][0];
      const m = said.match(/^Fig(?:ure|\.)?\s*(\d+)/i);
      const id = m && figures.get(`Figure ${m[1]}`);
      const put = doc.createElement(id ? 'a' : 'span');
      put.setAttribute('class', 'ltx_ref');
      if (id) { put.setAttribute('href', `#${id}`); put.setAttribute('data-target', id); put.setAttribute('data-kind', 'figure'); b.refs = [...(b.refs || []), { target: id, kind: 'figure', anchor: id }]; }
      put.textContent = said;
      x.replaceWith(put);
      here++;
    }
    if (!here) continue;
    n += here;
    b.html = doc.body.innerHTML;
    b.text = textOf(doc.body);
    b.words = b.text ? b.text.split(' ').length : 0;
  }
  return n;
}

// ------------------------------------------------------------------ all of it

const LEAST = 20;      // points: a smaller cut is a line or a stray word, not a figure's picture

// paper: as built from arXiv's page (changed in place); assets: its pictures
// (name -> Blob; the pictures cut are added); pdf: the opened PDF.
// Returns { figures, added, bold }: the labels of the figures whose picture is
// now the PDF's, of those that were missing altogether, and of the tables; and
// how many blank references were filled.
export async function completeFromPdf(paper, assets, pdf, { onProgress = () => {}, ops } = {}) {
  onProgress('Comparing with the PDF…');
  const fit = await readPaperPdf(paper, pdf, ops);
  const bold = boldTables(paper, fit);
  // figures missing altogether
  const added = [];
  for (const n of missingNumbers(paper)) {
    const cap = printedCaption(fit.pageW, n, fit.bold);
    if (!cap) continue;
    if (hasWords(paper, cap)) continue;          // on the page after all, in some other form
    const block = captionedFigure(n, cap.runs, `pdf-f${n}`);
    const i = placeOf(paper, fit, cap);
    block.section = i ? paper.blocks[i - 1].section : null;
    paper.blocks.splice(i, 0, block);
    added.push(block);
  }
  const none = (paper.missing_assets || []).map((m) => String(m).match(/^(.*): no image in the source HTML$/)?.[1])
    .concat((paper.missing_assets || []).map((m) => String(m).match(/^(.*): shows parts of one picture/)?.[1]));
  const wanted = new Set([...none, ...guessedDrawings(paper), ...added.map((b) => b.label)].filter(Boolean));
  const labels = paper.blocks.filter((b) => b.type === 'figure' && b.label && wanted.has(b.label)).map((b) => b.label);
  const figures = [];
  if (labels.length) {
    const { pictures } = await figuresFromPdf(paper, pdf, labels, { onProgress, ops });
    for (const b of paper.blocks) {
      const p = b.type === 'figure' && pictures.get(b.label);
      if (!p || b.from_pdf || p.width < LEAST || p.height < LEAST) continue;
      const name = `pdf-${b.id.replace(/[^\w-]+/g, '_')}.png`;
      assets.set(name, p.blob);
      applyPicture(paper, b, name, p);
      figures.push(b.label);
    }
  }
  // a caption with no picture beside it in the PDF is no figure
  paper.blocks = paper.blocks.filter((b) => !b.printed_only || b.from_pdf);
  for (const b of added) { delete b.printed_only; delete b.web_html; }
  const filled = fillReferences(paper, joinPieces(fit.pageW.flat(), fit.bold), new Map(added.filter((b) => b.from_pdf).map((b) => [b.label, b.id])));
  paper.blocks.forEach((b, i) => { b.index = i; });
  for (const s of paper.sections) s.n_blocks = paper.blocks.filter((b) => b.section === s.id).length;
  return { figures, added: added.filter((b) => b.from_pdf).map((b) => b.label), bold, filled };
}
