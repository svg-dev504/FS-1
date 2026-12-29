// A paper somebody has already opened keeps its stored copy: reading data and
// marks point at its passages. What can still change is how a figure or a
// table looks (its picture as printed, its words in bold). newLooks takes the
// look of each figure and table from a freshly loaded copy, and only where
// nothing that data points at would differ:
//   - it is the same figure or table (id, kind, label) with the same words;
//   - nobody has marked it (a mark is a place in it);
//   - the reader's units come out the same: ids, order, kinds, labels,
//     sections, links, and the words of all but the figures themselves (a
//     picture from the PDF holds a figure's labels as part of the picture).
// Pictures chosen by hand or taken from the PDF before are kept.
import { splitCaptions } from './captions.js';
import { splitEquations } from './equations.js';

const copy = (x) => JSON.parse(JSON.stringify(x));
const units = (block) => JSON.stringify(splitEquations(splitCaptions({ blocks: [copy(block)] })).blocks
  .map((u) => [u.id, u.type, u.label ?? null, u.section ?? null, u.of ?? null, u.refs || [], u.type === 'figure' ? null : u.text]));

// The block a mark is in: 'b7:cap' and 'b7:p2' are parts of 'b7'.
export const blockOf = (unitId) => String(unitId).split(':')[0];

// stored, fresh: papers; marked: ids of the units or blocks with marks.
// Returns { paper (a changed copy of stored), changed, marked, differs }: the
// last three are names, `differs` being those left because more than the look differs.
export function newLooks(stored, fresh, marked = []) {
  const paper = copy(stored), out = { paper, changed: [], marked: [], differs: [] };
  const has = new Set([...marked].map(blockOf));
  const now = new Map(fresh.blocks.map((b) => [b.id, b]));
  const none = new Set((fresh.missing_assets || []).map((m) => String(m).split(': ')[0]));
  for (const b of paper.blocks) {
    if (b.type !== 'figure' && b.type !== 'table') continue;
    const f = now.get(b.id), name = b.label || b.id;
    if (b.from_pdf || /\bsrc="assets\/added-/.test(b.html) || (f && f.html === b.html)) continue;
    if (f && b.type === 'figure' && !f.from_pdf && none.has(f.label)) continue;      // still without its picture
    if (!f || f.type !== b.type || f.label !== b.label || f.text !== b.text || units({ ...b, html: f.html }) !== units(b)) { out.differs.push(name); continue; }
    if (has.has(b.id)) { out.marked.push(name); continue; }
    b.html = f.html;
    for (const k of ['from_pdf', 'web_html', 'web_missing']) if (f[k] !== undefined) b[k] = f[k];
    if (f.from_pdf) paper.missing_assets = (paper.missing_assets || []).filter((m) => !String(m).startsWith(`${b.label}: `));
    out.changed.push(name);
  }
  return out;
}

// The pictures a paper's figures and tables show.
export const picturesOf = (block) => [...`${block.html || ''} ${block.web_html || ''}`.matchAll(/src="assets\/([^"]+)"/g)].map((m) => m[1]);
