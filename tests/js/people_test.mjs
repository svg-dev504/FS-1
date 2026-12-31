// web/js/people.js on invented people: the groups and the order of the list.
//   node tests/js/people_test.mjs
import assert from 'node:assert/strict';
const { GROUPS, groupOf, sortPeople } = await import('../../web/js/people.js');
let n = 0;
const test = (name, f) => { f(); n++; console.log(`ok  ${name}`); };
const p = (code, statuses = [], more = {}) => ({ code, name: `Reader ${code}`, n_events: 1, last_visit: { at: `2030-01-${code.slice(1).padStart(2, '0')}T10:00:00Z` }, record: { name: '', allotted: '' }, assignments: statuses.map((status) => ({ status })), ...more });
const fresh = (code, statuses = ['not_started', 'not_started']) => p(code, statuses, { name: '', n_events: 0, last_visit: null });
const codes = (l) => l.map((x) => x.code).join(' ');

test('groups', () => {
  assert.equal(groupOf(fresh('T1')), 'new');
  assert.equal(groupOf(p('T2', ['reading', 'not_started'])), 'none');
  assert.equal(groupOf(p('T3', ['marking', 'not_started'])), 'none');
  assert.equal(groupOf(p('T4', [])), 'none');
  assert.equal(groupOf(p('T5', ['finished', 'marking'])), 'some');
  assert.equal(groupOf(p('T6', ['finished', 'finished'])), 'done');
  assert.deepEqual(GROUPS.map((g) => g[0]), ['new', 'none', 'some', 'done']);
});
test('someone from before sign-ins were recorded still counts as signed in', () => assert.equal(groupOf(p('T7', ['finished'], { last_visit: null })), 'done'));
test('ID order counts numbers', () => assert.equal(codes(sortPeople([p('T10'), p('T9'), p('T1')])), 'T1 T9 T10'));
test('papers: least done first, and the other way round', () => {
  const l = [p('T1', ['finished', 'finished']), p('T2', ['reading', 'not_started']), p('T3', ['finished', 'marking']), p('T4', ['not_started', 'not_started'])];
  assert.equal(codes(sortPeople(l, { by: 'papers' })), 'T4 T2 T3 T1');
  assert.equal(codes(sortPeople(l, { by: 'papers', down: true })), 'T1 T3 T2 T4');
});
test('last seen: never comes before long ago', () => {
  assert.equal(codes(sortPeople([p('T5'), p('T2'), fresh('T9')], { by: 'seen' })), 'T9 T2 T5');
  assert.equal(codes(sortPeople([p('T2'), fresh('T9'), p('T5')], { by: 'seen', down: true })), 'T5 T2 T9');
});
test('an empty name or date stays last both ways', () => {
  const l = [p('T1', [], { record: { name: '', allotted: '' } }), p('T2', [], { record: { name: 'bee', allotted: '2030-02-01' } }), p('T3', [], { record: { name: 'Ant', allotted: '2030-01-01' } })];
  for (const by of ['record', 'allotted']) { assert.equal(codes(sortPeople(l, { by })), 'T3 T2 T1'); assert.equal(codes(sortPeople(l, { by, down: true })), 'T2 T3 T1'); }
});
test('the list given is not changed', () => { const l = [p('T2'), p('T1')]; sortPeople(l); assert.equal(codes(l), 'T2 T1'); });
console.log(`${n} passed`);
