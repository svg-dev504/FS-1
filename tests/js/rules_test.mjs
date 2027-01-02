// web/js/rules.js on invented markup in the form arXiv's page has: column
// lines and algorithms drawn as printed, every word kept; and an algorithm
// stored as a figure is read as an algorithm.
//   node tests/js/rules_test.mjs
import assert from 'node:assert/strict';
import { DOMParser } from 'linkedom';
globalThis.DOMParser = class extends DOMParser {
  parseFromString(h, t) { return super.parseFromString(/<html/i.test(h) ? h : `<!doctype html><html><body>${h}</body></html>`, t); }
};
const { layRules } = await import('../../web/js/rules.js');
const { splitCaptions } = await import('../../web/js/captions.js');
let n = 0;
const test = (name, f) => { f(); n++; console.log(`ok  ${name}`); };
const page = (h) => new globalThis.DOMParser().parseFromString(h, 'text/html').body;
const rule = (w = '1.5pt', more = '', c = 'black') => `<span class="ltx_rule" style="width:${w};${more}--ltx-bg-color:${c};display:inline-block;">&nbsp;</span>`;
const td = (inner, cls = '') => `<td class="ltx_td ${cls}">${inner}</td>`;
const table = (...rows) => page(`<table class="ltx_tabular"><tbody>${rows.map((r) => `<tr class="ltx_tr">${r}</tr>`).join('')}</tbody></table>`);

test('a mark at the end of a cell becomes the line between two columns', () => {
  const t = table(td(`<span>Speed&nbsp;</span>${rule()}`, 'ltx_align_left') + td(`<span>12&nbsp;${rule('0.5pt', '', '#D9D5CB')}</span>`, 'ltx_align_right') + td('15', 'ltx_align_center'));
  const words = t.textContent;
  layRules(t); layRules(t);
  const [a, b, c] = t.querySelectorAll('td');
  assert.match(a.getAttribute('style'), /border-right:\s*2px solid var\(--rule\)/);
  assert.match(b.getAttribute('style'), /border-right:\s*1px solid #D9D5CB/);
  assert.ok(!c.getAttribute('style'));
  assert.ok(a.className.includes('ltx_align_left') && b.className.includes('ltx_align_center'), 'a centred cell is centred again');
  assert.equal(t.textContent, words);
});
test('a table with right-aligned columns keeps them', () => {
  const t = table(td(`12${rule()}`, 'ltx_align_right') + td('15', 'ltx_align_right'));
  layRules(t);
  assert.ok([...t.querySelectorAll('td')].every((c) => c.className.includes('ltx_align_right')));
});
test('a rule with a height (a bar, a strut) or between words is left alone', () => {
  const t = table(td(`<span>${rule('40pt', 'height:3pt;')}</span>`) + td(`a ${rule()} b`) + td(`${rule('0.0pt', 'height:9pt;')}x`));
  const before = t.innerHTML;
  layRules(t);
  assert.equal(t.innerHTML, before);
});

const bar = `\u2002${rule('1px', 'height:100%;')}\u2003`;
const num = (k) => `\n   <span class="ltx_tag ltx_tag_listingline"><b>${k}</b></span>\n   `;
const line = (inner) => `<div class="ltx_listingline">${inner}\n</div>`;
const alg = (...lines) => `<figure class="ltx_float ltx_algorithm"><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_float"><span class="ltx_text">Algorithm 1</span> </span>Sailing</figcaption><div class="ltx_listing">${lines.join('')}</div></figure>`;
test('an algorithm: depth of each step, and a foot where a loop closes', () => {
  const t = page(alg(line('\n<b>Input:</b> wind'), line(`${num(1)}<b>while</b> at sea`), line(`${bar}${num(2)}<b>if</b> storm`), line(`${bar}${bar}${num(3)}reef;`), line(`${bar}${num(4)}sail;`), line(`${num(5)}moor;`)));
  const words = t.textContent;
  layRules(t);
  const ls = [...t.querySelectorAll('.ltx_listingline')];
  assert.deepEqual(ls.map((l) => l.style.getPropertyValue('--depth').trim()), ['0', '0', '1', '2', '1', '0']);
  assert.deepEqual(ls.map((l) => l.querySelectorAll('.alg-foot').length), [0, 0, 0, 1, 1, 0]);
  assert.deepEqual([...ls[3].querySelectorAll('.alg-bar')].map((b) => b.style.getPropertyValue('--level').trim()), ['0', '1']);
  assert.equal(t.textContent, words);
});
test('no foot where the loop has an “end” line', () => {
  const t = page(alg(line(`${num(1)}<b>for</b> each`), line(`${bar}${num(2)}sail;`), line(`${num(3)}<b>end</b>`)));
  layRules(t);
  assert.equal(t.querySelectorAll('.alg-foot').length, 0);
});
test('an algorithm stored as a figure is one unit, caption on top', () => {
  const html = alg(line(`${num(1)}sail;`));
  const p = splitCaptions({ blocks: [{ id: 'b1', type: 'figure', label: 'Algorithm 1', html, text: 'x', refs: [] }, { id: 'b2', type: 'figure', label: 'Figure 1', html: '<figure class="ltx_figure"><img src="a.png"><figcaption>Figure 1: Boats</figcaption></figure>', text: 'y', refs: [] }] });
  assert.deepEqual(p.blocks.map((b) => [b.id, b.type]), [['b1', 'algorithm'], ['b2', 'figure'], ['b2:cap', 'caption']]);
  assert.ok(p.blocks[0].html.includes('figcaption'));
});
console.log(`${n} tests passed`);
