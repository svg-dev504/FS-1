// Load an arXiv paper from its HTML version (LaTeXML) into the reader's
// format: an ordered list of blocks (paragraph, figure, table, algorithm,
// equation, references) with the section each sits in, and every in-text
// reference kept as a link to its target block. Same rules as
// app/ingest.py build_from_latexml; tests/js/ingest_parity.mjs compares them.
// arXiv allows browsers to fetch its HTML pages and images directly.

import { fillReferences, needsPdfReferences, readPdfLines, referenceEntries } from './pdfrefs.js';

const FLOAT_TYPES = [['ltx_float_algorithm', 'algorithm'], ['ltx_table', 'table'], ['ltx_figure', 'figure'], ['ltx_float', 'figure']];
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
  const labelOf = (n) => { const t = n.querySelector('.ltx_tag'); return t ? textOf(t).replace(/:+$/, '').trim() : null; };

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
  const emptyFigure = (f) => tagName(f) === 'figure' && floatType(cls(f)) === 'figure'
    && !f.querySelector('img, svg, object, embed, table, math, [class*="ltx_tabular"], [class*="ltx_listing"], .ltx_tikz_box');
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
  const walk = (children, section, level) => {
    for (const child of children) {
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
          if (blob) { name = await assetName(url); assets.set(name, blob); }
        } catch (_) { name = null; }
        tried.set(url, name);
      }
      const name = tried.get(url);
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
    else if (b.type === 'figure' && !node.querySelector('img, svg, table, math') && !node.querySelector('[class*="ltx_tabular"], [class*="ltx_listing"], .ltx_tikz_box')) {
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
export async function fetchArxiv(ref) {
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
  return out;
}
