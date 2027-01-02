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
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as
  $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
create function extensions.crypt(text, text) returns text language sql as $$ select 'bcrypt:' || $1 $$;
create function extensions.gen_salt(text) returns text language sql as $$ select 'salt' $$;
create function extensions.gen_random_bytes(int) returns bytea language sql volatile as
  $$ select decode(md5(random()::text) || md5(random()::text), 'hex') $$;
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
// the newest update, as run on its own in Supabase, applies cleanly to the full schema
await db.exec(readFileSync(new URL('../../supabase/update_screen_view.sql', import.meta.url), 'utf8'));
ok(true, 'update_screen_view.sql runs on the full schema');
const easeSql = readFileSync(new URL('../../supabase/update_reading_ease.sql', import.meta.url), 'utf8');
await db.exec(easeSql);
ok(true, 'update_reading_ease.sql runs on the full schema');
await db.exec(readFileSync(new URL('../../supabase/update_own_words.sql', import.meta.url), 'utf8'));
ok(true, 'update_own_words.sql runs on the full schema');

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

// ---------- invites
const invite = await as('authenticated', adminUser, async () => (await rows(`select public.admin_create_invite('for Cy') as r`))[0].r);
ok(/^[A-Z2-9]{8}$/.test(invite.code) && invite.participant_code === 'P03', 'admin invite reserves the next ID: ' + JSON.stringify(invite));
const invite2 = await as('authenticated', adminUser, async () => (await rows(`select public.admin_create_invite('') as r`))[0].r);
ok(invite2.participant_code === 'P04' && invite2.code !== invite.code, 'a second invite reserves the ID after it');
ok(await as('authenticated', u1.id, () => fails(`select public.admin_create_invite('x')`, [], /admins only/)), 'participants cannot make invites');
ok(await as('anon', null, () => fails(`select * from public.invites`, [], /permission denied/)), 'anon cannot list invites');
ok(await as('authenticated', u1.id, () => rows(`select * from public.invites`)).then((r) => r.length === 0), 'participants cannot list invites');
ok(await as('anon', null, () => rows(`select public.check_enroll_code($1) as o`, [invite.code.toLowerCase() + ' '])).then((r) => r[0].o), 'invite code accepted by check (any case, spaces trimmed)');
const u3 = await signup(answers({ enroll_code: invite2.code.toLowerCase(), name: 'Cy Example' }));
ok(u3.raw_user_meta_data.code === 'P04', 'sign-up with an invite gets the reserved ID: ' + JSON.stringify(u3.raw_user_meta_data));
ok((await rows(`select used_by from public.invites where code = $1`, [invite2.code]))[0].used_by === u3.id, 'invite marked as used');
// the password the researcher made is kept with the invite, for admins only
await as('authenticated', adminUser, () => rows(`update public.invites set password = 'kept-pass-1' where code = $1`, [invite2.code]));
ok(await as('authenticated', adminUser, () => rows(`select password from public.invites where participant_code = 'P04'`)).then((r) => r[0]?.password === 'kept-pass-1'), 'admin can keep and read a participant password');
ok(await as('authenticated', u3.id, () => rows(`select password from public.invites`)).then((r) => r.length === 0), 'a participant cannot read any password, not even their own');
ok(await as('anon', null, () => fails(`select password from public.invites`, [], /permission denied/)), 'anon cannot read passwords');
ok(await as('authenticated', u3.id, () => rows(`update public.invites set password = 'x' returning code`)).then((r) => r.length === 0), 'a participant cannot change a password');
ok(await fails(`insert into auth.users (email, raw_user_meta_data) values ('y@p.test', $1)`, [answers({ enroll_code: invite2.code })], /wrong study code/), 'a used invite cannot be used again');
ok(await as('anon', null, () => rows(`select public.check_enroll_code($1) as o`, [invite2.code])).then((r) => !r[0].o), 'a used invite fails the check');
const u4 = await signup(answers({ name: 'Di Example' }));
ok(u4.raw_user_meta_data.code === 'P05', 'the shared study code skips reserved IDs: ' + u4.raw_user_meta_data.code);

