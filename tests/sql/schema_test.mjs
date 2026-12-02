// Runs supabase/schema.sql in real Postgres (PGlite, in-process) with small
// stand-ins for Supabase's auth and storage schemas, then checks the
// permissions and functions as an anonymous visitor, as participants and as
// an admin.
//
//   cd tests/sql && npm install && node schema_test.mjs
//
// The stand-ins: auth.users (the columns used here), auth.uid() from the
// request.jwt.claim.sub setting (as on Supabase), storage.buckets/objects with
// storage.foldername(), roles anon/authenticated, the supabase_realtime
// publication, and crypt()/gen_salt() (pgcrypto is not built into PGlite).

import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const STUBS = `
create schema auth; create schema storage; create schema extensions;
create role anon nologin; create role authenticated nologin;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, encrypted_password text,
  raw_user_meta_data jsonb, updated_at timestamptz);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create table storage.buckets (id text primary key, name text, public boolean);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as
  $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
create function extensions.crypt(text, text) returns text language sql as $$ select 'bcrypt:' || $1 $$;
create function extensions.gen_salt(text) returns text language sql as $$ select 'salt' $$;
create publication supabase_realtime;
grant usage on schema public, auth, storage, extensions to anon, authenticated;
grant select, insert, update, delete on storage.objects to authenticated;
`;

const db = new PGlite();
let failures = 0, passes = 0;
const ok = (cond, msg) => { if (cond) { passes++; } else { failures++; console.log('FAIL', msg); } };

