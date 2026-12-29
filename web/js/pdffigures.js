// Pictures of a paper's figures, cut from its PDF.
//
// arXiv's web page rebuilds a figure from the paper's LaTeX, and sometimes
// gets it wrong: panels cut from one picture, drawings whose labels land on
// top of each other, panels in other rows than printed. The PDF is the paper
// as printed. Each figure is found on its page as the reader finds it
// (pdfmap.js: the drawing next to the figure's caption, with the labels
// printed around it), that part of the page is drawn at a high resolution,
// and the white margin around it is trimmed.
// Runs in the browser (it draws on a canvas).
import { splitCaptions } from './captions.js';
import { splitEquations } from './equations.js';
import { openPdf, pdfOps } from './pdf.js';
import { isBoldFont } from './pdffonts.js';
import { fitPrinted, joinWords, pageGraphics, pageWords, placeUnits } from './pdfmap.js';

// The paper's units on the pages of its PDF: { units, regions, pageW (each
// page's words), bold (whether a word is printed in bold) }. ops: the
// library's drawing codes (the tests give their own).
export async function readPaperPdf(paper, pdf, ops = pdfOps()) {
  const split = splitEquations(splitCaptions(JSON.parse(JSON.stringify(paper))));
  const units = split.blocks.map((b, index) => ({ index, id: b.id, type: b.type, text: b.text, of: b.of, label: b.label }));
  const pages = [], pageW = [], toView = [];
  for (let k = 1; k <= pdf.numPages; k++) {
    const page = await pdf.getPage(k);
    const vp = page.getViewport({ scale: 1 });
    pages.push(page);
    toView.push((x, y) => vp.convertToViewportPoint(x, y));
    pageW.push(pageWords((await page.getTextContent()).items, toView[k - 1], k - 1));
  }
  const words = joinWords(pageW);
  const { regions, owner } = placeUnits(units, words);
  const graphics = new Map();
  for (let k = 0; k < pages.length; k++) graphics.set(k, pageGraphics(await pages[k].getOperatorList(), ops, toView[k], k));
  fitPrinted(regions, units, words, owner, pageW, graphics);
  // the fonts' names, known once a page's drawing has been read
  const fonts = new Map();
  pageW.forEach((ws, k) => ws.forEach((w) => {
    if (fonts.has(w.font) || !pages[k].commonObjs.has(w.font)) return;
    const f = pages[k].commonObjs.get(w.font);
    fonts.set(w.font, !!(f && (f.bold || f.black || isBoldFont(f.name))));
  }));
  return { units, regions, pageW, bold: (w) => fonts.get(w.font) || false };
}

// Where each figure is printed: label -> { page, x0, y0, x1, y1 } in PDF points
// at scale 1 (pages counted from 0). A figure not found is left out.
export async function figureBoxes(paper, pdf, ops) {
  const { units, regions, pageW } = await readPaperPdf(paper, pdf, ops);
  // the width of the text, to give each picture its share of it
  const ext = pageW.filter((ws) => ws.length).map((ws) => Math.max(...ws.map((w) => w.x1)) - Math.min(...ws.map((w) => w.x0))).sort((x, y) => x - y);
  const textWidth = ext.length ? ext[Math.floor(ext.length / 2)] : 0;
  const out = new Map();
  out.textWidth = textWidth;
  for (const u of units) {
    if (u.type !== 'figure' || !u.label) continue;
    const r = regions.get(u.index);
    if (r && r.length === 1 && r[0].fitted) out.set(u.label, r[0]);
  }
  return out;
}

