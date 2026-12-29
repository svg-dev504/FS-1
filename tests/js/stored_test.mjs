// web/js/stored.js: a paper is changed from its latest copy, and by one change
// at a time.
//   node tests/js/stored_test.mjs
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
const { inTurn, newAddress, readCurrent } = await import('../../web/js/stored.js');
let n = 0;
const test = async (name, f) => { await f(); n++; console.log(`ok  ${name}`); };
const T = (s) => new Date(Date.UTC(2026, 0, 1, 10, 0, s));
const file = (text, at) => new Response(text, { headers: at ? { 'last-modified': at.toUTCString() } : {} });
const reader = (copies, saved, more = {}) => { let k = 0, waits = 0; return { asked: () => k, waits: () => waits,
  read: () => readCurrent({ savedAt: async () => saved, get: async () => copies[Math.min(k++, copies.length - 1)], wait: async () => { waits++; }, ...more }) }; };

await test('the copy from before is not taken: asked again until the last save is there', async () => {
  const r = reader([file('old', T(1)), file('old', T(1)), file('new', T(9))], T(9).toISOString());
  assert.equal(await r.read(), 'new'); assert.deepEqual([r.asked(), r.waits()], [3, 2]);
});
await test('a current copy is taken at once, also within the second it was saved', async () => {
  const r = reader([file('new', T(9))], new Date(+T(9) + 700).toISOString());
  assert.equal(await r.read(), 'new'); assert.equal(r.waits(), 0);
});
await test('never current: refused, and said so', async () => {
  const r = reader([file('old', T(1))], T(9).toISOString(), { tries: 1 });
  await assert.rejects(r.read(), (x) => x.stale === true && /try again/.test(x.message));
});
await test('times not known: taken; no file: refused', async () => {
  assert.equal(await reader([file('x')], T(9).toISOString()).read(), 'x');
  assert.equal(await reader([file('x', T(1))], null).read(), 'x');
  await assert.rejects(reader([null], null).read(), (x) => !x.stale);
});
await test('two changes at once: both are kept, one paper at a time, a failure stops nothing', async () => {
  let stored = [], other = false;
  const change = (id, what, ms) => inTurn(id, async () => { const was = [...stored]; await new Promise((r) => setTimeout(r, ms)); if (what === 'bad') throw new Error('bad'); stored = [...was, what]; return what; });
  const a = change('p', 'one', 30), bad = change('p', 'bad', 5), b = change('p', 'two', 1);
  await inTurn('q', async () => { other = stored.length === 0; });
  await assert.rejects(bad); assert.deepEqual([await a, await b], ['one', 'two']);
  assert.deepEqual(stored, ['one', 'two']); assert.ok(other, 'another paper does not wait');
});
await test('a new address each time', () => {
  assert.notEqual(newAddress('https://x.test/f?token=1'), newAddress('https://x.test/f?token=1'));
  assert.match(newAddress('https://x.test/f?token=1'), /^https:\/\/x\.test\/f\?token=1&fresh=[\w-]+$/);
});
console.log(`${n} tests passed`);
