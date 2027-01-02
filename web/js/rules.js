// Lines that arXiv's page writes as loose marks (ltx_rule) among the words,
// drawn here as the paper draws them. Only how a passage looks changes, when
// it is shown: its words and the stored paper stay as they are.

const isRule = (n) => n?.nodeType === 1 && n.classList.contains('ltx_rule');
const blank = (n) => n?.nodeType === 3 && !n.textContent.trim();

// algorithm2e (LaTeX): step numbers stand in a margin at the left, a line runs
// down each loop's body, and ends in a small foot where the loop closes with
// no “end” line.
export function layAlgorithms(root) {
  for (const listing of root.querySelectorAll('.ltx_algorithm .ltx_listing')) {
    const lines = [...listing.querySelectorAll('.ltx_listingline')];
    const bars = lines.map((line) => {
      const own = [];
      for (const n of [...line.childNodes]) {
        if (isRule(n)) { n.classList.add('alg-bar'); n.style.setProperty('--level', String(own.length)); own.push(n); }
        else if (blank(n)) {      // the spaces arXiv's page indents with
          const gap = line.ownerDocument.createElement('span');
          gap.className = 'alg-gap';
          n.replaceWith(gap);
          gap.append(n);
        } else if (!n.classList?.contains('ltx_tag_listingline')) break;
      }
      line.classList.add('alg-line');
      line.style.setProperty('--depth', String(own.length));
      return own;
    });
    lines.forEach((line, i) => {
      const next = lines[i + 1];
      if (next && /^[\s\d:]*(end|until)\b/i.test(next.textContent)) return;
      bars[i].slice(next ? bars[i + 1].length : 0).forEach((b) => b.classList.add('alg-foot'));
    });
  }
}

// The mark at one end of a table cell, if all it is there for is to be a line
// between two columns (LaTeX's !{\vrule}): a width, no height, nothing beyond it.
function edgeRule(cell, last) {
  const rules = [...cell.querySelectorAll('.ltx_rule')];
  const r = last ? rules[rules.length - 1] : rules[0];
  if (!r || !/width:/.test(r.getAttribute('style') || '') || /height:/.test(r.getAttribute('style'))) return null;
  for (let n = r; n !== cell; n = n.parentNode) {
    for (let s = last ? n.nextSibling : n.previousSibling; s; s = last ? s.nextSibling : s.previousSibling) {
      if (s.textContent.trim() || (s.nodeType === 1 && (s.matches('img, svg') || s.querySelector('img, svg')))) return null;
    }
  }
  return r;
}
export function layColumnLines(root) {
  for (const table of root.querySelectorAll('.ltx_tabular')) {
    const cells = [...table.querySelectorAll('.ltx_td, .ltx_th')].filter((c) => c.closest('.ltx_tabular') === table);
    const ended = new Set();
    for (const cell of cells) {
      for (const last of [true, false]) {
        const r = edgeRule(cell, last);
        if (!r || r.classList.contains('col-line')) continue;
        const style = r.getAttribute('style'), pt = parseFloat(style.match(/width:\s*([\d.]+)pt/)?.[1]);
        if (!(pt > 0)) continue;
        const color = (style.match(/--ltx-bg-color:\s*([^;]+)/)?.[1] || 'black').trim();
        cell.style.setProperty(last ? 'border-right' : 'border-left', `${Math.max(1, Math.round(pt * 4 / 3))}px solid ${color === 'black' ? 'var(--rule)' : color}`);
        r.classList.add('col-line');
        if (last) ended.add(cell);
      }
    }
    // A centred cell with such a mark after it is called right-aligned by
    // arXiv's page. Where every right-aligned cell of the table has the mark,
    // that is all it means.
    const right = cells.filter((c) => c.classList.contains('ltx_align_right'));
    if (ended.size && right.every((c) => ended.has(c) || !c.textContent.trim())) right.forEach((c) => c.classList.replace('ltx_align_right', 'ltx_align_center'));
  }
}
export function layRules(root) { layAlgorithms(root); layColumnLines(root); }
