// The browser analysis (web/js/analytics.js) must give the same results as the
// Python analysis (app/analytics.py). Make the fixtures first with
// make_fixtures.py, then:  node tests/js/parity.mjs
import { readFileSync } from 'node:fs';
import { analyse } from '../../web/js/analytics.js';

const cases = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
let bad = 0;

function diff(a, b, path, out) {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(b))) out.push(`${path}: js ${a} vs py ${b}`);
    return;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (a !== b && !(a === undefined && b === null)) out.push(`${path}: js ${JSON.stringify(a)} vs py ${JSON.stringify(b)}`);
    return;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) diff(a[k], b[k], `${path}.${k}`, out);
}

for (const c of cases) {
  const got = analyse(c.events, c.paper, c.params);
  const out = [];
  diff(got, c.expected, c.name, out);
  if (out.length) { bad++; console.log(out.slice(0, 8).join('\n')); }
}
console.log(`${cases.length - bad}/${cases.length} cases identical`);
process.exit(bad ? 1 : 0);
