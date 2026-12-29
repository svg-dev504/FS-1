// web/js/looks.js on invented data: what may change in a paper that has been
// opened, and what must not.
//   node tests/js/looks_test.mjs
import assert from 'node:assert/strict';
import { DOMParser } from 'linkedom';
globalThis.DOMParser = class extends DOMParser {
  parseFromString(h, t) { return super.parseFromString(/<html/i.test(h) ? h : `<!doctype html><html><body>${h.replace(/^<body>|<\/body>$/g, '')}</body></html>`, t); }
};
const { blockOf, newLooks, picturesOf } = await import('../../web/js/looks.js');
let n = 0;
const test = (name, f) => { f(); n++; console.log(`ok  ${name}`); };
const cap = (k, w = 'boats at sea') => `<figcaption class="ltx_caption"><span class="ltx_tag">Figure ${k}: </span>${w}</figcaption>`;
const fig = (k, inner, more = {}) => ({ id: `b${k}`, type: 'figure', section: 's1', label: `Figure ${k}`, refs: [], text: `label Figure ${k}: boats at sea`, html: `<figure class="ltx_figure">${inner}${cap(k)}</figure>`, ...more });
const tab = (k, cell, text = 'Table 1: Speeds 12 15') => ({ id: `b${k}`, type: 'table', section: 's1', label: 'Table 1', refs: [], text, html: `<figure class="ltx_table"><figcaption>Table 1: Speeds</figcaption><table><tr><td>12</td><td>${cell}</td></tr></table></figure>` });
const par = (t) => ({ id: 'b9', type: 'paragraph', section: 's1', refs: [], text: t, html: `<p>${t}</p>` });
const paper = (...blocks) => ({ id: 'p', sections: [{ id: 's1' }], blocks, missing_assets: [] });
const pic = (k) => ({ from_pdf: true, web_html: '<figure>old</figure>', html: `<figure class="ltx_figure"><img src="assets/pdf-b${k}.png">${cap(k)}</figure>` });
const old = paper(fig(2, '<svg><text>label</text></svg>'), tab(3, '15'), par('Words as stored.'));
const now = paper(fig(2, '', pic(2)), tab(3, '<b>15</b>'), par('Words as loaded now.'));

test('a figure and a table take their new look; everything else is as stored', () => {
  const r = newLooks(old, now);
  assert.deepEqual([r.changed, r.marked, r.differs], [['Figure 2', 'Table 1'], [], []]);
  assert.match(r.paper.blocks[0].html, /pdf-b2/); assert.equal(r.paper.blocks[0].from_pdf, true);
  assert.match(r.paper.blocks[1].html, /<b>15/);
  assert.deepEqual(r.paper.blocks[2], old.blocks[2]);
  const bare = (p) => p.blocks.map(({ html, from_pdf, web_html, ...b }) => b);
  assert.deepEqual(bare(r.paper), bare(old));
  assert.deepEqual(picturesOf(r.paper.blocks[0]), ['pdf-b2.png']);
});
test('one with a mark on it, or on its caption, is left alone', () => {
  const r = newLooks(old, now, ['b2:cap', 'b3']);
  assert.deepEqual([r.changed, r.marked], [[], ['Figure 2', 'Table 1']]);
  assert.deepEqual(r.paper, old);
  assert.equal(blockOf('b2:p2:cap'), 'b2');
});
test('other words, another caption or other panels: left alone', () => {
  assert.deepEqual(newLooks(old, paper(tab(3, '16', 'Table 1: Speeds 12 16'))).differs, ['Figure 2', 'Table 1']);
  const other = fig(2, '', { ...pic(2), html: `<figure><img src="assets/pdf-b2.png">${cap(2, 'ships at sea')}</figure>` });
  assert.deepEqual(newLooks(old, paper(other, old.blocks[1])).differs, ['Figure 2']);
  const panels = (x) => `<figure>${[1, 2].map((k) => `<figure class="ltx_figure">${x}${cap(k)}</figure>`).join('')}</figure>`;
  const two = fig(2, '', { html: panels('<svg></svg>') });
  assert.deepEqual(newLooks(paper(two), paper(fig(2, '', pic(2)))).differs, ['Figure 2']);
  assert.deepEqual(newLooks(paper(two), paper({ ...two, html: panels('<img src="assets/a.png">') })).changed, ['Figure 2']);
});
test('pictures chosen before are kept, and a figure still without one is not touched', () => {
  const chosen = fig(2, '', { ...pic(2), html: `<figure><img src="assets/pdf-mine.png">${cap(2)}</figure>` });
  assert.deepEqual(newLooks(paper(chosen), now).paper, paper(chosen));
  const added = fig(2, '<img src="assets/added-b2.png">');
  assert.deepEqual(newLooks(paper(added), now).changed, []);
  const lost = { ...paper(fig(2, '')), missing_assets: ['Figure 2: no image in the source HTML'] };
  assert.deepEqual(newLooks(old, { ...lost, blocks: [...lost.blocks, ...old.blocks.slice(1)] }).changed, []);
});
test('a figure that gets its picture is no longer listed as missing', () => {
  const was = { ...old, missing_assets: ['Figure 2: no image in the source HTML', 'Figure 5: no image in the source HTML'] };
  assert.deepEqual(newLooks(was, now).paper.missing_assets, ['Figure 5: no image in the source HTML']);
});
console.log(`${n} tests passed`);