// ---------- researcher-made logins (questionnaire at first sign-in)
const inv3 = await as('authenticated', adminUser, async () => (await rows(`select public.admin_create_invite('made by researcher') as r`))[0].r);
const u5 = await signup({ study_role: 'participant', enroll_code: inv3.code, answers_later: 'true' });
ok(u5.raw_user_meta_data.code === inv3.participant_code && inv3.participant_code === 'P06', 'researcher-made login gets the reserved ID without answers: ' + inv3.participant_code);
ok((await rows(`select questionnaire_done from public.participants where user_id = $1`, [u5.id]))[0].questionnaire_done === false, 'it is marked as questionnaire not done');
ok(await fails(`insert into auth.users (email, raw_user_meta_data) values ('z@p.test', $1)`, [{ study_role: 'participant', enroll_code: 'garden-42', answers_later: 'true' }], /invite code not valid/), 'skipping the questionnaire needs a researcher invite, not the shared code');
ok((await rows(`select questionnaire_done from public.participants where user_id = $1`, [u1.id]))[0].questionnaire_done === true, 'self-registered participants count as done');
await as('authenticated', u5.id, async () => {
  ok(await fails(`select public.submit_questionnaire($1)`, [{ name: 'Ed' }], /gender missing/), 'questionnaire answers are checked');
  await db.query(`select public.submit_questionnaire($1)`, [answers({ name: 'Ed Example' })]);
  ok(await fails(`select public.submit_questionnaire($1)`, [answers({ name: 'Again' })], /already done/), 'the questionnaire is answered once');
});
const ed = (await rows(`select name, role, questionnaire_done, paper_kinds from public.participants where user_id = $1`, [u5.id]))[0];
ok(ed.name === 'Ed Example' && ed.role === 'PhD scholar' && ed.questionnaire_done && ed.paper_kinds.length === 1, 'answers saved at first sign-in: ' + JSON.stringify(ed));
ok(await as('anon', null, () => fails(`select public.submit_questionnaire($1)`, [answers()], /permission denied/)), 'anon cannot submit answers');

