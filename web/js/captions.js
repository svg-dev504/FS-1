// Each figure's caption becomes a unit of its own, right after the figure, so
// the reader brings figure and caption into focus one at a time and every move
// between them is recorded. Tables and algorithms keep their captions: they are
// read as text.
//
// A float with no caption of its own that holds several captioned panels side
// by side (two figures, two tables, or a figure and a table) is split into those panels,
// each a unit of its own; a figure panel gets its caption split off too. The
// first panel keeps the float's id; the others get `<id>:p2`, `<id>:p3`.
//
// analytics splitCaptions does the plain caption split from the stored caption
// text for papers that did not come through here (it cannot see panels), and
// leaves papers split here as they are.

export function textOf(node) {
  const out = [];
  const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 3) { const t = c.textContent.trim(); if (t) out.push(t); } else if (c.nodeType === 1) walk(c); } };
  walk(node);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
const ownCaption = (fig) => [...fig.children].find((c) => c.tagName === 'FIGCAPTION') || null;
const tagOf = (cap) => { const t = cap && cap.querySelector('.ltx_tag'); return t ? textOf(t).replace(/[:.]+$/, '').trim() || null : null; };
const isAlgorithm = (fig) => fig.classList.contains('ltx_float_algorithm') || fig.classList.contains('ltx_algorithm');
// A panel's kind: from its class, else from its caption ("Table 3: …"), else a
// panel of a table float that holds a table and no picture is a table.
const kindOf = (fig, inTable = false) => {
  if (fig.classList.contains('ltx_table')) return 'table';
  if (isAlgorithm(fig)) return 'algorithm';
  const tag = tagOf(ownCaption(fig)) || '';
  if (/^table/i.test(tag)) return 'table';
  if (/^algorithm/i.test(tag)) return 'algorithm';
  if (inTable && fig.querySelector('.ltx_tabular, table') && !fig.querySelector('img, svg')) return 'table';
  return 'figure';
};
const wordsOf = (text) => (text ? text.split(' ').length : 0);

// A figure and, after it, its caption as a unit of its own.
function figureAndCaption(b, fig, id, label) {
  const cap = ownCaption(fig);
  const text = cap ? textOf(cap) : '';
  const all = textOf(fig);
  if (!text) return [{ ...b, id, type: 'figure', label, html: fig.outerHTML, text: all, words: wordsOf(all) }];
  cap.remove();
  const words = wordsOf(text);
  return [
    { ...b, id, type: 'figure', label, html: fig.outerHTML, text: textOf(fig), caption: text, words: Math.max(0, wordsOf(all) - words) },
    { id: `${id}:cap`, type: 'caption', of: id, section: b.section ?? null, label: label ? `${label} caption` : 'Caption',
      html: `<div class="ltx_caption">${cap.innerHTML}</div>`, text, caption: null, words, refs: [] },
  ];
}

export function splitCaptions(paper) {
  if (paper.blocks.some((b) => b.type === 'caption')) return paper;
  const out = [];
  const moved = new Map();     // anchor inside a panel -> the panel's id
  for (const b of paper.blocks) {
    if ((b.type !== 'figure' && b.type !== 'table') || !b.html) { out.push(b); continue; }
    const root = new DOMParser().parseFromString(b.html, 'text/html').body.firstElementChild;
    if (!root) { out.push(b); continue; }
    const cap = ownCaption(root);
    // an algorithm stored as a figure (loaded before its class was known) keeps its caption, as printed
    if (b.type === 'figure' && isAlgorithm(root)) { out.push({ ...b, type: 'algorithm' }); continue; }
    const panels = cap ? [] : [...root.querySelectorAll('figure')].filter((f) => ownCaption(f) && f.parentElement.closest('figure') === root);
    if (b.type === 'table' && panels.length < 2) { out.push(b); continue; }     // a table keeps its caption
    if (cap || !panels.length) {
      out.push(...figureAndCaption(b, root, b.id, tagOf(cap) || b.label));
      continue;
    }
    panels.forEach((f, k) => {
      const id = k ? `${b.id}:p${k + 1}` : b.id;
      for (const n of [f, ...f.querySelectorAll('[id]')]) if (n.id) moved.set(n.id, id);
      const label = tagOf(ownCaption(f)) || b.label;
      const base = { ...b, refs: k ? [] : b.refs };
      const kind = kindOf(f, b.type === 'table');
      if (kind === 'figure') out.push(...figureAndCaption(base, f, id, label));
      else out.push({ ...base, id, type: kind, label, html: f.outerHTML, text: textOf(f), caption: textOf(ownCaption(f)), words: wordsOf(textOf(f)) });
    });
  }
  // References to a panel now point at the panel, not the float that held it.
  if (moved.size) {
    for (const b of out) {
      if (!b.refs?.length) continue;
      b.refs = b.refs.map((r) => (r.anchor && moved.has(r.anchor) ? { ...r, target: moved.get(r.anchor) } : r));
    }
  }
  paper.blocks = out;
  return paper;
}
