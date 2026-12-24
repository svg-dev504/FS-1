// The browser's arXiv importer (web/js/arxiv.js) must give the same blocks,
// sections, labels, text and links as the Python one (app/ingest.py).
// Pages: the invented page from tests/test_ingest.py, plus any arXiv HTML
// saved in tests/js/arxiv_pages/<id>.html (not committed).
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DOMParser } from 'linkedom';
import { buildFromLatexml } from '../../web/js/arxiv.js';
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const here = new URL('.', import.meta.url);
const P = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const py = P('../../.venv/Scripts/python.exe');
const pageOf = () => execFileSync(py, ['-c', 'import sys; sys.path.insert(0, "."); from tests.test_ingest import PAGE; sys.stdout.write(PAGE)'], { cwd: P('../..') }).toString();
const cases = [{ name: 'invented page', html: pageOf(), file: '-', base: 'https://example.org/html/0000.00000v1' }];
try {
  for (const f of readdirSync(new URL('arxiv_pages/', here)).filter((x) => x.endsWith('.html'))) {
    cases.push({ name: f, html: readFileSync(new URL(`arxiv_pages/${f}`, here), 'utf8'), file: new URL(`arxiv_pages/${f}`, here), base: `https://arxiv.org/html/${f.replace('.html', '')}` });
  }
} catch (_) { /* no saved pages */ }

let bad = 0;
const pick = (b) => ({ id: b.id, type: b.type, section: b.section, label: b.label, text: b.text, caption: b.caption, words: b.words, refs: b.refs });
for (const c of cases) {
  const pyOut = JSON.parse(execFileSync(py, [P('ingest_dump.py'), c.file === '-' ? '-' : fileURLToPath(c.file), c.base], { maxBuffer: 1 << 28 }).toString('utf8'));
  // linkedom splits text at character references (a -&gt; b becomes three
  // pieces); a browser keeps one piece, so join them as a browser would.
  const parse = (h) => { const d = new DOMParser().parseFromString(h, 'text/html'); d.documentElement.normalize(); return d; };
  const { paper } = await buildFromLatexml(c.html, c.base, 'x', { fetchAsset: async () => new Blob([new Uint8Array(100)]), parse });
  const problems = [];
  if (paper.title !== pyOut.title) problems.push(`title: ${paper.title} | ${pyOut.title}`);
  if (JSON.stringify(paper.sections) !== JSON.stringify(pyOut.sections)) problems.push('sections differ');
  if (paper.blocks.length !== pyOut.blocks.length) problems.push(`blocks ${paper.blocks.length} vs ${pyOut.blocks.length}`);
  const n = Math.min(paper.blocks.length, pyOut.blocks.length);
  for (let i = 0; i < n && problems.length < 6; i++) {
    const a = JSON.stringify(pick(paper.blocks[i])), b = JSON.stringify(pick(pyOut.blocks[i]));
    if (a !== b) {
      let at = 0;
      while (at < a.length && a[at] === b[at]) at++;
      const from = Math.max(0, at - 120);     // show where the two part, not only how they start
      problems.push(`block ${i} (from character ${from}):\n  js ${a.slice(from, from + 300)}\n  py ${b.slice(from, from + 300)}`);
    }
    const imgs = (h) => [...h.matchAll(/src="(assets\/[^"]+)"/g)].map((m) => m[1]).join();
    if (imgs(paper.blocks[i].html) !== imgs(pyOut.blocks[i].html)) problems.push(`block ${i} images differ`);
    const styles = (h, re) => (h.match(re) || []).map((t) => (t.match(/style="([^"]*)"/) || [])[1] || '').join('|');
    const boxes = (h) => styles(h, /<div [^>]*ltx_tikz_box[^>]*>/g) + `#${(h.match(/ltx_icon/g) || []).length}#` + styles(h, /<img [^>]*>/g);
    // rebuilt structures: real tables and their spans, figures made of a float's parts, algorithm lines
    const shape = (h) => ['<table', '<figure', '<p[ >]', 'colspan="\\d+"', 'rowspan="\\d+"', 'ltx_listingline', 'ltx_alg_comment', 'padding-left:[\\d.]+em']
      .map((k) => (h.match(new RegExp(k, 'g')) || []).join('')).join('#');
    if (shape(paper.blocks[i].html) !== shape(pyOut.blocks[i].html)) problems.push(`block ${i} tables, figures or algorithm lines differ:\n  js ${shape(paper.blocks[i].html).slice(0, 300)}\n  py ${shape(pyOut.blocks[i].html).slice(0, 300)}`);
    if (boxes(paper.blocks[i].html) !== boxes(pyOut.blocks[i].html)) problems.push(`block ${i} boxes, icons or picture sizes differ:\n  js ${boxes(paper.blocks[i].html).slice(0, 300)}\n  py ${boxes(pyOut.blocks[i].html).slice(0, 300)}`);
  }
  if (JSON.stringify(paper.missing_assets) !== JSON.stringify(pyOut.missing_assets)) problems.push(`missing assets: ${JSON.stringify(paper.missing_assets).slice(0, 200)} | ${JSON.stringify(pyOut.missing_assets).slice(0, 200)}`);
  console.log(problems.length ? `DIFFERENT ${c.name}\n${problems.join('\n')}` : `same      ${c.name}: ${paper.blocks.length} blocks, ${paper.sections.length} sections`);
  if (problems.length) bad++;
}
process.exit(bad ? 1 : 0);