// ---------- admin setup
await as('authenticated', adminUser, async () => {
  await db.query(`insert into public.papers (id, title, source, n_blocks) values ('alpha', 'Alpha', 'arxiv', 10), ('beta', 'Beta', 'pdf', 8)`);
  await db.query(`insert into public.assignments (participant_id, paper_id, condition) values ($1, 'alpha', 'B'), ($1, 'beta', 'A'), ($2, 'alpha', 'A')`, [u1.id, u2.id]);
  await db.query(`insert into storage.objects (bucket_id, name) values ('papers', 'alpha/paper.json'), ('papers', 'beta/paper.json'), ('papers', 'beta/assets/f.png')`);
  await db.query(`insert into public.participant_notes values ($1, 'seemed tired')`, [u1.id]);
  await db.query(`insert into public.study_settings (key, value) values ('record:' || $1, '{"name":"Person One"}')`, [u1.id]);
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
  ok((await rows(`select * from public.study_settings`)).length === 0, 'participant cannot read the name on record');
  const mine = await rows(`select * from public.my_papers()`);
  ok(mine.length === 2 && !('condition' in mine[0]), 'my_papers lists two papers without condition');
  ok(mine.find((m) => m.paper_id === 'beta').reading_as === 'author' && mine.find((m) => m.paper_id === 'alpha').reading_as === 'reviewer',
    'my_papers says how to read each paper: as its author (picked, A) or as a reviewer (given, B)');
  ok(await fails(`insert into public.annotations (paper_id, block_id, kind, custom_label) values ('alpha', 'b1', 'block', 'x')`, [], /while reading or marking/), 'no marks before the paper is opened');
  ok((await rows(`select id from public.papers order by id`)).length === 2, 'participant sees assigned papers');
  ok((await rows(`select name from storage.objects order by name`)).length === 3, 'participant reads files of assigned papers');
  ok(await fails(`select public.start_session('gamma', '{}')`, [], /not assigned/), 'cannot start a session on an unassigned paper');
  await db.query(`select public.set_familiarity('alpha', 2, 4)`);
  ok(await fails(`select public.set_familiarity('alpha', 9, 4)`, [], /1-5/), 'familiarity range checked');
  await db.query(`select public.set_layout('two')`);
  ok((await rows(`select layout from public.participants`))[0].layout === 'two', 'participant saves their layout');
  ok(await fails(`select public.set_layout('three')`, [], /one or two/), 'only one or two columns');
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
  await db.query(`insert into public.events (session_id, seq, t_client, type, block_id, data) values ($1, 7, 1800, 'page', 'b0009', '{"page": 4, "n_pages": 12, "from": 3, "method": "key"}')`, [sid]);
  const pg = await rows(`select last_block, last_page, n_pages from public.my_papers() where paper_id = 'alpha'`);
  ok(pg[0].last_block === 'b0009' && pg[0].last_page === 4 && pg[0].n_pages === 12, 'page event records the page to resume on');
  // what is on screen: with no card (two columns) the passage at the top of the screen is where reading resumes; with a card it is not
  await db.query(`insert into public.events (session_id, seq, t_client, type, block_id, data) values ($1, 90, 1850, 'view', 'b0011', '{"y": 0.2, "h": 0.05, "units": [["b0011", 1, 0.3]], "focus": null}')`, [sid]);
  ok((await rows(`select last_block from public.my_papers() where paper_id = 'alpha'`))[0].last_block === 'b0011', 'a view event with no card records where reading resumes');
  await db.query(`insert into public.events (session_id, seq, t_client, type, block_id, data) values ($1, 91, 1860, 'view', 'b0012', '{"y": 0.3, "h": 0.05, "units": [], "focus": "b0011"}')`, [sid]);
  ok((await rows(`select last_block from public.my_papers() where paper_id = 'alpha'`))[0].last_block === 'b0011', 'a view event while a card is shown leaves the resume position to the card');
  const rm = (await rows(`insert into public.annotations (paper_id, block_id, kind, custom_label, phase) values ('alpha', 'b1', 'block', 'x', 'annotation') returning id, phase`))[0];
  ok(rm.phase === 'reading', 'a mark made while reading is kept, with phase reading');
  await db.query(`update public.annotations set deleted_at = now() where id = $1`, [rm.id]);
  await db.query(`insert into public.events (session_id, seq, t_client, type, block_id, data) values ($1, 8, 1900, 'page', 'b0099', '{"page": 12, "n_pages": 12, "from": 11, "method": "key"}')`, [sid]);
  ok((await rows(`select reached_end from public.my_papers() where paper_id = 'alpha'`))[0].reached_end === true, 'the last page records that the end was reached');
  await db.query(`insert into public.events (session_id, seq, t_client, type, block_id, data) values ($1, 9, 1950, 'section_jump', 'b0050', '{"to_section": "S3", "dir": "forward"}')`, [sid]);
  ok((await rows(`select count(*)::int n from public.events where type = 'section_jump'`))[0].n === 1, 'a jump from the list of sections is logged');
  await db.query(`insert into public.events (session_id, seq, t_client, type, data) values ($1, 6, 2000, 'session_end', '{"reason":"pagehide"}')`, [sid]);
  ok((await rows(`select end_reason from public.reading_sessions where id = $1`, [sid]))[0].end_reason === 'pagehide', 'session_end closes the session');
  await db.query(`select public.finish_reading('alpha')`);
  ok((await rows(`select status from public.my_papers() where paper_id = 'alpha'`))[0].status === 'marking', 'finishing reading moves the paper to marking');
  await db.query(`select public.finish_reading('alpha')`);   // twice is harmless
});
// a marking sitting: only its opening and closing are kept
const sidM = await as('authenticated', u1.id, async () => (await rows(`select public.start_session('alpha', '{}') as s`))[0].s);
ok(sidM.phase === 'annotation', 'a sitting on a paper being marked is a marking sitting');
await as('authenticated', u1.id, async () => {
  await db.query(`insert into public.events (session_id, seq, t_client, type, block_id, data) values ($1, 1, 3000, 'session_start', null, '{}'), ($1, 2, 3100, 'focus', 'b0002', '{}'), ($1, 3, 3200, 'scroll', null, '{}')`, [sidM.session_id]);
  ok((await rows(`select type from public.events where session_id = $1`, [sidM.session_id])).map((r) => r.type).join() === 'session_start', 'nothing is logged while marking except the sitting itself');
});
await as('authenticated', u2.id, async () => {
  ok((await rows(`select * from public.events`)).length === 0, 'P02 cannot read P01 events');
});

