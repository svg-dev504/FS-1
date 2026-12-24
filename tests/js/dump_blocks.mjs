// Prints the units the browser importer (web/js/arxiv.js) makes from a saved
// arXiv page, to see what a reader is shown. Run in tests/js:
//   node dump_blocks.mjs <arXiv ID> <unit id or label> …     (N=chars to print)
import { readFileSync } from 'node:fs';
import { DOMParser } from 'linkedom';
import { buildFromLatexml } from '../../web/js/arxiv.js';
globalThis.DOMParser = class extends DOMParser { parseFromString(h, t) { return super.parseFromString(/<html/i.test(h) ? h : `<!doctype html><html><body>${h}</body></html>`, t); } };
const [id, ...want] = process.argv.slice(2);
const html = readFileSync(new URL(`arxiv_pages/${id}.html`, import.meta.url), 'utf8');
const { paper } = await buildFromLatexml(html, `https://arxiv.org/html/${id}`, id, { fetchAsset: async () => new Blob([new Uint8Array(100)]) });
for (const b of paper.blocks) if (want.some((w) => b.id === w || b.label === w)) console.log(b.id, b.type, b.label, '\n', b.html.replace(/<math[\s\S]*?<\/math>/g, '<math/>').slice(0, +process.env.N || 3000), '\n=====');
console.log('missing:', paper.missing_assets);
