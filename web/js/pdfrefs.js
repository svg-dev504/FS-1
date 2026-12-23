// When arXiv's web version of a paper has no reference list (the authors'
// reference file was not converted: the References section is empty and each
// citation shows its raw key, like "smith2020deep"), the list is taken from
// the paper's PDF, which has it as printed. Each key is matched to its entry
// by the first author's surname, the year and the other words in the key; a
// citation that matches one entry clearly becomes a link to it, shown as the
// PDF shows it (its number, for a numbered list). A key that matches no entry,
// or two equally well, is left as it is.
//
// readPdfLines reads the PDF (in the browser); everything else is plain
// functions on lines of text, so the tests can run them on invented lines.

// Does this arXiv page need its references from the PDF?
export function needsPdfReferences(doc) {
  const list = doc.querySelector('section.ltx_bibliography .ltx_biblist');
  return !!list && !list.querySelector('.ltx_bibitem') && !!doc.querySelector('.ltx_missing_citation');
}

// A PDF's lines of text, in reading order: page by page, and on a page in two
// columns the left column before the right. Each line: { text, x, h, page, col }
// (x: where it starts; h: the height of its letters; col: 0 or 1). Turned text (arXiv's
// stamp in the margin) and the top and bottom 5% of a page (running heads,
// page numbers) are left out.
// pages: [{ width, height, items: [{ str, x, y, w, h }] }], y measured up from
// the bottom as in a PDF.
export function linesOf(pages) {
  const out = [];
  pages.forEach((pg, pi) => {
    const rows = [];
    for (const it of pg.items) {
      if (!it.str || !it.str.trim()) continue;
      if (it.y < pg.height * 0.05 || it.y > pg.height * 0.95) continue;
      let row = rows.find((r) => Math.abs(r.y - it.y) <= Math.max(2, it.h * 0.3));
      if (!row) rows.push(row = { y: it.y, items: [] });
      row.items.push(it);
    }
    const segs = [];
    for (const r of rows) {
      r.items.sort((a, b) => a.x - b.x);
      let cur = null;
      for (const it of r.items) {
        // A gap that spans the middle of the page divides the two columns.
        const split = cur && cur.end < pg.width / 2 && it.x > pg.width / 2 && it.x - cur.end > pg.width * 0.02;
        if (!cur || split) segs.push(cur = { y: r.y, x: it.x, end: it.x + it.w, h: it.h, parts: [] });
        cur.parts.push(it.str);
        cur.end = Math.max(cur.end, it.x + it.w);
        cur.h = Math.max(cur.h, it.h);
      }
    }
    const col = (s) => (s.x >= pg.width / 2 ? 1 : 0);
    segs.sort((a, b) => col(a) - col(b) || b.y - a.y);
    for (const s of segs) {
      const text = s.parts.join(' ').replace(/\s+/g, ' ').trim();
      if (text) out.push({ text, x: s.x, h: s.h, page: pi, col: col(s) });
    }
  });
  return out;
}

const NUMBERED = /^\[(\d+)\]\s*/;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

// The entries of the reference list: what follows the last line that reads
// just "References" (or "Bibliography"), up to the first line that is not part
// of the list (a heading: larger letters, or a line at the list's left edge
// that does not start an entry where entries are numbered).
// Returns { numbered, entries: [{ n, text }] }.
export function referenceEntries(lines) {
  let start = -1;
  lines.forEach((l, i) => { if (/^(references|bibliography)$/i.test(l.text.replace(/[^A-Za-z]/g, ''))) start = i; });
  if (start < 0) return { numbered: false, entries: [] };
  const body = lines.slice(start + 1);
  const numbered = body.slice(0, 5).some((l) => NUMBERED.test(l.text));
  const size = median(body.slice(0, 40).map((l) => l.h));
  const entries = [];
  let cur = null;
  let left = null;               // the list's left edge in this column of this page
  let where = null;
  for (const l of body) {
    if (size && l.h > size * 1.15) break;
    const here = `${l.page}:${l.col}`;
    if (here !== where) { where = here; left = null; }
    let begins;
    if (numbered) {
      begins = NUMBERED.test(l.text);
      if (!begins && cur && left !== null && Math.abs(l.x - left) <= 2) break;
    } else {
      if (left === null || l.x < left - 2) left = l.x;
      begins = Math.abs(l.x - left) <= 2;
    }
    if (begins) {
      if (numbered) left = left === null ? l.x : Math.min(left, l.x);
      const m = l.text.match(NUMBERED);
      cur = { n: m ? Number(m[1]) : entries.length + 1, text: m ? l.text.slice(m[0].length) : l.text };
      entries.push(cur);
    } else if (cur) {
      cur.text += (cur.text.endsWith('-') ? '' : ' ') + l.text;
    } else {
      break;
    }
  }
  return { numbered, entries: entries.map((e) => ({ n: e.n, text: e.text.replace(/\s+/g, ' ').trim() })) };
}

