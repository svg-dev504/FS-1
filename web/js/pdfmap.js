// Where each unit of a paper (passage, caption, table, equation, figure) is on
// the pages of the paper's PDF.
//
// The units come from arXiv's web (HTML) version, so every reader is measured
// in the same units whichever layout they read in. The PDF is the same paper as
// it was typeset. Its words are matched to each unit's words: a unit is placed
// where runs of four of its words in a row appear in the PDF, in reading
// order, so text that the PDF puts elsewhere (a figure placed at the top of the
// next page, a footnote) does not break a passage. Then what the page prints
// decides the rest (fitPrinted): a table is one box around all of it, a
// figure is what is drawn next to its caption, and a display equation (whose
// symbols the PDF spells otherwise) is the printed lines between the passage
// before it and the passage after it that are not lines of text. A unit whose
// words are not found gets a thin place right after the unit before it, so it
// can still be reached.
// Nothing here draws or fetches: it runs in the browser and in the tests.

// A word as it is compared: letters and digits only, lower case
// ("Figure", "figure:" and "ﬁgure" are the same word).
export const norm = (w) => w.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
export const textWords = (text) => String(text || '').split(/\s+/).map(norm).filter(Boolean);

// The words of one PDF page, each with its box (in the page's own pixels at
// scale 1, origin at the top left). items: page.getTextContent().items;
// toView: viewport.convertToViewportPoint. Turned text (the arXiv stamp in the
// margin) is left out.
export function pageWords(items, toView, page) {
  const out = [];
  for (const it of items) {
    const s = it.str || '', font = it.fontName;
    if (!s.trim()) { if (it.hasEOL && out.length) out[out.length - 1].eol = true; continue; }
    const [a, b, c, d, e, f] = it.transform;
    if (Math.abs(b) > Math.abs(a) || Math.abs(c) > Math.abs(d)) continue;
    const size = Math.hypot(c, d) || it.height || 10;
    const [x, y] = toView(e, f);
    const width = it.width || size * s.length * 0.5;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(s))) {
      out.push({ raw: m[0], page, x0: x + width * (m.index / s.length), x1: x + width * ((m.index + m[0].length) / s.length),
        y0: y - size * 0.8, y1: y + size * 0.22, eol: false, font });
    }
    if (it.hasEOL && out.length) out[out.length - 1].eol = true;
  }
  return out;
}

// All pages' words in reading order, compared form; a word hyphenated at the
// end of a line is joined with the rest of it ("compu-" "tation").
export function joinWords(pagesWords) {
  const all = pagesWords.flat();
  const out = [];
  for (let i = 0; i < all.length; i++) {
    const t = all[i], next = all[i + 1];
    const lineEnd = next && (t.eol || next.page !== t.page || next.y0 > t.y1 - 1);
    if (/[A-Za-z]-$/.test(t.raw) && next && lineEnd) {
      const w = norm(t.raw.slice(0, -1)) + norm(next.raw);
      if (w) out.push({ w, boxes: [t, next] });
      i++;
      continue;
    }
    const w = norm(t.raw);
    if (w) out.push({ w, boxes: [t] });
  }
  return out;
}

// Whether the paper is printed in two columns: on its first pages, most lines
// of text sit in the left or the right half of the page, not across both.
// pagesWords: pageWords(...) of each page; widths: each page's width.
export function columnsOf(pagesWords, widths) {
  let left = 0, right = 0, across = 0;
  pagesWords.slice(0, 6).forEach((ws, k) => {
    const W = widths[k], mid = W / 2;
    const lines = [];
    for (const w of ws) {
      const l = lines[lines.length - 1];
      if (l && Math.abs(w.y0 - l.y0) < 2 && w.x0 >= l.x0 && w.x0 - l.x1 < W * 0.02) { l.x1 = Math.max(l.x1, w.x1); l.n++; }
      else lines.push({ x0: w.x0, x1: w.x1, y0: w.y0, n: 1 });
    }
    for (const l of lines) {
      if (l.n < 4) continue;      // labels in figures, numbers, headings
      if (l.x1 <= mid + W * 0.01) left++;
      else if (l.x0 >= mid - W * 0.01) right++;
      else across++;
    }
  });
  const all = left + right + across;
  return all && left >= all * 0.3 && right >= all * 0.3 ? 2 : 1;
}

// What a PDF page draws besides text (pictures, and the lines and shapes of
// plots and diagrams), as boxes in the same pixels as pageWords, each cut to
// what is visible of it (a picture larger than its frame is clipped by it).
// Paths that only clip are not drawn and are left out.
// fnArray/argsArray: page.getOperatorList(); OPS: the library's operator codes.
export function pageGraphics({ fnArray, argsArray }, OPS, toView, page) {
  const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  let ctm = [1, 0, 0, 1, 0, 0], clip = null, clipNext = false, lastPath = null;
  const stack = [], out = [];
  const boxOf = (x0, y0, x1, y1) => {
    const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => toView(ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]));
    const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  };
  const cut = (b, c) => (c ? { x0: Math.max(b.x0, c.x0), y0: Math.max(b.y0, c.y0), x1: Math.min(b.x1, c.x1), y1: Math.min(b.y1, c.y1) } : b);
  const add = (b) => { const v = cut(b, clip); if (v.x1 >= v.x0 && v.y1 >= v.y0) out.push({ page, ...v }); };
  const PAINTS = [OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke];
  for (let i = 0; i < fnArray.length; i++) {
    const f = fnArray[i], a = argsArray[i];
    if (f === OPS.save) stack.push([ctm, clip]);
    else if (f === OPS.restore) [ctm, clip] = stack.pop() || [ctm, clip];
    else if (f === OPS.transform) ctm = mul(ctm, a);
    else if (f === OPS.paintFormXObjectBegin) {
      stack.push([ctm, clip]);
      if (a?.[0]) ctm = mul(ctm, a[0]);
      const bb = a?.[1];
      if (bb && bb.length === 4) clip = cut(boxOf(bb[0], bb[1], bb[2], bb[3]), clip);
    } else if (f === OPS.paintFormXObjectEnd) [ctm, clip] = stack.pop() || [ctm, clip];
    else if (f === OPS.clip || f === OPS.eoClip) {
      // the clipping path comes just before (older versions) or just after
      if (lastPath === i - 1 && argsArray[i - 1]) { const mm = argsArray[i - 1][argsArray[i - 1].length - 1]; if (mm?.length === 4) clip = cut(boxOf(mm[0], mm[1], mm[2], mm[3]), clip); }
      else clipNext = true;
    } else if (f === OPS.paintImageXObject || f === OPS.paintInlineImageXObject || f === OPS.paintImageMaskXObject
      || f === OPS.paintImageXObjectRepeat || f === OPS.paintSolidColorImageMask) add(boxOf(0, 0, 1, 1));
    else if (f === OPS.constructPath) {
      const mm = a?.[a.length - 1];
      const ok = mm && mm.length === 4 && Number.isFinite(mm[0]) && mm[2] >= mm[0];
      if (ok && clipNext) clip = cut(boxOf(mm[0], mm[1], mm[2], mm[3]), clip);
      // painted, not only a clipping path (the painting operator is its first argument in newer versions)
      const paints = typeof a?.[0] === 'number' ? PAINTS.includes(a[0]) : fnArray[i + 1] !== OPS.clip && fnArray[i + 1] !== OPS.eoClip && fnArray[i + 1] !== OPS.endPath;
      if (ok && paints && !clipNext) add(boxOf(mm[0], mm[1], mm[2], mm[3]));
      clipNext = false;
      lastPath = i;
    }
  }
  return out;
}