// The part of a page inside a box, drawn `scale` times its printed size, with
// the white around what is printed trimmed off (a few pixels kept). A PNG blob.
async function cut(pdf, box, scale) {
  const page = await pdf.getPage(box.page + 1);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  // 'print': drawn at once. For the screen, the library waits for the browser to
  // repaint, which it never does for a tab in the background: loading a paper
  // would stop here, unsaved, as soon as another tab is opened.
  await page.render({ canvasContext: ctx, viewport: vp, intent: 'print' }).promise;
  let x0 = Math.max(0, Math.floor(box.x0 * scale)), y0 = Math.max(0, Math.floor(box.y0 * scale));
  let x1 = Math.min(canvas.width, Math.ceil(box.x1 * scale)), y1 = Math.min(canvas.height, Math.ceil(box.y1 * scale));
  const { data } = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
  const w = x1 - x0, h = y1 - y0;
  const inked = (i) => data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245;
  let l = w, r = -1, t = h, b = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (inked((y * w + x) * 4)) { if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y; }
  if (r < 0) throw new Error('nothing is printed there');
  const pad = Math.round(2 * scale);
  x1 = Math.min(x0 + r + 1 + pad, x0 + w); y1 = Math.min(y0 + b + 1 + pad, y0 + h);
  x0 = Math.max(x0, x0 + l - pad); y0 = Math.max(y0, y0 + t - pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0; out.height = y1 - y0;
  out.getContext('2d').drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  const blob = await new Promise((ok) => out.toBlob(ok, 'image/png'));
  return { blob, width: Math.round(out.width / scale), height: Math.round(out.height / scale) };
}

// Pictures of the figures named (labels such as "Figure 12"), from the PDF at
// `url` (or the PDF itself, if already open): label -> { blob, width, height, share } (width and height as
// printed, in points; share: of the text's width). Figures that cannot be
// found are named in `missing`.
export async function figuresFromPdf(paper, url, labels, { scale = 3, onProgress = () => {}, ops } = {}) {
  onProgress('Reading the PDF…');
  const pdf = typeof url === 'string' ? await openPdf(url) : url;
  onProgress('Finding the figures in the PDF…');
  const boxes = await figureBoxes(paper, pdf, ops);
  const pictures = new Map(), missing = [];
  for (const label of labels) {
    const box = boxes.get(label);
    if (!box) { missing.push(label); continue; }
    onProgress(`Cutting ${label} from page ${box.page + 1}…`);
    try {
      const p = await cut(pdf, box, scale);
      p.share = boxes.textWidth ? Math.min(1, p.width / boxes.textWidth) : 1;
      pictures.set(label, p);
    } catch (_) { missing.push(label); }
  }
  return { pictures, missing };
}

// A figure's HTML with its picture taken from the PDF: the figure element and
// its caption as they were, and in place of everything else the picture
// (`src`), as wide as its share of the text.
export function pdfFigureHtml(html, src, label, share = 1) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const fig = doc.body.querySelector('figure') || doc.body;
  const cap = [...fig.children].find((c) => c.tagName === 'FIGCAPTION');
  const img = doc.createElement('img');
  img.setAttribute('src', src);
  img.setAttribute('alt', label);
  img.setAttribute('class', 'ltx_graphics ltx_centering from-pdf');
  img.setAttribute('style', `width:${Math.round(Math.min(1, share) * 1000) / 10}%`);
  img.setAttribute('loading', 'lazy');
  fig.replaceChildren(img, ...(cap ? [cap] : []));
  return fig === doc.body ? doc.body.innerHTML : fig.outerHTML;
}

// A figure's block given its picture from the PDF (assets/<name>): arXiv's
// version is kept to go back to, and the paper no longer lists it as missing.
export function applyPicture(paper, b, name, p) {
  const note = (paper.missing_assets || []).find((m) => String(m).startsWith(`${b.label}: `));
  b.web_html = b.html;
  if (note) b.web_missing = note;
  b.html = pdfFigureHtml(b.html, `assets/${name}`, b.label, p.share);
  b.from_pdf = true;
  paper.missing_assets = (paper.missing_assets || []).filter((m) => m !== note);
}

// When a paper is loaded again from arXiv: the pictures given to its figures
// (taken from the PDF, or added by hand where arXiv's page had none) are kept,
// matched by the figure's label. A picture added by hand is dropped if the
// page now has the figure's picture. `fresh` is changed; the labels kept are
// returned.
export function carryPictures(old, fresh) {
  const kept = [];
  const byLabel = new Map(fresh.blocks.filter((b) => b.type === 'figure' && b.label).map((b) => [b.label, b]));
  const drop = (label) => { fresh.missing_assets = (fresh.missing_assets || []).filter((m) => !String(m).startsWith(`${label}: `)); };
  for (const o of old.blocks || []) {
    if (o.type !== 'figure' || !o.label || !byLabel.has(o.label)) continue;
    const b = byLabel.get(o.label);
    if (o.from_pdf) {
      if (b.from_pdf) { kept.push(o.label); continue; }      // taken from the PDF again while loading
      const doc = new DOMParser().parseFromString(`<body>${o.html}</body>`, 'text/html');
      const img = doc.body.querySelector('img.from-pdf');
      if (!img) continue;
      const share = parseFloat((img.getAttribute('style') || '').match(/width:\s*([\d.]+)%/)?.[1] || '100') / 100;
      const note = (fresh.missing_assets || []).find((m) => String(m).startsWith(`${o.label}: `));
      b.web_html = b.html;
      if (note) b.web_missing = note;
      b.html = pdfFigureHtml(b.html, img.getAttribute('src'), o.label, share);
      b.from_pdf = true;
      drop(o.label);
      kept.push(o.label);
    } else {
      const m = String(o.html || '').match(/<img\b[^>]*\bsrc="assets\/added-[^"]*"[^>]*>/);
      if (!m) continue;
      if (b.from_pdf && b.web_html && !/<img\b/.test(b.web_html)) {      // the picture chosen by hand comes first
        b.html = b.web_html;
        delete b.web_html; delete b.web_missing; delete b.from_pdf;
      }
      if (/<img\b/.test(b.html)) continue;
      b.html = /^<figure\b[^>]*>/.test(b.html) ? b.html.replace(/^(<figure\b[^>]*>)/, `$1${m[0]}`) : m[0] + b.html;
      drop(o.label);
      kept.push(o.label);
    }
  }
  return kept;
}
