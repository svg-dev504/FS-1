// web/js/pdfcomplete.js on invented data: gaps in the figures' numbers, a
// caption read from the PDF's words, bold in tables, and what must not change.
//   node tests/js/pdfcomplete_test.mjs
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { DOMParser } from 'linkedom';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
globalThis.DOMParser = class extends DOMParser {
  parseFromString(h, t) { return super.parseFromString(/<html/i.test(h) ? h : `<!doctype html><html><body>${h.replace(/^<body>|<\/body>$/g, '')}</body></html>`, t); }
};
const { boldTable, captionedFigure, fillReferences, guessedDrawings, hasWords, joinPieces, missingNumbers, printedCaption } = await import('../../web/js/pdfcomplete.js');
const { isBoldFont } = await import('../../web/js/pdffonts.js');
const { carryPictures } = await import('../../web/js/pdffigures.js');
const { buildFromLatexml } = await import('../../web/js/arxiv.js');
let n = 0;
const test = async (name, f) => { await f(); n++; console.log(`ok  ${name}`); };

const fig = (k, extra = '') => ({ id: `b${k}`, type: 'figure', label: `Figure ${k}`, text: `Figure ${k} : words`, html: `<figure>${extra}<figcaption><span class="ltx_tag ltx_tag_figure">Figure ${k}: </span>words</figcaption></figure>` });

await test('bold fonts by name', () => {
  for (const f of ['ABCDEF+CMBX10', 'XYZABC+NimbusRomNo9L-Medi', 'Arial-BoldMT', 'SFBX1000', 'LinBiolinumTB-Bold', 'Inter-Black']) assert.ok(isBoldFont(f), f);
  for (const f of ['ABCDEF+CMR10', 'NimbusRomNo9L-Regu', 'CMMI10', 'Roboto-Medium', 'CMSY7', '', undefined]) assert.ok(!isBoldFont(f), String(f));
});

await test('gaps in the numbers of the figures', () => {
  assert.deepEqual(missingNumbers({ blocks: [fig(2), fig(3), fig(5)] }), [1, 4]);
  assert.deepEqual(missingNumbers({ blocks: [fig(1), fig(2)] }), []);
  assert.deepEqual(missingNumbers({ blocks: [] }), []);
  // two figures in one drawing: only the first gives the label
  const two = { ...fig(1), html: '<figure><svg><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_block">Figure 1: </span>a</figcaption><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_block">Figure 2: </span>b</figcaption></svg></figure>' };
  assert.deepEqual(missingNumbers({ blocks: [two, fig(3)] }), []);
});

// words as pageWords gives them: 10 pt type, a line every 12 pt
const words = (line, y, x = 50, font = 'r') => line.split(' ').map((raw) => { const w = { raw, page: 0, x0: x, x1: x + raw.length * 5, y0: y - 8, y1: y + 2.2, font }; x = w.x1 + 3; return w; });

