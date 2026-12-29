// The PDF library (Mozilla's pdf.js), loaded only when a paper is shown as its
// PDF (the two-column layout). Its worker runs from a small local script that
// imports it, because a browser will not start a worker straight from another site.
const BASE = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/';
let lib = null;

export async function openPdf(url) {
  if (!lib) {
    lib = await import(`${BASE}pdf.min.mjs`);
    const src = URL.createObjectURL(new Blob([`import '${BASE}pdf.worker.min.mjs';`], { type: 'text/javascript' }));
    lib.GlobalWorkerOptions.workerPort = new Worker(src, { type: 'module' });
  }
  // fontExtraProperties: the fonts' names, to tell which words are in bold
  return lib.getDocument({ url, verbosity: 0, fontExtraProperties: true }).promise;
}

// The library's drawing-operator codes (for pageGraphics in pdfmap.js).
export const pdfOps = () => lib.OPS;