const plain = (s) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// What a citation key says: names, years and other words.
function keyParts(key) {
  const parts = [];
  for (const t of plain(key).split(/[^a-z0-9]+/).filter(Boolean)) {
    let m;
    if ((m = t.match(/^([a-z]+)((?:19|20)\d{2})([a-z0-9]*)$/))) {
      parts.push({ name: m[1] }, { year: m[2] });
      if (m[3]) parts.push({ word: m[3] });
    } else if ((m = t.match(/^((?:19|20)\d{2})$/))) {
      parts.push({ year: m[1] });
    } else if ((m = t.match(/^([a-z]+)(\d{2})$/))) {
      parts.push({ word: m[1] }, { year: `20${m[2]}` });
    } else {
      parts.push({ word: t });
    }
  }
  return parts;
}

// The entry a citation key stands for: its index in entries, or -1 when no
// entry matches clearly (at least the surname and year, or a title word and
// the year, and better than any other entry). A key that names a word
// ("smith2020deep") only matches an entry that has one of its words: the
// same surname and year alone can be another paper by someone of that name.
export function matchKey(key, entries) {
  const parts = keyParts(key);
  const named = parts.filter((p) => p.word && p.word.length >= 3).map((p) => p.word);
  const scores = entries.map((e) => {
    const t = plain(e.text);
    const squashed = t.replace(/[^a-z0-9]/g, '');
    const words = new Set(t.split(/[^a-z0-9]+/).filter(Boolean));
    // The first author: up to the first comma, "and", or full stop after a
    // name (not after an initial, as in "J. Smith").
    const first = t.split(/,| and |(?<=[a-z]{2})\.\s/)[0].trim().split(/\s+/).pop().replace(/[^a-z]/g, '');
    const years = new Set(t.match(/\b(?:19|20)\d{2}\b/g) || []);
    if (named.length && !named.some((w) => squashed.includes(w))) return 0;
    let s = 0;
    for (const p of parts) {
      if (p.name) s += p.name === first ? 3 : words.has(p.name) ? 1 : 0;
      else if (p.year) s += years.has(p.year) ? 1 : 0;
      else if (p.word && p.word.length >= 3) s += squashed.includes(p.word) ? 2 : 0;
    }
    return s;
  });
  const best = Math.max(0, ...scores);
  if (best < 3 || scores.filter((s) => s === best).length > 1) return -1;
  return scores.indexOf(best);
}

// Put the entries into the page's empty reference list and turn each citation
// key that matches an entry into a link to it. Returns how many keys were
// linked and which were not.
export function fillReferences(doc, { numbered, entries }) {
  const list = doc.querySelector('section.ltx_bibliography .ltx_biblist');
  entries.forEach((e, i) => {
    const li = doc.createElement('li');
    li.setAttribute('id', `bib.bib${i + 1}`);
    li.setAttribute('class', 'ltx_bibitem');
    if (numbered) {
      const tag = doc.createElement('span');
      tag.setAttribute('class', 'ltx_tag ltx_role_refnum ltx_tag_bibitem');
      tag.textContent = `[${e.n}]`;
      li.appendChild(tag);
      li.appendChild(doc.createTextNode(' '));
    }
    const block = doc.createElement('span');
    block.setAttribute('class', 'ltx_bibblock');
    block.textContent = e.text;
    li.appendChild(block);
    list.appendChild(li);
  });
  let linked = 0;
  const unmatched = new Set();
  for (const span of [...doc.querySelectorAll('.ltx_missing_citation')]) {
    const key = span.textContent.trim();
    const i = matchKey(key, entries);
    if (i < 0) { unmatched.add(key); continue; }
    const a = doc.createElement('a');
    a.setAttribute('href', `#bib.bib${i + 1}`);
    a.setAttribute('class', 'ltx_ref');
    a.textContent = numbered ? String(entries[i].n) : key;
    span.replaceWith(a);
    linked++;
  }
  return { entries: entries.length, linked, unmatched: [...unmatched] };
}

// The PDF's pages as linesOf wants them. pdf: a pdf.js document.
export async function readPdfLines(pdf) {
  const pages = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const [, , width, height] = page.view;
    const tc = await page.getTextContent();
    const items = tc.items
      .filter((it) => it.str !== undefined && Math.abs(it.transform[1]) < 1e-6 && Math.abs(it.transform[2]) < 1e-6)
      .map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: Math.abs(it.transform[3]) || it.height }));
    pages.push({ width, height, items });
  }
  return linesOf(pages);
}
