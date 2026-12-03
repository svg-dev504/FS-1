// Each display equation becomes a unit of its own, like a passage: the reader
// brings it into focus on its own, the move log names it, and in marking it
// is marked as a whole with one click instead of by selecting its symbols.
//
// arXiv's HTML keeps a display equation inside the paragraph around it, so a
// paragraph block "text, equation, text" is split here into three blocks. The
// first keeps the block's id, the others get `<id>:2`, `<id>:3`, so events
// logged before the split still point at the start of the same passage. A
// block that is only an equation becomes an equation block. Paragraph wrappers
// inside a block (a theorem or proof holding several paragraphs) are opened up;
// lists are not, so an equation inside a list item stays in its passage.
//
// Done when a paper is loaded (paper.js), so it applies to every paper, also
// those stored before; the export carries the split structure.

const EQ = 'table.ltx_equation, table.ltx_equationgroup';
const isEq = (n) => n.nodeType === 1 && n.matches(EQ);
const opens = (n) => n.nodeType === 1 && n.tagName === 'DIV' && (n.classList.contains('ltx_para') || !n.className) && n.querySelector(EQ);

function textOf(node) {
  const out = [];
  const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 3) { const t = c.textContent.trim(); if (t) out.push(t); } else if (c.nodeType === 1) walk(c); } };
  walk(node);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
const wordsOf = (t) => (t ? t.split(' ').length : 0);

// The block's content as runs of text and single equations, in order.
function pieces(node, out = []) {
  for (const c of [...node.childNodes]) {
    if (isEq(c)) out.push({ eq: c });
    else if (opens(c)) pieces(c, out);
    else {
      const last = out[out.length - 1];
      if (last && last.nodes) last.nodes.push(c); else out.push({ nodes: [c] });
    }
  }
  return out;
}

function eqLabel(eq) {
  const tags = [...eq.querySelectorAll('.ltx_tag_equation')].map((t) => t.textContent.trim()).filter(Boolean);
  if (!tags.length) return null;
  return tags.length === 1 ? `Equation ${tags[0]}` : `Equations ${tags[0]}–${tags[tags.length - 1]}`;
}

export function splitEquations(paper) {
  const out = [];
  const moved = new Map();        // anchor inside an equation -> the equation's block id
  for (const b of paper.blocks) {
    if (b.type !== 'paragraph' || !b.html || !b.html.includes('ltx_eqn')) { out.push(b); continue; }
    const root = new DOMParser().parseFromString(b.html, 'text/html').body.firstElementChild;
    if (!root || !root.querySelector(EQ)) { out.push(b); continue; }
    const parts = pieces(root).filter((p) => p.eq || p.nodes.some((n) => (n.nodeType === 1 ? textOf(n) || n.querySelector('img, math') : n.textContent.trim())));
    if (!parts.some((p) => p.eq)) { out.push(b); continue; }
    parts.forEach((p, k) => {
      const id = k ? `${b.id}:${k + 1}` : b.id;
      let node;
      if (p.eq) node = p.eq;
      else { node = root.cloneNode(false); node.append(...p.nodes); }
      const links = new Set([...node.querySelectorAll('a[data-target]')].map((a) => a.getAttribute('data-target')));
      const text = textOf(node);
      const unit = { ...b, id, html: node.outerHTML, text, words: wordsOf(text), refs: (b.refs || []).filter((r) => links.has(r.target)) };
      if (p.eq) {
        Object.assign(unit, { type: 'equation', label: eqLabel(p.eq) });
        for (const n of [p.eq, ...p.eq.querySelectorAll('[id]')]) if (n.id) moved.set(n.id, id);
      }
      out.push(unit);
    });
  }
  // References to an equation now point at the equation, not the paragraph around it.
  if (moved.size) {
    for (const b of out) {
      if (!b.refs?.length) continue;
      b.refs = b.refs.map((r) => (r.anchor && moved.has(r.anchor) ? { ...r, target: moved.get(r.anchor) } : r));
    }
  }
  paper.blocks = out;
  return paper;
}