// ---------- annotations
await as('authenticated', u1.id, async () => {
  const a = (await rows(`insert into public.annotations (paper_id, block_id, kind, start_offset, end_offset, quote, label_id)
                         values ('alpha', 'b0003', 'text', 4, 20, 'some words', 1) returning id, phase`))[0];
  ok(a.phase === 'annotation', 'annotation phase set by the database');
  const n = (await rows(`insert into public.annotations (paper_id, block_id, kind, note) values ('alpha', 'b0004', 'note', 'lost here') returning kind`))[0];
  ok(n.kind === 'note', 'a sticky note needs no label');
  ok(await fails(`insert into public.annotations (paper_id, block_id, kind, note) values ('alpha', 'b0004', 'note', '  ')`, [], /check constraint/), 'a sticky note needs words');
  ok(await fails(`insert into public.annotations (paper_id, block_id, kind) values ('alpha', 'b0003', 'block')`, [], /check constraint/), 'a mark needs a label or own words');
  ok(await fails(`insert into public.annotations (paper_id, block_id, kind, custom_label) values ('gamma', 'b1', 'block', 'x')`, [], /not assigned|foreign key/), 'cannot mark an unassigned paper');
  await db.query(`update public.annotations set block_id = 'b9999', custom_label = 'my words', note = 'n' where id = $1`, [a.id]);
  const after = (await rows(`select block_id, custom_label from public.annotations where id = $1`, [a.id]))[0];
  await db.query(`update public.annotations set custom_label = $2 where id = $1`, [a.id, 'x'.repeat(5000)]);
  ok((await rows(`select char_length(custom_label) as n from public.annotations where id = $1`, [a.id]))[0].n === 5000, 'own words of any length are kept');
  await db.query(`update public.annotations set custom_label = 'my words' where id = $1`, [a.id]);
  ok(after.block_id === 'b0003' && after.custom_label === 'my words', 'participant can relabel but not move a mark');
  ok(await fails(`insert into public.annotation_codes values ($1, '["x"]', '')`, [a.id], /row-level security/), 'participant cannot write researcher codes');
  globalThis.markId = a.id;
});
await as('authenticated', u2.id, async () => {
  ok((await rows(`update public.annotations set note = 'hack' returning id`)).length === 0, 'P02 cannot edit P01 marks');
});

// ---------- screenshots
await as('authenticated', u1.id, async () => {
  const mid = sidM.session_id;
  await db.query(`insert into storage.objects (bucket_id, name) values ('screens', $1)`, [`${u1.id}/${mid}/1.jpg`]);
  ok(await fails(`insert into storage.objects (bucket_id, name) values ('screens', $1)`, [`${u2.id}/${sid2}/1.jpg`], /row-level security/), 'cannot upload into another participant\'s screenshot folder');
  ok(await fails(`insert into public.screenshots (session_id, t_client, trigger, path) values ($1, 1, 'random', $2)`, [sid, `${u1.id}/${sid}/9.jpg`], /only while marking/), 'no screenshots while reading');
  const r = await db.query(`insert into public.screenshots (session_id, t_client, trigger, block_id, path, paper_id, phase) values ($1, 1700, 'ref_click', 'b0007', $2, 'beta', 'x')`, [mid, `${u1.id}/${mid}/1.jpg`]);
  ok(r.affectedRows === 1, 'participant records own screenshot (without reading it back)');
  ok(await fails(`insert into public.screenshots (session_id, t_client, trigger, path) values ($1, 1, 'random', $2)`, [mid, `${u2.id}/${mid}/2.jpg`], /path must be/), 'screenshot path must be in own folder');
  ok(await fails(`insert into public.screenshots (session_id, t_client, trigger, path) values ($1, 1, 'random', $2)`, [sid2, `${u1.id}/${sid2}/2.jpg`], /unknown session/), 'cannot record a screenshot for another session');
  ok(await fails(`insert into public.screenshots (session_id, t_client, trigger, path) values ($1, 1, 'keystrokes', $2)`, [mid, `${u1.id}/${mid}/3.jpg`], /check constraint/), 'unknown screenshot triggers rejected');
  ok((await rows(`select * from public.screenshots`)).length === 0, 'participants cannot list screenshots');
  ok((await rows(`select name from storage.objects where bucket_id = 'screens'`)).length === 0, 'participants cannot download screenshots');
});
await as('authenticated', adminUser, async () => {
  const s = await rows(`select paper_id, phase, trigger from public.screenshots`);
  ok(s.length === 1 && s[0].paper_id === 'alpha' && s[0].phase === 'annotation', 'screenshot paper and phase come from the session');
  ok((await rows(`select name from storage.objects where bucket_id = 'screens'`)).length === 1, 'admin can read screenshot files');
});

