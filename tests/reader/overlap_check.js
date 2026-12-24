// Tables and figures as the reader shows them: text that runs out of its
// cell, tables shrunk to the smallest zoom and still too wide, and the gaps
// between pictures side by side. Load into a test reader page (see README);
// the result is left in window.__overlap.
(async () => {
for (let i = 0; i < 120 && document.querySelectorAll('.blk').length < 5; i++) await new Promise((r) => setTimeout(r, 500));
await new Promise((r) => setTimeout(r, 4000));
const out = [];
const all = [...document.querySelectorAll('.blk')];
const name = (blk) => { const cap = blk.dataset.type === 'figure' ? all[all.indexOf(blk) + 1] : blk; return ((cap.querySelector('.ltx_tag'))?.textContent || cap.innerText.slice(0, 20)).trim(); };
for (const blk of document.querySelectorAll('.blk[data-type=table], .blk[data-type=figure]')) {
  for (const td of blk.querySelectorAll('.ltx_td, .ltx_th')) {
    const c = td.getBoundingClientRect();
    if (!c.width) continue;
    const w = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
    let n, worst = 0;
    while ((n = w.nextNode())) {
      if (!n.textContent.trim() || n.parentElement.closest('.ltx_transformed_inner, math, .ltx_Math')) continue;
      if (n.parentElement.closest('.ltx_td, .ltx_th') !== td) continue;
      const r = document.createRange(); r.selectNodeContents(n);
      for (const q of r.getClientRects()) worst = Math.max(worst, q.right - c.right, c.left - q.left);
    }
    if (worst > 2) out.push(`${name(blk)}: "${td.innerText.trim().slice(0, 30)}" runs ${Math.round(worst)} px out of its cell`);
  }
  for (const t of blk.querySelectorAll('.ltx_tabular')) {
    if (t.parentElement.closest('.ltx_tabular')) continue;
    if (t.getBoundingClientRect().right > blk.getBoundingClientRect().right + 2) out.push(`${name(blk)}: table wider than the passage (zoom ${t.style.zoom || 1})`);
  }
  if (blk.dataset.type === 'figure') {
    const imgs = [...blk.querySelectorAll('.ltx_tabular img:not(.ltx_icon)')].map((i) => i.getBoundingClientRect());
    const gaps = [];
    for (const a of imgs) for (const b of imgs) if (b.left > a.left && Math.abs(b.top - a.top) < 5 && b.left - a.right < 20) gaps.push(Math.round(b.left - a.right));
    if (gaps.length) out.push(`${name(blk)}: pictures ${[...new Set(gaps)].join(', ')} px apart`);
  }
}
window.__overlap = out;
})();
