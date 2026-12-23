// web/js/pdfrefs.js on invented lines: reading a reference list from a PDF's
// lines and matching citation keys to its entries.
import { DOMParser } from 'linkedom';
import { fillReferences, linesOf, matchKey, needsPdfReferences, referenceEntries } from '../../web/js/pdfrefs.js';

let bad = 0;
const check = (what, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`);
};

// Two pages of one column; text 10 high, headings 14. y counts up from the bottom.
const it = (str, x, y, h = 10) => ({ str, x, y, w: str.length * 5, h });
const pages = [
  { width: 600, height: 800, items: [
    it('7', 300, 20),                                   // page number: left out
    it('Some closing words of the paper.', 70, 600),
    it('References', 70, 560, 14),
    it('[1] Ann Abel and Bo Berg. Deep widgets for', 75, 540), it('everything. In Proc. Widgets, 2021.', 90, 528),
    it('[2] Cy Cole. Fast widgets: a study. arXiv', 75, 510), it('preprint, 2022.', 90, 498),
    it('[3] Di Dorn, Ann Abel, and Ed Eck. Widget-', 75, 480), it('ology revisited. 2021.', 90, 468),
  ] },
  { width: 600, height: 800, items: [
    it('[10] Fay Fox. Slow widgets. 2020.', 71, 700),
    it('[11] Gus Abel. More shallow widgets. 2021.', 71, 680),
    it('A Appendix', 70, 640, 14),
    it('Text of the appendix.', 70, 620),
  ] },
];
const lines = linesOf(pages);
check('page numbers left out', lines.some((l) => l.text === '7'), false);
const found = referenceEntries(lines);
check('numbered', found.numbered, true);
check('entry numbers', found.entries.map((e) => e.n), [1, 2, 3, 10, 11]);
check('entry joined across lines', found.entries[0].text, 'Ann Abel and Bo Berg. Deep widgets for everything. In Proc. Widgets, 2021.');
check('hyphen at a line end kept, no space', found.entries[2].text, 'Di Dorn, Ann Abel, and Ed Eck. Widget-ology revisited. 2021.');
check('stops at the next heading', found.entries[4].text, 'Gus Abel. More shallow widgets. 2021.');

const E = found.entries;
const at = (k) => { const i = matchKey(k, E); return i < 0 ? null : E[i].n; };
check('surname, year and word', at('abel2021deep'), 1);
check('word and two-digit year', at('fastwidgets_arxiv22'), 2);
check('surname and year, no word', at('fox2020'), 10);
check('same surname and year twice, no word: not matched', at('abel2021'), null);
check('word found in no entry: not matched', at('abel2021gadgets'), null);
check('nothing in common: not matched', at('zed1999'), null);

// Two columns on a page: the left column is read before the right.
const two = linesOf([{ width: 600, height: 800, items: [
  it('left one', 50, 700), it('right one', 320, 700), it('left two', 50, 680), it('right two', 320, 680)] }]);
check('two columns in reading order', two.map((l) => l.text), ['left one', 'left two', 'right one', 'right two']);

// Filling a page that has no reference list.
const html = `<html><body><article><p>See <cite class="ltx_cite">[<span class="ltx_ref ltx_missing_citation ltx_ref_self">abel2021deep</span>, <span class="ltx_ref ltx_missing_citation ltx_ref_self">abel2021</span>]</cite>.</p>
<section id="bib" class="ltx_bibliography"><h2>References</h2><ul class="ltx_biblist"> </ul></section></article></body></html>`;
const doc = new DOMParser().parseFromString(html, 'text/html');
check('page needs references', needsPdfReferences(doc), true);
const r = fillReferences(doc, found);
check('filled', [r.entries, r.linked, r.unmatched], [5, 1, ['abel2021']]);
check('citation shown as its number and linked', doc.querySelector('cite').textContent.replace(/\s+/g, ' '), '[1, abel2021]');
check('link target', doc.querySelector('cite a').getAttribute('href'), '#bib.bib1');
check('list item', doc.querySelector('#bib\\.bib4').textContent.replace(/\s+/g, ' ').trim(), '[10] Fay Fox. Slow widgets. 2020.');
check('page no longer needs references', needsPdfReferences(doc), false);

console.log(bad ? `${bad} failed` : 'all passed');
process.exit(bad ? 1 : 0);
