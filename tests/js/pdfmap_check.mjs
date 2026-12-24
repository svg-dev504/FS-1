// How well the units of a paper are found on its PDF pages (web/js/pdfmap.js).
// Needs the arXiv web page in tests/js/arxiv_pages/<id>.html and the PDF in
// tests/js/arxiv_pdfs/<id>.pdf (neither is committed). Run:
//   node tests/js/pdfmap_check.mjs            every paper saved there
//   node tests/js/pdfmap_check.mjs 2312.00752 --show
import { readdirSync, readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { DOMParser } from 'linkedom';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildFromLatexml } from '../../web/js/arxiv.js';
import { splitCaptions } from '../../web/js/captions.js';
import { splitEquations } from '../../web/js/equations.js';
import { columnsOf, fitPrinted, joinWords, pageGraphics, pageWords, placeUnits } from '../../web/js/pdfmap.js';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
globalThis.DOMParser = class extends DOMParser {
  parseFromString(h, t) { return super.parseFromString(/<html/i.test(h) ? h : `<!doctype html><html><body>${h}</body></html>`, t); }
};

const here = new URL('.', import.meta.url);
const args = process.argv.slice(2);
const show = args.includes('--show');
const ids = args.filter((a) => !a.startsWith('--'));
const all = readdirSync(new URL('arxiv_pdfs/', here)).filter((f) => f.endsWith('.pdf')).map((f) => f.slice(0, -4));
let bad = 0;
// papers whose layout is known: arXiv IDs -> columns
const expectCols = { '1706.03762': 1, '2312.00752': 1, '2404.19756': 1, '2401.10891': 2 };
for (const id of ids.length ? ids : all) {
  const html = readFileSync(new URL(`arxiv_pages/${id}.html`, here), 'utf8');
  const { paper } = await buildFromLatexml(html, `https://arxiv.org/html/${id}`, id, { fetchAsset: async () => new Blob([new Uint8Array(100)]) });
  splitEquations(splitCaptions(paper));
  paper.blocks.forEach((b, i) => { b.index = i; });
  const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(new URL(`arxiv_pdfs/${id}.pdf`, here))), verbosity: 0 }).promise;
  const pages = [], views = [];
  for (let k = 1; k <= doc.numPages; k++) {
    const page = await doc.getPage(k);
    const vp = page.getViewport({ scale: 1 });
    views.push([page, vp]);
    pages.push(pageWords((await page.getTextContent()).items, (x, y) => vp.convertToViewportPoint(x, y), k - 1));
  }
  const t0 = Date.now();
  const words = joinWords(pages);
  const { regions, owner, stats } = placeUnits(paper.blocks, words);
  const ms = Date.now() - t0;
  // tables, figures and equations on what the pages print (as the reader does)
  const t1 = Date.now();
  const graphics = new Map();
  for (let k = 0; k < views.length; k++) {
    const [page, vp] = views[k];
    graphics.set(k, pageGraphics(await page.getOperatorList(), pdfjs.OPS, (x, y) => vp.convertToViewportPoint(x, y), k));
  }
  const t2 = Date.now();
  fitPrinted(regions, paper.blocks, words, owner, pages, graphics);
  console.log(`   drawings read in ${t2 - t1} ms · fitted in ${Date.now() - t2} ms`);
  const cols = columnsOf(pages, views.map(([, vp]) => vp.width));
  console.log(`${id}: printed in ${cols} column${cols === 1 ? '' : 's'}${expectCols[id] && expectCols[id] !== cols ? `  <-- expected ${expectCols[id]}` : ''}`);
  if (expectCols[id] && expectCols[id] !== cols) bad++;
  const pct = (a, b) => `${Math.round((a / Math.max(1, b)) * 100)}%`;
  console.log(`${id}: ${doc.numPages} pages · text units found ${stats.text_units_found}/${stats.text_units} (${pct(stats.text_units_found, stats.text_units)}) · words ${pct(stats.words_found, stats.words)} · figures ${stats.figures_found}/${stats.figures} · ${ms} ms`);
  if (stats.text_units_found / stats.text_units < 0.85) bad++;
  // order check: units should mostly go forward through the pages
  let back = 0, prev = null;
  for (const b of paper.blocks) {
    const r = regions.get(b.index);
    if (!r || r[0].guessed || r[0].estimated || b.type === 'figure') continue;
    const at = r[0].page * 10000 + r[0].y0;
    if (prev !== null && r[0].page < prev) back++;
    prev = r[0].page;
  }
  console.log(`   units placed on an earlier page than the one before: ${back}`);
  // equations: each on what is printed, none on top of another unit or of another equation
  const eqs = paper.blocks.filter((b) => b.type === 'equation');
  const placed = eqs.filter((b) => regions.get(b.index)?.some((r) => r.fitted));
  const overlaps = (r, q) => r.page === q.page && Math.min(r.x1, q.x1) - Math.max(r.x0, q.x0) > 2 && Math.min(r.y1, q.y1) - Math.max(r.y0, q.y0) > 2;
  let clash = 0;
  for (const e of placed) {
    for (const r of regions.get(e.index)) {
      for (const b of paper.blocks) {
        if (b === e || b.type === 'figure') continue;
        if ((regions.get(b.index) || []).some((q) => !q.guessed && !q.estimated && overlaps(r, q))) { clash++; if (show) console.log(`   equation ${e.label || e.index} overlaps ${b.type} ${b.label || b.index}`); }
      }
    }
  }
  console.log(`   equations placed on what is printed: ${placed.length}/${eqs.length} · overlapping another unit: ${clash}`);
  if (clash) bad++;
  // tables and figures: one box each, on what is printed, on top of no other unit
  const floats = paper.blocks.filter((b) => b.type === 'table' || b.type === 'figure');
  const fitted = floats.filter((b) => regions.get(b.index)?.length === 1 && regions.get(b.index)[0].fitted);
  let over = 0;
  for (const f of fitted) {
    const r = regions.get(f.index)[0];
    for (const b of paper.blocks) {
      if (b === f) continue;
      if ((regions.get(b.index) || []).some((q) => !q.guessed && !q.estimated && overlaps(r, q))) { over++; if (show) console.log(`   ${f.type} ${f.label || f.index} overlaps ${b.type} ${b.label || b.index}`); }
    }
  }
  console.log(`   tables and figures as one box on what is printed: ${fitted.length}/${floats.length} · overlapping another unit: ${over}`);
  if (over) bad++;
  if (show) {
    for (const b of paper.blocks) {
      const r = regions.get(b.index) || [];
      const where = r.map((x) => `p${x.page + 1} ${Math.round(x.x0)},${Math.round(x.y0)}–${Math.round(x.x1)},${Math.round(x.y1)}${x.guessed ? ' (guessed)' : x.fitted ? ' (printed)' : ''}`).join(' | ');
      console.log(`   ${String(b.index).padStart(3)} ${b.type.padEnd(10)} ${(b.label || (b.text || '').slice(0, 40)).replace(/\s+/g, ' ').padEnd(42)} ${where}`);
    }
  }
}
process.exit(bad ? 1 : 0);
