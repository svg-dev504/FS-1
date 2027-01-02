// Load an arXiv paper from its HTML version (LaTeXML) into the reader's
// format: an ordered list of blocks (paragraph, figure, table, algorithm,
// equation, references) with the section each sits in, and every in-text
// reference kept as a link to its target block. Same rules as
// app/ingest.py build_from_latexml; tests/js/ingest_parity.mjs compares them.
// arXiv allows browsers to fetch its HTML pages and images directly.

import { fillReferences, needsPdfReferences, readPdfLines, referenceEntries } from './pdfrefs.js';

const FLOAT_TYPES = [['ltx_float_algorithm', 'algorithm'], ['ltx_algorithm', 'algorithm'], ['ltx_table', 'table'], ['ltx_figure', 'figure'], ['ltx_float', 'figure']];
const floatType = (cls) => (FLOAT_TYPES.find(([c]) => cls.includes(c)) || [0, 'figure'])[1];
const SECTION_CLASSES = ['ltx_section', 'ltx_subsection', 'ltx_subsubsection', 'ltx_paragraph', 'ltx_appendix', 'ltx_chapter', 'ltx_part'];
const CATEGORY_RULES = [
  ['abstract', /^abstract/], ['introduction', /introduc|overview|motivation/],
  ['related work', /related|background|prior work|preliminar/],
  ['method', /method|approach|model|architecture|framework|design|system|pipeline|algorithm|formulation|proposed|technique/],
  ['data', /dataset|data set|corpus|benchmark|data collection|annotation/],
  ['results', /experiment|result|evaluation|ablation|analysis|study|comparison|performance|discussion/],
  ['conclusion', /conclu|future work|limitation|summary/], ['appendix', /appendix|supplement/], ['references', /^references|bibliograph/],
];
export const ARXIV_ID = /(\d{4}\.\d{4,5})(v\d+)?/;

export function guessCategory(title) {
  const t = (title || '').toLowerCase().replace(/^(appendix\s+)?[\da-z]?[\d.\s]+(?=[a-z])/, '');
  return (CATEGORY_RULES.find(([, re]) => re.test(t)) || ['other'])[0];
}
export function slug(text) { return text.replace(/[^A-Za-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60); }

const cls = (n) => [...(n.classList || [])];
// BeautifulSoup get_text(' ', strip=True): every text piece trimmed, joined by spaces.
function textOf(node) {
  const out = [];
  const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 3) { const t = c.textContent.trim(); if (t) out.push(t); } else if (c.nodeType === 1) walk(c); } };
  walk(node);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
const isEl = (n) => n && n.nodeType === 1;
const tagName = (n) => n.tagName.toLowerCase();

function refKind(anchor, a) {
  if (anchor.startsWith('bib')) return 'citation';
  const tail = anchor.includes('.') ? anchor.split('.').pop() : anchor;
  if (/^F\d/.test(tail)) return 'figure';
  if (/^T\d/.test(tail)) return 'table';
  if (/^E\d|^Ex\d/.test(tail)) return 'equation';
  if (/^(alg|A\d+\.alg)/i.test(tail) || textOf(a).toLowerCase().includes('algorithm')) return 'algorithm';
  if (/^(S|SS|A)\d/.test(tail) || /^(S|A)\d/.test(anchor)) return 'section';
  return 'other';
}

async function sha1hex(text) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function assetName(url) {
  let ext = (url.split('?')[0].match(/\.[A-Za-z0-9]+$/) || ['.png'])[0].toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp'].includes(ext)) ext = '.png';
  return (await sha1hex(url)).slice(0, 16) + ext;
}

// html: the page; baseUrl: where it came from. fetchAsset(url) -> Blob | null.
// Returns { paper, assets: Map(name -> Blob) }.
// The smallest file that can hold a picture is larger than this (a PNG is at least 67 bytes).
const MIN_PICTURE_BYTES = 64, EMPTY = Symbol('empty picture');
// A character of a script other than Latin or Greek (Hebrew onwards), less
// the blocks of further Latin and Greek letters, of punctuation, symbols and
// arrows, of private signs, of mathematical letters and of emoji.
const OTHER_SIGNS = [[0x1D00, 0x1FFF], [0x2000, 0x2BFF], [0x2C60, 0x2C7F], [0xA720, 0xA7FF], [0xAB30, 0xAB6F], [0xE000, 0xF8FF],
  [0xFB00, 0xFB06], [0xFE00, 0xFE0F], [0x1D400, 0x1D7FF], [0x1F000, 0x1FAFF]];