// ---------- recordings
await as('authenticated', u1.id, async () => {
  const mid = sidM.session_id;
  await db.query(`insert into storage.objects (bucket_id, name) values ('recordings', $1)`, [`${u1.id}/${mid}/1.json.gz`]);
  ok(await fails(`insert into public.recordings (session_id, k, t_start, t_end, path) values ($1, 1, 1, 2, $2)`, [sid, `${u1.id}/${sid}/1.json.gz`], /only while marking/), 'no recordings while reading');
  ok(await fails(`insert into storage.objects (bucket_id, name) values ('recordings', $1)`, [`${u2.id}/${sid2}/1.json.gz`], /row-level security/), 'cannot upload into another participant\'s recording folder');
  const r = await db.query(`insert into public.recordings (session_id, k, t_start, t_end, n_events, bytes, path) values ($1, 1, 1000, 51000, 300, 9000, $2)`, [mid, `${u1.id}/${mid}/1.json.gz`]);
  ok(r.affectedRows === 1, 'participant records own recording');
  ok(await fails(`insert into public.recordings (session_id, k, t_start, t_end, path) values ($1, 2, 1, 2, $2)`, [mid, `${u2.id}/${mid}/2.json.gz`], /path must be/), 'recording path must be in own folder');
  ok(await fails(`insert into public.recordings (session_id, k, t_start, t_end, path) values ($1, 2, 1, 2, $2)`, [sid2, `${u1.id}/${sid2}/2.json.gz`], /unknown session/), 'cannot record for another session');
  ok((await rows(`select * from public.recordings`)).length === 0, 'participants cannot list recordings');
  ok((await rows(`select name from storage.objects where bucket_id = 'recordings'`)).length === 0, 'participants cannot download recordings');
});
await as('authenticated', adminUser, async () => {
  const r = await rows(`select paper_id, phase from public.recordings`);
  ok(r.length === 1 && r[0].paper_id === 'alpha', 'recording paper comes from the session');
  ok((await rows(`select name from storage.objects where bucket_id = 'recordings'`)).length === 1, 'admin can read recording files');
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
  ok((await rows(`select * from public.events`)).length === 9, 'admin reads all events');
  ok((await rows(`select value from public.study_settings where key = 'enroll_code'`))[0].value === 'garden-42', 'admin reads the study code');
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
// ---------- finishing marking
await as('authenticated', u1.id, async () => {
  ok(await fails(`select public.finish_marking('beta')`, [], /not being marked/), 'only a paper being marked can be finished');
  // the reading ease statements, asked before the paper is closed
  ok((await rows(`select ease_done from public.my_papers() where paper_id = 'alpha'`))[0].ease_done === false, 'my_papers says the paper is not rated yet');
  ok(await fails(`select public.set_reading_ease('alpha', 8, 1, 1, 1)`, [], /1-7/), 'reading ease range checked');
  ok(await fails(`select public.set_reading_ease('alpha', null, 1, 1, 1)`, [], /1-7/), 'every reading ease answer is needed');
  ok(await fails(`select public.set_reading_ease('beta', 1, 1, 1, 1)`, [], /not been read/), 'a paper not read yet cannot be rated');
  ok(await fails(`select public.set_reading_ease('nothing', 1, 1, 1, 1)`, [], /not assigned/), 'only an assigned paper can be rated');
  await db.query(`select public.set_reading_ease('alpha', 2, 3, 4, 5)`);
  await db.query(`select public.set_reading_ease('alpha', 7, 6, 5, 1)`);
  await db.query(`select public.finish_marking('alpha')`);
  ok((await rows(`select ease_done from public.my_papers() where paper_id = 'alpha'`))[0].ease_done === true, 'my_papers says the paper is rated');
  ok(await fails(`select public.set_reading_ease('alpha', 1, 1, 1, 1)`, [], /already rated/), 'the answers of a finished paper stay as given');
  ok((await rows(`select * from public.assignments`)).length === 0, 'participants cannot read the stored answers');
  ok((await rows(`select status from public.my_papers() where paper_id = 'alpha'`))[0].status === 'finished', 'finishing marking finishes the paper');
  ok(await fails(`select public.start_session('alpha', '{}')`, [], /finished/), 'a finished paper does not open again for reading or marking');
  // ...but its marks can be seen, and not changed
  const mine = () => rows(`select * from public.annotations where paper_id = 'alpha' order by id`);
  const seen = JSON.stringify(await mine());
  ok((await mine()).length > 0 && (await rows(`select id from public.papers where id = 'alpha'`)).length === 1, 'the paper and its marks can still be read once finished');
  ok(await fails(`update public.annotations set note = 'later' where id = $1`, [markId], /no longer be changed/), 'a mark of a finished paper cannot be edited');
  ok(await fails(`update public.annotations set deleted_at = now() where id = $1`, [markId], /no longer be changed/), 'nor deleted');
  ok(await fails(`insert into public.annotations (paper_id, block_id, kind, custom_label) values ('alpha', 'b1', 'block', 'x')`, [], /while reading or marking/), 'nor can one be added');
  ok((await rows(`delete from public.annotations where id = $1 returning id`, [markId])).length === 0 && JSON.stringify(await mine()) === seen, 'every mark is as it was');
});
await as('authenticated', u2.id, async () => {
  ok((await rows(`select * from public.annotations where participant_id = $1`, [u1.id])).length === 0, 'nobody else sees them');
});
{
  const setStep = (st) => as('authenticated', adminUser, () => db.query(`update public.assignments set status = $1 where participant_id = $2 and paper_id = 'alpha'`, [st, u1.id]));
  const note = (await rows(`select note from public.annotations where id = $1`, [markId]))[0].note;
  await setStep('marking');
  await as('authenticated', u1.id, () => db.query(`update public.annotations set note = $2 where id = $1`, [markId, note]));
  await setStep('finished');
  ok(await as('authenticated', u1.id, () => fails(`update public.annotations set note = 'later' where id = $1`, [markId], /no longer be changed/)), 'set back to marking they can be edited; finished again they cannot');
}
ok(await as('anon', null, () => fails(`select public.set_reading_ease('alpha', 1, 1, 1, 1)`, [], /permission denied/)), 'anon cannot rate a paper');
{
  // the update on a database already in use: every stored value stays; a paper finished before it can still be rated
  const kept = async () => JSON.stringify([await rows(`select * from public.assignments order by id`), await rows(`select * from public.events order by id`), await rows(`select * from public.annotations order by id`)]);
  const before = await kept();
  await db.exec(easeSql);
  ok(await kept() === before, 'running update_reading_ease.sql again changes no assignment, event or mark');
  const [a] = await rows(`select ease_figure_there f, ease_part_clear p, ease_kept_place k, ease_effort e, ease_at at from public.assignments where paper_id = 'alpha' and participant_id = $1`, [u1.id]);
  ok(a.f === 7 && a.p === 6 && a.k === 5 && a.e === 1 && a.at, 'each answer is stored under its own statement (the last ones sent before finishing)');
  await db.query(`update public.assignments set ease_figure_there = null, ease_part_clear = null, ease_kept_place = null, ease_effort = null, ease_at = null where paper_id = 'alpha'`);
  await as('authenticated', u1.id, () => db.query(`select public.set_reading_ease('alpha', 4, 4, 4, 4)`));
  ok((await rows(`select ease_effort e from public.assignments where paper_id = 'alpha' and participant_id = $1`, [u1.id]))[0].e === 4, 'a paper finished without answers can still be rated');
}
// ---------- optional phone alerts (pg_net stood in by a table that records calls)
await db.exec(`create schema net; create table net.calls (url text, body jsonb);
  create function net.http_post(url text, body jsonb) returns bigint language sql as
  $$ insert into net.calls values (url, body); select 1::bigint $$;`);
await db.exec(readFileSync(new URL('../../supabase/phone_alerts.sql', import.meta.url), 'utf8').replace(/create extension if not exists pg_net;/, ''));
const alertSid = await as('authenticated', u1.id, async () => (await rows(`select public.start_session('beta', '{}') as s`))[0].s.session_id);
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

// ---------- optional email when a participant finishes their last paper (Vault and pg_net stood in)
{
  await db.exec(`create schema vault; create table vault.decrypted_secrets (name text, decrypted_secret text);
    create table net.mails (url text, body jsonb, headers jsonb);
    create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language sql as
    $$ insert into net.mails values (url, body, headers); select 1::bigint $$;`);
  const mailSql = readFileSync(new URL('../../supabase/finish_email.sql', import.meta.url), 'utf8').replace(/^create extension .*$/gm, '');
  await db.exec(mailSql); await db.exec(mailSql);
  const mails = () => rows(`select * from net.mails`);
  const step = (st, paper = 'beta') => db.query(`update public.assignments set status = $1 where participant_id = $2 and paper_id = $3`, [st, u1.id, paper]);
  const finish = () => as('authenticated', u1.id, () => db.query(`select public.finish_marking('beta')`));
  await step('marking'); await finish();
  ok((await mails()).length === 0, 'no email while the key and address are missing');
  ok(/not sent/.test((await rows(`select public.email_researcher('a', 'b') r`))[0].r), 'trying it out says what is missing');
  await db.exec(`insert into vault.decrypted_secrets values ('resend_key', ' test-key '), ('notify_email', 'me@example.test')`);
  await step('marking', 'alpha'); await step('marking'); await finish();
  ok((await mails()).length === 0, 'no email while another paper is left');
  await step('marking'); await step('finished', 'alpha');
  await as('authenticated', adminUser, () => step('finished'));
  ok((await mails()).length === 0, 'no email when the researcher sets the step by hand');
  await step('marking'); await finish();
  const [m, ...more] = await mails();
  ok(m && !more.length && m.url === 'https://api.resend.com/emails' && m.headers.Authorization === 'Bearer test-key' && m.body.to[0] === 'me@example.test' && m.body.subject === 'P01 has finished the study' && /all 2 papers/.test(m.body.text), 'one email when the last paper is finished: ' + JSON.stringify(m?.body));
  ok(!JSON.stringify(m.body).includes('Ann'), 'the email carries no name');
  ok(await as('authenticated', u1.id, () => fails(`select public.email_researcher('a', 'b')`, [], /permission denied/)) && await as('anon', null, () => fails(`select public.email_researcher('a', 'b')`, [], /permission denied/)), 'participants and visitors cannot send emails');
  await db.exec(`drop table net.mails`);
  await step('marking'); await finish();
  ok((await rows(`select status from public.assignments where participant_id = $1 and paper_id = 'beta'`, [u1.id]))[0].status === 'finished', 'a failing email never stops a participant from finishing');
}

// categories by what is marked (update_mark_kinds.sql): each kind of mark has its own
const kinds = await rows(`select name, applies from public.labels order by sort`);
const offered = (k) => kinds.filter((l) => (l.applies || []).includes(k)).map((l) => l.name).sort().join(' | ');
ok(offered('figure') === 'Hard to interpret | Revisited repeatedly | Too dense / cluttered', 'a whole figure: hard to interpret, too dense, revisited');
ok(offered('figure_part') === 'Hard to interpret visual | Hard to locate in the text | Too dense / cluttered', 'part of a figure: hard to locate in the text, hard to interpret, too dense');
ok(offered('table') === 'Difficult to follow | Revisited repeatedly', 'a whole table: difficult to follow, revisited');
ok(offered('words') === 'Difficult to follow | Hard to locate in figure | Terminology unclear', 'words: no "revisited repeatedly"');
ok(offered('passage') === 'Difficult to follow | Hard to locate in figure | Revisited repeatedly', 'a passage: difficult, hard to locate in figure, revisited');
ok(offered('equation') === 'Difficult to follow | Hard to locate in figure | Terminology unclear', 'an equation: as words');

const pub = await rows(`select tablename from pg_publication_tables where pubname = 'supabase_realtime' order by 1`);
ok(pub.map((r) => r.tablename).join() === 'annotations,assignments,events,participants,recordings,screenshots,visits', 'realtime publishes the live tables');

console.log(`${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