await test('a caption as printed: lines joined, split words made whole, the text below left out', () => {
  const ws = [...words('We refer to Figure 1. It is above', 40), ...words('Figure 1. An inven-', 100), ...words('ted ﬁgure of blocks.', 112), ...words('The text goes on here', 140)];
  const c = printedCaption([ws], 1);
  assert.equal(c.runs.map((r) => r.text).join(''), 'Figure 1. An invented figure of blocks.');
  assert.equal(printedCaption([ws], 2), null);
  const b = captionedFigure(1, c.runs, 'pdf-f1');
  assert.equal(b.label, 'Figure 1');
  assert.equal(b.text, 'Figure 1 : An invented figure of blocks.');
  assert.match(b.html, /ltx_tag_figure">Figure 1: <\/span>An invented figure of blocks\.<\/figcaption>/);
  assert.ok(hasWords({ blocks: [{ text: 'Figure 1 : An invented figure of blocks.' }] }, c));
  assert.ok(!hasWords({ blocks: [{ text: 'Something else entirely.' }] }, c));
});

await test('bold in a caption is kept, and signs are escaped', () => {
  const ws = [...words('Figure 3:', 100), ...words('A title.', 100, 97, 'b'), ...words('a<b here', 100, 143)];
  const b = captionedFigure(3, printedCaption([ws], 3, (w) => w.font === 'b').runs, 'x');
  assert.match(b.html, /ltx_font_bold">\s*A title\.<\/span>\s*a&lt;b here/);
});

const cell = (t) => `<td class="ltx_td"><span class="ltx_text">${t}</span></td>`;
const table = (rows) => `<figure class="ltx_table"><table>${rows.map((r) => `<tr>${r.map(cell).join('')}</tr>`).join('')}</table></figure>`;
const print = (rows) => rows.flatMap((r, i) => r.flatMap((t, k) => [{ raw: t.replace(/\*/g, ''), page: 0, x0: 50 + k * 60, x1: 80 + k * 60, y0: i * 14, y1: i * 14 + 10, bold: /\*/.test(t) }]));
const starred = (html) => { const d = new DOMParser().parseFromString(html, 'text/html'); return [...d.querySelectorAll('tr')].map((r) => [...r.querySelectorAll('td')].map((c) => { const b = c.querySelector('.ltx_font_bold'); return b ? `*${c.textContent}*` : c.textContent; })); };

await test('numbers printed in bold become bold; the same number elsewhere does not; words unchanged', () => {
  const rows = [['Way', 'One', 'Two'], ['A', '1.25', '*3.50*'], ['B', '*1.10*', '3.50'], ['Ours', '1.10', '4.00']];
  const html = table(rows.map((r) => r.map((t) => t.replace(/\*/g, ''))));
  const r = boldTable(html, print(rows));
  assert.deepEqual(starred(r.html), rows);
  const plain = (h) => new DOMParser().parseFromString(h, 'text/html').body.textContent;
  assert.equal(plain(r.html), plain(html));
});

await test('a table whose words are not those of the PDF is left alone', () => {
  const html = table([['A', '1.0'], ['B', '2.0']]);
  const r = boldTable(html, print([['*X*', '*7.0*'], ['Y', '9.0']]));
  assert.equal(r.html, html);
  assert.equal(r.n, 0);
  assert.equal(r.found, false);
});

await test('bold already there stays; none printed in bold changes nothing', () => {
  const html = table([['A', '1.0']]).replace('ltx_text">1.0', 'ltx_text ltx_font_bold">1.0');
  assert.equal(boldTable(html, print([['A', '*1.0*']])).html, html);
  assert.equal(boldTable(html, print([['A', '1.0']])).html, html);
});

await test('pieces of one number are joined', () => {
  const p = (raw, x0, x1, b) => ({ raw, page: 0, x0, x1, y0: 0, y1: 10.2, b });
  const j = joinPieces([p('3', 0, 5, true), p('.', 5, 7, false), p('14', 7, 17, true), p('2', 40, 45, false)], (w) => w.b);
  assert.deepEqual(j.map((w) => [w.raw, w.bold]), [['3.14', true], ['2', false]]);
});

await test('a reference left blank gets the words printed there; only a reference, and only if sure', () => {
  const blank = '<span class="ltx_ref ltx_missing_label ltx_ref_self"></span>';
  const para = (t) => ({ id: 'b1', type: 'paragraph', text: '', refs: [], html: `<p class="ltx_p">${t}</p>` });
  const p = { blocks: [para(`The left part of ${blank} shows the red blocks.`)] };
  assert.equal(fillReferences(p, words('Here. The left part of Figure 1 shows the red blocks.', 100), new Map([['Figure 1', 'pdf-f1']])), 1);
  assert.equal(p.blocks[0].text.replace(/ +/g, ' '), 'The left part of Figure 1 shows the red blocks.');
  const link = new DOMParser().parseFromString(p.blocks[0].html, 'text/html').querySelector('a.ltx_ref');
  assert.deepEqual([link.textContent, link.getAttribute('href'), link.getAttribute('data-target')], ['Figure 1', '#pdf-f1', 'pdf-f1']);
  assert.deepEqual(p.blocks[0].refs, [{ target: 'pdf-f1', kind: 'figure', anchor: 'pdf-f1' }]);
  const first = { blocks: [para(`${blank} shows all of the red blocks.`), para(`The steps are listed in ${blank}.`)] };
  assert.equal(fillReferences(first, [...words('Blocks Listing B shows all of the red blocks.', 100), ...words('The steps are listed in Alg. 2. Then more', 112)]), 2);
  assert.deepEqual(first.blocks.map((b) => b.text.replace(/ +/g, ' ').slice(0, 40)), ['Listing B shows all of the red blocks.', 'The steps are listed in Alg. 2 .']);
  const other = { blocks: [para(`The left part of ${blank} shows the red blocks.`)] };
  assert.equal(fillReferences(other, words('The left part of it all shows the red blocks.', 100)), 0);
  const twice = [...words('The left part of Figure 1 shows the red blocks.', 100), ...words('The left part of Figure 2 shows the red blocks.', 112)];
  assert.equal(fillReferences(other, twice), 0);
});

await test('a drawing with a table over pictures is taken from the PDF; one without is not', () => {
  const svg = (x) => `<svg><image></image><foreignObject><img src="assets/a.png"/></foreignObject>${x}</svg>`;
  assert.deepEqual(guessedDrawings({ blocks: [fig(1, svg('<foreignObject><span class="ltx_tabular">x</span></foreignObject>')), fig(2, svg('')), fig(3)] }), ['Figure 1']);
});

await test('a drawing whose pictures the converter lost counts as no picture; its captions stay', async () => {
  const slot = '<foreignobject><span class="ltx_text ltx_inline-block" style="width:0.0pt;"></span></foreignobject>';
  const page = (svg) => `<!doctype html><html><body><article class="ltx_document"><h1 class="ltx_title ltx_title_document">Invented</h1><section class="ltx_section" id="S1"><h2 class="ltx_title ltx_title_section">One</h2><div class="ltx_para" id="S1.p1"><p class="ltx_p">Some words here.</p></div><figure class="ltx_figure" id="S1.F1">${svg}<figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>Blocks.</figcaption></figure></section></article></body></html>`;
  const build = async (svg) => (await buildFromLatexml(page(svg), 'https://example.org/html/0000.00000v1', 'x', { fetchAsset: async () => new Blob([new Uint8Array(100)]), parse: (h) => new DOMParser().parseFromString(h, 'text/html') })).paper;
  const lost = await build(`<svg class="ltx_picture" width="100" height="50"><g><path d="M 0 0 L 5 5"></path>${slot}</g></svg>`);
  assert.deepEqual(lost.missing_assets, ['Figure 1: no image in the source HTML']);
  assert.match(lost.blocks.find((b) => b.type === 'figure').html, /Blocks\./);
  // a drawing of lines only is a picture
  const drawn = await build('<svg class="ltx_picture" width="100" height="50"><g><path d="M 0 0 L 5 5"></path></g></svg>');
  assert.deepEqual(drawn.missing_assets, []);
});

await test('loaded again: a figure from the PDF is not taken for arXiv\'s version, and a picture added by hand comes first', () => {
  const old = { blocks: [{ ...fig(1), html: '<figure><img src="assets/added-b1-1.png"/><figcaption>c</figcaption></figure>' }] };
  const fresh = { missing_assets: [], blocks: [{ ...fig(1), html: '<figure><img src="assets/pdf-b1.png"/></figure>', web_html: fig(1).html, from_pdf: true }] };
  assert.deepEqual(carryPictures(old, fresh), ['Figure 1']);
  assert.match(fresh.blocks[0].html, /added-b1-1\.png/);
  assert.ok(!fresh.blocks[0].from_pdf);
  const again = { missing_assets: [], blocks: [{ ...fig(1), html: '<figure><img src="assets/pdf-b1.png"/></figure>', web_html: 'web', from_pdf: true }] };
  carryPictures({ blocks: [{ ...fig(1), html: 'old pdf', web_html: 'w', from_pdf: true }] }, again);
  assert.equal(again.blocks[0].web_html, 'web');
});
console.log(`${n} tests passed`);