// What the page prints decides where tables, figures and display equations
// are; their words alone do not. Run after placeUnits, with every page's
// glyphs (pageWords(...) of each page, symbols too) and what each page draws
// (Map page -> pageGraphics(...)):
//   tables: one box around the whole table (its rules and every cell);
//   figures: the pictures, lines and labels drawn next to their caption, in
//     the caption's column (or across the page when the caption is);
//   display equations: the printed lines that are not lines of text, between
//     the passage before and the passage after, one box per printed line.
// Words printed inside one of these then belong to it (owner), and a passage
// that had taken a few of them gets its boxes again without them.
export function fitPrinted(regions, units, words, owner, pagesWords, graphics = new Map()) {
  const P = paperFrame(pagesWords);
  fitTables(regions, units, words, owner, P, graphics);
  fitFigures(regions, units, words, owner, P, graphics);
  fitEquations(regions, units, words, owner, P, graphics);
  return regions;
}

const FLOAT = new Set(['figure', 'caption', 'table', 'algorithm']);
const solid = (r) => r && !r.guessed && !r.estimated;
const mid = (b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
const within = (b, r, pad = 0) => { const [x, y] = mid(b); return b.page === r.page && x >= r.x0 - pad && x <= r.x1 + pad && y >= r.y0 - pad && y <= r.y1 + pad; };
const union = (bs, page) => ({ page, x0: Math.min(...bs.map((b) => b.x0)), y0: Math.min(...bs.map((b) => b.y0)), x1: Math.max(...bs.map((b) => b.x1)), y1: Math.max(...bs.map((b) => b.y1)) });

// Each page's text area and middle, and whether the paper is in two columns.
// Left and right are the paper's usual ones (a page that holds only a figure
// has a narrow caption, not narrow margins).
function paperFrame(pagesWords) {
  const ext = pagesWords.map((ws) => (ws.length ? { x0: Math.min(...ws.map((w) => w.x0)), x1: Math.max(...ws.map((w) => w.x1)) } : null)).filter(Boolean);
  const median = (xs) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const X0 = median(ext.map((e) => e.x0)), X1 = median(ext.map((e) => e.x1));
  const pages = pagesWords.map((ws) => {
    if (!ws.length) return null;
    const x0 = Math.min(X0, ...ws.map((w) => w.x0)), x1 = Math.max(X1, ...ws.map((w) => w.x1));
    return { x0, x1, mid: (X0 + X1) / 2, y0: Math.min(...ws.map((w) => w.y0)), y1: Math.max(...ws.map((w) => w.y1)) };
  });
  const two = columnsOf(pagesWords, pages.map((f) => (f ? f.x0 + f.x1 : 612))) === 2;
  return { pages, two, glyphs: pagesWords, heads: runningHeads(pagesWords) };
}

// The running head of each page: a line in the top fifth of the page that is
// printed, the same words at the same height, on many pages (the paper's
// title, the authors, the page's number). Its bottom on each page (or null). A running head's
// words may be the paper's own (its title), so they can count as text; a
// figure at the top of a page still never reaches up into it.
function runningHeads(pagesWords) {
  // (numbers count as the same: a page's number changes from page to page)
  const lineKey = (ws, w) => `${Math.round(w.y0)}|${ws.filter((v) => Math.abs(v.y0 - w.y0) < 1.5).slice(0, 4).map((v) => norm(v.raw).replace(/\d+/g, '#')).join(' ')}`;
  const seen = new Map();
  const tops = pagesWords.map((ws) => {
    if (!ws.length) return [];
    const y1 = Math.max(...ws.map((w) => w.y1)), y0 = Math.min(...ws.map((w) => w.y0));
    const lim = y0 + (y1 - y0) * 0.2;
    const keys = new Set(ws.filter((w) => w.y0 <= lim).map((w) => lineKey(ws, w)));
    for (const k of keys) seen.set(k, (seen.get(k) || 0) + 1);
    return [...keys];
  });
  const need = Math.max(3, Math.ceil(pagesWords.length * 0.3));
  return pagesWords.map((ws, k) => {
    const heads = tops[k].filter((key) => seen.get(key) >= need).map((key) => +key.split('|')[0]);
    if (!heads.length) return null;
    const hw = ws.filter((w) => heads.some((y) => Math.abs(w.y0 - y) < 1.5));
    return Math.max(...hw.map((w) => w.y1));
  });
}

// The column a box is in on its page: left, right, or the whole width (a
// box across the middle, or any box of a paper in one column).
function columnOf(P, r) {
  const F = P.pages[r.page];
  if (!F) return { x0: r.x0, x1: r.x1 };
  if (P.two && r.x1 <= F.mid + 6) return { x0: F.x0 - 4, x1: F.mid };
  if (P.two && r.x0 >= F.mid - 6) return { x0: F.mid, x1: F.x1 + 4 };
  return { x0: F.x0 - 4, x1: F.x1 + 4 };
}

// A passage's boxes again, from the words it still has.
function reboxTextUnits(regions, units, words, owner, changed) {
  for (const ui of changed) {
    const u = units.find((x) => x.index === ui);
    if (!u || FLOAT.has(u.type) || u.type === 'equation') continue;
    const mine = [];
    owner.forEach((o, p) => { if (o === ui) mine.push(...words[p].boxes); });
    if (mine.length) regions.set(ui, boxesOf(mine));
  }
}

// The words printed inside a unit's boxes are its words.
function claimWords(regions, units, words, owner, ui, boxes, keep = () => false) {
  const changed = new Set();
  words.forEach((w, p) => {
    if (owner[p] === ui || !w.boxes.every((b) => boxes.some((r) => within(b, r, 1)))) return;
    if (owner[p] >= 0 && keep(owner[p])) return;
    if (owner[p] >= 0) changed.add(owner[p]);
    owner[p] = ui;
  });
  reboxTextUnits(regions, units, words, owner, changed);
}

// A table: its words are placed by placeUnits, a box per run of lines (the
// heading row, the body, the caption). It is one box: around all of them on
// the page that holds most of it, the rules drawn along it, and whatever else
// is printed inside.
function fitTables(regions, units, words, owner, P, graphics) {
  for (const u of units) {
    if (u.type !== 'table' && u.type !== 'algorithm') continue;
    const rs = (regions.get(u.index) || []).filter(solid);
    if (!rs.length) continue;
    const byPage = new Map();
    for (const r of rs) byPage.set(r.page, [...(byPage.get(r.page) || []), r]);
    const size = (xs) => xs.reduce((s, r) => s + (r.x1 - r.x0) * (r.y1 - r.y0), 0);
    const [page, onPage] = [...byPage].reduce((x, y) => (size(y[1]) > size(x[1]) ? y : x));
    // the boxes that lie together (a stray match further down the page is not the table)
    onPage.sort((x, y) => x.y0 - y.y0);
    const runs = [[onPage[0]]];
    for (const r of onPage.slice(1)) { const g = runs[runs.length - 1]; if (r.y0 - Math.max(...g.map((q) => q.y1)) < 40) g.push(r); else runs.push([r]); }
    let box = union(runs.reduce((x, y) => (size(y) > size(x) ? y : x)), page);
    const col = columnOf(P, box);
    const others = [];
    for (const [ui, xs] of regions) if (ui !== u.index) for (const r of xs) if (solid(r) && r.page === page && r.x1 - r.x0 > 0.25 * (col.x1 - col.x0)) others.push(r);
    const free = (b) => !others.some((r) => within(b, r));
    const drawn = (graphics.get(page) || []).filter((g) => g.x1 - g.x0 <= col.x1 - col.x0 + 8 && g.y1 - g.y0 < 0.8 * (P.pages[page]?.y1 || 800) && free(g));
    const glyphs = (P.glyphs[page] || []).filter(free);
    // grow by the rules along it and the cells printed next to it
    for (let grown = true; grown;) {
      grown = false;
      for (const b of [...drawn, ...glyphs]) {
        const [x] = mid(b);
        if (x < col.x0 || x > col.x1 || within(b, box)) continue;
        const across = Math.min(b.x1, box.x1) - Math.max(b.x0, box.x0) > 0.5 * Math.min(b.x1 - b.x0, box.x1 - box.x0);
        const near = b.y1 >= box.y0 - 6 && b.y0 <= box.y1 + 6;
        if (across && near) { box = union([box, b], page); grown = true; }
      }
    }
    const fitted = { ...box, fitted: true };
    regions.set(u.index, [fitted]);
    claimWords(regions, units, words, owner, u.index, [fitted], (o) => FLOAT.has(units.find((x) => x.index === o)?.type));
  }
}

// How far from a drawing a label printed beside it may be, in points: any
// text close by (NEAR), and, a little further (a row's name at its left, a
// panel's title above it), words that are the figure's own on arXiv's page
// (in its drawing); a heading as near as that is no part of it.
const NEAR = 8, LABEL_GAP = 16;

// A figure: what the page draws next to its caption (pictures, the lines of
// plots and diagrams, and the labels among them), in the caption's column or
// across the page when the caption is across it; above the caption, or below
// it when nothing is drawn above. Passages and other floats bound it.
function fitFigures(regions, units, words, owner, P, graphics) {
  const capOf = new Map(units.filter((u) => u.type === 'caption' && u.of).map((u) => [u.of, u]));
  const top = textTop(words), bottom = textBottom(words);
  for (const u of units) {
    if (u.type !== 'figure') continue;
    const cu = capOf.get(u.id);
    const capRs = cu ? (regions.get(cu.index) || []).filter(solid) : [];
    if (!capRs.length) continue;
    const page = capRs[0].page;
    const cap = union(capRs.filter((r) => r.page === page), page);
    const F = P.pages[page];
    if (!F) continue;
    const area = columnOf(P, cap);
    // what bounds it: other units' boxes (not figures, whose places are not
    // known yet), and captions beside this one (panels side by side)
    const stops = [];
    for (const v of units) {
      if (v === u || v === cu || v.type === 'figure' || v.type === 'equation') continue;
      for (const r of regions.get(v.index) || []) {
        if (!solid(r) || r.page !== page) continue;
        const beside = Math.min(r.y1, cap.y1) - Math.max(r.y0, cap.y0) > 0;
        if (v.type === 'caption' && beside) { if (r.x0 >= cap.x1) area.x1 = Math.min(area.x1, (cap.x1 + r.x0) / 2); else if (r.x1 <= cap.x0) area.x0 = Math.max(area.x0, (r.x1 + cap.x0) / 2); continue; }
        const over = Math.min(r.x1, area.x1) - Math.max(r.x0, area.x0);
        if (over > 0.5 * Math.min(r.x1 - r.x0, area.x1 - area.x0) && r.x1 - r.x0 > 0.25 * (area.x1 - area.x0)) stops.push(r);
      }
    }
    const inArea = (b) => { const [x] = mid(b); return x >= area.x0 && x <= area.x1 && b.x1 - b.x0 <= (area.x1 - area.x0) * 1.15; };
    // the figure's own words on arXiv's page (those of its drawing; not its caption's)
    const ownWords = new Set((u.text || '').split(/\s+/).map(norm).filter(Boolean));
    const own = { has: (b) => ownWords.has(norm(b.raw)) };
    const blocked = (b) => stops.some((r) => within(b, r));
    const drawnIn = (y0, y1) => {
      const inBand = (b) => { const [, y] = mid(b); return y >= y0 && y <= y1 && b.y1 - b.y0 <= y1 - y0 + 10; };
      const g = (graphics.get(page) || []).filter((b) => (b.x1 - b.x0 > 0.5 || b.y1 - b.y0 > 0.5) && inArea(b) && inBand(b) && !blocked(b));
      const t = (P.glyphs[page] || []).filter((b) => inArea(b) && inBand(b) && !blocked(b));
      if (!g.length) return t.length >= 3 ? union(t, page) : null;      // a figure made of text
      // the drawing, and the labels printed next to it (text that a picture's
      // frame hides is in the PDF too, but away from what is shown)
      let box = union(g, page);
      for (let grown = true; grown;) {
        grown = false;
        for (const b of t) {
          if (within(b, box)) continue;
          const d = own.has(b) ? LABEL_GAP : NEAR;
          const touch = b.x1 >= box.x0 - d && b.x0 <= box.x1 + d && b.y1 >= box.y0 - d && b.y0 <= box.y1 + d;
          if (touch) { box = union([box, b], page); grown = true; }
        }
      }
      return box;
    };
    // a figure is inside the text area: never the running head above it or
    // the page number below it, which a figure at the top or foot would touch
    let y0 = top - 4;
    const head = P.heads[page];
    if (head != null && head < cap.y0) {
      y0 = Math.max(y0, head + 1);
      // and the rule printed just under the running head
      for (const b of graphics.get(page) || []) {
        if (b.y1 - b.y0 <= 1.5 && b.y0 >= head - 2 && b.y0 <= head + 15 && b.x1 - b.x0 > 0.5 * (area.x1 - area.x0)) y0 = Math.max(y0, b.y1 + 0.5);
      }
    }
    for (const r of stops) if (r.y1 <= cap.y0 + 1) y0 = Math.max(y0, r.y1);
    let found = cap.y0 - y0 >= 12 ? drawnIn(y0, cap.y0 - 1) : null;
    if (!found) {
      let y1 = bottom + 4;
      for (const r of stops) if (r.y0 >= cap.y1 - 1) y1 = Math.min(y1, r.y0);
      if (y1 - cap.y1 >= 12) found = drawnIn(cap.y1 + 1, y1);
    }
    if (!found) continue;
    const box = { page, x0: found.x0 - 2, y0: found.y0 - 2, x1: found.x1 + 2, y1: found.y1 + 2, fitted: true };
    regions.set(u.index, [box]);
    claimWords(regions, units, words, owner, u.index, [box], (o) => FLOAT.has(units.find((x) => x.index === o)?.type));
  }
}

// A printed line split where its baselines are a line apart: more than 1.35
// times the size of its glyphs (the lines of an equation are a line and a gap
// apart; the parts of a fraction are closer). A glyph's baseline and size come
// from its box (pageWords: from 0.8 size above the baseline to 0.22 below).
// Only glyphs of the line's main size count (not scripts or limits, not big
// operators, not brackets, whose big forms are drawn from pieces above and
// below the line, not equation numbers, which can sit between two lines);
// every glyph then goes to the line whose height it is in (else the nearest),
// and two lines that still touch meet half way. A line of text (most of its
// glyphs are a passage's: isText) is a line of its own even when an equation
// right after it touches it.
function splitRows(l, isText) {
  const sizeOf = (b) => (b.y1 - b.y0) / 1.02;
  const baseOf = (b) => b.y1 - 0.22 * sizeOf(b);
  const plain = l.glyphs.filter((b) => !/[\u0000-\u001f\uE000-\uF8FF]/.test(b.raw) && !/^[()\[\]{}|‖⟨⟩⌈⌉⌊⌋]+$/.test(b.raw) && !/^\(\w+(\.\w+)?\)$/.test(b.raw));
  if (plain.length < 2) return [l];
  const sizes = plain.filter((b) => !/^[∑∏∐∫∬∭∮⋃⋂⨁⨂⋁⋀]+$/.test(b.raw)).map(sizeOf).sort((a, b) => a - b);
  if (!sizes.length) return [l];
  const body = sizes[Math.floor((sizes.length - 1) * 0.9)];
  const main = plain.filter((b) => sizeOf(b) >= 0.85 * body && sizeOf(b) <= 1.3 * body).sort((a, b) => baseOf(a) - baseOf(b));
  // glyphs on one baseline (or half a line apart: a raised symbol), then, when
  // neither is a line of text, baselines a fraction apart
  const textual = (bs) => bs.filter(isText).length * 2 > bs.length;
  const same = [];
  for (const b of main) { const g = same[same.length - 1]; if (g && baseOf(b) - g.last <= 0.3 * body) { g.last = baseOf(b); g.bs.push(b); } else same.push({ last: baseOf(b), bs: [b] }); }
  const rows = [];
  for (const g of same) {
    const r = rows[rows.length - 1], d = r ? baseOf(g.bs[0]) - r.last : Infinity;
    if (d <= 0.5 * body || (d <= 1.35 * body && !textual(r.bs) && !textual(g.bs))) { r.last = g.last; r.bs.push(...g.bs); } else rows.push({ last: g.last, bs: [...g.bs] });
  }
  // one symbol alone (a sum sign in a line of text) is not a line
  for (let k = 0; k < rows.length && rows.length > 1; k++) {
    if (rows[k].bs.length > 1 || isText(rows[k].bs[0])) continue;
    const y = rows[k].last, up = rows[k - 1], down = rows[k + 1];
    const to = !up ? down : !down ? up : y - up.last <= baseOf(down.bs[0]) - y ? up : down;
    to.bs.push(...rows[k].bs);
    to.bs.sort((a, b) => baseOf(a) - baseOf(b));
    to.last = baseOf(to.bs[to.bs.length - 1]);
    rows.splice(k, 1); k--;
  }
  if (rows.length < 2) return [l];
  const span = rows.map((r) => [baseOf(r.bs[0]) - 0.8 * body, r.last + 0.22 * body]);
  const at = span.map(([a, b]) => (a + b) / 2);
  const out = at.map(() => ({ page: l.page, side: l.side, x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, glyphs: [], strokes: [] }));
  const put = (b, list) => {
    const y = (b.y0 + b.y1) / 2;
    const fits = span.map(([a, c], n) => (y >= a && y <= c ? n : -1)).filter((n) => n >= 0);
    const near = (best, v, n) => (Math.abs(v - y) < Math.abs(at[best] - y) ? n : best);
    const k = fits.length ? fits.reduce((best, n) => near(best, at[n], n), fits[0]) : at.reduce(near, 0);
    const o = out[k];
    o.x0 = Math.min(o.x0, b.x0); o.x1 = Math.max(o.x1, b.x1); o.y0 = Math.min(o.y0, b.y0); o.y1 = Math.max(o.y1, b.y1);
    o[list].push(b);
  };
  l.glyphs.forEach((b) => put(b, 'glyphs'));
  l.strokes.forEach((b) => put(b, 'strokes'));
  const kept = out.filter((o) => o.glyphs.length);
  for (let k = 1; k < kept.length; k++) {
    if (kept[k].y0 < kept[k - 1].y1) { const m = (kept[k].y0 + kept[k - 1].y1) / 2; kept[k - 1].y1 = m; kept[k].y0 = m; }
  }
  return kept;
}

// Display equations. A printed line is a line of text when most of its words
// belong to passages (placeUnits); an equation is made of the other printed
// lines (glyphs, and the strokes of fraction bars and roots) between the last
// line of text of the passage before it and the first line of text of the
// passage after it: in their column, or, when those two are in different
// columns or pages, the lines just below the one and just above the other.
// What is inside a table or figure is left out. Each printed line of an
// equation is a box of its own; equations in a row are told apart by their
// numbers, else by the widest gaps between their lines.
function fitEquations(regions, units, words, owner, P, graphics) {
  const isEq = (u) => u?.type === 'equation';
  const unitAt = new Map(units.map((u) => [u.index, u]));
  const jOf = new Map();
  words.forEach((w, j) => w.boxes.forEach((b) => jOf.set(b, j)));
  const textGlyph = (b) => { const j = jOf.get(b); const u = j != null && owner[j] >= 0 ? unitAt.get(owner[j]) : null; return !!u && !isEq(u) && u.type !== 'figure'; };
  const floats = [];
  for (const u of units) if (FLOAT.has(u.type)) for (const r of regions.get(u.index) || []) if (solid(r)) floats.push(r);
  const inFloat = (b) => floats.some((r) => within(b, r, 1));
  // printed lines, page by page and column by column, in reading order
  const lines = [];
  P.glyphs.forEach((ws, page) => {
    const F = P.pages[page];
    if (!F) return;
    const side = (b) => (P.two && mid(b)[0] >= F.mid ? 1 : 0);
    const strokes = (graphics.get(page) || []).filter((g) => g.y1 - g.y0 < 40 && g.x1 - g.x0 > 1 && g.x1 - g.x0 < (P.two ? F.mid - F.x0 : F.x1 - F.x0) + 4);
    const items = [...ws.map((b) => ({ b, glyph: true })), ...strokes.map((b) => ({ b, glyph: false }))].filter((x) => !inFloat(x.b));
    for (const s of [0, 1]) {
      const own = [];
      for (const { b, glyph } of items.filter((x) => side(x.b) === s).sort((x, y) => x.b.y0 - y.b.y0)) {
        const l = own.find((q) => Math.min(q.y1, b.y1) - Math.max(q.y0, b.y0) > 0);
        if (l) { l.x0 = Math.min(l.x0, b.x0); l.x1 = Math.max(l.x1, b.x1); l.y0 = Math.min(l.y0, b.y0); l.y1 = Math.max(l.y1, b.y1); (glyph ? l.glyphs : l.strokes).push(b); }
        else own.push({ page, side: s, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, glyphs: glyph ? [b] : [], strokes: glyph ? [] : [b] });
      }
      // lines that came to overlap after growing are one line
      own.sort((x, y) => x.y0 - y.y0);
      const merged = [];
      for (const l of own) {
        const m = merged[merged.length - 1];
        if (m && l.y0 < m.y1 - 0.5) { m.x0 = Math.min(m.x0, l.x0); m.x1 = Math.max(m.x1, l.x1); m.y1 = Math.max(m.y1, l.y1); m.glyphs.push(...l.glyphs); m.strokes.push(...l.strokes); }
        else merged.push(l);
      }
      // a stroke alone between two lines close to it (a fraction bar) joins them
      for (let k = 1; k < merged.length - 1; k++) {
        const [a, s2, c] = [merged[k - 1], merged[k], merged[k + 1]];
        if (s2.glyphs.length || s2.y0 - a.y1 > 4 || c.y0 - s2.y1 > 4) continue;
        a.x0 = Math.min(a.x0, s2.x0, c.x0); a.x1 = Math.max(a.x1, s2.x1, c.x1); a.y1 = c.y1; a.glyphs.push(...c.glyphs); a.strokes.push(...s2.strokes, ...c.strokes);
        merged.splice(k, 2); k--;
      }
      // lines whose tall symbols (big brackets) or scripts touch are still
      // separate lines when their baselines are a line apart
      const rows = merged.filter((l) => l.glyphs.length).flatMap((l) => splitRows(l, textGlyph));
      // a line of small glyphs just above or below a line (the limits of a sum)
      // is part of it
      const sizeOf = (l) => { const z = l.glyphs.map((b) => (b.y1 - b.y0) / 1.02).sort((x, y) => x - y); return { max: z[z.length - 1], mid: z[Math.floor(z.length / 2)] }; };
      for (let k = 0; k < rows.length; k++) {
        const l = rows[k], up = rows[k - 1], down = rows[k + 1];
        const into = [up, down].filter((o) => o && sizeOf(l).max < 0.8 * sizeOf(o).mid && Math.max(o.y0 - l.y1, l.y0 - o.y1) <= 4)
          .sort((x, y) => Math.max(x.y0 - l.y1, l.y0 - x.y1) - Math.max(y.y0 - l.y1, l.y0 - y.y1))[0];
        if (!into) continue;
        into.x0 = Math.min(into.x0, l.x0); into.x1 = Math.max(into.x1, l.x1); into.y0 = Math.min(into.y0, l.y0); into.y1 = Math.max(into.y1, l.y1);
        into.glyphs.push(...l.glyphs); into.strokes.push(...l.strokes);
        rows.splice(k, 1); k--;
      }
      lines.push(...rows);
      // the page number at the foot of the page is not part of anything
      const last = lines.filter((l) => l.page === page).sort((x, y) => y.y1 - x.y1)[0];
      if (last && /^[0-9ivxlc]{1,4}$/i.test(last.glyphs.map((b) => b.raw).join('')) && last.y0 > F.y1 - 30) lines.splice(lines.indexOf(last), 1);
    }
  });
  // which lines are text, and whose
  for (const l of lines) {
    const js = [...new Set(l.glyphs.map((b) => jOf.get(b)).filter((j) => j != null))];
    const mine = js.filter((j) => owner[j] >= 0 && !isEq(unitAt.get(owner[j])) && unitAt.get(owner[j])?.type !== 'figure');
    l.units = new Set(mine.map((j) => owner[j]));
    const raw = l.glyphs.map((b) => b.raw);
    const plain = raw.filter((w) => /^[A-Za-z][a-z]{2,}[,.;:]?$/.test(w)).length;
    // most of its words are a passage's, or it reads as plain prose (a footnote)
    l.text = (mine.length * 2 > js.length && mine.length >= 1) || (raw.length >= 6 && plain >= 0.6 * raw.length);
    l.number = raw.join('').replace(/\s+/g, '');
  }
  const order = (l) => l.page * 4 + l.side;
  lines.sort((x, y) => order(x) - order(y) || x.y0 - y.y0);
  lines.forEach((l, k) => { l.k = k; });
  const anchor = (u) => u && !FLOAT.has(u.type) && !isEq(u);
  const textLinesOf = (ui) => lines.filter((l) => l.text && l.units.has(ui));
  const far = (x, y) => y.y0 - x.y1 > 3 * Math.max(10, Math.min(x.y1 - x.y0, y.y1 - y.y0));
  for (let i = 0; i < units.length;) {
    if (!isEq(units[i])) { i++; continue; }
    let j = i;
    while (j < units.length && isEq(units[j])) j++;
    const run = units.slice(i, j);
    let tA = [], tC = [];
    for (let k = i - 1; k >= 0 && !tA.length; k--) if (anchor(units[k])) tA = textLinesOf(units[k].index);
    for (let k = j; k < units.length && !tC.length; k++) if (anchor(units[k])) tC = textLinesOf(units[k].index);
    // the passage before ends just before the passage after begins: of their
    // lines, the nearest pair in that order (a sentence that the page prints
    // twice must not move either end)
    let a = tA[tA.length - 1] || null, c = tC[0] || null;
    if (a && c && c.k <= a.k) {
      let best = null;
      for (const x of tA) for (const y of tC) if (y.k > x.k && (!best || y.k - x.k < best[1].k - best[0].k)) best = [x, y];
      if (best) [a, c] = best;
    }
    i = j;
    const groups = [];
    const same = a && c && order(a) === order(c);
    if (same && c.k > a.k) groups.push({ rows: lines.slice(a.k + 1, c.k).filter((l) => !l.text), dist: 0 });
    else {
      if (a && (!c || c.k > a.k)) {     // just below the passage before, down to a line of text or a wide gap
        const rows = [];
        for (let k = a.k + 1, prev = a; k < lines.length && order(lines[k]) === order(a); k++) {
          const l = lines[k];
          if (l.text || far(prev, l)) break;
          rows.push(l); prev = l;
        }
        if (rows.length) groups.push({ rows, dist: rows[0].y0 - a.y1 });
      }
      if (c && (!a || c.k > a.k)) {     // just above the passage after, up to a line of text or a wide gap
        const rows = [];
        for (let k = c.k - 1, next = c; k >= 0 && order(lines[k]) === order(c); k--) {
          const l = lines[k];
          if (l.text || far(l, next)) break;
          rows.unshift(l); next = l;
        }
        if (rows.length) groups.push({ rows, dist: c.y0 - rows[rows.length - 1].y1 });
      }
    }
    // one equation is in one place: whichever of the two is nearer its passage
    const picked = run.length === 1 && groups.length > 1 ? [groups.reduce((x, y) => (y.dist < x.dist ? y : x))] : groups;
    let rows = picked.flatMap((g) => g.rows);
    if (!rows.length) continue;
    // an equation number on a line of its own belongs to the line nearest it
    rows = rows.filter((l, k) => {
      if (!/^\(\w+(\.\w+)?\)$/.test(l.number)) return true;
      const near = [rows[k - 1], rows[k + 1]].filter((x) => x && x.page === l.page && x.side === l.side)
        .sort((x, y) => Math.min(Math.abs(x.y1 - l.y0), Math.abs(l.y1 - x.y0)) - Math.min(Math.abs(y.y1 - l.y0), Math.abs(l.y1 - y.y0)))[0];
      if (!near) return true;
      near.x0 = Math.min(near.x0, l.x0); near.x1 = Math.max(near.x1, l.x1); near.y0 = Math.min(near.y0, l.y0); near.y1 = Math.max(near.y1, l.y1); near.number += l.number;
      return false;
    });
    // the run's equations: rows between one equation's last number and the
    // next one's first, cut at the widest gap; without numbers, the widest gaps
    const gap = (k) => (rows[k].page !== rows[k - 1].page || rows[k].side !== rows[k - 1].side ? Infinity : rows[k].y0 - rows[k - 1].y1);
    const tags = run.map((u) => [...String(u.label || '').matchAll(/\(([^()]+)\)/g)].map((m) => `(${m[1]})`));
    const rowOf = (t) => rows.findIndex((l) => l.number.includes(t));
    let cuts = null;
    if (run.length > 1 && tags.every((t) => t.length)) {
      cuts = [];
      for (let n = 0; n + 1 < run.length && cuts; n++) {
        const last = rowOf(tags[n][tags[n].length - 1]), hi = rowOf(tags[n + 1][0]);
        const lo = Math.max(last + 1, (cuts[cuts.length - 1] || 0) + 1);
        if (last < 0 || hi < lo) { cuts = null; break; }
        let best = lo;
        for (let k = lo; k <= hi; k++) if (gap(k) > gap(best)) best = k;
        cuts.push(best);
      }
    }
    if (!cuts) cuts = rows.slice(1).map((_, k) => k + 1).sort((x, y) => gap(y) - gap(x)).slice(0, run.length - 1).sort((x, y) => x - y);
    let from = 0;
    run.forEach((u, n) => {
      const to = n < cuts.length ? cuts[n] : rows.length;
      const g = rows.slice(from, to);
      from = to;
      if (!g.length) {
        const prev = n > 0 ? regions.get(run[n - 1].index)?.at(-1) : null;
        if (prev) regions.set(u.index, [{ page: prev.page, x0: prev.x0, x1: prev.x1, y0: prev.y1, y1: prev.y1 + 6, guessed: true }]);
        return;
      }
      // how high a line is: from its glyphs that have characters of their own
      // (pieces of big brackets are placed by the PDF away from where they show)
      const boxes = g.map((l) => {
        const sure = [...l.glyphs.filter((b) => !/[\u0000-\u001f\uE000-\uF8FF]/.test(b.raw)), ...l.strokes];
        const y0 = sure.length ? Math.max(l.y0, Math.min(...sure.map((b) => b.y0))) : l.y0, y1 = sure.length ? Math.min(l.y1, Math.max(...sure.map((b) => b.y1))) : l.y1;
        return { page: l.page, x0: l.x0, x1: l.x1, y0, y1, fitted: true };
      });
      regions.set(u.index, boxes);
      claimWords(regions, units, words, owner, u.index, boxes, (o) => isEq(unitAt.get(o)) || FLOAT.has(unitAt.get(o)?.type));
      // a box of a passage that is wholly inside the equation goes
      for (const [ui, rs] of regions) {
        if (ui === u.index || isEq(unitAt.get(ui))) continue;
        const kept = rs.filter((r) => !boxes.some((q) => within(r, q)));
        if (kept.length && kept.length < rs.length) regions.set(ui, kept);
      }
    });
  }
}

const GRAM = 4;

// For each unit, the boxes it covers: Map(unit index -> [{page, x0, y0, x1, y1}]),
// which unit each word belongs to (owner: word -> unit index, -1 for none),
// and how much was found. units: the paper's blocks in order ({index, type,
// text, of}); words: joinWords(...).
export function placeUnits(units, words) {
  const T = words.map((x) => x.w);
  const at = new Map();
  for (let p = 0; p + GRAM <= T.length; p++) {
    const k = T.slice(p, p + GRAM).join(' ');
    let a = at.get(k);
    if (!a) at.set(k, (a = []));
    a.push(p);
  }
  const owner = new Int32Array(T.length).fill(-1);
  const found = new Map();      // unit index -> word positions
  let ptr = 0;
  for (const u of units) {
    if (u.type === 'figure' || u.type === 'equation') continue;    // placed by what the page draws (fitFigures, fitEquations)
    const W = textWords(u.text);
    if (!W.length) continue;
    const pos = W.length >= GRAM ? byRuns(W, at, ptr, owner, words) : byPhrase(W, T, ptr, owner);
    if (!pos.length) continue;
    for (const p of pos) if (owner[p] < 0) owner[p] = u.index;
    found.set(u.index, pos);
    ptr = Math.max(ptr, pos[pos.length - 1] + 1);
  }
  const regions = new Map();
  for (const [i, pos] of found) {
    const mine = pos.filter((p) => owner[p] === i);
    if (mine.length) regions.set(i, boxesOf(mine.flatMap((p) => words[p].boxes)));
  }
  // figures: the space above their caption
  const byIndex = new Map(units.map((u) => [u.index, u]));
  const capOf = new Map(units.filter((u) => u.type === 'caption' && u.of).map((u) => [u.of, u]));
  for (const u of units) {
    if (u.type !== 'figure') continue;
    const cap = capOf.get(u.id);
    const r = cap && regions.get(cap.index);
    if (r) { const box = figureAbove(r, words, regions, cap.index); if (box) regions.set(u.index, [box]); }
  }
  // What was not found (an equation whose symbols the PDF spells otherwise):
  // the space between the units before and after it, when both are in the
  // same column of the same page; else a thin place right after the unit before.
  for (let i = 0; i < units.length;) {
    if (regions.get(units[i].index)?.length) { i++; continue; }
    let j = i;
    while (j < units.length && !regions.get(units[j].index)?.length) j++;
    const before = i > 0 ? regions.get(units[i - 1].index) : null, after = j < units.length ? regions.get(units[j].index) : null;
    const a = before?.[before.length - 1], c = after?.[0];
    const overlap = a && c ? Math.min(a.x1, c.x1) - Math.max(a.x0, c.x0) : 0;
    if (a && c && a.page === c.page && overlap > 0.5 * Math.min(a.x1 - a.x0, c.x1 - c.x0) && c.y0 - a.y1 > 8) {
      const step = (c.y0 - a.y1) / (j - i);
      for (let k = i; k < j; k++) {
        regions.set(units[k].index, [{ page: a.page, x0: Math.min(a.x0, c.x0), x1: Math.max(a.x1, c.x1), y0: a.y1 + step * (k - i) + 1, y1: a.y1 + step * (k - i + 1) - 1, estimated: true }]);
      }
    }
    i = j;
  }
  let last = null;
  for (const u of units) {
    const r = regions.get(u.index);
    if (r && r.length) { last = r[r.length - 1]; continue; }
    if (last) regions.set(u.index, [{ page: last.page, x0: last.x0, x1: last.x1, y0: last.y1, y1: last.y1 + 6, guessed: true }]);
  }
  const first = units.map((u) => regions.get(u.index)).find((r) => r && r.length);
  for (const u of units) {
    if (regions.has(u.index) || !first) continue;
    const f = first[0];
    regions.set(u.index, [{ page: f.page, x0: f.x0, x1: f.x1, y0: Math.max(0, f.y0 - 6), y1: f.y0, guessed: true }]);
  }
  const textUnits = units.filter((u) => u.type !== 'figure' && u.type !== 'equation' && textWords(u.text).length);
  const wordsIn = textUnits.reduce((s, u) => s + textWords(u.text).length, 0);
  const wordsFound = [...found].reduce((s, [i, pos]) => s + pos.filter((p) => owner[p] === i).length, 0);
  return {
    regions, owner,
    stats: { units: units.length, text_units: textUnits.length, text_units_found: textUnits.filter((u) => found.has(u.index)).length,
      figures: units.filter((u) => u.type === 'figure').length, figures_found: units.filter((u) => u.type === 'figure' && regions.get(u.index)?.some((x) => !x.guessed)).length,
      words: wordsIn, words_found: wordsFound },
  };
}

// A unit of four words or more: the runs of four of its words found in the
// PDF, grouped by how far they are shifted (one group: the passage as one
// stretch; a figure placed inside it splits it into two groups close together).
// The best group is the biggest one, preferring one just after the unit before.
function byRuns(W, at, ptr, owner, words) {
  const hits = [];
  for (let s = 0; s + GRAM <= W.length; s++) {
    const ps = at.get(W.slice(s, s + GRAM).join(' '));
    if (!ps || ps.length > 12) continue;
    for (const p of ps) hits.push({ p, d: p - s });
  }
  if (!hits.length) return [];
  hits.sort((x, y) => x.d - y.d || x.p - y.p);
  const groups = [];
  for (const h of hits) {
    const g = groups[groups.length - 1];
    if (g && h.d - g.dLast <= 8) { g.hits.push(h); g.dLast = h.d; } else groups.push({ hits: [h], dLast: h.d });
  }
  for (const g of groups) {
    g.start = Math.min(...g.hits.map((h) => h.p)); g.end = Math.max(...g.hits.map((h) => h.p)) + GRAM;
    g.free = g.hits.filter((h) => owner[h.p] < 0).length;
    const off = g.start >= ptr - 30 ? g.start - ptr : (ptr - g.start) * 4;
    g.score = g.free - off / 400;
  }
  const best = groups.reduce((x, y) => (y.score > x.score ? y : x));
  if (best.free < Math.min(2, W.length - GRAM + 1)) return [];
  const span = W.length + 400;
  // other groups: a passage split by a float has two big parts; a few words that
  // also appear inside a drawing make only a small group, left out
  const keep = groups.filter((g) => g === best || (g.free >= Math.max(3, best.free * 0.2) && Math.abs(g.hits[0].d - best.hits[0].d) <= span && g.start >= best.start - span && g.end <= best.end + span));
  const pos = new Set();
  for (const g of keep) {
    const covered = [...new Set(g.hits.flatMap((h) => [h.p, h.p + 1, h.p + 2, h.p + 3]))].sort((x, y) => x - y);
    for (let k = 0; k < covered.length; k++) {
      pos.add(covered[k]);
      const gap = covered[k + 1] - covered[k];
      // a word or three that differ (a symbol, a footnote mark), if they sit
      // between their neighbours on the page (not a page number at the foot)
      if (gap > 1 && gap <= 4) for (let p = covered[k] + 1; p < covered[k + 1]; p++) if (between(words[p], words[covered[k]], words[covered[k + 1]])) pos.add(p);
    }
  }
  return [...pos].sort((x, y) => x - y);
}

// A unit of one to three words: the same words in a row, soon after the unit before.
function byPhrase(W, T, ptr, owner) {
  for (let p = Math.max(0, ptr - 20); p + W.length <= Math.min(T.length, ptr + 600); p++) {
    if (owner[p] >= 0) continue;
    let ok = true;
    for (let k = 0; k < W.length && ok; k++) ok = T[p + k] === W[k];
    if (ok) return W.map((_, k) => p + k);
  }
  return [];
}

// Word boxes -> one box per stretch of lines: the lines of a passage in one
// column make one box; a passage running into the next column or page gets
// another box there.
export function boxesOf(boxes) {
  const lines = [];
  for (const b of boxes) {
    const l = lines[lines.length - 1];
    if (l && l.page === b.page && Math.abs(b.y0 - l.y0) < (l.y1 - l.y0) * 0.6 && b.x0 > l.x0 - 30 && b.x0 - l.x1 < 250) {
      l.x0 = Math.min(l.x0, b.x0); l.x1 = Math.max(l.x1, b.x1); l.y0 = Math.min(l.y0, b.y0); l.y1 = Math.max(l.y1, b.y1);
    } else lines.push({ page: b.page, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1 });
  }
  const out = [];
  for (const l of lines) {
    const o = out[out.length - 1];
    const lh = l.y1 - l.y0;
    const sameColumn = o && o.page === l.page && l.x0 < o.x1 && l.x1 > o.x0 && Math.abs(l.x0 - o.x0) < Math.max(40, (o.x1 - o.x0) * 0.25);
    if (sameColumn && l.y0 - o.y1 < lh * 1.2 && l.y0 > o.y0 - 2) {
      o.x0 = Math.min(o.x0, l.x0); o.x1 = Math.max(o.x1, l.x1); o.y1 = Math.max(o.y1, l.y1);
    } else out.push({ ...l });
  }
  return out;
}

// A figure: the space above its caption (on the caption's page, as wide as
// the caption), up to the nearest passage above it or the top of the text area
// of the pages; when there is no room above, the space below the caption. Words inside a drawing belong to no passage, so they do not stop it.
function figureAbove(capRegion, words, regions, capIndex) {
  const c = capRegion[0];
  const mine = capRegion.filter((r) => r.page === c.page);
  const capLeft = Math.min(...mine.map((r) => r.x0)), capRight = Math.max(...mine.map((r) => r.x1));
  let y = textTop(words);
  for (const [i, rs] of regions) {
    if (i === capIndex) continue;
    for (const r of rs) {
      if (r.page !== c.page || r.guessed || r.y1 > c.y0 + 1) continue;
      const overlap = Math.min(r.x1, capRight) - Math.max(r.x0, capLeft);
      if (overlap > (capRight - capLeft) * 0.3 && r.x1 - r.x0 > (capRight - capLeft) * 0.3) y = Math.max(y, r.y1);
    }
  }
  if (c.y0 - y >= 24) return { page: c.page, x0: capLeft, x1: capRight, y0: y + 3, y1: c.y0 - 3 };
  // no room above (the caption is at the top of the page): the figure is below it
  const last = mine[mine.length - 1];
  let end = textBottom(words);
  for (const [i, rs] of regions) {
    if (i === capIndex) continue;
    for (const r of rs) {
      if (r.page !== c.page || r.guessed || r.y0 < last.y1 - 1) continue;
      const overlap = Math.min(r.x1, capRight) - Math.max(r.x0, capLeft);
      if (overlap > (capRight - capLeft) * 0.3 && r.x1 - r.x0 > (capRight - capLeft) * 0.3) end = Math.min(end, r.y0);
    }
  }
  if (end - last.y1 < 24) return null;
  return { page: c.page, x0: capLeft, x1: capRight, y0: last.y1 + 3, y1: end - 3 };
}

// The top of the text area: where the text starts on most pages.
const tops = new WeakMap();
function textTop(words) {
  if (tops.has(words)) return tops.get(words);
  const first = new Map();
  for (const x of words) { const b = x.boxes[0]; if (!first.has(b.page) || b.y0 < first.get(b.page)) first.set(b.page, b.y0); }
  const ys = [...first.values()].sort((a, b) => a - b);
  const top = ys.length ? ys[Math.floor(ys.length * 0.25)] : 0;
  tops.set(words, top);
  return top;
}

// The bottom of the text area: where the text ends on most pages.
function textBottom(words) {
  const last = new Map();
  for (const x of words) { const b = x.boxes[0]; if (!last.has(b.page) || b.y1 > last.get(b.page)) last.set(b.page, b.y1); }
  const ys = [...last.values()].sort((a, b) => a - b);
  return ys.length ? ys[Math.floor(ys.length * 0.75)] : 0;
}

// Is word x on the page between words a and b (same page, not above or below both)?
function between(x, a, b) {
  const bx = x.boxes[0], ba = a.boxes[a.boxes.length - 1], bb = b.boxes[0];
  if (ba.page === bb.page) return bx.page === ba.page && bx.y0 >= Math.min(ba.y0, bb.y0) - 2 && bx.y1 <= Math.max(ba.y1, bb.y1) + 2;
  return bx.page === ba.page ? bx.y0 >= ba.y0 - 2 && bx.y1 <= ba.y1 + 2 : bx.page === bb.page && bx.y0 >= bb.y0 - 2 && bx.y1 <= bb.y1 + 2;
}