const otherScript = (ch) => {
  const c = ch ? ch.codePointAt(0) : 0;
  return c >= 0x590 && !OTHER_SIGNS.some(([a, z]) => c >= a && c <= z);
};
// The text's width the converter sets boxes against when the paper gives no
// other (LaTeX's article class at 10 pt), in points.
const TEXT_WIDTH_PT = 345;
// A float holds something besides its captions (whose formulas do not count).
const CONTENT = 'img, svg, object, embed, table, math, [class*="ltx_tabular"], [class*="ltx_listing"], [class*="ltx_tikz_box"]';
// A box of text (typed lines, a worked example) is content too.
const TEXT_FIGURE_CHARS = 100;
const hasContent = (f) => {
  if ([...f.querySelectorAll(CONTENT)].some((x) => !x.closest('figcaption'))) return true;
  const c = f.cloneNode(true);
  c.querySelectorAll('figcaption').forEach((x) => x.remove());
  return (c.textContent || '').replace(/\s+/g, ' ').trim().length >= TEXT_FIGURE_CHARS;
};
const ptWidth = (n) => parseFloat(((n.getAttribute && n.getAttribute('style')) || '').match(/(?:^|;)\s*width:\s*([\d.]+)pt/)?.[1]) || 0;
const LENGTH_LEFTOVER = /\[-?\d*\.?\d+(?:pt|em|ex|mm|cm|bp|in)\]/g;

