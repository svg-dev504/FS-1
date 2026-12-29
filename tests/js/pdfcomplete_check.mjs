// What web/js/pdfcomplete.js finds on real papers: figures arXiv's page lost
// or cannot size, figures missing altogether (their captions), and the bold
// words of tables. The page is read from tests/js/arxiv_pages/<id>.html, the
// PDF from tests/js/arxiv_pdfs/<id>.pdf or, if not saved, from arXiv into memory
// (nothing is written). Cutting pictures needs a browser (the test reader with &complete=1).
//   node tests/js/pdfcomplete_check.mjs <arXiv ID> [more IDs]
import { existsSync, readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { DOMParser } from 'linkedom';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildFromLatexml } from '../../web/js/arxiv.js';
import { boldTables, fillReferences, guessedDrawings, joinPieces, missingNumbers, printedCaption } from '../../web/js/pdfcomplete.js';
import { figureBoxes, readPaperPdf } from '../../web/js/pdffigures.js';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
globalThis.DOMParser = class extends DOMParser {
  parseFromString(h, t) { return super.parseFromString(/<html/i.test(h) ? h : `<!doctype html><html><body>${h.replace(/^<body>|<\/body>$/g, '')}</body></html>`, t); }
};
const here = new URL('.', import.meta.url);
for (const id of process.argv.slice(2)) {
  const html = readFileSync(new URL(`arxiv_pages/${id}.html`, here), 'utf8');
  const { paper } = await buildFromLatexml(html, `https://arxiv.org/html/${id}`, id, { fetchAsset: async () => new Blob([new Uint8Array(100)]) });
  const file = new URL(`arxiv_pdfs/${id}.pdf`, here);
  const data = existsSync(file) ? new Uint8Array(readFileSync(file)) : new Uint8Array(await (await fetch(`https://arxiv.org/pdf/${id}`)).arrayBuffer());
  const pdf = await pdfjs.getDocument({ data, verbosity: 0, fontExtraProperties: true }).promise;
  const fit = await readPaperPdf(paper, pdf, pdfjs.OPS);
  const before = paper.blocks.map((b) => b.html);
  const tables = boldTables(paper, fit);
  console.log(`\n${id}: no picture on arXiv's page: ${(paper.missing_assets || []).join(' | ') || 'none'} · guessed drawings: ${guessedDrawings(paper).join(', ') || 'none'}`);
  for (const n of missingNumbers(paper)) { const c = printedCaption(fit.pageW, n, fit.bold); console.log(`  missing Figure ${n}: ${c ? `page ${c.page + 1}: ${c.runs.map((r) => (r.bold ? `**${r.text}**` : r.text)).join('')}` : 'no caption found'}`); }
  console.log(`  bold added in: ${tables.join(', ') || 'no table'} (of ${paper.blocks.filter((b) => b.type === 'table').length})`);
  if (process.env.SHOW) paper.blocks.forEach((b, i) => {
    if (b.html === before[i]) return;
    const d = new DOMParser().parseFromString(b.html, 'text/html');
    console.log(`  ${b.label}`);
    for (const r of d.querySelectorAll('tr')) console.log('    ', [...r.querySelectorAll('td, th')].map((c) => { const t = c.textContent.replace(/\s+/g, ' ').trim(); const bs = [...c.querySelectorAll('.ltx_font_bold')].map((x) => x.textContent.trim()).join(' '); return bs ? `${t === bs ? '' : t}*${bs}*` : t; }).join(' | '));
  });
  const was = new Map(paper.blocks.map((b) => [b.id, b.text]));
  const blank = paper.blocks.reduce((k, b) => k + (b.html.match(/ltx_missing_label/g) || []).length, 0);
  const filled = fillReferences(paper, joinPieces(fit.pageW.flat(), fit.bold));
  console.log(`  references left blank: ${blank}, filled: ${filled}`);
  for (const b of paper.blocks) if (b.text !== was.get(b.id)) { let i = 0; while (b.text[i] === was.get(b.id)[i]) i++; console.log(`    …${b.text.slice(Math.max(0, i - 40), i + 50)}…  (length ${was.get(b.id).length} -> ${b.text.length})`); }
  const boxes = await figureBoxes(paper, pdf, pdfjs.OPS);
  console.log(`  figures found in the PDF: ${[...boxes.keys()].length} of ${paper.blocks.filter((b) => b.type === 'figure' && b.label).length}`);
}