async function as(role, uid, fn) {
  await db.exec('reset role');
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid || '']);
  await db.exec(`set role ${role}`);
  try { return await fn(); } finally { await db.exec('reset role'); }
}
async function rows(sql, params = []) { return (await db.query(sql, params)).rows; }
async function fails(sql, params = [], pattern = /./) {
  try { await db.query(sql, params); return false; } catch (e) { return pattern.test(e.message) ? e.message : false; }
}
async function signup(meta) {
  return (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id, raw_user_meta_data`,
    [`${crypto.randomUUID()}@participants.test`, meta])).rows[0];
}
const answers = (extra = {}) => ({ study_role: 'participant', enroll_code: 'garden-42', name: 'Ann Example',
  gender: 'Other', gender_other: 'prefer not to say', role: 'PhD scholar', reading_freq: 'Once a week',
  paper_kinds: ['Survey / Review: Papers reviewing existing research', 'not an option'], ...extra });

await db.exec(STUBS);
const schema = readFileSync(new URL('../../supabase/schema.sql', import.meta.url), 'utf8')
  .replace(/create extension if not exists pgcrypto with schema extensions;/, '');
try {
  await db.exec(schema);
  await db.exec(schema);   // re-running must be harmless
} catch (e) {
  console.log('SCHEMA ERROR:', e.message, 'near:', schema.slice(Math.max(0, e.position - 120), +e.position + 40));
  process.exit(1);
}
ok(true, 'schema runs twice');

// ---------- registration
await db.query(`update public.study_settings set value = 'garden-42' where key = 'enroll_code'`);
ok(await as('anon', null, () => rows(`select public.registration_open() as o`)).then((r) => r[0].o), 'anon sees registration open');
ok(await as('anon', null, () => rows(`select public.check_enroll_code('nope') as o`)).then((r) => !r[0].o), 'wrong code rejected by check');
ok(await fails(`insert into auth.users (email, raw_user_meta_data) values ('x@p.test', $1)`, [answers({ enroll_code: 'nope' })], /wrong study code/), 'wrong code aborts sign-up');
ok(await fails(`insert into auth.users (email, raw_user_meta_data) values ('x@p.test', $1)`, [answers({ role: 'Other', role_other: '' })], /role missing/), '"Other" without text aborts sign-up');
const u1 = await signup(answers());
const u2 = await signup(answers({ name: 'Bo Example', gender: 'Female' }));
ok(JSON.stringify(u1.raw_user_meta_data) === JSON.stringify({ code: 'P01', study_role: 'participant' }), 'answers stripped from auth.users: ' + JSON.stringify(u1.raw_user_meta_data));
const parts = await rows(`select code, order_group, paper_kinds from public.participants order by code`);
ok(parts.map((p) => p.code).join() === 'P01,P02', 'codes P01, P02');
ok(parts[0].order_group === 'AB' && parts[1].order_group === 'BA', 'orders alternate');
ok(parts[0].paper_kinds.length === 1, 'unknown paper kinds dropped');
const adminUser = (await rows(`insert into auth.users (email) values ('me@uni.test') returning id`))[0].id;
await db.query(`insert into public.admins values ($1)`, [adminUser]);
ok((await signup({})).raw_user_meta_data && (await rows(`select count(*)::int n from public.participants`))[0].n === 2, 'non-study sign-ups untouched');
ok(await as('anon', null, () => rows(`select public.login_email('p01') as e`)).then((r) => r[0].e.endsWith('@participants.test')), 'login ID resolves to sign-in address (case-insensitive)');
ok(await as('anon', null, () => fails(`select * from public.participants`, [], /permission denied/)), 'anon cannot read participants');
ok(await as('anon', null, () => fails(`select * from public.study_settings`, [], /permission denied/)), 'anon cannot read the study code');

// ---------- admin setup
await as('authenticated', adminUser, async () => {
  await db.query(`insert into public.papers (id, title, source, n_blocks) values ('alpha', 'Alpha', 'arxiv', 10), ('beta', 'Beta', 'pdf', 8)`);
  await db.query(`insert into public.assignments (participant_id, paper_id, condition) values ($1, 'alpha', 'B'), ($1, 'beta', 'A'), ($2, 'alpha', 'A')`, [u1.id, u2.id]);
  await db.query(`insert into storage.objects (bucket_id, name) values ('papers', 'alpha/paper.json'), ('papers', 'beta/paper.json'), ('papers', 'beta/assets/f.png')`);
  await db.query(`insert into public.participant_notes values ($1, 'seemed tired')`, [u1.id]);
  await db.query(`select public.admin_counterbalance()`);
});
const pos = await rows(`select paper_id, position from public.assignments where participant_id = $1 order by position`, [u1.id]);
ok(pos.map((p) => p.paper_id).join() === 'beta,alpha', 'counterbalance: P01 (AB) gets condition A first');
ok(await as('authenticated', u1.id, () => fails(`insert into public.papers (id, title, source, n_blocks) values ('x','x','x',1)`, [], /row-level security/)), 'participant cannot add papers');

// ---------- participant view
await as('authenticated', u1.id, async () => {
  ok((await rows(`select code from public.participants`)).map((r) => r.code).join() === 'P01', 'participant sees only own profile');
  ok((await rows(`select * from public.assignments`)).length === 0, 'participant cannot read assignments (condition hidden)');
  ok((await rows(`select * from public.participant_notes`)).length === 0, 'participant cannot read researcher notes');
  const mine = await rows(`select * from public.my_papers()`);
  ok(mine.length === 2 && !('condition' in mine[0]), 'my_papers lists two papers without condition');
  ok((await rows(`select id from public.papers order by id`)).length === 2, 'participant sees assigned papers');
  ok((await rows(`select name from storage.objects order by name`)).length === 3, 'participant reads files of assigned papers');
  ok(await fails(`select public.start_session('gamma', '{}')`, [], /not assigned/), 'cannot start a session on an unassigned paper');
  await db.query(`select public.set_familiarity('alpha', 2, 4)`);
  ok(await fails(`select public.set_familiarity('alpha', 9, 4)`, [], /1-5/), 'familiarity range checked');
  ok((await rows(`update public.participants set phase = 'done' returning code`)).length === 0, 'participant cannot change own phase');
});
await as('authenticated', u2.id, async () => {
  ok((await rows(`select name from storage.objects`)).map((r) => r.name).join() === 'alpha/paper.json', 'P02 reads only alpha files');
  ok((await rows(`select id from public.papers`)).map((r) => r.id).join() === 'alpha', 'P02 sees only alpha');
});

// ---------- sessions and events
const sid = await as('authenticated', u1.id, async () => (await rows(`select public.start_session('alpha', '{"w":1}') as s`))[0].s.session_id);
const sid2 = await as('authenticated', u2.id, async () => (await rows(`select public.start_session('alpha', '{}') as s`))[0].s.session_id);
await as('authenticated', u1.id, async () => {
  await db.query(`insert into public.events (session_id, seq, t_client, type, block_id, data, paper_id, phase)
                  values ($1, 1, 1000, 'session_start', null, '{}', 'beta', 'annotation'),
                         ($1, 2, 1500, 'focus', 'b0007', '{"index": 6}', null, null)`, [sid]);
  await db.query(`insert into public.events (session_id, seq, t_client, type) values ($1, 2, 1500, 'focus') on conflict (session_id, seq) do nothing`, [sid]);
  const ev = await rows(`select seq, paper_id, phase from public.events order by seq`);
  ok(ev.length === 2, 'duplicate (session, seq) ignored');
  ok(ev.every((e) => e.paper_id === 'alpha' && e.phase === 'reading'), 'paper and phase come from the session, not the browser');
  ok(await fails(`insert into public.events (session_id, seq, t_client, type) values ($1, 3, 1, 'focus')`, [sid2], /unknown session/), 'cannot log into another participant\'s session');
  ok(await fails(`insert into public.events (participant_id, session_id, seq, t_client, type) values ($1, $2, 3, 1, 'focus')`, [u2.id, sid2], /row-level security|unknown session/), 'cannot log as another participant');
  ok(await fails(`insert into public.events (session_id, seq, t_client, type) values ($1, 4, 1, 'keylogger')`, [sid], /check constraint/), 'unknown event types rejected');
  ok(await fails(`insert into public.events (session_id, seq, t_client, type, data) values ($1, 5, 1, 'scroll', $2)`, [sid, { big: 'x'.repeat(9000) }], /check constraint/), 'oversized event data rejected');
  const mine = await rows(`select last_block, last_index, status from public.my_papers() where paper_id = 'alpha'`);
  ok(mine[0].last_block === 'b0007' && mine[0].last_index === 6 && mine[0].status === 'reading', 'focus event records resume position');
  await db.query(`insert into public.events (session_id, seq, t_client, type, data) values ($1, 6, 2000, 'session_end', '{"reason":"pagehide"}')`, [sid]);
  ok((await rows(`select end_reason from public.reading_sessions where id = $1`, [sid]))[0].end_reason === 'pagehide', 'session_end closes the session');
});
await as('authenticated', u2.id, async () => {
  ok((await rows(`select * from public.events`)).length === 0, 'P02 cannot read P01 events');
});

// ---------- annotations
await as('authenticated', u1.id, async () => {
  const a = (await rows(`insert into public.annotations (paper_id, block_id, kind, start_offset, end_offset, quote, label_id)
                         values ('alpha', 'b0003', 'text', 4, 20, 'some words', 1) returning id, phase`))[0];
  ok(a.phase === 'reading', 'annotation phase set by the database');
  ok(await fails(`insert into public.annotations (paper_id, block_id, kind) values ('alpha', 'b0003', 'block')`, [], /check constraint/), 'a mark needs a label or own words');
  ok(await fails(`insert into public.annotations (paper_id, block_id, kind, custom_label) values ('gamma', 'b1', 'block', 'x')`, [], /not assigned|foreign key/), 'cannot mark an unassigned paper');
  await db.query(`update public.annotations set block_id = 'b9999', custom_label = 'my words', note = 'n' where id = $1`, [a.id]);
  const after = (await rows(`select block_id, custom_label from public.annotations where id = $1`, [a.id]))[0];
  ok(after.block_id === 'b0003' && after.custom_label === 'my words', 'participant can relabel but not move a mark');
  ok(await fails(`insert into public.annotation_codes values ($1, '["x"]', '')`, [a.id], /row-level security/), 'participant cannot write researcher codes');
  globalThis.markId = a.id;
});
await as('authenticated', u2.id, async () => {
  ok((await rows(`update public.annotations set note = 'hack' returning id`)).length === 0, 'P02 cannot edit P01 marks');
});

// ---------- sign-ins
await as('authenticated', u1.id, async () => {
  await db.query(`insert into public.visits (kind, client) values ('sign_in', 'test browser')`);
  ok(await fails(`insert into public.visits (participant_id, kind) values ($1, 'sign_in')`, [u2.id], /row-level security/), 'cannot record a sign-in for someone else');
  ok(await fails(`insert into public.visits (kind, at) values ('sign_in', now() - interval '1 day')`, [], /row-level security/), 'cannot back-date a sign-in');
  ok(await fails(`insert into public.visits (kind) values ('hacked')`, [], /check constraint/), 'unknown visit kinds rejected');
});
await as('authenticated', u2.id, async () => {
  ok((await rows(`select * from public.visits`)).length === 0, 'P02 cannot see P01 sign-ins');
});
await as('authenticated', adminUser, async () => {
  ok((await rows(`select kind from public.visits`)).map((r) => r.kind).join() === 'sign_in', 'admin sees sign-ins');
});

// ---------- admin powers
await as('authenticated', adminUser, async () => {
  ok((await rows(`select * from public.events`)).length === 3, 'admin reads all events');
  ok((await rows(`select value from public.study_settings`))[0].value === 'garden-42', 'admin reads the study code');
  await db.query(`insert into public.annotation_codes values ($1, '["terminology"]', 'ask about it')`, [globalThis.markId]);
  await db.query(`update public.participants set phase = 'annotation' where code = 'P01'`);
  await db.query(`select public.admin_reset_password($1, 'a-new-password')`, [u1.id]);
  ok(await fails(`select public.admin_reset_password($1, 'short')`, [u1.id], /too short/), 'reset password length checked');
  ok(await fails(`select public.admin_delete_participant($1)`, [adminUser], /not a participant/), 'admin delete refuses non-participants');
});
ok((await rows(`select encrypted_password from auth.users where id = $1`, [u1.id]))[0].encrypted_password === 'bcrypt:a-new-password', 'password reset writes a bcrypt hash');
ok(await as('authenticated', u1.id, () => fails(`select public.admin_reset_password($1, 'a-new-password')`, [u2.id], /admins only/)), 'participants cannot reset passwords');
ok(await as('authenticated', u1.id, () => fails(`select public.admin_counterbalance()`, [], /admins only/)), 'participants cannot counterbalance');
ok(await as('authenticated', u1.id, () => rows(`select phase from public.participants`)).then((r) => r[0].phase === 'annotation'), 'participant sees phase change');
await as('authenticated', adminUser, () => db.query(`select public.admin_delete_participant($1)`, [u2.id]));
ok((await rows(`select count(*)::int n from public.events where participant_id = $1`, [u2.id]))[0].n === 0 &&
   (await rows(`select count(*)::int n from public.reading_sessions where participant_id = $1`, [u2.id]))[0].n === 0, 'deleting a participant removes their data');
// ---------- optional phone alerts (pg_net stood in by a table that records calls)
await db.exec(`create schema net; create table net.calls (url text, body jsonb);
  create function net.http_post(url text, body jsonb) returns bigint language sql as
  $$ insert into net.calls values (url, body); select 1::bigint $$;`);
await db.exec(readFileSync(new URL('../../supabase/phone_alerts.sql', import.meta.url), 'utf8').replace(/create extension if not exists pg_net;/, ''));
const alertSid = await as('authenticated', u1.id, async () => (await rows(`select public.start_session('alpha', '{}') as s`))[0].s.session_id);
const logAs = (seq, type) => as('authenticated', u1.id, () => db.query(`insert into public.events (session_id, seq, t_client, type) values ($1, $2, 1, $3)`, [alertSid, seq, type]));
await logAs(1, 'session_start');
ok((await rows(`select count(*)::int n from net.calls`))[0].n === 0, 'no alerts while no topic is set');
await db.query(`update public.study_settings set value = 'secret-topic' where key = 'ntfy_topic'`);
await logAs(2, 'session_start'); await logAs(3, 'focus'); await logAs(4, 'paper_finish');
const calls = await rows(`select url, body from net.calls`);
ok(calls.length === 2 && calls[0].body.message === 'P01 started reading' && calls[1].body.message === 'P01 finished a paper', 'alerts sent for start and finish only: ' + JSON.stringify(calls.map((c) => c.body.message)));
ok(calls[0].url === 'https://ntfy.sh' && calls[0].body.topic === 'secret-topic', 'alert goes to the configured topic');
ok(!JSON.stringify(calls).includes('Ann'), 'alerts carry no names');
await db.query(`update public.participants set alarm = false where code = 'P01'`);
await logAs(5, 'session_end');
ok((await rows(`select count(*)::int n from net.calls`))[0].n === 2, 'the participant bell turns phone alerts off');
await db.exec(`drop function net.http_post(text, jsonb)`);
await db.query(`update public.participants set alarm = true where code = 'P01'`);
await logAs(6, 'session_start');
ok((await rows(`select count(*)::int n from public.events where session_id = $1`, [alertSid]))[0].n === 6, 'a failing alert never blocks the event');

const pub = await rows(`select tablename from pg_publication_tables where pubname = 'supabase_realtime' order by 1`);
ok(pub.map((r) => r.tablename).join() === 'annotations,assignments,events,participants,visits', 'realtime publishes the live tables');

console.log(`${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
