// Load a paper bundle from the private storage bucket.
import { sb } from './sb.js';
import { splitCaptions } from './captions.js';
import { splitEquations } from './equations.js';
import { newAddress } from './stored.js';

const cache = new Map();

// The stored paper.json, asked for past every cache; null if it cannot be had.
export async function paperFile(paperId) {
  const { data: link, error } = await sb.storage.from('papers').createSignedUrl(`${paperId}/paper.json`, 60);
  return !error && link?.signedUrl ? fetch(newAddress(link.signedUrl), { cache: 'no-store' }) : null;
}

export async function loadPaper(paperId, { assets = false } = {}) {
  const key = `${paperId}|${assets}`;
  if (cache.has(key)) return structuredClone(cache.get(key));
  // Always the stored copy as it is now: a paper loaded again from arXiv (or
  // given a picture) must not show a copy the browser kept from before. A
  // signed link is new each time and is fetched past the browser's cache.
  const res = await paperFile(paperId).catch(() => null);
  if (!res?.ok) throw new Error('This paper could not be loaded (it is missing or not assigned to you).');
  const paper = splitEquations(splitCaptions(await res.json()));
  paper.blocks.forEach((b, i) => { b.index = i; });
  paper.assets = {};
  if (assets) {
    const names = new Set();
    for (const b of paper.blocks) for (const m of (b.html || '').matchAll(/src="assets\/([^"]+)"/g)) names.add(m[1]);
    const list = [...names];
    for (let i = 0; i < list.length; i += 100) {
      const chunk = list.slice(i, i + 100);
      const { data: signed, error: e2 } = await sb.storage.from('papers').createSignedUrls(chunk.map((n) => `${paperId}/assets/${n}`), 12 * 3600);
      if (e2) throw new Error('The figures of this paper could not be loaded.');
      signed.forEach((s, k) => { if (s.signedUrl) paper.assets[chunk[k]] = s.signedUrl; });
    }
  }
  cache.set(key, paper);
  return structuredClone(paper);
}

// Point a block's images at their signed links.
export function withAssets(html, paper) {
  return (html || '').replace(/src="assets\/([^"]+)"/g, (_m, name) => `src="${paper.assets[name] || ''}"`);
}


// Where the paper's PDF is: the copy stored with the paper (saved when it was
// added from arXiv), else arXiv's own (for papers added before PDFs were kept).
export async function pdfUrl(paperId, sourceRef) {
  const { data } = await sb.storage.from('papers').createSignedUrl(`${paperId}/paper.pdf`, 12 * 3600);
  if (data?.signedUrl) return data.signedUrl;
  return `https://arxiv.org/pdf/${sourceRef || paperId}`;
}