export async function buildFromLatexml(html, baseUrl, paperId, { fetchAsset, parse, source = 'latexml', sourceRef = null } = {}) {
  const doc = parse ? parse(html) : new DOMParser().parseFromString(html, 'text/html');
  const baseTag = doc.querySelector('base[href]');
  if (baseTag) baseUrl = new URL(baseTag.getAttribute('href'), baseUrl).href;
  const probe = textOf(doc.body || doc.documentElement).slice(0, 3000).toLowerCase();
  if (probe.includes('no html for') || probe.includes('html is not available')) throw new Error('arXiv has no HTML version of this paper, so it cannot be loaded from its ID.');
  const article = doc.querySelector('article.ltx_document') || doc.querySelector('article');
  if (!article) throw new Error('This does not look like an arXiv HTML paper.');
  article.querySelectorAll('annotation, annotation-xml').forEach((n) => n.remove());
  // A LaTeX spacing length the converter left as text inside a table cell
  // (the "[1pt]" of a \\[1pt] line break): not part of the table.
  const dropLengths = (n) => {
    for (const c of [...n.childNodes]) {
      if (c.nodeType === 3) { const t = c.nodeValue.replace(LENGTH_LEFTOVER, ''); if (t !== c.nodeValue) c.nodeValue = t; }
      else if (c.nodeType === 1) dropLengths(c);
    }
  };
  article.querySelectorAll('td, th').forEach(dropLengths);
  // A drawing that is only a box around text or a picture (a TikZ node: a
  // filled and/or outlined rectangle, perhaps with round corners, and one
  // foreignObject holding the content) is drawn as an HTML box instead. The
  // drawing's fixed size was set for the PDF, so its content spilled over the
  // text around it; a box grows with what is in it. A box around nothing but
  // one picture is that picture, as wide as the drawing.
  const BOX_PATH = /^[\sMLCZmlcz\d.,-]*$/;
  for (const svg of [...article.querySelectorAll('svg')]) {
    const fos = svg.querySelectorAll('foreignObject, foreignobject');
    if (fos.length !== 1) continue;
    const fo = fos[0];
    const shapes = [...svg.querySelectorAll('path, line, polyline, rect, circle, ellipse, polygon, text, image')].filter((x) => !fo.contains(x));
    if (shapes.length > 2 || !shapes.every((x) => tagName(x) === 'path' && BOX_PATH.test(x.getAttribute('d') || ''))) continue;
    let fill = null, stroke = null, round = false;
    for (const x of shapes) {
      const st = x.getAttribute('style') || '';
      if (/stroke:\s*none/.test(st)) fill = x.parentElement.closest('[fill]')?.getAttribute('fill') || null;
      else if (/fill:\s*none/.test(st)) stroke = x.parentElement.closest('[stroke]')?.getAttribute('stroke') || null;
      else continue;
      if (/[Cc]/.test(x.getAttribute('d') || '')) round = true;
    }
    const content = fo.querySelector('.ltx_foreignobject_content') || fo;
    const w = parseFloat(svg.getAttribute('width'));
    const imgs = content.querySelectorAll('img, object, embed');
    if (!textOf(content) && imgs.length === 1 && !shapes.length) {
      const img = imgs[0];
      if (w > 0) img.setAttribute('style', `width:${w}px;height:auto`); else img.removeAttribute('style');
      svg.replaceWith(img);
      continue;
    }
    if (!textOf(content) && !imgs.length) continue;
    const box = doc.createElement('div');
    const size = (fo.getAttribute('style') || '').match(/font-size:\s*([\d.]+)pt/);
    const css = ['display:inline-block', 'vertical-align:top', 'box-sizing:border-box', 'max-width:100%', 'text-align:left'];
    if (w > 0) css.push(`width:${w}px`);
    if (size) css.push(`font-size:${+(parseFloat(size[1]) / 10).toFixed(3)}em`);
    if (fill || stroke) css.push('padding:.5em .9em');
    if (fill) css.push(`background:${fill}`);
    if (stroke) css.push(`border:1px solid ${stroke}`);
    if (round && (fill || stroke)) css.push('border-radius:10px');
    box.setAttribute('class', 'ltx_tikz_box');
    box.setAttribute('style', css.join(';'));
    while (content.firstChild) box.appendChild(content.firstChild);
    svg.replaceWith(box);
  }
  // A drawing made to hold pictures that the converter lost (nothing in any
  // of its boxes, and a box of no width where a picture stood): what is left of
  // it, if anything (an arrow, on nothing), goes, and its figure counts as
  // having no picture.
  const lostPictures = new Set();
  for (const svg of [...article.querySelectorAll('figure svg')]) {
    const fos = [...svg.querySelectorAll('foreignObject, foreignobject')];
    if (!fos.length || fos.some((fo) => textOf(fo) || fo.querySelector('img, svg, object, embed, table, math'))) continue;
    if (![...svg.querySelectorAll('.ltx_inline-block')].some((x) => /(^|;)\s*width:\s*0(\.0*)?pt/.test(x.getAttribute('style') || ''))) continue;
    for (let f = svg.closest('figure'); f; f = f.parentElement && f.parentElement.closest('figure')) lostPictures.add(f);
    svg.remove();
  }
  // A picture the converter could not make (no address, marked missing) shows
  // as a broken picture: it goes. A small picture standing in a line of text
  // (an icon, at most 40 by 40) keeps its size and stays in the line.
  article.querySelectorAll('img.ltx_missing_image, img[src=""]').forEach((x) => x.remove());
  for (const x of article.querySelectorAll('img, object, embed')) {
    const iw = parseFloat(x.getAttribute('width')), ih = parseFloat(x.getAttribute('height'));
    if (iw > 0 && ih > 0 && iw <= 40 && ih <= 40) {
      x.setAttribute('style', `width:${iw}px;height:${ih}px`);
      x.setAttribute('class', [...cls(x), 'ltx_icon'].join(' '));
    }
  }
  // In a table row with no words, a drawing that is one stroke and no words
  // is an underline whose label the converter lost: it goes (the row and its
  // rules stay). Drawings of several strokes, such as an arrow, are kept.
  for (const row of article.querySelectorAll('tr')) {
    if (textOf(row)) continue;
    for (const p of row.querySelectorAll('svg')) {
      if (!textOf(p) && !p.querySelector('image, img') && p.querySelectorAll('path, line, polyline, rect, circle, ellipse, polygon').length <= 1) p.remove();
    }
  }

  // A line that begins with a bare "=" before a word in bold ("= Date: …") is
  // a line led by a symbol (an icon) the converter could not draw and wrote
  // as "="; the "=" goes, as it is no part of the text.
  for (const p of article.querySelectorAll('.ltx_p')) {
    const first = p.firstChild, next = first && first.nextSibling;
    if (first && first.nodeType === 3 && first.nodeValue.trim() === '=' && isEl(next) && cls(next).includes('ltx_font_bold')) first.remove();
  }
  // A command the converter did not know, written just before words in
  // another script (a command choosing that script's font, as before Chinese
  // or Tibetan): it is no part of the text and goes; the words stay.
  const nextChar = (n) => {
    for (let x = n; x && x !== article; x = x.parentNode) {
      for (let s = x.nextSibling; s; s = s.nextSibling) { const t = (s.textContent || '').trim(); if (t) return String.fromCodePoint(t.codePointAt(0)); }
    }
    return '';
  };
  for (const e of [...article.querySelectorAll('.ltx_ERROR')]) {
    if (/^\\[A-Za-z]+$/.test(textOf(e)) && otherScript(nextChar(e))) e.remove();
  }
  // A paragraph cannot hold a table or a figure: a browser reading the stored
  // page would end the paragraph there and spill the rest. Paragraphs around
  // one become blocks of the same kind.
  const unParagraph = (n) => {
    for (let p = n.parentElement; p && p !== article; p = p.parentElement) {
      if (tagName(p) !== 'p') continue;
      const d = doc.createElement('div');
      for (const a of [...p.attributes]) d.setAttribute(a.name, a.value);
      while (p.firstChild) d.appendChild(p.firstChild);
      p.replaceWith(d);
      p = d;
    }
  };
  const rename = (n, name) => {
    const e = doc.createElement(name);
    for (const a of [...n.attributes]) e.setAttribute(a.name, a.value);
    while (n.firstChild) e.appendChild(n.firstChild);
    n.replaceWith(e);
    return e;
  };
  // A table set inside a line or a scaled box is written with spans, its
  // cells' spans over several columns or rows only as class names
  // (ltx_colspan_2), which a browser cannot lay out: a header over four
  // columns sat over one. It becomes a real table.
  const SPAN_PARTS = [['ltx_thead', 'thead'], ['ltx_tbody', 'tbody'], ['ltx_tfoot', 'tfoot'], ['ltx_tr', 'tr'], ['ltx_td', 'td']];
  for (const t of [...article.querySelectorAll('span.ltx_tabular')].reverse()) {
    for (const [c, name] of SPAN_PARTS) {
      for (const part of [...t.querySelectorAll(`span.${c}`)]) {
        if (part.parentElement.closest('.ltx_tabular') !== t) continue;
        const e = rename(part, name);
        if (name === 'td') {
          const col = cls(e).join(' ').match(/ltx_colspan_(\d+)/), row = cls(e).join(' ').match(/ltx_rowspan_(\d+)/);
          if (col) e.setAttribute('colspan', col[1]);
          if (row) e.setAttribute('rowspan', row[1]);
        }
      }
    }
    unParagraph(rename(t, 'table'));
  }
  // A float with no caption of its own whose parts each hold one numbered
  // caption (boxes side by side, each a figure or a table with its caption)
  // is that many figures or tables: each part becomes one, with its caption,
  // so each is read, marked and counted on its own.
  const numbered = (n) => [...n.querySelectorAll('figcaption')].filter((c) => c.querySelector('.ltx_tag'));
  for (const f of [...article.querySelectorAll('figure')].filter((x) => !x.parentElement.closest('figure'))) {
    if ([...f.children].some((c) => tagName(c) === 'figcaption')) continue;
    if ([...f.querySelectorAll('figure')].some((x) => [...x.children].some((c) => tagName(c) === 'figcaption'))) continue;
    const caps = numbered(f);
    if (caps.length < 2) continue;
    const parts = caps.map((c) => { let p = c.parentElement; while (p.parentElement && p.parentElement !== f && numbered(p.parentElement).length === 1) p = p.parentElement; return p; });
    if (parts.some((p) => p === f || parts.some((q) => q !== p && (q.contains(p) || p.contains(q))))) continue;
    parts.forEach((part, k) => {
      const cap = caps[k];
      // the caption stays where it is read: before the part's content if nothing comes before it
      const copy = part.cloneNode(true);
      const cc = numbered(copy)[0];
      for (let n = cc; n && n !== copy; n = n.parentElement) while (n.nextSibling) n.nextSibling.remove();
      cc.remove();
      const before = !!(textOf(copy) || copy.querySelector('img, svg, object, embed, table, .ltx_tabular'));
      const isTable = /^table/i.test(textOf(cap.querySelector('.ltx_tag')));
      // set on its own, a part is no longer squeezed beside the others: the
      // widths that shared the line among them go, a picture fills the column,
      // and the part stands in the middle, as its float did
      for (const e of [part, ...part.querySelectorAll('.ltx_tikz_box, .ltx_minipage, .ltx_inline-block, .ltx_logical-block')]) {
        if (e !== part && e.parentElement.closest('.ltx_tabular, table')) continue;
        const st = (e.getAttribute('style') || '').replace(/(^|;)\s*width:[^;]*/g, '$1').replace(/^;+|;+$/g, '').replace(/;;+/g, ';');
        const pic = !!e.querySelector('img:not(.ltx_icon)') && !e.querySelector('table, .ltx_tabular');
        const out = pic ? `${st ? `${st};` : ''}width:100%` : st;
        if (out) e.setAttribute('style', out); else e.removeAttribute('style');
      }
      const fig = doc.createElement('figure');
      fig.setAttribute('class', `${isTable ? 'ltx_table' : 'ltx_figure'} ltx_centering`);
      part.replaceWith(fig);
      fig.append(part);
      if (before) fig.append(cap); else fig.prepend(cap);
      unParagraph(fig);
    });
  }
  // An algorithm in commands the converter did not know (algpseudocode's
  // \State, \For, \EndFor, \Comment…, shown as red \name with every step run
  // into one line) is laid out as LaTeX does: a line per step, numbered as the
  // listing is, loops indented, keywords in bold, comments set to the right.
  const ALG_LINE = {
    State: {}, Statex: { plain: true }, Require: { plain: true, pre: 'Require:' }, Ensure: { plain: true, pre: 'Ensure:' },
    Input: { plain: true, pre: 'Input:' }, Output: { plain: true, pre: 'Output:' },
    For: { pre: 'for', post: 'do', open: true }, ForAll: { pre: 'for all', post: 'do', open: true }, While: { pre: 'while', post: 'do', open: true },
    If: { pre: 'if', post: 'then', open: true }, ElsIf: { pre: 'else if', post: 'then', close: true, open: true }, Else: { pre: 'else', close: true, open: true },
    Repeat: { pre: 'repeat', open: true }, Until: { pre: 'until', close: true }, Loop: { pre: 'loop', open: true },
    Procedure: { pre: 'procedure', open: true }, Function: { pre: 'function', open: true },
    EndFor: { pre: 'end for', close: true }, EndWhile: { pre: 'end while', close: true }, EndIf: { pre: 'end if', close: true },
    EndLoop: { pre: 'end loop', close: true }, EndProcedure: { pre: 'end procedure', close: true }, EndFunction: { pre: 'end function', close: true },
  };
  const ALG_INLINE = { Return: 'return', Call: 'call' };
  const algCommand = (n) => isEl(n) && cls(n).includes('ltx_ERROR') && (textOf(n).match(/^\\([A-Za-z]+)$/) || [])[1];
  for (const line of [...article.querySelectorAll('.ltx_listingline')]) {
    const kids = [...line.childNodes];
    if (!kids.some((n) => ALG_LINE[algCommand(n)] || algCommand(n) === 'Comment')) continue;
    const tag = kids.find((n) => isEl(n) && cls(n).includes('ltx_tag'));
    const numberedListing = !!tag && /\d/.test(textOf(tag));
    let num = Math.max(0, parseInt(textOf(tag || line).replace(/\D+/g, ''), 10) || 0), depth = 0;
    const lines = [];
    const start = (spec) => {
      if (spec.close) depth = Math.max(0, depth - 1);
      const l = { spec, depth, body: [], comment: null };
      lines.push(l);
      if (spec.open) depth += 1;
      return l;
    };
    // what comes before the first command: the line as the converter numbered it (its "0:" is no step of LaTeX's)
    let cur = { spec: { plain: num === 0 }, depth: 0, body: [], comment: null, first: true };
    lines.push(cur);
    for (const n of kids) {
      if (n === tag) continue;
      const c = algCommand(n);
      if (c && ALG_LINE[c]) { cur = start(ALG_LINE[c]); continue; }
      if (c === 'Comment') { cur.comment = []; continue; }
      if (c && ALG_INLINE[c]) { const k = doc.createElement('span'); k.setAttribute('class', 'ltx_text ltx_font_bold'); k.textContent = ALG_INLINE[c]; (cur.comment || cur.body).push(k, doc.createTextNode(' ')); continue; }
      (cur.comment || cur.body).push(n);
    }
    const bold = (t) => { const k = doc.createElement('span'); k.setAttribute('class', 'ltx_text ltx_font_bold'); k.textContent = t; return k; };
    const out = [];
    for (const l of lines) {
      if (l.first && !l.body.some((n) => n.nodeType === 1 || n.textContent.trim()) && !l.comment) continue;
      const div = doc.createElement('div');
      div.setAttribute('class', 'ltx_listingline');
      if (numberedListing) {
        const t = doc.createElement('span');
        t.setAttribute('class', 'ltx_tag ltx_tag_listingline');
        t.textContent = l.spec.plain ? '' : `${l.first ? num : ++num}:`;
        div.append(t);
      }
      const body = doc.createElement('span');
      body.setAttribute('class', 'ltx_alg_body');
      if (l.depth) body.setAttribute('style', `padding-left:${l.depth * 1.5}em`);
      if (l.spec.pre) body.append(bold(l.spec.pre), doc.createTextNode(' '));
      for (const n of l.body) body.append(n);
      if (l.spec.post) body.append(doc.createTextNode(' '), bold(l.spec.post));
      div.append(body);
      if (l.comment) {
        const cm = doc.createElement('span');
        cm.setAttribute('class', 'ltx_alg_comment');
        cm.append(doc.createTextNode('▷ '));
        for (const n of l.comment) cm.append(n);
        div.append(cm);
      }
      out.push(div);
    }
    line.replaceWith(...out);
  }

  const titleNode = article.querySelector('.ltx_title_document');
  const title = titleNode ? textOf(titleNode) : paperId;
  const blocks = [], sections = [], anchorToBlock = new Map();
  const addSection = (id, t, level, parent) => sections.push({ id, title: t, level, parent, category: guessCategory(t), first_block: null });
  const addBlock = (node, type, section, label = null) => {
    const bid = `b${String(blocks.length + 1).padStart(4, '0')}`;
    for (const n of [node, ...node.querySelectorAll('[id]')]) { const id = n.getAttribute('id'); if (id) anchorToBlock.set(id, bid); }
    blocks.push({ id: bid, type, section, label, node });
    const sec = sections.find((s) => s.id === section);
    if (sec && sec.first_block === null) sec.first_block = bid;
  };
  // A float's label: its own caption's number, else its first caption's (a
  // float of several), never the bullet of a list inside it.
  const labelOf = (n) => {
    const own = [...n.children].find((c) => tagName(c) === 'figcaption');
    const t = own?.querySelector('.ltx_tag') || n.querySelector('figcaption .ltx_tag') || n.querySelector('.ltx_tag:not(.ltx_tag_item)');
    return t ? textOf(t).replace(/:+$/, '').trim() : null;
  };

  const abstract = article.querySelector('.ltx_abstract');
  if (abstract) {
    addSection('abstract', 'Abstract', 1, null);
    const paras = [...abstract.querySelectorAll('.ltx_p')];
    (paras.length ? paras : [abstract]).forEach((p) => addBlock(p, 'paragraph', 'abstract'));
  }
  const isSection = (t) => tagName(t) === 'section' && cls(t).some((c) => SECTION_CLASSES.includes(c));
  // The converter sometimes leaves a figure with only its caption, its
  // picture just before it, uncaptioned and on its own: that picture is the
  // figure's. (Within one paragraph, or the paragraph block just before.)
  const PICS = 'img, object, embed';
  const emptyFloat = (f) => tagName(f) === 'figure' && !hasContent(f);
  const emptyFigure = (f) => emptyFloat(f) && floatType(cls(f)) === 'figure';
  // all it holds is tables: no words or pictures outside them
  const tablesOnly = (n) => {
    if (!n.querySelector('.ltx_tabular')) return false;
    const c = n.cloneNode(true);
    c.querySelectorAll('.ltx_tabular').forEach((t) => t.remove());
    return !textOf(c) && !c.querySelector(PICS);
  };
  const pictureOnly = (n) => !textOf(n) && !!n.querySelector(PICS);
  const givePictures = (from, fig) => {
    const cap = [...fig.children].find((c) => tagName(c) === 'figcaption') || null;
    for (const pic of [...from.querySelectorAll(PICS)]) fig.insertBefore(pic, cap);
  };
  const addFloat = (f, section) => {
    const last = blocks[blocks.length - 1];
    if (emptyFigure(f) && last && last.type === 'paragraph' && last.section === section && pictureOnly(last.node)) {
      givePictures(last.node, f);
      blocks.pop();
    } else if (emptyFloat(f) && floatType(cls(f)) === 'table' && last && last.type === 'paragraph' && last.section === section && tablesOnly(last.node)) {
      // A table's caption with the table set just before it, outside: the
      // converter moved the table out of its float (tables in boxes side by
      // side, or in a box with a picture). The table goes back above its caption.
      f.insertBefore(last.node, [...f.children].find((c) => tagName(c) === 'figcaption') || null);
      blocks.pop();
    }
    addBlock(f, floatType(cls(f)), section, labelOf(f));
  };
  // A paragraph made only of commands the converter did not know (shown as
  // \name in red on arXiv), with no picture or formula: not part of the paper.
  const onlyUnknownCommands = (n) => {
    if (!n.querySelector('.ltx_ERROR') || n.querySelector('img, svg, object, embed, math, table, figure')) return false;
    const copy = n.cloneNode(true);
    copy.querySelectorAll('.ltx_ERROR').forEach((e) => e.remove());
    return !textOf(copy);
  };
  const splitPara = (para, section) => {
    if (onlyUnknownCommands(para)) return;
    const floats = [...para.querySelectorAll('figure')].filter((f) => !f.parentElement.closest('figure'));
    if (!floats.length) { addBlock(para, 'paragraph', section); return; }
    floats.forEach((f) => f.remove());
    const empty = floats.filter(emptyFigure);
    if (empty.length === 1 && pictureOnly(para)) givePictures(para, empty[0]);
    if (textOf(para)) addBlock(para, 'paragraph', section);
    for (const f of floats) addFloat(f, section);
  };
  // Boxes set side by side in the running text (minipages one after another:
  // a picture beside a table, labels under a strip of pictures) are one row,
  // as printed, not a column of separate passages: they become one block.
  const isBox = (n) => isEl(n) && tagName(n) === 'div' && cls(n).includes('ltx_minipage')
    && !n.querySelector('figure, .ltx_float, section, .ltx_equation, .ltx_equationgroup');   // equations stay units of their own
  // The text's width: the default, or the widest box, if wider (no box is
  // wider than a page).
  const textWidth = Math.max(TEXT_WIDTH_PT, ...[...article.querySelectorAll('.ltx_minipage')].map(ptWidth).filter((w) => w <= 600));
  const rows = (children) => {
    const out = [];
    for (let i = 0; i < children.length; i++) {
      let j = i;
      while (isBox(children[i]) && j + 1 < children.length && isBox(children[j + 1])) j++;
      if (j === i) { out.push(children[i]); continue; }
      const row = doc.createElement('div');
      row.setAttribute('class', 'ltx_minipage_row');
      children[i].parentNode.insertBefore(row, children[i]);
      // Boxes wider together than the text run on to a new line, as printed.
      let line = 0;
      for (let k = i; k <= j; k++) {
        const w = ptWidth(children[k]);
        if (line > 0 && line + w > textWidth * 1.01) { const br = doc.createElement('div'); br.setAttribute('class', 'ltx_row_break'); row.appendChild(br); line = 0; }
        row.appendChild(children[k]);
        line += w;
      }
      out.push(row);
      i = j;
    }
    return out;
  };
  const walk = (children, section, level) => {
    for (const child of rows(children)) {
      if (!isEl(child)) continue;
      const c = cls(child), name = tagName(child);
      if (isSection(child)) {
        const heading = [...child.children].find((x) => cls(x).includes('ltx_title')) || child.querySelector('h1, h2, h3, h4, h5, h6');
        const secTitle = heading ? textOf(heading) : (child.getAttribute('id') || 'Section');
        const secId = child.getAttribute('id') || `sec${sections.length + 1}`;
        addSection(secId, secTitle, level + 1, section);
        if (c.includes('ltx_appendix')) sections[sections.length - 1].category = 'appendix';
        walk([...child.children], secId, level + 1);
      } else if (name === 'section' && c.includes('ltx_bibliography')) {
        const secId = child.getAttribute('id') || 'bib';
        addSection(secId, 'References', 1, null);
        addBlock(child.querySelector('.ltx_biblist') || child, 'references', secId);
      } else if (c.includes('ltx_minipage_row')) {
        addBlock(child, 'paragraph', section);
      } else if (name === 'figure' || c.includes('ltx_float')) {
        addFloat(child, section);
      } else if (c.includes('ltx_para')) {
        splitPara(child, section);
      } else if (c.includes('ltx_title') || /^h[1-6]$/.test(name)) {
        continue;
      } else if (c.includes('ltx_equation') || c.includes('ltx_equationgroup') || name === 'table') {
        addBlock(child, 'equation', section);
      } else if (['ltx_theorem', 'ltx_proof', 'ltx_itemize', 'ltx_enumerate', 'ltx_listing', 'ltx_description'].some((k) => c.includes(k))) {
        addBlock(child, 'paragraph', section);
      } else if ((name === 'div' || name === 'p') && textOf(child)) {
        if (child.querySelector('.ltx_para')) walk([...child.children], section, level);
        else addBlock(child, 'paragraph', section);
      }
    }
  };
  const skip = ['ltx_abstract', 'ltx_authors', 'ltx_title_document', 'ltx_classification', 'ltx_keywords', 'ltx_dates', 'ltx_note'];
  // Anything before the paper's title is cover-page material (a report
  // template's logos and links, often unconverted commands), not the paper.
  let top = [...article.children];
  if (titleNode && titleNode.parentElement === article) top = top.slice(top.indexOf(titleNode));
  walk(top.filter((c) => !skip.some((k) => cls(c).includes(k))), null, 0);

  const assets = new Map(), missing = [], tried = new Map();
  const outBlocks = [];
  for (const [index, b] of blocks.entries()) {
    const node = b.node;
    const refs = [];
    for (const a of node.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      if (!href.startsWith('#')) {
        if (href.startsWith('http')) { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener'); }
        continue;
      }
      const anchor = href.slice(1);
      const target = anchorToBlock.get(anchor);
      const kind = refKind(anchor, a);
      if (target && target !== b.id) { refs.push({ target, kind, anchor }); a.setAttribute('data-target', target); a.setAttribute('data-kind', kind); }
      a.setAttribute('href', 'javascript:void(0)');
      if (!cls(a).includes('ltx_ref')) a.classList.add('ltx_ref');
    }
    for (const obj of [...node.querySelectorAll('object, embed')]) {
      const src = obj.getAttribute('data') || obj.getAttribute('src');
      if (!src) continue;
      const img = node.ownerDocument.createElement('img');
      img.setAttribute('src', src); img.setAttribute('alt', obj.getAttribute('alt') || 'figure');
      if (obj.getAttribute('class')) img.setAttribute('class', obj.getAttribute('class'));
      if (obj.getAttribute('style')) img.setAttribute('style', obj.getAttribute('style'));
      obj.replaceWith(img);
    }
    // A figure that uses one picture file more than once shows different
    // parts of it (LaTeX cuts and turns them); arXiv's page cannot cut them
    // out and shows the whole picture in each place. Its pictures are left
    // out, the caption kept, and the dashboard asks for a picture of it.
    let cutUp = false;
    if (b.type === 'figure') {
      const seen = new Set();
      for (const img of node.querySelectorAll('img')) {
        const src = img.getAttribute('src');
        if (!src || cls(img).includes('ltx_icon')) continue;
        if (seen.has(src)) cutUp = true;
        seen.add(src);
      }
      if (cutUp) for (const c of [...node.childNodes]) if (c.nodeType !== 1 || tagName(c) !== 'figcaption') c.remove();
    }
    for (const img of node.querySelectorAll('img')) {
      const src = img.getAttribute('src');
      if (!src || src.startsWith('data:')) continue;
      const url = new URL(src, baseUrl).href;
      if (!tried.has(url)) {
        let name = null;
        try {
          const blob = fetchAsset ? await fetchAsset(url) : null;
          // A file too small to hold a picture (arXiv sometimes serves a
          // picture as its first few bytes only): no picture, so the figure
          // asks for one instead of showing nothing.
          if (blob && blob.size < MIN_PICTURE_BYTES) name = EMPTY;
          else if (blob) { name = await assetName(url); assets.set(name, blob); }
        } catch (_) { name = null; }
        tried.set(url, name);
      }
      const name = tried.get(url);
      if (name === EMPTY) { img.remove(); continue; }
      if (name) img.setAttribute('src', `assets/${name}`); else missing.push(url);
      img.setAttribute('loading', 'lazy');
      // In a grid of pictures (a table) each keeps the width the paper gives
      // it, so the grid looks as printed; the reader shrinks a grid too wide.
      const sw = parseFloat(img.getAttribute('width'));
      const st = (img.getAttribute('style') || '').trim().replace(/;$/, '');
      if (sw > 0 && img.closest('.ltx_tabular') && !/(^|[;\s])width:/.test(st)) img.setAttribute('style', `${st ? `${st};` : ''}width:${sw}px`);
      img.removeAttribute('width'); img.removeAttribute('height');
    }
    for (const el of node.querySelectorAll('*')) for (const at of [...el.attributes].map((x) => x.name)) if (at.startsWith('on')) el.removeAttribute(at);
    node.querySelectorAll('script, style, iframe, object, embed').forEach((n) => n.remove());
    if (cutUp) missing.push(`${b.label || b.id}: shows parts of one picture, which arXiv’s web page cannot cut out`);
    else if (b.type === 'figure' && (lostPictures.has(node) || !hasContent(node))) {
      missing.push(`${b.label || b.id}: no image in the source HTML`);
    }
    // The float's own caption (a direct child), not the first sub-figure's.
    const caption = ['figure', 'table', 'algorithm'].includes(b.type) ? [...node.children].find((c) => tagName(c) === 'figcaption') || null : null;
    const text = textOf(node);
    outBlocks.push({ id: b.id, index, type: b.type, section: b.section, label: b.label, html: node.outerHTML,
      text: text.slice(0, 20000), caption: caption ? textOf(caption) : null, words: text ? text.split(' ').length : 0, refs: dedupe(refs) });
  }
  if (!outBlocks.length) throw new Error('No readable text found in this paper.');
  const byId = new Map(sections.map((s) => [s.id, s]));
  for (const s of sections) {
    s.n_blocks = outBlocks.filter((b) => b.section === s.id).length;
    const parent = byId.get(s.parent);
    if (s.category === 'other' && parent) s.category = parent.category;
  }
  const kept = sections.filter((s) => s.n_blocks || sections.some((t) => t.parent === s.id));
  return { paper: { id: paperId, title, source, source_ref: sourceRef, sections: kept, blocks: outBlocks, missing_assets: missing }, assets };
}

function dedupe(refs) {
  const seen = new Set();
  return refs.filter((r) => { const k = `${r.target}|${r.kind}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

// Fetch an arXiv paper by id or URL ("2312.00752", "2312.00752v2", "arxiv.org/abs/...").
export async function fetchArxiv(ref, onProgress = () => {}) {
  const m = String(ref).match(ARXIV_ID);
  if (!m) throw new Error('That is not an arXiv ID. It looks like 2312.00752 (the version, like v2, is optional).');
  const version = m[1] + (m[2] || '');
  const r = await fetch(`https://arxiv.org/html/${version}`);
  if (r.status === 404) throw new Error(`arXiv has no HTML version of ${version}, so it cannot be loaded from its ID.`);
  if (!r.ok) throw new Error(`arXiv answered ${r.status} for ${version}. Try again in a minute.`);
  let html = await r.text();
  // No reference list on arXiv's page: take it from the PDF (pdfrefs.js).
  let references = null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (needsPdfReferences(doc)) {
    try {
      const { openPdf } = await import('./pdf.js');
      const found = referenceEntries(await readPdfLines(await openPdf(`https://arxiv.org/pdf/${version}`)));
      if (found.entries.length) {
        references = fillReferences(doc, found);
        html = '<!DOCTYPE html>' + doc.documentElement.outerHTML;
      } else references = { entries: 0, linked: 0, unmatched: [] };
    } catch (e) {
      references = { entries: 0, linked: 0, unmatched: [], error: e.message || String(e) };
    }
  }
  const fetchAsset = async (url) => { const x = await fetch(url); return x.ok ? x.blob() : null; };
  const out = await buildFromLatexml(html, r.url, slug(version), { fetchAsset, source: 'arxiv', sourceRef: version });
  if (references) out.references = references;
  // What arXiv's page lost is taken from the PDF (pdfcomplete.js). Without the
  // PDF the paper is as arXiv's page has it.
  try {
    const { openPdf } = await import('./pdf.js');
    const { completeFromPdf } = await import('./pdfcomplete.js');
    onProgress('Reading the PDF…');
    out.completed = await completeFromPdf(out.paper, out.assets, await openPdf(`https://arxiv.org/pdf/${version}`), { onProgress });
  } catch (e) {
    out.completed = { figures: [], added: [], bold: [], error: e.message || String(e) };
  }
  return out;
}
