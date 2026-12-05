// Where each unit of a paper (passage, caption, table, equation, figure) is on
// the pages of the paper's PDF.
//
// The units come from arXiv's web (HTML) version, so every reader is measured
// in the same units whichever layout they read in. The PDF is the same paper as
// it was typeset. Its words are matched to each unit's words: a unit is placed
// where runs of four of its words in a row appear in the PDF, in reading
// order, so text that the PDF puts elsewhere (a figure placed at the top of the
// next page, a footnote) does not break a passage. A figure is the space just
// above its caption, narrowed to what the page draws there (fitFigures). A
// display equation is not placed by its words (its symbols are spelled
// otherwise in the PDF): it is what the page prints between the passage
// before it and the passage after it (fitEquations). A unit whose words are
// not found gets a thin place right after the unit before it, so it can still
// be reached.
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
    const s = it.str || '';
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
        y0: y - size * 0.8, y1: y + size * 0.22, eol: false });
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
// plots and diagrams), as boxes in the same pixels as pageWords.
// fnArray/argsArray: page.getOperatorList(); OPS: the library's operator codes.
export function pageGraphics({ fnArray, argsArray }, OPS, toView, page) {
  const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [], out = [];
  const add = (x0, y0, x1, y1) => {
    const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => toView(ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]));
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    out.push({ page, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
  };
  for (let i = 0; i < fnArray.length; i++) {
    const f = fnArray[i], a = argsArray[i];
    if (f === OPS.save) stack.push(ctm);
    else if (f === OPS.restore) ctm = stack.pop() || ctm;
    else if (f === OPS.transform) ctm = mul(ctm, a);
    else if (f === OPS.paintFormXObjectBegin) { stack.push(ctm); if (a?.[0]) ctm = mul(ctm, a[0]); }
    else if (f === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (f === OPS.paintImageXObject || f === OPS.paintInlineImageXObject || f === OPS.paintImageMaskXObject
      || f === OPS.paintImageXObjectRepeat || f === OPS.paintSolidColorImageMask) add(0, 0, 1, 1);
    else if (f === OPS.constructPath) {
      const mm = a?.[a.length - 1];
      if (mm && mm.length === 4 && Number.isFinite(mm[0]) && mm[2] >= mm[0]) add(mm[0], mm[1], mm[2], mm[3]);
    }
  }
  return out;
}

// A figure's place is first the whole space next to its caption (placeUnits).
// With what the page draws (pageGraphics, Map page -> boxes), it is narrowed to
// the pictures and lines in that space and the labels just around them, so it
// leaves out text that is not the figure (a paper's title and authors above a
// figure on the first page).
export function fitFigures(regions, units, words, graphics) {
  const capOf = new Map(units.filter((u) => u.type === 'caption' && u.of).map((u) => [u.of, u]));
  const wordBoxes = words.flatMap((x) => x.boxes);
  for (const u of units) {
    if (u.type !== 'figure') continue;
    const r = regions.get(u.index)?.[0];
    const cap = capOf.get(u.id) && regions.get(capOf.get(u.id).index)?.find((x) => x.page === r?.page);
    if (!r || r.guessed || !cap) continue;
    const inside = (b) => b.page === r.page && b.x0 >= r.x0 - 3 && b.x1 <= r.x1 + 3 && b.y0 >= r.y0 - 3 && b.y1 <= r.y1 + 3 && (b.x1 - b.x0 > 1 || b.y1 - b.y0 > 1);
    const g = (graphics.get(r.page) || []).filter(inside);
    if (!g.length) continue;
    const near = wordBoxes.filter(inside);
    let top = Math.min(...g.map((b) => b.y0)), bottom = Math.max(...g.map((b) => b.y1));
    // labels above or below the drawing (a heading over a column of pictures)
    for (let moved = true; moved;) {
      moved = false;
      for (const b of near) {
        if (b.y0 < top && b.y1 >= top - 8) { top = b.y0; moved = true; }
        if (b.y1 > bottom && b.y0 <= bottom + 8) { bottom = b.y1; moved = true; }
      }
    }
    // only the side away from the caption moves: the figure still reaches its caption
    const above = r.y1 <= cap.y0 + 1;
    regions.set(u.index, [{ ...r, ...(above ? { y0: Math.max(r.y0, top - 3) } : { y1: Math.min(r.y1, bottom + 3) }) }]);
  }
  return regions;
}

// Display equations. Each run of equations in a row is placed on what the
// page prints (every glyph, and the strokes of fraction bars and roots when
// graphics are given) between the passage before it and the passage after it,
// in their column; when those two are in different columns or pages, below
// the one and above the other. What belongs to another unit (a figure, a
// caption) is left out. The printed lines are told apart into the equations
// of the run by the widest gaps between them. Words inside an equation then
// belong to it (owner), so they can be selected and marked.
// pagesWords: pageWords(...) of each page (all glyphs, symbols too);
// graphics: Map page -> pageGraphics(...), optional.
export function fitEquations(regions, units, words, owner, pagesWords, graphics = new Map()) {
  const isEq = (u) => u.type === 'equation';
  const solid = (r) => r && !r.guessed && !r.estimated && !r.fitted;
  const pageInfo = pagesWords.map((ws) => {
    if (!ws.length) return null;
    const x0 = Math.min(...ws.map((w) => w.x0)), x1 = Math.max(...ws.map((w) => w.x1));
    return { x0, x1, mid: (x0 + x1) / 2, y0: Math.min(...ws.map((w) => w.y0)), y1: Math.max(...ws.map((w) => w.y1)) };
  });
  // the column a box is in: left, right, or across the page
  const colOf = (r) => {
    const P = pageInfo[r.page];
    if (!P) return { x0: r.x0, x1: r.x1 };
    if (r.x1 <= P.mid + 6) return { x0: P.x0 - 2, x1: P.mid };
    if (r.x0 >= P.mid - 6) return { x0: P.mid, x1: P.x1 + 2 };
    return { x0: P.x0 - 2, x1: P.x1 + 2 };
  };
  const unitIndexAt = new Map(units.map((u, k) => [u.index, k]));
  // A unit's boxes that reach the left edge of their column: every box of a
  // passage has a line starting there. A box that does not is a few symbols of
  // an equation matched to a passage that quotes them, and must not decide
  // where the equation is.
  const centre = (b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
  const inside = (b, r) => { const [x, y] = centre(b); return b.page === r.page && x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1; };
  const firmBoxes = (ui) => {
    const rs = (regions.get(ui) || []).filter(solid);
    const firm = rs.filter((r) => { const col = colOf(r); return r.x0 - col.x0 <= 0.2 * (col.x1 - col.x0); });
    return firm.length ? firm : rs;
  };
  for (let i = 0; i < units.length;) {
    if (!isEq(units[i])) { i++; continue; }
    let j = i;
    while (j < units.length && isEq(units[j])) j++;
    const run = units.slice(i, j);
    let a = null, c = null;
    for (let k = i - 1; k >= 0 && !a; k--) { const r = firmBoxes(units[k].index); if (r.length) a = r[r.length - 1]; }
    for (let k = j; k < units.length && !c; k++) { const r = firmBoxes(units[k].index); if (r.length) c = r[0]; }
    const bands = [];
    if (a && c && a.page === c.page && c.y0 > a.y1 - 2) {
      const ca = colOf(a), cc = colOf(c);
      if (Math.min(ca.x1, cc.x1) - Math.max(ca.x0, cc.x0) > 0) bands.push({ page: a.page, x0: Math.min(ca.x0, cc.x0), x1: Math.max(ca.x1, cc.x1), y0: a.y1, y1: c.y0, from: 'both' });
    }
    if (!bands.length) {
      if (a && pageInfo[a.page]) bands.push({ page: a.page, ...colOf(a), y0: a.y1, y1: pageInfo[a.page].y1 + 1, from: 'top' });
      if (c && pageInfo[c.page]) bands.push({ page: c.page, ...colOf(c), y0: pageInfo[c.page].y0 - 1, y1: c.y0, from: 'bottom' });
    }
    // what is printed in each band, as lines
    const perBand = [];
    for (const band of bands) {
      const others = [];
      for (const [ui, rs] of regions) {
        const u = units[unitIndexAt.get(ui)];
        if (!u || run.includes(u)) continue;
        for (const r of isEq(u) ? rs.filter((x) => x.fitted) : firmBoxes(ui)) if (r.page === band.page) others.push(r);
      }
      const taken = (b) => { const x = (b.x0 + b.x1) / 2, y = (b.y0 + b.y1) / 2; return others.some((r) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1); };
      const inBand = (b) => b.x0 >= band.x0 && b.x1 <= band.x1 && b.y0 >= band.y0 - 1 && b.y1 <= band.y1 + 1;    // wholly between the two passages
      const glyphs = (pagesWords[band.page] || []).filter((b) => inBand(b) && !taken(b));
      const strokes = (graphics.get(band.page) || []).filter((b) => inBand(b) && !taken(b) && b.y1 - b.y0 < 40 && b.x1 - b.x0 < band.x1 - band.x0 + 4);
      const lines = [];
      for (const b of [...glyphs, ...strokes].sort((x, y) => x.y0 - y.y0)) {
        const l = lines.find((q) => Math.min(q.y1, b.y1) - Math.max(q.y0, b.y0) > 0);
        if (l) { l.x0 = Math.min(l.x0, b.x0); l.x1 = Math.max(l.x1, b.x1); l.y0 = Math.min(l.y0, b.y0); l.y1 = Math.max(l.y1, b.y1); }
        else lines.push({ page: band.page, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, glyph: glyphs.includes(b) });
      }
      // lines that came to overlap after growing are one line
      lines.sort((x, y) => x.y0 - y.y0);
      const merged = [];
      for (const l of lines) {
        const m = merged[merged.length - 1];
        if (m && l.y0 < m.y1 - 0.5) { m.x0 = Math.min(m.x0, l.x0); m.x1 = Math.max(m.x1, l.x1); m.y1 = Math.max(m.y1, l.y1); m.glyph = m.glyph || l.glyph; }
        else merged.push({ ...l });
      }
      let keep = merged.filter((l) => l.glyph);     // a stroke alone (a rule between sections) is not an equation
      // below the passage before, or above the passage after: only what is close
      // to it (not a footnote or page number further on)
      const far = (x, y) => y.y0 - x.y1 > 3 * Math.max(10, Math.min(x.y1 - x.y0, y.y1 - y.y0));
      if (band.from === 'top') {
        if (keep.length && far({ y0: a.y1 - 10, y1: a.y1 }, keep[0])) keep = [];
        const k = keep.findIndex((l, n) => n > 0 && far(keep[n - 1], l)); if (k > 0) keep = keep.slice(0, k);
      }
      if (band.from === 'bottom') {
        if (keep.length && far(keep[keep.length - 1], { y0: c.y0, y1: c.y0 + 10 })) keep = [];
        let k = keep.length - 1; while (k > 0 && !far(keep[k - 1], keep[k])) k--; if (k > 0) keep = keep.slice(k);
      }
      // how far it is from the passage it follows (or precedes)
      const dist = !keep.length ? Infinity : band.from === 'bottom' ? c.y0 - keep[keep.length - 1].y1 : keep[0].y0 - a.y1;
      perBand.push({ keep, dist });
    }
    // one equation is in one place: below the passage before it or above the one after it, whichever is nearer
    const usable = perBand.filter((x) => x.keep.length);
    const rows = (run.length === 1 && usable.length > 1 ? [usable.reduce((x, y) => (y.dist < x.dist ? y : x))] : usable).flatMap((x) => x.keep);
    if (!rows.length) { i = j; continue; }
    // the run's equations: split at the widest gaps between lines
    const cuts = rows.slice(1).map((l, k) => ({ k: k + 1, gap: l.page !== rows[k].page || l.y0 < rows[k].y0 ? Infinity : l.y0 - rows[k].y1 }))
      .sort((x, y) => y.gap - x.gap).slice(0, run.length - 1).map((x) => x.k).sort((x, y) => x - y);
    const groups = [];
    let from = 0;
    for (const k of [...cuts, rows.length]) { groups.push(rows.slice(from, k)); from = k; }
    run.forEach((u, n) => {
      const g = groups[n];
      if (!g || !g.length) {
        const prev = n > 0 ? regions.get(run[n - 1].index)?.[0] : null;
        if (prev) regions.set(u.index, [{ page: prev.page, x0: prev.x0, x1: prev.x1, y0: prev.y1, y1: prev.y1 + 6, guessed: true }]);
        return;
      }
      const boxes = [];
      for (const l of g) {
        const o = boxes[boxes.length - 1];
        if (o && o.page === l.page && Math.min(o.x1, l.x1) > Math.max(o.x0, l.x0)) { o.x0 = Math.min(o.x0, l.x0); o.x1 = Math.max(o.x1, l.x1); o.y0 = Math.min(o.y0, l.y0); o.y1 = Math.max(o.y1, l.y1); }
        else boxes.push({ page: l.page, x0: l.x0, x1: l.x1, y0: l.y0, y1: l.y1, fitted: true });
      }
      regions.set(u.index, boxes);
      // the words printed inside it are its words, and a few of them that a
      // passage had taken (a box of a passage inside the equation) go back to it
      words.forEach((w, p) => {
        if (owner[p] === u.index || !w.boxes.every((b) => boxes.some((r) => inside(b, r)))) return;
        const o = owner[p];
        if (o >= 0 && firmBoxes(o).some((r) => w.boxes.some((b) => inside(b, r)))) return;
        owner[p] = u.index;
      });
      for (const [ui, rs] of regions) {
        if (ui === u.index || isEq(units[unitIndexAt.get(ui)] || {})) continue;
        const kept = rs.filter((r) => !boxes.some((q) => inside(r, q)));
        if (kept.length && kept.length < rs.length) regions.set(ui, kept);
      }
    });
    i = j;
  }
  return regions;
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
