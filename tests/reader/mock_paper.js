// Stand-in for web/js/paper.js: builds the paper from a saved arXiv page, else
// from arXiv's own web page, read in the browser and not stored (tests only).
// &complete=1 fills in what arXiv's page lost from the PDF, as loading does.
// &pdffigures=… in the page's address shows those figures as taken from the PDF.
import { buildFromLatexml } from '/web/js/arxiv.js';
import { splitCaptions } from '/web/js/captions.js';
import { splitEquations } from '/web/js/equations.js';
const urls = new Map();
export async function loadPaper(paperId) {
  const saved = await fetch(`/tests/js/arxiv_pages/${paperId}.html`);
  const html = await (saved.ok ? saved : await fetch(`https://arxiv.org/html/${paperId}`)).text();
  const base = `https://arxiv.org/html/${paperId}`;
  const fetchAsset = async (url) => { const { assetName } = await import('/web/js/arxiv.js'); urls.set(await assetName(url), url); return new Blob([new Uint8Array(100)]); };
  const { paper } = await buildFromLatexml(html, base, paperId, { fetchAsset, parse: (h) => new DOMParser().parseFromString(h, 'text/html') });
  // &pdffigures=Figure%201,Figure%202: those figures as taken from the PDF (data.js useFiguresFromPdf)
  const pf = new URLSearchParams(location.search).get('pdffigures');
  if (pf) {
    const { figuresFromPdf, pdfFigureHtml } = await import('/web/js/pdffigures.js');
    const { pictures } = await figuresFromPdf(paper, await pdfUrl(paperId), pf.split(',').map((x) => x.trim()));
    for (const b of paper.blocks) {
      const pic = b.type === 'figure' && pictures.get(b.label);
      if (!pic) continue;
      const name = `pdf-${b.id}.png`;
      urls.set(name, URL.createObjectURL(pic.blob));
      b.html = pdfFigureHtml(b.html, `assets/${name}`, b.label, pic.share);
      b.from_pdf = true;
    }
  }
  // &complete=1: what arXiv's page lost is taken from the PDF, as when a paper is loaded (arxiv.js)
  if (new URLSearchParams(location.search).get('complete')) {
    const { openPdf } = await import('/web/js/pdf.js');
    const { completeFromPdf } = await import('/web/js/pdfcomplete.js');
    const cut = new Map();
    window.__completed = await completeFromPdf(paper, cut, await openPdf(await pdfUrl(paperId)));
    for (const [name, blob] of cut) urls.set(name, URL.createObjectURL(blob));
    window.__paper = JSON.parse(JSON.stringify(paper));
  }
  splitEquations(splitCaptions(paper));
  paper.blocks.forEach((b, i) => { b.index = i; });
  paper.assets = {};
  return paper;
}
export function withAssets(html) {
  return (html || '').replace(/src="assets\/([^"]+)"/g, (_m, name) => `src="${urls.get(name) || ''}"`);
}
// The PDF saved in tests/js/arxiv_pdfs/<id>.pdf (not committed), else arXiv's.
export async function pdfUrl(paperId) {
  const local = `/tests/js/arxiv_pdfs/${paperId}.pdf`;
  return (await fetch(local, { method: 'HEAD' })).ok ? local : `https://arxiv.org/pdf/${paperId}`;
}
